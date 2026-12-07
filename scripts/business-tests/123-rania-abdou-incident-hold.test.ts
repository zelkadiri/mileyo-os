/**
 * Phase 17 — hold clear for Rania + Abdou after regularization.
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

  ctx.scenario("A. Hold list empty after Phase 17 clear");
  {
    ctx.assertEqual(
      "no held ids",
      SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS.length,
      0,
    );
    ctx.assertFalse("Rania cleared", isSubscriptionBillingIncidentHeld(RANIA));
    ctx.assertFalse(
      "Rania gid cleared",
      isSubscriptionBillingIncidentHeld(
        `gid://shopify/SubscriptionContract/${RANIA}`,
      ),
    );
    ctx.assertFalse("Abdou cleared", isSubscriptionBillingIncidentHeld(ABDOU));
    ctx.assertFalse(
      "Abdou gid cleared",
      isSubscriptionBillingIncidentHeld(
        `gid://shopify/SubscriptionContract/${ABDOU}`,
      ),
    );
    ctx.assertFalse(
      "Hossam still cleared",
      isSubscriptionBillingIncidentHeld(HOSSAM_CLEARED),
    );
    ctx.assertFalse(
      "unrelated not held",
      isSubscriptionBillingIncidentHeld(UNRELATED),
    );
    ctx.assertFalse("null safe", isSubscriptionBillingIncidentHeld(null));
    ctx.assertFalse(
      "undefined safe",
      isSubscriptionBillingIncidentHeld(undefined),
    );
  }

  ctx.scenario("B. Source documents clearance of both ids");
  {
    const hold = read("app/constants/subscriptionBillingIncidentHold.ts");
    ctx.assertTrue("mentions Rania historically", hold.includes(RANIA));
    ctx.assertTrue("mentions Abdou historically", hold.includes(ABDOU));
    ctx.assertTrue(
      "empty const array",
      /SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS\s*=\s*\[\s*\]\s*as const/.test(
        hold,
      ),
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
      worker.includes("incident_billing_hold"),
    );
    ctx.assertTrue(
      "triggerBillingAttempt blocked by hold",
      worker.includes("isSubscriptionBillingIncidentHeld"),
    );
    ctx.assertTrue(
      "NBD auto-repair skipped under hold",
      worker.includes("!isSubscriptionBillingIncidentHeld("),
    );
    ctx.assertTrue(
      "recovery cron skips held contracts",
      recovery.includes("isSubscriptionBillingIncidentHeld"),
    );
    ctx.assertTrue(
      "portal resumeBilling blocked",
      portal.includes("isSubscriptionBillingIncidentHeld"),
    );
    ctx.assertTrue(
      "success webhook skips NBD advance under hold",
      webhook.includes("isSubscriptionBillingIncidentHeld"),
    );
  }

  return finishSuite("123-rania-abdou-incident-hold", ctx);
};

process.exitCode = await run();
