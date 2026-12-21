import { Form, useSearchParams } from "react-router";

import { RecoveryPaymentCard } from "./subscriptions-recovery-card";
import {
  ADMIN_AMOUNT_UNAVAILABLE,
  formatAdminAmountEuro,
} from "./subscriptions-recovery-presentation";
import {
  buttonRowStyle,
  primaryButtonStyle,
  recoveryBoardGridStyle,
  recoveryBoardPagerStyle,
  recoveryBoardSearchInputStyle,
  recoveryBoardSearchStyle,
  recoveryBoardStatLabelStyle,
  recoveryBoardStatStyle,
  recoveryBoardStatValueStyle,
  recoverySectionSummaryStyle,
  secondaryButtonStyle,
} from "./subscriptions-styles";
import type {
  RecoveryBoardData,
  SubscriptionRecoveryDto,
} from "./subscriptions-types";

const TAB_LABELS = {
  final_failed: "Échecs définitifs",
  open: "À régulariser",
  recovered: "Récupérés",
} as const;

const PERIOD_LABELS = [
  ["7", "7 derniers jours"],
  ["30", "30 derniers jours"],
  ["90", "90 derniers jours"],
  ["all", "Tout l'historique"],
] as const;

const emptyStateForTab = (tab: RecoveryBoardData["tab"]) => {
  if (tab === "recovered") return "Aucun paiement récupéré sur cette période.";
  if (tab === "final_failed") return "Aucun échec définitif sur cette période.";
  return "Tous les paiements sont à jour.";
};

export const RecoveryBoardSection = ({
  recoveries,
  recoveryBoard,
  showRecoveryDevRetry,
}: {
  recoveries: SubscriptionRecoveryDto[];
  recoveryBoard: RecoveryBoardData;
  showRecoveryDevRetry: boolean;
}) => {
  const [searchParams, setSearchParams] = useSearchParams();
  const statusFilter = searchParams.get("status");
  const outstandingUnknownCount =
    recoveryBoard.indicators.outstandingUnknownCount ?? 0;
  const outstandingEstimatedCount =
    recoveryBoard.indicators.outstandingEstimatedCount ?? 0;
  const outstandingEstimatedAmount =
    recoveryBoard.indicators.outstandingEstimatedAmount ?? 0;
  const outstandingRecoverableCount =
    recoveryBoard.indicators.outstandingRecoverableCount ??
    recoveryBoard.indicators.outstandingCount;
  const outstandingTerminalOpenCount =
    recoveryBoard.indicators.outstandingTerminalOpenCount ?? 0;
  const recoveredUnknownCount =
    recoveryBoard.indicators.recoveredUnknownCount ?? 0;
  const outstandingAmountLabel =
    outstandingRecoverableCount > 0 &&
    outstandingUnknownCount === outstandingRecoverableCount &&
    outstandingEstimatedCount === 0 &&
    (recoveryBoard.indicators.outstandingAmount ?? 0) === 0
      ? ADMIN_AMOUNT_UNAVAILABLE
      : (formatAdminAmountEuro(recoveryBoard.indicators.outstandingAmount) ??
        "0 €");
  const recoveredAmountLabel =
    recoveryBoard.indicators.recoveredCount > 0 &&
    recoveredUnknownCount === recoveryBoard.indicators.recoveredCount
      ? ADMIN_AMOUNT_UNAVAILABLE
      : (formatAdminAmountEuro(recoveryBoard.indicators.recoveredAmount) ??
        "0 €");
  const periodLabel =
    PERIOD_LABELS.find(([value]) => value === recoveryBoard.period)?.[1] ??
    "30 derniers jours";

  const updateBoardParams = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(patch)) {
      if (value == null || value === "") next.delete(key);
      else next.set(key, value);
    }
    setSearchParams(next);
  };

  return (
    <s-stack gap="base">
      <div style={recoveryBoardGridStyle}>
        <div style={recoveryBoardStatStyle}>
          <p style={recoveryBoardStatLabelStyle}>
            Montant confirmé à régulariser
          </p>
          <p style={recoveryBoardStatValueStyle}>{outstandingAmountLabel}</p>
          {outstandingEstimatedCount > 0 ? (
            <p style={recoveryBoardStatLabelStyle}>
              {formatAdminAmountEuro(outstandingEstimatedAmount)} estimé
              {outstandingEstimatedCount > 1
                ? ` · ${outstandingEstimatedCount} montants estimés`
                : " · montant estimé, non certain"}
            </p>
          ) : null}
          {outstandingUnknownCount > 0 ? (
            <p style={recoveryBoardStatLabelStyle}>
              {outstandingUnknownCount} montant
              {outstandingUnknownCount > 1 ? "s" : ""} non disponible
              {outstandingUnknownCount > 1 ? "s" : ""}
            </p>
          ) : null}
          {outstandingTerminalOpenCount > 0 ? (
            <p style={recoveryBoardStatLabelStyle}>
              {outstandingTerminalOpenCount} recovery
              {outstandingTerminalOpenCount > 1 ? "s" : ""} ouverte
              {outstandingTerminalOpenCount > 1 ? "s" : ""} sur contrat
              terminal, hors montant récupérable
            </p>
          ) : null}
        </div>
        <div style={recoveryBoardStatStyle}>
          <p style={recoveryBoardStatLabelStyle}>Abonnés concernés</p>
          <p style={recoveryBoardStatValueStyle}>
            {recoveryBoard.indicators.outstandingSubscriberCount}
          </p>
        </div>
        <div style={recoveryBoardStatStyle}>
          <p style={recoveryBoardStatLabelStyle}>
            Montant récupéré · {periodLabel}
          </p>
          <p style={recoveryBoardStatValueStyle}>{recoveredAmountLabel}</p>
          {recoveredUnknownCount > 0 ? (
            <p style={recoveryBoardStatLabelStyle}>
              {recoveredUnknownCount} montant
              {recoveredUnknownCount > 1 ? "s" : ""} non disponible
              {recoveredUnknownCount > 1 ? "s" : ""}
            </p>
          ) : null}
        </div>
        <div style={recoveryBoardStatStyle}>
          <p style={recoveryBoardStatLabelStyle}>
            Paiements récupérés · {periodLabel}
          </p>
          <p style={recoveryBoardStatValueStyle}>
            {recoveryBoard.indicators.recoveredCount}
          </p>
        </div>
      </div>

      <div style={buttonRowStyle}>
        {(
          [
            ["open", recoveryBoard.tabCounts.open],
            ["recovered", recoveryBoard.tabCounts.recovered],
            ["final_failed", recoveryBoard.tabCounts.finalFailed],
          ] as const
        ).map(([tab, count]) => (
          <button
            key={tab}
            onClick={() =>
              updateBoardParams({
                recoveryPage: null,
                recoveryTab: tab === "open" ? null : tab,
              })
            }
            style={
              recoveryBoard.tab === tab ? primaryButtonStyle : secondaryButtonStyle
            }
            type="button"
          >
            {TAB_LABELS[tab]} ({count})
          </button>
        ))}
      </div>

      {recoveryBoard.tab !== "open" ? (
        <div style={buttonRowStyle}>
          {PERIOD_LABELS.map(([value, label]) => (
            <button
              key={value}
              onClick={() =>
                updateBoardParams({
                  recoveryPage: null,
                  recoveryPeriod: value === "30" ? null : value,
                })
              }
              style={
                recoveryBoard.period === value
                  ? primaryButtonStyle
                  : secondaryButtonStyle
              }
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
      ) : (
        <p style={recoverySectionSummaryStyle}>
          À régulariser : toutes les recoveries encore ouvertes, sans limite de
          date.
        </p>
      )}

      <Form method="get" style={recoveryBoardSearchStyle}>
        {statusFilter ? (
          <input name="status" type="hidden" value={statusFilter} />
        ) : null}
        {recoveryBoard.tab !== "open" ? (
          <input name="recoveryTab" type="hidden" value={recoveryBoard.tab} />
        ) : null}
        {recoveryBoard.period !== "30" ? (
          <input
            name="recoveryPeriod"
            type="hidden"
            value={recoveryBoard.period}
          />
        ) : null}
        <input
          aria-label="Rechercher un paiement"
          defaultValue={recoveryBoard.query}
          name="recoveryQ"
          placeholder="Nom, email ou numéro de commande"
          style={recoveryBoardSearchInputStyle}
          type="search"
        />
        <button style={secondaryButtonStyle} type="submit">
          Rechercher
        </button>
      </Form>

      {recoveries.length === 0 ? (
        <p style={recoverySectionSummaryStyle}>
          {recoveryBoard.query
            ? "Aucun paiement ne correspond à cette recherche."
            : emptyStateForTab(recoveryBoard.tab)}
        </p>
      ) : (
        recoveries.map((recovery) => (
          <RecoveryPaymentCard
            key={recovery.id}
            recovery={recovery}
            showRecoveryDevRetry={showRecoveryDevRetry}
          />
        ))
      )}

      {recoveryBoard.totalInTab > recoveryBoard.pageSize ? (
        <div style={recoveryBoardPagerStyle}>
          <button
            disabled={recoveryBoard.page <= 1}
            onClick={() =>
              updateBoardParams({
                recoveryPage:
                  recoveryBoard.page - 1 <= 1
                    ? null
                    : String(recoveryBoard.page - 1),
              })
            }
            style={secondaryButtonStyle}
            type="button"
          >
            Page précédente
          </button>
          <p style={recoverySectionSummaryStyle}>
            Page {recoveryBoard.page} / {recoveryBoard.pageCount} ·{" "}
            {recoveryBoard.totalInTab} au total
          </p>
          <button
            disabled={recoveryBoard.page >= recoveryBoard.pageCount}
            onClick={() =>
              updateBoardParams({
                recoveryPage: String(recoveryBoard.page + 1),
              })
            }
            style={secondaryButtonStyle}
            type="button"
          >
            Page suivante
          </button>
        </div>
      ) : null}
    </s-stack>
  );
};
