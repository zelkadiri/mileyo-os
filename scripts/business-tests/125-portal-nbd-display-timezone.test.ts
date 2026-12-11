/**
 * Business regression — portal NBD display (timezone + pause presentation).
 *
 * 1) NBD instants are UTC (Saturday 00:05 Europe/Paris) — format in Paris.
 * 2) Paused must not announce a next charge date (Suspendu + pause copy).
 * Does not touch billing, cron, NBD writers, or Shopify contracts.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SUBSCRIPTION_OBJECTIVE } from "../../app/constants/subscriptionObjective";
import { SUBSCRIPTION_CYCLE_TIMEZONE } from "../../app/constants/subscriptionCycle";
import {
  formatFrenchDate,
  formatFrenchDateTime,
  PORTAL_PAUSED_BILLING_MESSAGE,
  PORTAL_PAUSED_BILLING_VALUE,
  PORTAL_PAUSED_DELIVERY_NONE_VALUE,
  PORTAL_PAUSED_RESUME_HINT,
  resolveConfirmedPaidBoxOrderDeliveryDate,
  resolvePortalPausedDisplayDeliveryDate,
  shouldAnnouncePortalNextBillingDate,
  shouldShowPortalPausedHeroDeliveryDate,
} from "../../app/features/portal/portal-formatters";
import { renderPortal } from "../../app/features/portal/portal-render";
import type {
  PortalBoxProduct,
  PortalHistoryOrder,
  PortalSelection,
  PortalTerminalSelection,
} from "../../app/features/portal/portal-types";
import { formatPaymentEmailDateTime } from "../../app/services/email/payment-email.server";
import { formatSubscriptionEmailDateTime } from "../../app/services/email/subscription-email.server";
import {
  createBusinessTestContext,
  finishSuite,
} from "./_framework";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "../..");

const readSource = (relativePath: string) =>
  readFileSync(join(repoRoot, relativePath), "utf8");

/** Winter: Friday 23:05 UTC = Saturday 00:05 Europe/Paris. */
const WINTER_NBD_ISO = "2026-12-11T23:05:00.000Z";
const WINTER_EXPECTED = "12 décembre 2026";

/** Summer (CEST): Friday 22:05 UTC = Saturday 00:05 Europe/Paris. */
const SUMMER_NBD_ISO = "2027-07-02T22:05:00.000Z";
const SUMMER_EXPECTED = "3 juillet 2027";

const SUPPORT = {
  href: "https://support.example/chat",
  isConfigured: true,
  label: "Contacter Mileyo",
};

const sampleBox = (): PortalBoxProduct => ({
  imageAlt: "Box 10 repas",
  imageUrl: null,
  mealCount: 10,
  objective: SUBSCRIPTION_OBJECTIVE.BULK,
  price: "96.33",
  title: "Box 10 repas",
  variantId: "gid://shopify/ProductVariant/10",
});

const baseSelection = (
  overrides: Partial<PortalSelection> & { id: string },
): PortalSelection => ({
  boxChangeAppliesNextCycle: false,
  boxChangeBlocked: false,
  boxChangeBlockedReason: null,
  boxSubscriptionPrice: "96.33",
  boxTitle: "Box 10 repas",
  createdAt: "2026-08-01T10:00:00.000Z",
  currentVariantId: "gid://shopify/ProductVariant/10",
  deliveryAddress: {
    address: null,
    blockKind: null,
    blockMessage: null,
    editable: false,
  },
  deliveryCutoff: {
    deadlineLabel: null,
    isKnown: false,
    isPassed: false,
  },
  forecastCycles: [],
  mealsCount: 10,
  modificationBlocked: false,
  modificationBlockedReason: null,
  subscriptionControlBlocked: false,
  subscriptionControlBlockedReason: null,
  nextBillingDate: WINTER_NBD_ISO,
  nextScheduledDeliveryDate: "2026-12-17",
  objective: SUBSCRIPTION_OBJECTIVE.BULK,
  objectiveLabel: "Prise de masse",
  paymentUpdateAvailable: false,
  paymentUpdateUnavailableReason: "unsupported",
  pendingBoxChange: null,
  portalState: "active",
  preferredDeliveryWeekday: 4,
  recovery: null,
  resumeBlockedMessage: null,
  resumeRequiresPayment: false,
  selectedMeals: ["Poulet"],
  shopifyOrderName: "#2001",
  status: "active",
  subscriptionContractId: "gid://shopify/SubscriptionContract/2001",
  ...overrides,
});

const withHostTz = <T>(tz: string, fn: () => T): T => {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = previous;
    }
  }
};

const weekdayInParis = (iso: string) =>
  new Date(iso).toLocaleDateString("fr-FR", {
    timeZone: SUBSCRIPTION_CYCLE_TIMEZONE,
    weekday: "long",
  });

const runSuite = async () => {
  const ctx = createBusinessTestContext("125-portal-nbd-display-timezone");

  const formattersSource = readSource(
    "app/features/portal/portal-formatters.ts",
  );
  const portalRenderSource = readSource(
    "app/features/portal/portal-render.ts",
  );
  const portalActionsSource = readSource(
    "app/features/portal/portal-actions.server.ts",
  );
  const billingWorkerSource = readSource(
    "app/services/subscriptionBillingWorker.server.ts",
  );
  const nbdAdvanceSource = readSource(
    "app/services/subscriptionBillingNbdAdvance.server.ts",
  );
  const cycleBillingSource = readSource(
    "app/utils/subscriptionCycleBilling.ts",
  );

  ctx.scenario("Source: formatters pin Europe/Paris for instants");
  ctx.assertTrue(
    "formatFrenchDate imports SUBSCRIPTION_CYCLE_TIMEZONE",
    formattersSource.includes("SUBSCRIPTION_CYCLE_TIMEZONE"),
  );
  ctx.assertTrue(
    "formatFrenchDate uses Europe/Paris via cycle constant",
    formattersSource.includes("timeZone: SUBSCRIPTION_CYCLE_TIMEZONE"),
  );
  ctx.assertTrue(
    "calendar YYYY-MM-DD path uses timeZone UTC (no instant shift)",
    formattersSource.includes('timeZone: "UTC"'),
  );

  ctx.scenario("Hiver — instant UTC → samedi Paris");
  ctx.assertEqual(
    "winter NBD weekday in Paris is samedi",
    weekdayInParis(WINTER_NBD_ISO),
    "samedi",
  );
  for (const hostTz of ["UTC", "America/New_York", "Europe/Paris", "Asia/Tokyo"]) {
    const label = withHostTz(hostTz, () => formatFrenchDate(WINTER_NBD_ISO));
    ctx.assertEqual(
      `winter NBD under host TZ=${hostTz}`,
      label,
      WINTER_EXPECTED,
    );
  }

  ctx.scenario("Été — instant UTC → samedi Paris");
  ctx.assertEqual(
    "summer NBD weekday in Paris is samedi",
    weekdayInParis(SUMMER_NBD_ISO),
    "samedi",
  );
  for (const hostTz of ["UTC", "America/New_York", "Europe/Paris"]) {
    const label = withHostTz(hostTz, () => formatFrenchDate(SUMMER_NBD_ISO));
    ctx.assertEqual(
      `summer NBD under host TZ=${hostTz}`,
      label,
      SUMMER_EXPECTED,
    );
  }

  ctx.scenario("Dates calendaires YYYY-MM-DD inchangées");
  ctx.assertEqual(
    "calendar Thursday stays Thursday civil day",
    formatFrenchDate("2026-12-17"),
    "17 décembre 2026",
  );
  ctx.assertEqual(
    "calendar date under TZ=UTC unchanged",
    withHostTz("UTC", () => formatFrenchDate("2026-12-17")),
    "17 décembre 2026",
  );
  ctx.assertEqual(
    "calendar date under America/New_York unchanged",
    withHostTz("America/New_York", () => formatFrenchDate("2026-12-17")),
    "17 décembre 2026",
  );

  ctx.scenario("Date absente / invalide");
  ctx.assertEqual("empty string → empty", formatFrenchDate(""), "");
  ctx.assertEqual("whitespace → empty", formatFrenchDate("   "), "");
  ctx.assertEqual("invalid ISO → empty", formatFrenchDate("not-a-date"), "");
  ctx.assertEqual(
    "invalid datetime → empty",
    formatFrenchDateTime("not-a-date"),
    "",
  );

  ctx.scenario("Helpers — annonce NBD / livraison pause");
  ctx.assertTrue(
    "active announces NBD",
    shouldAnnouncePortalNextBillingDate("active"),
  );
  ctx.assertFalse(
    "paused does not announce NBD",
    shouldAnnouncePortalNextBillingDate("paused"),
  );
  ctx.assertFalse(
    "resume_processing does not announce NBD",
    shouldAnnouncePortalNextBillingDate("resume_processing"),
  );
  ctx.assertFalse(
    "paused without BoxOrder-backed date hides hero delivery",
    shouldShowPortalPausedHeroDeliveryDate({
      nextScheduledDeliveryDate: null,
      portalState: "paused",
    }),
  );
  ctx.assertTrue(
    "paused with BoxOrder-backed date shows hero delivery",
    shouldShowPortalPausedHeroDeliveryDate({
      nextScheduledDeliveryDate: "2026-12-10",
      portalState: "paused",
    }),
  );
  ctx.assertEqual(
    "paused display uses BoxOrder date only",
    resolvePortalPausedDisplayDeliveryDate({
      confirmedBoxOrderDeliveryDate: "2026-12-10",
      effectiveDeliveryDate: "2026-12-17",
      portalState: "paused",
    }),
    "2026-12-10",
  );
  ctx.assertNull(
    "paused without BoxOrder hides projected future (cutoff irrelevant)",
    resolvePortalPausedDisplayDeliveryDate({
      confirmedBoxOrderDeliveryDate: null,
      effectiveDeliveryDate: "2026-12-17",
      portalState: "paused",
    }),
  );
  ctx.assertEqual(
    "active display keeps effective delivery",
    resolvePortalPausedDisplayDeliveryDate({
      confirmedBoxOrderDeliveryDate: null,
      effectiveDeliveryDate: "2026-12-17",
      portalState: "active",
    }),
    "2026-12-17",
  );

  ctx.scenario("BoxOrder — paid / unpaid / cancelled (preuve métier)");
  ctx.assertEqual(
    "paid BoxOrder unlocks delivery date",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: null,
      financialStatus: "paid",
      scheduledDeliveryDate: "2026-12-17",
      simulated: false,
    }),
    "2026-12-17",
  );
  ctx.assertEqual(
    "complimentary BoxOrder unlocks kitchen delivery",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: null,
      financialStatus: "complimentary",
      scheduledDeliveryDate: "2026-12-17",
      simulated: false,
    }),
    "2026-12-17",
  );
  ctx.assertNull(
    "unpaid BoxOrder does not unlock delivery",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: null,
      financialStatus: "pending",
      scheduledDeliveryDate: "2026-12-17",
      simulated: false,
    }),
  );
  ctx.assertNull(
    "null financialStatus BoxOrder does not unlock delivery",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: null,
      financialStatus: null,
      scheduledDeliveryDate: "2026-12-17",
      simulated: false,
    }),
  );
  ctx.assertNull(
    "cancelled BoxOrder does not unlock delivery",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: "2026-12-10T10:00:00.000Z",
      financialStatus: "paid",
      scheduledDeliveryDate: "2026-12-17",
      simulated: false,
    }),
  );
  ctx.assertNull(
    "simulated BoxOrder does not unlock delivery",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: null,
      financialStatus: "paid",
      scheduledDeliveryDate: "2026-12-17",
      simulated: true,
    }),
  );
  ctx.assertNull(
    "refunded BoxOrder does not unlock delivery",
    resolveConfirmedPaidBoxOrderDeliveryDate({
      cancelledAt: null,
      financialStatus: "refunded",
      scheduledDeliveryDate: "2026-12-17",
      simulated: false,
    }),
  );
  ctx.assertEqual(
    "paused + paid BoxOrder date flows to display helper",
    resolvePortalPausedDisplayDeliveryDate({
      confirmedBoxOrderDeliveryDate: resolveConfirmedPaidBoxOrderDeliveryDate({
        cancelledAt: null,
        financialStatus: "paid",
        scheduledDeliveryDate: "2026-12-10",
        simulated: false,
      }),
      effectiveDeliveryDate: "2026-12-17",
      portalState: "paused",
    }),
    "2026-12-10",
  );
  ctx.assertNull(
    "paused + unpaid BoxOrder stays hidden despite effective NSDD",
    resolvePortalPausedDisplayDeliveryDate({
      confirmedBoxOrderDeliveryDate: resolveConfirmedPaidBoxOrderDeliveryDate({
        cancelledAt: null,
        financialStatus: "unpaid",
        scheduledDeliveryDate: "2026-12-10",
        simulated: false,
      }),
      effectiveDeliveryDate: "2026-12-17",
      portalState: "paused",
    }),
  );

  ctx.scenario("ACTIVE — NBD samedi Paris (desktop+mobile SSR)");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [] as PortalHistoryOrder[],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-winter",
          nextBillingDate: WINTER_NBD_ISO,
          portalState: "active",
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "active card shows Paris Saturday winter label",
      html.includes(WINTER_EXPECTED),
    );
    ctx.assertFalse(
      "active card does not show UTC Friday civil day",
      html.includes("11 décembre 2026"),
    );
    ctx.assertTrue(
      "Prochain prélèvement label present (desktop+mobile same SSR)",
      html.includes("Prochain prélèvement"),
    );
    ctx.assertFalse(
      "active does not show Suspendu",
      html.includes(PORTAL_PAUSED_BILLING_VALUE),
    );
  }

  ctx.scenario("PAUSED — NBD encore renseignée (ex. Siham)");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-paused-nbd",
          // Same shape as Siham artifact: PAUSED + NBD still set.
          // Without BoxOrder, portal-data leaves delivery date null.
          nextBillingDate: WINTER_NBD_ISO,
          nextScheduledDeliveryDate: null,
          portalState: "paused",
          status: "paused",
          resumeRequiresPayment: false,
          deliveryCutoff: {
            deadlineLabel: null,
            isKnown: false,
            isPassed: false,
          },
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "paused shows Suspendu instead of charge date",
      html.includes(PORTAL_PAUSED_BILLING_VALUE),
    );
    ctx.assertTrue(
      "paused shows no-charge message",
      html.includes(PORTAL_PAUSED_BILLING_MESSAGE),
    );
    ctx.assertTrue(
      "paused resume hint without charge date",
      html.includes(PORTAL_PAUSED_RESUME_HINT),
    );
    ctx.assertFalse(
      "paused does not surface NBD civil day",
      html.includes(WINTER_EXPECTED),
    );
    ctx.assertTrue(
      "paused hides unconfirmed future delivery",
      html.includes(PORTAL_PAUSED_DELIVERY_NONE_VALUE),
    );
    ctx.assertTrue(
      "paused Suspendu uses positive status-badge green",
      html.includes("status-badge active subscription-billing-suspended"),
    );
    ctx.assertTrue(
      "paused keeps resume button",
      html.includes("Reprendre mon abonnement"),
    );
    ctx.assertTrue(
      "paused status badge En pause",
      html.includes("En pause"),
    );
  }

  ctx.scenario("PAUSED — sans NBD");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-paused-no-nbd",
          nextBillingDate: null,
          portalState: "paused",
          status: "paused",
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "paused without NBD still Suspendu (not À confirmer)",
      html.includes(PORTAL_PAUSED_BILLING_VALUE),
    );
    ctx.assertTrue(
      "paused without NBD keeps pause message",
      html.includes(PORTAL_PAUSED_BILLING_MESSAGE),
    );
  }

  ctx.scenario("PAUSED — BoxOrder confirmée (avant/après cutoff)");
  {
    const htmlBeforeCutoff = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-paused-paid-before",
          nextBillingDate: WINTER_NBD_ISO,
          // DTO already BoxOrder-backed (portal-data only sets this with BoxOrder).
          nextScheduledDeliveryDate: "2026-12-17",
          portalState: "paused",
          status: "paused",
          deliveryCutoff: {
            deadlineLabel: "lundi 14 décembre à 23h59",
            isKnown: true,
            isPassed: false,
          },
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "paused + paid before cutoff still shows delivery",
      htmlBeforeCutoff.includes("entre jeudi 17 décembre et samedi 19 décembre"),
    );
    ctx.assertTrue(
      "paused + paid before cutoff still Suspendu",
      htmlBeforeCutoff.includes(PORTAL_PAUSED_BILLING_VALUE),
    );

    const htmlAfterCutoff = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-paused-paid-after",
          nextBillingDate: WINTER_NBD_ISO,
          nextScheduledDeliveryDate: "2026-12-10",
          portalState: "paused",
          status: "paused",
          deliveryCutoff: {
            deadlineLabel: "lundi 7 décembre à 23h59",
            isKnown: true,
            isPassed: true,
          },
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "paused + paid after cutoff still shows delivery",
      htmlAfterCutoff.includes("entre jeudi 10 décembre et samedi 12 décembre"),
    );
    ctx.assertTrue(
      "paused + paid after cutoff shows in-prep notice",
      htmlAfterCutoff.includes("Cette box est en préparation"),
    );
  }

  ctx.scenario("PAUSED — cutoff passé sans BoxOrder (pas de fausse livraison)");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-paused-cutoff-unpaid",
          nextBillingDate: WINTER_NBD_ISO,
          // portal-data must leave this null without BoxOrder — even if cutoff passed.
          nextScheduledDeliveryDate: null,
          portalState: "paused",
          status: "paused",
          deliveryCutoff: {
            deadlineLabel: null,
            isKnown: false,
            isPassed: false,
          },
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "cutoff without BoxOrder does not invent a delivery",
      html.includes(PORTAL_PAUSED_DELIVERY_NONE_VALUE),
    );
  }

  ctx.scenario("ACTIVE pending box-change — date Paris");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-pending",
          nextBillingDate: WINTER_NBD_ISO,
          pendingBoxChange: {
            boxSubscriptionPrice: "79.00",
            boxTitle: "Box 8 repas",
            effectiveBillingDate: WINTER_NBD_ISO,
            mealsCount: 8,
            productVariantId: "gid://shopify/ProductVariant/8",
            selectedMeals: ["Poulet"],
          },
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "box-change pending notice uses Paris Saturday",
      html.includes(`prélèvement du ${WINTER_EXPECTED}`),
    );
  }

  ctx.scenario("PAUSED pending box-change — pas de date de prélèvement");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-paused-pending",
          nextBillingDate: WINTER_NBD_ISO,
          portalState: "paused",
          status: "paused",
          pendingBoxChange: {
            boxSubscriptionPrice: "79.00",
            boxTitle: "Box 8 repas",
            effectiveBillingDate: WINTER_NBD_ISO,
            mealsCount: 8,
            productVariantId: "gid://shopify/ProductVariant/8",
            selectedMeals: ["Poulet"],
          },
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "paused pending uses reprise timing",
      html.includes("À la reprise de votre abonnement"),
    );
    ctx.assertFalse(
      "paused pending does not announce prélèvement date",
      html.includes(`prélèvement du ${WINTER_EXPECTED}`),
    );
  }

  ctx.scenario("Reprise après pause — ACTIVE réaffiche NBD");
  {
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-resumed",
          nextBillingDate: WINTER_NBD_ISO,
          portalState: "active",
          status: "active",
        }),
      ],
      successMessage: `Votre abonnement est repris. Votre prochain prélèvement reste prévu le ${formatFrenchDate(WINTER_NBD_ISO)}.`,
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "resumed active shows NBD again",
      html.includes(WINTER_EXPECTED),
    );
    ctx.assertFalse(
      "resumed active not Suspendu",
      html.includes(`>${PORTAL_PAUSED_BILLING_VALUE}<`),
    );
  }

  ctx.scenario("Incohérence statut local vs portalState effectif");
  {
    // Effective portalState drives UI — not a stale status string alone.
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [
        baseSelection({
          id: "sel-state-effective",
          nextBillingDate: WINTER_NBD_ISO,
          portalState: "paused",
          status: "active",
        }),
      ],
      terminalSelections: [],
    }).text();

    ctx.assertTrue(
      "effective paused wins over stale local active status",
      html.includes(PORTAL_PAUSED_BILLING_VALUE),
    );
    ctx.assertFalse(
      "effective paused hides NBD despite status=active string",
      html.includes(WINTER_EXPECTED),
    );
  }

  ctx.scenario("CANCELLED / FAILED / EXPIRED — terminal");
  for (const terminal of [
    {
      status: "cancelled",
      statusLabel: "Annulé",
      id: "term-cancelled",
      shopifyOrderName: null as string | null,
      lastOrderDate: null as string | null,
    },
    {
      status: "failed",
      statusLabel: "Échec définitif",
      id: "term-failed",
      shopifyOrderName: null as string | null,
      lastOrderDate: null as string | null,
    },
    {
      status: "expired",
      statusLabel: "Expiré",
      id: "term-expired",
      shopifyOrderName: null as string | null,
      lastOrderDate: null as string | null,
    },
  ] as const) {
    const row: PortalTerminalSelection = {
      boxTitle: "Box 10 repas",
      id: terminal.id,
      lastOrderDate: terminal.lastOrderDate,
      mealsCount: 10,
      selectedMeals: [],
      shopifyOrderName: terminal.shopifyOrderName,
      status: terminal.status,
      statusLabel: terminal.statusLabel,
      subscriptionContractId: null,
      updatedAt: "2026-12-01T10:00:00.000Z",
    };
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [],
      terminalSelections: [row],
    }).text();

    ctx.assertTrue(
      `${terminal.status} terminal notice`,
      html.includes("Aucune modification ni nouveau prélèvement"),
    );
    ctx.assertFalse(
      `${terminal.status} has no billing secondary NBD block`,
      html.includes('subscription-secondary-label">Prochain prélèvement'),
    );
    ctx.assertFalse(
      `${terminal.status} has no hero next delivery`,
      html.includes("Ma prochaine box"),
    );
  }

  {
    // CANCELLED + paid BoxOrder remains visible via terminal order identity
    // (no confirmedDelivery WIP DTO — shopifyOrderName / lastOrderDate only).
    const html = await renderPortal({
      boxes: [sampleBox()],
      historyOrders: [],
      meals: [],
      merchantSupport: SUPPORT,
      portalRequestUrl:
        "https://shop.example/apps/box-builder/portal?shop=x&logged_in_customer_id=1",
      selections: [],
      terminalSelections: [
        {
          boxTitle: "Box 10 repas",
          id: "term-cancelled-paid",
          lastOrderDate: "2026-12-05T00:00:40.000Z",
          mealsCount: 10,
          selectedMeals: ["Poulet"],
          shopifyOrderName: "#1423",
          status: "cancelled",
          statusLabel: "Annulé",
          subscriptionContractId: "gid://shopify/SubscriptionContract/1",
          updatedAt: "2026-12-06T10:00:00.000Z",
        },
      ],
    }).text();

    ctx.assertTrue(
      "CANCELLED + paid BoxOrder keeps order name visible",
      html.includes("#1423"),
    );
    ctx.assertTrue(
      "CANCELLED + paid BoxOrder keeps last order date visible",
      html.includes("5 décembre 2026") || html.includes("Dernière commande"),
    );
    ctx.assertFalse(
      "CANCELLED never announces Prochain prélèvement",
      html.includes('subscription-secondary-label">Prochain prélèvement'),
    );
  }

  ctx.scenario("Source — portal-data validates payment status");
  {
    const portalDataSource = readSource(
      "app/features/portal/portal-data.server.ts",
    );
    ctx.assertTrue(
      "portal-data uses resolveConfirmedPaidBoxOrderDeliveryDate",
      portalDataSource.includes("resolveConfirmedPaidBoxOrderDeliveryDate"),
    );
    ctx.assertTrue(
      "portal-data selects financialStatus for BoxOrder proof",
      portalDataSource.includes("financialStatus: true"),
    );
    ctx.assertFalse(
      "portal-data does not import confirmedDelivery WIP type",
      portalDataSource.includes("PortalConfirmedDelivery") ||
        portalDataSource.includes("confirmedDeliveryMaintained"),
    );
  }

  ctx.scenario("Emails transactionnels déjà Europe/Paris (non régressés)");
  ctx.assertEqual(
    "payment email winter NBD",
    withHostTz("UTC", () => formatPaymentEmailDateTime(WINTER_NBD_ISO)),
    WINTER_EXPECTED,
  );
  ctx.assertEqual(
    "subscription email summer NBD",
    withHostTz("UTC", () => formatSubscriptionEmailDateTime(SUMMER_NBD_ISO)),
    SUMMER_EXPECTED,
  );

  ctx.scenario("Isolation — logique facturation inchangée");
  ctx.assertTrue(
    "portal-render still calls formatFrenchDate for NBD",
    portalRenderSource.includes("formatFrenchDate(selection.nextBillingDate)"),
  );
  ctx.assertTrue(
    "portal-actions resume success still uses formatFrenchDate",
    portalActionsSource.includes(
      "formatFrenchDate(resumeMode.nextBillingDate.toISOString())",
    ),
  );
  ctx.assertTrue(
    "portal-data uses paused display delivery helper (presentation DTO only)",
    readSource("app/features/portal/portal-data.server.ts").includes(
      "resolvePortalPausedDisplayDeliveryDate",
    ),
  );
  ctx.assertTrue(
    "portal-data proves delivery via BoxOrder, not cutoff",
    readSource("app/features/portal/portal-data.server.ts").includes(
      "confirmedBoxOrderDeliveryDate",
    ) &&
      readSource("app/features/portal/portal-data.server.ts").includes(
        "findBoxOrderForEffectiveDelivery",
      ),
  );
  ctx.assertFalse(
    "portal-data no longer uses storedCutoffPassed as payment proof",
    readSource("app/features/portal/portal-data.server.ts").includes(
      "storedCutoffPassed",
    ),
  );
  ctx.assertFalse(
    "billing worker not modified in this fix (no portal-formatters import)",
    billingWorkerSource.includes("portal-formatters"),
  );
  ctx.assertFalse(
    "nbd advance service not modified (no portal-formatters import)",
    nbdAdvanceSource.includes("portal-formatters"),
  );
  ctx.assertFalse(
    "cycle billing util not modified (no portal-formatters import)",
    cycleBillingSource.includes("portal-formatters"),
  );
  ctx.assertTrue(
    "billing weekday constant still Saturday",
    readSource("app/constants/subscriptionCycle.ts").includes(
      "SUBSCRIPTION_CYCLE_BILLING_WEEKDAY = 6",
    ),
  );

  return finishSuite("125-portal-nbd-display-timezone", ctx);
};

process.exitCode = await runSuite();
