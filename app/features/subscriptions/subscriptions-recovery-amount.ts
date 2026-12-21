import { isTerminalSubscriptionSelectionStatus } from "../../constants/subscriptionMealSelection";
import { canonicalShopifyContractId } from "../../utils/shopifyIds.server";
import {
  ADMIN_AMOUNT_UNAVAILABLE,
  parseAdminAmount,
} from "./subscriptions-recovery-presentation";

export { ADMIN_AMOUNT_UNAVAILABLE };

export const AMOUNT_RELIABILITY = {
  CONFIRMED: "confirmed",
  ESTIMATED: "estimated",
  UNKNOWN: "unknown",
} as const;

export type AmountReliability =
  (typeof AMOUNT_RELIABILITY)[keyof typeof AMOUNT_RELIABILITY];

const PAID_FINANCIAL_STATUSES = new Set([
  "paid",
  "partially_paid",
  "partially_refunded",
]);

export type ResolvedAdminAmount = {
  amount: number | null;
  reason: string;
  reliability: AmountReliability;
};

export type CollectedOrderAmount = {
  amount: number | null;
  currency: string | null;
  reason: string;
  reliability: AmountReliability;
};

const unknownAmount = (reason: string): ResolvedAdminAmount => ({
  amount: null,
  reason,
  reliability: AMOUNT_RELIABILITY.UNKNOWN,
});

const asRecord = (rawOrder: unknown) =>
  rawOrder && typeof rawOrder === "object"
    ? (rawOrder as Record<string, unknown>)
    : null;

const readCurrency = (order: Record<string, unknown>) => {
  const currency = order.currency ?? order.presentment_currency ?? null;
  return typeof currency === "string" && currency.trim()
    ? currency.trim().toUpperCase()
    : null;
};

export const isPaidFinancialStatus = (status: string | null | undefined) =>
  PAID_FINANCIAL_STATUSES.has(String(status ?? "").toLowerCase());

export const isOpenRecoveryRecoverable = (
  selectionStatus: string | null | undefined,
) => !isTerminalSubscriptionSelectionStatus(String(selectionStatus ?? ""));

export const orderHasDiscountOrPromotion = (rawOrder: unknown) => {
  const order = asRecord(rawOrder);
  if (!order) return false;
  const discountTotals = [
    parseAdminAmount(order.total_discounts as string | number | null),
    parseAdminAmount(order.current_total_discounts as string | number | null),
  ];
  if (discountTotals.some((value) => value != null && value > 0)) {
    return true;
  }
  if (Array.isArray(order.discount_codes) && order.discount_codes.length > 0) {
    return true;
  }
  if (
    Array.isArray(order.discount_applications) &&
    order.discount_applications.length > 0
  ) {
    return true;
  }
  if (Array.isArray(order.line_items)) {
    return order.line_items.some((item) => {
      if (!item || typeof item !== "object") return false;
      const allocations = (item as { discount_allocations?: unknown })
        .discount_allocations;
      return Array.isArray(allocations) && allocations.length > 0;
    });
  }
  return false;
};

const CAPTURE_KINDS = new Set(["sale", "capture"]);
const REFUND_KINDS = new Set(["refund"]);
const SUCCESS_STATUSES = new Set(["success", "successful"]);

const readTxAmount = (tx: Record<string, unknown>) =>
  parseAdminAmount(tx.amount as string | number | null) ??
  parseAdminAmount(
    (
      (tx.amountSet as { shopMoney?: { amount?: string | number | null } } | undefined)
        ?.shopMoney?.amount ?? null
    ) as string | number | null,
  );

/**
 * Net bank collected amount from Shopify transactions only.
 * Order totals, including current_total_price, are never treated as cash collected.
 */
export const extractNetCollectedFromTransactions = (
  transactions: unknown,
): CollectedOrderAmount => {
  if (!Array.isArray(transactions) || transactions.length === 0) {
    return {
      amount: null,
      currency: null,
      reason: "transactions_absent",
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }

  let captured = 0;
  let refunded = 0;
  let captureSeen = false;
  let currency: string | null = null;

  for (const entry of transactions) {
    if (!entry || typeof entry !== "object") continue;
    const tx = entry as Record<string, unknown>;
    const kind = String(tx.kind ?? "")
      .trim()
      .toLowerCase();
    const status = String(tx.status ?? "")
      .trim()
      .toLowerCase();
    const txCurrency =
      typeof tx.currency === "string"
        ? tx.currency.toUpperCase()
        : typeof (
              tx.amountSet as { shopMoney?: { currencyCode?: string } } | undefined
            )?.shopMoney?.currencyCode === "string"
          ? String(
              (tx.amountSet as { shopMoney?: { currencyCode?: string } }).shopMoney
                ?.currencyCode,
            ).toUpperCase()
          : null;
    if (txCurrency) currency = txCurrency;
    if (currency && currency !== "EUR") {
      return {
        amount: null,
        currency,
        reason: "non_eur_currency",
        reliability: AMOUNT_RELIABILITY.UNKNOWN,
      };
    }
    if (status && !SUCCESS_STATUSES.has(status)) continue;
    const amount = readTxAmount(tx);
    if (amount == null) continue;
    if (CAPTURE_KINDS.has(kind)) {
      captured += amount;
      captureSeen = true;
    }
    if (REFUND_KINDS.has(kind)) {
      refunded += amount;
    }
  }

  if (!captureSeen) {
    return {
      amount: null,
      currency: currency ?? "EUR",
      reason: "capture_transaction_absent",
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }

  return {
    amount: Math.round((captured - refunded) * 100) / 100,
    currency: currency ?? "EUR",
    reason: "net_collected_from_transactions",
    reliability: AMOUNT_RELIABILITY.CONFIRMED,
  };
};

export const extractNetCollectedFromShopifyPayment = ({
  currency,
  netPayment,
}: {
  currency?: string | null;
  netPayment?: string | number | null;
}): CollectedOrderAmount => {
  const normalizedCurrency = currency?.trim().toUpperCase() || "EUR";
  if (normalizedCurrency !== "EUR") {
    return {
      amount: null,
      currency: normalizedCurrency,
      reason: "non_eur_currency",
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }
  const amount = parseAdminAmount(netPayment);
  if (amount == null) {
    return {
      amount: null,
      currency: "EUR",
      reason: "shopify_net_payment_absent",
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }
  return {
    amount,
    currency: "EUR",
    reason: "shopify_net_payment",
    reliability: AMOUNT_RELIABILITY.CONFIRMED,
  };
};

/**
 * Net collected amount for a recovered payment.
 * current_total_price is an order total, not a confirmed cash collection.
 */
export const extractCollectedOrderAmount = (
  rawOrder: unknown,
  _financialStatus?: string | null,
): CollectedOrderAmount => {
  void _financialStatus;
  const order = asRecord(rawOrder);
  if (!order) {
    return {
      amount: null,
      currency: null,
      reason: "missing_raw_order",
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }

  const currency = readCurrency(order);
  if (currency && currency !== "EUR") {
    return {
      amount: null,
      currency,
      reason: "non_eur_currency",
      reliability: AMOUNT_RELIABILITY.UNKNOWN,
    };
  }

  const fromTransactions = extractNetCollectedFromTransactions(order.transactions);
  if (fromTransactions.reliability === AMOUNT_RELIABILITY.CONFIRMED) {
    return fromTransactions;
  }

  return {
    amount: null,
    currency: currency ?? "EUR",
    reason: fromTransactions.reason || "order_total_is_not_collected_cash",
    reliability: AMOUNT_RELIABILITY.UNKNOWN,
  };
};

/** Original billed total of a paid cycle, ignoring later refunds. */
export const extractBilledOrderAmount = (
  rawOrder: unknown,
): ResolvedAdminAmount => {
  const order = asRecord(rawOrder);
  if (!order) return unknownAmount("missing_raw_order");
  const currency = readCurrency(order);
  if (currency && currency !== "EUR") {
    return unknownAmount("non_eur_currency");
  }
  const billed =
    parseAdminAmount(order.total_price as string | number | null) ??
    parseAdminAmount(order.current_total_price as string | number | null);
  if (billed == null) return unknownAmount("billed_amount_missing");
  return {
    amount: billed,
    reason: "billed_total_price",
    reliability: AMOUNT_RELIABILITY.ESTIMATED,
  };
};

export type PaidCycleSnapshot = {
  boxTitle?: string | null;
  createdAt: Date | string;
  financialStatus?: string | null;
  mealsCount?: number | null;
  rawOrder: unknown;
  subscriptionContractId?: string | null;
};

const sameFormula = ({
  currentBoxTitle,
  currentMealsCount,
  lastPaid,
}: {
  currentBoxTitle?: string | null;
  currentMealsCount?: number | null;
  lastPaid: PaidCycleSnapshot;
}) => {
  if (
    currentMealsCount != null &&
    lastPaid.mealsCount != null &&
    currentMealsCount !== lastPaid.mealsCount
  ) {
    return false;
  }
  if (
    currentBoxTitle &&
    lastPaid.boxTitle &&
    currentBoxTitle !== lastPaid.boxTitle
  ) {
    return false;
  }
  return true;
};

export const detectSameFormulaTariffChange = (
  orders: PaidCycleSnapshot[],
  lastPaid: PaidCycleSnapshot | null | undefined,
) => {
  if (!lastPaid) return false;
  const lastAmount = extractBilledOrderAmount(lastPaid.rawOrder).amount;
  if (lastAmount == null) return false;
  return orders.some((order) => {
    if (order === lastPaid) return false;
    if (!isPaidFinancialStatus(order.financialStatus)) return false;
    if (
      lastPaid.mealsCount != null &&
      order.mealsCount != null &&
      lastPaid.mealsCount !== order.mealsCount
    ) {
      return false;
    }
    if (
      lastPaid.boxTitle &&
      order.boxTitle &&
      lastPaid.boxTitle !== order.boxTitle
    ) {
      return false;
    }
    const amount = extractBilledOrderAmount(order.rawOrder).amount;
    return amount != null && amount !== lastAmount;
  });
};

/**
 * Amount due for an open recovery.
 * A unique paid order of the failed cycle is confirmed.
 * The last paid order of the same formula is only an estimate.
 * Live weekly price is never used, and unknown is never turned into 0.
 */
export const resolveOpenRecoveryDueAmount = ({
  currentBoxTitle,
  currentMealsCount,
  cycleOrder,
  lastPaid,
  paidHistory = [],
}: {
  currentBoxTitle?: string | null;
  currentMealsCount?: number | null;
  cycleOrder?: PaidCycleSnapshot | null;
  lastPaid?: PaidCycleSnapshot | null;
  paidHistory?: PaidCycleSnapshot[];
}): ResolvedAdminAmount => {
  if (cycleOrder && isPaidFinancialStatus(cycleOrder.financialStatus)) {
    const collected = extractCollectedOrderAmount(
      cycleOrder.rawOrder,
      cycleOrder.financialStatus,
    );
    if (collected.reliability === AMOUNT_RELIABILITY.CONFIRMED) {
      return {
        amount: collected.amount,
        reason: "failed_cycle_order_confirmed",
        reliability: AMOUNT_RELIABILITY.CONFIRMED,
      };
    }
    return unknownAmount(collected.reason);
  }

  if (!lastPaid || !isPaidFinancialStatus(lastPaid.financialStatus)) {
    return unknownAmount("no_paid_source");
  }
  if (
    !sameFormula({
      currentBoxTitle,
      currentMealsCount,
      lastPaid,
    })
  ) {
    return unknownAmount("formula_changed");
  }

  const billed = extractBilledOrderAmount(lastPaid.rawOrder);
  if (billed.amount == null) {
    return unknownAmount(billed.reason);
  }

  if (orderHasDiscountOrPromotion(lastPaid.rawOrder)) {
    return {
      amount: billed.amount,
      reason: "last_paid_included_discount_or_promotion",
      reliability: AMOUNT_RELIABILITY.ESTIMATED,
    };
  }

  if (detectSameFormulaTariffChange(paidHistory, lastPaid)) {
    return {
      amount: billed.amount,
      reason: "same_formula_tariff_changed",
      reliability: AMOUNT_RELIABILITY.ESTIMATED,
    };
  }

  return {
    amount: billed.amount,
    reason: "last_paid_same_formula_estimate",
    reliability: AMOUNT_RELIABILITY.ESTIMATED,
  };
};

export const findLastPaidContractOrder = <T extends PaidCycleSnapshot>(
  orders: T[],
  contractId: string | null | undefined,
  before?: Date | string | null,
): T | null => {
  const canonical = canonicalShopifyContractId(contractId);
  if (!canonical) return null;
  const cutoff = before ? new Date(before).getTime() : null;
  const matches = orders
    .filter((order) => {
      if (!isPaidFinancialStatus(order.financialStatus)) return false;
      if (canonicalShopifyContractId(order.subscriptionContractId) !== canonical) {
        return false;
      }
      if (cutoff == null || Number.isNaN(cutoff)) return true;
      return new Date(order.createdAt).getTime() <= cutoff;
    })
    .sort(
      (left, right) =>
        new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime(),
    );
  return matches[0] ?? null;
};

export const listPaidContractOrders = <T extends PaidCycleSnapshot>(
  orders: T[],
  contractId: string | null | undefined,
  before?: Date | string | null,
): T[] => {
  const canonical = canonicalShopifyContractId(contractId);
  if (!canonical) return [];
  const cutoff = before ? new Date(before).getTime() : null;
  return orders.filter((order) => {
    if (!isPaidFinancialStatus(order.financialStatus)) return false;
    if (canonicalShopifyContractId(order.subscriptionContractId) !== canonical) {
      return false;
    }
    if (cutoff == null || Number.isNaN(cutoff)) return true;
    return new Date(order.createdAt).getTime() <= cutoff;
  });
};
