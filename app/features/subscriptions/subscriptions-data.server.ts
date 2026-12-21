import { RECOVERY_STATUS } from "../../constants/subscriptionPaymentRecovery";
import {
  isTerminalPortalDisplayStatus,
} from "../../constants/subscriptionStatus";
import {
  resolveFinalizedAt,
  resolveOpenRecoveryStaleLabel,
  resolveRecoveredAt,
} from "./subscriptions-recovery-board";
import { loadRecoveryBoard } from "./subscriptions-recovery-query.server";
import db from "../../db.server";
import { authenticate, unauthenticated } from "../../shopify.server";
import { fetchBuilderBoxOptions } from "../builder/builder-catalog.server";
import type { BuilderBoxOption } from "../builder/builder-types";
import { dedupeSubscriptionSelectionsByContract } from "../../services/subscriptionMealSelection.server";
import { resolveCurrentSubscriptionObjective } from "../../services/subscriptionObjectiveResolution.server";
import {
  canonicalShopifyOrderId,
  normalizeShopifyId,
} from "../../utils/shopifyIds.server";
import {
  isRecoveryDevRetryEnabled,
  isSubscriptionTestActionsEnabled,
} from "./subscriptions-test.server";
import type { SubscriptionsPageData, SubscriptionStatusCounts } from "./subscriptions-types";

export const loadSubscriptionsPageData = async (
  request: Request,
): Promise<SubscriptionsPageData> => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const allSelections = await db.subscriptionMealSelection.findMany({
    orderBy: { updatedAt: "desc" },
    where: { shop },
  });
  const selections = dedupeSubscriptionSelectionsByContract(allSelections).sort(
    (left, right) => right.updatedAt.getTime() - left.updatedAt.getTime(),
  );
  const hiddenDuplicateCount = allSelections.length - selections.length;
  const selectionOrderLookupIds = [
    ...new Set(
      selections.flatMap((selection) => {
        const canonical = canonicalShopifyOrderId(selection.shopifyOrderId);
        return canonical
          ? [selection.shopifyOrderId, canonical, `gid://shopify/Order/${canonical}`]
          : [selection.shopifyOrderId];
      }),
    ),
  ];
  const boxOrders = await db.boxOrder.findMany({
    where: {
      shop,
      shopifyOrderId: { in: selectionOrderLookupIds },
    },
  });
  const customerNameByCanonicalOrderId = new Map(
    boxOrders.flatMap((order) => {
      const canonical = canonicalShopifyOrderId(order.shopifyOrderId);
      return canonical ? [[canonical, order.customerName] as const] : [];
    }),
  );

  let recoveryAdmin: Awaited<
    ReturnType<typeof unauthenticated.admin>
  >["admin"] | null = null;
  try {
    ({ admin: recoveryAdmin } = await unauthenticated.admin(shop));
  } catch (error) {
    console.log("[SUBSCRIPTIONS] recovery payment admin unavailable", {
      error: error instanceof Error ? error.message : error,
      shop,
    });
  }

  const recoveryBoard = await loadRecoveryBoard({
    admin: recoveryAdmin ?? undefined,
    request,
    shop,
  });
  const paymentRecoveries = recoveryBoard.pageRecoveries;
  const recoveryClaims = recoveryBoard.claims;
  const recoveredOrderNameById = recoveryBoard.recoveredOrderNameById;
  const recoveredOrderAmountById = recoveryBoard.recoveredAmountByOrderId;

  const statusCounts: SubscriptionStatusCounts = {
    active: 0,
    cancelled: 0,
    expired: 0,
    failed: 0,
    other: 0,
    paused: 0,
  };

  for (const selection of selections) {
    switch (selection.status) {
      case "active":
        statusCounts.active += 1;
        break;
      case "paused":
        statusCounts.paused += 1;
        break;
      case "cancelled":
        statusCounts.cancelled += 1;
        break;
      case "expired":
        statusCounts.expired += 1;
        break;
      case "failed":
        statusCounts.failed += 1;
        break;
      default:
        statusCounts.other += 1;
    }
  }

  let catalog: BuilderBoxOption[] = [];
  const admin = recoveryAdmin;

  try {
    if (admin) {
      catalog = await fetchBuilderBoxOptions(admin);
    }
  } catch (error) {
    console.log("[SUBSCRIPTIONS] objective catalog load failed", {
      error: error instanceof Error ? error.message : error,
      shop,
    });
    catalog = [];
  }

  const selectionDtos = await Promise.all(
    selections.map(async (selection) => {
      let objective = null;

      if (admin && catalog.length > 0) {
        try {
          objective = await resolveCurrentSubscriptionObjective({
            admin,
            boxVariantShopifyId: selection.boxVariantShopifyId,
            catalog,
            subscriptionContractId: selection.subscriptionContractId,
          });
        } catch (error) {
          console.log("[SUBSCRIPTIONS] objective resolve failed", {
            error: error instanceof Error ? error.message : error,
            selectionId: selection.id,
          });
          objective = null;
        }
      }

      return {
        active: selection.active,
        boxSubscriptionPrice: selection.boxSubscriptionPrice,
        boxTitle: selection.boxTitle,
        createdAt: selection.createdAt,
        customerEmail: selection.customerEmail,
        customerName:
          customerNameByCanonicalOrderId.get(
            canonicalShopifyOrderId(selection.shopifyOrderId) ?? "",
          ) ?? null,
        id: selection.id,
        isTerminal: isTerminalPortalDisplayStatus(selection.status),
        lastBillingAttemptAt: selection.lastBillingAttemptAt,
        lastBillingAttemptError: selection.lastBillingAttemptError,
        lastBillingAttemptStatus: selection.lastBillingAttemptStatus,
        mealsCount: selection.mealsCount,
        nextBillingDate: selection.nextBillingDate,
        objective,
        selectedMeals: selection.selectedMeals,
        shopifyOrderId: selection.shopifyOrderId,
        shopifyOrderName: selection.shopifyOrderName,
        status: selection.status,
        subscriptionContractId: selection.subscriptionContractId,
        updatedAt: selection.updatedAt,
      };
    }),
  );

  return {
    hiddenDuplicateCount,
    paymentRecoveries: paymentRecoveries.map((recovery) => {
      const canonicalSelection = allSelections.find(
        (selection) => selection.id === recovery.subscriptionMealSelectionId,
      );
      const contractId = normalizeShopifyId(
        canonicalSelection?.subscriptionContractId,
      );
      const resolvedSelection = contractId
        ? (selections.find(
            (selection) =>
              normalizeShopifyId(selection.subscriptionContractId) ===
              contractId,
          ) ?? canonicalSelection)
        : canonicalSelection;

      const claim = recoveryClaims.find(
        (entry) =>
          entry.shop === shop &&
          entry.subscriptionMealSelectionId ===
            recovery.subscriptionMealSelectionId &&
          entry.billingCycleKey === recovery.billingCycleKey,
      );
      const recoveredOrderName = claim?.shopifyOrderId
        ? (recoveredOrderNameById.get(claim.shopifyOrderId) ?? null)
        : null;
      const recoveredAmount =
        recovery.status === RECOVERY_STATUS.RECOVERED && claim?.shopifyOrderId
          ? (recoveredOrderAmountById.get(claim.shopifyOrderId) ?? null)
          : null;
      const dueAmountResolved = recoveryBoard.dueAmountBySelectionId.get(
        recovery.subscriptionMealSelectionId,
      );
      const dueAmount =
        dueAmountResolved?.amount == null
          ? null
          : String(dueAmountResolved.amount);

      return {
        billingCycleKey: recovery.billingCycleKey,
        boxTitle: resolvedSelection?.boxTitle ?? recovery.subscriptionMealSelection.boxTitle,
        boxSubscriptionPrice:
          resolvedSelection?.boxSubscriptionPrice ??
          recovery.subscriptionMealSelection.boxSubscriptionPrice,
        customerEmail: recovery.subscriptionMealSelection.customerEmail,
        customerName:
          customerNameByCanonicalOrderId.get(
            canonicalShopifyOrderId(
              recovery.subscriptionMealSelection.shopifyOrderId,
            ) ?? "",
          ) ?? null,
        deadlinesElapsed: recovery.deadlinesElapsed ?? 0,
        failureCount: recovery.failureCount,
        finalizationReason: recovery.finalizationReason ?? null,
        lastDeadlineOutcome: recovery.lastDeadlineOutcome ?? null,
        id: recovery.id,
        lastErrorCode: recovery.lastErrorCode,
        lastErrorMessage: recovery.lastErrorMessage,
        lastFailureAt: recovery.lastFailureAt,
        mealsCount:
          resolvedSelection?.mealsCount ??
          recovery.subscriptionMealSelection.mealsCount,
        dueAmount,
        dueAmountRecoverable: dueAmountResolved?.recoverable ?? true,
        dueAmountReliability: dueAmountResolved?.reliability ?? null,
        nextRetryAt: recovery.nextRetryAt,
        recoveredAmount,
        recoveredAt:
          recovery.status === RECOVERY_STATUS.RECOVERED
            ? resolveRecoveredAt({
                claimSucceededAt: claim?.succeededAt,
                paymentRecoveredEmailSentAt: recovery.paymentRecoveredEmailSentAt,
                updatedAt: recovery.updatedAt,
              })
            : null,
        recoveredOrderName,
        selectionId: recovery.subscriptionMealSelectionId,
        selectionStatus:
          resolvedSelection?.status ??
          recovery.subscriptionMealSelection.status ??
          null,
        shopifyOrderName: recovery.subscriptionMealSelection.shopifyOrderName,
        staleLabel: resolveOpenRecoveryStaleLabel({
          nextRetryAt: recovery.nextRetryAt,
          status: recovery.status,
          updatedAt: recovery.updatedAt,
        }),
        finalizedAt:
          recovery.status === RECOVERY_STATUS.FINAL_FAILED
            ? resolveFinalizedAt({
                finalizedAt: recovery.finalizedAt,
                finalPausedAt: recovery.finalPausedAt,
                lastFailureAt: recovery.lastFailureAt,
              })
            : null,
        status: recovery.status,
      };
    }),
    recoveryBoard: {
      indicators: recoveryBoard.indicators,
      page: recoveryBoard.page,
      pageCount: recoveryBoard.pageCount,
      pageSize: recoveryBoard.pageSize,
      period: recoveryBoard.params.period,
      query: recoveryBoard.params.query,
      tab: recoveryBoard.params.tab,
      tabCounts: recoveryBoard.tabCounts,
      totalInTab: recoveryBoard.totalInTab,
    },
    selections: selectionDtos,
    showRecoveryDevRetry: isRecoveryDevRetryEnabled(),
    showSubscriptionTestActions: isSubscriptionTestActionsEnabled(),
    statusCounts,
  };
};
