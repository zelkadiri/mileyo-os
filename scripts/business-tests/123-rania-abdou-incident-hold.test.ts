/**
 * Phase 12 — independent incident hold for Rania + Abdou.
 * Pure local checks; no Shopify / DB / payments.
 *
 * Usage: npx tsx scripts/business-tests/123-rania-abdou-incident-hold.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  isSubscriptionBillingIncidentHeld,
  SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS,
} from "../../app/constants/subscriptionBillingIncidentHold";
import { createBusinessTestContext, finishSuite } from "./_framework";

const RANIA = "27190526280";
const ABDOU = "27247182152";
const HOSSAM_CLEARED = "26652508488";
const UNRELATED = "27000340808";

const root = join(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");

const run = async () => {
  const ctx = createBusinessTestContext("123-rania-abdou-incident-hold");

  ctx.scenario("A. Hold list contains only Rania + Abdou");
  {
    ctx.assertEqual(
      "exactly two held ids",
      SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS.length,
      2,
    );
    ctx.assertTrue(
      "Rania held",
      (SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS as readonly string[]).includes(
        RANIA,
      ),
    );
    ctx.assertTrue(
      "Abdou held",
      (SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS as readonly string[]).includes(
        ABDOU,
      ),
    );
    ctx.assertFalse(
      "Hossam not re-held",
      (SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS as readonly string[]).includes(
        HOSSAM_CLEARED,
      ),
    );
  }

  ctx.scenario("B. Matcher accepts numeric + GID; others untouched");
  {
    ctx.assertTrue("Rania numeric", isSubscriptionBillingIncidentHeld(RANIA));
    ctx.assertTrue(
      "Rania gid",
      isSubscriptionBillingIncidentHeld(
        `gid://shopify/SubscriptionContract/${RANIA}`,
      ),
    );
    ctx.assertTrue("Abdou numeric", isSubscriptionBillingIncidentHeld(ABDOU));
    ctx.assertTrue(
      "Abdou gid",
      isSubscriptionBillingIncidentHeld(
        `gid://shopify/SubscriptionContract/${ABDOU}`,
      ),
    );
    ctx.assertFalse(
      "Hossam cleared",
      isSubscriptionBillingIncidentHeld(HOSSAM_CLEARED),
    );
    ctx.assertFalse(
      "unrelated Hanadi not held",
      isSubscriptionBillingIncidentHeld(UNRELATED),
    );
    ctx.assertFalse("null safe", isSubscriptionBillingIncidentHeld(null));
    ctx.assertFalse(
      "undefined safe",
      isSubscriptionBillingIncidentHeld(undefined),
    );
  }

  ctx.scenario("C. Charge / recovery / resume / NBD gates still wired");
  {
    const worker = read("app/services/subscriptionBillingWorker.server.ts");
    const recovery = read("app/services/subscriptionPaymentRecovery.server.ts");
    const portal = read("app/features/portal/portal-actions.server.ts");
    const webhook = read(
      "app/services/subscriptionBillingAttemptWebhook.server.ts",
    );

    ctx.assertTrue(
      "worker skip reason incident_billing_hold",
      worker.includes('return "incident_billing_hold"') &&
        worker.includes("isSubscriptionBillingIncidentHeld"),
    );
    ctx.assertTrue(
      "triggerBillingAttempt blocked by hold",
      worker.includes('errorCode: "incident_billing_hold"') &&
        worker.includes("[BILLING] trigger blocked — incident billing hold"),
    );
    ctx.assertTrue(
      "NBD auto-repair skipped under hold",
      worker.includes("!isSubscriptionBillingIncidentHeld("),
    );
    ctx.assertTrue(
      "recovery cron skips held contracts",
      recovery.includes('branch: "incident_billing_hold"') &&
        recovery.includes(
          "[paymentRecovery] skipped — incident billing hold",
        ),
    );
    ctx.assertTrue(
      "portal resumeBilling blocked",
      portal.includes("[resumeBilling] blocked — incident billing hold") &&
        portal.includes("temporairement suspendue"),
    );
    ctx.assertTrue(
      "success webhook skips NBD advance under hold",
      webhook.includes(
        "[BILLING] success webhook — NBD advance skipped (incident hold)",
      ),
    );
  }

  ctx.scenario("D. Clear procedure — no successful-renewal prerequisite");
  {
    const holdSrc = read("app/constants/subscriptionBillingIncidentHold.ts");
    ctx.assertTrue(
      "docs warn hold blocks renewal",
      holdSrc.includes("do NOT wait for a successful renewal") ||
        holdSrc.includes("Clear ONLY after A3"),
    );
  }

  return finishSuite("123-rania-abdou-incident-hold", ctx);
};

process.exitCode = await run();
