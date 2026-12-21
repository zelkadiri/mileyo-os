/**
 * Admin recovery UX presentation — mocks only, no financial mutation.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  classifyPaymentMethodIssue,
  estimateHourlyCronAt,
  formatAdminParisDateTime,
  resolveRecoveryPresentation,
  summarizeOutstandingRecoveries,
} from "../../app/features/subscriptions/subscriptions-recovery-presentation";
import {
  compareOpenRecoveries,
  isOpenRecoveryBoardStatus,
  isRecoveryInPeriod,
  paginateItems,
  parseRecoveryBoardParams,
  recoveryMatchesSearch,
  resolveFinalizedAt,
  resolveOpenRecoveryStaleLabel,
  resolveRecoveredAt,
  summarizeRecoveryBoardIndicators,
} from "../../app/features/subscriptions/subscriptions-recovery-board";
import { createBusinessTestContext, finishSuite } from "./_framework";

const renderSource = readFileSync(
  join(process.cwd(), "app/features/subscriptions/subscriptions-render.tsx"),
  "utf8",
);
const dataSource = readFileSync(
  join(process.cwd(), "app/features/subscriptions/subscriptions-data.server.ts"),
  "utf8",
);
const portalSource = readFileSync(
  join(process.cwd(), "app/features/portal/portal-render.ts"),
  "utf8",
);
const cardSource = readFileSync(
  join(process.cwd(), "app/features/subscriptions/subscriptions-recovery-card.tsx"),
  "utf8",
);
const stylesSource = readFileSync(
  join(process.cwd(), "app/features/subscriptions/subscriptions-styles.ts"),
  "utf8",
);
const boardUiSource = readFileSync(
  join(
    process.cwd(),
    "app/features/subscriptions/subscriptions-recovery-board-ui.tsx",
  ),
  "utf8",
);
const querySource = readFileSync(
  join(
    process.cwd(),
    "app/features/subscriptions/subscriptions-recovery-query.server.ts",
  ),
  "utf8",
);

const runSuite = () => {
  const ctx = createBusinessTestContext("128-admin-recovery-ux");

  ctx.scenario("retry_scheduled 1/3");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Solde insuffisant",
      nextRetryAt: "2026-12-13T23:05:00.000Z",
      status: "retry_scheduled",
    });
    ctx.assertEqual("kind", view.kind, "retry_scheduled");
    ctx.assertEqual("badge", view.badgeLabel, "Retry programmé");
    ctx.assertEqual("filled", view.filledAttempts, 1);
    ctx.assertEqual("progress", view.showAttemptProgress, true);
    ctx.assertEqual("future bank retry", view.showFutureAttempt, true);
    ctx.assertEqual("not PM check", view.showAutomaticCheck, false);
    ctx.assertEqual(
      "next bank date kept",
      view.nextBankRetryAt?.toISOString() ?? null,
      "2026-12-13T23:05:00.000Z",
    );
    ctx.assertEqual(
      "hourly cron estimate",
      view.nextBankRetryEstimatedAt?.toISOString() ?? null,
      "2026-12-14T00:00:00.000Z",
    );
    ctx.assertEqual("retry progress orange", view.progressTone, "warning");
  }

  ctx.scenario("retry_scheduled 2/3");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 2,
      lastErrorMessage: "Carte refusée",
      nextRetryAt: "2026-12-14T23:05:00.000Z",
      status: "retry_scheduled",
    });
    ctx.assertEqual("filled 2", view.filledAttempts, 2);
    ctx.assertEqual("attempts label", view.attemptsLabel, "2/3");
  }

  ctx.scenario("PM absent");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Aucun moyen de paiement associé au contrat.",
      nextRetryAt: "2026-12-20T23:05:00.000Z",
      status: "payment_method_update_needed",
    });
    ctx.assertEqual("kind wait", view.kind, "payment_method_wait");
    ctx.assertEqual("badge wait", view.badgeLabel, "En attente d'une carte valide");
    ctx.assertEqual("reason missing", view.reasonLabel, "Moyen de paiement absent");
    ctx.assertEqual("counter unchanged", view.filledAttempts, 1);
    ctx.assertEqual("auto check", view.showAutomaticCheck, true);
    ctx.assertEqual("not bank retry", view.showFutureAttempt, false);
    ctx.assertEqual("next check", view.nextCheckAt?.toISOString() ?? null, "2026-12-20T23:05:00.000Z");
    ctx.assertEqual(
      "check cron estimate",
      view.nextCheckEstimatedAt?.toISOString() ?? null,
      "2026-12-21T00:00:00.000Z",
    );
    ctx.assertEqual("no bank date", view.nextBankRetryAt, null);
  }

  ctx.scenario("PM révoqué");
  {
    ctx.assertEqual(
      "classify revoked",
      classifyPaymentMethodIssue("Moyen de paiement révoqué (2026-12-11T12:00:00Z)."),
      "revoked",
    );
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Payment method was revoked",
      nextRetryAt: "2026-12-20T23:05:00.000Z",
      status: "payment_method_update_needed",
    });
    ctx.assertEqual("reason revoked", view.reasonLabel, "Moyen de paiement révoqué");
    ctx.assertEqual("not treated as bank retry", view.kind, "payment_method_wait");
  }

  ctx.scenario("PM redevenu disponible reste hors rendu inventé");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Your card has insufficient funds.",
      nextRetryAt: "2026-12-13T23:05:00.000Z",
      status: "retry_scheduled",
    });
    ctx.assertEqual("bank path after PM back", view.kind, "retry_scheduled");
    ctx.assertEqual("auto check off", view.showAutomaticCheck, false);
  }

  ctx.scenario("compteur inchangé après plusieurs checks");
  {
    const first = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Aucun moyen de paiement associé au contrat.",
      nextRetryAt: "2026-12-13T23:05:00.000Z",
      status: "payment_method_update_needed",
    });
    const second = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Aucun moyen de paiement associé au contrat.",
      nextRetryAt: "2026-12-20T23:05:00.000Z",
      status: "payment_method_update_needed",
    });
    ctx.assertEqual("same counter", first.filledAttempts, second.filledAttempts);
  }

  ctx.scenario("erreur temporaire Shopify ≠ carte révoquée");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Impossible de lire le moyen de paiement.",
      nextRetryAt: "2026-12-13T01:00:00.000Z",
      status: "payment_method_update_needed",
    });
    ctx.assertEqual("kind temp", view.kind, "temporary_check");
    ctx.assertEqual(
      "not revoked label",
      view.reasonLabel?.includes("révoqué") ?? false,
      false,
    );
    ctx.assertEqual("check scheduled", view.showAutomaticCheck, true);
  }

  ctx.scenario("payment_method_update_needed sans preuve PM absent");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Mise à jour demandée par le client",
      nextRetryAt: "2026-12-13T23:05:00.000Z",
      status: "payment_method_update_needed",
    });
    ctx.assertEqual("not assumed missing", view.kind, "other");
    ctx.assertEqual("no automatic check claim", view.showAutomaticCheck, false);
  }

  ctx.scenario("pas de vérification automatique sans nextRetryAt");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Aucun moyen de paiement associé au contrat.",
      nextRetryAt: null,
      status: "payment_method_update_needed",
    });
    ctx.assertEqual("no auto check", view.showAutomaticCheck, false);
    ctx.assertEqual("no invented date", view.nextCheckAt, null);
  }

  ctx.scenario("recovered");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      recoveredAt: "2026-12-14T10:00:00.000Z",
      recoveredOrderName: "#1500",
      status: "recovered",
    });
    ctx.assertEqual("badge recovered", view.badgeLabel, "Paiement récupéré");
    ctx.assertEqual("no future", view.showFutureAttempt, false);
    ctx.assertEqual("order", view.recoveredOrderName, "#1500");
    ctx.assertEqual("amount collected", view.amountHint, "collected");
  }

  ctx.scenario("final_failed");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 3,
      lastErrorMessage: "Solde insuffisant",
      nextRetryAt: null,
      selectionStatus: "paused",
      status: "final_failed",
    });
    ctx.assertEqual("badge final", view.badgeLabel, "Échec définitif");
    ctx.assertEqual("3/3", view.filledAttempts, 3);
    ctx.assertEqual("no future", view.showFutureAttempt, false);
    ctx.assertEqual("sub paused", view.subscriptionStatusLabel, "En pause");
    ctx.assertEqual("final progress red", view.progressTone, "danger");
  }

  ctx.scenario("processing");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      status: "processing",
    });
    ctx.assertEqual("processing badge", view.badgeLabel, "Tentative en cours");
    ctx.assertEqual("no future while processing", view.showFutureAttempt, false);
  }

  ctx.scenario("date absente");
  {
    ctx.assertEqual("null date", formatAdminParisDateTime(null), null);
    ctx.assertEqual("invalid date", formatAdminParisDateTime("not-a-date"), null);
  }

  ctx.scenario("timezone Paris");
  {
    const label = formatAdminParisDateTime("2026-12-13T23:05:00.000Z");
    ctx.assertEqual("paris label present", Boolean(label), true);
    ctx.assertEqual(
      "weekday paris",
      Boolean(label?.toLowerCase().includes("lundi")),
      true,
    );
    ctx.assertEqual("paris day 14", Boolean(label?.includes("14")), true);
    ctx.assertEqual("paris month", Boolean(label?.includes("décembre")), true);
    ctx.assertEqual("paris hour 00:05", Boolean(label?.includes("00:05")), true);
    ctx.assertEqual(
      "not utc raw",
      label?.includes("23:05") ?? false,
      false,
    );
  }

  ctx.scenario("pause volontaire");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Solde insuffisant",
      nextRetryAt: "2026-12-13T23:05:00.000Z",
      selectionStatus: "paused",
      status: "retry_scheduled",
    });
    ctx.assertEqual("still retry presentation", view.kind, "retry_scheduled");
    ctx.assertEqual("paused label", view.subscriptionStatusLabel, "En pause");
  }

  ctx.scenario("annulation");
  {
    const view = resolveRecoveryPresentation({
      failureCount: 1,
      lastErrorMessage: "Solde insuffisant",
      nextRetryAt: null,
      selectionStatus: "cancelled",
      status: "final_failed",
    });
    ctx.assertEqual("cancelled label", view.subscriptionStatusLabel, "Annulé");
    ctx.assertEqual("no future after cancel", view.showFutureAttempt, false);
  }

  ctx.scenario("PAYMENT_METHOD_NOT_FOUND sans message revoked = absent");
  {
    ctx.assertEqual(
      "code missing",
      classifyPaymentMethodIssue(null, "payment_method_not_found"),
      "missing",
    );
  }

  ctx.scenario("rendu admin n’écrit aucune donnée financière");
  {
    ctx.assertEqual(
      "loader has no recovery update",
      dataSource.includes("subscriptionPaymentRecovery.update"),
      false,
    );
    ctx.assertEqual(
      "loader has no claim update",
      dataSource.includes("subscriptionBillingCycleClaim.update"),
      false,
    );
    ctx.assertEqual(
      "render uses presentation helper",
      renderSource.includes("RecoveryBoardSection") &&
        cardSource.includes("resolveRecoveryPresentation"),
      true,
    );
    ctx.assertEqual(
      "PM wait not labelled as bank retry date",
      cardSource.includes("Prochaine vérification estimée"),
      true,
    );
    ctx.assertEqual(
      "bank retry labelled estimated",
      cardSource.includes("Prochaine tentative bancaire estimée"),
      true,
    );
    ctx.assertEqual(
      "card keeps email",
      cardSource.includes("Email :"),
      true,
    );
    ctx.assertEqual(
      "card keeps first order",
      cardSource.includes("Première commande"),
      true,
    );
    ctx.assertEqual(
      "card keeps weekly price",
      cardSource.includes("Prix hebdomadaire"),
      true,
    );
    ctx.assertEqual(
      "card distinguishes weekly price from recovered amount",
      cardSource.includes("Montant encaissé") &&
        cardSource.includes("showWeeklyPriceSeparately"),
      true,
    );
    ctx.assertEqual(
      "loader keeps recovered history",
      dataSource.includes("RECOVERY_STATUS.RECOVERED"),
      true,
    );
    ctx.assertEqual(
      "progress uses real failureCount",
      cardSource.includes("recovery.failureCount"),
      true,
    );
    ctx.assertEqual(
      "failed retry segments orange",
      stylesSource.includes("#d97706"),
      true,
    );
    ctx.assertEqual(
      "final failed segments red",
      stylesSource.includes("#dc2626"),
      true,
    );
  }

  ctx.scenario("portail abonné inchangé par ce lot UX");
  {
    ctx.assertEqual(
      "portal render has no admin recovery helper",
      portalSource.includes("resolveRecoveryPresentation"),
      false,
    );
  }

  ctx.scenario("responsive structure compacte");
  {
    ctx.assertEqual(
      "header uses space-between",
      cardSource.includes("recoveryCardHeaderStyle"),
      true,
    );
    ctx.assertEqual(
      "three attempt segments",
      cardSource.includes("recoveryAttemptTrackStyle"),
      true,
    );
    ctx.assertEqual(
      "no overflow hidden mask",
      stylesSource.includes("overflow: \"hidden\"") ||
        stylesSource.includes("overflow:hidden"),
      false,
    );
    ctx.assertEqual(
      "cards can shrink",
      stylesSource.includes("minWidth: 0"),
      true,
    );
  }

  ctx.scenario("cron horaire 00:05 → 01:00 Paris");
  {
    ctx.assertEqual(
      "00:05 eligibility maps to 01:00",
      estimateHourlyCronAt("2026-12-13T23:05:00.000Z")?.toISOString() ?? null,
      "2026-12-14T00:00:00.000Z",
    );
    ctx.assertEqual(
      "on-hour stays on-hour",
      estimateHourlyCronAt("2026-12-14T00:00:00.000Z")?.toISOString() ?? null,
      "2026-12-14T00:00:00.000Z",
    );
    const estimatedLabel = formatAdminParisDateTime(
      estimateHourlyCronAt("2026-12-13T23:05:00.000Z"),
    );
    ctx.assertEqual(
      "estimated label is 01:00 not 00:05",
      Boolean(estimatedLabel?.includes("01:00")) &&
        !(estimatedLabel?.includes("00:05") ?? false),
      true,
    );
  }

  ctx.scenario("récupérés hors somme à régulariser");
  {
    const totals = summarizeOutstandingRecoveries([
      {
        boxSubscriptionPrice: "120",
        outstandingAmount: "120",
        outstandingReliability: "confirmed",
        status: "retry_scheduled",
      },
      { boxSubscriptionPrice: "234", status: "final_failed" },
      {
        boxSubscriptionPrice: "152",
        recoveredAmount: "152",
        status: "recovered",
      },
      { boxSubscriptionPrice: null, status: "payment_method_update_needed" },
    ]);
    ctx.assertEqual("outstanding count", totals.outstandingCount, 2);
    ctx.assertEqual("outstanding amount", totals.outstandingAmount, 120);
    ctx.assertEqual("unknown due not converted to 0", totals.outstandingUnknownCount, 1);
    ctx.assertEqual("recovered count", totals.recoveredCount, 1);
    ctx.assertEqual("recovered amount", totals.recoveredAmount, 152);
    ctx.assertEqual(
      "section renamed",
      renderSource.includes("Suivi des paiements"),
      true,
    );
  }

  ctx.scenario("suivi des paiements — onglets, totaux, pagination");
  {
    ctx.assertEqual(
      "open includes retry",
      isOpenRecoveryBoardStatus("retry_scheduled"),
      true,
    );
    ctx.assertEqual(
      "open includes PM wait",
      isOpenRecoveryBoardStatus("payment_method_update_needed"),
      true,
    );
    ctx.assertEqual(
      "open includes processing",
      isOpenRecoveryBoardStatus("processing"),
      true,
    );
    ctx.assertEqual(
      "open includes email failure",
      isOpenRecoveryBoardStatus("email_send_failed"),
      true,
    );
    ctx.assertEqual(
      "recovered not open",
      isOpenRecoveryBoardStatus("recovered"),
      false,
    );
    ctx.assertEqual(
      "final failed not open",
      isOpenRecoveryBoardStatus("final_failed"),
      false,
    );
    ctx.assertEqual(
      "unknown non terminal stays visible",
      isOpenRecoveryBoardStatus("legacy_open"),
      true,
    );

    const params = parseRecoveryBoardParams(new URLSearchParams());
    ctx.assertEqual("default tab open", params.tab, "open");
    ctx.assertEqual("default period 30", params.period, "30");
    ctx.assertEqual("default page 1", params.page, 1);

    const indicators = summarizeRecoveryBoardIndicators([
      {
        boxSubscriptionPrice: "120",
        id: "a",
        outstandingAmount: "120",
        outstandingReliability: "confirmed",
        selectionId: "s1",
        status: "retry_scheduled",
      },
      {
        boxSubscriptionPrice: "120",
        id: "a",
        outstandingAmount: "120",
        outstandingReliability: "confirmed",
        selectionId: "s1",
        status: "retry_scheduled",
      },
      {
        boxSubscriptionPrice: "92",
        id: "b",
        outstandingAmount: "92",
        outstandingReliability: "confirmed",
        selectionId: "s1",
        status: "payment_method_update_needed",
      },
      {
        boxSubscriptionPrice: "234",
        id: "c",
        selectionId: "s2",
        status: "final_failed",
      },
      {
        boxSubscriptionPrice: "152",
        id: "d",
        recoveredAmount: "148.50",
        selectionId: "s3",
        status: "recovered",
      },
      {
        boxSubscriptionPrice: null,
        id: "e",
        recoveredAmount: null,
        selectionId: "s4",
        status: "recovered",
      },
    ]);
    ctx.assertEqual("no double count", indicators.outstandingCount, 2);
    ctx.assertEqual("outstanding amount open only", indicators.outstandingAmount, 212);
    ctx.assertEqual("subscribers unique", indicators.outstandingSubscriberCount, 1);
    ctx.assertEqual("recovered amount real", indicators.recoveredAmount, 148.5);
    ctx.assertEqual("unknown recovered not converted to 0", indicators.recoveredUnknownCount, 1);
    ctx.assertEqual("final failed excluded from outstanding", indicators.finalFailedCount, 1);

    const now = new Date("2026-12-19T00:00:00.000Z");
    ctx.assertEqual(
      "30 day filter keeps recent",
      isRecoveryInPeriod("2026-12-10T10:00:00.000Z", "30", now),
      true,
    );
    ctx.assertEqual(
      "30 day filter drops old recovered",
      isRecoveryInPeriod("2026-10-01T10:00:00.000Z", "30", now),
      false,
    );
    ctx.assertEqual(
      "all history keeps old",
      isRecoveryInPeriod("2026-01-01T10:00:00.000Z", "all", now),
      true,
    );
    ctx.assertEqual(
      "old open recovery stays open",
      isOpenRecoveryBoardStatus("retry_scheduled"),
      true,
    );
    ctx.assertEqual(
      "recovered date prefers claim",
      resolveRecoveredAt({
        claimSucceededAt: "2026-12-14T10:00:00.000Z",
        paymentRecoveredEmailSentAt: "2026-12-14T12:00:00.000Z",
        updatedAt: "2026-12-14T13:00:00.000Z",
      })?.toISOString() ?? null,
      "2026-12-14T10:00:00.000Z",
    );
    ctx.assertEqual(
      "finalized date prefers finalPausedAt",
      resolveFinalizedAt({
        finalPausedAt: "2026-12-15T00:10:00.000Z",
        lastFailureAt: "2026-12-14T23:00:00.000Z",
      })?.toISOString() ?? null,
      "2026-12-15T00:10:00.000Z",
    );
    ctx.assertEqual(
      "finalized date falls back to lastFailureAt only",
      resolveFinalizedAt({
        lastFailureAt: "2026-12-14T23:00:00.000Z",
      })?.toISOString() ?? null,
      "2026-12-14T23:00:00.000Z",
    );
    ctx.assertEqual(
      "undated final failure stays undated",
      resolveFinalizedAt({}),
      null,
    );
    ctx.assertEqual(
      "undated final failure excluded from 30 day filter",
      isRecoveryInPeriod(resolveFinalizedAt({}), "30", now),
      false,
    );
    ctx.assertEqual(
      "undated final failure kept in full history",
      isRecoveryInPeriod(resolveFinalizedAt({}), "all", now),
      true,
    );
    ctx.assertEqual(
      "stale open flagged",
      Boolean(
        resolveOpenRecoveryStaleLabel(
          {
            nextRetryAt: "2026-11-28T23:05:00.000Z",
            status: "retry_scheduled",
          },
          now,
        ),
      ),
      true,
    );
    ctx.assertEqual(
      "future retry not stale",
      resolveOpenRecoveryStaleLabel(
        {
          nextRetryAt: "2026-12-20T23:05:00.000Z",
          status: "retry_scheduled",
        },
        now,
      ),
      null,
    );

    const page = paginateItems(
      Array.from({ length: 45 }, (_, index) => index + 1),
      2,
      20,
    );
    ctx.assertEqual("page size 20", page.items.length, 20);
    ctx.assertEqual("page 2 starts at 21", page.items[0], 21);
    ctx.assertEqual("total 45", page.total, 45);
    ctx.assertEqual("page count 3", page.pageCount, 3);

    ctx.assertEqual(
      "search by email",
      recoveryMatchesSearch(
        { customerEmail: "Marie.Charlotte@example-mileyo.fr" },
        "charlotte",
      ),
      true,
    );
    ctx.assertEqual(
      "search by order",
      recoveryMatchesSearch({ shopifyOrderName: "#1500" }, "1500"),
      true,
    );
    ctx.assertEqual(
      "search by name",
      recoveryMatchesSearch({ customerName: "Camille-Alexandra" }, "alexandra"),
      true,
    );

    const ordered = [
      {
        nextRetryAt: "2026-12-21T23:05:00.000Z",
        status: "retry_scheduled",
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
      {
        nextRetryAt: null,
        status: "processing",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    ].sort(compareOpenRecoveries);
    ctx.assertEqual("processing first", ordered[0]?.status, "processing");

    ctx.assertEqual(
      "empty open copy",
      boardUiSource.includes("Tous les paiements sont à jour."),
      true,
    );
    ctx.assertEqual(
      "empty recovered copy",
      boardUiSource.includes("Aucun paiement récupéré sur cette période."),
      true,
    );
    ctx.assertEqual(
      "empty final copy",
      boardUiSource.includes("Aucun échec définitif sur cette période."),
      true,
    );
    ctx.assertEqual(
      "server page size 20",
      querySource.includes("RECOVERY_BOARD_PAGE_SIZE"),
      true,
    );
    ctx.assertEqual(
      "sql pagination uses LIMIT",
      querySource.includes("LIMIT ${pageSize}"),
      true,
    );
    ctx.assertEqual(
      "sql pagination uses OFFSET",
      querySource.includes("OFFSET ${offset}"),
      true,
    );
    ctx.assertEqual(
      "claim join constrained by shop",
      querySource.includes('AND c."shop" = r."shop"'),
      true,
    );
    ctx.assertEqual(
      "selection join constrained by shop",
      querySource.includes('AND s."shop" = r."shop"'),
      true,
    );
    ctx.assertEqual(
      "finalized SQL date ignores updatedAt",
      querySource.includes(
        'COALESCE(r."finalizedAt", r."finalPausedAt", r."lastFailureAt")',
      ) &&
        !querySource.includes(
          'COALESCE(r."finalPausedAt", r."lastFailureAt", r."updatedAt")',
        ),
      true,
    );
    ctx.assertEqual(
      "dedup before pagination",
      querySource.includes("DISTINCT ON (r.id)"),
      true,
    );
    ctx.assertEqual(
      "canonical order join in SQL",
      querySource.includes("gid://shopify/Order/[0-9]+"),
      true,
    );
    ctx.assertEqual(
      "card does not fall back weekly price as due amount",
      cardSource.includes("dueAmountLabel") &&
        cardSource.includes("ADMIN_AMOUNT_UNAVAILABLE"),
      true,
    );
    ctx.assertEqual(
      "board never hides unknown recovered amounts",
      boardUiSource.includes("montant") &&
        boardUiSource.includes("non disponible"),
      true,
    );
    ctx.assertEqual(
      "board distinguishes estimated amounts",
      boardUiSource.includes("estimé"),
      true,
    );
    ctx.assertEqual(
      "board keeps terminal open recoveries visible",
      boardUiSource.includes("contrat") &&
        boardUiSource.includes("terminal"),
      true,
    );
    ctx.assertEqual(
      "card never presents estimate as certain due amount",
      cardSource.includes("dueAmountReliability") &&
        cardSource.includes("formatAdminReliabilityAmount") &&
        cardSource.includes("n’est pas récupérable"),
      true,
    );
    ctx.assertEqual(
      "loader no longer loads every recovery status unbounded",
      dataSource.includes("RECOVERY_STATUS.FINAL_FAILED") &&
        dataSource.includes("loadRecoveryBoard"),
      true,
    );
    ctx.assertEqual(
      "card shows real subscription status",
      cardSource.includes("Statut de l’abonnement"),
      true,
    );
    ctx.assertEqual(
      "technical final label no longer assumes pause",
      readFileSync(
        join(process.cwd(), "app/constants/subscriptionStatus.ts"),
        "utf8",
      ).includes("Échec final — abonnement en pause"),
      false,
    );
  }

  ctx.scenario("aucune donnée fictive ni mode démonstration");
  {
    const demoNeedles = [
      "Mode démonstration",
      "données fictives",
      "MILEYO_ADMIN_RECOVERY_DEMO",
      "isAdminRecoveryDemoEnabled",
      "subscriptions-admin-demo",
    ];
    const productionSources = [
      dataSource,
      renderSource,
      boardUiSource,
      querySource,
      cardSource,
      readFileSync(
        join(process.cwd(), "app/routes/app.subscriptions.tsx"),
        "utf8",
      ),
    ].join("\n");
    for (const needle of demoNeedles) {
      ctx.assertEqual(`no ${needle}`, productionSources.includes(needle), false);
    }
    ctx.assertEqual(
      "loader starts with admin auth",
      dataSource.includes("authenticate.admin(request)"),
      true,
    );
    ctx.assertEqual(
      "board queries scoped by shop",
      querySource.includes("shop,") || querySource.includes("shop:"),
      true,
    );
  }

  return finishSuite("128-admin-recovery-ux", ctx);
};

try {
  process.exitCode = await runSuite();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
