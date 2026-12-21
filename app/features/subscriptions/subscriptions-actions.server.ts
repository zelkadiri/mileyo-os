import type { Prisma } from "@prisma/client";
import { redirect } from "react-router";

import db from "../../db.server";
import { authenticate } from "../../shopify.server";
import {
  isManageableSubscriptionSelectionStatus,
  isTerminalSubscriptionSelectionStatus,
} from "../../constants/subscriptionMealSelection";
import {
  syncAndAssertSubscriptionContractActionAllowed,
  syncSubscriptionContractState,
} from "../../services/subscriptionContractSync.server";
import {
  cancelSubscriptionContractOnShopify,
  getBillingRunnerDeliveryGate,
  getSelectionSkipReason,
  triggerSubscriptionBillingAttempt,
} from "../../services/subscriptionBillingWorker.server";
import {
  BILLING_CYCLE_CLAIM_SOURCE,
  prepareCanonicalCycleBilling,
} from "../../services/subscriptionBillingGate.server";
import {
  applyInitialBillingPaymentMethodGate,
  closeOpenRecoveriesForCancelledSelection,
  processDueRecoveryRetries,
} from "../../services/subscriptionPaymentRecovery.server";
import { getSelectedMealsFromJson } from "../../utils/mealSelection";

import {
  isRecoveryDevRetryEnabled,
  isSubscriptionTestActionsEnabled,
} from "./subscriptions-test.server";

const ADMIN_BILLING_NOT_READY_MESSAGE =
  "Ce cycle n’est pas encore prêt à être facturé. Utilisez le flow de billing normal ou ajustez explicitement les données DEV.";

const ADMIN_BILLING_CONTRACT_SYNC_FAILED_MESSAGE =
  "Impossible de vérifier l’état Shopify de cet abonnement. Facturation refusée.";

const ADMIN_CANCEL_CONTRACT_SYNC_FAILED_MESSAGE =
  "Impossible de vérifier l’état Shopify de cet abonnement. Annulation refusée.";

const redirectWithBillingError = (message: string) =>
  redirect(
    `/app/subscriptions?billingError=${encodeURIComponent(message)}`,
  );

const redirectWithCancelError = (message: string) =>
  redirect(
    `/app/subscriptions?cancelError=${encodeURIComponent(message)}`,
  );

const isUnreliableContractSyncResult = (syncResult: {
  action: string;
  reason: string;
}) =>
  syncResult.action === "error" ||
  (syncResult.action === "skipped" &&
    syncResult.reason === "unsupported_shopify_status");

export const handleSubscriptionsAction = async (request: Request) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");
  const selectionId = String(formData.get("selectionId") ?? "");

  if (!selectionId) {
    return redirect("/app/subscriptions");
  }

  if (intent === "triggerShopifyBillingAttempt") {
    if (!isSubscriptionTestActionsEnabled()) {
      return redirectWithBillingError(
        "Déclenchement manuel Shopify désactivé en production.",
      );
    }

    const selection = await db.subscriptionMealSelection.findFirst({
      where: {
        active: true,
        id: selectionId,
        shop,
        status: "active",
      },
    });

    if (!selection) {
      return redirectWithBillingError("Abonnement introuvable ou inactif.");
    }

    if (isTerminalSubscriptionSelectionStatus(selection.status)) {
      return redirectWithBillingError(
        "Cet abonnement est terminé et ne peut plus être facturé.",
      );
    }

    if (!selection.subscriptionContractId) {
      return redirectWithBillingError(
        "Contrat d’abonnement Shopify manquant pour cet abonnement.",
      );
    }

    let syncResult;

    try {
      syncResult = await syncSubscriptionContractState({
        admin,
        shop,
        source: "admin_action",
        subscriptionContractId: selection.subscriptionContractId,
      });
    } catch (error) {
      console.log("[ADMIN_BILLING] contract sync failed", {
        error: error instanceof Error ? error.message : error,
        selectionId: selection.id,
        source: "admin_action",
        subscriptionContractId: selection.subscriptionContractId,
      });
      return redirectWithBillingError(
        ADMIN_BILLING_CONTRACT_SYNC_FAILED_MESSAGE,
      );
    }

    if (isUnreliableContractSyncResult(syncResult)) {
      console.log("[ADMIN_BILLING] contract sync unreliable — billing blocked", {
        reason: syncResult.reason,
        selectionId: selection.id,
        source: "admin_action",
        subscriptionContractId: selection.subscriptionContractId,
        syncAction: syncResult.action,
      });
      return redirectWithBillingError(
        ADMIN_BILLING_CONTRACT_SYNC_FAILED_MESSAGE,
      );
    }

    if (
      syncResult.selection &&
      isTerminalSubscriptionSelectionStatus(syncResult.selection.status)
    ) {
      return redirectWithBillingError(
        "Cet abonnement est terminé côté Shopify et ne peut plus être facturé.",
      );
    }

    const billableSelection = syncResult.selection ?? selection;

    if (!billableSelection.active || billableSelection.status !== "active") {
      return redirectWithBillingError(
        "Cet abonnement n’est pas actif et ne peut pas être facturé.",
      );
    }

    // Same gates as the cron worker — never create a premature paid Order in DEV.
    const activeRecovery = await db.subscriptionPaymentRecovery.findFirst({
      where: {
        shop,
        status: {
          in: [
            "processing",
            "retry_scheduled",
            "payment_method_update_needed",
            "email_send_failed",
          ],
        },
        subscriptionMealSelectionId: billableSelection.id,
      },
    });

    const skipReason = getSelectionSkipReason(
      billableSelection,
      activeRecovery,
    );
    const deliveryGate = getBillingRunnerDeliveryGate({
      selection: {
        nextBillingDate: billableSelection.nextBillingDate,
        nextScheduledDeliveryDate: billableSelection.nextScheduledDeliveryDate,
        preferredDeliveryWeekday: billableSelection.preferredDeliveryWeekday,
      },
    });

    console.log("[ADMIN_BILLING] gate", {
      billingReadyAt:
        deliveryGate.readiness.billingReadyAt?.toISOString() ?? null,
      billingTargetDeliveryDate:
        deliveryGate.readiness.billingTargetDeliveryDate,
      deliveryReady: deliveryGate.readiness.isReady,
      nextBillingDate: billableSelection.nextBillingDate?.toISOString() ?? null,
      selectionId: billableSelection.id,
      skipReason,
    });

    if (skipReason) {
      return redirectWithBillingError(ADMIN_BILLING_NOT_READY_MESSAGE);
    }

    // Admin shares the same cycle claim + Shopify idempotency key as cron.
    const dueBillingDate = billableSelection.nextBillingDate;

    if (!dueBillingDate) {
      return redirectWithBillingError(ADMIN_BILLING_NOT_READY_MESSAGE);
    }

    try {
      const paymentMethodGate = await applyInitialBillingPaymentMethodGate({
        admin,
        selection: billableSelection,
      });
      if (paymentMethodGate.action !== "proceed") {
        return redirectWithBillingError(
          paymentMethodGate.action === "missing_payment_method"
            ? "Aucun moyen de paiement valide. Aucune tentative bancaire n’a été créée."
            : "Impossible de vérifier le moyen de paiement. Aucune tentative bancaire n’a été créée.",
        );
      }

      const prepared = await prepareCanonicalCycleBilling({
        admin,
        checkoutShopifyOrderId: billableSelection.shopifyOrderId,
        nextBillingDate: dueBillingDate,
        selectionId: billableSelection.id,
        shop,
        source: BILLING_CYCLE_CLAIM_SOURCE.ADMIN,
        subscriptionContractId: billableSelection.subscriptionContractId!,
      });

      if (prepared.action !== "proceed") {
        return redirectWithBillingError(
          prepared.reason ||
            "Ce cycle est déjà réservé ou payé (ou le paiement est incertain). Réconciliation requise — nouvelle facturation refusée.",
        );
      }

      const billingResult = await triggerSubscriptionBillingAttempt({
        admin,
        billingCycle: prepared.cycle,
        billingCycleClaimId: prepared.claim.id,
        dueBillingDate,
        idempotencyKey: prepared.claim.idempotencyKey,
        selectionId: billableSelection.id,
        shopifyCycleIndex: prepared.shopifyCycleIndex,
        subscriptionContractId: billableSelection.subscriptionContractId!,
      });

      if (
        billingResult.status === "failure" ||
        billingResult.status === "unknown"
      ) {
        return redirectWithBillingError(
          billingResult.errorMessage ??
            "Shopify a refusé la tentative de facturation.",
        );
      }

      const attemptId = billingResult.attemptId ?? "inconnu";

      return redirect(
        `/app/subscriptions?billingSuccess=1&attemptId=${encodeURIComponent(attemptId)}`,
      );
    } catch {
      return redirectWithBillingError(
        "Impossible de contacter Shopify pour déclencher la facturation.",
      );
    }
  }

  if (intent === "triggerRecoveryRetry") {
    if (!isRecoveryDevRetryEnabled()) {
      return redirectWithBillingError(
        "Déclenchement recovery DEV désactivé en production.",
      );
    }

    const simulatedNowRaw = String(formData.get("simulatedNow") ?? "").trim();
    const simulatedNow = new Date(simulatedNowRaw);

    if (!simulatedNowRaw || Number.isNaN(simulatedNow.getTime())) {
      return redirectWithBillingError(
        "Horloge simulée recovery DEV invalide.",
      );
    }

    const selection = await db.subscriptionMealSelection.findFirst({
      where: {
        id: selectionId,
        shop,
      },
    });

    if (!selection) {
      return redirectWithBillingError("Abonnement introuvable.");
    }

    try {
      const summary = await processDueRecoveryRetries(shop, admin, {
        now: simulatedNow,
        selectionId,
      });

      return redirect(
        `/app/subscriptions?recoveryRetrySuccess=1&retried=${encodeURIComponent(String(summary.retried))}&processed=${encodeURIComponent(String(summary.processed))}`,
      );
    } catch {
      return redirectWithBillingError(
        "Impossible d’exécuter le retry recovery DEV.",
      );
    }
  }

  if (intent === "cancelSubscription") {
    const selection = await db.subscriptionMealSelection.findFirst({
      where: {
        id: selectionId,
        shop,
      },
    });

    if (!selection) {
      return redirectWithCancelError("Abonnement introuvable.");
    }

    if (isTerminalSubscriptionSelectionStatus(selection.status)) {
      return redirectWithCancelError(
        "Cet abonnement est déjà terminé et ne peut plus être annulé.",
      );
    }

    if (!isManageableSubscriptionSelectionStatus(selection.status)) {
      return redirectWithCancelError(
        "Cet abonnement ne peut pas être annulé dans son état actuel.",
      );
    }

    if (!selection.subscriptionContractId) {
      return redirectWithCancelError(
        "Contrat d’abonnement Shopify manquant pour cet abonnement.",
      );
    }

    let guard;

    try {
      guard = await syncAndAssertSubscriptionContractActionAllowed({
        admin,
        selection,
        shop,
        source: "admin_action",
      });
    } catch (error) {
      console.log("[ADMIN_CANCEL] contract sync failed", {
        error: error instanceof Error ? error.message : error,
        selectionId: selection.id,
        source: "admin_action",
        subscriptionContractId: selection.subscriptionContractId,
      });
      return redirectWithCancelError(ADMIN_CANCEL_CONTRACT_SYNC_FAILED_MESSAGE);
    }

    if (
      guard.syncResult &&
      isUnreliableContractSyncResult(guard.syncResult)
    ) {
      console.log("[ADMIN_CANCEL] contract sync unreliable — cancel blocked", {
        reason: guard.syncResult.reason,
        selectionId: selection.id,
        source: "admin_action",
        subscriptionContractId: selection.subscriptionContractId,
        syncAction: guard.syncResult.action,
      });
      return redirectWithCancelError(ADMIN_CANCEL_CONTRACT_SYNC_FAILED_MESSAGE);
    }

    if (!guard.allowed) {
      return redirectWithCancelError(
        guard.message ??
          "Cet abonnement ne peut plus être annulé côté Shopify.",
      );
    }

    const cancellableSelection = guard.selection;

    if (
      !cancellableSelection.subscriptionContractId ||
      !isManageableSubscriptionSelectionStatus(cancellableSelection.status)
    ) {
      return redirectWithCancelError(
        "Cet abonnement ne peut plus être annulé côté Shopify.",
      );
    }

    try {
      const shopifyResult = await cancelSubscriptionContractOnShopify(
        admin,
        cancellableSelection.subscriptionContractId,
      );

      if (shopifyResult.error) {
        return redirectWithCancelError(shopifyResult.error);
      }
    } catch {
      return redirectWithCancelError(
        "Impossible de contacter Shopify pour annuler l’abonnement.",
      );
    }

    // Optimistic local terminal state — matches CANCELLED sync map.
    // Does not touch BoxOrder / Preparation (order cancel is separate).
    await db.subscriptionMealSelection.update({
      data: {
        active: false,
        nextBillingDate: null,
        status: "cancelled",
      },
      where: {
        id: cancellableSelection.id,
        shop,
      },
    });

    await closeOpenRecoveriesForCancelledSelection({
      selectionId: cancellableSelection.id,
    });

    return redirect("/app/subscriptions?cancelSuccess=1");
  }

  if (intent !== "simulateNextSubscriptionOrder") {
    return redirect("/app/subscriptions");
  }

  if (!isSubscriptionTestActionsEnabled()) {
    return redirectWithBillingError(
      "Actions de test désactivées en production.",
    );
  }

  const selection = await db.subscriptionMealSelection.findFirst({
    where: {
      active: true,
      id: selectionId,
      shop,
      status: "active",
    },
  });

  if (!selection?.selectedMeals) {
    return redirect("/app/subscriptions?error=no_meals");
  }

  const selectedMeals = getSelectedMealsFromJson(selection.selectedMeals);

  if (selectedMeals.length === 0) {
    return redirect("/app/subscriptions?error=no_meals");
  }

  const firstOrder = await db.boxOrder.findFirst({
    where: {
      shop,
      shopifyOrderId: selection.shopifyOrderId,
    },
  });

  const now = Date.now();
  const shopifyOrderId = `simulated_${selection.id}_${now}`;
  const shopifyOrderName = `SIM-${new Date(now)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ")}`;
  const rawOrder = {
    message:
      "Simulated renewal order for testing. No Shopify order was created.",
    simulated: true,
    subscriptionSelectionId: selection.id,
    type: "subscription_renewal_test",
  } as Prisma.InputJsonValue;

  await db.boxOrder.create({
    data: {
      boxTitle: selection.boxTitle,
      customerEmail: selection.customerEmail,
      customerName: firstOrder?.customerName ?? null,
      financialStatus: "simulated",
      fulfillmentStatus: "unfulfilled",
      isSubscriptionRenewal: true,
      mealsCount: selection.mealsCount,
      orderType: "Abonnement hebdomadaire",
      rawOrder,
      selectedMeals: selection.selectedMeals as Prisma.InputJsonValue,
      selectedMealsSource: "subscription_future_selection",
      shop,
      shopifyOrderId,
      shopifyOrderName,
      simulated: true,
      subscriptionSelectionId: selection.id,
      subscriptionContractId: selection.subscriptionContractId,
    },
  });

  return redirect("/app/orders?simulated=1");
};
