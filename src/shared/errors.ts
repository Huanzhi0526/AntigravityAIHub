export const HUB_ERROR_CODES = {
  AUTH_REQUIRED: "AUTH_REQUIRED",
  VERIFICATION_REQUIRED: "VERIFICATION_REQUIRED",
  RATE_LIMITED: "RATE_LIMITED",
  READ_ONLY_BLOCKED: "READ_ONLY_BLOCKED",
  COST_UNKNOWN: "COST_UNKNOWN",
  BUDGET_BLOCKED: "BUDGET_BLOCKED",
  BILLING_RISK_BLOCKED: "BILLING_RISK_BLOCKED",
  PAGE_STRUCTURE_CHANGED: "PAGE_STRUCTURE_CHANGED",
  ACCOUNT_MISMATCH: "ACCOUNT_MISMATCH",
  // V19 (#39): Protect prior chat context when model/account changes on an active session
  CONTEXT_PROTECTION_REQUIRED: "CONTEXT_PROTECTION_REQUIRED",
  // V23 (#43): Reasoning tool permission boundary & structured output schema guard
  UNAUTHORIZED_TOOL_CALL: "UNAUTHORIZED_TOOL_CALL",
  STRUCTURED_OUTPUT_INVALID: "STRUCTURED_OUTPUT_INVALID",
  SUBMISSION_UNKNOWN: "SUBMISSION_UNKNOWN",
  RELEASE_PENDING: "RELEASE_PENDING",
  PROJECT_REQUIRED: "PROJECT_REQUIRED",
  PROJECT_NOT_FOUND: "PROJECT_NOT_FOUND",
  DRAFT_NOT_FOUND: "DRAFT_NOT_FOUND",
  HANDOFF_NOT_FOUND: "HANDOFF_NOT_FOUND",
  HANDOFF_ATTRIBUTION_MISMATCH: "HANDOFF_ATTRIBUTION_MISMATCH",
  // V21 (#41): Cross-task/mismatched speech web handoff audio import rejection
  HANDOFF_MISMATCH: "HANDOFF_MISMATCH",
  HANDOFF_VALIDATION_FAILED: "HANDOFF_VALIDATION_FAILED",
  PERMIT_INVALID: "PERMIT_INVALID",
  AUTO_RUN_UNAVAILABLE: "AUTO_RUN_UNAVAILABLE",
  SENSITIVE_ATTACHMENT_BLOCKED: "SENSITIVE_ATTACHMENT_BLOCKED",
  INVALID_INPUT: "INVALID_INPUT",
  ADAPTER_UNAVAILABLE: "ADAPTER_UNAVAILABLE",
  CHANNEL_CHANGED: "CHANNEL_CHANGED",
  CHANNEL_UNAVAILABLE: "CHANNEL_UNAVAILABLE",
  CONFIRMATION_REQUIRED: "CONFIRMATION_REQUIRED",
  POLICY_CONFLICT: "POLICY_CONFLICT",
  PATH_FORBIDDEN: "PATH_FORBIDDEN",
  SCRIPT_CHANGED: "SCRIPT_CHANGED",
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",
  PLAN_NOT_FOUND: "PLAN_NOT_FOUND",
  JOB_NOT_FOUND: "JOB_NOT_FOUND",
  STALE_COMMAND: "STALE_COMMAND",
  SUPERVISION_UNAVAILABLE: "SUPERVISION_UNAVAILABLE",
  RUNTIME_NOT_FOUND: "RUNTIME_NOT_FOUND",
  RUNTIME_OWNERSHIP_FORBIDDEN: "RUNTIME_OWNERSHIP_FORBIDDEN",
  RESOURCE_OR_SETTLEMENT_IN_USE: "RESOURCE_OR_SETTLEMENT_IN_USE",
  MIGRATION_LOCKDOWN: "MIGRATION_LOCKDOWN",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type HubErrorCode = (typeof HUB_ERROR_CODES)[keyof typeof HUB_ERROR_CODES];

export interface HubErrorPayload {
  code: HubErrorCode;
  message: string;
  retryable: boolean;
  possibleCharge: boolean;
  nextAction: string;
}

export class HubError extends Error {
  readonly code: HubErrorCode;
  readonly retryable: boolean;
  readonly possibleCharge: boolean;
  readonly nextAction: string;

  constructor(payload: HubErrorPayload) {
    super(payload.message);
    this.name = "HubError";
    this.code = payload.code;
    this.retryable = payload.retryable;
    this.possibleCharge = payload.possibleCharge;
    this.nextAction = payload.nextAction;
  }

  toPayload(): HubErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      possibleCharge: this.possibleCharge,
      nextAction: this.nextAction,
    };
  }
}

export function isHubError(error: unknown): error is HubError {
  return error instanceof HubError;
}
