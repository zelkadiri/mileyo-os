import type { SubscriptionMealSelection } from "@prisma/client";

import { isTerminalSubscriptionSelectionStatus } from "../constants/subscriptionMealSelection";
import {
  ACTIVE_RECOVERY_STATUSES,
  isOpenRecoveryStatus,
  MAX_RECOVERY_FAILURES,
  PAYMENT_EMAIL_COOLDOWN_MS,
  RECOVERY_DEADLINE_OUTCOME,
  RECOVERY_FINALIZATION_REASON,
  RECOVERY_STATUS,
  type PaymentUpdateUnavailableReason,
  type RecoveryFinalizationReason,
  type RecoveryStatus,
} from "../constants/subscriptionPaymentRecovery";
import { EMAIL_EVENT_TYPE } from "../constants/emailEvent";
import db from "../db.server";
import {
  buildPaymentFailedEmailData,
  buildPaymentRecoveredEmailData,
  buildSubscriptionPortalUrl,
  isMileyoTransactionalEmailEnabled,
  formatPaymentEmailDateTime,
  resolvePaymentEmailRecipient,
  sendEmail,
  shouldSendPaymentFailedEmail,
  shouldSendPaymentRecoveredEmail,
} from "./email/email.server";
import {
  backfillPaymentFailedStampFromSentEvent,
  backfillPaymentRecoveredStampFromSentEvent,
  backfillSubscriptionPausedStampFromSentEvent,
  buildPaymentFailedEmailEventIdempotencyKey,
  buildPaymentRecoveredEmailEventIdempotencyKey,
  buildPaymentRecoveredEmailEventMetaJson,
  buildSubscriptionPausedEmailEventIdempotencyKey,
  buildSubscriptionPausedEmailEventMetaJson,
  EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_PAYMENT_RECOVERY,
  EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_SELECTION,
  ensureAndProcessEmailEventImmediately,
  ensureSubscriptionPauseEmailEpisode,
} from "./email/email-outbox-event-driven.server";
import {
  isRecoveryBankWindowOpen,
  resolveDeadlinesElapsed,
  resolveNextRecoveryDeadlineAt,
  resolveRecoveryAnchorAt,
} from "../utils/subscriptionRecoveryDeadline";
import { captureTechnicalError } from "./observability/captureTechnicalError.server";
import { isSubscriptionBillingIncidentHeld } from "../constants/subscriptionBillingIncidentHold";
import {
  findBillingCycleClaimByBillingAttemptId,
  findBillingCycleClaimByShopifyCycle,
  reconcileBillingCycleClaimOnConfirmedFailure,
  rotateClaimIdempotencyKeyAfterConfirmedFailure,
} from "./subscriptionBillingCycleClaim.server";
import {
  BILLING_CYCLE_CLAIM_SOURCE,
  prepareCanonicalCycleBilling,
} from "./subscriptionBillingGate.server";
import {
  fetchShopifyBillingCycles,
  resolveBillableShopifyCycle,
  resolveHistoricalAttemptedCycle,
} from "./shopifySubscriptionBillingCycle.server";
import {
  buildBillingCycleKeyFromShopifyCycle,
  buildRecoveryBillingIdempotencyKey,
  extractShopifyCycleIndexFromBillingKey,
} from "../utils/subscriptionBillingCycleKeys";
import {
  fetchShopifyBillingAttempt,
  isResumeRenewalOrder,
  resolveBillingAttemptStatus,
  toSubscriptionContractGid,
  triggerSubscriptionBillingAttempt,
  type ShopifyAdminGraphql,
  type TriggerBillingAttemptResult,
} from "./subscriptionBillingWorker.server";
import { syncSubscriptionContractState } from "./subscriptionContractSync.server";

export {
  isOpenRecoveryStatus,
  MAX_RECOVERY_FAILURES,
  PAYMENT_EMAIL_COOLDOWN_MS,
  RECOVERY_DEADLINE_OUTCOME,
  RECOVERY_FINALIZATION_REASON,
  RECOVERY_STATUS,
  type PaymentUpdateUnavailableReason,
  type RecoveryFinalizationReason,
  type RecoveryStatus,
} from "../constants/subscriptionPaymentRecovery";

export const resolvePaymentRecoveryNextRetryAt = ({
  anchorAt,
  nextFailureCount,
  now,
  reference,
}: {
  anchorAt?: Date | null;
  nextFailureCount: number;
  now?: Date;
  reference?: Date;
}): Date | null => {
  if (nextFailureCount >= MAX_RECOVERY_FAILURES) {
    return null;
  }

  if (!anchorAt) {
    return null;
  }

  return resolveNextRecoveryDeadlineAt({
    anchorAt,
    now: now ?? reference ?? new Date(),
  });
};

/** Next poll while waiting for a valid PM — does not consume bank failureCount. */
export const resolvePaymentMethodWaitNextRetryAt = ({
  anchorAt,
  now,
}: {
  anchorAt?: Date | null;
  now: Date;
  /** Kept for call-site compatibility; deadlines no longer depend on failureCount. */
  referenceFailureCount?: number;
}) => {
  if (!anchorAt) {
    return null;
  }

  return resolveNextRecoveryDeadlineAt({ anchorAt, now });
};

const subscriptionContractPauseMutation = `#graphql
  mutation SubscriptionContractPause($subscriptionContractId: ID!) {
    subscriptionContractPause(subscriptionContractId: $subscriptionContractId) {
      contract {
        id
        status
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const subscriptionContractPaymentMethodQuery = `#graphql
  query SubscriptionContractPaymentMethod($id: ID!) {
    subscriptionContract(id: $id) {
      id
      customerPaymentMethod {
        id
        revokedAt
      }
    }
  }
`;

const customerPaymentMethodSendUpdateEmailMutation = `#graphql
  mutation CustomerPaymentMethodSendUpdateEmail($customerPaymentMethodId: ID!) {
    customerPaymentMethodSendUpdateEmail(customerPaymentMethodId: $customerPaymentMethodId) {
      customer {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

type PaymentMethodQueryResponse = {
  data?: {
    subscriptionContract?: {
      customerPaymentMethod?: {
        id?: string | null;
        revokedAt?: string | null;
      } | null;
    } | null;
  };
  errors?: { message?: string | null }[];
};

export type RecoveryPaymentMethodAvailability =
  | { kind: "available"; paymentMethodId: string }
  | { kind: "missing_or_revoked"; reason: string }
  | { kind: "temporary_read_error"; reason: string };

/**
 * Pure classifier — never invents a chargeable PM.
 * Missing id and revokedAt both block billingAttemptCreate.
 */
export const classifyRecoveryPaymentMethodAvailability = ({
  errors,
  paymentMethod,
}: {
  errors?: { message?: string | null }[] | null;
  paymentMethod?: { id?: string | null; revokedAt?: string | null } | null;
}): RecoveryPaymentMethodAvailability => {
  if (errors?.length) {
    return {
      kind: "temporary_read_error",
      reason:
        errors
          .map((error) => error.message)
          .filter(Boolean)
          .join(" ") || "Impossible de lire le moyen de paiement.",
    };
  }

  const paymentMethodId = paymentMethod?.id?.trim() || null;
  if (!paymentMethodId) {
    return {
      kind: "missing_or_revoked",
      reason: "Aucun moyen de paiement associé au contrat.",
    };
  }

  if (paymentMethod?.revokedAt) {
    return {
      kind: "missing_or_revoked",
      reason: `Moyen de paiement révoqué (${paymentMethod.revokedAt}).`,
    };
  }

  return { kind: "available", paymentMethodId };
};

type PaymentEmailMutationResponse = {
  data?: {
    customerPaymentMethodSendUpdateEmail?: {
      customer?: { id?: string | null } | null;
      userErrors?: { field?: string[] | null; message?: string | null }[];
    } | null;
  };
  errors?: { message?: string | null }[];
};

export const isShopifyPaymentUpdateEmailEnabled = () =>
  process.env.ENABLE_SHOPIFY_PAYMENT_UPDATE_EMAIL === "true";

export {
  buildBillingCycleKey,
  buildRecoveryBillingIdempotencyKey,
} from "../utils/subscriptionBillingCycleKeys";

export const getActiveRecoveryForSelection = async (selectionId: string) =>
  db.subscriptionPaymentRecovery.findFirst({
    orderBy: { updatedAt: "desc" },
    where: {
      status: { in: [...ACTIVE_RECOVERY_STATUSES] },
      subscriptionMealSelectionId: selectionId,
    },
  });

export const getPortalRecoveryForSelection = async (selectionId: string) =>
  db.subscriptionPaymentRecovery.findFirst({
    orderBy: { updatedAt: "desc" },
    where: {
      status: {
        in: [
          RECOVERY_STATUS.RETRY_SCHEDULED,
          RECOVERY_STATUS.PROCESSING,
          RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
          RECOVERY_STATUS.EMAIL_SEND_FAILED,
          RECOVERY_STATUS.FINAL_FAILED,
        ],
      },
      subscriptionMealSelectionId: selectionId,
    },
  });

const pauseSubscriptionContract = async (
  admin: ShopifyAdminGraphql,
  subscriptionContractId: string,
) => {
  const response = await admin.graphql(subscriptionContractPauseMutation, {
    variables: {
      subscriptionContractId: toSubscriptionContractGid(subscriptionContractId),
    },
  });
  const json = (await response.json()) as {
    data?: {
      subscriptionContractPause?: {
        contract?: { id?: string | null } | null;
        userErrors?: { message?: string | null }[];
      } | null;
    };
    errors?: { message?: string | null }[];
  };

  if (json.errors?.length) {
    return {
      error:
        json.errors
          .map((error) => error.message)
          .filter(Boolean)
          .join(" ") || "Erreur GraphQL lors de la mise en pause.",
    };
  }

  const userErrorMessage =
    json.data?.subscriptionContractPause?.userErrors
      ?.map((error) => error.message)
      .filter(Boolean)
      .join(" ") ?? "";

  if (userErrorMessage) {
    if (/already paused|is paused|status.*paused/i.test(userErrorMessage)) {
      return { ok: true as const };
    }
    return { error: userErrorMessage };
  }

  return { ok: true as const };
};

const resolveAnchorForRecoveryCycle = async ({
  admin,
  billingCycleKey,
  selectionId,
  subscriptionContractId,
}: {
  admin?: ShopifyAdminGraphql;
  billingCycleKey: string;
  selectionId: string;
  subscriptionContractId: string | null;
}) => {
  const cycleIndex = extractShopifyCycleIndexFromBillingKey(billingCycleKey);
  const claim =
    cycleIndex == null
      ? null
      : await findBillingCycleClaimByShopifyCycle(selectionId, cycleIndex);

  const fromClaim = resolveRecoveryAnchorAt({
    claimBillingCycleDueAt: claim?.billingCycleDueAt ?? null,
  });
  if (fromClaim.ok) {
    return { ...fromClaim, claim };
  }

  if (!admin || !subscriptionContractId || cycleIndex == null) {
    return { ok: false as const, reason: fromClaim.reason, claim };
  }

  try {
    const cycles = await fetchShopifyBillingCycles({
      admin,
      subscriptionContractId,
    });
    const snapshot = cycles.find((cycle) => cycle.cycleIndex === cycleIndex);
    const fromBounds = resolveRecoveryAnchorAt({
      claimBillingCycleDueAt: null,
      cycleEndAt: snapshot?.cycleEndAt ?? null,
      cycleStartAt: snapshot?.cycleStartAt ?? null,
    });
    return { ...fromBounds, claim };
  } catch (error) {
    captureTechnicalError(error, {
      errorCode: "recovery_anchor_unresolved",
      selectionId,
      source: "payment_recovery",
      subscriptionContractId,
    });
    return { ok: false as const, reason: "bounds_unresolved" as const, claim };
  }
};

const sendPausedEmail = async ({
  cause,
  selection,
}: {
  cause: "payment_final_failure" | "payment_method_unavailable";
  selection: SubscriptionMealSelection;
}) => {
  try {
    const episodeId = await ensureSubscriptionPauseEmailEpisode(selection.id);
    await ensureAndProcessEmailEventImmediately({
      backfillStamp: (event) =>
        backfillSubscriptionPausedStampFromSentEvent({
          episodeId,
          event,
          selectionId: selection.id,
        }),
      input: {
        eventType: EMAIL_EVENT_TYPE.SUBSCRIPTION_PAUSED,
        idempotencyKey: buildSubscriptionPausedEmailEventIdempotencyKey(
          selection.id,
          episodeId,
        ),
        metaJson: buildSubscriptionPausedEmailEventMetaJson({
          cause,
          episodeId,
        }),
        referenceId: selection.id,
        referenceType: EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_SELECTION,
        shop: selection.shop,
      },
    });
  } catch (error) {
    console.log("[paymentRecovery] subscription-paused EmailEvent failed", {
      error: error instanceof Error ? error.message : error,
      selectionId: selection.id,
    });
  }
};

export const pauseAndFinalizeRecovery = async ({
  admin,
  cause,
  failureCount,
  lastDeadlineOutcome,
  reason,
  recoveryId,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  cause: "payment_final_failure" | "payment_method_unavailable";
  failureCount: number;
  lastDeadlineOutcome: string;
  reason: RecoveryFinalizationReason;
  recoveryId: string;
  selection: SubscriptionMealSelection;
}) => {
  const now = new Date();
  if (!selection.subscriptionContractId) {
    return { ok: false as const, error: "missing_contract" };
  }

  const existing = await db.subscriptionPaymentRecovery.findUnique({
    where: { id: recoveryId },
  });
  if (existing?.status === RECOVERY_STATUS.FINAL_FAILED && existing.finalizedAt) {
    return { ok: true as const, alreadyFinalized: true };
  }
  if (existing?.status === RECOVERY_STATUS.RECOVERED) {
    return { ok: true as const, alreadyFinalized: true };
  }

  const pauseResult = await pauseSubscriptionContract(
    admin,
    selection.subscriptionContractId,
  );

  if (pauseResult.error) {
    await db.subscriptionPaymentRecovery.update({
      data: {
        failureCount,
        lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
        lastErrorMessage: `Pause Shopify impossible : ${pauseResult.error}`,
        nextRetryAt: new Date(now.getTime() + 60 * 60 * 1000),
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      },
      where: { id: recoveryId },
    });
    return {
      alreadyFinalized: false,
      ok: false as const,
      pauseError: pauseResult.error,
    };
  }

  await db.subscriptionMealSelection.update({
    data: { active: false, status: "paused" },
    where: { id: selection.id },
  });

  await db.subscriptionPaymentRecovery.update({
    data: {
      deadlinesElapsed: Math.max(existing?.deadlinesElapsed ?? 0, 3),
      failureCount,
      finalPausedAt: now,
      finalizationReason: reason,
      finalizedAt: existing?.finalizedAt ?? now,
      lastDeadlineOutcome,
      nextRetryAt: null,
      status: RECOVERY_STATUS.FINAL_FAILED,
    },
    where: { id: recoveryId },
  });

  await sendPausedEmail({ cause, selection });

  return {
    alreadyFinalized: false,
    ok: true as const,
    pauseError: undefined,
  };
};

export const repairDivergentRecoveryFinalization = async ({
  admin,
  recoveryId,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  recoveryId: string;
  selection: SubscriptionMealSelection;
}) => {
  const recovery = await db.subscriptionPaymentRecovery.findUnique({
    where: { id: recoveryId },
  });
  if (!recovery || !selection.subscriptionContractId) {
    return { repaired: false };
  }

  if (
    recovery.status === RECOVERY_STATUS.FINAL_FAILED &&
    recovery.finalizationReason !==
      RECOVERY_FINALIZATION_REASON.CONTRACT_CANCELLED &&
    recovery.finalizationReason !==
      RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME &&
    (selection.status !== "paused" || selection.active)
  ) {
    const pauseResult = await pauseSubscriptionContract(
      admin,
      selection.subscriptionContractId,
    );
    if (!pauseResult.error) {
      await db.subscriptionMealSelection.update({
        data: { active: false, status: "paused" },
        where: { id: selection.id },
      });
      if (!recovery.finalPausedAt) {
        await db.subscriptionPaymentRecovery.update({
          data: { finalPausedAt: new Date() },
          where: { id: recovery.id },
        });
      }
      return { repaired: true };
    }
  }

  return { repaired: false };
};

export const closeOpenRecoveriesForCancelledSelection = async ({
  selectionId,
}: {
  selectionId: string;
}) => {
  const now = new Date();
  const open = await db.subscriptionPaymentRecovery.findMany({
    where: {
      status: {
        in: ACTIVE_RECOVERY_STATUSES.filter(
          (status) => status !== RECOVERY_STATUS.PROCESSING,
        ),
      },
      subscriptionMealSelectionId: selectionId,
    },
  });

  if (open.length === 0) {
    return { closed: 0 };
  }

  const result = await db.subscriptionPaymentRecovery.updateMany({
    data: {
      finalizationReason: RECOVERY_FINALIZATION_REASON.CONTRACT_CANCELLED,
      finalizedAt: now,
      lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.CANCELLED,
      nextRetryAt: null,
      status: RECOVERY_STATUS.FINAL_FAILED,
    },
    where: {
      id: { in: open.map((row) => row.id) },
      status: { in: [...ACTIVE_RECOVERY_STATUSES] },
    },
  });

  return { closed: result.count };
};

export const ensureUnpaidCycleRecoveryWithoutBankAttempt = async ({
  admin,
  billingCycleKey,
  lastErrorMessage,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  billingCycleKey: string;
  lastErrorMessage: string;
  selection: SubscriptionMealSelection;
}) => {
  const now = new Date();
  const anchor = await resolveAnchorForRecoveryCycle({
    admin,
    billingCycleKey,
    selectionId: selection.id,
    subscriptionContractId: selection.subscriptionContractId,
  });

  if (!anchor.ok) {
    captureTechnicalError(
      new Error(`recovery_anchor_fail_closed: ${anchor.reason}`),
      {
        billingCycleKey,
        errorCode: "recovery_anchor_fail_closed",
        selectionId: selection.id,
        source: "payment_recovery",
      },
    );
    return { ok: false as const, reason: anchor.reason };
  }

  const nextRetryAt = resolveNextRecoveryDeadlineAt({
    anchorAt: anchor.anchorAt,
    now,
  });
  const deadlinesElapsed = resolveDeadlinesElapsed({
    anchorAt: anchor.anchorAt,
    now,
  });
  const lastDeadlineReached = !nextRetryAt;

  const existing = await db.subscriptionPaymentRecovery.findUnique({
    where: {
      subscriptionMealSelectionId_billingCycleKey: {
        billingCycleKey,
        subscriptionMealSelectionId: selection.id,
      },
    },
  });

  if (
    existing?.status === RECOVERY_STATUS.FINAL_FAILED ||
    existing?.status === RECOVERY_STATUS.RECOVERED
  ) {
    return { ok: true as const, recovery: existing };
  }

  const data = {
    deadlinesElapsed: Math.max(existing?.deadlinesElapsed ?? 0, deadlinesElapsed),
    lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.MISSING_PAYMENT_METHOD,
    lastErrorCode: "missing_payment_method",
    lastErrorMessage,
    nextRetryAt: lastDeadlineReached ? null : nextRetryAt,
    recoveryAnchorAt: anchor.anchorAt,
    status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
  };

  const recovery = existing
    ? await db.subscriptionPaymentRecovery.update({
        data,
        where: { id: existing.id },
      })
    : await db.subscriptionPaymentRecovery.create({
        data: {
          ...data,
          billingCycleKey,
          failureCount: 0,
          shop: selection.shop,
          subscriptionMealSelectionId: selection.id,
        },
      });

  if (lastDeadlineReached) {
    await pauseAndFinalizeRecovery({
      admin,
      cause: "payment_method_unavailable",
      failureCount: recovery.failureCount,
      lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.MISSING_PAYMENT_METHOD,
      reason: RECOVERY_FINALIZATION_REASON.LAST_DEADLINE_UNPAID,
      recoveryId: recovery.id,
      selection,
    });
  }

  return { ok: true as const, recovery };
};

export const inspectContractPaymentMethodForRecovery = async (
  admin: ShopifyAdminGraphql,
  subscriptionContractId: string,
): Promise<RecoveryPaymentMethodAvailability> => {
  try {
    const response = await admin.graphql(
      subscriptionContractPaymentMethodQuery,
      {
        variables: {
          id: toSubscriptionContractGid(subscriptionContractId),
        },
      },
    );
    const json = (await response.json()) as PaymentMethodQueryResponse;
    return classifyRecoveryPaymentMethodAvailability({
      errors: json.errors,
      paymentMethod: json.data?.subscriptionContract?.customerPaymentMethod,
    });
  } catch (error) {
    return {
      kind: "temporary_read_error",
      reason:
        error instanceof Error
          ? error.message
          : "Impossible de lire le moyen de paiement.",
    };
  }
};

export const applyInitialBillingPaymentMethodGate = async ({
  admin,
  now = new Date(),
  selection,
}: {
  admin: ShopifyAdminGraphql;
  now?: Date;
  selection: SubscriptionMealSelection;
}): Promise<
  | { action: "proceed" }
  | { action: "missing_payment_method"; reason: string }
  | { action: "technical_hold"; reason: string }
  | { action: "cycle_unresolved"; reason: string }
> => {
  if (!selection.subscriptionContractId || !selection.nextBillingDate) {
    return { action: "proceed" };
  }

  const paymentMethod = await inspectContractPaymentMethodForRecovery(
    admin,
    selection.subscriptionContractId,
  );

  if (paymentMethod.kind === "available") {
    return { action: "proceed" };
  }

  if (paymentMethod.kind === "temporary_read_error") {
    return { action: "technical_hold", reason: paymentMethod.reason };
  }

  const resolved = await resolveBillableShopifyCycle({
    admin,
    nextBillingDate: selection.nextBillingDate,
    now,
    subscriptionContractId: selection.subscriptionContractId,
  });

  if (
    resolved.action === "block_unresolvable" ||
    resolved.action === "block_ambiguous"
  ) {
    return { action: "cycle_unresolved", reason: resolved.reason };
  }

  if (resolved.action === "already_paid") {
    return { action: "proceed" };
  }

  const billingCycleKey = buildBillingCycleKeyFromShopifyCycle(
    selection.id,
    resolved.shopifyCycleIndex,
  );
  await ensureUnpaidCycleRecoveryWithoutBankAttempt({
    admin,
    billingCycleKey,
    lastErrorMessage: paymentMethod.reason,
    selection,
  });

  return { action: "missing_payment_method", reason: paymentMethod.reason };
};

const fetchContractPaymentMethodId = async (
  admin: ShopifyAdminGraphql,
  subscriptionContractId: string,
) => {
  const classified = await inspectContractPaymentMethodForRecovery(
    admin,
    subscriptionContractId,
  );

  if (classified.kind === "available") {
    return { paymentMethodId: classified.paymentMethodId };
  }

  return { error: classified.reason };
};

export type PaymentUpdateEligibility = {
  available: boolean;
  reason: PaymentUpdateUnavailableReason;
};

export const resolvePaymentUpdateEligibility = async (
  admin: ShopifyAdminGraphql,
  subscriptionContractId: string,
): Promise<PaymentUpdateEligibility> => {
  const paymentMethodResult = await fetchContractPaymentMethodId(
    admin,
    subscriptionContractId,
  );

  if ("paymentMethodId" in paymentMethodResult) {
    return { available: true, reason: null };
  }

  const isMissingPaymentMethod =
    paymentMethodResult.error === "Aucun moyen de paiement associé au contrat.";

  return {
    available: false,
    reason: isMissingPaymentMethod ? "missing_payment_method" : "unsupported",
  };
};

export type SendPaymentUpdateEmailResult =
  | { ok: true; sentAt: Date }
  | { ok: false; error: string; status: RecoveryStatus };

export const sendPaymentUpdateEmailForSelection = async ({
  admin,
  forceResendAfterFailure = false,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  forceResendAfterFailure?: boolean;
  selection: Pick<
    SubscriptionMealSelection,
    "id" | "shop" | "subscriptionContractId"
  >;
}): Promise<SendPaymentUpdateEmailResult> => {
  if (!selection.subscriptionContractId) {
    return {
      error: "Contrat d’abonnement Shopify manquant.",
      ok: false,
      status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
    };
  }

  const recovery = await getPortalRecoveryForSelection(selection.id);

  if (recovery?.paymentUpdateEmailSentAt) {
    const elapsed =
      Date.now() - recovery.paymentUpdateEmailSentAt.getTime();

    if (
      elapsed < PAYMENT_EMAIL_COOLDOWN_MS &&
      !(forceResendAfterFailure &&
        recovery.status === RECOVERY_STATUS.EMAIL_SEND_FAILED)
    ) {
      return {
        error:
          "Un email de mise à jour a déjà été envoyé récemment. Réessayez demain.",
        ok: false,
        status: recovery.status as RecoveryStatus,
      };
    }
  }

  const paymentMethodResult = await fetchContractPaymentMethodId(
    admin,
    selection.subscriptionContractId,
  );

  if ("error" in paymentMethodResult) {
    if (recovery) {
      await db.subscriptionPaymentRecovery.update({
        data: {
          lastErrorMessage: paymentMethodResult.error,
          status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
        },
        where: { id: recovery.id },
      });
    }

    return {
      error:
        paymentMethodResult.error ??
        "Aucun moyen de paiement associé au contrat.",
      ok: false,
      status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
    };
  }

  const sentAt = new Date();

  if (!isShopifyPaymentUpdateEmailEnabled()) {
    console.log("[paymentRecovery] payment update email skipped (disabled)", {
      paymentMethodId: paymentMethodResult.paymentMethodId,
      selectionId: selection.id,
    });

    if (recovery) {
      await db.subscriptionPaymentRecovery.update({
        data: { paymentUpdateEmailSentAt: sentAt },
        where: { id: recovery.id },
      });
    }

    return { ok: true, sentAt };
  }

  const response = await admin.graphql(
    customerPaymentMethodSendUpdateEmailMutation,
    {
      variables: {
        customerPaymentMethodId: paymentMethodResult.paymentMethodId,
      },
    },
  );
  const json = (await response.json()) as PaymentEmailMutationResponse;

  if (json.errors?.length) {
    const error =
      json.errors
        .map((entry) => entry.message)
        .filter(Boolean)
        .join(" ") || "Shopify n’a pas pu envoyer l’email.";

    if (recovery) {
      await db.subscriptionPaymentRecovery.update({
        data: {
          lastErrorMessage: error,
          status: RECOVERY_STATUS.EMAIL_SEND_FAILED,
        },
        where: { id: recovery.id },
      });
    }

    return {
      error,
      ok: false,
      status: RECOVERY_STATUS.EMAIL_SEND_FAILED,
    };
  }

  const userErrors = json.data?.customerPaymentMethodSendUpdateEmail?.userErrors ?? [];
  const userErrorMessage = userErrors
    .map((error) => error.message)
    .filter(Boolean)
    .join(" ");

  if (userErrorMessage) {
    if (recovery) {
      await db.subscriptionPaymentRecovery.update({
        data: {
          lastErrorMessage: userErrorMessage,
          status: RECOVERY_STATUS.EMAIL_SEND_FAILED,
        },
        where: { id: recovery.id },
      });
    }

    return {
      error: userErrorMessage,
      ok: false,
      status: RECOVERY_STATUS.EMAIL_SEND_FAILED,
    };
  }

  if (recovery) {
    await db.subscriptionPaymentRecovery.update({
      data: {
        paymentUpdateEmailSentAt: sentAt,
        status:
          recovery.status === RECOVERY_STATUS.EMAIL_SEND_FAILED
            ? RECOVERY_STATUS.RETRY_SCHEDULED
            : recovery.status,
      },
      where: { id: recovery.id },
    });
  }

  console.log("[paymentRecovery] payment update email sent", {
    paymentMethodId: paymentMethodResult.paymentMethodId,
    selectionId: selection.id,
  });

  return { ok: true, sentAt };
};

/**
 * Legacy sync sender kept after EmailEvent cutover (payment_failed outbox).
 * Active path: ensureAndProcessEmailEventImmediately → paymentFailedEmailEventHandler.
 * Exported so the helper remains callable without being dead code; do not re-wire
 * into scheduleRecoveryAfterFailure (would double-send).
 */
export const trySendMileyoPaymentFailedEmail = async ({
  recovery,
  selection,
}: {
  recovery: {
    failureCount: number;
    id: string;
    nextRetryAt: Date | null;
    paymentFailedEmailSentAt: Date | null;
  };
  selection: SubscriptionMealSelection;
}) => {
  const order = await db.boxOrder.findUnique({
    select: { customerEmail: true, customerName: true },
    where: {
      shop_shopifyOrderId: {
        shop: selection.shop,
        shopifyOrderId: selection.shopifyOrderId,
      },
    },
  });

  const { customerName, recipient } = resolvePaymentEmailRecipient(
    selection,
    order,
  );

  const eligible = shouldSendPaymentFailedEmail({
    failureCount: recovery.failureCount,
    hasRecipient: Boolean(recipient),
    paymentFailedEmailSentAt: recovery.paymentFailedEmailSentAt,
    transactionalEmailsEnabled: isMileyoTransactionalEmailEnabled(),
  });

  if (!eligible || !recipient) {
    console.log("[paymentRecovery] mileyo payment-failed email skipped", {
      failureCount: recovery.failureCount,
      hasRecipient: Boolean(recipient),
      alreadySent: Boolean(recovery.paymentFailedEmailSentAt),
      flagEnabled: isMileyoTransactionalEmailEnabled(),
      recoveryId: recovery.id,
      selectionId: selection.id,
    });
    return;
  }

  const result = await sendEmail({
    data: buildPaymentFailedEmailData({
      customerName,
      failureCount: recovery.failureCount,
      nextRetryAt: formatPaymentEmailDateTime(recovery.nextRetryAt),
      portalUrl: buildSubscriptionPortalUrl({ shop: selection.shop }),
      recoveryId: recovery.id,
      subscriptionContractId: selection.subscriptionContractId,
    }),
    subject: "Votre paiement d’abonnement n’a pas abouti",
    template: "payment-failed",
    to: recipient,
  });

  if (!result.ok) {
    console.log("[paymentRecovery] mileyo payment-failed email send failed", {
      message: result.message,
      reason: result.reason,
      recoveryId: recovery.id,
      selectionId: selection.id,
    });
    return;
  }

  await db.subscriptionPaymentRecovery.update({
    data: { paymentFailedEmailSentAt: new Date() },
    where: { id: recovery.id },
  });

  console.log("[paymentRecovery] mileyo payment-failed email sent", {
    emailId: result.id,
    recoveryId: recovery.id,
    selectionId: selection.id,
    to: recipient.email,
  });
};

const scheduleRecoveryAfterFailure = async ({
  admin,
  billingCycleKey,
  billingResult,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  billingCycleKey: string;
  billingResult: TriggerBillingAttemptResult;
  dueBillingDate: Date | null;
  selection: SubscriptionMealSelection;
}) => {
  const now = new Date();

  const existing = await db.subscriptionPaymentRecovery.findUnique({
    where: {
      subscriptionMealSelectionId_billingCycleKey: {
        billingCycleKey,
        subscriptionMealSelectionId: selection.id,
      },
    },
  });

  if (
    existing?.status === RECOVERY_STATUS.FINAL_FAILED ||
    existing?.status === RECOVERY_STATUS.RECOVERED
  ) {
    console.log("[paymentRecovery] terminal recovery left unchanged after delayed failure", {
      billingCycleKey,
      failureCount: existing.failureCount,
      finalizationReason: existing.finalizationReason,
      recoveryId: existing.id,
      selectionId: selection.id,
      status: existing.status,
    });
    return existing;
  }

  if (billingResult.status !== "failure") {
    console.log("[paymentRecovery] unconfirmed payment — no bank failure recorded", {
      attemptId: billingResult.attemptId,
      billingCycleKey,
      selectionId: selection.id,
      status: billingResult.status,
    });
    if (existing) {
      await db.subscriptionPaymentRecovery.update({
        data: {
          lastBillingAttemptId:
            billingResult.attemptId ?? existing.lastBillingAttemptId,
          lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
          lastErrorMessage:
            billingResult.errorMessage ??
            "Paiement en cours ou résultat incertain.",
          nextRetryAt: null,
          status: RECOVERY_STATUS.PROCESSING,
        },
        where: { id: existing.id },
      });
    }
    return existing;
  }

  // Converge claim even when recovery row is a duplicate — unlocks stuck submitted.
  await reconcileBillingCycleClaimOnConfirmedFailure({
    billingAttemptId: billingResult.attemptId,
    billingCycleKey,
    errorMessage: billingResult.errorMessage,
    selectionId: selection.id,
  });

  if (isRecoveryFailureAlreadyRecorded(existing, billingResult.attemptId)) {
    console.log("[BILLING] duplicate_webhook_ignored", {
      attemptId: billingResult.attemptId,
      billingCycleKey,
      failureCount: existing?.failureCount ?? null,
      selectionId: selection.id,
    });
    return existing;
  }

  const nextFailureCount = (existing?.failureCount ?? 0) + 1;

  if (nextFailureCount > MAX_RECOVERY_FAILURES) {
    return existing;
  }

  const anchor = await resolveAnchorForRecoveryCycle({
    admin,
    billingCycleKey,
    selectionId: selection.id,
    subscriptionContractId: selection.subscriptionContractId,
  });

  if (!anchor.ok) {
    captureTechnicalError(
      new Error(`recovery_anchor_fail_closed: ${anchor.reason}`),
      {
        billingCycleKey,
        errorCode: "recovery_anchor_fail_closed",
        selectionId: selection.id,
        source: "payment_recovery",
      },
    );
  }

  const nextRetryAt =
    nextFailureCount >= MAX_RECOVERY_FAILURES || !anchor.ok
      ? null
      : resolvePaymentRecoveryNextRetryAt({
          anchorAt: anchor.anchorAt,
          nextFailureCount,
          now,
        });
  const shouldFinalizeBank =
    nextFailureCount >= MAX_RECOVERY_FAILURES;
  const shouldFinalizeLastDeadline =
    !shouldFinalizeBank && anchor.ok && nextRetryAt == null;
  const shouldHoldMissingAnchor = !shouldFinalizeBank && !anchor.ok;

  const recoveryData = {
    deadlinesElapsed: anchor.ok
      ? Math.max(
          existing?.deadlinesElapsed ?? 0,
          resolveDeadlinesElapsed({ anchorAt: anchor.anchorAt, now }),
        )
      : (existing?.deadlinesElapsed ?? 0),
    failureCount: nextFailureCount,
    lastBillingAttemptId: billingResult.attemptId,
    lastDeadlineOutcome: shouldHoldMissingAnchor
      ? RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD
      : RECOVERY_DEADLINE_OUTCOME.BANK_FAILED,
    lastErrorCode: billingResult.errorCode,
    lastErrorMessage: billingResult.errorMessage,
    lastFailureAt: now,
    nextRetryAt: shouldHoldMissingAnchor
      ? new Date(now.getTime() + 60 * 60 * 1000)
      : shouldFinalizeBank || shouldFinalizeLastDeadline
        ? now
        : nextRetryAt,
    recoveryAnchorAt: anchor.ok ? anchor.anchorAt : existing?.recoveryAnchorAt,
    status: RECOVERY_STATUS.RETRY_SCHEDULED,
  };

  const recovery = existing
    ? await db.subscriptionPaymentRecovery.update({
        data: recoveryData,
        where: { id: existing.id },
      })
    : await db.subscriptionPaymentRecovery.create({
        data: {
          ...recoveryData,
          billingCycleKey,
          shop: selection.shop,
          subscriptionMealSelectionId: selection.id,
        },
      });

  console.log("[paymentRecovery] failure recorded", {
    billingCycleKey,
    failureCount: nextFailureCount,
    lastErrorMessage: billingResult.errorMessage,
    nextRetryAt: nextRetryAt?.toISOString() ?? null,
    selectionId: selection.id,
    status: recovery.status,
  });

  if (nextFailureCount === 1) {
    await sendPaymentUpdateEmailForSelection({ admin, selection });
    try {
      await ensureAndProcessEmailEventImmediately({
        backfillStamp: (event) =>
          backfillPaymentFailedStampFromSentEvent({
            event,
            recoveryId: recovery.id,
          }),
        input: {
          eventType: EMAIL_EVENT_TYPE.PAYMENT_FAILED,
          idempotencyKey: buildPaymentFailedEmailEventIdempotencyKey(
            recovery.id,
          ),
          metaJson: null,
          referenceId: recovery.id,
          referenceType:
            EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_PAYMENT_RECOVERY,
          shop: selection.shop,
        },
      });
    } catch (error) {
      console.log("[paymentRecovery] payment-failed EmailEvent failed", {
        error: error instanceof Error ? error.message : error,
        recoveryId: recovery.id,
        selectionId: selection.id,
      });
    }
  }

  if (
    (shouldFinalizeBank || shouldFinalizeLastDeadline) &&
    selection.subscriptionContractId
  ) {
    await pauseAndFinalizeRecovery({
      admin,
      cause: "payment_final_failure",
      failureCount: nextFailureCount,
      lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.BANK_FAILED,
      reason: shouldFinalizeBank
        ? RECOVERY_FINALIZATION_REASON.BANK_FAILURES_EXHAUSTED
        : RECOVERY_FINALIZATION_REASON.LAST_DEADLINE_UNPAID,
      recoveryId: recovery.id,
      selection,
    });
  }

  return recovery;
};

export type ProcessBillingAttemptFailureResult =
  | { action: "duplicate_ignored" }
  | { action: "ignored_resume" }
  | {
      action: "recovery_scheduled";
      recovery: Awaited<ReturnType<typeof scheduleRecoveryAfterFailure>>;
    };

export const processBillingAttemptFailure = async ({
  admin,
  billingAttemptId,
  errorCode,
  errorMessage,
  selection,
  source,
}: {
  admin: ShopifyAdminGraphql;
  billingAttemptId: string | null;
  errorCode: string | null;
  errorMessage: string;
  selection: SubscriptionMealSelection;
  source: "cron_reconcile" | "webhook" | "cron";
}): Promise<ProcessBillingAttemptFailureResult> => {
  if (isResumeRenewalOrder(selection)) {
    console.log("[BILLING] failure ignored for resume flow", {
      billingAttemptId,
      selectionId: selection.id,
      source,
    });
    return { action: "ignored_resume" };
  }

  if (!selection.subscriptionContractId) {
    console.log("[BILLING] recovery skipped — missing contract", {
      billingAttemptId,
      selectionId: selection.id,
      source,
    });
    return { action: "ignored_resume" };
  }

  // Historical failure identity must never use mutable nextBillingDate.
  // Truth order: billingAttemptId → claim canonique → fail closed.
  let cycles;
  try {
    cycles = await fetchShopifyBillingCycles({
      admin,
      subscriptionContractId: selection.subscriptionContractId,
    });
  } catch (error) {
    console.log("[BILLING] recovery fail-closed — cycles unreadable", {
      billingAttemptId,
      error: error instanceof Error ? error.message : error,
      selectionId: selection.id,
      source,
    });
    captureTechnicalError(error, {
      billingAttemptId,
      errorCode: "recovery_fail_closed_cycles_unreadable",
      selectionId: selection.id,
      shop: selection.shop,
      source: "payment_recovery",
      subscriptionContractId: selection.subscriptionContractId,
    });
    return { action: "ignored_resume" };
  }

  const claimFromAttempt = billingAttemptId
    ? await findBillingCycleClaimByBillingAttemptId({
        billingAttemptId,
        selectionId: selection.id,
      })
    : null;

  const claimCycleIndex = claimFromAttempt
    ? extractShopifyCycleIndexFromBillingKey(claimFromAttempt.billingCycleKey)
    : null;

  const historical = resolveHistoricalAttemptedCycle({
    billingAttemptId,
    claimBillingCycleDueAt: claimFromAttempt?.billingCycleDueAt ?? null,
    claimBillingCycleKey: claimFromAttempt?.billingCycleKey ?? null,
    claimCycleIndex,
    cycles,
  });

  if (historical.action === "fail_closed") {
    console.log("[BILLING] recovery fail-closed — cycle identity ambiguous", {
      billingAttemptId,
      liveNextBillingDate: selection.nextBillingDate?.toISOString() ?? null,
      reason: historical.reason,
      selectionId: selection.id,
      source,
    });
    // Refused payment must not become a silent no-follow-up: alert + leave claim
    // for RO reconciliation (class 6 / ambiguous). Do not invent a cycle via NBD.
    captureTechnicalError(
      new Error(
        `recovery_fail_closed_cycle_identity: ${historical.reason}`,
      ),
      {
        billingAttemptId,
        errorCode: "recovery_fail_closed_cycle_identity",
        liveNextBillingDate: selection.nextBillingDate?.toISOString() ?? null,
        reason: historical.reason,
        selectionId: selection.id,
        shop: selection.shop,
        source: "payment_recovery",
        subscriptionContractId: selection.subscriptionContractId,
      },
    );
    return { action: "ignored_resume" };
  }

  const shopifyCycleIndex = historical.shopifyCycleIndex;
  const cycleSnapshot = cycles.find(
    (cycle) => cycle.cycleIndex === shopifyCycleIndex,
  );

  if (!cycleSnapshot) {
    console.log("[BILLING] recovery fail-closed — resolved cycle missing", {
      billingAttemptId,
      selectionId: selection.id,
      shopifyCycleIndex,
      source,
    });
    captureTechnicalError(
      new Error(
        `recovery_fail_closed_cycle_missing: c${shopifyCycleIndex}`,
      ),
      {
        billingAttemptId,
        errorCode: "recovery_fail_closed_cycle_missing",
        selectionId: selection.id,
        shop: selection.shop,
        shopifyCycleIndex,
        source: "payment_recovery",
        subscriptionContractId: selection.subscriptionContractId,
      },
    );
    return { action: "ignored_resume" };
  }

  // A later successful payment on this same attempt / cycle must not open recovery.
  if (cycleSnapshot.successfulAttempts.length > 0) {
    const paidBySameAttempt = billingAttemptId
      ? cycleSnapshot.successfulAttempts.some(
          (attempt) => attempt.id === billingAttemptId,
        )
      : false;
    console.log("[BILLING] recovery skipped — cycle already paid on Shopify", {
      billingAttemptId,
      paidBySameAttempt,
      selectionId: selection.id,
      shopifyCycleIndex,
      source,
      successfulAttempts: cycleSnapshot.successfulAttempts.length,
    });
    return { action: "ignored_resume" };
  }

  const billingCycleKey = buildBillingCycleKeyFromShopifyCycle(
    selection.id,
    shopifyCycleIndex,
  );

  // Always converge claim on confirmed failure (incl. duplicate webhooks / stuck submitted).
  await reconcileBillingCycleClaimOnConfirmedFailure({
    billingAttemptId,
    billingCycleKey,
    errorMessage,
    selectionId: selection.id,
  });

  const existing = await db.subscriptionPaymentRecovery.findUnique({
    where: {
      subscriptionMealSelectionId_billingCycleKey: {
        billingCycleKey,
        subscriptionMealSelectionId: selection.id,
      },
    },
  });

  if (isRecoveryFailureAlreadyRecorded(existing, billingAttemptId)) {
    return { action: "duplicate_ignored" };
  }

  if (
    billingAttemptId &&
    selection.lastBillingAttemptId === billingAttemptId &&
    selection.lastBillingAttemptStatus === "failure" &&
    !existing
  ) {
    return { action: "duplicate_ignored" };
  }

  await db.subscriptionMealSelection.update({
    data: {
      lastBillingAttemptAt: new Date(),
      lastBillingAttemptError: errorMessage,
      lastBillingAttemptId: billingAttemptId,
      lastBillingAttemptStatus: "failure",
    },
    where: { id: selection.id },
  });

  const dueBillingDate =
    historical.billingCycleDueAt ??
    (cycleSnapshot.billingAttemptExpectedDate
      ? new Date(cycleSnapshot.billingAttemptExpectedDate)
      : null);

  const recovery = await scheduleRecoveryAfterFailure({
    admin,
    billingCycleKey,
    billingResult: {
      attemptId: billingAttemptId,
      errorCode,
      errorMessage,
      orderId: null,
      paymentAt: null,
      status: "failure",
    },
    dueBillingDate,
    selection,
  });

  console.log("[BILLING] recovery_scheduled", {
    billingAttemptId,
    billingCycleKey,
    failureCount: recovery?.failureCount ?? null,
    identitySource: historical.source,
    nextRetryAt: recovery?.nextRetryAt?.toISOString() ?? null,
    recoveryStatus: recovery?.status ?? null,
    selectionId: selection.id,
    shopifyCycleIndex,
    source,
  });

  return { action: "recovery_scheduled", recovery };
};

export type RecoveryDiagnosticBranch =
  | "contract_sync_error"
  | "cycle_claim_blocks_retry"
  | "incident_billing_hold"
  | "normal_skip"
  | "pending"
  | "prior_payment_unconfirmed"
  | "recovered"
  | "retry_start"
  | "skipped_inactive"
  | "skipped_missing_payment_method"
  | "skipped_payment_method_read_error"
  | "skipped_resume"
  | "stale_restore"
  | "terminal_contract"
  | "terminal_failure";

export type RecoverySkipReason = "contract_sync_error" | "terminal_contract";

const EMPTY_RECOVERY_SKIP_REASONS = (): Record<RecoverySkipReason, number> => ({
  contract_sync_error: 0,
  terminal_contract: 0,
});

export type RecoveryDiagnosticItem = {
  branch: RecoveryDiagnosticBranch;
  failureCount: number;
  lastBillingAttemptId: string | null;
  lastBillingAttemptStatus: string | null;
  nextRetryAt: string | null;
  recoveryStatusBefore: string;
  selectionId: string;
};

export type RecoveryWorkerSummary = {
  diagnostics: RecoveryDiagnosticItem[];
  errors: number;
  paused: number;
  processed: number;
  recovered: number;
  retried: number;
  skipped: number;
  skipReasons: Record<RecoverySkipReason, number>;
};

export const isSelectionOwnedByRecoveryRetry = (
  recovery: { status: string } | null | undefined,
) => {
  if (!recovery) {
    return false;
  }

  return (
    recovery.status === RECOVERY_STATUS.RETRY_SCHEDULED ||
    recovery.status === RECOVERY_STATUS.PROCESSING ||
    recovery.status === RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED ||
    recovery.status === RECOVERY_STATUS.EMAIL_SEND_FAILED
  );
};

const pushRecoveryDiagnostic = (
  summary: RecoveryWorkerSummary,
  item: RecoveryDiagnosticItem,
) => {
  summary.diagnostics.push(item);
};

export const reconcileSelectionBillingAttemptState = async ({
  admin,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  selection: SubscriptionMealSelection;
}) => {
  const activeRecovery = await getActiveRecoveryForSelection(selection.id);

  if (isSelectionOwnedByRecoveryRetry(activeRecovery)) {
    console.log(
      "[paymentRecovery] normal worker skipped due to active recovery",
      {
        failureCount: activeRecovery?.failureCount ?? null,
        recoveryStatus: activeRecovery?.status ?? null,
        selectionId: selection.id,
        source: "cron_reconcile",
      },
    );
    return selection;
  }

  if (!selection.lastBillingAttemptId) {
    return selection;
  }

  const attempt = await fetchShopifyBillingAttempt(
    admin,
    selection.lastBillingAttemptId,
  );
  const { errorCode, errorMessage, status } = resolveBillingAttemptStatus(
    [],
    attempt,
  );
  const orderId = attempt?.order?.id ?? null;

  if (
    status === "submitted" ||
    (status === "unknown" && !attempt?.completedAt)
  ) {
    console.log("[BILLING] pending", {
      attemptId: selection.lastBillingAttemptId,
      selectionId: selection.id,
      source: "cron_reconcile",
    });
    return selection;
  }

  if (status === "success" && orderId) {
    if (selection.lastBillingAttemptStatus === "success") {
      console.log("[BILLING] duplicate_webhook_ignored", {
        attemptId: selection.lastBillingAttemptId,
        selectionId: selection.id,
        source: "cron_reconcile",
      });
      return selection;
    }

    await db.subscriptionMealSelection.update({
      data: {
        lastBillingAttemptAt: new Date(),
        lastBillingAttemptError: null,
        lastBillingAttemptId: selection.lastBillingAttemptId,
        lastBillingAttemptStatus: "success",
      },
      where: { id: selection.id },
    });

    if (!isResumeRenewalOrder(selection)) {
      const claimForAttempt = selection.lastBillingAttemptId
        ? await findBillingCycleClaimByBillingAttemptId({
            billingAttemptId: selection.lastBillingAttemptId,
            selectionId: selection.id,
          })
        : null;
      await closeRecoveryOnSuccessfulOrder({
        billingCycleKey: claimForAttempt?.billingCycleKey ?? null,
        orderId,
        selectionId: selection.id,
      });
    }

    console.log("[BILLING] succeeded", {
      attemptId: selection.lastBillingAttemptId,
      orderId,
      selectionId: selection.id,
      source: "cron_reconcile",
    });

    return db.subscriptionMealSelection.findUnique({
      where: { id: selection.id },
    });
  }

  if (status === "failure" || (status === "unknown" && attempt?.completedAt)) {
    const result = await processBillingAttemptFailure({
      admin,
      billingAttemptId: selection.lastBillingAttemptId,
      errorCode,
      errorMessage:
        errorMessage ?? "Le paiement de l’abonnement a échoué.",
      selection,
      source: "cron_reconcile",
    });

    if (result.action === "duplicate_ignored") {
      console.log("[BILLING] duplicate_webhook_ignored", {
        attemptId: selection.lastBillingAttemptId,
        selectionId: selection.id,
        source: "cron_reconcile",
      });
    } else if (result.action === "recovery_scheduled") {
      console.log("[BILLING] recovery_scheduled", {
        attemptId: selection.lastBillingAttemptId,
        failureCount: result.recovery?.failureCount ?? null,
        nextRetryAt: result.recovery?.nextRetryAt?.toISOString() ?? null,
        selectionId: selection.id,
        source: "cron_reconcile",
      });
    } else {
      console.log("[BILLING] failed", {
        attemptId: selection.lastBillingAttemptId,
        errorCode,
        errorMessage,
        selectionId: selection.id,
        source: "cron_reconcile",
      });
    }

    return db.subscriptionMealSelection.findUnique({
      where: { id: selection.id },
    });
  }

  return selection;
};

export const holdUnconfirmedAutomaticBilling = async ({
  billingResult,
  selection,
}: {
  billingResult: TriggerBillingAttemptResult;
  selection: SubscriptionMealSelection;
}) => {
  const claim = billingResult.attemptId
    ? await findBillingCycleClaimByBillingAttemptId({
        billingAttemptId: billingResult.attemptId,
        selectionId: selection.id,
      })
    : null;

  if (!claim?.billingCycleKey) {
    captureTechnicalError(
      new Error("unconfirmed_billing_without_claim"),
      {
        attemptId: billingResult.attemptId,
        errorCode: "unconfirmed_billing_without_claim",
        selectionId: selection.id,
        source: "payment_recovery",
      },
    );
    return;
  }

  const existing = await db.subscriptionPaymentRecovery.findUnique({
    where: {
      subscriptionMealSelectionId_billingCycleKey: {
        billingCycleKey: claim.billingCycleKey,
        subscriptionMealSelectionId: selection.id,
      },
    },
  });

  const data = {
    lastBillingAttemptId:
      billingResult.attemptId ?? existing?.lastBillingAttemptId ?? null,
    lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
    lastErrorMessage:
      billingResult.errorMessage ??
      "Paiement en cours ou résultat incertain.",
    nextRetryAt: null,
    recoveryAnchorAt:
      existing?.recoveryAnchorAt ?? claim.billingCycleDueAt ?? null,
    status: RECOVERY_STATUS.PROCESSING,
  };

  if (existing) {
    if (
      existing.status === RECOVERY_STATUS.RECOVERED ||
      existing.status === RECOVERY_STATUS.FINAL_FAILED
    ) {
      return;
    }
    await db.subscriptionPaymentRecovery.update({
      data,
      where: { id: existing.id },
    });
    return;
  }

  await db.subscriptionPaymentRecovery.create({
    data: {
      ...data,
      billingCycleKey: claim.billingCycleKey,
      failureCount: 0,
      shop: selection.shop,
      subscriptionMealSelectionId: selection.id,
    },
  });
};

export const handleAutomaticBillingFailure = async ({
  admin,
  billingResult,
  selection,
}: {
  admin: ShopifyAdminGraphql;
  billingResult: TriggerBillingAttemptResult;
  selection: SubscriptionMealSelection;
}) => {
  if (billingResult.orderId) {
    return;
  }

  if (billingResult.status === "unknown") {
    await holdUnconfirmedAutomaticBilling({ billingResult, selection });
    return;
  }

  if (billingResult.status !== "failure") {
    return;
  }

  if (isResumeRenewalOrder(selection)) {
    return;
  }

  await processBillingAttemptFailure({
    admin,
    billingAttemptId: billingResult.attemptId,
    errorCode: billingResult.errorCode,
    errorMessage:
      billingResult.errorMessage ?? "Le paiement de l’abonnement a échoué.",
    selection,
    source: "cron",
  });
};

export const finalizeRecoveryAfterScheduledResume = async ({
  now = new Date(),
  selectionId,
}: {
  now?: Date;
  selectionId: string;
}) => {
  const selection = await db.subscriptionMealSelection.findUnique({
    where: { id: selectionId },
  });
  if (!selection) {
    return { closed: 0, reason: "missing_selection" as const };
  }

  const recoveries = await db.subscriptionPaymentRecovery.findMany({
    where: {
      status: {
        in: [...ACTIVE_RECOVERY_STATUSES, RECOVERY_STATUS.FINAL_FAILED],
      },
      subscriptionMealSelectionId: selectionId,
    },
  });

  if (recoveries.length === 0) {
    return { closed: 0, reason: "none" as const };
  }

  let closed = 0;
  for (const recovery of recoveries) {
    if (
      recovery.shop !== selection.shop ||
      recovery.subscriptionMealSelectionId !== selection.id
    ) {
      console.log("[portal-resume] skip recovery close — association mismatch", {
        recoveryId: recovery.id,
        selectionId,
      });
      continue;
    }

    if (recovery.status === RECOVERY_STATUS.PROCESSING) {
      console.log("[portal-resume] skip recovery close — payment still processing", {
        recoveryId: recovery.id,
        selectionId,
      });
      continue;
    }

    if (
      recovery.status === RECOVERY_STATUS.FINAL_FAILED &&
      recovery.finalizationReason ===
        RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME
    ) {
      if (recovery.nextRetryAt) {
        await db.subscriptionPaymentRecovery.update({
          data: { nextRetryAt: null },
          where: { id: recovery.id },
        });
      }
      closed += 1;
      continue;
    }

    const claim = await db.subscriptionBillingCycleClaim.findUnique({
      where: {
        subscriptionMealSelectionId_billingCycleKey: {
          billingCycleKey: recovery.billingCycleKey,
          subscriptionMealSelectionId: selection.id,
        },
      },
    });

    if (
      claim &&
      (claim.shop !== selection.shop ||
        claim.subscriptionMealSelectionId !== selection.id ||
        claim.billingCycleKey !== recovery.billingCycleKey)
    ) {
      console.log("[portal-resume] skip recovery close — claim association mismatch", {
        recoveryId: recovery.id,
        selectionId,
      });
      continue;
    }

    if (claim?.status === "succeeded" && claim.shopifyOrderId) {
      await closeRecoveryOnSuccessfulOrder({
        billingCycleKey: recovery.billingCycleKey,
        orderId: claim.shopifyOrderId,
        selectionId: selection.id,
      });
      continue;
    }

    if (
      claim?.status === "uncertain" ||
      claim?.status === "submitted" ||
      claim?.status === "claimed"
    ) {
      console.log("[portal-resume] skip recovery close — payment not confirmed failed", {
        claimStatus: claim.status,
        recoveryId: recovery.id,
        selectionId,
      });
      continue;
    }

    if (recovery.recoveryAnchorAt && claim?.billingCycleDueAt) {
      const stored = resolveRecoveryAnchorAt({
        claimBillingCycleDueAt: recovery.recoveryAnchorAt,
      });
      const fromClaim = resolveRecoveryAnchorAt({
        claimBillingCycleDueAt: claim.billingCycleDueAt,
      });
      if (
        stored.ok &&
        fromClaim.ok &&
        stored.anchorAt.getTime() !== fromClaim.anchorAt.getTime()
      ) {
        console.log("[portal-resume] skip recovery close — anchors diverge", {
          claimDue: fromClaim.anchorAt.toISOString(),
          recoveryAnchorAt: stored.anchorAt.toISOString(),
          recoveryId: recovery.id,
          selectionId,
        });
        continue;
      }
    }

    await db.subscriptionPaymentRecovery.update({
      data: {
        failureCount: recovery.failureCount,
        finalizationReason: RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME,
        finalizedAt: recovery.finalizedAt ?? now,
        nextRetryAt: null,
        recoveryAnchorAt:
          recovery.recoveryAnchorAt ?? claim?.billingCycleDueAt ?? null,
        status: RECOVERY_STATUS.FINAL_FAILED,
      },
      where: { id: recovery.id },
    });
    closed += 1;
  }

  console.log("[portal-resume] schedule_only recovery finalized", {
    closed,
    selectionId,
  });
  return { closed, reason: "finalized" as const };
};

export const closeRecoveryOnSuccessfulOrder = async ({
  billingCycleKey = null,
  orderId,
  selectionId,
}: {
  /** When known, only close the recovery for the cycle actually paid. */
  billingCycleKey?: string | null;
  orderId: string;
  selectionId: string;
}) => {
  const openRecoveries = await db.subscriptionPaymentRecovery.findMany({
    where: {
      ...(billingCycleKey ? { billingCycleKey } : {}),
      status: { in: [...ACTIVE_RECOVERY_STATUSES, RECOVERY_STATUS.FINAL_FAILED] },
      subscriptionMealSelectionId: selectionId,
    },
  });

  if (openRecoveries.length === 0) {
    if (billingCycleKey) {
      console.log(
        "[paymentRecovery] no open recovery for paid cycle — left other cycles untouched",
        { billingCycleKey, orderId, selectionId },
      );
    }
    return;
  }

  if (!billingCycleKey && openRecoveries.length > 1) {
    console.log(
      "[paymentRecovery] closeRecovery ambiguous without billingCycleKey — fail-closed, no mass close",
      {
        orderId,
        openRecoveryKeys: openRecoveries.map((recovery) => recovery.billingCycleKey),
        selectionId,
      },
    );
    captureTechnicalError(
      new Error(
        "recovery_fail_closed_close_ambiguous: multiple open recoveries without billingCycleKey",
      ),
      {
        errorCode: "recovery_fail_closed_close_ambiguous",
        openRecoveryKeys: openRecoveries.map((recovery) => recovery.billingCycleKey),
        orderId,
        selectionId,
        source: "payment_recovery",
      },
    );
    return;
  }

  const updateResult = await db.subscriptionPaymentRecovery.updateMany({
    data: {
      finalizedAt: new Date(),
      lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.PAID,
      nextRetryAt: null,
      status: RECOVERY_STATUS.RECOVERED,
    },
    where: {
      id: { in: openRecoveries.map((recovery) => recovery.id) },
      status: { not: RECOVERY_STATUS.RECOVERED },
    },
  });

  console.log("[paymentRecovery] recovery closed after successful order", {
    billingCycleKey,
    orderId,
    recoveredCount: updateResult.count,
    selectionId,
  });

  if (updateResult.count === 0) {
    return;
  }

  const closedRecoveryIds = openRecoveries.map((recovery) => recovery.id);
  const shop = openRecoveries[0]?.shop;

  if (!shop) {
    return;
  }

  try {
    await ensureAndProcessEmailEventImmediately({
      backfillStamp: (event) =>
        backfillPaymentRecoveredStampFromSentEvent({
          event,
          recoveryIds: closedRecoveryIds,
        }),
      input: {
        eventType: EMAIL_EVENT_TYPE.PAYMENT_RECOVERED,
        idempotencyKey: buildPaymentRecoveredEmailEventIdempotencyKey(
          selectionId,
          orderId,
        ),
        metaJson: buildPaymentRecoveredEmailEventMetaJson({
          orderId,
          recoveryIds: closedRecoveryIds,
        }),
        referenceId: selectionId,
        referenceType: EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_SELECTION,
        shop,
      },
    });
  } catch (error) {
    console.log("[paymentRecovery] payment-recovered EmailEvent failed", {
      error: error instanceof Error ? error.message : error,
      orderId,
      selectionId,
    });
  }
};

/**
 * Legacy sync sender kept after EmailEvent cutover (payment_recovered outbox).
 * Active path: closeRecoveryOnSuccessfulOrder → ensureAndProcessEmailEventImmediately.
 * Exported so the helper remains callable without being dead code; do not re-wire
 * into closeRecoveryOnSuccessfulOrder (would double-send).
 */
export const trySendMileyoPaymentRecoveredEmail = async ({
  orderId,
  recoveries,
  selectionId,
}: {
  orderId: string;
  recoveries: {
    id: string;
    paymentRecoveredEmailSentAt: Date | null;
  }[];
  selectionId: string;
}) => {
  const alreadySentAt =
    recoveries.find((recovery) => recovery.paymentRecoveredEmailSentAt)
      ?.paymentRecoveredEmailSentAt ?? null;

  const selection = await db.subscriptionMealSelection.findUnique({
    where: { id: selectionId },
  });

  if (!selection) {
    console.log("[paymentRecovery] mileyo payment-recovered email skipped", {
      reason: "selection_missing",
      selectionId,
    });
    return;
  }

  const order = await db.boxOrder.findUnique({
    select: { customerEmail: true, customerName: true },
    where: {
      shop_shopifyOrderId: {
        shop: selection.shop,
        shopifyOrderId: selection.shopifyOrderId,
      },
    },
  });

  const { customerName, recipient } = resolvePaymentEmailRecipient(
    selection,
    order,
  );

  const eligible = shouldSendPaymentRecoveredEmail({
    hasRealTransition: true,
    hasRecipient: Boolean(recipient),
    paymentRecoveredEmailSentAt: alreadySentAt,
    transactionalEmailsEnabled: isMileyoTransactionalEmailEnabled(),
  });

  if (!eligible || !recipient) {
    console.log("[paymentRecovery] mileyo payment-recovered email skipped", {
      alreadySent: Boolean(alreadySentAt),
      flagEnabled: isMileyoTransactionalEmailEnabled(),
      hasRecipient: Boolean(recipient),
      recoveryIds: recoveries.map((recovery) => recovery.id),
      selectionId,
    });
    return;
  }

  const primaryRecoveryId = recoveries[0]?.id ?? null;

  const result = await sendEmail({
    data: buildPaymentRecoveredEmailData({
      customerName,
      orderId,
      portalUrl: buildSubscriptionPortalUrl({ shop: selection.shop }),
      recoveryId: primaryRecoveryId,
      subscriptionContractId: selection.subscriptionContractId,
    }),
    subject: "Votre paiement Mileyo est confirmé",
    template: "payment-recovered",
    to: recipient,
  });

  if (!result.ok) {
    console.log("[paymentRecovery] mileyo payment-recovered email send failed", {
      message: result.message,
      reason: result.reason,
      selectionId,
    });
    return;
  }

  const sentAt = new Date();

  await db.subscriptionPaymentRecovery.updateMany({
    data: { paymentRecoveredEmailSentAt: sentAt },
    where: { id: { in: recoveries.map((recovery) => recovery.id) } },
  });

  console.log("[paymentRecovery] mileyo payment-recovered email sent", {
    emailId: result.id,
    orderId,
    recoveryIds: recoveries.map((recovery) => recovery.id),
    selectionId,
    to: recipient.email,
  });
};

export type ProcessDueRecoveryRetriesOptions = {
  now?: Date;
  selectionId?: string;
};

export const resolveRecoveryWorkerNow = (
  options?: ProcessDueRecoveryRetriesOptions,
) => options?.now ?? new Date();

export const buildDueRecoveryRetriesWhere = ({
  now,
  selectionId,
  shop,
}: {
  now: Date;
  selectionId?: string;
  shop: string;
}) => ({
  shop,
  ...(selectionId ? { subscriptionMealSelectionId: selectionId } : {}),
  OR: [
    {
      status: RECOVERY_STATUS.PROCESSING,
    },
    {
      nextRetryAt: { lte: now },
      status: {
        in: [
          RECOVERY_STATUS.RETRY_SCHEDULED,
          RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
          RECOVERY_STATUS.EMAIL_SEND_FAILED,
        ],
      },
    },
  ],
});

export const isRecoveryDueForNewAttempt = (
  recovery: {
    nextRetryAt: Date | null;
    status: string;
  },
  now: Date,
) => {
  const isRetryWindowOpen =
    recovery.nextRetryAt !== null &&
    recovery.nextRetryAt.getTime() <= now.getTime();

  if (!isRetryWindowOpen) {
    return false;
  }

  return (
    (
      [
        RECOVERY_STATUS.RETRY_SCHEDULED,
        RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
        RECOVERY_STATUS.EMAIL_SEND_FAILED,
      ] as string[]
    ).includes(recovery.status) ||
    recovery.status === RECOVERY_STATUS.PROCESSING
  );
};

const isRecoveryFailureAlreadyRecorded = (
  recovery: {
    failureCount: number;
    lastBillingAttemptId: string | null;
    status: string;
  } | null,
  billingAttemptId: string | null,
) => {
  if (!recovery || !billingAttemptId || recovery.failureCount <= 0) {
    return false;
  }

  if (recovery.lastBillingAttemptId !== billingAttemptId) {
    return false;
  }

  // Submitted retry still awaiting Shopify result — failure not persisted yet.
  return recovery.status !== RECOVERY_STATUS.PROCESSING;
};

const isTerminalAttemptAlreadyRecorded = (
  recovery: {
    failureCount: number;
    lastBillingAttemptId: string | null;
    status: string;
  },
  attemptId: string | null,
) => isRecoveryFailureAlreadyRecorded(recovery, attemptId);

const isBillingAttemptPending = (
  status: string,
  attempt: Awaited<ReturnType<typeof fetchShopifyBillingAttempt>>,
) =>
  status === "submitted" ||
  (status === "unknown" && Boolean(attempt?.id) && !attempt?.completedAt);

const isBillingAttemptTerminal = (
  status: string,
  attempt: Awaited<ReturnType<typeof fetchShopifyBillingAttempt>>,
) => status === "failure" || (status === "unknown" && Boolean(attempt?.completedAt));

const recordRecoveryRetryFailureOutcome = async ({
  attemptId,
  recoveryId,
  selectionId,
  summary,
  updated,
}: {
  attemptId: string | null;
  recoveryId: string;
  selectionId: string;
  summary: RecoveryWorkerSummary;
  updated: Awaited<ReturnType<typeof scheduleRecoveryAfterFailure>>;
}) => {
  if (updated?.status === RECOVERY_STATUS.FINAL_FAILED) {
    summary.paused += 1;
    return;
  }

  if (updated) {
    if (attemptId) {
      await db.subscriptionMealSelection.update({
        data: {
          lastBillingAttemptAt: updated.lastFailureAt ?? new Date(),
          lastBillingAttemptError: updated.lastErrorMessage,
          lastBillingAttemptId: attemptId,
          lastBillingAttemptStatus: "failure",
        },
        where: { id: selectionId },
      });
    }

    console.log("[paymentRecovery] retry failure handled", {
      attemptId,
      failureCount: updated.failureCount,
      nextRetryAt: updated.nextRetryAt?.toISOString() ?? null,
      recoveryId,
      recoveryStatus: updated.status,
      selectionId,
    });
    return;
  }

  summary.errors += 1;
  console.error("[paymentRecovery] retry failure not persisted", {
    attemptId,
    recoveryId,
    selectionId,
  });
};

export const processDueRecoveryRetries = async (
  shop: string,
  admin: ShopifyAdminGraphql,
  options?: ProcessDueRecoveryRetriesOptions,
): Promise<RecoveryWorkerSummary> => {
  const summary: RecoveryWorkerSummary = {
    diagnostics: [],
    errors: 0,
    paused: 0,
    processed: 0,
    recovered: 0,
    retried: 0,
    skipped: 0,
    skipReasons: EMPTY_RECOVERY_SKIP_REASONS(),
  };

  const now = resolveRecoveryWorkerNow(options);

  const postponedOpenRecoveries = await db.subscriptionPaymentRecovery.findMany({
    include: { subscriptionMealSelection: true },
    where: {
      shop,
      nextRetryAt: { gt: now },
      status: {
        in: [
          RECOVERY_STATUS.RETRY_SCHEDULED,
          RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
          RECOVERY_STATUS.EMAIL_SEND_FAILED,
        ],
      },
      ...(options?.selectionId
        ? { subscriptionMealSelectionId: options.selectionId }
        : {}),
    },
  });
  for (const postponed of postponedOpenRecoveries) {
    const cycleIndex = extractShopifyCycleIndexFromBillingKey(
      postponed.billingCycleKey,
    );
    const claim =
      cycleIndex == null
        ? null
        : await findBillingCycleClaimByShopifyCycle(
            postponed.subscriptionMealSelectionId,
            cycleIndex,
          );
    const due = claim?.billingCycleDueAt ?? postponed.recoveryAnchorAt ?? null;
    const anchor = resolveRecoveryAnchorAt({ claimBillingCycleDueAt: due });
    if (
      anchor.ok &&
      !isRecoveryBankWindowOpen({ anchorAt: anchor.anchorAt, now })
    ) {
      console.log(
        "[paymentRecovery] postponed recovery outside business window — not auto-finalized",
        {
          billingCycleKey: postponed.billingCycleKey,
          nextRetryAt: postponed.nextRetryAt?.toISOString() ?? null,
          recoveryId: postponed.id,
          selectionId: postponed.subscriptionMealSelectionId,
          shop,
        },
      );
      captureTechnicalError(
        new Error("postponed_recovery_outside_window"),
        {
          errorCode: "postponed_recovery_outside_window",
          recoveryId: postponed.id,
          selectionId: postponed.subscriptionMealSelectionId,
          shop,
          source: "payment_recovery",
        },
      );
    }
  }

  const divergentFinalizations = await db.subscriptionPaymentRecovery.findMany({
    include: { subscriptionMealSelection: true },
    where: {
      shop,
      status: RECOVERY_STATUS.FINAL_FAILED,
      NOT: {
        finalizationReason: {
          in: [
            RECOVERY_FINALIZATION_REASON.CONTRACT_CANCELLED,
            RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME,
          ],
        },
      },
      subscriptionMealSelection: {
        OR: [{ active: true }, { status: { not: "paused" } }],
      },
      ...(options?.selectionId
        ? { subscriptionMealSelectionId: options.selectionId }
        : {}),
    },
  });
  for (const recovery of divergentFinalizations) {
    await repairDivergentRecoveryFinalization({
      admin,
      recoveryId: recovery.id,
      selection: recovery.subscriptionMealSelection,
    });
  }

  const recoveries = await db.subscriptionPaymentRecovery.findMany({
    include: { subscriptionMealSelection: true },
    where: buildDueRecoveryRetriesWhere({
      now,
      selectionId: options?.selectionId,
      shop,
    }),
  });

  for (const recovery of recoveries) {
    const selection = recovery.subscriptionMealSelection;
    const recoveryStatusBefore = recovery.status;
    const diagnosticBase = {
      failureCount: recovery.failureCount,
      lastBillingAttemptId: recovery.lastBillingAttemptId,
      lastBillingAttemptStatus: selection.lastBillingAttemptStatus,
      nextRetryAt: recovery.nextRetryAt?.toISOString() ?? null,
      recoveryStatusBefore,
      selectionId: selection.id,
    };

    try {
      if (
        !selection.subscriptionContractId ||
        isResumeRenewalOrder(selection)
      ) {
        console.log("[paymentRecovery] skipped resume flow", {
          selectionId: selection.id,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "skipped_resume",
        });
        summary.skipped += 1;
        continue;
      }

      let workingRecovery = recovery;

      await repairDivergentRecoveryFinalization({
        admin,
        recoveryId: workingRecovery.id,
        selection,
      });

      if (
        isTerminalSubscriptionSelectionStatus(selection.status) &&
        workingRecovery.status !== RECOVERY_STATUS.PROCESSING
      ) {
        if (selection.status === "cancelled") {
          await closeOpenRecoveriesForCancelledSelection({
            selectionId: selection.id,
          });
        }
        console.log("[PAYMENT_RECOVERY] skipped terminal contract", {
          recoveryId: recovery.id,
          selectionId: selection.id,
          skipReason: "terminal_contract",
          status: selection.status,
          subscriptionContractId: selection.subscriptionContractId,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "terminal_contract",
        });
        summary.skipped += 1;
        summary.skipReasons.terminal_contract += 1;
        continue;
      }

      if (
        workingRecovery.status === RECOVERY_STATUS.PROCESSING &&
        workingRecovery.lastBillingAttemptId
      ) {
        const staleAttempt = await fetchShopifyBillingAttempt(
          admin,
          workingRecovery.lastBillingAttemptId,
        );
        const staleResolved = resolveBillingAttemptStatus([], staleAttempt);

        if (
          isBillingAttemptTerminal(staleResolved.status, staleAttempt) &&
          !isTerminalAttemptAlreadyRecorded(
            workingRecovery,
            workingRecovery.lastBillingAttemptId,
          )
        ) {
          const { errorCode, errorMessage, status } = staleResolved;

          console.log("[paymentRecovery] stale processing failure recorded", {
            attemptId: workingRecovery.lastBillingAttemptId,
            recoveryId: workingRecovery.id,
            selectionId: selection.id,
            status,
          });

          if (status !== "failure") {
            await db.subscriptionPaymentRecovery.update({
              data: {
                lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
                nextRetryAt: null,
                status: RECOVERY_STATUS.PROCESSING,
              },
              where: { id: workingRecovery.id },
            });
            summary.skipped += 1;
            continue;
          }

          const updatedRecovery = await scheduleRecoveryAfterFailure({
              admin,
              billingCycleKey: workingRecovery.billingCycleKey,
              billingResult: {
                attemptId: workingRecovery.lastBillingAttemptId,
                errorCode,
                errorMessage:
                  errorMessage ?? "Le paiement de l’abonnement a échoué.",
                orderId: null,
                paymentAt: null,
                status,
              },
              dueBillingDate: selection.nextBillingDate,
              selection,
            });

          if (updatedRecovery) {
            workingRecovery = {
              ...recovery,
              ...updatedRecovery,
            };
          }

          await db.subscriptionMealSelection.update({
            data: {
              lastBillingAttemptAt: new Date(),
              lastBillingAttemptError:
                errorMessage ?? "Le paiement de l’abonnement a échoué.",
              lastBillingAttemptId: workingRecovery.lastBillingAttemptId,
              lastBillingAttemptStatus: "failure",
            },
            where: { id: selection.id },
          });

          pushRecoveryDiagnostic(summary, {
            ...diagnosticBase,
            branch: "stale_restore",
          });
        }
      }

      const shouldStartNewAttempt = isRecoveryDueForNewAttempt(
        workingRecovery,
        now,
      );

      if (
        workingRecovery.status !== RECOVERY_STATUS.PROCESSING &&
        !shouldStartNewAttempt &&
        (!selection.active || selection.status !== "active")
      ) {
        console.log("[paymentRecovery] skipped inactive selection", {
          active: selection.active,
          selectionId: selection.id,
          status: selection.status,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "skipped_inactive",
        });
        summary.skipped += 1;
        continue;
      }

      summary.processed += 1;

      const nextAttemptNumber = workingRecovery.failureCount + 1;
      const nextIdempotencyKey = buildRecoveryBillingIdempotencyKey(
        selection.id,
        workingRecovery.billingCycleKey,
        nextAttemptNumber,
      );
      const previousAttemptId = workingRecovery.lastBillingAttemptId;
      let previousAttemptStatus: string | null = null;

      if (workingRecovery.lastBillingAttemptId) {
        const attempt = await fetchShopifyBillingAttempt(
          admin,
          workingRecovery.lastBillingAttemptId,
        );
        const orderId = attempt?.order?.id ?? null;

        if (orderId) {
          await closeRecoveryOnSuccessfulOrder({
            billingCycleKey: workingRecovery.billingCycleKey,
            orderId,
            selectionId: selection.id,
          });
          pushRecoveryDiagnostic(summary, {
            ...diagnosticBase,
            branch: "recovered",
          });
          summary.recovered += 1;
          continue;
        }

        const { errorCode, errorMessage, status } = resolveBillingAttemptStatus(
          [],
          attempt,
        );
        previousAttemptStatus = status;

        if (isBillingAttemptPending(status, attempt)) {
          await db.subscriptionPaymentRecovery.update({
            data: {
              nextRetryAt: null,
              status: RECOVERY_STATUS.PROCESSING,
            },
            where: { id: workingRecovery.id },
          });

          console.log("[paymentRecovery] retry pending", {
            attemptId: workingRecovery.lastBillingAttemptId,
            recoveryId: workingRecovery.id,
            selectionId: selection.id,
            status,
          });
          pushRecoveryDiagnostic(summary, {
            ...diagnosticBase,
            branch: "pending",
          });
          summary.skipped += 1;
          continue;
        }

        if (isBillingAttemptTerminal(status, attempt)) {
          const alreadyRecorded = isTerminalAttemptAlreadyRecorded(
            workingRecovery,
            workingRecovery.lastBillingAttemptId,
          );

          if (alreadyRecorded) {
            if (!shouldStartNewAttempt) {
              console.log("[paymentRecovery] waiting for next retry window", {
                nextRetryAt: workingRecovery.nextRetryAt?.toISOString() ?? null,
                recoveryId: workingRecovery.id,
                selectionId: selection.id,
              });
              pushRecoveryDiagnostic(summary, {
                ...diagnosticBase,
                branch: "pending",
              });
              summary.skipped += 1;
              continue;
            }

            // Historical stuck submitted claims: converge before key rotation.
            if (status === "failure") {
              await reconcileBillingCycleClaimOnConfirmedFailure({
                billingAttemptId: workingRecovery.lastBillingAttemptId,
                billingCycleKey: workingRecovery.billingCycleKey,
                errorMessage:
                  errorMessage ?? "Le paiement de l’abonnement a échoué.",
                selectionId: selection.id,
              });
            }
          } else {
            console.log("[paymentRecovery] retry terminal failure", {
              attemptId: workingRecovery.lastBillingAttemptId,
              errorCode,
              errorMessage,
              recoveryId: workingRecovery.id,
              selectionId: selection.id,
              status,
            });

            const updated = await scheduleRecoveryAfterFailure({
              admin,
              billingCycleKey: workingRecovery.billingCycleKey,
              billingResult: {
                attemptId: workingRecovery.lastBillingAttemptId,
                errorCode,
                errorMessage,
                orderId: null,
                paymentAt: null,
                status,
              },
              dueBillingDate: selection.nextBillingDate,
              selection,
            });

            await recordRecoveryRetryFailureOutcome({
              attemptId: workingRecovery.lastBillingAttemptId,
              recoveryId: workingRecovery.id,
              selectionId: selection.id,
              summary,
              updated,
            });
            pushRecoveryDiagnostic(summary, {
              ...diagnosticBase,
              branch: "terminal_failure",
            });
            continue;
          }
        }
      } else if (!shouldStartNewAttempt) {
        console.log("[paymentRecovery] recovery not due for new attempt", {
          nextRetryAt: workingRecovery.nextRetryAt?.toISOString() ?? null,
          recoveryId: workingRecovery.id,
          selectionId: selection.id,
          status: workingRecovery.status,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "pending",
        });
        summary.skipped += 1;
        continue;
      }

      // PROD-HARDENING-2A: verify Shopify before any new recovery charge.
      // Do not reuse getSelectionSkipReason — PAUSED must still allow dunning retries.
      // P2 (separate): never auto-activate a voluntarily PAUSED contract; do not
      // charge while paused without an explicit product rule. This slice never
      // calls subscriptionContractActivate.
      let billableSelection = selection;

      try {
        const syncResult = await syncSubscriptionContractState({
          admin,
          shop,
          source: "cron",
          subscriptionContractId: selection.subscriptionContractId,
        });

        if (
          syncResult.action === "error" ||
          (syncResult.action === "skipped" &&
            syncResult.reason === "unsupported_shopify_status")
        ) {
          console.log(
            "[PAYMENT_RECOVERY] recovery retry blocked — contract sync failed",
            {
              error: syncResult.reason,
              recoveryId: workingRecovery.id,
              selectionId: selection.id,
              shop,
              skipReason: "contract_sync_error",
              subscriptionContractId: selection.subscriptionContractId,
              syncAction: syncResult.action,
            },
          );
          pushRecoveryDiagnostic(summary, {
            ...diagnosticBase,
            branch: "contract_sync_error",
          });
          summary.skipped += 1;
          summary.skipReasons.contract_sync_error += 1;
          continue;
        }

        if (syncResult.selection) {
          billableSelection = syncResult.selection;
        }
      } catch (error) {
        console.log(
          "[PAYMENT_RECOVERY] recovery retry blocked — contract sync failed",
          {
            error: error instanceof Error ? error.message : error,
            recoveryId: workingRecovery.id,
            selectionId: selection.id,
            shop,
            skipReason: "contract_sync_error",
            subscriptionContractId: selection.subscriptionContractId,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "contract_sync_error",
        });
        summary.skipped += 1;
        summary.skipReasons.contract_sync_error += 1;
        continue;
      }

      if (
        billableSelection.status === "cancelled" &&
        workingRecovery.status === RECOVERY_STATUS.PROCESSING
      ) {
        summary.skipped += 1;
        continue;
      }

      if (isTerminalSubscriptionSelectionStatus(billableSelection.status)) {
        if (billableSelection.status === "cancelled") {
          await closeOpenRecoveriesForCancelledSelection({
            selectionId: billableSelection.id,
          });
        }
        console.log("[PAYMENT_RECOVERY] skipped terminal contract", {
          recoveryId: workingRecovery.id,
          selectionId: billableSelection.id,
          skipReason: "terminal_contract",
          source: "post_sync",
          status: billableSelection.status,
          subscriptionContractId: billableSelection.subscriptionContractId,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "terminal_contract",
        });
        summary.skipped += 1;
        summary.skipReasons.terminal_contract += 1;
        continue;
      }

      if (!billableSelection.subscriptionContractId) {
        console.log("[paymentRecovery] skipped resume flow", {
          selectionId: billableSelection.id,
          source: "post_sync_missing_contract",
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "skipped_resume",
        });
        summary.skipped += 1;
        continue;
      }

      if (
        isSubscriptionBillingIncidentHeld(
          billableSelection.subscriptionContractId,
        )
      ) {
        console.log("[paymentRecovery] skipped — incident billing hold", {
          recoveryId: workingRecovery.id,
          selectionId: billableSelection.id,
          subscriptionContractId: billableSelection.subscriptionContractId,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "incident_billing_hold",
        });
        summary.skipped += 1;
        continue;
      }

      // Fail-closed: never mint a parallel Shopify key while a prior attempt may
      // still have succeeded (unknown / in-flight / paid).
      if (
        previousAttemptStatus === "unknown" ||
        previousAttemptStatus === "submitted" ||
        billableSelection.lastBillingAttemptStatus === "unknown" ||
        billableSelection.lastBillingAttemptStatus === "success"
      ) {
        console.log(
          "[paymentRecovery] skipped — prior payment not confirmed failed",
          {
            lastBillingAttemptStatus:
              billableSelection.lastBillingAttemptStatus,
            previousAttemptStatus,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "prior_payment_unconfirmed",
        });
        summary.skipped += 1;
        continue;
      }

      const recoveryCycleIndex = extractShopifyCycleIndexFromBillingKey(
        workingRecovery.billingCycleKey,
      );
      if (recoveryCycleIndex == null) {
        console.log(
          "[paymentRecovery] skipped — recovery billingCycleKey has no cycleIndex",
          {
            billingCycleKey: workingRecovery.billingCycleKey,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "cycle_claim_blocks_retry",
        });
        summary.skipped += 1;
        continue;
      }

      const recoveryClaim = await findBillingCycleClaimByShopifyCycle(
        billableSelection.id,
        recoveryCycleIndex,
      );
      const dueFromClaim = recoveryClaim?.billingCycleDueAt ?? null;
      const storedAnchor = workingRecovery.recoveryAnchorAt ?? null;

      if (
        recoveryClaim &&
        (recoveryClaim.shop !== shop ||
          recoveryClaim.subscriptionMealSelectionId !== billableSelection.id ||
          recoveryClaim.billingCycleKey !== workingRecovery.billingCycleKey)
      ) {
        console.log(
          "[paymentRecovery] fail-closed — claim/recovery association mismatch",
          {
            billingCycleKey: workingRecovery.billingCycleKey,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          },
        );
        summary.skipped += 1;
        continue;
      }

      if (
        dueFromClaim &&
        storedAnchor &&
        dueFromClaim.getTime() !== storedAnchor.getTime()
      ) {
        const claimNormalized = resolveRecoveryAnchorAt({
          claimBillingCycleDueAt: dueFromClaim,
        });
        const storedNormalized = resolveRecoveryAnchorAt({
          claimBillingCycleDueAt: storedAnchor,
        });
        if (
          !claimNormalized.ok ||
          !storedNormalized.ok ||
          claimNormalized.anchorAt.getTime() !== storedNormalized.anchorAt.getTime()
        ) {
          console.log(
            "[paymentRecovery] fail-closed — recovery anchors diverge",
            {
              claimDue: dueFromClaim.toISOString(),
              recoveryAnchorAt: storedAnchor.toISOString(),
              recoveryId: workingRecovery.id,
              selectionId: billableSelection.id,
            },
          );
          captureTechnicalError(
            new Error("recovery_anchor_divergent"),
            {
              errorCode: "recovery_anchor_fail_closed",
              recoveryId: workingRecovery.id,
              selectionId: billableSelection.id,
              source: "payment_recovery",
            },
          );
          summary.skipped += 1;
          continue;
        }
      }

      let dueForRetry = dueFromClaim ?? storedAnchor;
      if (!dueForRetry) {
        try {
          const cycles = await fetchShopifyBillingCycles({
            admin,
            subscriptionContractId: billableSelection.subscriptionContractId,
          });
          const snapshot = cycles.find(
            (cycle) => cycle.cycleIndex === recoveryCycleIndex,
          );
          const fromBounds = resolveRecoveryAnchorAt({
            claimBillingCycleDueAt: null,
            cycleEndAt: snapshot?.cycleEndAt ?? null,
            cycleStartAt: snapshot?.cycleStartAt ?? null,
          });
          dueForRetry = fromBounds.ok ? fromBounds.anchorAt : null;
        } catch (error) {
          console.log("[paymentRecovery] skipped — cycles unreadable for retry", {
            error: error instanceof Error ? error.message : error,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          });
          pushRecoveryDiagnostic(summary, {
            ...diagnosticBase,
            branch: "cycle_claim_blocks_retry",
          });
          summary.skipped += 1;
          continue;
        }
      }

      const anchorResolution = resolveRecoveryAnchorAt({
        claimBillingCycleDueAt: dueForRetry,
      });
      if (!anchorResolution.ok) {
        console.log("[paymentRecovery] fail-closed — recovery anchor unresolved", {
          reason: anchorResolution.reason,
          recoveryId: workingRecovery.id,
          selectionId: billableSelection.id,
        });
        captureTechnicalError(
          new Error(`recovery_anchor_fail_closed: ${anchorResolution.reason}`),
          {
            errorCode: "recovery_anchor_fail_closed",
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
            source: "payment_recovery",
          },
        );
        await db.subscriptionPaymentRecovery.update({
          data: {
            lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
            lastErrorMessage: `Ancre recovery introuvable (${anchorResolution.reason}).`,
            nextRetryAt: new Date(now.getTime() + 60 * 60 * 1000),
          },
          where: { id: workingRecovery.id },
        });
        summary.skipped += 1;
        continue;
      }

      if (
        billableSelection.nextBillingDate &&
        billableSelection.nextBillingDate.getTime() >
          anchorResolution.anchorAt.getTime()
      ) {
        if (
          billableSelection.active &&
          isOpenRecoveryStatus(workingRecovery.status)
        ) {
          await finalizeRecoveryAfterScheduledResume({
            now,
            selectionId: billableSelection.id,
          });
        }
        console.log(
          "[paymentRecovery] skipped — recovery cycle superseded by later NBD",
          {
            liveNextBillingDate: billableSelection.nextBillingDate.toISOString(),
            recoveryAnchorAt: anchorResolution.anchorAt.toISOString(),
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "skipped_resume",
        });
        summary.skipped += 1;
        continue;
      }

      const bankWindowOpen = isRecoveryBankWindowOpen({
        anchorAt: anchorResolution.anchorAt,
        now,
      });

      if (!dueForRetry) {
        console.log(
          "[paymentRecovery] skipped — no immutable due for recovery cycle",
          {
            liveNextBillingDate:
              billableSelection.nextBillingDate?.toISOString() ?? null,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
            shopifyCycleIndex: recoveryCycleIndex,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "cycle_claim_blocks_retry",
        });
        summary.skipped += 1;
        continue;
      }

      // Gate BEFORE prepare/rotate/claim mutation — missing/revoked PM must not
      // rotate idempotency keys, open CLAIMED rows, or consume bank failureCount.
      // Temporary Shopify read errors are distinct from revoked cards.
      const paymentMethodAvailability =
        await inspectContractPaymentMethodForRecovery(
          admin,
          billableSelection.subscriptionContractId,
        );

      if (!bankWindowOpen && paymentMethodAvailability.kind === "available") {
        const finalized = await pauseAndFinalizeRecovery({
          admin,
          cause:
            workingRecovery.failureCount > 0
              ? "payment_final_failure"
              : "payment_method_unavailable",
          failureCount: workingRecovery.failureCount,
          lastDeadlineOutcome:
            workingRecovery.lastDeadlineOutcome ??
            RECOVERY_DEADLINE_OUTCOME.BANK_FAILED,
          reason: RECOVERY_FINALIZATION_REASON.LAST_DEADLINE_UNPAID,
          recoveryId: workingRecovery.id,
          selection: billableSelection,
        });
        if (finalized.ok) {
          summary.paused += 1;
        } else {
          summary.errors += 1;
        }
        continue;
      }

      if (paymentMethodAvailability.kind !== "available") {
        if (paymentMethodAvailability.kind === "temporary_read_error") {
          const nextWaitAt = new Date(now.getTime() + 60 * 60 * 1000);
          await db.subscriptionPaymentRecovery.update({
            data: {
              lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
              lastErrorMessage: paymentMethodAvailability.reason,
              nextRetryAt: nextWaitAt,
              recoveryAnchorAt: anchorResolution.anchorAt,
              status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
            },
            where: { id: workingRecovery.id },
          });
          pushRecoveryDiagnostic(summary, {
            ...diagnosticBase,
            branch: "skipped_payment_method_read_error",
          });
          summary.skipped += 1;
          continue;
        }

        await ensureUnpaidCycleRecoveryWithoutBankAttempt({
          admin,
          billingCycleKey: workingRecovery.billingCycleKey,
          lastErrorMessage: paymentMethodAvailability.reason,
          selection: billableSelection,
        });
        // failureCount intentionally unchanged — no bank attempt.
        if (!bankWindowOpen) {
          summary.paused += 1;
        }

        console.log("[paymentRecovery] skipped — payment method not usable", {
          failureCount: workingRecovery.failureCount,
          kind: paymentMethodAvailability.kind,
          reason: paymentMethodAvailability.reason,
          recoveryId: workingRecovery.id,
          selectionId: billableSelection.id,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "skipped_missing_payment_method",
        });
        summary.skipped += 1;
        continue;
      }

      const prepared = await prepareCanonicalCycleBilling({
        admin,
        checkoutShopifyOrderId: billableSelection.shopifyOrderId,
        nextBillingDate: dueForRetry,
        selectionId: billableSelection.id,
        shop,
        source: BILLING_CYCLE_CLAIM_SOURCE.RECOVERY,
        subscriptionContractId: billableSelection.subscriptionContractId,
      });

      if (
        (prepared.action === "proceed" || prepared.action === "already_paid") &&
        prepared.shopifyCycleIndex !== recoveryCycleIndex
      ) {
        console.log(
          "[paymentRecovery] fail-closed — gate resolved different cycle than recovery key",
          {
            gateCycleIndex: prepared.shopifyCycleIndex,
            recoveryCycleIndex,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          },
        );
        captureTechnicalError(
          new Error(
            `recovery_fail_closed_gate_mismatch: gate=c${prepared.shopifyCycleIndex} recovery=c${recoveryCycleIndex}`,
          ),
          {
            errorCode: "recovery_fail_closed_gate_mismatch",
            gateCycleIndex: prepared.shopifyCycleIndex,
            recoveryCycleIndex,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
            shop,
            source: "payment_recovery",
            subscriptionContractId: billableSelection.subscriptionContractId,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "cycle_claim_blocks_retry",
        });
        summary.skipped += 1;
        continue;
      }

      if (prepared.action === "already_paid") {
        console.log("[paymentRecovery] skipped — cycle already paid", {
          reason: prepared.reason,
          recoveryId: workingRecovery.id,
          selectionId: billableSelection.id,
          shopifyCycleIndex: prepared.shopifyCycleIndex,
        });
        if (prepared.cycle.successfulAttempts[0]?.orderId) {
          await closeRecoveryOnSuccessfulOrder({
            billingCycleKey: workingRecovery.billingCycleKey,
            orderId: prepared.cycle.successfulAttempts[0].orderId,
            selectionId: selection.id,
          });
          summary.recovered += 1;
        } else {
          summary.skipped += 1;
        }
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "cycle_claim_blocks_retry",
        });
        continue;
      }

      if (prepared.action === "block") {
        console.log("[paymentRecovery] skipped — canonical gate block", {
          reason: prepared.reason,
          recoveryId: workingRecovery.id,
          selectionId: billableSelection.id,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "cycle_claim_blocks_retry",
        });
        summary.skipped += 1;
        continue;
      }

      const shopifyCycleIndex = prepared.shopifyCycleIndex;

      // Re-check before idempotency rotation (avoid CLAIMED orphan if PM gone).
      const paymentMethodRecheck =
        await inspectContractPaymentMethodForRecovery(
          admin,
          billableSelection.subscriptionContractId,
        );
      if (paymentMethodRecheck.kind !== "available") {
        if (paymentMethodRecheck.kind === "temporary_read_error") {
          await db.subscriptionPaymentRecovery.update({
            data: {
              lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
              lastErrorMessage: paymentMethodRecheck.reason,
              nextRetryAt: new Date(now.getTime() + 60 * 60 * 1000),
              status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
            },
            where: { id: workingRecovery.id },
          });
        } else {
          await ensureUnpaidCycleRecoveryWithoutBankAttempt({
            admin,
            billingCycleKey: workingRecovery.billingCycleKey,
            lastErrorMessage: paymentMethodRecheck.reason,
            selection: billableSelection,
          });
        }
        console.log(
          "[paymentRecovery] skipped — payment method unusable on recheck",
          {
            kind: paymentMethodRecheck.kind,
            recoveryId: workingRecovery.id,
            selectionId: billableSelection.id,
          },
        );
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch:
            paymentMethodRecheck.kind === "temporary_read_error"
              ? "skipped_payment_method_read_error"
              : "skipped_missing_payment_method",
        });
        summary.skipped += 1;
        continue;
      }

      let retryIdempotencyKey = prepared.claim.idempotencyKey;
      let billingCycleClaimId = prepared.claim.id;

      if (prepared.claim.status === "failed") {
        const rotated = await rotateClaimIdempotencyKeyAfterConfirmedFailure({
          attemptNumber: nextAttemptNumber,
          claimId: prepared.claim.id,
          selectionId: billableSelection.id,
        });
        retryIdempotencyKey = rotated.idempotencyKey;
        billingCycleClaimId = rotated.id;
      }

      console.log("[paymentRecovery] retry starting", {
        failureCount: workingRecovery.failureCount,
        localStatus: billableSelection.status,
        newAttemptNumber: nextAttemptNumber,
        newIdempotencyKey: retryIdempotencyKey,
        previousAttemptId,
        previousAttemptStatus,
        recoveryId: workingRecovery.id,
        selectionId: billableSelection.id,
        shopifyCycleIndex,
      });
      pushRecoveryDiagnostic(summary, {
        ...diagnosticBase,
        branch: "retry_start",
      });

      await db.subscriptionPaymentRecovery.update({
        data: {
          nextRetryAt: null,
          status: RECOVERY_STATUS.PROCESSING,
        },
        where: { id: workingRecovery.id },
      });

      const billingResult = await triggerSubscriptionBillingAttempt({
        admin,
        billingCycle: prepared.cycle,
        billingCycleClaimId,
        dueBillingDate: dueForRetry,
        idempotencyKey: retryIdempotencyKey,
        selectionId: billableSelection.id,
        shop,
        shopifyCycleIndex,
        subscriptionContractId: billableSelection.subscriptionContractId,
      });

      summary.retried += 1;

      if (billingResult.status === "success" && billingResult.orderId) {
        await closeRecoveryOnSuccessfulOrder({
          billingCycleKey: workingRecovery.billingCycleKey,
          orderId: billingResult.orderId,
          selectionId: selection.id,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "recovered",
        });
        summary.recovered += 1;
        continue;
      }

      if (
        billingResult.status === "submitted" &&
        billingResult.attemptId &&
        !billingResult.orderId
      ) {
        await db.subscriptionPaymentRecovery.update({
          data: {
            lastBillingAttemptId: billingResult.attemptId,
            nextRetryAt: null,
            status: RECOVERY_STATUS.PROCESSING,
          },
          where: { id: workingRecovery.id },
        });

        console.log("[paymentRecovery] retry submitted", {
          attemptId: billingResult.attemptId,
          idempotencyKey: nextIdempotencyKey,
          recoveryId: workingRecovery.id,
          selectionId: selection.id,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "pending",
        });
        continue;
      }

      if (billingResult.status === "unknown") {
        await db.subscriptionPaymentRecovery.update({
          data: {
            lastBillingAttemptId: billingResult.attemptId,
            lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.TECHNICAL_HOLD,
            lastErrorMessage:
              billingResult.errorMessage ??
              "Paiement en cours ou résultat incertain.",
            nextRetryAt: null,
            status: RECOVERY_STATUS.PROCESSING,
          },
          where: { id: workingRecovery.id },
        });
        summary.skipped += 1;
        continue;
      }

      if (billingResult.status === "failure") {
        console.log("[paymentRecovery] retry terminal failure", {
          attemptId: billingResult.attemptId,
          errorCode: billingResult.errorCode,
          errorMessage: billingResult.errorMessage,
          idempotencyKey: nextIdempotencyKey,
          recoveryId: workingRecovery.id,
          selectionId: selection.id,
          status: billingResult.status,
        });

        const updated = await scheduleRecoveryAfterFailure({
          admin,
          billingCycleKey: workingRecovery.billingCycleKey,
          billingResult,
          dueBillingDate: dueForRetry,
          selection,
        });

        await recordRecoveryRetryFailureOutcome({
          attemptId: billingResult.attemptId,
          recoveryId: workingRecovery.id,
          selectionId: selection.id,
          summary,
          updated,
        });
        pushRecoveryDiagnostic(summary, {
          ...diagnosticBase,
          branch: "terminal_failure",
        });
      }
    } catch (error) {
      summary.errors += 1;
      console.error("[paymentRecovery] unexpected retry error", {
        attemptId: recovery.lastBillingAttemptId,
        error: error instanceof Error ? error.message : error,
        recoveryId: recovery.id,
        selectionId: selection.id,
        stack: error instanceof Error ? error.stack : undefined,
      });

      captureTechnicalError(error, {
        errorCode: "payment_recovery_unexpected",
        recoveryId: recovery.id,
        selectionId: selection.id,
        shop,
        source: "payment_recovery",
        subscriptionContractId: selection.subscriptionContractId,
      });
    }
  }

  return summary;
};

export const shouldSkipNormalBillingForRecovery = (recovery: {
  failureCount: number;
  nextRetryAt: Date | null;
  status: string;
} | null) => {
  if (!recovery) {
    return false;
  }

  if (!isOpenRecoveryStatus(recovery.status)) {
    return false;
  }

  if (recovery.status === RECOVERY_STATUS.PROCESSING) {
    return true;
  }

  if (recovery.nextRetryAt && recovery.nextRetryAt.getTime() > Date.now()) {
    return true;
  }

  return recovery.failureCount > 0 && recovery.failureCount < MAX_RECOVERY_FAILURES;
};
