/**
 * Immutable Saturday / Sunday / Monday recovery deadlines.
 *
 * Anchor = claim.billingCycleDueAt (Saturday 00:05 Europe/Paris).
 * Never derived from a mutable nextBillingDate.
 */
import {
  DELIVERY_BILLING_READY_HOUR,
  DELIVERY_BILLING_READY_MINUTE,
} from "../constants/deliverySchedule";
import { MAX_RECOVERY_DEADLINES } from "../constants/subscriptionPaymentRecovery";
import {
  SUBSCRIPTION_CYCLE_BILLING_WEEKDAY,
  SUBSCRIPTION_CYCLE_TIMEZONE,
} from "../constants/subscriptionCycle";
import {
  addCalendarDays,
  getWeekday,
  isDeliveryCutoffPassed,
  parisWallClockToInstant,
  referenceDateFromInstant,
  type DeliveryDateString,
} from "./deliveryDate";
import { resolveMileyoCycleDueWithinShopifyBounds } from "./subscriptionCycleBilling";

export type RecoveryDeadlineIndex = 1 | 2 | 3;

export type RecoveryDeadlineSlots = {
  anchorAt: Date;
  mondayAt: Date;
  saturdayAt: Date;
  sundayAt: Date;
  windowClosesAt: Date;
};

export type RecoveryAnchorResolution =
  | { ok: true; anchorAt: Date; source: "claim_billing_cycle_due_at" | "shopify_cycle_bounds" }
  | {
      ok: false;
      reason:
        | "missing_claim_due"
        | "anchor_not_saturday"
        | "invalid_anchor"
        | "bounds_unresolved";
    };

const wallClockSaturday = (
  date: DeliveryDateString,
  timezone: string,
) =>
  parisWallClockToInstant({
    date,
    hour: DELIVERY_BILLING_READY_HOUR,
    minute: DELIVERY_BILLING_READY_MINUTE,
    timezone,
  });

/** Automatic bank window closes at Tuesday 00:00 Europe/Paris, aligned with kitchen cutoff. */
const wallClockTuesdayMidnight = (
  date: DeliveryDateString,
  timezone: string,
) =>
  parisWallClockToInstant({
    date,
    hour: 0,
    minute: 0,
    second: 0,
    timezone,
  });

export const normalizeRecoveryAnchorAt = (
  anchorAt: Date,
  timezone: string = SUBSCRIPTION_CYCLE_TIMEZONE,
): RecoveryAnchorResolution => {
  if (!(anchorAt instanceof Date) || Number.isNaN(anchorAt.getTime())) {
    return { ok: false, reason: "invalid_anchor" };
  }

  const parisDate = referenceDateFromInstant(anchorAt, timezone);
  if (getWeekday(parisDate) !== SUBSCRIPTION_CYCLE_BILLING_WEEKDAY) {
    return { ok: false, reason: "anchor_not_saturday" };
  }

  return {
    ok: true,
    anchorAt: wallClockSaturday(parisDate, timezone),
    source: "claim_billing_cycle_due_at",
  };
};

export type ResumeCycleAnchorResolution =
  | {
      ok: true;
      anchorAt: Date;
      source: "claim_billing_cycle_due_at" | "recovery_anchor_at";
    }
  | {
      ok: false;
      reason:
        | "missing_anchor"
        | "anchor_divergent"
        | "association_mismatch"
        | "invalid_anchor"
        | "anchor_not_saturday"
        | "missing_claim_due"
        | "bounds_unresolved";
      diagnostic: string;
    };

const toAnchorDate = (value: Date | string | null | undefined) => {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * Canonical resume anchor for an unpaid cycle.
 * Prefer claim.billingCycleDueAt. recovery.recoveryAnchorAt is accepted only
 * as a stored immutable copy. Never reconstruct from a mutable nextBillingDate.
 */
export const resolveResumeCycleAnchor = ({
  claim,
  recovery,
  selectionId,
  shop,
}: {
  claim?: {
    billingCycleDueAt?: Date | string | null;
    billingCycleKey?: string | null;
    shop?: string | null;
    subscriptionMealSelectionId?: string | null;
  } | null;
  recovery?: {
    billingCycleKey?: string | null;
    recoveryAnchorAt?: Date | string | null;
    shop?: string | null;
    subscriptionMealSelectionId?: string | null;
  } | null;
  selectionId?: string | null;
  shop?: string | null;
}): ResumeCycleAnchorResolution => {
  if (!recovery) {
    return {
      diagnostic: "Aucune recovery à ancrer.",
      ok: false,
      reason: "missing_anchor",
    };
  }

  if (shop && recovery.shop && recovery.shop !== shop) {
    return {
      diagnostic: `Association recovery/shop divergente (${recovery.shop} ≠ ${shop}).`,
      ok: false,
      reason: "association_mismatch",
    };
  }

  if (
    selectionId &&
    recovery.subscriptionMealSelectionId &&
    recovery.subscriptionMealSelectionId !== selectionId
  ) {
    return {
      diagnostic:
        "Association recovery/sélection divergente pour le cycle de reprise.",
      ok: false,
      reason: "association_mismatch",
    };
  }

  if (claim) {
    if (shop && claim.shop && claim.shop !== shop) {
      return {
        diagnostic: `Association claim/shop divergente (${claim.shop} ≠ ${shop}).`,
        ok: false,
        reason: "association_mismatch",
      };
    }
    if (
      selectionId &&
      claim.subscriptionMealSelectionId &&
      claim.subscriptionMealSelectionId !== selectionId
    ) {
      return {
        diagnostic: "Association claim/sélection divergente.",
        ok: false,
        reason: "association_mismatch",
      };
    }
    if (
      recovery.billingCycleKey &&
      claim.billingCycleKey &&
      claim.billingCycleKey !== recovery.billingCycleKey
    ) {
      return {
        diagnostic: `Association claim/recovery billingCycleKey divergente (${claim.billingCycleKey} ≠ ${recovery.billingCycleKey}).`,
        ok: false,
        reason: "association_mismatch",
      };
    }
  }

  const claimDue = toAnchorDate(claim?.billingCycleDueAt);
  const storedAnchor = toAnchorDate(recovery.recoveryAnchorAt);
  const fromClaim = claimDue
    ? resolveRecoveryAnchorAt({ claimBillingCycleDueAt: claimDue })
    : null;
  const fromRecovery = storedAnchor
    ? resolveRecoveryAnchorAt({ claimBillingCycleDueAt: storedAnchor })
    : null;

  if (fromClaim && !fromClaim.ok) {
    return {
      diagnostic: `claim.billingCycleDueAt invalide (${fromClaim.reason}).`,
      ok: false,
      reason: fromClaim.reason,
    };
  }

  if (fromRecovery && !fromRecovery.ok) {
    return {
      diagnostic: `recovery.recoveryAnchorAt invalide (${fromRecovery.reason}).`,
      ok: false,
      reason: fromRecovery.reason,
    };
  }

  if (fromClaim?.ok && fromRecovery?.ok) {
    if (fromClaim.anchorAt.getTime() !== fromRecovery.anchorAt.getTime()) {
      return {
        diagnostic: `Ancres contradictoires: claim.billingCycleDueAt=${fromClaim.anchorAt.toISOString()} recovery.recoveryAnchorAt=${fromRecovery.anchorAt.toISOString()}.`,
        ok: false,
        reason: "anchor_divergent",
      };
    }
    return {
      anchorAt: fromClaim.anchorAt,
      ok: true,
      source: "claim_billing_cycle_due_at",
    };
  }

  if (fromClaim?.ok) {
    return {
      anchorAt: fromClaim.anchorAt,
      ok: true,
      source: "claim_billing_cycle_due_at",
    };
  }

  if (fromRecovery?.ok) {
    return {
      anchorAt: fromRecovery.anchorAt,
      ok: true,
      source: "recovery_anchor_at",
    };
  }

  return {
    diagnostic:
      "Aucune ancre fiable: claim.billingCycleDueAt et recovery.recoveryAnchorAt absents. pay_now refusé.",
    ok: false,
    reason: "missing_anchor",
  };
};

export const resolveRecoveryAnchorAt = ({
  claimBillingCycleDueAt,
  cycleEndAt,
  cycleStartAt,
  timezone = SUBSCRIPTION_CYCLE_TIMEZONE,
}: {
  claimBillingCycleDueAt?: Date | string | null;
  cycleEndAt?: string | Date | null;
  cycleStartAt?: string | Date | null;
  timezone?: string;
}): RecoveryAnchorResolution => {
  if (claimBillingCycleDueAt) {
    const due =
      claimBillingCycleDueAt instanceof Date
        ? claimBillingCycleDueAt
        : new Date(claimBillingCycleDueAt);
    const normalized = normalizeRecoveryAnchorAt(due, timezone);
    if (normalized.ok) {
      return normalized;
    }
    return normalized;
  }

  if (cycleStartAt && cycleEndAt) {
    const fromBounds = resolveMileyoCycleDueWithinShopifyBounds({
      cycleEndAt,
      cycleStartAt,
      timezone,
    });
    if (fromBounds.ok) {
      const normalized = normalizeRecoveryAnchorAt(
        fromBounds.paidCycleDueDate,
        timezone,
      );
      if (normalized.ok) {
        return { ...normalized, source: "shopify_cycle_bounds" };
      }
    }
    return { ok: false, reason: "bounds_unresolved" };
  }

  return { ok: false, reason: "missing_claim_due" };
};

export const buildRecoveryDeadlineSlots = (
  anchorAt: Date,
  timezone: string = SUBSCRIPTION_CYCLE_TIMEZONE,
): RecoveryDeadlineSlots => {
  const normalized = normalizeRecoveryAnchorAt(anchorAt, timezone);
  if (!normalized.ok) {
    throw new Error(`Invalid recovery anchor: ${normalized.reason}`);
  }

  const saturdayDate = referenceDateFromInstant(normalized.anchorAt, timezone);
  const sundayDate = addCalendarDays(saturdayDate, 1);
  const mondayDate = addCalendarDays(saturdayDate, 2);
  const tuesdayDate = addCalendarDays(saturdayDate, 3);

  return {
    anchorAt: normalized.anchorAt,
    mondayAt: wallClockSaturday(mondayDate, timezone),
    saturdayAt: normalized.anchorAt,
    sundayAt: wallClockSaturday(sundayDate, timezone),
    windowClosesAt: wallClockTuesdayMidnight(tuesdayDate, timezone),
  };
};

export const resolveCurrentRecoveryDeadlineIndex = ({
  anchorAt,
  now,
  timezone = SUBSCRIPTION_CYCLE_TIMEZONE,
}: {
  anchorAt: Date;
  now: Date;
  timezone?: string;
}): 0 | RecoveryDeadlineIndex | 4 => {
  const slots = buildRecoveryDeadlineSlots(anchorAt, timezone);
  if (now.getTime() < slots.saturdayAt.getTime()) {
    return 0;
  }
  if (now.getTime() < slots.sundayAt.getTime()) {
    return 1;
  }
  if (now.getTime() < slots.mondayAt.getTime()) {
    return 2;
  }
  if (now.getTime() < slots.windowClosesAt.getTime()) {
    return 3;
  }
  return 4;
};

export const isRecoveryBankWindowOpen = ({
  anchorAt,
  now,
  timezone = SUBSCRIPTION_CYCLE_TIMEZONE,
}: {
  anchorAt: Date;
  now: Date;
  timezone?: string;
}) => {
  const index = resolveCurrentRecoveryDeadlineIndex({ anchorAt, now, timezone });
  return index >= 1 && index <= MAX_RECOVERY_DEADLINES;
};

export const resolveNextRecoveryDeadlineAt = ({
  anchorAt,
  now,
  timezone = SUBSCRIPTION_CYCLE_TIMEZONE,
}: {
  anchorAt: Date;
  now: Date;
  timezone?: string;
}): Date | null => {
  const slots = buildRecoveryDeadlineSlots(anchorAt, timezone);
  if (now.getTime() < slots.sundayAt.getTime()) {
    return slots.sundayAt;
  }
  if (now.getTime() < slots.mondayAt.getTime()) {
    return slots.mondayAt;
  }
  return null;
};

export const resolveDeadlinesElapsed = ({
  anchorAt,
  now,
  timezone = SUBSCRIPTION_CYCLE_TIMEZONE,
}: {
  anchorAt: Date;
  now: Date;
  timezone?: string;
}) => {
  const index = resolveCurrentRecoveryDeadlineIndex({ anchorAt, now, timezone });
  if (index <= 0) {
    return 0;
  }
  return Math.min(MAX_RECOVERY_DEADLINES, index);
};

/** Thursday delivery paid by this Saturday cycle. Saturday + 5 calendar days. */
export const resolveUnpaidCycleDeliveryDate = (
  anchorAt: Date,
  timezone: string = SUBSCRIPTION_CYCLE_TIMEZONE,
): DeliveryDateString => {
  const slots = buildRecoveryDeadlineSlots(anchorAt, timezone);
  const saturdayDate = referenceDateFromInstant(slots.saturdayAt, timezone);
  return addCalendarDays(saturdayDate, 5);
};

/**
 * Delivery of the unpaid cycle is still realizable.
 * Kitchen cutoff Monday 23:59:59 Paris inclusive; Tuesday 00:00:00 closed.
 * Automatic recovery charges use the same close: no new charge of the old
 * cycle after Tuesday 00:00 Europe/Paris. A payment already submitted before
 * cutoff remains reconcilable.
 */
export const isUnpaidCycleDeliveryFeasible = ({
  anchorAt,
  now = new Date(),
  timezone = SUBSCRIPTION_CYCLE_TIMEZONE,
}: {
  anchorAt: Date;
  now?: Date;
  timezone?: string;
}) => {
  const deliveryDate = resolveUnpaidCycleDeliveryDate(anchorAt, timezone);
  const todayParis = referenceDateFromInstant(now, timezone);
  if (todayParis > deliveryDate) {
    return false;
  }
  return !isDeliveryCutoffPassed(deliveryDate, now);
};
