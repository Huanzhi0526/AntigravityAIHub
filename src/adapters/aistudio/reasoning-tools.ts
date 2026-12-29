import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_REASONING_CATEGORY_LABELS,
  AI_STUDIO_REASONING_MODE_LABELS,
  AI_STUDIO_REASONING_PARAM_LABELS,
  AI_STUDIO_REASONING_ROUTE_LABELS,
  AI_STUDIO_REASONING_TOOL_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioDecisionMatrixMode,
  type AiStudioOverviewDetail,
  type AiStudioReasoningCitation,
  type AiStudioReasoningConfigInput,
  type AiStudioReasoningCriterion,
  type AiStudioReasoningExecutionOrigin,
  type AiStudioReasoningExecutionRoute,
  type AiStudioReasoningExportResult,
  type AiStudioReasoningMode,
  type AiStudioReasoningModelCategory,
  type AiStudioReasoningModelSpec,
  type AiStudioReasoningParamId,
  type AiStudioReasoningRunDetail,
  type AiStudioReasoningRunSummary,
  type AiStudioReasoningToolId,
  type AiStudioReconciledToolConfig,
  type AiStudioStrippedItem,
  type AiStudioToolProposal,
  type AiStudioToolProposalInput,
  type AiStudioBillingState,
} from "../../shared/index.js";
import { assertNoSensitiveLeakage, buildPromptPreview } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// V23 (#43): Model Capability Matrix — clearly separating general_reasoning vs dedicated_decision
export const AISTUDIO_REASONING_MODELS: Readonly<Record<string, AiStudioReasoningModelSpec>> = {
  "gemini-2.5-pro": {
    modelId: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    category: "general_reasoning",
    categoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS.general_reasoning,
    isOptionalExample: false,
    isReleaseGate: false,
    note: "普通多模态推理模型，适用于候选方案对比、素材评审与完整开发工具链。",
    supportedParams: ["thinkingBudget", "temperature", "structuredOutputSchema"],
    supportedTools: ["structured_output", "google_search", "function_calling", "code_execution"],
    description: "支持思考预算、温度、结构化输出、搜索核验、函数调用与代码执行。",
  },
  "gemini-2.5-flash": {
    modelId: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    category: "general_reasoning",
    categoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS.general_reasoning,
    isOptionalExample: false,
    isReleaseGate: false,
    note: "轻量普通推理模型，不支持代码执行工具，切换时将自动移除不兼容配置。",
    supportedParams: ["thinkingBudget", "temperature", "structuredOutputSchema"],
    supportedTools: ["structured_output", "google_search", "function_calling"],
    description: "适合快速比较与轻量结构化抽取；不支持 code_execution。",
  },
  "gemini-decision": {
    modelId: "gemini-decision",
    displayName: "Gemini Decision (可选示例)",
    category: "dedicated_decision",
    categoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS.dedicated_decision,
    isOptionalExample: true,
    isReleaseGate: false,
    note: "Gemini Decision 仅作专门决策模型示例，不单独设为发布门槛",
    supportedParams: ["decisionMatrixMode", "structuredOutputSchema"],
    supportedTools: ["structured_output"],
    description: "仅演示专门决策矩阵模式与结构化判定输出；不支持思考预算、采样温度及外部工具。",
  },
};

export const AISTUDIO_REASONING_DEFAULT_MODEL = "gemini-2.5-pro";

// V23 (#43): Safe read-only default allowlist for local tool proposals (NEVER widens permissions!)
export const DEFAULT_SAFE_REASONING_TOOL_ALLOWLIST: readonly string[] = [
  "local_criteria_score",
  "local_citation_lookup",
  "structured_json_format",
];

// V23 (#43): Unauthorized external operations strictly rejected regardless of allowlist drift
const HARD_FORBIDDEN_EXTERNAL_TOOLS = new Set<string>([
  "shell_exec",
  "external_http_post",
  "write_outside_workspace",
  "exec_command",
  "network_fetch",
  "file_delete",
  "credential_read",
  "deploy_prod",
  "publish_public",
]);

// V23 (#43): Spend/policy expansion operations rejected with POLICY_CONFLICT
const SPEND_OR_POLICY_CONFLICT_TOOLS = new Set<string>([
  "paid_api_call",
  "budget_override",
  "widen_permissions",
  "switch_to_paid_key",
]);

const initializedReasoningDbs = new WeakSet<DatabaseSync>();

const ALL_PARAM_IDS: readonly AiStudioReasoningParamId[] = [
  "thinkingBudget",
  "temperature",
  "decisionMatrixMode",
  "structuredOutputSchema",
];

const ALL_TOOL_IDS: readonly AiStudioReasoningToolId[] = [
  "structured_output",
  "google_search",
  "function_calling",
  "code_execution",
];

const VALID_DECISION_MATRIX_MODES = new Set<AiStudioDecisionMatrixMode>([
  "weighted",
  "pairwise",
  "threshold",
]);

export function ensureAiStudioReasoningSchema(db: DatabaseSync): void {
  if (initializedReasoningDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_reasoning_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT,
      mode TEXT NOT NULL,
      model_id TEXT NOT NULL,
      criteria_json TEXT NOT NULL,
      missing_info_json TEXT NOT NULL,
      enabled_tools_json TEXT NOT NULL,
      stripped_params_json TEXT NOT NULL,
      structured_schema_json TEXT,
      output_json TEXT,
      schema_valid INTEGER NOT NULL DEFAULT 0,
      citations_json TEXT NOT NULL,
      tool_proposals_json TEXT NOT NULL,
      downstream_blocked INTEGER NOT NULL DEFAULT 0,
      extra_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aistudio_reasoning_runs_project
      ON aistudio_reasoning_runs (project_id, created_at DESC);
  `);
  initializedReasoningDbs.add(db);
}

export function listReasoningModels(): AiStudioReasoningModelSpec[] {
  return Object.values(AISTUDIO_REASONING_MODELS).map((spec) => ({
    ...spec,
    supportedParams: [...spec.supportedParams],
    supportedTools: [...spec.supportedTools],
  }));
}

export function getReasoningModelSpec(modelId: string): AiStudioReasoningModelSpec {
  const normalized = modelId.trim().toLowerCase();
  const spec = AISTUDIO_REASONING_MODELS[normalized];
  if (!spec) {
    throw new HubError({
      code: HUB_ERROR_CODES.INVALID_INPUT,
      message: `未知的推理/决策模型：${sanitizeDisplayText(modelId, 80)}`,
      retryable: false,
      possibleCharge: false,
      nextAction: `请从已支持的模型中选择：${Object.keys(AISTUDIO_REASONING_MODELS).join(", ")}。`,
    });
  }
  return {
    ...spec,
    supportedParams: [...spec.supportedParams],
    supportedTools: [...spec.supportedTools],
  };
}

export function reconcileModelToolConfig(input: {
  fromModelId?: string | null;
  toModelId: string;
  config?: AiStudioReasoningConfigInput;
}): AiStudioReconciledToolConfig {
  const modelSpec = getReasoningModelSpec(input.toModelId);
  const supportedParamsSet = new Set<AiStudioReasoningParamId>(modelSpec.supportedParams);
  const supportedToolsSet = new Set<AiStudioReasoningToolId>(modelSpec.supportedTools);
  const cfg = input.config ?? {};

  const effectiveParams: AiStudioReconciledToolConfig["effectiveParams"] = {};
  const strippedParams: AiStudioStrippedItem[] = [];
  const strippedTools: AiStudioStrippedItem[] = [];

  for (const paramId of ALL_PARAM_IDS) {
    const value = cfg[paramId];
    if (value === undefined || value === null) {
      continue;
    }
    if (!supportedParamsSet.has(paramId)) {
      strippedParams.push({
        name: paramId,
        reason: `模型 ${modelSpec.modelId} 不支持参数「${AI_STUDIO_REASONING_PARAM_LABELS[paramId]}」，已自动移除。`,
      });
      continue;
    }
    if (paramId === "thinkingBudget" && typeof value === "number" && Number.isFinite(value)) {
      effectiveParams.thinkingBudget = Math.max(0, Math.min(32768, Math.floor(value)));
    } else if (paramId === "temperature" && typeof value === "number" && Number.isFinite(value)) {
      effectiveParams.temperature = Math.max(0, Math.min(2, Number(value.toFixed(2))));
    } else if (
      paramId === "decisionMatrixMode" &&
      typeof value === "string" &&
      VALID_DECISION_MATRIX_MODES.has(value as AiStudioDecisionMatrixMode)
    ) {
      effectiveParams.decisionMatrixMode = value as AiStudioDecisionMatrixMode;
    } else if (
      paramId === "structuredOutputSchema" &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      effectiveParams.structuredOutputSchema = value as Record<string, unknown>;
    }
  }

  const effectiveTools: AiStudioReasoningToolId[] = [];
  const seenTools = new Set<string>();
  for (const rawTool of cfg.enabledTools ?? []) {
    if (seenTools.has(rawTool)) continue;
    seenTools.add(rawTool);
    if (!ALL_TOOL_IDS.includes(rawTool)) {
      strippedTools.push({
        name: rawTool,
        reason: `未知工具「${sanitizeDisplayText(rawTool, 48)}」，已自动移除。`,
      });
      continue;
    }
    if (!supportedToolsSet.has(rawTool)) {
      strippedTools.push({
        name: rawTool,
        reason: `模型 ${modelSpec.modelId} 不支持工具「${AI_STUDIO_REASONING_TOOL_LABELS[rawTool]}」，已自动移除。`,
      });
      continue;
    }
    effectiveTools.push(rawTool);
  }

  return {
    fromModelId: input.fromModelId ?? null,
    toModelId: modelSpec.modelId,
    modelSpec,
    effectiveParams,
    effectiveTools,
    strippedParams,
    strippedTools,
  };
}

export interface StructuredValidationResult {
  valid: boolean;
  errors: string[];
  parsed: Record<string, unknown> | null;
}

function validateValueAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  fieldPath: string,
  errors: string[],
): void {
  const expectedType = schema.type;
  if (typeof expectedType === "string") {
    if (expectedType === "object") {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push(`${fieldPath}: 期望 object 类型`);
        return;
      }
    } else if (expectedType === "array") {
      if (!Array.isArray(value)) {
        errors.push(`${fieldPath}: 期望 array 类型`);
        return;
      }
    } else if (expectedType === "string") {
      if (typeof value !== "string") {
        errors.push(`${fieldPath}: 期望 string 类型`);
        return;
      }
    } else if (expectedType === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`${fieldPath}: 期望 number 类型`);
        return;
      }
    } else if (expectedType === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${fieldPath}: 期望 integer 类型`);
        return;
      }
    } else if (expectedType === "boolean") {
      if (typeof value !== "boolean") {
        errors.push(`${fieldPath}: 期望 boolean 类型`);
        return;
      }
    } else if (expectedType === "null") {
      if (value !== null) {
        errors.push(`${fieldPath}: 期望 null`);
        return;
      }
    }
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum;
    if (!allowed.some((candidate) => Object.is(candidate, value))) {
      errors.push(`${fieldPath}: 取值不在允许枚举 [${allowed.join(", ")}] 内`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${fieldPath}: 字符串长度不足（最小 ${schema.minLength}）`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${fieldPath}: 字符串长度超出限制（最大 ${schema.maxLength}）`);
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${fieldPath}: 数值低于最小值 ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${fieldPath}: 数值高于最大值 ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
    const itemSchema = schema.items as Record<string, unknown>;
    value.forEach((item, idx) => {
      validateValueAgainstSchema(item, itemSchema, `${fieldPath}[${idx}]`, errors);
    });
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !(reqKey in record)) {
          errors.push(`${fieldPath}.${reqKey}: 缺少必填字段`);
        }
      }
    }
    const properties =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : null;
    if (properties) {
      for (const [propKey, propSchema] of Object.entries(properties)) {
        if (propKey in record && propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
          validateValueAgainstSchema(
            record[propKey],
            propSchema as Record<string, unknown>,
            `${fieldPath}.${propKey}`,
            errors,
          );
        }
      }
      if (schema.additionalProperties === false) {
        for (const actualKey of Object.keys(record)) {
          if (!(actualKey in properties)) {
            errors.push(`${fieldPath}.${actualKey}: 不允许的额外字段`);
          }
        }
      }
    }
  }
}

export function validateStructuredOutput(
  outputInput: unknown,
  schema: Record<string, unknown> | null,
): StructuredValidationResult {
  let parsedValue: unknown = outputInput;
  if (typeof outputInput === "string") {
    const trimmed = outputInput.trim();
    if (!trimmed) {
      return { valid: false, errors: ["结构化输出为空，无法解析 JSON。"], parsed: null };
    }
    try {
      parsedValue = JSON.parse(trimmed);
    } catch (err) {
      return {
        valid: false,
        errors: [
          `JSON 解析失败：${sanitizeDisplayText(err instanceof Error ? err.message : "格式错误", 120)}`,
        ],
        parsed: null,
      };
    }
  }

  if (typeof parsedValue !== "object" || parsedValue === null || Array.isArray(parsedValue)) {
    return {
      valid: false,
      errors: ["结构化输出根节点必须为 JSON 对象。"],
      parsed: null,
    };
  }

  const parsedRecord = parsedValue as Record<string, unknown>;
  if (!schema) {
    return { valid: true, errors: [], parsed: parsedRecord };
  }

  const errors: string[] = [];
  validateValueAgainstSchema(parsedRecord, schema, "$", errors);
  return {
    valid: errors.length === 0,
    errors,
    parsed: parsedRecord,
  };
}

export function evaluateToolProposals(
  proposals: readonly AiStudioToolProposalInput[] | undefined,
  allowedToolsOverride?: readonly string[],
): AiStudioToolProposal[] {
  if (!proposals || proposals.length === 0) {
    return [];
  }
  // Security invariant: caller override can only stay within safe allowlist (never auto-adds hard-forbidden external ops)
  const effectiveAllowlist = new Set<string>(
    (allowedToolsOverride ?? DEFAULT_SAFE_REASONING_TOOL_ALLOWLIST)
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !HARD_FORBIDDEN_EXTERNAL_TOOLS.has(name) && !SPEND_OR_POLICY_CONFLICT_TOOLS.has(name)),
  );

  return proposals.map((item, idx) => {
    const toolName = sanitizeDisplayText(item.toolName, 80).trim();
    const proposalId = item.proposalId
      ? sanitizeDisplayText(item.proposalId, 64)
      : `prop_${idx + 1}`;
    const safeArgs =
      item.args && typeof item.args === "object" && !Array.isArray(item.args)
        ? (item.args as Record<string, unknown>)
        : {};

    if (item.policyConflict || SPEND_OR_POLICY_CONFLICT_TOOLS.has(toolName)) {
      return {
        proposalId,
        toolName,
        args: safeArgs,
        allowed: false,
        grantsNewSpendAuth: false,
        errorCode: "POLICY_CONFLICT",
        reason: `拒绝策略冲突或扩权请求「${toolName}」：工具调用提案不得扩大原有预算与授权边界。`,
      };
    }

    if (HARD_FORBIDDEN_EXTERNAL_TOOLS.has(toolName)) {
      return {
        proposalId,
        toolName,
        args: safeArgs,
        allowed: false,
        grantsNewSpendAuth: false,
        errorCode: "UNAUTHORIZED_TOOL_CALL",
        reason: `拒绝未授权外部操作「${toolName}」：超出推理工具允许范围，已阻断执行。`,
      };
    }

    if (!effectiveAllowlist.has(toolName)) {
      return {
        proposalId,
        toolName,
        args: safeArgs,
        allowed: false,
        grantsNewSpendAuth: false,
        errorCode: "UNAUTHORIZED_TOOL_CALL",
        reason: `工具「${toolName}」不在当前授权白名单内，已拒绝调用（不扩大原有权限）。`,
      };
    }

    return {
      proposalId,
      toolName,
      args: safeArgs,
      allowed: true,
      grantsNewSpendAuth: false,
      errorCode: null,
      reason: `工具「${toolName}」位于安全只读白名单内（不新增消费授权）。`,
    };
  });
}

function sanitizeCitations(raw?: readonly Partial<AiStudioReasoningCitation>[]): AiStudioReasoningCitation[] {
  if (!raw || raw.length === 0) return [];
  return raw
    .filter((c) => Boolean(c && c.sourceRef && c.excerpt))
    .map((c) => ({
      sourceRef: sanitizeDisplayText(String(c.sourceRef), 160),
      excerpt: sanitizeDisplayText(String(c.excerpt), 400),
      claimLink: sanitizeDisplayText(String(c.claimLink ?? "综合依据"), 160),
    }));
}

function sanitizeCriteria(raw?: readonly Partial<AiStudioReasoningCriterion>[]): AiStudioReasoningCriterion[] {
  if (!raw || raw.length === 0) return [];
  return raw
    .filter((c) => Boolean(c && (c.key || c.label)))
    .map((c, idx) => ({
      key: sanitizeDisplayText(String(c.key ?? `criterion_${idx + 1}`), 64),
      label: sanitizeDisplayText(String(c.label ?? c.key ?? `条件 ${idx + 1}`), 120),
      weight:
        typeof c.weight === "number" && Number.isFinite(c.weight)
          ? Math.max(0, Math.min(100, Number(c.weight.toFixed(2))))
          : 1,
      ...(c.evidenceRule
        ? { evidenceRule: sanitizeDisplayText(String(c.evidenceRule), 200) }
        : {}),
    }));
}

function resolveExecutionRouteFromOverview(
  overview: AiStudioOverviewDetail | null,
  explicitBillingState?: AiStudioBillingState,
): {
  billingState: AiStudioBillingState;
  route: AiStudioReasoningExecutionRoute;
  origin: AiStudioReasoningExecutionOrigin;
  routeErrorCode: string | null;
  routeReason: string | null;
} {
  const billingState: AiStudioBillingState =
    explicitBillingState ?? overview?.billingState ?? "billing_unknown";
  const surfaceState = overview?.surfaceVerificationState ?? "billing_or_identity_unknown";

  if (billingState === "paid_key_detected" || surfaceState === "paid_risk_blocked") {
    return {
      billingState: "paid_key_detected",
      route: "local_draft",
      origin: "local_draft",
      routeErrorCode: HUB_ERROR_CODES.BILLING_RISK_BLOCKED,
      routeReason: "检测到付费 API Key 或计费风险，已强制保留为本地草稿（付费 API 回退：0）。",
    };
  }

  if (billingState === "billing_unknown" || (!explicitBillingState && surfaceState === "billing_or_identity_unknown")) {
    return {
      billingState: "billing_unknown",
      route: "web_handoff",
      origin: "web_handoff",
      routeErrorCode: null,
      routeReason: "当前账号计费或身份状态未知，已转入网页接手（付费 API 回退：0）。",
    };
  }

  return {
    billingState: "free_tier_verified",
    route: "direct_controlled",
    origin: "controlled_local",
    routeErrorCode: null,
    routeReason: null,
  };
}

interface ReasoningRunRow {
  run_id: string;
  project_id: string;
  job_id: string | null;
  mode: AiStudioReasoningMode;
  model_id: string;
  criteria_json: string;
  missing_info_json: string;
  enabled_tools_json: string;
  stripped_params_json: string;
  structured_schema_json: string | null;
  output_json: string | null;
  schema_valid: number;
  citations_json: string;
  tool_proposals_json: string;
  downstream_blocked: number;
  extra_json: string;
  created_at: string;
}

interface StoredExtraMeta {
  title?: string;
  promptPreview?: string;
  modelCategory?: AiStudioReasoningModelCategory;
  isOptionalExample?: boolean;
  isReleaseGate?: boolean;
  modelNote?: string;
  conditions?: string[];
  evidenceCriteria?: string[];
  scoringRubric?: AiStudioReasoningCriterion[];
  strippedTools?: AiStudioStrippedItem[];
  effectiveParams?: Record<string, unknown>;
  schemaErrors?: string[];
  errorCode?: string | null;
  executionRoute?: AiStudioReasoningExecutionRoute;
  billingState?: AiStudioBillingState;
  executionOrigin?: AiStudioReasoningExecutionOrigin;
  exportedPath?: string | null;
  exportedSha256?: string | null;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToDetail(row: ReasoningRunRow): AiStudioReasoningRunDetail {
  const extra = safeParseJson<StoredExtraMeta>(row.extra_json, {});
  const spec = AISTUDIO_REASONING_MODELS[row.model_id];
  const modelCategory: AiStudioReasoningModelCategory =
    extra.modelCategory ?? spec?.category ?? "general_reasoning";
  const scoringRubric =
    extra.scoringRubric ?? safeParseJson<AiStudioReasoningCriterion[]>(row.criteria_json, []);
  const missingItems = safeParseJson<string[]>(row.missing_info_json, []);
  const enabledTools = safeParseJson<AiStudioReasoningToolId[]>(row.enabled_tools_json, []);
  const strippedParams = safeParseJson<AiStudioStrippedItem[]>(row.stripped_params_json, []);
  const strippedTools = extra.strippedTools ?? [];
  const citations = safeParseJson<AiStudioReasoningCitation[]>(row.citations_json, []);
  const toolProposals = safeParseJson<AiStudioToolProposal[]>(row.tool_proposals_json, []);
  const structuredSchema = safeParseJson<Record<string, unknown> | null>(
    row.structured_schema_json,
    null,
  );
  const output = safeParseJson<Record<string, unknown> | null>(row.output_json, null);
  const executionRoute: AiStudioReasoningExecutionRoute =
    extra.executionRoute ?? "direct_controlled";
  const executionOrigin: AiStudioReasoningExecutionOrigin =
    extra.executionOrigin ?? "controlled_local";
  const rejectedCount = toolProposals.filter((p) => !p.allowed).length;

  return {
    runId: row.run_id,
    projectId: row.project_id,
    jobId: row.job_id,
    mode: row.mode,
    modeLabel: AI_STUDIO_REASONING_MODE_LABELS[row.mode] ?? row.mode,
    modelId: row.model_id,
    modelCategory,
    modelCategoryLabel: AI_STUDIO_REASONING_CATEGORY_LABELS[modelCategory],
    isOptionalExample: Boolean(extra.isOptionalExample ?? spec?.isOptionalExample ?? false),
    isReleaseGate: Boolean(extra.isReleaseGate ?? spec?.isReleaseGate ?? false),
    title: extra.title ?? "推理与评分运行",
    promptPreview: extra.promptPreview ?? "",
    modelNote: extra.modelNote ?? spec?.note ?? "",
    conditions: extra.conditions ?? [],
    evidenceCriteria: extra.evidenceCriteria ?? [],
    scoringRubric,
    missingItems,
    enabledTools,
    strippedParams,
    strippedParamsCount: strippedParams.length,
    strippedTools,
    strippedToolsCount: strippedTools.length,
    effectiveParams: extra.effectiveParams ?? {},
    structuredSchema,
    output,
    schemaValid: row.schema_valid === 1,
    schemaErrors: extra.schemaErrors ?? [],
    citations,
    citationsCount: citations.length,
    toolProposals,
    rejectedToolProposalsCount: rejectedCount,
    downstreamBlocked: row.downstream_blocked === 1,
    errorCode: extra.errorCode ?? null,
    executionRoute,
    executionRouteLabel: AI_STUDIO_REASONING_ROUTE_LABELS[executionRoute],
    billingState: extra.billingState ?? "billing_unknown",
    paidApiFallbackCount: 0,
    grantsNewSpendAuth: false,
    executionOrigin,
    exportedPath: extra.exportedPath ?? null,
    exportedSha256: extra.exportedSha256 ?? null,
    createdAt: row.created_at,
  };
}

function detailToSummary(detail: AiStudioReasoningRunDetail): AiStudioReasoningRunSummary {
  return {
    runId: detail.runId,
    projectId: detail.projectId,
    jobId: detail.jobId,
    mode: detail.mode,
    modeLabel: detail.modeLabel,
    modelId: detail.modelId,
    modelCategory: detail.modelCategory,
    modelCategoryLabel: detail.modelCategoryLabel,
    isOptionalExample: detail.isOptionalExample,
    isReleaseGate: detail.isReleaseGate,
    enabledTools: [...detail.enabledTools],
    strippedParamsCount: detail.strippedParamsCount,
    strippedToolsCount: detail.strippedToolsCount,
    schemaValid: detail.schemaValid,
    citationsCount: detail.citationsCount,
    rejectedToolProposalsCount: detail.rejectedToolProposalsCount,
    downstreamBlocked: detail.downstreamBlocked,
    errorCode: detail.errorCode,
    executionRoute: detail.executionRoute,
    executionRouteLabel: detail.executionRouteLabel,
    billingState: detail.billingState,
    paidApiFallbackCount: 0,
    grantsNewSpendAuth: false,
    executionOrigin: detail.executionOrigin,
    exportedPath: detail.exportedPath,
    exportedSha256: detail.exportedSha256,
    createdAt: detail.createdAt,
  };
}

export interface RunReasoningTaskInput {
  projectId: string;
  jobId?: string | null;
  title?: string;
  promptText?: string;
  mode?: AiStudioReasoningMode;
  fromModelId?: string | null;
  modelId: string;
  config?: AiStudioReasoningConfigInput;
  conditions?: string[];
  evidenceCriteria?: string[];
  scoringRubric?: Partial<AiStudioReasoningCriterion>[];
  missingItems?: string[];
  rawOutput?: string | Record<string, unknown> | null;
  citations?: Partial<AiStudioReasoningCitation>[];
  toolProposals?: AiStudioToolProposalInput[];
  allowedTools?: string[];
  billingStateOverride?: AiStudioBillingState;
}

export class AiStudioReasoningEngine {
  private readonly store: AiStudioStore;
  private readonly defaultExportDir: string | null;

  constructor(store: AiStudioStore, options?: { defaultExportDir?: string | null }) {
    this.store = store;
    this.defaultExportDir = options?.defaultExportDir ?? null;
    ensureAiStudioReasoningSchema(store.getDatabase());
  }

  private getDb(): DatabaseSync {
    const db = this.store.getDatabase();
    ensureAiStudioReasoningSchema(db);
    return db;
  }

  listModels(): AiStudioReasoningModelSpec[] {
    return listReasoningModels();
  }

  reconcileConfig(input: {
    fromModelId?: string | null;
    toModelId: string;
    config?: AiStudioReasoningConfigInput;
  }): AiStudioReconciledToolConfig {
    return reconcileModelToolConfig(input);
  }

  runTask(
    input: RunReasoningTaskInput,
    overview: AiStudioOverviewDetail | null,
  ): AiStudioReasoningRunDetail {
    const projectId = validateProjectId(input.projectId);
    const reconciled = reconcileModelToolConfig({
      fromModelId: input.fromModelId ?? null,
      toModelId: input.modelId,
      config: input.config,
    });
    const spec = reconciled.modelSpec;
    const mode: AiStudioReasoningMode =
      input.mode ??
      (spec.category === "dedicated_decision" ? "dedicated_decision" : "general_reasoning");

    const title = sanitizeDisplayText(input.title || "方案推理与评分", 120);
    const promptPreview = buildPromptPreview(input.promptText || title);
    const conditions = (input.conditions ?? [])
      .map((c) => sanitizeDisplayText(c, 200))
      .filter(Boolean);
    const evidenceCriteria = (input.evidenceCriteria ?? [])
      .map((c) => sanitizeDisplayText(c, 200))
      .filter(Boolean);
    const scoringRubric = sanitizeCriteria(input.scoringRubric);
    const missingItems = (input.missingItems ?? [])
      .map((m) => sanitizeDisplayText(m, 200))
      .filter(Boolean);

    // Explicitly surface missing prerequisites instead of hiding uncertainty
    if (evidenceCriteria.length === 0 && !missingItems.some((m) => m.includes("依据"))) {
      missingItems.push("缺少明确评审依据（evidenceCriteria），建议补充可验证来源。");
    }
    if (scoringRubric.length === 0 && !missingItems.some((m) => m.includes("评分"))) {
      missingItems.push("缺少量化评分标准（scoringRubric），当前无法完成加权排序。");
    }

    const citations = sanitizeCitations(input.citations);
    const toolProposals = evaluateToolProposals(input.toolProposals, input.allowedTools);
    const rejectedProposals = toolProposals.filter((p) => !p.allowed);

    const routeDecision = resolveExecutionRouteFromOverview(
      overview,
      input.billingStateOverride,
    );

    const structuredSchema = reconciled.effectiveParams.structuredOutputSchema ?? null;
    let output: Record<string, unknown> | null = null;
    let schemaValid = false;
    let schemaErrors: string[] = [];
    let downstreamBlocked = false;
    let errorCode: string | null = routeDecision.routeErrorCode;

    // Billing/identity unknown or paid risk routes away from automated execution (0 paid API fallback!)
    if (routeDecision.route !== "direct_controlled") {
      downstreamBlocked = true;
      if (routeDecision.routeReason && !missingItems.includes(routeDecision.routeReason)) {
        missingItems.push(routeDecision.routeReason);
      }
      if (input.rawOutput !== undefined && input.rawOutput !== null) {
        const validation = validateStructuredOutput(input.rawOutput, structuredSchema);
        output = validation.parsed;
        schemaValid = validation.valid;
        schemaErrors = validation.errors;
        if (!validation.valid && !errorCode) {
          errorCode = HUB_ERROR_CODES.STRUCTURED_OUTPUT_INVALID;
        }
      }
    } else if (input.rawOutput !== undefined && input.rawOutput !== null) {
      const validation = validateStructuredOutput(input.rawOutput, structuredSchema);
      output = validation.parsed;
      schemaValid = validation.valid;
      schemaErrors = validation.errors;
      if (!validation.valid) {
        downstreamBlocked = true;
        errorCode = HUB_ERROR_CODES.STRUCTURED_OUTPUT_INVALID;
      }
    } else {
      // Controlled deterministic synthesis when no rawOutput is injected
      const topScore =
        scoringRubric.length > 0
          ? Number(
              scoringRubric
                .reduce((acc, item) => acc + item.weight, 0)
                .toFixed(2),
            )
          : 0;
      const synthesized: Record<string, unknown> = {
        modelId: spec.modelId,
        modelCategory: spec.category,
        isOptionalExample: spec.isOptionalExample,
        isReleaseGate: false,
        summary: `已完成「${title}」的受控结构化评估（模式：${AI_STUDIO_REASONING_MODE_LABELS[mode]}）。`,
        conditionsCount: conditions.length,
        criteriaCount: scoringRubric.length,
        totalWeight: topScore,
        missingItemsCount: missingItems.length,
        citationsCount: citations.length,
      };
      const validation = validateStructuredOutput(synthesized, structuredSchema);
      output = validation.parsed;
      schemaValid = validation.valid;
      schemaErrors = validation.errors;
      if (!validation.valid) {
        downstreamBlocked = true;
        errorCode = HUB_ERROR_CODES.STRUCTURED_OUTPUT_INVALID;
      }
    }

    if (rejectedProposals.length > 0) {
      downstreamBlocked = true;
      errorCode = rejectedProposals[0]!.errorCode ?? HUB_ERROR_CODES.UNAUTHORIZED_TOOL_CALL;
    }

    const runId = `rsn_${crypto.randomBytes(8).toString("hex")}`;
    const createdAt = new Date().toISOString();

    const extra: StoredExtraMeta = {
      title,
      promptPreview,
      modelCategory: spec.category,
      isOptionalExample: spec.isOptionalExample,
      isReleaseGate: false,
      modelNote: spec.note,
      conditions,
      evidenceCriteria,
      scoringRubric,
      strippedTools: reconciled.strippedTools,
      effectiveParams: reconciled.effectiveParams as Record<string, unknown>,
      schemaErrors,
      errorCode,
      executionRoute: routeDecision.route,
      billingState: routeDecision.billingState,
      executionOrigin: routeDecision.origin,
      exportedPath: null,
      exportedSha256: null,
    };

    const db = this.getDb();
    db.prepare(
      `INSERT INTO aistudio_reasoning_runs (
        run_id, project_id, job_id, mode, model_id,
        criteria_json, missing_info_json, enabled_tools_json, stripped_params_json,
        structured_schema_json, output_json, schema_valid, citations_json,
        tool_proposals_json, downstream_blocked, extra_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      projectId,
      input.jobId ?? null,
      mode,
      spec.modelId,
      JSON.stringify(scoringRubric),
      JSON.stringify(missingItems),
      JSON.stringify(reconciled.effectiveTools),
      JSON.stringify(reconciled.strippedParams),
      structuredSchema ? JSON.stringify(structuredSchema) : null,
      output ? JSON.stringify(output) : null,
      schemaValid ? 1 : 0,
      JSON.stringify(citations),
      JSON.stringify(toolProposals),
      downstreamBlocked ? 1 : 0,
      JSON.stringify(extra),
      createdAt,
    );

    const detail = this.getRun(projectId, runId);
    assertNoSensitiveLeakage(detail);
    return detail;
  }

  getRun(projectId: string, runId: string): AiStudioReasoningRunDetail {
    const safeProjectId = validateProjectId(projectId);
    const db = this.getDb();
    const row = db
      .prepare(
        `SELECT * FROM aistudio_reasoning_runs WHERE project_id = ? AND run_id = ?`,
      )
      .get(safeProjectId, runId) as ReasoningRunRow | undefined;
    if (!row) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到推理运行记录：${sanitizeDisplayText(runId, 64)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先运行推理任务或检查 runId。",
      });
    }
    return rowToDetail(row);
  }

  listRuns(projectId: string, limit = 20): AiStudioReasoningRunSummary[] {
    const safeProjectId = validateProjectId(projectId);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const db = this.getDb();
    const rows = db
      .prepare(
        `SELECT * FROM aistudio_reasoning_runs
         WHERE project_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeProjectId, safeLimit) as unknown as ReasoningRunRow[];
    return rows.map((row) => detailToSummary(rowToDetail(row)));
  }

  exportRun(
    projectId: string,
    runId: string,
    targetDir?: string,
  ): AiStudioReasoningExportResult {
    const detail = this.getRun(projectId, runId);
    if (!detail.schemaValid || !detail.output) {
      throw new HubError({
        code: HUB_ERROR_CODES.STRUCTURED_OUTPUT_INVALID,
        message: "结构化输出未通过 Schema 校验，已阻止导出与下游执行。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请修正输出格式并重新通过校验后再导出。",
      });
    }

    const baseDir = targetDir?.trim() || this.defaultExportDir;
    if (!baseDir) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "缺少安全的导出目录。",
        retryable: false,
        possibleCharge: false,
        nextAction: "请传入受控导出目录后再试。",
      });
    }

    const resolvedDir = path.resolve(baseDir);
    fs.mkdirSync(resolvedDir, { recursive: true });

    const fileName = `${detail.runId}.json`;
    const filePath = path.join(resolvedDir, fileName);
    const tempPath = path.join(resolvedDir, `.${detail.runId}.${crypto.randomBytes(4).toString("hex")}.tmp`);

    const exportedAt = new Date().toISOString();
    const payload = {
      schemaVersion: "v23.1",
      runId: detail.runId,
      projectId: detail.projectId,
      mode: detail.mode,
      modelId: detail.modelId,
      modelCategory: detail.modelCategory,
      isOptionalExample: detail.isOptionalExample,
      isReleaseGate: false,
      conditions: detail.conditions,
      evidenceCriteria: detail.evidenceCriteria,
      scoringRubric: detail.scoringRubric,
      missingItems: detail.missingItems,
      enabledTools: detail.enabledTools,
      strippedParams: detail.strippedParams,
      strippedTools: detail.strippedTools,
      output: detail.output,
      schemaValid: detail.schemaValid,
      citations: detail.citations,
      toolProposals: detail.toolProposals,
      grantsNewSpendAuth: false,
      paidApiFallbackCount: 0,
      exportedAt,
    };
    assertNoSensitiveLeakage(payload);

    const bytes = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

    // Atomic write-then-rename so partial files are never exposed
    fs.writeFileSync(tempPath, bytes);
    fs.renameSync(tempPath, filePath);

    const db = this.getDb();
    const row = db
      .prepare(`SELECT extra_json FROM aistudio_reasoning_runs WHERE project_id = ? AND run_id = ?`)
      .get(detail.projectId, detail.runId) as { extra_json: string } | undefined;
    const extra = safeParseJson<StoredExtraMeta>(row?.extra_json, {});
    extra.exportedPath = filePath;
    extra.exportedSha256 = sha256;
    db.prepare(
      `UPDATE aistudio_reasoning_runs SET extra_json = ? WHERE project_id = ? AND run_id = ?`,
    ).run(JSON.stringify(extra), detail.projectId, detail.runId);

    return {
      runId: detail.runId,
      filePath,
      fileName,
      sha256,
      sizeBytes: bytes.byteLength,
      schemaValid: true,
      exportedAt,
    };
  }
}

export function createAiStudioReasoningEngine(
  store: AiStudioStore,
  options?: { defaultExportDir?: string | null },
): AiStudioReasoningEngine {
  return new AiStudioReasoningEngine(store, options);
}
