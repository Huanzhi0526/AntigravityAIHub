import fs from "node:fs";
import path from "node:path";
import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  detectSensitivePatterns,
  type ColabUsageSample,
  type HubErrorPayload,
  type PlatformStatusSummary,
} from "../../shared/index.js";

// V09 (#29): Max real observed CU usage history points persisted per scope
export const MAX_COLAB_USAGE_HISTORY_POINTS = 48;

export interface ColabCacheEntry {
  summary: PlatformStatusSummary;
  cachedAtMs: number;
  sampledAt: string;
  // V09 (#29): Bounded real read-only usage samples (only appended on verified non-error reads)
  usageHistory?: ColabUsageSample[];
}

interface PersistedCacheFile {
  schemaVersion: 1;
  entries: Record<string, ColabCacheEntry>;
}

const DEFAULT_SCOPE_KEY = "__unscoped__";

function cloneSummary(summary: PlatformStatusSummary): PlatformStatusSummary {
  return structuredClone(summary);
}

function isValidUsageSample(candidate: unknown): candidate is ColabUsageSample {
  if (!candidate || typeof candidate !== "object") {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.sampledAt === "string" &&
    obj.sampledAt.trim().length > 0 &&
    typeof obj.totalCu === "number" &&
    Number.isFinite(obj.totalCu) &&
    typeof obj.burnRateCuPerHour === "number" &&
    Number.isFinite(obj.burnRateCuPerHour) &&
    obj.burnRateCuPerHour >= 0 &&
    typeof obj.activeRuntimeCount === "number" &&
    Number.isInteger(obj.activeRuntimeCount) &&
    obj.activeRuntimeCount >= 0
  );
}

function normalizeHistory(raw: unknown): ColabUsageSample[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const valid: ColabUsageSample[] = [];
  for (const item of raw) {
    if (isValidUsageSample(item)) {
      valid.push({
        sampledAt: item.sampledAt,
        totalCu: item.totalCu,
        burnRateCuPerHour: item.burnRateCuPerHour,
        activeRuntimeCount: item.activeRuntimeCount,
      });
    }
  }
  return valid.slice(-MAX_COLAB_USAGE_HISTORY_POINTS);
}

function extractVerifiedSample(summary: PlatformStatusSummary): ColabUsageSample | null {
  if (!summary.sampledAt || summary.freshness !== "verified" || summary.error) {
    return null;
  }
  const totalMetric = summary.metrics.find((m) => m.key === "total_cu");
  const burnMetric = summary.metrics.find((m) => m.key === "burn_rate");
  const activeMetric = summary.metrics.find((m) => m.key === "active_runtimes");

  if (
    !totalMetric ||
    totalMetric.source !== "platform_verified" ||
    totalMetric.value === null ||
    !Number.isFinite(totalMetric.value) ||
    !burnMetric ||
    burnMetric.source !== "platform_verified" ||
    burnMetric.value === null ||
    !Number.isFinite(burnMetric.value) ||
    burnMetric.value < 0
  ) {
    return null;
  }

  const activeCount =
    activeMetric &&
    activeMetric.source === "platform_verified" &&
    activeMetric.value !== null &&
    Number.isInteger(activeMetric.value) &&
    activeMetric.value >= 0
      ? activeMetric.value
      : summary.runtimes?.length ?? 0;

  return {
    sampledAt: summary.sampledAt,
    totalCu: totalMetric.value,
    burnRateCuPerHour: burnMetric.value,
    activeRuntimeCount: activeCount,
  };
}

/**
 * Isolated read-only snapshot cache for Colab CLI queries.
 * Uses in-memory storage plus an optional standalone JSON file under `--data-dir`
 * (intentionally separate from SQLite schema migrations to avoid cross-ticket conflicts).
 */
export class ColabReadOnlyCacheStore {
  private readonly entries = new Map<string, ColabCacheEntry>();
  private readonly cacheFilePath?: string;

  constructor(cacheFilePath?: string) {
    this.cacheFilePath = cacheFilePath;
    if (this.cacheFilePath) {
      this.loadFromDisk(this.cacheFilePath);
    }
  }

  static scopeKeyFor(projectId: string | null): string {
    return projectId && projectId.trim().length > 0 ? projectId.trim() : DEFAULT_SCOPE_KEY;
  }

  get(projectId: string | null): ColabCacheEntry | null {
    const entry = this.entries.get(ColabReadOnlyCacheStore.scopeKeyFor(projectId));
    if (!entry) {
      return null;
    }
    const usageHistory = normalizeHistory(entry.usageHistory);
    return {
      summary: cloneSummary(entry.summary),
      cachedAtMs: entry.cachedAtMs,
      sampledAt: entry.sampledAt,
      usageHistory,
    };
  }

  getUsageHistory(projectId: string | null): ColabUsageSample[] {
    const entry = this.entries.get(ColabReadOnlyCacheStore.scopeKeyFor(projectId));
    return entry ? normalizeHistory(entry.usageHistory) : [];
  }

  set(
    projectId: string | null,
    summary: PlatformStatusSummary,
    cachedAtMs: number,
  ): ColabUsageSample[] {
    if (!summary.sampledAt) {
      return this.getUsageHistory(projectId);
    }
    const scopeKey = ColabReadOnlyCacheStore.scopeKeyFor(projectId);
    const existing = this.entries.get(scopeKey);
    const history = existing ? normalizeHistory(existing.usageHistory) : [];

    // V09 (#29): Append ONLY real verified non-error samples with a new sampledAt timestamp
    const sample = extractVerifiedSample(summary);
    if (sample) {
      const last = history[history.length - 1];
      if (!last || last.sampledAt !== sample.sampledAt) {
        history.push(sample);
      }
    }
    const boundedHistory = history.slice(-MAX_COLAB_USAGE_HISTORY_POINTS);

    const summaryToStore = cloneSummary(summary);
    summaryToStore.usageHistory = structuredClone(boundedHistory);
    summaryToStore.hasEnoughHistoryForChart = boundedHistory.length >= 2;

    const entry: ColabCacheEntry = {
      summary: summaryToStore,
      cachedAtMs,
      sampledAt: summary.sampledAt,
      usageHistory: structuredClone(boundedHistory),
    };
    this.entries.set(scopeKey, entry);
    if (this.cacheFilePath) {
      this.saveToDisk(this.cacheFilePath);
    }
    return structuredClone(boundedHistory);
  }

  /**
   * Produces a stale-marked degradation summary that preserves the previous verified
   * readings, runtime list, usage history, and original `sampledAt` timestamp while
   * surfacing the refresh error.
   */
  toStaleSummary(
    cached: ColabCacheEntry,
    refreshError: HubErrorPayload,
  ): PlatformStatusSummary {
    const stale = cloneSummary(cached.summary);
    const originalSampledAt = cached.sampledAt;
    const history = normalizeHistory(cached.usageHistory ?? cached.summary.usageHistory);

    stale.connectionStatus = "degraded";
    stale.connectionStatusLabel = CONNECTION_STATUS_LABELS.degraded;
    stale.capabilityLevel = "readonly";
    stale.capabilityLevelLabel = CAPABILITY_LEVEL_LABELS.readonly;
    stale.sampledAt = originalSampledAt;
    stale.freshness = "stale";
    // V09 (#29): Explicit stale usage state & preserved history (never appends fake points)
    stale.colabUsageState = "stale";
    stale.usageHistory = history;
    stale.hasEnoughHistoryForChart = history.length >= 2;
    stale.staleReason = `最近一次刷新失败（${refreshError.message}），已保留上次核实读数与原采样时间（${originalSampledAt}），并标记为陈旧数据。`;
    stale.dataSourceLabel = `${
      cached.summary.dependency?.version
        ? `本机 Colab CLI v${cached.summary.dependency.version}`
        : "本机 Colab CLI"
    }（陈旧缓存 · 保留原采样读数）`;
    stale.metrics = stale.metrics.map((metric) => ({
      ...metric,
      freshness: "stale",
    }));
    if (stale.runtimes) {
      stale.runtimeListStatus = "stale";
    }
    stale.error = refreshError;
    stale.nextStep = refreshError.nextAction;

    const staleWarning = `本次刷新失败，以下数据为陈旧缓存（原采样时间：${originalSampledAt}），请勿将其当作最新实时余额。`;
    if (!stale.missingPreconditions.includes(staleWarning)) {
      stale.missingPreconditions = [staleWarning, ...stale.missingPreconditions];
    }

    return stale;
  }

  private loadFromDisk(filePath: string): void {
    try {
      if (!fs.existsSync(filePath)) {
        return;
      }
      const raw = fs.readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<PersistedCacheFile>;
      if (parsed.schemaVersion !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
        return;
      }
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (
          entry &&
          typeof entry === "object" &&
          entry.summary &&
          typeof entry.cachedAtMs === "number" &&
          typeof entry.sampledAt === "string"
        ) {
          this.entries.set(key, {
            ...entry,
            usageHistory: normalizeHistory(entry.usageHistory ?? entry.summary.usageHistory),
          });
        }
      }
    } catch {
      // Ignore corrupt or inaccessible cache files; adapter remains functional
    }
  }

  private saveToDisk(filePath: string): void {
    try {
      const payload: PersistedCacheFile = {
        schemaVersion: 1,
        entries: Object.fromEntries(this.entries.entries()),
      };
      const serialized = JSON.stringify(payload, null, 2);
      // Refuse to write if any sensitive pattern somehow crept in
      if (detectSensitivePatterns(serialized).length > 0) {
        return;
      }
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, serialized, "utf-8");
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Best-effort cache persistence; never fail read-only status queries
    }
  }
}
