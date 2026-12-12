import type { Prisma } from "@prisma/client";

import db from "../../db.server";
import {
  findMatchingSubscriptionMealSelection,
  hasSelectedMealContent,
  isFirstSubscriptionCheckoutOrder,
  isSubscriptionOrder,
  reconcilePendingContractForSelection,
  reconcileSubscriptionSelectionWithContract,
  type OrdersCreateDecision,
  upsertSubscriptionMealSelectionFromFirstOrder,
  resolveSubscriptionContractId,
} from "../../services/subscriptionMealSelection.server";
import {
  completeResumeRenewalFromWebhook,
  isResumeOrderAlreadyScheduled,
  isResumeRenewalOrder,
} from "../../services/subscriptionBillingWorker.server";
import { closeRecoveryOnSuccessfulOrder } from "../../services/subscriptionPaymentRecovery.server";
import {
  markMealSelectionExplicitForCurrentDelivery,
  resetSubscriptionPausedEmailSentAt,
} from "../../services/email/email.server";
import { EMAIL_EVENT_TYPE } from "../../constants/emailEvent";
import {
  backfillSubscriptionCreatedStampFromSentEvent,
  buildSubscriptionCreatedEmailEventIdempotencyKey,
  EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_SELECTION,
  ensureAndProcessEmailEventImmediately,
} from "../../services/email/email-outbox-event-driven.server";
import {
  convertCheckoutLead,
  shouldConvertCheckoutLead,
} from "../../services/checkoutLeadConversion.server";
import {
  getPropertyValue,
  getSelectedMealsFromLineItemProperties,
} from "../../utils/orderLineItemProperties";
import { normalizeShopifyId } from "../../utils/shopifyIds.server";
import { unauthenticated } from "../../shopify.server";
import {
  alignFirstOrderBillingWithDeliverySchedule,
  alignRenewalBillingWithDeliverySchedule,
  findPaidBoxOrderForDeliveryDate,
  findRenewalDeliveryCycleCollision,
  logDeliveryScheduleEvent,
  resolveFirstOrderDeliverySchedule,
  resolveRenewalDeliveryScheduleFromSelection,
  type FirstOrderDeliveryScheduleResolution,
  type RenewalDeliveryScheduleResolution,
} from "../../services/deliverySchedule.server";
import {
  DELIVERY_RESCHEDULE_REASON,
  type DeliveryRescheduleReason,
} from "../../constants/deliverySchedule";
import type { DeliveryDateString } from "../../utils/deliveryDate";
import { classifyOrdersCreateCycle } from "./orders-create-cycle-classification.server";
import {
  boxOrderObjectiveSnapshotWriteData,
  resolveBoxOrderObjectiveSnapshotFromOrder,
} from "./box-order-objective-snapshot.server";
import { findBoxLineItem, getCustomerName } from "./orders-create-parsers";
import type { OrdersCreateWebhookPayload } from "./orders-create-types";
import { isBuilderDeliveryThursdayAcceptingFirstOrders } from "../builder/builder-delivery-capacity.server";

const buildBoxOrderDeliveryData = (
  schedule:
    | FirstOrderDeliveryScheduleResolution
    | RenewalDeliveryScheduleResolution
    | null,
) => {
  if (!schedule) {
    return {};
  }

  return {
    deliveryRescheduleReason: schedule.deliveryRescheduleReason,
    desiredDeliveryDate: schedule.desiredDeliveryDate,
    scheduledDeliveryDate: schedule.scheduledDeliveryDate,
  };
};

const logResolvedDeliverySchedule = ({
  isRenewal,
  schedule,
  shop,
  shopifyOrderId,
}: {
  isRenewal: boolean;
  schedule:
    | FirstOrderDeliveryScheduleResolution
    | RenewalDeliveryScheduleResolution
    | null;
  shop: string;
  shopifyOrderId: string;
}) => {
  if (!schedule) {
    logDeliveryScheduleEvent({
      event: "skipped",
      isRenewal,
      shop,
      shopifyOrderId,
    });
    return;
  }

  logDeliveryScheduleEvent({
    deliveryRescheduleReason: schedule.deliveryRescheduleReason,
    desiredDeliveryDate: schedule.desiredDeliveryDate,
    event: schedule.deliveryRescheduleReason ? "rescheduled" : "scheduled",
    isRenewal,
    referenceDate: schedule.referenceDate,
    scheduledDeliveryDate: schedule.scheduledDeliveryDate,
    shop,
    shopifyOrderId,
  });
};

export const handleOrdersCreateWebhook = async ({
  payload,
  shop,
  topic,
}: {
  payload: OrdersCreateWebhookPayload;
  shop: string;
  topic: string;
}) => {
  const order = payload;

  console.log(`[ORDERS_CREATE] Received ${topic} webhook for ${shop}`);

  const boxLineItem = findBoxLineItem(order);

  if (!boxLineItem || !order.id) {
    return;
  }

  const shopifyOrderId = String(order.id);
  const shopifyOrderName = order.name ?? null;
  const orderType = getPropertyValue(boxLineItem.properties, "Type de commande");
  const parsedMealsCount = Number.parseInt(
    getPropertyValue(boxLineItem.properties, "Nombre de repas") ?? "",
    10,
  );
  const lineItemSelectedMeals = getSelectedMealsFromLineItemProperties(
    boxLineItem.properties,
  );
  const rawOrder = JSON.parse(JSON.stringify(order)) as Prisma.InputJsonValue;
  const customerEmail =
    order.email ?? order.contact_email ?? order.customer?.email ?? null;
  const customerShopifyId = normalizeShopifyId(order.customer?.id);
  const boxTitle = boxLineItem.title ?? boxLineItem.name ?? null;

  const isSubscription = isSubscriptionOrder({
    boxLineItem,
    lineItemProperties: boxLineItem.properties,
    orderType,
    rawOrder: order,
  });

  const isFirstCheckout = isFirstSubscriptionCheckoutOrder({
    lineItemProperties: boxLineItem.properties,
    orderType,
  });

  const subscriptionContractIdRaw = isSubscription
    ? await resolveSubscriptionContractId({
        isSubscription,
        lineItemProperties: boxLineItem.properties,
        rawOrder: order,
        retryOnMiss: isFirstCheckout,
        shop,
        shopifyOrderId,
      })
    : null;
  const subscriptionContractId = subscriptionContractIdRaw
    ? normalizeShopifyId(subscriptionContractIdRaw)
    : null;

  console.log("[SUBSCRIPTION_SELECTION] contract lookup", {
    contractDetected: Boolean(subscriptionContractId),
    isSubscription,
    orderId: shopifyOrderId,
    orderName: shopifyOrderName,
    shop,
    subscriptionContractId,
    subscriptionContractIdRaw,
  });

  let matchedSelection = isSubscription
    ? await findMatchingSubscriptionMealSelection({
        boxTitle,
        customerShopifyId,
        lineItemProperties: boxLineItem.properties,
        rawOrder: order,
        resolvedSubscriptionContractId: subscriptionContractId,
        shop,
        shopifyOrderId,
      })
    : null;

  let reconciliationReason: string | null = null;
  let reconciliationSource: string | null = null;

  if (
    isSubscription &&
    subscriptionContractId &&
    !matchedSelection &&
    !isFirstCheckout
  ) {
    const { admin } = await unauthenticated.admin(shop);
    const reconciled = await reconcileSubscriptionSelectionWithContract({
      admin,
      currentShopifyOrderId: shopifyOrderId,
      shop,
      subscriptionContractId,
    });

    reconciliationReason = reconciled.reason;
    reconciliationSource = reconciled.source;

    if (reconciled.selection) {
      matchedSelection = reconciled.selection;
      console.log("[SUBSCRIPTION_SELECTION] orphan renewal recovered", {
        action: "reconcile_orphan_renewal",
        reason: reconciled.reason,
        selectionId: reconciled.selection.id,
        shopifyOrderId,
        source: reconciled.source,
        subscriptionContractId,
      });
    } else {
      console.log("[SUBSCRIPTION_SELECTION] orphan renewal not recovered", {
        action: "orphan_renewal",
        reason: reconciled.reason,
        shopifyOrderId,
        source: reconciled.source,
        subscriptionContractId,
      });
    }
  }

  const existingBoxOrder = await db.boxOrder.findUnique({
    select: {
      deliveryRescheduleReason: true,
      desiredDeliveryDate: true,
      id: true,
      isSubscriptionRenewal: true,
      scheduledDeliveryDate: true,
      selectedMealsSource: true,
    },
    where: {
      shop_shopifyOrderId: {
        shop,
        shopifyOrderId,
      },
    },
  });

  const {
    isAttachedToIncomingOrder,
    isFirstOrderReplay,
    isRenewal,
    isRenewalOrderReplay,
    isSameOrderReplay,
  } = classifyOrdersCreateCycle({
    hasExistingBoxOrder: Boolean(existingBoxOrder),
    isSubscription,
    matchedSelectionShopifyOrderId: matchedSelection?.shopifyOrderId,
    shopifyOrderId,
  });

  let decision: OrdersCreateDecision = "not_subscription";

  if (isSubscription) {
    if (matchedSelection) {
      decision = "attach_existing";
    } else if (subscriptionContractId && !isFirstCheckout) {
      decision = "orphan_renewal";
    } else {
      decision = "create_first_subscription";
    }
  }

  const isResumeRenewal = Boolean(
    matchedSelection && isResumeRenewalOrder(matchedSelection),
  );
  const shouldConvertLead = shouldConvertCheckoutLead({
    isCreateFirstSubscription: decision === "create_first_subscription",
    isFirstOrderReplay,
    isResumeRenewal,
  });

  const freshMatchedSelection =
    isRenewal && matchedSelection
      ? await db.subscriptionMealSelection.findUnique({
          where: { id: matchedSelection.id },
        })
      : null;

  const selectedMealsSource = isRenewal
    ? "saved_selection"
    : "order_properties";
  const renewalMeals = freshMatchedSelection?.selectedMeals;
  const selectedMealsJson = (
    isRenewal && hasSelectedMealContent(renewalMeals)
      ? renewalMeals
      : hasSelectedMealContent(lineItemSelectedMeals)
        ? lineItemSelectedMeals
        : renewalMeals ?? lineItemSelectedMeals
  ) as Prisma.InputJsonValue;
  const resolvedOrderType =
    orderType ?? (isSubscription ? "Abonnement hebdomadaire" : null);
  const resolvedMealsCount = isRenewal
    ? (matchedSelection?.mealsCount ?? null)
    : Number.isNaN(parsedMealsCount)
      ? null
      : parsedMealsCount;
  const resolvedBoxTitle = isRenewal
    ? (matchedSelection?.boxTitle ?? boxTitle)
    : boxTitle;
  const resolvedSubscriptionContractId = isSubscription
    ? (subscriptionContractId ??
      normalizeShopifyId(matchedSelection?.subscriptionContractId) ??
      null)
    : null;

  const orderCreatedAt = order.created_at
    ? new Date(order.created_at)
    : new Date();

  let firstOrderDeliverySchedule = !isRenewal
    ? resolveFirstOrderDeliverySchedule({
        lineItemProperties: boxLineItem.properties,
        orderCreatedAt,
      })
    : null;

  // Soft capacity gate for NEW first orders only — never renewals,
  // never same-order replay. Do not auto-reschedule to another Thursday.
  // Paid orders must keep scheduledDeliveryDate for kitchen prep; mark an
  // explicit exception instead of wiping the date (P0 billing/prep incident).
  if (
    !isRenewal &&
    !isSameOrderReplay &&
    firstOrderDeliverySchedule?.scheduledDeliveryDate
  ) {
    const accepting = await isBuilderDeliveryThursdayAcceptingFirstOrders({
      excludeShopifyOrderId: shopifyOrderId,
      shop,
      thursdayDate: firstOrderDeliverySchedule.scheduledDeliveryDate,
    });
    if (!accepting) {
      console.log("[ORDERS_CREATE] first-order capacity full — schedule kept with exception", {
        deliveryRescheduleReason:
          DELIVERY_RESCHEDULE_REASON.CAPACITY_FULL_NEEDS_RESOLUTION,
        scheduledDeliveryDate: firstOrderDeliverySchedule.scheduledDeliveryDate,
        shopifyOrderId,
      });
      // Keep log token "first-order capacity full" for existing observability tests.
      console.log("[ORDERS_CREATE] first-order capacity full", {
        scheduledDeliveryDate: firstOrderDeliverySchedule.scheduledDeliveryDate,
        shopifyOrderId,
      });
      firstOrderDeliverySchedule = {
        ...firstOrderDeliverySchedule,
        deliveryRescheduleReason:
          DELIVERY_RESCHEDULE_REASON.CAPACITY_FULL_NEEDS_RESOLUTION,
      };
    }
  }

  let renewalDeliverySchedule: RenewalDeliveryScheduleResolution | null = null;

  if (isRenewal && matchedSelection) {
    if (
      isRenewalOrderReplay &&
      existingBoxOrder?.scheduledDeliveryDate
    ) {
      // Same Shopify order already persisted — converge to that cycle, never +7 again.
      renewalDeliverySchedule = {
        deliveryRescheduleReason:
          (existingBoxOrder.deliveryRescheduleReason as DeliveryRescheduleReason | null) ??
          null,
        desiredDeliveryDate: (existingBoxOrder.desiredDeliveryDate ??
          existingBoxOrder.scheduledDeliveryDate) as DeliveryDateString,
        referenceDate:
          existingBoxOrder.scheduledDeliveryDate as DeliveryDateString,
        scheduledDeliveryDate:
          existingBoxOrder.scheduledDeliveryDate as DeliveryDateString,
      };
      console.log("[ORDERS_CREATE] same-order renewal replay — preserving schedule", {
        boxOrderId: existingBoxOrder.id,
        scheduledDeliveryDate: existingBoxOrder.scheduledDeliveryDate,
        selectionId: matchedSelection.id,
        shopifyOrderId,
      });
    } else {
      const storedDeliveryDate = matchedSelection.nextScheduledDeliveryDate;
      const paidBoxForStoredDelivery = storedDeliveryDate
        ? await findPaidBoxOrderForDeliveryDate({
            scheduledDeliveryDate: storedDeliveryDate,
            shop,
            subscriptionSelectionId: matchedSelection.id,
          })
        : null;

      renewalDeliverySchedule = resolveRenewalDeliveryScheduleFromSelection({
        orderCreatedAt,
        selection: {
          nextScheduledDeliveryDate:
            matchedSelection.nextScheduledDeliveryDate,
          preferredDeliveryWeekday: matchedSelection.preferredDeliveryWeekday,
        },
        selectionId: matchedSelection.id,
        shopifyOrderId,
        storedDeliveryHasPaidBoxOrder: Boolean(paidBoxForStoredDelivery),
      });

      // BOX-CHANGE-7H: distinct Shopify order must not steal an already-paid cycle.
      // Replay of the same shopifyOrderId is excluded by the collision query.
      if (renewalDeliverySchedule) {
        const cycleCollision = await findRenewalDeliveryCycleCollision({
          scheduledDeliveryDate: renewalDeliverySchedule.scheduledDeliveryDate,
          shop,
          shopifyOrderId,
          subscriptionSelectionId: matchedSelection.id,
        });

        if (cycleCollision) {
          console.log("[DELIVERY] renewal_cycle_collision fail-closed", {
            collidingBoxOrderId: cycleCollision.id,
            collidingShopifyOrderId: cycleCollision.shopifyOrderId,
            collidingShopifyOrderName: cycleCollision.shopifyOrderName,
            scheduledDeliveryDate: renewalDeliverySchedule.scheduledDeliveryDate,
            selectionId: matchedSelection.id,
            shopifyOrderId,
          });
          renewalDeliverySchedule = null;
        }
      }
    }
  }

  const deliverySchedule = isRenewal
    ? renewalDeliverySchedule
    : firstOrderDeliverySchedule;

  logResolvedDeliverySchedule({
    isRenewal,
    schedule: deliverySchedule,
    shop,
    shopifyOrderId,
  });

  const boxOrderDeliveryData = buildBoxOrderDeliveryData(deliverySchedule);

  let objectiveSnapshotWrite: ReturnType<
    typeof boxOrderObjectiveSnapshotWriteData
  > = {};

  try {
    const { admin: objectiveAdmin } = await unauthenticated.admin(shop);
    const objectiveSnapshot = await resolveBoxOrderObjectiveSnapshotFromOrder({
      admin: objectiveAdmin,
      order,
    });
    objectiveSnapshotWrite =
      boxOrderObjectiveSnapshotWriteData(objectiveSnapshot);

    console.log("[ORDERS_CREATE] box objective snapshot", {
      boxVariantShopifyId:
        "boxVariantShopifyId" in objectiveSnapshotWrite
          ? objectiveSnapshotWrite.boxVariantShopifyId
          : null,
      objective:
        "objective" in objectiveSnapshotWrite
          ? objectiveSnapshotWrite.objective
          : null,
      resolved: Object.keys(objectiveSnapshotWrite).length > 0,
      shopifyOrderId,
    });
  } catch (error) {
    console.log("[ORDERS_CREATE] box objective snapshot failed", {
      error: error instanceof Error ? error.message : error,
      shopifyOrderId,
    });
  }

  console.log("[SUBSCRIPTION_SELECTION] order processed", {
    decision,
    isAttachedToIncomingOrder,
    isFirstOrderReplay,
    isRenewal,
    isRenewalOrderReplay,
    isResumeRenewal,
    isSameOrderReplay,
    isSubscription,
    matchedSelectionId: matchedSelection?.id ?? null,
    mealSnapshotSource: selectedMealsSource,
    orderId: shopifyOrderId,
    orderName: shopifyOrderName,
    reconciliationReason,
    reconciliationSource,
    shop,
    shouldConvertLead,
    subscriptionContractId: resolvedSubscriptionContractId,
  });

  await db.boxOrder.upsert({
    create: {
      boxTitle: resolvedBoxTitle,
      customerEmail,
      customerName: getCustomerName(order.customer),
      financialStatus: order.financial_status ?? null,
      fulfillmentStatus: order.fulfillment_status ?? null,
      isSubscriptionRenewal: isRenewal,
      mealsCount: resolvedMealsCount,
      orderType: resolvedOrderType,
      rawOrder,
      selectedMeals: selectedMealsJson,
      selectedMealsSource,
      shop,
      shopifyOrderId,
      shopifyOrderName,
      subscriptionContractId: resolvedSubscriptionContractId,
      subscriptionSelectionId:
        isRenewal || decision === "attach_existing"
          ? (matchedSelection?.id ?? null)
          : null,
      ...boxOrderDeliveryData,
      ...objectiveSnapshotWrite,
    },
    update: {
      boxTitle: resolvedBoxTitle,
      customerEmail,
      customerName: getCustomerName(order.customer),
      financialStatus: order.financial_status ?? null,
      fulfillmentStatus: order.fulfillment_status ?? null,
      isSubscriptionRenewal: isRenewal,
      mealsCount: resolvedMealsCount,
      orderType: resolvedOrderType,
      rawOrder,
      selectedMeals: selectedMealsJson,
      selectedMealsSource,
      shopifyOrderName,
      subscriptionContractId: resolvedSubscriptionContractId,
      subscriptionSelectionId:
        isRenewal || decision === "attach_existing"
          ? (matchedSelection?.id ?? null)
          : null,
      ...boxOrderDeliveryData,
      // Only spreads when resolved — never nulls an existing historical snapshot.
      ...objectiveSnapshotWrite,
    },
    where: {
      shop_shopifyOrderId: {
        shop,
        shopifyOrderId,
      },
    },
  });

  if (shouldConvertLead) {
    await convertCheckoutLead({
      email: customerEmail,
      shop,
    });
  }

  if (decision === "create_first_subscription") {
    const selection = await upsertSubscriptionMealSelectionFromFirstOrder({
      boxTitle,
      customerEmail,
      customerShopifyId,
      isSubscription,
      lineItemProperties: boxLineItem.properties,
      mealsCount: resolvedMealsCount,
      orderType: resolvedOrderType,
      rawOrder: order,
      selectedMeals: lineItemSelectedMeals as Prisma.InputJsonValue,
      shop,
      shopifyOrderId,
      shopifyOrderName,
      subscriptionContractId: resolvedSubscriptionContractId,
    });

    let linkedSelection = selection;

    if (selection && !normalizeShopifyId(selection.subscriptionContractId)) {
      const { admin } = await unauthenticated.admin(shop);
      const pendingReconciliation = await reconcilePendingContractForSelection({
        admin,
        isSubscription,
        lineItemProperties: boxLineItem.properties,
        rawOrder: order,
        selectionId: selection.id,
        shop,
        shopifyOrderId,
      });

      if (pendingReconciliation.selection) {
        linkedSelection = pendingReconciliation.selection;
        console.log("[SUBSCRIPTION_SELECTION] first order contract reconciled", {
          action: "reconcile_pending_contract",
          reason: pendingReconciliation.reason,
          selectionId: pendingReconciliation.selection.id,
          shopifyOrderId,
          source: pendingReconciliation.source,
          subscriptionContractId:
            pendingReconciliation.selection.subscriptionContractId,
        });
      } else {
        console.log("[SUBSCRIPTION_SELECTION] first order contract pending", {
          action: "pending_contract",
          reason: pendingReconciliation.reason,
          selectionId: selection.id,
          shopifyOrderId,
        });
      }
    }

    if (linkedSelection) {
      await db.boxOrder.update({
        data: { subscriptionSelectionId: linkedSelection.id },
        where: {
          shop_shopifyOrderId: {
            shop,
            shopifyOrderId,
          },
        },
      });

      if (firstOrderDeliverySchedule) {
        await db.subscriptionMealSelection.update({
          data: {
            nextScheduledDeliveryDate:
              firstOrderDeliverySchedule.scheduledDeliveryDate,
            preferredDeliveryWeekday:
              firstOrderDeliverySchedule.preferredDeliveryWeekday,
          },
          where: { id: linkedSelection.id },
        });
      }

      const contractIdForAlignment = normalizeShopifyId(
        linkedSelection.subscriptionContractId,
      );

      if (firstOrderDeliverySchedule || contractIdForAlignment) {
        const { admin } = await unauthenticated.admin(shop);

        await alignFirstOrderBillingWithDeliverySchedule({
          admin,
          firstDeliverySchedule: firstOrderDeliverySchedule,
          selectionId: linkedSelection.id,
          shopifyOrderId,
          subscriptionContractId: contractIdForAlignment,
        });
      }

      try {
        await markMealSelectionExplicitForCurrentDelivery({
          selectionId: linkedSelection.id,
        });
      } catch (error) {
        console.log("[ORDERS_CREATE] meal selection explicit tracking failed", {
          error: error instanceof Error ? error.message : error,
          selectionId: linkedSelection.id,
          shopifyOrderId,
        });
      }

      try {
        await ensureAndProcessEmailEventImmediately({
          backfillStamp: (event) =>
            backfillSubscriptionCreatedStampFromSentEvent({
              event,
              selectionId: linkedSelection.id,
            }),
          input: {
            eventType: EMAIL_EVENT_TYPE.SUBSCRIPTION_CREATED,
            idempotencyKey: buildSubscriptionCreatedEmailEventIdempotencyKey(
              linkedSelection.id,
            ),
            metaJson: null,
            referenceId: linkedSelection.id,
            referenceType: EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_SELECTION,
            shop,
          },
        });
      } catch (error) {
        console.log("[ORDERS_CREATE] subscription-created EmailEvent failed", {
          error: error instanceof Error ? error.message : error,
          selectionId: linkedSelection.id,
          shopifyOrderId,
        });
      }
    }
  }

  if (isRenewal && matchedSelection) {
    if (renewalDeliverySchedule) {
      await db.subscriptionMealSelection.update({
        data: {
          nextScheduledDeliveryDate:
            renewalDeliverySchedule.scheduledDeliveryDate,
        },
        where: { id: matchedSelection.id },
      });
    }

    if (
      subscriptionContractId &&
      normalizeShopifyId(matchedSelection.subscriptionContractId) !==
        subscriptionContractId
    ) {
      await db.subscriptionMealSelection.update({
        data: { subscriptionContractId },
        where: { id: matchedSelection.id },
      });
    }

    try {
      const claimForOrder = await db.subscriptionBillingCycleClaim.findFirst({
        orderBy: { updatedAt: "desc" },
        where: {
          OR: [
            { shopifyOrderId },
            { shopifyOrderId: `gid://shopify/Order/${shopifyOrderId}` },
          ],
          subscriptionMealSelectionId: matchedSelection.id,
        },
      });
      await closeRecoveryOnSuccessfulOrder({
        billingCycleKey: claimForOrder?.billingCycleKey ?? null,
        orderId: shopifyOrderId,
        selectionId: matchedSelection.id,
      });
    } catch (error) {
      console.log("[ORDERS_CREATE] recovery close failed", {
        error: error instanceof Error ? error.message : error,
        selectionId: matchedSelection.id,
        shopifyOrderId,
      });
    }

    const contractIdForSync =
      resolvedSubscriptionContractId ??
      matchedSelection.subscriptionContractId;

    if (!contractIdForSync) {
      console.log("[ORDERS_CREATE] nextBillingDate sync skipped", {
        reason: "missing_subscription_contract_id",
        selectionId: matchedSelection.id,
        shopifyOrderId,
      });
    } else {
      const freshSelection = await db.subscriptionMealSelection.findUnique({
        where: { id: matchedSelection.id },
      });

      const { admin } = await unauthenticated.admin(shop);

      if (freshSelection && isResumeRenewalOrder(freshSelection)) {
        console.log("[ORDERS_CREATE] resume renewal — scheduling from order date", {
          orderCreatedAt: orderCreatedAt.toISOString(),
          resumeAttemptKey: freshSelection.resumeAttemptKey,
          resumeAttemptStatus: freshSelection.resumeAttemptStatus,
          selectionId: matchedSelection.id,
          shopifyOrderId,
        });

        try {
          await completeResumeRenewalFromWebhook({
            admin,
            orderCreatedAt,
            selectionId: matchedSelection.id,
            shopifyOrderId,
            subscriptionContractId: contractIdForSync,
          });

          await resetSubscriptionPausedEmailSentAt({
            selectionId: matchedSelection.id,
          });
        } catch (error) {
          console.log("[ORDERS_CREATE] resume renewal scheduling failed", {
            error: error instanceof Error ? error.message : error,
            selectionId: matchedSelection.id,
            shopifyOrderId,
          });
        }
      } else if (
        freshSelection &&
        isResumeOrderAlreadyScheduled(freshSelection, shopifyOrderId)
      ) {
        console.log("[ORDERS_CREATE] nextBillingDate sync skipped", {
          reason: "resume_already_scheduled",
          nextBillingDate: freshSelection.nextBillingDate?.toISOString() ?? null,
          selectionId: matchedSelection.id,
          shopifyOrderId,
        });
      } else {
        await alignRenewalBillingWithDeliverySchedule({
          admin,
          renewalScheduledDeliveryDate:
            renewalDeliverySchedule?.scheduledDeliveryDate ?? null,
          selectionId: matchedSelection.id,
          shopifyOrderId,
          subscriptionContractId: contractIdForSync,
        });
      }
    }
  }

  // First-order same-order replay: converge selection schedule to raw first-order
  // dates when no later renewal BoxOrder exists. Never advance the cycle.
  if (
    isFirstOrderReplay &&
    matchedSelection &&
    firstOrderDeliverySchedule &&
    decision === "attach_existing"
  ) {
    const laterRenewalBoxOrder = await db.boxOrder.findFirst({
      select: { id: true },
      where: {
        isSubscriptionRenewal: true,
        NOT: { shopifyOrderId },
        shop,
        subscriptionSelectionId: matchedSelection.id,
      },
    });

    if (!laterRenewalBoxOrder) {
      await db.subscriptionMealSelection.update({
        data: {
          nextScheduledDeliveryDate:
            firstOrderDeliverySchedule.scheduledDeliveryDate,
          preferredDeliveryWeekday:
            firstOrderDeliverySchedule.preferredDeliveryWeekday,
        },
        where: { id: matchedSelection.id },
      });
    }
  }

  // First-order same-order replay (late contract / webhook retry): email is
  // idempotent by selection id. Must not live under isRenewal — replays of the
  // checkout order are never renewals.
  if (isFirstOrderReplay && matchedSelection) {
    try {
      await ensureAndProcessEmailEventImmediately({
        backfillStamp: (event) =>
          backfillSubscriptionCreatedStampFromSentEvent({
            event,
            selectionId: matchedSelection.id,
          }),
        input: {
          eventType: EMAIL_EVENT_TYPE.SUBSCRIPTION_CREATED,
          idempotencyKey: buildSubscriptionCreatedEmailEventIdempotencyKey(
            matchedSelection.id,
          ),
          metaJson: null,
          referenceId: matchedSelection.id,
          referenceType: EMAIL_EVENT_REFERENCE_TYPE_SUBSCRIPTION_SELECTION,
          shop,
        },
      });
    } catch (error) {
      console.log("[ORDERS_CREATE] subscription-created EmailEvent failed", {
        error: error instanceof Error ? error.message : error,
        selectionId: matchedSelection.id,
        shopifyOrderId,
      });
    }
  }
};
