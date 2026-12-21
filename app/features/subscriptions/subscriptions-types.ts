import type { SubscriptionObjective } from "../../constants/subscriptionObjective";

export type SubscriptionRecoveryDto = {
  billingCycleKey: string;
  boxSubscriptionPrice: string | null;
  boxTitle: string | null;
  customerEmail: string | null;
  customerName: string | null;
  deadlinesElapsed: number;
  failureCount: number;
  finalizationReason: string | null;
  finalizedAt: Date | null;
  lastDeadlineOutcome: string | null;
  id: string;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  lastFailureAt: Date | null;
  mealsCount: number | null;
  nextRetryAt: Date | null;
  dueAmount: string | null;
  dueAmountRecoverable: boolean;
  dueAmountReliability: "confirmed" | "estimated" | "unknown" | null;
  recoveredAmount: string | null;
  recoveredAt: Date | null;
  recoveredOrderName: string | null;
  selectionId: string;
  selectionStatus: string | null;
  shopifyOrderName: string | null;
  staleLabel: string | null;
  status: string;
};

export type RecoveryBoardTabCounts = {
  finalFailed: number;
  open: number;
  recovered: number;
};

export type RecoveryBoardIndicators = {
  outstandingAmount: number;
  outstandingCount: number;
  outstandingEstimatedAmount: number;
  outstandingEstimatedCount: number;
  outstandingRecoverableCount: number;
  outstandingSubscriberCount: number;
  outstandingUnknownCount: number;
  outstandingTerminalOpenAmount: number;
  outstandingTerminalOpenCount: number;
  outstandingTerminalOpenEstimatedAmount: number;
  outstandingTerminalOpenUnknownCount: number;
  recoveredAmount: number;
  recoveredCount: number;
  recoveredUnknownCount: number;
};

export type RecoveryBoardData = {
  indicators: RecoveryBoardIndicators;
  page: number;
  pageCount: number;
  pageSize: number;
  period: "7" | "30" | "90" | "all";
  query: string;
  tab: "open" | "recovered" | "final_failed";
  tabCounts: RecoveryBoardTabCounts;
  totalInTab: number;
};

export type SubscriptionStatusCounts = {
  active: number;
  cancelled: number;
  expired: number;
  failed: number;
  other: number;
  paused: number;
};

export type SubscriptionSelectionDto = {
  active: boolean;
  boxSubscriptionPrice: string | null;
  boxTitle: string | null;
  createdAt: Date;
  customerEmail: string | null;
  customerName: string | null;
  id: string;
  isTerminal: boolean;
  lastBillingAttemptAt: Date | null;
  lastBillingAttemptError: string | null;
  lastBillingAttemptStatus: string | null;
  mealsCount: number | null;
  nextBillingDate: Date | null;
  /** Current / next-cycle objective from live contract variant (not BoxOrder). */
  objective: SubscriptionObjective | null;
  selectedMeals: unknown;
  shopifyOrderId: string;
  shopifyOrderName: string | null;
  status: string;
  subscriptionContractId: string | null;
  updatedAt: Date;
};

export type SubscriptionsPageData = {
  hiddenDuplicateCount: number;
  paymentRecoveries: SubscriptionRecoveryDto[];
  recoveryBoard: RecoveryBoardData;
  selections: SubscriptionSelectionDto[];
  showRecoveryDevRetry: boolean;
  showSubscriptionTestActions: boolean;
  statusCounts: SubscriptionStatusCounts;
};
