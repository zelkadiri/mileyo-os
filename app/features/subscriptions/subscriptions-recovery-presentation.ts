import { RECOVERY_STATUS } from "../../constants/subscriptionPaymentRecovery";

export type RecoveryPresentationKind =
  | "retry_scheduled"
  | "payment_method_wait"
  | "temporary_check"
  | "processing"
  | "recovered"
  | "final_failed"
  | "email_send_failed"
  | "other";

export type RecoveryPresentationInput = {
  failureCount: number;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  lastFailureAt?: Date | string | null;
  nextRetryAt?: Date | string | null;
  recoveredAt?: Date | string | null;
  recoveredOrderName?: string | null;
  selectionStatus?: string | null;
  status: string;
};

export type RecoveryPresentation = {
  amountHint: "collected" | "due";
  attemptsLabel: string;
  badgeLabel: string;
  badgeTone: "warning" | "success" | "danger" | "neutral";
  filledAttempts: number;
  kind: RecoveryPresentationKind;
  nextBankRetryAt: Date | null;
  nextBankRetryEstimatedAt: Date | null;
  nextCheckAt: Date | null;
  nextCheckEstimatedAt: Date | null;
  progressTone: "warning" | "danger" | null;
  reasonLabel: string | null;
  recoveredAt: Date | null;
  recoveredOrderName: string | null;
  showAttemptProgress: boolean;
  showAutomaticCheck: boolean;
  showFutureAttempt: boolean;
  subscriptionStatusLabel: string | null;
};

const MAX_BANK_ATTEMPTS = 3;

const toDate = (value: Date | string | null | undefined): Date | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const normalize = (value: string | null | undefined) =>
  (value ?? "").trim().toLowerCase();

export const classifyPaymentMethodIssue = (
  lastErrorMessage?: string | null,
  lastErrorCode?: string | null,
): "missing" | "revoked" | "temporary" | "unknown" => {
  const message = normalize(lastErrorMessage);
  const code = normalize(lastErrorCode);

  if (
    message.includes("impossible de lire") ||
    message.includes("timeout") ||
    message.includes("temporar") ||
    message.includes("graphql") ||
    code.includes("temporary")
  ) {
    return "temporary";
  }

  if (
    message.includes("révoqu") ||
    message.includes("revoqu") ||
    message.includes("revoked") ||
    code.includes("revoked")
  ) {
    return "revoked";
  }

  if (
    message.includes("aucun moyen de paiement") ||
    message.includes("moyen de paiement absent") ||
    message.includes("missing_payment_method") ||
    message.includes("payment method absent") ||
    message.includes("payment_method_not_found") ||
    code.includes("payment_method_not_found")
  ) {
    return "missing";
  }

  return "unknown";
};

const selectionStatusLabel = (status?: string | null) => {
  switch (status) {
    case "active":
      return "Actif";
    case "paused":
      return "En pause";
    case "cancelled":
      return "Annulé";
    case "expired":
      return "Expiré";
    case "failed":
      return "Échec définitif";
    default:
      return status?.trim() ? status : null;
  }
};

export const resolveRecoveryPresentation = (
  input: RecoveryPresentationInput,
): RecoveryPresentation => {
  const filledAttempts = Math.max(
    0,
    Math.min(MAX_BANK_ATTEMPTS, Number(input.failureCount) || 0),
  );
  const attemptsLabel = `${filledAttempts}/${MAX_BANK_ATTEMPTS}`;
  const nextRetryAt = toDate(input.nextRetryAt);
  const nextCronAt = estimateHourlyCronAt(nextRetryAt);
  const recoveredAt = toDate(input.recoveredAt);
  const subscriptionStatusLabel = selectionStatusLabel(input.selectionStatus);
  const pmIssue = classifyPaymentMethodIssue(
    input.lastErrorMessage,
    input.lastErrorCode,
  );

  if (input.status === RECOVERY_STATUS.RECOVERED) {
    return {
      amountHint: "collected",
      attemptsLabel,
      badgeLabel: "Paiement récupéré",
      badgeTone: "success",
      filledAttempts,
      kind: "recovered",
      nextBankRetryAt: null,
      nextBankRetryEstimatedAt: null,
      nextCheckAt: null,
      nextCheckEstimatedAt: null,
      progressTone: null,
      reasonLabel: input.lastErrorMessage?.trim() || null,
      recoveredAt,
      recoveredOrderName: input.recoveredOrderName ?? null,
      showAttemptProgress: false,
      showAutomaticCheck: false,
      showFutureAttempt: false,
      subscriptionStatusLabel,
    };
  }

  if (input.status === RECOVERY_STATUS.FINAL_FAILED) {
    return {
      amountHint: "due",
      attemptsLabel,
      badgeLabel: "Échec définitif",
      badgeTone: "danger",
      filledAttempts,
      kind: "final_failed",
      nextBankRetryAt: null,
      nextBankRetryEstimatedAt: null,
      nextCheckAt: null,
      nextCheckEstimatedAt: null,
      progressTone: "danger",
      reasonLabel: input.lastErrorMessage?.trim() || "Paiement refusé",
      recoveredAt: null,
      recoveredOrderName: null,
      showAttemptProgress: true,
      showAutomaticCheck: false,
      showFutureAttempt: false,
      subscriptionStatusLabel,
    };
  }

  if (input.status === RECOVERY_STATUS.PROCESSING) {
    return {
      amountHint: "due",
      attemptsLabel,
      badgeLabel: "Tentative en cours",
      badgeTone: "warning",
      filledAttempts,
      kind: "processing",
      nextBankRetryAt: null,
      nextBankRetryEstimatedAt: null,
      nextCheckAt: null,
      nextCheckEstimatedAt: null,
      progressTone: "warning",
      reasonLabel: input.lastErrorMessage?.trim() || null,
      recoveredAt: null,
      recoveredOrderName: null,
      showAttemptProgress: true,
      showAutomaticCheck: false,
      showFutureAttempt: false,
      subscriptionStatusLabel,
    };
  }

  if (input.status === RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED) {
    if (pmIssue === "temporary") {
      return {
        amountHint: "due",
        attemptsLabel,
        badgeLabel: "Vérification à renouveler",
        badgeTone: "warning",
        filledAttempts,
        kind: "temporary_check",
        nextBankRetryAt: null,
        nextBankRetryEstimatedAt: null,
        nextCheckAt: nextRetryAt,
        nextCheckEstimatedAt: nextCronAt,
        progressTone: null,
        reasonLabel:
          "La vérification du moyen de paiement a échoué temporairement. Une nouvelle vérification sera effectuée.",
        recoveredAt: null,
        recoveredOrderName: null,
        showAttemptProgress: false,
        showAutomaticCheck: Boolean(nextRetryAt),
        showFutureAttempt: false,
        subscriptionStatusLabel,
      };
    }

    const confirmedUnavailable = pmIssue === "missing" || pmIssue === "revoked";
    return {
      amountHint: "due",
      attemptsLabel,
      badgeLabel: confirmedUnavailable
        ? "En attente d'une carte valide"
        : "Mise à jour du paiement requise",
      badgeTone: "warning",
      filledAttempts,
      kind: confirmedUnavailable ? "payment_method_wait" : "other",
      nextBankRetryAt: null,
      nextBankRetryEstimatedAt: null,
      nextCheckAt: confirmedUnavailable || nextRetryAt ? nextRetryAt : null,
      nextCheckEstimatedAt:
        confirmedUnavailable && nextRetryAt ? nextCronAt : null,
      progressTone: null,
      reasonLabel:
        pmIssue === "revoked"
          ? "Moyen de paiement révoqué"
          : pmIssue === "missing"
            ? "Moyen de paiement absent"
            : input.lastErrorMessage?.trim() ||
              "Mise à jour du moyen de paiement requise",
      recoveredAt: null,
      recoveredOrderName: null,
      showAttemptProgress: false,
      showAutomaticCheck: Boolean(nextRetryAt) && confirmedUnavailable,
      showFutureAttempt: false,
      subscriptionStatusLabel,
    };
  }

  if (input.status === RECOVERY_STATUS.EMAIL_SEND_FAILED) {
    return {
      amountHint: "due",
      attemptsLabel,
      badgeLabel: "Email de mise à jour en échec",
      badgeTone: "warning",
      filledAttempts,
      kind: "email_send_failed",
      nextBankRetryAt: nextRetryAt,
      nextBankRetryEstimatedAt: nextCronAt,
      nextCheckAt: null,
      nextCheckEstimatedAt: null,
      progressTone: "warning",
      reasonLabel: input.lastErrorMessage?.trim() || null,
      recoveredAt: null,
      recoveredOrderName: null,
      showAttemptProgress: true,
      showAutomaticCheck: false,
      showFutureAttempt: Boolean(nextRetryAt),
      subscriptionStatusLabel,
    };
  }

  if (input.status === RECOVERY_STATUS.RETRY_SCHEDULED) {
    return {
      amountHint: "due",
      attemptsLabel,
      badgeLabel: "Retry programmé",
      badgeTone: "warning",
      filledAttempts,
      kind: "retry_scheduled",
      nextBankRetryAt: nextRetryAt,
      nextBankRetryEstimatedAt: nextCronAt,
      nextCheckAt: null,
      nextCheckEstimatedAt: null,
      progressTone: "warning",
      reasonLabel: input.lastErrorMessage?.trim() || "Paiement refusé",
      recoveredAt: null,
      recoveredOrderName: null,
      showAttemptProgress: true,
      showAutomaticCheck: false,
      showFutureAttempt: Boolean(nextRetryAt),
      subscriptionStatusLabel,
    };
  }

  return {
    amountHint: "due",
    attemptsLabel,
    badgeLabel: input.status,
    badgeTone: "neutral",
    filledAttempts,
    kind: "other",
    nextBankRetryAt: null,
    nextBankRetryEstimatedAt: null,
    nextCheckAt: null,
    nextCheckEstimatedAt: null,
    progressTone: null,
    reasonLabel: input.lastErrorMessage?.trim() || null,
    recoveredAt: null,
    recoveredOrderName: null,
    showAttemptProgress: false,
    showAutomaticCheck: false,
    showFutureAttempt: false,
    subscriptionStatusLabel,
  };
};

/** First hourly cron tick at minute 0 UTC that can process an eligibility time. */
export const estimateHourlyCronAt = (
  eligibleAt: Date | string | null | undefined,
) => {
  const date = toDate(eligibleAt);
  if (!date) return null;
  const estimated = new Date(date);
  estimated.setUTCMinutes(0, 0, 0);
  if (estimated.getTime() < date.getTime()) {
    estimated.setUTCHours(estimated.getUTCHours() + 1);
  }
  return estimated;
};

export const ADMIN_AMOUNT_UNAVAILABLE = "Montant non disponible";

export const parseAdminAmount = (
  value: string | number | null | undefined,
): number | null => {
  if (value == null || value === "") return null;
  const amount =
    typeof value === "number" ? value : Number(String(value).replace(",", "."));
  return Number.isFinite(amount) ? amount : null;
};

export const ADMIN_AMOUNT_ESTIMATED_SUFFIX = "estimé";
export const ADMIN_AMOUNT_NOT_RECOVERABLE = "non récupérable";

export const formatAdminReliabilityAmount = ({
  amount,
  recoverable = true,
  reliability,
}: {
  amount: string | number | null | undefined;
  recoverable?: boolean;
  reliability?: "confirmed" | "estimated" | "unknown" | null;
}) => {
  const formatted = formatAdminAmountEuro(amount);
  if (!formatted || reliability === "unknown") {
    return ADMIN_AMOUNT_UNAVAILABLE;
  }
  const withReliability =
    reliability === "estimated"
      ? `${formatted} ${ADMIN_AMOUNT_ESTIMATED_SUFFIX}`
      : formatted;
  return recoverable
    ? withReliability
    : `${withReliability} · ${ADMIN_AMOUNT_NOT_RECOVERABLE}`;
};

export const summarizeOutstandingRecoveries = (
  recoveries: Array<{
    boxSubscriptionPrice?: string | number | null;
    outstandingAmount?: string | number | null;
    outstandingReliability?: "confirmed" | "estimated" | "unknown" | null;
    recoverable?: boolean;
    recoveredAmount?: string | number | null;
    recoveredReliability?: "confirmed" | "estimated" | "unknown" | null;
    selectionStatus?: string | null;
    status: string;
  }>,
) => {
  let outstandingCount = 0;
  let outstandingAmount = 0;
  let outstandingEstimatedAmount = 0;
  let outstandingEstimatedCount = 0;
  let outstandingUnknownCount = 0;
  let outstandingTerminalOpenCount = 0;
  let recoveredCount = 0;
  let recoveredAmount = 0;
  let recoveredUnknownCount = 0;

  for (const recovery of recoveries) {
    if (recovery.status === RECOVERY_STATUS.RECOVERED) {
      recoveredCount += 1;
      const collected = parseAdminAmount(recovery.recoveredAmount);
      const reliability =
        recovery.recoveredReliability ??
        (collected == null ? "unknown" : "confirmed");
      if (collected == null || reliability !== "confirmed") {
        recoveredUnknownCount += 1;
      } else {
        recoveredAmount += collected;
      }
      continue;
    }

    if (recovery.status === RECOVERY_STATUS.FINAL_FAILED) {
      continue;
    }

    outstandingCount += 1;
    const recoverable =
      recovery.recoverable ??
      !["cancelled", "expired", "failed", "archived_duplicate"].includes(
        String(recovery.selectionStatus ?? ""),
      );
    const due = parseAdminAmount(recovery.outstandingAmount);
    const reliability =
      recovery.outstandingReliability ??
      (due == null ? "unknown" : "confirmed");

    if (!recoverable) {
      outstandingTerminalOpenCount += 1;
      continue;
    }

    if (due == null || reliability === "unknown") {
      outstandingUnknownCount += 1;
    } else if (reliability === "estimated") {
      outstandingEstimatedAmount += due;
      outstandingEstimatedCount += 1;
    } else {
      outstandingAmount += due;
    }
  }

  return {
    outstandingAmount,
    outstandingCount,
    outstandingEstimatedAmount,
    outstandingEstimatedCount,
    outstandingUnknownCount,
    outstandingTerminalOpenCount,
    recoveredAmount,
    recoveredCount,
    recoveredUnknownCount,
  };
};

export const formatAdminParisDateTime = (
  value: Date | string | null | undefined,
) => {
  const date = toDate(value);
  if (!date) return null;
  return new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "long",
    timeZone: "Europe/Paris",
    weekday: "long",
    year: "numeric",
  }).format(date);
};

export const formatAdminAmountEuro = (value: string | number | null | undefined) => {
  if (value == null || value === "") return null;
  const amount = parseAdminAmount(value);
  if (amount == null) {
    return `${value} €`;
  }
  return `${new Intl.NumberFormat("fr-FR", {
    maximumFractionDigits: 2,
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount)} €`;
};
