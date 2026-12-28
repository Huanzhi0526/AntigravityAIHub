import { formatMinorUnits, UNIT_SCALES } from "../../policy/index.js";
import {
  COLAB_SHORT_JOB_PHASE_LABELS,
  sanitizeDisplayText,
  type ColabReleaseEvidenceView,
  type ColabReleasePendingAlertView,
  type ColabShortJobPhaseEventView,
  type ColabShortJobPhaseName,
  type ColabShortJobStepSummary,
} from "../../shared/index.js";
import type { HubDatabase } from "../../storage/index.js";
import { COLAB_OFFICIAL_URL } from "./adapter.js";
import type {
  KnownOwnedRuntimeLookup,
  KnownOwnedRuntimeQuery,
  KnownOwnedRuntimeRecord,
} from "./types.js";

export type ColabOwnedRuntimeStatus =
  | "creating"
  | "active"
  | "stopping"
  | "released_verified"
  | "release_pending"
  | "not_created";

export interface StoredColabOwnedRuntimeRow {
  runtime_id: string;
  session_name: string;
  endpoint: string | null;
  project_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  account_alias: string;
  hardware: string;
  phase: string;
  status: ColabOwnedRuntimeStatus;
  origin: "hub_owned";
  reserved_cu_minor: number;
  settled_cu_minor: number | null;
  exec_count: number;
  exec_completed_at: string | null;
  remote_output_manifest_json: string;
  release_evidence_json: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface StoredColabPhaseRow {
  id: number;
  runtime_id: string;
  job_id: string;
  step_id: string;
  attempt_id: string;
  phase: ColabShortJobPhaseName;
  status: "pending" | "running" | "completed" | "failed" | "warning";
  summary: string;
  created_at: string;
}

export interface ColabRemoteOutputRecord {
  remotePath: string;
  localFileName: string;
  relativePath: string;
  remoteArtifactRef: string;
  kind: "training_report" | "checkpoint" | "manifest";
  title: string;
  mimeType: string;
  expectedSizeBytes: number | null;
  expectedSha256: string | null;
  stagingFilePath?: string | null;
}

const PHASE_ORDER: readonly ColabShortJobPhaseName[] = [
  "prepare",
  "provision",
  "upload",
  "exec",
  "download",
  "release_verify",
];

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Idempotent schema bootstrap for Colab Hub-owned runtime ledger & short-job phases.
 * Deliberately uses CREATE TABLE IF NOT EXISTS outside `src/storage/migrations.ts`
 * to maintain zero migration version conflicts with parallel Wave 4 branches!
 */
export function ensureColabRuntimeLedgerSchema(db: HubDatabase): void {
  const conn = db.getConnection();
  conn.exec(`
    CREATE TABLE IF NOT EXISTS colab_owned_runtimes (
      runtime_id TEXT PRIMARY KEY,
      session_name TEXT NOT NULL UNIQUE,
      endpoint TEXT NULL,
      project_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      account_alias TEXT NOT NULL,
      hardware TEXT NOT NULL,
      phase TEXT NOT NULL,
      status TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'hub_owned',
      reserved_cu_minor INTEGER NOT NULL DEFAULT 0,
      settled_cu_minor INTEGER NULL,
      exec_count INTEGER NOT NULL DEFAULT 0,
      exec_completed_at TEXT NULL,
      remote_output_manifest_json TEXT NOT NULL DEFAULT '[]',
      release_evidence_json TEXT NULL,
      last_error TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_owned_runtimes_project
      ON colab_owned_runtimes (project_id, updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_colab_owned_runtimes_job_step
      ON colab_owned_runtimes (job_id, step_id, attempt_id);

    CREATE INDEX IF NOT EXISTS idx_colab_owned_runtimes_endpoint
      ON colab_owned_runtimes (endpoint);

    CREATE TABLE IF NOT EXISTS colab_short_job_phases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      runtime_id TEXT NOT NULL REFERENCES colab_owned_runtimes(runtime_id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_colab_short_job_phases_runtime
      ON colab_short_job_phases (runtime_id, id ASC);

    CREATE INDEX IF NOT EXISTS idx_colab_short_job_phases_job
      ON colab_short_job_phases (job_id, step_id, id ASC);
  `);
}

export class ColabRuntimeLedger {
  private readonly db: HubDatabase;

  constructor(db: HubDatabase) {
    this.db = db;
    ensureColabRuntimeLedgerSchema(db);
  }

  /**
   * Pre-persists a Hub-owned Colab runtime BEFORE issuing `colab new` so that even on
   * timeout, network drop, or crash, read-only status & recovery immediately identify
   * this session as `hub_owned` and never blindly create a second billable VM.
   */
  recordRuntimePreProvision(params: {
    runtimeId: string;
    sessionName: string;
    projectId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    accountAlias: string;
    hardware: string;
    reservedCuMinor: number;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT OR REPLACE INTO colab_owned_runtimes (
            runtime_id, session_name, endpoint, project_id, job_id, step_id, attempt_id,
            account_alias, hardware, phase, status, origin, reserved_cu_minor, settled_cu_minor,
            exec_count, exec_completed_at, remote_output_manifest_json, release_evidence_json,
            last_error, created_at, updated_at
          ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'provision', 'creating', 'hub_owned', ?, NULL, 0, NULL, '[]', NULL, NULL, ?, ?)`,
        )
        .run(
          params.runtimeId,
          params.sessionName,
          params.projectId,
          params.jobId,
          params.stepId,
          params.attemptId,
          sanitizeDisplayText(params.accountAlias, 80),
          sanitizeDisplayText(params.hardware, 32),
          Math.max(0, Math.round(params.reservedCuMinor)),
          params.nowIso,
          params.nowIso,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  bindRuntimeEndpoint(params: {
    runtimeId: string;
    endpoint: string | null;
    status?: ColabOwnedRuntimeStatus;
    phase?: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET endpoint = COALESCE(?, endpoint),
               status = COALESCE(?, status),
               phase = COALESCE(?, phase),
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          params.endpoint ? sanitizeDisplayText(params.endpoint, 96) : null,
          params.status ?? "active",
          params.phase ?? "provision",
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordPhaseEvent(params: {
    runtimeId: string;
    jobId: string;
    stepId: string;
    attemptId: string;
    phase: ColabShortJobPhaseName;
    status: "pending" | "running" | "completed" | "failed" | "warning";
    summary: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `INSERT INTO colab_short_job_phases (
            runtime_id, job_id, step_id, attempt_id, phase, status, summary, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.runtimeId,
          params.jobId,
          params.stepId,
          params.attemptId,
          params.phase,
          params.status,
          sanitizeDisplayText(params.summary, 240),
          params.nowIso,
        );
      conn
        .prepare(`UPDATE colab_owned_runtimes SET phase = ?, updated_at = ? WHERE runtime_id = ?`)
        .run(params.phase, params.nowIso, params.runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  incrementExecCount(runtimeId: string, nowIso: string): number {
    return this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET exec_count = exec_count + 1,
               phase = 'exec',
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(nowIso, runtimeId);
      const row = conn
        .prepare("SELECT exec_count FROM colab_owned_runtimes WHERE runtime_id = ?")
        .get(runtimeId) as { exec_count: number } | undefined;
      this.db.bumpStateVersionInTx();
      return Number(row?.exec_count ?? 1);
    });
  }

  recordExecCompleted(params: {
    runtimeId: string;
    outputs: ColabRemoteOutputRecord[];
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET exec_completed_at = ?,
               remote_output_manifest_json = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(params.nowIso, JSON.stringify(params.outputs), params.nowIso, params.runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  updateRemoteOutputs(runtimeId: string, outputs: ColabRemoteOutputRecord[], nowIso: string): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET remote_output_manifest_json = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(JSON.stringify(outputs), nowIso, runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  recordSettledCu(runtimeId: string, settledCuMinor: number, nowIso: string): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET settled_cu_minor = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(Math.max(0, Math.round(settledCuMinor)), nowIso, runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  recordReleaseVerified(params: {
    runtimeId: string;
    evidence: ColabReleaseEvidenceView;
    settledCuMinor?: number | null;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET status = 'released_verified',
               phase = 'release_verify',
               release_evidence_json = ?,
               settled_cu_minor = COALESCE(?, settled_cu_minor),
               last_error = NULL,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          JSON.stringify(params.evidence),
          params.settledCuMinor !== undefined && params.settledCuMinor !== null
            ? Math.max(0, Math.round(params.settledCuMinor))
            : null,
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordReleasePending(params: {
    runtimeId: string;
    evidence: ColabReleaseEvidenceView;
    errorMessage: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET status = 'release_pending',
               phase = 'release_verify',
               release_evidence_json = ?,
               last_error = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(
          JSON.stringify(params.evidence),
          sanitizeDisplayText(params.errorMessage, 240),
          params.nowIso,
          params.runtimeId,
        );
      this.db.bumpStateVersionInTx();
    });
  }

  recordNotCreated(params: {
    runtimeId: string;
    reason: string;
    nowIso: string;
  }): void {
    this.db.runInTransaction((conn) => {
      conn
        .prepare(
          `UPDATE colab_owned_runtimes
           SET status = 'not_created',
               phase = 'prepare',
               last_error = ?,
               updated_at = ?
           WHERE runtime_id = ?`,
        )
        .run(sanitizeDisplayText(params.reason, 240), params.nowIso, params.runtimeId);
      this.db.bumpStateVersionInTx();
    });
  }

  getByRuntimeId(runtimeId: string): StoredColabOwnedRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare("SELECT * FROM colab_owned_runtimes WHERE runtime_id = ?")
      .get(runtimeId) as StoredColabOwnedRuntimeRow | undefined;
    return row ?? null;
  }

  getByAttemptId(attemptId: string): StoredColabOwnedRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        "SELECT * FROM colab_owned_runtimes WHERE attempt_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(attemptId) as StoredColabOwnedRuntimeRow | undefined;
    return row ?? null;
  }

  getByJobAndStep(jobId: string, stepId: string): StoredColabOwnedRuntimeRow | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_owned_runtimes
         WHERE job_id = ? AND step_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(jobId, stepId) as StoredColabOwnedRuntimeRow | undefined;
    return row ?? null;
  }

  getBySessionOrEndpoint(query: {
    endpoint?: string;
    sessionName?: string;
  }): StoredColabOwnedRuntimeRow | null {
    const conn = this.db.getConnection();
    if (query.endpoint) {
      const byEp = conn
        .prepare(
          "SELECT * FROM colab_owned_runtimes WHERE endpoint = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(query.endpoint) as StoredColabOwnedRuntimeRow | undefined;
      if (byEp) {
        return byEp;
      }
    }
    if (query.sessionName && query.sessionName !== "?") {
      const bySess = conn
        .prepare(
          "SELECT * FROM colab_owned_runtimes WHERE session_name = ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(query.sessionName) as StoredColabOwnedRuntimeRow | undefined;
      if (bySess) {
        return bySess;
      }
    }
    return null;
  }

  isHubOwnedForJob(params: {
    runtimeId: string;
    projectId: string;
    jobId?: string;
    sessionName?: string;
  }): StoredColabOwnedRuntimeRow | null {
    const row = this.getByRuntimeId(params.runtimeId);
    if (!row) {
      return null;
    }
    if (row.origin !== "hub_owned" || row.project_id !== params.projectId) {
      return null;
    }
    if (params.jobId && row.job_id !== params.jobId) {
      return null;
    }
    if (params.sessionName && row.session_name !== params.sessionName) {
      return null;
    }
    return row;
  }

  getRemoteOutputs(row: StoredColabOwnedRuntimeRow): ColabRemoteOutputRecord[] {
    return safeJsonParse<ColabRemoteOutputRecord[]>(row.remote_output_manifest_json, []);
  }

  getReleaseEvidence(row: StoredColabOwnedRuntimeRow): ColabReleaseEvidenceView | null {
    return safeJsonParse<ColabReleaseEvidenceView | null>(row.release_evidence_json, null);
  }

  listPhaseEvents(runtimeId: string): ColabShortJobPhaseEventView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_short_job_phases
         WHERE runtime_id = ?
         ORDER BY id ASC`,
      )
      .all(runtimeId) as unknown as StoredColabPhaseRow[];

    // Keep latest status per phase in canonical 6-step order
    const latestByPhase = new Map<ColabShortJobPhaseName, StoredColabPhaseRow>();
    for (const row of rows) {
      latestByPhase.set(row.phase, row);
    }

    const views: ColabShortJobPhaseEventView[] = [];
    for (const phase of PHASE_ORDER) {
      const found = latestByPhase.get(phase);
      if (found) {
        views.push({
          phase,
          phaseLabel: COLAB_SHORT_JOB_PHASE_LABELS[phase],
          status: found.status,
          summary: found.summary,
          updatedAt: found.created_at,
        });
      } else {
        views.push({
          phase,
          phaseLabel: COLAB_SHORT_JOB_PHASE_LABELS[phase],
          status: "pending",
          summary: "尚未进入该阶段",
          updatedAt: "",
        });
      }
    }
    return views;
  }

  toStepSummary(row: StoredColabOwnedRuntimeRow): ColabShortJobStepSummary {
    const evidence = this.getReleaseEvidence(row);
    const phases = this.listPhaseEvents(row.runtime_id);
    return {
      runtimeId: row.runtime_id,
      sessionName: row.session_name,
      endpoint: row.endpoint,
      hardware: row.hardware,
      status: row.status,
      reservedCuDisplay: formatMinorUnits(
        Number(row.reserved_cu_minor),
        UNIT_SCALES.colabCu,
        "CU",
      ),
      settledCuDisplay:
        row.settled_cu_minor !== null
          ? formatMinorUnits(Number(row.settled_cu_minor), UNIT_SCALES.colabCu, "CU")
          : null,
      execCount: Number(row.exec_count),
      phases,
      releaseEvidence: evidence,
    };
  }

  getLatestForProject(projectId: string): ColabShortJobStepSummary | null {
    const row = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_owned_runtimes
         WHERE project_id = ?
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(projectId) as StoredColabOwnedRuntimeRow | undefined;
    return row ? this.toStepSummary(row) : null;
  }

  listReleasePendingForProject(projectId: string): ColabReleasePendingAlertView[] {
    const rows = this.db
      .getConnection()
      .prepare(
        `SELECT * FROM colab_owned_runtimes
         WHERE project_id = ? AND status = 'release_pending'
         ORDER BY updated_at DESC`,
      )
      .all(projectId) as unknown as StoredColabOwnedRuntimeRow[];

    return rows.map((row) => {
      const evidence = this.getReleaseEvidence(row);
      return {
        runtimeId: row.runtime_id,
        jobId: row.job_id,
        stepId: row.step_id,
        sessionName: row.session_name,
        endpoint: row.endpoint,
        hardware: row.hardware,
        message:
          evidence?.summary ??
          row.last_error ??
          `自建 Colab 实例 [${row.session_name}] 停机尚未经后端 sessions 证实，仍可能持续消耗 CU，请立即人工核对并终止！`,
        officialManageUrl: evidence?.officialManageUrl ?? COLAB_OFFICIAL_URL,
        manualVerifySteps:
          evidence?.manualVerifySteps && evidence.manualVerifySteps.length > 0
            ? evidence.manualVerifySteps
            : buildDefaultManualVerifySteps(row.session_name, row.endpoint),
        detectedAt: row.updated_at,
      };
    });
  }

  /**
   * Returns a `KnownOwnedRuntimeLookup` adapter injected into `ColabReadOnlyAdapter` so
   * Hub-created runtimes persisted in `colab_owned_runtimes` automatically classify as
   * `hub_owned` (`本任务自建`) for the owning project and `external_owned` for other projects.
   */
  asOwnedRuntimeLookup(): KnownOwnedRuntimeLookup {
    return {
      lookup: (query: KnownOwnedRuntimeQuery): KnownOwnedRuntimeRecord | null => {
        const matched = this.getBySessionOrEndpoint({
          endpoint: query.endpoint,
          sessionName: query.sessionName,
        });
        if (!matched) {
          return null;
        }
        const statusDesc =
          matched.status === "release_pending"
            ? "（待释放核实 RELEASE_PENDING — 请立即核对官方管理页）"
            : matched.status === "released_verified"
              ? "（原记录已释放核验，但后端仍出现请立即核查）"
              : "（受控短任务自建实例，允许受控回收）";
        return {
          endpoint: matched.endpoint ?? undefined,
          sessionName: matched.session_name,
          projectId: matched.project_id,
          jobId: matched.job_id,
          origin: "hub_owned",
          reason: `已匹配当前项目 Hub 自建运行时台账（任务 ${matched.job_id} / 步骤 ${matched.step_id} / 实例 ${matched.runtime_id}）${statusDesc}`,
        };
      },
    };
  }
}

export function buildDefaultManualVerifySteps(
  sessionName: string,
  endpoint: string | null,
): string[] {
  const idLabel = endpoint ? `[${sessionName}]（${endpoint}）` : `[${sessionName}]`;
  return [
    `打开 Colab 官方管理页（${COLAB_OFFICIAL_URL}）→ 点击右上角「资源 / 管理会话」，核对实例 ${idLabel} 是否仍在活动列表中。`,
    "在本机终端执行只读命令 `colab sessions` 与 `colab usage`，核实活动实例与消耗速率（CU/h）是否已归零。",
    "若该自建实例仍在运行，请在 Colab 官方管理页手动终止后，回到 AI Hub 点击「刷新状态」与「核对原任务」确认释放并消除告警。",
  ];
}
