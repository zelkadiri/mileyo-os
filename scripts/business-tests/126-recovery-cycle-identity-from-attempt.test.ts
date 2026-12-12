/**
 * Recovery historical cycle identity (Phase 21).
 * Pure classifiers — no Shopify, no PROD mutations.
 *
 * Covers Nassur-class defect: failure/success must key recovery on the
 * attempted cycle (billingAttemptId / claim), never mutable nextBillingDate.
 */
import {
  identifyShopifyCycleByBillingAttemptId,
  resolveHistoricalAttemptedCycle,
  type ShopifyBillingCycleSnapshot,
} from "../../app/services/shopifySubscriptionBillingCycle.server";
import {
  buildBillingCycleKeyFromShopifyCycle,
  extractShopifyCycleIndexFromBillingKey,
} from "../../app/utils/subscriptionBillingCycleKeys";
import {
  createBusinessTestContext,
  finishSuite,
} from "./_framework";

const mkAttempt = ({
  errorMessage = null as string | null,
  id,
  orderId = null as string | null,
}: {
  errorMessage?: string | null;
  id: string;
  orderId?: string | null;
}) => ({
  completedAt: "2026-12-05T01:00:40Z",
  createdAt: "2026-12-05T01:00:30Z",
  errorMessage,
  id,
  idempotencyKey: `key_${id}`,
  orderId,
  orderName: orderId ? "#1" : null,
});

const mkCycle = ({
  attempts,
  cycleIndex,
  expected,
  status = "UNBILLED",
}: {
  attempts: ShopifyBillingCycleSnapshot["attempts"];
  cycleIndex: number;
  expected: string;
  status?: string;
}): ShopifyBillingCycleSnapshot => ({
  attempts,
  billingAttemptExpectedDate: expected,
  cycleEndAt: expected,
  cycleIndex,
  cycleStartAt: new Date(
    new Date(expected).getTime() - 7 * 24 * 60 * 60 * 1000,
  ).toISOString(),
  edited: false,
  skipped: false,
  status,
  successfulAttempts: attempts.filter((attempt) => Boolean(attempt.orderId)),
});

const runSuite = () => {
  const ctx = createBusinessTestContext(
    "126-recovery-cycle-identity-from-attempt",
  );

  const c6Fail = mkAttempt({
    errorMessage: "Your card has insufficient funds.",
    id: "gid://shopify/SubscriptionBillingAttempt/att_c6_fail",
  });
  const c6Success = mkAttempt({
    id: "gid://shopify/SubscriptionBillingAttempt/att_c6_ok",
    orderId: "gid://shopify/Order/1",
  });
  const c7Fail = mkAttempt({
    errorMessage: "Your card has insufficient funds.",
    id: "gid://shopify/SubscriptionBillingAttempt/att_c7_fail",
  });

  const cyclesNbdMovedToC7: ShopifyBillingCycleSnapshot[] = [
    mkCycle({
      attempts: [c6Fail, c6Success],
      cycleIndex: 6,
      expected: "2026-12-05T00:00:00.000Z",
      status: "BILLED",
    }),
    mkCycle({
      attempts: [],
      cycleIndex: 7,
      expected: "2026-12-12T00:00:00.000Z",
      status: "UNBILLED",
    }),
  ];

  const liveNbdC7 = new Date("2026-12-11T23:05:00.000Z");
  void liveNbdC7; // documented: must never be used as identity input

  ctx.scenario("Échec c6 avec NBD déjà en c7 → identité c6");
  ctx.given("attempt c6_fail présent; NBD métier pointe c7");
  const failIdentity = resolveHistoricalAttemptedCycle({
    billingAttemptId: c6Fail.id,
    cycles: cyclesNbdMovedToC7,
  });
  ctx.when("on résout le cycle historique sans NBD");
  ctx.assertEqual("action resolved", failIdentity.action, "resolved");
  if (failIdentity.action === "resolved") {
    ctx.assertEqual("cycleIndex=6", failIdentity.shopifyCycleIndex, 6);
    ctx.assertEqual(
      "source=billing_attempt_id",
      failIdentity.source,
      "billing_attempt_id",
    );
  }
  const failKey = buildBillingCycleKeyFromShopifyCycle("sel_nassur", 6);
  ctx.assertEqual(
    "recovery key would be c6 not c7",
    extractShopifyCycleIndexFromBillingKey(failKey),
    6,
  );
  ctx.assertEqual(
    "NOT c7",
    extractShopifyCycleIndexFromBillingKey(failKey) === 7,
    false,
  );

  ctx.scenario("Succès c6 avec NBD c7 → identité c6 (pas fermeture c7)");
  ctx.given("attempt c6_ok avec order; NBD c7");
  const successIdentity = resolveHistoricalAttemptedCycle({
    billingAttemptId: c6Success.id,
    claimBillingCycleKey: "mileyo_cycle_sel_nassur_c6",
    claimCycleIndex: 6,
    cycles: cyclesNbdMovedToC7,
  });
  ctx.when("on résout le cycle payé");
  ctx.assertEqual("action resolved", successIdentity.action, "resolved");
  if (successIdentity.action === "resolved") {
    ctx.assertEqual("cycleIndex=6", successIdentity.shopifyCycleIndex, 6);
  }

  ctx.scenario("Recovery c7 déjà existant — succès c6 ne doit pas matcher c7");
  ctx.given("claim/recovery c7 distincte de attempt c6");
  const mismatch = resolveHistoricalAttemptedCycle({
    billingAttemptId: c6Success.id,
    claimBillingCycleKey: "mileyo_cycle_sel_nassur_c7",
    claimCycleIndex: 7,
    cycles: cyclesNbdMovedToC7,
  });
  ctx.when("attempt c6 vs claim c7");
  ctx.assertEqual("fail_closed on ambiguity", mismatch.action, "fail_closed");

  ctx.scenario("Genuine échec c7 ultérieur reste c7");
  const cyclesWithC7Fail: ShopifyBillingCycleSnapshot[] = [
    mkCycle({
      attempts: [c6Success],
      cycleIndex: 6,
      expected: "2026-12-05T00:00:00.000Z",
      status: "BILLED",
    }),
    mkCycle({
      attempts: [c7Fail],
      cycleIndex: 7,
      expected: "2026-12-12T00:00:00.000Z",
      status: "UNBILLED",
    }),
  ];
  const c7Identity = resolveHistoricalAttemptedCycle({
    billingAttemptId: c7Fail.id,
    cycles: cyclesWithC7Fail,
  });
  ctx.assertEqual("action resolved", c7Identity.action, "resolved");
  if (c7Identity.action === "resolved") {
    ctx.assertEqual("cycleIndex=7", c7Identity.shopifyCycleIndex, 7);
  }

  ctx.scenario("Absence de modification d’un autre cycle (identify)");
  const foundC6 = identifyShopifyCycleByBillingAttemptId({
    billingAttemptId: c6Fail.id,
    cycles: cyclesNbdMovedToC7,
  });
  const foundC7Empty = identifyShopifyCycleByBillingAttemptId({
    billingAttemptId: "gid://shopify/SubscriptionBillingAttempt/missing",
    cycles: cyclesNbdMovedToC7,
  });
  ctx.assertEqual("c6 found", foundC6.action, "found");
  if (foundC6.action === "found") {
    ctx.assertEqual("index 6", foundC6.shopifyCycleIndex, 6);
  }
  ctx.assertEqual("missing → not_found", foundC7Empty.action, "not_found");

  ctx.scenario("Webhook dupliqué / hors ordre — même attempt → même cycle");
  const first = identifyShopifyCycleByBillingAttemptId({
    billingAttemptId: c6Fail.id,
    cycles: cyclesNbdMovedToC7,
  });
  const second = identifyShopifyCycleByBillingAttemptId({
    billingAttemptId: c6Fail.id,
    cycles: cyclesNbdMovedToC7,
  });
  ctx.assertEqual("dup action", first.action, second.action);
  if (first.action === "found" && second.action === "found") {
    ctx.assertEqual(
      "dup same index",
      first.shopifyCycleIndex,
      second.shopifyCycleIndex,
    );
  }

  ctx.scenario("Ambiguïté multi-cycle → fail closed");
  const ambiguousCycles: ShopifyBillingCycleSnapshot[] = [
    mkCycle({
      attempts: [c6Fail],
      cycleIndex: 6,
      expected: "2026-12-05T00:00:00.000Z",
    }),
    mkCycle({
      attempts: [c6Fail],
      cycleIndex: 7,
      expected: "2026-12-12T00:00:00.000Z",
    }),
  ];
  const amb = identifyShopifyCycleByBillingAttemptId({
    billingAttemptId: c6Fail.id,
    cycles: ambiguousCycles,
  });
  ctx.assertEqual("ambiguous", amb.action, "ambiguous");
  const ambResolved = resolveHistoricalAttemptedCycle({
    billingAttemptId: c6Fail.id,
    cycles: ambiguousCycles,
  });
  ctx.assertEqual("fail_closed", ambResolved.action, "fail_closed");

  ctx.scenario("Sans attemptId ni claim → fail closed (pas de NBD)");
  const noSignal = resolveHistoricalAttemptedCycle({
    billingAttemptId: null,
    cycles: cyclesNbdMovedToC7,
  });
  ctx.assertEqual("fail_closed", noSignal.action, "fail_closed");

  ctx.scenario("Secours claim cycle key quand attempt hors fenêtre fetch");
  const claimFallback = resolveHistoricalAttemptedCycle({
    billingAttemptId: "gid://shopify/SubscriptionBillingAttempt/old",
    claimBillingCycleDueAt: new Date("2026-12-04T23:05:00.000Z"),
    claimBillingCycleKey: "mileyo_cycle_sel_x_c6",
    claimCycleIndex: 6,
    cycles: cyclesNbdMovedToC7,
  });
  ctx.assertEqual("resolved via claim", claimFallback.action, "resolved");
  if (claimFallback.action === "resolved") {
    ctx.assertEqual("c6", claimFallback.shopifyCycleIndex, 6);
    ctx.assertEqual(
      "source claim_billing_attempt_id",
      claimFallback.source,
      "claim_billing_attempt_id",
    );
  }

  return finishSuite("126-recovery-cycle-identity-from-attempt", ctx);
};

process.exitCode = runSuite();
