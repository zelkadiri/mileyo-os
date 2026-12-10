/**
 * A3 — ensure Shopify subscription contract billingPolicy has a Saturday WEEKDAY
 * anchor (day: 6). Same mutation sequence as historical one-shot A3 scripts.
 *
 * Idempotent: skips when Saturday anchor already present.
 * Does NOT set nextBillingDate, deliveryPolicy, prices, or meals.
 * Does NOT create billing attempts.
 * Safe for webhook retries / duplicate ORDERS_CREATE.
 *
 * Not for cron: call once from subscription creation / first-order alignment.
 */
import { isSubscriptionBillingIncidentHeld } from "../constants/subscriptionBillingIncidentHold";
import { SUBSCRIPTION_CYCLE_BILLING_WEEKDAY } from "../constants/subscriptionCycle";
import { toSubscriptionContractGid } from "../utils/shopifyIds.server";
import type { ShopifyAdminGraphql } from "./subscriptionBillingWorker.server";

const LOG_PREFIX = "[SATURDAY_BILLING_ANCHOR]";

export type BillingPolicyAnchor = {
  type?: string | null;
  day?: number | null;
  month?: number | null;
  cutoffDay?: number | null;
};

export type SaturdayBillingAnchorStatus =
  | "already_aligned"
  | "aligned"
  | "skipped_missing_contract"
  | "skipped_incident_hold"
  | "failed";

export type EnsureSaturdayBillingAnchorResult = {
  anchorsAfter: BillingPolicyAnchor[];
  anchorsBefore: BillingPolicyAnchor[];
  nextBillingDateAfter: string | null;
  nextBillingDateBefore: string | null;
  reason?: string;
  status: SaturdayBillingAnchorStatus;
};

export const hasSaturdayWeekdayAnchor = (
  anchors: BillingPolicyAnchor[] | null | undefined,
): boolean =>
  (anchors ?? []).some(
    (a) =>
      String(a.type ?? "").toUpperCase() === "WEEKDAY" &&
      Number(a.day) === SUBSCRIPTION_CYCLE_BILLING_WEEKDAY,
  );

const fetchContractBillingPolicy = async (
  admin: ShopifyAdminGraphql,
  contractGid: string,
): Promise<{
  anchors: BillingPolicyAnchor[];
  interval: string | null;
  intervalCount: number | null;
  nextBillingDate: string | null;
  status: string | null;
} | null> => {
  const response = await admin.graphql(
    `#graphql
      query SaturdayAnchorContract($id: ID!) {
        subscriptionContract(id: $id) {
          id
          status
          nextBillingDate
          billingPolicy {
            interval
            intervalCount
            anchors { type day month cutoffDay }
          }
        }
      }
    `,
    { variables: { id: contractGid } },
  );
  const json = (await response.json()) as {
    data?: {
      subscriptionContract?: {
        status?: string | null;
        nextBillingDate?: string | null;
        billingPolicy?: {
          interval?: string | null;
          intervalCount?: number | null;
          anchors?: BillingPolicyAnchor[] | null;
        } | null;
      } | null;
    };
    errors?: { message?: string }[];
  };

  if (json.errors?.length) {
    throw new Error(
      json.errors.map((e) => e.message ?? "graphql_error").join("; "),
    );
  }

  const contract = json.data?.subscriptionContract;
  if (!contract) {
    return null;
  }

  return {
    anchors: contract.billingPolicy?.anchors ?? [],
    interval: contract.billingPolicy?.interval ?? null,
    intervalCount: contract.billingPolicy?.intervalCount ?? null,
    nextBillingDate: contract.nextBillingDate ?? null,
    status: contract.status ?? null,
  };
};

const firstUserError = (
  errors: { field?: string[] | null; message?: string | null }[] | null | undefined,
): string | null => {
  const msg = errors?.find((e) => e.message)?.message;
  return msg ? String(msg) : null;
};

/**
 * Ensure WEEKDAY day:6 billing anchor on the contract (A3).
 * Injectable admin for tests — no real Shopify unless caller provides one.
 */
export const ensureSaturdayBillingAnchorOnContract = async ({
  admin,
  selectionId,
  shopifyOrderId,
  source,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  selectionId?: string | null;
  shopifyOrderId?: string | null;
  source: string;
  subscriptionContractId: string | null | undefined;
}): Promise<EnsureSaturdayBillingAnchorResult> => {
  if (!subscriptionContractId) {
    console.log(`${LOG_PREFIX} skipped`, {
      reason: "missing_subscription_contract_id",
      selectionId: selectionId ?? null,
      shopifyOrderId: shopifyOrderId ?? null,
      source,
    });
    return {
      anchorsAfter: [],
      anchorsBefore: [],
      nextBillingDateAfter: null,
      nextBillingDateBefore: null,
      reason: "missing_subscription_contract_id",
      status: "skipped_missing_contract",
    };
  }

  // Never mutate held contracts via the automatic A3 path (Rania/Abdou P0).
  if (isSubscriptionBillingIncidentHeld(subscriptionContractId)) {
    console.log(`${LOG_PREFIX} skipped`, {
      reason: "incident_hold",
      selectionId: selectionId ?? null,
      shopifyOrderId: shopifyOrderId ?? null,
      source,
      subscriptionContractId,
    });
    return {
      anchorsAfter: [],
      anchorsBefore: [],
      nextBillingDateAfter: null,
      nextBillingDateBefore: null,
      reason: "incident_hold",
      status: "skipped_incident_hold",
    };
  }

  const contractGid = toSubscriptionContractGid(subscriptionContractId);
  const logBase = {
    selectionId: selectionId ?? null,
    shopifyOrderId: shopifyOrderId ?? null,
    source,
    subscriptionContractId: contractGid,
  };

  try {
    const before = await fetchContractBillingPolicy(admin, contractGid);
    if (!before) {
      console.log(`${LOG_PREFIX} failed`, {
        ...logBase,
        reason: "contract_not_found",
      });
      return {
        anchorsAfter: [],
        anchorsBefore: [],
        nextBillingDateAfter: null,
        nextBillingDateBefore: null,
        reason: "contract_not_found",
        status: "failed",
      };
    }

    if (hasSaturdayWeekdayAnchor(before.anchors)) {
      console.log(`${LOG_PREFIX} already_aligned`, {
        ...logBase,
        anchors: before.anchors,
        nextBillingDate: before.nextBillingDate,
      });
      return {
        anchorsAfter: before.anchors,
        anchorsBefore: before.anchors,
        nextBillingDateAfter: before.nextBillingDate,
        nextBillingDateBefore: before.nextBillingDate,
        status: "already_aligned",
      };
    }

    const interval = before.interval ?? "WEEK";
    const intervalCount = before.intervalCount ?? 1;

    const updateResponse = await admin.graphql(
      `#graphql
        mutation SaturdayAnchorContractUpdate($contractId: ID!) {
          subscriptionContractUpdate(contractId: $contractId) {
            draft { id }
            userErrors { field message }
          }
        }
      `,
      { variables: { contractId: contractGid } },
    );
    const updateJson = (await updateResponse.json()) as {
      data?: {
        subscriptionContractUpdate?: {
          draft?: { id?: string | null } | null;
          userErrors?: { field?: string[] | null; message?: string | null }[];
        } | null;
      };
      errors?: { message?: string }[];
    };
    const draftId = updateJson.data?.subscriptionContractUpdate?.draft?.id;
    const updateErr =
      firstUserError(updateJson.data?.subscriptionContractUpdate?.userErrors) ??
      updateJson.errors?.[0]?.message;
    if (!draftId || updateErr) {
      console.log(`${LOG_PREFIX} failed`, {
        ...logBase,
        phase: "subscriptionContractUpdate",
        reason: updateErr ?? "missing_draft_id",
      });
      return {
        anchorsAfter: before.anchors,
        anchorsBefore: before.anchors,
        nextBillingDateAfter: before.nextBillingDate,
        nextBillingDateBefore: before.nextBillingDate,
        reason: updateErr ?? "missing_draft_id",
        status: "failed",
      };
    }

    const draftResponse = await admin.graphql(
      `#graphql
        mutation SaturdayAnchorDraftUpdate(
          $draftId: ID!
          $input: SubscriptionDraftInput!
        ) {
          subscriptionDraftUpdate(draftId: $draftId, input: $input) {
            draft {
              id
              nextBillingDate
              billingPolicy {
                interval
                intervalCount
                anchors { type day month cutoffDay }
              }
            }
            userErrors { field message }
          }
        }
      `,
      {
        variables: {
          draftId,
          input: {
            billingPolicy: {
              interval,
              intervalCount,
              anchors: [
                {
                  type: "WEEKDAY",
                  day: SUBSCRIPTION_CYCLE_BILLING_WEEKDAY,
                },
              ],
            },
          },
        },
      },
    );
    const draftJson = (await draftResponse.json()) as {
      data?: {
        subscriptionDraftUpdate?: {
          draft?: {
            nextBillingDate?: string | null;
            billingPolicy?: {
              anchors?: BillingPolicyAnchor[] | null;
            } | null;
          } | null;
          userErrors?: { field?: string[] | null; message?: string | null }[];
        } | null;
      };
      errors?: { message?: string }[];
    };
    const draftErr =
      firstUserError(draftJson.data?.subscriptionDraftUpdate?.userErrors) ??
      draftJson.errors?.[0]?.message;
    if (draftErr) {
      console.log(`${LOG_PREFIX} failed`, {
        ...logBase,
        phase: "subscriptionDraftUpdate",
        reason: draftErr,
      });
      return {
        anchorsAfter: before.anchors,
        anchorsBefore: before.anchors,
        nextBillingDateAfter: before.nextBillingDate,
        nextBillingDateBefore: before.nextBillingDate,
        reason: draftErr,
        status: "failed",
      };
    }

    const commitResponse = await admin.graphql(
      `#graphql
        mutation SaturdayAnchorDraftCommit($draftId: ID!) {
          subscriptionDraftCommit(draftId: $draftId) {
            contract {
              id
              nextBillingDate
              billingPolicy {
                interval
                intervalCount
                anchors { type day month cutoffDay }
              }
            }
            userErrors { field message }
          }
        }
      `,
      { variables: { draftId } },
    );
    const commitJson = (await commitResponse.json()) as {
      data?: {
        subscriptionDraftCommit?: {
          contract?: {
            nextBillingDate?: string | null;
            billingPolicy?: {
              anchors?: BillingPolicyAnchor[] | null;
            } | null;
          } | null;
          userErrors?: { field?: string[] | null; message?: string | null }[];
        } | null;
      };
      errors?: { message?: string }[];
    };
    const commitErr =
      firstUserError(commitJson.data?.subscriptionDraftCommit?.userErrors) ??
      commitJson.errors?.[0]?.message;
    const committed = commitJson.data?.subscriptionDraftCommit?.contract;
    if (!committed || commitErr) {
      console.log(`${LOG_PREFIX} failed`, {
        ...logBase,
        phase: "subscriptionDraftCommit",
        reason: commitErr ?? "commit_missing_contract",
      });
      return {
        anchorsAfter: before.anchors,
        anchorsBefore: before.anchors,
        nextBillingDateAfter: before.nextBillingDate,
        nextBillingDateBefore: before.nextBillingDate,
        reason: commitErr ?? "commit_missing_contract",
        status: "failed",
      };
    }

    const afterAnchors = committed.billingPolicy?.anchors ?? [];
    const nextBillingDateAfter = committed.nextBillingDate ?? null;
    if (!hasSaturdayWeekdayAnchor(afterAnchors)) {
      console.log(`${LOG_PREFIX} failed`, {
        ...logBase,
        phase: "post_commit_verify",
        reason: "anchor_not_present_after_commit",
        anchorsAfter: afterAnchors,
      });
      return {
        anchorsAfter: afterAnchors,
        anchorsBefore: before.anchors,
        nextBillingDateAfter,
        nextBillingDateBefore: before.nextBillingDate,
        reason: "anchor_not_present_after_commit",
        status: "failed",
      };
    }

    // A3 must not move métier NBD. If Shopify drifts it, treat as failed so
    // callers can observe and retry safely without assuming alignment succeeded.
    const nbdBeforeMs = before.nextBillingDate
      ? new Date(before.nextBillingDate).getTime()
      : null;
    const nbdAfterMs = nextBillingDateAfter
      ? new Date(nextBillingDateAfter).getTime()
      : null;
    if (
      nbdBeforeMs != null &&
      nbdAfterMs != null &&
      Math.abs(nbdBeforeMs - nbdAfterMs) >= 1000
    ) {
      console.log(`${LOG_PREFIX} failed`, {
        ...logBase,
        phase: "post_commit_nbd_verify",
        reason: "nbd_changed_by_anchor_mutation",
        nextBillingDateAfter,
        nextBillingDateBefore: before.nextBillingDate,
        anchorsAfter: afterAnchors,
      });
      return {
        anchorsAfter: afterAnchors,
        anchorsBefore: before.anchors,
        nextBillingDateAfter,
        nextBillingDateBefore: before.nextBillingDate,
        reason: "nbd_changed_by_anchor_mutation",
        status: "failed",
      };
    }

    console.log(`${LOG_PREFIX} aligned`, {
      ...logBase,
      anchorsAfter: afterAnchors,
      anchorsBefore: before.anchors,
      nextBillingDateAfter,
      nextBillingDateBefore: before.nextBillingDate,
    });

    return {
      anchorsAfter: afterAnchors,
      anchorsBefore: before.anchors,
      nextBillingDateAfter,
      nextBillingDateBefore: before.nextBillingDate,
      status: "aligned",
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(`${LOG_PREFIX} failed`, {
      ...logBase,
      reason,
    });
    return {
      anchorsAfter: [],
      anchorsBefore: [],
      nextBillingDateAfter: null,
      nextBillingDateBefore: null,
      reason,
      status: "failed",
    };
  }
};
