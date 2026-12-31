import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  BUDGET_BOTTLENECK_LABELS,
  HUB_ERROR_CODES,
  sanitizeDisplayText,
  type BudgetBottleneckSource,
  type HubErrorCode,
  type PlatformId,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import {
  computeUnitBudgetAvailability,
  formatMinorUnits,
  formatShortfallHintDisplay,
} from "./budget-math.js";
import type { PolicyEngine } from "./engine.js";
import { computeBudgetCycleKey } from "./security.js";
import { PLATFORM_LABELS } from "./types.js";

const initializedDirectBudgetDbs = new WeakSet<HubDatabase>();

/**
 * Idempotent auxiliary schema for atomic budget reservations made by dedicated
 * direct-execution paths (e.g. `hub_flow_video_t2v`, `hub_flow_video_multi`,
 * and R18 cloud edit/extend steps). Deliberately outside `src/storage/migrations.ts`
 * so SQLite Schema remains strictly at v5.
 */
export function ensureDirectBudgetSchema(dbOrConn: HubDatabase | DatabaseSync): void {
  if ("getConnection" in dbOrConn && typeof dbOrConn.getConnection === "function") {
    if (initializedDirectBudgetDbs.has(dbOrConn)) {
      return;
    }
    dbOrConn.getConnection().exec(DIRECT_BUDGET_SCHEMA_SQL);
    initializedDirectBudgetDbs.add(dbOrConn);
    return;
  }
  (dbOrConn as DatabaseSync).exec(DIRECT_BUDGET_SCHEMA_SQL);
}

const DIRECT_BUDGET_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS direct_budget_reservations (
    reservation_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
    account_alias TEXT NOT NULL,
    platform TEXT NOT NULL,
    action_source TEXT NOT NULL,
    request_key TEXT NOT NULL,
    cycle_type TEXT NOT NULL,
    cycle_key TEXT NOT NULL,
    units_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'pending_reconcile')),
    settlement_note TEXT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_direct_budget_res_project_status
    ON direct_budget_reservations (project_id, status, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_direct_budget_res_acct_status
    ON direct_budget_reservations (account_alias, status, updated_at DESC);
`;

export interface DirectBudgetUnitRequest {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  requiredMinor: number;
  platformVerifiedAvailableMinor?: number | null;
  platformSampledAt?: string | null;
}

export type DirectBudgetReserveOutcome =
  | {
      ok: true;
      reservationId: string;
      accountAlias: string;
      cycleKey: string;
      effectiveAllocatableByUnit: Record<string, number>;
    }
  | {
      ok: false;
      code: HubErrorCode;
      message: string;
      nextAction: string;
    };

export interface DirectBudgetReserveParams {
  projectId: string;
  actionSource: string;
  requestKey: string;
  units: readonly DirectBudgetUnitRequest[];
  now?: Date;
}

interface StoredDirectBudgetReservationRow {
  reservation_id: string;
  project_id: string;
  account_alias: string;
  platform: PlatformId;
  action_source: string;
  request_key: string;
  cycle_type: "daily" | "monthly";
  cycle_key: string;
  units_json: string;
  status: "reserved" | "settled" | "released" | "pending_reconcile";
}

interface StoredReservedUnit {
  platform: PlatformId;
  unitKey: string;
  unitLabel: string;
  scale: number;
  requiredMinor: number;
  settledMinor?: number;
}

export interface DirectBudgetCoordinatorOptions {
  db: HubDatabase;
  policyEngine: PolicyEngine;
  clock?: () => Date;
}

/**
 * Shared atomic budget coordinator for dedicated execution tools that run outside
 * `WorkerEngine`'s `jobs`/`step_attempts` pipeline. Uses the SAME SQLite tables
 * (`account_cycle_budgets` and `project_budget_usage`) and the SAME
 * `computeUnitBudgetAvailability` calculation as `PolicyEngine` and `WorkerEngine`.
 *
 * Guarantees:
 * - Evaluates account cycle limit, project limit, single-task limit, used, reserved
 *   (including cross-cycle unsettled reservations), platform-verified available, and safetyMargin.
 * - Reserves atomically inside `BEGIN IMMEDIATE;` (serializes in-process and cross-process races).
 * - Leaves zero DB writes when rejected (`BUDGET_BLOCKED` / `AUTH_REQUIRED`).
 * - Idempotently settles (`settled`), releases (`released`), or holds (`pending_reconcile`).
 */
export class DirectBudgetCoordinator {
  private readonly db: HubDatabase;
  private readonly policyEngine: PolicyEngine;
  private readonly clock: () => Date;

  constructor(options: DirectBudgetCoordinatorOptions) {
    this.db = options.db;
    this.policyEngine = options.policyEngine;
    this.clock = options.clock ?? (() => new Date());
    ensureDirectBudgetSchema(this.db);
  }

  /**
   * Read-only budget availability check (`quoteOnly` zero-spend preview).
   * Shares the exact same tier, cycle, safetyMargin, cross-day unsettled reservation,
   * and platform sample calculation as `reserveInTx`, with ZERO database writes.
   */
  checkAvailability(params: {
    projectId: string;
    units: readonly DirectBudgetUnitRequest[];
    now?: Date;
  }):
    | {
        ok: true;
        accountAlias: string;
        cycleKey: string;
        effectiveAllocatableByUnit: Record<string, number>;
      }
    | {
        ok: false;
        code: import("../shared/index.js").HubErrorCode;
        message: string;
        nextAction: string;
      } {
    const conn = this.db.getConnection();
    ensureDirectBudgetSchema(conn);
    return this.evaluateUnitsInConn(conn, params.projectId, params.units, params.now ?? this.clock());
  }

  private evaluateUnitsInConn(
    conn: DatabaseSync,
    projectId: string,
    units: readonly DirectBudgetUnitRequest[],
    now: Date,
  ):
    | {
        ok: true;
        policy: NonNullable<ReturnType<PolicyEngine["getStoredPolicyState"]>>;
        accountAlias: string;
        cycleKey: string;
        effectiveAllocatableByUnit: Record<string, number>;
      }
    | {
        ok: false;
        code: import("../shared/index.js").HubErrorCode;
        message: string;
        nextAction: string;
      } {
    if (!units || units.length === 0) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.INVALID_INPUT,
        message: "缺少待预留的预算单位明细，已阻止派发（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请检查请求参数后重试。",
      };
    }

    const policy = this.policyEngine.getStoredPolicyState(projectId, now);
    if (!policy || policy.policyVersion <= 0 || policy.revokedAt !== null) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "当前项目尚未批准有效策略或授权已被撤销，已阻止派发（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请先在右侧栏「预算」页确认有效的项目授权与预算策略。",
      };
    }
    if (!policy.accountAlias) {
      return {
        ok: false,
        code: HUB_ERROR_CODES.AUTH_REQUIRED,
        message: "当前项目尚未绑定账号别名，无法核算预算归属，已阻止派发（未锁定幂等键、上传=0、生成=0）。",
        nextAction: "请先在右侧栏「预算」页绑定并确认账号别名。",
      };
    }
    const boundAccountAlias = policy.accountAlias;

    const currentCycleKey = computeBudgetCycleKey(policy.timeZone, policy.cycleType, now);
    const effectiveAllocatableByUnit: Record<string, number> = {};

    for (const unit of units) {
      if (!Number.isFinite(unit.requiredMinor) || unit.requiredMinor < 0) {
        return {
          ok: false,
          code: HUB_ERROR_CODES.INVALID_INPUT,
          message: `${PLATFORM_LABELS[unit.platform]} · ${unit.unitLabel} 请求预留数值无效，已阻止派发（未锁定幂等键、上传=0、生成=0）。`,
          nextAction: "请核对请求的上限或数量参数。",
        };
      }
      const requiredMinor = Math.ceil(unit.requiredMinor);
      const tier = this.policyEngine.resolveUnitTier(policy, unit.platform, unit.unitKey);

      const acctRow = conn
        .prepare(
          `SELECT cycle_key, used_minor, reserved_minor
           FROM account_cycle_budgets
           WHERE account_alias = ? AND platform = ? AND unit_key = ?`,
        )
        .get(policy.accountAlias, unit.platform, unit.unitKey) as
        | { cycle_key: string; used_minor: number; reserved_minor: number }
        | undefined;

      const accountUsedMinor = acctRow
        ? acctRow.cycle_key === currentCycleKey
          ? Number(acctRow.used_minor)
          : 0
        : 0;
      const accountReservedMinor = acctRow ? Number(acctRow.reserved_minor) : 0;
      const crossDayUnsettledMinor =
        acctRow && acctRow.cycle_key !== currentCycleKey && accountReservedMinor > 0
          ? accountReservedMinor
          : 0;

      const projRow = conn
        .prepare(
          `SELECT used_minor, reserved_minor
           FROM project_budget_usage
           WHERE project_id = ? AND platform = ? AND unit_key = ?`,
        )
        .get(projectId, unit.platform, unit.unitKey) as
        | { used_minor: number; reserved_minor: number }
        | undefined;

      const projectUsedMinor = projRow ? Number(projRow.used_minor) : 0;
      const projectReservedMinor = projRow ? Number(projRow.reserved_minor) : 0;

      const platformVerifiedAvailableMinor =
        unit.platformVerifiedAvailableMinor !== undefined &&
        unit.platformVerifiedAvailableMinor !== null &&
        Number.isFinite(unit.platformVerifiedAvailableMinor)
          ? Math.max(0, Math.floor(unit.platformVerifiedAvailableMinor))
          : null;

      const platformUnreflectedSettledMinor =
        platformVerifiedAvailableMinor !== null && unit.platformSampledAt
          ? this.computeSettledAfterSampleInTx(conn, {
              accountAlias: policy.accountAlias,
              platform: unit.platform,
              unitKey: unit.unitKey,
              sampledAt: unit.platformSampledAt,
            })
          : 0;

      const avail = computeUnitBudgetAvailability({
        tier,
        accountUsedMinor,
        accountReservedMinor,
        projectUsedMinor,
        projectReservedMinor,
        platformVerifiedAvailableMinor,
        platformUnreflectedSettledMinor,
      });

      if (!avail.configured) {
        return {
          ok: false,
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          message: `${PLATFORM_LABELS[unit.platform]} · ${unit.unitLabel} 尚未设定预算上限，已阻止派发（未锁定幂等键、上传=0、生成=0）。`,
          nextAction: "请先在右侧栏「预算」页确认并设定该单位的预算上限。",
        };
      }

      if (requiredMinor > avail.effectiveAllocatableMinor) {
        let bottleneck: BudgetBottleneckSource = avail.effectiveBottleneck;
        if (
          tier.safetyMarginMinor > 0 &&
          requiredMinor <= avail.minApplicableRemainingMinor
        ) {
          bottleneck = "safety_margin";
        }
        const shortfallMinor = requiredMinor - avail.effectiveAllocatableMinor;
        const hintText = formatShortfallHintDisplay(shortfallMinor, unit.scale, unit.unitLabel);
        const crossDayNote =
          crossDayUnsettledMinor > 0
            ? `（含跨日未决预留 ${formatMinorUnits(crossDayUnsettledMinor, unit.scale, unit.unitLabel)}）`
            : "";

        return {
          ok: false,
          code: HUB_ERROR_CODES.BUDGET_BLOCKED,
          message: `${PLATFORM_LABELS[unit.platform]} · ${unit.unitLabel} 申请 ${formatMinorUnits(
            requiredMinor,
            unit.scale,
            unit.unitLabel,
          )}，超出当前有效可分配上限 ${formatMinorUnits(
            avail.effectiveAllocatableMinor,
            unit.scale,
            unit.unitLabel,
          )}（${hintText}，限制来源：${BUDGET_BOTTLENECK_LABELS[bottleneck]}${crossDayNote}；账号已用 ${formatMinorUnits(
            accountUsedMinor,
            unit.scale,
            unit.unitLabel,
          )}/预留 ${formatMinorUnits(
            accountReservedMinor,
            unit.scale,
            unit.unitLabel,
          )}，项目已用 ${formatMinorUnits(
            projectUsedMinor,
            unit.scale,
            unit.unitLabel,
          )}/预留 ${formatMinorUnits(
            projectReservedMinor,
            unit.scale,
            unit.unitLabel,
          )}），已阻止派发（未锁定幂等键、上传=0、生成=0）。`,
          nextAction:
            "请缩小请求规模、等待在途预留结算核清，或由本人在右侧栏「预算」页调整相应上限后重试。",
        };
      }

      effectiveAllocatableByUnit[unit.unitKey] = avail.effectiveAllocatableMinor;
    }

    return {
      ok: true,
      policy,
      accountAlias: boundAccountAlias,
      cycleKey: currentCycleKey,
      effectiveAllocatableByUnit,
    };
  }

  /**
   * Reserves budget inside an already-open `BEGIN IMMEDIATE` transaction so callers
   * can atomically combine idempotency dedup check + budget reservation + lock acquisition.
   */
  reserveInTx(conn: DatabaseSync, params: DirectBudgetReserveParams): DirectBudgetReserveOutcome {
    ensureDirectBudgetSchema(conn);
    const now = params.now ?? this.clock();
    const nowIso = now.toISOString();

    const check = this.evaluateUnitsInConn(conn, params.projectId, params.units, now);
    if (!check.ok) {
      return check;
    }
    const { policy, accountAlias: reservedAccountAlias, cycleKey: currentCycleKey, effectiveAllocatableByUnit } = check;

    // 2. All units passed -> Persist reservation & increment BOTH shared counters atomically
    const reservationId = `dbres_${crypto.randomBytes(6).toString("hex")}`;
    const storedUnits: StoredReservedUnit[] = params.units.map((u) => ({
      platform: u.platform,
      unitKey: u.unitKey,
      unitLabel: u.unitLabel,
      scale: u.scale,
      requiredMinor: Math.ceil(u.requiredMinor),
    }));
    const primaryPlatform = storedUnits[0]!.platform;

    conn
      .prepare(
        `INSERT INTO direct_budget_reservations (
          reservation_id, project_id, account_alias, platform, action_source, request_key,
          cycle_type, cycle_key, units_json, status, settlement_note, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, ?, ?)`,
      )
      .run(
        reservationId,
        params.projectId,
        reservedAccountAlias,
        primaryPlatform,
        sanitizeDisplayText(params.actionSource, 64),
        sanitizeDisplayText(params.requestKey, 96),
        policy.cycleType,
        currentCycleKey,
        JSON.stringify(storedUnits),
        nowIso,
        nowIso,
      );

    for (const unit of storedUnits) {
      this.applyBudgetCounterDeltasInTx(conn, {
        accountAlias: reservedAccountAlias,
        projectId: params.projectId,
        platform: unit.platform,
        unitKey: unit.unitKey,
        scale: unit.scale,
        cycleType: policy.cycleType,
        currentCycleKey,
        reservedDeltaMinor: unit.requiredMinor,
        usedDeltaMinor: 0,
        nowIso,
      });
    }

    this.db.bumpStateVersionInTx();
    return {
      ok: true,
      reservationId,
      accountAlias: reservedAccountAlias,
      cycleKey: currentCycleKey,
      effectiveAllocatableByUnit,
    };
  }

  /**
   * Standalone atomic reservation wrapped in `BEGIN IMMEDIATE;`.
   */
  reserveOrReject(params: DirectBudgetReserveParams): DirectBudgetReserveOutcome {
    return this.db.runInTransaction((conn) => this.reserveInTx(conn, params));
  }

  /**
   * Idempotently settles a `reserved` or `pending_reconcile` budget entry inside an
   * existing transaction using verified actuals (falling back conservatively to the
   * reserved amount if actual is missing/invalid).
   */
  settleReservationInTx(
    conn: DatabaseSync,
    reservationId: string,
    actualByUnit: Record<string, number>,
    note?: string,
  ): boolean {
    const trimmedId = reservationId.trim();
    if (!trimmedId) return false;
    ensureDirectBudgetSchema(conn);
    const now = this.clock();
    const nowIso = now.toISOString();

    const row = conn
      .prepare(
        `SELECT reservation_id, project_id, account_alias, platform, action_source,
                request_key, cycle_type, cycle_key, units_json, status
         FROM direct_budget_reservations
         WHERE reservation_id = ?`,
      )
      .get(trimmedId) as StoredDirectBudgetReservationRow | undefined;

    if (!row || (row.status !== "reserved" && row.status !== "pending_reconcile")) {
      return false;
    }

    const units = this.parseStoredUnits(row.units_json);
    const policy = this.policyEngine.getStoredPolicyState(row.project_id, now);
    const currentCycleKey = policy
      ? computeBudgetCycleKey(policy.timeZone, policy.cycleType, now)
      : row.cycle_key;

    const settledUnits: StoredReservedUnit[] = [];
    for (const unit of units) {
      const rawActual = actualByUnit[unit.unitKey];
      const actualMinor =
        typeof rawActual === "number" && Number.isFinite(rawActual) && rawActual >= 0
          ? Math.ceil(rawActual)
          : unit.requiredMinor;
      settledUnits.push({ ...unit, settledMinor: actualMinor });
      this.applyBudgetCounterDeltasInTx(conn, {
        accountAlias: row.account_alias,
        projectId: row.project_id,
        platform: unit.platform,
        unitKey: unit.unitKey,
        scale: unit.scale,
        cycleType: policy?.cycleType ?? row.cycle_type,
        currentCycleKey,
        reservedDeltaMinor: -unit.requiredMinor,
        usedDeltaMinor: actualMinor,
        nowIso,
      });
    }

    conn
      .prepare(
        `UPDATE direct_budget_reservations
         SET status = 'settled', units_json = ?, settlement_note = ?, updated_at = ?
         WHERE reservation_id = ?`,
      )
      .run(
        JSON.stringify(settledUnits),
        note ? sanitizeDisplayText(note, 240) : "settled",
        nowIso,
        trimmedId,
      );

    this.db.bumpStateVersionInTx();
    return true;
  }

  /**
   * Idempotently settles a reserved or pending_reconcile budget entry using verified actuals
   * (falling back conservatively to the reserved amount if actual is missing/invalid).
   */
  settleReservation(
    reservationId: string,
    actualByUnit: Record<string, number>,
    note?: string,
  ): void {
    const trimmedId = reservationId.trim();
    if (!trimmedId) return;
    this.db.runInTransaction((conn) => {
      this.settleReservationInTx(conn, trimmedId, actualByUnit, note);
    });
  }

  /**
   * Idempotently releases a `reserved` or `pending_reconcile` entry inside an existing
   * transaction when definitively confirmed unsubmitted / rejected before external charge.
   */
  releaseReservationInTx(conn: DatabaseSync, reservationId: string, note?: string): boolean {
    const trimmedId = reservationId.trim();
    if (!trimmedId) return false;
    ensureDirectBudgetSchema(conn);
    const now = this.clock();
    const nowIso = now.toISOString();

    const row = conn
      .prepare(
        `SELECT reservation_id, project_id, account_alias, platform, action_source,
                request_key, cycle_type, cycle_key, units_json, status
         FROM direct_budget_reservations
         WHERE reservation_id = ?`,
      )
      .get(trimmedId) as StoredDirectBudgetReservationRow | undefined;

    if (!row || (row.status !== "reserved" && row.status !== "pending_reconcile")) {
      return false;
    }

    const units = this.parseStoredUnits(row.units_json);
    const policy = this.policyEngine.getStoredPolicyState(row.project_id, now);
    const currentCycleKey = policy
      ? computeBudgetCycleKey(policy.timeZone, policy.cycleType, now)
      : row.cycle_key;

    for (const unit of units) {
      this.applyBudgetCounterDeltasInTx(conn, {
        accountAlias: row.account_alias,
        projectId: row.project_id,
        platform: unit.platform,
        unitKey: unit.unitKey,
        scale: unit.scale,
        cycleType: policy?.cycleType ?? row.cycle_type,
        currentCycleKey,
        reservedDeltaMinor: -unit.requiredMinor,
        usedDeltaMinor: 0,
        nowIso,
      });
    }

    conn
      .prepare(
        `UPDATE direct_budget_reservations
         SET status = 'released', settlement_note = ?, updated_at = ?
         WHERE reservation_id = ?`,
      )
      .run(note ? sanitizeDisplayText(note, 240) : "released_unsubmitted", nowIso, trimmedId);

    this.db.bumpStateVersionInTx();
    return true;
  }

  /**
   * Idempotently releases a reservation when the request was definitively rejected
   * or confirmed unsubmitted (zero external charge).
   */
  releaseReservation(reservationId: string, note?: string): void {
    const trimmedId = reservationId.trim();
    if (!trimmedId) return;
    this.db.runInTransaction((conn) => {
      this.releaseReservationInTx(conn, trimmedId, note);
    });
  }

  /**
   * Finds the latest unsettled (`pending_reconcile` or `reserved`) reservation ID
   * matching a stable `(projectId, requestKey)` or `(projectId, requestKey:att_*)` correlation key.
   */
  findUnsettledReservationIdInTx(
    conn: DatabaseSync,
    params: { projectId: string; requestKeyPrefix: string },
  ): string | null {
    ensureDirectBudgetSchema(conn);
    const exactKey = sanitizeDisplayText(params.requestKeyPrefix, 96);
    const rows = conn
      .prepare(
        `SELECT reservation_id, request_key
         FROM direct_budget_reservations
         WHERE project_id = ?
           AND status IN ('pending_reconcile', 'reserved')
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(params.projectId) as Array<{ reservation_id: string; request_key: string }>;
    const hit = rows.find(
      (r) => r.request_key === exactKey || r.request_key.startsWith(`${exactKey}:att_`),
    );
    return hit ? hit.reservation_id : null;
  }

  /**
   * Marks a reservation as `pending_reconcile` WITHOUT releasing `reserved_minor`.
   * Used for timeouts, disconnects, `outcome_unknown`, and `pending_settlement` receipts
   * so subsequent calls cannot overspend unconfirmed budget.
   */
  markPendingReconcile(reservationId: string, note?: string): void {
    const trimmedId = reservationId.trim();
    if (!trimmedId) return;
    const nowIso = this.clock().toISOString();

    this.db.runInTransaction((conn) => {
      ensureDirectBudgetSchema(conn);
      const res = conn
        .prepare(
          `UPDATE direct_budget_reservations
           SET status = 'pending_reconcile', settlement_note = ?, updated_at = ?
           WHERE reservation_id = ? AND status = 'reserved'`,
        )
        .run(note ? sanitizeDisplayText(note, 240) : "pending_reconcile", nowIso, trimmedId);
      if (Number(res.changes ?? 0) > 0) {
        this.db.bumpStateVersionInTx();
      }
    });
  }

  private computeSettledAfterSampleInTx(
    conn: DatabaseSync,
    params: {
      accountAlias: string;
      platform: PlatformId;
      unitKey: string;
      sampledAt: string;
    },
  ): number {
    const trimmedSample = params.sampledAt.trim();
    if (!trimmedSample) return 0;
    let total = 0;

    const settledDirectRows = conn
      .prepare(
        `SELECT units_json
         FROM direct_budget_reservations
         WHERE account_alias = ?
           AND status = 'settled'
           AND updated_at > ?`,
      )
      .all(params.accountAlias, trimmedSample) as Array<{ units_json: string }>;

    for (const row of settledDirectRows) {
      for (const u of this.parseStoredUnits(row.units_json)) {
        if (u.platform === params.platform && u.unitKey === params.unitKey) {
          const settled =
            typeof u.settledMinor === "number" && Number.isFinite(u.settledMinor) && u.settledMinor >= 0
              ? u.settledMinor
              : u.requiredMinor;
          total += Math.max(0, settled);
        }
      }
    }

    try {
      const ledgerTable = conn
        .prepare(
          "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'budget_ledger_entries' LIMIT 1",
        )
        .get() as { found: number } | undefined;
      if (ledgerTable) {
        const ledgerSum = conn
          .prepare(
            `SELECT COALESCE(SUM(used_delta_minor), 0) AS settled_sum
             FROM budget_ledger_entries
             WHERE account_alias = ?
               AND platform = ?
               AND unit_key = ?
               AND used_delta_minor > 0
               AND created_at > ?`,
          )
          .get(params.accountAlias, params.platform, params.unitKey, trimmedSample) as
          | { settled_sum: number }
          | undefined;
        if (ledgerSum) {
          total += Math.max(0, Number(ledgerSum.settled_sum));
        }
      }
    } catch {
      // Ignore optional worker ledger table lookup errors
    }

    return total;
  }

  private parseStoredUnits(raw: string): StoredReservedUnit[] {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as StoredReservedUnit[]) : [];
    } catch {
      return [];
    }
  }

  private applyBudgetCounterDeltasInTx(
    conn: DatabaseSync,
    params: {
      accountAlias: string;
      projectId: string;
      platform: PlatformId;
      unitKey: string;
      scale: number;
      cycleType: "daily" | "monthly";
      currentCycleKey: string;
      reservedDeltaMinor: number;
      usedDeltaMinor: number;
      nowIso: string;
    },
  ): void {
    // 1. Account-level shared cycle ledger (NEVER overwrites limit_minor!)
    const existingAcct = conn
      .prepare(
        `SELECT cycle_key, limit_minor, used_minor, reserved_minor
         FROM account_cycle_budgets
         WHERE account_alias = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.accountAlias, params.platform, params.unitKey) as
      | {
          cycle_key: string;
          limit_minor: number | null;
          used_minor: number;
          reserved_minor: number;
        }
      | undefined;

    const baseAcctUsed = existingAcct
      ? existingAcct.cycle_key === params.currentCycleKey
        ? Number(existingAcct.used_minor)
        : 0
      : 0;
    const baseAcctReserved = existingAcct ? Number(existingAcct.reserved_minor) : 0;

    const nextAcctUsed = Math.max(0, baseAcctUsed + params.usedDeltaMinor);
    const nextAcctReserved = Math.max(0, baseAcctReserved + params.reservedDeltaMinor);

    if (existingAcct) {
      conn
        .prepare(
          `UPDATE account_cycle_budgets
           SET cycle_key = ?, used_minor = ?, reserved_minor = ?, updated_at = ?
           WHERE account_alias = ? AND platform = ? AND unit_key = ?`,
        )
        .run(
          params.currentCycleKey,
          nextAcctUsed,
          nextAcctReserved,
          params.nowIso,
          params.accountAlias,
          params.platform,
          params.unitKey,
        );
    } else {
      conn
        .prepare(
          `INSERT INTO account_cycle_budgets (
            account_alias, platform, unit_key, scale, cycle_type, cycle_key, limit_minor,
            used_minor, reserved_minor, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          params.accountAlias,
          params.platform,
          params.unitKey,
          params.scale,
          params.cycleType,
          params.currentCycleKey,
          nextAcctUsed,
          nextAcctReserved,
          params.nowIso,
        );
    }

    // 2. Project-level usage ledger
    const existingProj = conn
      .prepare(
        `SELECT used_minor, reserved_minor
         FROM project_budget_usage
         WHERE project_id = ? AND platform = ? AND unit_key = ?`,
      )
      .get(params.projectId, params.platform, params.unitKey) as
      | { used_minor: number; reserved_minor: number }
      | undefined;

    const nextProjUsed = Math.max(
      0,
      (existingProj ? Number(existingProj.used_minor) : 0) + params.usedDeltaMinor,
    );
    const nextProjReserved = Math.max(
      0,
      (existingProj ? Number(existingProj.reserved_minor) : 0) + params.reservedDeltaMinor,
    );

    if (existingProj) {
      conn
        .prepare(
          `UPDATE project_budget_usage
           SET cycle_key = ?, used_minor = ?, reserved_minor = ?, updated_at = ?
           WHERE project_id = ? AND platform = ? AND unit_key = ?`,
        )
        .run(
          params.currentCycleKey,
          nextProjUsed,
          nextProjReserved,
          params.nowIso,
          params.projectId,
          params.platform,
          params.unitKey,
        );
    } else {
      conn
        .prepare(
          `INSERT INTO project_budget_usage (
            project_id, platform, unit_key, scale, cycle_key, used_minor, reserved_minor, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.projectId,
          params.platform,
          params.unitKey,
          params.scale,
          params.currentCycleKey,
          nextProjUsed,
          nextProjReserved,
          params.nowIso,
        );
    }
  }
}
