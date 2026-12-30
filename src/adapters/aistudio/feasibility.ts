import type {
  AiStudioCheckLiveStatus,
  AiStudioComplianceAssessment,
  AiStudioFeasibilityAssessment,
  AiStudioFeasibilityCheckItem,
  AiStudioFeasibilityEvidenceSource,
  AiStudioFeasibilityRouteEvaluation,
  AiStudioFeasibilityRouteStatus,
  AiStudioFeasibilityVerdict,
  AiStudioMinimalCheckId,
  AiStudioOfflineContractStatus,
} from "../../shared/types.js";

// ============================================================
// R04 (#52): AI Studio 会员网页接入可行性裁决与 R20 生产门禁
// 纯 TypeScript 模块（零 node:* 依赖，零敏感路径/账号/凭据）。
// ============================================================

export const AI_STUDIO_FEASIBILITY_TICKET_ID = "R04-issue-52" as const;

export const AI_STUDIO_NAMED_PIPE_PATTERN = "\\\\.\\pipe\\ai-hub-nm-<userHash>" as const;

export const AI_STUDIO_FEASIBILITY_VERDICT_LABELS: Record<AiStudioFeasibilityVerdict, string> = {
  adoptable: "可采用（已证实合规、可分发且 7 项在线实测通过）",
  blocked: "受阻（未解锁会员在线执行）",
};

export const AI_STUDIO_ROUTE_STATUS_LABELS: Record<AiStudioFeasibilityRouteStatus, string> = {
  rejected_extra_agent_cost_and_no_direct_api: "已否决（无直接控制 API 且会额外消耗 Agent 额度）",
  technically_designed_but_blocked_by_tos_distribution_and_live_verification:
    "技术架构已设计，但受条款合规、商店分发与在线实测阻塞",
  offline_test_only_google_login_rejection_risk: "仅限离线测试（Google 可能拒绝自动化登录）",
  explicitly_prohibited_as_substitute: "明确禁止作为会员渠道替代方案",
  isolated_test_only: "仅限本机隔离测试（禁止用于生产或宣称在线打通）",
};

export const AI_STUDIO_CHECK_LIVE_STATUS_LABELS: Record<AiStudioCheckLiveStatus, string> = {
  NOT_RUN: "NOT_RUN（未测）",
  blocked: "受阻",
  passed: "已通过",
};

export const AI_STUDIO_OFFLINE_STATUS_LABELS: Record<AiStudioOfflineContractStatus, string> = {
  offline_contract_verified: "离线契约已核对",
  not_applicable: "不适用（需在线核实）",
  NOT_RUN: "NOT_RUN（未测）",
};

export const AI_STUDIO_MINIMAL_CHECK_ORDER: readonly AiStudioMinimalCheckId[] = [
  "identity",
  "billing_detection",
  "submit",
  "current_turn_readback",
  "stop",
  "reopen",
  "account_switch",
] as const;

export const AI_STUDIO_MINIMAL_CHECK_LABELS: Record<AiStudioMinimalCheckId, string> = {
  identity: "身份核验（账号绑定与会话归属）",
  billing_detection: "计费识别（区分网页会员日额度与付费 API 项目）",
  submit: "受控提交（一次性许可绑定与防重复提交）",
  current_turn_readback: "获取本轮结果（区分本轮新回答与历史输出）",
  stop: "停止与中断核对（确认实际执行与可能消费）",
  reopen: "重开恢复（按远端会话引用找回原任务）",
  account_switch: "切号检测（账号变更时旧许可立即失效）",
};

const PRIMARY_SOURCES = {
  googleAiPlans: "https://aistudio.google.com/docs/google-ai-plans",
  googleAiStudioTerms: "https://aistudio.google.com/docs/terms",
  googleDevelopersTerms: "https://developers.google.com/terms",
  antigravityMcpApps: "https://antigravity.google/docs/mcp-apps/",
  antigravityBrowser: "https://antigravity.google/docs/browser/",
  chromeNativeMessaging: "https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging",
  chromeStoreDistribution: "https://developer.chrome.com/docs/extensions/how-to/distribute/install-extensions",
  chromeActiveTab: "https://developer.chrome.com/docs/extensions/develop/concepts/activeTab",
  googleAutomatedLoginBlock: "https://support.google.com/accounts/answer/7675428?hl=en",
  playwrightPersistentContext:
    "https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context",
  geminiApiCli: "https://github.com/google-gemini/gemini-api-cli",
  geminiJsSdk: "https://github.com/googleapis/js-genai",
} as const;

export interface AiStudioFeasibilityLiveCheckInput {
  liveStatus: AiStudioCheckLiveStatus;
  reason?: string;
  evidenceRef?: string | null;
}

export interface AiStudioFeasibilityEvidenceInput {
  evaluatedAt?: string;
  evidenceSource?: AiStudioFeasibilityEvidenceSource;
  termsCleared?: boolean;
  officialThirdPartyMemberApiAvailable?: boolean;
  storeDistributionVerified?: boolean;
  fixedExtensionIdVerified?: boolean;
  userInstallConfirmed?: boolean;
  hostBrowserDirectApiVerified?: boolean;
  bridgeKind?: "none" | "local_mock_chromium" | "host_browser_adapter" | "test_double";
  liveOnlinePlaygroundVerified?: boolean;
  externalRealCallsVerified?: number;
  suggestedApiKeyPresent?: boolean;
  manualHandoffAvailable?: boolean;
  liveChecks?: Partial<Record<AiStudioMinimalCheckId, AiStudioFeasibilityLiveCheckInput>>;
}

export interface R20ProductionGateDecision {
  unlocked: boolean;
  reason: string;
  blockingReasons: string[];
}

const DEFAULT_OFFLINE_CONTRACT_BY_CHECK: Record<
  AiStudioMinimalCheckId,
  { status: AiStudioOfflineContractStatus; reason: string; ref: string }
> = {
  identity: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对账号绑定与期望账号比对（risk-evaluator / step-permit）；真实在线 aistudio.google.com 身份读取尚未授权实测。",
    ref: "src/adapters/aistudio/step-permit.ts",
  },
  billing_detection: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对免费/付费/未知三态及付费 Key 硬拦截；真实网页会员与付费项目切换 DOM 识别尚未授权实测（无钥匙图标不等于免费）。",
    ref: "src/adapters/aistudio/risk-evaluator.ts",
  },
  submit: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对一次性步骤许可、提交前复查与防重锁；真实在线 aistudio.google.com 网页提交未执行且未获条款放行。",
    ref: "src/adapters/aistudio/auto-playground-driver.ts",
  },
  current_turn_readback: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对输出 JSON 校验与结果导入（回环测试桥仅模拟 DOM）；真实网页区分本轮新结果与历史内容尚未授权实测。",
    ref: "src/adapters/aistudio/result-importer.ts",
  },
  stop: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对中止转入 reconciling 状态并禁止盲目重投；真实网页停止执行及消费核对尚未授权实测。",
    ref: "src/adapters/aistudio/auto-playground-driver.ts",
  },
  reopen: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对按 remoteSessionRef 只读对账找回（lookupRemoteAttempt）；真实网页关闭重开与会话恢复尚未授权实测。",
    ref: "src/adapters/aistudio/auto-playground-driver.ts",
  },
  account_switch: {
    status: "offline_contract_verified",
    reason:
      "离线契约已核对账号变化时旧许可立即失效并阻断提交；真实网页多账号切换识别尚未授权实测。",
    ref: "src/adapters/aistudio/step-permit.ts",
  },
};

const NON_SUBSTITUTABILITY_RULES: readonly string[] = [
  "禁止使用 127.0.0.1 回环测试桥（loopback_test_bridge / local_mock_chromium）解锁生产门禁或宣称真实在线通过。",
  "禁止以人工网页复制粘贴/人工搬运（manual_web_handoff）冒充 AI Studio 会员自动接入达标。",
  "禁止以官方开发者 API（Gemini API CLI / JS SDK / API Key / Cloud 赠金）替代消费级会员网页日额度。",
  "禁止将默认关闭的自动运行开关或 externalRealCallsDelta 恒为 0 的模拟回执视为真实在线调用证据。",
  "未获服务条款合规确认、商店审核固定 ID 及 7 项真实在线回读前，R20 生产门禁必须保持 blocked。",
] as const;

const DEFAULT_RETEST_CONDITIONS: readonly string[] = [
  "获得 Google 官方对 AI Studio 会员网页自动化或通用第三方插件配额 API 的明确许可/合规结论。",
  "完成限定域名的 Chrome 扩展（https://aistudio.google.com/*）商店审核、固定扩展 ID、签名发行与本人安装确认验证。",
  "在用户明确授权、独立测试账号与预算边界下，逐项实测通过 7 项在线检查（identity、billing_detection、submit、current_turn_readback、stop、reopen、account_switch）。",
  "接入独立于测试桥的生产适配器并记录真实外部调用审计，严禁修改 liveOnlineVerified 标志冒充实测。",
] as const;

function buildRouteEvaluations(
  hostBrowserDirectApiVerified: boolean,
  termsCleared: boolean,
  storeDistributionVerified: boolean,
  allLiveChecksPassed: boolean,
): AiStudioFeasibilityRouteEvaluation[] {
  const chromeBlockers: string[] = [];
  if (!termsCleared) {
    chromeBlockers.push(
      "平台服务条款（aistudio.google.com/docs/terms 与 developers.google.com/terms）尚未对消费级会员网页 DOM 自动化放行。",
    );
  }
  if (!storeDistributionVerified) {
    chromeBlockers.push(
      "Windows 正常发行需通过 Chrome Web Store 审核、固定扩展 ID、签名与用户显式安装确认；activeTab 无法支撑跨次自主运行。",
    );
  }
  if (!allLiveChecksPassed) {
    chromeBlockers.push(
      "7 项在线最小验证（身份、计费识别、提交、本轮回读、停止、重开、切号）尚未在真实 aistudio.google.com 授权实测（当前均为 NOT_RUN）。",
    );
  }

  return [
    {
      id: "antigravity_builtin_browser",
      title: "路线 A：反重力内置浏览器",
      status: "rejected_extra_agent_cost_and_no_direct_api",
      statusLabel: AI_STUDIO_ROUTE_STATUS_LABELS.rejected_extra_agent_cost_and_no_direct_api,
      viableAsProductionMemberBackend: false,
      extraAgentQuotaCost: true,
      requiresUserDeployServer: false,
      openTcpPort: false,
      summary: hostBrowserDirectApiVerified
        ? "宿主公开直接控制接口仍需与额外额度及条款合规一并核实。"
        : "MCP Apps 右栏 tools/call 仅路由到所属 MCP 服务；ui/message 会向对话线程发送提示词并触发 LLM/Agent，产生额外额度消耗。宿主未提供免额度直控内置浏览器并回传结构化 DOM 的公开 API。",
      blockers: [
        "无公开编程接口让 MCP 服务或右栏直接接管内置浏览器并取得结构化 DOM 回读。",
        "借道 ui/message 发起后台对话会额外消耗 Agent 额度，违背“手动操作不默认改成对话”的产品边界。",
      ],
      primarySources: [PRIMARY_SOURCES.antigravityMcpApps, PRIMARY_SOURCES.antigravityBrowser],
    },
    {
      id: "chrome_native_messaging_ipc",
      title: "路线 B：限定域名 Chrome 扩展 + Native Messaging + 本机 Named Pipe IPC",
      status: "technically_designed_but_blocked_by_tos_distribution_and_live_verification",
      statusLabel:
        AI_STUDIO_ROUTE_STATUS_LABELS.technically_designed_but_blocked_by_tos_distribution_and_live_verification,
      viableAsProductionMemberBackend: false,
      extraAgentQuotaCost: false,
      requiresUserDeployServer: false,
      openTcpPort: false,
      summary: `技术方案复用现有由 Antigravity 拉起的 Hub MCP 进程：Native Messaging Host 由 Chrome 按需经 stdio 启动（零用户部署服务器、零开放 TCP 端口），通过按当前用户隔离的 Windows 命名管道（${AI_STUDIO_NAMED_PIPE_PATTERN}）与 Hub IPC 协调，绝不争用 MCP stdio；扩展权限严格限定 https://aistudio.google.com/*。`,
      blockers: chromeBlockers,
      primarySources: [
        PRIMARY_SOURCES.chromeNativeMessaging,
        PRIMARY_SOURCES.chromeStoreDistribution,
        PRIMARY_SOURCES.chromeActiveTab,
        PRIMARY_SOURCES.googleAiStudioTerms,
      ],
    },
    {
      id: "playwright_persistent_context",
      title: "路线 C：Playwright 持久化浏览器上下文",
      status: "offline_test_only_google_login_rejection_risk",
      statusLabel: AI_STUDIO_ROUTE_STATUS_LABELS.offline_test_only_google_login_rejection_risk,
      viableAsProductionMemberBackend: false,
      extraAgentQuotaCost: false,
      requiresUserDeployServer: false,
      openTcpPort: false,
      summary: "仅适合本地离线测试及隔离契约回归。Google 可能拒绝受自动化软件控制的浏览器登录，且同样受条款限制。",
      blockers: [
        "Google 官方支持文档明确可能拒绝受自动化软件控制的浏览器登录，严禁尝试绕过检测。",
        "不具备正式面向普通 Windows 用户的商店审核分发与条款放行前提。",
      ],
      primarySources: [
        PRIMARY_SOURCES.playwrightPersistentContext,
        PRIMARY_SOURCES.googleAutomatedLoginBlock,
      ],
    },
    {
      id: "developer_api_substitute",
      title: "路线 D：官方开发者 API（Gemini API CLI / JS SDK）替代会员网页",
      status: "explicitly_prohibited_as_substitute",
      statusLabel: AI_STUDIO_ROUTE_STATUS_LABELS.explicitly_prohibited_as_substitute,
      viableAsProductionMemberBackend: false,
      extraAgentQuotaCost: false,
      requiresUserDeployServer: false,
      openTcpPort: false,
      summary:
        "官方开发者 API 使用独立的 API 项目凭据与计费体系；月度 Cloud 赠金不保证零现金支出，绝不能替代消费级 Google AI Pro/Ultra 网页会员日额度。",
      blockers: [
        "计费池与消费级会员网页日额度严格隔离，默认关闭且严禁自动回退。",
        "即便用户另行选择开发者 API，也不计入 AI Studio 会员网页接入验收。",
      ],
      primarySources: [
        PRIMARY_SOURCES.googleAiPlans,
        PRIMARY_SOURCES.googleDevelopersTerms,
        PRIMARY_SOURCES.geminiApiCli,
        PRIMARY_SOURCES.geminiJsSdk,
      ],
    },
    {
      id: "loopback_test_bridge",
      title: "路线 E：127.0.0.1 回环 HTTP 测试桥（现有 0.2 离线设施）",
      status: "isolated_test_only",
      statusLabel: AI_STUDIO_ROUTE_STATUS_LABELS.isolated_test_only,
      viableAsProductionMemberBackend: false,
      extraAgentQuotaCost: false,
      requiresUserDeployServer: false,
      openTcpPort: true,
      summary:
        "仅限多进程隔离测试驱动本机无头 Chromium 模拟 DOM；liveOnlineVerified 硬锁定为 false，且 auto-playground-driver 真实调用增量为 0。禁止作为生产方案或用户安装要求。",
      blockers: [
        "硬锁定仅允许 http://127.0.0.1 回环地址，不能连接真实 aistudio.google.com。",
        "不属于正式发行路径，禁止用于解锁生产门禁。",
      ],
      primarySources: [PRIMARY_SOURCES.googleAiStudioTerms],
    },
  ];
}

/**
 * R04 (#52) authoritative feasibility evaluation for AI Studio consumer member web access.
 *
 * Security & truthfulness invariant:
 * - Default verdict is STRICTLY `"blocked"` with `liveMemberExecutionUnlocked: false`.
 * - Loopback test bridges (`loopback_test_bridge` / `local_mock_chromium` / `test_double`),
 *   manual copy-paste handoffs (`manual_web_handoff`), and paid Developer API credentials
 *   (`developer_api` / `suggestedApiKeyPresent`) are EXPLICITLY rejected as unlocking evidence.
 */
export function evaluateAiStudioFeasibility(
  input: AiStudioFeasibilityEvidenceInput = {},
): AiStudioFeasibilityAssessment {
  const evaluatedAt = input.evaluatedAt ?? new Date().toISOString();
  const rejectedSubstituteSignals: string[] = [];

  const requestedSource: AiStudioFeasibilityEvidenceSource = input.evidenceSource ?? "none";

  // Reject any attempt to use prohibited substitutes as member unlock evidence
  if (
    requestedSource === "loopback_test_bridge" ||
    input.bridgeKind === "local_mock_chromium" ||
    input.bridgeKind === "test_double"
  ) {
    rejectedSubstituteSignals.push(
      "已拒绝：127.0.0.1 回环测试桥 / local_mock_chromium / test_double 仅限隔离离线测试，不能解锁会员生产执行门禁。",
    );
  }
  if (requestedSource === "manual_web_handoff" || input.manualHandoffAvailable === true) {
    rejectedSubstituteSignals.push(
      "已拒绝：人工网页接手/复制粘贴（manual_web_handoff）不能替代会员网页自动接入达标。",
    );
  }
  if (requestedSource === "developer_api" || input.suggestedApiKeyPresent === true) {
    rejectedSubstituteSignals.push(
      "已拒绝：开发者 API / API Key（developer_api）计费独立且不保证零现金支出，不能用于替代或解锁会员网页执行。",
    );
  }

  const qualifyingEvidenceSource: AiStudioFeasibilityEvidenceSource =
    requestedSource === "live_member_session_verified" &&
    input.bridgeKind === "host_browser_adapter" &&
    input.liveOnlinePlaygroundVerified === true &&
    (input.externalRealCallsVerified ?? 0) > 0
      ? "live_member_session_verified"
      : "none";

  const termsCleared = Boolean(input.termsCleared === true);
  const officialThirdPartyMemberApiExists = Boolean(
    input.officialThirdPartyMemberApiAvailable === true,
  );
  const storeDistributionVerified = Boolean(input.storeDistributionVerified === true);
  const fixedExtensionIdVerified = Boolean(input.fixedExtensionIdVerified === true);
  const userInstallConfirmed = Boolean(input.userInstallConfirmed === true);
  const hostBrowserDirectApiVerified = Boolean(input.hostBrowserDirectApiVerified === true);

  // Build all 7 minimal checks. Without qualifying live evidence, liveStatus stays strictly NOT_RUN/blocked.
  const minimalChecks: AiStudioFeasibilityCheckItem[] = AI_STUDIO_MINIMAL_CHECK_ORDER.map((id) => {
    const offline = DEFAULT_OFFLINE_CONTRACT_BY_CHECK[id];
    const override = input.liveChecks?.[id];
    let liveStatus: AiStudioCheckLiveStatus = "NOT_RUN";
    let reason = offline.reason;
    let primaryEvidenceRef: string | null = offline.ref;

    if (override) {
      if (
        override.liveStatus === "passed" &&
        qualifyingEvidenceSource === "live_member_session_verified"
      ) {
        liveStatus = "passed";
        reason = override.reason ?? "已由授权真实在线会员会话核实通过。";
        primaryEvidenceRef = override.evidenceRef ?? null;
      } else if (override.liveStatus === "blocked") {
        liveStatus = "blocked";
        reason = override.reason ?? "当前受条款、分发或授权阻塞，无法执行真实在线验证。";
        primaryEvidenceRef = override.evidenceRef ?? offline.ref;
      } else if (override.liveStatus === "passed") {
        // Attempted to claim passed using substitute/unverified evidence — keep NOT_RUN honestly!
        liveStatus = "NOT_RUN";
        reason =
          "未提供符合条件的真实在线会员会话证据（已拒绝测试桥、模拟或开发者 API 替代证据），保持 NOT_RUN。";
        primaryEvidenceRef = offline.ref;
      } else {
        liveStatus = "NOT_RUN";
        reason = override.reason ?? offline.reason;
        primaryEvidenceRef = override.evidenceRef ?? offline.ref;
      }
    }

    return {
      id,
      label: AI_STUDIO_MINIMAL_CHECK_LABELS[id],
      requiredForUnlock: true,
      liveStatus,
      offlineContractStatus: offline.status,
      reason,
      primaryEvidenceRef,
    };
  });

  const allLiveChecksPassed = minimalChecks.every((c) => c.liveStatus === "passed");
  const complianceBlockingReasons: string[] = [];

  if (!termsCleared) {
    complianceBlockingReasons.push(
      "服务条款（aistudio.google.com/docs/terms、developers.google.com/terms）未对消费级会员网页 DOM 自动化放行。",
    );
  }
  if (!officialThirdPartyMemberApiExists) {
    complianceBlockingReasons.push(
      "Google AI Plans（aistudio.google.com/docs/google-ai-plans）将消费级 Pro/Ultra 日额度限定于官方网页界面，不存在通用第三方会员配额 API。",
    );
  }
  if (!storeDistributionVerified || !fixedExtensionIdVerified || !userInstallConfirmed) {
    complianceBlockingReasons.push(
      "Chrome 扩展商店审核分发、固定扩展 ID 及用户显式安装确认尚未完成（Windows 正常发行不得依赖开发者模式或静默安装）。",
    );
  }

  const complianceAssessment: AiStudioComplianceAssessment = {
    memberQuotaScope: "web_ui_only",
    memberQuotaWebOnlyConfirmed: true,
    termsPermitAutomatedMemberDom: termsCleared,
    officialThirdPartyMemberApiExists,
    chromeWebStoreDistributionRequired: true,
    storeDistributionVerified,
    fixedExtensionIdRequired: true,
    fixedExtensionIdVerified,
    explicitUserInstallConfirmRequired: true,
    userInstallConfirmed,
    hostPermissionScope: "https://aistudio.google.com/*",
    activeTabSufficientForAutonomousRun: false,
    nativeMessagingStdioIsolated: true,
    developerApiBillingSeparate: true,
    cloudCreditGuaranteesZeroCashSpend: false,
    summary:
      "消费级 Google AI Pro/Ultra 日额度仅限官方网页界面使用，不存在通用第三方插件配额 API；程序化接入被条款引导至计费独立的官方 Gemini API（月度 Cloud 赠金不保证零现金支出）。Chrome Native Messaging + 限定域名扩展在 Windows 正式分发需经商店审核、固定 ID 及本人安装确认。",
    blockingReasons: complianceBlockingReasons,
    primarySources: [
      PRIMARY_SOURCES.googleAiPlans,
      PRIMARY_SOURCES.googleAiStudioTerms,
      PRIMARY_SOURCES.googleDevelopersTerms,
      PRIMARY_SOURCES.chromeNativeMessaging,
      PRIMARY_SOURCES.chromeStoreDistribution,
      PRIMARY_SOURCES.chromeActiveTab,
    ],
  };

  const blockingReasons: string[] = [];
  if (!termsCleared) {
    blockingReasons.push("平台服务条款尚未对消费级会员网页 DOM 自动化放行（合规阻塞）。");
  }
  if (!storeDistributionVerified || !fixedExtensionIdVerified || !userInstallConfirmed) {
    blockingReasons.push("Chrome Web Store 审核分发、固定扩展 ID 与用户安装确认尚未完成。");
  }
  if (qualifyingEvidenceSource !== "live_member_session_verified") {
    blockingReasons.push(
      "缺少独立于测试桥与开发者 API 的真实在线会员会话执行证据（本票严禁登录、上传与提交）。",
    );
  }
  const notPassedChecks = minimalChecks.filter((c) => c.liveStatus !== "passed");
  if (notPassedChecks.length > 0) {
    blockingReasons.push(
      `7 项最小在线验证仍有 ${notPassedChecks.length} 项未通过：${notPassedChecks
        .map((c) => `${c.id}=${c.liveStatus}`)
        .join("、")}。`,
    );
  }

  const canUnlock =
    termsCleared &&
    storeDistributionVerified &&
    fixedExtensionIdVerified &&
    userInstallConfirmed &&
    qualifyingEvidenceSource === "live_member_session_verified" &&
    allLiveChecksPassed;

  const overallVerdict: AiStudioFeasibilityVerdict = canUnlock ? "adoptable" : "blocked";
  const routeEvaluations = buildRouteEvaluations(
    hostBrowserDirectApiVerified,
    termsCleared,
    storeDistributionVerified,
    allLiveChecksPassed,
  );

  return {
    ticketId: AI_STUDIO_FEASIBILITY_TICKET_ID,
    evaluatedAt,
    overallVerdict,
    verdictLabel: AI_STUDIO_FEASIBILITY_VERDICT_LABELS[overallVerdict],
    liveMemberExecutionUnlocked: canUnlock,
    r20ProductionGateStatus: canUnlock ? "unlocked" : "blocked",
    qualifyingEvidenceSource,
    rejectedSubstituteSignals,
    blockingReasons,
    recommendedRouteId: "chrome_native_messaging_ipc",
    routeEvaluations,
    complianceAssessment,
    minimalChecks,
    evidenceTiers: {
      offlineContract: "verified",
      localReadOnly: "verified",
      liveOnlineExecution: allLiveChecksPassed ? "passed" : "NOT_RUN",
      blockedGateSummary: canUnlock
        ? "全部合规、分发与 7 项在线实测已通过，可放行 R20 生产评估。"
        : "生产门禁严格保持受阻（blocked）：离线契约核对 ≠ 真实在线验收，绝不解锁会员自动执行，绝不以测试桥/人工搬运/开发者 API 替代。",
    },
    nonSubstitutabilityRules: [...NON_SUBSTITUTABILITY_RULES],
    retestConditions: [...DEFAULT_RETEST_CONDITIONS],
  };
}

/**
 * Authoritative R20 (#68) production gate check.
 * Any consumer (R20 driver, `AiStudioAutoPlaygroundDriver`, MCP server, panel) MUST keep
 * live member execution locked unless `unlocked === true`.
 */
export function canUnlockR20ProductionGate(
  assessment: AiStudioFeasibilityAssessment,
): R20ProductionGateDecision {
  const blockingReasons: string[] = [];

  if (assessment.overallVerdict !== "adoptable") {
    blockingReasons.push(`feasibility verdict=${assessment.overallVerdict}（必须为 adoptable）`);
  }
  if (!assessment.liveMemberExecutionUnlocked) {
    blockingReasons.push("liveMemberExecutionUnlocked=false（会员在线执行未解锁）");
  }
  if (assessment.qualifyingEvidenceSource !== "live_member_session_verified") {
    blockingReasons.push(
      `qualifyingEvidenceSource=${assessment.qualifyingEvidenceSource}（必须为 live_member_session_verified，拒绝测试桥/人工搬运/开发者 API）`,
    );
  }
  if (!assessment.complianceAssessment.termsPermitAutomatedMemberDom) {
    blockingReasons.push("条款合规尚未放行消费级会员网页 DOM 自动化");
  }
  if (
    !assessment.complianceAssessment.storeDistributionVerified ||
    !assessment.complianceAssessment.fixedExtensionIdVerified ||
    !assessment.complianceAssessment.userInstallConfirmed
  ) {
    blockingReasons.push("Chrome 扩展商店分发、固定 ID 或用户显式安装确认未完成");
  }
  const missingChecks = AI_STUDIO_MINIMAL_CHECK_ORDER.filter((checkId) => {
    const found = assessment.minimalChecks.find((c) => c.id === checkId);
    return !found || found.liveStatus !== "passed";
  });
  if (missingChecks.length > 0) {
    blockingReasons.push(`在线最小验证未全部通过：${missingChecks.join(", ")}`);
  }

  if (blockingReasons.length > 0) {
    return {
      unlocked: false,
      reason: "R20 生产门禁保持严格阻塞（blocked）：未同时满足合规、分发与 7 项真实在线回读证据。",
      blockingReasons,
    };
  }

  return {
    unlocked: true,
    reason: "已满足全部合规、分发与 7 项真实在线验证门槛，允许进入 R20 生产评估。",
    blockingReasons: [],
  };
}
