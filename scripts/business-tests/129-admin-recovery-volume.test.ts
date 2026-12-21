/**
 * Isolated volume + multi-shop checks for admin recovery board.
 * Synthetic fixtures only. Embedded Postgres. No DEV/PROD mutations.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";

import EmbeddedPostgres from "embedded-postgres";
import { PrismaClient } from "@prisma/client";

import { RECOVERY_STATUS } from "../../app/constants/subscriptionPaymentRecovery";
import { createBusinessTestContext, finishSuite } from "./_framework";

const SHOP_A = "p29-volume-a.myshopify.com";
const SHOP_B = "p29-volume-b.myshopify.com";
const NOW = new Date("2026-12-21T12:00:00.000Z");
const PAGE_SIZE = 20;

type FixtureRow = {
  amount: number;
  billingCycleKey: string;
  customerEmail: string;
  customerName: string;
  daysAgo: number;
  finalizedAt: Date | null;
  id: string;
  orderId: string;
  recoveredAmount: number | null;
  contractId: string;
  recoveredAt: Date | null;
  selectionId: string;
  shop: string;
  status: string;
  undatedFinal: boolean;
};

const getFreePort = async () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unable to allocate free port"));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });

const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

const requestFor = (params: Record<string, string>) => {
  const url = new URL("https://admin.example.test/app/subscriptions");
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new Request(url);
};

const statusForIndex = (index: number) => {
  const bucket = index % 10;
  if (bucket <= 4) return RECOVERY_STATUS.RETRY_SCHEDULED;
  if (bucket === 5) return RECOVERY_STATUS.PROCESSING;
  if (bucket <= 7) return RECOVERY_STATUS.RECOVERED;
  if (bucket === 8) return RECOVERY_STATUS.FINAL_FAILED;
  return index % 20 === 9
    ? RECOVERY_STATUS.FINAL_FAILED
    : RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED;
};

const buildShopFixtures = (shop: string, count: number, prefix: string) => {
  const rows: FixtureRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const status = statusForIndex(index);
    const days = [3, 20, 60, 120][index % 4] ?? 3;
    const undatedFinal =
      status === RECOVERY_STATUS.FINAL_FAILED && index % 20 === 9;
    const at = daysAgo(days);
    rows.push({
      amount: 80 + (index % 7),
      billingCycleKey: `mileyo_cycle_${prefix}_${index}_c1`,
      customerEmail:
        index === 0
          ? `volume-needle-alpha@${prefix}.example.test`
          : `client-${prefix}-${index}@example.test`,
      customerName:
        index === 0 ? `Needle Alpha ${prefix}` : `Client ${prefix} ${index}`,
      daysAgo: days,
      finalizedAt:
        status === RECOVERY_STATUS.FINAL_FAILED && !undatedFinal ? at : null,
      id: `rec_${prefix}_${index}`,
      contractId: String((prefix === "a" ? 3_000_000 : 4_000_000) + index),
      orderId: String((prefix === "a" ? 1_000_000 : 2_000_000) + index),
      recoveredAmount:
        status === RECOVERY_STATUS.RECOVERED ? 70 + (index % 5) : null,
      recoveredAt: status === RECOVERY_STATUS.RECOVERED ? at : null,
      selectionId: `sel_${prefix}_${index}`,
      shop,
      status,
      undatedFinal,
    });
  }
  return rows;
};

const chunk = <T>(items: T[], size: number) => {
  const groups: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    groups.push(items.slice(index, index + size));
  }
  return groups;
};

const seedRows = async (db: PrismaClient, rows: FixtureRow[]) => {
  for (const group of chunk(rows, 250)) {
    await db.subscriptionMealSelection.createMany({
      data: group.map((row) => ({
        boxSubscriptionPrice: null,
        boxTitle: "Box volume",
        customerEmail: row.customerEmail,
        id: row.selectionId,
        mealsCount: 8,
        shop: row.shop,
        shopifyOrderId: row.orderId,
        subscriptionContractId: row.contractId,
        shopifyOrderName: `#${row.shop === SHOP_A ? "A" : "B"}-${row.selectionId}`,
        status: "active",
        updatedAt: NOW,
      })),
    });
    await db.boxOrder.createMany({
      data: group.map((row) => ({
        boxTitle: "Box volume",
        createdAt: daysAgo(row.daysAgo + 10),
        customerEmail: row.customerEmail,
        customerName: row.customerName,
        financialStatus: "paid",
        id: `ord_${row.selectionId}`,
        mealsCount: 8,
        rawOrder: {
          currency: "EUR",
          current_total_price:
            row.recoveredAmount == null
              ? String(row.amount)
              : String(row.recoveredAmount),
          total_price: String(row.amount),
          transactions: [
            {
              amount:
                row.recoveredAmount == null
                  ? String(row.amount)
                  : String(row.recoveredAmount),
              kind: "sale",
              status: "success",
            },
          ],
        },
        shop: row.shop,
        shopifyOrderId: row.orderId,
        subscriptionContractId: row.contractId,
        shopifyOrderName: `#${row.shop === SHOP_A ? "A" : "B"}-${row.selectionId}`,
        updatedAt: NOW,
      })),
    });
    await db.subscriptionPaymentRecovery.createMany({
      data: group.map((row) => ({
        billingCycleKey: row.billingCycleKey,
        failureCount: row.status === RECOVERY_STATUS.FINAL_FAILED ? 3 : 1,
        finalPausedAt: row.finalizedAt,
        id: row.id,
        lastFailureAt: row.finalizedAt,
        nextRetryAt:
          row.status === RECOVERY_STATUS.RECOVERED ||
          row.status === RECOVERY_STATUS.FINAL_FAILED
            ? null
            : daysAgo(-1),
        paymentRecoveredEmailSentAt: row.recoveredAt,
        shop: row.shop,
        status: row.status,
        subscriptionMealSelectionId: row.selectionId,
        updatedAt: daysAgo(1),
      })),
    });
    const recovered = group.filter(
      (row) => row.status === RECOVERY_STATUS.RECOVERED,
    );
    if (recovered.length > 0) {
      await db.subscriptionBillingCycleClaim.createMany({
        data: recovered.map((row) => ({
          billingCycleKey: row.billingCycleKey,
          id: `claim_${row.id}`,
          idempotencyKey: `idem_${row.id}`,
          shop: row.shop,
          shopifyOrderId: `gid://shopify/Order/${row.orderId}`,
          source: "cron",
          status: "succeeded",
          subscriptionMealSelectionId: row.selectionId,
          succeededAt: row.recoveredAt,
          updatedAt: NOW,
        })),
      });
    }
  }
};

const inPeriod = (days: number, period: "7" | "30" | "90" | "all") => {
  if (period === "all") return true;
  return days <= Number(period);
};

const expectedFor = (
  rows: FixtureRow[],
  {
    period,
    query,
    tab,
  }: {
    period: "7" | "30" | "90" | "all";
    query: string;
    tab: "open" | "recovered" | "final_failed";
  },
) => {
  const needle = query.trim().toLowerCase();
  const matches = (row: FixtureRow) => {
    if (!needle) return true;
    return [row.customerEmail, row.customerName, `#${row.shop === SHOP_A ? "A" : "B"}-${row.selectionId}`]
      .some((value) => value.toLowerCase().includes(needle));
  };
  const scoped = rows.filter(matches);
  const open = scoped.filter(
    (row) =>
      row.status !== RECOVERY_STATUS.RECOVERED &&
      row.status !== RECOVERY_STATUS.FINAL_FAILED,
  );
  const recovered = scoped.filter(
    (row) =>
      row.status === RECOVERY_STATUS.RECOVERED &&
      inPeriod(row.daysAgo, period),
  );
  const finalFailed = scoped.filter((row) => {
    if (row.status !== RECOVERY_STATUS.FINAL_FAILED) return false;
    if (period === "all") return true;
    if (row.undatedFinal || !row.finalizedAt) return false;
    return inPeriod(row.daysAgo, period);
  });
  const tabRows =
    tab === "recovered" ? recovered : tab === "final_failed" ? finalFailed : open;
  return {
    finalFailed: finalFailed.length,
    open: open.length,
    outstandingAmount: 0,
    outstandingEstimatedAmount: open.reduce((sum, row) => sum + row.amount, 0),
    outstandingSubscriberCount: new Set(open.map((row) => row.selectionId)).size,
    recovered: recovered.length,
    recoveredAmount: recovered.reduce(
      (sum, row) => sum + (row.recoveredAmount ?? row.amount),
      0,
    ),
    tabIds: tabRows.map((row) => row.id),
    tabTotal: tabRows.length,
  };
};

const runSuite = async () => {
  const ctx = createBusinessTestContext("129-admin-recovery-volume");
  let postgres: InstanceType<typeof EmbeddedPostgres> | null = null;
  let db: PrismaClient<{
    log: [{ emit: "event"; level: "query" }];
  }> | null = null;
  let databaseDir = "";
  const queryLog: string[] = [];

  try {
    const port = await getFreePort();
    databaseDir = `/tmp/mileyo-p29-recovery-volume-${port}`;
    rmSync(databaseDir, { recursive: true, force: true });
    mkdirSync(databaseDir, { recursive: true });

    postgres = new EmbeddedPostgres({
      databaseDir,
      persistent: false,
      port,
      password: "postgres",
      user: "postgres",
    });
    await postgres.initialise();
    await postgres.start();
    await postgres.createDatabase("recovery_volume_test");

    const url = `postgresql://postgres:postgres@127.0.0.1:${port}/recovery_volume_test`;
    const push = spawnSync(
      "npx",
      ["prisma", "db", "push", "--skip-generate", "--accept-data-loss"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          DATABASE_URL: url,
          DIRECT_URL: url,
        },
      },
    );
    ctx.assertEqual("prisma db push isolated", push.status, 0);
    if (push.status !== 0) {
      throw new Error(push.stderr || push.stdout || "prisma db push failed");
    }

    db = new PrismaClient({
      datasources: { db: { url } },
      log: [{ emit: "event", level: "query" }],
    });
    db.$on("query", (event) => {
      queryLog.push(event.query);
    });

    const { loadRecoveryBoard } = await import(
      "../../app/features/subscriptions/subscriptions-recovery-query.server"
    );

    const shopBRows = buildShopFixtures(SHOP_B, 24, "b");
    await seedRows(db, shopBRows);

    for (const volume of [100, 1000, 5000]) {
      ctx.scenario(`volume ${volume}`);
      await db.subscriptionBillingCycleClaim.deleteMany({ where: { shop: SHOP_A } });
      await db.subscriptionPaymentRecovery.deleteMany({ where: { shop: SHOP_A } });
      await db.subscriptionMealSelection.deleteMany({ where: { shop: SHOP_A } });
      await db.boxOrder.deleteMany({ where: { shop: SHOP_A } });

      const shopARows = buildShopFixtures(SHOP_A, volume, "a");
      const seedStarted = performance.now();
      await seedRows(db, shopARows);
      const seedMs = Math.round(performance.now() - seedStarted);

      const measure = async (params: Record<string, string>) => {
        queryLog.length = 0;
        const started = performance.now();
        const board = await loadRecoveryBoard({
          client: db!,
          now: NOW,
          request: requestFor(params),
          shop: SHOP_A,
        });
        return {
          board,
          ms: Math.round(performance.now() - started),
          queries: queryLog.length,
        };
      };

      const openPage1 = await measure({
        recoveryPage: "1",
        recoveryTab: "open",
      });
      const expectedOpen = expectedFor(shopARows, {
        period: "30",
        query: "",
        tab: "open",
      });
      ctx.assertEqual(
        `${volume} page size max 20`,
        openPage1.board.pageRecoveries.length <= PAGE_SIZE,
        true,
      );
      ctx.assertEqual(
        `${volume} open page length`,
        openPage1.board.pageRecoveries.length,
        Math.min(PAGE_SIZE, expectedOpen.tabTotal),
      );
      ctx.assertEqual(
        `${volume} open total`,
        openPage1.board.totalInTab,
        expectedOpen.tabTotal,
      );
      ctx.assertEqual(
        `${volume} outstanding count`,
        openPage1.board.indicators.outstandingCount,
        expectedOpen.open,
      );
      ctx.assertEqual(
        `${volume} outstanding subscribers`,
        openPage1.board.indicators.outstandingSubscriberCount,
        expectedOpen.outstandingSubscriberCount,
      );
      ctx.assertEqual(
        `${volume} outstanding confirmed amount`,
        openPage1.board.indicators.outstandingAmount,
        expectedOpen.outstandingAmount,
      );
      ctx.assertEqual(
        `${volume} outstanding estimated amount`,
        openPage1.board.indicators.outstandingEstimatedAmount,
        expectedOpen.outstandingEstimatedAmount,
      );
      ctx.assertEqual(
        `${volume} recovered count 30j`,
        openPage1.board.indicators.recoveredCount,
        expectedOpen.recovered,
      );
      ctx.assertEqual(
        `${volume} recovered amount 30j`,
        openPage1.board.indicators.recoveredAmount,
        expectedOpen.recoveredAmount,
      );
      ctx.assertEqual(
        `${volume} tab open`,
        openPage1.board.tabCounts.open,
        expectedOpen.open,
      );
      ctx.assertEqual(
        `${volume} tab recovered`,
        openPage1.board.tabCounts.recovered,
        expectedOpen.recovered,
      );
      ctx.assertEqual(
        `${volume} tab final`,
        openPage1.board.tabCounts.finalFailed,
        expectedOpen.finalFailed,
      );
      ctx.assertEqual(
        `${volume} page shop isolation`,
        openPage1.board.pageRecoveries.every((row) => row.shop === SHOP_A),
        true,
      );
      ctx.assertEqual(
        `${volume} no leaked shop B ids`,
        openPage1.board.pageRecoveries.some((row) => row.id.startsWith("rec_b_")),
        false,
      );

      const openPage2 = await measure({
        recoveryPage: "2",
        recoveryTab: "open",
      });
      const page1Ids = openPage1.board.pageRecoveries.map((row) => row.id);
      const page2Ids = openPage2.board.pageRecoveries.map((row) => row.id);
      ctx.assertEqual(
        `${volume} page2 max 20`,
        page2Ids.length <= PAGE_SIZE,
        true,
      );
      ctx.assertEqual(
        `${volume} stable pagination no overlap`,
        page1Ids.some((id) => page2Ids.includes(id)),
        false,
      );
      ctx.assertEqual(
        `${volume} page1 unique`,
        new Set(page1Ids).size,
        page1Ids.length,
      );

      const recovered30 = await measure({
        recoveryPeriod: "30",
        recoveryTab: "recovered",
      });
      const expectedRecovered30 = expectedFor(shopARows, {
        period: "30",
        query: "",
        tab: "recovered",
      });
      ctx.assertEqual(
        `${volume} recovered page max 20`,
        recovered30.board.pageRecoveries.length <= PAGE_SIZE,
        true,
      );
      ctx.assertEqual(
        `${volume} recovered total 30j`,
        recovered30.board.totalInTab,
        expectedRecovered30.tabTotal,
      );

      const recoveredAll = await measure({
        recoveryPeriod: "all",
        recoveryTab: "recovered",
      });
      const expectedRecoveredAll = expectedFor(shopARows, {
        period: "all",
        query: "",
        tab: "recovered",
      });
      ctx.assertEqual(
        `${volume} recovered all history`,
        recoveredAll.board.totalInTab,
        expectedRecoveredAll.tabTotal,
      );

      const recovered7 = await measure({
        recoveryPeriod: "7",
        recoveryTab: "recovered",
      });
      ctx.assertEqual(
        `${volume} recovered 7j`,
        recovered7.board.totalInTab,
        expectedFor(shopARows, { period: "7", query: "", tab: "recovered" })
          .tabTotal,
      );
      const recovered90 = await measure({
        recoveryPeriod: "90",
        recoveryTab: "recovered",
      });
      ctx.assertEqual(
        `${volume} recovered 90j`,
        recovered90.board.totalInTab,
        expectedFor(shopARows, { period: "90", query: "", tab: "recovered" })
          .tabTotal,
      );

      const final30 = await measure({
        recoveryPeriod: "30",
        recoveryTab: "final_failed",
      });
      const expectedFinal30 = expectedFor(shopARows, {
        period: "30",
        query: "",
        tab: "final_failed",
      });
      ctx.assertEqual(
        `${volume} final 30j excludes undated`,
        final30.board.totalInTab,
        expectedFinal30.tabTotal,
      );
      ctx.assertEqual(
        `${volume} undated final absent from 30j page`,
        final30.board.pageRecoveries.every(
          (row) => row.finalPausedAt || row.lastFailureAt,
        ),
        true,
      );

      const finalAll = await measure({
        recoveryPeriod: "all",
        recoveryTab: "final_failed",
      });
      const expectedFinalAll = expectedFor(shopARows, {
        period: "all",
        query: "",
        tab: "final_failed",
      });
      ctx.assertEqual(
        `${volume} final all includes undated`,
        finalAll.board.totalInTab,
        expectedFinalAll.tabTotal,
      );

      const search = await measure({
        recoveryQ: "volume-needle-alpha",
        recoveryTab: "open",
      });
      ctx.assertEqual(`${volume} search hit count`, search.board.totalInTab, 1);
      ctx.assertEqual(
        `${volume} search isolated`,
        search.board.pageRecoveries[0]?.subscriptionMealSelection.customerEmail,
        `volume-needle-alpha@a.example.test`,
      );

      ctx.assertEqual(
        `${volume} query count bounded`,
        openPage1.queries <= 14,
        true,
      );
      ctx.assertEqual(
        `${volume} query count stable vs page2`,
        Math.abs(openPage1.queries - openPage2.queries) <= 2,
        true,
      );
      console.log(
        JSON.stringify({
          durationMs: {
            final30: final30.ms,
            openPage1: openPage1.ms,
            recovered30: recovered30.ms,
            search: search.ms,
          },
          queries: {
            openPage1: openPage1.queries,
            openPage2: openPage2.queries,
            recovered30: recovered30.queries,
            search: search.queries,
          },
          seedMs,
          volume,
        }),
      );
    }

    ctx.scenario("isolation multi-boutiques");
    {
      await db.subscriptionBillingCycleClaim.deleteMany({ where: { shop: SHOP_A } });
      await db.subscriptionPaymentRecovery.deleteMany({ where: { shop: SHOP_A } });
      await db.subscriptionMealSelection.deleteMany({ where: { shop: SHOP_A } });
      await db.boxOrder.deleteMany({ where: { shop: SHOP_A } });

      const sharedOrderId = "9100001";
      const sharedClaimOrderId = "gid://shopify/Order/9100001";
      await db.subscriptionMealSelection.create({
        data: {
          boxSubscriptionPrice: "42",
          customerEmail: "shared-a@example.test",
          id: "sel_shared_a",
          shop: SHOP_A,
          shopifyOrderId: sharedOrderId,
          subscriptionContractId: "5100001",
          shopifyOrderName: "#SHARED-A",
        },
      });
      await db.subscriptionMealSelection.create({
        data: {
          boxSubscriptionPrice: "999",
          customerEmail: "shared-b@example.test",
          id: "sel_shared_b",
          shop: SHOP_B,
          shopifyOrderId: sharedOrderId,
          subscriptionContractId: "5100002",
          shopifyOrderName: "#SHARED-B",
        },
      });
      await db.boxOrder.create({
        data: {
          customerEmail: "shared-a@example.test",
          customerName: "Shared A",
          financialStatus: "paid",
          rawOrder: {
            currency: "EUR",
            current_total_price: "42",
            transactions: [{ amount: "42", kind: "sale", status: "success" }],
          },
          shop: SHOP_A,
          shopifyOrderId: sharedOrderId,
          subscriptionContractId: "5100001",
          shopifyOrderName: "#SHARED-A",
        },
      });
      await db.boxOrder.create({
        data: {
          customerEmail: "shared-b@example.test",
          customerName: "Shared B",
          financialStatus: "paid",
          rawOrder: {
            currency: "EUR",
            current_total_price: "999",
            transactions: [{ amount: "999", kind: "sale", status: "success" }],
          },
          shop: SHOP_B,
          shopifyOrderId: sharedOrderId,
          subscriptionContractId: "5100002",
          shopifyOrderName: "#SHARED-B",
        },
      });
      await db.subscriptionPaymentRecovery.create({
        data: {
          billingCycleKey: "cycle_shared",
          id: "rec_shared_a",
          paymentRecoveredEmailSentAt: daysAgo(2),
          shop: SHOP_A,
          status: RECOVERY_STATUS.RECOVERED,
          subscriptionMealSelectionId: "sel_shared_a",
        },
      });
      await db.subscriptionPaymentRecovery.create({
        data: {
          billingCycleKey: "cycle_shared",
          id: "rec_shared_b",
          paymentRecoveredEmailSentAt: daysAgo(2),
          shop: SHOP_B,
          status: RECOVERY_STATUS.RECOVERED,
          subscriptionMealSelectionId: "sel_shared_b",
        },
      });
      await db.subscriptionBillingCycleClaim.create({
        data: {
          billingCycleKey: "cycle_shared",
          id: "claim_shared_a",
          idempotencyKey: "idem_shared_a",
          shop: SHOP_A,
          shopifyOrderId: sharedClaimOrderId,
          source: "cron",
          status: "succeeded",
          subscriptionMealSelectionId: "sel_shared_a",
          succeededAt: daysAgo(2),
        },
      });
      await db.subscriptionBillingCycleClaim.create({
        data: {
          billingCycleKey: "cycle_shared",
          id: "claim_shared_b",
          idempotencyKey: "idem_shared_b",
          shop: SHOP_B,
          shopifyOrderId: sharedClaimOrderId,
          source: "cron",
          status: "succeeded",
          subscriptionMealSelectionId: "sel_shared_b",
          succeededAt: daysAgo(2),
        },
      });

      const boardA = await loadRecoveryBoard({
        client: db,
        now: NOW,
        request: requestFor({
          recoveryPeriod: "all",
          recoveryQ: "Shared",
          recoveryTab: "recovered",
        }),
        shop: SHOP_A,
      });
      ctx.assertEqual("shop A recovered search total", boardA.totalInTab, 1);
      ctx.assertEqual("shop A recovery id", boardA.pageRecoveries[0]?.id, "rec_shared_a");
      ctx.assertEqual(
        "shop A recovered amount not shop B",
        boardA.indicators.recoveredAmount,
        42,
      );
      ctx.assertEqual(
        "shop A order name not shop B",
        boardA.recoveredOrderNameById.get(sharedClaimOrderId),
        "#SHARED-A",
      );
      ctx.assertEqual(
        "shop A claims scoped",
        boardA.claims.every((claim) => claim.shop === SHOP_A),
        true,
      );

      const boardB = await loadRecoveryBoard({
        client: db,
        now: NOW,
        request: requestFor({
          recoveryPeriod: "all",
          recoveryQ: "Shared",
          recoveryTab: "recovered",
        }),
        shop: SHOP_B,
      });
      ctx.assertEqual("shop B recovered amount", boardB.indicators.recoveredAmount, 999);
      ctx.assertEqual("shop B recovery id", boardB.pageRecoveries[0]?.id, "rec_shared_b");

      await db.subscriptionBillingCycleClaim.update({
        data: { shop: SHOP_B },
        where: { id: "claim_shared_a" },
      });
      const mismatched = await loadRecoveryBoard({
        client: db,
        now: NOW,
        request: requestFor({
          recoveryPeriod: "all",
          recoveryTab: "recovered",
        }),
        shop: SHOP_A,
      });
      ctx.assertEqual(
        "mismatched claim shop does not attach shop B order",
        mismatched.claims.some((claim) => claim.id === "claim_shared_a"),
        false,
      );
      ctx.assertEqual(
        "mismatched claim does not invent a recovered amount",
        mismatched.indicators.recoveredAmount,
        0,
      );
      ctx.assertEqual(
        "mismatched claim recovered amount stays unknown",
        mismatched.indicators.recoveredUnknownCount,
        1,
      );
    }
  } catch (error) {
    ctx.assertTrue(
      `volume harness error: ${error instanceof Error ? error.message : String(error)}`,
      false,
    );
  } finally {
    if (db) await db.$disconnect().catch(() => undefined);
    if (postgres) await postgres.stop().catch(() => undefined);
    if (databaseDir) rmSync(databaseDir, { recursive: true, force: true });
  }

  return finishSuite("129-admin-recovery-volume", ctx);
};

process.exitCode = await runSuite();
