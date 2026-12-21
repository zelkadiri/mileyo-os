import { Prisma } from "@prisma/client";

import { RECOVERY_STATUS } from "../../constants/subscriptionPaymentRecovery";
import db from "../../db.server";
import {
  compareOpenRecoveries,
  paginateItems,
  parseRecoveryBoardParams,
  RECOVERY_BOARD_PAGE_SIZE,
  RECOVERY_BOARD_TAB,
  recoveryPeriodStart,
  resolveFinalizedAt,
  resolveRecoveredAt,
  summarizeRecoveryBoardIndicators,
} from "./subscriptions-recovery-board";

const extractRecoveredOrderAmount = (rawOrder: unknown): string | null => {
  if (!rawOrder || typeof rawOrder !== "object") return null;
  const order = rawOrder as {
    current_total_price?: string | null;
    total_price?: string | null;
  };
  return order.current_total_price ?? order.total_price ?? null;
};

const findSearchSelectionIds = async (shop: string, query: string) => {
  if (!query) return null;

  const [selections, orders] = await Promise.all([
    db.subscriptionMealSelection.findMany({
      select: { id: true },
      where: {
        shop,
        OR: [
          { customerEmail: { contains: query, mode: "insensitive" } },
          { shopifyOrderName: { contains: query, mode: "insensitive" } },
        ],
      },
    }),
    db.boxOrder.findMany({
      select: { shopifyOrderId: true },
      where: {
        shop,
        OR: [
          { customerName: { contains: query, mode: "insensitive" } },
          { customerEmail: { contains: query, mode: "insensitive" } },
          { shopifyOrderName: { contains: query, mode: "insensitive" } },
        ],
      },
    }),
  ]);

  const orderIds = orders.map((order) => order.shopifyOrderId);
  const [selectionsFromOrders, claims] = await Promise.all([
    orderIds.length === 0
      ? Promise.resolve([])
      : db.subscriptionMealSelection.findMany({
          select: { id: true },
          where: { shop, shopifyOrderId: { in: orderIds } },
        }),
    orderIds.length === 0
      ? Promise.resolve([])
      : db.subscriptionBillingCycleClaim.findMany({
          select: { subscriptionMealSelectionId: true },
          where: { shop, shopifyOrderId: { in: orderIds } },
        }),
  ]);

  return [
    ...new Set([
      ...selections.map((selection) => selection.id),
      ...selectionsFromOrders.map((selection) => selection.id),
      ...claims.map((claim) => claim.subscriptionMealSelectionId),
    ]),
  ];
};

const selectionScope = (selectionIds: string[] | null) =>
  selectionIds
    ? { subscriptionMealSelectionId: { in: selectionIds } }
    : {};

export const loadRecoveryBoard = async ({
  now = new Date(),
  request,
  shop,
}: {
  now?: Date;
  request: Request;
  shop: string;
}) => {
  const params = parseRecoveryBoardParams(new URL(request.url).searchParams);
  const selectionIds = await findSearchSelectionIds(shop, params.query);
  const emptySearch = selectionIds !== null && selectionIds.length === 0;
  const scoped = selectionScope(selectionIds);
  const periodStart = recoveryPeriodStart(params.period, now);

  const openRecoveries = emptySearch
    ? []
    : await db.subscriptionPaymentRecovery.findMany({
        include: { subscriptionMealSelection: true },
        where: {
          shop,
          status: {
            notIn: [RECOVERY_STATUS.RECOVERED, RECOVERY_STATUS.FINAL_FAILED],
          },
          ...scoped,
        },
      });

  const recoveredIds = emptySearch
    ? []
    : await queryTerminalIds({
        dateColumn: "recovered",
        periodStart,
        selectionIds,
        shop,
        status: RECOVERY_STATUS.RECOVERED,
      });
  const finalFailedIds = emptySearch
    ? []
    : await queryTerminalIds({
        dateColumn: "final_failed",
        periodStart,
        selectionIds,
        shop,
        status: RECOVERY_STATUS.FINAL_FAILED,
      });

  const recoveredRows = await loadRecoveriesByIds(shop, recoveredIds);
  const finalFailedRows = await loadRecoveriesByIds(shop, finalFailedIds);

  const recoveredClaims = await loadClaimsForRecoveries(shop, recoveredRows);
  const recoveredOrderIds = recoveredClaims
    .map((claim) => claim.shopifyOrderId)
    .filter((orderId): orderId is string => Boolean(orderId));
  const recoveredOrders =
    recoveredOrderIds.length === 0
      ? []
      : await db.boxOrder.findMany({
          where: { shop, shopifyOrderId: { in: recoveredOrderIds } },
        });
  const recoveredAmountByOrderId = new Map(
    recoveredOrders.map((order) => [
      order.shopifyOrderId,
      extractRecoveredOrderAmount(order.rawOrder),
    ]),
  );
  const recoveredOrderNameById = new Map(
    recoveredOrders.map((order) => [order.shopifyOrderId, order.shopifyOrderName]),
  );

  const openSorted = [...openRecoveries].sort(compareOpenRecoveries);
  const recoveredDated = recoveredRows
    .map((recovery) => {
      const claim = recoveredClaims.find(
        (entry) =>
          entry.subscriptionMealSelectionId ===
            recovery.subscriptionMealSelectionId &&
          entry.billingCycleKey === recovery.billingCycleKey,
      );
      return {
        recoveredAt: resolveRecoveredAt({
          claimSucceededAt: claim?.succeededAt,
          paymentRecoveredEmailSentAt: recovery.paymentRecoveredEmailSentAt,
          updatedAt: recovery.updatedAt,
        }),
        recovery,
      };
    })
    .sort(
      (left, right) =>
        (right.recoveredAt?.getTime() ?? 0) - (left.recoveredAt?.getTime() ?? 0),
    );
  const finalFailedDated = finalFailedRows
    .map((recovery) => ({
      finalizedAt: resolveFinalizedAt({
        finalPausedAt: recovery.finalPausedAt,
        lastFailureAt: recovery.lastFailureAt,
      }),
      recovery,
    }))
    .sort(
      (left, right) =>
        (right.finalizedAt?.getTime() ?? 0) - (left.finalizedAt?.getTime() ?? 0),
    );

  const recoveredAmountRows = recoveredDated.map(({ recovery }) => {
    const claim = recoveredClaims.find(
      (entry) =>
        entry.subscriptionMealSelectionId ===
          recovery.subscriptionMealSelectionId &&
        entry.billingCycleKey === recovery.billingCycleKey,
    );
    return {
      boxSubscriptionPrice: recovery.subscriptionMealSelection.boxSubscriptionPrice,
      id: recovery.id,
      recoveredAmount: claim?.shopifyOrderId
        ? (recoveredAmountByOrderId.get(claim.shopifyOrderId) ?? null)
        : null,
      selectionId: recovery.subscriptionMealSelectionId,
      status: recovery.status,
    };
  });

  const indicators = summarizeRecoveryBoardIndicators([
    ...openSorted.map((recovery) => ({
      boxSubscriptionPrice: recovery.subscriptionMealSelection.boxSubscriptionPrice,
      id: recovery.id,
      selectionId: recovery.subscriptionMealSelectionId,
      status: recovery.status,
    })),
    ...recoveredAmountRows,
    ...finalFailedDated.map(({ recovery }) => ({
      boxSubscriptionPrice: recovery.subscriptionMealSelection.boxSubscriptionPrice,
      id: recovery.id,
      selectionId: recovery.subscriptionMealSelectionId,
      status: recovery.status,
    })),
  ]);

  const tabItems =
    params.tab === RECOVERY_BOARD_TAB.RECOVERED
      ? recoveredDated.map(({ recovery }) => recovery)
      : params.tab === RECOVERY_BOARD_TAB.FINAL_FAILED
        ? finalFailedDated.map(({ recovery }) => recovery)
        : openSorted;
  const page = paginateItems(tabItems, params.page, RECOVERY_BOARD_PAGE_SIZE);

  return {
    claims: recoveredClaims,
    indicators: {
      outstandingAmount: indicators.outstandingAmount,
      outstandingCount: indicators.outstandingCount,
      outstandingSubscriberCount: indicators.outstandingSubscriberCount,
      recoveredAmount: indicators.recoveredAmount,
      recoveredCount: indicators.recoveredCount,
    },
    page: page.page,
    pageCount: page.pageCount,
    pageRecoveries: page.items,
    pageSize: RECOVERY_BOARD_PAGE_SIZE,
    params,
    recoveredAmountByOrderId,
    recoveredOrderNameById,
    tabCounts: {
      finalFailed: finalFailedDated.length,
      open: openSorted.length,
      recovered: recoveredDated.length,
    },
    totalInTab: page.total,
  };
};

const loadRecoveriesByIds = async (shop: string, ids: string[]) => {
  if (ids.length === 0) return [];
  const rows = await db.subscriptionPaymentRecovery.findMany({
    include: { subscriptionMealSelection: true },
    where: { id: { in: ids }, shop },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
};

const loadClaimsForRecoveries = async (
  shop: string,
  recoveries: Array<{ billingCycleKey: string }>,
) => {
  if (recoveries.length === 0) return [];
  return db.subscriptionBillingCycleClaim.findMany({
    select: {
      billingCycleKey: true,
      shopifyOrderId: true,
      subscriptionMealSelectionId: true,
      succeededAt: true,
    },
    where: {
      billingCycleKey: {
        in: recoveries.map((recovery) => recovery.billingCycleKey),
      },
      shop,
    },
  });
};

const queryTerminalIds = async ({
  dateColumn,
  periodStart,
  selectionIds,
  shop,
  status,
}: {
  dateColumn: "final_failed" | "recovered";
  periodStart: Date | null;
  selectionIds: string[] | null;
  shop: string;
  status: string;
}) => {
  const selectionFilter =
    selectionIds === null
      ? Prisma.empty
      : Prisma.sql`AND r."subscriptionMealSelectionId" IN (${Prisma.join(selectionIds)})`;
  const dateExpression =
    dateColumn === "recovered"
      ? Prisma.sql`COALESCE(c."succeededAt", r."paymentRecoveredEmailSentAt", r."updatedAt")`
      : Prisma.sql`COALESCE(r."finalPausedAt", r."lastFailureAt", r."updatedAt")`;
  const periodFilter = periodStart
    ? Prisma.sql`AND ${dateExpression} >= ${periodStart}`
    : Prisma.empty;

  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT r.id
    FROM "SubscriptionPaymentRecovery" r
    LEFT JOIN "SubscriptionBillingCycleClaim" c
      ON c."subscriptionMealSelectionId" = r."subscriptionMealSelectionId"
     AND c."billingCycleKey" = r."billingCycleKey"
    WHERE r.shop = ${shop}
      AND r.status = ${status}
      ${selectionFilter}
      ${periodFilter}
    ORDER BY ${dateExpression} DESC NULLS LAST, r."updatedAt" DESC
  `);

  return rows.map((row) => row.id);
};
