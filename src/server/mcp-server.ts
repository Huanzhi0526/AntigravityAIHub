import {
  RESOURCE_MIME_TYPE,
  getUiCapability,
  registerAppResource,
  registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import {
  McpServer,
  type CallToolResult,
  type ClientCapabilities,
  type Implementation,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  HUB_CONTROL_ACTIONS,
  sanitizeDisplayText,
  type HostDiagnostics,
  type HubSnapshot,
  type PendingPolicyProposalView,
  type UiRenderMode,
} from "../shared/index.js";
import { AISTUDIO_AUDIO_ACTIONS } from "../adapters/index.js";
import { loadPanelHtml, type PanelLoaderOptions } from "./panel-loader.js";
import {
  ANTIGRAVITY_UI_EXTENSION_ID,
  HUB_VERSION,
  HubService,
  PANEL_RESOURCE_URI,
  formatAiStudioExperimentsR29AsText,
  formatAiStudioHandoffAsText,
  formatAiStudioToolsR28AsText,
  formatArtifactsOperationAsText,
  formatConfirmPolicyResultAsText,
  formatControlResultAsText,
  formatCrossPlatformVideoR31AsText,
  formatDiagnosticsResultAsText,
  formatFlowSetupAsText,
  formatFlowVideoT2vAsText,
  formatFlowVideoEditR18AsText,
  formatFlowVideoMultiAssetAsText,
  formatFlowImageEditR15AsText,
  formatFlowAssetsR19AsText,
  formatJobsResultAsText,
  formatPlanPreviewAsText,
  formatPolicyResultAsText,
  formatScopedTaskOutcomeAsText,
  formatSnapshotAsText,
  formatSubmitResultAsText,
} from "./snapshot.js";
import {
  redactGrantForModel,
  redactGrantSummaryForModel,
} from "../policy/index.js";
import { normalizeHubTab } from "../storage/index.js";

const TAB_ENUM = z.enum(["overview", "colab", "flow", "aistudio", "tasks", "settings", "budget"]);
const PLATFORM_ENUM = z.enum(["colab", "flow", "aistudio"]);
const PLAN_ACTION_ENUM = z.enum([
  "colab:inspect",
  "colab:run_script",
  // V10 (#30)
  "colab:provision_runtime",
  "flow:generate_image",
  "flow:generate_video",
  "aistudio:analyze",
]);
const FLOW_ALLOWED_POOL_ENUM = z.enum(["daily_flow_credits", "monthly_flow_credits"]);
const FLOW_REQUEST_POOL_ENUM = z.enum(["daily_flow_credits", "monthly_flow_credits", "ai_credits"]);
const COLAB_HARDWARE_ENUM = z.enum(["cpu", "t4", "l4", "a100", "v100", "tpu", "unknown"]);
const AISTUDIO_BILLING_ENUM = z.enum(["free_playground_verified", "paid_key", "unknown"]);

const TIER_LIMITS_INPUT_SCHEMA = z
  .object({
    accountCycleLimit: z.number().min(0).nullable().optional(),
    projectLimit: z.number().min(0).nullable().optional(),
    taskLimit: z.number().min(0).nullable().optional(),
    safetyMargin: z.number().min(0).optional(),
  })
  .strict();

const POLICY_CHANGES_SCHEMA = z
  .object({
    accountAlias: z.string().min(1).max(64).nullable().optional(),
    timeZone: z.string().min(1).max(64).optional(),
    cycleType: z.enum(["daily", "monthly"]).optional(),
    outputDirScope: z.string().min(1).max(256).optional(),
    allowedPlatforms: z.array(PLATFORM_ENUM).max(3).optional(),
    allowedActions: z.array(PLAN_ACTION_ENUM).max(10).optional(),
    addAllowedInputDirs: z
      .array(
        z
          .object({
            path: z.string().min(1).max(512),
            label: z.string().min(1).max(80).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    removeAllowedInputDirIds: z.array(z.string().min(1).max(64)).max(20).optional(),
    addApprovedScripts: z
      .array(
        z
          .object({
            path: z.string().min(1).max(512),
            label: z.string().min(1).max(80).optional(),
            platform: z.enum(["colab"]).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    removeApprovedScriptIds: z.array(z.string().min(1).max(64)).max(20).optional(),
    colab: z
      .object({
        cu: TIER_LIMITS_INPUT_SCHEMA.optional(),
        durationMinutes: TIER_LIMITS_INPUT_SCHEMA.optional(),
        maxConcurrentRuntimes: z.number().int().min(0).max(100).nullable().optional(),
        allowMixedBalancePool: z.boolean().optional(),
        allowedHardware: z.array(COLAB_HARDWARE_ENUM).max(6).optional(),
        windowsExecutionVerified: z.boolean().optional(),
        minReclaimMarginMinutes: z.number().int().min(0).max(60).optional(),
      })
      .strict()
      .optional(),
    flow: z
      .object({
        flowCredits: TIER_LIMITS_INPUT_SCHEMA.optional(),
        imageCount: TIER_LIMITS_INPUT_SCHEMA.optional(),
        videoCount: TIER_LIMITS_INPUT_SCHEMA.optional(),
        allowedCreditPools: z.array(FLOW_ALLOWED_POOL_ENUM).max(2).optional(),
      })
      .strict()
      .optional(),
    aistudio: z
      .object({
        modelLimits: z.record(z.string().min(1).max(64), TIER_LIMITS_INPUT_SCHEMA).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const GRANT_SPEC_INPUT_SCHEMA = z
  .object({
    grantMode: z.enum(["once", "standing"]),
    accountAlias: z.string().min(1).max(64),
    workspaceFingerprint: z.string().min(1).max(256).optional(),
    platform: PLATFORM_ENUM,
    allowedActions: z.array(PLAN_ACTION_ENUM).min(1).max(10),
    allowedChannels: z.array(z.string().min(1).max(48)).min(1).max(10),
    allowedFilePaths: z.array(z.string().min(1).max(512)).max(50).optional(),
    maxUses: z.number().int().min(1).max(10000).optional(),
    maxDurationMinutes: z.number().positive().max(10080).optional(),
    maxSingleCostMinor: z.number().int().min(0).max(1_000_000_000),
    maxCumulativeCostMinor: z.number().int().min(0).max(1_000_000_000),
    costUnitKey: z.string().min(1).max(48),
    costScale: z.number().int().min(1).max(10000).optional(),
    costUnitLabel: z.string().min(1).max(24),
    quotedBaselineMinor: z.number().int().min(0).max(1_000_000_000).optional(),
    boundPlanId: z.string().min(1).max(64).optional(),
    expiresAt: z.string().min(1).max(64),
    reason: z.string().min(1).max(200).optional(),
  })
  .strict();

const HUB_POLICY_INPUT_SCHEMA = z
  .object({
    action: z
      .enum(["get", "propose", "tighten", "revoke", "list_grants", "propose_grant", "revoke_grant"])
      .optional(),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    reason: z.string().min(1).max(300).optional(),
    changes: POLICY_CHANGES_SCHEMA.optional(),
    // R05 (#53): Once / standing grant operations (propose & revoke only; confirm is panel-only!)
    grantId: z.string().min(1).max(64).optional(),
    grantSpec: GRANT_SPEC_INPUT_SCHEMA.optional(),
  })
  .strict();

const HUB_APP_CONFIRM_POLICY_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    proposalId: z.string().min(1).max(64).optional(),
    basePolicyVersion: z.number().int().min(0).optional(),
    grantId: z.string().min(1).max(64).optional(),
    decision: z.enum(["approve", "reject"]),
    challengeToken: z.string().min(1).max(128).optional(),
  })
  .strict();

const COLAB_EXPECTED_OUTPUT_SCHEMA = z
  .object({
    remotePath: z.string().min(1).max(240),
    localFileName: z.string().min(1).max(120).optional(),
    kind: z.enum(["training_report", "checkpoint", "manifest"]).optional(),
    title: z.string().min(1).max(120).optional(),
    mimeType: z.string().min(1).max(80).optional(),
  })
  .strict();

const PLAN_STEP_INPUT_SCHEMA = z
  .object({
    stepId: z.string().min(1).max(64),
    title: z.string().min(1).max(120),
    platform: PLATFORM_ENUM,
    action: PLAN_ACTION_ENUM,
    dependsOn: z.array(z.string().min(1).max(64)).max(20).optional(),
    inputs: z.array(z.string().min(1).max(512)).max(30).optional(),
    scriptId: z.string().min(1).max(64).optional(),
    hardware: COLAB_HARDWARE_ENUM.optional(),
    // V10 (#30)
    highMem: z.boolean().optional(),
    maxDurationMinutes: z.number().positive().max(10080).optional(),
    cuRateUpperBound: z.number().positive().max(10000).optional(),
    concurrency: z.number().int().min(1).max(100).optional(),
    executionChannel: z
      .enum(["simulated", "readonly", "draft_only", "web_handoff", "colab_cli", "playground_auto"])
      .optional(),
    reclaimMarginMinutes: z.number().min(0).max(120).optional(),
    scriptTimeoutMinutes: z.number().positive().max(10080).optional(),
    expectedRemoteOutputs: z.array(COLAB_EXPECTED_OUTPUT_SCHEMA).max(10).optional(),
    colabJobMode: z.enum(["short", "long_smoke_trial", "long_full_training"]).optional(),
    templateKind: z.enum(["python_script", "notebook_ipynb"]).optional(),
    // V12 (#32): Manual runtime reuse handoff & bounded post-run policy
    reuseRuntimeId: z.string().min(1).max(64).optional(),
    postRunPolicy: z.enum(["keep_for_user", "release_after_run"]).optional(),
    expectedTotalEpochs: z.number().int().min(1).max(10_000).optional(),
    checkpointIntervalSeconds: z.number().int().min(1).max(86_400).optional(),
    heartbeatIntervalMs: z.number().int().min(40).max(60_000).optional(),
    minRemainingCuThreshold: z.number().min(0).max(10_000).optional(),
    provisionMarginMinutes: z.number().min(0).max(60).optional(),
    downloadMarginMinutes: z.number().min(0).max(60).optional(),
    requiredInputsCount: z.number().int().min(0).max(100).optional(),
    allowOptionalDriveArchive: z.boolean().optional(),
    modelId: z.string().min(1).max(64).optional(),
    count: z.number().int().min(1).max(1000).optional(),
    creditPool: FLOW_REQUEST_POOL_ENUM.optional(),
    creditsPerItemUpperBound: z.number().min(0).max(1000000).optional(),
    zeroCreditVerified: z.boolean().optional(),
    aspectRatio: z.string().min(1).max(16).optional(),
    outputWidth: z.number().int().min(16).max(4096).optional(),
    outputHeight: z.number().int().min(16).max(4096).optional(),
    prompt: z.string().min(1).max(400).optional(),
    provider: z.string().min(1).max(48).optional(),
    expandPerImage: z.boolean().optional(),
    durationSeconds: z.number().int().min(1).max(60).optional(),
    resolution: z.string().min(1).max(16).optional(),
    expandPerVideo: z.boolean().optional(),
    // V15 (#35): 4 video input modes & spec-bound quote fingerprint/expiry
    videoInputMode: z
      .enum(["text_to_video", "image_to_video", "first_last_frame", "reference_assets"])
      .optional(),
    startFramePath: z.string().min(1).max(512).optional(),
    endFramePath: z.string().min(1).max(512).optional(),
    referenceAssetPaths: z.array(z.string().min(1).max(512)).max(10).optional(),
    quoteSpecFingerprint: z.string().min(1).max(160).optional(),
    quoteExpiresAt: z.string().min(1).max(64).optional(),
    submissionCount: z.number().int().min(1).max(1000).optional(),
    billingStatus: AISTUDIO_BILLING_ENUM.optional(),
    handoffMode: z.enum(["manual_handoff", "auto_or_handoff"]).optional(),
    draftId: z.string().min(1).max(64).optional(),
    promptText: z.string().min(1).max(20000).optional(),
    expectedVariationCount: z.number().int().min(1).max(20).optional(),
    requiredResultFields: z.array(z.string().min(1).max(48)).max(12).optional(),
  })
  .strict();

// V05 (#25) Per-task trusted workspace binding schema (strictly scoped to one task/plan)
const TASK_WORKSPACE_BINDING_INPUT_SCHEMA = z
  .object({
    workspacePath: z.string().min(1).max(512),
    allowedInputPaths: z.array(z.string().min(1).max(512)).max(30).optional(),
    outputSubdir: z.string().min(1).max(256).optional(),
    targetAccountAlias: z.string().min(1).max(64).optional(),
    targetPlatform: z.enum(["colab", "flow", "aistudio", "multi"]).optional(),
    // V14 (#34) Flow Image Edit, Upscale & Asset Extraction fields
    sourceArtifactId: z.string().min(1).max(64).optional(),
    parentVersionId: z.string().min(1).max(64).optional(),
    editOperation: z
      .enum(["reference_edit", "inpaint_local", "upscale", "extract_asset", "svg_edit"])
      .optional(),
    instruction: z.string().max(500).optional(),
    provider: z.string().min(1).max(64).optional(),
    accountAlias: z.string().min(1).max(64).optional(),
    extraReferencePaths: z.array(z.string().min(1).max(512)).max(8).optional(),
    creditPool: z.enum(["daily_flow_credits", "monthly_flow_credits"]).optional(),
    availableCredits: z.number().min(0).max(1_000_000).optional(),
    dailyCountLimit: z.number().int().min(1).max(1000).optional(),
    upscaleFactor: z.number().min(1).max(8).optional(),
    handoffRef: z.string().min(1).max(64).optional(),
    filePath: z.string().min(1).max(512).optional(),
    base64Data: z.string().min(1).max(28_000_000).optional(),
    fileName: z.string().min(1).max(160).optional(),
  })
  .strict();

const HUB_PLAN_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    goal: z.string().min(1).max(400),
    outputDir: z.string().min(1).max(256).optional(),
    steps: z.array(PLAN_STEP_INPUT_SCHEMA).min(1).max(20),
    stopConditions: z.array(z.string().min(1).max(160)).max(10).optional(),
    expandPerImage: z.boolean().optional(),
    expandPerVideo: z.boolean().optional(),
    // R05 (#53)
    quoteOnly: z.boolean().optional(),
    awaitingSetup: z.boolean().optional(),
    workspaceFingerprint: z.string().min(1).max(256).optional(),
    // V05 (#25)
    taskWorkspaceBinding: TASK_WORKSPACE_BINDING_INPUT_SCHEMA.optional(),
  })
  .strict();

const RUNTIME_OWNERSHIP_ENUM = z.enum([
  "hub_owned",
  "external_owned",
  "ownership_unknown",
]);

const EXTERNAL_DEVICE_SPEND_SCHEMA = z
  .object({
    unitKey: z.string().min(1).max(64),
    deltaMinor: z.number().int().min(0).max(1_000_000_000),
    observedBalanceMinor: z.number().int().min(0).max(1_000_000_000),
    note: z.string().min(1).max(200).optional(),
  })
  .strict();

const ARTIFACT_WRITE_FAILURE_ENUM = z.enum([
  "none",
  "disk_full",
  "corrupt_hash",
  "corrupt_length",
  "write_error",
]);

const STEP_SIMULATION_OVERRIDE_SCHEMA = z
  .object({
    liveFlowCreditsPerItem: z.number().min(0).max(1_000_000).optional(),
    liveColabCuPerHour: z.number().positive().max(10_000).optional(),
    liveBillingStatus: AISTUDIO_BILLING_ENUM.optional(),
    liveCreditPool: FLOW_REQUEST_POOL_ENUM.optional(),
    livePlatformVerifiedAvailable: z.number().min(0).max(1_000_000_000).optional(),
    outcome: z.enum(["succeed", "fail_before_submit", "unknown_submission", "waiting_handoff"]).optional(),
    actualCostMultiplier: z.number().min(0).max(1).optional(),
    delayMs: z.number().int().min(0).max(60_000).optional(),
    beforeSubmitDelayMs: z.number().int().min(0).max(30_000).optional(),
    failureReason: z.string().min(1).max(200).optional(),
    cancellable: z.boolean().optional(),
    cancelConfirmed: z.boolean().optional(),
    cancelActualCostMultiplier: z.number().min(0).max(1).optional(),
    spawnsRuntime: z.boolean().optional(),
    runtimeOwnership: RUNTIME_OWNERSHIP_ENUM.optional(),
    runtimeSessionName: z.string().min(1).max(64).optional(),
    unsavedFiles: z.array(z.string().min(1).max(80)).max(20).optional(),
    checkpointNote: z.string().min(1).max(180).optional(),
    stopConfirmed: z.boolean().optional(),
    remoteStateAfterDisconnect: z
      .enum([
        "unknown",
        "succeeded_verified",
        "succeeded_estimated",
        "running_then_succeeded",
        "not_submitted",
      ])
      .optional(),
    settlementSource: z.enum(["platform_verified", "estimated"]).optional(),
    artifactWriteFailure: ARTIFACT_WRITE_FAILURE_ENUM.optional(),
    externalDeviceSpend: EXTERNAL_DEVICE_SPEND_SCHEMA.optional(),
  })
  .strict();

const HUB_SUBMIT_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    planId: z.string().min(1).max(64),
    policyVersion: z.number().int().min(0).optional(),
    requestKey: z.string().min(1).max(128),
    dispatchMode: z.enum(["sync", "async"]).optional(),
    unattendedLongTask: z.boolean().optional(),
    // R05 (#53): Optional authorization grant ID (once or standing)
    grantId: z.string().min(1).max(64).optional(),
    // V07 (#27)
    source: z.enum(["agent", "panel"]).optional(),
    simulation: z
      .object({
        stepOverrides: z.record(z.string().min(1).max(64), STEP_SIMULATION_OVERRIDE_SCHEMA).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const HUB_CONTROL_INPUT_SCHEMA = z
  .object({
    action: z.enum(HUB_CONTROL_ACTIONS),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    stepId: z.string().min(1).max(64).optional(),
    runtimeId: z.string().min(1).max(64).optional(),
    artifactId: z.string().min(1).max(64).optional(),
    expectedVersion: z.number().int().min(1).optional(),
    expectedJobVersion: z.number().int().min(1).optional(),
    expectedStateVersion: z.number().int().min(1).optional(),
    continueDownstream: z.boolean().optional(),
    commandId: z.string().min(1).max(128).optional(),
    reason: z.string().min(1).max(240).optional(),
    confirmedTargetRuntimeId: z.string().min(1).max(64).optional(),
    confirmUnsavedDataLoss: z.boolean().optional(),
    dispatchMode: z.enum(["sync", "async"]).optional(),
    source: z.enum(["agent", "panel"]).optional(),
    simulation: z
      .object({
        stepOverrides: z.record(z.string().min(1).max(64), STEP_SIMULATION_OVERRIDE_SCHEMA).optional(),
        remoteState: z
          .enum(["succeeded_verified", "succeeded_estimated", "running", "not_submitted", "unknown"])
          .optional(),
        actualCostMultiplier: z.number().min(0).max(1).optional(),
        artifactWriteFailure: ARTIFACT_WRITE_FAILURE_ENUM.optional(),
        externalDeviceSpend: EXTERNAL_DEVICE_SPEND_SCHEMA.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const JOB_STATUS_ENUM = z.enum([
  "queued",
  "running",
  "completed",
  "blocked",
  "failed",
  "paused",
  "cancelled",
  "reconciling",
  "waiting_handoff",
]);

const HUB_JOBS_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    status: JOB_STATUS_ENUM.optional(),
    cursor: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    // V07 (#27)
    includeAllScopes: z.boolean().optional(),
    triggerSource: z.enum(["manual", "agent"]).optional(),
    platform: PLATFORM_ENUM.optional(),
    scopeMode: z.enum(["global", "workspace_bound", "legacy_project"]).optional(),
  })
  .strict();

const HUB_ARTIFACTS_INPUT_SCHEMA = z
  .object({
    // V05 (#25): defaults to "list" for 100% backward compatibility
    action: z
      .enum([
        "list",
        "get_storage_config",
        "set_default_dir",
        "copy_to_workspace",
        "save_as",
        "bind_task_workspace",
        "get_task_binding",
        "revoke_task_binding",
        // V11 (#31)
        "colab_list_files",
        "colab_upload_file",
        "colab_download_file",
        "colab_list_transfers",
        // V14 (#34)
        "flow_inspect_image_edit",
        "flow_edit_image",
        "flow_import_edited_image",
        "flow_list_image_versions",
        // V16 (#36)
        "flow_inspect_video_edit",
        "flow_video_edit_op",
        "flow_manage_scene",
        "flow_export_scene",
      ])
      .optional(),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    cursor: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    defaultDir: z.string().min(1).max(512).optional(),
    artifactId: z.string().min(1).max(64).optional(),
    targetDir: z.string().min(1).max(512).optional(),
    targetFileName: z.string().min(1).max(160).optional(),
    conflictStrategy: z.enum(["rename", "fail"]).optional(),
    bindingId: z.string().min(1).max(64).optional(),
    planId: z.string().min(1).max(64).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    allowedInputPaths: z.array(z.string().min(1).max(512)).max(30).optional(),
    outputSubdir: z.string().min(1).max(256).optional(),
    targetAccountAlias: z.string().min(1).max(64).optional(),
    targetPlatform: z.enum(["colab", "flow", "aistudio", "multi"]).optional(),
    // V11 (#31)
    runtimeId: z.string().min(1).max(64).optional(),
    remoteDir: z.string().min(1).max(240).optional(),
    remotePath: z.string().min(1).max(240).optional(),
    localFilePath: z.string().min(1).max(512).optional(),
    downloadTargetKind: z.enum(["toolbox_default", "workspace_bound"]).optional(),
    expectedSha256: z.string().min(8).max(64).optional(),
    expectedSizeBytes: z.number().int().min(0).optional(),
    actor: z.enum(["agent", "panel"]).optional(),
    // V14 (#34) & V16 (#36) unified edit operation & shared Flow fields
    sourceArtifactId: z.string().min(1).max(64).optional(),
    parentVersionId: z.string().min(1).max(64).optional(),
    editOperation: z
      .enum([
        "reference_edit",
        "inpaint_local",
        "upscale",
        "extract_asset",
        "svg_edit",
        "extend_clip",
        "edit_video",
        "extract_frame",
      ])
      .optional(),
    instruction: z.string().max(500).optional(),
    provider: z.string().min(1).max(64).optional(),
    accountAlias: z.string().min(1).max(64).optional(),
    extraReferencePaths: z.array(z.string().min(1).max(512)).max(8).optional(),
    creditPool: z.enum(["daily_flow_credits", "monthly_flow_credits"]).optional(),
    availableCredits: z.number().min(0).max(1_000_000).optional(),
    dailyCountLimit: z.number().int().min(1).max(1000).optional(),
    upscaleFactor: z.number().min(1).max(8).optional(),
    handoffRef: z.string().min(1).max(64).optional(),
    filePath: z.string().min(1).max(512).optional(),
    base64Data: z.string().min(1).max(28_000_000).optional(),
    fileName: z.string().min(1).max(160).optional(),
    // V16 (#36) Flow video editing & scene delivery fields
    verifyDisk: z.boolean().optional(),
    registerOriginal: z
      .object({
        versionId: z.string().min(1).max(64).optional(),
        title: z.string().min(1).max(120),
        relativePath: z.string().min(1).max(240).optional(),
        videoBase64: z.string().min(1).max(8_000_000).optional(),
        modelId: z.string().min(1).max(64).optional(),
        durationSeconds: z.number().int().min(1).max(120).optional(),
        resolution: z.string().min(1).max(24).optional(),
        aspectRatio: z.string().min(1).max(24).optional(),
        remoteId: z.string().min(1).max(120).optional(),
        remoteArtifactRef: z.string().min(1).max(160).optional(),
        origin: z.string().min(1).max(64).optional(),
      })
      .strict()
      .optional(),
    sourceVersionId: z.string().min(1).max(64).optional(),
    boundaryKind: z
      .enum(["local_processing", "web_handoff", "cloud_regeneration"])
      .optional(),
    title: z.string().min(1).max(120).optional(),
    description: z.string().min(1).max(240).optional(),
    prompt: z.string().min(1).max(400).optional(),
    endpointUrl: z.string().min(1).max(512).optional(),
    modelId: z.string().min(1).max(64).optional(),
    durationSeconds: z.number().int().min(1).max(120).optional(),
    resolution: z.string().min(1).max(24).optional(),
    aspectRatio: z.string().min(1).max(24).optional(),
    quotedCredits: z.number().min(0).max(100_000).nullable().optional(),
    creditCap: z.number().min(0).max(100_000).nullable().optional(),
    quoteSpecKey: z.string().min(1).max(160).nullable().optional(),
    quoteExpiresAt: z.string().min(1).max(64).nullable().optional(),
    framePosition: z.enum(["first", "keyframe", "last"]).optional(),
    frameTimestampMs: z.number().int().min(0).max(600_000).optional(),
    resultBase64: z.string().min(1).max(8_000_000).optional(),
    importFilePath: z.string().min(1).max(240).optional(),
    remoteId: z.string().min(1).max(120).optional(),
    remoteArtifactRef: z.string().min(1).max(160).optional(),
    actualCredits: z.number().min(0).max(100_000).optional(),
    sceneAction: z
      .enum([
        "create_scene",
        "rename_scene",
        "add_clip",
        "move_up",
        "move_down",
        "reorder",
        "remove_clip",
        "select_version",
      ])
      .optional(),
    sceneId: z.string().min(1).max(64).optional(),
    versionId: z.string().min(1).max(64).optional(),
    versionIds: z.array(z.string().min(1).max(64)).max(50).optional(),
    clipEntryId: z.string().min(1).max(64).optional(),
    orderedClipEntryIds: z.array(z.string().min(1).max(64)).max(50).optional(),
    writeManifest: z.boolean().optional(),
  })
  .strict();

const HUB_DIAGNOSTICS_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "export_diagnostics",
      "preview_cleanup",
      "execute_cleanup",
      "lifecycle_preflight",
      "component_inventory",
      "repair_component",
      "account_switch_recheck",
      "remove_managed_component",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    platform: z.enum(["colab", "flow", "aistudio"]).optional(),
    userConfirmed: z.boolean().optional(),
    writeFile: z.boolean().optional(),
    maxEvents: z.number().int().min(1).max(100).optional(),
    maxJobs: z.number().int().min(1).max(50).optional(),
    includeClosedDrafts: z.boolean().optional(),
    includeResolvedProposals: z.boolean().optional(),
    includeUnreferencedPlans: z.boolean().optional(),
    previewToken: z.string().min(1).max(64).optional(),
    confirmCleanup: z.boolean().optional(),
    reason: z.string().min(1).max(200).optional(),
  })
  .strict();

const HUB_APP_COMPONENT_MAINTENANCE_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "component_inventory",
      "repair_component",
      "account_switch_recheck",
      "remove_managed_component",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    platform: z.enum(["colab", "flow", "aistudio"]).optional(),
    userConfirmed: z.boolean().optional(),
    reason: z.string().min(1).max(200).optional(),
  })
  .strict();

function redactProposalForModel(
  proposal: PendingPolicyProposalView,
): PendingPolicyProposalView {
  return {
    ...proposal,
    challengeToken: "",
  };
}

function redactSnapshotForModel(snapshot: HubSnapshot): HubSnapshot {
  const hasProposals = snapshot.policy.pendingProposals.length > 0;
  const hasGrants = Boolean(
    snapshot.policy.grantSummary && snapshot.policy.grantSummary.grants.length > 0,
  );
  const colab = snapshot.platforms.find((p) => p.id === "colab");
  const needsColabTokenRedact = Boolean(
    colab?.colabManagedInstall?.pendingPlan?.confirmationToken,
  );
  const needsColabVerifyTokenRedact = Boolean(
    colab?.colabSupervisedVerify?.activeVerification?.challengeToken,
  );
  const needsScopedTasksRedact = Boolean(
    snapshot.scopedTasks?.some(
      (t) =>
        (t.status === "draft" && !t.sharedWithAgent) ||
        t.selectedFiles.some((f) => Boolean(f.authorizedPath)) ||
        Boolean(t.resultArtifactPath && !t.resultArtifactPath.startsWith("<artifact>/")),
    ),
  );
  if (
    !hasProposals &&
    !hasGrants &&
    !needsColabTokenRedact &&
    !needsColabVerifyTokenRedact &&
    !needsScopedTasksRedact
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    ...(needsScopedTasksRedact && snapshot.scopedTasks
      ? {
          scopedTasks: snapshot.scopedTasks
            .filter((t) => t.status !== "draft" || t.sharedWithAgent)
            .map((t) => ({
              ...t,
              selectedFiles: t.selectedFiles.map(({ authorizedPath: _ap, ...rest }) => rest),
              resultArtifactPath:
                t.resultArtifactPath && !t.resultArtifactPath.startsWith("<artifact>/")
                  ? `<artifact>/${t.resultArtifactPath.split(/[\\/]/).pop() || "artifact"}`
                  : t.resultArtifactPath,
            })),
        }
      : {}),
    ...(hasProposals || hasGrants
      ? {
          policy: {
            ...snapshot.policy,
            ...(hasProposals
              ? { pendingProposals: snapshot.policy.pendingProposals.map(redactProposalForModel) }
              : {}),
            ...(hasGrants && snapshot.policy.grantSummary
              ? { grantSummary: redactGrantSummaryForModel(snapshot.policy.grantSummary) }
              : {}),
          },
        }
      : {}),
    ...(needsColabTokenRedact || needsColabVerifyTokenRedact
      ? {
          platforms: snapshot.platforms.map((p) => {
            if (p.id !== "colab") {
              return p;
            }
            return {
              ...p,
              ...(p.colabManagedInstall?.pendingPlan
                ? {
                    colabManagedInstall: {
                      ...p.colabManagedInstall,
                      pendingPlan: {
                        ...p.colabManagedInstall.pendingPlan,
                        confirmationToken: "[REDACTED_PANEL_ONLY]",
                      },
                    },
                  }
                : {}),
              ...(p.colabSupervisedVerify?.activeVerification
                ? {
                    colabSupervisedVerify: {
                      ...p.colabSupervisedVerify,
                      activeVerification: {
                        ...p.colabSupervisedVerify.activeVerification,
                        challengeToken: "[REDACTED_PANEL_ONLY]",
                      },
                    },
                  }
                : {}),
            };
          }),
        }
      : {}),
  };
}

const AISTUDIO_PAGE_MODE_ENUM = z.enum([
  "playground_normal",
  // V18 (#38)
  "specialized_tool",
  "api_key_page",
  "agents_mode",
  "login_challenge",
  "dom_changed",
  "unknown",
]);

const AISTUDIO_BILLING_INDICATOR_ENUM = z.enum([
  "free_tier",
  "paid_billing",
  "unknown",
]);

const AISTUDIO_HANDOFF_ACTION_ENUM = z.enum([
  "sync_observation",
  "save_draft",
  "list_drafts",
  "get_draft",
  "close_draft",
  "save_global_draft",
  "list_global_drafts",
  "get_global_draft",
  "close_global_draft",
  "get_playground_entry",
  "inspect_attachments",
  "export_diagnostics",
  "list_handoffs",
  "get_handoff",
  "import_result",
  "cancel_handoff",
  "issue_step_permit",
  "verify_permit_gate",
  "mark_permit_submitting",
  "report_auto_disconnect",
  "complete_auto_readback",
  "reconcile_auto_result",
  "list_permits",
  // V08 (#28) Selective object handoff actions
  "create_agent_share",
  "list_agent_shares",
  "receive_agent_share",
  "reclaim_agent_share",
  "revoke_agent_share",
  // V19 (#39) Multi-turn Gemini chat actions
  "chat_create_session",
  "chat_list_sessions",
  "chat_get_session",
  "chat_preview_turn",
  "chat_send_turn",
  "chat_import_reply",
  "chat_save_reply",
  "chat_share_reply",
  "chat_fork_session",
  // R21 (#69) Member-channel continuous Gemini chat actions
  "chat_member_status",
  "chat_member_send_turn",
  "chat_member_stop_turn",
  "chat_member_reconcile_turn",
  // V22 (#42) Audio transcription & timestamped summary actions
  "audio_inspect",
  "audio_transcribe",
  "audio_import_transcript",
  "audio_save_transcript",
  "audio_list_transcripts",
  // R25 (#73) Upload disclosure & member-channel audio transcription
  "audio_upload_disclosure",
  "audio_member_transcribe",
  // V21 (#41) AI Studio speech synthesis actions
  "speech_catalog",
  "speech_preview",
  "speech_synthesize",
  "speech_import_audio",
  "speech_list_runs",
  // R24 (#72) AI Studio speech member-channel status & two-dimension acceptance
  "speech_member_status",
  // V20 (#40) AI Studio Nano Banana image & iterative edit actions
  "image_inspect",
  "image_generate",
  "image_edit",
  "image_import",
  "image_list_versions",
  "image_select_version",
  "image_preview",
  // R22 (#70) AI Studio Nano Banana member channel & R06 reconcile actions
  "image_member_status",
  "image_reconcile_turn",
  // V23 (#43) Model-based reasoning, scoring & developer tools actions
  "reasoning_models",
  "reasoning_reconcile_config",
  "reasoning_run",
  "reasoning_export",
  "reasoning_list_runs",
  // R23 (#71) Member-channel multi-option reasoning & dedicated decision actions
  "reasoning_decision_eligibility",
  "reasoning_compare_member",
  "reasoning_member_reconcile",
  "reasoning_member_save_artifact",
  "reasoning_member_handoff",
  "reasoning_member_list_runs",
  // V12 (#32) Manual Colab runtime -> Agent reuse handoff actions
  "colab_reuse_runtime",
  "colab_list_handoffs",
  // V24 (#44) AI Studio music (Lyria), video, live & experimental availability matrix
  "experiment_matrix",
  "experiment_prepare",
  "experiment_import_result",
  "experiment_list_records",
  // R27 (#75) AI Studio dual video understanding & creation member status / reconcile-only
  "video_member_status",
  "video_member_reconcile",
  // R04 (#52) AI Studio member web access feasibility & R20 production gate
  "feasibility_status",
  // R20 (#68) Zero-server Native Messaging + per-user IPC member connection
  "member_connection_status",
  "prepare_member_connection",
  // R26 (#74) AI Studio original music member-channel status & reconcile-only recovery
  "music_member_status",
  "music_reconcile",
]);

// V24 (#44) Experiment enums
const AISTUDIO_EXPERIMENT_ENTRY_ENUM = z.enum([
  "lyria_music",
  "aistudio_video_gen_understand",
  "aistudio_live",
  "aistudio_build",
  "aistudio_agents",
]);

const AISTUDIO_EXPERIMENT_MEDIA_KIND_ENUM = z.enum([
  "audio_wav",
  "audio_mp3",
  "video_mp4",
  "video_webm",
  "video_analysis",
  "web_handoff_draft",
  "none",
]);

// V19 (#39) Chat mode enum
const AISTUDIO_CHAT_MODE_ENUM = z.enum(["direct_controlled", "web_handoff", "local_draft"]);

// V23 (#43) Reasoning, scoring & developer tools zod schemas
const AISTUDIO_REASONING_MODE_ENUM = z.enum([
  "general_reasoning",
  "dedicated_decision",
  "developer_tools",
]);
const AISTUDIO_REASONING_TOOL_ENUM = z.enum([
  "structured_output",
  "google_search",
  "function_calling",
  "code_execution",
]);
const AISTUDIO_REASONING_CONFIG_SCHEMA = z
  .object({
    thinkingBudget: z.number().int().min(0).max(32768).nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    decisionMatrixMode: z.enum(["weighted", "pairwise", "threshold"]).nullable().optional(),
    structuredOutputSchema: z.record(z.string(), z.unknown()).nullable().optional(),
    enabledTools: z.array(AISTUDIO_REASONING_TOOL_ENUM).max(10).optional(),
  })
  .strict();
const AISTUDIO_REASONING_CRITERION_SCHEMA = z
  .object({
    key: z.string().min(1).max(64).optional(),
    label: z.string().min(1).max(120).optional(),
    weight: z.number().min(0).max(100).optional(),
    evidenceRule: z.string().max(200).optional(),
  })
  .strict();
const AISTUDIO_REASONING_CITATION_SCHEMA = z
  .object({
    sourceRef: z.string().min(1).max(160),
    excerpt: z.string().min(1).max(400),
    claimLink: z.string().max(160).optional(),
  })
  .strict();
const AISTUDIO_TOOL_PROPOSAL_SCHEMA = z
  .object({
    proposalId: z.string().min(1).max(64).optional(),
    toolName: z.string().min(1).max(80),
    args: z.record(z.string(), z.unknown()).optional(),
    policyConflict: z.boolean().optional(),
  })
  .strict();
const AISTUDIO_REASONING_BILLING_OVERRIDE_ENUM = z.enum([
  "free_tier_verified",
  "paid_key_detected",
  "billing_unknown",
]);

// R23 (#71) Member-channel multi-option reasoning & dedicated decision schemas
const AISTUDIO_REASONING_MEMBER_MODE_ENUM = z.enum([
  "standard_reasoning",
  "dedicated_decision",
]);

const AISTUDIO_REASONING_OPTION_SCHEMA = z
  .object({
    optionId: z.string().min(1).max(64),
    label: z.string().min(1).max(120),
    summary: z.string().max(400).optional(),
  })
  .strict();

// V22 (#42) Audio segment input schema
const AISTUDIO_AUDIO_FORMAT_ENUM = z.enum(["wav", "mp3", "m4a", "ogg", "flac"]);
const AISTUDIO_AUDIO_SAVE_FORMAT_ENUM = z.enum(["md", "json", "srt", "vtt", "minutes_md"]);
const AISTUDIO_AUDIO_SEGMENT_SCHEMA = z
  .object({
    label: z.string().max(80).nullable().optional(),
    text: z.string().min(1).max(4000),
    startMs: z.union([z.number(), z.string()]).nullable().optional(),
    endMs: z.union([z.number(), z.string()]).nullable().optional(),
    startTime: z.union([z.number(), z.string()]).nullable().optional(),
    endTime: z.union([z.number(), z.string()]).nullable().optional(),
    timestampText: z.string().max(64).nullable().optional(),
    unintelligible: z.boolean().nullable().optional(),
  })
  .strict();

// V21 (#41) Speech synthesis enums & speaker schema
const AISTUDIO_SPEECH_MODE_ENUM = z.enum(["single", "multi_speaker"]);
const AISTUDIO_SPEECH_FORMAT_ENUM = z.enum(["wav", "mp3", "ogg"]);
const AISTUDIO_SPEECH_SPEAKER_SCHEMA = z
  .object({
    roleId: z.string().min(1).max(64).optional(),
    roleName: z.string().min(1).max(64),
    voiceId: z.string().min(1).max(64),
    readingStyle: z.string().max(160).optional(),
  })
  .strict();

// V08 (#28) Message input schema for single/selected message shares
const AGENT_SHARE_MESSAGE_INPUT_SCHEMA = z
  .object({
    messageId: z.string().min(1).max(64),
    title: z.string().min(1).max(120).optional(),
    contentText: z.string().min(1).max(20000),
    originLabel: z.string().min(1).max(64).optional(),
  })
  .strict();

const AGENT_SHARE_STATUS_ENUM = z.enum([
  "active",
  "received",
  "reclaimed",
  "revoked",
  "expired",
]);

const GLOBAL_DRAFT_PLATFORM_ENUM = z.enum(["colab", "flow", "aistudio", "general"]);

// V22 (#42) & Issue #81 Stage 06: Single shared audio field map for hub_handoff and hub_app_aistudio_audio
const AISTUDIO_AUDIO_SHARED_FIELDS = {
  audioPath: z.string().min(1).max(512).optional(),
  authorizedAudioDirs: z.array(z.string().min(1).max(512)).max(10).optional(),
  destinationOrigin: z.string().min(1).max(256).optional(),
  audioMaxSizeBytes: z.number().int().min(1024).max(50 * 1024 * 1024).optional(),
  audioMaxDurationMs: z.number().int().min(1000).max(6 * 60 * 60 * 1000).optional(),
  audioMode: z.enum(["controlled", "local_draft"]).optional(),
  transcriptId: z.string().min(1).max(64).optional(),
  transcriptText: z.string().max(120_000).optional(),
  summaryText: z.string().max(16_000).optional(),
  audioSegments: z.array(AISTUDIO_AUDIO_SEGMENT_SCHEMA).max(500).optional(),
  audioReceiptHash: z.string().min(1).max(128).optional(),
  audioFormat: AISTUDIO_AUDIO_FORMAT_ENUM.optional(),
  audioSha256: z.string().min(64).max(64).optional(),
  audioDurationMs: z.number().int().min(0).max(24 * 60 * 60 * 1000).nullable().optional(),
  audioSizeBytes: z.number().int().min(0).max(50 * 1024 * 1024).nullable().optional(),
  audioSaveFormat: AISTUDIO_AUDIO_SAVE_FORMAT_ENUM.optional(),
  audioExportConflictStrategy: z.enum(["rename", "fail"]).optional(),
  audioFileName: z.string().min(1).max(160).optional(),
  remoteAudioRef: z.string().min(1).max(120).optional(),
  audioUserConsentGranted: z.boolean().optional(),
  audioPriorTranscriptId: z.string().min(1).max(64).optional(),
  audioExecutionChannel: z.string().min(1).max(64).optional(),
} as const;

const AISTUDIO_DOM_CONTROLS_SCHEMA = z
  .object({
    promptInput: z.boolean(),
    modelSelector: z.boolean(),
    runButton: z.boolean(),
    billingIndicator: z.boolean(),
    attachmentInput: z.boolean().optional(),
  })
  .strict();

const AISTUDIO_HANDOFF_STATUS_ENUM = z.enum([
  "waiting_handoff",
  "imported",
  "cancelled",
]);

const HUB_HANDOFF_INPUT_SCHEMA = z
  .object({
    platform: z.enum(["aistudio", "colab"]).optional(),
    action: AISTUDIO_HANDOFF_ACTION_ENUM,
    projectId: z.string().min(1).max(64).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    expectedAccountAlias: z.string().min(1).max(128).optional(),
    accountAlias: z.string().min(1).max(256).optional(),
    accountChanged: z.boolean().optional(),
    selectedModel: z.string().min(1).max(120).nullable().optional(),
    pageMode: AISTUDIO_PAGE_MODE_ENUM.optional(),
    observedPageUrl: z.string().min(1).max(1024).optional(),
    pageStructureVerified: z.boolean().optional(),
    loginChallengeDetected: z.boolean().optional(),
    sessionExpired: z.boolean().optional(),
    billingIndicator: AISTUDIO_BILLING_INDICATOR_ENUM.optional(),
    hasPaidApiKey: z.boolean().optional(),
    hasLinkedBillingProject: z.boolean().optional(),
    billingBadgeText: z.string().min(1).max(256).optional(),
    webVisibleDailyLimit: z.number().int().min(0).max(1000000).nullable().optional(),
    webVisibleRemaining: z.number().int().min(0).max(1000000).nullable().optional(),
    webVisibleLimitText: z.string().min(1).max(128).optional(),
    dataSourceLabel: z.string().min(1).max(160).optional(),
    sampledAt: z.string().min(1).max(64).optional(),
    draftId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    promptText: z.string().min(1).max(20000).optional(),
    attachmentPaths: z.array(z.string().min(1).max(512)).max(20).optional(),
    globalPlatform: GLOBAL_DRAFT_PLATFORM_ENUM.optional(),
    toolId: z.string().min(1).max(64).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    attachments: z.array(z.string().min(1).max(240)).max(20).optional(),
    sharedWithAgent: z.boolean().optional(),
    includeClosed: z.boolean().optional(),
    entryUrl: z.string().min(1).max(1024).optional(),
    handoffRef: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    stepId: z.string().min(1).max(64).optional(),
    handoffStatus: AISTUDIO_HANDOFF_STATUS_ENUM.optional(),
    rawResultText: z.string().max(200_000).optional(),
    importedResult: z.record(z.string(), z.unknown()).optional(),
    continueDownstream: z.boolean().optional(),
    dispatchMode: z.enum(["sync", "async"]).optional(),
    reason: z.string().min(1).max(240).optional(),
    source: z.enum(["agent", "panel"]).optional(),
    permitId: z.string().min(1).max(64).optional(),
    permitNonce: z.string().min(1).max(128).optional(),
    antiDuplicateLockKey: z.string().min(1).max(240).optional(),
    gateStage: z.enum(["pre_upload", "pre_submit"]).optional(),
    verificationChallengeDetected: z.boolean().optional(),
    permitBindingReliable: z.boolean().optional(),
    antiDuplicateGuardAvailable: z.boolean().optional(),
    boundPermitNonce: z.string().min(1).max(128).nullable().optional(),
    domControlsPresent: AISTUDIO_DOM_CONTROLS_SCHEMA.optional(),
    autoRunEnabled: z.boolean().optional(),
    remoteSessionRef: z.string().min(1).max(120).optional(),
    completedAt: z.string().min(1).max(64).optional(),
    // V08 (#28) Selective object handoff fields
    shareId: z.string().min(1).max(64).optional(),
    shareRef: z.string().min(1).max(64).optional(),
    artifactIds: z.array(z.string().min(1).max(64)).max(50).optional(),
    messages: z.array(AGENT_SHARE_MESSAGE_INPUT_SCHEMA).max(10).optional(),
    purpose: z.string().min(1).max(240).optional(),
    targetSummary: z.string().min(1).max(160).optional(),
    expectedWorkspaceFingerprint: z.string().min(1).max(64).optional(),
    expectedSourceJobId: z.string().min(1).max(64).optional(),
    shareStatus: AGENT_SHARE_STATUS_ENUM.optional(),
    expiresInSeconds: z.number().int().min(1).max(604800).optional(),
    // V19 (#39) Multi-turn Gemini chat fields
    chatSessionId: z.string().min(1).max(64).optional(),
    systemInstruction: z.string().max(8000).optional(),
    requestKey: z.string().min(1).max(128).optional(),
    turnId: z.string().min(1).max(64).optional(),
    replyText: z.string().max(120_000).optional(),
    chatMode: AISTUDIO_CHAT_MODE_ENUM.optional(),
    forkSession: z.boolean().optional(),
    saveFormat: z.enum(["md", "txt"]).optional(),
    remoteMessageRef: z.string().min(1).max(120).optional(),
    // R21 (#69) Member-channel continuous Gemini chat fields
    stopReason: z.string().max(240).optional(),
    executionChannel: z.string().max(64).optional(),
    // V22 (#42) & Issue #81 Stage 06: Shared audio transcription fields
    ...AISTUDIO_AUDIO_SHARED_FIELDS,
    // V21 (#41) AI Studio speech synthesis fields
    speechMode: AISTUDIO_SPEECH_MODE_ENUM.optional(),
    speechScriptText: z.string().max(20_000).optional(),
    speechStylePrompt: z.string().max(2_000).optional(),
    speechSpeakers: z.array(AISTUDIO_SPEECH_SPEAKER_SCHEMA).max(8).optional(),
    speechRunId: z.string().min(1).max(64).optional(),
    speechFormat: AISTUDIO_SPEECH_FORMAT_ENUM.optional(),
    speechAudioPath: z.string().min(1).max(512).optional(),
    speechAudioBase64: z.string().max(15_000_000).optional(),
    speechAllowWebHandoff: z.boolean().optional(),
    speechCreateWaitingRun: z.boolean().optional(),
    // V20 (#40) AI Studio Nano Banana image & iterative edit fields
    imageVersionId: z.string().min(1).max(64).optional(),
    parentVersionId: z.string().min(1).max(64).optional(),
    targetVersionId: z.string().min(1).max(64).optional(),
    imageChainId: z.string().min(1).max(64).optional(),
    imageModelId: z.string().min(1).max(64).optional(),
    imageAspectRatio: z.string().min(1).max(16).optional(),
    imageCount: z.number().int().min(1).max(4).optional(),
    imageMode: z.enum(["controlled", "web_handoff", "local_draft"]).optional(),
    imageProvider: z.string().min(1).max(64).optional(),
    imageBytesBase64: z.string().max(24_000_000).optional(),
    localImagePath: z.string().min(1).max(512).optional(),
    verifyAspectRatio: z.boolean().optional(),
    // R22 (#70) Reconcile-only lookup fields
    remoteTaskRef: z.string().min(1).max(128).optional(),
    // V23 (#43) Model-based reasoning, scoring & developer tools fields
    reasoningRunId: z.string().min(1).max(64).optional(),
    reasoningMode: AISTUDIO_REASONING_MODE_ENUM.optional(),
    fromModelId: z.string().min(1).max(120).nullable().optional(),
    reasoningConfig: AISTUDIO_REASONING_CONFIG_SCHEMA.optional(),
    reasoningConditions: z.array(z.string().max(200)).max(20).optional(),
    reasoningEvidenceCriteria: z.array(z.string().max(200)).max(20).optional(),
    reasoningScoringRubric: z.array(AISTUDIO_REASONING_CRITERION_SCHEMA).max(20).optional(),
    reasoningMissingItems: z.array(z.string().max(200)).max(20).optional(),
    reasoningCitations: z.array(AISTUDIO_REASONING_CITATION_SCHEMA).max(30).optional(),
    reasoningToolProposals: z.array(AISTUDIO_TOOL_PROPOSAL_SCHEMA).max(20).optional(),
    reasoningAllowedTools: z.array(z.string().min(1).max(80)).max(20).optional(),
    reasoningRawOutput: z.union([z.string().max(200_000), z.record(z.string(), z.unknown())]).nullable().optional(),
    reasoningBillingStateOverride: AISTUDIO_REASONING_BILLING_OVERRIDE_ENUM.optional(),
    reasoningExportDir: z.string().min(1).max(512).optional(),
    // R23 (#71) Member-channel multi-option reasoning & dedicated decision fields
    reasoningMemberMode: AISTUDIO_REASONING_MEMBER_MODE_ENUM.optional(),
    reasoningMemberRunId: z.string().min(1).max(64).optional(),
    reasoningOptions: z.array(AISTUDIO_REASONING_OPTION_SCHEMA).max(12).optional(),
    reasoningCriteria: z.array(AISTUDIO_REASONING_CRITERION_SCHEMA).max(20).optional(),
    reasoningRequestKey: z.string().min(1).max(96).optional(),
    reasoningFallbackModelId: z.string().min(1).max(120).nullable().optional(),
    reasoningSubstituteModelId: z.string().min(1).max(120).nullable().optional(),
    reasoningSelectedFields: z.array(z.string().min(1).max(64)).max(10).optional(),
    // V12 (#32) Manual Colab runtime reuse handoff fields
    reuseRuntimeId: z.string().min(1).max(64).optional(),
    scriptId: z.string().min(1).max(64).optional(),
    postRunPolicy: z.enum(["keep_for_user", "release_after_run"]).optional(),
    scriptTimeoutMinutes: z.number().positive().max(10080).optional(),
    // V24 (#44) AI Studio music, video, live & experiments fields
    experimentEntryId: AISTUDIO_EXPERIMENT_ENTRY_ENUM.optional(),
    experimentMode: z.enum(["direct_controlled", "web_handoff", "local_draft"]).optional(),
    experimentMediaKind: AISTUDIO_EXPERIMENT_MEDIA_KIND_ENUM.optional(),
    experimentMediaPath: z.string().min(1).max(512).optional(),
    experimentMediaBase64: z.string().max(16_000_000).optional(),
    experimentExpectedSha256: z.string().min(8).max(128).optional(),
    experimentResultText: z.string().max(16_000).optional(),
    experimentAnalysis: z.record(z.string(), z.unknown()).optional(),
    experimentExecutionOrigin: z
      .enum(["controlled_direct", "web_handoff", "manual_import", "local_draft"])
      .optional(),
    experimentLimit: z.number().int().min(1).max(100).optional(),
    enableMicrophone: z.boolean().optional(),
    enableCamera: z.boolean().optional(),
    enableScreenShare: z.boolean().optional(),
    autoDeviceEnabled: z.boolean().optional(),
    allowPaidApiFallback: z.boolean().optional(),
    autoPaidEnabled: z.boolean().optional(),
    autoDeploy: z.boolean().optional(),
    autoPublish: z.boolean().optional(),
    autoDeployOrPublish: z.boolean().optional(),
    treatLinkAsDirectVerified: z.boolean().optional(),
    claimDirectFromUrlOnly: z.boolean().optional(),
    // R27 (#75) AI Studio dual video member reconcile fields
    videoCapabilityId: z.enum(["understand_video", "create_video"]).optional(),
    videoRunId: z.string().min(1).max(64).optional(),
    // R26 (#74) AI Studio music member-channel fields
    musicModelId: z.string().min(1).max(64).optional(),
    musicStepId: z.string().min(1).max(64).optional(),
  })
  .strict();

// V22 (#42) & Issue #81 Stage 06: App-only audio transcription tool schema (visibility: ["app"])
const HUB_APP_AISTUDIO_AUDIO_INPUT_SCHEMA = z
  .object({
    action: z.enum(AISTUDIO_AUDIO_ACTIONS),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    expectedAccountAlias: z.string().min(1).max(128).optional(),
    accountAlias: z.string().min(1).max(256).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    requestKey: z.string().min(1).max(128).optional(),
    promptText: z.string().max(4000).optional(),
    ...AISTUDIO_AUDIO_SHARED_FIELDS,
  })
  .strict();

// V08 (#28) App-only selective agent share management schema (visibility: ["app"])
const HUB_APP_AGENT_SHARE_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "create_agent_share",
      "list_agent_shares",
      "receive_agent_share",
      "reclaim_agent_share",
      "revoke_agent_share",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    shareId: z.string().min(1).max(64).optional(),
    shareRef: z.string().min(1).max(64).optional(),
    artifactIds: z.array(z.string().min(1).max(64)).max(50).optional(),
    messages: z.array(AGENT_SHARE_MESSAGE_INPUT_SCHEMA).max(10).optional(),
    purpose: z.string().min(1).max(240).optional(),
    targetSummary: z.string().min(1).max(160).optional(),
    expectedWorkspaceFingerprint: z.string().min(1).max(64).optional(),
    expectedSourceJobId: z.string().min(1).max(64).optional(),
    shareStatus: AGENT_SHARE_STATUS_ENUM.optional(),
    expiresInSeconds: z.number().int().min(1).max(604800).optional(),
    // V19 (#39) Multi-turn Gemini chat fields
    chatSessionId: z.string().min(1).max(64).optional(),
    systemInstruction: z.string().max(8000).optional(),
    requestKey: z.string().min(1).max(128).optional(),
    turnId: z.string().min(1).max(64).optional(),
    replyText: z.string().max(120_000).optional(),
    chatMode: AISTUDIO_CHAT_MODE_ENUM.optional(),
    forkSession: z.boolean().optional(),
    saveFormat: z.enum(["md", "txt"]).optional(),
    remoteMessageRef: z.string().min(1).max(120).optional(),
    // V12 (#32) Manual Colab runtime reuse handoff fields
    reuseRuntimeId: z.string().min(1).max(64).optional(),
    scriptId: z.string().min(1).max(64).optional(),
    postRunPolicy: z.enum(["keep_for_user", "release_after_run"]).optional(),
    scriptTimeoutMinutes: z.number().positive().max(10080).optional(),
    // V24 (#44) AI Studio music, video, live & experiments fields
    experimentEntryId: AISTUDIO_EXPERIMENT_ENTRY_ENUM.optional(),
    experimentMode: z.enum(["direct_controlled", "web_handoff", "local_draft"]).optional(),
    experimentMediaKind: AISTUDIO_EXPERIMENT_MEDIA_KIND_ENUM.optional(),
    experimentMediaPath: z.string().min(1).max(512).optional(),
    experimentMediaBase64: z.string().max(16_000_000).optional(),
    experimentExpectedSha256: z.string().min(8).max(128).optional(),
    experimentResultText: z.string().max(16_000).optional(),
    experimentAnalysis: z.record(z.string(), z.unknown()).optional(),
    experimentExecutionOrigin: z
      .enum(["controlled_direct", "web_handoff", "manual_import", "local_draft"])
      .optional(),
    experimentLimit: z.number().int().min(1).max(100).optional(),
    enableMicrophone: z.boolean().optional(),
    enableCamera: z.boolean().optional(),
    enableScreenShare: z.boolean().optional(),
    autoDeviceEnabled: z.boolean().optional(),
    allowPaidApiFallback: z.boolean().optional(),
    autoPaidEnabled: z.boolean().optional(),
    autoDeploy: z.boolean().optional(),
    autoPublish: z.boolean().optional(),
    autoDeployOrPublish: z.boolean().optional(),
    treatLinkAsDirectVerified: z.boolean().optional(),
    claimDirectFromUrlOnly: z.boolean().optional(),
    // R27 (#75) AI Studio dual video member reconcile fields
    videoCapabilityId: z.enum(["understand_video", "create_video"]).optional(),
    videoRunId: z.string().min(1).max(64).optional(),
  })
  .strict();

const HUB_APP_AISTUDIO_DRAFT_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "save_draft",
      "list_drafts",
      "get_draft",
      "close_draft",
      "inspect_attachments",
      "get_playground_entry",
      "export_diagnostics",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    draftId: z.string().min(1).max(64).optional(),
    // V18 (#38): Optional purpose entry toolId binding for AI Studio drafts
    toolId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    promptText: z.string().min(1).max(20000).optional(),
    attachmentPaths: z.array(z.string().min(1).max(512)).max(20).optional(),
    entryUrl: z.string().min(1).max(1024).optional(),
  })
  .strict();

// V19 (#39) App-only Gemini multi-turn chat tool schema (visibility: ["app"])
const HUB_APP_AISTUDIO_CHAT_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "chat_create_session",
      "chat_list_sessions",
      "chat_get_session",
      "chat_preview_turn",
      "chat_send_turn",
      "chat_import_reply",
      "chat_save_reply",
      "chat_share_reply",
      "chat_fork_session",
      // R21 (#69) Member-channel continuous Gemini chat actions
      "chat_member_status",
      "chat_member_send_turn",
      "chat_member_stop_turn",
      "chat_member_reconcile_turn",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    chatSessionId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    accountAlias: z.string().min(1).max(128).optional(),
    systemInstruction: z.string().max(8000).optional(),
    promptText: z.string().max(120_000).optional(),
    attachmentPaths: z.array(z.string().min(1).max(512)).max(20).optional(),
    chatMode: AISTUDIO_CHAT_MODE_ENUM.optional(),
    requestKey: z.string().min(1).max(128).optional(),
    forkSession: z.boolean().optional(),
    turnId: z.string().min(1).max(64).optional(),
    replyText: z.string().max(120_000).optional(),
    remoteMessageRef: z.string().min(1).max(120).optional(),
    saveFormat: z.enum(["md", "txt"]).optional(),
    // R21 (#69) Member-channel continuous Gemini chat fields
    stopReason: z.string().max(240).optional(),
    executionChannel: z.string().max(64).optional(),
    purpose: z.string().min(1).max(240).optional(),
    targetSummary: z.string().min(1).max(160).optional(),
  })
  .strict();

// V21 (#41) App-only AI Studio speech synthesis tool schema (visibility: ["app"])
const HUB_APP_AISTUDIO_SPEECH_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "speech_catalog",
      "speech_preview",
      "speech_synthesize",
      "speech_import_audio",
      "speech_list_runs",
      "speech_member_status",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    speechMode: AISTUDIO_SPEECH_MODE_ENUM.optional(),
    speechScriptText: z.string().max(20_000).optional(),
    speechStylePrompt: z.string().max(2_000).optional(),
    speechSpeakers: z.array(AISTUDIO_SPEECH_SPEAKER_SCHEMA).max(8).optional(),
    speechRunId: z.string().min(1).max(64).optional(),
    speechFormat: AISTUDIO_SPEECH_FORMAT_ENUM.optional(),
    speechAudioPath: z.string().min(1).max(512).optional(),
    speechAudioBase64: z.string().max(15_000_000).optional(),
    speechAllowWebHandoff: z.boolean().optional(),
    speechCreateWaitingRun: z.boolean().optional(),
  })
  .strict();

// V20 (#40) App-only AI Studio Nano Banana image tool schema (visibility: ["app"])
const HUB_APP_AISTUDIO_IMAGE_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "image_inspect",
      "image_generate",
      "image_edit",
      "image_import",
      "image_list_versions",
      "image_select_version",
      "image_preview",
      "image_member_status",
      "image_reconcile_turn",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    imageVersionId: z.string().min(1).max(64).optional(),
    parentVersionId: z.string().min(1).max(64).optional(),
    targetVersionId: z.string().min(1).max(64).optional(),
    imageChainId: z.string().min(1).max(64).optional(),
    imageModelId: z.string().min(1).max(64).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    imageAspectRatio: z.string().min(1).max(16).optional(),
    imageCount: z.number().int().min(1).max(4).optional(),
    imageMode: z.enum(["controlled", "web_handoff", "local_draft"]).optional(),
    imageProvider: z.string().min(1).max(64).optional(),
    promptText: z.string().max(4000).optional(),
    attachmentPaths: z.array(z.string().min(1).max(512)).max(20).optional(),
    accountAlias: z.string().min(1).max(128).optional(),
    imageBytesBase64: z.string().max(24_000_000).optional(),
    localImagePath: z.string().min(1).max(512).optional(),
    verifyAspectRatio: z.boolean().optional(),
    // R22 (#70) Reconcile-only lookup fields
    turnId: z.string().min(1).max(64).optional(),
    requestKey: z.string().min(1).max(128).optional(),
    remoteSessionRef: z.string().min(1).max(128).optional(),
    remoteTaskRef: z.string().min(1).max(128).optional(),
  })
  .strict();

// V23 (#43) App-only reasoning, scoring & developer tools schema (visibility: ["app"])
const HUB_APP_AISTUDIO_REASONING_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "reasoning_models",
      "reasoning_reconcile_config",
      "reasoning_run",
      "reasoning_export",
      "reasoning_list_runs",
      // R23 (#71) Member-channel multi-option reasoning & dedicated decision actions
      "reasoning_decision_eligibility",
      "reasoning_compare_member",
      "reasoning_member_reconcile",
      "reasoning_member_save_artifact",
      "reasoning_member_handoff",
      "reasoning_member_list_runs",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    jobId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    promptText: z.string().max(20000).optional(),
    targetModel: z.string().min(1).max(120).optional(),
    fromModelId: z.string().min(1).max(120).nullable().optional(),
    reasoningRunId: z.string().min(1).max(64).optional(),
    reasoningMode: AISTUDIO_REASONING_MODE_ENUM.optional(),
    reasoningConfig: AISTUDIO_REASONING_CONFIG_SCHEMA.optional(),
    reasoningConditions: z.array(z.string().max(200)).max(20).optional(),
    reasoningEvidenceCriteria: z.array(z.string().max(200)).max(20).optional(),
    reasoningScoringRubric: z.array(AISTUDIO_REASONING_CRITERION_SCHEMA).max(20).optional(),
    reasoningMissingItems: z.array(z.string().max(200)).max(20).optional(),
    reasoningCitations: z.array(AISTUDIO_REASONING_CITATION_SCHEMA).max(30).optional(),
    reasoningToolProposals: z.array(AISTUDIO_TOOL_PROPOSAL_SCHEMA).max(20).optional(),
    reasoningAllowedTools: z.array(z.string().min(1).max(80)).max(20).optional(),
    reasoningRawOutput: z.union([z.string().max(200_000), z.record(z.string(), z.unknown())]).nullable().optional(),
    reasoningBillingStateOverride: AISTUDIO_REASONING_BILLING_OVERRIDE_ENUM.optional(),
    reasoningExportDir: z.string().min(1).max(512).optional(),
    // R23 (#71) Member-channel multi-option reasoning & dedicated decision fields
    expectedAccountAlias: z.string().min(1).max(120).optional(),
    reasoningMemberMode: AISTUDIO_REASONING_MEMBER_MODE_ENUM.optional(),
    reasoningMemberRunId: z.string().min(1).max(64).optional(),
    reasoningOptions: z.array(AISTUDIO_REASONING_OPTION_SCHEMA).max(12).optional(),
    reasoningCriteria: z.array(AISTUDIO_REASONING_CRITERION_SCHEMA).max(20).optional(),
    reasoningRequestKey: z.string().min(1).max(96).optional(),
    reasoningFallbackModelId: z.string().min(1).max(120).nullable().optional(),
    reasoningSubstituteModelId: z.string().min(1).max(120).nullable().optional(),
    reasoningSelectedFields: z.array(z.string().min(1).max(64)).max(10).optional(),
  })
  .strict();

const HUB_APP_GLOBAL_DRAFT_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "save_global_draft",
      "list_global_drafts",
      "get_global_draft",
      "close_global_draft",
    ]),
    projectId: z.string().min(1).max(64).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    draftId: z.string().min(1).max(64).optional(),
    globalPlatform: GLOBAL_DRAFT_PLATFORM_ENUM.optional(),
    toolId: z.string().min(1).max(64).optional(),
    title: z.string().min(1).max(160).optional(),
    promptText: z.string().min(1).max(20000).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
    attachments: z.array(z.string().min(1).max(240)).max(20).optional(),
    sharedWithAgent: z.boolean().optional(),
    includeClosed: z.boolean().optional(),
    // R01 (#49) optional account scoping for draft isolation
    accountAlias: z.string().min(1).max(64).optional(),
  })
  .strict();

const HUB_OPEN_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    tab: TAB_ENUM.optional(),
    targetJobId: z.string().min(1).max(64).optional(),
    targetToolId: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
    sinceVersion: z.number().int().min(0).optional(),
    // R01 (#49) optional account scoping for draft isolation
    accountAlias: z.string().min(1).max(64).optional(),
  })
  .strict();

const COLAB_SETUP_DRAFT_SCHEMA = z
  .object({
    taskId: z.string().min(1).max(64).optional(),
    capabilityId: z.string().min(1).max(64).optional(),
    prompt: z.string().max(500).optional(),
    hardware: z.string().max(24).optional(),
    durationMinutes: z.string().max(16).optional(),
    highMem: z.boolean().optional(),
  })
  .strict();

const HUB_APP_COLAB_SETUP_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "status",
      "plan_install",
      "confirm_install",
      "cancel",
      "retry",
      "recheck_after_login",
      "remove_managed",
    ]),
    planId: z.string().min(1).max(64).optional(),
    confirmationToken: z.string().min(1).max(96).optional(),
    userConfirmed: z.boolean().optional(),
    reason: z.string().max(200).optional(),
    draft: COLAB_SETUP_DRAFT_SCHEMA.optional(),
    sessionId: z.string().min(1).max(64).optional(),
    projectId: z.string().min(1).max(64).optional(),
  })
  .strict();

const HUB_APP_COLAB_VERIFY_INPUT_SCHEMA = z
  .object({
    action: z.enum(["status", "propose", "approve_and_run", "reconcile_and_stop", "cancel"]),
    verificationId: z.string().min(1).max(64).optional(),
    hardware: COLAB_HARDWARE_ENUM.optional(),
    highMem: z.boolean().optional(),
    maxDurationMinutes: z.number().int().min(2).max(30).optional(),
    cuCap: z.number().positive().max(1000).optional(),
    userConfirmed: z.boolean().optional(),
    challengeToken: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    projectId: z.string().min(1).max(64).optional(),
  })
  .strict();

const HUB_STATUS_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
    sinceVersion: z.number().int().min(0).optional(),
    // V04 (#24) capability catalog search & filter
    capabilityQuery: z.string().max(120).optional(),
    capabilityPlatform: PLATFORM_ENUM.optional(),
    includeCapabilities: z.boolean().optional(),
    // R01 (#49) optional account scoping for draft isolation
    accountAlias: z.string().min(1).max(64).optional(),
    // R07 (#55) Agent may propose/inspect Colab setup plan or trigger read-only post-login recheck (never self-confirm install!)
    colabSetupAction: z.enum(["status", "plan_install", "recheck_after_login"]).optional(),
    colabDraft: COLAB_SETUP_DRAFT_SCHEMA.optional(),
    // R08 (#56) Agent may view status, propose disclosure, or cancel unapproved proposal (approval strictly blocked server-side!)
    colabVerifyAction: z
      .enum(["status", "propose", "approve_and_run", "reconcile_and_stop", "cancel"])
      .optional(),
    colabVerifyInput: z
      .object({
        verificationId: z.string().min(1).max(64).optional(),
        hardware: COLAB_HARDWARE_ENUM.optional(),
        highMem: z.boolean().optional(),
        maxDurationMinutes: z.number().int().min(2).max(30).optional(),
        cuCap: z.number().positive().max(1000).optional(),
        userConfirmed: z.boolean().optional(),
        challengeToken: z.string().min(1).max(128).optional(),
      })
      .strict()
      .optional(),
    // R09 (#57) Daily Colab runtime launch, recovery & verified release (shared Agent & panel capability)
    colabDailyAction: z
      .enum(["status", "precheck", "launch", "reconcile", "release", "tick_due"])
      .optional(),
    colabDailyInput: z
      .object({
        hardware: COLAB_HARDWARE_ENUM.optional(),
        memoryTier: z.enum(["standard", "high_mem"]).optional(),
        durationMinutes: z.number().int().min(1).max(720).optional(),
        requestKey: z.string().min(1).max(128).optional(),
        runtimeId: z.string().min(1).max(64).optional(),
        trigger: z.enum(["early", "due", "verify_only"]).optional(),
        acknowledgeUnsavedFiles: z.boolean().optional(),
        allowUnattended: z.boolean().optional(),
        reason: z
          .enum(["timeout", "host_exit", "sleep_jump", "disconnect", "reopen", "manual_reconcile"])
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const HUB_APP_POLL_INPUT_SCHEMA = z
  .object({
    sinceVersion: z.number().int().min(0).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
  })
  .strict();

const HUB_APP_SELECT_PROJECT_INPUT_SCHEMA = z
  .object({
    projectId: z.string().min(1).max(64).optional(),
    workspacePath: z.string().min(1).max(512).optional(),
    projectAlias: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    clearSelection: z.boolean().optional(),
  })
  .strict();

const HUB_AISTUDIO_TOOLS_R28_INPUT_SCHEMA = z
  .object({
    action: z.enum([
      "tools_status",
      "tools_probe_capabilities",
      "tools_execute_member",
      "tools_reconcile_member",
      "tools_validate_local",
      "tools_list_runs",
    ]),
    sessionId: z.string().min(1).max(64).optional(),
    projectId: z.string().min(1).max(64).optional(),
    runId: z.string().min(1).max(64).optional(),
    requestKey: z.string().min(1).max(96).optional(),
    toolId: z
      .enum(["search_grounding", "structured_json", "function_calling", "code_execution"])
      .optional(),
    prompt: z.string().max(4000).optional(),
    schema: z.record(z.string(), z.unknown()).nullable().optional(),
    rawCitations: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
    rawOutput: z.union([z.string().max(200_000), z.record(z.string(), z.unknown())]).optional(),
    rawProposals: z.array(z.record(z.string(), z.unknown())).max(20).optional(),
    approvedFunctionNames: z.array(z.string().min(1).max(80)).max(30).optional(),
    rawCodeExecution: z.record(z.string(), z.unknown()).optional(),
    executionChannel: z.string().min(1).max(64).optional(),
  })
  .strict();

const HUB_APP_SET_TAB_INPUT_SCHEMA = z
  .object({
    tab: TAB_ENUM,
    sessionId: z.string().min(1).max(64).optional(),
  })
  .strict();

function hasAntigravityAuxPaneCapability(capabilities: ClientCapabilities | undefined): boolean {
  if (!capabilities || typeof capabilities !== "object") {
    return false;
  }
  const capsRecord = capabilities as Record<string, unknown>;
  const extensions = capsRecord.extensions as Record<string, unknown> | undefined;
  const experimental = capsRecord.experimental as Record<string, unknown> | undefined;
  const agyExt =
    extensions?.[ANTIGRAVITY_UI_EXTENSION_ID] ?? experimental?.[ANTIGRAVITY_UI_EXTENSION_ID];

  if (!agyExt || typeof agyExt !== "object") {
    return false;
  }

  const extObj = agyExt as Record<string, unknown>;
  if (Array.isArray(extObj.entrypoints)) {
    return extObj.entrypoints.some(
      (entry) =>
        entry === "aux_pane" ||
        (typeof entry === "object" &&
          entry !== null &&
          (entry as Record<string, unknown>).type === "aux_pane"),
    );
  }
  if (extObj.auxPane === true || extObj.aux_pane === true) {
    return true;
  }
  // When the extension object itself is advertised without an explicit entrypoints array
  return Object.keys(extObj).length === 0;
}

export function extractHostDiagnostics(
  server: McpServer,
  ctx?: ServerContext,
): HostDiagnostics {
  const envelope = (ctx?.mcpReq as unknown as {
    envelope?: {
      clientCapabilities?: ClientCapabilities;
      clientInfo?: Implementation;
      protocolVersion?: string;
    };
  })?.envelope;

  const clientCapabilities = envelope?.clientCapabilities ?? server.server.getClientCapabilities();
  const clientInfo = envelope?.clientInfo ?? server.server.getClientVersion();
  const protocolVersion =
    envelope?.protocolVersion ?? server.server.getNegotiatedProtocolVersion() ?? "unknown";

  const uiCap = getUiCapability(clientCapabilities);
  const supportsMcpUi = Boolean(
    uiCap &&
      (!uiCap.mimeTypes ||
        uiCap.mimeTypes.length === 0 ||
        uiCap.mimeTypes.includes(RESOURCE_MIME_TYPE)),
  );
  const supportsAntigravityAuxPane = hasAntigravityAuxPaneCapability(clientCapabilities);

  let uiRenderMode: UiRenderMode = "text_only";
  let uiRenderNote =
    "当前客户端未声明 MCP Apps / Antigravity 右侧栏渲染能力，仅返回等效文字摘要；右侧栏真实渲染需在支持 aux_pane 的桌面宿主中独立核验。";

  if (supportsMcpUi && supportsAntigravityAuxPane) {
    uiRenderMode = "aux_pane_capable";
    uiRenderNote =
      "客户端握手已声明 io.modelcontextprotocol/ui 与 com.google.antigravity/ui（aux_pane）扩展能力，可承载原生右侧栏视图。";
  } else if (supportsMcpUi) {
    uiRenderMode = "mcp_ui_only";
    uiRenderNote =
      "客户端握手已声明标准 MCP Apps UI 扩展，但未声明 com.google.antigravity/ui（aux_pane）侧栏扩展；请核实宿主展示形态。";
  }

  return {
    clientName: sanitizeDisplayText(clientInfo?.name ?? "unknown-client", 64),
    clientVersion: sanitizeDisplayText(clientInfo?.version ?? "unknown", 32),
    protocolVersion: sanitizeDisplayText(protocolVersion, 32),
    supportsMcpUi,
    supportsAntigravityAuxPane,
    uiRenderMode,
    uiRenderNote,
  };
}

export interface CreateHubMcpServerOptions {
  service: HubService;
  panelLoader?: PanelLoaderOptions;
}

export function createHubMcpServer(options: CreateHubMcpServerOptions): McpServer {
  const { service, panelLoader } = options;

  const server = new McpServer(
    {
      name: "ai-hub",
      version: HUB_VERSION,
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
      instructions:
        "Antigravity AI Hub 共享任务与状态接口。请通过 hub_open 打开或更新右侧栏，通过 hub_status 查询只读状态，通过 hub_handoff 核验 AI Studio 计费风险、管理项目内本地草稿以及处理人工网页接手（waiting_handoff）并四重校验导入结构化结果，通过 hub_policy 查询/收紧/撤销授权或提出变更提案，通过 hub_plan 执行零消费任务预检，通过 hub_submit 提交已预检计划并在预算内受控执行工作流（支持 Colab 受控短任务、Flow 按张生图、Flow 按报价独立核价生成与归档视频、AI Studio 网页接手、dispatchMode='async'、unattendedLongTask 监管核验及 requestKey 幂等防重），通过 hub_control 统一执行暂停项目/暂停任务/恢复/取消任务/手动提前停止本任务自建实例（须核对 expectedVersion 与未保存数据丢失风险且严禁停止非自建实例）以及失联任务核对原任务（reconcile）、仅重试已证实未提交项（retry_unsubmitted）与零重生成原产物补下载（redownload_artifact），通过 hub_jobs 与 hub_artifacts 查询任务进度、步骤日志、实例状态、账本流水、结算来源与产物清单，通过 hub_diagnostics 导出当前项目的脱敏排错诊断（export_diagnostics）以及先预览后生效的安全历史清理（preview_cleanup -> execute_cleanup，严格保护活动任务、待接手任务、未结算预留、未释放远端资源、防重 requestKey 墓碑与磁盘用户素材）。提额、换号、放宽权限或新增授权目录/脚本必须由本人在右侧栏确认，模型无权直接生效；严禁复用图片报价跑视频、严禁取消或断线后盲目假设已退款、严禁对未知提交盲目重投、绕开 Hub 操作数据库、虚构平台余额或自动回退付费 API。",
    },
  );

  registerAppResource(
    server,
    "AI Hub 右侧栏",
    PANEL_RESOURCE_URI,
    {
      description: "Antigravity AI Hub 原生会话右侧栏（单文件自包含 MCP App HTML）",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = loadPanelHtml(panelLoader);
      return {
        contents: [
          {
            uri: PANEL_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    "hub_open",
    {
      title: "打开 AI Hub 右侧栏",
      description:
        "打开或更新 Antigravity AI Hub 会话右侧栏。空参数或仅传入工作区路径时直接进入全局工具箱（无需创建项目，也不自动关联或授权工作区），并保留旧项目显式查阅能力。",
      inputSchema: HUB_OPEN_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
        [ANTIGRAVITY_UI_EXTENSION_ID]: {
          entrypoints: [
            {
              type: "aux_pane",
              title: "AI Hub",
              hideFloatingComposer: true,
            },
          ],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { snapshot, isError } = await service.openHub(
        {
          ...args,
          ...(args.tab ? { tab: normalizeHubTab(args.tab) } : {}),
          callerRole: "agent",
        },
        host,
      );
      const modelSafe = redactSnapshotForModel(snapshot);
      return {
        isError,
        content: [{ type: "text", text: formatSnapshotAsText(modelSafe) }],
        structuredContent: modelSafe as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "hub_status",
    {
      title: "查询 AI Hub 状态摘要",
      description:
        "只读查询当前全局工具箱或显式选定项目与 Colab、Flow、AI Studio 的连接诊断、能力级别与未核实额度标记；支持按 capabilityQuery / capabilityPlatform 查询三平台统一能力目录（同名模型按平台并列，绝不自动切换）。返回与右侧栏同源的中文文字摘要与结构化快照。",
      inputSchema: HUB_STATUS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      if (args.colabSetupAction) {
        const setupOutcome = await service.handleColabSetup(
          {
            action: args.colabSetupAction,
            draft: args.colabDraft,
            sessionId: args.sessionId,
            projectId: args.projectId,
          },
          host,
          "agent",
        );
        const modelSafe = redactSnapshotForModel(setupOutcome.snapshot);
        const text = `${setupOutcome.result.message}\n\n${formatSnapshotAsText(modelSafe)}`;
        return {
          isError: setupOutcome.isError,
          content: [{ type: "text", text }],
          structuredContent: modelSafe as unknown as Record<string, unknown>,
        };
      }
      if (args.colabVerifyAction) {
        const verifyOutcome = await service.handleColabVerify(
          {
            action: args.colabVerifyAction,
            ...(args.colabVerifyInput ?? {}),
            sessionId: args.sessionId,
            projectId: args.projectId,
          },
          host,
          "agent",
        );
        const modelSafe = redactSnapshotForModel(verifyOutcome.snapshot);
        const safeResult = {
          ...verifyOutcome.result,
          ...(verifyOutcome.result.verification
            ? {
                verification: {
                  ...verifyOutcome.result.verification,
                  challengeToken: "[REDACTED_PANEL_ONLY]",
                },
              }
            : {}),
        };
        const text = `${verifyOutcome.result.message}\n\n${formatSnapshotAsText(modelSafe)}`;
        return {
          isError: verifyOutcome.isError,
          content: [{ type: "text", text }],
          structuredContent: {
            ...modelSafe,
            colabVerifyResult: safeResult,
          } as unknown as Record<string, unknown>,
        };
      }
      if (args.colabDailyAction) {
        const dailyOutcome = await service.handleColabDailyRuntime(
          {
            action: args.colabDailyAction,
            ...(args.colabDailyInput ?? {}),
            sessionId: args.sessionId,
            projectId: args.projectId,
          },
          host,
          "agent",
        );
        const modelSafe = redactSnapshotForModel(dailyOutcome.snapshot);
        const text = `${dailyOutcome.result.message}\n\n${formatSnapshotAsText(modelSafe)}`;
        return {
          isError: dailyOutcome.isError,
          content: [{ type: "text", text }],
          structuredContent: {
            ...modelSafe,
            colabDailyResult: dailyOutcome.result,
          } as unknown as Record<string, unknown>,
        };
      }
      const { snapshot, isError } = await service.getStatus(
        { ...args, callerRole: "agent" },
        host,
      );
      const modelSafe = redactSnapshotForModel(snapshot);
      return {
        isError,
        content: [{ type: "text", text: formatSnapshotAsText(modelSafe) }],
        structuredContent: modelSafe as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "hub_policy",
    {
      title: "查询、收紧、撤销或提议授权与预算策略",
      description:
        "查询当前项目的有效授权边界、四级多单位预算与变更历史；允许立即收紧上限或撤销授权；涉及提额、换号、放宽平台/动作权限或新增允许外发目录/脚本模板时，绝不直接生效，仅生成待本人在右侧栏确认的提案（pendingProposal）。",
      inputSchema: HUB_POLICY_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      // R05 (#53): Grant listing / proposal / revocation through hub_policy (confirm is panel-only!)
      if (args.action === "list_grants") {
        const readOut = await service.handlePolicy(
          { action: "get", projectId: args.projectId, sessionId: args.sessionId },
          "agent",
          host,
        );
        const modelSafeSnapshot = redactSnapshotForModel(readOut.snapshot);
        const grantSummary = modelSafeSnapshot.policy.grantSummary;
        return {
          isError: readOut.isError,
          content: [
            {
              type: "text",
              text: grantSummary
                ? `授权清单：共 ${grantSummary.totalGrants} 条（生效 ${grantSummary.activeCount} / 待确认 ${grantSummary.pendingCount} / 已用尽 ${grantSummary.exhaustedCount} / 已撤销 ${grantSummary.revokedCount} / 已过期 ${grantSummary.expiredCount}）。${grantSummary.notice}`
                : "当前暂无授权记录。",
            },
          ],
          structuredContent: {
            ...(grantSummary ? { grantSummary } : {}),
            ...(readOut.error ? { error: readOut.error } : {}),
            snapshot: modelSafeSnapshot,
          },
        };
      }
      if (args.action === "propose_grant") {
        if (!args.grantSpec) {
          const readOut = await service.handlePolicy(
            { action: "get", projectId: args.projectId, sessionId: args.sessionId },
            "agent",
            host,
          );
          return {
            isError: true,
            content: [{ type: "text", text: "propose_grant 需要提供结构化的 grantSpec 参数。" }],
            structuredContent: {
              error: {
                code: "INVALID_INPUT",
                message: "propose_grant 需要提供结构化的 grantSpec 参数。",
                retryable: false,
                possibleCharge: false,
                nextAction: "请传入包含 grantMode、accountAlias、platform、allowedActions、allowedChannels 与上限的 grantSpec。",
              },
              snapshot: redactSnapshotForModel(readOut.snapshot),
            },
          };
        }
        const propOut = await service.proposeGrant(
          {
            ...args.grantSpec,
            projectId: args.projectId,
            sessionId: args.sessionId,
            ...(args.reason && !args.grantSpec.reason ? { reason: args.reason } : {}),
          },
          "agent",
          host,
        );
        const modelSafeSnapshot = redactSnapshotForModel(propOut.snapshot);
        const safeGrant = propOut.grant ? redactGrantForModel(propOut.grant) : undefined;
        return {
          isError: propOut.isError,
          content: [
            {
              type: "text",
              text: propOut.isError
                ? (propOut.error?.message ?? "授权提案创建失败。")
                : `已生成待本人确认的${safeGrant?.grantModeLabel ?? "授权"}提案 ${safeGrant?.grantId ?? ""}（尚未生效）。请本人在右侧栏核对范围与上限后确认。`,
            },
          ],
          structuredContent: {
            ...(safeGrant ? { grant: safeGrant } : {}),
            ...(propOut.error ? { error: propOut.error } : {}),
            snapshot: modelSafeSnapshot,
          },
        };
      }
      if (args.action === "revoke_grant") {
        if (!args.grantId) {
          const readOut = await service.handlePolicy(
            { action: "get", projectId: args.projectId, sessionId: args.sessionId },
            "agent",
            host,
          );
          return {
            isError: true,
            content: [{ type: "text", text: "revoke_grant 需要提供 grantId。" }],
            structuredContent: {
              error: {
                code: "INVALID_INPUT",
                message: "revoke_grant 需要提供 grantId。",
                retryable: false,
                possibleCharge: false,
                nextAction: "请指定要撤销的授权编号 grantId。",
              },
              snapshot: redactSnapshotForModel(readOut.snapshot),
            },
          };
        }
        const revOut = await service.revokeGrant(
          {
            projectId: args.projectId,
            sessionId: args.sessionId,
            grantId: args.grantId,
            reason: args.reason,
          },
          "agent",
          host,
        );
        const modelSafeSnapshot = redactSnapshotForModel(revOut.snapshot);
        const safeGrant = revOut.grant ? redactGrantForModel(revOut.grant) : undefined;
        return {
          isError: revOut.isError,
          content: [
            {
              type: "text",
              text: revOut.isError
                ? (revOut.error?.message ?? "撤销授权失败。")
                : `已立即撤销授权 ${safeGrant?.grantId ?? args.grantId}，后续提交已停止。`,
            },
          ],
          structuredContent: {
            ...(safeGrant ? { grant: safeGrant } : {}),
            ...(revOut.error ? { error: revOut.error } : {}),
            snapshot: modelSafeSnapshot,
          },
        };
      }

      const outcome = await service.handlePolicy(
        {
          action: args.action,
          projectId: args.projectId,
          sessionId: args.sessionId,
          reason: args.reason,
          changes: args.changes,
        },
        "agent",
        host,
      );
      const modelSafeSnapshot = redactSnapshotForModel(outcome.snapshot);
      const modelSafeResult = outcome.result
        ? {
            ...outcome.result,
            ...(outcome.result.proposal
              ? { proposal: redactProposalForModel(outcome.result.proposal) }
              : {}),
            policy: modelSafeSnapshot.policy,
          }
        : undefined;
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatPolicyResultAsText(outcome) }],
        structuredContent: {
          ...(modelSafeResult ? { result: modelSafeResult } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: modelSafeSnapshot,
        },
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_confirm_policy",
    {
      title: "面板本人核准或拒绝策略变更提案",
      description:
        "仅限右侧栏可信本地界面调用（模型不可见）：校验 proposalId、基准策略版本与一次性挑战令牌后，一次性生效或拒绝作废待核准策略提案。",
      inputSchema: HUB_APP_CONFIRM_POLICY_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      // R05 (#53): Panel-only human confirmation/rejection for once/standing authorization grants
      if (args.grantId) {
        const grantOut = await service.confirmGrant(
          {
            projectId: args.projectId,
            sessionId: args.sessionId,
            grantId: args.grantId,
            decision: args.decision,
            challengeToken: args.challengeToken,
          },
          "panel",
          host,
        );
        return {
          isError: grantOut.isError,
          content: [
            {
              type: "text",
              text: grantOut.isError
                ? (grantOut.error?.message ?? "确认授权失败。")
                : args.decision === "approve"
                  ? `本人已确认生效${grantOut.grant?.grantModeLabel ?? "授权"} ${grantOut.grant?.grantId ?? args.grantId}。`
                  : `本人已拒绝授权提案 ${grantOut.grant?.grantId ?? args.grantId}。`,
            },
          ],
          structuredContent: {
            ...(grantOut.grant ? { grant: grantOut.grant } : {}),
            ...(grantOut.error ? { error: grantOut.error } : {}),
            snapshot: grantOut.snapshot,
          },
        };
      }
      if (!args.proposalId || args.basePolicyVersion === undefined) {
        const readOut = await service.handlePolicy(
          { action: "get", projectId: args.projectId, sessionId: args.sessionId },
          "panel",
          host,
        );
        return {
          isError: true,
          content: [{ type: "text", text: "确认提案需要提供 proposalId 与 basePolicyVersion，或提供 grantId。" }],
          structuredContent: {
            error: {
              code: "INVALID_INPUT",
              message: "确认提案需要提供 proposalId 与 basePolicyVersion，或提供 grantId。",
              retryable: false,
              possibleCharge: false,
              nextAction: "请直接从右侧栏点击对应确认按钮。",
            },
            snapshot: readOut.snapshot,
          },
        };
      }
      const outcome = await service.confirmPolicyProposal(
        {
          projectId: args.projectId,
          sessionId: args.sessionId,
          proposalId: args.proposalId,
          basePolicyVersion: args.basePolicyVersion,
          decision: args.decision,
          challengeToken: args.challengeToken,
        },
        host,
      );
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatConfirmPolicyResultAsText(outcome) }],
        structuredContent: {
          ...(outcome.result ? { result: outcome.result } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  server.registerTool(
    "hub_plan",
    {
      title: "零消费任务预检",
      description:
        "对拟执行的跨平台步骤计划执行只读预检：校验 DAG 依赖、核算 Colab/Flow/AI Studio 各独立单位成本上界与四级最小可用余量、校验授权目录与脚本 SHA-256 及输出范围，持久化草稿计划（planId）并返回 canDispatch 与阻塞原因；不创建执行任务、不预留预算、不触发任何外部生成/上传/开机。",
      inputSchema: HUB_PLAN_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.previewPlan(args, host, "agent");
      const modelSafeSnapshot = redactSnapshotForModel(outcome.snapshot);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatPlanPreviewAsText(outcome) }],
        structuredContent: {
          ...(outcome.plan ? { plan: outcome.plan } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: modelSafeSnapshot,
        },
      };
    },
  );

  server.registerTool(
    "hub_submit",
    {
      title: "在预算内自主提交并执行模拟任务",
      description:
        "提交已预检计划（planId）并按步骤依赖在预算内连续执行受控模拟工作流（无需逐步人工批准）。要求传入幂等请求唯一键 requestKey 与可选策略版本 policyVersion：相同键+相同载荷幂等返回既有 jobId；相同键+不同载荷拒绝。每步派发前在原子事务中重核实时报价、账号、授权、脚本摘要与同账号并发剩余额度，超额/涨价/撤权立即拦截，不发生任何真实外部调用、付费 API 回退或自动充值。",
      inputSchema: HUB_SUBMIT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      // V06 (#26): Public hub_submit is ALWAYS Agent-scoped (cannot self-grant manualSingleRun)
      const outcome = await service.submitJob(args, host, "agent");
      const modelSafeSnapshot = redactSnapshotForModel(outcome.snapshot);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatSubmitResultAsText(outcome) }],
        structuredContent: {
          ...(outcome.result ? { result: outcome.result, job: outcome.result.job } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: modelSafeSnapshot,
        },
      };
    },
  );

  // V06 (#26): Panel-only one-shot manual submission tool (visibility: ["app"], never exposed to model)
  // Allows a user in the sidebar to run a SINGLE preflighted plan within configured budgets
  // without widening project_policies or granting Agent permissions.
  registerAppTool(
    server,
    "hub_app_submit_manual",
    {
      title: "面板单次手动提交执行",
      description:
        "仅限右侧栏本人界面调用（模型不可见）：在已配置预算上限内单次执行已预检计划，可携带 manualSingleRun=true 仅授权本次手动提交，绝不修改 project_policies、绝不递增策略版本、绝不扩大 Agent 后续权限。",
      inputSchema: HUB_SUBMIT_INPUT_SCHEMA.extend({
        manualSingleRun: z.boolean().optional(),
      }).strict(),
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.submitJob(
        {
          ...args,
          manualSingleRun: args.manualSingleRun === true,
        },
        host,
        "panel",
      );
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatSubmitResultAsText(outcome) }],
        structuredContent: {
          ...(outcome.result ? { result: outcome.result, job: outcome.result.job } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  server.registerTool(
    "hub_control",
    {
      title: "暂停、恢复、取消任务、提前停机与失联对账恢复",
      description:
        "对话与右侧栏共享的统一控制接口：支持 pause_project / resume_project / pause_job / resume_job / cancel_job / early_stop_runtime（暂停仅阻止新派发，恢复前重核授权/报价/预算，取消阻止下游并提示不可中断步骤可能扣用，提前停机仅限本任务自建实例且须风险确认）以及 reconcile（核对原远端任务与单次结算，绝不重投）、retry_unsubmitted（仅重试已证实未提交项）和 redownload_artifact（.part+长度/SHA-256 原子补下载原产物，重新生成次数 0）。",
      inputSchema: HUB_CONTROL_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const actor = args.source === "panel" ? "panel" : "agent";
      const outcome = await service.controlJobOrProject(args, actor, host);
      const modelSafeSnapshot = redactSnapshotForModel(outcome.snapshot);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatControlResultAsText(outcome) }],
        structuredContent: {
          ...(outcome.result ? { result: outcome.result } : {}),
          ...(outcome.result?.job ? { job: outcome.result.job } : {}),
          ...(outcome.result?.runtime ? { runtime: outcome.result.runtime } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: modelSafeSnapshot,
        },
      };
    },
  );

  server.registerTool(
    "hub_jobs",
    {
      title: "查询全局或当前项目任务、步骤进展与预算账本流水",
      description:
        "按 jobId、分页游标及多维筛选条件（status / triggerSource / platform / scopeMode / includeAllScopes）查询任务列表、步骤状态流转、各单位用量汇总、持续消耗提醒、产物清单与下一步动作。默认严格隔离当前项目；传入 includeAllScopes=true 可在全局任务中心汇总多范围任务（自动隔离其他工作区私有路径）。返回 listState（empty / loaded / no_matches）。",
      inputSchema: HUB_JOBS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args): Promise<CallToolResult> => {
      const outcome = await service.listJobs(args);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatJobsResultAsText(outcome) }],
        structuredContent: {
          ...(outcome.result ? outcome.result : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        },
      };
    },
  );

  server.registerTool(
    "hub_artifacts",
    {
      title: "查询产物清单、全局保存位置、单次复制/另存与单任务工作区关联",
      description:
        "默认 action='list' 查询当前上下文的产物清单与校验摘要（向后兼容）；亦支持 get_storage_config / set_default_dir 配置全局工具箱默认保存目录（无需工作区）、copy_to_workspace / save_as 原子复制单份副本（保留原件、不改默认位置、重名自动重命名），以及 bind_task_workspace / get_task_binding / revoke_task_binding 仅对指定任务绑定可信工作区（严格阻止越界、软链接逃逸与敏感文件外发）。",
      inputSchema: HUB_ARTIFACTS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleArtifacts(args, host, "agent");
      if (outcome.action === "list") {
        return {
          isError: outcome.isError,
          content: [{ type: "text", text: formatArtifactsOperationAsText(outcome) }],
          structuredContent: {
            ...(outcome.result ? outcome.result : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
          },
        };
      }
      const modelSafeSnapshot = outcome.snapshot ? redactSnapshotForModel(outcome.snapshot) : undefined;
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatArtifactsOperationAsText(outcome) }],
        structuredContent: {
          action: outcome.action,
          ...(outcome.storageConfig ? { storageConfig: outcome.storageConfig } : {}),
          ...(outcome.copyResult ? { copyResult: outcome.copyResult } : {}),
          ...(outcome.copyRecords ? { copyRecords: outcome.copyRecords } : {}),
          ...(outcome.binding !== undefined ? { binding: outcome.binding } : {}),
          ...(outcome.bindings ? { bindings: outcome.bindings } : {}),
          // V11 (#31)
          ...(outcome.colabListing ? { colabListing: outcome.colabListing } : {}),
          ...(outcome.colabTransfer ? { colabTransfer: outcome.colabTransfer } : {}),
          ...(outcome.colabTransfers ? { colabTransfers: outcome.colabTransfers } : {}),
          ...(outcome.driveArchiveAuthorized !== undefined
            ? { driveArchiveAuthorized: outcome.driveArchiveAuthorized }
            : {}),
          // V14 (#34)
          ...(outcome.editCapability ? { editCapability: outcome.editCapability } : {}),
          ...(outcome.editResult ? { editResult: outcome.editResult } : {}),
          ...(outcome.importResult ? { importResult: outcome.importResult } : {}),
          ...(outcome.imageVersions ? { imageVersions: outcome.imageVersions } : {}),
          // V16 (#36)
          ...(outcome.flowVideoCapabilities
            ? { flowVideoCapabilities: outcome.flowVideoCapabilities }
            : {}),
          ...(outcome.flowVideoVersions
            ? { flowVideoVersions: outcome.flowVideoVersions }
            : {}),
          ...(outcome.flowVideoScenes
            ? { flowVideoScenes: outcome.flowVideoScenes }
            : {}),
          ...(outcome.flowVideoScenesSummary
            ? { flowVideoScenesSummary: outcome.flowVideoScenesSummary }
            : {}),
          ...(outcome.flowVideoEditResult
            ? { flowVideoEditResult: outcome.flowVideoEditResult }
            : {}),
          ...(outcome.flowScene ? { flowScene: outcome.flowScene } : {}),
          ...(outcome.flowSceneExportResult
            ? { flowSceneExportResult: outcome.flowSceneExportResult }
            : {}),
          ...(outcome.summary ? { summary: outcome.summary } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(modelSafeSnapshot ? { snapshot: modelSafeSnapshot } : {}),
        },
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_artifacts",
    {
      title: "面板专属产物保存配置、单次另存与单任务工作区关联",
      description:
        "仅限右侧栏本人界面调用（模型不可见）：支持由本人确认修改全局默认保存目录（set_default_dir）、单次另存副本（save_as / copy_to_workspace）以及显式绑定/撤销单任务可信工作区（bind_task_workspace / revoke_task_binding），绝不向模型暴露扩权入口。",
      inputSchema: HUB_ARTIFACTS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleArtifacts(args, host, "panel");
      if (outcome.action === "list") {
        return {
          isError: outcome.isError,
          content: [{ type: "text", text: formatArtifactsOperationAsText(outcome) }],
          structuredContent: {
            ...(outcome.result ? outcome.result : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
          },
        };
      }
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatArtifactsOperationAsText(outcome) }],
        structuredContent: {
          action: outcome.action,
          ...(outcome.storageConfig ? { storageConfig: outcome.storageConfig } : {}),
          ...(outcome.copyResult ? { copyResult: outcome.copyResult } : {}),
          ...(outcome.copyRecords ? { copyRecords: outcome.copyRecords } : {}),
          ...(outcome.binding !== undefined ? { binding: outcome.binding } : {}),
          ...(outcome.bindings ? { bindings: outcome.bindings } : {}),
          ...(outcome.colabListing ? { colabListing: outcome.colabListing } : {}),
          ...(outcome.colabTransfer ? { colabTransfer: outcome.colabTransfer } : {}),
          ...(outcome.colabTransfers ? { colabTransfers: outcome.colabTransfers } : {}),
          ...(outcome.driveArchiveAuthorized !== undefined
            ? { driveArchiveAuthorized: outcome.driveArchiveAuthorized }
            : {}),
          ...(outcome.editCapability ? { editCapability: outcome.editCapability } : {}),
          ...(outcome.editResult ? { editResult: outcome.editResult } : {}),
          ...(outcome.importResult ? { importResult: outcome.importResult } : {}),
          ...(outcome.imageVersions ? { imageVersions: outcome.imageVersions } : {}),
          ...(outcome.flowVideoCapabilities
            ? { flowVideoCapabilities: outcome.flowVideoCapabilities }
            : {}),
          ...(outcome.flowVideoVersions
            ? { flowVideoVersions: outcome.flowVideoVersions }
            : {}),
          ...(outcome.flowVideoScenes ? { flowVideoScenes: outcome.flowVideoScenes } : {}),
          ...(outcome.flowVideoScenesSummary
            ? { flowVideoScenesSummary: outcome.flowVideoScenesSummary }
            : {}),
          ...(outcome.flowVideoEditResult
            ? { flowVideoEditResult: outcome.flowVideoEditResult }
            : {}),
          ...(outcome.flowScene ? { flowScene: outcome.flowScene } : {}),
          ...(outcome.flowSceneExportResult
            ? { flowSceneExportResult: outcome.flowSceneExportResult }
            : {}),
          ...(outcome.summary ? { summary: outcome.summary } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(outcome.snapshot ? { snapshot: outcome.snapshot } : {}),
        },
      };
    },
  );

  server.registerTool(
    "hub_diagnostics",
    {
      title: "导出脱敏排错诊断并安全预览/清理项目历史",
      description:
        "Agent 与右侧栏共享的诊断、生命周期预检与维护接口：export_diagnostics 导出当前已确认项目的脱敏排错诊断包并按需写入安全输出子目录（零凭据/零提示词原文/零跨项目数据）；preview_cleanup 与 execute_cleanup 实现先预览后生效的安全历史清理；lifecycle_preflight 返回当前插件包版本、各平台已验证能力 vs 尚未启用/NOT_RUN 边界矩阵、迁移封锁态与升级/卸载前安全检查摘要（含 RELEASE_PENDING 未释放实例阻塞检查、用户产物保留与外部工具凭据零触碰声明）。",
      inputSchema: HUB_DIAGNOSTICS_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleDiagnostics({ ...args, callerRole: "agent" }, host);
      const modelSafeSnapshot = redactSnapshotForModel(outcome.snapshot);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatDiagnosticsResultAsText(outcome) }],
        structuredContent: {
          action: outcome.action,
          ...(outcome.exportResult
            ? {
                result: outcome.exportResult,
                diagnostics: outcome.exportResult.diagnostics,
                exportedFile: outcome.exportResult.exportedFile,
                summary: outcome.exportResult.summary,
              }
            : {}),
          ...(outcome.previewResult
            ? {
                result: outcome.previewResult,
                preview: outcome.previewResult,
                summary: outcome.previewResult.summary,
              }
            : {}),
          ...(outcome.executeResult
            ? {
                result: outcome.executeResult,
                cleanup: outcome.executeResult,
                summary: outcome.executeResult.summary,
              }
            : {}),
          ...(outcome.lifecycleResult
            ? {
                result: outcome.lifecycleResult,
                lifecycle: outcome.lifecycleResult.lifecycle,
                summary: outcome.lifecycleResult.summary,
              }
            : {}),
          ...(outcome.componentResult
            ? {
                result: outcome.componentResult,
                componentResult: outcome.componentResult,
                inventory: outcome.componentResult.inventory,
                summary: outcome.componentResult.message,
              }
            : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: modelSafeSnapshot,
        },
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_component_maintenance",
    {
      title: "面板受管组件盘点、修复、换号复查与安全移除",
      description:
        "仅限右侧栏设置维护页调用（R30）：支持三平台受管与自装组件盘点、修复核查、换号复查与经本人确认的仅受管目录移除（存在未释放实例或未结算任务时硬性拦截）。",
      inputSchema: HUB_APP_COMPONENT_MAINTENANCE_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleDiagnostics({ ...args, callerRole: "panel" }, host);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatDiagnosticsResultAsText(outcome) }],
        structuredContent: {
          action: outcome.action,
          ...(outcome.componentResult
            ? {
                result: outcome.componentResult,
                componentResult: outcome.componentResult,
                inventory: outcome.componentResult.inventory,
                summary: outcome.componentResult.message,
              }
            : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_poll",
    {
      title: "面板增量轮询状态",
      description: "仅限右侧栏界面调用：按 stateVersion 检查服务端状态变化并获取最新快照。",
      inputSchema: HUB_APP_POLL_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const result = await service.pollState({ ...args, callerRole: "panel" }, host);
      const text = result.snapshot
        ? formatSnapshotAsText(result.snapshot)
        : `状态未变化（当前版本 v${result.stateVersion}）。`;
      return {
        content: [{ type: "text", text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_select_project",
    {
      title: "面板选择或切换当前项目",
      description:
        "仅限右侧栏界面调用：在项目未确认或主动切换时选定已登记项目、登记项目别名，或返回全局工具箱。",
      inputSchema: HUB_APP_SELECT_PROJECT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { snapshot, isError } = await service.selectProject(
        { ...args, callerRole: "panel" },
        host,
      );
      return {
        isError,
        content: [{ type: "text", text: formatSnapshotAsText(snapshot) }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    "hub_handoff",
    {
      title: "AI Studio 计费核验、本地草稿、网页接手、一次性自动许可与校验导入",
      description:
        "共享公开交接与受控自动步骤接口：支持同步普通 Google AI Studio Playground 脱敏核验、获取纯净入口、管理本地草稿与附件预检、查询/取消/导入人工网页接手结果（import_result），以及在已核实普通非付费会话与可靠宿主浏览器能力下执行一次性步骤许可协议（issue_step_permit -> verify_permit_gate[pre_upload/pre_submit] -> mark_permit_submitting -> complete_auto_readback / report_auto_disconnect -> reconcile_auto_result / list_permits）。默认在线自动提交保持安全关闭并回落人工交接；账号变化、付费 Key、计费未知、登录/人机验证、页面 DOM 改版或防重锁不可用时一律在提交前停止并无损降级为 waiting_handoff（提交 0 次、付费 API 回退 0 次）；已提交后失联精确转入 reconciling 严禁盲目重交。",
      inputSchema: HUB_HANDOFF_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { result, isError } = await service.handleAiStudioHandoff(args, host, "agent");
      const modelSafeResult = {
        ...result,
        snapshot: redactSnapshotForModel(result.snapshot),
      };
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(modelSafeResult) }],
        structuredContent: modelSafeResult as unknown as Record<string, unknown>,
      };
    },
  );

  // V08 (#28) App-only selective object handoff tool (panel -> Agent, visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_agent_share",
    {
      title: "面板受限交接管理（仅所选文件或消息）",
      description:
        "仅限右侧栏本人界面调用（模型不可见）：预览并创建仅包含所选产物或单条消息的受限交接引用（shareRef），查看全部历史交接，并随时收回/撤销交接（不删除原文件、不隐含任何新消费授权）。",
      inputSchema: HUB_APP_AGENT_SHARE_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_global_draft",
    {
      title: "面板全局工具箱草稿管理",
      description:
        "仅限右侧栏界面调用：在全局工具箱内保存、列出、找回或关闭会话级草稿；默认仅当前会话可见，仅在显式勾选 sharedWithAgent 后对 Agent 可见。",
      inputSchema: HUB_APP_GLOBAL_DRAFT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_aistudio_draft",
    {
      title: "面板 AI Studio 本地草稿管理",
      description:
        "仅限右侧栏界面调用：在当前已确认项目内新建、保存、关闭、找回 AI Studio 本地草稿及预检拟外发附件清单（零上传、零运行）。",
      inputSchema: HUB_APP_AISTUDIO_DRAFT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // V19 (#39) App-only Gemini multi-turn chat tool (panel -> Hub, visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_aistudio_chat",
    {
      title: "面板 Gemini 多轮对话与附件分析",
      description:
        "仅限右侧栏界面调用：创建、读取、分支多轮 Gemini 会话，执行发送前预检（账号/模型/附件/上下文/渠道透明），记录受控直接对话、网页接手导入或本地草稿，原子保存单个回答并仅将指定单条回答交给 Agent（V08 受限引用）。",
      inputSchema: HUB_APP_AISTUDIO_CHAT_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // V22 (#42) App-only audio transcription & timestamped summary tool (visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_aistudio_audio",
    {
      title: "面板录音转写与时间点核对",
      description:
        "仅限右侧栏界面调用：预检授权音频（文件/魔数/真实时长/大小/账号/外发目的地），发起受控或本地转写准备，导入网页接手结果（重复回执幂等去重、越界/缺失时间点标为未知不编造），并原子保存 Markdown/JSON。",
      inputSchema: HUB_APP_AISTUDIO_AUDIO_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // V21 (#41) App-only AI Studio speech synthesis tool (panel -> Hub, visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_aistudio_speech",
    {
      title: "面板 AI Studio 语音合成（单人旁白与多人对白）",
      description:
        "仅限右侧栏界面调用：列出语音模型/角色/音色与计费条件，执行与 Agent 一致的角色分配预览，进行受控本地试听或创建待导入任务，并按原任务归属（runId/jobId）校验导入真实 WAV/MP3/OGG 音频。失败严格保留脚本与音色设置；付费 API 回退与第三方供应商调用始终为 0。",
      inputSchema: HUB_APP_AISTUDIO_SPEECH_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // V20 (#40) App-only AI Studio Nano Banana image & iterative edit tool (panel -> Hub, visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_aistudio_image",
    {
      title: "面板 AI Studio Nano Banana 生图与连续改图",
      description:
        "仅限右侧栏界面调用：核验 AI Studio 图像模型（Nano Banana / Nano Banana Pro）、画幅与参考图限制，锁定 ai_studio_web 渠道（零 Flow / 付费 API 回退），执行受控生图、基于指定版本连续改图（不覆盖原件）、网页接手导入真伪核验、版本选用与预览。",
      inputSchema: HUB_APP_AISTUDIO_IMAGE_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // V23 (#43) App-only model-based reasoning, scoring & developer tools (panel -> Hub, visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_aistudio_reasoning",
    {
      title: "面板模型推理、评分与开发工具",
      description:
        "仅限右侧栏界面调用：列出普通推理与专门决策模型（Gemini Decision 仅作示例不设发布门槛），切换模型时自动移除不兼容参数与工具，校验结构化输出并追踪引用，严格阻止越权工具调用、无效格式阻断下游与计费未知转接网页。",
      inputSchema: HUB_APP_AISTUDIO_REASONING_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const { result, isError } = await service.handleAiStudioHandoff(
        {
          platform: "aistudio",
          ...args,
        },
        host,
        "panel",
      );
      return {
        isError,
        content: [{ type: "text", text: formatAiStudioHandoffAsText(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // R07 (#55): App-only managed Colab CLI (google-colab-cli==0.8.1) staged installer
  registerAppTool(
    server,
    "hub_app_colab_setup",
    {
      title: "面板受管安装与连接 Colab CLI",
      description:
        "仅限右侧栏界面调用：展示 google-colab-cli==0.8.1 安装前披露（来源、SHA-256、68 个包预演证据、权限与风险）、复用兼容版本或并行准备受管版本、暂存校验与回滚、登录后自动复查并恢复原草稿，以及仅移除受管安装。",
      inputSchema: HUB_APP_COLAB_SETUP_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleColabSetup(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  // R08 (#56): App-only supervised Colab first-launch verification (panel approval required!)
  registerAppTool(
    server,
    "hub_app_colab_verify",
    {
      title: "面板 Colab 首次受监督开停验证",
      description:
        "仅限右侧栏界面调用：生成单次开停验证披露、仅由本人批准一次后按 google-colab-cli 0.8.1 真实参数创建专属测试实例、核对硬件/费率/归属、停止并复查后端 sessions 确认释放，并独立持久化验证成功证据（严禁 stop --all）。",
      inputSchema: HUB_APP_COLAB_VERIFY_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleColabVerify(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  // R09 (#57): App-only daily Colab runtime launch, recovery & verified release management
  const HUB_APP_COLAB_DAILY_RUNTIME_INPUT_SCHEMA = z
    .object({
      action: z.enum(["status", "precheck", "launch", "reconcile", "release", "tick_due"]),
      hardware: COLAB_HARDWARE_ENUM.optional(),
      memoryTier: z.enum(["standard", "high_mem"]).optional(),
      durationMinutes: z.number().int().min(1).max(720).optional(),
      requestKey: z.string().min(1).max(128).optional(),
      runtimeId: z.string().min(1).max(64).optional(),
      trigger: z.enum(["early", "due", "verify_only"]).optional(),
      acknowledgeUnsavedFiles: z.boolean().optional(),
      allowUnattended: z.boolean().optional(),
      reason: z
        .enum(["timeout", "host_exit", "sleep_jump", "disconnect", "reopen", "manual_reconcile"])
        .optional(),
      sessionId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_colab_daily_runtime",
    {
      title: "面板 Colab 日常开机与回收",
      description:
        "仅限右侧栏界面调用：免脚本选硬件/内存/时长启动日常 Colab 实例（L4/TPU 自动禁高内存，校验首次受监督验证证据，开机后核对硬件与费率，超时/睡眠/断网/重开先查会话对账不重复开机，提前释放提示未保存文件风险并经服务端确认后才更新为已释放）。",
      inputSchema: HUB_APP_COLAB_DAILY_RUNTIME_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleColabDailyRuntime(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  // R11 (#59): Shared schema & dual MCP tools for approved Python script (.py) & Notebook (.ipynb) runner
  const COLAB_SCRIPT_R11_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "status",
        "approve",
        "revoke",
        "run",
        "stop",
        "get_run",
        "verify_release",
      ]),
      scriptId: z.string().min(1).max(64).optional(),
      label: z.string().min(1).max(120).optional(),
      filePath: z.string().min(1).max(512).optional(),
      allowedScriptDirs: z.array(z.string().min(1).max(512)).max(16).optional(),
      runId: z.string().min(1).max(64).optional(),
      runtimeId: z.string().min(1).max(64).optional(),
      runtimeRef: z
        .object({
          runtimeId: z.string().min(1).max(64),
          sessionName: z.string().min(1).max(64),
          endpoint: z.string().max(128).nullable(),
          hardware: z.string().min(1).max(32),
          ownership: z.enum(["hub_owned", "external_owned"]),
          status: z.string().min(1).max(32),
          remainingSeconds: z.number().int().min(0),
          reclaimMarginSeconds: z.number().int().min(0).optional(),
          externalBaselineSessionNames: z.array(z.string()).max(64).optional(),
          sourceTable: z
            .enum(["colab_daily_runtimes", "colab_standalone_runtimes", "explicit"])
            .optional(),
        })
        .optional(),
      authorizedInputDirs: z.array(z.string().min(1).max(512)).max(16).optional(),
      inputPaths: z.array(z.string().min(1).max(512)).max(32).optional(),
      outputDir: z.string().min(1).max(512).optional(),
      expectedOutputs: z
        .array(
          z.object({
            remotePath: z.string().min(1).max(240),
            localFileName: z.string().min(1).max(120).optional(),
            sha256: z.string().min(64).max(64).nullable().optional(),
            sizeBytes: z.number().int().min(1).nullable().optional(),
            mimeType: z.string().min(1).max(64).optional(),
          }),
        )
        .max(20)
        .optional(),
      estimatedRunSeconds: z.number().int().min(0).max(86400).optional(),
      expectedHardware: z.string().min(1).max(32).optional(),
      disposition: z.enum(["release_after_run", "keep_for_user"]).optional(),
      sessionId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_colab_script_r11",
    {
      title: "面板 Colab 脚本与 Notebook 运行",
      description:
        "仅限右侧栏界面调用：批准与运行已核准 Python 脚本（.py）或 Notebook（.ipynb），强制核对 SHA-256 指纹、授权输入清单、目标实例状态与剩余时长；提供实时脱敏日志、错误步骤/单元格定位、主动停止、落盘结果校验与全路径资源去向处置（release_after_run / keep_for_user）。",
      inputSchema: COLAB_SCRIPT_R11_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleColabScriptR11(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  server.registerTool(
    "hub_colab_script_r11",
    {
      title: "Colab 脚本与 Notebook 运行（Agent 与面板共用）",
      description:
        "在已批准范围内运行 Python 脚本（.py）或 Notebook（.ipynb），与右侧栏共用同一 Hub 执行、实时脱敏日志、错误定位、主动停止、产物 SHA-256 校验与资源去向处置能力。",
      inputSchema: COLAB_SCRIPT_R11_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleColabScriptR11(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        },
      };
    },
  );

  // R13 (#61): Flow managed isolated setup & login (shared schema for panel & restricted Agent tool)
  const FLOW_SETUP_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "inspect",
        "disclose",
        "save_draft",
        "install",
        "retry_install",
        "cancel",
        "resume",
        "login",
        "recheck",
        "confirm_account_switch",
        "reject_account_switch",
        "remove",
      ]),
      disclosureAcknowledged: z.boolean().optional(),
      confirmAccountSwitch: z.boolean().optional(),
      draft: z
        .object({
          draftId: z.string().min(1).max(48).optional(),
          prompt: z.string().max(2000),
          mode: z.enum(["image", "video", "edit"]).optional(),
          modelId: z.string().max(64).optional(),
          aspectRatio: z.string().max(16).optional(),
          selectedAssets: z.array(z.string().max(256)).max(12).optional(),
        })
        .strict()
        .optional(),
      sessionId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
    })
    .strict();

  // Panel-only full guided Flow setup/login tool (visibility: ["app"])
  registerAppTool(
    server,
    "hub_app_flow_setup",
    {
      title: "面板 Flow 按需隔离安装与登录",
      description:
        "仅限右侧栏界面调用：在保留原编辑草稿的前提下完成 gflow-cli 0.124.0 风险披露、隔离安装/重试/取消恢复、专用窗口登录（独立于只读白名单）、登录后自动复查、切换账号二次确认与受管目录安全移除。",
      inputSchema: FLOW_SETUP_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleFlowSetup(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowSetupAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // Agent-accessible Flow setup inspection/draft/disclosure/recheck tool (user-only actions strictly blocked inside HubService)
  registerAppTool(
    server,
    "hub_flow_setup",
    {
      title: "Flow 受管隔离准备与复查（Agent 受控入口）",
      description:
        "查看 Flow 受管隔离准备状态、保存草稿、发起风险披露、取消/恢复与复查；Agent 严禁跳过本人风险确认、严禁代为执行交互式登录、严禁代为确认切换账号或移除受管组件。",
      inputSchema: FLOW_SETUP_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleFlowSetup(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowSetupAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R16 (#64): Verified gflow-cli 0.124.0 5-dim text-to-video check/run/inspect shared between panel & Agent
  const FLOW_VIDEO_T2V_INPUT_SCHEMA = z
    .object({
      action: z.enum(["check_limits", "run_t2v", "inspect_result"]),
      model: z.string().min(1).max(64).optional(),
      durationSeconds: z.number().int().min(1).max(60).optional(),
      resolution: z.string().min(1).max(24).optional(),
      count: z.number().int().min(1).max(4).optional(),
      inputMode: z.string().min(1).max(32).optional(),
      aspect: z.string().min(1).max(16).optional(),
      prompt: z.string().max(1000).optional(),
      authorizedMaxCredits: z.number().int().min(0).max(100000).nullable().optional(),
      onlyPool: z.string().min(1).max(64).nullable().optional(),
      poolIsolationProven: z.boolean().optional(),
      availableTotalCredits: z.number().min(0).nullable().optional(),
      lastCheckedSpecFingerprint: z.string().min(1).max(64).nullable().optional(),
      costConfirmed: z.boolean().optional(),
      executionApproved: z.boolean().optional(),
      requestKey: z.string().min(1).max(80).optional(),
      jobId: z.string().min(1).max(80).optional(),
      stepId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_flow_video_t2v",
    {
      title: "面板 Flow 文字视频 5 维控费与执行",
      description:
        "仅限右侧栏界面调用：基于真实 gflow-cli 0.124.0 契约按模型/时长/分辨率/数量/输入方式 5 维独立核算上限、检验分池诚实隔离边界、执行受控文生视频并验证可播放 MP4/WebM 容器；超时锁定 outcome_unknown 绝不重投。",
      inputSchema: FLOW_VIDEO_T2V_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleFlowVideoT2v(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowVideoT2vAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_flow_video_t2v",
    {
      title: "Flow 文字视频 5 维控费与受控执行（Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：按模型/时长/分辨率/数量/输入方式 5 维核查视频独立上限与分池诚实隔离边界，拦截未知价/超限/虚构 video quote 或 --pool，校验可播放视频容器并持久化防重；创建超时进入 outcome_unknown 绝不盲目重投。",
      inputSchema: FLOW_VIDEO_T2V_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleFlowVideoT2v(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowVideoT2vAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R29 (#77): Shared Live, Build & Agents independent subitem eligibility & safety gates
  const AISTUDIO_EXPERIMENTS_R29_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "status",
        "live_start",
        "live_stop",
        "live_disconnect",
        "live_recover",
        "build_bundle",
        "agents_run",
        "agents_reconcile",
        "agents_retry",
      ]),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
      chatVerifiedReady: z.boolean().optional(),
      liveSessionId: z.string().min(1).max(80).optional(),
      microphoneGranted: z.boolean().optional(),
      cameraGranted: z.boolean().optional(),
      disconnectReason: z.string().max(180).optional(),
      bundleId: z.string().min(1).max(80).optional(),
      title: z.string().max(96).optional(),
      entryFile: z.string().max(120).optional(),
      files: z
        .array(
          z
            .object({
              relativePath: z.string().min(1).max(160),
              content: z.string().max(65536),
            })
            .strict(),
        )
        .max(20)
        .optional(),
      publishRequested: z.boolean().optional(),
      deployRequested: z.boolean().optional(),
      provisionExtraServiceRequested: z.boolean().optional(),
      bindBillingProjectRequested: z.boolean().optional(),
      runId: z.string().min(1).max(80).optional(),
      requestKey: z.string().min(1).max(96).optional(),
      taskTitle: z.string().max(96).optional(),
      privilegeEscalationRequested: z.boolean().optional(),
      simulateOutcomeUnknown: z.boolean().optional(),
      remoteOutcome: z
        .enum(["still_unknown", "confirmed_completed", "confirmed_unsubmitted"])
        .optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_aistudio_experiments_r29",
    {
      title: "面板 AI Studio Live、Build 与 Agents 独立核验",
      description:
        "仅限右侧栏界面调用：独立核验 Live（设备授权拒绝采集为0、断线即停）、Build（本地可运行原型与 SHA-256、严禁默认发布部署开通额外服务）与 Agents（执行轨迹与终态回执、R06防重、严禁扩权与默认外发）。严格禁止由普通 Gemini 对话推断子项可用。",
      inputSchema: AISTUDIO_EXPERIMENTS_R29_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleAiStudioExperimentsR29(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatAiStudioExperimentsR29AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_aistudio_experiments_r29",
    {
      title: "AI Studio Live、Build 与 Agents 独立核验（Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：独立核验 Live / Build / Agents 各自会员资格、权限、用量与回执（缺任一项即 blocked，严禁由普通 Gemini 对话推断可用）；默认严格受 R04/R20 阻断，并硬阻断未授权发布、部署、扩权与额外服务开通。",
      inputSchema: AISTUDIO_EXPERIMENTS_R29_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleAiStudioExperimentsR29(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatAiStudioExperimentsR29AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_aistudio_tools_r28",
    {
      title: "AI Studio 搜索、JSON、函数与代码执行核验（R28 Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：独立判定搜索增强、结构化 JSON、函数调用、代码执行四项能力资格；严格校验引用来源/JSON Schema/函数白名单/沙箱退出码与超时；剥离拦截输出内任何越权/注入指令（未批准外部操作执行恒为 0）；生产默认受 R04/R20 阻塞且失联 outcome_unknown 禁止重投。",
      inputSchema: HUB_AISTUDIO_TOOLS_R28_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleAiStudioToolsR28(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatAiStudioToolsR28AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_aistudio_tools_r28",
    {
      title: "面板 AI Studio 四项工具核验与防注入门禁（R28）",
      description:
        "仅限右侧栏界面调用：与 Agent 共用 HubService 公开能力，逐项核查搜索增强、结构化 JSON、函数调用与代码执行资格，支持只读对账与本地校验。",
      inputSchema: HUB_AISTUDIO_TOOLS_R28_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleAiStudioToolsR28(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatAiStudioToolsR28AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R15 (#63): Verified gflow-cli 0.124.0 Flow image edit matrix, real argv preview & lineage check
  const FLOW_IMAGE_EDIT_R15_INPUT_SCHEMA = z
    .object({
      action: z.enum(["matrix", "inspect_lineage", "build_argv", "check_outcome"]),
      opId: z
        .enum(["reference_edit", "local_inpaint", "upscale", "extract_layers", "export_svg", "svg_to_pptx"])
        .optional(),
      prompt: z.string().max(1000).optional(),
      modelId: z.string().min(1).max(64).optional(),
      aspect: z.string().min(1).max(16).optional(),
      scale: z.string().min(1).max(16).optional(),
      sourceRef: z.string().max(500).optional(),
      mediaId: z.string().max(160).optional(),
      outDir: z.string().max(500).optional(),
      outFile: z.string().max(500).optional(),
      profile: z.string().max(64).optional(),
      embedSvg: z.boolean().optional(),
      lineageId: z.string().max(80).optional(),
      requestKey: z.string().max(80).optional(),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_flow_image_edit_r15",
    {
      title: "面板 Flow 图像编辑契约矩阵与谱系核对",
      description:
        "仅限右侧栏界面调用：读取真实 gflow-cli 0.124.0 图像编辑支持矩阵（i2i / 局部遮罩守卫 / upscale / layers / svg / pptx）、预览受 R03 守卫约束的真实命令、核对不可变原图谱系（v0->v1->v2）及 R06 防重投锁定状态。",
      inputSchema: FLOW_IMAGE_EDIT_R15_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleFlowImageEditR15(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowImageEditR15AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_flow_image_edit_matrix",
    {
      title: "Flow 图像编辑真实支持矩阵与谱系核对（Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：返回真实 gflow-cli 0.124.0 图像编辑支持矩阵（显式披露本机 vs 云端上传、模型与限次来源、未核实云端操作绝不计为本机免费）、拒绝用整图重画冒充局部遮罩修改，并支持只读查询谱系与 R06 防重投状态。",
      inputSchema: FLOW_IMAGE_EDIT_R15_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleFlowImageEditR15(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowImageEditR15AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R17 (#65): Dual-entry Flow multi-asset video (i2v / first_last_frame / r2v) tools
  const FLOW_VIDEO_MULTI_ASSET_INPUT_SCHEMA = z
    .object({
      action: z.enum(["preview", "run", "inspect_result"]),
      mode: z.enum(["i2v", "first_last_frame", "r2v"]).optional(),
      draftId: z.string().min(1).max(80).optional(),
      prompt: z.string().max(4000).optional(),
      assets: z
        .array(
          z
            .object({
              role: z.enum(["initial_frame", "end_frame", "reference"]),
              filePath: z.string().min(1).max(500),
              draftId: z.string().min(1).max(80).optional(),
              label: z.string().max(80).optional(),
            })
            .strict(),
        )
        .max(8)
        .optional(),
      authorizedInputDirs: z.array(z.string().min(1).max(500)).max(10).optional(),
      model: z.string().min(1).max(64).optional(),
      durationSeconds: z.number().int().min(1).max(60).optional(),
      resolution: z.string().min(1).max(32).optional(),
      aspect: z.string().min(1).max(16).optional(),
      count: z.number().int().min(1).max(10).optional(),
      authorizedMaxCredits: z.number().int().min(0).max(100000).nullable().optional(),
      onlyPool: z.string().min(1).max(64).nullable().optional(),
      poolIsolationProven: z.boolean().optional(),
      availableTotalCredits: z.number().min(0).max(1000000).nullable().optional(),
      lastCheckedSpecFingerprint: z.string().min(1).max(64).nullable().optional(),
      referenceEntityIds: z.array(z.string().min(1).max(80)).max(4).optional(),
      referenceEntityNames: z.array(z.string().min(1).max(80)).max(4).optional(),
      requestKey: z.string().min(1).max(80).optional(),
      previewId: z.string().min(1).max(80).optional(),
      costConfirmed: z.boolean().optional(),
      executionApproved: z.boolean().optional(),
      jobId: z.string().min(1).max(80).optional(),
      stepId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_flow_video_multi",
    {
      title: "面板 Flow 多素材视频（i2v / 首尾帧 / 参考素材）",
      description:
        "仅限右侧栏界面调用：分别校验起始帧（i2v）、首尾帧（first_last_frame）、角色/参考素材（r2v）三种模式，预览精确上传清单（路径/SHA-256/尺寸）、拦截串草稿与越界/软链接逃逸素材，切换模式强制重查 5 维规格与积分池隔离，绝不降级成文生视频。",
      inputSchema: FLOW_VIDEO_MULTI_ASSET_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleFlowVideoMultiAsset(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowVideoMultiAssetAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_flow_video_multi",
    {
      title: "Flow 多素材视频（i2v / 首尾帧 / 参考素材 · Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：分别支持 i2v、first_last_frame、r2v，严格隔离草稿并校验授权目录与图片真实尺寸/SHA-256，切换模式强制重查 5 维规格与上限；无效组合/无权素材/上传失败零生成；绝不降级为 video t2v；超时锁入 outcome_unknown 绝不重投。",
      inputSchema: FLOW_VIDEO_MULTI_ASSET_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleFlowVideoMultiAsset(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowVideoMultiAssetAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R18 (#66): Real gflow-cli 0.124.0 Flow video edit / extend / local frame extract / scene export & zero-regen resume
  const FLOW_VIDEO_EDIT_R18_QUOTE_SCHEMA = z
    .object({
      quoteId: z.string().min(1).max(120),
      quoteKind: z.enum(["independent_extend_quote", "independent_edit_quote", "original_creation_quote"]),
      operation: z.enum(["video_extend", "video_edit"]),
      sourceVersionId: z.string().min(1).max(120),
      specFingerprint: z.string().min(1).max(64),
      quotedCredits: z.number().int().min(0),
      authorizedMaxCredits: z.number().int().min(0),
      expiresAt: z.string().min(1).max(64),
      reusedFromOriginalCreation: z.boolean().optional(),
      originalCreationQuoteId: z.string().max(120).nullable().optional(),
      onlyPool: z.string().max(64).nullable().optional(),
      poolIsolationProven: z.boolean().optional(),
    })
    .strict();

  const FLOW_VIDEO_EDIT_R18_STEP_SCHEMA = z
    .object({
      stepId: z.string().min(1).max(80).optional(),
      kind: z.enum([
        "extract_frame",
        "arrange_shots",
        "trim_timeline",
        "export_playable_scene",
        "video_extend",
        "video_edit",
        "scene_create",
        "scene_show",
      ]),
      title: z.string().max(120).optional(),
      sourceVersionId: z.string().max(120).optional(),
      prompt: z.string().max(400).optional(),
      aspect: z.enum(["9:16", "16:9"]).optional(),
      durationSeconds: z.number().int().min(3).max(15).optional(),
      segments: z.number().int().min(1).max(10).optional(),
      model: z.enum(["omni-1.2", "omni-1.2-flash"]).optional(),
      resolution: z.enum(["360p", "720p"]).optional(),
      count: z.number().int().min(1).max(4).optional(),
      refs: z.array(z.string().max(240)).max(6).optional(),
      projectRef: z.string().max(120).optional(),
      sceneRef: z.string().max(120).optional(),
      resumeFromRef: z.string().max(120).optional(),
      clipRefs: z.array(z.string().max(160)).max(24).optional(),
      outFile: z.string().max(240).optional(),
      outDir: z.string().max(240).optional(),
      profile: z.string().max(64).optional(),
      framePosition: z.enum(["first", "keyframe", "last"]).optional(),
      frameTimestampMs: z.number().int().min(0).optional(),
      shotOrderVersionIds: z.array(z.string().max(120)).max(32).optional(),
      trims: z
        .array(
          z
            .object({
              versionId: z.string().min(1).max(120),
              trimStartSeconds: z.number().min(0),
              trimEndSeconds: z.number().min(0.5),
            })
            .strict(),
        )
        .max(32)
        .optional(),
      quote: FLOW_VIDEO_EDIT_R18_QUOTE_SCHEMA.nullable().optional(),
      originalCreationQuoteId: z.string().max(120).nullable().optional(),
      authorizedMaxCredits: z.number().int().min(0).optional(),
      availableTotalCredits: z.number().min(0).optional(),
      onlyPool: z.string().max(64).nullable().optional(),
      poolIsolationProven: z.boolean().optional(),
    })
    .strict();

  const FLOW_VIDEO_EDIT_R18_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "disclose_plan",
        "create_pipeline",
        "run_pipeline",
        "resume_pipeline",
        "cancel_pipeline",
        "reconcile_step",
        "get_pipeline",
        "list_pipelines",
        "verify_lineage",
      ]),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
      pipelineId: z.string().min(1).max(80).optional(),
      stepId: z.string().min(1).max(80).optional(),
      title: z.string().max(120).optional(),
      sourceVersionId: z.string().max(120).optional(),
      sourceTitle: z.string().max(120).optional(),
      sourceDurationSeconds: z.number().min(1).max(300).optional(),
      sourceWidth: z.number().int().min(16).max(8192).optional(),
      sourceHeight: z.number().int().min(16).max(8192).optional(),
      sourceRemoteRef: z.string().max(160).optional(),
      originalCreationQuoteId: z.string().max(120).optional(),
      steps: z.array(FLOW_VIDEO_EDIT_R18_STEP_SCHEMA).max(24).optional(),
      cancelReason: z.string().max(240).optional(),
      reconcileOutcome: z.enum(["attach_verified_download", "confirm_unsubmitted"]).optional(),
      reconcileRemoteRef: z.string().max(160).optional(),
      reconcileCreditsUsed: z.number().int().min(0).optional(),
      reconcileNote: z.string().max(240).optional(),
      costConfirmed: z.boolean().optional(),
      executionApproved: z.boolean().optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_flow_video_edit_r18",
    {
      title: "面板 Flow 视频编辑与场景流水线（R18）",
      description:
        "仅限右侧栏界面调用：核查本机 0 积分步骤与云端上传消费披露、拦截复用原始创建报价、管理不可变原件及版本谱系（v0 -> ext1 -> edit2）、本机提帧/排镜头/导出可播放成片，以及断点续接（零重生成已完成片段）。",
      inputSchema: FLOW_VIDEO_EDIT_R18_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleFlowVideoEditR18(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowVideoEditR18AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_flow_video_edit_r18",
    {
      title: "Flow 视频编辑与场景流水线（R18 · Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：校验真实 gflow-cli 0.124.0 video extend/edit/scene 命令契约、硬性拦截复用原始创建报价、逐步骤披露本机 0 积分与云端上传消费、本机提帧/排镜头/导出可播放 MP4 成片，并在取消/失联/导出失败后从已完成步骤断点续接（零重生成）。",
      inputSchema: FLOW_VIDEO_EDIT_R18_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleFlowVideoEditR18(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowVideoEditR18AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_app_set_tab",
    {
      title: "面板持久化当前标签页",
      description:
        "仅限右侧栏界面调用：记录当前活动标签页（总览/Colab/Flow/AI Studio/任务中心/设置，兼容旧值 budget 自动归入 settings），便于关闭重开后恢复。",
      inputSchema: HUB_APP_SET_TAB_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const normalizedTab = normalizeHubTab(args.tab);
      const snapshot = await service.setActiveTab(
        { ...args, tab: normalizedTab, callerRole: "panel" },
        host,
      );
      return {
        content: [{ type: "text", text: `已切换至标签页：${normalizedTab}` }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    },
  );


  // R19 (#67): Account-scoped Flow asset catalog, reusable characters & zero-regen recovery
  const FLOW_ASSETS_R19_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "summary",
        "list_assets",
        "register_character",
        "upsert_asset",
        "preview_scope",
        "recover_media",
        "sync_catalog",
      ]),
      accountId: z.string().min(1).max(120).optional(),
      profile: z.string().min(1).max(64).nullable().optional(),
      assetKind: z.enum(["image", "video", "character"]).optional(),
      assetId: z.string().min(1).max(120).optional(),
      assetIds: z.array(z.string().min(1).max(120)).max(50).optional(),
      characterId: z.string().min(1).max(120).optional(),
      characterIds: z.array(z.string().min(1).max(120)).max(50).optional(),
      jobId: z.string().min(1).max(120).optional(),
      mediaId: z.string().min(1).max(160).nullable().optional(),
      requestKey: z.string().min(1).max(120).nullable().optional(),
      title: z.string().max(120).optional(),
      name: z.string().max(80).optional(),
      description: z.string().max(240).optional(),
      aspectRatio: z.string().max(24).nullable().optional(),
      modelId: z.string().max(64).nullable().optional(),
      relativePath: z.string().max(260).nullable().optional(),
      expectedSizeBytes: z.number().int().min(0).nullable().optional(),
      expectedSha256: z.string().max(128).nullable().optional(),
      remoteUrl: z.string().max(500).nullable().optional(),
      submissionPhase: z
        .enum(["unsubmitted", "outcome_unknown", "accepted", "saved", "pending_settlement"])
        .optional(),
      reusable: z.boolean().optional(),
      tags: z.array(z.string().max(32)).max(12).optional(),
      sourceJobId: z.string().max(120).optional(),
      sourceMediaId: z.string().max(160).optional(),
      referenceRelativePath: z.string().max(260).nullable().optional(),
      referenceSha256: z.string().max(128).nullable().optional(),
      syncKind: z.enum(["images", "videos", "both"]).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_flow_assets_r19",
    {
      title: "面板 Flow 素材、可复用角色与零重生成补下载",
      description:
        "仅限右侧栏界面调用：按账号隔离查询图片、视频与可复用角色素材，预览所选范围并完整展示 jobId/mediaId；视频补下载使用真实 data download（先写 .part 校验格式与 SHA-256），图片诚实标注上游暂不支持补下载；无 mediaId 且结果不明时保持待核对，本机 requestKey 非远端去重凭据，全程零重新生成。",
      inputSchema: FLOW_ASSETS_R19_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleFlowAssetsR19(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowAssetsR19AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_flow_assets_r19",
    {
      title: "Flow 素材、可复用角色与零重生成补下载（Agent 入口）",
      description:
        "与右侧栏共用同一 Hub 能力：按账号隔离查询图片、视频与可复用角色素材，拒绝跨账号混用；使用真实 gflow-cli 0.124.0 data list / data media --check / data download --out（仅视频）；诚实标注本机 requestKey 非远端去重凭据与图片暂不支持补下载；全程零重新生成且不覆盖已有完好原件。",
      inputSchema: FLOW_ASSETS_R19_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleFlowAssetsR19(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatFlowAssetsR19AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R10 (#58): Real google-colab-cli 0.8.1 plain-text ls, safe roundtrip & independent Drive auth
  const HUB_COLAB_FILES_R10_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "status",
        "ls",
        "upload",
        "download",
        "roundtrip",
        "set_drive_auth",
        "drive_archive",
      ]),
      runtimeId: z.string().min(1).max(64).optional(),
      remoteDir: z.string().min(1).max(240).optional(),
      localFilePath: z.string().min(1).max(512).optional(),
      remotePath: z.string().min(1).max(240).optional(),
      targetKind: z.enum(["toolbox_default", "workspace_bound", "custom_authorized"]).optional(),
      targetDir: z.string().min(1).max(512).optional(),
      targetFileName: z.string().min(1).max(160).optional(),
      conflictStrategy: z.enum(["fail", "rename"]).optional(),
      expectedSha256: z.string().min(16).max(64).optional(),
      expectedSizeBytes: z.number().int().min(0).optional(),
      driveArchiveAuthorized: z.boolean().optional(),
      driveTargetLabel: z.string().min(1).max(120).optional(),
      jobId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_colab_files_r10",
    {
      title: "面板 Colab 文件往返（真实 0.8.1 契约）",
      description:
        "仅限右侧栏界面调用：通过真实 google-colab-cli 0.8.1 顶层 `ls -s <会话> <目录>` 按纯文本逐行解析目录（缺失大小/哈希/软链接状态一律标为未知，绝不伪造），支持受权范围安全上传下载往返与 SHA-256 校验、禁止静默覆盖、.part 原子下载中断保护以及独立的 Google Drive 归档授权。",
      inputSchema: HUB_COLAB_FILES_R10_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleColabFileRoundtrip(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  registerAppTool(
    server,
    "hub_colab_files_r10",
    {
      title: "Colab 文件往返（真实 0.8.1 契约 · Agent 受控入口）",
      description:
        "与右栏共享同一 Hub 服务：使用真实 google-colab-cli 0.8.1 顶层 `ls`、`upload`、`download` 浏览目录（未知元数据诚实标为未知）、执行受权范围内安全上传下载往返与 SHA-256 校验；Agent 不可自行开启 Google Drive 归档独立授权。",
      inputSchema: HUB_COLAB_FILES_R10_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleColabFileRoundtrip(args, host, "agent");
      const modelSafe = redactSnapshotForModel(outcome.snapshot);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: modelSafe,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R12 (#60): Shared schema & dual MCP tools for selective runtime reuse handoff & supervised long-job recovery
  const COLAB_LONG_R12_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "status",
        "handoff",
        "revoke_handoff",
        "start",
        "run_stage",
        "heartbeat",
        "simulate_sleep",
        "simulate_disconnect",
        "resume",
        "stop",
        "verify_release",
        "get_job",
      ]),
      handoffId: z.string().min(1).max(64).optional(),
      runtimeId: z.string().min(1).max(64).optional(),
      sessionName: z.string().min(1).max(64).optional(),
      endpoint: z.string().max(128).nullable().optional(),
      hardware: z.string().min(1).max(32).optional(),
      accountAlias: z.string().min(1).max(128).optional(),
      expectedAccountAlias: z.string().min(1).max(128).optional(),
      ownership: z.enum(["hub_owned", "external_user_owned"]).optional(),
      releasePolicy: z
        .enum(["read_only_reuse", "keep_for_user", "release_after_run"])
        .optional(),
      explicitReleaseAuthorized: z.boolean().optional(),
      selectedContentSummary: z.string().max(240).optional(),
      selectedPaths: z.array(z.string().min(1).max(240)).max(20).optional(),
      healthState: z
        .enum(["healthy", "released", "destroyed", "expired", "reclaimed", "unknown_zombie"])
        .optional(),
      jobId: z.string().min(1).max(64).optional(),
      jobName: z.string().min(1).max(120).optional(),
      stages: z
        .array(
          z.object({
            stageId: z.string().min(1).max(48),
            label: z.string().min(1).max(80),
            estimatedSeconds: z.number().int().min(1).max(86400),
            producesCheckpoint: z.boolean(),
          }),
        )
        .min(1)
        .max(20)
        .optional(),
      maxDurationSeconds: z.number().int().min(60).max(86400).optional(),
      reclaimMarginSeconds: z.number().int().min(30).max(43200).optional(),
      heartbeatLeaseSeconds: z.number().int().min(10).max(3600).optional(),
      stageId: z.string().min(1).max(48).optional(),
      artifactName: z.string().min(1).max(96).optional(),
      artifactPayload: z.string().max(16384).optional(),
      skipCheckpoint: z.boolean().optional(),
      gapSeconds: z.number().int().min(1).max(604800).optional(),
      confirmRestartFromStart: z.boolean().optional(),
      runRemainingStages: z.boolean().optional(),
      sessionId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_colab_long_r12",
    {
      title: "面板 Colab 复用机器与长任务监督",
      description:
        "仅限右侧栏界面调用：选择性移交单个健康实例与上下文（账号一致、归属清晰、不扩权、零新建实例），并在可靠监督下运行长任务（心跳、检查点、剩余时间、回收余量、断线按原编号零重复恢复、睡眠/重启/撤销/无检查点/外部实例保护）。",
      inputSchema: COLAB_LONG_R12_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleColabLongJobR12(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: outcome.snapshot,
        },
      };
    },
  );

  registerAppTool(
    server,
    "hub_colab_long_r12",
    {
      title: "Colab 复用机器与长任务监督（Agent 与面板共用）",
      description:
        "与右侧栏共用同一 Hub 服务：在已有授权内复用指定实例运行受监督长任务（零新建实例、外部实例一律保留不释放、不扩权），支持心跳、检查点、按原任务编号断点续跑（已完成阶段零重复执行）以及释放核验。",
      inputSchema: COLAB_LONG_R12_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleColabLongJobR12(args, host, "agent");
      const modelSafe = redactSnapshotForModel(outcome.snapshot);
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: outcome.result.message }],
        structuredContent: {
          result: outcome.result,
          snapshot: modelSafe,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  // R31 (#79): Cross-platform controlled video assembly pipeline (Flow -> AI Studio -> Colab)
  const CROSS_PLATFORM_R31_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "status",
        "start",
        "run_stage",
        "run_all",
        "resume",
        "grant_budget",
        "export_manifest",
        "copy_to_workspace",
      ]),
      pipelineId: z.string().min(1).max(64).optional(),
      projectId: z.string().min(1).max(64).optional(),
      title: z.string().min(1).max(120).optional(),
      accountAlias: z.string().min(1).max(80).optional(),
      executionTier: z.enum(["production_default", "isolated_controlled"]).optional(),
      selectedImages: z
        .array(
          z
            .object({
              assetId: z.string().min(1).max(80).optional(),
              filePath: z.string().min(1).max(512),
              accountAlias: z.string().min(1).max(80),
              projectId: z.string().min(1).max(64),
              modelId: z.string().min(1).max(64).optional(),
            })
            .strict(),
        )
        .max(20)
        .optional(),
      narrationPrompt: z.string().max(2000).optional(),
      narrationModelId: z.string().min(1).max(80).optional(),
      speechModelId: z.string().min(1).max(80).optional(),
      speechVoiceId: z.string().min(1).max(40).optional(),
      speechStylePrompt: z.string().max(240).optional(),
      executionChannel: z.string().min(1).max(64).optional(),
      colabRuntimeId: z.string().min(1).max(64).optional(),
      colabSessionName: z.string().min(1).max(80).optional(),
      colabAccountAlias: z.string().min(1).max(80).optional(),
      colabHardware: z.string().min(1).max(40).optional(),
      colabOwnership: z.enum(["hub_owned", "external_user_owned"]).optional(),
      colabRemainingSeconds: z.number().int().min(0).max(86_400).optional(),
      estimatedRunSeconds: z.number().int().min(10).max(36_000).optional(),
      reclaimMarginSeconds: z.number().int().min(0).max(3600).optional(),
      approvedScriptPath: z.string().min(1).max(512).optional(),
      approvedScriptSha256: z.string().min(16).max(64).optional(),
      disposition: z.enum(["release_after_run", "keep_for_user"]).optional(),
      stageId: z
        .enum([
          "stage1_flow_handoff",
          "stage2_aistudio_narration",
          "stage3_aistudio_tts",
          "stage4_colab_assembly",
        ])
        .optional(),
      budgetLimitMinor: z.number().int().min(0).max(1_000_000).optional(),
      addBudgetMinor: z.number().int().min(1).max(1_000_000).optional(),
      narrationCostMinor: z.number().int().min(0).max(100_000).optional(),
      ttsCostMinor: z.number().int().min(0).max(100_000).optional(),
      colabCostMinor: z.number().int().min(0).max(100_000).optional(),
      targetWorkspaceDir: z.string().min(1).max(512).optional(),
      targetFileName: z.string().min(1).max(160).optional(),
      authorizedExportRoots: z.array(z.string().min(1).max(512)).max(10).optional(),
      authorizedInputRoots: z.array(z.string().min(1).max(512)).max(10).optional(),
      sessionId: z.string().min(1).max(64).optional(),
      simulateFault: z
        .enum([
          "none",
          "disconnected_stage3",
          "disconnected_stage4",
          "quota_exhausted_stage3",
          "quota_exhausted_stage4",
          "release_unconfirmed",
        ])
        .optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_cross_platform_r31",
    {
      title: "面板跨平台受控成片（R31）",
      description:
        "仅限右侧栏界面调用：执行 Flow 选图选择性移交（零扩权）-> AI Studio 旁白 -> AI Studio 配音 -> Colab 合成成片与回收四阶段流水线，支持断点恢复零重复提交、外部实例保护、双端接续及脱敏谱系导出。生产默认受 R04 门禁阻塞，零付费 API 回退与零回环桥替代。",
      inputSchema: CROSS_PLATFORM_R31_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleCrossPlatformVideoR31(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatCrossPlatformVideoR31AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_cross_platform_r31",
    {
      title: "跨平台受控成片（R31 · Agent 入口）",
      description:
        "与右侧栏共享同一 Hub 服务：创建或接续四阶段跨平台成片流水线（选图移交不扩权、R04 门禁诚实阻塞、断点恢复零重复提交、Colab 外部实例保护与授权释放、成果谱系与回收记录导出）。",
      inputSchema: CROSS_PLATFORM_R31_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleCrossPlatformVideoR31(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatCrossPlatformVideoR31AsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: redactSnapshotForModel(outcome.snapshot),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  const SCOPED_TASK_INPUT_SCHEMA = z
    .object({
      action: z.enum([
        "save_draft",
        "preview",
        "dispatch",
        "promote_queued",
        "commit_receipt",
        "stop",
        "mark_interrupted",
        "reconcile",
        "get",
        "list",
        "list_authorized_inputs",
        "stage_dropped_input",
        "browser_check",
        "browser_report",
      ]),
      projectId: z.string().min(1).max(64).optional(),
      sessionId: z.string().min(1).max(64).optional(),
      accountAlias: z.string().min(1).max(80).optional(),
      taskId: z.string().min(1).max(80).optional(),
      platform: PLATFORM_ENUM.optional(),
      toolId: z.string().min(1).max(48).optional(),
      planAction: PLAN_ACTION_ENUM.optional(),
      channel: z.string().min(1).max(48).optional(),
      modelId: z.string().min(1).max(80).optional(),
      promptText: z.string().max(8000).optional(),
      params: z.record(z.string(), z.unknown()).optional(),
      selectedFilePaths: z.array(z.string().min(1).max(512)).max(24).optional(),
      selectedFileIds: z.array(z.string().min(1).max(80)).max(24).optional(),
      sharedWithAgent: z.boolean().optional(),
      requestKey: z.string().min(1).max(96).optional(),
      quoteOnly: z.boolean().optional(),
      initialDispatchStatus: z.enum(["queued", "running"]).optional(),
      grantId: z.string().min(1).max(80).optional(),
      budgetUnitKey: z.string().min(1).max(64).optional(),
      budgetUnitLabel: z.string().min(1).max(32).optional(),
      budgetScale: z.number().int().min(1).max(10000).optional(),
      requiredMinor: z.number().min(0).max(1_000_000_000).optional(),
      platformVerifiedAvailableMinor: z.number().min(0).nullable().optional(),
      platformSampledAt: z.string().min(1).max(64).nullable().optional(),
      ttlMs: z.number().int().min(50).max(3_600_000).optional(),
      receiptNonce: z.string().min(1).max(128).optional(),
      expectedDraftVersion: z.number().int().min(1).optional(),
      expectedAttemptSeq: z.number().int().min(1).optional(),
      externalRequestRef: z.string().min(1).max(128).optional(),
      resultText: z.string().max(24000).optional(),
      resultArtifactPath: z.string().min(1).max(512).optional(),
      resultSha256: z.string().min(16).max(128).optional(),
      settledMinor: z.number().min(0).max(1_000_000_000).optional(),
      hostModelCallsDelta: z.number().int().min(0).max(100).optional(),
      confirmedUnsubmitted: z.boolean().optional(),
      reason: z.string().max(240).optional(),
      resolution: z.enum(["confirmed_unsubmitted", "verified_completed"]).optional(),
      statusFilter: z
        .enum(["draft", "queued", "running", "reconciling", "succeeded", "failed"])
        .optional(),
      mediaFilter: z
        .enum(["image", "video", "audio", "document", "script", "other", "all"])
        .optional(),
      limit: z.number().int().min(1).max(100).optional(),
      fileName: z.string().min(1).max(160).optional(),
      observation: z.enum(["login", "paid_key", "account_changed", "exhausted", "unknown", "drive", "upgrade", "unavailable", "member"]).optional(),
      contentBase64: z.string().min(1).max(12_000_000).optional(),
      jobId: z.string().min(1).max(64).optional(),
    })
    .strict();

  registerAppTool(
    server,
    "hub_app_scoped_task",
    {
      title: "面板统一任务绑定与来源选择器",
      description:
        "仅限右侧栏界面调用：持久化跨页/重开恢复的任务与草稿版本、浏览获准目录素材、暂存本人拖放/粘贴文件，以及核验绑定回执与中断对账。",
      inputSchema: SCOPED_TASK_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      service.markPanelConnected(args.sessionId);
      const outcome = await service.handleScopedTask(args, host, "panel");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatScopedTaskOutcomeAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          snapshot: outcome.snapshot,
        } as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    "hub_scoped_task",
    {
      title: "统一任务归属、预算预留与回执绑定（Agent 与右栏共享）",
      description:
        "AI Studio 仅支持本地草稿和只读检查。browser_check 需 requestKey 与已有 grantId，仅允许一次内置页面只读检查。browser_report 只传 taskId、receiptNonce、observation，禁止上传、生成或回传网页原文。与右侧栏共享同一持久化任务账本：支持零消费预估（quoteOnly）、按项目与账号隔离的任务派发与共享预算预留、单次有效回执绑定核验（拒绝错号、过期、重复与迟到覆盖）、停止与断线对账恢复。",
      inputSchema: SCOPED_TASK_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PANEL_RESOURCE_URI,
          visibility: ["model", "app"],
        },
      },
    },
    async (args, ctx): Promise<CallToolResult> => {
      const host = extractHostDiagnostics(server, ctx);
      const outcome = await service.handleScopedTask(args, host, "agent");
      return {
        isError: outcome.isError,
        content: [{ type: "text", text: formatScopedTaskOutcomeAsText(outcome.result) }],
        structuredContent: {
          ...outcome.result,
          result: outcome.result,
          ...(args.action === "browser_report" || args.action === "browser_check"
            ? {} : { snapshot: redactSnapshotForModel(outcome.snapshot) }),
        } as unknown as Record<string, unknown>,
      };
    },
  );

  return server;
}
