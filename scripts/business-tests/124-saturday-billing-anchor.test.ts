/**
 * Phase 18 — Saturday billing anchor (A3) on PROD base d91d596.
 * Simulated Shopify admin; no real network / DB / payments.
 *
 * Covers:
 * A–E subscription weekday creation → align idempotent
 * F deferred first delivery (NBD untouched by A3)
 * G duplicate webhook / already aligned / concurrency
 * H partial A3 failure
 * I retry after failure
 * J already aligned
 * K holds empty — Rania/Abdou not blocked; hold guard remains
 * P NBD hotfix interaction (A3 does not mutate NBD; drift → failed)
 * R DST Europe/Paris — métier Saturday NBD preserved across A3
 * S hold list stays empty [] (no reintroduction)
 * T A3 failure is surfaced (captureTechnicalError wiring)
 *
 * Usage: npx tsx scripts/business-tests/124-saturday-billing-anchor.test.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  isSubscriptionBillingIncidentHeld,
  SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS,
} from "../../app/constants/subscriptionBillingIncidentHold";
import { getV2WeeklySellingPlanGroupInput } from "../../app/features/settings/settings-selling-plans-v2.server";
import {
  ensureSaturdayBillingAnchorOnContract,
  hasSaturdayWeekdayAnchor,
} from "../../app/services/subscriptionSaturdayBillingAnchor.server";
import type { ShopifyAdminGraphql } from "../../app/services/subscriptionBillingWorker.server";
import { resolveNextBillingCycleAfterDelivery } from "../../app/utils/subscriptionBillingSchedule";
import { createBusinessTestContext, finishSuite } from "./_framework";

const root = join(import.meta.dirname, "../..");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const RANIA = "27190526280";
const ABDOU = "27247182152";

type GqlCall = { query: string; variables?: Record<string, unknown> };

const mockAdmin = (handlers: {
  onCall: (call: GqlCall, index: number) => { data?: unknown; errors?: unknown[] };
}): ShopifyAdminGraphql & { calls: GqlCall[] } => {
  const calls: GqlCall[] = [];
  return {
    calls,
    graphql: async (query: string, options?: { variables?: Record<string, unknown> }) => {
      const call = { query, variables: options?.variables };
      const index = calls.length;
      calls.push(call);
      const payload = handlers.onCall(call, index);
      return {
        json: async () => payload,
      } as Response;
    },
  } as ShopifyAdminGraphql & { calls: GqlCall[] };
};

const contractSnap = ({
  anchors,
  nextBillingDate = "2026-12-25T23:05:00Z",
}: {
  anchors: Array<{ type: string; day: number }>;
  nextBillingDate?: string;
}) => ({
  data: {
    subscriptionContract: {
      id: "gid://shopify/SubscriptionContract/999",
      status: "ACTIVE",
      nextBillingDate,
      billingPolicy: {
        interval: "WEEK",
        intervalCount: 1,
        anchors,
      },
    },
  },
});

const run = async () => {
  const ctx = createBusinessTestContext("124-saturday-billing-anchor");

  ctx.scenario("J. Already aligned — no mutations");
  {
    const admin = mockAdmin({
      onCall: () => contractSnap({ anchors: [{ type: "WEEKDAY", day: 6 }] }),
    });
    const result = await ensureSaturdayBillingAnchorOnContract({
      admin,
      selectionId: "sel-j",
      source: "test",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("status", result.status, "already_aligned");
    ctx.assertEqual("single read", admin.calls.length, 1);
    ctx.assertTrue(
      "query only",
      admin.calls[0]!.query.includes("SaturdayAnchorContract"),
    );
  }

  ctx.scenario("A–E. Misaligned → full A3 sequence; NBD preserved");
  {
    const nbd = "2026-12-25T23:05:00Z";
    let phase = 0;
    const admin = mockAdmin({
      onCall: (call) => {
        phase += 1;
        if (call.query.includes("SaturdayAnchorContract") && phase === 1) {
          return contractSnap({ anchors: [], nextBillingDate: nbd });
        }
        if (call.query.includes("SaturdayAnchorContractUpdate")) {
          return {
            data: {
              subscriptionContractUpdate: {
                draft: { id: "draft-1" },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftUpdate")) {
          const input = call.variables?.input as {
            billingPolicy?: {
              anchors?: Array<{ type: string; day: number }>;
              nextBillingDate?: string;
            };
          };
          ctx.assertTrue(
            "draft sets WEEKDAY day 6",
            hasSaturdayWeekdayAnchor(input?.billingPolicy?.anchors),
          );
          ctx.assertFalse(
            "draft does not set nextBillingDate",
            Object.prototype.hasOwnProperty.call(
              input?.billingPolicy ?? {},
              "nextBillingDate",
            ) || Object.prototype.hasOwnProperty.call(input ?? {}, "nextBillingDate"),
          );
          return {
            data: {
              subscriptionDraftUpdate: {
                draft: {
                  id: "draft-1",
                  nextBillingDate: nbd,
                  billingPolicy: {
                    anchors: [{ type: "WEEKDAY", day: 6 }],
                  },
                },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftCommit")) {
          return {
            data: {
              subscriptionDraftCommit: {
                contract: {
                  id: "gid://shopify/SubscriptionContract/999",
                  nextBillingDate: nbd,
                  billingPolicy: {
                    anchors: [{ type: "WEEKDAY", day: 6 }],
                  },
                },
                userErrors: [],
              },
            },
          };
        }
        return { errors: [{ message: `unexpected call phase=${phase}` }] };
      },
    });

    const result = await ensureSaturdayBillingAnchorOnContract({
      admin,
      selectionId: "sel-a",
      shopifyOrderId: "order-a",
      source: "test_subscribe_weekday",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("aligned", result.status, "aligned");
    ctx.assertEqual("nbd before", result.nextBillingDateBefore, nbd);
    ctx.assertEqual("nbd after unchanged", result.nextBillingDateAfter, nbd);
    ctx.assertEqual("4 graphql calls", admin.calls.length, 4);
  }

  ctx.scenario("G/I. Retry after prior success is idempotent");
  {
    const admin = mockAdmin({
      onCall: () =>
        contractSnap({ anchors: [{ type: "WEEKDAY", day: 6 }] }),
    });
    const first = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "webhook_dup_1",
      subscriptionContractId: "999",
    });
    const second = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "webhook_dup_2",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("first already", first.status, "already_aligned");
    ctx.assertEqual("second already", second.status, "already_aligned");
    ctx.assertEqual("two reads only", admin.calls.length, 2);
  }

  ctx.scenario("H. Partial failure on draftUpdate — observable failed");
  {
    let phase = 0;
    const admin = mockAdmin({
      onCall: (call) => {
        phase += 1;
        if (call.query.includes("SaturdayAnchorContract") && phase === 1) {
          return contractSnap({ anchors: [] });
        }
        if (call.query.includes("SaturdayAnchorContractUpdate")) {
          return {
            data: {
              subscriptionContractUpdate: {
                draft: { id: "draft-x" },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftUpdate")) {
          return {
            data: {
              subscriptionDraftUpdate: {
                draft: null,
                userErrors: [{ message: "simulated draft failure" }],
              },
            },
          };
        }
        return { errors: [{ message: "should_not_commit" }] };
      },
    });
    const result = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "test_partial",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("failed", result.status, "failed");
    ctx.assertEqual("reason", result.reason, "simulated draft failure");
    ctx.assertTrue(
      "no commit after draft fail",
      admin.calls.every((c) => !c.query.includes("SaturdayAnchorDraftCommit")),
    );
  }

  ctx.scenario("I. Retry after failure then succeeds");
  {
    let updateAttempts = 0;
    let committed = false;
    const nbd = "2026-12-18T23:05:00Z";
    const admin = mockAdmin({
      onCall: (call) => {
        if (
          call.query.includes("SaturdayAnchorContract") &&
          !call.query.includes("Update")
        ) {
          return contractSnap({
            anchors: committed ? [{ type: "WEEKDAY", day: 6 }] : [],
            nextBillingDate: nbd,
          });
        }
        if (call.query.includes("SaturdayAnchorContractUpdate")) {
          updateAttempts += 1;
          if (updateAttempts === 1) {
            return {
              data: {
                subscriptionContractUpdate: {
                  draft: null,
                  userErrors: [{ message: "transient" }],
                },
              },
            };
          }
          return {
            data: {
              subscriptionContractUpdate: {
                draft: { id: "draft-2" },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftUpdate")) {
          return {
            data: {
              subscriptionDraftUpdate: {
                draft: {
                  id: "draft-2",
                  nextBillingDate: nbd,
                  billingPolicy: {
                    anchors: [{ type: "WEEKDAY", day: 6 }],
                  },
                },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftCommit")) {
          committed = true;
          return {
            data: {
              subscriptionDraftCommit: {
                contract: {
                  id: "gid://shopify/SubscriptionContract/999",
                  nextBillingDate: nbd,
                  billingPolicy: {
                    anchors: [{ type: "WEEKDAY", day: 6 }],
                  },
                },
                userErrors: [],
              },
            },
          };
        }
        return { errors: [{ message: "unexpected" }] };
      },
    });

    const fail = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "retry_1",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("first fail", fail.status, "failed");

    const ok = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "retry_2",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("second aligned", ok.status, "aligned");
  }

  ctx.scenario("F/P. Selling plan WEEK x1 + Saturday anchor (new subs)");
  {
    const input = getV2WeeklySellingPlanGroupInput();
    const plan = input.sellingPlansToCreate[0]!;
    ctx.assertEqual(
      "interval WEEK",
      plan.billingPolicy.recurring.interval,
      "WEEK",
    );
    ctx.assertEqual(
      "intervalCount 1",
      plan.billingPolicy.recurring.intervalCount,
      1,
    );
    ctx.assertTrue(
      "saturday anchor on selling plan",
      hasSaturdayWeekdayAnchor(plan.billingPolicy.recurring.anchors),
    );
  }

  ctx.scenario("Wiring — first-order + resume call A3; not cron");
  {
    const delivery = read("app/services/deliverySchedule.server.ts");
    const cron = read("app/services/processSubscriptionsCron.server.ts");
    const worker = read("app/services/subscriptionBillingWorker.server.ts");
    ctx.assertTrue(
      "deliverySchedule imports ensureSaturdayBillingAnchorOnContract",
      delivery.includes("ensureSaturdayBillingAnchorOnContract"),
    );
    ctx.assertTrue(
      "first-order source tag",
      delivery.includes("first_order_or_renewal_billing_alignment"),
    );
    ctx.assertTrue(
      "resume source tag",
      delivery.includes("resume_billing_alignment"),
    );
    ctx.assertFalse(
      "cron does not call A3",
      cron.includes("ensureSaturdayBillingAnchorOnContract"),
    );
    ctx.assertFalse(
      "billing worker cron path does not call A3",
      worker.includes("ensureSaturdayBillingAnchorOnContract"),
    );
  }

  ctx.scenario("S helpers — hasSaturdayWeekdayAnchor");
  {
    ctx.assertTrue(
      "day 6",
      hasSaturdayWeekdayAnchor([{ type: "WEEKDAY", day: 6 }]),
    );
    ctx.assertFalse(
      "day 5 friday",
      hasSaturdayWeekdayAnchor([{ type: "WEEKDAY", day: 5 }]),
    );
    ctx.assertFalse("empty", hasSaturdayWeekdayAnchor([]));
  }

  ctx.scenario("K. Holds empty — Rania/Abdou not blocked; hold guard remains");
  {
    ctx.assertFalse("helper Rania cleared", isSubscriptionBillingIncidentHeld(RANIA));
    ctx.assertFalse("helper Abdou cleared", isSubscriptionBillingIncidentHeld(ABDOU));
    ctx.assertEqual(
      "hold list length 0",
      SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS.length,
      0,
    );

    // Guard still present in A3 service (future holds must skip automatic A3).
    const a3Src = read("app/services/subscriptionSaturdayBillingAnchor.server.ts");
    ctx.assertTrue(
      "A3 still checks incident hold",
      a3Src.includes("isSubscriptionBillingIncidentHeld"),
    );
    ctx.assertTrue(
      "skipped_incident_hold status still defined",
      a3Src.includes("skipped_incident_hold"),
    );

    // With empty holds, Rania/Abdou proceed to Shopify read (not short-circuited).
    const admin = mockAdmin({
      onCall: () => contractSnap({ anchors: [{ type: "WEEKDAY", day: 6 }] }),
    });
    for (const cid of [RANIA, ABDOU]) {
      const result = await ensureSaturdayBillingAnchorOnContract({
        admin,
        source: "test_cleared_hold",
        subscriptionContractId: cid,
      });
      ctx.assertEqual(`${cid} not skipped_hold`, result.status, "already_aligned");
      ctx.assertFalse(
        `${cid} not incident_hold reason`,
        result.reason === "incident_hold",
      );
    }
    ctx.assertEqual("shopify reads for cleared contracts", admin.calls.length, 2);
  }

  ctx.scenario("S. Hold list stays empty (no Rania/Abdou reintroduction)");
  {
    const holdSrc = read("app/constants/subscriptionBillingIncidentHold.ts");
    ctx.assertTrue(
      "empty array const",
      /SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS\s*=\s*\[\s*\]\s*as const/.test(
        holdSrc,
      ),
    );
    ctx.assertFalse(
      "Rania not quoted as held id",
      holdSrc.includes(`"${RANIA}"`),
    );
    ctx.assertFalse(
      "Abdou not quoted as held id",
      holdSrc.includes(`"${ABDOU}"`),
    );
    // Historical mention in comments is OK; quoted active hold entries are not.
    ctx.assertTrue("mentions Rania historically", holdSrc.includes(RANIA));
    ctx.assertTrue("mentions Abdou historically", holdSrc.includes(ABDOU));
    ctx.assertEqual(
      "zero holds",
      SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS.length,
      0,
    );
  }

  ctx.scenario("T. A3 failure surfaced via captureTechnicalError wiring");
  {
    const delivery = read("app/services/deliverySchedule.server.ts");
    ctx.assertTrue(
      "imports captureTechnicalError",
      delivery.includes("captureTechnicalError"),
    );
    ctx.assertTrue(
      "first-order failure errorCode",
      delivery.includes("saturday_billing_anchor_failed"),
    );
    ctx.assertTrue(
      "resume failure also captured",
      delivery.includes("failed_after_resume_nbd_align"),
    );
  }

  ctx.scenario("P. NBD drift after commit → failed (no silent accept)");
  {
    const nbdBefore = "2026-12-25T23:05:00Z";
    const nbdDrifted = "2026-12-18T23:05:00Z";
    let phase = 0;
    const admin = mockAdmin({
      onCall: (call) => {
        phase += 1;
        if (call.query.includes("SaturdayAnchorContract") && phase === 1) {
          return contractSnap({ anchors: [], nextBillingDate: nbdBefore });
        }
        if (call.query.includes("SaturdayAnchorContractUpdate")) {
          return {
            data: {
              subscriptionContractUpdate: {
                draft: { id: "draft-drift" },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftUpdate")) {
          return {
            data: {
              subscriptionDraftUpdate: {
                draft: {
                  id: "draft-drift",
                  nextBillingDate: nbdBefore,
                  billingPolicy: { anchors: [{ type: "WEEKDAY", day: 6 }] },
                },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftCommit")) {
          return {
            data: {
              subscriptionDraftCommit: {
                contract: {
                  id: "gid://shopify/SubscriptionContract/999",
                  nextBillingDate: nbdDrifted,
                  billingPolicy: { anchors: [{ type: "WEEKDAY", day: 6 }] },
                },
                userErrors: [],
              },
            },
          };
        }
        return { errors: [{ message: `unexpected phase=${phase}` }] };
      },
    });
    const result = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "nbd_drift",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("failed on nbd drift", result.status, "failed");
    ctx.assertEqual(
      "reason nbd_changed",
      result.reason,
      "nbd_changed_by_anchor_mutation",
    );
  }

  ctx.scenario("F/R. Deferred first delivery + DST Paris métier Saturday");
  {
    // Winter (CET): delivery Thu 2026-12-24 → billing Sat 2026-12-26 00:05 Paris
    const winterNbd = resolveNextBillingCycleAfterDelivery("2026-12-24");
    ctx.assertTrue("winter nbd resolved", Boolean(winterNbd));
    const winterParisWd = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Paris",
      weekday: "short",
    }).format(winterNbd!);
    ctx.assertEqual("winter Paris Saturday", winterParisWd, "Sat");

    // Summer (CEST) around DST: delivery Thu 2026-07-02 → next Sat billing
    const summerNbd = resolveNextBillingCycleAfterDelivery("2026-07-02");
    ctx.assertTrue("summer nbd resolved", Boolean(summerNbd));
    const summerParisWd = new Intl.DateTimeFormat("en-US", {
      timeZone: "Europe/Paris",
      weekday: "short",
    }).format(summerNbd!);
    ctx.assertEqual("summer Paris Saturday", summerParisWd, "Sat");

    const nbdIso = winterNbd!.toISOString();
    let phase = 0;
    const admin = mockAdmin({
      onCall: (call) => {
        phase += 1;
        if (call.query.includes("SaturdayAnchorContract") && phase === 1) {
          return contractSnap({ anchors: [], nextBillingDate: nbdIso });
        }
        if (call.query.includes("SaturdayAnchorContractUpdate")) {
          return {
            data: {
              subscriptionContractUpdate: {
                draft: { id: "draft-dst" },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftUpdate")) {
          return {
            data: {
              subscriptionDraftUpdate: {
                draft: {
                  id: "draft-dst",
                  nextBillingDate: nbdIso,
                  billingPolicy: { anchors: [{ type: "WEEKDAY", day: 6 }] },
                },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftCommit")) {
          return {
            data: {
              subscriptionDraftCommit: {
                contract: {
                  id: "gid://shopify/SubscriptionContract/999",
                  nextBillingDate: nbdIso,
                  billingPolicy: { anchors: [{ type: "WEEKDAY", day: 6 }] },
                },
                userErrors: [],
              },
            },
          };
        }
        return { errors: [{ message: `unexpected phase=${phase}` }] };
      },
    });
    const result = await ensureSaturdayBillingAnchorOnContract({
      admin,
      source: "deferred_first_delivery",
      subscriptionContractId: "999",
    });
    ctx.assertEqual("aligned deferred", result.status, "aligned");
    ctx.assertEqual("nbd preserved", result.nextBillingDateAfter, nbdIso);
  }

  ctx.scenario("G concurrency — parallel already_aligned after first write");
  {
    let committed = false;
    const nbd = "2027-01-01T23:05:00Z";
    const admin = mockAdmin({
      onCall: (call) => {
        if (
          call.query.includes("SaturdayAnchorContract") &&
          !call.query.includes("Update")
        ) {
          return contractSnap({
            anchors: committed ? [{ type: "WEEKDAY", day: 6 }] : [],
            nextBillingDate: nbd,
          });
        }
        if (call.query.includes("SaturdayAnchorContractUpdate")) {
          return {
            data: {
              subscriptionContractUpdate: {
                draft: { id: "draft-c" },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftUpdate")) {
          return {
            data: {
              subscriptionDraftUpdate: {
                draft: {
                  id: "draft-c",
                  nextBillingDate: nbd,
                  billingPolicy: { anchors: [{ type: "WEEKDAY", day: 6 }] },
                },
                userErrors: [],
              },
            },
          };
        }
        if (call.query.includes("SaturdayAnchorDraftCommit")) {
          committed = true;
          return {
            data: {
              subscriptionDraftCommit: {
                contract: {
                  id: "gid://shopify/SubscriptionContract/999",
                  nextBillingDate: nbd,
                  billingPolicy: { anchors: [{ type: "WEEKDAY", day: 6 }] },
                },
                userErrors: [],
              },
            },
          };
        }
        return { errors: [{ message: "unexpected" }] };
      },
    });
    const [a, b] = await Promise.all([
      ensureSaturdayBillingAnchorOnContract({
        admin,
        source: "instance_a",
        subscriptionContractId: "999",
      }),
      ensureSaturdayBillingAnchorOnContract({
        admin,
        source: "instance_b",
        subscriptionContractId: "999",
      }),
    ]);
    const statuses = [a.status, b.status].sort();
    ctx.assertTrue(
      "at least one aligned or already",
      statuses.includes("aligned") || statuses.includes("already_aligned"),
    );
    ctx.assertFalse("neither failed", statuses.includes("failed"));
  }

  return finishSuite("124-saturday-billing-anchor", ctx);
};

process.exitCode = await run();
