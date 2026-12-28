import http from "node:http";
import type {
  PlaygroundAutomationBridge,
  PlaygroundBridgeCapabilities,
  PlaygroundFillAndAttachResult,
  PlaygroundSessionLookupResult,
  PlaygroundSubmitAndReadbackResult,
} from "./auto-playground-driver.js";
import type { PlaygroundDomObservation } from "./step-permit.js";

export const LOOPBACK_PLAYGROUND_BRIDGE_ENV_KEY = "AI_HUB_TEST_LOOPBACK_PLAYGROUND_BRIDGE_URL";

/**
 * Validates that a test bridge URL is STRICTLY bound to loopback `http://127.0.0.1:<port>/...`.
 * Hard-blocks any external domain (including real `aistudio.google.com`), `https:`, credentials,
 * `0.0.0.0`, LAN IPs, or ambiguous hostnames so the production default stays 100% offline-locked.
 */
export function assertStrictLoopbackBridgeUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Loopback Playground bridge URL 格式非法，已硬性拒绝。");
  }
  if (parsed.protocol !== "http:") {
    throw new Error(
      `Loopback Playground bridge 仅允许 http://127.0.0.1 本地测试协议，拒绝协议：${parsed.protocol}`,
    );
  }
  if (parsed.hostname !== "127.0.0.1") {
    throw new Error(
      `Loopback Playground bridge 硬锁定仅允许 127.0.0.1，严禁连接外部或非 loopback 地址：${parsed.hostname}`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Loopback Playground bridge URL 禁止包含认证凭据。");
  }
  const portNum = Number.parseInt(parsed.port, 10);
  if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("Loopback Playground bridge URL 必须显式指定合法本地端口。");
  }
  return parsed;
}

function postLoopbackJson<T>(
  baseUrl: URL,
  actionPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const bodyBuf = Buffer.from(JSON.stringify(payload), "utf-8");
    const basePath = baseUrl.pathname.replace(/\/+$/, "");
    const reqPath = `${basePath}${actionPath.startsWith("/") ? actionPath : `/${actionPath}`}`;

    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number.parseInt(baseUrl.port, 10),
        path: reqPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": String(bodyBuf.byteLength),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
            reject(
              new Error(
                `Loopback bridge HTTP ${res.statusCode ?? 500}: ${text.slice(0, 200)}`,
              ),
            );
            return;
          }
          try {
            resolve(JSON.parse(text) as T);
          } catch (err) {
            reject(
              new Error(
                `Loopback bridge returned invalid JSON: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              ),
            );
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error("Loopback bridge request timed out"));
    });
    req.on("error", (err) => reject(err));
    req.write(bodyBuf);
    req.end();
  });
}

/**
 * Controlled `127.0.0.1`-ONLY loopback HTTP bridge used exclusively by isolated multi-process
 * standalone-server E2E integration tests to drive a real local headless Chromium page serving
 * an offline mock Playground DOM.
 *
 * - Default production servers NEVER instantiate this bridge (`createLoopbackPlaygroundBridgeFromEnv` returns `null`).
 * - `kind` is hard-locked to `"local_mock_chromium"` and `liveOnlineVerified` is hard-locked to `false`,
 *   making it impossible to ever pass the real online autonomy gatekeeper!
 */
export class LoopbackHttpPlaygroundBridge implements PlaygroundAutomationBridge {
  readonly id = "loopback-127-0-0-1-mock-playground";
  readonly kind = "local_mock_chromium" as const;
  readonly liveOnlineVerified = false as const;

  private readonly baseUrl: URL;
  private readonly timeoutMs: number;

  constructor(endpointUrl: string, options?: { timeoutMs?: number }) {
    this.baseUrl = assertStrictLoopbackBridgeUrl(endpointUrl);
    this.timeoutMs = options?.timeoutMs ?? 15_000;
  }

  getCapabilities(): PlaygroundBridgeCapabilities {
    return {
      connected: true,
      permitBindingReliable: true,
      antiDuplicateGuardAvailable: true,
      description:
        "受控本地 127.0.0.1 离线模拟 Playground 浏览器桥接（仅限隔离多进程测试，非真实在线 aistudio.google.com）",
    };
  }

  async observePage(params: {
    permitId: string;
    permitNonce: string;
    stage: "pre_upload" | "pre_submit" | "reconcile";
  }): Promise<PlaygroundDomObservation> {
    return postLoopbackJson<PlaygroundDomObservation>(
      this.baseUrl,
      "/observe",
      {
        permitId: params.permitId,
        permitNonce: params.permitNonce,
        stage: params.stage,
      },
      this.timeoutMs,
    );
  }

  async fillAndAttach(params: {
    permitId: string;
    permitNonce: string;
    targetModel: string;
    promptText: string;
    attachmentRealPaths: string[];
    attachmentSha256List: string[];
  }): Promise<PlaygroundFillAndAttachResult> {
    return postLoopbackJson<PlaygroundFillAndAttachResult>(
      this.baseUrl,
      "/fill",
      {
        permitId: params.permitId,
        permitNonce: params.permitNonce,
        targetModel: params.targetModel,
        promptText: params.promptText,
        attachmentRealPaths: params.attachmentRealPaths,
        attachmentSha256List: params.attachmentSha256List,
      },
      this.timeoutMs,
    );
  }

  async submitAndReadback(params: {
    permitId: string;
    permitNonce: string;
    antiDuplicateLockKey: string;
    targetModel: string;
    expectedVariationCount: number;
    onBeforeClickSubmit: () => Promise<void>;
  }): Promise<PlaygroundSubmitAndReadbackResult> {
    // CRITICAL: Lock permit & persist pre-send reconciliation attempt BEFORE triggering browser Run click!
    await params.onBeforeClickSubmit();
    try {
      return await postLoopbackJson<PlaygroundSubmitAndReadbackResult>(
        this.baseUrl,
        "/submit",
        {
          permitId: params.permitId,
          permitNonce: params.permitNonce,
          antiDuplicateLockKey: params.antiDuplicateLockKey,
          targetModel: params.targetModel,
          expectedVariationCount: params.expectedVariationCount,
        },
        this.timeoutMs,
      );
    } catch (error) {
      return {
        status: "disconnected_after_submit",
        remoteSessionRef: null,
        reason: `Loopback mock bridge disconnected after submit lock: ${
          error instanceof Error ? error.message : String(error)
        }`,
        submitClickCount: 1,
      };
    }
  }

  async lookupExistingSessionResult(params: {
    permitId: string;
    permitNonce: string | null;
    remoteSessionRef: string | null;
    expectedAccountAlias: string;
    targetModel: string;
  }): Promise<PlaygroundSessionLookupResult> {
    try {
      return await postLoopbackJson<PlaygroundSessionLookupResult>(
        this.baseUrl,
        "/lookup",
        {
          permitId: params.permitId,
          permitNonce: params.permitNonce,
          remoteSessionRef: params.remoteSessionRef,
          expectedAccountAlias: params.expectedAccountAlias,
          targetModel: params.targetModel,
        },
        this.timeoutMs,
      );
    } catch (error) {
      return {
        state: "unknown",
        remoteSessionRef: params.remoteSessionRef,
        note: `Loopback bridge lookup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
}

/**
 * Factory for standalone MCP server startup:
 * - Returns `null` by default (production stays 100% `bridge = null`, `autoRunEnabled = false`, `handoff_required`).
 * - ONLY mounts `LoopbackHttpPlaygroundBridge` when `AI_HUB_TEST_LOOPBACK_PLAYGROUND_BRIDGE_URL`
 *   is explicitly provided AND passes strict `http://127.0.0.1:<port>` validation.
 */
export function createLoopbackPlaygroundBridgeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LoopbackHttpPlaygroundBridge | null {
  const raw = env[LOOPBACK_PLAYGROUND_BRIDGE_ENV_KEY]?.trim();
  if (!raw) {
    return null;
  }
  return new LoopbackHttpPlaygroundBridge(raw);
}
