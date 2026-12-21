import {
  RECOVERY_STATUS,
} from "../../constants/subscriptionPaymentRecovery";
import { parseAdminAmount } from "./subscriptions-recovery-presentation";

export const RECOVERY_BOARD_PAGE_SIZE = 20;

export const RECOVERY_BOARD_TAB = {
  FINAL_FAILED: "final_failed",
  OPEN: "open",
  RECOVERED: "recovered",
} as const;

export type RecoveryBoardTab =
  (typeof RECOVERY_BOARD_TAB)[keyof typeof RECOVERY_BOARD_TAB];

export const RECOVERY_BOARD_PERIOD = {
  ALL: "all",
  D7: "7",
  D30: "30",
  D90: "90",
} as const;

export type RecoveryBoardPeriod =
  (typeof RECOVERY_BOARD_PERIOD)[keyof typeof RECOVERY_BOARD_PERIOD];

export type RecoveryBoardParams = {
  page: number;
  period: RecoveryBoardPeriod;
  query: string;
  tab: RecoveryBoardTab;
};

export type RecoveryBoardAmountRow = {
  boxSubscriptionPrice?: string | number | null;
  id: string;
  recoveredAmount?: string | number | null;
  selectionId: string;
  status: string;
};

const TERMINAL_RECOVERY_STATUSES = new Set<string>([
  RECOVERY_STATUS.FINAL_FAILED,
  RECOVERY_STATUS.RECOVERED,
]);

export const isOpenRecoveryBoardStatus = (status: string) =>
  !TERMINAL_RECOVERY_STATUSES.has(status);

export const parseRecoveryBoardParams = (
  searchParams: URLSearchParams,
): RecoveryBoardParams => {
  const tabRaw = searchParams.get("recoveryTab");
  const tab: RecoveryBoardTab =
    tabRaw === RECOVERY_BOARD_TAB.RECOVERED ||
    tabRaw === RECOVERY_BOARD_TAB.FINAL_FAILED
      ? tabRaw
      : RECOVERY_BOARD_TAB.OPEN;
  const periodRaw = searchParams.get("recoveryPeriod");
  const period: RecoveryBoardPeriod =
    periodRaw === RECOVERY_BOARD_PERIOD.D7 ||
    periodRaw === RECOVERY_BOARD_PERIOD.D90 ||
    periodRaw === RECOVERY_BOARD_PERIOD.ALL
      ? periodRaw
      : RECOVERY_BOARD_PERIOD.D30;
  const pageRaw = Number(searchParams.get("recoveryPage") ?? "1");
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.floor(pageRaw) : 1;

  return {
    page,
    period,
    query: (searchParams.get("recoveryQ") ?? "").trim(),
    tab,
  };
};

export const recoveryPeriodStart = (
  period: RecoveryBoardPeriod,
  now: Date = new Date(),
) => {
  if (period === RECOVERY_BOARD_PERIOD.ALL) return null;
  const days = Number(period);
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
};

export const resolveRecoveredAt = ({
  claimSucceededAt,
  paymentRecoveredEmailSentAt,
  updatedAt,
}: {
  claimSucceededAt?: Date | string | null;
  paymentRecoveredEmailSentAt?: Date | string | null;
  updatedAt?: Date | string | null;
}) => toDate(claimSucceededAt) ?? toDate(paymentRecoveredEmailSentAt) ?? toDate(updatedAt);

/**
 * True finalization instant is `finalPausedAt`, written when the 3rd failure
 * pauses the contract. `lastFailureAt` is the same worker `now` on that 3rd
 * failure and is the only historical fallback. `updatedAt` is mutable and is
 * never treated as a finalization date. Rows with neither timestamp stay
 * undated: shown in full history, excluded from 7/30/90 filters.
 */
export const resolveFinalizedAt = ({
  finalPausedAt,
  lastFailureAt,
}: {
  finalPausedAt?: Date | string | null;
  lastFailureAt?: Date | string | null;
}) => toDate(finalPausedAt) ?? toDate(lastFailureAt);

export const isRecoveryInPeriod = (
  value: Date | string | null | undefined,
  period: RecoveryBoardPeriod,
  now: Date = new Date(),
) => {
  const start = recoveryPeriodStart(period, now);
  if (!start) return true;
  const date = toDate(value);
  return Boolean(date && date.getTime() >= start.getTime());
};

const STALE_PROCESSING_MS = 2 * 60 * 60 * 1000;

export const resolveOpenRecoveryStaleLabel = (
  recovery: {
    nextRetryAt?: Date | string | null;
    status: string;
    updatedAt?: Date | string | null;
  },
  now: Date = new Date(),
) => {
  if (!isOpenRecoveryBoardStatus(recovery.status)) return null;

  if (recovery.status === RECOVERY_STATUS.PROCESSING) {
    const updatedAt = toDate(recovery.updatedAt);
    if (updatedAt && now.getTime() - updatedAt.getTime() > STALE_PROCESSING_MS) {
      return "Tentative en cours depuis plus de 2 heures. Aucune modification automatique.";
    }
  }

  const nextRetryAt = toDate(recovery.nextRetryAt);
  if (nextRetryAt && nextRetryAt.getTime() < now.getTime()) {
    return "Action attendue dépassée. Recovery obsolète signalée, sans modification automatique.";
  }

  return null;
};

export const compareOpenRecoveries = (
  left: {
    nextRetryAt?: Date | string | null;
    status: string;
    updatedAt?: Date | string | null;
  },
  right: {
    nextRetryAt?: Date | string | null;
    status: string;
    updatedAt?: Date | string | null;
  },
) => {
  const leftProcessing = left.status === RECOVERY_STATUS.PROCESSING ? 0 : 1;
  const rightProcessing = right.status === RECOVERY_STATUS.PROCESSING ? 0 : 1;
  if (leftProcessing !== rightProcessing) return leftProcessing - rightProcessing;

  const leftNext = toDate(left.nextRetryAt)?.getTime() ?? Number.POSITIVE_INFINITY;
  const rightNext =
    toDate(right.nextRetryAt)?.getTime() ?? Number.POSITIVE_INFINITY;
  if (leftNext !== rightNext) return leftNext - rightNext;

  const leftUpdated = toDate(left.updatedAt)?.getTime() ?? 0;
  const rightUpdated = toDate(right.updatedAt)?.getTime() ?? 0;
  return rightUpdated - leftUpdated;
};

export const paginateItems = <T>(items: T[], page: number, pageSize: number) => {
  const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.min(Math.max(page, 1), pageCount);
  const start = (safePage - 1) * pageSize;
  return {
    items: items.slice(start, start + pageSize),
    page: safePage,
    pageCount,
    total: items.length,
  };
};

export const summarizeRecoveryBoardIndicators = (
  rows: RecoveryBoardAmountRow[],
) => {
  const seen = new Set<string>();
  const openSelectionIds = new Set<string>();
  let outstandingAmount = 0;
  let outstandingCount = 0;
  let recoveredAmount = 0;
  let recoveredCount = 0;
  let finalFailedCount = 0;

  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);

    if (row.status === RECOVERY_STATUS.RECOVERED) {
      recoveredCount += 1;
      recoveredAmount +=
        parseAdminAmount(row.recoveredAmount) ??
        parseAdminAmount(row.boxSubscriptionPrice) ??
        0;
      continue;
    }

    if (row.status === RECOVERY_STATUS.FINAL_FAILED) {
      finalFailedCount += 1;
      continue;
    }

    if (!isOpenRecoveryBoardStatus(row.status)) continue;

    outstandingCount += 1;
    outstandingAmount += parseAdminAmount(row.boxSubscriptionPrice) ?? 0;
    openSelectionIds.add(row.selectionId);
  }

  return {
    finalFailedCount,
    outstandingAmount,
    outstandingCount,
    outstandingSubscriberCount: openSelectionIds.size,
    recoveredAmount,
    recoveredCount,
  };
};

export const recoveryMatchesSearch = (
  recovery: {
    customerEmail?: string | null;
    customerName?: string | null;
    recoveredOrderName?: string | null;
    shopifyOrderName?: string | null;
  },
  query: string,
) => {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [recovery.customerName, recovery.customerEmail, recovery.shopifyOrderName, recovery.recoveredOrderName]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLowerCase().includes(needle));
};

const toDate = (value: Date | string | null | undefined) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
