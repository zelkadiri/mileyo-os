import type { DeliveryRescheduleReason } from "../constants/deliverySchedule";
import { KITCHEN_PREPARATION_BOX_ORDER_WHERE } from "../constants/boxOrder";
import db from "../db.server";
import { resolveNextBillingCycleAfterDelivery } from "../utils/subscriptionBillingSchedule";
import {
  computeNextWeeklyDeliveryDate,
  computeRenewalDeliveryDate,
  getWeekday,
  isUnavailableBuilderDeliveryThursday,
  parseDeliveryDate,
  projectActiveScheduledDeliveryDate,
  referenceDateFromInstant,
  resolveBillingTargetDeliveryDate,
  resolveResumeDeliverySchedule,
  scheduleDeliveryDate,
  scheduleWeeklyFirstOrderDeliveryDate,
  type DeliveryDateString,
  type ResumeDeliveryScheduleMode,
  type ResumeDeliveryScheduleResolution,
} from "../utils/deliveryDate";

export type { ResumeDeliveryScheduleMode, ResumeDeliveryScheduleResolution } from "../utils/deliveryDate";
export { resolveResumeDeliverySchedule } from "../utils/deliveryDate";
import {
  getDeliveryDateFromLineItemProperties,
  type LineItemProperty,
} from "../utils/orderLineItemProperties";
import { captureTechnicalError } from "./observability/captureTechnicalError.server";
import {
  fetchSubscriptionContractNextBillingDate,
  setSubscriptionContractNextBillingDate,
  type ShopifyAdminGraphql,
} from "./subscriptionBillingWorker.server";
import { ensureSaturdayBillingAnchorOnContract } from "./subscriptionSaturdayBillingAnchor.server";

export type FirstOrderDeliveryScheduleResolution = {
  deliveryRescheduleReason: DeliveryRescheduleReason | null;
  desiredDeliveryDate: DeliveryDateString;
  preferredDeliveryWeekday: number;
  referenceDate: DeliveryDateString;
  scheduledDeliveryDate: DeliveryDateString;
};

export type RenewalDeliveryScheduleResolution = {
  deliveryRescheduleReason: DeliveryRescheduleReason | null;
  desiredDeliveryDate: DeliveryDateString;
  referenceDate: DeliveryDateString;
  scheduledDeliveryDate: DeliveryDateString;
};

export type DeliveryScheduleLogEvent = "scheduled" | "rescheduled" | "skipped";

export type FirstOrderBillingAlignment = {
  alignedNextBillingDate: Date;
  firstDeliveryDate: DeliveryDateString;
  nextDeliveryDate: DeliveryDateString;
};

export type AlignFirstOrderBillingResult =
  | {
      alignedNextBillingDate: Date;
      firstDeliveryDate: DeliveryDateString;
      nextDeliveryDate: DeliveryDateString;
      previousNextBillingDate: Date | null;
      status: "aligned";
    }
  | { reason: string; status: "skipped" }
  | { error: string; status: "failed" };

export type AlignRenewalBillingResult = AlignFirstOrderBillingResult;

const alignBillingWithDeliverySchedule = async ({
  admin,
  alignedNextBillingDate,
  currentDeliveryDate,
  nextDeliveryDate,
  selectionId,
  shopifyOrderId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  alignedNextBillingDate: Date;
  currentDeliveryDate: DeliveryDateString;
  nextDeliveryDate: DeliveryDateString;
  selectionId: string;
  shopifyOrderId: string;
  subscriptionContractId: string;
}): Promise<AlignFirstOrderBillingResult> => {
  let previousNextBillingDate: Date | null = null;

  try {
    previousNextBillingDate = await fetchSubscriptionContractNextBillingDate(
      admin,
      subscriptionContractId,
    );
  } catch (error) {
    console.log("[BILLING_ALIGNMENT] previous nextBillingDate fetch failed", {
      error: error instanceof Error ? error.message : error,
      selectionId,
      shopifyOrderId,
      subscriptionContractId,
    });
  }

  try {
    const shopifyUpdate = await setSubscriptionContractNextBillingDate(
      admin,
      subscriptionContractId,
      alignedNextBillingDate,
    );

    if (!shopifyUpdate.ok) {
      console.log("[BILLING_ALIGNMENT] failed", {
        currentDeliveryDate,
        error: shopifyUpdate.error,
        nextDeliveryDate,
        previousNextBillingDate: previousNextBillingDate?.toISOString() ?? null,
        reason: "aligned_with_delivery_cutoff",
        selectionId,
        shopifyOrderId,
        subscriptionContractId,
        targetNextBillingDate: alignedNextBillingDate.toISOString(),
      });

      return { error: shopifyUpdate.error, status: "failed" };
    }

    await db.subscriptionMealSelection.update({
      data: { nextBillingDate: shopifyUpdate.nextBillingDate },
      where: { id: selectionId },
    });

    // A3: durable Saturday WEEKDAY anchor so Shopify cycle expected dates stay
    // aligned. Idempotent; does not alter NBD/delivery. Failures are logged —
    // NBD alignment above remains the source of truth for the next charge.
    const anchorResult = await ensureSaturdayBillingAnchorOnContract({
      admin,
      selectionId,
      shopifyOrderId,
      source: "first_order_or_renewal_billing_alignment",
      subscriptionContractId,
    });
    if (anchorResult.status === "failed") {
      console.log("[BILLING_ALIGNMENT] saturday_anchor_failed_after_nbd_align", {
        reason: anchorResult.reason ?? null,
        selectionId,
        shopifyOrderId,
        subscriptionContractId,
      });
      // NBD already aligned — surface A3 failure for ops; safe retry on next
      // ORDERS_CREATE renewal alignment or portal resume (idempotent A3).
      captureTechnicalError(
        new Error(
          `[SATURDAY_BILLING_ANCHOR] failed_after_nbd_align: ${
            anchorResult.reason ?? "unknown"
          }`,
        ),
        {
          errorCode: "saturday_billing_anchor_failed",
          selectionId,
          shopifyOrderId,
          source: "first_order_or_renewal_billing_alignment",
          subscriptionContractId,
        },
      );
    }

    console.log("[BILLING_ALIGNMENT] aligned_with_delivery_cutoff", {
      alignedNextBillingDate: shopifyUpdate.nextBillingDate.toISOString(),
      currentDeliveryDate,
      nextDeliveryDate,
      previousNextBillingDate: previousNextBillingDate?.toISOString() ?? null,
      reason: "aligned_with_delivery_cutoff",
      saturdayAnchorStatus: anchorResult.status,
      selectionId,
      shopifyOrderId,
      subscriptionContractId,
    });

    return {
      alignedNextBillingDate: shopifyUpdate.nextBillingDate,
      firstDeliveryDate: currentDeliveryDate,
      nextDeliveryDate,
      previousNextBillingDate,
      status: "aligned",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    console.log("[BILLING_ALIGNMENT] failed", {
      currentDeliveryDate,
      error: message,
      nextDeliveryDate,
      previousNextBillingDate: previousNextBillingDate?.toISOString() ?? null,
      reason: "aligned_with_delivery_cutoff",
      selectionId,
      shopifyOrderId,
      subscriptionContractId,
      targetNextBillingDate: alignedNextBillingDate.toISOString(),
    });

    return { error: message, status: "failed" };
  }
};

export const resolveFirstOrderBillingAlignment = (
  firstDeliverySchedule: FirstOrderDeliveryScheduleResolution | null,
): FirstOrderBillingAlignment | null => {
  if (!firstDeliverySchedule) {
    return null;
  }

  const alignedNextBillingDate = resolveNextBillingCycleAfterDelivery(
    firstDeliverySchedule.scheduledDeliveryDate,
  );

  if (!alignedNextBillingDate) {
    return null;
  }

  return {
    alignedNextBillingDate,
    firstDeliveryDate: firstDeliverySchedule.scheduledDeliveryDate,
    nextDeliveryDate: computeNextWeeklyDeliveryDate(
      firstDeliverySchedule.scheduledDeliveryDate,
    ),
  };
};

export const alignFirstOrderBillingWithDeliverySchedule = async ({
  admin,
  firstDeliverySchedule,
  selectionId,
  shopifyOrderId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  firstDeliverySchedule: FirstOrderDeliveryScheduleResolution | null;
  selectionId: string;
  shopifyOrderId: string;
  subscriptionContractId: string | null;
}): Promise<AlignFirstOrderBillingResult> => {
  if (!subscriptionContractId) {
    console.log("[BILLING_ALIGNMENT] skipped", {
      reason: "missing_subscription_contract_id",
      selectionId,
      shopifyOrderId,
    });

    return { reason: "missing_subscription_contract_id", status: "skipped" };
  }

  const alignment = resolveFirstOrderBillingAlignment(firstDeliverySchedule);

  if (!alignment) {
    console.log("[BILLING_ALIGNMENT] skipped", {
      reason: "missing_delivery_schedule",
      selectionId,
      shopifyOrderId,
      subscriptionContractId,
    });

    return { reason: "missing_delivery_schedule", status: "skipped" };
  }

  return alignBillingWithDeliverySchedule({
    admin,
    alignedNextBillingDate: alignment.alignedNextBillingDate,
    currentDeliveryDate: alignment.firstDeliveryDate,
    nextDeliveryDate: alignment.nextDeliveryDate,
    selectionId,
    shopifyOrderId,
    subscriptionContractId,
  });
};

export const alignRenewalBillingWithDeliverySchedule = async ({
  admin,
  renewalScheduledDeliveryDate,
  selectionId,
  shopifyOrderId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  renewalScheduledDeliveryDate: DeliveryDateString | null;
  selectionId: string;
  shopifyOrderId: string;
  subscriptionContractId: string | null;
}): Promise<AlignRenewalBillingResult> => {
  if (!subscriptionContractId) {
    console.log("[BILLING_ALIGNMENT] skipped", {
      reason: "missing_subscription_contract_id",
      selectionId,
      shopifyOrderId,
    });

    return { reason: "missing_subscription_contract_id", status: "skipped" };
  }

  if (!renewalScheduledDeliveryDate) {
    console.log("[BILLING_ALIGNMENT] skipped", {
      reason: "missing_renewal_delivery_date",
      selectionId,
      shopifyOrderId,
      subscriptionContractId,
    });

    return { reason: "missing_renewal_delivery_date", status: "skipped" };
  }

  const alignedNextBillingDate = resolveNextBillingCycleAfterDelivery(
    renewalScheduledDeliveryDate,
  );

  if (!alignedNextBillingDate) {
    console.log("[BILLING_ALIGNMENT] skipped", {
      reason: "missing_aligned_billing_date",
      renewalScheduledDeliveryDate,
      selectionId,
      shopifyOrderId,
      subscriptionContractId,
    });

    return { reason: "missing_aligned_billing_date", status: "skipped" };
  }

  return alignBillingWithDeliverySchedule({
    admin,
    alignedNextBillingDate,
    currentDeliveryDate: renewalScheduledDeliveryDate,
    nextDeliveryDate: computeNextWeeklyDeliveryDate(renewalScheduledDeliveryDate),
    selectionId,
    shopifyOrderId,
    subscriptionContractId,
  });
};

export type AlignResumeDeliveryScheduleResult =
  | {
      alignedNextBillingDate: Date;
      nextDeliveryAfterResume: DeliveryDateString;
      previousNextBillingDate: Date | null;
      resumeTargetDeliveryDate: DeliveryDateString;
      status: "aligned";
    }
  | { reason: string; status: "skipped" }
  | { error: string; status: "failed" };

const alignResumeDeliveryScheduleOnShopify = async ({
  admin,
  alignedNextBillingDate,
  mode,
  resumeSchedule,
  selectionId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  alignedNextBillingDate: Date;
  mode: ResumeDeliveryScheduleMode;
  resumeSchedule: ResumeDeliveryScheduleResolution;
  selectionId: string;
  subscriptionContractId: string;
}): Promise<AlignResumeDeliveryScheduleResult> => {
  let previousNextBillingDate: Date | null = null;

  try {
    previousNextBillingDate = await fetchSubscriptionContractNextBillingDate(
      admin,
      subscriptionContractId,
    );
  } catch (error) {
    console.log("[RESUME_ALIGNMENT] previous nextBillingDate fetch failed", {
      error: error instanceof Error ? error.message : error,
      mode,
      selectionId,
      subscriptionContractId,
    });
  }

  try {
    const shopifyUpdate = await setSubscriptionContractNextBillingDate(
      admin,
      subscriptionContractId,
      alignedNextBillingDate,
    );

    if (!shopifyUpdate.ok) {
      console.log("[RESUME_ALIGNMENT] failed", {
        error: shopifyUpdate.error,
        mode,
        nextDeliveryAfterResume: resumeSchedule.nextDeliveryAfterResume,
        previousNextBillingDate: previousNextBillingDate?.toISOString() ?? null,
        resumeTargetDeliveryDate: resumeSchedule.resumeTargetDeliveryDate,
        selectionId,
        subscriptionContractId,
        targetNextBillingDate: alignedNextBillingDate.toISOString(),
      });

      return { error: shopifyUpdate.error, status: "failed" };
    }

    await db.subscriptionMealSelection.update({
      data: {
        nextBillingDate: shopifyUpdate.nextBillingDate,
        nextScheduledDeliveryDate: resumeSchedule.resumeTargetDeliveryDate,
      },
      where: { id: selectionId },
    });

    const anchorResult = await ensureSaturdayBillingAnchorOnContract({
      admin,
      selectionId,
      source: "resume_billing_alignment",
      subscriptionContractId,
    });
    if (anchorResult.status === "failed") {
      console.log("[RESUME_ALIGNMENT] saturday_anchor_failed_after_nbd_align", {
        reason: anchorResult.reason ?? null,
        selectionId,
        subscriptionContractId,
      });
      captureTechnicalError(
        new Error(
          `[SATURDAY_BILLING_ANCHOR] failed_after_resume_nbd_align: ${
            anchorResult.reason ?? "unknown"
          }`,
        ),
        {
          errorCode: "saturday_billing_anchor_failed",
          selectionId,
          source: "resume_billing_alignment",
          subscriptionContractId,
        },
      );
    }

    console.log("[RESUME_ALIGNMENT] aligned", {
      alignedNextBillingDate: shopifyUpdate.nextBillingDate.toISOString(),
      mode,
      nextDeliveryAfterResume: resumeSchedule.nextDeliveryAfterResume,
      previousNextBillingDate: previousNextBillingDate?.toISOString() ?? null,
      resumeTargetDeliveryDate: resumeSchedule.resumeTargetDeliveryDate,
      saturdayAnchorStatus: anchorResult.status,
      selectionId,
      subscriptionContractId,
    });

    return {
      alignedNextBillingDate: shopifyUpdate.nextBillingDate,
      nextDeliveryAfterResume: resumeSchedule.nextDeliveryAfterResume,
      previousNextBillingDate,
      resumeTargetDeliveryDate: resumeSchedule.resumeTargetDeliveryDate,
      status: "aligned",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    console.log("[RESUME_ALIGNMENT] failed", {
      error: message,
      mode,
      nextDeliveryAfterResume: resumeSchedule.nextDeliveryAfterResume,
      previousNextBillingDate: previousNextBillingDate?.toISOString() ?? null,
      resumeTargetDeliveryDate: resumeSchedule.resumeTargetDeliveryDate,
      selectionId,
      subscriptionContractId,
      targetNextBillingDate: alignedNextBillingDate.toISOString(),
    });

    return { error: message, status: "failed" };
  }
};

export const alignScheduledResumeWithDeliverySchedule = async ({
  admin,
  resumeSchedule,
  selectionId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  resumeSchedule: ResumeDeliveryScheduleResolution | null;
  selectionId: string;
  subscriptionContractId: string | null;
}): Promise<AlignResumeDeliveryScheduleResult> => {
  if (!subscriptionContractId) {
    console.log("[RESUME_ALIGNMENT] skipped", {
      reason: "missing_subscription_contract_id",
      selectionId,
    });

    return { reason: "missing_subscription_contract_id", status: "skipped" };
  }

  if (!resumeSchedule) {
    console.log("[RESUME_ALIGNMENT] skipped", {
      reason: "missing_resume_delivery_schedule",
      selectionId,
      subscriptionContractId,
    });

    return { reason: "missing_resume_delivery_schedule", status: "skipped" };
  }

  return alignResumeDeliveryScheduleOnShopify({
    admin,
    alignedNextBillingDate: resumeSchedule.alignedNextBillingDate,
    mode: "schedule_only",
    resumeSchedule,
    selectionId,
    subscriptionContractId,
  });
};

export const alignImmediatePaymentResumeWithDeliverySchedule = async ({
  admin,
  paymentAt,
  selection,
  selectionId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  paymentAt: Date;
  selection: {
    nextScheduledDeliveryDate: string | null;
    preferredDeliveryWeekday: number | null;
  };
  selectionId: string;
  subscriptionContractId: string;
}): Promise<AlignResumeDeliveryScheduleResult> => {
  const resumeSchedule = resolveResumeDeliverySchedule({
    mode: "immediate_payment",
    now: paymentAt,
    selection,
    selectionId,
  });

  if (!resumeSchedule) {
    console.log("[RESUME_ALIGNMENT] skipped", {
      reason: "missing_resume_delivery_schedule",
      selectionId,
      subscriptionContractId,
    });

    return { reason: "missing_resume_delivery_schedule", status: "skipped" };
  }

  return alignResumeDeliveryScheduleOnShopify({
    admin,
    alignedNextBillingDate: resumeSchedule.alignedNextBillingDate,
    mode: "immediate_payment",
    resumeSchedule,
    selectionId,
    subscriptionContractId,
  });
};

const toReferenceDate = (
  orderCreatedAt: Date | null | undefined,
): DeliveryDateString | null => {
  if (!orderCreatedAt || Number.isNaN(orderCreatedAt.getTime())) {
    return null;
  }

  try {
    return referenceDateFromInstant(orderCreatedAt);
  } catch {
    return null;
  }
};

const isValidPreferredDeliveryWeekday = (
  value: number | null | undefined,
): value is number =>
  value != null &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 6;

export const resolveFirstOrderDeliverySchedule = ({
  lineItemProperties,
  orderCreatedAt,
}: {
  lineItemProperties: LineItemProperty[] | undefined;
  orderCreatedAt: Date | null | undefined;
}): FirstOrderDeliveryScheduleResolution | null => {
  const desiredDeliveryDate =
    getDeliveryDateFromLineItemProperties(lineItemProperties);

  if (!desiredDeliveryDate) {
    return null;
  }

  const referenceDate = toReferenceDate(orderCreatedAt);

  if (!referenceDate) {
    return null;
  }

  const weeklySchedule = scheduleWeeklyFirstOrderDeliveryDate({
    desiredDeliveryDate,
    fromCustomerChoice: true,
    referenceDate,
  });

  // Capacity-full builder Thursdays must never fall through to legacy J+3/J+10.
  if (
    !weeklySchedule &&
    isUnavailableBuilderDeliveryThursday(desiredDeliveryDate)
  ) {
    return null;
  }

  const schedule =
    weeklySchedule ??
    scheduleDeliveryDate({
      desiredDeliveryDate,
      fromCustomerChoice: true,
      referenceDate,
    });

  return {
    deliveryRescheduleReason: schedule.deliveryRescheduleReason,
    desiredDeliveryDate: schedule.desiredDeliveryDate,
    preferredDeliveryWeekday: getWeekday(schedule.scheduledDeliveryDate),
    referenceDate,
    scheduledDeliveryDate: schedule.scheduledDeliveryDate,
  };
};

export const logDeliveryProjection = ({
  effectiveDeliveryDate,
  preferredDeliveryWeekday,
  projectedFromStoredDate,
  selectionId,
  shopifyOrderId,
  wasProjected,
}: {
  effectiveDeliveryDate: DeliveryDateString | null;
  preferredDeliveryWeekday: number | null;
  projectedFromStoredDate: DeliveryDateString | null;
  selectionId?: string;
  shopifyOrderId?: string;
  wasProjected: boolean;
}) => {
  try {
    console.log("[DELIVERY_PROJECTION]", {
      effectiveDeliveryDate,
      preferredDeliveryWeekday,
      projectedFromStoredDate,
      selectionId,
      shopifyOrderId,
      wasProjected,
    });
  } catch {
    // Logger must never throw.
  }
};

/**
 * BOX-CHANGE-7H — renewal delivery date for a paid billing cycle.
 *
 * Semantics of selection.nextScheduledDeliveryDate (not always "next unpaid"):
 * - May still point at a cycle already paid (first checkout / last renewal) while
 *   that delivery date remains upcoming → premature path must +7 via billing-target.
 * - May already point at the next unpaid week after a prior payment advanced it →
 *   must KEEP that date (do not +7 again before meal cutoff).
 * - May be past → projectActive catch-up only (never billing-target again).
 *
 * `storedDeliveryHasPaidBoxOrder` is required when the stored date is still
 * upcoming: true = paid current cycle (billing-target), false = unpaid target
 * (keep). Callers that cannot prove paid vs unpaid must not invent a date —
 * pass an explicit boolean from BoxOrder evidence, or the resolver returns null
 * only when the upcoming branch would otherwise be ambiguous (missing proof is
 * a caller bug: always pass the boolean).
 */
export const resolveRenewalDeliveryScheduleFromSelection = ({
  orderCreatedAt,
  selection,
  selectionId,
  shopifyOrderId,
  storedDeliveryHasPaidBoxOrder,
}: {
  orderCreatedAt: Date | null | undefined;
  selection: {
    nextScheduledDeliveryDate: string | null;
    preferredDeliveryWeekday: number | null;
  };
  selectionId?: string;
  shopifyOrderId?: string;
  /**
   * Whether a non-cancelled, non-simulated BoxOrder already exists for
   * `selection.nextScheduledDeliveryDate`. Required to distinguish premature
   * (paid upcoming → +7) from unpaid upcoming target (keep). Ignored when the
   * stored date is past (catch-up path).
   */
  storedDeliveryHasPaidBoxOrder: boolean;
}): RenewalDeliveryScheduleResolution | null => {
  const referenceInstant =
    orderCreatedAt && !Number.isNaN(orderCreatedAt.getTime())
      ? orderCreatedAt
      : new Date();

  const referenceDate = toReferenceDate(referenceInstant);

  if (!referenceDate) {
    return null;
  }

  const projection = projectActiveScheduledDeliveryDate({
    nextScheduledDeliveryDate: selection.nextScheduledDeliveryDate,
    now: referenceInstant,
    preferredDeliveryWeekday: selection.preferredDeliveryWeekday,
  });

  const storedDate = parseDeliveryDate(selection.nextScheduledDeliveryDate);
  const todayParis = referenceDateFromInstant(referenceInstant);

  let scheduledDeliveryDate: DeliveryDateString | null = null;
  let usedBillingTarget = false;

  if (storedDate && storedDate >= todayParis) {
    if (storedDeliveryHasPaidBoxOrder) {
      // Paid cycle still upcoming — renewal pays the next unpaid (billing-target).
      scheduledDeliveryDate = resolveBillingTargetDeliveryDate({
        now: referenceInstant,
        projectedActiveDeliveryDate: storedDate,
      });
      usedBillingTarget = true;
    } else {
      // Unpaid upcoming target already stored — keep it (no pre-cutoff +7 skip).
      scheduledDeliveryDate = storedDate;
    }
  } else if (projection.effectiveDeliveryDate) {
    // Stored date past (or missing with weekday fallback) — catch-up only.
    scheduledDeliveryDate = projection.effectiveDeliveryDate;
  }

  logDeliveryProjection({
    effectiveDeliveryDate: scheduledDeliveryDate,
    preferredDeliveryWeekday: selection.preferredDeliveryWeekday,
    projectedFromStoredDate: projection.projectedFromStoredDate,
    selectionId,
    shopifyOrderId,
    wasProjected: usedBillingTarget || projection.wasProjected,
  });

  if (!scheduledDeliveryDate) {
    return null;
  }

  return {
    deliveryRescheduleReason: null,
    desiredDeliveryDate: scheduledDeliveryDate,
    referenceDate,
    scheduledDeliveryDate,
  };
};

/** Kitchen BoxOrder already exists for this selection + delivery date (paid cycle proof). */
export const findPaidBoxOrderForDeliveryDate = async ({
  scheduledDeliveryDate,
  shop,
  subscriptionSelectionId,
}: {
  scheduledDeliveryDate: string;
  shop: string;
  subscriptionSelectionId: string;
}) =>
  db.boxOrder.findFirst({
    select: {
      id: true,
      shopifyOrderId: true,
      shopifyOrderName: true,
    },
    where: {
      scheduledDeliveryDate,
      shop,
      subscriptionSelectionId,
      ...KITCHEN_PREPARATION_BOX_ORDER_WHERE,
    },
  });

/** Another non-simulated BoxOrder already owns this selection+delivery cycle. */
export const findRenewalDeliveryCycleCollision = async ({
  shop,
  shopifyOrderId,
  scheduledDeliveryDate,
  subscriptionSelectionId,
}: {
  shop: string;
  shopifyOrderId: string;
  scheduledDeliveryDate: string;
  subscriptionSelectionId: string;
}) =>
  db.boxOrder.findFirst({
    select: {
      id: true,
      shopifyOrderId: true,
      shopifyOrderName: true,
    },
    where: {
      NOT: { shopifyOrderId },
      scheduledDeliveryDate,
      shop,
      subscriptionSelectionId,
      ...KITCHEN_PREPARATION_BOX_ORDER_WHERE,
    },
  });

export const resolveRenewalDeliverySchedule = ({
  orderCreatedAt,
  preferredDeliveryWeekday,
}: {
  orderCreatedAt: Date | null | undefined;
  preferredDeliveryWeekday: number | null | undefined;
}): RenewalDeliveryScheduleResolution | null => {
  if (!isValidPreferredDeliveryWeekday(preferredDeliveryWeekday)) {
    return null;
  }

  const referenceDate = toReferenceDate(orderCreatedAt);

  if (!referenceDate) {
    return null;
  }

  const schedule = computeRenewalDeliveryDate({
    preferredDeliveryWeekday,
    referenceDate,
  });

  return {
    deliveryRescheduleReason: schedule.deliveryRescheduleReason,
    desiredDeliveryDate: schedule.desiredDeliveryDate,
    referenceDate,
    scheduledDeliveryDate: schedule.scheduledDeliveryDate,
  };
};

export const logDeliveryScheduleEvent = ({
  deliveryRescheduleReason = null,
  desiredDeliveryDate = null,
  event,
  isRenewal,
  referenceDate = null,
  scheduledDeliveryDate = null,
  shop,
  shopifyOrderId,
}: {
  deliveryRescheduleReason?: DeliveryRescheduleReason | null;
  desiredDeliveryDate?: DeliveryDateString | null;
  event: DeliveryScheduleLogEvent;
  isRenewal: boolean;
  referenceDate?: DeliveryDateString | null;
  scheduledDeliveryDate?: DeliveryDateString | null;
  shop: string;
  shopifyOrderId: string;
}) => {
  try {
    console.log("[DELIVERY]", {
      deliveryRescheduleReason,
      desiredDeliveryDate,
      event,
      isRenewal,
      referenceDate,
      scheduledDeliveryDate,
      shop,
      shopifyOrderId,
    });
  } catch {
    // Logger must never throw.
  }
};
