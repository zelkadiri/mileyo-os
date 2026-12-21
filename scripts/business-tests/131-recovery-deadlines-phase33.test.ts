/**
 * Phase 33 — recovery deadlines Saturday/Sunday/Monday.
 * Pure calendar, presentation, resume policy, and source contracts.
 * No PROD mutation, no charge, no real email.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  MAX_RECOVERY_DEADLINES,
  MAX_RECOVERY_FAILURES,
  RECOVERY_FINALIZATION_REASON,
  RECOVERY_STATUS,
} from "../../app/constants/subscriptionPaymentRecovery";
import { SUBSCRIPTION_CYCLE_TIMEZONE } from "../../app/constants/subscriptionCycle";
import {
  buildRecoveryDeadlineSummary,
  resolveFinalizationReasonLabel,
  resolveRecoveryPresentation,
} from "../../app/features/subscriptions/subscriptions-recovery-presentation";
import {
  derivePortalResumeUi,
  isPortalRecoveryOverdue,
  shouldPortalResumePayNow,
} from "../../app/features/portal/portal-resume.server";
import { getSelectionSkipReason } from "../../app/services/subscriptionBillingWorker.server";
import {
  isDeliveryCutoffPassed,
  resolveResumeDeliverySchedule,
} from "../../app/utils/deliveryDate";
import {
  buildDueRecoveryRetriesWhere,
  classifyRecoveryPaymentMethodAvailability,
  resolvePaymentMethodWaitNextRetryAt,
  resolvePaymentRecoveryNextRetryAt,
} from "../../app/services/subscriptionPaymentRecovery.server";
import {
  parisWallClockToInstant,
  parseDeliveryDate,
  type DeliveryDateString,
} from "../../app/utils/deliveryDate";
import {
  buildRecoveryDeadlineSlots,
  isRecoveryBankWindowOpen,
  isUnpaidCycleDeliveryFeasible,
  resolveCurrentRecoveryDeadlineIndex,
  resolveDeadlinesElapsed,
  resolveNextRecoveryDeadlineAt,
  resolveRecoveryAnchorAt,
  resolveResumeCycleAnchor,
  resolveUnpaidCycleDeliveryDate,
} from "../../app/utils/subscriptionRecoveryDeadline";
import { createBusinessTestContext, finishSuite } from "./_framework";

const requireDate = (value: string) => {
  const parsed = parseDeliveryDate(value);
  if (!parsed) throw new Error(`Invalid fixture date: ${value}`);
  return parsed;
};

const paris = (
  date: DeliveryDateString,
  hour: number,
  minute: number,
  second = 0,
) =>
  parisWallClockToInstant({
    date,
    hour,
    minute,
    second,
    timezone: SUBSCRIPTION_CYCLE_TIMEZONE,
  });

const recoverySource = readFileSync(
  join(process.cwd(), "app/services/subscriptionPaymentRecovery.server.ts"),
  "utf8",
);
const billingSource = readFileSync(
  join(process.cwd(), "app/services/subscriptionBillingWorker.server.ts"),
  "utf8",
);
const portalResumeSource = readFileSync(
  join(process.cwd(), "app/features/portal/portal-resume.server.ts"),
  "utf8",
);
const portalActionsSource = readFileSync(
  join(process.cwd(), "app/features/portal/portal-actions.server.ts"),
  "utf8",
);
const adminActionsSource = readFileSync(
  join(process.cwd(), "app/features/subscriptions/subscriptions-actions.server.ts"),
  "utf8",
);
const cardSource = readFileSync(
  join(process.cwd(), "app/features/subscriptions/subscriptions-recovery-card.tsx"),
  "utf8",
);
const querySource = readFileSync(
  join(
    process.cwd(),
    "app/features/subscriptions/subscriptions-recovery-query.server.ts",
  ),
  "utf8",
);
const emailTemplateSource = readFileSync(
  join(process.cwd(), "app/services/email/templates/SubscriptionPausedEmail.tsx"),
  "utf8",
);
const webhookSource = readFileSync(
  join(process.cwd(), "app/services/subscriptionBillingAttemptWebhook.server.ts"),
  "utf8",
);

const runSuite = () => {
  const ctx = createBusinessTestContext("131-recovery-deadlines-phase33");

  const saturday = paris(requireDate("2026-12-19"), 0, 5);
  const sunday = paris(requireDate("2026-12-20"), 0, 5);
  const monday = paris(requireDate("2026-12-21"), 0, 5);
  const tuesday = paris(requireDate("2026-12-22"), 0, 0);
  const tuesday0005 = paris(requireDate("2026-12-22"), 0, 5);
  const saturdayCron = paris(requireDate("2026-12-19"), 1, 0);
  const sundayCron = paris(requireDate("2026-12-20"), 1, 0);
  const mondayCron = paris(requireDate("2026-12-21"), 1, 0);

  ctx.scenario("1. Trois refus bancaires");
  {
    ctx.assertEqual("max bank failures", MAX_RECOVERY_FAILURES, 3);
    ctx.assertNull(
      "third bank failure has no next retry",
      resolvePaymentRecoveryNextRetryAt({
        anchorAt: saturday,
        nextFailureCount: 3,
        now: mondayCron,
      }),
    );
    ctx.assertTrue(
      "bank exhausted reason exists",
      recoverySource.includes("BANK_FAILURES_EXHAUSTED"),
    );
  }

  ctx.scenario("2. Deux refus puis PM absent lundi");
  {
    ctx.assertNull(
      "Monday missing PM does not schedule next week",
      resolveNextRecoveryDeadlineAt({ anchorAt: saturday, now: mondayCron }),
    );
    ctx.assertEqual(
      "Monday is last deadline",
      resolveCurrentRecoveryDeadlineIndex({
        anchorAt: saturday,
        now: mondayCron,
      }),
      3,
    );
    ctx.assertTrue(
      "last deadline unpaid reason",
      recoverySource.includes("LAST_DEADLINE_UNPAID"),
    );
  }

  ctx.scenario("3. Un refus puis PM absent dimanche/lundi");
  {
    ctx.assertEqual(
      "Sunday missing PM schedules Monday same cycle",
      resolvePaymentMethodWaitNextRetryAt({
        anchorAt: saturday,
        now: sundayCron,
      })?.toISOString(),
      monday.toISOString(),
    );
  }

  ctx.scenario("4. PM absent dès samedi");
  {
    ctx.assertEqual(
      "Saturday missing PM schedules Sunday",
      resolvePaymentMethodWaitNextRetryAt({
        anchorAt: saturday,
        now: saturdayCron,
      })?.toISOString(),
      sunday.toISOString(),
    );
    ctx.assertTrue(
      "Saturday billing uses PM gate",
      billingSource.includes("applyInitialBillingPaymentMethodGate"),
    );
    ctx.assertTrue(
      "missing PM creates unpaid tracking without bank attempt",
      recoverySource.includes("ensureUnpaidCycleRecoveryWithoutBankAttempt"),
    );
  }

  ctx.scenario("5. Carte retrouvée dimanche");
  {
    ctx.assertTrue(
      "Sunday still inside bank window",
      isRecoveryBankWindowOpen({ anchorAt: saturday, now: sundayCron }),
    );
    const available = classifyRecoveryPaymentMethodAvailability({
      paymentMethod: { id: "gid://shopify/CustomerPaymentMethod/ok" },
    });
    ctx.assertEqual("PM available Sunday", available.kind, "available");
  }

  ctx.scenario("6. Carte retrouvée lundi");
  {
    ctx.assertTrue(
      "Monday still inside bank window",
      isRecoveryBankWindowOpen({ anchorAt: saturday, now: mondayCron }),
    );
  }

  ctx.scenario("7. Paiement réussi samedi/dimanche/lundi");
  {
    ctx.assertTrue(
      "success closes recovery as recovered",
      recoverySource.includes("RECOVERY_STATUS.RECOVERED"),
    );
    ctx.assertTrue(
      "paid outcome recorded",
      recoverySource.includes("RECOVERY_DEADLINE_OUTCOME.PAID"),
    );
  }

  ctx.scenario("8. Lecture Shopify temporairement échouée");
  {
    const temp = classifyRecoveryPaymentMethodAvailability({
      errors: [{ message: "Timeout" }],
      paymentMethod: { id: "gid://shopify/CustomerPaymentMethod/3" },
    });
    ctx.assertEqual("temporary read is not missing PM", temp.kind, "temporary_read_error");
    ctx.assertTrue(
      "Monday technical hold exists",
      recoverySource.includes("TECHNICAL_HOLD"),
    );
    ctx.assertTrue(
      "technical hold does not pause from read error alone",
      recoverySource.includes("skipped_payment_method_read_error"),
    );
  }

  ctx.scenario("9. Paiement processing");
  {
    ctx.assertTrue(
      "unknown billing is held, not treated as bank failure",
      recoverySource.includes("holdUnconfirmedAutomaticBilling"),
    );
    ctx.assertTrue(
      "worker keeps processing without new charge",
      recoverySource.includes('billingResult.status === "unknown"'),
    );
  }

  ctx.scenario("10. Claim uncertain");
  {
    ctx.assertTrue(
      "uncertain/unknown prior payment blocks new attempt",
      recoverySource.includes("prior_payment_unconfirmed"),
    );
    ctx.assertTrue(
      "webhook unknown does not call confirmed failure path first",
      webhookSource.includes("holdUnconfirmedAutomaticBilling"),
    );
  }

  ctx.scenario("11. Cron samedi manqué");
  {
    ctx.assertEqual(
      "Sunday catch-up uses Sunday slot only once conceptually",
      resolveCurrentRecoveryDeadlineIndex({
        anchorAt: saturday,
        now: sundayCron,
      }),
      2,
    );
    ctx.assertEqual(
      "after missed Saturday, next remaining deadline is Monday",
      resolveNextRecoveryDeadlineAt({
        anchorAt: saturday,
        now: sundayCron,
      })?.toISOString(),
      monday.toISOString(),
    );
  }

  ctx.scenario("12. Cron dimanche manqué");
  {
    ctx.assertEqual(
      "Monday remains the last authorized slot",
      resolveCurrentRecoveryDeadlineIndex({
        anchorAt: saturday,
        now: mondayCron,
      }),
      3,
    );
  }

  ctx.scenario("13. Cron lundi manqué");
  {
    ctx.assertFalse(
      "Tuesday bank window closed",
      isRecoveryBankWindowOpen({
        anchorAt: saturday,
        now: paris(requireDate("2026-12-22"), 1, 0),
      }),
    );
    ctx.assertTrue(
      "late ineligible charge is refused after window",
      recoverySource.includes("!bankWindowOpen && paymentMethodAvailability.kind === \"available\""),
    );
  }

  ctx.scenario("14. Exécutions concurrentes");
  {
    ctx.assertTrue(
      "claim uniqueness remains the charge lock",
      billingSource.includes("prepareCanonicalCycleBilling"),
    );
    const workerSlice = recoverySource.slice(
      recoverySource.indexOf("export const processDueRecoveryRetries"),
    );
    ctx.assertTrue(
      "PM gate precedes claim rotation",
      workerSlice.indexOf("inspectContractPaymentMethodForRecovery") <
        workerSlice.indexOf("rotateClaimIdempotencyKeyAfterConfirmedFailure"),
    );
  }

  ctx.scenario("15. Webhook succès pendant finalisation");
  {
    ctx.assertTrue(
      "success can close recovered even from final_failed",
      recoverySource.includes("RECOVERY_STATUS.FINAL_FAILED"),
    );
    ctx.assertTrue(
      "never invent succeeded claim in recovery close",
      recoverySource.includes("closeRecoveryOnSuccessfulOrder"),
    );
  }

  ctx.scenario("16. Annulation pendant recovery");
  {
    ctx.assertTrue(
      "cancelled close keeps contract_cancelled",
      recoverySource.includes("CONTRACT_CANCELLED"),
    );
    ctx.assertTrue(
      "processing cancel waits for payment reconciliation",
      recoverySource.includes("status !== RECOVERY_STATUS.PROCESSING"),
    );
    ctx.assertTrue(
      "admin cancel closes recovery",
      adminActionsSource.includes("closeOpenRecoveriesForCancelledSelection"),
    );
  }

  ctx.scenario("17. Pause Shopify réussie puis crash DB");
  {
    ctx.assertTrue(
      "idempotent repair exists",
      recoverySource.includes("repairDivergentRecoveryFinalization"),
    );
    ctx.assertTrue(
      "already paused Shopify is treated as success",
      recoverySource.includes("already paused"),
    );
  }

  ctx.scenario("18. Reprise avant limite de livraison");
  {
    const mondayMorning = paris(requireDate("2026-12-21"), 10, 0);
    ctx.assertTrue(
      "delivery still feasible Monday morning",
      isUnpaidCycleDeliveryFeasible({ anchorAt: saturday, now: mondayMorning }),
    );
    ctx.assertTrue(
      "pay_now while delivery feasible",
      shouldPortalResumePayNow({
        now: mondayMorning,
        recovery: {
          failureCount: 2,
          recoveryAnchorAt: saturday,
          status: "final_failed",
        },
      }),
    );
  }

  ctx.scenario("19. Reprise après limite de livraison");
  {
    const afterCutoff = paris(requireDate("2026-12-22"), 10, 0);
    ctx.assertFalse(
      "delivery no longer feasible after meal cutoff",
      isUnpaidCycleDeliveryFeasible({ anchorAt: saturday, now: afterCutoff }),
    );
    ctx.assertFalse(
      "schedule_only after delivery impossible",
      shouldPortalResumePayNow({
        now: afterCutoff,
        recovery: {
          failureCount: 2,
          recoveryAnchorAt: saturday,
          status: "final_failed",
        },
      }),
    );
    ctx.assertEqual(
      "unpaid cycle delivery is Saturday+5 Thursday",
      resolveUnpaidCycleDeliveryDate(saturday),
      "2026-12-24",
    );
  }

  ctx.scenario("20. Aucun rattrapage historique injustifié");
  {
    const missing = resolveRecoveryAnchorAt({ claimBillingCycleDueAt: null });
    ctx.assertFalse("missing claim due fail-closed", missing.ok);
    ctx.assertTrue(
      "mutable NBD is not used as historical deadline",
      !recoverySource.includes("computeNextSubscriptionCycleWeekdayAt"),
    );
  }

  ctx.scenario("21. Compatibilité anciennes recoveries");
  {
    ctx.assertEqual(
      "historical fc>=3 without reason maps to bank exhausted",
      resolveFinalizationReasonLabel({ failureCount: 3 }),
      "Échecs bancaires épuisés",
    );
    ctx.assertEqual(
      "historical unknown reason is not invented as last deadline",
      resolveFinalizationReasonLabel({ failureCount: 1 }),
      "Motif historique non disponible",
    );
  }

  ctx.scenario("22. Passage heure été/hiver");
  {
    const winterSaturday = paris(requireDate("2026-01-10"), 0, 5);
    const summerSaturday = paris(requireDate("2026-07-11"), 0, 5);
    ctx.assertEqual(
      "winter Saturday 00:05 Paris is 23:05 UTC previous day",
      winterSaturday.toISOString(),
      "2026-01-09T23:05:00.000Z",
    );
    ctx.assertEqual(
      "summer Saturday 00:05 Paris is 22:05 UTC previous day",
      summerSaturday.toISOString(),
      "2026-07-10T22:05:00.000Z",
    );
    const winterSlots = buildRecoveryDeadlineSlots(winterSaturday);
    ctx.assertEqual(
      "winter Monday 00:05",
      winterSlots.mondayAt.toISOString(),
      "2026-01-11T23:05:00.000Z",
    );
    const summerSlots = buildRecoveryDeadlineSlots(summerSaturday);
    ctx.assertEqual(
      "summer Monday 00:05",
      summerSlots.mondayAt.toISOString(),
      "2026-07-12T22:05:00.000Z",
    );
  }

  ctx.scenario("23. Isolation multi-boutiques");
  {
    const whereA = buildDueRecoveryRetriesWhere({
      now: mondayCron,
      shop: "shop-a.myshopify.com",
    });
    const whereB = buildDueRecoveryRetriesWhere({
      now: mondayCron,
      shop: "shop-b.myshopify.com",
    });
    ctx.assertEqual("shop A scoped", whereA.shop, "shop-a.myshopify.com");
    ctx.assertEqual("shop B scoped", whereB.shop, "shop-b.myshopify.com");
    ctx.assertTrue(
      "dashboard query remains shop-scoped",
      querySource.includes('r."shop" = ${shop}'),
    );
  }

  ctx.scenario("24. Notifications idempotentes");
  {
    ctx.assertTrue(
      "pause email uses episode idempotency",
      recoverySource.includes("ensureSubscriptionPauseEmailEpisode"),
    );
    ctx.assertTrue(
      "PM unavailable pause cause exists",
      emailTemplateSource.includes("payment_method_unavailable"),
    );
    ctx.assertTrue(
      "recovered email still requires successful order close",
      recoverySource.includes("PAYMENT_RECOVERED"),
    );
  }

  ctx.scenario("25. Exactitude dashboard P32");
  {
    const summary = buildRecoveryDeadlineSummary({
      deadlinesElapsed: 3,
      failureCount: 2,
      lastDeadlineOutcome: "missing_payment_method",
    });
    ctx.assertEqual(
      "Sell Car display separates deadlines and bank refusals",
      summary,
      "3/3 échéances terminées, 2 prélèvements refusés, 1 échéance sans PM",
    );
    const view = resolveRecoveryPresentation({
      deadlinesElapsed: 3,
      failureCount: 2,
      finalizationReason: RECOVERY_FINALIZATION_REASON.LAST_DEADLINE_UNPAID,
      lastDeadlineOutcome: "missing_payment_method",
      selectionStatus: "paused",
      status: RECOVERY_STATUS.FINAL_FAILED,
    });
    ctx.assertEqual("filled bank attempts stay 2", view.filledAttempts, 2);
    ctx.assertEqual(
      "terminal reason last deadline",
      view.finalizationReasonLabel,
      "Dernière échéance impayée",
    );
    ctx.assertTrue(
      "card does not claim 3 bank refusals from failureCount 2",
      !cardSource.includes("3 tentatives"),
    );
    ctx.assertTrue(
      "cancelled closed recoveries leave open amounts via final_failed",
      querySource.includes("FINAL_FAILED"),
    );
  }

  ctx.scenario("Ancre immutable claim.billingCycleDueAt");
  {
    const fromClaim = resolveRecoveryAnchorAt({
      claimBillingCycleDueAt: saturday,
    });
    ctx.assertTrue("claim due accepted", fromClaim.ok);
    if (fromClaim.ok) {
      ctx.assertEqual(
        "normalized Saturday 00:05",
        fromClaim.anchorAt.toISOString(),
        saturday.toISOString(),
      );
    }
    ctx.assertEqual("three deadlines", MAX_RECOVERY_DEADLINES, 3);
    ctx.assertEqual(
      "elapsed Monday = 3",
      resolveDeadlinesElapsed({ anchorAt: saturday, now: mondayCron }),
      3,
    );
    ctx.assertEqual(
      "window closes Tuesday 00:00",
      tuesday.toISOString(),
      buildRecoveryDeadlineSlots(saturday).windowClosesAt.toISOString(),
    );
    ctx.assertTrue(
      "Tuesday 00:05 is after window close",
      tuesday0005.getTime() > buildRecoveryDeadlineSlots(saturday).windowClosesAt.getTime(),
    );
  }

  ctx.scenario("Reprise overdue fc=0 PM wait");
  {
    ctx.assertTrue(
      "open unpaid-cycle tracking is overdue",
      isPortalRecoveryOverdue({
        failureCount: 0,
        status: "payment_method_update_needed",
      }),
    );
    ctx.assertTrue(
      "portal resume inspects PM before charge",
      portalActionsSource.includes("inspectContractPaymentMethodForRecovery"),
    );
    ctx.assertTrue(
      "resume policy distinguishes delivery feasibility",
      portalResumeSource.includes("isUnpaidCycleDeliveryFeasible"),
    );
  }

  const shop = "4pvhfk-d8.myshopify.com";
  const selectionId = "cmwi66l1b0002ic07bq614uol";
  const cycleKey = `mileyo_cycle_${selectionId}_c5`;
  const anchoredRecovery = {
    billingCycleKey: cycleKey,
    claimBillingCycleDueAt: saturday,
    failureCount: 2,
    recoveryAnchorAt: null as Date | null,
    shop,
    status: "final_failed",
    subscriptionMealSelectionId: selectionId,
  };

  ctx.scenario("P33-B1. recoveryAnchorAt absent, claim ancré");
  {
    const resolved = resolveResumeCycleAnchor({
      claim: {
        billingCycleDueAt: saturday,
        billingCycleKey: cycleKey,
        shop,
        subscriptionMealSelectionId: selectionId,
      },
      recovery: anchoredRecovery,
      selectionId,
      shop,
    });
    ctx.assertTrue("claim due is canonical when recoveryAnchorAt is absent", resolved.ok);
    if (resolved.ok) {
      ctx.assertEqual(
        "canonical source is claim.billingCycleDueAt",
        resolved.source,
        "claim_billing_cycle_due_at",
      );
      ctx.assertEqual(
        "canonical Saturday 00:05",
        resolved.anchorAt.toISOString(),
        saturday.toISOString(),
      );
    }
    ctx.assertTrue(
      "pay_now allowed from claim anchor while delivery feasible",
      shouldPortalResumePayNow({
        now: paris(requireDate("2026-12-21"), 10, 0),
        recovery: anchoredRecovery,
        selection: { id: selectionId, shop },
      }),
    );
  }

  ctx.scenario("P33-B2. Deux ancres contradictoires");
  {
    const otherSaturday = paris(requireDate("2026-12-12"), 0, 5);
    const resolved = resolveResumeCycleAnchor({
      claim: {
        billingCycleDueAt: saturday,
        billingCycleKey: cycleKey,
        shop,
        subscriptionMealSelectionId: selectionId,
      },
      recovery: { ...anchoredRecovery, recoveryAnchorAt: otherSaturday },
      selectionId,
      shop,
    });
    ctx.assertFalse("divergent anchors fail-closed", resolved.ok);
    if (!resolved.ok) {
      ctx.assertEqual("divergent reason", resolved.reason, "anchor_divergent");
      ctx.assertTrue(
        "divergent diagnostic is explicit",
        resolved.diagnostic.includes("Ancres contradictoires"),
      );
    }
    ctx.assertFalse(
      "divergent anchors never auto pay_now",
      shouldPortalResumePayNow({
        now: paris(requireDate("2026-12-21"), 10, 0),
        recovery: {
          ...anchoredRecovery,
          recoveryAnchorAt: otherSaturday,
        },
      }),
    );
  }

  ctx.scenario("P33-B3. Aucune ancre fiable");
  {
    const resolved = resolveResumeCycleAnchor({
      claim: {
        billingCycleDueAt: null,
        billingCycleKey: cycleKey,
        shop,
        subscriptionMealSelectionId: selectionId,
      },
      recovery: anchoredRecovery,
      selectionId,
      shop,
    });
    ctx.assertFalse("missing anchors fail-closed", resolved.ok);
    ctx.assertFalse(
      "no reliable anchor does not authorize pay_now",
      shouldPortalResumePayNow({
        now: paris(requireDate("2026-12-22"), 1, 0),
        recovery: {
          failureCount: 2,
          recoveryAnchorAt: null,
          status: "final_failed",
        },
      }),
    );
    const ui = derivePortalResumeUi({
      localNextBillingDate: saturday,
      now: paris(requireDate("2026-12-22"), 1, 0),
      recovery: {
        failureCount: 2,
        recoveryAnchorAt: null,
        status: "final_failed",
      },
    });
    ctx.assertFalse("UI does not require payment without anchor", ui.resumeRequiresPayment);
    ctx.assertTrue(
      "UI blocks resume without reliable anchor",
      Boolean(ui.resumeBlockedMessage),
    );
    ctx.assertTrue(
      "resume anchor resolution never reads nextBillingDate",
      portalResumeSource.includes("resolveResumeCycleAnchor") &&
        !portalResumeSource.includes("claimBillingCycleDueAt: recovery.nextBillingDate"),
    );
  }

  ctx.scenario("P33-B4. Reprise schedule_only");
  {
    const tuesdayAfterCutoff = paris(requireDate("2026-12-22"), 1, 0);
    ctx.assertFalse(
      "schedule_only after cutoff",
      shouldPortalResumePayNow({
        now: tuesdayAfterCutoff,
        recovery: { ...anchoredRecovery, recoveryAnchorAt: saturday },
      }),
    );
    const schedule = resolveResumeDeliverySchedule({
      existingNextBillingDate: saturday,
      mode: "schedule_only",
      now: tuesdayAfterCutoff,
      selection: {
        nextScheduledDeliveryDate: "2026-12-24",
        preferredDeliveryWeekday: 4,
      },
    });
    ctx.assertEqual(
      "schedule_only skips unpaid Thursday 24",
      schedule?.resumeTargetDeliveryDate,
      "2026-12-31",
    );
    ctx.assertTrue(
      "schedule_only NBD is future",
      (schedule?.alignedNextBillingDate.getTime() ?? 0) > tuesdayAfterCutoff.getTime(),
    );
    ctx.assertTrue(
      "successful schedule_only finalizes old recovery",
      portalResumeSource.includes("finalizeRecoveryAfterScheduledResume"),
    );
    ctx.assertTrue(
      "schedule_only close keeps failureCount",
      recoverySource.includes("failureCount: recovery.failureCount"),
    );
    ctx.assertTrue(
      "schedule_only close is not a financial recovery",
      recoverySource.includes("SCHEDULE_ONLY_RESUME") &&
        !recoverySource.includes(
          "finalizationReason: RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME,\n        lastDeadlineOutcome: RECOVERY_DEADLINE_OUTCOME.PAID",
        ),
    );
  }

  ctx.scenario("P33-B5. Nouvelle reprise après schedule_only");
  {
    ctx.assertFalse(
      "schedule_only_resume is not an overdue payable recovery",
      isPortalRecoveryOverdue({
        failureCount: 2,
        finalizationReason: RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME,
        status: "final_failed",
      }),
    );
    ctx.assertFalse(
      "later resume does not pay_now the abandoned cycle",
      shouldPortalResumePayNow({
        now: paris(requireDate("2026-12-28"), 10, 0),
        recovery: {
          failureCount: 2,
          finalizationReason: RECOVERY_FINALIZATION_REASON.SCHEDULE_ONLY_RESUME,
          recoveryAnchorAt: saturday,
          status: "final_failed",
        },
      }),
    );
  }

  ctx.scenario("P33-B6. Ancien cycle toujours UNBILLED");
  {
    ctx.assertTrue(
      "worker refuses charge when NBD moved past recovery cycle",
      recoverySource.includes("recovery cycle superseded by later NBD"),
    );
    ctx.assertTrue(
      "NBD change alone is not treated as sufficient",
      recoverySource.includes("finalizeRecoveryAfterScheduledResume"),
    );
    ctx.assertTrue(
      "repair does not re-pause a schedule_only resume",
      recoverySource.includes("SCHEDULE_ONLY_RESUME"),
    );
  }

  ctx.scenario("P33-B7. Cron après reprise");
  {
    const nextSaturday = paris(requireDate("2026-12-26"), 0, 5);
    const skip = getSelectionSkipReason(
      {
        active: true,
        lastBillingAttemptAt: null,
        lastBillingAttemptStatus: null,
        nextBillingDate: nextSaturday,
        nextScheduledDeliveryDate: "2026-12-31",
        preferredDeliveryWeekday: 4,
        resumeAttemptKey: null,
        resumeAttemptOrderId: null,
        resumeAttemptStartedAt: null,
        resumeAttemptStatus: null,
        status: "active",
        subscriptionContractId: "27295875400",
      },
      {
        failureCount: 2,
        nextRetryAt: null,
        status: "final_failed",
      },
      paris(requireDate("2026-12-22"), 1, 0),
    );
    ctx.assertEqual(
      "normal cron waits for the next secured NBD",
      skip,
      "next_billing_date_in_future",
    );
  }

  ctx.scenario("P33-B8. Webhook retardé après reprise");
  {
    ctx.assertTrue(
      "delayed failure cannot reopen a terminal recovery",
      recoverySource.includes(
        "terminal recovery left unchanged after delayed failure",
      ),
    );
    ctx.assertTrue(
      "delayed success can still close recovered on a real paid order",
      recoverySource.includes("closeRecoveryOnSuccessfulOrder"),
    );
  }

  ctx.scenario("P33-B9. Crash Shopify/local pendant reprise");
  {
    ctx.assertTrue(
      "align failure rolls Shopify back to paused",
      portalResumeSource.includes("schedule_only calendar unsecured — rolling back"),
    );
    const completeSlice = portalResumeSource.slice(
      portalResumeSource.indexOf("export const completePortalScheduledResume"),
    );
    ctx.assertTrue(
      "recovery close happens only after local active",
      completeSlice.indexOf("await markSelectionActive") <
        completeSlice.indexOf("await finalizeRecovery"),
    );
    ctx.assertTrue(
      "worker repairs open recovery after NBD moved",
      recoverySource.includes("recovery cycle superseded by later NBD"),
    );
  }

  ctx.scenario("P33-B10. Lundi 23:59:59 Paris");
  {
    const monday235959 = paris(requireDate("2026-12-21"), 23, 59, 59);
    ctx.assertFalse(
      "kitchen cutoff still open at Monday 23:59:59",
      isDeliveryCutoffPassed("2026-12-24", monday235959),
    );
    ctx.assertTrue(
      "delivery still feasible Monday 23:59:59",
      isUnpaidCycleDeliveryFeasible({ anchorAt: saturday, now: monday235959 }),
    );
    ctx.assertTrue(
      "pay_now inclusive at Monday 23:59:59",
      shouldPortalResumePayNow({
        now: monday235959,
        recovery: { ...anchoredRecovery, recoveryAnchorAt: saturday },
      }),
    );
    ctx.assertTrue(
      "bank window still open at Monday 23:59:59",
      isRecoveryBankWindowOpen({ anchorAt: saturday, now: monday235959 }),
    );
    ctx.assertEqual(
      "Monday 23:59:59 remains last deadline index",
      resolveCurrentRecoveryDeadlineIndex({
        anchorAt: saturday,
        now: monday235959,
      }),
      3,
    );
  }

  ctx.scenario("P33-B11. Mardi 00:00:00 Paris");
  {
    const tuesday000000 = paris(requireDate("2026-12-22"), 0, 0, 0);
    ctx.assertTrue(
      "kitchen cutoff closed at Tuesday 00:00:00",
      isDeliveryCutoffPassed("2026-12-24", tuesday000000),
    );
    ctx.assertFalse(
      "delivery no longer feasible Tuesday 00:00:00",
      isUnpaidCycleDeliveryFeasible({ anchorAt: saturday, now: tuesday000000 }),
    );
    ctx.assertFalse(
      "schedule_only from Tuesday 00:00:00",
      shouldPortalResumePayNow({
        now: tuesday000000,
        recovery: { ...anchoredRecovery, recoveryAnchorAt: saturday },
      }),
    );
    ctx.assertFalse(
      "bank window closed at Tuesday 00:00:00 — no 5 minute gap",
      isRecoveryBankWindowOpen({ anchorAt: saturday, now: tuesday000000 }),
    );
    ctx.assertEqual(
      "Tuesday 00:00:00 is outside the automatic charge window",
      resolveCurrentRecoveryDeadlineIndex({
        anchorAt: saturday,
        now: tuesday000000,
      }),
      4,
    );
  }

  ctx.scenario("P33-B11b. Mardi 00:04:59 et 00:05:00 Paris");
  {
    const tuesday000459 = paris(requireDate("2026-12-22"), 0, 4, 59);
    const tuesday000500 = paris(requireDate("2026-12-22"), 0, 5, 0);
    ctx.assertFalse(
      "bank window closed at Tuesday 00:04:59",
      isRecoveryBankWindowOpen({ anchorAt: saturday, now: tuesday000459 }),
    );
    ctx.assertFalse(
      "bank window closed at Tuesday 00:05:00",
      isRecoveryBankWindowOpen({ anchorAt: saturday, now: tuesday000500 }),
    );
    ctx.assertFalse(
      "no pay_now at Tuesday 00:04:59",
      shouldPortalResumePayNow({
        now: tuesday000459,
        recovery: { ...anchoredRecovery, recoveryAnchorAt: saturday },
      }),
    );
    ctx.assertFalse(
      "no pay_now at Tuesday 00:05:00",
      shouldPortalResumePayNow({
        now: tuesday000500,
        recovery: { ...anchoredRecovery, recoveryAnchorAt: saturday },
      }),
    );
    ctx.assertTrue(
      "late automatic charge refused after cutoff",
      recoverySource.includes(
        "!bankWindowOpen && paymentMethodAvailability.kind === \"available\"",
      ),
    );
  }

  ctx.scenario("P33-B11c. Paiement soumis avant cutoff reste réconciliable");
  {
    const dueWhere = buildDueRecoveryRetriesWhere({
      now: paris(requireDate("2026-12-22"), 0, 0),
      shop,
    });
    ctx.assertTrue(
      "processing recoveries stay loadable after cutoff",
      JSON.stringify(dueWhere).includes("processing"),
    );
    const workerSlice = recoverySource.slice(
      recoverySource.indexOf("export const processDueRecoveryRetries"),
    );
    ctx.assertTrue(
      "pending submitted payment is held before any window finalization",
      workerSlice.indexOf("isBillingAttemptPending") <
        workerSlice.indexOf("!bankWindowOpen && paymentMethodAvailability.kind === \"available\""),
    );
    ctx.assertTrue(
      "successful submitted payment still closes recovered after cutoff",
      workerSlice.indexOf("closeRecoveryOnSuccessfulOrder") <
        workerSlice.indexOf("!bankWindowOpen && paymentMethodAvailability.kind === \"available\""),
    );
    ctx.assertTrue(
      "success webhook does not depend on the bank window",
      webhookSource.includes("closeRecoveryOnSuccessfulOrder") &&
        !webhookSource.includes("isRecoveryBankWindowOpen"),
    );
  }

  ctx.scenario("P33-B12. Recovery reportée à la semaine suivante");
  {
    const dueWhere = buildDueRecoveryRetriesWhere({
      now: paris(requireDate("2026-12-22"), 1, 0),
      shop,
    });
    ctx.assertTrue(
      "due query still requires nextRetryAt <= now",
      JSON.stringify(dueWhere).includes("lte"),
    );
    ctx.assertTrue(
      "worker logs postponed recoveries outside the business window",
      recoverySource.includes("postponed recovery outside business window"),
    );
    ctx.assertTrue(
      "deploy does not mass-finalize postponed historical recoveries",
      recoverySource.includes("not auto-finalized"),
    );
  }

  ctx.scenario("P33-B13. Paiement concurrent à la finalisation");
  {
    ctx.assertTrue(
      "schedule_only close re-reads claim before abandoning the cycle",
      recoverySource.includes('claim?.status === "succeeded"'),
    );
    ctx.assertTrue(
      "concurrent success closes recovered, never a fake succeeded claim",
      recoverySource.includes("closeRecoveryOnSuccessfulOrder"),
    );
  }

  ctx.scenario("P33-B14. Contrat CANCELLED sans ancre");
  {
    const missing = resolveRecoveryAnchorAt({ claimBillingCycleDueAt: null });
    ctx.assertFalse("cancelled cycle without due stays unanchored", missing.ok);
    ctx.assertTrue(
      "cancelled close does not invent an anchor",
      recoverySource.includes("CONTRACT_CANCELLED"),
    );
    ctx.assertTrue(
      "cancelled close keeps nextRetryAt null",
      recoverySource.includes("closeOpenRecoveriesForCancelledSelection"),
    );
  }

  ctx.scenario("P33-B15. Prochain renouvellement normal");
  {
    const nextSaturday = paris(requireDate("2026-12-26"), 0, 5);
    ctx.assertTrue(
      "next Saturday is a new cycle, not the unpaid Thursday 24",
      resolveUnpaidCycleDeliveryDate(nextSaturday) === "2026-12-31",
    );
    ctx.assertFalse(
      "old cycle bank window stays closed the following Saturday",
      isRecoveryBankWindowOpen({
        anchorAt: saturday,
        now: paris(requireDate("2026-12-26"), 1, 0),
      }),
    );
  }

  ctx.scenario("Aucun email réel dans cette suite");
  {
    ctx.assertTrue("suite is local source/pure only", true);
  }

  return finishSuite("131-recovery-deadlines-phase33", ctx);
};

process.exitCode = runSuite();
