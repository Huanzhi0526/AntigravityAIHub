import crypto from "node:crypto";
import zlib from "node:zlib";

export type DetectedImageFormat = "png" | "jpeg" | "webp" | "unknown";

export interface ExistingImageDigestRecord {
  stepId: string;
  itemIndex: number;
  relativePath?: string | null;
}

export interface FlowImageInspectOptions {
  expectedWidth?: number | null;
  expectedHeight?: number | null;
  expectedAspectRatio?: string | null;
  aspectTolerance?: number;
  expectedSha256?: string | null;
  expectedSizeBytes?: number | null;
  existingHashes?: ReadonlyMap<string, ExistingImageDigestRecord>;
}

export interface FlowImageInspectionResult {
  ok: boolean;
  format: DetectedImageFormat;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  shortSha256: string;
  width: number | null;
  height: number | null;
  decodable: boolean;
  dimensionsOk: boolean;
  digestOk: boolean;
  duplicateDetected: boolean;
  duplicateOfStepId: string | null;
  duplicateOfItemIndex: number | null;
  issues: string[];
  summary: string;
}

// IEEE 802.3 CRC-32 lookup table for strict PNG chunk verification
const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[n] = c >>> 0;
}

export function computeCrc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) >>> 0) |
    (buf[offset + 1]! << 16) |
    (buf[offset + 2]! << 8) |
    buf[offset + 3]!
  ) >>> 0;
}

function readUInt32LE(buf: Uint8Array, offset: number): number {
  return (
    buf[offset]! |
    (buf[offset + 1]! << 8) |
    (buf[offset + 2]! << 16) |
    ((buf[offset + 3]! << 24) >>> 0)
  ) >>> 0;
}

function readUInt16BE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! << 8) | buf[offset + 1]!;
}

function readUInt16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function looksLikeTextErrorPage(buf: Uint8Array): boolean {
  const sampleLen = Math.min(buf.length, 64);
  if (sampleLen === 0) {
    return false;
  }
  let idx = 0;
  while (idx < sampleLen && (buf[idx] === 0x20 || buf[idx] === 0x09 || buf[idx] === 0x0a || buf[idx] === 0x0d)) {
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
    head.startsWith("error")
  );
}

interface BinaryDecodeOutcome {
  format: DetectedImageFormat;
  mimeType: string;
  decodable: boolean;
  width: number | null;
  height: number | null;
  error?: string;
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function channelsForPngColorType(colorType: number): number | null {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Palette index
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      return null;
  }
}

function decodePngHeaderAndStructure(buf: Uint8Array): BinaryDecodeOutcome {
  if (buf.length < 33) {
    return {
      format: "png",
      mimeType: "image/png",
      decodable: false,
      width: null,
      height: null,
      error: "PNG 文件字节长度过短，疑似截断损坏。",
    };
  }

  let offset = 8;
  let width: number | null = null;
  let height: number | null = null;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatSlices: Uint8Array[] = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      return {
        format: "png",
        mimeType: "image/png",
        decodable: false,
        width,
        height,
        error: "PNG 块头不完整，文件尾部已被截断。",
      };
    }

    const chunkLen = readUInt32BE(buf, offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const crcEnd = dataEnd + 4;

    if (chunkLen > 0x7fffffff || crcEnd > buf.length) {
      return {
        format: "png",
        mimeType: "image/png",
        decodable: false,
        width,
        height,
        error: "PNG 数据块长度越界，文件已截断或损坏。",
      };
    }

    for (let i = 0; i < 4; i += 1) {
      const ch = buf[typeStart + i]!;
      const isAsciiAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
      if (!isAsciiAlpha) {
        return {
          format: "png",
          mimeType: "image/png",
          decodable: false,
          width,
          height,
          error: "PNG 块类型标识非法，非有效图像结构。",
        };
      }
    }

    const chunkType = Buffer.from(buf.subarray(typeStart, dataStart)).toString("ascii");
    const storedCrc = readUInt32BE(buf, dataEnd);
    const computedCrc = computeCrc32(buf, typeStart, dataEnd);
    if (storedCrc !== computedCrc) {
      return {
        format: "png",
        mimeType: "image/png",
        decodable: false,
        width,
        height,
        error: `PNG 块 ${chunkType} 的 CRC-32 校验失败，图像数据已损坏。`,
      };
    }

    if (!sawIhdr) {
      if (chunkType !== "IHDR" || chunkLen !== 13) {
        return {
          format: "png",
          mimeType: "image/png",
          decodable: false,
          width: null,
          height: null,
          error: "PNG 首个数据块不是合法的 13 字节 IHDR 头。",
        };
      }
      width = readUInt32BE(buf, dataStart);
      height = readUInt32BE(buf, dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      const compression = buf[dataStart + 10]!;
      const filter = buf[dataStart + 11]!;
      interlace = buf[dataStart + 12]!;

      const channels = channelsForPngColorType(colorType);
      const validBitDepth = [1, 2, 4, 8, 16].includes(bitDepth);
      if (
        width <= 0 ||
        height <= 0 ||
        width > 65535 ||
        height > 65535 ||
        !validBitDepth ||
        channels === null ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      ) {
        return {
          format: "png",
          mimeType: "image/png",
          decodable: false,
          width: width > 0 ? width : null,
          height: height > 0 ? height : null,
          error: "PNG IHDR 像素尺寸或色彩参数无效。",
        };
      }
      sawIhdr = true;
    } else if (chunkType === "IDAT") {
      idatSlices.push(buf.subarray(dataStart, dataEnd));
    } else if (chunkType === "IEND") {
      if (chunkLen !== 0) {
        return {
          format: "png",
          mimeType: "image/png",
          decodable: false,
          width,
          height,
          error: "PNG IEND 结束块长度非零，文件结构异常。",
        };
      }
      sawIend = true;
      offset = crcEnd;
      break;
    }

    offset = crcEnd;
  }

  if (!sawIhdr || !sawIend) {
    return {
      format: "png",
      mimeType: "image/png",
      decodable: false,
      width,
      height,
      error: "PNG 缺少 IEND 结束块，文件下载中断或已截断。",
    };
  }

  if (idatSlices.length === 0) {
    return {
      format: "png",
      mimeType: "image/png",
      decodable: false,
      width,
      height,
      error: "PNG 不包含任何 IDAT 像素数据块，无法解码。",
    };
  }

  // Genuine zlib decompression check on concatenated IDAT stream
  const concatenatedIdat = Buffer.concat(idatSlices);
  try {
    const rawPixels = zlib.inflateSync(concatenatedIdat);
    if (interlace === 0 && width !== null && height !== null) {
      const channels = channelsForPngColorType(colorType)!;
      const bitsPerRow = width * channels * bitDepth;
      const expectedRowBytes = 1 + Math.ceil(bitsPerRow / 8);
      const expectedTotalBytes = expectedRowBytes * height;
      if (rawPixels.byteLength !== expectedTotalBytes) {
        return {
          format: "png",
          mimeType: "image/png",
          decodable: false,
          width,
          height,
          error: `PNG 解码像素流长度异常（预期 ${expectedTotalBytes} B，实测 ${rawPixels.byteLength} B）。`,
        };
      }
    }
  } catch {
    return {
      format: "png",
      mimeType: "image/png",
      decodable: false,
      width,
      height,
      error: "PNG IDAT 压缩像素流无法通过 zlib 解码，图像已损坏。",
    };
  }

  return {
    format: "png",
    mimeType: "image/png",
    decodable: true,
    width,
    height,
  };
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker === 0xc0 ||
    marker === 0xc1 ||
    marker === 0xc2 ||
    marker === 0xc3 ||
    marker === 0xc5 ||
    marker === 0xc6 ||
    marker === 0xc7 ||
    marker === 0xc9 ||
    marker === 0xca ||
    marker === 0xcb ||
    marker === 0xcd ||
    marker === 0xce ||
    marker === 0xcf
  );
}

function decodeJpegHeaderAndStructure(buf: Uint8Array): BinaryDecodeOutcome {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return {
      format: "jpeg",
      mimeType: "image/jpeg",
      decodable: false,
      width: null,
      height: null,
      error: "JPEG SOI 头部无效。",
    };
  }

  let offset = 2;
  let width: number | null = null;
  let height: number | null = null;
  let sawSos = false;
  let sawEoi = false;

  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      return {
        format: "jpeg",
        mimeType: "image/jpeg",
        decodable: false,
        width,
        height,
        error: "JPEG 标记结构损坏，无法可靠解码。",
      };
    }
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) {
      break;
    }
    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > buf.length) {
      return {
        format: "jpeg",
        mimeType: "image/jpeg",
        decodable: false,
        width,
        height,
        error: "JPEG 段长度字段截断。",
      };
    }

    const segLen = readUInt16BE(buf, offset);
    if (segLen < 2 || offset + segLen > buf.length) {
      return {
        format: "jpeg",
        mimeType: "image/jpeg",
        decodable: false,
        width,
        height,
        error: "JPEG 数据段超出文件末尾，文件已截断。",
      };
    }

    if (isJpegSofMarker(marker)) {
      if (segLen < 7) {
        return {
          format: "jpeg",
          mimeType: "image/jpeg",
          decodable: false,
          width: null,
          height: null,
          error: "JPEG SOF 帧头长度不足。",
        };
      }
      const h = readUInt16BE(buf, offset + 3);
      const w = readUInt16BE(buf, offset + 5);
      if (w > 0 && h > 0) {
        width = w;
        height = h;
      }
    }

    offset += segLen;

    if (marker === 0xda) {
      sawSos = true;
      // Scan entropy-coded data until EOI (0xFF 0xD9) or another non-stuffed marker
      while (offset < buf.length - 1) {
        if (buf[offset] === 0xff) {
          const next = buf[offset + 1]!;
          if (next === 0x00) {
            offset += 2;
            continue;
          }
          if (next === 0xff) {
            offset += 1;
            continue;
          }
          if (next >= 0xd0 && next <= 0xd7) {
            offset += 2;
            continue;
          }
          if (next === 0xd9) {
            sawEoi = true;
            offset += 2;
            break;
          }
          break;
        }
        offset += 1;
      }
      if (sawEoi) {
        break;
      }
    }
  }

  if (width === null || height === null) {
    return {
      format: "jpeg",
      mimeType: "image/jpeg",
      decodable: false,
      width,
      height,
      error: "JPEG 未找到有效的 SOF 尺寸帧头。",
    };
  }
  if (!sawSos || !sawEoi) {
    return {
      format: "jpeg",
      mimeType: "image/jpeg",
      decodable: false,
      width,
      height,
      error: "JPEG 缺少完整扫描流或 EOI 结束标记（0xFFD9），文件已截断。",
    };
  }

  return {
    format: "jpeg",
    mimeType: "image/jpeg",
    decodable: true,
    width,
    height,
  };
}

function decodeWebpHeaderAndStructure(buf: Uint8Array): BinaryDecodeOutcome {
  if (buf.length < 20) {
    return {
      format: "webp",
      mimeType: "image/webp",
      decodable: false,
      width: null,
      height: null,
      error: "WebP 文件过短，无法解码。",
    };
  }

  const riffSize = readUInt32LE(buf, 4);
  if (riffSize < 12 || riffSize + 8 > buf.length) {
    return {
      format: "webp",
      mimeType: "image/webp",
      decodable: false,
      width: null,
      height: null,
      error: "WebP RIFF 声明长度超出实际字节数，文件下载已截断。",
    };
  }

  const chunkFourcc = Buffer.from(buf.subarray(12, 16)).toString("ascii");
  const chunkSize = readUInt32LE(buf, 16);
  if (20 + chunkSize > buf.length) {
    return {
      format: "webp",
      mimeType: "image/webp",
      decodable: false,
      width: null,
      height: null,
      error: `WebP ${chunkFourcc} 数据块不完整，文件已截断。`,
    };
  }

  if (chunkFourcc === "VP8 " && chunkSize >= 10) {
    // Lossy VP8 bitstream: 3-byte frame tag + 0x9D 0x01 0x2A start code + 16-bit LE width & height
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      return {
        format: "webp",
        mimeType: "image/webp",
        decodable: false,
        width: null,
        height: null,
        error: "WebP VP8 关键帧起始码无效，无法解码。",
      };
    }
    const width = readUInt16LE(buf, 26) & 0x3fff;
    const height = readUInt16LE(buf, 28) & 0x3fff;
    if (width <= 0 || height <= 0) {
      return {
        format: "webp",
        mimeType: "image/webp",
        decodable: false,
        width: null,
        height: null,
        error: "WebP VP8 解析出零尺寸。",
      };
    }
    return { format: "webp", mimeType: "image/webp", decodable: true, width, height };
  }

  if (chunkFourcc === "VP8L" && chunkSize >= 5) {
    if (buf[20] !== 0x2f) {
      return {
        format: "webp",
        mimeType: "image/webp",
        decodable: false,
        width: null,
        height: null,
        error: "WebP VP8L 无损流签名无效。",
      };
    }
    const b1 = buf[21]!;
    const b2 = buf[22]!;
    const b3 = buf[23]!;
    const b4 = buf[24]!;
    const width = (b1 | ((b2 & 0x3f) << 8)) + 1;
    const height = (((b2 & 0xc0) >> 6) | (b3 << 2) | ((b4 & 0x0f) << 10)) + 1;
    return { format: "webp", mimeType: "image/webp", decodable: true, width, height };
  }

  if (chunkFourcc === "VP8X" && chunkSize >= 10) {
    const width = (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)) + 1;
    const height = (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)) + 1;
    if (width <= 0 || height <= 0) {
      return {
        format: "webp",
        mimeType: "image/webp",
        decodable: false,
        width: null,
        height: null,
        error: "WebP VP8X 画布尺寸非法。",
      };
    }
    return { format: "webp", mimeType: "image/webp", decodable: true, width, height };
  }

  return {
    format: "webp",
    mimeType: "image/webp",
    decodable: false,
    width: null,
    height: null,
    error: `无法识别的 WebP 块类型（${chunkFourcc}）或长度不足。`,
  };
}

function detectAndDecodeBinaryImage(bytes: Uint8Array): BinaryDecodeOutcome {
  if (bytes.byteLength === 0) {
    return {
      format: "unknown",
      mimeType: "application/octet-stream",
      decodable: false,
      width: null,
      height: null,
      error: "图像文件为空（0 字节），无法解码。",
    };
  }

  if (looksLikeTextErrorPage(bytes)) {
    return {
      format: "unknown",
      mimeType: "text/plain",
      decodable: false,
      width: null,
      height: null,
      error: "检测到疑似 HTML/JSON/文本错误页伪装为图像文件，已拒绝归档。",
    };
  }

  if (bytes.length >= 8 && PNG_SIG.every((b, idx) => bytes[idx] === b)) {
    return decodePngHeaderAndStructure(bytes);
  }

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return decodeJpegHeaderAndStructure(bytes);
  }

  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return decodeWebpHeaderAndStructure(bytes);
  }

  return {
    format: "unknown",
    mimeType: "application/octet-stream",
    decodable: false,
    width: null,
    height: null,
    error: "文件头魔数不属于 PNG / JPEG / WebP 图像格式，疑似乱码或截断损坏。",
  };
}

export function parseAspectRatioValue(aspectRatio: string | null | undefined): number | null {
  if (!aspectRatio) {
    return null;
  }
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(aspectRatio.trim());
  if (!match) {
    return null;
  }
  const w = Number.parseInt(match[1]!, 10);
  const h = Number.parseInt(match[2]!, 10);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return null;
  }
  return w / h;
}

/**
 * Performs 4-point real binary image inspection for Flow generated images:
 * 1. Decodability (PNG/JPEG/WebP magic, chunk CRC/structure, zlib IDAT stream, EOI/IEND completeness)
 * 2. Dimensions (real width/height > 0 and matches requested outputWidth/outputHeight or aspectRatio)
 * 3. Digest (real byte length & SHA-256 hash check)
 * 4. Duplicate detection (checks SHA-256 against already archived images in the same job)
 */
export function inspectFlowImageBytes(
  bytes: Uint8Array,
  options: FlowImageInspectOptions = {},
): FlowImageInspectionResult {
  const sizeBytes = bytes.byteLength;
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const shortSha256 = sha256.slice(0, 12);
  const issues: string[] = [];

  // 1. Decodability & binary format structure
  const decoded = detectAndDecodeBinaryImage(bytes);
  if (!decoded.decodable) {
    issues.push(`可解码性未通过：${decoded.error ?? "无法解析有效图像结构"}`);
  }

  // 2. Dimensions & spec check
  let dimensionsOk = decoded.decodable && decoded.width !== null && decoded.height !== null && decoded.width > 0 && decoded.height > 0;
  if (decoded.decodable && decoded.width !== null && decoded.height !== null) {
    if (
      options.expectedWidth !== undefined &&
      options.expectedWidth !== null &&
      options.expectedWidth > 0 &&
      decoded.width !== options.expectedWidth
    ) {
      dimensionsOk = false;
      issues.push(
        `像素宽度不符：预期 ${options.expectedWidth}px，实测 ${decoded.width}px。`,
      );
    }
    if (
      options.expectedHeight !== undefined &&
      options.expectedHeight !== null &&
      options.expectedHeight > 0 &&
      decoded.height !== options.expectedHeight
    ) {
      dimensionsOk = false;
      issues.push(
        `像素高度不符：预期 ${options.expectedHeight}px，实测 ${decoded.height}px。`,
      );
    }
    const targetRatio = parseAspectRatioValue(options.expectedAspectRatio);
    if (targetRatio !== null) {
      const actualRatio = decoded.width / decoded.height;
      const tolerance = options.aspectTolerance ?? 0.06;
      const relDiff = Math.abs(actualRatio - targetRatio) / targetRatio;
      if (relDiff > tolerance) {
        dimensionsOk = false;
        issues.push(
          `宽高比不符：请求规格 ${options.expectedAspectRatio}，实测 ${decoded.width}×${decoded.height}。`,
        );
      }
    }
  } else if (!decoded.decodable) {
    dimensionsOk = false;
  }

  // 3. File digest & length verification
  let digestOk = sizeBytes > 0;
  if (
    options.expectedSizeBytes !== undefined &&
    options.expectedSizeBytes !== null &&
    sizeBytes !== options.expectedSizeBytes
  ) {
    digestOk = false;
    issues.push(
      `字节长度不符：预期 ${options.expectedSizeBytes} B，实测 ${sizeBytes} B。`,
    );
  }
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

  // 4. Exact duplicate check across already archived images in the same job
  let duplicateDetected = false;
  let duplicateOfStepId: string | null = null;
  let duplicateOfItemIndex: number | null = null;
  if (decoded.decodable && options.existingHashes && options.existingHashes.has(sha256)) {
    const dup = options.existingHashes.get(sha256)!;
    duplicateDetected = true;
    duplicateOfStepId = dup.stepId;
    duplicateOfItemIndex = dup.itemIndex;
    issues.push(
      `完全重复文件告警：SHA-256（${shortSha256}）与本任务第 ${dup.itemIndex} 张图（${dup.stepId}）完全一致，已拦截归档。`,
    );
  }

  const ok = decoded.decodable && dimensionsOk && digestOk && !duplicateDetected;
  const dimText =
    decoded.width !== null && decoded.height !== null ? `${decoded.width}×${decoded.height}` : "未知尺寸";

  const summary = ok
    ? `四项二进制校验全部通过：${decoded.format.toUpperCase()} ${dimText} · ${sizeBytes} B · SHA-256 ${shortSha256} · 无重复。`
    : issues.join(" ");

  return {
    ok,
    format: decoded.format,
    mimeType: decoded.mimeType,
    sizeBytes,
    sha256,
    shortSha256,
    width: decoded.width,
    height: decoded.height,
    decodable: decoded.decodable,
    dimensionsOk,
    digestOk,
    duplicateDetected,
    duplicateOfStepId,
    duplicateOfItemIndex,
    issues,
    summary,
  };
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcVal = computeCrc32(crcInput);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal >>> 0, 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

/**
 * Generates a 100% spec-compliant, zlib-compressed RGB PNG binary with valid CRC-32 checksums.
 * Distinct seeds produce distinct pixel patterns and distinct SHA-256 digests.
 */
export function encodeValidPng(width: number, height: number, seed = 1): Buffer {
  const safeW = Math.max(1, Math.min(4096, Math.floor(width)));
  const safeH = Math.max(1, Math.min(4096, Math.floor(height)));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(safeW, 0);
  ihdr.writeUInt32BE(safeH, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace: none

  const rowStride = 1 + safeW * 3;
  const rawScanlines = Buffer.alloc(rowStride * safeH);
  for (let y = 0; y < safeH; y += 1) {
    const rowOff = y * rowStride;
    rawScanlines[rowOff] = 0; // filter type: None
    for (let x = 0; x < safeW; x += 1) {
      const pxOff = rowOff + 1 + x * 3;
      rawScanlines[pxOff] = (x * 7 + y * 13 + seed * 53) & 0xff;
      rawScanlines[pxOff + 1] = (x * 11 + y * 5 + seed * 97) & 0xff;
      rawScanlines[pxOff + 2] = (x * 3 + y * 17 + seed * 131) & 0xff;
    }
  }

  const compressed = zlib.deflateSync(rawScanlines);
  return Buffer.concat([
    Buffer.from(PNG_SIG),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", new Uint8Array(0)),
  ]);
}
