export const RECOVERY_STATUS = {
  EMAIL_SEND_FAILED: "email_send_failed",
  FINAL_FAILED: "final_failed",
  PAYMENT_METHOD_UPDATE_NEEDED: "payment_method_update_needed",
  PROCESSING: "processing",
  RECOVERED: "recovered",
  RETRY_SCHEDULED: "retry_scheduled",
} as const;

export type RecoveryStatus =
  (typeof RECOVERY_STATUS)[keyof typeof RECOVERY_STATUS];

export const MAX_RECOVERY_FAILURES = 3;

export const MAX_RECOVERY_DEADLINES = 3;

export const PAYMENT_EMAIL_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export const RECOVERY_FINALIZATION_REASON = {
  BANK_FAILURES_EXHAUSTED: "bank_failures_exhausted",
  LAST_DEADLINE_UNPAID: "last_deadline_unpaid",
  CONTRACT_CANCELLED: "contract_cancelled",
  SCHEDULE_ONLY_RESUME: "schedule_only_resume",
} as const;

export type RecoveryFinalizationReason =
  (typeof RECOVERY_FINALIZATION_REASON)[keyof typeof RECOVERY_FINALIZATION_REASON];

export const RECOVERY_DEADLINE_OUTCOME = {
  BANK_FAILED: "bank_failed",
  CANCELLED: "cancelled",
  MISSING_PAYMENT_METHOD: "missing_payment_method",
  PAID: "paid",
  TECHNICAL_HOLD: "technical_hold",
} as const;

export type RecoveryDeadlineOutcome =
  (typeof RECOVERY_DEADLINE_OUTCOME)[keyof typeof RECOVERY_DEADLINE_OUTCOME];

export const isRecoveryFinalizationReason = (
  value: string | null | undefined,
): value is RecoveryFinalizationReason =>
  value === RECOVERY_FINALIZATION_REASON.BANK_FAILURES_EXHAUSTED ||
  value === RECOVERY_FINALIZATION_REASON.LAST_DEADLINE_UNPAID ||
  value === RECOVERY_FINALIZATION_REASON.CONTRACT_CANCELLED ||
  value === RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME;


export const ACTIVE_RECOVERY_STATUSES = [
  RECOVERY_STATUS.PROCESSING,
  RECOVERY_STATUS.RETRY_SCHEDULED,
  RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
  RECOVERY_STATUS.EMAIL_SEND_FAILED,
] as const;

export const isOpenRecoveryStatus = (status: string) =>
  (ACTIVE_RECOVERY_STATUSES as readonly string[]).includes(status);

export type PaymentUpdateUnavailableReason =
  | "missing_payment_method"
  | "unsupported"
  | null;
