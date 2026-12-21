import { Prisma, type PrismaClient } from "@prisma/client";

import { RECOVERY_STATUS } from "../../constants/subscriptionPaymentRecovery";
import db from "../../db.server";
import { canonicalShopifyOrderId } from "../../utils/shopifyIds.server";
import {
  AMOUNT_RELIABILITY,
  extractCollectedOrderAmount,
  findLastPaidContractOrder,
  isOpenRecoveryRecoverable,
  listPaidContractOrders,
  resolveOpenRecoveryDueAmount,
  type AmountReliability,
} from "./subscriptions-recovery-amount";
import { fetchShopifyOrderNetPayments } from "./subscriptions-recovery-payments.server";
import {
  parseRecoveryBoardParams,
  RECOVERY_BOARD_PAGE_SIZE,
  RECOVERY_BOARD_TAB,
  recoveryPeriodStart,
  summarizeRecoveryBoardIndicators,
  type RecoveryBoardAmountRow,
} from "./subscriptions-recovery-board";

type RecoveryBoardClient = PrismaClient;
type RecoveryBoardAdmin = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

const resolveRecoveredCollected = ({
  localRawOrder,
  matchCount,
  payments,
  shopifyOrderId,
}: {
  localRawOrder: unknown;
  matchCount: number;
  payments?: Map<string, { amount: number | null; reliability: AmountReliability }>;
  shopifyOrderId: string | null;
}): { amount: number | null; reliability: AmountReliability } => {
  const canonical = canonicalShopifyOrderId(shopifyOrderId);
  if (!canonical || matchCount !== 1) {
    return {
      amount: null,
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }
  const shopifyPayment = payments?.get(canonical);
  if (shopifyPayment?.reliability === AMOUNT_RELIABILITY.CONFIRMED) {
    return shopifyPayment;
  }
  if (payments) {
    return {
      amount: null,
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }
  return extractCollectedOrderAmount(localRawOrder);
};

const canonicalOrderIdSql = (column: Prisma.Sql) => Prisma.sql`
  CASE
    WHEN ${column} ~ '^[0-9]+$' THEN ${column}
    WHEN ${column} ~ '^gid://shopify/Order/[0-9]+$'
      THEN regexp_replace(${column}, '^gid://shopify/Order/', '')
    ELSE NULL
  END
`;

const escapeLikePattern = (value: string) =>
  value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");

const recoveryBoardFrom = Prisma.sql`
  FROM "SubscriptionPaymentRecovery" r
  INNER JOIN "SubscriptionMealSelection" s
    ON s."id" = r."subscriptionMealSelectionId"
   AND s."shop" = r."shop"
  LEFT JOIN "SubscriptionBillingCycleClaim" c
    ON c."subscriptionMealSelectionId" = r."subscriptionMealSelectionId"
   AND c."billingCycleKey" = r."billingCycleKey"
   AND c."shop" = r."shop"
  LEFT JOIN "BoxOrder" orig_order
    ON orig_order."shop" = r."shop"
   AND ${canonicalOrderIdSql(Prisma.sql`orig_order."shopifyOrderId"`)} IS NOT NULL
   AND ${canonicalOrderIdSql(Prisma.sql`orig_order."shopifyOrderId"`)}
     = ${canonicalOrderIdSql(Prisma.sql`s."shopifyOrderId"`)}
  LEFT JOIN "BoxOrder" recovered_order
    ON recovered_order."shop" = r."shop"
   AND ${canonicalOrderIdSql(Prisma.sql`c."shopifyOrderId"`)} IS NOT NULL
   AND ${canonicalOrderIdSql(Prisma.sql`recovered_order."shopifyOrderId"`)}
     = ${canonicalOrderIdSql(Prisma.sql`c."shopifyOrderId"`)}
`;

const recoveredAtSql = Prisma.sql`COALESCE(c."succeededAt", r."paymentRecoveredEmailSentAt", r."updatedAt")`;
const finalizedAtSql = Prisma.sql`COALESCE(r."finalizedAt", r."finalPausedAt", r."lastFailureAt")`;

const searchFilterSql = (query: string) => {
  if (!query) return Prisma.empty;
  const pattern = `%${escapeLikePattern(query)}%`;
  return Prisma.sql`AND (
    s."customerEmail" ILIKE ${pattern} ESCAPE '\\'
    OR s."shopifyOrderName" ILIKE ${pattern} ESCAPE '\\'
    OR orig_order."customerName" ILIKE ${pattern} ESCAPE '\\'
    OR orig_order."customerEmail" ILIKE ${pattern} ESCAPE '\\'
    OR orig_order."shopifyOrderName" ILIKE ${pattern} ESCAPE '\\'
    OR recovered_order."customerName" ILIKE ${pattern} ESCAPE '\\'
    OR recovered_order."customerEmail" ILIKE ${pattern} ESCAPE '\\'
    OR recovered_order."shopifyOrderName" ILIKE ${pattern} ESCAPE '\\'
  )`;
};

const shopScopeSql = (shop: string) =>
  Prisma.sql`r."shop" = ${shop} AND s."shop" = ${shop}`;

const openStatusSql = Prisma.sql`r."status" NOT IN (${RECOVERY_STATUS.RECOVERED}, ${RECOVERY_STATUS.FINAL_FAILED})`;

const periodFilterSql = (
  dateExpression: Prisma.Sql,
  periodStart: Date | null,
) =>
  periodStart
    ? Prisma.sql`AND ${dateExpression} >= ${periodStart}`
    : Prisma.empty;

const toCount = (value: unknown) => {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return Number(value ?? 0);
};

const queryDistinctCount = async (
  client: RecoveryBoardClient,
  whereSql: Prisma.Sql,
) => {
  const rows = await client.$queryRaw<Array<{ count: number | bigint }>>(
    Prisma.sql`
      SELECT COUNT(*)::int AS count
      FROM (
        SELECT DISTINCT r.id
        ${recoveryBoardFrom}
        WHERE ${whereSql}
      ) scoped
    `,
  );
  return toCount(rows[0]?.count);
};

const queryPageIds = async ({
  client,
  orderSql,
  page,
  pageSize,
  whereSql,
}: {
  client: RecoveryBoardClient;
  orderSql: Prisma.Sql;
  page: number;
  pageSize: number;
  whereSql: Prisma.Sql;
}) => {
  const total = await queryDistinctCount(client, whereSql);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), pageCount);
  const offset = (safePage - 1) * pageSize;

  if (total === 0) {
    return { ids: [] as string[], page: safePage, pageCount, total };
  }

  const rows = await client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT deduped.id
    FROM (
      SELECT DISTINCT ON (r.id)
        r.id,
        CASE WHEN r.status = ${RECOVERY_STATUS.PROCESSING} THEN 0 ELSE 1 END AS processing_rank,
        r."nextRetryAt" AS next_retry_at,
        r."updatedAt" AS updated_at,
        ${recoveredAtSql} AS recovered_at,
        ${finalizedAtSql} AS finalized_at
      ${recoveryBoardFrom}
      WHERE ${whereSql}
      ORDER BY r.id
    ) deduped
    ORDER BY ${orderSql}
    LIMIT ${pageSize}
    OFFSET ${offset}
  `);

  return {
    ids: rows.map((row) => row.id),
    page: safePage,
    pageCount,
    total,
  };
};

const loadRecoveriesByIds = async (
  client: RecoveryBoardClient,
  shop: string,
  ids: string[],
) => {
  if (ids.length === 0) return [];
  const rows = await client.subscriptionPaymentRecovery.findMany({
    include: { subscriptionMealSelection: true },
    where: { id: { in: ids }, shop },
  });
  const byId = new Map(
    rows
      .filter((row) => row.subscriptionMealSelection.shop === shop)
      .map((row) => [row.id, row]),
  );
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
};

const loadClaimsForRecoveries = async (
  client: RecoveryBoardClient,
  shop: string,
  recoveries: Array<{
    billingCycleKey: string;
    subscriptionMealSelectionId: string;
  }>,
) => {
  if (recoveries.length === 0) return [];
  return client.subscriptionBillingCycleClaim.findMany({
    select: {
      billingCycleKey: true,
      id: true,
      shop: true,
      shopifyOrderId: true,
      subscriptionMealSelectionId: true,
      succeededAt: true,
    },
    where: {
      shop,
      OR: recoveries.map((recovery) => ({
        billingCycleKey: recovery.billingCycleKey,
        subscriptionMealSelectionId: recovery.subscriptionMealSelectionId,
      })),
    },
  });
};

const loadPaidContractOrders = async (
  client: RecoveryBoardClient,
  shop: string,
) =>
  client.boxOrder.findMany({
    select: {
      boxTitle: true,
      createdAt: true,
      financialStatus: true,
      mealsCount: true,
      rawOrder: true,
      shop: true,
      shopifyOrderId: true,
      subscriptionContractId: true,
    },
    where: {
      shop,
      financialStatus: { in: ["paid", "partially_paid", "partially_refunded"] },
    },
  });

const loadOpenAmountRows = async ({
  client,
  paidOrders,
  query,
  shop,
}: {
  client: RecoveryBoardClient;
  paidOrders: Awaited<ReturnType<typeof loadPaidContractOrders>>;
  query: string;
  shop: string;
}): Promise<RecoveryBoardAmountRow[]> => {
  const rows = await client.$queryRaw<
    Array<{
      boxSubscriptionPrice: string | null;
      boxTitle: string | null;
      claimOrderId: string | null;
      id: string;
      lastFailureAt: Date | null;
      mealsCount: number | null;
      selectionId: string;
      selectionStatus: string | null;
      status: string;
      subscriptionContractId: string | null;
    }>
  >(Prisma.sql`
    SELECT DISTINCT ON (r.id)
      r.id,
      r.status,
      r."lastFailureAt",
      r."subscriptionMealSelectionId" AS "selectionId",
      s."boxSubscriptionPrice",
      s."boxTitle",
      s."mealsCount",
      s.status AS "selectionStatus",
      s."subscriptionContractId",
      c."shopifyOrderId" AS "claimOrderId"
    ${recoveryBoardFrom}
    WHERE ${shopScopeSql(shop)}
      AND ${openStatusSql}
      ${searchFilterSql(query)}
    ORDER BY r.id
  `);

  const shopPaidOrders = paidOrders.filter((order) => order.shop === shop);

  return rows.map((row) => {
    const paidHistory = listPaidContractOrders(
      shopPaidOrders,
      row.subscriptionContractId,
      row.lastFailureAt,
    );
    const lastPaid = findLastPaidContractOrder(
      shopPaidOrders,
      row.subscriptionContractId,
      row.lastFailureAt,
    );
    const cycleCanonical = canonicalShopifyOrderId(row.claimOrderId);
    const cycleMatches = cycleCanonical
      ? shopPaidOrders.filter(
          (order) => canonicalShopifyOrderId(order.shopifyOrderId) === cycleCanonical,
        )
      : [];
    const due = resolveOpenRecoveryDueAmount({
      currentBoxTitle: row.boxTitle,
      currentMealsCount: row.mealsCount,
      cycleOrder: cycleMatches.length === 1 ? cycleMatches[0] : null,
      lastPaid,
      paidHistory,
    });
    return {
      boxSubscriptionPrice: row.boxSubscriptionPrice,
      id: row.id,
      outstandingAmount: due.amount,
      outstandingReliability: due.reliability,
      recoverable: isOpenRecoveryRecoverable(row.selectionStatus),
      selectionId: row.selectionId,
      selectionStatus: row.selectionStatus,
      status: row.status,
    };
  });
};

const loadRecoveredAmountRows = async ({
  client,
  payments,
  periodStart,
  query,
  shop,
}: {
  client: RecoveryBoardClient;
  payments?: Map<string, { amount: number | null; reliability: AmountReliability }>;
  periodStart: Date | null;
  query: string;
  shop: string;
}): Promise<RecoveryBoardAmountRow[]> => {
  const rows = await client.$queryRaw<
    Array<{
      boxSubscriptionPrice: string | null;
      id: string;
      financialStatus: string | null;
      rawOrder: unknown;
      recoveredMatchCount: number | bigint | null;
      selectionId: string;
      shopifyOrderId: string | null;
      status: string;
    }>
  >(Prisma.sql`
    SELECT DISTINCT ON (r.id)
      r.id,
      r.status,
      r."subscriptionMealSelectionId" AS "selectionId",
      s."boxSubscriptionPrice",
      c."shopifyOrderId",
      recovered_order."financialStatus",
      recovered_order."rawOrder",
      (
        SELECT COUNT(*)::int
        FROM "BoxOrder" bo
        WHERE bo."shop" = r."shop"
          AND ${canonicalOrderIdSql(Prisma.sql`c."shopifyOrderId"`)} IS NOT NULL
          AND ${canonicalOrderIdSql(Prisma.sql`bo."shopifyOrderId"`)}
            = ${canonicalOrderIdSql(Prisma.sql`c."shopifyOrderId"`)}
      ) AS "recoveredMatchCount"
    ${recoveryBoardFrom}
    WHERE ${shopScopeSql(shop)}
      AND r.status = ${RECOVERY_STATUS.RECOVERED}
      ${searchFilterSql(query)}
      ${periodFilterSql(recoveredAtSql, periodStart)}
    ORDER BY r.id
  `);

  return rows.map((row) => {
    const collected = resolveRecoveredCollected({
      localRawOrder: row.rawOrder,
      matchCount: toCount(row.recoveredMatchCount),
      payments,
      shopifyOrderId: row.shopifyOrderId,
    });
    return {
      boxSubscriptionPrice: row.boxSubscriptionPrice,
      id: row.id,
      recoveredAmount: collected.amount,
      recoveredReliability: collected.reliability,
      selectionId: row.selectionId,
      status: row.status,
    };
  });
};

const loadFinalFailedAmountRows = async ({
  client,
  periodStart,
  query,
  shop,
}: {
  client: RecoveryBoardClient;
  periodStart: Date | null;
  query: string;
  shop: string;
}): Promise<RecoveryBoardAmountRow[]> => {
  const rows = await client.$queryRaw<
    Array<{
      boxSubscriptionPrice: string | null;
      id: string;
      selectionId: string;
      status: string;
    }>
  >(Prisma.sql`
    SELECT DISTINCT ON (r.id)
      r.id,
      r.status,
      r."subscriptionMealSelectionId" AS "selectionId",
      s."boxSubscriptionPrice"
    ${recoveryBoardFrom}
    WHERE ${shopScopeSql(shop)}
      AND r.status = ${RECOVERY_STATUS.FINAL_FAILED}
      ${searchFilterSql(query)}
      ${periodFilterSql(finalizedAtSql, periodStart)}
    ORDER BY r.id
  `);

  return rows.map((row) => ({
    boxSubscriptionPrice: row.boxSubscriptionPrice,
    id: row.id,
    selectionId: row.selectionId,
    status: row.status,
  }));
};

export const loadRecoveryBoard = async ({
  admin,
  client = db,
  now = new Date(),
  request,
  shop,
}: {
  admin?: RecoveryBoardAdmin;
  client?: RecoveryBoardClient;
  now?: Date;
  request: Request;
  shop: string;
}) => {
  const params = parseRecoveryBoardParams(new URL(request.url).searchParams);
  const periodStart = recoveryPeriodStart(params.period, now);
  const searchSql = searchFilterSql(params.query);

  const openWhere = Prisma.sql`${shopScopeSql(shop)} AND ${openStatusSql} ${searchSql}`;
  const recoveredWhere = Prisma.sql`${shopScopeSql(shop)} AND r.status = ${RECOVERY_STATUS.RECOVERED} ${searchSql} ${periodFilterSql(recoveredAtSql, periodStart)}`;
  const finalFailedWhere = Prisma.sql`${shopScopeSql(shop)} AND r.status = ${RECOVERY_STATUS.FINAL_FAILED} ${searchSql} ${periodFilterSql(finalizedAtSql, periodStart)}`;

  const paidOrders = await loadPaidContractOrders(client, shop);
  const recoveredClaimOrderIds = admin
    ? (
        await client.subscriptionPaymentRecovery.findMany({
          select: {
            billingCycleKey: true,
            subscriptionMealSelectionId: true,
          },
          where: { shop, status: RECOVERY_STATUS.RECOVERED },
        }).then(async (recoveries) => {
          if (recoveries.length === 0) return [];
          const claims = await client.subscriptionBillingCycleClaim.findMany({
            select: { shopifyOrderId: true },
            where: {
              shop,
              shopifyOrderId: { not: null },
              OR: recoveries.map((recovery) => ({
                billingCycleKey: recovery.billingCycleKey,
                subscriptionMealSelectionId: recovery.subscriptionMealSelectionId,
              })),
            },
          });
          return claims
            .map((claim) => claim.shopifyOrderId)
            .filter((orderId): orderId is string => Boolean(orderId));
        })
      )
    : [];
  const shopifyPayments = admin
    ? await fetchShopifyOrderNetPayments({
        admin,
        orderIds: recoveredClaimOrderIds,
      })
    : undefined;
  const [openAmountRows, recoveredAmountRows, finalFailedAmountRows] =
    await Promise.all([
      loadOpenAmountRows({
        client,
        paidOrders,
        query: params.query,
        shop,
      }),
      loadRecoveredAmountRows({
        client,
        payments: shopifyPayments,
        periodStart,
        query: params.query,
        shop,
      }),
      loadFinalFailedAmountRows({
        client,
        periodStart,
        query: params.query,
        shop,
      }),
    ]);

  const indicators = summarizeRecoveryBoardIndicators([
    ...openAmountRows,
    ...recoveredAmountRows,
    ...finalFailedAmountRows,
  ]);

  const tabWhere =
    params.tab === RECOVERY_BOARD_TAB.RECOVERED
      ? recoveredWhere
      : params.tab === RECOVERY_BOARD_TAB.FINAL_FAILED
        ? finalFailedWhere
        : openWhere;
  const orderSql =
    params.tab === RECOVERY_BOARD_TAB.RECOVERED
      ? Prisma.sql`recovered_at DESC NULLS LAST, updated_at DESC, id ASC`
      : params.tab === RECOVERY_BOARD_TAB.FINAL_FAILED
        ? Prisma.sql`finalized_at DESC NULLS LAST, id ASC`
        : Prisma.sql`processing_rank ASC, next_retry_at ASC NULLS LAST, updated_at DESC, id ASC`;

  const page = await queryPageIds({
    client,
    orderSql,
    page: params.page,
    pageSize: RECOVERY_BOARD_PAGE_SIZE,
    whereSql: tabWhere,
  });
  const pageRecoveries = await loadRecoveriesByIds(client, shop, page.ids);

  const recoveredClaims = await loadClaimsForRecoveries(
    client,
    shop,
    pageRecoveries,
  );
  const recoveredCanonicalIds = [
    ...new Set(
      recoveredClaims
        .map((claim) => canonicalShopifyOrderId(claim.shopifyOrderId))
        .filter((orderId): orderId is string => Boolean(orderId)),
    ),
  ];
  const recoveredLookupIds = recoveredCanonicalIds.flatMap((orderId) => [
    orderId,
    `gid://shopify/Order/${orderId}`,
  ]);
  const recoveredOrders =
    recoveredLookupIds.length === 0
      ? []
      : await client.boxOrder.findMany({
          where: { shop, shopifyOrderId: { in: recoveredLookupIds } },
        });
  const recoveredOrdersByCanonical = new Map<string, typeof recoveredOrders>();
  for (const order of recoveredOrders) {
    const canonical = canonicalShopifyOrderId(order.shopifyOrderId);
    if (!canonical) continue;
    const list = recoveredOrdersByCanonical.get(canonical) ?? [];
    list.push(order);
    recoveredOrdersByCanonical.set(canonical, list);
  }
  const recoveredAmountByOrderId = new Map<string, string | null>();
  const recoveredOrderNameById = new Map<string, string | null>();
  for (const claim of recoveredClaims) {
    if (!claim.shopifyOrderId) continue;
    const canonical = canonicalShopifyOrderId(claim.shopifyOrderId);
    const matches = canonical
      ? (recoveredOrdersByCanonical.get(canonical) ?? [])
      : [];
    const unique = matches.length === 1 ? matches[0] : null;
    const amount = unique
      ? resolveRecoveredCollected({
          localRawOrder: unique.rawOrder,
          matchCount: 1,
          payments: shopifyPayments,
          shopifyOrderId: claim.shopifyOrderId,
        }).amount
      : null;
    recoveredAmountByOrderId.set(
      claim.shopifyOrderId,
      amount == null ? null : String(amount),
    );
    recoveredOrderNameById.set(
      claim.shopifyOrderId,
      unique?.shopifyOrderName ?? null,
    );
  }

  const dueAmountBySelectionId = new Map<
    string,
    {
      amount: number | null;
      recoverable: boolean;
      reliability: "confirmed" | "estimated" | "unknown";
    }
  >();
  for (const recovery of pageRecoveries) {
    if (
      recovery.status === RECOVERY_STATUS.RECOVERED ||
      recovery.status === RECOVERY_STATUS.FINAL_FAILED
    ) {
      continue;
    }
    const paidHistory = listPaidContractOrders(
      paidOrders,
      recovery.subscriptionMealSelection.subscriptionContractId,
      recovery.lastFailureAt,
    );
    const lastPaid = findLastPaidContractOrder(
      paidOrders,
      recovery.subscriptionMealSelection.subscriptionContractId,
      recovery.lastFailureAt,
    );
    const claim = recoveredClaims.find(
      (entry) =>
        entry.subscriptionMealSelectionId ===
          recovery.subscriptionMealSelectionId &&
        entry.billingCycleKey === recovery.billingCycleKey,
    );
    const cycleCanonical = canonicalShopifyOrderId(claim?.shopifyOrderId);
    const cycleMatches = cycleCanonical
      ? paidOrders.filter(
          (order) =>
            canonicalShopifyOrderId(order.shopifyOrderId) === cycleCanonical,
        )
      : [];
    const due = resolveOpenRecoveryDueAmount({
      currentBoxTitle: recovery.subscriptionMealSelection.boxTitle,
      currentMealsCount: recovery.subscriptionMealSelection.mealsCount,
      cycleOrder: cycleMatches.length === 1 ? cycleMatches[0] : null,
      lastPaid,
      paidHistory,
    });
    dueAmountBySelectionId.set(recovery.subscriptionMealSelectionId, {
      amount: due.amount,
      recoverable: isOpenRecoveryRecoverable(
        recovery.subscriptionMealSelection.status,
      ),
      reliability: due.reliability,
    });
  }

  return {
    claims: recoveredClaims,
    dueAmountBySelectionId,
    indicators: {
      outstandingAmount: indicators.outstandingAmount,
      outstandingCount: indicators.outstandingCount,
      outstandingEstimatedAmount: indicators.outstandingEstimatedAmount,
      outstandingEstimatedCount: indicators.outstandingEstimatedCount,
      outstandingRecoverableCount: indicators.outstandingRecoverableCount,
      outstandingSubscriberCount: indicators.outstandingSubscriberCount,
      outstandingUnknownCount: indicators.outstandingUnknownCount,
      outstandingTerminalOpenAmount: indicators.outstandingTerminalOpenAmount,
      outstandingTerminalOpenCount: indicators.outstandingTerminalOpenCount,
      outstandingTerminalOpenEstimatedAmount:
        indicators.outstandingTerminalOpenEstimatedAmount,
      outstandingTerminalOpenUnknownCount:
        indicators.outstandingTerminalOpenUnknownCount,
      recoveredAmount: indicators.recoveredAmount,
      recoveredCount: indicators.recoveredCount,
      recoveredUnknownCount: indicators.recoveredUnknownCount,
    },
    page: page.page,
    pageCount: page.pageCount,
    pageRecoveries,
    pageSize: RECOVERY_BOARD_PAGE_SIZE,
    params,
    recoveredAmountByOrderId,
    recoveredOrderNameById,
    tabCounts: {
      finalFailed: indicators.finalFailedCount,
      open: indicators.outstandingCount,
      recovered: indicators.recoveredCount,
    },
    totalInTab: page.total,
  };
};
