import type { PlanStepInput } from "../policy/types.js";
import {
  WORKFLOW_INTEGRATION_LEVEL_LABELS,
  type ThreePlatformWorkflowPreviewSummary,
  type WorkflowIntegrationLevel,
} from "../shared/index.js";

/**
 * Pure, cycle-free detector identifying whether a planned step list represents the
 * standard T15 three-platform workflow:
 *   AI Studio analysis (manual handoff allowed) -> Flow per-image reference generation -> Colab trial run.
 */
export function detectThreePlatformPlanPreview(
  steps: readonly PlanStepInput[],
): ThreePlatformWorkflowPreviewSummary | undefined {
  const aiStudioSteps = steps.filter(
    (s) => s.platform === "aistudio" && s.action === "aistudio:analyze",
  );
  const flowImageSteps = steps.filter(
    (s) => s.platform === "flow" && s.action === "flow:generate_image",
  );
  const colabSteps = steps.filter(
    (s) => s.platform === "colab" && s.action === "colab:run_script",
  );

  if (aiStudioSteps.length === 0 || flowImageSteps.length === 0 || colabSteps.length === 0) {
    return undefined;
  }

  const totalFlowCount = flowImageSteps.reduce(
    (sum, s) => sum + Math.max(1, Math.floor(s.count ?? 1)),
    0,
  );
  const maxExpectedVariations = aiStudioSteps.reduce(
    (max, s) => Math.max(max, Math.floor(s.expectedVariationCount ?? 0)),
    0,
  );
  const requiredReferenceImageCount =
    totalFlowCount >= 4 || maxExpectedVariations === 4
      ? Math.max(4, totalFlowCount)
      : Math.max(1, totalFlowCount);

  const manualHandoffAllowed = aiStudioSteps.some(
    (s) =>
      s.handoffMode === "manual_handoff" ||
      s.handoffMode === "auto_or_handoff" ||
      Boolean(s.draftId) ||
      Boolean(s.promptText) ||
      s.billingStatus !== "free_playground_verified",
  );

  const integrationLevel: WorkflowIntegrationLevel = "handoff_assisted_three_platform";

  return {
    isThreePlatformPipeline: true,
    integrationLevel,
    integrationLevelLabel: WORKFLOW_INTEGRATION_LEVEL_LABELS[integrationLevel],
    stageChainSummary: `阶段 1：AI Studio 角色特征提取与 ${requiredReferenceImageCount} 条构图差异分析（允许人工网页接手 waiting_handoff） → 阶段 2：Flow 逐张生成 ${requiredReferenceImageCount} 张参考图并执行二进制四项校验与去重 → 阶段 3：${requiredReferenceImageCount} 张合格不重复参考图齐备后才开启 Colab 算力执行训练试跑并核实释放`,
    aiStudioStepIds: aiStudioSteps.map((s) => s.stepId),
    flowImageStepIds: flowImageSteps.map((s) => s.stepId),
    colabStepIds: colabSteps.map((s) => s.stepId),
    requiredReferenceImageCount,
    colabGatedOnUniqueImages: true,
    manualHandoffAllowed,
  };
}

/**
 * Generates explicit, verifiable stop conditions specific to the T15 three-platform pipeline.
 */
export function buildThreePlatformStopConditions(
  summary: ThreePlatformWorkflowPreviewSummary,
): string[] {
  const reqN = summary.requiredReferenceImageCount;
  return [
    `【4 图齐备硬门禁】${reqN} 张合格且 SHA-256 互不重复的 Flow 参考图未齐备前（含等待 AI Studio 网页接手、单张断线待对账、文件损坏待补下载、重复图告警或预算不足拦截），Colab 实例创建数严格恒为 0，绝不提前占用算力。`,
    "【断线零重投】Flow 第 3 张等任意单张提交后断线失联时，保留前序已完成参考图，仅对失联项保留预留并按原远端编号核对补下载，暂停后续张数，严禁整批重投。",
    "【局部精准止损与回收】中途超预算或取消时，仅停止受影响的当前及后续依赖步骤，100% 保留已完成阶段成果；若取消发生于 Colab 自建实例运行中，仍强制执行 stop 并经后端 sessions 核实释放。",
    `【验收层级界定】本工作流明确标注为「${summary.integrationLevelLabel}（${summary.integrationLevel}）」，不与全程零人工接手验收混淆，且仅在 Colab 试跑成功并核实释放后标注「训练试跑通过」。`,
  ];
}
