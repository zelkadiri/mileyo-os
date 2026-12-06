/**
 * Post-payment nextBillingDate advance — deterministic, monotonic, leased.
 *
 * Intentionally free of shopify.server imports so business tests can exercise
 * production logic with mocked I/O without starting Prisma session polling.
 *
 * Intentional planning writers (resume, delivery alignment, admin realign)
 * keep calling setSubscriptionContractNextBillingDate directly and are NOT
 * forced through the post-payment monotonic lease.
 */
import { randomUUID } from "node:crypto";

import db from "../db.server";
import { captureTechnicalError } from "./observability/captureTechnicalError.server";
import {
  computeNextSubscriptionCycleBillingAt,
  type MileyoCycleDueFromBoundsResult,
  resolveMileyoCycleDueWithinShopifyBounds,
} from "../utils/subscriptionCycleBilling";

export type SubscriptionBillingPolicy = {
  interval: string;
  intervalCount: number;
};

type ShopifyAdminGraphql = {
  graphql: (
    query: string,
    options?: { variables?: Record<string, unknown> },
  ) => Promise<Response>;
};

/** Lease TTL — shorter than typical Vercel maxDuration; crash auto-expires. */
export const NBD_ADVANCE_LOCK_TTL_MS = 25_000;

export const calculateNextBillingDateFromPolicy = (
  paymentDate: Date,
  billingPolicy: SubscriptionBillingPolicy,
): Date => {
  const count = billingPolicy.intervalCount;
  const msPerDay = 24 * 60 * 60 * 1000;

  switch (billingPolicy.interval) {
    case "DAY":
      return new Date(paymentDate.getTime() + count * msPerDay);
    case "WEEK":
      return new Date(paymentDate.getTime() + count * 7 * msPerDay);
    case "MONTH": {
      const result = new Date(paymentDate.getTime());
      result.setUTCMonth(result.getUTCMonth() + count);
      return result;
    }
    case "YEAR": {
      const result = new Date(paymentDate.getTime());
      result.setUTCFullYear(result.getUTCFullYear() + count);
      return result;
    }
    default:
      throw new Error(
        `Unsupported billing interval: ${billingPolicy.interval}`,
      );
  }
};

/**
 * Next cycle after a paid due date. Prefers Shopify billing policy; falls back
 * to the next Saturday 00:05 Paris slot after the payment.
 */
export const resolveAutoBillingNextBillingDate = ({
  billingPolicy,
  dueBillingDate,
  paymentAt,
}: {
  billingPolicy: SubscriptionBillingPolicy | null;
  dueBillingDate: Date | null;
  paymentAt: Date;
}): Date => {
  const anchor =
    dueBillingDate && !Number.isNaN(dueBillingDate.getTime())
      ? dueBillingDate
      : paymentAt;

  if (billingPolicy) {
    const fromPolicy = calculateNextBillingDateFromPolicy(anchor, billingPolicy);

    if (fromPolicy.getTime() > paymentAt.getTime()) {
      return fromPolicy;
    }
  }

  return computeNextSubscriptionCycleBillingAt(
    new Date(Math.max(anchor.getTime(), paymentAt.getTime())),
  );
};

export type PaidCycleDueResolution =
  | {
      ok: true;
      paidCycleDueDate: Date;
      source: "claim_billing_cycle_due_at" | "mileyo_saturday_in_shopify_bounds";
    }
  | { ok: false; reason: string };

/**
 * Canonical paid-cycle due for NBD advance.
 * Prefer claim.billingCycleDueAt. Never use mutable selection.nextBillingDate.
 */
export const resolvePaidCycleDueDateForNbdAdvance = ({
  claimBillingCycleDueAt,
  shopifyCycleBounds = null,
}: {
  claimBillingCycleDueAt?: Date | string | null;
  shopifyCycleBounds?: {
    cycleEndAt: string | Date;
    cycleStartAt: string | Date;
  } | null;
}): PaidCycleDueResolution => {
  if (claimBillingCycleDueAt != null) {
    const parsed = new Date(claimBillingCycleDueAt);
    if (!Number.isNaN(parsed.getTime())) {
      return {
        ok: true,
        paidCycleDueDate: parsed,
        source: "claim_billing_cycle_due_at",
      };
    }
  }

  if (shopifyCycleBounds) {
    const derived: MileyoCycleDueFromBoundsResult =
      resolveMileyoCycleDueWithinShopifyBounds(shopifyCycleBounds);
    if (derived.ok) {
      return {
        ok: true,
        paidCycleDueDate: derived.paidCycleDueDate,
        source: "mileyo_saturday_in_shopify_bounds",
      };
    }
    return {
      ok: false,
      reason: `Bounds Shopify non utilisables pour date métier: ${derived.reason}`,
    };
  }

  return {
    ok: false,
    reason:
      "Aucune source fiable pour la date métier du cycle payé (claim.billingCycleDueAt absent et borne Shopify non dérivable).",
  };
};

export type NextBillingDateAdvancePlan =
  | {
      action: "sync_existing";
      nextBillingDate: Date;
      reason: string;
      target: Date;
    }
  | {
      action: "advance";
      reason: string;
      target: Date;
    }
  | {
      action: "skip_unreliable_due";
      reason: string;
    };

export const planNextBillingDateAdvanceAfterSuccessfulPayment = ({
  billingPolicy,
  currentLocal = null,
  currentShopify = null,
  paidCycleDueDate,
  paymentAt,
}: {
  billingPolicy: SubscriptionBillingPolicy | null;
  currentLocal?: Date | null;
  currentShopify?: Date | null;
  paidCycleDueDate: Date | null;
  paymentAt: Date;
}): NextBillingDateAdvancePlan => {
  if (!paidCycleDueDate || Number.isNaN(paidCycleDueDate.getTime())) {
    return {
      action: "skip_unreliable_due",
      reason:
        "paidCycleDueDate manquante ou invalide — pas d'avance NBD à l'aveugle.",
    };
  }

  const target = resolveAutoBillingNextBillingDate({
    billingPolicy,
    dueBillingDate: paidCycleDueDate,
    paymentAt,
  });

  if (Number.isNaN(target.getTime())) {
    return {
      action: "skip_unreliable_due",
      reason: "target NBD invalide après resolveAutoBillingNextBillingDate.",
    };
  }

  const shopifyMs = currentShopify?.getTime() ?? null;
  const localMs = currentLocal?.getTime() ?? null;

  if (shopifyMs != null && shopifyMs >= target.getTime()) {
    return {
      action: "sync_existing",
      nextBillingDate: currentShopify!,
      reason: "shopify_already_at_or_past_target",
      target,
    };
  }

  if (localMs != null && localMs >= target.getTime()) {
    if (shopifyMs == null || shopifyMs < target.getTime()) {
      return {
        action: "advance",
        reason: "local_at_target_shopify_lagging",
        target,
      };
    }
  }

  return {
    action: "advance",
    reason: "advance_to_paid_cycle_target",
    target,
  };
};

export type NbdAdvanceAnomalyCode =
  | "nbd_paid_due_missing"
  | "nbd_paid_due_ambiguous"
  | "nbd_advance_failed"
  | "nbd_shopify_local_divergence"
  | "nbd_lock_busy"
  | "nbd_concurrent_stale_write_skipped";

const anomalyLastNotifiedAt = new Map<string, number>();
const ANOMALY_NOTIFY_DEDUP_MS = 60 * 60 * 1000;

/**
 * Structured log always; Sentry at most once per selection+code per hour
 * (in-process dedup — multi-instance may still emit once per isolate).
 */
export const reportNbdAdvanceAnomaly = ({
  code,
  context,
  detail,
  notify = true,
}: {
  code: NbdAdvanceAnomalyCode;
  context: {
    attemptId?: string | null;
    claimId?: string | null;
    cycleIndex?: number | null;
    selectionId: string;
    shop?: string | null;
    subscriptionContractId?: string | null;
  };
  detail: string;
  notify?: boolean;
}) => {
  const payload = {
    attemptId: context.attemptId ?? null,
    claimId: context.claimId ?? null,
    code,
    cycleIndex: context.cycleIndex ?? null,
    detail,
    selectionId: context.selectionId,
    shop: context.shop ?? null,
    subscriptionContractId: context.subscriptionContractId ?? null,
  };

  console.log("[BILLING] NBD anomaly", payload);

  if (!notify) {
    return { notified: false };
  }

  const dedupKey = `${context.selectionId}:${code}`;
  const now = Date.now();
  const last = anomalyLastNotifiedAt.get(dedupKey) ?? 0;
  if (now - last < ANOMALY_NOTIFY_DEDUP_MS) {
    return { notified: false };
  }
  anomalyLastNotifiedAt.set(dedupKey, now);

  captureTechnicalError(new Error(`[BILLING] ${code}: ${detail}`), {
    billingAttemptId: context.attemptId ?? null,
    claimId: context.claimId ?? null,
    cycleIndex: context.cycleIndex ?? null,
    errorCode: code,
    selectionId: context.selectionId,
    shop: context.shop ?? null,
    source: "billing_nbd_advance",
    subscriptionContractId: context.subscriptionContractId ?? null,
  }, {
    fingerprint: ["billing_nbd_advance", code, context.selectionId],
  });

  return { notified: true };
};

/** @internal tests */
export const __resetNbdAnomalyDedupForTests = () => {
  anomalyLastNotifiedAt.clear();
};

export type NbdAdvanceLeaseDeps = {
  acquire?: (args: {
    expiresAt: Date;
    selectionId: string;
    token: string;
  }) => Promise<boolean>;
  release?: (args: {
    selectionId: string;
    token: string;
  }) => Promise<void>;
  now?: () => Date;
};

export const acquireNbdAdvanceLease = async ({
  deps,
  selectionId,
  ttlMs = NBD_ADVANCE_LOCK_TTL_MS,
}: {
  deps?: NbdAdvanceLeaseDeps;
  selectionId: string;
  ttlMs?: number;
}): Promise<{ ok: true; token: string } | { ok: false; reason: string }> => {
  const token = randomUUID();
  const now = deps?.now?.() ?? new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  if (deps?.acquire) {
    const acquired = await deps.acquire({ expiresAt, selectionId, token });
    return acquired
      ? { ok: true, token }
      : { ok: false, reason: "nbd_lock_busy" };
  }

  const result = await db.subscriptionMealSelection.updateMany({
    data: {
      nbdAdvanceLockExpiresAt: expiresAt,
      nbdAdvanceLockToken: token,
    },
    where: {
      id: selectionId,
      OR: [
        { nbdAdvanceLockExpiresAt: null },
        { nbdAdvanceLockExpiresAt: { lt: now } },
      ],
    },
  });

  if (result.count !== 1) {
    return { ok: false, reason: "nbd_lock_busy" };
  }

  return { ok: true, token };
};

export const releaseNbdAdvanceLease = async ({
  deps,
  selectionId,
  token,
}: {
  deps?: NbdAdvanceLeaseDeps;
  selectionId: string;
  token: string;
}) => {
  if (deps?.release) {
    await deps.release({ selectionId, token });
    return;
  }

  await db.subscriptionMealSelection.updateMany({
    data: {
      nbdAdvanceLockExpiresAt: null,
      nbdAdvanceLockToken: null,
    },
    where: {
      id: selectionId,
      nbdAdvanceLockToken: token,
    },
  });
};

/** Local write only advances forward — never regresses PG NBD. */
export const writeLocalNextBillingDateMonotonic = async ({
  nextBillingDate,
  selectionId,
  updateMany =
    db.subscriptionMealSelection.updateMany.bind(
      db.subscriptionMealSelection,
    ),
}: {
  nextBillingDate: Date;
  selectionId: string;
  updateMany?: typeof db.subscriptionMealSelection.updateMany;
}): Promise<{ wrote: boolean }> => {
  const result = await updateMany({
    data: { nextBillingDate },
    where: {
      id: selectionId,
      OR: [
        { nextBillingDate: null },
        { nextBillingDate: { lt: nextBillingDate } },
      ],
    },
  });

  return { wrote: result.count > 0 };
};

export type EnsureNbdAdvanceDeps = {
  fetchBillingPolicy?: (
    admin: ShopifyAdminGraphql,
    subscriptionContractId: string,
  ) => Promise<SubscriptionBillingPolicy | null>;
  fetchNextBillingDate?: (
    admin: ShopifyAdminGraphql,
    subscriptionContractId: string,
  ) => Promise<Date | null>;
  lease?: NbdAdvanceLeaseDeps;
  readLocalNextBillingDate?: (selectionId: string) => Promise<Date | null>;
  setNextBillingDate?: (
    admin: ShopifyAdminGraphql,
    subscriptionContractId: string,
    nextBillingDate: Date,
  ) => Promise<{ ok: true; nextBillingDate: Date } | { ok: false; error: string }>;
  updateLocalNextBillingDateMonotonic?: typeof writeLocalNextBillingDateMonotonic;
};

export type EnsureNbdAdvanceResult =
  | { ok: true; nextBillingDate: Date; skipped?: boolean; reason?: string }
  | { ok: false; error: string };

/**
 * After a successful auto charge, advance Shopify + local nextBillingDate.
 *
 * Cross-cycle safety (best-effort, not Shopify CAS — Shopify has none):
 * 1. distributed lease per selection (PG conditional updateMany)
 * 2. plan from paid due
 * 3. re-fetch Shopify immediately before mutation
 * 4. skip write if Shopify already >= target (A cannot overwrite B's T2 with T1)
 * 5. local CAS monotonic updateMany
 *
 * Residual: micro-window between final re-fetch and Shopify HTTP set remains
 * possible without a Shopify-native conditional write.
 */
export const ensureNextBillingDateAdvancedAfterSuccessfulPayment = async ({
  admin,
  anomalyContext,
  deps,
  dueBillingDate,
  paymentAt,
  selectionId,
  subscriptionContractId,
}: {
  admin: ShopifyAdminGraphql;
  anomalyContext?: {
    attemptId?: string | null;
    claimId?: string | null;
    cycleIndex?: number | null;
    shop?: string | null;
  };
  deps?: EnsureNbdAdvanceDeps;
  dueBillingDate: Date | null;
  paymentAt: Date;
  selectionId: string;
  subscriptionContractId: string;
}): Promise<EnsureNbdAdvanceResult> => {
  const fetchNbd = deps?.fetchNextBillingDate;
  const fetchPolicy = deps?.fetchBillingPolicy;
  const setNbd = deps?.setNextBillingDate;
  const readLocal =
    deps?.readLocalNextBillingDate ??
    (async (id: string) => {
      const row = await db.subscriptionMealSelection.findUnique({
        select: { nextBillingDate: true },
        where: { id },
      });
      return row?.nextBillingDate ?? null;
    });
  const writeLocalMono =
    deps?.updateLocalNextBillingDateMonotonic ??
    writeLocalNextBillingDateMonotonic;

  if (!fetchNbd || !setNbd) {
    return {
      ok: false,
      error:
        "ensureNextBillingDate requires fetchNextBillingDate + setNextBillingDate deps (wire via worker wrapper).",
    };
  }

  const lease = await acquireNbdAdvanceLease({
    deps: deps?.lease,
    selectionId,
  });

  if (!lease.ok) {
    reportNbdAdvanceAnomaly({
      code: "nbd_lock_busy",
      context: {
        attemptId: anomalyContext?.attemptId,
        claimId: anomalyContext?.claimId,
        cycleIndex: anomalyContext?.cycleIndex,
        selectionId,
        shop: anomalyContext?.shop,
        subscriptionContractId,
      },
      detail: "Lease NBD busy — retry on next webhook/cron",
      notify: false,
    });
    return { ok: false, error: lease.reason };
  }

  try {
    let currentShopify: Date | null = null;
    try {
      currentShopify = await fetchNbd(admin, subscriptionContractId);
    } catch (error) {
      console.log("[BILLING] post-payment nextBillingDate fetch failed", {
        error: error instanceof Error ? error.message : error,
        selectionId,
        subscriptionContractId,
      });
    }

    let currentLocal: Date | null = null;
    try {
      currentLocal = await readLocal(selectionId);
    } catch (error) {
      console.log("[BILLING] post-payment local nextBillingDate read failed", {
        error: error instanceof Error ? error.message : error,
        selectionId,
        subscriptionContractId,
      });
    }

    let billingPolicy: SubscriptionBillingPolicy | null = null;
    if (fetchPolicy) {
      try {
        billingPolicy = await fetchPolicy(admin, subscriptionContractId);
      } catch (error) {
        console.log("[BILLING] billingPolicy fetch failed during NBD advance", {
          error: error instanceof Error ? error.message : error,
          selectionId,
          subscriptionContractId,
        });
      }
    }

    const plan = planNextBillingDateAdvanceAfterSuccessfulPayment({
      billingPolicy,
      currentLocal,
      currentShopify,
      paidCycleDueDate: dueBillingDate,
      paymentAt,
    });

    if (plan.action === "skip_unreliable_due") {
      reportNbdAdvanceAnomaly({
        code: "nbd_paid_due_missing",
        context: {
          attemptId: anomalyContext?.attemptId,
          claimId: anomalyContext?.claimId,
          cycleIndex: anomalyContext?.cycleIndex,
          selectionId,
          shop: anomalyContext?.shop,
          subscriptionContractId,
        },
        detail: plan.reason,
      });
      return { ok: false, error: plan.reason };
    }

    if (plan.action === "sync_existing") {
      if (
        !currentLocal ||
        currentLocal.getTime() < plan.nextBillingDate.getTime()
      ) {
        await writeLocalMono({
          nextBillingDate: plan.nextBillingDate,
          selectionId,
        });
      }

      console.log("[BILLING] nextBillingDate already advanced — synced", {
        nextBillingDate: plan.nextBillingDate.toISOString(),
        paidCycleDueDate: dueBillingDate?.toISOString() ?? null,
        reason: plan.reason,
        selectionId,
        subscriptionContractId,
        target: plan.target.toISOString(),
      });

      return {
        ok: true,
        nextBillingDate: plan.nextBillingDate,
        reason: plan.reason,
        skipped: true,
      };
    }

    // Final Shopify gate immediately before mutation (closes A-read / B-write / A-write).
    let preWriteShopify: Date | null = currentShopify;
    try {
      preWriteShopify = await fetchNbd(admin, subscriptionContractId);
    } catch {
      // keep prior read
    }

    if (
      preWriteShopify &&
      preWriteShopify.getTime() >= plan.target.getTime()
    ) {
      reportNbdAdvanceAnomaly({
        code: "nbd_concurrent_stale_write_skipped",
        context: {
          attemptId: anomalyContext?.attemptId,
          claimId: anomalyContext?.claimId,
          cycleIndex: anomalyContext?.cycleIndex,
          selectionId,
          shop: anomalyContext?.shop,
          subscriptionContractId,
        },
        detail: `Shopify already at ${preWriteShopify.toISOString()} ≥ target ${plan.target.toISOString()} — stale writer skipped`,
        notify: false,
      });

      await writeLocalMono({
        nextBillingDate: preWriteShopify,
        selectionId,
      });

      return {
        ok: true,
        nextBillingDate: preWriteShopify,
        reason: "pre_write_refetch_already_at_or_past_target",
        skipped: true,
      };
    }

    const shopifyUpdate = await setNbd(
      admin,
      subscriptionContractId,
      plan.target,
    );

    if (!shopifyUpdate.ok) {
      reportNbdAdvanceAnomaly({
        code: "nbd_advance_failed",
        context: {
          attemptId: anomalyContext?.attemptId,
          claimId: anomalyContext?.claimId,
          cycleIndex: anomalyContext?.cycleIndex,
          selectionId,
          shop: anomalyContext?.shop,
          subscriptionContractId,
        },
        detail: shopifyUpdate.error,
      });
      return { ok: false, error: shopifyUpdate.error };
    }

    let confirmed = shopifyUpdate.nextBillingDate;
    try {
      const refreshed = await fetchNbd(admin, subscriptionContractId);
      if (refreshed && refreshed.getTime() > confirmed.getTime()) {
        confirmed = refreshed;
      }
      if (
        refreshed &&
        shopifyUpdate.nextBillingDate.getTime() < plan.target.getTime() &&
        refreshed.getTime() < plan.target.getTime()
      ) {
        reportNbdAdvanceAnomaly({
          code: "nbd_shopify_local_divergence",
          context: {
            attemptId: anomalyContext?.attemptId,
            claimId: anomalyContext?.claimId,
            selectionId,
            shop: anomalyContext?.shop,
            subscriptionContractId,
          },
          detail: `Shopify confirmed ${refreshed.toISOString()} below target ${plan.target.toISOString()}`,
        });
      }
    } catch {
      // keep mutation return
    }

    await writeLocalMono({
      nextBillingDate: confirmed,
      selectionId,
    });

    console.log("[BILLING] nextBillingDate advanced after successful payment", {
      dueBillingDate: dueBillingDate?.toISOString() ?? null,
      nextBillingDate: confirmed.toISOString(),
      paymentAt: paymentAt.toISOString(),
      reason: plan.reason,
      selectionId,
      subscriptionContractId,
      target: plan.target.toISOString(),
    });

    return { ok: true, nextBillingDate: confirmed, reason: plan.reason };
  } finally {
    await releaseNbdAdvanceLease({
      deps: deps?.lease,
      selectionId,
      token: lease.token,
    });
  }
};
