import type { PlatformMetric, PlatformStatusSummary } from "../../shared/index.js";
import type {
  FlowChallengeLockout,
  FlowRateLimitState,
  FlowReadOnlySnapshotCache,
} from "./types.js";

function cloneSummary(summary: PlatformStatusSummary): PlatformStatusSummary {
  return {
    ...summary,
    metrics: summary.metrics.map((m) => ({ ...m })),
    missingPreconditions: [...summary.missingPreconditions],
    ...(summary.dependency ? { dependency: { ...summary.dependency } } : {}),
    ...(summary.verificationBoundary
      ? {
          verificationBoundary: {
            cliVerifiedItems: [...summary.verificationBoundary.cliVerifiedItems],
            officialWebOnlyItems: [...summary.verificationBoundary.officialWebOnlyItems],
            note: summary.verificationBoundary.note,
          },
        }
      : {}),
    ...(summary.error ? { error: { ...summary.error } } : {}),
  };
}

export function markMetricsAsStale(metrics: readonly PlatformMetric[]): PlatformMetric[] {
  return metrics.map((metric) => {
    if (metric.source === "platform_verified" && metric.value !== null) {
      return {
        ...metric,
        freshness: "stale",
        note: metric.note
          ? `${metric.note}（当前为上次只读快照陈旧值）`
          : "当前为上次只读快照陈旧值。",
      };
    }
    return { ...metric };
  });
}

/**
 * 独立内存只读快照缓存（避免引入 SQLite migration v2，防止与并行分支迁移号冲突）。
 * 负责保留上次成功核验快照（用于限流/超时降级为 stale）、管理 429 退避窗口与风控验证停试锁定。
 */
export class InMemoryFlowReadOnlyCache implements FlowReadOnlySnapshotCache {
  private lastVerified: PlatformStatusSummary | null = null;
  private challengeLockout: FlowChallengeLockout | null = null;
  private rateLimitState: FlowRateLimitState | null = null;

  getLastVerified(): PlatformStatusSummary | null {
    return this.lastVerified ? cloneSummary(this.lastVerified) : null;
  }

  setLastVerified(summary: PlatformStatusSummary): void {
    this.lastVerified = cloneSummary(summary);
  }

  getChallengeLockout(): FlowChallengeLockout | null {
    if (!this.challengeLockout) {
      return null;
    }
    return {
      ...this.challengeLockout,
      error: { ...this.challengeLockout.error },
    };
  }

  setChallengeLockout(lockout: FlowChallengeLockout): void {
    this.challengeLockout = {
      ...lockout,
      error: { ...lockout.error },
    };
  }

  clearChallengeLockout(): void {
    this.challengeLockout = null;
  }

  getRateLimitState(nowMs: number): FlowRateLimitState | null {
    if (!this.rateLimitState) {
      return null;
    }
    if (nowMs >= this.rateLimitState.backoffUntilMs) {
      this.rateLimitState = null;
      return null;
    }
    return {
      ...this.rateLimitState,
      error: { ...this.rateLimitState.error },
    };
  }

  setRateLimitState(state: FlowRateLimitState): void {
    this.rateLimitState = {
      ...state,
      error: { ...state.error },
    };
  }

  clearRateLimitState(): void {
    this.rateLimitState = null;
  }

  clear(): void {
    this.lastVerified = null;
    this.challengeLockout = null;
    this.rateLimitState = null;
  }
}
