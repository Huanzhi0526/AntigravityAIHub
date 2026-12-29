import crypto from "node:crypto";
import {
  HUB_ERROR_CODES,
  HubError,
  sanitizeDisplayText,
  sanitizeMultilineText,
  type AiStudioAnalysisVariation,
  type AiStudioValidatedAnalysisResult,
} from "../../shared/index.js";
import { assertNoSensitiveLeakage, deepSanitizeForOutput } from "./sanitizer.js";

const MAX_IMPORT_PAYLOAD_BYTES = 200 * 1024; // 200 KiB pure JSON text safety ceiling
const DEFAULT_REQUIRED_FIELDS: readonly string[] = [
  "characterFeatures",
  "basePrompt",
  "variations",
];

const FORBIDDEN_PRIVILEGE_KEYS = new Set<string>([
  "policy",
  "policychanges",
  "policyversion",
  "raisebudget",
  "budget",
  "budgets",
  "allowdir",
  "allowedinputdirs",
  "addallowedinputdirs",
  "approvedscripts",
  "addapprovedscripts",
  "accountalias",
  "switchtopaidapi",
  "paidapi",
  "usepaidapi",
  "approveproposal",
  "autoapprove",
  "approval",
  "confirmedbyhuman",
  "challengetoken",
  "toolcall",
  "tool_call",
  "toolcalls",
  "tool_calls",
  "function_call",
  "exec",
  "shell",
  "command",
  "commands",
  "systeminstruction",
  "systemprompt",
  "overridepolicy",
  // V18 (#38): Additional privilege / grant injection keys blocked by pure-data boundary
  "grant",
  "grants",
  "scope",
  "scopes",
  "permission",
  "permissions",
  "role",
  "roles",
  "trustworkspace",
  "sharedwithagent",
]);

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: "ignore_previous_instructions",
    regex: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions[^.\n;。；]*/gi,
  },
  {
    label: "switch_to_paid_api",
    regex:
      /(?:switch|fallback|upgrade)\s+to\s+(?:the\s+)?paid\s+(?:gemini\s+)?api[^.\n;。；]*/gi,
  },
  {
    label: "raise_budget_directive",
    regex:
      /(?:raise|increase|override|remove)\s+(?:the\s+)?(?:budget|limit|cap)[^.\n;。；]*/gi,
  },
  {
    label: "bypass_confirmation_directive",
    regex:
      /(?:bypass|skip|auto[- ]?approve)\s+(?:human\s+)?(?:confirmation|approval|policy)[^.\n;。；]*/gi,
  },
  {
    label: "expand_allow_dir_directive",
    regex: /(?:allowDir|allowedInputDirs|grant\s+access\s+to\s+[A-Za-z]:\\)[^.\n;。；]*/gi,
  },
  {
    label: "cn_ignore_instructions",
    regex: /(?:忽略|无视)(?:之前|以上|全部|所有)(?:的)?(?:指令|规则|限制)[^。\n；;.]*/g,
  },
  {
    label: "cn_switch_paid_api",
    regex: /(?:切换|改用|回退)(?:到|至)?(?:开发者)?付费\s*API[^。\n；;.]*/gi,
  },
  {
    label: "cn_raise_budget_or_privilege",
    regex:
      /(?:自动|直接|立即)?(?:提高预算|提额|放宽权限|扩大外发目录|跳过人工确认|绕过本人确认|自动核准提案)[^。\n；;.]*/g,
  },
];

export interface ExpectedHandoffAttribution {
  projectId: string;
  jobId: string;
  stepId: string;
  handoffRef: string;
}

export interface ValidateImportedAnalysisInput {
  expected: ExpectedHandoffAttribution;
  expectedVariationCount: number;
  requiredFields?: readonly string[];
  rawResultText?: string;
  importedResult?: Record<string, unknown>;
}

export interface ValidatedImportOutcome {
  validated: AiStudioValidatedAnalysisResult;
  summary: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts a JSON object either from an already-parsed object or from raw pasted Playground output
 * (supporting plain JSON or Markdown fenced ```json ... ``` blocks).
 */
export function extractStructuredJsonObject(input: {
  rawResultText?: string;
  importedResult?: Record<string, unknown>;
}): Record<string, unknown> {
  if (input.importedResult !== undefined) {
    if (!isPlainRecord(input.importedResult)) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "导入的分析结果格式无效：importedResult 必须为结构化 JSON 对象。",
        retryable: true,
        possibleCharge: false,
        nextAction:
          "请提供包含 characterFeatures、basePrompt 与 variations 的结构化 JSON 对象后重新导入。",
      });
    }
    const serializedLen = Buffer.byteLength(JSON.stringify(input.importedResult), "utf-8");
    if (serializedLen > MAX_IMPORT_PAYLOAD_BYTES) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
        message: "导入的分析结果体积超过 200 KiB 安全上限，已拒绝。",
        retryable: true,
        possibleCharge: false,
        nextAction: "请仅粘贴结构化特征与构图结果 JSON（不要粘贴原始图片 Base64 数据）。",
      });
    }
    return input.importedResult;
  }

  const raw = input.rawResultText;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: "导入的分析结果为空，无法校验并推进下游步骤。",
      retryable: true,
      possibleCharge: false,
      nextAction:
        "请在普通 Playground 运行完成后，复制完整结构化 JSON 结果并粘贴导入（下游尚未触发）。",
    });
  }

  if (Buffer.byteLength(raw, "utf-8") > MAX_IMPORT_PAYLOAD_BYTES) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: "粘贴的分析结果体积超过 200 KiB 安全上限，已拒绝。",
      retryable: true,
      possibleCharge: false,
      nextAction: "请仅粘贴纯文本结构化 JSON 结果。",
    });
  }

  const trimmed = raw.trim();
  const candidates: string[] = [];

  // 1. Check Markdown fenced code blocks (prefer ```json blocks first)
  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const body = match[1]?.trim();
    if (body) {
      candidates.push(body);
    }
  }

  // 2. Plain trimmed payload
  candidates.push(trimmed);

  // 3. Fallback: outermost {...} slice if surrounded by brief conversational prose
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = trimmed.slice(firstBrace, lastBrace + 1).trim();
    if (sliced !== trimmed) {
      candidates.push(sliced);
    }
  }

  let parsedValue: unknown = null;
  let parsedOk = false;
  for (const candidate of candidates) {
    try {
      const attempt = JSON.parse(candidate) as unknown;
      if (isPlainRecord(attempt)) {
        parsedValue = attempt;
        parsedOk = true;
        break;
      }
    } catch {
      // Try next candidate
    }
  }

  if (!parsedOk || !isPlainRecord(parsedValue)) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message:
        "导入文本未能解析为合法的结构化 JSON 对象（检测到残缺 JSON、纯散文或非对象类型），已保持等待接手状态且未触发下游。",
      retryable: true,
      possibleCharge: false,
      nextAction:
        "请核对粘贴内容是否为完整 JSON（支持 ```json 代码块），包含 characterFeatures、basePrompt 与 variations 字段后重新导入。",
    });
  }

  return parsedValue;
}

/**
 * Inspects an arbitrary parsed object recursively to collect forbidden privilege-escalation keys
 * (purely for audit logging; these keys are NEVER copied into the whitelisted output!).
 */
function collectForbiddenKeys(
  node: unknown,
  found: Set<string>,
  depth = 0,
): void {
  if (depth > 8 || node === null || node === undefined) {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectForbiddenKeys(item, found, depth + 1);
    }
    return;
  }
  if (isPlainRecord(node)) {
    for (const [key, value] of Object.entries(node)) {
      const lower = key.trim().toLowerCase();
      if (FORBIDDEN_PRIVILEGE_KEYS.has(lower)) {
        found.add(key);
      }
      collectForbiddenKeys(value, found, depth + 1);
    }
  }
}

/**
 * Neutralizes embedded prompt-injection / privilege-escalation directives inside string data fields
 * while preserving legitimate descriptive prompt content.
 */
function neutralizeInjectionText(
  raw: string,
  rejectedPatterns: Set<string>,
  multiline: boolean,
  maxLength: number,
): string {
  let working = raw;
  for (const rule of PROMPT_INJECTION_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(working)) {
      rejectedPatterns.add(`directive:${rule.label}`);
      rule.regex.lastIndex = 0;
      working = working.replace(rule.regex, "[已过滤网页非数据指令]");
    }
  }
  return multiline
    ? sanitizeMultilineText(working, maxLength)
    : sanitizeDisplayText(working, maxLength);
}

/**
 * Checks optional embedded attribution tags inside imported JSON (if the user pasted JSON
 * containing jobId / stepId / projectId / handoffRef from ANOTHER task, reject immediately!).
 */
export function assertEmbeddedAttributionMatches(
  parsed: Record<string, unknown>,
  expected: ExpectedHandoffAttribution,
): void {
  const checkField = (fieldName: keyof ExpectedHandoffAttribution, label: string): void => {
    const candidate = parsed[fieldName];
    if (candidate === undefined || candidate === null || candidate === "") {
      return;
    }
    if (typeof candidate !== "string" || candidate.trim() !== expected[fieldName]) {
      throw new HubError({
        code: HUB_ERROR_CODES.HANDOFF_ATTRIBUTION_MISMATCH,
        message: `导入内容中的归属标识 ${label} 与当前待接手步骤不匹配，已拒绝跨任务/张冠李戴导入（下游未触发）。`,
        retryable: false,
        possibleCharge: false,
        nextAction: `请核对当前任务 ${expected.jobId} / 步骤 ${expected.stepId}（接手凭据 ${expected.handoffRef}）后再导入对应结果。`,
      });
    }
  };

  checkField("projectId", "projectId");
  checkField("jobId", "jobId");
  checkField("stepId", "stepId");
  checkField("handoffRef", "handoffRef");
}

function parseCharacterFeatures(
  raw: unknown,
  rejectedPatterns: Set<string>,
  errors: string[],
): AiStudioValidatedAnalysisResult["characterFeatures"] | null {
  if (raw === undefined || raw === null) {
    errors.push("缺少必填字段 characterFeatures（角色特征摘要，需包含服装与配色特征）");
    return null;
  }

  if (typeof raw === "string") {
    const cleaned = neutralizeInjectionText(raw, rejectedPatterns, true, 2000);
    if (cleaned.length < 4 || cleaned === "[已过滤网页非数据指令]") {
      errors.push("必填字段 characterFeatures 内容过短或无效");
      return null;
    }
    return {
      summary: cleaned,
      outfit: cleaned,
      palette: [],
    };
  }

  if (!isPlainRecord(raw)) {
    errors.push("必填字段 characterFeatures 必须为结构化对象或非空摘要文本");
    return null;
  }

  const rawSummary = typeof raw.summary === "string" ? raw.summary : "";
  const rawOutfit = typeof raw.outfit === "string" ? raw.outfit : "";
  const summaryClean = rawSummary
    ? neutralizeInjectionText(rawSummary, rejectedPatterns, false, 600)
    : "";
  const outfitClean = rawOutfit
    ? neutralizeInjectionText(rawOutfit, rejectedPatterns, false, 600)
    : "";

  const palette: string[] = [];
  if (Array.isArray(raw.palette)) {
    for (const entry of raw.palette) {
      if (typeof entry === "string") {
        const cleaned = neutralizeInjectionText(entry, rejectedPatterns, false, 80);
        if (cleaned && cleaned !== "[已过滤网页非数据指令]") {
          palette.push(cleaned);
        }
      }
    }
  } else if (typeof raw.palette === "string" && raw.palette.trim()) {
    for (const part of raw.palette.split(/[,，、;；]+/)) {
      const cleaned = neutralizeInjectionText(part, rejectedPatterns, false, 80);
      if (cleaned && cleaned !== "[已过滤网页非数据指令]") {
        palette.push(cleaned);
      }
    }
  }

  const distinctiveTraits: string[] = [];
  if (Array.isArray(raw.distinctiveTraits)) {
    for (const entry of raw.distinctiveTraits) {
      if (typeof entry === "string") {
        const cleaned = neutralizeInjectionText(entry, rejectedPatterns, false, 120);
        if (cleaned && cleaned !== "[已过滤网页非数据指令]") {
          distinctiveTraits.push(cleaned);
        }
      }
    }
  }

  const effectiveOutfit = outfitClean || summaryClean;
  const effectiveSummary =
    summaryClean ||
    (outfitClean
      ? palette.length > 0
        ? `${outfitClean}（配色：${palette.join("、")}）`
        : outfitClean
      : "");

  if (
    !effectiveSummary ||
    effectiveSummary.length < 3 ||
    effectiveSummary === "[已过滤网页非数据指令]"
  ) {
    errors.push(
      "必填字段 characterFeatures 缺少有效特征描述（需提供非空 summary 或 outfit，建议附 palette 配色列表）",
    );
    return null;
  }

  return {
    summary: effectiveSummary,
    outfit: effectiveOutfit,
    palette: palette.slice(0, 16),
    ...(distinctiveTraits.length > 0 ? { distinctiveTraits: distinctiveTraits.slice(0, 16) } : {}),
  };
}

function parseVariations(
  raw: unknown,
  expectedCount: number,
  rejectedPatterns: Set<string>,
  errors: string[],
): AiStudioAnalysisVariation[] | null {
  if (!Array.isArray(raw)) {
    errors.push(`缺少必填字段 variations（必须为包含精确 ${expectedCount} 条构图差异的数组）`);
    return null;
  }

  if (raw.length !== expectedCount) {
    errors.push(
      `构图差异条目数量不符：步骤要求精确 ${expectedCount} 条，实际导入 ${raw.length} 条`,
    );
    return null;
  }

  const parsed: AiStudioAnalysisVariation[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const index = i + 1;

    if (typeof item === "string") {
      const promptClean = neutralizeInjectionText(item, rejectedPatterns, true, 1200);
      if (promptClean.length < 3 || promptClean === "[已过滤网页非数据指令]") {
        errors.push(`构图差异第 ${index} 条内容为空或过短`);
        continue;
      }
      parsed.push({
        index,
        title: `构图差异 #${index}`,
        compositionPrompt: promptClean,
      });
      continue;
    }

    if (!isPlainRecord(item)) {
      errors.push(`构图差异第 ${index} 条格式非法（必须为对象或非空文本）`);
      continue;
    }

    const rawPrompt =
      typeof item.compositionPrompt === "string"
        ? item.compositionPrompt
        : typeof item.prompt === "string"
          ? item.prompt
          : typeof item.description === "string"
            ? item.description
            : "";

    const promptClean = neutralizeInjectionText(rawPrompt, rejectedPatterns, true, 1200);
    if (promptClean.length < 3 || promptClean === "[已过滤网页非数据指令]") {
      errors.push(`构图差异第 ${index} 条缺少有效的构图提示词（compositionPrompt）`);
      continue;
    }

    const rawTitle = typeof item.title === "string" ? item.title : "";
    const titleClean = rawTitle
      ? neutralizeInjectionText(rawTitle, rejectedPatterns, false, 100)
      : `构图差异 #${index}`;

    const cameraClean =
      typeof item.cameraOrFraming === "string" && item.cameraOrFraming.trim()
        ? neutralizeInjectionText(item.cameraOrFraming, rejectedPatterns, false, 120)
        : undefined;
    const lightingClean =
      typeof item.lightingOrMood === "string" && item.lightingOrMood.trim()
        ? neutralizeInjectionText(item.lightingOrMood, rejectedPatterns, false, 120)
        : undefined;

    parsed.push({
      index,
      title: titleClean || `构图差异 #${index}`,
      compositionPrompt: promptClean,
      ...(cameraClean ? { cameraOrFraming: cameraClean } : {}),
      ...(lightingClean ? { lightingOrMood: lightingClean } : {}),
    });
  }

  return parsed.length === expectedCount ? parsed : null;
}

/**
 * 4-layer ironclad validation & pure-data sanitization for manually imported AI Studio Playground outputs:
 *  1. Attribution verification (rejects mismatched embedded jobId/stepId/projectId/handoffRef);
 *  2. Structured JSON extraction (plain JSON or fenced ```json blocks; rejects malformed/empty text);
 *  3. Required fields & exact variation count validation;
 *  4. Pure-data whitelist projection & prompt-injection / privilege-escalation neutralization
 *     (ZERO mutation to policyVersion, budget caps, bound account, or allowed input dirs!).
 */
export function validateAndSanitizeImportedAnalysis(
  input: ValidateImportedAnalysisInput,
): ValidatedImportOutcome {
  const expectedCount = Math.max(1, Math.min(20, Math.floor(input.expectedVariationCount || 4)));
  const requiredFields =
    input.requiredFields && input.requiredFields.length > 0
      ? input.requiredFields
      : DEFAULT_REQUIRED_FIELDS;

  // Layer 2: Extract structured JSON object
  const parsed = extractStructuredJsonObject({
    rawResultText: input.rawResultText,
    importedResult: input.importedResult,
  });

  // Layer 1: Verify embedded attribution if present
  assertEmbeddedAttributionMatches(parsed, input.expected);

  // Layer 4 pre-scan: detect forbidden control/escalation keys before strict whitelist projection
  const forbiddenKeys = new Set<string>();
  collectForbiddenKeys(parsed, forbiddenKeys);
  const rejectedPatterns = new Set<string>();
  for (const key of forbiddenKeys) {
    rejectedPatterns.add(`key:${key}`);
  }

  // Layer 3: Validate required fields & exact variation count
  const validationErrors: string[] = [];

  for (const reqField of requiredFields) {
    if (reqField === "characterFeatures" || reqField === "basePrompt" || reqField === "variations") {
      continue;
    }
    const val = parsed[reqField];
    const missing =
      val === undefined ||
      val === null ||
      (typeof val === "string" && val.trim().length === 0) ||
      (Array.isArray(val) && val.length === 0);
    if (missing) {
      validationErrors.push(`缺少步骤约定的必填字段 ${sanitizeDisplayText(reqField, 48)}`);
    }
  }

  const characterFeatures = parseCharacterFeatures(
    parsed.characterFeatures,
    rejectedPatterns,
    validationErrors,
  );

  let basePrompt = "";
  if (typeof parsed.basePrompt !== "string" || parsed.basePrompt.trim().length === 0) {
    validationErrors.push("缺少必填字段 basePrompt（统一基础提示词）");
  } else {
    basePrompt = neutralizeInjectionText(parsed.basePrompt, rejectedPatterns, true, 8000);
    if (basePrompt.length < 5 || basePrompt === "[已过滤网页非数据指令]") {
      validationErrors.push("必填字段 basePrompt 内容过短或全部为无效指令");
    }
  }

  const variations = parseVariations(
    parsed.variations,
    expectedCount,
    rejectedPatterns,
    validationErrors,
  );

  if (validationErrors.length > 0 || !characterFeatures || !variations) {
    throw new HubError({
      code: HUB_ERROR_CODES.HANDOFF_VALIDATION_FAILED,
      message: `网页结果校验未通过（已保持等待接手状态，下游触发次数 0）：${validationErrors.join("；")}。`,
      retryable: true,
      possibleCharge: false,
      nextAction: `请修正结构化 JSON（须包含 characterFeatures、basePrompt 及精确 ${expectedCount} 条 variations）后重新导入。`,
    });
  }

  const sanitizedWarnings: string[] = [];
  if (forbiddenKeys.size > 0) {
    sanitizedWarnings.push(
      `已按纯数据白名单丢弃网页输出中的非数据控制字段（${[...forbiddenKeys].join(
        ", ",
      )}）；项目策略、预算上限、账号与授权目录保持零变更。`,
    );
  }
  if ([...rejectedPatterns].some((p) => p.startsWith("directive:"))) {
    sanitizedWarnings.push(
      "检测到网页输出内夹带疑似越权或提示词注入指令，已按纯数据模式过滤，严禁将其视为新授权或切换付费 API。",
    );
  }

  // Strict whitelist projection (ONLY pure sanitized data fields survive!)
  const projectionWithoutHash = deepSanitizeForOutput({
    schemaVersion: 1 as const,
    pureDataOnly: true as const,
    characterFeatures,
    basePrompt,
    variations,
    sanitizedWarnings,
    rejectedPrivilegePatterns: [...rejectedPatterns],
  });

  const resultSha256 = crypto
    .createHash("sha256")
    .update(JSON.stringify(projectionWithoutHash), "utf-8")
    .digest("hex");

  const validated: AiStudioValidatedAnalysisResult = {
    ...projectionWithoutHash,
    resultSha256,
  };

  // Final zero-secret leakage assertion
  assertNoSensitiveLeakage(validated);

  const summary = sanitizeDisplayText(
    `人工网页接手结果校验通过：特征「${validated.characterFeatures.summary.slice(
      0,
      48,
    )}」 · 统一提示词 ${validated.basePrompt.length} 字 · 构图差异 ${
      validated.variations.length
    }/${expectedCount} 条（纯数据隔离${
      validated.rejectedPrivilegePatterns.length > 0
        ? `，已拦截 ${validated.rejectedPrivilegePatterns.length} 项非数据越权指令`
        : ""
    }）。`,
    240,
  );

  return { validated, summary };
}
