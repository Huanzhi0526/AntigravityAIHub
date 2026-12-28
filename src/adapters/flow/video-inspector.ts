import crypto from "node:crypto";

export type DetectedVideoFormat = "mp4" | "webm" | "unknown";

export interface FlowVideoInspectOptions {
  expectedSizeBytes?: number | null;
  expectedSha256?: string | null;
  allowedFormats?: readonly ("mp4" | "webm")[];
}

export interface FlowVideoInspectionResult {
  ok: boolean;
  format: DetectedVideoFormat;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  openable: boolean;
  lengthOk: boolean;
  digestOk: boolean;
  majorBrand: string | null;
  boxes: string[];
  mdatPayloadBytes: number;
  issues: string[];
  summary: string;
}

interface ContainerDecodeOutcome {
  format: DetectedVideoFormat;
  mimeType: string;
  openable: boolean;
  majorBrand: string | null;
  boxes: string[];
  mdatPayloadBytes: number;
  error?: string;
}

const KNOWN_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "mp71",
  "avc1",
  "hvc1",
  "hev1",
  "av01",
  "vp09",
  "M4V ",
  "M4A ",
  "qt  ",
  "dash",
  "msnv",
  "f4v ",
  "3gp4",
  "3gp5",
  "3gp6",
  "3g2a",
]);

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    (((buf[offset]! << 24) >>> 0) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

function readBigUInt64BE(buf: Uint8Array, offset: number): bigint {
  const hi = BigInt(readUInt32BE(buf, offset));
  const lo = BigInt(readUInt32BE(buf, offset + 4));
  return (hi << 32n) | lo;
}

function isPrintableAsciiFourcc(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const ch = buf[offset + i]!;
    if (ch < 0x20 || ch > 0x7e) {
      return false;
    }
  }
  return true;
}

function readFourcc(buf: Uint8Array, offset: number): string {
  return Buffer.from(buf.subarray(offset, offset + 4)).toString("ascii");
}

function looksLikeTextOrHtmlError(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 96);
  if (sampleLen === 0) {
    return false;
  }
  let idx = 0;
  while (
    idx < sampleLen &&
    (buf[idx] === 0x20 || buf[idx] === 0x09 || buf[idx] === 0x0a || buf[idx] === 0x0d)
  ) {
    idx += 1;
  }
  if (idx >= sampleLen) {
    return true;
  }
  const head = Buffer.from(buf.subarray(idx, Math.min(buf.length, idx + 32)))
    .toString("utf-8")
    .toLowerCase();
  return (
    head.startsWith("<!doctype") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body") ||
    head.startsWith("<?xml") ||
    head.startsWith("{") ||
    head.startsWith("[") ||
    head.startsWith("error") ||
    head.startsWith("http/")
  );
}

interface ParsedBoxHeader {
  ok: true;
  type: string;
  headerSize: number;
  boxSize: number;
  endOffset: number;
  extendsToEof: boolean;
}

interface FailedBoxHeader {
  ok: false;
  error: string;
}

function parseIsoBmffBoxHeader(
  buf: Uint8Array,
  offset: number,
  regionEnd: number,
): ParsedBoxHeader | FailedBoxHeader {
  if (offset + 8 > regionEnd) {
    return {
      ok: false,
      error: `ISO BMFF Box 头部不完整（偏移 ${offset} 剩余不足 8 字节），文件已截断。`,
    };
  }

  const size32 = readUInt32BE(buf, offset);
  if (!isPrintableAsciiFourcc(buf, offset + 4)) {
    return {
      ok: false,
      error: `ISO BMFF Box 类型字节非法（偏移 ${offset}），非合法 MP4 容器结构。`,
    };
  }
  const type = readFourcc(buf, offset + 4);

  let headerSize = 8;
  let boxSize: number;
  let extendsToEof = false;

  if (size32 === 1) {
    if (offset + 16 > regionEnd) {
      return {
        ok: false,
        error: `MP4 64-bit 扩展 Box（${type}）头部截断（剩余不足 16 字节）。`,
      };
    }
    const size64 = readBigUInt64BE(buf, offset + 8);
    if (size64 < 16n || size64 > BigInt(regionEnd - offset)) {
      return {
        ok: false,
        error: `MP4 64-bit Box（${type}）声明长度（${size64.toString()} B）越界，文件已截断或损坏。`,
      };
    }
    headerSize = 16;
    boxSize = Number(size64);
  } else if (size32 === 0) {
    extendsToEof = true;
    boxSize = regionEnd - offset;
    if (boxSize < 8) {
      return {
        ok: false,
        error: `MP4 尾部 Box（${type}）长度非法。`,
      };
    }
  } else {
    if (size32 < 8) {
      return {
        ok: false,
        error: `MP4 Box（${type}）声明长度 ${size32} 小于最小头长度 8 字节。`,
      };
    }
    if (offset + size32 > regionEnd) {
      return {
        ok: false,
        error: `MP4 Box（${type}）声明长度 ${size32} B 超出文件边界（剩余 ${
          regionEnd - offset
        } B），文件已截断。`,
      };
    }
    boxSize = size32;
  }

  return {
    ok: true,
    type,
    headerSize,
    boxSize,
    endOffset: offset + boxSize,
    extendsToEof,
  };
}

function validateMoovChildren(
  buf: Uint8Array,
  moovPayloadStart: number,
  moovEnd: number,
): { ok: boolean; childTypes: string[]; error?: string } {
  const childTypes: string[] = [];
  let cursor = moovPayloadStart;

  if (moovEnd - moovPayloadStart < 8) {
    return {
      ok: false,
      childTypes,
      error: "MP4 moov 头部盒内容为空或长度不足，视频无法打开。",
    };
  }

  while (cursor < moovEnd) {
    const child = parseIsoBmffBoxHeader(buf, cursor, moovEnd);
    if (!child.ok) {
      return {
        ok: false,
        childTypes,
        error: `MP4 moov 子盒结构损坏：${child.error}`,
      };
    }
    childTypes.push(child.type);
    cursor = child.endOffset;
    if (child.extendsToEof) {
      break;
    }
  }

  if (cursor !== moovEnd) {
    return {
      ok: false,
      childTypes,
      error: "MP4 moov 子盒长度边界与父盒总长度不吻合，容器已截断或损坏。",
    };
  }

  const hasMvhd = childTypes.includes("mvhd");
  const hasTrak = childTypes.includes("trak");
  if (!hasMvhd && !hasTrak) {
    return {
      ok: false,
      childTypes,
      error: `MP4 moov 缺少必需的 mvhd/trak 元数据子盒（实测子盒：${childTypes.join(", ") || "无"}）。`,
    };
  }

  return { ok: true, childTypes };
}

function decodeMp4Container(buf: Uint8Array): ContainerDecodeOutcome {
  if (buf.length < 24) {
    return {
      format: "mp4",
      mimeType: "video/mp4",
      openable: false,
      majorBrand: null,
      boxes: [],
      mdatPayloadBytes: 0,
      error: "MP4 文件字节长度过短（不足 24 字节），疑似截断或空载荷。",
    };
  }

  let offset = 0;
  const boxes: string[] = [];
  let majorBrand: string | null = null;
  let sawFtyp = false;
  let sawValidMoov = false;
  let sawMdat = false;
  let mdatPayloadBytes = 0;

  while (offset < buf.length) {
    const box = parseIsoBmffBoxHeader(buf, offset, buf.length);
    if (!box.ok) {
      return {
        format: "mp4",
        mimeType: "video/mp4",
        openable: false,
        majorBrand,
        boxes,
        mdatPayloadBytes,
        error: box.error,
      };
    }

    boxes.push(box.type);
    const payloadStart = offset + box.headerSize;
    const payloadLen = box.boxSize - box.headerSize;

    if (!sawFtyp) {
      if (box.type !== "ftyp") {
        return {
          format: "mp4",
          mimeType: "video/mp4",
          openable: false,
          majorBrand: null,
          boxes,
          mdatPayloadBytes: 0,
          error: `MP4 首个顶层 Box 必须为 ftyp（实测：${box.type}）。`,
        };
      }
      if (payloadLen < 8 || (payloadLen - 8) % 4 !== 0) {
        return {
          format: "mp4",
          mimeType: "video/mp4",
          openable: false,
          majorBrand: null,
          boxes,
          mdatPayloadBytes: 0,
          error: "MP4 ftyp 盒负载长度不符合 ISO BMFF 规范。",
        };
      }
      if (!isPrintableAsciiFourcc(buf, payloadStart)) {
        return {
          format: "mp4",
          mimeType: "video/mp4",
          openable: false,
          majorBrand: null,
          boxes,
          mdatPayloadBytes: 0,
          error: "MP4 ftyp 主品牌标识字节非法。",
        };
      }
      majorBrand = readFourcc(buf, payloadStart);
      const compatBrands: string[] = [];
      for (let pos = payloadStart + 8; pos + 4 <= box.endOffset; pos += 4) {
        if (isPrintableAsciiFourcc(buf, pos)) {
          compatBrands.push(readFourcc(buf, pos));
        }
      }
      const brandRecognized =
        KNOWN_MP4_BRANDS.has(majorBrand) ||
        compatBrands.some((b) => KNOWN_MP4_BRANDS.has(b));
      if (!brandRecognized) {
        return {
          format: "mp4",
          mimeType: "video/mp4",
          openable: false,
          majorBrand,
          boxes,
          mdatPayloadBytes: 0,
          error: `MP4 ftyp 品牌标识「${majorBrand}」不在合法 ISO BMFF 视频品牌范围内。`,
        };
      }
      sawFtyp = true;
    } else if (box.type === "moov") {
      const moovCheck = validateMoovChildren(buf, payloadStart, box.endOffset);
      if (!moovCheck.ok) {
        return {
          format: "mp4",
          mimeType: "video/mp4",
          openable: false,
          majorBrand,
          boxes,
          mdatPayloadBytes,
          error: moovCheck.error,
        };
      }
      sawValidMoov = true;
    } else if (box.type === "mdat") {
      sawMdat = true;
      mdatPayloadBytes += payloadLen;
    }

    offset = box.endOffset;
    if (box.extendsToEof) {
      break;
    }
  }

  if (offset !== buf.length) {
    return {
      format: "mp4",
      mimeType: "video/mp4",
      openable: false,
      majorBrand,
      boxes,
      mdatPayloadBytes,
      error: `MP4 顶层 Box 总长度（${offset} B）与文件总字节长度（${buf.length} B）不精确吻合。`,
    };
  }

  if (!sawValidMoov) {
    return {
      format: "mp4",
      mimeType: "video/mp4",
      openable: false,
      majorBrand,
      boxes,
      mdatPayloadBytes,
      error: "MP4 缺少完整的 moov 索引盒，播放器无法打开（疑似下载中断或截断流）。",
    };
  }

  if (!sawMdat || mdatPayloadBytes <= 0) {
    return {
      format: "mp4",
      mimeType: "video/mp4",
      openable: false,
      majorBrand,
      boxes,
      mdatPayloadBytes,
      error: "MP4 缺少非空 mdat 媒体数据盒，无有效视频帧负载。",
    };
  }

  return {
    format: "mp4",
    mimeType: "video/mp4",
    openable: true,
    majorBrand,
    boxes,
    mdatPayloadBytes,
  };
}

interface ParsedEbmlVint {
  ok: true;
  value: number;
  byteLength: number;
  isUnknownSize: boolean;
}

function readEbmlDataSizeVint(
  buf: Uint8Array,
  offset: number,
): ParsedEbmlVint | { ok: false; error: string } {
  if (offset >= buf.length) {
    return { ok: false, error: "EBML VINT 长度字段越界。" };
  }
  const first = buf[offset]!;
  if (first === 0) {
    return { ok: false, error: "EBML VINT 引导字节非法（0x00）。" };
  }
  let width = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && width <= 8) {
    mask >>= 1;
    width += 1;
  }
  if (width > 8 || offset + width > buf.length) {
    return { ok: false, error: "EBML VINT 长度编码超出文件边界，文件已截断。" };
  }

  let value = BigInt(first & (mask - 1));
  let allOnes = BigInt(mask - 1);
  for (let i = 1; i < width; i += 1) {
    value = (value << 8n) | BigInt(buf[offset + i]!);
    allOnes = (allOnes << 8n) | 0xffn;
  }

  const isUnknownSize = value === allOnes;
  if (!isUnknownSize && value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, error: "EBML 元素长度超出安全整数范围。" };
  }
  return {
    ok: true,
    value: isUnknownSize ? -1 : Number(value),
    byteLength: width,
    isUnknownSize,
  };
}

function bufferContainsSequence(
  buf: Uint8Array,
  start: number,
  end: number,
  pattern: readonly number[],
): number {
  const limit = end - pattern.length;
  for (let i = start; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < pattern.length; j += 1) {
      if (buf[i + j] !== pattern[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return i;
    }
  }
  return -1;
}

function decodeWebmContainer(buf: Uint8Array): ContainerDecodeOutcome {
  if (buf.length < 20) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: null,
      boxes: [],
      mdatPayloadBytes: 0,
      error: "WebM 文件过短，无法解析 EBML 与媒体段。",
    };
  }

  // EBML Header magic: 0x1A 0x45 0xDF 0xA3
  const ebmlSize = readEbmlDataSizeVint(buf, 4);
  if (!ebmlSize.ok || ebmlSize.isUnknownSize || ebmlSize.value <= 0) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: null,
      boxes: [],
      mdatPayloadBytes: 0,
      error: ebmlSize.ok ? "WebM EBML 头部长度非法。" : ebmlSize.error,
    };
  }

  const ebmlHeaderStart = 4 + ebmlSize.byteLength;
  const ebmlHeaderEnd = ebmlHeaderStart + ebmlSize.value;
  if (ebmlHeaderEnd > buf.length) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: null,
      boxes: ["EBML"],
      mdatPayloadBytes: 0,
      error: "WebM EBML 头部声明长度超出文件边界，文件已截断。",
    };
  }

  // Verify DocType (0x42 0x82) inside EBML header is webm or matroska
  let docType: string | null = null;
  const docTypeIdx = bufferContainsSequence(buf, ebmlHeaderStart, ebmlHeaderEnd, [0x42, 0x82]);
  if (docTypeIdx >= 0) {
    const dtSize = readEbmlDataSizeVint(buf, docTypeIdx + 2);
    if (dtSize.ok && !dtSize.isUnknownSize && dtSize.value > 0) {
      const dtStart = docTypeIdx + 2 + dtSize.byteLength;
      const dtEnd = dtStart + dtSize.value;
      if (dtEnd <= ebmlHeaderEnd) {
        docType = Buffer.from(buf.subarray(dtStart, dtEnd))
          .toString("ascii")
          .replace(/\0+$/, "")
          .toLowerCase();
      }
    }
  }

  if (docType !== "webm" && docType !== "matroska") {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: docType,
      boxes: ["EBML"],
      mdatPayloadBytes: 0,
      error: `EBML DocType（${docType ?? "缺失"}）不是有效的 webm / matroska 视频容器。`,
    };
  }

  // Verify Matroska/WebM Segment element (0x18 0x53 0x80 0x67) immediately follows EBML header
  if (
    ebmlHeaderEnd + 5 > buf.length ||
    buf[ebmlHeaderEnd] !== 0x18 ||
    buf[ebmlHeaderEnd + 1] !== 0x53 ||
    buf[ebmlHeaderEnd + 2] !== 0x80 ||
    buf[ebmlHeaderEnd + 3] !== 0x67
  ) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: docType,
      boxes: ["EBML"],
      mdatPayloadBytes: 0,
      error: "WebM 缺少 Segment（0x18538067）媒体段，疑似截断或无效文件。",
    };
  }

  const segSize = readEbmlDataSizeVint(buf, ebmlHeaderEnd + 4);
  if (!segSize.ok) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: docType,
      boxes: ["EBML", "Segment"],
      mdatPayloadBytes: 0,
      error: `WebM Segment 长度字段损坏：${segSize.error}`,
    };
  }

  const segPayloadStart = ebmlHeaderEnd + 4 + segSize.byteLength;
  const remainingBytes = buf.length - segPayloadStart;
  if (!segSize.isUnknownSize && segPayloadStart + segSize.value !== buf.length) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: docType,
      boxes: ["EBML", "Segment"],
      mdatPayloadBytes: Math.max(0, remainingBytes),
      error: `WebM Segment 声明长度（${segSize.value} B）与实际剩余字节（${remainingBytes} B）不符，文件已截断。`,
    };
  }

  if (remainingBytes <= 0) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: docType,
      boxes: ["EBML", "Segment"],
      mdatPayloadBytes: 0,
      error: "WebM Segment 媒体负载为空（0 字节）。",
    };
  }

  // Require at least one valid Matroska/WebM media child element (Cluster 0x1F43B675, Info 0x1549A966, or Tracks 0x1654AE6B)
  const hasCluster =
    bufferContainsSequence(buf, segPayloadStart, buf.length, [0x1f, 0x43, 0xb6, 0x75]) >= 0;
  const hasInfo =
    bufferContainsSequence(buf, segPayloadStart, buf.length, [0x15, 0x49, 0xa9, 0x66]) >= 0;
  const hasTracks =
    bufferContainsSequence(buf, segPayloadStart, buf.length, [0x16, 0x54, 0xae, 0x6b]) >= 0;

  if (!hasCluster && !hasInfo && !hasTracks) {
    return {
      format: "webm",
      mimeType: "video/webm",
      openable: false,
      majorBrand: docType,
      boxes: ["EBML", "Segment"],
      mdatPayloadBytes: remainingBytes,
      error: "WebM Segment 内未检测到有效的 Cluster/Info/Tracks 媒体元素，文件可能损坏。",
    };
  }

  return {
    format: "webm",
    mimeType: "video/webm",
    openable: true,
    majorBrand: docType,
    boxes: ["EBML", "Segment"],
    mdatPayloadBytes: remainingBytes,
  };
}

function detectAndInspectVideoContainer(bytes: Uint8Array): ContainerDecodeOutcome {
  if (bytes.byteLength === 0) {
    return {
      format: "unknown",
      mimeType: "application/octet-stream",
      openable: false,
      majorBrand: null,
      boxes: [],
      mdatPayloadBytes: 0,
      error: "视频文件为空（0 字节），无法打开。",
    };
  }

  if (looksLikeTextOrHtmlError(bytes)) {
    return {
      format: "unknown",
      mimeType: "text/plain",
      openable: false,
      majorBrand: null,
      boxes: [],
      mdatPayloadBytes: 0,
      error: "检测到疑似 HTML/JSON/纯文本错误页伪装成视频文件，已拒绝归档。",
    };
  }

  // WebM EBML header magic: 0x1A 0x45 0xDF 0xA3
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return decodeWebmContainer(bytes);
  }

  // MP4 ISO BMFF starts with [size:4]["ftyp":4] (or 64-bit box with "ftyp" at offset 4)
  if (
    bytes.length >= 8 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return decodeMp4Container(bytes);
  }

  return {
    format: "unknown",
    mimeType: "application/octet-stream",
    openable: false,
    majorBrand: null,
    boxes: [],
    mdatPayloadBytes: 0,
    error: "文件头魔数不属于合法 MP4（ISO BMFF ftyp）或 WebM（EBML 0x1A45DFA3）视频容器。",
  };
}

/**
 * Pure TypeScript real binary container verification for Flow generated videos:
 * 1. Container openability:
 *    - MP4 (ISO BMFF): valid `ftyp` brand + valid `moov` (with `mvhd`/`trak` child bounds) + non-empty `mdat`,
 *      with 32/64-bit box length boundaries summing EXACTLY to total file byte length.
 *    - WebM (EBML): `0x1A 0x45 0xDF 0xA3` magic + valid DocType (`webm`/`matroska`) + `Segment` bounds + non-empty media payload.
 *    - Rejects 0-byte, truncated streams, corrupt headers, and HTML/JSON error pages masquerading as `.mp4`.
 * 2. Real byte length check (non-zero and matching expectedSizeBytes if given).
 * 3. SHA-256 digest check (matching expectedSha256 if given).
 */
export function inspectFlowVideoBytes(
  bytes: Uint8Array,
  options: FlowVideoInspectOptions = {},
): FlowVideoInspectionResult {
  const sizeBytes = bytes.byteLength;
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const shortSha256 = sha256.slice(0, 12);
  const issues: string[] = [];

  const decoded = detectAndInspectVideoContainer(bytes);
  let openable = decoded.openable;

  if (!decoded.openable) {
    issues.push(`容器可打开性未通过：${decoded.error ?? "无法解析合法视频容器结构"}`);
  } else if (
    options.allowedFormats &&
    options.allowedFormats.length > 0 &&
    (decoded.format === "unknown" || !options.allowedFormats.includes(decoded.format))
  ) {
    openable = false;
    issues.push(
      `视频容器格式不符：允许 ${options.allowedFormats.join("/")}，实测 ${decoded.format}。`,
    );
  }

  let lengthOk = sizeBytes > 0;
  if (
    options.expectedSizeBytes !== undefined &&
    options.expectedSizeBytes !== null &&
    sizeBytes !== options.expectedSizeBytes
  ) {
    lengthOk = false;
    issues.push(`字节长度不符：预期 ${options.expectedSizeBytes} B，实测 ${sizeBytes} B。`);
  }

  let digestOk = sizeBytes > 0;
  if (
    options.expectedSha256 !== undefined &&
    options.expectedSha256 !== null &&
    options.expectedSha256.trim().toLowerCase() !== sha256.toLowerCase()
  ) {
    digestOk = false;
    issues.push(
      `SHA-256 摘要不符：预期 ${options.expectedSha256.slice(0, 12)}，实测 ${shortSha256}。`,
    );
  }

  const ok = openable && lengthOk && digestOk;
  const boxText = decoded.boxes.length > 0 ? decoded.boxes.join("+") : "无有效盒";
  const summary = ok
    ? `视频容器核验通过（${decoded.format.toUpperCase()}${
        decoded.majorBrand ? `/${decoded.majorBrand.trim()}` : ""
      } · 盒结构 ${boxText} · 媒体载荷 ${decoded.mdatPayloadBytes} B · 总长 ${sizeBytes} B · SHA-256 ${shortSha256}）`
    : issues.join("；");

  return {
    ok,
    format: decoded.format,
    mimeType: decoded.mimeType,
    sizeBytes,
    sha256,
    shortSha256,
    openable,
    lengthOk,
    digestOk,
    majorBrand: decoded.majorBrand,
    boxes: decoded.boxes,
    mdatPayloadBytes: decoded.mdatPayloadBytes,
    issues,
    summary,
  };
}

function makeIsoBmffBox(type: string, payload: Buffer, useExtended64Bit = false): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  if (typeBuf.length !== 4) {
    throw new Error(`Invalid ISO BMFF box type: ${type}`);
  }
  if (useExtended64Bit) {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(1, 0);
    typeBuf.copy(header, 4);
    header.writeBigUInt64BE(BigInt(16 + payload.length), 8);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  typeBuf.copy(header, 4);
  return Buffer.concat([header, payload]);
}

/**
 * Deterministic genuine ISO BMFF MP4 generator for offline unit/integration/UI tests.
 * Produces spec-compliant `ftyp` + `moov` (`mvhd` + `trak`(`tkhd`)) + non-empty `mdat`
 * whose box length boundaries sum exactly to the file byte length.
 */
export function encodeValidMp4(options: {
  seed?: number;
  durationSeconds?: number;
  width?: number;
  height?: number;
  payloadBytes?: number;
  use64BitMdat?: boolean;
} = {}): Buffer {
  const seed = options.seed ?? 1;
  const durationSeconds = Math.max(1, Math.floor(options.durationSeconds ?? 5));
  const width = Math.max(16, Math.floor(options.width ?? 1280));
  const height = Math.max(16, Math.floor(options.height ?? 720));
  const payloadLen = Math.max(32, Math.floor(options.payloadBytes ?? 256));

  // 1. ftyp box: major_brand="isom", minor_version=512, compatible_brands=["isom","iso2","mp41"]
  const ftypPayload = Buffer.alloc(20);
  ftypPayload.write("isom", 0, "ascii");
  ftypPayload.writeUInt32BE(0x00000200, 4);
  ftypPayload.write("isom", 8, "ascii");
  ftypPayload.write("iso2", 12, "ascii");
  ftypPayload.write("mp41", 16, "ascii");
  const ftypBox = makeIsoBmffBox("ftyp", ftypPayload);

  // 2. mvhd box (version 0 full box: 100 bytes payload)
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12); // timescale = 1000
  mvhdPayload.writeUInt32BE(durationSeconds * 1000, 16); // duration
  mvhdPayload.writeUInt32BE(0x00010000, 20); // preferred rate 1.0
  mvhdPayload.writeUInt16BE(0x0100, 24); // preferred volume 1.0
  mvhdPayload.writeUInt32BE(0x00010000, 36); // unity matrix a
  mvhdPayload.writeUInt32BE(0x00010000, 52); // unity matrix d
  mvhdPayload.writeUInt32BE(0x40000000, 68); // unity matrix w
  mvhdPayload.writeUInt32BE(2, 96); // next_track_id = 2
  const mvhdBox = makeIsoBmffBox("mvhd", mvhdPayload);

  // 3. tkhd box inside trak (version 0 full box: 84 bytes payload)
  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload.writeUInt32BE(0x00000003, 0); // version 0, flags=track_enabled|in_movie
  tkhdPayload.writeUInt32BE(1, 12); // track_id = 1
  tkhdPayload.writeUInt32BE(durationSeconds * 1000, 20); // duration
  tkhdPayload.writeUInt32BE(0x00010000, 40);
  tkhdPayload.writeUInt32BE(0x00010000, 56);
  tkhdPayload.writeUInt32BE(0x40000000, 72);
  tkhdPayload.writeUInt32BE((width << 16) >>> 0, 76); // fixed-point 16.16 width
  tkhdPayload.writeUInt32BE((height << 16) >>> 0, 80); // fixed-point 16.16 height
  const tkhdBox = makeIsoBmffBox("tkhd", tkhdPayload);
  const trakBox = makeIsoBmffBox("trak", tkhdBox);

  const moovBox = makeIsoBmffBox("moov", Buffer.concat([mvhdBox, trakBox]));

  // 4. Non-empty deterministic mdat box
  const mdatPayload = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i += 1) {
    mdatPayload[i] = ((i * 31 + seed * 97 + durationSeconds * 13) & 0xff) >>> 0;
  }
  const mdatBox = makeIsoBmffBox("mdat", mdatPayload, Boolean(options.use64BitMdat));

  return Buffer.concat([ftypBox, moovBox, mdatBox]);
}

function encodeEbmlVintSize(value: number): Buffer {
  if (value < 0x7f) {
    return Buffer.from([0x80 | value]);
  }
  if (value < 0x3fff) {
    return Buffer.from([0x40 | (value >> 8), value & 0xff]);
  }
  if (value < 0x1fffff) {
    return Buffer.from([0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff]);
  }
  return Buffer.from([
    0x10 | (value >> 24),
    (value >> 16) & 0xff,
    (value >> 8) & 0xff,
    value & 0xff,
  ]);
}

/**
 * Deterministic genuine WebM (EBML) container generator for offline unit/integration tests.
 */
export function encodeValidWebm(options: { seed?: number; payloadBytes?: number } = {}): Buffer {
  const seed = options.seed ?? 1;
  const payloadLen = Math.max(32, Math.floor(options.payloadBytes ?? 192));

  // EBML Header child elements: EBMLVersion=1, DocType="webm"
  const ebmlBody = Buffer.concat([
    Buffer.from([0x42, 0x86, 0x81, 0x01]), // EBMLVersion = 1
    Buffer.from([0x42, 0x82, 0x84]), // DocType (len 4)
    Buffer.from("webm", "ascii"),
    Buffer.from([0x42, 0x87, 0x81, 0x04]), // DocTypeVersion = 4
  ]);
  const ebmlHeader = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    encodeEbmlVintSize(ebmlBody.length),
    ebmlBody,
  ]);

  // Info element (0x1549A966) + Cluster element (0x1F43B675) with deterministic media payload
  const infoBody = Buffer.from([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]); // TimestampScale = 1000000
  const infoEl = Buffer.concat([
    Buffer.from([0x15, 0x49, 0xa9, 0x66]),
    encodeEbmlVintSize(infoBody.length),
    infoBody,
  ]);

  const clusterMedia = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i += 1) {
    clusterMedia[i] = ((i * 19 + seed * 73) & 0xff) >>> 0;
  }
  const simpleBlock = Buffer.concat([
    Buffer.from([0xa3]),
    encodeEbmlVintSize(clusterMedia.length),
    clusterMedia,
  ]);
  const clusterBody = Buffer.concat([
    Buffer.from([0xe7, 0x81, 0x00]), // Timestamp = 0
    simpleBlock,
  ]);
  const clusterEl = Buffer.concat([
    Buffer.from([0x1f, 0x43, 0xb6, 0x75]),
    encodeEbmlVintSize(clusterBody.length),
    clusterBody,
  ]);

  const segmentBody = Buffer.concat([infoEl, clusterEl]);
  const segment = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67]),
    encodeEbmlVintSize(segmentBody.length),
    segmentBody,
  ]);

  return Buffer.concat([ebmlHeader, segment]);
}
