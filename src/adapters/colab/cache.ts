import fs from "node:fs";
import path from "node:path";
import {
  CAPABILITY_LEVEL_LABELS,
  CONNECTION_STATUS_LABELS,
  detectSensitivePatterns,
  type HubErrorPayload,
  type PlatformStatusSummary,
} from "../../shared/index.js";

export interface ColabCacheEntry {
  summary: PlatformStatusSummary;
  cachedAtMs: number;
  sampledAt: string;
}

interface PersistedCacheFile {
  schemaVersion: 1;
  entries: Record<string, ColabCacheEntry>;
}

const DEFAULT_SCOPE_KEY = "__unscoped__";

function cloneSummary(summary: PlatformStatusSummary): PlatformStatusSummary {
  return structuredClone(summary);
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
    return {
      summary: cloneSummary(entry.summary),
      cachedAtMs: entry.cachedAtMs,
      sampledAt: entry.sampledAt,
    };
  }

  set(projectId: string | null, summary: PlatformStatusSummary, cachedAtMs: number): void {
    if (!summary.sampledAt) {
      return;
    }
    const entry: ColabCacheEntry = {
      summary: cloneSummary(summary),
      cachedAtMs,
      sampledAt: summary.sampledAt,
    };
    this.entries.set(ColabReadOnlyCacheStore.scopeKeyFor(projectId), entry);
    if (this.cacheFilePath) {
      this.saveToDisk(this.cacheFilePath);
    }
  }

  /**
   * Produces a stale-marked degradation summary that preserves the previous verified
   * readings, runtime list, and original `sampledAt` timestamp while surfacing the refresh error.
   */
  toStaleSummary(
    cached: ColabCacheEntry,
    refreshError: HubErrorPayload,
  ): PlatformStatusSummary {
    const stale = cloneSummary(cached.summary);
    const originalSampledAt = cached.sampledAt;

    stale.connectionStatus = "degraded";
    stale.connectionStatusLabel = CONNECTION_STATUS_LABELS.degraded;
    stale.capabilityLevel = "readonly";
    stale.capabilityLevelLabel = CAPABILITY_LEVEL_LABELS.readonly;
    stale.sampledAt = originalSampledAt;
    stale.freshness = "stale";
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
          this.entries.set(key, entry);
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
