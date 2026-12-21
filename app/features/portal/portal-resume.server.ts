import prisma from "../../db.server";
import { RECOVERY_FINALIZATION_REASON, RECOVERY_STATUS } from "../../constants/subscriptionPaymentRecovery";
import { resetSubscriptionPausedEmailSentAt } from "../../services/email/email.server";
import { finalizeRecoveryAfterScheduledResume } from "../../services/subscriptionPaymentRecovery.server";
import {
  activateSubscriptionContractWithVerification,
  fetchSubscriptionContractNextBillingDate,
  pauseSubscriptionContractOnShopify,
} from "../../services/subscriptionBillingWorker.server";
import {
  alignScheduledResumeWithDeliverySchedule,
  resolveResumeDeliverySchedule,
} from "../../services/deliverySchedule.server";
import type { ResumeDeliveryScheduleResolution } from "../../utils/deliveryDate";
import {
  isUnpaidCycleDeliveryFeasible,
  resolveResumeCycleAnchor,
} from "../../utils/subscriptionRecoveryDeadline";

/** Calendar was not secured after activate — never treat resume as successful. */
export const PORTAL_SCHEDULED_RESUME_CALENDAR_UNSECURED_ERROR =
  "Impossible de reprendre l’abonnement : la date de prochaine facturation n’a pas pu être sécurisée. Réessayez plus tard.";

/** Activate succeeded, align failed, and pause rollback also failed. */
export const PORTAL_SCHEDULED_RESUME_ROLLBACK_FAILED_ERROR =
  "Impossible de sécuriser la reprise de l’abonnement. Contactez le support avant toute nouvelle tentative.";

/** DB could not be marked active after a secured Shopify calendar. */
export const PORTAL_SCHEDULED_RESUME_DB_SYNC_FAILED_ERROR =
  "Votre calendrier de facturation a été mis à jour, mais la reprise n’a pas pu être finalisée. Réessayez dans un instant ou contactez le support.";

export type PortalResumeMode =
  | { mode: "blocked"; error: string }
  | { mode: "pay_now" }
  | {
      mode: "schedule_only";
      nextBillingDate: Date;
      resumeSchedule: ResumeDeliveryScheduleResolution;
    };

export type PortalResumeClaimSnapshot = {
  billingCycleDueAt?: Date | string | null;
  billingCycleKey?: string | null;
  shop?: string | null;
  subscriptionMealSelectionId?: string | null;
} | null;

export type RecoverySnapshot = {
  billingCycleKey?: string | null;
  claim?: PortalResumeClaimSnapshot;
  claimBillingCycleDueAt?: Date | string | null;
  failureCount: number;
  finalizationReason?: string | null;
  recoveryAnchorAt?: Date | string | null;
  shop?: string | null;
  status: string;
  subscriptionMealSelectionId?: string | null;
} | null;

export const PORTAL_RESUME_ANCHOR_UNCONFIRMED_ERROR =
  "Impossible de confirmer le cycle impayé. Contactez le support avant de reprendre.";

const resolveResumeRecoveryAnchor = (
  recovery: RecoverySnapshot,
  selection?: { id?: string | null; shop?: string | null },
) => {
  if (!recovery) {
    return { ok: false as const, diagnostic: "Aucune recovery.", reason: "missing_anchor" };
  }

  return resolveResumeCycleAnchor({
    claim:
      recovery.claim ??
      (recovery.claimBillingCycleDueAt || recovery.billingCycleKey
        ? {
            billingCycleDueAt: recovery.claimBillingCycleDueAt ?? null,
            billingCycleKey: recovery.billingCycleKey ?? null,
            shop: recovery.shop ?? selection?.shop ?? null,
            subscriptionMealSelectionId:
              recovery.subscriptionMealSelectionId ?? selection?.id ?? null,
          }
        : null),
    recovery,
    selectionId: selection?.id ?? recovery.subscriptionMealSelectionId ?? null,
    shop: selection?.shop ?? recovery.shop ?? null,
  });
};

export const shouldPortalResumePayNow = ({
  now = new Date(),
  recovery,
  selection,
}: {
  now?: Date;
  recovery: RecoverySnapshot;
  selection?: { id?: string | null; shop?: string | null };
}) => {
  if (!isPortalRecoveryOverdue(recovery)) {
    return false;
  }

  const resolved = resolveResumeRecoveryAnchor(recovery, selection);
  if (!resolved.ok) {
    // Never auto-authorize pay_now without a reliable cycle anchor.
    return false;
  }

  return isUnpaidCycleDeliveryFeasible({ anchorAt: resolved.anchorAt, now });
};

type ResumeSelectionScheduleInput = {
  nextScheduledDeliveryDate: string | null;
  preferredDeliveryWeekday: number | null;
};

export const isPortalRecoveryOverdue = (recovery: RecoverySnapshot) => {
  if (!recovery) {
    return false;
  }

  if (
    recovery.finalizationReason ===
    RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME
  ) {
    return false;
  }

  if (recovery.status === "final_failed") {
    return true;
  }

  if (recovery.failureCount > 0 && recovery.status !== "recovered") {
    return true;
  }

  if (
    recovery.status !== "recovered" &&
    recovery.status !== "final_failed" &&
    recovery.status.length > 0
  ) {
    return true;
  }

  return false;
};

/**
 * Portal resume payment is owed only for a real overdue recovery.
 * A stale nextBillingDate frozen during a voluntary pause is not a debt.
 */
export const derivePortalResumeUi = ({
  freshNextBillingDate,
  localNextBillingDate,
  now = new Date(),
  recovery,
  resumeSelection,
  selection,
}: {
  freshNextBillingDate?: Date | null;
  localNextBillingDate: Date | null;
  now?: Date;
  recovery: RecoverySnapshot;
  resumeSelection?: { id?: string | null; shop?: string | null };
  selection?: ResumeSelectionScheduleInput;
}): {
  resumeBlockedMessage: string | null;
  resumeDisplayNextBillingDate: Date | null;
  resumeRequiresPayment: boolean;
} => {
  if (recovery?.status === RECOVERY_STATUS.PROCESSING) {
    return {
      resumeBlockedMessage:
        "Votre reprise est déjà en cours de traitement. Patientez quelques instants avant de réessayer.",
      resumeDisplayNextBillingDate: null,
      resumeRequiresPayment: false,
    };
  }

  if (shouldPortalResumePayNow({ now, recovery, selection: resumeSelection })) {
    return {
      resumeBlockedMessage: null,
      resumeDisplayNextBillingDate: null,
      resumeRequiresPayment: true,
    };
  }

  if (isPortalRecoveryOverdue(recovery)) {
    const resolved = resolveResumeRecoveryAnchor(recovery, resumeSelection);
    if (!resolved.ok) {
      console.log("[portal-resume] fail-closed — resume anchor unresolved", {
        diagnostic: resolved.diagnostic,
        reason: resolved.reason,
        selectionId: resumeSelection?.id ?? recovery?.subscriptionMealSelectionId,
      });
      return {
        resumeBlockedMessage: PORTAL_RESUME_ANCHOR_UNCONFIRMED_ERROR,
        resumeDisplayNextBillingDate: null,
        resumeRequiresPayment: false,
      };
    }
  }

  const existingNextBillingDate = freshNextBillingDate ?? localNextBillingDate;

  const resumeSchedule = selection
    ? resolveResumeDeliverySchedule({
        existingNextBillingDate,
        mode: "schedule_only",
        now,
        selection,
      })
    : null;

  if (!existingNextBillingDate && !resumeSchedule) {
    return {
      resumeBlockedMessage:
        "Impossible de confirmer la date de votre prochain prélèvement. Réessayez plus tard ou contactez le support.",
      resumeDisplayNextBillingDate: null,
      resumeRequiresPayment: false,
    };
  }

  return {
    resumeBlockedMessage: null,
    resumeDisplayNextBillingDate:
      resumeSchedule?.alignedNextBillingDate ??
      (existingNextBillingDate &&
      existingNextBillingDate.getTime() > now.getTime()
        ? existingNextBillingDate
        : null),
    resumeRequiresPayment: false,
  };
};

export const resolvePortalResumeMode = async ({
  admin,
  localNextBillingDate,
  recovery,
  selection,
}: {
  admin: {
    graphql: (
      query: string,
      options?: { variables?: Record<string, unknown> },
    ) => Promise<Response>;
  };
  localNextBillingDate: Date | null;
  recovery: RecoverySnapshot;
  selection: {
    id: string;
    nextScheduledDeliveryDate: string | null;
    preferredDeliveryWeekday: number | null;
    subscriptionContractId: string | null;
  };
}): Promise<PortalResumeMode> => {
  if (!selection.subscriptionContractId) {
    return {
      error: "Contrat d’abonnement Shopify manquant.",
      mode: "blocked",
    };
  }

  if (recovery?.status === RECOVERY_STATUS.PROCESSING) {
    return {
      error:
        "Votre reprise est déjà en cours de traitement. Patientez quelques instants avant de réessayer.",
      mode: "blocked",
    };
  }

  if (
    shouldPortalResumePayNow({
      recovery,
      selection: { id: selection.id, shop: recovery?.shop ?? null },
    })
  ) {
    return { mode: "pay_now" };
  }

  if (isPortalRecoveryOverdue(recovery)) {
    const resolved = resolveResumeRecoveryAnchor(recovery, {
      id: selection.id,
      shop: recovery?.shop ?? null,
    });
    if (!resolved.ok) {
      console.log("[portal-resume] fail-closed — resume anchor unresolved", {
        diagnostic: resolved.diagnostic,
        reason: resolved.reason,
        selectionId: selection.id,
      });
      return {
        error: PORTAL_RESUME_ANCHOR_UNCONFIRMED_ERROR,
        mode: "blocked",
      };
    }
  }

  const freshNextBillingDate = await fetchSubscriptionContractNextBillingDate(
    admin,
    selection.subscriptionContractId,
  );

  if (freshNextBillingDate) {
    await prisma.subscriptionMealSelection.update({
      data: { nextBillingDate: freshNextBillingDate },
      where: { id: selection.id },
    });
  }

  const existingNextBillingDate = freshNextBillingDate ?? localNextBillingDate;

  const resumeSchedule = resolveResumeDeliverySchedule({
    existingNextBillingDate,
    mode: "schedule_only",
    selection: {
      nextScheduledDeliveryDate: selection.nextScheduledDeliveryDate,
      preferredDeliveryWeekday: selection.preferredDeliveryWeekday,
    },
    selectionId: selection.id,
  });

  if (!resumeSchedule) {
    if (!existingNextBillingDate) {
      return {
        error:
          "Impossible de confirmer la date de votre prochain prélèvement. Réessayez plus tard ou contactez le support.",
        mode: "blocked",
      };
    }

    return {
      error:
        "Impossible de calculer la prochaine livraison. Réessayez plus tard ou contactez le support.",
      mode: "blocked",
    };
  }

  return {
    mode: "schedule_only",
    nextBillingDate: resumeSchedule.alignedNextBillingDate,
    resumeSchedule,
  };
};

export type CompletePortalScheduledResumeDeps = {
  activate?: typeof activateSubscriptionContractWithVerification;
  align?: typeof alignScheduledResumeWithDeliverySchedule;
  pause?: typeof pauseSubscriptionContractOnShopify;
  markSelectionActive?: (input: {
    selectionId: string;
  }) => Promise<void>;
  ensureSelectionPaused?: (input: {
    selectionId: string;
  }) => Promise<void>;
  resetPausedEmail?: typeof resetSubscriptionPausedEmailSentAt;
  finalizeRecovery?: typeof finalizeRecoveryAfterScheduledResume;
  now?: () => Date;
};

const defaultMarkSelectionActive = async ({
  selectionId,
}: {
  selectionId: string;
}) => {
  await prisma.subscriptionMealSelection.update({
    data: {
      active: true,
      status: "active",
    },
    where: { id: selectionId },
  });
};

const defaultEnsureSelectionPaused = async ({
  selectionId,
}: {
  selectionId: string;
}) => {
  await prisma.subscriptionMealSelection.update({
    data: {
      active: false,
      status: "paused",
    },
    where: { id: selectionId },
  });
};

/**
 * Fail-closed schedule-only resume:
 * activate → align calendar → only then mark local active.
 * If alignment is not secured, pause Shopify again and keep DB paused so an
 * old nextBillingDate can never become billable after a partial resume.
 */
export const completePortalScheduledResume = async ({
  admin,
  deps = {},
  resumeSchedule,
  selectionId,
  subscriptionContractId,
}: {
  admin: Parameters<typeof activateSubscriptionContractWithVerification>[0];
  deps?: CompletePortalScheduledResumeDeps;
  resumeSchedule: ResumeDeliveryScheduleResolution;
  selectionId: string;
  subscriptionContractId: string;
}): Promise<{ error?: string; ok: true } | { error: string; ok: false }> => {
  const activate =
    deps.activate ?? activateSubscriptionContractWithVerification;
  const align = deps.align ?? alignScheduledResumeWithDeliverySchedule;
  const pause = deps.pause ?? pauseSubscriptionContractOnShopify;
  const markSelectionActive =
    deps.markSelectionActive ?? defaultMarkSelectionActive;
  const ensureSelectionPaused =
    deps.ensureSelectionPaused ?? defaultEnsureSelectionPaused;
  const resetPausedEmail =
    deps.resetPausedEmail ?? resetSubscriptionPausedEmailSentAt;
  const finalizeRecovery =
    deps.finalizeRecovery ?? finalizeRecoveryAfterScheduledResume;
  const now = deps.now ?? (() => new Date());

  const activateResult = await activate(admin, subscriptionContractId, {
    selectionId,
  });

  if (!activateResult.ok) {
    return {
      error: activateResult.error ?? "Impossible de reprendre l’abonnement.",
      ok: false,
    };
  }

  const alignmentResult = await align({
    admin,
    resumeSchedule,
    selectionId,
    subscriptionContractId,
  });

  const calendarSecured =
    alignmentResult.status === "aligned" &&
    alignmentResult.alignedNextBillingDate.getTime() > now().getTime();

  if (!calendarSecured) {
    const alignError =
      alignmentResult.status === "failed"
        ? alignmentResult.error
        : alignmentResult.status === "skipped"
          ? alignmentResult.reason
          : "aligned_next_billing_date_not_in_future";

    console.log("[portal-resume] schedule_only calendar unsecured — rolling back", {
      alignError,
      alignStatus: alignmentResult.status,
      selectionId,
      subscriptionContractId,
      targetNextBillingDate: resumeSchedule.alignedNextBillingDate.toISOString(),
    });

    const pauseResult = await pause(admin, subscriptionContractId);

    try {
      await ensureSelectionPaused({ selectionId });
    } catch (error) {
      console.log("[portal-resume] failed to keep selection paused after align failure", {
        error: error instanceof Error ? error.message : String(error),
        selectionId,
        subscriptionContractId,
      });
    }

    if (pauseResult.error) {
      console.log("[portal-resume] CRITICAL pause rollback failed after activate", {
        alignError,
        pauseError: pauseResult.error,
        selectionId,
        subscriptionContractId,
      });

      return {
        error: PORTAL_SCHEDULED_RESUME_ROLLBACK_FAILED_ERROR,
        ok: false,
      };
    }

    return {
      error: PORTAL_SCHEDULED_RESUME_CALENDAR_UNSECURED_ERROR,
      ok: false,
    };
  }

  try {
    await markSelectionActive({ selectionId });
    await resetPausedEmail({ selectionId });
  } catch (error) {
    console.log("[portal-resume] DB sync failed after secured calendar", {
      error: error instanceof Error ? error.message : String(error),
      selectionId,
      subscriptionContractId,
    });

    return {
      error: PORTAL_SCHEDULED_RESUME_DB_SYNC_FAILED_ERROR,
      ok: false,
    };
  }

  try {
    await finalizeRecovery({ selectionId });
  } catch (error) {
    console.log("[portal-resume] recovery close failed after schedule_only", {
      error: error instanceof Error ? error.message : String(error),
      selectionId,
      subscriptionContractId,
    });
  }

  return { ok: true };
};

export const attachPortalResumeRecoveryContext = async ({
  recovery,
  selection,
}: {
  recovery: RecoverySnapshot;
  selection: { id: string; shop: string };
}): Promise<RecoverySnapshot> => {
  if (!recovery) {
    return null;
  }

  const claim = recovery.billingCycleKey
    ? await prisma.subscriptionBillingCycleClaim.findUnique({
        where: {
          subscriptionMealSelectionId_billingCycleKey: {
            billingCycleKey: recovery.billingCycleKey,
            subscriptionMealSelectionId: selection.id,
          },
        },
      })
    : null;

  return {
    ...recovery,
    claim: claim
      ? {
          billingCycleDueAt: claim.billingCycleDueAt,
          billingCycleKey: claim.billingCycleKey,
          shop: claim.shop,
          subscriptionMealSelectionId: claim.subscriptionMealSelectionId,
        }
      : recovery.claimBillingCycleDueAt
        ? {
            billingCycleDueAt: recovery.claimBillingCycleDueAt,
            billingCycleKey: recovery.billingCycleKey ?? null,
            shop: selection.shop,
            subscriptionMealSelectionId: selection.id,
          }
        : null,
    claimBillingCycleDueAt:
      claim?.billingCycleDueAt ?? recovery.claimBillingCycleDueAt ?? null,
    shop: recovery.shop ?? selection.shop,
    subscriptionMealSelectionId:
      recovery.subscriptionMealSelectionId ?? selection.id,
  };
};
