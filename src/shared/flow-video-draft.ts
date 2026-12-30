import type {
  FlowMultiAssetVideoMode,
  FlowMultiAssetVideoPreviewResult,
} from "./types.js";

/**
 * Browser-safe Flow multi-asset video draft fingerprinting & race-proof client tracker.
 * STRICT RULE (Issue #81 Stage 05): ZERO `node:*` imports — safe to bundle directly into `panel.html`.
 */

export interface FlowVideoDraftAssetKey {
  role: "initial_frame" | "end_frame" | "reference";
  filePath: string;
}

export interface FlowVideoDraftKeyInput {
  projectId?: string | null;
  accountAlias?: string | null;
  mode: FlowMultiAssetVideoMode;
  draftId: string;
  prompt: string;
  model: string;
  aspect: string;
  resolution: string;
  durationSeconds: number;
  count: number;
  authorizedInputDirs?: readonly string[];
  authorizedMaxCredits?: number | null;
  onlyPool?: string | null;
  assets: readonly FlowVideoDraftAssetKey[];
}

export interface FlowVideoPreviewRequestToken {
  requestSeq: number;
  draftRevision: number;
  fingerprint: string;
  mode: FlowMultiAssetVideoMode;
  draftId: string;
  projectId: string | null;
}

function normalizePathKey(raw: string): string {
  return raw.trim().replace(/\\/g, "/");
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Pure-JS deterministic 64-bit hex fingerprint (dual-seed FNV-1a) over every field that
 * affects a Flow multi-asset video preview/submit contract.
 */
export function computeFlowVideoDraftFingerprint(input: FlowVideoDraftKeyInput): string {
  const canonical = JSON.stringify({
    projectId: (input.projectId ?? "").trim(),
    accountAlias: (input.accountAlias ?? "").trim(),
    mode: input.mode,
    draftId: input.draftId.trim(),
    prompt: input.prompt.trim(),
    model: input.model.trim().toLowerCase(),
    aspect: input.aspect.trim(),
    resolution: input.resolution.trim().toLowerCase(),
    durationSeconds: Number.isFinite(input.durationSeconds) ? Math.round(input.durationSeconds) : 0,
    count: Number.isFinite(input.count) ? Math.round(input.count) : 1,
    authorizedInputDirs: (input.authorizedInputDirs ?? []).map(normalizePathKey).filter(Boolean),
    authorizedMaxCredits:
      input.authorizedMaxCredits === undefined || input.authorizedMaxCredits === null
        ? null
        : Number(input.authorizedMaxCredits),
    onlyPool: (input.onlyPool ?? "").trim() || null,
    // Ordered asset roles + paths (order matters for start/end frame & refs!)
    assets: input.assets
      .map((a) => ({ role: a.role, filePath: normalizePathKey(a.filePath) }))
      .filter((a) => a.filePath.length > 0),
  });
  return `fvd_${fnv1a32(canonical, 0x811c9dc5)}${fnv1a32(canonical, 0x050c5d1f)}`;
}

/**
 * Pure state machine guarding the Flow multi-asset video draft against:
 * - Out-of-order delayed preview responses (both success AND error)
 * - Edits made while a preview request is in flight
 * - Cross-project / cross-draft preview bleed via snapshot hydration
 */
export class FlowVideoDraftClientTracker {
  private draftRevision = 0;
  private latestRequestSeq = 0;
  private inFlightCount = 0;
  private activeFingerprint = "";
  private activeProjectId: string | null = null;
  private activeDraftId = "";
  private acceptedPreview: FlowMultiAssetVideoPreviewResult | null = null;
  private acceptedFingerprint: string | null = null;
  private dirty = false;
  staleResponsesIgnored = 0;

  getDraftRevision(): number {
    return this.draftRevision;
  }

  getLatestRequestSeq(): number {
    return this.latestRequestSeq;
  }

  getActiveFingerprint(): string {
    return this.activeFingerprint;
  }

  hasInFlightRequest(): boolean {
    return this.inFlightCount > 0;
  }

  isDirty(): boolean {
    return this.dirty;
  }

  getAcceptedPreview(): FlowMultiAssetVideoPreviewResult | null {
    return this.acceptedPreview;
  }

  syncContext(input: FlowVideoDraftKeyInput): string {
    const fp = computeFlowVideoDraftFingerprint(input);
    this.activeFingerprint = fp;
    this.activeProjectId = input.projectId ?? null;
    this.activeDraftId = input.draftId.trim();
    return fp;
  }

  /**
   * Call on ANY draft edit (mode, prompt, budget, assets, draftId, model, aspect, resolution, duration).
   * Always bumps `draftRevision` and marks dirty when a preview existed OR a request is in flight.
   */
  markEdited(nextInput: FlowVideoDraftKeyInput): { changed: boolean; dirty: boolean; draftRevision: number } {
    const nextFp = computeFlowVideoDraftFingerprint(nextInput);
    const changed = nextFp !== this.activeFingerprint;
    this.activeFingerprint = nextFp;
    this.activeProjectId = nextInput.projectId ?? null;
    this.activeDraftId = nextInput.draftId.trim();
    if (changed) {
      this.draftRevision += 1;
      if (this.acceptedPreview !== null || this.inFlightCount > 0 || this.acceptedFingerprint !== null) {
        this.dirty = true;
      }
    }
    return { changed, dirty: this.dirty, draftRevision: this.draftRevision };
  }

  resetForScopeChange(nextProjectId: string | null = null): void {
    this.draftRevision += 1;
    this.latestRequestSeq += 1;
    this.inFlightCount = 0;
    this.activeProjectId = nextProjectId;
    this.activeFingerprint = "";
    this.acceptedPreview = null;
    this.acceptedFingerprint = null;
    this.dirty = false;
  }

  beginPreviewRequest(input: FlowVideoDraftKeyInput): FlowVideoPreviewRequestToken {
    const fp = computeFlowVideoDraftFingerprint(input);
    if (fp !== this.activeFingerprint) {
      this.draftRevision += 1;
      this.activeFingerprint = fp;
    }
    this.activeProjectId = input.projectId ?? null;
    this.activeDraftId = input.draftId.trim();
    this.latestRequestSeq += 1;
    this.inFlightCount += 1;
    return {
      requestSeq: this.latestRequestSeq,
      draftRevision: this.draftRevision,
      fingerprint: fp,
      mode: input.mode,
      draftId: input.draftId.trim(),
      projectId: input.projectId ?? null,
    };
  }

  private isTokenCurrent(token: FlowVideoPreviewRequestToken): boolean {
    return (
      token.requestSeq === this.latestRequestSeq &&
      token.draftRevision === this.draftRevision &&
      token.fingerprint === this.activeFingerprint &&
      token.projectId === this.activeProjectId
    );
  }

  applyPreviewResponse(
    token: FlowVideoPreviewRequestToken,
    preview: FlowMultiAssetVideoPreviewResult,
  ): { accepted: boolean; reason?: string } {
    if (this.inFlightCount > 0 && token.requestSeq === this.latestRequestSeq) {
      this.inFlightCount = 0;
    } else if (this.inFlightCount > 0) {
      this.inFlightCount -= 1;
    }

    if (!this.isTokenCurrent(token)) {
      this.staleResponsesIgnored += 1;
      // CRITICAL: Never replace acceptedPreview and NEVER clear dirty warning on stale response!
      return {
        accepted: false,
        reason: "stale_preview_response_ignored",
      };
    }

    if (preview.mode !== token.mode || (preview.draftId && token.draftId && preview.draftId !== token.draftId)) {
      this.staleResponsesIgnored += 1;
      return {
        accepted: false,
        reason: "preview_mode_or_draft_mismatch",
      };
    }

    this.acceptedPreview = preview;
    this.acceptedFingerprint = preview.inputFingerprint ?? token.fingerprint;
    this.dirty = false;
    return { accepted: true };
  }

  applyPreviewError(token: FlowVideoPreviewRequestToken): { accepted: boolean } {
    if (this.inFlightCount > 0 && token.requestSeq === this.latestRequestSeq) {
      this.inFlightCount = 0;
    } else if (this.inFlightCount > 0) {
      this.inFlightCount -= 1;
    }

    if (!this.isTokenCurrent(token)) {
      this.staleResponsesIgnored += 1;
      return { accepted: false };
    }
    return { accepted: true };
  }

  /**
   * Prevents snapshot polling from resurrecting a stale/cross-project/cross-draft preview
   * after the user switched mode, draft, prompt, budget, or project.
   */
  canAcceptSnapshotPreview(
    preview: FlowMultiAssetVideoPreviewResult | null | undefined,
    currentInput: FlowVideoDraftKeyInput,
  ): boolean {
    if (!preview) return false;
    if (this.dirty || this.inFlightCount > 0) return false;
    const currentFp = computeFlowVideoDraftFingerprint(currentInput);
    if (preview.projectId && currentInput.projectId && preview.projectId !== currentInput.projectId) {
      return false;
    }
    if (preview.accountAlias && currentInput.accountAlias && preview.accountAlias !== currentInput.accountAlias) {
      return false;
    }
    if (preview.mode !== currentInput.mode) return false;
    if (preview.draftId !== currentInput.draftId.trim()) return false;
    if (preview.inputFingerprint && preview.inputFingerprint !== currentFp) {
      return false;
    }
    return true;
  }
}
