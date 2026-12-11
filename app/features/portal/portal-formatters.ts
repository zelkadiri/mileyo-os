import { SUBSCRIPTION_CYCLE_TIMEZONE } from "../../constants/subscriptionCycle";
import {
  getTerminalStatusBadgeClass,
  type PortalSubscriptionState,
} from "../../constants/subscriptionStatus";
import {
  formatDeliveryWindowRangeLabel,
  getDeliveryWindowEndDate,
  parseDeliveryDate,
} from "../../utils/deliveryDate";
import type { SubscriptionObjective } from "../../constants/subscriptionObjective";
import type { PortalMeal } from "./portal-types";
import { escapeHtml, scriptJson } from "../../utils/html";
import {
  getSelectedMealsFromJson,
  quantitiesToTitles as quantitiesToTitlesFromCatalog,
  titlesToQuantities as titlesToQuantitiesFromCatalog,
} from "../../utils/mealSelection";

export { escapeHtml, scriptJson };
export { getSelectedMealsFromJson as getSelectedMeals };

/** Civil calendar date `YYYY-MM-DD` — not a UTC instant. */
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const PORTAL_DISPLAY_LOCALE = "fr-FR" as const;

/**
 * Format a customer-facing calendar date from a UTC instant (e.g. NBD).
 * Always renders in Europe/Paris so SSR on a UTC host matches métier.
 * Pure `YYYY-MM-DD` values are treated as civil dates (no instant shift).
 */
export const formatFrenchDate = (isoDate: string) => {
  const trimmed = isoDate?.trim();
  if (!trimmed) {
    return "";
  }

  if (CALENDAR_DATE_RE.test(trimmed)) {
    const [year, month, day] = trimmed.split("-").map(Number);
    const utcNoon = new Date(Date.UTC(year, month - 1, day, 12));
    if (Number.isNaN(utcNoon.getTime())) {
      return "";
    }
    return utcNoon.toLocaleDateString(PORTAL_DISPLAY_LOCALE, {
      dateStyle: "long",
      timeZone: "UTC",
    });
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toLocaleDateString(PORTAL_DISPLAY_LOCALE, {
    dateStyle: "long",
    timeZone: SUBSCRIPTION_CYCLE_TIMEZONE,
  });
};

export const formatFrenchDateTime = (isoDate: string) => {
  const trimmed = isoDate?.trim();
  if (!trimmed) {
    return "";
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toLocaleString(PORTAL_DISPLAY_LOCALE, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: SUBSCRIPTION_CYCLE_TIMEZONE,
  });
};

/** Customer-facing value when pause suspends the next charge announcement. */
export const PORTAL_PAUSED_BILLING_VALUE = "Suspendu";

/** Customer-facing pause billing copy — presentation only. */
export const PORTAL_PAUSED_BILLING_MESSAGE =
  "Vous ne serez pas prélevé tant que votre abonnement est en pause.";

/** Idle pause hint above the resume CTA — no charge date. */
export const PORTAL_PAUSED_RESUME_HINT =
  "Vous pouvez réactiver votre abonnement à tout moment.";

/** Hero delivery copy when pause has no confirmed BoxOrder delivery. */
export const PORTAL_PAUSED_DELIVERY_NONE_VALUE = "Aucune livraison programmée";

/**
 * True when the portal may announce a normal next-billing date.
 * Paused / resume_processing must not surface a charge date as if active.
 */
export const shouldAnnouncePortalNextBillingDate = (
  portalState: PortalSubscriptionState,
) => portalState === "active";

/**
 * Hero delivery while paused: only when portal-data already attached a
 * BoxOrder-backed delivery date. Cutoff alone is never payment proof.
 */
export const shouldShowPortalPausedHeroDeliveryDate = (selection: {
  nextScheduledDeliveryDate: string | null;
  portalState: PortalSubscriptionState;
}) => {
  if (selection.portalState === "active") {
    return Boolean(selection.nextScheduledDeliveryDate);
  }

  if (
    selection.portalState === "paused" ||
    selection.portalState === "resume_processing"
  ) {
    return Boolean(selection.nextScheduledDeliveryDate);
  }

  return false;
};

/**
 * Display-only delivery date.
 * ACTIVE → projected effective NSDD.
 * PAUSED / resume_processing → only a confirmed paid BoxOrder date (never cutoff).
 * Does not mutate stored NSDD / NBD.
 */
export const resolvePortalPausedDisplayDeliveryDate = ({
  confirmedBoxOrderDeliveryDate,
  effectiveDeliveryDate,
  portalState,
}: {
  confirmedBoxOrderDeliveryDate: string | null;
  effectiveDeliveryDate: string | null;
  portalState: PortalSubscriptionState;
}): string | null => {
  if (portalState === "active") {
    return effectiveDeliveryDate;
  }

  if (
    portalState === "paused" ||
    portalState === "resume_processing"
  ) {
    return confirmedBoxOrderDeliveryDate;
  }

  return effectiveDeliveryDate;
};

/** Minimal BoxOrder fields required to prove a confirmed paid kitchen delivery. */
export type PortalBoxOrderDeliveryProof = {
  cancelledAt?: Date | string | null;
  financialStatus?: string | null;
  scheduledDeliveryDate?: string | null;
  simulated?: boolean | null;
};

/**
 * Presence of a BoxOrder row is not enough.
 * Requires a non-cancelled, non-simulated order with a real payment status
 * (`paid` or kitchen `complimentary`). Unpaid / pending / voided / refunded
 * never unlock a paused delivery announcement.
 */
export const resolveConfirmedPaidBoxOrderDeliveryDate = (
  order: PortalBoxOrderDeliveryProof | null | undefined,
): string | null => {
  if (!order?.scheduledDeliveryDate) {
    return null;
  }

  if (order.simulated === true) {
    return null;
  }

  if (order.cancelledAt != null && String(order.cancelledAt) !== "") {
    return null;
  }

  const status = (order.financialStatus ?? "").trim().toLowerCase();
  if (status === "paid" || status === "complimentary") {
    return order.scheduledDeliveryDate;
  }

  return null;
};

/**
 * Customer-facing delivery window derived from the business Thursday date.
 * Returns `entre jeudi … et samedi …` (no "Livraison" prefix — hero/legacy labels own that word).
 * Does not alter `nextScheduledDeliveryDate` / business Thursday.
 */
export const formatScheduledDeliveryLabel = (
  scheduledDeliveryDate: string | null,
) => {
  if (!scheduledDeliveryDate) {
    return null;
  }

  const parsed = parseDeliveryDate(scheduledDeliveryDate);

  if (!parsed) {
    return null;
  }

  return formatDeliveryWindowRangeLabel(
    parsed,
    getDeliveryWindowEndDate(parsed),
    { includeLivraisonPrefix: false },
  );
};

export const formatOrderPrice = (price: string | null) => {
  if (!price) {
    return "Prix indisponible";
  }

  const amount = Number.parseFloat(price.replace(",", "."));

  if (!Number.isFinite(amount)) {
    return `${price} €`;
  }

  return `${amount.toLocaleString("fr-FR", {
    maximumFractionDigits: 2,
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
  })} €`;
};

export const formatSubscriptionPrice = (price: string | null) => {
  if (!price) {
    return "Prix indisponible";
  }

  const amount = Number.parseFloat(price.replace(",", "."));

  if (!Number.isFinite(amount)) {
    return `${price} €`;
  }

  return `${amount.toLocaleString("fr-FR", {
    maximumFractionDigits: 2,
    minimumFractionDigits: amount % 1 === 0 ? 0 : 2,
  })} € / semaine`;
};

export const extractOrderPrice = (rawOrder: unknown): string | null => {
  const order = rawOrder as {
    current_total_price?: string | null;
    total_price?: string | null;
  };

  return order.current_total_price ?? order.total_price ?? null;
};

export const extractOrderStatusUrl = (rawOrder: unknown): string | null => {
  const url = (rawOrder as { order_status_url?: string | null })
    ?.order_status_url;

  if (!url || typeof url !== "string") {
    return null;
  }

  try {
    const parsed = new URL(url);

    if (parsed.protocol === "https:") {
      return url;
    }
  } catch {
    return null;
  }

  return null;
};

export const formatFinancialStatus = (status: string | null) => {
  switch (status) {
    case "paid":
      return "Payée";
    case "pending":
      return "En attente de paiement";
    case "refunded":
      return "Remboursée";
    case "partially_refunded":
      return "Partiellement remboursée";
    case "voided":
      return "Annulée";
    case "authorized":
      return "Autorisée";
    default:
      return status ?? "Non renseigné";
  }
};

export const formatFulfillmentStatus = (status: string | null) => {
  switch (status) {
    case "fulfilled":
      return "Expédiée";
    case "partial":
      return "Partiellement expédiée";
    case "unfulfilled":
      return "En préparation";
    case null:
      return null;
    default:
      return status;
  }
};

export const titlesToQuantities = (
  titles: string[],
  meals: PortalMeal[],
): Record<string, number> => titlesToQuantitiesFromCatalog(titles, meals);

export const quantitiesToTitles = (
  quantities: Record<string, number>,
  meals: PortalMeal[],
) => quantitiesToTitlesFromCatalog(quantities, meals);

export const parseMealQuantities = (
  selectedMealsRaw: string,
):
  | { error: string }
  | { quantities: Record<string, number> } => {
  if (!selectedMealsRaw) {
    return { error: "Données de sélection invalides." };
  }

  try {
    const parsed = JSON.parse(selectedMealsRaw) as unknown;

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Format de sélection invalide." };
    }

    const quantities = Object.fromEntries(
      Object.entries(parsed).map(([mealId, quantity]) => [
        mealId,
        Number(quantity),
      ]),
    );

    return { quantities };
  } catch {
    return { error: "Format de sélection invalide." };
  }
};

export const validateMealSelection = ({
  meals,
  mealsCount,
  objective,
  quantities,
}: {
  meals: PortalMeal[];
  mealsCount: number;
  objective?: SubscriptionObjective | null;
  quantities: Record<string, number>;
}): { error: string } | { titles: string[] } => {
  const totalSelected = Object.values(quantities).reduce(
    (total, quantity) => total + (Number.isFinite(quantity) ? quantity : 0),
    0,
  );

  if (totalSelected !== mealsCount) {
    return {
      error: `Tu dois sélectionner exactement ${mealsCount} plats.`,
    };
  }

  const selectedEntries = Object.entries(quantities).filter(
    ([, quantity]) => Number.isFinite(quantity) && quantity > 0,
  );

  if (objective) {
    const hasOffObjectiveMeal = selectedEntries.some(([mealId]) => {
      const meal = meals.find(
        (candidate) =>
          candidate.variantId === mealId || candidate.id === mealId,
      );
      return !meal || meal.objective !== objective;
    });

    if (hasOffObjectiveMeal) {
      return { error: "Un ou plusieurs plats sélectionnés ne sont pas valides." };
    }
  }

  const titles = quantitiesToTitles(quantities, meals);

  if (!titles || titles.length !== mealsCount) {
    return { error: "Un ou plusieurs plats sélectionnés ne sont pas valides." };
  }

  return { titles };
};

export const isPortalForecastEligible = (
  portalState: PortalSubscriptionState,
) => portalState === "active";

export const getUpcomingTabEmptyMessage = (
  selections: { portalState: PortalSubscriptionState }[],
  forecastCardCount: number,
) => {
  if (forecastCardCount > 0) {
    return null;
  }

  const hasActiveSubscription = selections.some((selection) =>
    isPortalForecastEligible(selection.portalState),
  );

  if (hasActiveSubscription) {
    return "Aucune prévision disponible pour le moment.";
  }

  return "Aucune box à venir pour le moment. Votre abonnement est en pause.";
};

export { getTerminalStatusBadgeClass };
