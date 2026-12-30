import type { AdapterRegistry, AiStudioAdapter } from "../adapters/index.js";
import type { PolicyEngine } from "../policy/index.js";
import type {
  CleanupExecuteResult,
  CleanupPreviewResult,
  DiagnosticsExportResult,
  HostDiagnostics,
  RemoteResourceOwnershipRecord,
} from "../shared/index.js";
import type { HubDatabase } from "../storage/index.js";
import type { WorkerEngine } from "../worker/index.js";
import { executeProjectCleanup, previewProjectCleanup } from "./cleanup.js";
import { exportProjectDiagnostics } from "./exporter.js";
import {
  ensureDiagnosticsSchema,
  listRemoteResourceOwnership,
  markRemoteResourceReleased,
  registerRemoteResourceOwnership,
  type RegisterRemoteResourceInput,
} from "./schema.js";

export * from "./schema.js";
export * from "./exporter.js";
export * from "./cleanup.js";
export { exportSanitizedComponentDiagnostics } from "../lifecycle/component-maintenance.js";

export interface DiagnosticsServiceOptions {
  db: HubDatabase;
  adapters: AdapterRegistry;
  aiStudio: AiStudioAdapter;
  policyEngine: PolicyEngine;
  workerEngine: WorkerEngine;
  hubVersion: string;
  clock?: () => Date;
}

export class DiagnosticsService {
  private readonly db: HubDatabase;
  private readonly adapters: AdapterRegistry;
  private readonly aiStudio: AiStudioAdapter;
  private readonly policyEngine: PolicyEngine;
  private readonly workerEngine: WorkerEngine;
  private readonly hubVersion: string;
  private readonly clock: () => Date;

  constructor(options: DiagnosticsServiceOptions) {
    this.db = options.db;
    this.adapters = options.adapters;
    this.aiStudio = options.aiStudio;
    this.policyEngine = options.policyEngine;
    this.workerEngine = options.workerEngine;
    this.hubVersion = options.hubVersion;
    this.clock = options.clock ?? (() => new Date());
    ensureDiagnosticsSchema(this.db);
  }

  async exportDiagnostics(params: {
    projectId: string;
    host: HostDiagnostics;
    writeFile?: boolean;
    maxEvents?: number;
    maxJobs?: number;
  }): Promise<DiagnosticsExportResult> {
    return exportProjectDiagnostics({
      db: this.db,
      adapters: this.adapters,
      aiStudio: this.aiStudio,
      policyEngine: this.policyEngine,
      workerEngine: this.workerEngine,
      hubVersion: this.hubVersion,
      projectId: params.projectId,
      host: params.host,
      clock: this.clock,
      writeFile: params.writeFile,
      maxEvents: params.maxEvents,
      maxJobs: params.maxJobs,
    });
  }

  async previewCleanup(params: {
    projectId: string;
    includeClosedDrafts?: boolean;
    includeResolvedProposals?: boolean;
    includeUnreferencedPlans?: boolean;
  }): Promise<CleanupPreviewResult> {
    return previewProjectCleanup({
      db: this.db,
      adapters: this.adapters,
      aiStudio: this.aiStudio,
      policyEngine: this.policyEngine,
      projectId: params.projectId,
      clock: this.clock,
      includeClosedDrafts: params.includeClosedDrafts,
      includeResolvedProposals: params.includeResolvedProposals,
      includeUnreferencedPlans: params.includeUnreferencedPlans,
    });
  }

  async executeCleanup(params: {
    projectId: string;
    previewToken?: string;
    confirmCleanup?: boolean;
    reason?: string;
  }): Promise<CleanupExecuteResult> {
    return executeProjectCleanup({
      db: this.db,
      adapters: this.adapters,
      aiStudio: this.aiStudio,
      policyEngine: this.policyEngine,
      projectId: params.projectId,
      previewToken: params.previewToken,
      confirmCleanup: params.confirmCleanup,
      reason: params.reason,
      clock: this.clock,
    });
  }

  registerRemoteResource(input: RegisterRemoteResourceInput): RemoteResourceOwnershipRecord {
    return registerRemoteResourceOwnership(this.db, {
      ...input,
      nowIso: input.nowIso ?? this.clock().toISOString(),
    });
  }

  markRemoteResourceReleased(params: {
    projectId: string;
    resourceId: string;
    releaseState: "released_verified" | "handed_back_to_user";
    note?: string;
  }): RemoteResourceOwnershipRecord | null {
    return markRemoteResourceReleased(this.db, {
      ...params,
      nowIso: this.clock().toISOString(),
    });
  }

  listRemoteResources(
    projectId: string,
    options: { onlyUnreleased?: boolean } = {},
  ): RemoteResourceOwnershipRecord[] {
    return listRemoteResourceOwnership(this.db.getConnection(), projectId, options);
  }
}
