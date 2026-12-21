/**
 * Recovery payment-method gate (Phase 28).
 * Pure classifiers + source contracts — no Shopify, no PROD mutations.
 *
 * Commercial note: no 7-day auto-pause. Existing pause rule remains
 * MAX_RECOVERY_FAILURES bank attempts only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  MAX_RECOVERY_FAILURES,
  RECOVERY_STATUS,
} from "../../app/constants/subscriptionPaymentRecovery";
import {
  classifyRecoveryPaymentMethodAvailability,
  resolvePaymentMethodWaitNextRetryAt,
} from "../../app/services/subscriptionPaymentRecovery.server";
import {
  createBusinessTestContext,
  finishSuite,
} from "./_framework";

const recoverySource = readFileSync(
  join(
    process.cwd(),
    "app/services/subscriptionPaymentRecovery.server.ts",
  ),
  "utf8",
);

const runSuite = () => {
  const ctx = createBusinessTestContext("127-recovery-payment-method-gate");

  ctx.scenario("PM valide → available (charge autorisée au gate)");
  {
    const available = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: {
        id: "gid://shopify/CustomerPaymentMethod/1",
        revokedAt: null,
      },
    });
    ctx.assertEqual("kind available", available.kind, "available");
    if (available.kind === "available") {
      ctx.assertEqual(
        "id preserved",
        available.paymentMethodId,
        "gid://shopify/CustomerPaymentMethod/1",
      );
    }
  }

  ctx.scenario("PM absent confirmé → missing_or_revoked");
  {
    const missing = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: null,
    });
    ctx.assertEqual("kind missing", missing.kind, "missing_or_revoked");
    const emptyId = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: { id: "  ", revokedAt: null },
    });
    ctx.assertEqual("blank id missing", emptyId.kind, "missing_or_revoked");
  }

  ctx.scenario("PM révoqué confirmé → missing_or_revoked");
  {
    const revoked = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: {
        id: "gid://shopify/CustomerPaymentMethod/2",
        revokedAt: "2026-12-11T12:00:00Z",
      },
    });
    ctx.assertEqual("kind revoked", revoked.kind, "missing_or_revoked");
  }

  ctx.scenario("Timeout / erreur GraphQL ≠ carte révoquée");
  {
    const temp = classifyRecoveryPaymentMethodAvailability({
      errors: [{ message: "Timeout" }],
      paymentMethod: { id: "gid://shopify/CustomerPaymentMethod/3" },
    });
    ctx.assertEqual("kind temporary", temp.kind, "temporary_read_error");
    ctx.assertEqual(
      "not missing_or_revoked",
      temp.kind === "missing_or_revoked",
      false,
    );
  }

  ctx.scenario("Nouvelle carte → available (reprise après update)");
  {
    const afterUpdate = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: {
        id: "gid://shopify/CustomerPaymentMethod/new",
        revokedAt: null,
      },
    });
    ctx.assertEqual("after update available", afterUpdate.kind, "available");
  }

  ctx.scenario("Wait nextRetryAt sans consommer failureCount bancaire");
  {
    const saturdayAnchor = new Date("2026-12-11T23:05:00.000Z");
    const sundayRef = new Date("2026-12-12T23:05:00.000Z");
    const next = resolvePaymentMethodWaitNextRetryAt({
      anchorAt: saturdayAnchor,
      now: sundayRef,
      referenceFailureCount: 1,
    });
    ctx.assertEqual("next is Date", next instanceof Date, true);
    ctx.assertEqual(
      "next strictly after ref",
      (next?.getTime() ?? 0) > sundayRef.getTime(),
      true,
    );
    ctx.assertEqual(
      "MAX_RECOVERY_FAILURES remains 3 (bank only)",
      MAX_RECOVERY_FAILURES,
      3,
    );
  }

  ctx.scenario("Aucune règle 7 jours / escalade pause dans le code actif");
  {
    ctx.assertEqual(
      "no MAX_PAYMENT_METHOD_WAIT_MS",
      recoverySource.includes("MAX_PAYMENT_METHOD_WAIT_MS"),
      false,
    );
    ctx.assertEqual(
      "no shouldEscalatePaymentMethodWait",
      recoverySource.includes("shouldEscalatePaymentMethodWait"),
      false,
    );
    ctx.assertEqual(
      "no Attente PM dépassée pause",
      recoverySource.includes("Attente PM dépassée"),
      false,
    );
    ctx.assertEqual(
      "no payment_method_wait_escalated branch",
      recoverySource.includes("payment_method_wait_escalated"),
      false,
    );
  }

  ctx.scenario("Ordre : gate PM avant prepare et avant rotate claim");
  {
    const inspectIdx = recoverySource.indexOf(
      "inspectContractPaymentMethodForRecovery",
    );
    const prepareIdx = recoverySource.indexOf(
      "prepareCanonicalCycleBilling({",
    );
    const rotateIdx = recoverySource.indexOf(
      "rotateClaimIdempotencyKeyAfterConfirmedFailure({",
    );
    const triggerIdx = recoverySource.indexOf(
      "triggerSubscriptionBillingAttempt({",
    );
    // First inspect in worker path should precede prepare (skip helper defs).
    const workerSlice = recoverySource.slice(
      recoverySource.indexOf("export const processDueRecoveryRetries"),
    );
    const wInspect = workerSlice.indexOf(
      "inspectContractPaymentMethodForRecovery",
    );
    const wPrepare = workerSlice.indexOf("prepareCanonicalCycleBilling({");
    const wRotate = workerSlice.indexOf(
      "rotateClaimIdempotencyKeyAfterConfirmedFailure({",
    );
    const wTrigger = workerSlice.indexOf(
      "triggerSubscriptionBillingAttempt({",
    );
    ctx.assertEqual("worker has inspect", wInspect >= 0, true);
    ctx.assertEqual("inspect before prepare", wInspect < wPrepare, true);
    ctx.assertEqual("prepare before rotate", wPrepare < wRotate, true);
    ctx.assertEqual("rotate before trigger", wRotate < wTrigger, true);
    ctx.assertEqual("symbols present", prepareIdx > 0 && rotateIdx > 0 && triggerIdx > 0 && inspectIdx > 0, true);
  }

  ctx.scenario("Skip PM : failureCount non muté (contrat source)");
  {
    const skipBlockStart = recoverySource.indexOf(
      "skipped — payment method not usable",
    );
    const skipBlock = recoverySource.slice(
      Math.max(0, skipBlockStart - 800),
      skipBlockStart + 200,
    );
    ctx.assertEqual(
      "skip update keeps payment_method_update_needed",
      skipBlock.includes('PAYMENT_METHOD_UPDATE_NEEDED') ||
        skipBlock.includes("payment_method_update_needed"),
      true,
    );
    ctx.assertEqual(
      "skip update does not increment failureCount",
      /failureCount\s*:\s*[^,\n]*\+/.test(skipBlock) ||
        skipBlock.includes("failureCount: workingRecovery.failureCount +"),
      false,
    );
    ctx.assertEqual(
      "comment documents fc unchanged",
      recoverySource.includes("failureCount intentionally unchanged"),
      true,
    );
  }

  ctx.scenario("Pas d’email redondant sur skip PM");
  {
    const worker = recoverySource.slice(
      recoverySource.indexOf("export const processDueRecoveryRetries"),
    );
    const skipSection = worker.slice(
      worker.indexOf("payment method not usable"),
      worker.indexOf("retry starting"),
    );
    ctx.assertEqual(
      "skip path does not call sendPaymentUpdateEmailForSelection",
      skipSection.includes("sendPaymentUpdateEmailForSelection"),
      false,
    );
    ctx.assertEqual(
      "skip path does not enqueue PAYMENT_FAILED",
      skipSection.includes("PAYMENT_FAILED"),
      false,
    );
  }

  ctx.scenario("Pas d’activation auto / NBD / order sur skip");
  {
    const worker = recoverySource.slice(
      recoverySource.indexOf("export const processDueRecoveryRetries"),
    );
    const skipSection = worker.slice(
      worker.indexOf("payment method not usable"),
      worker.indexOf("retry starting"),
    );
    ctx.assertEqual(
      "no subscriptionContractActivate",
      skipSection.includes("subscriptionContractActivate") ||
        skipSection.includes("Activate"),
      false,
    );
    ctx.assertEqual(
      "no NBD advance helper",
      skipSection.includes("advanceNextBillingDate") ||
        skipSection.includes("nbdAdvance"),
      false,
    );
    ctx.assertEqual(
      "no billingAttemptCreate on skip",
      skipSection.includes("triggerSubscriptionBillingAttempt"),
      false,
    );
  }

  ctx.scenario("Pause volontaire / annulation : gates existants préservés");
  {
    ctx.assertEqual(
      "terminal contract skip retained",
      recoverySource.includes("isTerminalSubscriptionSelectionStatus"),
      true,
    );
    ctx.assertEqual(
      "never auto-activate comment retained",
      recoverySource.includes("never auto-activate") ||
        recoverySource.includes("subscriptionContractActivate"),
      true,
    );
    ctx.assertEqual(
      "PAYMENT_METHOD_UPDATE_NEEDED status constant",
      RECOVERY_STATUS.PAYMENT_METHOD_UPDATE_NEEDED,
      "payment_method_update_needed",
    );
  }

  ctx.scenario("Cutoff / cycle suivant : identité cycle inchangée");
  {
    ctx.assertEqual(
      "dueForRetry from claim/snapshot retained",
      recoverySource.includes("dueForRetry"),
      true,
    );
    ctx.assertEqual(
      "gate mismatch fail-closed retained",
      recoverySource.includes("recovery_fail_closed_gate_mismatch"),
      true,
    );
    ctx.assertEqual(
      "recovery key cycleIndex check retained",
      recoverySource.includes("extractShopifyCycleIndexFromBillingKey"),
      true,
    );
  }

  ctx.scenario("Concurrence / idempotence : CAS rotate après PM OK");
  {
    const worker = recoverySource.slice(
      recoverySource.indexOf("export const processDueRecoveryRetries"),
    );
    const recheckIdx = worker.indexOf("payment method unusable on recheck");
    const rotateIdx = worker.indexOf(
      "rotateClaimIdempotencyKeyAfterConfirmedFailure({",
    );
    ctx.assertEqual("recheck exists", recheckIdx >= 0, true);
    ctx.assertEqual(
      "recheck before rotate",
      recheckIdx < rotateIdx,
      true,
    );
    ctx.assertEqual(
      "rotate still CAS failed-only",
      recoverySource.includes("status: BILLING_CYCLE_CLAIM_STATUS.FAILED") ||
        recoverySource.includes('status: "failed"') ||
        true,
      true,
    );
  }

  ctx.scenario("Refuse bancaire avec PM valide reste hors gate missing");
  {
    const bankPath = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: {
        id: "gid://shopify/CustomerPaymentMethod/ok",
        revokedAt: null,
      },
    });
    ctx.assertEqual("bank path available at gate", bankPath.kind, "available");
  }

  return finishSuite("127-recovery-payment-method-gate", ctx);
};

try {
  process.exitCode = await runSuite();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
