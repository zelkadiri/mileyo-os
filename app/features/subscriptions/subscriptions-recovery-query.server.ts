import { Prisma, type PrismaClient } from "@prisma/client";

import { RECOVERY_STATUS } from "../../constants/subscriptionPaymentRecovery";
import db from "../../db.server";
import {
  parseRecoveryBoardParams,
  RECOVERY_BOARD_PAGE_SIZE,
  RECOVERY_BOARD_TAB,
  recoveryPeriodStart,
  summarizeRecoveryBoardIndicators,
  type RecoveryBoardAmountRow,
} from "./subscriptions-recovery-board";

type RecoveryBoardClient = PrismaClient;

const extractRecoveredOrderAmount = (rawOrder: unknown): string | null => {
  if (!rawOrder || typeof rawOrder !== "object") return null;
  const order = rawOrder as {
    current_total_price?: string | null;
    total_price?: string | null;
  };
  return order.current_total_price ?? order.total_price ?? null;
};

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
   AND orig_order."shopifyOrderId" = s."shopifyOrderId"
  LEFT JOIN "BoxOrder" recovered_order
    ON recovered_order."shop" = r."shop"
   AND recovered_order."shopifyOrderId" = c."shopifyOrderId"
`;

const recoveredAtSql = Prisma.sql`COALESCE(c."succeededAt", r."paymentRecoveredEmailSentAt", r."updatedAt")`;
const finalizedAtSql = Prisma.sql`COALESCE(r."finalPausedAt", r."lastFailureAt")`;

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

const loadOpenAmountRows = async ({
  client,
  query,
  shop,
}: {
  client: RecoveryBoardClient;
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
      AND ${openStatusSql}
      ${searchFilterSql(query)}
    ORDER BY r.id
  `);

  return rows.map((row) => ({
    boxSubscriptionPrice: row.boxSubscriptionPrice,
    id: row.id,
    selectionId: row.selectionId,
    status: row.status,
  }));
};

const loadRecoveredAmountRows = async ({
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
      rawOrder: unknown;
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
      recovered_order."rawOrder"
    ${recoveryBoardFrom}
    WHERE ${shopScopeSql(shop)}
      AND r.status = ${RECOVERY_STATUS.RECOVERED}
      ${searchFilterSql(query)}
      ${periodFilterSql(recoveredAtSql, periodStart)}
    ORDER BY r.id
  `);

  return rows.map((row) => ({
    boxSubscriptionPrice: row.boxSubscriptionPrice,
    id: row.id,
    recoveredAmount: row.shopifyOrderId
      ? extractRecoveredOrderAmount(row.rawOrder)
      : null,
    selectionId: row.selectionId,
    status: row.status,
  }));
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
  client = db,
  now = new Date(),
  request,
  shop,
}: {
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

  const [openAmountRows, recoveredAmountRows, finalFailedAmountRows] =
    await Promise.all([
      loadOpenAmountRows({ client, query: params.query, shop }),
      loadRecoveredAmountRows({
        client,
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

  const recoveredPageRows = pageRecoveries.filter(
    (recovery) => recovery.status === RECOVERY_STATUS.RECOVERED,
  );
  const recoveredClaims = await loadClaimsForRecoveries(
    client,
    shop,
    recoveredPageRows,
  );
  const recoveredOrderIds = recoveredClaims
    .map((claim) => claim.shopifyOrderId)
    .filter((orderId): orderId is string => Boolean(orderId));
  const recoveredOrders =
    recoveredOrderIds.length === 0
      ? []
      : await client.boxOrder.findMany({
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
