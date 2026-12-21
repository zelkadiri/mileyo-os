/**
 * Admin financial accuracy fixtures — PROD-like ID formats and amounts.
 * Isolated embedded Postgres. No DEV/PROD mutations.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";

import EmbeddedPostgres from "embedded-postgres";
import { PrismaClient } from "@prisma/client";

import { RECOVERY_STATUS } from "../../app/constants/subscriptionPaymentRecovery";
import {
  AMOUNT_RELIABILITY,
  extractCollectedOrderAmount,
  findLastPaidContractOrder,
  isOpenRecoveryRecoverable,
  resolveOpenRecoveryDueAmount,
} from "../../app/features/subscriptions/subscriptions-recovery-amount";
import { summarizeRecoveryBoardIndicators } from "../../app/features/subscriptions/subscriptions-recovery-board";
import {
  ADMIN_AMOUNT_UNAVAILABLE,
  summarizeOutstandingRecoveries,
} from "../../app/features/subscriptions/subscriptions-recovery-presentation";
import {
  canonicalShopifyOrderId,
  shopifyOrderIdsMatch,
} from "../../app/utils/shopifyIds.server";
import { createBusinessTestContext, finishSuite } from "./_framework";

const SHOP_A = "p32-finance-a.myshopify.com";
const SHOP_B = "p32-finance-b.myshopify.com";
const NOW = new Date("2026-12-21T12:00:00.000Z");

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

const requestFor = (params: Record<string, string>) => {
  const url = new URL("https://admin.example.test/app/subscriptions");
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return new Request(url);
};

const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);

const runSuite = async () => {
  const ctx = createBusinessTestContext("130-admin-financial-accuracy");

  ctx.scenario("canonicalisation stricte des identifiants");
  {
    ctx.assertEqual("numeric", canonicalShopifyOrderId("12345"), "12345");
    ctx.assertEqual(
      "gid",
      canonicalShopifyOrderId("gid://shopify/Order/12345"),
      "12345",
    );
    ctx.assertEqual(
      "gid matches numeric",
      shopifyOrderIdsMatch("gid://shopify/Order/12345", "12345"),
      true,
    );
    ctx.assertEqual(
      "invalid complimentary rejected",
      canonicalShopifyOrderId("complimentary_comp-hossam-20261112"),
      null,
    );
    ctx.assertEqual("absent", canonicalShopifyOrderId(null), null);
    ctx.assertEqual(
      "draft gid rejected",
      canonicalShopifyOrderId("gid://shopify/DraftOrder/12345"),
      null,
    );
    ctx.assertEqual(
      "no approximate match",
      shopifyOrderIdsMatch("12345", "123456"),
      false,
    );
  }

  ctx.scenario("montants collectés et inconnus");
  {
    ctx.assertEqual(
      "order total alone is not collected cash",
      extractCollectedOrderAmount({
        currency: "EUR",
        current_total_price: "88.00",
        total_price: "100.00",
      }).amount,
      null,
    );
    ctx.assertEqual(
      "transactions confirm net collected cash",
      extractCollectedOrderAmount({
        currency: "EUR",
        current_total_price: "100.00",
        total_price: "100.00",
        transactions: [
          { amount: "100.00", kind: "sale", status: "success" },
          { amount: "60.00", kind: "refund", status: "success" },
        ],
      }).amount,
      40,
    );
    ctx.assertEqual(
      "non EUR unknown",
      extractCollectedOrderAmount({
        currency: "USD",
        current_total_price: "100.00",
      }).amount,
      null,
    );
    ctx.assertEqual(
      "missing raw unknown",
      extractCollectedOrderAmount(null).amount,
      null,
    );
    ctx.assertEqual(
      "unavailable label",
      ADMIN_AMOUNT_UNAVAILABLE,
      "Montant non disponible",
    );
    const lastPaid = findLastPaidContractOrder(
      [
        {
          boxTitle: "Box 8",
          createdAt: daysAgo(10),
          financialStatus: "paid",
          mealsCount: 8,
          rawOrder: { currency: "EUR", current_total_price: "100.00" },
          subscriptionContractId: "27295875400",
        },
      ],
      "gid://shopify/SubscriptionContract/27295875400",
    );
    const estimatedDue = resolveOpenRecoveryDueAmount({
      currentBoxTitle: "Box 8",
      currentMealsCount: 8,
      lastPaid,
    });
    ctx.assertEqual("last paid is estimated not confirmed", estimatedDue.reliability, AMOUNT_RELIABILITY.ESTIMATED);
    ctx.assertEqual("estimated due amount", estimatedDue.amount, 100);
    ctx.assertEqual(
      "formula change stays unknown",
      resolveOpenRecoveryDueAmount({
        currentBoxTitle: "Box 12",
        currentMealsCount: 12,
        lastPaid,
      }).reliability,
      AMOUNT_RELIABILITY.UNKNOWN,
    );
    ctx.assertEqual(
      "no last paid stays unknown",
      resolveOpenRecoveryDueAmount({
        currentBoxTitle: "Box 8",
        currentMealsCount: 8,
        lastPaid: null,
      }).amount,
      null,
    );
    ctx.assertEqual(
      "cancelled contract is not recoverable",
      isOpenRecoveryRecoverable("cancelled"),
      false,
    );
    ctx.assertEqual(
      "active contract remains recoverable",
      isOpenRecoveryRecoverable("active"),
      true,
    );
    ctx.assertEqual(
      "promo last paid stays estimated",
      resolveOpenRecoveryDueAmount({
        currentBoxTitle: "Box 8",
        currentMealsCount: 8,
        lastPaid: {
          boxTitle: "Box 8",
          createdAt: daysAgo(10),
          financialStatus: "paid",
          mealsCount: 8,
          rawOrder: {
            currency: "EUR",
            discount_codes: [{ code: "LANCEMENT", amount: "20.00" }],
            total_discounts: "20.00",
            total_price: "80.00",
          },
          subscriptionContractId: "27295875400",
        },
      }).reason,
      "last_paid_included_discount_or_promotion",
    );
    ctx.assertEqual(
      "same formula tariff change stays estimated",
      resolveOpenRecoveryDueAmount({
        currentBoxTitle: "Box 8",
        currentMealsCount: 8,
        lastPaid: {
          boxTitle: "Box 8",
          createdAt: daysAgo(4),
          financialStatus: "paid",
          mealsCount: 8,
          rawOrder: { currency: "EUR", total_price: "100.00" },
          subscriptionContractId: "27295875400",
        },
        paidHistory: [
          {
            boxTitle: "Box 8",
            createdAt: daysAgo(20),
            financialStatus: "paid",
            mealsCount: 8,
            rawOrder: { currency: "EUR", total_price: "80.00" },
            subscriptionContractId: "27295875400",
          },
          {
            boxTitle: "Box 8",
            createdAt: daysAgo(4),
            financialStatus: "paid",
            mealsCount: 8,
            rawOrder: { currency: "EUR", total_price: "100.00" },
            subscriptionContractId: "27295875400",
          },
        ],
      }).reason,
      "same_formula_tariff_changed",
    );
    ctx.assertEqual(
      "partial payment collected uses capture transactions",
      extractCollectedOrderAmount(
        {
          currency: "EUR",
          current_total_price: "100.00",
          total_outstanding: "40.00",
          total_price: "100.00",
          transactions: [{ amount: "60.00", kind: "sale", status: "success" }],
        },
        "partially_paid",
      ).amount,
      60,
    );
    ctx.assertEqual(
      "partial payment without transactions stays unknown",
      extractCollectedOrderAmount(
        {
          currency: "EUR",
          current_total_price: "100.00",
          total_outstanding: "40.00",
          total_price: "100.00",
        },
        "partially_paid",
      ).amount,
      null,
    );
  }

  ctx.scenario("agrégats indépendants de la pagination");
  {
    const rows = Array.from({ length: 25 }, (_, index) => ({
      id: `r${index}`,
      outstandingAmount: index === 24 ? null : 10,
      selectionId: `s${index}`,
      status: RECOVERY_STATUS.RETRY_SCHEDULED,
    }));
    const all = summarizeRecoveryBoardIndicators(rows);
    const page = summarizeOutstandingRecoveries(rows.slice(0, 20));
    ctx.assertEqual("full outstanding count", all.outstandingCount, 25);
    ctx.assertEqual("full outstanding amount", all.outstandingAmount, 240);
    ctx.assertEqual("full unknown count", all.outstandingUnknownCount, 1);
    ctx.assertEqual("page would undercount", page.outstandingCount, 20);
    ctx.assertEqual(
      "page amount is not the board total",
      page.outstandingAmount === all.outstandingAmount,
      false,
    );
  }

  let postgres: InstanceType<typeof EmbeddedPostgres> | null = null;
  let db: PrismaClient | null = null;
  let databaseDir = "";

  try {
    const port = await getFreePort();
    databaseDir = `/tmp/mileyo-p32-financial-${port}`;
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
    await postgres.createDatabase("financial_accuracy_test");
    const url = `postgresql://postgres:postgres@127.0.0.1:${port}/financial_accuracy_test`;
    const push = spawnSync(
      "npx",
      ["prisma", "db", "push", "--skip-generate", "--accept-data-loss"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
      },
    );
    ctx.assertEqual("prisma db push isolated", push.status, 0);
    if (push.status !== 0) {
      throw new Error(push.stderr || push.stdout || "prisma db push failed");
    }

    db = new PrismaClient({ datasources: { db: { url } } });
    const { loadRecoveryBoard } = await import(
      "../../app/features/subscriptions/subscriptions-recovery-query.server"
    );

    const seedSelection = async (row: {
      boxTitle?: string;
      contractId: string;
      id: string;
      mealsCount?: number;
      orderId: string;
      shop?: string;
      status?: string;
    }) => {
      await db!.subscriptionMealSelection.create({
        data: {
          boxSubscriptionPrice: null,
          boxTitle: row.boxTitle ?? "Box 8",
          customerEmail: `${row.id}@example.test`,
          id: row.id,
          mealsCount: row.mealsCount ?? 8,
          shop: row.shop ?? SHOP_A,
          shopifyOrderId: row.orderId,
          shopifyOrderName: `#${row.id}`,
          status: row.status ?? "active",
          subscriptionContractId: row.contractId,
        },
      });
    };

    const seedBox = async (row: {
      amount?: string | null;
      boxTitle?: string;
      captured?: string | null;
      contractId?: string | null;
      createdAt?: Date;
      currency?: string;
      current?: string | null;
      discount?: string | null;
      financialStatus?: string;
      id: string;
      mealsCount?: number;
      name: string;
      orderId: string;
      outstanding?: string | null;
      refundAmount?: string | null;
      refunded?: boolean;
      shop?: string;
      withTransactions?: boolean;
    }) => {
      await db!.boxOrder.create({
        data: {
          boxTitle: row.boxTitle ?? "Box 8",
          createdAt: row.createdAt ?? daysAgo(20),
          customerName: row.name,
          financialStatus: row.financialStatus ?? "paid",
          id: row.id,
          mealsCount: row.mealsCount ?? 8,
          rawOrder: {
            currency: row.currency ?? "EUR",
            current_total_price: row.current ?? row.amount ?? null,
            discount_codes: row.discount
              ? [{ amount: row.discount, code: "PROMO" }]
              : [],
            financial_status: row.financialStatus ?? "paid",
            refunds: row.refunded ? [{ id: 1 }] : [],
            total_discounts: row.discount ?? "0.00",
            total_outstanding: row.outstanding ?? "0.00",
            total_price: row.amount ?? row.current ?? null,
            transactions:
              row.withTransactions === false
                ? []
                : [
                    {
                      amount:
                        row.captured ??
                        (row.refundAmount
                          ? (row.amount ?? row.current ?? "0.00")
                          : (row.current ?? row.amount ?? "0.00")),
                      kind: "sale",
                      status: "success",
                    },
                    ...(row.refundAmount
                      ? [
                          {
                            amount: row.refundAmount,
                            kind: "refund",
                            status: "success",
                          },
                        ]
                      : []),
                  ],
          },
          shop: row.shop ?? SHOP_A,
          shopifyOrderId: row.orderId,
          shopifyOrderName: row.name,
          subscriptionContractId: row.contractId ?? null,
        },
      });
    };

    const seedRecovery = async (row: {
      cycle: string;
      id: string;
      lastFailureAt?: Date | null;
      selectionId: string;
      shop?: string;
      status: string;
    }) => {
      await db!.subscriptionPaymentRecovery.create({
        data: {
          billingCycleKey: row.cycle,
          failureCount: 1,
          id: row.id,
          lastFailureAt: row.lastFailureAt ?? daysAgo(2),
          paymentRecoveredEmailSentAt:
            row.status === RECOVERY_STATUS.RECOVERED ? daysAgo(1) : null,
          shop: row.shop ?? SHOP_A,
          status: row.status,
          subscriptionMealSelectionId: row.selectionId,
        },
      });
    };

    const seedClaim = async (row: {
      cycle: string;
      id: string;
      orderId: string | null;
      selectionId: string;
      shop?: string;
    }) => {
      await db!.subscriptionBillingCycleClaim.create({
        data: {
          billingCycleKey: row.cycle,
          id: row.id,
          idempotencyKey: `idem_${row.id}`,
          shop: row.shop ?? SHOP_A,
          shopifyOrderId: row.orderId,
          source: "cron",
          status: "succeeded",
          subscriptionMealSelectionId: row.selectionId,
          succeededAt: daysAgo(1),
        },
      });
    };

    ctx.scenario("claim GID / box numérique");
    {
      await seedSelection({
        contractId: "1001",
        id: "sel_gid_num",
        orderId: "5001",
      });
      await seedBox({
        amount: "100.00",
        contractId: "1001",
        id: "box_gid_num_orig",
        name: "#5001",
        orderId: "5001",
      });
      await seedBox({
        amount: "100.00",
        captured: "88.00",
        current: "88.00",
        id: "box_gid_num_paid",
        name: "#6001",
        orderId: "6001",
      });
      await seedRecovery({
        cycle: "cycle_gid_num",
        id: "rec_gid_num",
        selectionId: "sel_gid_num",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_gid_num",
        id: "claim_gid_num",
        orderId: "gid://shopify/Order/6001",
        selectionId: "sel_gid_num",
      });
    }

    ctx.scenario("GID / GID et numérique / numérique");
    {
      await seedSelection({
        contractId: "1002",
        id: "sel_gid_gid",
        orderId: "gid://shopify/Order/5002",
      });
      await seedBox({
        amount: "110.00",
        contractId: "1002",
        id: "box_gid_gid_orig",
        name: "#5002",
        orderId: "gid://shopify/Order/5002",
      });
      await seedBox({
        amount: "110.00",
        id: "box_gid_gid_paid",
        name: "#6002",
        orderId: "gid://shopify/Order/6002",
      });
      await seedRecovery({
        cycle: "cycle_gid_gid",
        id: "rec_gid_gid",
        selectionId: "sel_gid_gid",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_gid_gid",
        id: "claim_gid_gid",
        orderId: "gid://shopify/Order/6002",
        selectionId: "sel_gid_gid",
      });

      await seedSelection({
        contractId: "1003",
        id: "sel_num_num",
        orderId: "5003",
      });
      await seedBox({
        amount: "120.00",
        contractId: "1003",
        id: "box_num_num_orig",
        name: "#5003",
        orderId: "5003",
      });
      await seedBox({
        amount: "120.00",
        id: "box_num_num_paid",
        name: "#6003",
        orderId: "6003",
      });
      await seedRecovery({
        cycle: "cycle_num_num",
        id: "rec_num_num",
        selectionId: "sel_num_num",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_num_num",
        id: "claim_num_num",
        orderId: "6003",
        selectionId: "sel_num_num",
      });
    }

    ctx.scenario("identifiant invalide, absent, recovery sans commande");
    {
      await seedSelection({
        contractId: "1004",
        id: "sel_invalid",
        orderId: "5004",
      });
      await seedBox({
        amount: "90.00",
        contractId: "1004",
        id: "box_invalid_orig",
        name: "#5004",
        orderId: "5004",
      });
      await seedBox({
        amount: "90.00",
        id: "box_invalid_paid",
        name: "OFFERT",
        orderId: "complimentary_comp-hossam-20261112",
      });
      await seedRecovery({
        cycle: "cycle_invalid",
        id: "rec_invalid",
        selectionId: "sel_invalid",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_invalid",
        id: "claim_invalid",
        orderId: "complimentary_comp-hossam-20261112",
        selectionId: "sel_invalid",
      });

      await seedSelection({
        contractId: "1005",
        id: "sel_absent",
        orderId: "5005",
      });
      await seedBox({
        amount: "90.00",
        contractId: "1005",
        id: "box_absent_orig",
        name: "#5005",
        orderId: "5005",
      });
      await seedRecovery({
        cycle: "cycle_absent",
        id: "rec_absent",
        selectionId: "sel_absent",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_absent",
        id: "claim_absent",
        orderId: null,
        selectionId: "sel_absent",
      });

      await seedSelection({
        contractId: "1006",
        id: "sel_noclaim",
        orderId: "5006",
      });
      await seedBox({
        amount: "90.00",
        contractId: "1006",
        id: "box_noclaim_orig",
        name: "#5006",
        orderId: "5006",
      });
      await seedRecovery({
        cycle: "cycle_noclaim",
        id: "rec_noclaim",
        selectionId: "sel_noclaim",
        status: RECOVERY_STATUS.RECOVERED,
      });
    }

    ctx.scenario("même orderId dans deux boutiques");
    {
      await seedSelection({
        contractId: "2001",
        id: "sel_shop_a",
        orderId: "7001",
      });
      await seedBox({
        amount: "42.00",
        contractId: "2001",
        id: "box_shop_a",
        name: "#A-7001",
        orderId: "7001",
      });
      await seedRecovery({
        cycle: "cycle_shared",
        id: "rec_shop_a",
        selectionId: "sel_shop_a",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_shared",
        id: "claim_shop_a",
        orderId: "gid://shopify/Order/7001",
        selectionId: "sel_shop_a",
      });

      await seedSelection({
        contractId: "2001",
        id: "sel_shop_b",
        orderId: "7001",
        shop: SHOP_B,
      });
      await seedBox({
        amount: "999.00",
        contractId: "2001",
        id: "box_shop_b",
        name: "#B-7001",
        orderId: "7001",
        shop: SHOP_B,
      });
      await seedRecovery({
        cycle: "cycle_shared",
        id: "rec_shop_b",
        selectionId: "sel_shop_b",
        shop: SHOP_B,
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_shared",
        id: "claim_shop_b",
        orderId: "gid://shopify/Order/7001",
        selectionId: "sel_shop_b",
        shop: SHOP_B,
      });
    }

    ctx.scenario("prix hebdo null, payé différent, remboursement, formule, doublons");
    {
      await seedSelection({
        contractId: "3001",
        id: "sel_open_ok",
        orderId: "8001",
      });
      await seedBox({
        amount: "100.00",
        contractId: "3001",
        createdAt: daysAgo(12),
        id: "box_open_ok",
        name: "#8001",
        orderId: "8001",
      });
      await seedRecovery({
        cycle: "cycle_open_ok",
        id: "rec_open_ok",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_open_ok",
        status: RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
      });

      await seedSelection({
        boxTitle: "Box 12",
        contractId: "3002",
        id: "sel_formula",
        mealsCount: 12,
        orderId: "8002",
      });
      await seedBox({
        amount: "100.00",
        boxTitle: "Box 8",
        contractId: "3002",
        createdAt: daysAgo(12),
        id: "box_formula",
        mealsCount: 8,
        name: "#8002",
        orderId: "8002",
      });
      await seedRecovery({
        cycle: "cycle_formula",
        id: "rec_formula",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_formula",
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      });

      await seedSelection({
        contractId: "3003",
        id: "sel_refund",
        orderId: "8003",
      });
      await seedBox({
        amount: "100.00",
        contractId: "3003",
        id: "box_refund_orig",
        name: "#8003",
        orderId: "8003",
      });
      await seedBox({
        amount: "100.00",
        current: "70.00",
        financialStatus: "partially_refunded",
        id: "box_refund_paid",
        name: "#9003",
        orderId: "9003",
        refundAmount: "30.00",
        refunded: true,
      });
      await seedRecovery({
        cycle: "cycle_refund",
        id: "rec_refund",
        selectionId: "sel_refund",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_refund",
        id: "claim_refund",
        orderId: "gid://shopify/Order/9003",
        selectionId: "sel_refund",
      });

      await seedSelection({
        contractId: "3004",
        id: "sel_dup",
        orderId: "8004",
      });
      await seedBox({
        amount: "100.00",
        contractId: "3004",
        id: "box_dup_orig",
        name: "#8004",
        orderId: "8004",
      });
      await seedBox({
        amount: "55.00",
        id: "box_dup_numeric",
        name: "#9004",
        orderId: "9004",
      });
      await seedBox({
        amount: "77.00",
        id: "box_dup_gid",
        name: "#9004-gid",
        orderId: "gid://shopify/Order/9004",
      });
      await seedRecovery({
        cycle: "cycle_dup",
        id: "rec_dup",
        selectionId: "sel_dup",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_dup",
        id: "claim_dup",
        orderId: "gid://shopify/Order/9004",
        selectionId: "sel_dup",
      });

      await seedSelection({
        contractId: "3005",
        id: "sel_unknown_open",
        orderId: "8005",
      });
      await seedRecovery({
        cycle: "cycle_unknown_open",
        id: "rec_unknown_open",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_unknown_open",
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      });
    }

    ctx.scenario("contrat CANCELLED, estimation, promo, tarif, partiel");
    {
      await seedSelection({
        contractId: "4001",
        id: "sel_cancelled_open",
        orderId: "8101",
        status: "cancelled",
      });
      await seedBox({
        amount: "120.00",
        contractId: "4001",
        createdAt: daysAgo(12),
        id: "box_cancelled_open",
        name: "#8101",
        orderId: "8101",
      });
      await seedRecovery({
        cycle: "cycle_cancelled_open",
        id: "rec_cancelled_open",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_cancelled_open",
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      });

      await seedSelection({
        contractId: "4002",
        id: "sel_estimate_gap",
        orderId: "8102",
      });
      await seedBox({
        amount: "100.00",
        contractId: "4002",
        createdAt: daysAgo(12),
        id: "box_estimate_gap",
        name: "#8102",
        orderId: "8102",
      });
      await seedRecovery({
        cycle: "cycle_estimate_gap",
        id: "rec_estimate_gap",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_estimate_gap",
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      });

      await seedSelection({
        contractId: "4003",
        id: "sel_promo",
        orderId: "8103",
      });
      await seedBox({
        amount: "80.00",
        contractId: "4003",
        createdAt: daysAgo(12),
        discount: "20.00",
        id: "box_promo",
        name: "#8103",
        orderId: "8103",
      });
      await seedRecovery({
        cycle: "cycle_promo",
        id: "rec_promo",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_promo",
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      });

      await seedSelection({
        contractId: "4004",
        id: "sel_tariff",
        orderId: "8104",
      });
      await seedBox({
        amount: "80.00",
        contractId: "4004",
        createdAt: daysAgo(20),
        id: "box_tariff_old",
        name: "#8104",
        orderId: "8104",
      });
      await seedBox({
        amount: "100.00",
        contractId: "4004",
        createdAt: daysAgo(8),
        id: "box_tariff_new",
        name: "#9104",
        orderId: "9104",
      });
      await seedRecovery({
        cycle: "cycle_tariff",
        id: "rec_tariff",
        lastFailureAt: daysAgo(2),
        selectionId: "sel_tariff",
        status: RECOVERY_STATUS.RETRY_SCHEDULED,
      });

      await seedSelection({
        contractId: "4005",
        id: "sel_partial",
        orderId: "8105",
      });
      await seedBox({
        amount: "100.00",
        contractId: "4005",
        id: "box_partial_orig",
        name: "#8105",
        orderId: "8105",
      });
      await seedBox({
        amount: "100.00",
        captured: "60.00",
        current: "100.00",
        financialStatus: "partially_paid",
        id: "box_partial_paid",
        name: "#9105",
        orderId: "9105",
        outstanding: "40.00",
      });
      await seedRecovery({
        cycle: "cycle_partial",
        id: "rec_partial",
        selectionId: "sel_partial",
        status: RECOVERY_STATUS.RECOVERED,
      });
      await seedClaim({
        cycle: "cycle_partial",
        id: "claim_partial",
        orderId: "gid://shopify/Order/9105",
        selectionId: "sel_partial",
      });
    }

    const recoveredAll = await loadRecoveryBoard({
      client: db,
      now: NOW,
      request: requestFor({
        recoveryPeriod: "all",
        recoveryTab: "recovered",
      }),
      shop: SHOP_A,
    });
    const openBoard = await loadRecoveryBoard({
      client: db,
      now: NOW,
      request: requestFor({ recoveryTab: "open" }),
      shop: SHOP_A,
    });
    const shopB = await loadRecoveryBoard({
      client: db,
      now: NOW,
      request: requestFor({
        recoveryPeriod: "all",
        recoveryTab: "recovered",
      }),
      shop: SHOP_B,
    });

    ctx.assertEqual(
      "GID/numeric recovered amount uses collected current",
      recoveredAll.recoveredAmountByOrderId.get("gid://shopify/Order/6001"),
      "88",
    );
    ctx.assertEqual(
      "GID/GID recovered amount",
      recoveredAll.recoveredAmountByOrderId.get("gid://shopify/Order/6002"),
      "110",
    );
    ctx.assertEqual(
      "numeric/numeric recovered amount",
      recoveredAll.recoveredAmountByOrderId.get("6003"),
      "120",
    );
    ctx.assertEqual(
      "invalid claim order stays unknown",
      recoveredAll.recoveredAmountByOrderId.get(
        "complimentary_comp-hossam-20261112",
      ),
      null,
    );
    ctx.assertEqual(
      "refund uses transaction net collected amount",
      recoveredAll.recoveredAmountByOrderId.get("gid://shopify/Order/9003"),
      "70",
    );
    ctx.assertEqual(
      "duplicate canonical matches stay unknown",
      recoveredAll.recoveredAmountByOrderId.get("gid://shopify/Order/9004"),
      null,
    );
    ctx.assertEqual(
      "shop A shared order amount",
      recoveredAll.indicators.recoveredAmount >= 42,
      true,
    );
    ctx.assertEqual("shop B isolated amount", shopB.indicators.recoveredAmount, 999);
    ctx.assertEqual(
      "shop A does not include shop B recovery",
      recoveredAll.pageRecoveries.some((row) => row.id === "rec_shop_b"),
      false,
    );

    const recoveredUnknown = recoveredAll.indicators.recoveredUnknownCount;
    ctx.assertEqual("absent and missing claims counted unknown", recoveredUnknown >= 4, true);
    ctx.assertEqual(
      "partial recovered uses collected remainder",
      recoveredAll.recoveredAmountByOrderId.get("gid://shopify/Order/9105"),
      "60",
    );
    ctx.assertEqual(
      "confirmed recovered excludes unknowns",
      recoveredAll.indicators.recoveredAmount,
      88 + 110 + 120 + 42 + 70 + 60,
    );

    ctx.assertEqual(
      "open due from last paid despite null weekly price",
      openBoard.dueAmountBySelectionId.get("sel_open_ok")?.amount,
      100,
    );
    ctx.assertEqual(
      "last paid due is estimated",
      openBoard.dueAmountBySelectionId.get("sel_open_ok")?.reliability,
      "estimated",
    );
    ctx.assertEqual(
      "formula change due unknown",
      openBoard.dueAmountBySelectionId.get("sel_formula")?.amount,
      null,
    );
    ctx.assertEqual(
      "open without paid source unknown",
      openBoard.dueAmountBySelectionId.get("sel_unknown_open")?.amount,
      null,
    );
    ctx.assertEqual(
      "cancelled open recovery remains listed",
      openBoard.pageRecoveries.some((row) => row.id === "rec_cancelled_open"),
      true,
    );
    ctx.assertEqual(
      "cancelled amount not recoverable",
      openBoard.dueAmountBySelectionId.get("sel_cancelled_open")?.recoverable,
      false,
    );
    ctx.assertEqual(
      "cancelled estimated amount still visible",
      openBoard.dueAmountBySelectionId.get("sel_cancelled_open")?.amount,
      120,
    );
    ctx.assertEqual(
      "promo last paid estimated 80",
      openBoard.dueAmountBySelectionId.get("sel_promo")?.amount,
      80,
    );
    ctx.assertEqual(
      "promo last paid not confirmed",
      openBoard.dueAmountBySelectionId.get("sel_promo")?.reliability,
      "estimated",
    );
    ctx.assertEqual(
      "tariff change uses latest estimate",
      openBoard.dueAmountBySelectionId.get("sel_tariff")?.amount,
      100,
    );
    ctx.assertEqual(
      "tariff change not confirmed",
      openBoard.dueAmountBySelectionId.get("sel_tariff")?.reliability,
      "estimated",
    );
    ctx.assertEqual(
      "estimated gap last paid not treated as confirmed cycle amount",
      openBoard.dueAmountBySelectionId.get("sel_estimate_gap")?.reliability,
      "estimated",
    );
    ctx.assertEqual("open outstanding confirmed", openBoard.indicators.outstandingAmount, 0);
    ctx.assertEqual(
      "open estimated recoverable excludes cancelled",
      openBoard.indicators.outstandingEstimatedAmount,
      100 + 100 + 80 + 100,
    );
    ctx.assertEqual("open unknown count", openBoard.indicators.outstandingUnknownCount, 2);
    ctx.assertEqual(
      "terminal open recovery counted separately",
      openBoard.indicators.outstandingTerminalOpenCount,
      1,
    );
    ctx.assertEqual(
      "cancelled estimate excluded from recoverable totals",
      openBoard.indicators.outstandingTerminalOpenEstimatedAmount,
      120,
    );
    ctx.assertEqual(
      "aggregates independent from page size",
      openBoard.pageRecoveries.length <= 20 &&
        openBoard.indicators.outstandingCount === 7,
      true,
    );
  } catch (error) {
    ctx.assertTrue(
      `financial harness error: ${error instanceof Error ? error.message : String(error)}`,
      false,
    );
  } finally {
    if (db) await db.$disconnect().catch(() => undefined);
    if (postgres) await postgres.stop().catch(() => undefined);
    if (databaseDir) rmSync(databaseDir, { recursive: true, force: true });
  }

  return finishSuite("130-admin-financial-accuracy", ctx);
};

process.exitCode = await runSuite();
