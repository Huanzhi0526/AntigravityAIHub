import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  type FlowImageExhaustionGuidance,
  type FlowImageModelQuotaSnapshot,
  type FlowImageOfficialCapReference,
  type FlowImagePoolMembership,
  type FlowImageQuotaServerRemainingStatus,
  type FlowImageQuotaSummary,
  type FlowImageRetainedQueueItem,
  type FlowImageRetainedQueueStatus,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { assertFlowArgsMatchRealContract } from "./command-contract.js";
import { GFLOW_BASELINE_VERSION, normalizeFlowImageModelAlias } from "./constants.js";
import {
  inspectFlowImageBytes,
  type FlowImageInspectOptions,
  type FlowImageInspectionResult,
} from "./image-inspector.js";

/**
 * Google Flow 官方图片配额规则说明（R14 / #62）
 * 来源：https://support.google.com/flow/answer/16729550?hl=en
 * - 图片生成与放大目前为 0 积分，按模型每日限次计量，部分模型共享同一每日池。
 * - 重置规则为「首次使用该模型/共享池后满 24 小时滚动重置」，绝不按本地午夜推断。
 * - 额度耗尽后无官方购买额外图片积分路径，严禁私自切换模型或回退 Gemini Developer API。
 */
export const FLOW_IMAGE_QUOTA_DOCS_URL = "https://support.google.com/flow/answer/16729550?hl=en";

export const FLOW_IMAGE_ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;

export const FLOW_IMAGE_RESET_RULE_SUMMARY =
  "自首次使用对应模型或共享池起满 24 小时滚动重置（绝不按本地午夜推断）。官方上限仅作参考，不可用“参考上限 - 本机记录”冒充跨设备服务端余量。";

export const FLOW_IMAGE_NO_EXTRA_PURCHASE_NOTE =
  "额度耗尽时无官方使用 Flow 积分或通用 AI 积分购买额外图片的路径；Hub 会保留待生队列，仅展示其他已授权且有独立额度的模型供本人选择，绝不私自换模型或切换 Gemini API。";

export const FLOW_IMAGE_REAL_ASPECT_RATIOS = Object.freeze([
  "9:16",
  "16:9",
  "1:1",
  "4:3",
  "3:4",
  "8:1",
  "4:1",
  "21:9",
  "3:2",
  "5:4",
  "1:8",
  "1:4",
  "2:3",
  "4:5",
] as const);

export const FLOW_IMAGE_REAL_RESOLUTIONS = Object.freeze(["1k", "2k"] as const);

export const FLOW_IMAGE_REAL_CLI_MODELS = Object.freeze([
  "nano2",
  "nano21",
  "nano2.1",
  "nano-2.1",
  "nano2-lite",
  "nano3",
  "nano-3",
] as const);

export type FlowImageRealCliModel = (typeof FLOW_IMAGE_REAL_CLI_MODELS)[number];

export interface FlowImageModelQuotaRule {
  readonly modelId: string;
  readonly cliModelArg: FlowImageRealCliModel | null;
  readonly supportedInGflow0124: boolean;
  readonly label: string;
  readonly aliases: readonly string[];
  readonly sharedPoolId: string;
  readonly sharedPoolLabel: string;
  readonly poolMembership: FlowImagePoolMembership;
  readonly zeroCreditVerified: boolean;
  readonly zeroCreditSourceUrl: string;
  readonly officialCapReference: FlowImageOfficialCapReference;
}

/**
 * R14 (#62) 权威图片模型配额目录：
 * - `nano-banana` (CLI `nano2`) 与 `nano2-lite` 共享标准 Nano Banana 池，明确标为共享池。
 * - `nano-banana-pro` (CLI `nano3`) 与 `nano2.1` 拥有各自独立参考池，以便某池耗尽时供用户手动切换。
 * - `imagen-4` 仅保留历史目录标识，如实标注不在 `gflow-cli 0.124.0` `--model` 枚举内（严禁偷偷映射成其他模型）。
 */
export const FLOW_IMAGE_MODEL_QUOTA_RULES: readonly FlowImageModelQuotaRule[] = Object.freeze([
  {
    modelId: "nano-banana",
    cliModelArg: "nano2",
    supportedInGflow0124: true,
    label: "Nano Banana（nano2）",
    aliases: ["nano-banana", "nano banana", "nano_banana", "nano2", "flow-image-default"],
    sharedPoolId: "nano_banana_standard_pool",
    sharedPoolLabel: "Nano Banana 标准共享池",
    poolMembership: "shared",
    zeroCreditVerified: true,
    zeroCreditSourceUrl: FLOW_IMAGE_QUOTA_DOCS_URL,
    officialCapReference: {
      capPer24h: null,
      resolutionNote: "1K/2K 依账号档位而定",
      tierNote: "与 nano2-lite 共享每日滚动池；具体上限以 Flow 账号档位与官方页为准",
      label: "参考上限随账号档位公布（非个人余量）",
    },
  },
  {
    modelId: "nano2-lite",
    cliModelArg: "nano2-lite",
    supportedInGflow0124: true,
    label: "Nano Banana Lite（nano2-lite）",
    aliases: ["nano2-lite", "nano-2-lite"],
    sharedPoolId: "nano_banana_standard_pool",
    sharedPoolLabel: "Nano Banana 标准共享池",
    poolMembership: "shared",
    zeroCreditVerified: true,
    zeroCreditSourceUrl: FLOW_IMAGE_QUOTA_DOCS_URL,
    officialCapReference: {
      capPer24h: null,
      resolutionNote: "1K/2K 依账号档位而定",
      tierNote: "与 Nano Banana 共享每日滚动池；具体上限以 Flow 账号档位与官方页为准",
      label: "参考上限随账号档位公布（非个人余量）",
    },
  },
  {
    modelId: "nano-banana-pro",
    cliModelArg: "nano3",
    supportedInGflow0124: true,
    label: "Nano Banana Pro（nano3）",
    aliases: ["nano-banana-pro", "nano banana pro", "nano_banana_pro", "nano3", "nano-3", "nano_banana_3"],
    sharedPoolId: "nano_banana_pro_pool",
    sharedPoolLabel: "Nano Banana Pro 独立池",
    poolMembership: "standalone",
    zeroCreditVerified: true,
    zeroCreditSourceUrl: FLOW_IMAGE_QUOTA_DOCS_URL,
    officialCapReference: {
      capPer24h: null,
      resolutionNote: "1K/2K 依账号档位而定",
      tierNote: "独立每日滚动池（不与 nano2/nano2-lite 混算）；具体上限以官方页为准",
      label: "参考上限随账号档位公布（非个人余量）",
    },
  },
  {
    modelId: "nano2.1",
    cliModelArg: "nano2.1",
    supportedInGflow0124: true,
    label: "Nano Banana 2.1（nano2.1）",
    aliases: ["nano2.1", "nano21", "nano-2.1"],
    sharedPoolId: "nano_banana_2_1_pool",
    sharedPoolLabel: "Nano Banana 2.1 独立池",
    poolMembership: "standalone",
    zeroCreditVerified: true,
    zeroCreditSourceUrl: FLOW_IMAGE_QUOTA_DOCS_URL,
    officialCapReference: {
      capPer24h: null,
      resolutionNote: "1K/2K 依账号档位而定",
      tierNote: "独立每日滚动池；具体上限以 Flow 账号档位与官方页为准",
      label: "参考上限随账号档位公布（非个人余量）",
    },
  },
  {
    modelId: "imagen-4",
    cliModelArg: null,
    supportedInGflow0124: false,
    label: "Imagen 4（0.124.0 未列出）",
    aliases: ["imagen-4", "imagen 4", "imagen_4", "imagen-3", "imagen 3", "imagen_3"],
    sharedPoolId: "imagen_4_pool",
    sharedPoolLabel: "Imagen 独立参考池（CLI 未核实）",
    poolMembership: "standalone",
    zeroCreditVerified: false,
    zeroCreditSourceUrl: FLOW_IMAGE_QUOTA_DOCS_URL,
    officialCapReference: {
      capPer24h: null,
      resolutionNote: "gflow-cli 0.124.0 未暴露此模型参数",
      tierNote: "不可自动替换为 Nano Banana 或 Gemini API",
      label: "未在当前 CLI 契约中核实",
    },
  },
]);

const RULE_BY_ALIAS = new Map<string, FlowImageModelQuotaRule>();
for (const rule of FLOW_IMAGE_MODEL_QUOTA_RULES) {
  RULE_BY_ALIAS.set(rule.modelId.toLowerCase(), rule);
  for (const alias of rule.aliases) {
    RULE_BY_ALIAS.set(alias.toLowerCase(), rule);
  }
}

const SHELL_META_RE = /[;&|`$<>\r\n\u0000-\u001F\u007F]/;
const PAID_PROVIDER_RE = /(?:gemini[-_]?api|developer[-_]?api|paid[-_]?api|openai|vertex[-_]?ai|--api-key)/i;
const REAL_ASPECT_SET = new Set<string>(FLOW_IMAGE_REAL_ASPECT_RATIOS);
const REAL_RESOLUTION_SET = new Set<string>(FLOW_IMAGE_REAL_RESOLUTIONS);

export function getFlowImageModelQuotaRule(modelId: string): FlowImageModelQuotaRule | null {
  const raw = modelId.trim().toLowerCase();
  if (!raw) return null;
  const direct = RULE_BY_ALIAS.get(raw);
  if (direct) return direct;
  const normalized = normalizeFlowImageModelAlias(raw);
  return RULE_BY_ALIAS.get(normalized.toLowerCase()) ?? null;
}

export function isFlowImageModelZeroCreditVerified(modelId: string): boolean {
  const rule = getFlowImageModelQuotaRule(modelId);
  return Boolean(rule?.zeroCreditVerified && rule.supportedInGflow0124);
}

/**
 * 严格按「首次使用时间 + 24 小时」计算滚动重置时间戳；
 * 绝不使用本地午夜或 UTC 午夜作为重置时间。
 */
export function computeRolling24hResetAt(firstUsedAtIso: string): string {
  const ms = Date.parse(firstUsedAtIso);
  if (!Number.isFinite(ms)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "首次使用时间格式非法，无法计算 24 小时滚动重置时间。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请传入有效的 ISO-8601 时间戳。",
    });
  }
  return new Date(ms + FLOW_IMAGE_ROLLING_WINDOW_MS).toISOString();
}

export function resolveRealGflowImageModelArg(modelId: string): FlowImageRealCliModel {
  const rule = getFlowImageModelQuotaRule(modelId);
  if (!rule || !rule.supportedInGflow0124 || !rule.cliModelArg) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `模型「${sanitizeDisplayText(modelId, 48)}」不在真实 gflow-cli ${GFLOW_BASELINE_VERSION} 的图片模型支持列表中（支持：${FLOW_IMAGE_REAL_CLI_MODELS.join(" / ")}）；严禁私自替换为其他模型或切换 Gemini API。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择 gflow-cli 0.124.0 真实支持的 Flow 图片模型（nano2 / nano2-lite / nano3 / nano2.1）。",
    });
  }
  return rule.cliModelArg;
}

export interface BuildRealFlowImageArgvInput {
  mode: "t2i" | "i2i";
  prompt: string;
  modelId: string;
  aspectRatio: string;
  outDir: string;
  referencePaths?: readonly string[];
  resolution?: "1k" | "2k";
  profile?: string;
}

/**
 * 严格构造符合 R03 实测 `gflow-cli 0.124.0` 契约的单张图片命令：
 * - 提示词为位置参数（绝不使用 `--prompt`）。
 * - 强制锁定 `--provider flow` 与 `--count 1`。
 * - 使用 `--out <DIR>`（绝不使用 `-o`/`--output` 传路径）。
 * - 零 `--max-credits`、零 `--pool`、零 `--item-index`、零 `--idempotency-key`、零 `image quote`。
 * - 构造后强制经过 R03 `assertFlowArgsMatchRealContract(argv)` 校验。
 */
export function buildRealFlowImageArgv(input: BuildRealFlowImageArgvInput): string[] {
  const cleanPrompt = input.prompt.replace(SHELL_META_RE, " ").trim();
  if (!cleanPrompt) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "Flow 生图提示词不能为空。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请输入画面描述后重试。",
    });
  }
  if (PAID_PROVIDER_RE.test(cleanPrompt)) {
    // Only block explicit CLI flag injection attempts inside prompt if formatted like `--api-key`
    if (/--api-key/i.test(cleanPrompt)) {
      throw new HubError({
        code: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
        message: "检测到非法 API 密钥参数，已拦截执行。",
        retryable: false,
        possibleCharge: false,
        nextAction: "仅允许使用 Flow 渠道提示词。",
      });
    }
  }

  const cliModel = resolveRealGflowImageModelArg(input.modelId);
  const aspect = input.aspectRatio.trim();
  if (!REAL_ASPECT_SET.has(aspect)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `不支持的图片画幅比例「${sanitizeDisplayText(aspect, 24)}」（真实 0.124.0 支持：${FLOW_IMAGE_REAL_ASPECT_RATIOS.join(" / ")}）。`,
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择受支持的比例后重试。",
    });
  }

  const outDir = input.outDir.trim();
  if (!outDir || SHELL_META_RE.test(outDir)) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "输出目录非法，无法构造 Flow 图片命令。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请提供有效的本地输出目录。",
    });
  }

  const refs = (input.referencePaths ?? []).map((p) => p.trim()).filter(Boolean);
  if (input.mode === "i2i" && refs.length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: "参考生图（image i2i）至少需要 1 张已授权参考图。",
      retryable: false,
      possibleCharge: false,
      nextAction: "请选择本地参考图或改用文生图（image t2i）。",
    });
  }

  const argv: string[] = ["image", input.mode, cleanPrompt];

  if (input.mode === "i2i") {
    for (const refPath of refs) {
      if (SHELL_META_RE.test(refPath)) {
        throw new HubError({
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: "参考图路径包含非法控制字符或 Shell 元字符。",
          retryable: false,
          possibleCharge: false,
          nextAction: "请移除特殊字符后重试。",
        });
      }
      argv.push("--ref", refPath);
    }
  }

  argv.push(
    "--provider",
    "flow",
    "--model",
    cliModel,
    "--aspect",
    aspect,
    "--count",
    "1",
    "--out",
    outDir,
  );

  if (input.resolution) {
    const resNorm = input.resolution.toLowerCase();
    if (!REAL_RESOLUTION_SET.has(resNorm)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `不支持的图片分辨率「${sanitizeDisplayText(input.resolution, 16)}」（0.124.0 仅支持 1k / 2k）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请选择 1k 或 2k 分辨率。",
      });
    }
    argv.push("--resolution", resNorm);
  }

  if (input.profile && input.profile.trim()) {
    const cleanProfile = input.profile.trim();
    if (SHELL_META_RE.test(cleanProfile)) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "Flow profile 名称包含非法字符。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用合法隔离 profile 名称。",
      });
    }
    argv.push("--profile", cleanProfile);
  }

  argv.push("--json");

  // Hard gate against R03 verified real 0.124.0 contract!
  assertFlowArgsMatchRealContract(argv);

  return argv;
}

/**
 * 核验已保存图片容器格式（PNG/JPEG/WebP 魔数）、尺寸、SHA-256 与非重复性。
 */
export function verifySavedFlowImage(
  bytes: Uint8Array,
  options: FlowImageInspectOptions = {},
): FlowImageInspectionResult {
  return inspectFlowImageBytes(bytes, options);
}

interface StoredQuotaPoolRow {
  shared_pool_id: string;
  first_used_at: string | null;
  window_resets_at: string | null;
  local_recorded_count: number;
  server_confirmed_remaining: number | null;
  server_remaining_status: FlowImageQuotaServerRemainingStatus;
  exhausted: number;
  exhausted_reason: string | null;
  updated_at: string;
}

interface StoredBatchItemRow {
  queue_item_id: string;
  batch_id: string;
  step_id: string;
  item_index: number;
  total_items: number;
  model_id: string;
  aspect_ratio: string;
  mode: "t2i" | "i2i";
  prompt_summary: string;
  status: FlowImageRetainedQueueStatus;
  remote_id: string | null;
  relative_path: string | null;
  sha256: string | null;
  format: string | null;
  width: number | null;
  height: number | null;
  updated_at: string;
}

function resolveConnection(dbOrConn: HubDatabase | DatabaseSync): DatabaseSync {
  return "getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function"
    ? dbOrConn.getConnection()
    : (dbOrConn as DatabaseSync);
}

/**
 * R14 (#62): 幂等初始化 Flow 图片配额与待生队列表（不修改 src/storage/migrations.ts）。
 */
export function ensureFlowImageQuotaSchema(dbOrConn: HubDatabase | DatabaseSync): void {
  const conn = resolveConnection(dbOrConn);
  conn.exec(`
    CREATE TABLE IF NOT EXISTS flow_image_model_quotas (
      shared_pool_id TEXT PRIMARY KEY,
      first_used_at TEXT NULL,
      window_resets_at TEXT NULL,
      local_recorded_count INTEGER NOT NULL DEFAULT 0,
      server_confirmed_remaining INTEGER NULL,
      server_remaining_status TEXT NOT NULL DEFAULT 'unknown_unreported'
        CHECK(server_remaining_status IN ('unknown_unreported', 'reported')),
      exhausted INTEGER NOT NULL DEFAULT 0,
      exhausted_reason TEXT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS flow_image_batch_items (
      queue_item_id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      item_index INTEGER NOT NULL,
      total_items INTEGER NOT NULL,
      model_id TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('t2i', 'i2i')),
      prompt_summary TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('saved', 'paused_quota_exhausted', 'paused_disconnected', 'pending_reconcile')),
      remote_id TEXT NULL,
      relative_path TEXT NULL,
      sha256 TEXT NULL,
      format TEXT NULL,
      width INTEGER NULL,
      height INTEGER NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (batch_id, step_id)
    );

    CREATE INDEX IF NOT EXISTS idx_flow_image_batch_items_batch
      ON flow_image_batch_items (batch_id, item_index ASC);

    CREATE INDEX IF NOT EXISTS idx_flow_image_batch_items_status
      ON flow_image_batch_items (status, updated_at DESC);
  `);
}

function mapBatchRow(row: StoredBatchItemRow): FlowImageRetainedQueueItem {
  return {
    queueItemId: row.queue_item_id,
    batchId: row.batch_id,
    stepId: row.step_id,
    itemIndex: Number(row.item_index),
    totalItems: Number(row.total_items),
    modelId: row.model_id,
    aspectRatio: row.aspect_ratio,
    mode: row.mode,
    promptSummary: row.prompt_summary,
    status: row.status,
    remoteId: row.remote_id,
    relativePath: row.relative_path,
    sha256: row.sha256,
    format: row.format,
    width: row.width !== null ? Number(row.width) : null,
    height: row.height !== null ? Number(row.height) : null,
    updatedAt: row.updated_at,
  };
}

export interface FlowImageQuotaManagerOptions {
  db: HubDatabase;
  now?: () => Date;
  capOverrides?: Partial<Record<string, number>>;
}

export class FlowImageQuotaManager {
  private readonly db: HubDatabase;
  private readonly now: () => Date;
  private readonly capOverrides: Partial<Record<string, number>>;

  constructor(options: FlowImageQuotaManagerOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
    this.capOverrides = options.capOverrides ?? {};
    ensureFlowImageQuotaSchema(this.db);
  }

  private isWindowExpired(resetsAtIso: string | null, nowMs: number): boolean {
    if (!resetsAtIso) return true;
    const resetMs = Date.parse(resetsAtIso);
    if (!Number.isFinite(resetMs)) return true;
    return nowMs >= resetMs;
  }

  private getPoolRow(poolId: string): StoredQuotaPoolRow | undefined {
    return this.db
      .getConnection()
      .prepare("SELECT * FROM flow_image_model_quotas WHERE shared_pool_id = ?")
      .get(poolId) as StoredQuotaPoolRow | undefined;
  }

  /**
   * 记录 1 张本机图片生成使用：
   * - 按共享池维度累计本机 24 小时记录数。
   * - 首次使用开启 `firstUsedAt + 24h` 滚动窗口（绝不按本地午夜清零）。
   * - 绝不用 `cap - localCount` 伪造跨设备 `serverConfirmedRemaining`；仅当服务端明确返回时才标记 `reported`。
   */
  recordImageUsage(params: {
    modelId: string;
    count?: number;
    usedAt?: string;
    serverConfirmedRemaining?: number | null;
  }): FlowImageModelQuotaSnapshot {
    const rule = getFlowImageModelQuotaRule(params.modelId);
    if (!rule) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未知图片模型「${sanitizeDisplayText(params.modelId, 48)}」，无法登记 24 小时配额。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用已登记的 Flow 图片模型。",
      });
    }

    const usedAtDate = params.usedAt ? new Date(params.usedAt) : this.now();
    const usedAtMs = usedAtDate.getTime();
    const usedAtIso = usedAtDate.toISOString();
    const delta = Math.max(1, Math.floor(params.count ?? 1));

    const hasServerRemaining =
      typeof params.serverConfirmedRemaining === "number" &&
      Number.isFinite(params.serverConfirmedRemaining) &&
      params.serverConfirmedRemaining >= 0;

    this.db.runInTransaction((tx) => {
      const existing = tx
        .prepare("SELECT * FROM flow_image_model_quotas WHERE shared_pool_id = ?")
        .get(rule.sharedPoolId) as StoredQuotaPoolRow | undefined;

      const expired = !existing || this.isWindowExpired(existing.window_resets_at, usedAtMs);
      const firstUsedAt = expired ? usedAtIso : existing.first_used_at ?? usedAtIso;
      const windowResetsAt = computeRolling24hResetAt(firstUsedAt);
      const nextCount = (expired ? 0 : Number(existing.local_recorded_count)) + delta;

      const nextServerRemaining = hasServerRemaining
        ? Math.floor(params.serverConfirmedRemaining!)
        : expired
          ? null
          : existing.server_confirmed_remaining;
      const nextServerStatus: FlowImageQuotaServerRemainingStatus = hasServerRemaining
        ? "reported"
        : expired
          ? "unknown_unreported"
          : existing.server_remaining_status;
      const nextExhausted = expired
        ? hasServerRemaining && nextServerRemaining === 0
          ? 1
          : 0
        : hasServerRemaining && nextServerRemaining === 0
          ? 1
          : existing.exhausted;
      const nextExhaustedReason =
        nextExhausted === 1
          ? existing && !expired && existing.exhausted_reason
            ? existing.exhausted_reason
            : "服务端已确认该池剩余次数为 0"
          : null;

      tx.prepare(
        `INSERT INTO flow_image_model_quotas (
          shared_pool_id, first_used_at, window_resets_at, local_recorded_count,
          server_confirmed_remaining, server_remaining_status, exhausted, exhausted_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shared_pool_id) DO UPDATE SET
          first_used_at = excluded.first_used_at,
          window_resets_at = excluded.window_resets_at,
          local_recorded_count = excluded.local_recorded_count,
          server_confirmed_remaining = excluded.server_confirmed_remaining,
          server_remaining_status = excluded.server_remaining_status,
          exhausted = excluded.exhausted,
          exhausted_reason = excluded.exhausted_reason,
          updated_at = excluded.updated_at`,
      ).run(
        rule.sharedPoolId,
        firstUsedAt,
        windowResetsAt,
        nextCount,
        nextServerRemaining,
        nextServerStatus,
        nextExhausted,
        nextExhaustedReason,
        usedAtIso,
      );
    });

    return this.getModelSnapshot(rule.modelId, usedAtDate);
  }

  /**
   * 标记某模型/共享池已耗尽（保留待生队列，绝不换模型或切换 Gemini API）。
   */
  markModelExhausted(params: {
    modelId: string;
    reason?: string;
    at?: string;
    serverConfirmedRemaining?: number | null;
  }): FlowImageModelQuotaSnapshot {
    const rule = getFlowImageModelQuotaRule(params.modelId);
    if (!rule) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未知图片模型「${sanitizeDisplayText(params.modelId, 48)}」。`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请使用已登记的 Flow 图片模型。",
      });
    }

    const atDate = params.at ? new Date(params.at) : this.now();
    const atIso = atDate.toISOString();
    const reasonText = sanitizeDisplayText(
      params.reason ?? "已触发该模型/共享池 24 小时滚动次数上限，待生队列已保留。",
      200,
    );

    const hasServerRemaining =
      typeof params.serverConfirmedRemaining === "number" &&
      Number.isFinite(params.serverConfirmedRemaining) &&
      params.serverConfirmedRemaining >= 0;

    this.db.runInTransaction((tx) => {
      const existing = tx
        .prepare("SELECT * FROM flow_image_model_quotas WHERE shared_pool_id = ?")
        .get(rule.sharedPoolId) as StoredQuotaPoolRow | undefined;
      const expired = !existing || this.isWindowExpired(existing.window_resets_at, atDate.getTime());
      const firstUsedAt = expired ? atIso : existing.first_used_at ?? atIso;
      const windowResetsAt = computeRolling24hResetAt(firstUsedAt);
      const localCount = expired ? 0 : Number(existing.local_recorded_count);
      const serverRemaining = hasServerRemaining
        ? Math.floor(params.serverConfirmedRemaining!)
        : null;
      const serverStatus: FlowImageQuotaServerRemainingStatus = hasServerRemaining
        ? "reported"
        : "unknown_unreported";

      tx.prepare(
        `INSERT INTO flow_image_model_quotas (
          shared_pool_id, first_used_at, window_resets_at, local_recorded_count,
          server_confirmed_remaining, server_remaining_status, exhausted, exhausted_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(shared_pool_id) DO UPDATE SET
          first_used_at = excluded.first_used_at,
          window_resets_at = excluded.window_resets_at,
          local_recorded_count = excluded.local_recorded_count,
          server_confirmed_remaining = excluded.server_confirmed_remaining,
          server_remaining_status = excluded.server_remaining_status,
          exhausted = 1,
          exhausted_reason = excluded.exhausted_reason,
          updated_at = excluded.updated_at`,
      ).run(
        rule.sharedPoolId,
        firstUsedAt,
        windowResetsAt,
        localCount,
        serverRemaining,
        serverStatus,
        reasonText,
        atIso,
      );
    });

    return this.getModelSnapshot(rule.modelId, atDate);
  }

  getModelSnapshot(modelId: string, nowDate?: Date): FlowImageModelQuotaSnapshot {
    const refDate = nowDate ?? this.now();
    const nowMs = refDate.getTime();
    const rule = getFlowImageModelQuotaRule(modelId) ?? FLOW_IMAGE_MODEL_QUOTA_RULES[0]!;
    const row = this.getPoolRow(rule.sharedPoolId);
    const active = Boolean(row && !this.isWindowExpired(row.window_resets_at, nowMs));

    const capOverride = this.capOverrides[rule.modelId] ?? this.capOverrides[rule.sharedPoolId];
    const officialCapReference: FlowImageOfficialCapReference =
      capOverride !== undefined
        ? {
            ...rule.officialCapReference,
            capPer24h: capOverride,
            label: `参考上限约 ${capOverride} 张 / 24h（仅作参考，非个人余量）`,
          }
        : rule.officialCapReference;

    return {
      modelId: rule.modelId,
      cliModelArg: rule.cliModelArg,
      supportedInGflow0124: rule.supportedInGflow0124,
      label: rule.label,
      sharedPoolId: rule.sharedPoolId,
      sharedPoolLabel: rule.sharedPoolLabel,
      poolMembership: rule.poolMembership,
      zeroCreditVerified: rule.zeroCreditVerified,
      zeroCreditSourceUrl: rule.zeroCreditSourceUrl,
      officialCapReference,
      local24hRecordedCount: active && row ? Number(row.local_recorded_count) : 0,
      firstUsedInWindowAt: active && row ? row.first_used_at : null,
      windowResetsAt: active && row ? row.window_resets_at : null,
      windowResetBasis: "rolling_24h_from_first_use",
      windowActive: active,
      // 诚实边界：绝不用 cap - localCount 伪造跨设备剩余
      serverConfirmedRemaining:
        active && row && row.server_remaining_status === "reported"
          ? row.server_confirmed_remaining
          : null,
      serverRemainingStatus:
        active && row && row.server_remaining_status === "reported"
          ? "reported"
          : "unknown_unreported",
      exhausted: active && row ? Boolean(row.exhausted) : false,
      exhaustedReason: active && row && row.exhausted ? row.exhausted_reason : null,
    };
  }

  /**
   * 额度耗尽指引：保留待生队列，仅列出已授权且位于独立额度池、未耗尽的备选模型。
   * 绝不自动换模型，绝不回退 Gemini Developer API。
   */
  buildExhaustionGuidance(params: {
    exhaustedModelId: string;
    authorizedModels?: readonly string[];
    nowDate?: Date;
  }): FlowImageExhaustionGuidance {
    const refDate = params.nowDate ?? this.now();
    const targetSnap = this.getModelSnapshot(params.exhaustedModelId, refDate);
    const authorizedSet = params.authorizedModels
      ? new Set(
          params.authorizedModels.map((m) => {
            const rule = getFlowImageModelQuotaRule(m);
            return rule ? rule.modelId : m.trim().toLowerCase();
          }),
        )
      : null;

    const independentAlternativeModels = FLOW_IMAGE_MODEL_QUOTA_RULES.filter((rule) => {
      if (!rule.supportedInGflow0124) return false;
      if (rule.sharedPoolId === targetSnap.sharedPoolId) return false;
      if (authorizedSet && !authorizedSet.has(rule.modelId)) return false;
      const snap = this.getModelSnapshot(rule.modelId, refDate);
      return !snap.exhausted;
    }).map((rule) => {
      const snap = this.getModelSnapshot(rule.modelId, refDate);
      return {
        modelId: rule.modelId,
        label: rule.label,
        sharedPoolId: rule.sharedPoolId,
        sharedPoolLabel: rule.sharedPoolLabel,
        windowResetsAt: snap.windowResetsAt,
        serverRemainingStatus: snap.serverRemainingStatus,
      };
    });

    const resetTip = targetSnap.windowResetsAt
      ? `预计滚动重置时间：${targetSnap.windowResetsAt}（首次使用后 24 小时，非本地午夜）`
      : "尚未记录本机滚动窗口起点";

    const altTip =
      independentAlternativeModels.length > 0
        ? `可由本人手动改选的独立额度模型：${independentAlternativeModels.map((m) => m.label).join("、")}`
        : "当前暂无其他已授权且有独立额度的模型";

    return {
      exhaustedModelId: targetSnap.modelId,
      sharedPoolId: targetSnap.sharedPoolId,
      exhaustedAction: "retain_queue_offer_independent_models",
      autoSwitchModel: false,
      autoFallbackGeminiApi: false,
      extraPurchasePathAvailable: false,
      independentAlternativeModels,
      message: `${targetSnap.label}（${targetSnap.sharedPoolLabel}）额度已耗尽，待生队列已原样保留。${resetTip}。${altTip}。绝不私自换模型、不切 Gemini API、无官方买积分续量路径。`,
    };
  }

  upsertBatchItem(params: {
    batchId: string;
    stepId: string;
    itemIndex: number;
    totalItems: number;
    modelId: string;
    aspectRatio: string;
    mode: "t2i" | "i2i";
    promptSummary: string;
    status: FlowImageRetainedQueueStatus;
    remoteId?: string | null;
    relativePath?: string | null;
    sha256?: string | null;
    format?: string | null;
    width?: number | null;
    height?: number | null;
    updatedAt?: string;
  }): FlowImageRetainedQueueItem {
    const nowIso = params.updatedAt ?? this.now().toISOString();
    const conn = this.db.getConnection();
    const existing = conn
      .prepare("SELECT queue_item_id FROM flow_image_batch_items WHERE batch_id = ? AND step_id = ?")
      .get(params.batchId, params.stepId) as { queue_item_id: string } | undefined;
    const queueItemId = existing?.queue_item_id ?? `fiq_${crypto.randomBytes(6).toString("hex")}`;

    conn
      .prepare(
        `INSERT INTO flow_image_batch_items (
          queue_item_id, batch_id, step_id, item_index, total_items, model_id, aspect_ratio,
          mode, prompt_summary, status, remote_id, relative_path, sha256, format, width, height, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(batch_id, step_id) DO UPDATE SET
          item_index = excluded.item_index,
          total_items = excluded.total_items,
          model_id = excluded.model_id,
          aspect_ratio = excluded.aspect_ratio,
          mode = excluded.mode,
          prompt_summary = excluded.prompt_summary,
          status = excluded.status,
          remote_id = excluded.remote_id,
          relative_path = excluded.relative_path,
          sha256 = excluded.sha256,
          format = excluded.format,
          width = excluded.width,
          height = excluded.height,
          updated_at = excluded.updated_at`,
      )
      .run(
        queueItemId,
        params.batchId,
        params.stepId,
        params.itemIndex,
        params.totalItems,
        params.modelId,
        params.aspectRatio,
        params.mode,
        sanitizeDisplayText(params.promptSummary, 160),
        params.status,
        params.remoteId ?? null,
        params.relativePath ? sanitizeDisplayText(params.relativePath, 240) : null,
        params.sha256 ?? null,
        params.format ?? null,
        params.width ?? null,
        params.height ?? null,
        nowIso,
      );

    const saved = conn
      .prepare("SELECT * FROM flow_image_batch_items WHERE batch_id = ? AND step_id = ?")
      .get(params.batchId, params.stepId) as unknown as StoredBatchItemRow;
    return mapBatchRow(saved);
  }

  /**
   * 批次中途失联或耗尽时，保留已保存图片，仅暂停后续未提交项（绝不重跑整批）。
   */
  pauseRemainingBatchItems(params: {
    batchId: string;
    remainingSteps: Array<{
      stepId: string;
      itemIndex: number;
      totalItems: number;
      modelId: string;
      aspectRatio: string;
      mode: "t2i" | "i2i";
      promptSummary: string;
    }>;
    pauseStatus: "paused_quota_exhausted" | "paused_disconnected";
    updatedAt?: string;
  }): FlowImageRetainedQueueItem[] {
    const out: FlowImageRetainedQueueItem[] = [];
    for (const step of params.remainingSteps) {
      const existing = this.db
        .getConnection()
        .prepare("SELECT status FROM flow_image_batch_items WHERE batch_id = ? AND step_id = ?")
        .get(params.batchId, step.stepId) as { status: FlowImageRetainedQueueStatus } | undefined;
      if (existing && (existing.status === "saved" || existing.status === "pending_reconcile")) {
        continue;
      }
      out.push(
        this.upsertBatchItem({
          batchId: params.batchId,
          ...step,
          status: params.pauseStatus,
          updatedAt: params.updatedAt,
        }),
      );
    }
    return out;
  }

  listBatchItems(batchId?: string, limit = 30): FlowImageRetainedQueueItem[] {
    const conn = this.db.getConnection();
    const rows = batchId
      ? (conn
          .prepare(
            "SELECT * FROM flow_image_batch_items WHERE batch_id = ? ORDER BY item_index ASC LIMIT ?",
          )
          .all(batchId, limit) as unknown as StoredBatchItemRow[])
      : (conn
          .prepare(
            "SELECT * FROM flow_image_batch_items ORDER BY updated_at DESC, item_index ASC LIMIT ?",
          )
          .all(limit) as unknown as StoredBatchItemRow[]);
    return rows.map(mapBatchRow);
  }

  getSummary(nowDate?: Date): FlowImageQuotaSummary {
    const refDate = nowDate ?? this.now();
    const models = FLOW_IMAGE_MODEL_QUOTA_RULES.map((rule) =>
      this.getModelSnapshot(rule.modelId, refDate),
    );
    const exhaustedModelIds = models.filter((m) => m.exhausted).map((m) => m.modelId);
    const allItems = this.listBatchItems(undefined, 20);
    const retainedItems = allItems.filter(
      (item) =>
        item.status === "paused_quota_exhausted" ||
        item.status === "paused_disconnected" ||
        item.status === "pending_reconcile",
    );

    return {
      officialRulesUrl: FLOW_IMAGE_QUOTA_DOCS_URL,
      officialZeroCreditActive: true,
      creditPoolRequired: false,
      videoQuoteRequired: false,
      contractVersion: GFLOW_BASELINE_VERSION,
      resetRuleSummary: FLOW_IMAGE_RESET_RULE_SUMMARY,
      models,
      exhaustedModelIds,
      retainedQueueCount: retainedItems.length,
      retainedQueueItems: allItems,
      autoSwitchModelAllowed: false,
      autoFallbackGeminiApiAllowed: false,
      extraPurchasePathAvailable: false,
      noExtraPurchaseNote: FLOW_IMAGE_NO_EXTRA_PURCHASE_NOTE,
    };
  }
}
