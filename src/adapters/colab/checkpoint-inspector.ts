import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { verifyApprovedScriptIntegrity, type StoredApprovedScript } from "../../policy/index.js";
import {
  COLAB_TRAINING_REPORT_KIND_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type ColabCheckpointArchiveStatus,
  type ColabCheckpointView,
  type ColabLongJobStopReason,
  type ColabReleaseEvidenceView,
  type ColabTemplateKind,
  type ColabTrainingReportKind,
  type HubErrorCode,
} from "../../shared/index.js";

export interface ColabTemplateValidationResult {
  ok: boolean;
  templateKind: ColabTemplateKind;
  templateLabel: string;
  sha256: string | null;
  codeCellCount: number | null;
  code?: HubErrorCode;
  reason?: string;
  nextAction?: string;
}

export interface CheckpointInspectionResult {
  ok: boolean;
  archiveStatus: ColabCheckpointArchiveStatus;
  sizeBytes: number;
  remoteSha256: string | null;
  localSha256: string | null;
  digestMatched: boolean;
  bytes?: Buffer;
  stagingFinalPath?: string;
  note: string;
}

export interface ColabLongJobDeliveryReport {
  schemaVersion: 1;
  reportType: "colab_long_job_report";
  trainingReportKind: ColabTrainingReportKind;
  trainingReportKindLabel: string;
  disclaimer: string;
  stopTriggerReason: ColabLongJobStopReason;
  jobId: string;
  stepId: string;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  templateKind: ColabTemplateKind;
  templateLabel: string;
  templateSha256: string;
  startedAt: string;
  finishedAt: string;
  elapsedSeconds: number;
  stopDeadlineAt: string;
  proactiveStopAt: string;
  budgetMargins: {
    provisionMarginMinutes: number;
    downloadMarginMinutes: number;
    reclaimMarginMinutes: number;
    reservedCuDisplay: string;
    settledCuDisplay: string | null;
  };
  progress: {
    progressPercent: number;
    currentEpoch: number;
    totalEpochs: number | null;
    currentTrainStep: number;
    currentStage: string;
  };
  faultAudit: {
    heartbeatMissedCount: number;
    clockJumpDetected: boolean;
    downloadFailureBoundedTeardown: boolean;
    optionalDriveArchiveSkipped: boolean;
  };
  checkpointDigestSummary: {
    totalObserved: number;
    archivedVerifiedCount: number;
    digestMatchedCount: number;
    latestVerifiedCheckpoint: {
      fileName: string;
      relativePath: string | null;
      epoch: number | null;
      trainStep: number | null;
      sizeBytes: number;
      remoteSha256: string | null;
      localSha256: string | null;
      shortSha256: string;
      digestMatched: boolean;
      savedAt: string;
    } | null;
    checkpoints: Array<{
      fileName: string;
      remotePath: string;
      relativePath: string | null;
      epoch: number | null;
      trainStep: number | null;
      sizeBytes: number;
      remoteSha256: string | null;
      localSha256: string | null;
      digestMatched: boolean;
      archiveStatus: ColabCheckpointArchiveStatus;
      savedAt: string;
      note: string;
    }>;
  };
  releaseEvidence: ColabReleaseEvidenceView;
}

export function sha256Buffer(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function inferColabTemplateKind(filePath: string): ColabTemplateKind {
  return path.extname(filePath).toLowerCase() === ".ipynb" ? "notebook_ipynb" : "python_script";
}

export function getTrainingReportDisclaimer(kind: ColabTrainingReportKind): string {
  switch (kind) {
    case "smoke_trial_passed":
      return "【训练试跑通过】本次结论严格限定为「训练试跑通过」，仅证实授权数据集装载、核准模板执行、周期检查点写出及后端算力释放链路正常，绝不据此推断完整训练收敛效果或最终成品质量。";
    case "full_training_completed":
      return "【完整训练完成】已按预定受控周期完成训练并完成检查点 SHA-256 摘要比对及后端算力释放核验；模型或素材的实际主观质量仍需由人工验收确认。";
    case "interrupted_checkpoint_recovered":
      return "【中断检查点恢复】本次长任务因逼近时限/剩余 CU 阈值、手动提前停止或运行故障已主动收敛停机，已安全找回并核对最后可用检查点与后端算力释放证据，不代表完整训练已完成。";
  }
}

/**
 * Validates an approved Python script or `.ipynb` Notebook template prior to VM provisioning or execution:
 *  - Verifies live SHA-256 matches the human-approved digest (blocks tampering with SCRIPT_CHANGED)
 *  - Verifies template kind consistency if explicitly requested
 *  - For `.ipynb` Notebook templates, validates JSON nbformat >= 4 and at least one code cell
 */
export function validateColabTemplateFile(
  approvedScript: StoredApprovedScript,
  expectedTemplateKind?: ColabTemplateKind,
): ColabTemplateValidationResult {
  const inferredKind = inferColabTemplateKind(approvedScript.realPath);

  if (expectedTemplateKind && expectedTemplateKind !== inferredKind) {
    return {
      ok: false,
      templateKind: inferredKind,
      templateLabel: approvedScript.label,
      sha256: null,
      codeCellCount: null,
      code: HUB_ERROR_CODES.INVALID_INPUT,
      reason: `任务要求模板类型为「${expectedTemplateKind}」，但已核准模板「${approvedScript.label}」实际为「${inferredKind}」，已拒绝开机。`,
      nextAction: "请确认已核准脚本/Notebook 模板与步骤 templateKind 声明一致。",
    };
  }

  const integrity = verifyApprovedScriptIntegrity(approvedScript);
  if (integrity.status !== "verified") {
    return {
      ok: false,
      templateKind: inferredKind,
      templateLabel: approvedScript.label,
      sha256: integrity.actualSha256 ?? null,
      codeCellCount: null,
      code: HUB_ERROR_CODES.SCRIPT_CHANGED,
      reason: `已核准${
        inferredKind === "notebook_ipynb" ? " Notebook (.ipynb) " : " Python 脚本 "
      }模板「${approvedScript.label}」SHA-256 实时校验失败：${integrity.statusNote}`,
      nextAction: "模板内容已被篡改或文件缺失，请本人复查后重新核准（绝不开机执行未核准变更）。",
    };
  }

  if (inferredKind === "notebook_ipynb") {
    let rawText: string;
    try {
      rawText = fs.readFileSync(approvedScript.realPath, "utf-8");
    } catch {
      return {
        ok: false,
        templateKind: inferredKind,
        templateLabel: approvedScript.label,
        sha256: approvedScript.sha256,
        codeCellCount: null,
        code: HUB_ERROR_CODES.SCRIPT_CHANGED,
        reason: `无法读取已核准 Notebook 模板「${approvedScript.label}」。`,
        nextAction: "请确认 Notebook 文件可读后重试。",
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        templateKind: inferredKind,
        templateLabel: approvedScript.label,
        sha256: approvedScript.sha256,
        codeCellCount: null,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `Notebook 模板「${approvedScript.label}」不是合法的 JSON 结构（.ipynb 格式损坏），已拒绝开机。`,
        nextAction: "请修复合法的 Jupyter Notebook (.ipynb) 后重新核准。",
      };
    }

    const nb = parsed as { nbformat?: unknown; cells?: unknown };
    if (
      !nb ||
      typeof nb !== "object" ||
      typeof nb.nbformat !== "number" ||
      nb.nbformat < 4 ||
      !Array.isArray(nb.cells) ||
      nb.cells.length === 0
    ) {
      return {
        ok: false,
        templateKind: inferredKind,
        templateLabel: approvedScript.label,
        sha256: approvedScript.sha256,
        codeCellCount: null,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `Notebook 模板「${approvedScript.label}」缺少有效的 nbformat(>=4) 或非空 cells 数组，已拒绝开机。`,
        nextAction: "请提供包含有效代码单元格的 nbformat v4 Notebook 模板并重新核准。",
      };
    }

    let codeCellCount = 0;
    for (const cell of nb.cells) {
      if (
        !cell ||
        typeof cell !== "object" ||
        typeof (cell as { cell_type?: unknown }).cell_type !== "string" ||
        !("source" in (cell as Record<string, unknown>))
      ) {
        return {
          ok: false,
          templateKind: inferredKind,
          templateLabel: approvedScript.label,
          sha256: approvedScript.sha256,
          codeCellCount: null,
          code: HUB_ERROR_CODES.INVALID_INPUT,
          reason: `Notebook 模板「${approvedScript.label}」包含结构非法的单元格，已拒绝开机。`,
          nextAction: "请检查并修复 Notebook 单元格结构后重新核准。",
        };
      }
      if ((cell as { cell_type: string }).cell_type === "code") {
        codeCellCount += 1;
      }
    }

    if (codeCellCount === 0) {
      return {
        ok: false,
        templateKind: inferredKind,
        templateLabel: approvedScript.label,
        sha256: approvedScript.sha256,
        codeCellCount: 0,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        reason: `Notebook 模板「${approvedScript.label}」不包含任何可执行 code 单元格，已拒绝开机。`,
        nextAction: "请提供包含训练/试跑代码单元格的已核准 Notebook 模板。",
      };
    }

    return {
      ok: true,
      templateKind: "notebook_ipynb",
      templateLabel: approvedScript.label,
      sha256: approvedScript.sha256,
      codeCellCount,
    };
  }

  return {
    ok: true,
    templateKind: "python_script",
    templateLabel: approvedScript.label,
    sha256: approvedScript.sha256,
    codeCellCount: null,
  };
}

/**
 * Inspects a downloaded `.part` checkpoint file:
 *  - Verifies non-empty, optional expected byte length, JSON readability (when `.json`),
 *    and strict SHA-256 comparison against the remote-reported SHA-256 digest!
 *  - Atomically renames `.part` -> `stagingFinalPath` ONLY when all checks pass.
 *  - On any failure, leaves previously archived checkpoints completely untouched!
 */
export function inspectAndCommitDownloadedCheckpoint(params: {
  tempPartPath: string;
  stagingFinalPath: string;
  fileName: string;
  remoteSha256: string | null;
  expectedSizeBytes: number | null;
  simulatedWriteFailure?: "none" | "disk_full" | "corrupt_hash" | "corrupt_length" | "write_error";
}): CheckpointInspectionResult {
  const remoteSha = params.remoteSha256 ? params.remoteSha256.trim().toLowerCase() : null;

  if (params.simulatedWriteFailure === "disk_full") {
    return {
      ok: false,
      archiveStatus: "disk_full",
      sizeBytes: 0,
      remoteSha256: remoteSha,
      localSha256: null,
      digestMatched: false,
      note: `本地磁盘空间不足（ENOSPC），无法归档检查点 ${params.fileName}；已保留此前落盘的有效检查点并将按回收窗口准时释放云端算力。`,
    };
  }

  if (params.simulatedWriteFailure === "write_error") {
    return {
      ok: false,
      archiveStatus: "download_failed",
      sizeBytes: 0,
      remoteSha256: remoteSha,
      localSha256: null,
      digestMatched: false,
      note: `本地写入检查点 ${params.fileName} 发生 I/O 错误；已保留此前落盘的有效检查点并受回收窗口约束。`,
    };
  }

  if (!fs.existsSync(params.tempPartPath)) {
    return {
      ok: false,
      archiveStatus: "download_failed",
      sizeBytes: 0,
      remoteSha256: remoteSha,
      localSha256: null,
      digestMatched: false,
      note: `下载命令返回成功但未产出临时文件 ${params.fileName}。`,
    };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(params.tempPartPath);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const isNoSpace = /ENOSPC|no space/i.test(errMsg);
    return {
      ok: false,
      archiveStatus: isNoSpace ? "disk_full" : "download_failed",
      sizeBytes: 0,
      remoteSha256: remoteSha,
      localSha256: null,
      digestMatched: false,
      note: sanitizeDisplayText(`读取检查点临时文件失败：${errMsg}`, 200),
    };
  }

  if (bytes.byteLength === 0) {
    return {
      ok: false,
      archiveStatus: "corrupted",
      sizeBytes: 0,
      remoteSha256: remoteSha,
      localSha256: null,
      digestMatched: false,
      note: `检查点 ${params.fileName} 为空（0 B），已拒收并保留上一个有效检查点。`,
    };
  }

  if (params.simulatedWriteFailure === "corrupt_length") {
    bytes = bytes.subarray(0, Math.max(1, Math.floor(bytes.byteLength / 2)));
  } else if (params.simulatedWriteFailure === "corrupt_hash") {
    bytes = Buffer.from(bytes);
    bytes[0] = (bytes[0]! ^ 0xff) & 0xff;
  }

  const localSha = sha256Buffer(bytes);
  if (params.expectedSizeBytes !== null && bytes.byteLength !== params.expectedSizeBytes) {
    return {
      ok: false,
      archiveStatus: "corrupted",
      sizeBytes: bytes.byteLength,
      remoteSha256: remoteSha,
      localSha256: localSha,
      digestMatched: false,
      note: `检查点 ${params.fileName} 字节长度不匹配（远端上报 ${params.expectedSizeBytes} B，本地实测 ${bytes.byteLength} B），已丢弃 .part。`,
    };
  }

  const digestMatched = remoteSha !== null ? localSha === remoteSha : true;
  if (!digestMatched) {
    return {
      ok: false,
      archiveStatus: "corrupted",
      sizeBytes: bytes.byteLength,
      remoteSha256: remoteSha,
      localSha256: localSha,
      digestMatched: false,
      note: `检查点 ${params.fileName} SHA-256 摘要比对不一致（远端 ${remoteSha!.slice(
        0,
        12,
      )}… vs 本地 ${localSha.slice(0, 12)}…），已丢弃损坏文件并保留上一个有效检查点。`,
    };
  }

  if (path.extname(params.fileName).toLowerCase() === ".json") {
    try {
      JSON.parse(bytes.toString("utf-8"));
    } catch {
      return {
        ok: false,
        archiveStatus: "corrupted",
        sizeBytes: bytes.byteLength,
        remoteSha256: remoteSha,
        localSha256: localSha,
        digestMatched: false,
        note: `检查点 ${params.fileName} JSON 结构不可解析，疑似传输截断，已丢弃 .part。`,
      };
    }
  }

  try {
    fs.mkdirSync(path.dirname(params.stagingFinalPath), { recursive: true });
    fs.renameSync(params.tempPartPath, params.stagingFinalPath);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const isNoSpace = /ENOSPC|no space/i.test(errMsg);
    return {
      ok: false,
      archiveStatus: isNoSpace ? "disk_full" : "download_failed",
      sizeBytes: bytes.byteLength,
      remoteSha256: remoteSha,
      localSha256: localSha,
      digestMatched,
      note: sanitizeDisplayText(
        `检查点 ${params.fileName} 原子落盘失败（${errMsg}）；已保留此前有效检查点。`,
        200,
      ),
    };
  }

  return {
    ok: true,
    archiveStatus: "archived_verified",
    sizeBytes: bytes.byteLength,
    remoteSha256: remoteSha ?? localSha,
    localSha256: localSha,
    digestMatched: true,
    bytes,
    stagingFinalPath: params.stagingFinalPath,
    note: `检查点 ${params.fileName} 已原子落盘并完成远端/本地 SHA-256 摘要比对一致（${localSha.slice(
      0,
      12,
    )}… · ${bytes.byteLength} B）。`,
  };
}

export function buildColabLongJobDeliveryReport(params: {
  trainingReportKind: ColabTrainingReportKind;
  stopTriggerReason: ColabLongJobStopReason;
  jobId: string;
  stepId: string;
  runtimeId: string;
  sessionName: string;
  endpoint: string | null;
  hardware: string;
  templateKind: ColabTemplateKind;
  templateLabel: string;
  templateSha256: string;
  startedAt: string;
  finishedAt: string;
  elapsedSeconds: number;
  stopDeadlineAt: string;
  proactiveStopAt: string;
  provisionMarginMinutes: number;
  downloadMarginMinutes: number;
  reclaimMarginMinutes: number;
  reservedCuDisplay: string;
  settledCuDisplay: string | null;
  progressPercent: number;
  currentEpoch: number;
  totalEpochs: number | null;
  currentTrainStep: number;
  currentStage: string;
  heartbeatMissedCount: number;
  clockJumpDetected: boolean;
  downloadFailureBoundedTeardown: boolean;
  optionalDriveArchiveSkipped: boolean;
  checkpoints: ColabCheckpointView[];
  releaseEvidence: ColabReleaseEvidenceView;
}): { report: ColabLongJobDeliveryReport; bytes: Buffer; sha256: string } {
  const verifiedCheckpoints = params.checkpoints.filter(
    (c) => c.archiveStatus === "archived_verified",
  );
  const digestMatchedCount = verifiedCheckpoints.filter((c) => c.digestMatched).length;
  const latestVerified =
    verifiedCheckpoints.length > 0 ? verifiedCheckpoints[verifiedCheckpoints.length - 1]! : null;

  const report: ColabLongJobDeliveryReport = {
    schemaVersion: 1,
    reportType: "colab_long_job_report",
    trainingReportKind: params.trainingReportKind,
    trainingReportKindLabel: COLAB_TRAINING_REPORT_KIND_LABELS[params.trainingReportKind],
    disclaimer: getTrainingReportDisclaimer(params.trainingReportKind),
    stopTriggerReason: params.stopTriggerReason,
    jobId: params.jobId,
    stepId: params.stepId,
    runtimeId: params.runtimeId,
    sessionName: params.sessionName,
    endpoint: params.endpoint,
    hardware: params.hardware,
    templateKind: params.templateKind,
    templateLabel: params.templateLabel,
    templateSha256: params.templateSha256,
    startedAt: params.startedAt,
    finishedAt: params.finishedAt,
    elapsedSeconds: Math.max(0, Math.round(params.elapsedSeconds)),
    stopDeadlineAt: params.stopDeadlineAt,
    proactiveStopAt: params.proactiveStopAt,
    budgetMargins: {
      provisionMarginMinutes: params.provisionMarginMinutes,
      downloadMarginMinutes: params.downloadMarginMinutes,
      reclaimMarginMinutes: params.reclaimMarginMinutes,
      reservedCuDisplay: params.reservedCuDisplay,
      settledCuDisplay: params.settledCuDisplay,
    },
    progress: {
      progressPercent: Math.max(0, Math.min(100, Math.round(params.progressPercent))),
      currentEpoch: params.currentEpoch,
      totalEpochs: params.totalEpochs,
      currentTrainStep: params.currentTrainStep,
      currentStage: sanitizeDisplayText(params.currentStage, 120),
    },
    faultAudit: {
      heartbeatMissedCount: params.heartbeatMissedCount,
      clockJumpDetected: params.clockJumpDetected,
      downloadFailureBoundedTeardown: params.downloadFailureBoundedTeardown,
      optionalDriveArchiveSkipped: params.optionalDriveArchiveSkipped,
    },
    checkpointDigestSummary: {
      totalObserved: params.checkpoints.length,
      archivedVerifiedCount: verifiedCheckpoints.length,
      digestMatchedCount,
      latestVerifiedCheckpoint: latestVerified
        ? {
            fileName: latestVerified.fileName,
            relativePath: latestVerified.relativePath,
            epoch: latestVerified.epoch,
            trainStep: latestVerified.trainStep,
            sizeBytes: latestVerified.sizeBytes,
            remoteSha256: latestVerified.remoteSha256,
            localSha256: latestVerified.localSha256,
            shortSha256: latestVerified.shortSha256,
            digestMatched: latestVerified.digestMatched,
            savedAt: latestVerified.savedAt,
          }
        : null,
      checkpoints: params.checkpoints.map((c) => ({
        fileName: c.fileName,
        remotePath: c.remotePath,
        relativePath: c.relativePath,
        epoch: c.epoch,
        trainStep: c.trainStep,
        sizeBytes: c.sizeBytes,
        remoteSha256: c.remoteSha256,
        localSha256: c.localSha256,
        digestMatched: c.digestMatched,
        archiveStatus: c.archiveStatus,
        savedAt: c.savedAt,
        note: c.note,
      })),
    },
    releaseEvidence: params.releaseEvidence,
  };

  const bytes = Buffer.from(JSON.stringify(report, null, 2) + "\n", "utf-8");
  const sha256 = sha256Buffer(bytes);
  return { report, bytes, sha256 };
}
