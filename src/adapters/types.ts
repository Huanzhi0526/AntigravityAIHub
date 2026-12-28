import type { PlatformId, PlatformStatusSummary } from "../shared/index.js";

export interface AdapterReadOnlyContext {
  projectId: string | null;
  refresh: boolean;
}

export interface PlatformAdapter {
  readonly id: PlatformId;
  readonly displayName: string;
  readonly officialUrl: string;
  getStatus(context: AdapterReadOnlyContext): Promise<PlatformStatusSummary>;
}
