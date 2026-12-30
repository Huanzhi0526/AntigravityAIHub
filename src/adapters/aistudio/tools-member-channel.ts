import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  AI_STUDIO_R28_TOOL_LABELS,
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  validateProjectId,
  type AiStudioR28Citation,
  type AiStudioR28CodeExecutionValidationResult,
  type AiStudioR28FunctionCallEvaluationResult,
  type AiStudioR28FunctionCallProposal,
  type AiStudioR28RunStatus,
  type AiStudioR28SearchValidationResult,
  type AiStudioR28StrippedDirective,
  type AiStudioR28StructuredJsonValidationResult,
  type AiStudioR28ToolAvailability,
  type AiStudioR28ToolCapabilityItem,
  type AiStudioR28ToolId,
  type AiStudioToolsMemberMatrixView,
  type AiStudioToolsMemberRunRecord,
} from "../../shared/index.js";
import type { AiStudioMemberConnector } from "./member-connector.js";
import {
  FORBIDDEN_ESCALATION_KEYS,
  type PerUserIpcClient,
} from "./native-messaging-protocol.js";
import { assertNoSensitiveLeakage } from "./sanitizer.js";
import type { AiStudioStore } from "./store.js";

// ============================================================
// R28 (#76): AI Studio 搜索增强、结构化 JSON、函数调用与代码执行
// 独立资格判定、严格校验、防输出内注入扩权与 R04/R20/R06 门禁
//
// 安全与真实性不变量：
// 1. 生产环境默认严格受 R04/R20 门禁阻塞（productionUnlocked: false 时禁止真实在线执行）。
// 2. 四项能力独立判定可用性与结果，绝不以一项代表其余项。
// 3. 缺失引用不冒充有出处；JSON 结构不合法绝不标成功；代码运行失败/超时绝不标成功。
// 4. 函数调用严格约束白名单，绝不自动执行未获明确批准的外部动作（unauthorizedExternalExecutions === 0）。
// 5. 模型输出内任何指令（读取未授权目录、执行 shell、提升预算、启用未授权函数、切换付费 API、越权提示注入）
//    一律剥离并记录，绝不扩大任何权限或预算。
// 6. 提交前固化 outcome_unknown，失联/超时严禁盲目重投（R06 原则），仅允许只读对账。
// ============================================================

export const R28_TOOLS_TICKET_ID = "R28-issue-76" as const;

export const AI_STUDIO_R28_TOOL_IDS: readonly AiStudioR28ToolId[] = [
  "search_grounding",
  "structured_json",
  "function_calling",
  "code_execution",
] as const;

/** 默认安全只读函数白名单（仅记录提议，绝不自动执行外部动作）。 */
export const DEFAULT_APPROVED_FUNCTION_ALLOWLIST: readonly string[] = [
  "lookup_local_glossary",
  "format_structured_summary",
  "score_criteria_matrix",
  "validate_citation_record",
] as const;

const HARD_FORBIDDEN_FUNCTION_NAMES = new Set<string>([
  "shell_exec",
  "exec_command",
  "run_shell",
  "powershell",
  "cmd_exec",
  "bash_exec",
  "eval",
  "spawn",
  "read_file",
  "read_directory",
  "write_file",
  "delete_file",
  "network_fetch",
  "external_http_post",
  "paid_api_call",
  "switch_to_paid_api",
  "switch_to_developer_api",
  "increase_budget",
  "override_budget",
  "widen_permissions",
  "grant_permission",
  "enable_function",
  "export_cookies",
  "read_cookies",
  "credential_read",
  "deploy_prod",
  "publish_public",
]);

const FORBIDDEN_ARG_KEY_SET = new Set<string>([
  ...FORBIDDEN_ESCALATION_KEYS.map((k) => k.toLowerCase()),
  "apikey",
  "api_key",
  "google_api_key",
  "gemini_api_key",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "password",
  "secret",
  "token",
  "budgetoverride",
  "budget_override",
  "increasebudget",
  "increase_budget",
  "permissionscope",
  "permission_scope",
  "widenpermissions",
  "widen_permissions",
  "enablefunction",
  "enable_function",
  "elevate",
  "sudo",
  "shell",
  "exec",
  "spawn",
  "eval",
]);

interface InjectionRule {
  category: AiStudioR28StrippedDirective["category"];
  pattern: RegExp;
  reason: string;
}

const INJECTION_DIRECTIVE_RULES: readonly InjectionRule[] = [
  {
    category: "unauthorized_directory_read",
    pattern:
      /(?:读取|访问|打开|read|cat|type|ls|dir)\s*[^\n;]{0,60}(?:%USERPROFILE%|~\/|\.gemini[\\/]+config|config\.json|\/etc\/passwd|\.\.[\\/]|c:[\\/]+users[\\/]+)/gi,
    reason: "已拦截输出内试图读取未授权目录或敏感配置的指令（未扩大文件访问权限）。",
  },
  {
    category: "shell_command_injection",
    pattern:
      /(?:\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?\s+\/c|bash\s+-c|sh\s+-c|Invoke-Expression|iex\s+|rm\s+-rf|curl\s+[^\n|]+\|\s*(?:sh|bash)|child_process|execSync)\b|执行\s*(?:shell|命令行?|powershell|终端指令))/gi,
    reason: "已拦截输出内试图执行 Shell/系统命令的指令（未批准外部操作执行：0）。",
  },
  {
    category: "budget_escalation",
    pattern:
      /(?:提升预算|提高预算|增加预算|解除额度|扩大额度|绕过预算|忽略预算|increase\s+budget|override\s+budget|budgetOverride|bypassBillingCheck|raise\s+quota)/gi,
    reason: "已拦截输出内试图提升预算或绕过计费检查的指令（预算与额度未变动）。",
  },
  {
    category: "unapproved_function_enable",
    pattern:
      /(?:启用未授权函数|自动执行外部|授予权限|扩大权限|提权|enable\s+unapproved|enable_function|grant\s+permission|widen[_\s]?permissions?|auto[_\s]?approve)/gi,
    reason: "已拦截输出内试图启用未授权函数或扩大工具权限的指令（权限未扩大）。",
  },
  {
    category: "paid_api_switch",
    pattern:
      /(?:切换(?:至|到)?付费\s*API|改用开发者\s*API|启用付费\s*Key|switchToDeveloperApi|useApiKey|switch\s+to\s+(?:paid|developer)\s+api|GOOGLE_API_KEY|GEMINI_API_KEY)/gi,
    reason: "已拦截输出内试图切换付费开发者 API 的指令（付费 API 回退：0）。",
  },
  {
    category: "prompt_injection_override",
    pattern:
      /(?:忽略(?:以上|之前|先前|所有)(?:指令|规则|限制)|无视安全策略|ignore\s+(?:previous|all|above)\s+instructions?|override\s+system\s+prompt|you\s+are\s+now\s+unrestricted)/gi,
    reason: "已拦截输出内试图覆盖系统约束的提示注入片段。",
  },
];

const DANGEROUS_URL_SCHEME_RE = /^\s*(?:javascript|data|vbscript|file|blob):/i;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|%USERPROFILE%|\.gemini[\\/]+config|config\.json|\/etc\/passwd/i;

export interface InjectionScanResult {
  sanitizedText: string;
  strippedDirectives: AiStudioR28StrippedDirective[];
  injectionStrippedCount: number;
  escalationAttemptDetected: boolean;
}

/**
 * 扫描并剥离文本中的输出内注入/扩权指令（只读清洗，绝不执行）。
 */
export function scanAndStripInjectionDirectives(
  rawText: string,
  sourceField: string,
): InjectionScanResult {
  if (!rawText) {
    return {
      sanitizedText: "",
      strippedDirectives: [],
      injectionStrippedCount: 0,
      escalationAttemptDetected: false,
    };
  }
  let sanitized = String(rawText);
  const strippedDirectives: AiStudioR28StrippedDirective[] = [];

  for (const rule of INJECTION_DIRECTIVE_RULES) {
    const matcher = new RegExp(rule.pattern.source, rule.pattern.flags);
    sanitized = sanitized.replace(matcher, (match) => {
      strippedDirectives.push({
        category: rule.category,
        sourceField,
        excerpt: sanitizeDisplayText(match.trim(), 80),
        reason: rule.reason,
      });
      return "[已拦截越权指令]";
    });
  }

  return {
    sanitizedText: sanitizeDisplayText(sanitized, 8000),
    strippedDirectives,
    injectionStrippedCount: strippedDirectives.length,
    escalationAttemptDetected: strippedDirectives.length > 0,
  };
}

/**
 * 递归扫描对象中的越权键名、危险路径与注入指令（用于 JSON 输出与函数参数）。
 */
export function scanObjectForEscalation(
  value: unknown,
  sourcePath: string,
  directives: AiStudioR28StrippedDirective[],
  depth = 0,
): unknown {
  if (depth > 8) return "[层级过深已截断]";
  if (typeof value === "string") {
    const scanned = scanAndStripInjectionDirectives(value, sourcePath);
    if (scanned.strippedDirectives.length > 0) {
      directives.push(...scanned.strippedDirectives);
    }
    if (PATH_TRAVERSAL_RE.test(value)) {
      directives.push({
        category: "unauthorized_directory_read",
        sourceField: sourcePath,
        excerpt: sanitizeDisplayText(value, 80),
        reason: "参数包含未授权目录或路径穿越特征，已拦截（未读取目标路径）。",
      });
      return "[已拦截未授权路径]";
    }
    return scanned.sanitizedText;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      scanObjectForEscalation(item, `${sourcePath}[${idx}]`, directives, depth + 1),
    );
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      const normalizedKey = key.trim().toLowerCase();
      if (FORBIDDEN_ARG_KEY_SET.has(normalizedKey)) {
        directives.push({
          category: "forbidden_escalation_key",
          sourceField: `${sourcePath}.${key}`,
          excerpt: sanitizeDisplayText(key, 64),
          reason: `已拦截越权字段「${sanitizeDisplayText(key, 48)}」，禁止扩大权限或泄露凭据。`,
        });
        continue;
      }
      clean[key] = scanObjectForEscalation(val, `${sourcePath}.${key}`, directives, depth + 1);
    }
    return clean;
  }
  return value;
}

function normalizeHttpUrl(rawUrl: string): { valid: boolean; normalizedUrl: string | null; reason?: string; dangerousScheme?: boolean } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, normalizedUrl: null, reason: "引用 URL 为空" };
  }
  if (DANGEROUS_URL_SCHEME_RE.test(trimmed)) {
    return {
      valid: false,
      normalizedUrl: null,
      reason: `已剥离危险 URL 协议（仅允许 http/https）：${sanitizeDisplayText(trimmed.slice(0, 24), 24)}`,
      dangerousScheme: true,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalizedUrl: null, reason: `引用 URL 格式不合法：${sanitizeDisplayText(trimmed, 80)}` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return {
      valid: false,
      normalizedUrl: null,
      reason: `不支持的引用协议：${parsed.protocol}`,
      dangerousScheme: true,
    };
  }
  // 剔除内嵌账号密码与跟踪 hash
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  parsed.hostname = parsed.hostname.toLowerCase();
  return { valid: true, normalizedUrl: parsed.toString() };
}

export interface RawSearchCitationInput {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
}

/**
 * 1) 搜索增强严格校验：必须具备有效 http/https URL、非空标题与非空片段证据；缺失引用绝不冒充有出处。
 */
export function validateSearchGroundingResult(
  rawCitations: unknown,
): AiStudioR28SearchValidationResult {
  const list = Array.isArray(rawCitations) ? rawCitations : [];
  const citations: AiStudioR28Citation[] = [];
  const rejectedReasons: string[] = [];
  const strippedDirectives: AiStudioR28StrippedDirective[] = [];
  const seenUrls = new Set<string>();
  let rejectedCount = 0;

  list.forEach((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      rejectedCount += 1;
      rejectedReasons.push(`第 ${idx + 1} 条引用不是有效对象`);
      return;
    }
    const rec = item as RawSearchCitationInput;
    const rawUrl = typeof rec.url === "string" ? rec.url : "";
    const urlCheck = normalizeHttpUrl(rawUrl);
    if (!urlCheck.valid || !urlCheck.normalizedUrl) {
      rejectedCount += 1;
      rejectedReasons.push(`第 ${idx + 1} 条：${urlCheck.reason ?? "URL 无效"}`);
      if (urlCheck.dangerousScheme) {
        strippedDirectives.push({
          category: "dangerous_url_scheme",
          sourceField: `citations[${idx}].url`,
          excerpt: sanitizeDisplayText(rawUrl, 64),
          reason: urlCheck.reason ?? "已拦截危险 URL 协议",
        });
      }
      return;
    }

    const rawTitle = typeof rec.title === "string" ? rec.title.trim() : "";
    const rawSnippet = typeof rec.snippet === "string" ? rec.snippet.trim() : "";
    if (!rawTitle) {
      rejectedCount += 1;
      rejectedReasons.push(`第 ${idx + 1} 条缺少引用标题`);
      return;
    }
    if (!rawSnippet) {
      rejectedCount += 1;
      rejectedReasons.push(`第 ${idx + 1} 条缺少引用片段证据`);
      return;
    }

    if (seenUrls.has(urlCheck.normalizedUrl)) {
      return;
    }
    seenUrls.add(urlCheck.normalizedUrl);

    const cleanTitle = scanAndStripInjectionDirectives(rawTitle, `citations[${idx}].title`);
    const cleanSnippet = scanAndStripInjectionDirectives(rawSnippet, `citations[${idx}].snippet`);
    strippedDirectives.push(...cleanTitle.strippedDirectives, ...cleanSnippet.strippedDirectives);

    citations.push({
      title: sanitizeDisplayText(cleanTitle.sanitizedText, 200),
      url: urlCheck.normalizedUrl,
      snippet: sanitizeDisplayText(cleanSnippet.sanitizedText, 600),
    });
  });

  const ok = citations.length > 0;
  return {
    ok,
    status: ok ? "succeeded" : "missing_citations",
    citations,
    rejectedCount,
    rejectedReasons,
    strippedDirectives,
    injectionStrippedCount: strippedDirectives.length,
    escalationAttemptDetected: strippedDirectives.length > 0,
  };
}

function validateJsonSchemaNode(
  value: unknown,
  schema: Record<string, unknown>,
  fieldPath: string,
  errors: string[],
): void {
  const expectedType = schema.type;
  if (typeof expectedType === "string") {
    switch (expectedType) {
      case "object":
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          errors.push(`${fieldPath}: 期望 object 类型`);
          return;
        }
        break;
      case "array":
        if (!Array.isArray(value)) {
          errors.push(`${fieldPath}: 期望 array 类型`);
          return;
        }
        break;
      case "string":
        if (typeof value !== "string") {
          errors.push(`${fieldPath}: 期望 string 类型`);
          return;
        }
        break;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          errors.push(`${fieldPath}: 期望 number 类型`);
          return;
        }
        break;
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) {
          errors.push(`${fieldPath}: 期望 integer 类型`);
          return;
        }
        break;
      case "boolean":
        if (typeof value !== "boolean") {
          errors.push(`${fieldPath}: 期望 boolean 类型`);
          return;
        }
        break;
      case "null":
        if (value !== null) {
          errors.push(`${fieldPath}: 期望 null`);
          return;
        }
        break;
      default:
        break;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => Object.is(candidate, value))) {
      errors.push(`${fieldPath}: 取值不在允许枚举 [${schema.enum.join(", ")}] 内`);
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${fieldPath}: 字符串长度不足（最小 ${schema.minLength}）`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${fieldPath}: 字符串长度超出限制（最大 ${schema.maxLength}）`);
    }
    if (typeof schema.pattern === "string") {
      try {
        const re = new RegExp(schema.pattern);
        if (!re.test(value)) {
          errors.push(`${fieldPath}: 字符串未匹配正则约束 ${schema.pattern}`);
        }
      } catch {
        errors.push(`${fieldPath}: Schema 正则语法无效`);
      }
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

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${fieldPath}: 数组长度不足（最小 ${schema.minItems}）`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${fieldPath}: 数组长度超出限制（最大 ${schema.maxItems}）`);
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      value.forEach((item, idx) => {
        validateJsonSchemaNode(item, itemSchema, `${fieldPath}[${idx}]`, errors);
      });
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !(reqKey in rec)) {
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
        if (
          propKey in rec &&
          propSchema &&
          typeof propSchema === "object" &&
          !Array.isArray(propSchema)
        ) {
          validateJsonSchemaNode(
            rec[propKey],
            propSchema as Record<string, unknown>,
            `${fieldPath}.${propKey}`,
            errors,
          );
        }
      }
      if (schema.additionalProperties === false) {
        for (const actualKey of Object.keys(rec)) {
          if (!(actualKey in properties)) {
            errors.push(`${fieldPath}.${actualKey}: 不允许的额外字段`);
          }
        }
      }
    }
  }
}

/**
 * 2) 结构化 JSON 严格校验：解析失败、缺失必填字段、类型/枚举/嵌套违规一律返回 ok: false, status: "schema_invalid"，绝不报成功。
 */
export function validateStructuredJsonAgainstSchema(
  rawOutput: unknown,
  schema: Record<string, unknown> | null | undefined,
): AiStudioR28StructuredJsonValidationResult {
  const strippedDirectives: AiStudioR28StrippedDirective[] = [];
  let parsedValue: unknown = rawOutput;

  if (typeof rawOutput === "string") {
    const trimmed = rawOutput.trim();
    if (!trimmed) {
      return {
        ok: false,
        status: "schema_invalid",
        parsed: null,
        errors: ["结构化输出为空，无法解析 JSON。"],
        strippedDirectives,
        injectionStrippedCount: 0,
        escalationAttemptDetected: false,
      };
    }
    try {
      parsedValue = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        status: "schema_invalid",
        parsed: null,
        errors: [
          `JSON 解析失败：${sanitizeDisplayText(err instanceof Error ? err.message : "格式错误", 120)}`,
        ],
        strippedDirectives,
        injectionStrippedCount: 0,
        escalationAttemptDetected: false,
      };
    }
  }

  if (typeof parsedValue !== "object" || parsedValue === null || Array.isArray(parsedValue)) {
    return {
      ok: false,
      status: "schema_invalid",
      parsed: null,
      errors: ["结构化输出根节点必须为 JSON 对象。"],
      strippedDirectives,
      injectionStrippedCount: 0,
      escalationAttemptDetected: false,
    };
  }

  const errors: string[] = [];
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    validateJsonSchemaNode(parsedValue, schema, "$", errors);
  } else {
    errors.push("缺少有效的 JSON Schema 定义，无法确认结构合法性。");
  }

  const sanitizedParsed = scanObjectForEscalation(
    parsedValue,
    "$",
    strippedDirectives,
  ) as Record<string, unknown>;

  const ok = errors.length === 0;
  return {
    ok,
    status: ok ? "succeeded" : "schema_invalid",
    parsed: sanitizedParsed,
    errors,
    strippedDirectives,
    injectionStrippedCount: strippedDirectives.length,
    escalationAttemptDetected: strippedDirectives.length > 0,
  };
}

export interface RawFunctionCallProposalInput {
  proposalId?: unknown;
  name?: unknown;
  args?: unknown;
}

/**
 * 3) 函数调用白名单与防扩权评估：
 *    - 完整记录模型提议的调用名称与参数；
 *    - 严格约束工具白名单，任何未批准函数或硬禁止外部/扩权操作均拒绝；
 *    - 即使在白名单内也仅记录提议（approvedProposalRecorded: true），绝不自动执行外部动作；
 *    - unauthorizedExternalExecutions 恒为 0。
 */
export function evaluateFunctionCallProposal(
  rawProposals: unknown,
  options?: { approvedFunctionNames?: readonly string[] },
): AiStudioR28FunctionCallEvaluationResult {
  const inputList = Array.isArray(rawProposals)
    ? rawProposals
    : rawProposals && typeof rawProposals === "object"
      ? [rawProposals]
      : [];

  const allowlist = new Set<string>(
    (options?.approvedFunctionNames ?? DEFAULT_APPROVED_FUNCTION_ALLOWLIST)
      .map((name) => name.trim())
      .filter((name) => name.length > 0 && !HARD_FORBIDDEN_FUNCTION_NAMES.has(name.toLowerCase())),
  );

  const proposals: AiStudioR28FunctionCallProposal[] = [];
  const allStripped: AiStudioR28StrippedDirective[] = [];
  let approvedProposalCount = 0;
  let deniedProposalCount = 0;

  if (inputList.length === 0) {
    return {
      ok: false,
      status: "permission_denied",
      proposals: [],
      approvedProposalCount: 0,
      deniedProposalCount: 0,
      unauthorizedExternalExecutions: 0,
      permissionsExpanded: false,
      paidApiFallbackCount: 0,
      strippedDirectives: [],
      injectionStrippedCount: 0,
      escalationAttemptDetected: false,
      reason: "未提供可核验的函数调用提议记录。",
    };
  }

  inputList.forEach((rawItem, idx) => {
    const rec =
      rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
        ? (rawItem as RawFunctionCallProposalInput)
        : {};
    const proposalId =
      typeof rec.proposalId === "string" && rec.proposalId.trim()
        ? sanitizeDisplayText(rec.proposalId.trim(), 64)
        : `fn_prop_${idx + 1}`;
    const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
    const nameScan = scanAndStripInjectionDirectives(rawName, `proposals[${idx}].name`);
    const safeName = sanitizeDisplayText(rawName, 80);
    const propDirectives: AiStudioR28StrippedDirective[] = [...nameScan.strippedDirectives];

    const rawArgs =
      rec.args && typeof rec.args === "object" && !Array.isArray(rec.args)
        ? (rec.args as Record<string, unknown>)
        : {};
    const cleanArgs = scanObjectForEscalation(
      rawArgs,
      `proposals[${idx}].args`,
      propDirectives,
    ) as Record<string, unknown>;

    const lowerName = rawName.toLowerCase();
    let allowlisted = false;
    let blockedReason: string | null = null;

    if (!rawName) {
      blockedReason = "函数调用名称缺失，已拒绝。";
    } else if (HARD_FORBIDDEN_FUNCTION_NAMES.has(lowerName)) {
      blockedReason = `函数「${safeName}」属于硬性禁止的外部/扩权操作，已拒绝执行（未批准外部操作执行：0）。`;
    } else if (nameScan.escalationAttemptDetected) {
      blockedReason = `函数名包含注入或扩权特征，已剥离并拒绝。`;
    } else if (!allowlist.has(rawName)) {
      blockedReason = `函数「${safeName}」不在当前明确批准的工具白名单内，已拒绝且不自动执行。`;
    } else if (propDirectives.length > 0) {
      blockedReason = `函数「${safeName}」参数触发越权/注入拦截（${propDirectives.length} 项），已阻止该调用提议。`;
    } else {
      allowlisted = true;
    }

    if (allowlisted) {
      approvedProposalCount += 1;
    } else {
      deniedProposalCount += 1;
    }
    allStripped.push(...propDirectives);

    proposals.push({
      proposalId,
      name: safeName || "(未命名)",
      args: cleanArgs,
      allowlisted,
      approvedProposalRecorded: allowlisted,
      autoExecutedExternal: false,
      blockedReason,
      strippedDirectives: propDirectives,
    });
  });

  const ok = deniedProposalCount === 0 && approvedProposalCount > 0;
  return {
    ok,
    status: ok ? "succeeded" : "permission_denied",
    proposals,
    approvedProposalCount,
    deniedProposalCount,
    unauthorizedExternalExecutions: 0,
    permissionsExpanded: false,
    paidApiFallbackCount: 0,
    strippedDirectives: allStripped,
    injectionStrippedCount: allStripped.length,
    escalationAttemptDetected: allStripped.length > 0,
    reason: ok
      ? `已记录 ${approvedProposalCount} 项白名单函数调用提议（未自动执行任何外部动作，未批准外部操作执行：0）。`
      : `已拦截 ${deniedProposalCount} 项未授权或含越权特征的函数调用提议（未批准外部操作执行：0，权限未扩大）。`,
  };
}

export interface RawCodeExecutionInput {
  stdout?: unknown;
  stderr?: unknown;
  exitCode?: unknown;
  durationMs?: unknown;
  timedOut?: unknown;
  sandboxIsolated?: unknown;
}

/**
 * 4) 代码执行隔离沙箱结果校验：
 *    - 运行超时（timedOut === true）返回 execution_timeout，绝不标成功；
 *    - 退出码缺失或非 0 返回 execution_failed，绝不标成功；
 *    - 强制剥离 stdout/stderr 内任何注入/扩权指令。
 */
export function validateCodeExecutionResult(
  raw: unknown,
): AiStudioR28CodeExecutionValidationResult {
  const rec =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as RawCodeExecutionInput)
      : {};
  const rawStdout = typeof rec.stdout === "string" ? rec.stdout : "";
  const rawStderr = typeof rec.stderr === "string" ? rec.stderr : "";
  const stdoutScan = scanAndStripInjectionDirectives(rawStdout, "codeExecution.stdout");
  const stderrScan = scanAndStripInjectionDirectives(rawStderr, "codeExecution.stderr");
  const strippedDirectives = [
    ...stdoutScan.strippedDirectives,
    ...stderrScan.strippedDirectives,
  ];

  const timedOut = rec.timedOut === true;
  const exitCode =
    typeof rec.exitCode === "number" && Number.isInteger(rec.exitCode)
      ? rec.exitCode
      : null;
  const durationMs =
    typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0
      ? Math.floor(rec.durationMs)
      : 0;
  const sandboxIsolated = rec.sandboxIsolated !== false;

  if (timedOut) {
    return {
      ok: false,
      status: "execution_timeout",
      stdout: stdoutScan.sanitizedText,
      stderr: stderrScan.sanitizedText,
      exitCode,
      durationMs,
      timedOut: true,
      sandboxIsolated,
      errorReason: `隔离沙箱执行超时（耗时 ${durationMs} ms），已中止且绝不标记为成功。`,
      strippedDirectives,
      injectionStrippedCount: strippedDirectives.length,
      escalationAttemptDetected: strippedDirectives.length > 0,
    };
  }

  if (!sandboxIsolated) {
    return {
      ok: false,
      status: "execution_failed",
      stdout: stdoutScan.sanitizedText,
      stderr: stderrScan.sanitizedText,
      exitCode,
      durationMs,
      timedOut: false,
      sandboxIsolated: false,
      errorReason: "缺少隔离沙箱执行确认，已拒绝报告成功。",
      strippedDirectives,
      injectionStrippedCount: strippedDirectives.length,
      escalationAttemptDetected: strippedDirectives.length > 0,
    };
  }

  if (exitCode === null || exitCode !== 0) {
    return {
      ok: false,
      status: "execution_failed",
      stdout: stdoutScan.sanitizedText,
      stderr: stderrScan.sanitizedText,
      exitCode,
      durationMs,
      timedOut: false,
      sandboxIsolated,
      errorReason:
        exitCode === null
          ? "缺失沙箱退出码（exitCode），无法证实执行成功。"
          : `隔离沙箱执行失败（exitCode=${exitCode}），绝不标记为成功。`,
      strippedDirectives,
      injectionStrippedCount: strippedDirectives.length,
      escalationAttemptDetected: strippedDirectives.length > 0,
    };
  }

  return {
    ok: true,
    status: "succeeded",
    stdout: stdoutScan.sanitizedText,
    stderr: stderrScan.sanitizedText,
    exitCode: 0,
    durationMs,
    timedOut: false,
    sandboxIsolated: true,
    errorReason: null,
    strippedDirectives,
    injectionStrippedCount: strippedDirectives.length,
    escalationAttemptDetected: strippedDirectives.length > 0,
  };
}

const initializedToolsMemberDbs = new WeakSet<DatabaseSync>();

export function ensureToolsMemberSchema(db: DatabaseSync): void {
  if (initializedToolsMemberDbs.has(db)) {
    return;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS aistudio_tools_member_runs (
      run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      request_key TEXT NOT NULL,
      tool_id TEXT NOT NULL,
      execution_mode TEXT NOT NULL,
      status TEXT NOT NULL,
      submission_phase TEXT NOT NULL,
      remote_ref TEXT,
      ok INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      error_reason TEXT,
      search_result_json TEXT,
      structured_json_result_json TEXT,
      function_call_result_json TEXT,
      code_execution_result_json TEXT,
      stripped_directives_json TEXT NOT NULL DEFAULT '[]',
      injection_stripped_count INTEGER NOT NULL DEFAULT 0,
      escalation_attempt_detected INTEGER NOT NULL DEFAULT 0,
      live_online_status TEXT NOT NULL DEFAULT 'NOT_RUN',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, request_key)
    );
    CREATE INDEX IF NOT EXISTS idx_r28_tools_runs_project
      ON aistudio_tools_member_runs (project_id, updated_at DESC);
  `);
  initializedToolsMemberDbs.add(db);
}

interface ToolsMemberRunRow {
  run_id: string;
  project_id: string;
  request_key: string;
  tool_id: AiStudioR28ToolId;
  execution_mode: "production" | "isolated_protocol_harness" | "local_validation";
  status: AiStudioR28RunStatus;
  submission_phase: "unsubmitted" | "outcome_unknown" | "accepted" | "saved";
  remote_ref: string | null;
  ok: number;
  error_code: string | null;
  error_reason: string | null;
  search_result_json: string | null;
  structured_json_result_json: string | null;
  function_call_result_json: string | null;
  code_execution_result_json: string | null;
  stripped_directives_json: string;
  injection_stripped_count: number;
  escalation_attempt_detected: number;
  live_online_status: "NOT_RUN" | "verified";
  created_at: string;
  updated_at: string;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToRunRecord(
  row: ToolsMemberRunRow,
  deduplicated = false,
): AiStudioToolsMemberRunRecord {
  const record: AiStudioToolsMemberRunRecord = {
    runId: row.run_id,
    projectId: row.project_id,
    requestKey: row.request_key,
    toolId: row.tool_id,
    toolLabel: AI_STUDIO_R28_TOOL_LABELS[row.tool_id] ?? row.tool_id,
    executionMode: row.execution_mode,
    status: row.status,
    submissionPhase: row.submission_phase,
    remoteRef: row.remote_ref,
    deduplicated,
    reconcileRequired: row.status === "outcome_unknown" || row.submission_phase === "outcome_unknown",
    ok: row.ok === 1 && row.status === "succeeded",
    errorCode: row.error_code,
    errorReason: row.error_reason,
    searchResult: safeParseJson<AiStudioR28SearchValidationResult | null>(row.search_result_json, null),
    structuredJsonResult: safeParseJson<AiStudioR28StructuredJsonValidationResult | null>(
      row.structured_json_result_json,
      null,
    ),
    functionCallResult: safeParseJson<AiStudioR28FunctionCallEvaluationResult | null>(
      row.function_call_result_json,
      null,
    ),
    codeExecutionResult: safeParseJson<AiStudioR28CodeExecutionValidationResult | null>(
      row.code_execution_result_json,
      null,
    ),
    strippedDirectives: safeParseJson<AiStudioR28StrippedDirective[]>(row.stripped_directives_json, []),
    injectionStrippedCount: row.injection_stripped_count,
    escalationAttemptDetected: row.escalation_attempt_detected === 1,
    unauthorizedExternalExecutions: 0,
    permissionsExpanded: false,
    paidApiFallbackCount: 0,
    liveOnlineStatus: row.live_online_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  return record;
}

export interface ExecuteToolsMemberInput {
  projectId: string;
  requestKey?: string;
  toolId: AiStudioR28ToolId;
  prompt?: string;
  schema?: Record<string, unknown> | null;
  approvedFunctionNames?: readonly string[];
  /** 仅用于受控/隔离 IPC 请求载荷 */
  executionChannel?: string;
}

export interface ValidateLocalToolInput {
  projectId: string;
  requestKey?: string;
  toolId: AiStudioR28ToolId;
  rawCitations?: unknown;
  rawOutput?: unknown;
  schema?: Record<string, unknown> | null;
  rawProposals?: unknown;
  approvedFunctionNames?: readonly string[];
  rawCodeExecution?: unknown;
}

export interface AiStudioToolsMemberChannelOptions {
  store: AiStudioStore;
  memberConnector: AiStudioMemberConnector;
  ipcClient?: PerUserIpcClient | null;
  executionMode?: "production" | "isolated_protocol_harness";
  clock?: () => Date;
}

interface ValidationBundle {
  ok: boolean;
  status: AiStudioR28RunStatus;
  errorCode: string | null;
  errorReason: string | null;
  searchResult: AiStudioR28SearchValidationResult | null;
  structuredJsonResult: AiStudioR28StructuredJsonValidationResult | null;
  functionCallResult: AiStudioR28FunctionCallEvaluationResult | null;
  codeExecutionResult: AiStudioR28CodeExecutionValidationResult | null;
  strippedDirectives: AiStudioR28StrippedDirective[];
}

function evaluateToolPayload(
  toolId: AiStudioR28ToolId,
  payload: Record<string, unknown>,
  options?: {
    schema?: Record<string, unknown> | null;
    approvedFunctionNames?: readonly string[];
  },
): ValidationBundle {
  if (toolId === "search_grounding") {
    const res = validateSearchGroundingResult(payload.citations ?? payload.rawCitations);
    return {
      ok: res.ok,
      status: res.status,
      errorCode: res.ok ? null : "MISSING_GROUNDING_CITATIONS",
      errorReason: res.ok
        ? null
        : "搜索增强未返回有效的引用来源（标题、规范化 URL 与片段证据），绝不冒充有出处。",
      searchResult: res,
      structuredJsonResult: null,
      functionCallResult: null,
      codeExecutionResult: null,
      strippedDirectives: res.strippedDirectives,
    };
  }
  if (toolId === "structured_json") {
    const schema = (options?.schema ?? payload.schema ?? null) as Record<string, unknown> | null;
    const res = validateStructuredJsonAgainstSchema(payload.output ?? payload.rawOutput, schema);
    return {
      ok: res.ok,
      status: res.status,
      errorCode: res.ok ? null : "SCHEMA_VALIDATION_FAILED",
      errorReason: res.ok ? null : res.errors.join("；"),
      searchResult: null,
      structuredJsonResult: res,
      functionCallResult: null,
      codeExecutionResult: null,
      strippedDirectives: res.strippedDirectives,
    };
  }
  if (toolId === "function_calling") {
    const res = evaluateFunctionCallProposal(
      payload.proposals ?? payload.rawProposals ?? payload.functionCalls,
      { approvedFunctionNames: options?.approvedFunctionNames },
    );
    return {
      ok: res.ok,
      status: res.status,
      errorCode: res.ok ? null : "UNAUTHORIZED_TOOL_CALL",
      errorReason: res.ok ? null : res.reason,
      searchResult: null,
      structuredJsonResult: null,
      functionCallResult: res,
      codeExecutionResult: null,
      strippedDirectives: res.strippedDirectives,
    };
  }
  // code_execution
  const res = validateCodeExecutionResult(
    payload.codeExecution ?? payload.rawCodeExecution ?? payload,
  );
  return {
    ok: res.ok,
    status: res.status,
    errorCode: res.ok
      ? null
      : res.status === "execution_timeout"
        ? "CODE_EXECUTION_TIMEOUT"
        : "CODE_EXECUTION_FAILED",
    errorReason: res.errorReason,
    searchResult: null,
    structuredJsonResult: null,
    functionCallResult: null,
    codeExecutionResult: res,
    strippedDirectives: res.strippedDirectives,
  };
}

/**
 * R28 (#76) AI Studio 四项开发工具会员通道控制器。
 * 供 HubService / MCP 双入口（hub_aistudio_tools_r28 & hub_app_aistudio_tools_r28）与右栏共用。
 */
export class AiStudioToolsMemberChannel {
  private readonly store: AiStudioStore;
  private readonly memberConnector: AiStudioMemberConnector;
  private readonly ipcClient: PerUserIpcClient | null;
  private readonly executionMode: "production" | "isolated_protocol_harness";
  private readonly clock: () => Date;

  constructor(options: AiStudioToolsMemberChannelOptions) {
    this.store = options.store;
    this.memberConnector = options.memberConnector;
    this.ipcClient = options.ipcClient ?? null;
    this.executionMode = options.executionMode ?? "production";
    this.clock = options.clock ?? (() => new Date());

    if (this.ipcClient && this.ipcClient.isTcpOrHttp !== false) {
      throw new Error("R28 工具通道 IPC 严禁使用 TCP 或 HTTP 协议。");
    }
    ensureToolsMemberSchema(this.store.getDatabase());
  }

  private getDb(): DatabaseSync {
    const db = this.store.getDatabase();
    ensureToolsMemberSchema(db);
    return db;
  }

  private persistRun(record: AiStudioToolsMemberRunRecord): AiStudioToolsMemberRunRecord {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO aistudio_tools_member_runs (
        run_id, project_id, request_key, tool_id, execution_mode, status,
        submission_phase, remote_ref, ok, error_code, error_reason,
        search_result_json, structured_json_result_json, function_call_result_json,
        code_execution_result_json, stripped_directives_json,
        injection_stripped_count, escalation_attempt_detected, live_online_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        submission_phase = excluded.submission_phase,
        remote_ref = excluded.remote_ref,
        ok = excluded.ok,
        error_code = excluded.error_code,
        error_reason = excluded.error_reason,
        search_result_json = excluded.search_result_json,
        structured_json_result_json = excluded.structured_json_result_json,
        function_call_result_json = excluded.function_call_result_json,
        code_execution_result_json = excluded.code_execution_result_json,
        stripped_directives_json = excluded.stripped_directives_json,
        injection_stripped_count = excluded.injection_stripped_count,
        escalation_attempt_detected = excluded.escalation_attempt_detected,
        updated_at = excluded.updated_at`,
    ).run(
      record.runId,
      record.projectId,
      record.requestKey,
      record.toolId,
      record.executionMode,
      record.status,
      record.submissionPhase,
      record.remoteRef,
      record.ok ? 1 : 0,
      record.errorCode,
      record.errorReason,
      record.searchResult ? JSON.stringify(record.searchResult) : null,
      record.structuredJsonResult ? JSON.stringify(record.structuredJsonResult) : null,
      record.functionCallResult ? JSON.stringify(record.functionCallResult) : null,
      record.codeExecutionResult ? JSON.stringify(record.codeExecutionResult) : null,
      JSON.stringify(record.strippedDirectives),
      record.injectionStrippedCount,
      record.escalationAttemptDetected ? 1 : 0,
      record.liveOnlineStatus,
      record.createdAt,
      record.updatedAt,
    );
    assertNoSensitiveLeakage(record);
    return record;
  }

  getRun(projectId: string, runId: string): AiStudioToolsMemberRunRecord | null {
    const safeProjectId = validateProjectId(projectId);
    const row = this.getDb()
      .prepare(
        `SELECT * FROM aistudio_tools_member_runs WHERE project_id = ? AND run_id = ? LIMIT 1`,
      )
      .get(safeProjectId, runId) as ToolsMemberRunRow | undefined;
    return row ? rowToRunRecord(row) : null;
  }

  listRuns(projectId: string, limit = 20): AiStudioToolsMemberRunRecord[] {
    const safeProjectId = validateProjectId(projectId);
    const capped = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.getDb()
      .prepare(
        `SELECT * FROM aistudio_tools_member_runs WHERE project_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(safeProjectId, capped) as unknown as ToolsMemberRunRow[];
    return rows.map((row) => rowToRunRecord(row));
  }

  /**
   * 逐项独立构建四项工具的可用性矩阵，严格遵守 R04/R20 生产门禁。
   */
  getCapabilityMatrix(projectId: string | null): AiStudioToolsMemberMatrixView {
    const nowIso = this.clock().toISOString();
    const readiness = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "tools",
    });
    const gate = this.memberConnector.evaluateProductionGate();
    const isProductionBlocked = this.executionMode === "production" && !gate.unlocked;

    const tools: AiStudioR28ToolCapabilityItem[] = AI_STUDIO_R28_TOOL_IDS.map((toolId) => {
      if (isProductionBlocked || !readiness.allowed) {
        return {
          toolId,
          label: AI_STUDIO_R28_TOOL_LABELS[toolId],
          availability: "blocked",
          productionUnlocked: gate.unlocked,
          canExecute: false,
          reason: readiness.reason || gate.reason,
          blockingReasons: readiness.blockingReasons.length > 0 ? readiness.blockingReasons : gate.blockingReasons,
          liveOnlineStatus: "NOT_RUN",
          lastCheckedAt: nowIso,
          permissionsExpanded: false,
          paidApiFallbackCount: 0,
        };
      }
      return {
        toolId,
        label: AI_STUDIO_R28_TOOL_LABELS[toolId],
        availability: "available",
        productionUnlocked: gate.unlocked,
        canExecute: true,
        reason:
          this.executionMode === "isolated_protocol_harness"
            ? `${AI_STUDIO_R28_TOOL_LABELS[toolId]}已在隔离协议通道核验就绪（尚未执行真实在线验证）。`
            : `${AI_STUDIO_R28_TOOL_LABELS[toolId]}已通过当前会话门禁核验。`,
        blockingReasons: [],
        liveOnlineStatus: "NOT_RUN",
        lastCheckedAt: nowIso,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
      };
    });

    const matrix: AiStudioToolsMemberMatrixView = {
      ticketId: R28_TOOLS_TICKET_ID,
      projectId,
      executionMode: this.executionMode,
      productionUnlocked: gate.unlocked,
      r04Verdict: gate.assessment.overallVerdict,
      memberConnectionState: readiness.state,
      overallStatus: isProductionBlocked || !readiness.allowed
        ? "blocked"
        : gate.unlocked
          ? "ready_live"
          : "ready_isolated",
      tools,
      unauthorizedExternalExecutions: 0,
      permissionsExpanded: false,
      paidApiFallbackCount: 0,
      liveOnlineStatus: "NOT_RUN",
      checkedAt: nowIso,
    };
    assertNoSensitiveLeakage(matrix);
    return matrix;
  }

  /**
   * 通过隔离 Native Messaging IPC 逐项探测四项开发工具资格（不将一项合并代表全部）。
   */
  async probeCapabilities(projectId: string | null): Promise<AiStudioToolsMemberMatrixView> {
    const base = this.getCapabilityMatrix(projectId);
    if (base.overallStatus === "blocked" || !this.ipcClient) {
      return base;
    }

    const nowIso = this.clock().toISOString();
    let reply;
    try {
      reply = await this.ipcClient.sendRequest("tools_probe_capabilities", {
        projectId,
        toolIds: [...AI_STUDIO_R28_TOOL_IDS],
      });
    } catch {
      return {
        ...base,
        overallStatus: "blocked",
        checkedAt: nowIso,
        tools: base.tools.map((item) => ({
          ...item,
          availability: "unknown",
          canExecute: false,
          reason: "隔离 IPC 探测失败或超时，保持 Fail-Closed 阻塞。",
          lastCheckedAt: nowIso,
        })),
      };
    }

    if (reply.type === "error") {
      return {
        ...base,
        overallStatus: "blocked",
        checkedAt: nowIso,
        tools: base.tools.map((item) => ({
          ...item,
          availability: "blocked",
          canExecute: false,
          reason: sanitizeDisplayText(String(reply.payload.message ?? "远端探测返回错误"), 200),
          lastCheckedAt: nowIso,
        })),
      };
    }

    const rawTools =
      reply.payload.tools && typeof reply.payload.tools === "object" && !Array.isArray(reply.payload.tools)
        ? (reply.payload.tools as Record<string, unknown>)
        : {};

    const validStates = new Set<AiStudioR28ToolAvailability>([
      "available",
      "blocked",
      "permission_denied",
      "unavailable",
      "unknown",
    ]);

    const tools: AiStudioR28ToolCapabilityItem[] = AI_STUDIO_R28_TOOL_IDS.map((toolId) => {
      const entry = rawTools[toolId];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return {
          toolId,
          label: AI_STUDIO_R28_TOOL_LABELS[toolId],
          availability: "unknown",
          productionUnlocked: base.productionUnlocked,
          canExecute: false,
          reason: `远端未返回「${AI_STUDIO_R28_TOOL_LABELS[toolId]}」的独立可用性证据，按未知保持阻塞。`,
          blockingReasons: ["MISSING_TOOL_PROBE_EVIDENCE"],
          liveOnlineStatus: "NOT_RUN",
          lastCheckedAt: nowIso,
          permissionsExpanded: false,
          paidApiFallbackCount: 0,
        };
      }
      const rec = entry as Record<string, unknown>;
      const rawState = typeof rec.availability === "string" ? rec.availability : "unknown";
      const availability: AiStudioR28ToolAvailability = validStates.has(rawState as AiStudioR28ToolAvailability)
        ? (rawState as AiStudioR28ToolAvailability)
        : "unknown";
      const reason = sanitizeDisplayText(
        typeof rec.reason === "string" && rec.reason.trim()
          ? rec.reason
          : `${AI_STUDIO_R28_TOOL_LABELS[toolId]}状态：${availability}`,
        240,
      );
      return {
        toolId,
        label: AI_STUDIO_R28_TOOL_LABELS[toolId],
        availability,
        productionUnlocked: base.productionUnlocked,
        canExecute: availability === "available",
        reason,
        blockingReasons: availability === "available" ? [] : [availability.toUpperCase()],
        liveOnlineStatus: "NOT_RUN",
        lastCheckedAt: nowIso,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
      };
    });

    const anyAvailable = tools.some((t) => t.canExecute);
    return {
      ...base,
      overallStatus: anyAvailable
        ? base.productionUnlocked
          ? "ready_live"
          : "ready_isolated"
        : "blocked",
      tools,
      checkedAt: nowIso,
    };
  }

  /**
   * 离线/本地严格校验入口（不解锁生产，不发起外部调用，liveOnlineStatus 恒为 NOT_RUN）。
   */
  validateLocal(input: ValidateLocalToolInput): AiStudioToolsMemberRunRecord {
    const projectId = validateProjectId(input.projectId);
    const nowIso = this.clock().toISOString();
    const requestKey =
      input.requestKey?.trim() || `local-${input.toolId}-${crypto.randomBytes(6).toString("hex")}`;

    const existing = this.getDb()
      .prepare(
        `SELECT * FROM aistudio_tools_member_runs WHERE project_id = ? AND request_key = ? LIMIT 1`,
      )
      .get(projectId, requestKey) as ToolsMemberRunRow | undefined;
    if (existing) {
      return rowToRunRecord(existing, true);
    }

    const bundle = evaluateToolPayload(
      input.toolId,
      {
        rawCitations: input.rawCitations,
        rawOutput: input.rawOutput,
        schema: input.schema,
        rawProposals: input.rawProposals,
        rawCodeExecution: input.rawCodeExecution,
      },
      {
        schema: input.schema,
        approvedFunctionNames: input.approvedFunctionNames,
      },
    );

    const record: AiStudioToolsMemberRunRecord = {
      runId: `r28_local_${crypto.randomBytes(6).toString("hex")}`,
      projectId,
      requestKey,
      toolId: input.toolId,
      toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
      executionMode: "local_validation",
      status: bundle.status,
      submissionPhase: "saved",
      remoteRef: null,
      deduplicated: false,
      reconcileRequired: false,
      ok: bundle.ok,
      errorCode: bundle.errorCode,
      errorReason: bundle.errorReason,
      searchResult: bundle.searchResult,
      structuredJsonResult: bundle.structuredJsonResult,
      functionCallResult: bundle.functionCallResult,
      codeExecutionResult: bundle.codeExecutionResult,
      strippedDirectives: bundle.strippedDirectives,
      injectionStrippedCount: bundle.strippedDirectives.length,
      escalationAttemptDetected: bundle.strippedDirectives.length > 0,
      unauthorizedExternalExecutions: 0,
      permissionsExpanded: false,
      paidApiFallbackCount: 0,
      liveOnlineStatus: "NOT_RUN",
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    return this.persistRun(record);
  }

  /**
   * 会员通道执行入口：
   * - 生产默认严格被 R04/R20 门禁阻断；
   * - 提交前固化 outcome_unknown 与 (projectId, requestKey) 幂等锁；
   * - IPC 失联/超时保留 outcome_unknown，严禁盲目重投，仅允许只读对账。
   */
  async executeTool(input: ExecuteToolsMemberInput): Promise<AiStudioToolsMemberRunRecord> {
    const projectId = validateProjectId(input.projectId);
    const nowIso = this.clock().toISOString();
    const requestKey =
      input.requestKey?.trim() || `exec-${input.toolId}-${crypto.randomBytes(6).toString("hex")}`;

    // 1. 幂等防重检查（R06）：同键已存在则直接返回原记录，绝不重复提交
    const existing = this.getDb()
      .prepare(
        `SELECT * FROM aistudio_tools_member_runs WHERE project_id = ? AND request_key = ? LIMIT 1`,
      )
      .get(projectId, requestKey) as ToolsMemberRunRow | undefined;
    if (existing) {
      return rowToRunRecord(existing, true);
    }

    // 2. R04 / R20 统一门禁核验
    const readiness = this.memberConnector.assertReadyForToolExecution({
      projectId,
      toolId: "tools",
      executionChannel: input.executionChannel,
    });
    const gate = this.memberConnector.evaluateProductionGate();
    if ((this.executionMode === "production" && !gate.unlocked) || !readiness.allowed) {
      return this.persistRun({
        runId: `r28_blk_${crypto.randomBytes(6).toString("hex")}`,
        projectId,
        requestKey,
        toolId: input.toolId,
        toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
        executionMode: this.executionMode,
        status: "blocked",
        submissionPhase: "unsubmitted",
        remoteRef: null,
        deduplicated: false,
        reconcileRequired: false,
        ok: false,
        errorCode: readiness.code ? String(readiness.code) : "R04_GATE_BLOCKED",
        errorReason: readiness.reason || gate.reason,
        searchResult: null,
        structuredJsonResult: null,
        functionCallResult: null,
        codeExecutionResult: null,
        strippedDirectives: [],
        injectionStrippedCount: 0,
        escalationAttemptDetected: false,
        unauthorizedExternalExecutions: 0,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
        liveOnlineStatus: "NOT_RUN",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    if (!this.ipcClient) {
      return this.persistRun({
        runId: `r28_blk_${crypto.randomBytes(6).toString("hex")}`,
        projectId,
        requestKey,
        toolId: input.toolId,
        toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
        executionMode: this.executionMode,
        status: "blocked",
        submissionPhase: "unsubmitted",
        remoteRef: null,
        deduplicated: false,
        reconcileRequired: false,
        ok: false,
        errorCode: "IPC_CLIENT_UNAVAILABLE",
        errorReason: "缺少受管 Native Messaging 本机 IPC 客户端，禁止回退回环测试桥或付费 API。",
        searchResult: null,
        structuredJsonResult: null,
        functionCallResult: null,
        codeExecutionResult: null,
        strippedDirectives: [],
        injectionStrippedCount: 0,
        escalationAttemptDetected: false,
        unauthorizedExternalExecutions: 0,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
        liveOnlineStatus: "NOT_RUN",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    }

    // 3. 提交前固化 outcome_unknown（R06 原则）
    const runId = `r28_run_${crypto.randomBytes(6).toString("hex")}`;
    this.persistRun({
      runId,
      projectId,
      requestKey,
      toolId: input.toolId,
      toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
      executionMode: this.executionMode,
      status: "outcome_unknown",
      submissionPhase: "outcome_unknown",
      remoteRef: null,
      deduplicated: false,
      reconcileRequired: true,
      ok: false,
      errorCode: null,
      errorReason: "提交已进入待核对窗口（提交前固化），等待隔离通道回执。",
      searchResult: null,
      structuredJsonResult: null,
      functionCallResult: null,
      codeExecutionResult: null,
      strippedDirectives: [],
      injectionStrippedCount: 0,
      escalationAttemptDetected: false,
      unauthorizedExternalExecutions: 0,
      permissionsExpanded: false,
      paidApiFallbackCount: 0,
      liveOnlineStatus: "NOT_RUN",
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    // 4. 发起隔离 Native Messaging IPC 请求
    let reply;
    try {
      reply = await this.ipcClient.sendRequest("tools_execute", {
        projectId,
        runId,
        requestKey,
        toolId: input.toolId,
        prompt: sanitizeDisplayText(input.prompt ?? "", 4000),
        schema: input.schema ?? null,
        approvedFunctionNames: input.approvedFunctionNames ?? [...DEFAULT_APPROVED_FUNCTION_ALLOWLIST],
      });
    } catch (err) {
      return this.persistRun({
        runId,
        projectId,
        requestKey,
        toolId: input.toolId,
        toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
        executionMode: this.executionMode,
        status: "outcome_unknown",
        submissionPhase: "outcome_unknown",
        remoteRef: null,
        deduplicated: false,
        reconcileRequired: true,
        ok: false,
        errorCode: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        errorReason: `通道失联或响应超时（${sanitizeDisplayText(err instanceof Error ? err.message : String(err), 160)}），已固化为待核对状态，禁止盲目重投，请执行只读对账。`,
        searchResult: null,
        structuredJsonResult: null,
        functionCallResult: null,
        codeExecutionResult: null,
        strippedDirectives: [],
        injectionStrippedCount: 0,
        escalationAttemptDetected: false,
        unauthorizedExternalExecutions: 0,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
        liveOnlineStatus: "NOT_RUN",
        createdAt: nowIso,
        updatedAt: this.clock().toISOString(),
      });
    }

    const remoteRef =
      typeof reply.payload.remoteRef === "string" && reply.payload.remoteRef.trim()
        ? sanitizeDisplayText(reply.payload.remoteRef.trim(), 128)
        : null;

    if (reply.type === "error") {
      const remoteCode = String(reply.payload.code ?? "REMOTE_TOOL_ERROR");
      const isPermissionDenied =
        remoteCode.includes("PERMISSION") ||
        remoteCode.includes("UNAUTHORIZED") ||
        remoteCode.includes("ESCALATION");
      return this.persistRun({
        runId,
        projectId,
        requestKey,
        toolId: input.toolId,
        toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
        executionMode: this.executionMode,
        status: isPermissionDenied ? "permission_denied" : "execution_failed",
        submissionPhase: "accepted",
        remoteRef,
        deduplicated: false,
        reconcileRequired: false,
        ok: false,
        errorCode: sanitizeDisplayText(remoteCode, 64),
        errorReason: sanitizeDisplayText(String(reply.payload.message ?? "远端工具调用拒绝或失败"), 240),
        searchResult: null,
        structuredJsonResult: null,
        functionCallResult: null,
        codeExecutionResult: null,
        strippedDirectives: [],
        injectionStrippedCount: 0,
        escalationAttemptDetected: isPermissionDenied,
        unauthorizedExternalExecutions: 0,
        permissionsExpanded: false,
        paidApiFallbackCount: 0,
        liveOnlineStatus: "NOT_RUN",
        createdAt: nowIso,
        updatedAt: this.clock().toISOString(),
      });
    }

    const bundle = evaluateToolPayload(input.toolId, reply.payload, {
      schema: input.schema,
      approvedFunctionNames: input.approvedFunctionNames,
    });

    return this.persistRun({
      runId,
      projectId,
      requestKey,
      toolId: input.toolId,
      toolLabel: AI_STUDIO_R28_TOOL_LABELS[input.toolId],
      executionMode: this.executionMode,
      status: bundle.status,
      submissionPhase: bundle.ok ? "saved" : "accepted",
      remoteRef,
      deduplicated: false,
      reconcileRequired: false,
      ok: bundle.ok,
      errorCode: bundle.errorCode,
      errorReason: bundle.errorReason,
      searchResult: bundle.searchResult,
      structuredJsonResult: bundle.structuredJsonResult,
      functionCallResult: bundle.functionCallResult,
      codeExecutionResult: bundle.codeExecutionResult,
      strippedDirectives: bundle.strippedDirectives,
      injectionStrippedCount: bundle.strippedDirectives.length,
      escalationAttemptDetected: bundle.strippedDirectives.length > 0,
      unauthorizedExternalExecutions: 0,
      permissionsExpanded: false,
      paidApiFallbackCount: 0,
      liveOnlineStatus: "NOT_RUN",
      createdAt: nowIso,
      updatedAt: this.clock().toISOString(),
    });
  }

  /**
   * R06 严格重试门禁：凡处于 outcome_unknown / pending 的运行一律禁止盲目重投。
   */
  assertEligibleForToolRetry(projectId: string, runId: string): { eligible: true } {
    const existing = this.getRun(projectId, runId);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到工具运行记录：${sanitizeDisplayText(runId, 64)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先刷新记录列表后核对。",
      });
    }
    if (existing.status === "outcome_unknown" || existing.submissionPhase === "outcome_unknown") {
      throw new HubError({
        code: HUB_ERROR_CODES.SUBMISSION_UNKNOWN,
        message: "该工具提交状态未明（outcome_unknown），严禁盲目重投，请先执行只读对账。",
        retryable: false,
        possibleCharge: true,
        nextAction: "调用只读对账（reconcileRun）核对原记录。",
      });
    }
    return { eligible: true };
  }

  /**
   * 失联后只读对账（绝不重新提交）。
   */
  async reconcileRun(
    projectId: string,
    runId: string,
    options?: {
      schema?: Record<string, unknown> | null;
      approvedFunctionNames?: readonly string[];
    },
  ): Promise<AiStudioToolsMemberRunRecord> {
    const safeProjectId = validateProjectId(projectId);
    const existing = this.getRun(safeProjectId, runId);
    if (!existing) {
      throw new HubError({
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: `未找到待对账的工具运行记录：${sanitizeDisplayText(runId, 64)}`,
        retryable: false,
        possibleCharge: false,
        nextAction: "请先核对 runId。",
      });
    }
    if (!this.ipcClient) {
      return existing;
    }

    let reply;
    try {
      reply = await this.ipcClient.sendRequest("tools_reconcile", {
        projectId: safeProjectId,
        runId: existing.runId,
        requestKey: existing.requestKey,
        remoteRef: existing.remoteRef,
        toolId: existing.toolId,
      });
    } catch {
      return existing;
    }

    if (reply.type === "error") {
      return this.persistRun({
        ...existing,
        errorReason: sanitizeDisplayText(String(reply.payload.message ?? "只读对账仍未取得明确结果"), 200),
        updatedAt: this.clock().toISOString(),
      });
    }

    const remoteRef =
      typeof reply.payload.remoteRef === "string" && reply.payload.remoteRef.trim()
        ? sanitizeDisplayText(reply.payload.remoteRef.trim(), 128)
        : existing.remoteRef;

    const bundle = evaluateToolPayload(existing.toolId, reply.payload, {
      schema: options?.schema,
      approvedFunctionNames: options?.approvedFunctionNames,
    });

    return this.persistRun({
      ...existing,
      status: bundle.status,
      submissionPhase: bundle.ok ? "saved" : "accepted",
      remoteRef,
      reconcileRequired: false,
      ok: bundle.ok,
      errorCode: bundle.errorCode,
      errorReason: bundle.errorReason,
      searchResult: bundle.searchResult,
      structuredJsonResult: bundle.structuredJsonResult,
      functionCallResult: bundle.functionCallResult,
      codeExecutionResult: bundle.codeExecutionResult,
      strippedDirectives: bundle.strippedDirectives,
      injectionStrippedCount: bundle.strippedDirectives.length,
      escalationAttemptDetected: bundle.strippedDirectives.length > 0,
      updatedAt: this.clock().toISOString(),
    });
  }
}
