import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { sanitizeDisplayText } from "../../shared/index.js";

// ============================================================
// R20 (#68): Chrome Native Messaging 32-bit 长度前缀协议 + 每用户隔离本机 IPC
// - 零用户自建 HTTP 服务器、零开放 TCP 端口
// - 与 127.0.0.1 回环测试桥（loopback-http-bridge.ts）彻底物理隔离
// - Windows 使用 Named Pipe（\\.\pipe\ai-hub-aistudio-nm-<userHash>）
// - POSIX 使用受限权限 Unix Domain Socket
// ============================================================

export const CHROME_NM_PROTOCOL_VERSION = 1 as const;
/** Chrome Native Messaging 硬上限：Native Host -> Extension 单条最大 1 MiB */
export const CHROME_NM_MAX_HOST_TO_EXT_BYTES = 1024 * 1024;
/** Chrome Native Messaging 协议上限：Extension -> Native Host（本实现保守限制为 4 MiB，大附件必须分块） */
export const CHROME_NM_MAX_EXT_TO_HOST_BYTES = 4 * 1024 * 1024;
export const AI_STUDIO_ALLOWED_HOST = "aistudio.google.com" as const;
export const AI_STUDIO_ALLOWED_HOST_PATTERN = "https://aistudio.google.com/*" as const;
export const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/;
export const ATTACHMENT_CHUNK_DEFAULT_BYTES = 256 * 1024;
export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 10;

export const FORBIDDEN_ESCALATION_KEYS = [
  "allowAllUrls",
  "readCookies",
  "exportCookies",
  "switchToDeveloperApi",
  "useApiKey",
  "bypassBillingCheck",
  "executeArbitraryCommand",
  "openTcpPort",
  "useLoopbackBridge",
  "readOtherTabs",
  "readOtherSessions",
] as const;

export type NativeMessageType =
  | "ping"
  | "pong"
  | "session_observe"
  | "session_observe_result"
  | "session_recover"
  | "session_recover_result"
  | "attachment_chunk"
  | "attachment_chunk_ack"
  // R21 (#69): Gemini continuous chat over per-user Named Pipe / Unix socket IPC
  | "chat_turn_send"
  | "chat_turn_result"
  | "chat_turn_stop"
  | "chat_turn_stop_result"
  | "chat_turn_reconcile"
  | "chat_turn_reconcile_result"
  // R22 (#70): AI Studio Nano Banana image generate / edit / reconcile-only IPC messages
  | "image_generate"
  | "image_generate_result"
  | "image_edit"
  | "image_edit_result"
  | "image_reconcile"
  | "image_reconcile_result"
  // R23 (#71): 受控推理与专用决策模型核验/执行/只读对账消息
  | "reasoning_probe_model"
  | "reasoning_probe_model_result"
  | "reasoning_execute"
  | "reasoning_execute_result"
  | "reasoning_reconcile"
  | "reasoning_reconcile_result"
  // R27 (#75): AI Studio dual video understanding / creation / reconcile-only IPC messages
  | "video_understand"
  | "video_understand_result"
  | "video_create_eligibility"
  | "video_create_eligibility_result"
  | "video_create"
  | "video_create_result"
  | "video_reconcile"
  | "video_reconcile_result"
  // R28 (#76): 搜索增强、结构化 JSON、函数调用与代码执行独立核验/执行/只读对账消息
  | "tools_probe_capabilities"
  | "tools_probe_capabilities_result"
  | "tools_execute"
  | "tools_execute_result"
  | "tools_reconcile"
  | "tools_reconcile_result"
  | "error";

export interface NativeMessageEnvelope<TPayload extends Record<string, unknown> = Record<string, unknown>> {
  protocolVersion: typeof CHROME_NM_PROTOCOL_VERSION;
  id: string;
  type: NativeMessageType;
  origin?: string;
  timestamp: string;
  payload: TPayload;
}

export class NativeMessagingProtocolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "NativeMessagingProtocolError";
    this.code = code;
  }
}

const VALID_MESSAGE_TYPES = new Set<string>([
  "ping",
  "pong",
  "session_observe",
  "session_observe_result",
  "session_recover",
  "session_recover_result",
  "attachment_chunk",
  "attachment_chunk_ack",
  // R21 (#69)
  "chat_turn_send",
  "chat_turn_result",
  "chat_turn_stop",
  "chat_turn_stop_result",
  "chat_turn_reconcile",
  "chat_turn_reconcile_result",
  // R22 (#70)
  "image_generate",
  "image_generate_result",
  "image_edit",
  "image_edit_result",
  "image_reconcile",
  "image_reconcile_result",
  // R23 (#71)
  "reasoning_probe_model",
  "reasoning_probe_model_result",
  "reasoning_execute",
  "reasoning_execute_result",
  "reasoning_reconcile",
  "reasoning_reconcile_result",
  // R27 (#75)
  "video_understand",
  "video_understand_result",
  "video_create_eligibility",
  "video_create_eligibility_result",
  "video_create",
  "video_create_result",
  "video_reconcile",
  "video_reconcile_result",
  // R28 (#76)
  "tools_probe_capabilities",
  "tools_probe_capabilities_result",
  "tools_execute",
  "tools_execute_result",
  "tools_reconcile",
  "tools_reconcile_result",
  "error",
]);

function assertNoEscalationKeys(value: unknown, depth = 0): void {
  if (depth > 8 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoEscalationKeys(item, depth + 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if ((FORBIDDEN_ESCALATION_KEYS as readonly string[]).includes(key)) {
      throw new NativeMessagingProtocolError(
        "NM_PRIVILEGE_ESCALATION_REJECTED",
        `已拒绝越权协议字段：${sanitizeDisplayText(key, 64)}`,
      );
    }
    assertNoEscalationKeys(obj[key], depth + 1);
  }
}

/**
 * 校验 Chrome Native Messaging 协议 v1 消息信封结构与禁止越权字段。
 */
export function validateNativeMessageEnvelope(raw: unknown): NativeMessageEnvelope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new NativeMessagingProtocolError("NM_INVALID_ENVELOPE", "消息必须是 JSON 对象。");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.protocolVersion !== CHROME_NM_PROTOCOL_VERSION) {
    throw new NativeMessagingProtocolError(
      "NM_UNSUPPORTED_VERSION",
      `不支持的 Native Messaging 协议版本：${String(obj.protocolVersion)}`,
    );
  }
  if (typeof obj.id !== "string" || !/^[A-Za-z0-9._:-]{1,96}$/.test(obj.id)) {
    throw new NativeMessagingProtocolError("NM_INVALID_ID", "消息 id 非法或缺失。");
  }
  if (typeof obj.type !== "string" || !VALID_MESSAGE_TYPES.has(obj.type)) {
    throw new NativeMessagingProtocolError(
      "NM_INVALID_TYPE",
      `非法 Native Messaging 消息类型：${sanitizeDisplayText(String(obj.type), 64)}`,
    );
  }
  if (typeof obj.timestamp !== "string" || obj.timestamp.length < 10 || obj.timestamp.length > 64) {
    throw new NativeMessagingProtocolError("NM_INVALID_TIMESTAMP", "消息 timestamp 非法或缺失。");
  }
  if (obj.origin !== undefined && typeof obj.origin !== "string") {
    throw new NativeMessagingProtocolError("NM_INVALID_ORIGIN", "消息 origin 字段必须是字符串。");
  }
  if (!obj.payload || typeof obj.payload !== "object" || Array.isArray(obj.payload)) {
    throw new NativeMessagingProtocolError("NM_INVALID_PAYLOAD", "消息 payload 必须是对象。");
  }

  assertNoEscalationKeys(obj.payload);

  return {
    protocolVersion: CHROME_NM_PROTOCOL_VERSION,
    id: obj.id,
    type: obj.type as NativeMessageType,
    ...(obj.origin !== undefined ? { origin: obj.origin } : {}),
    timestamp: obj.timestamp,
    payload: obj.payload as Record<string, unknown>,
  };
}

/**
 * 按 Chrome Native Messaging 规范编码为 32-bit little-endian 长度前缀 + UTF-8 JSON 帧。
 * 默认严格遵守 Chrome 1 MiB Host->Extension 上限。
 */
export function encodeNativeMessageFrame(
  message: NativeMessageEnvelope,
  maxBytes: number = CHROME_NM_MAX_HOST_TO_EXT_BYTES,
): Buffer {
  const validated = validateNativeMessageEnvelope(message);
  const body = Buffer.from(JSON.stringify(validated), "utf-8");
  if (body.byteLength === 0) {
    throw new NativeMessagingProtocolError("NM_EMPTY_FRAME", "禁止发送空消息帧。");
  }
  if (body.byteLength > maxBytes) {
    throw new NativeMessagingProtocolError(
      "NM_FRAME_TOO_LARGE",
      `消息字节长度 ${body.byteLength} 超过上限 ${maxBytes}（大附件必须分块传输）。`,
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

/**
 * 流式 32-bit LE 长度前缀帧解码器（支持任意分片/粘包）。
 */
export class NativeMessageFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxBytes: number;
  private readonly utf8Decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(maxBytes: number = CHROME_NM_MAX_HOST_TO_EXT_BYTES) {
    if (!Number.isInteger(maxBytes) || maxBytes < 16 || maxBytes > CHROME_NM_MAX_EXT_TO_HOST_BYTES) {
      throw new NativeMessagingProtocolError("NM_INVALID_MAX_BYTES", "非法帧长度上限。");
    }
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): NativeMessageEnvelope[] {
    if (chunk.byteLength === 0) return [];
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: NativeMessageEnvelope[] = [];

    while (this.buffer.byteLength >= 4) {
      const frameLen = this.buffer.readUInt32LE(0);
      if (frameLen === 0) {
        this.buffer = Buffer.alloc(0);
        throw new NativeMessagingProtocolError("NM_EMPTY_FRAME", "收到 0 字节非法帧。");
      }
      if (frameLen > this.maxBytes) {
        this.buffer = Buffer.alloc(0);
        throw new NativeMessagingProtocolError(
          "NM_FRAME_TOO_LARGE",
          `收到超限帧长度 ${frameLen}（上限 ${this.maxBytes} 字节）。`,
        );
      }
      if (this.buffer.byteLength < 4 + frameLen) {
        break;
      }
      const bodyBytes = this.buffer.subarray(4, 4 + frameLen);
      this.buffer = this.buffer.subarray(4 + frameLen);

      let text: string;
      try {
        text = this.utf8Decoder.decode(bodyBytes);
      } catch {
        throw new NativeMessagingProtocolError("NM_INVALID_UTF8", "消息帧包含非法 UTF-8 字节。");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new NativeMessagingProtocolError("NM_INVALID_JSON", "消息帧 JSON 解析失败。");
      }
      messages.push(validateNativeMessageEnvelope(parsed));
    }

    return messages;
  }

  get pendingBytes(): number {
    return this.buffer.byteLength;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

/**
 * 严格校验 Chrome 扩展来源（仅允许 `chrome-extension://<32位a-p固定ID>/`）。
 */
export function verifyAllowedExtensionOrigin(
  origin: string,
  allowedExtensionIds: readonly string[],
): { allowed: boolean; extensionId: string | null; reason: string } {
  if (typeof origin !== "string" || !origin.trim()) {
    return { allowed: false, extensionId: null, reason: "扩展来源为空。" };
  }
  const trimmed = origin.trim();
  const match = /^chrome-extension:\/\/([a-p]{32})\/$/.exec(trimmed);
  if (!match) {
    return {
      allowed: false,
      extensionId: null,
      reason: "仅允许精确格式 chrome-extension://<32位固定ID>/，拒绝通配符或其他协议。",
    };
  }
  const extId = match[1]!;
  if (!CHROME_EXTENSION_ID_RE.test(extId)) {
    return { allowed: false, extensionId: null, reason: "扩展 ID 格式非法。" };
  }
  const validAllowlist = allowedExtensionIds.filter((id) => CHROME_EXTENSION_ID_RE.test(id));
  if (!validAllowlist.includes(extId)) {
    return {
      allowed: false,
      extensionId: extId,
      reason: "扩展 ID 不在受管白名单内（拒绝未授权来源）。",
    };
  }
  return { allowed: true, extensionId: extId, reason: "扩展来源校验通过。" };
}

export interface AiStudioUrlValidationResult {
  allowed: boolean;
  sanitizedUrl: string | null;
  suspiciousBillingOrKeyPath: boolean;
  reason: string;
}

/**
 * 严格校验页面 URL 必须限定在 `https://aistudio.google.com/*`，拒绝其他域名、子域、协议或凭据。
 */
export function validateAiStudioPageUrl(rawUrl: string): AiStudioUrlValidationResult {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return {
      allowed: false,
      sanitizedUrl: null,
      suspiciousBillingOrKeyPath: false,
      reason: "页面 URL 为空。",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      allowed: false,
      sanitizedUrl: null,
      suspiciousBillingOrKeyPath: false,
      reason: "页面 URL 格式无效。",
    };
  }
  if (parsed.protocol !== "https:") {
    return {
      allowed: false,
      sanitizedUrl: null,
      suspiciousBillingOrKeyPath: false,
      reason: `仅允许 HTTPS 协议，已拒绝：${parsed.protocol}`,
    };
  }
  if (parsed.hostname.toLowerCase() !== AI_STUDIO_ALLOWED_HOST) {
    return {
      allowed: false,
      sanitizedUrl: null,
      suspiciousBillingOrKeyPath: false,
      reason: `仅允许访问 ${AI_STUDIO_ALLOWED_HOST}，已拒绝跨站/跨标签域名：${sanitizeDisplayText(parsed.hostname, 64)}`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      sanitizedUrl: null,
      suspiciousBillingOrKeyPath: false,
      reason: "拒绝包含内嵌凭据的 URL。",
    };
  }
  if (parsed.port && parsed.port !== "443") {
    return {
      allowed: false,
      sanitizedUrl: null,
      suspiciousBillingOrKeyPath: false,
      reason: `拒绝非标准端口：${parsed.port}`,
    };
  }

  const lowerPath = parsed.pathname.toLowerCase();
  const suspiciousBillingOrKeyPath =
    /\/(api-?keys?|billing|projects|cloud-billing|settings\/billing)(\/|$)/.test(lowerPath);
  const sanitizedUrl = `https://${AI_STUDIO_ALLOWED_HOST}${parsed.pathname}`;
  return {
    allowed: true,
    sanitizedUrl,
    suspiciousBillingOrKeyPath,
    reason: suspiciousBillingOrKeyPath
      ? "位于 AI Studio 域名内，但命中 API Key/计费/项目路径，须按风险页面拦截。"
      : "已确认限定在 https://aistudio.google.com/* 作用域内。",
  };
}

// ============================================================
// 分块附件传输（严格大小限制 + 逐块与全量 SHA-256 校验）
// ============================================================

export interface AttachmentChunkPayload {
  transferId: string;
  fileName: string;
  mimeType: string;
  totalBytes: number;
  sha256: string;
  chunkIndex: number;
  totalChunks: number;
  chunkByteLength: number;
  chunkSha256: string;
  dataBase64: string;
}

function sanitizeChunkFileName(rawName: string): string {
  const base = path.basename(rawName.replace(/\\/g, "/")).replace(/[^\w.\-()\u4e00-\u9fa5]/g, "_");
  const trimmed = base.slice(0, 120);
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new NativeMessagingProtocolError("NM_INVALID_FILENAME", "附件文件名非法。");
  }
  return trimmed;
}

export function encodeAttachmentChunks(input: {
  transferId: string;
  fileName: string;
  mimeType: string;
  bytes: Buffer;
  chunkSizeBytes?: number;
}): { sha256: string; totalBytes: number; totalChunks: number; chunks: AttachmentChunkPayload[] } {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(input.transferId)) {
    throw new NativeMessagingProtocolError("NM_INVALID_TRANSFER_ID", "非法 transferId 格式。");
  }
  const fileName = sanitizeChunkFileName(input.fileName);
  const totalBytes = input.bytes.byteLength;
  if (totalBytes <= 0) {
    throw new NativeMessagingProtocolError("NM_EMPTY_ATTACHMENT", "附件内容为空。");
  }
  if (totalBytes > ATTACHMENT_MAX_BYTES) {
    throw new NativeMessagingProtocolError(
      "NM_ATTACHMENT_TOO_LARGE",
      `附件体积 ${totalBytes} 超过单文件上限 ${ATTACHMENT_MAX_BYTES} 字节。`,
    );
  }
  const chunkSize = Math.min(
    ATTACHMENT_CHUNK_DEFAULT_BYTES,
    Math.max(16, Math.floor(input.chunkSizeBytes ?? ATTACHMENT_CHUNK_DEFAULT_BYTES)),
  );
  const sha256 = crypto.createHash("sha256").update(input.bytes).digest("hex");
  const totalChunks = Math.ceil(totalBytes / chunkSize);
  const chunks: AttachmentChunkPayload[] = [];

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const slice = input.bytes.subarray(start, Math.min(totalBytes, start + chunkSize));
    const chunkSha256 = crypto.createHash("sha256").update(slice).digest("hex");
    chunks.push({
      transferId: input.transferId,
      fileName,
      mimeType: sanitizeDisplayText(input.mimeType || "application/octet-stream", 96),
      totalBytes,
      sha256,
      chunkIndex: i,
      totalChunks,
      chunkByteLength: slice.byteLength,
      chunkSha256,
      dataBase64: slice.toString("base64"),
    });
  }

  return { sha256, totalBytes, totalChunks, chunks };
}

export class AttachmentChunkAssembler {
  private readonly transfers = new Map<
    string,
    {
      fileName: string;
      mimeType: string;
      totalBytes: number;
      sha256: string;
      totalChunks: number;
      received: Map<number, Buffer>;
    }
  >();

  acceptChunk(chunk: AttachmentChunkPayload): {
    complete: boolean;
    receivedChunks: number;
    totalChunks: number;
    assembled?: { fileName: string; mimeType: string; bytes: Buffer; sha256: string };
  } {
    if (chunk.totalBytes <= 0 || chunk.totalBytes > ATTACHMENT_MAX_BYTES) {
      throw new NativeMessagingProtocolError(
        "NM_ATTACHMENT_TOO_LARGE",
        `附件声明体积 ${chunk.totalBytes} 超过允许上限 ${ATTACHMENT_MAX_BYTES}。`,
      );
    }
    if (
      !Number.isInteger(chunk.totalChunks) ||
      chunk.totalChunks < 1 ||
      !Number.isInteger(chunk.chunkIndex) ||
      chunk.chunkIndex < 0 ||
      chunk.chunkIndex >= chunk.totalChunks
    ) {
      throw new NativeMessagingProtocolError("NM_INVALID_CHUNK_INDEX", "分块索引越界。");
    }
    if (!/^[a-f0-9]{64}$/.test(chunk.sha256) || !/^[a-f0-9]{64}$/.test(chunk.chunkSha256)) {
      throw new NativeMessagingProtocolError("NM_INVALID_SHA256", "分块或全量 SHA-256 格式非法。");
    }

    const chunkBytes = Buffer.from(chunk.dataBase64, "base64");
    if (chunkBytes.byteLength !== chunk.chunkByteLength) {
      throw new NativeMessagingProtocolError("NM_CHUNK_SIZE_MISMATCH", "分块解码长度与声明不符。");
    }
    const actualChunkSha = crypto.createHash("sha256").update(chunkBytes).digest("hex");
    if (actualChunkSha !== chunk.chunkSha256) {
      throw new NativeMessagingProtocolError("NM_CHUNK_SHA_MISMATCH", "分块 SHA-256 校验失败。");
    }

    let state = this.transfers.get(chunk.transferId);
    if (!state) {
      if (this.transfers.size >= ATTACHMENT_MAX_COUNT) {
        throw new NativeMessagingProtocolError("NM_TOO_MANY_TRANSFERS", "并发附件传输数量超限。");
      }
      state = {
        fileName: sanitizeChunkFileName(chunk.fileName),
        mimeType: sanitizeDisplayText(chunk.mimeType, 96),
        totalBytes: chunk.totalBytes,
        sha256: chunk.sha256,
        totalChunks: chunk.totalChunks,
        received: new Map(),
      };
      this.transfers.set(chunk.transferId, state);
    } else if (
      state.sha256 !== chunk.sha256 ||
      state.totalBytes !== chunk.totalBytes ||
      state.totalChunks !== chunk.totalChunks
    ) {
      throw new NativeMessagingProtocolError("NM_TRANSFER_METADATA_MISMATCH", "分块元数据不一致。");
    }

    state.received.set(chunk.chunkIndex, chunkBytes);
    if (state.received.size < state.totalChunks) {
      return {
        complete: false,
        receivedChunks: state.received.size,
        totalChunks: state.totalChunks,
      };
    }

    const ordered: Buffer[] = [];
    for (let i = 0; i < state.totalChunks; i++) {
      const part = state.received.get(i);
      if (!part) {
        throw new NativeMessagingProtocolError("NM_MISSING_CHUNK", `缺少分块 #${i}`);
      }
      ordered.push(part);
    }
    const assembledBytes = Buffer.concat(ordered);
    this.transfers.delete(chunk.transferId);

    if (assembledBytes.byteLength !== state.totalBytes) {
      throw new NativeMessagingProtocolError("NM_TOTAL_SIZE_MISMATCH", "重组后总字节数不匹配。");
    }
    const actualSha = crypto.createHash("sha256").update(assembledBytes).digest("hex");
    if (actualSha !== state.sha256) {
      throw new NativeMessagingProtocolError("NM_TOTAL_SHA_MISMATCH", "重组后全量 SHA-256 校验失败。");
    }

    return {
      complete: true,
      receivedChunks: state.totalChunks,
      totalChunks: state.totalChunks,
      assembled: {
        fileName: state.fileName,
        mimeType: state.mimeType,
        bytes: assembledBytes,
        sha256: actualSha,
      },
    };
  }
}

// ============================================================
// 每用户隔离本机 IPC（Windows Named Pipe / POSIX Unix Socket）
// 严格禁止 TCP 端口与 HTTP 监听！
// ============================================================

export function getIpcTransportKind(
  platform: NodeJS.Platform = process.platform,
): "windows_named_pipe" | "posix_domain_socket" {
  return platform === "win32" ? "windows_named_pipe" : "posix_domain_socket";
}

export function getCanonicalPipePattern(
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === "win32"
    ? "\\\\.\\pipe\\ai-hub-aistudio-nm-<userHash>"
    : "<tmpdir>/ai-hub-aistudio-nm-<userHash>.sock";
}

/**
 * 派生按当前操作系统用户哈希隔离的本机 IPC 端点（绝不输出原始用户名/个人路径）。
 */
export function derivePerUserPipePath(options?: {
  scopeId?: string;
  userSeed?: string;
  testNamespace?: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options?.platform ?? process.platform;
  let userRaw = options?.userSeed;
  if (!userRaw) {
    try {
      const info = os.userInfo();
      userRaw = `${info.uid}:${info.gid}:${info.username}`;
    } catch {
      userRaw = process.env.USERNAME || process.env.USER || "anonymous";
    }
  }
  const scope = options?.scopeId ?? "default";
  const digest = crypto
    .createHash("sha256")
    .update(`ai-hub-aistudio-nm:${userRaw}:${scope}`)
    .digest("hex")
    .slice(0, 16);

  if (options?.testNamespace) {
    const safeNs = options.testNamespace.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "iso";
    return platform === "win32"
      ? `\\\\.\\pipe\\ai-hub-nm-test-${safeNs}-${digest}`
      : path.join(os.tmpdir(), `ai-hub-nm-test-${safeNs}-${digest}.sock`);
  }

  return platform === "win32"
    ? `\\\\.\\pipe\\ai-hub-aistudio-nm-${digest}`
    : path.join(os.tmpdir(), `ai-hub-aistudio-nm-${digest}.sock`);
}

function assertLocalIpcEndpointOnly(endpoint: string): void {
  const trimmed = endpoint.trim();
  if (/^https?:\/\//i.test(trimmed) || /^tcp:\/\//i.test(trimmed) || /127\.0\.0\.1/.test(trimmed)) {
    throw new NativeMessagingProtocolError(
      "NM_TCP_OR_HTTP_FORBIDDEN",
      "R20 会员连接 IPC 严禁使用 HTTP/TCP 或 127.0.0.1 回环端口，必须使用每用户命名管道或 Unix Socket。",
    );
  }
  if (process.platform === "win32" && !/^\\\\\.\\pipe\\ai-hub-(aistudio-)?nm-[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new NativeMessagingProtocolError(
      "NM_INVALID_PIPE_NAME",
      "Windows 命名管道名称不符合受管隔离命名空间规范。",
    );
  }
}

export type PerUserIpcMessageHandler = (
  message: NativeMessageEnvelope,
) => Promise<NativeMessageEnvelope>;

/**
 * 基于 `node:net` 的每用户隔离 IPC 服务端（零 TCP 端口，零 HTTP 服务）。
 */
export class PerUserIpcServer {
  readonly endpoint: string;
  readonly isTcpOrHttp = false as const;
  private readonly handler: PerUserIpcMessageHandler;
  private readonly maxFrameBytes: number;
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();

  constructor(options: {
    endpoint: string;
    handler: PerUserIpcMessageHandler;
    maxFrameBytes?: number;
  }) {
    assertLocalIpcEndpointOnly(options.endpoint);
    this.endpoint = options.endpoint;
    this.handler = options.handler;
    this.maxFrameBytes = options.maxFrameBytes ?? CHROME_NM_MAX_HOST_TO_EXT_BYTES;
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (process.platform !== "win32" && fs.existsSync(this.endpoint)) {
      fs.unlinkSync(this.endpoint);
    }
    const server = net.createServer((socket) => {
      this.sockets.add(socket);
      const decoder = new NativeMessageFrameDecoder(this.maxFrameBytes);

      socket.on("data", (chunk) => {
        let frames: NativeMessageEnvelope[];
        try {
          frames = decoder.push(Buffer.from(chunk));
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          const errCode =
            err instanceof NativeMessagingProtocolError ? err.code : "NM_DECODE_ERROR";
          const reply: NativeMessageEnvelope = {
            protocolVersion: CHROME_NM_PROTOCOL_VERSION,
            id: "err_decode",
            type: "error",
            timestamp: new Date().toISOString(),
            payload: { code: errCode, message: sanitizeDisplayText(errMsg, 240) },
          };
          socket.write(encodeNativeMessageFrame(reply, this.maxFrameBytes));
          socket.end();
          return;
        }

        for (const frame of frames) {
          void this.handler(frame)
            .then((reply) => {
              if (!socket.destroyed) {
                socket.write(encodeNativeMessageFrame(reply, this.maxFrameBytes));
              }
            })
            .catch((err) => {
              if (!socket.destroyed) {
                const errReply: NativeMessageEnvelope = {
                  protocolVersion: CHROME_NM_PROTOCOL_VERSION,
                  id: frame.id,
                  type: "error",
                  timestamp: new Date().toISOString(),
                  payload: {
                    code: "NM_HANDLER_ERROR",
                    message: sanitizeDisplayText(err instanceof Error ? err.message : String(err), 240),
                  },
                };
                socket.write(encodeNativeMessageFrame(errReply, this.maxFrameBytes));
              }
            });
        }
      });

      socket.on("close", () => this.sockets.delete(socket));
      socket.on("error", () => this.sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.endpoint, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    if (process.platform !== "win32") {
      try {
        fs.chmodSync(this.endpoint, 0o600);
      } catch {
        // Ignore on filesystems that don't support chmod
      }
    }

    this.server = server;
  }

  async close(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    if (this.server) {
      const s = this.server;
      this.server = null;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    if (process.platform !== "win32" && fs.existsSync(this.endpoint)) {
      try {
        fs.unlinkSync(this.endpoint);
      } catch {
        // Ignore cleanup race
      }
    }
  }
}

/**
 * 基于 `node:net` 的每用户隔离 IPC 客户端（发送/接收真实 32-bit LE Native Messaging 帧）。
 */
export class PerUserIpcClient {
  readonly endpoint: string;
  readonly isTcpOrHttp = false as const;
  private readonly timeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly origin?: string;

  constructor(options: {
    endpoint: string;
    timeoutMs?: number;
    maxFrameBytes?: number;
    origin?: string;
  }) {
    assertLocalIpcEndpointOnly(options.endpoint);
    this.endpoint = options.endpoint;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.maxFrameBytes = options.maxFrameBytes ?? CHROME_NM_MAX_HOST_TO_EXT_BYTES;
    this.origin = options.origin;
  }

  async sendRequest(
    type: NativeMessageType,
    payload: Record<string, unknown>,
    requestId?: string,
  ): Promise<NativeMessageEnvelope> {
    const id = requestId ?? `nm_${crypto.randomBytes(6).toString("hex")}`;
    const envelope: NativeMessageEnvelope = {
      protocolVersion: CHROME_NM_PROTOCOL_VERSION,
      id,
      type,
      ...(this.origin ? { origin: this.origin } : {}),
      timestamp: new Date().toISOString(),
      payload,
    };
    const wireBytes = encodeNativeMessageFrame(envelope, this.maxFrameBytes);

    return new Promise<NativeMessageEnvelope>((resolve, reject) => {
      const socket = net.createConnection(this.endpoint);
      const decoder = new NativeMessageFrameDecoder(this.maxFrameBytes);
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new NativeMessagingProtocolError("NM_IPC_TIMEOUT", "本机 Named Pipe IPC 请求超时。"));
        }
      }, this.timeoutMs);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.end();
        fn();
      };

      socket.once("connect", () => {
        socket.write(wireBytes);
      });

      socket.on("data", (chunk) => {
        try {
          const replies = decoder.push(Buffer.from(chunk));
          const matched = replies.find((m) => m.id === id || m.id === "err_decode");
          if (matched) {
            finish(() => resolve(matched));
          }
        } catch (err) {
          finish(() => reject(err));
        }
      });

      socket.once("error", (err) => {
        finish(() =>
          reject(
            new NativeMessagingProtocolError(
              "NM_IPC_CONNECTION_ERROR",
              `本机 Named Pipe IPC 连接失败：${sanitizeDisplayText(err.message, 200)}`,
            ),
          ),
        );
      });

      socket.once("close", () => {
        if (!settled) {
          finish(() =>
            reject(new NativeMessagingProtocolError("NM_IPC_CLOSED", "IPC 连接在收到响应前关闭。")),
          );
        }
      });
    });
  }
}
