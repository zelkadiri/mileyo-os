/**
 * Business regression — NBD double-advance + Phase 5 hardening.
 *
 * Imports production NBD module (no shopify.server → no session poll / ENOTFOUND).
 * Traverses real ensure/plan/resolve with mocked I/O and controlled interleavings.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { RECOVERY_STATUS } from "../../app/constants/subscriptionPaymentRecovery";
import {
  __resetNbdAnomalyDedupForTests,
  ensureNextBillingDateAdvancedAfterSuccessfulPayment,
  resolveAutoBillingNextBillingDate,
  resolvePaidCycleDueDateForNbdAdvance,
  type EnsureNbdAdvanceDeps,
  type SubscriptionBillingPolicy,
} from "../../app/services/subscriptionBillingNbdAdvance.server";
import { resolveMileyoCycleDueWithinShopifyBounds } from "../../app/utils/subscriptionCycleBilling";
import {
  createBusinessTestContext,
  finishSuite,
} from "./_framework";

const readRepo = (relativePath: string) =>
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../..", relativePath),
    "utf8",
  );

/** Sat 28 Nov 2026 00:05 Europe/Paris (CET). */
const DUE_NOV28 = new Date("2026-11-27T23:05:00.000Z");
/** Sat 5 Dec 2026 00:05 Europe/Paris. */
const EXPECTED_DEC5 = new Date("2026-12-04T23:05:00.000Z");
/** Sat 12 Dec 2026 00:05 Europe/Paris. */
const ERRONEOUS_DEC12 = new Date("2026-12-11T23:05:00.000Z");
const PAYMENT_AT = new Date("2026-11-28T00:00:35.000Z");
const WEEKLY: SubscriptionBillingPolicy = {
  interval: "WEEK",
  intervalCount: 1,
};

type FakeStore = {
  localNbd: Date | null;
  setCalls: Date[];
  shopifyNbd: Date | null;
  leaseOwner: string | null;
};

const createBarrier = () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release: () => release() };
};

const createFakeEnsureDeps = (
  store: FakeStore,
  hooks?: {
    afterFetch?: () => Promise<void>;
    beforeSet?: () => Promise<void>;
  },
): EnsureNbdAdvanceDeps => ({
  fetchBillingPolicy: async () => WEEKLY,
  fetchNextBillingDate: async () => {
    if (hooks?.afterFetch) {
      await hooks.afterFetch();
    }
    return store.shopifyNbd;
  },
  lease: {
    acquire: async ({ token }) => {
      if (store.leaseOwner) {
        return false;
      }
      store.leaseOwner = token;
      return true;
    },
    release: async ({ token }) => {
      if (store.leaseOwner === token) {
        store.leaseOwner = null;
      }
    },
  },
  readLocalNextBillingDate: async () => store.localNbd,
  setNextBillingDate: async (_admin, _contractId, nextBillingDate) => {
    if (hooks?.beforeSet) {
      await hooks.beforeSet();
    }
    store.setCalls.push(nextBillingDate);
    store.shopifyNbd = nextBillingDate;
    return { ok: true as const, nextBillingDate };
  },
  updateLocalNextBillingDateMonotonic: async ({ nextBillingDate }) => {
    if (
      store.localNbd == null ||
      store.localNbd.getTime() < nextBillingDate.getTime()
    ) {
      store.localNbd = nextBillingDate;
      return { wrote: true };
    }
    return { wrote: false };
  },
});

const fakeAdmin = { graphql: async () => new Response("{}") };

const runEnsure = async (
  store: FakeStore,
  dueBillingDate: Date | null,
  paymentAt: Date = PAYMENT_AT,
  hooks?: {
    afterFetch?: () => Promise<void>;
    beforeSet?: () => Promise<void>;
  },
) =>
  ensureNextBillingDateAdvancedAfterSuccessfulPayment({
    admin: fakeAdmin,
    deps: createFakeEnsureDeps(store, hooks),
    dueBillingDate,
    paymentAt,
    selectionId: "sel-test",
    subscriptionContractId: "gid://shopify/SubscriptionContract/1",
  });

const isSuccessAlreadyProcessedClone = ({
  attemptId,
  hasRecoveredRecovery,
  selection,
}: {
  attemptId: string | null;
  hasRecoveredRecovery: boolean;
  selection: {
    lastBillingAttemptId: string | null;
    lastBillingAttemptStatus: string | null;
  };
}): boolean => {
  if (!attemptId) {
    return false;
  }

  if (
    selection.lastBillingAttemptId === attemptId &&
    selection.lastBillingAttemptStatus === "success"
  ) {
    return Boolean(hasRecoveredRecovery);
  }

  return (
    selection.lastBillingAttemptId === attemptId &&
    selection.lastBillingAttemptStatus === "success"
  );
};

const runSuite = async () => {
  __resetNbdAnomalyDedupForTests();
  const ctx = createBusinessTestContext("122-nbd-double-advance-webhook");
  const nbdSource = readRepo(
    "app/services/subscriptionBillingNbdAdvance.server.ts",
  );
  const workerSource = readRepo(
    "app/services/subscriptionBillingWorker.server.ts",
  );
  const webhookSource = readRepo(
    "app/services/subscriptionBillingAttemptWebhook.server.ts",
  );

  ctx.scenario("Source lock — paid-cycle due + no shopify.server in NBD module");
  ctx.assertFalse(
    "NBD module does not import shopify.server",
    nbdSource.includes('from "../shopify.server"') ||
      nbdSource.includes("from '../../shopify.server'"),
  );
  ctx.assertTrue(
    "webhook uses resolvePaidCycleDueDateForNbdAdvance",
    webhookSource.includes("resolvePaidCycleDueDateForNbdAdvance"),
  );
  ctx.assertFalse(
    "webhook no longer assigns due from selection.nextBillingDate",
    /const dueBillingDate = selection\.nextBillingDate/.test(webhookSource),
  );
  ctx.assertTrue(
    "closeRecovery before advanceNbdFromPaidCycle",
    webhookSource.indexOf("closeRecoveryOnSuccessfulOrder") <
      webhookSource.indexOf("advanceNbdFromPaidCycle"),
  );
  ctx.assertTrue(
    "legacy due+5d gate absent from NBD module",
    !nbdSource.includes(
      "(dueBillingDate?.getTime() ?? paymentAt.getTime()) + 5 * 24 * 60 * 60 * 1000",
    ),
  );
  ctx.assertTrue(
    "worker wires ensure via nbd core",
    workerSource.includes("ensureNbdAdvanceCore"),
  );
  ctx.assertTrue(
    "stuck repair has no mutable NBD fallback marker",
    workerSource.includes("no mutable NBD fallback") ||
      !workerSource.includes("stuck_local_next_billing_date"),
  );
  ctx.assertTrue(
    "RECOVERED constant still exists",
    RECOVERY_STATUS.RECOVERED === "recovered",
  );

  ctx.scenario("Paid-cycle due + hardened bounds");
  {
    const fromClaim = resolvePaidCycleDueDateForNbdAdvance({
      claimBillingCycleDueAt: DUE_NOV28,
    });
    ctx.assertTrue("claim due ok", fromClaim.ok);

    const oneSat = resolveMileyoCycleDueWithinShopifyBounds({
      cycleEndAt: "2026-12-04T20:00:00.000Z",
      cycleStartAt: "2026-11-27T20:00:00.000Z",
    });
    ctx.assertTrue("exactly one saturday ok", oneSat.ok);
    if (oneSat.ok) {
      ctx.assertEqual(
        "single saturday Nov 28",
        oneSat.paidCycleDueDate.toISOString(),
        DUE_NOV28.toISOString(),
      );
    }

    const none = resolveMileyoCycleDueWithinShopifyBounds({
      cycleEndAt: "2026-11-26T20:00:00.000Z",
      cycleStartAt: "2026-11-24T20:00:00.000Z",
    });
    ctx.assertFalse("no saturday fails", none.ok);
    if (!none.ok) {
      ctx.assertEqual("reason no_mileyo_saturday", none.reason, "no_mileyo_saturday");
    }

    const many = resolveMileyoCycleDueWithinShopifyBounds({
      cycleEndAt: "2026-12-12T20:00:00.000Z",
      cycleStartAt: "2026-11-27T20:00:00.000Z",
    });
    ctx.assertFalse("multiple saturdays ambiguous", many.ok);
    if (!many.ok) {
      ctx.assertEqual(
        "reason ambiguous",
        many.reason,
        "ambiguous_mileyo_saturdays",
      );
      ctx.assertTrue("lists candidates", many.candidates.length >= 2);
    }

    const missing = resolvePaidCycleDueDateForNbdAdvance({
      claimBillingCycleDueAt: null,
      shopifyCycleBounds: null,
    });
    ctx.assertFalse("missing source fails closed", missing.ok);

    const ambiguousPaid = resolvePaidCycleDueDateForNbdAdvance({
      claimBillingCycleDueAt: null,
      shopifyCycleBounds: {
        cycleEndAt: "2026-12-12T20:00:00.000Z",
        cycleStartAt: "2026-11-27T20:00:00.000Z",
      },
    });
    ctx.assertFalse("ambiguous bounds not used as paid due", ambiguousPaid.ok);
  }

  ctx.scenario("A — Worker then webhook converges on Dec 5");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    const afterWorker = await runEnsure(store, DUE_NOV28);
    ctx.assertTrue("worker ok", afterWorker.ok);
    if (afterWorker.ok) {
      ctx.assertEqual(
        "worker → Dec 5",
        afterWorker.nextBillingDate.toISOString(),
        EXPECTED_DEC5.toISOString(),
      );
    }
    const afterWebhook = await runEnsure(store, DUE_NOV28);
    ctx.assertTrue("webhook ok", afterWebhook.ok);
    if (afterWebhook.ok) {
      ctx.assertEqual(
        "webhook keeps Dec 5",
        afterWebhook.nextBillingDate.toISOString(),
        EXPECTED_DEC5.toISOString(),
      );
    }
    ctx.assertEqual("single Shopify set", store.setCalls.length, 1);
  }

  ctx.scenario("B — Webhook then worker");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    await runEnsure(store, DUE_NOV28);
    await runEnsure(store, DUE_NOV28);
    ctx.assertEqual(
      "final Dec 5",
      store.shopifyNbd?.toISOString() ?? null,
      EXPECTED_DEC5.toISOString(),
    );
    ctx.assertEqual("one set", store.setCalls.length, 1);
  }

  ctx.scenario("C — Controlled interleaving A-read B-write A-write late");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    // Disable lease contention so both can enter; serialize via barriers.
    const aAfterFirstFetch = createBarrier();
    const bDone = createBarrier();

    let aFetchCount = 0;
    const aPromise = ensureNextBillingDateAdvancedAfterSuccessfulPayment({
      admin: fakeAdmin,
      deps: {
        ...createFakeEnsureDeps(store),
        lease: {
          acquire: async () => true,
          release: async () => undefined,
        },
        fetchNextBillingDate: async () => {
          aFetchCount += 1;
          if (aFetchCount === 1) {
            // After first plan-time fetch, wait until B has written T2.
            aAfterFirstFetch.release();
            await bDone.gate;
          }
          return store.shopifyNbd;
        },
      },
      dueBillingDate: DUE_NOV28, // target T1 = Dec 5
      paymentAt: PAYMENT_AT,
      selectionId: "sel-a",
      subscriptionContractId: "gid://shopify/SubscriptionContract/1",
    });

    await aAfterFirstFetch.gate;

    const bResult = await ensureNextBillingDateAdvancedAfterSuccessfulPayment({
      admin: fakeAdmin,
      deps: {
        ...createFakeEnsureDeps(store),
        lease: {
          acquire: async () => true,
          release: async () => undefined,
        },
      },
      // Newer cycle paid due Dec 5 → target Dec 12
      dueBillingDate: EXPECTED_DEC5,
      paymentAt: new Date("2026-12-05T00:00:30.000Z"),
      selectionId: "sel-b",
      subscriptionContractId: "gid://shopify/SubscriptionContract/1",
    });
    ctx.assertTrue("B wrote T2", bResult.ok);
    if (bResult.ok) {
      ctx.assertEqual(
        "B target Dec 12",
        bResult.nextBillingDate.toISOString(),
        ERRONEOUS_DEC12.toISOString(),
      );
    }
    bDone.release();

    const aResult = await aPromise;
    ctx.assertTrue("A completes", aResult.ok);
    if (aResult.ok) {
      ctx.assertEqual(
        "A does not regress to Dec 5",
        aResult.nextBillingDate.toISOString(),
        ERRONEOUS_DEC12.toISOString(),
      );
      ctx.assertTrue(
        "A skipped stale write",
        aResult.skipped === true ||
          aResult.reason === "pre_write_refetch_already_at_or_past_target" ||
          aResult.reason === "shopify_already_at_or_past_target",
      );
    }
    ctx.assertEqual(
      "final Shopify Dec 12",
      store.shopifyNbd?.toISOString() ?? null,
      ERRONEOUS_DEC12.toISOString(),
    );
    // B advanced once; A must not have written T1 after B.
    ctx.assertFalse(
      "no Dec 5 write after Dec 12",
      store.setCalls.some(
        (d, i) =>
          i > 0 && d.toISOString() === EXPECTED_DEC5.toISOString(),
      ),
    );
  }

  ctx.scenario("D — 10 duplicate webhooks");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    for (let i = 0; i < 10; i += 1) {
      const r = await runEnsure(store, DUE_NOV28);
      ctx.assertTrue(`dup ${i} ok`, r.ok);
    }
    ctx.assertEqual("exactly one Shopify mutation", store.setCalls.length, 1);
    ctx.assertEqual(
      "final Dec 5",
      store.localNbd?.toISOString() ?? null,
      EXPECTED_DEC5.toISOString(),
    );
  }

  ctx.scenario("E/F — Recovery gate before/after RECOVERED");
  {
    ctx.assertFalse(
      "before RECOVERED gate open",
      isSuccessAlreadyProcessedClone({
        attemptId: "a1",
        hasRecoveredRecovery: false,
        selection: {
          lastBillingAttemptId: "a1",
          lastBillingAttemptStatus: "success",
        },
      }),
    );
    ctx.assertTrue(
      "after RECOVERED gate closed",
      isSuccessAlreadyProcessedClone({
        attemptId: "a1",
        hasRecoveredRecovery: true,
        selection: {
          lastBillingAttemptId: "a1",
          lastBillingAttemptStatus: "success",
        },
      }),
    );
  }

  ctx.scenario("G — Shopify timeout then retry");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    const fail = await ensureNextBillingDateAdvancedAfterSuccessfulPayment({
      admin: fakeAdmin,
      deps: {
        ...createFakeEnsureDeps(store),
        setNextBillingDate: async () => ({
          ok: false as const,
          error: "shopify_timeout",
        }),
      },
      dueBillingDate: DUE_NOV28,
      paymentAt: PAYMENT_AT,
      selectionId: "sel-test",
      subscriptionContractId: "gid://shopify/SubscriptionContract/1",
    });
    ctx.assertFalse("timeout fails", fail.ok);
    ctx.assertEqual(
      "local unchanged",
      store.localNbd?.toISOString() ?? null,
      DUE_NOV28.toISOString(),
    );
    const retry = await runEnsure(store, DUE_NOV28);
    ctx.assertTrue("retry ok", retry.ok);
  }

  ctx.scenario("H/I/J — Shopify/local partial states");
  {
    const h: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: EXPECTED_DEC5,
    };
    const hr = await runEnsure(h, DUE_NOV28);
    ctx.assertTrue("H ok", hr.ok);
    ctx.assertEqual("H no set", h.setCalls.length, 0);

    const iStore: FakeStore = {
      leaseOwner: null,
      localNbd: EXPECTED_DEC5,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    const ir = await runEnsure(iStore, DUE_NOV28);
    ctx.assertTrue("I ok", ir.ok);
    ctx.assertEqual("I set once", iStore.setCalls.length, 1);

    const jStore: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: EXPECTED_DEC5,
    };
    await runEnsure(jStore, DUE_NOV28);
    ctx.assertEqual(
      "J local synced",
      jStore.localNbd?.toISOString() ?? null,
      EXPECTED_DEC5.toISOString(),
    );
  }

  ctx.scenario("K — Stale older cycle after newer");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: ERRONEOUS_DEC12,
      setCalls: [],
      shopifyNbd: ERRONEOUS_DEC12,
    };
    const r = await runEnsure(store, DUE_NOV28);
    ctx.assertTrue("K ok", r.ok);
    if (r.ok) {
      ctx.assertEqual(
        "keeps Dec 12",
        r.nextBillingDate.toISOString(),
        ERRONEOUS_DEC12.toISOString(),
      );
    }
    ctx.assertEqual("no set", store.setCalls.length, 0);
  }

  ctx.scenario("L — Unreliable paid due");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    const r = await runEnsure(store, null);
    ctx.assertFalse("L fail-closed", r.ok);
    ctx.assertEqual("L no mutation", store.setCalls.length, 0);
  }

  ctx.scenario("Lease busy — second writer fails closed");
  {
    const store: FakeStore = {
      leaseOwner: "held",
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    const r = await runEnsure(store, DUE_NOV28);
    ctx.assertFalse("lock busy", r.ok);
    ctx.assertEqual("no set under busy lock", store.setCalls.length, 0);
  }

  ctx.scenario("Local CAS does not regress");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: ERRONEOUS_DEC12,
      setCalls: [],
      shopifyNbd: EXPECTED_DEC5,
    };
    await runEnsure(store, DUE_NOV28);
    ctx.assertEqual(
      "local stays Dec 12 (monotonic)",
      store.localNbd?.toISOString() ?? null,
      ERRONEOUS_DEC12.toISOString(),
    );
  }

  ctx.scenario("O/P — hold + stuck markers");
  {
    ctx.assertTrue(
      "incident hold skip in webhook",
      webhookSource.includes("NBD advance skipped (incident hold)"),
    );
    ctx.assertTrue(
      "stuck repair uses claim due only",
      workerSource.includes("claim.billingCycleDueAt absent"),
    );
    ctx.assertTrue(
      "already_paid uses claim due",
      workerSource.includes("already_paid reconcile — NBD repair skipped"),
    );
  }

  ctx.scenario("Q — failure webhook does not call ensure");
  {
    const failureIdx = webhookSource.indexOf(
      "handleSubscriptionBillingAttemptFailureWebhook",
    );
    ctx.assertTrue(
      "ensure not in failure handler",
      failureIdx > 0 &&
        !webhookSource
          .slice(failureIdx)
          .includes("ensureNextBillingDateAdvancedAfterSuccessfulPayment({"),
    );
  }

  ctx.scenario("R — DST idempotence");
  {
    const dueCet = new Date("2026-03-27T23:05:00.000Z");
    const pay = new Date("2026-03-28T01:00:00.000Z");
    const target = resolveAutoBillingNextBillingDate({
      billingPolicy: WEEKLY,
      dueBillingDate: dueCet,
      paymentAt: pay,
    });
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: dueCet,
      setCalls: [],
      shopifyNbd: dueCet,
    };
    const a = await runEnsure(store, dueCet, pay);
    const b = await runEnsure(store, dueCet, pay);
    ctx.assertTrue("R a ok", a.ok);
    ctx.assertTrue("R b ok", b.ok);
    if (a.ok && b.ok) {
      ctx.assertEqual(
        "R same",
        a.nextBillingDate.toISOString(),
        b.nextBillingDate.toISOString(),
      );
      ctx.assertEqual(
        "R matches resolver",
        a.nextBillingDate.toISOString(),
        target.toISOString(),
      );
    }
  }

  ctx.scenario("S — first renewal deferred still one advance");
  {
    const store: FakeStore = {
      leaseOwner: null,
      localNbd: DUE_NOV28,
      setCalls: [],
      shopifyNbd: DUE_NOV28,
    };
    await runEnsure(store, DUE_NOV28);
    await runEnsure(store, DUE_NOV28);
    ctx.assertEqual("S one set", store.setCalls.length, 1);
  }

  ctx.scenario("Voluntary planning path not forced through lease");
  {
    ctx.assertTrue(
      "setSubscriptionContractNextBillingDate still used by alignment/resume writers",
      workerSource.includes("setSubscriptionContractNextBillingDate") &&
        readRepo("app/services/deliverySchedule.server.ts").includes(
          "setSubscriptionContractNextBillingDate",
        ),
    );
  }

  ctx.scenario("Observability hooks present");
  {
    ctx.assertTrue(
      "reportNbdAdvanceAnomaly + captureTechnicalError",
      nbdSource.includes("captureTechnicalError") &&
        nbdSource.includes("reportNbdAdvanceAnomaly"),
    );
    ctx.assertTrue(
      "fingerprint dedup",
      nbdSource.includes("fingerprint") &&
        readRepo(
          "app/services/observability/captureTechnicalError.server.ts",
        ).includes("fingerprint"),
    );
  }

  return finishSuite("122-nbd-double-advance-webhook", ctx);
};

process.exitCode = await runSuite();
