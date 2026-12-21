import { Form } from "react-router";

import {
  DEV_RECOVERY_RETRY_DEFAULT_NOW,
  formatRecoveryStatusLabel,
  recoveryRetryConfirmMessage,
} from "./subscriptions-formatters";
import {
  ADMIN_AMOUNT_UNAVAILABLE,
  formatAdminAmountEuro,
  formatAdminParisDateTime,
  formatAdminReliabilityAmount,
  parseAdminAmount,
  resolveRecoveryPresentation,
} from "./subscriptions-recovery-presentation";
import {
  recoveryAmountStyle,
  recoveryAttemptSegmentStyle,
  recoveryAttemptTrackStyle,
  recoveryBadgeStyle,
  recoveryCardBodyStyle,
  recoveryCardHeaderStyle,
  recoveryCardStyle,
  recoveryCheckTitleStyle,
  recoveryCustomerBlockStyle,
  recoveryCustomerNameStyle,
  recoveryDetailsStyle,
  recoveryDetailsSummaryStyle,
  recoveryDevButtonStyle,
  recoveryDividerStyle,
  recoveryMetaRowStyle,
  recoveryMutedStyle,
  recoveryReasonStyle,
  recoveryTextStyle,
} from "./subscriptions-styles";
import type { SubscriptionRecoveryDto } from "./subscriptions-types";

const amountsDiffer = (
  left: string | number | null | undefined,
  right: string | number | null | undefined,
) => {
  const leftAmount = parseAdminAmount(left);
  const rightAmount = parseAdminAmount(right);
  if (leftAmount == null || rightAmount == null) {
    return Boolean(left && right && String(left) !== String(right));
  }
  return leftAmount !== rightAmount;
};

export const RecoveryPaymentCard = ({
  recovery,
  showRecoveryDevRetry,
}: {
  recovery: SubscriptionRecoveryDto;
  showRecoveryDevRetry: boolean;
}) => {
  const presentation = resolveRecoveryPresentation(recovery);
  const weeklyPriceLabel = formatAdminAmountEuro(recovery.boxSubscriptionPrice);
  const recoveredAmountLabel = formatAdminAmountEuro(recovery.recoveredAmount);
  const dueAmountLabel = formatAdminReliabilityAmount({
    amount: recovery.dueAmount,
    recoverable: recovery.dueAmountRecoverable,
    reliability: recovery.dueAmountReliability ?? (recovery.dueAmount ? "estimated" : "unknown"),
  });
  const headerAmountLabel =
    presentation.kind === "recovered"
      ? recoveredAmountLabel
      : dueAmountLabel;
  const headerAmountDisplay = headerAmountLabel ?? ADMIN_AMOUNT_UNAVAILABLE;
  const nextBankRetryLabel = formatAdminParisDateTime(
    presentation.nextBankRetryEstimatedAt,
  );
  const nextBankEligibleLabel = formatAdminParisDateTime(
    presentation.nextBankRetryAt,
  );
  const nextCheckLabel = formatAdminParisDateTime(
    presentation.nextCheckEstimatedAt,
  );
  const nextCheckEligibleLabel = formatAdminParisDateTime(
    presentation.nextCheckAt,
  );
  const recoveredAtLabel = formatAdminParisDateTime(presentation.recoveredAt);
  const showWeeklyPriceSeparately =
    presentation.kind === "recovered"
      ? amountsDiffer(recovery.recoveredAmount, recovery.boxSubscriptionPrice)
      : false;

  return (
    <div data-recovery-card="" style={recoveryCardStyle}>
      <s-box borderRadius="base" borderWidth="base" padding="base">
        <div style={recoveryCardBodyStyle}>
          <div style={recoveryCardHeaderStyle}>
            <div style={recoveryCustomerBlockStyle}>
              <p style={recoveryCustomerNameStyle}>
                {recovery.customerName ??
                  recovery.customerEmail ??
                  "Client non renseigné"}
              </p>
              {recovery.customerName && recovery.customerEmail ? (
                <p style={recoveryMutedStyle}>{recovery.customerEmail}</p>
              ) : null}
              {presentation.reasonLabel ? (
                <p style={recoveryReasonStyle}>{presentation.reasonLabel}</p>
              ) : null}
            </div>
            <p data-recovery-amount="" style={recoveryAmountStyle}>
              {headerAmountDisplay}
            </p>
          </div>
          <div style={recoveryMetaRowStyle}>
            <span style={recoveryBadgeStyle(presentation.badgeTone)}>
              {presentation.badgeLabel}
            </span>
            {presentation.deadlineSummary ? (
              <p style={recoveryTextStyle}>{presentation.deadlineSummary}</p>
            ) : presentation.showAttemptProgress ? (
              <p style={recoveryTextStyle}>
                {recovery.failureCount} prélèvement
                {recovery.failureCount > 1 ? "s" : ""} refusé
                {recovery.failureCount > 1 ? "s" : ""}
              </p>
            ) : presentation.kind === "payment_method_wait" ||
              presentation.kind === "temporary_check" ? (
              <p style={recoveryTextStyle}>
                Tentatives de prélèvement {presentation.attemptsLabel}
              </p>
            ) : null}
          </div>
          {presentation.showAttemptProgress ? (
            <div
              aria-label={`${recovery.failureCount} prélèvements bancaires refusés`}
              style={recoveryAttemptTrackStyle}
            >
              {[0, 1, 2].map((index) => (
                <div
                  key={`${recovery.id}-attempt-${index}`}
                  style={recoveryAttemptSegmentStyle(
                    index < presentation.filledAttempts,
                    presentation.progressTone ?? "warning",
                  )}
                />
              ))}
            </div>
          ) : null}
          {presentation.showAutomaticCheck ? (
            <>
              <hr style={recoveryDividerStyle} />
              <p style={recoveryCheckTitleStyle}>
                <span aria-hidden="true">↻</span>
                Vérification automatique active
              </p>
              <p style={recoveryMutedStyle}>
                Le prélèvement sera retenté dès qu’un moyen de paiement valide
                sera détecté, si le renouvellement reste éligible.
              </p>
            </>
          ) : null}
          {presentation.kind === "temporary_check" ? (
            <p style={recoveryMutedStyle}>
              Shopify est temporairement inaccessible. Aucune carte n’est
              considérée comme révoquée sur cette seule erreur.
            </p>
          ) : null}
          {presentation.showFutureAttempt && nextBankRetryLabel ? (
            <>
              <p style={recoveryTextStyle}>
                Prochaine tentative bancaire estimée : {nextBankRetryLabel}
              </p>
              {nextBankEligibleLabel &&
              presentation.nextBankRetryAt?.getTime() !==
                presentation.nextBankRetryEstimatedAt?.getTime() ? (
                <p style={recoveryMutedStyle}>
                  Éligible à partir de {nextBankEligibleLabel}. Le cron horaire
                  traite ensuite le dossier.
                </p>
              ) : (
                <p style={recoveryMutedStyle}>
                  Estimation selon le cron horaire, en heure de Paris.
                </p>
              )}
            </>
          ) : null}
          {presentation.showAutomaticCheck && nextCheckLabel ? (
            <>
              <p style={recoveryTextStyle}>
                Prochaine vérification estimée : {nextCheckLabel}
              </p>
              {nextCheckEligibleLabel &&
              presentation.nextCheckAt?.getTime() !==
                presentation.nextCheckEstimatedAt?.getTime() ? (
                <p style={recoveryMutedStyle}>
                  Vérification éligible à partir de {nextCheckEligibleLabel}. Ce
                  n’est pas une tentative bancaire.
                </p>
              ) : (
                <p style={recoveryMutedStyle}>
                  Vérification du moyen de paiement, pas un prélèvement.
                </p>
              )}
            </>
          ) : null}
          {recovery.staleLabel ? (
            <p style={recoveryMutedStyle}>{recovery.staleLabel}</p>
          ) : null}
          {presentation.kind === "recovered" ? (
            <>
              <p style={recoveryTextStyle}>
                Montant encaissé : {headerAmountDisplay}
              </p>
              {recovery.boxTitle ? (
                <p style={recoveryTextStyle}>Formule : {recovery.boxTitle}</p>
              ) : null}
              {showWeeklyPriceSeparately && weeklyPriceLabel ? (
                <p style={recoveryMutedStyle}>
                  Prix hebdomadaire : {weeklyPriceLabel} / semaine
                </p>
              ) : null}
              {recoveredAtLabel ? (
                <p style={recoveryTextStyle}>
                  Date de récupération : {recoveredAtLabel}
                </p>
              ) : null}
              {presentation.recoveredOrderName ? (
                <p style={recoveryTextStyle}>
                  Commande associée : {presentation.recoveredOrderName}
                </p>
              ) : null}
            </>
          ) : null}
          {presentation.kind === "final_failed" ? (
            <>
              {formatAdminParisDateTime(recovery.finalizedAt) ? (
                <p style={recoveryTextStyle}>
                  Date de finalisation :{" "}
                  {formatAdminParisDateTime(recovery.finalizedAt)}
                </p>
              ) : null}
              {presentation.finalizationReasonLabel ? (
                <p style={recoveryTextStyle}>
                  Motif terminal : {presentation.finalizationReasonLabel}
                </p>
              ) : null}
              {presentation.subscriptionStatusLabel ? (
                <p style={recoveryTextStyle}>
                  Statut de l’abonnement : {presentation.subscriptionStatusLabel}
                </p>
              ) : null}
            </>
          ) : null}
          {recovery.selectionStatus === "paused" &&
          presentation.kind !== "final_failed" ? (
            <p style={recoveryTextStyle}>
              Abonnement en pause volontaire ou administrative.
            </p>
          ) : null}
          {recovery.selectionStatus === "cancelled" ? (
            <p style={recoveryTextStyle}>
              Abonnement annulé — aucune tentative future.
            </p>
          ) : null}
          {presentation.kind !== "recovered" &&
          presentation.kind !== "final_failed" &&
          recovery.dueAmountReliability === "estimated" ? (
            <p style={recoveryMutedStyle}>
              Montant estimé à partir du dernier paiement connu. Ce n’est pas un
              montant financier certain du cycle en échec.
            </p>
          ) : null}
          {recovery.dueAmountRecoverable === false ? (
            <p style={recoveryMutedStyle}>
              Recovery ouverte sur contrat terminal. L’anomalie reste visible.
              Ce montant n’est pas récupérable.
            </p>
          ) : null}
          <details style={recoveryDetailsStyle}>
            <summary style={recoveryDetailsSummaryStyle}>
              Détails client et formule
            </summary>
            <p style={recoveryTextStyle}>
              Première commande :{" "}
              {recovery.shopifyOrderName ?? recovery.selectionId}
            </p>
            <p style={recoveryTextStyle}>
              Formule d’abonnement : {recovery.boxTitle ?? "Non renseignée"}
            </p>
            {recovery.mealsCount ? (
              <p style={recoveryTextStyle}>
                Nombre de repas : {recovery.mealsCount}
              </p>
            ) : null}
            {weeklyPriceLabel ? (
              <p style={recoveryTextStyle}>
                Prix hebdomadaire : {weeklyPriceLabel} / semaine
              </p>
            ) : null}
            {recovery.customerEmail ? (
              <p style={recoveryTextStyle}>Email : {recovery.customerEmail}</p>
            ) : null}
            <p style={recoveryTextStyle}>
              Statut technique : {formatRecoveryStatusLabel(recovery.status)}
            </p>
          </details>
          {showRecoveryDevRetry &&
          recovery.status !== "final_failed" &&
          recovery.status !== "recovered" ? (
            <Form
              method="post"
              onSubmit={(event) => {
                if (!confirm(recoveryRetryConfirmMessage)) {
                  event.preventDefault();
                }
              }}
            >
              <input name="intent" type="hidden" value="triggerRecoveryRetry" />
              <input
                name="selectionId"
                type="hidden"
                value={recovery.selectionId}
              />
              <s-stack gap="small">
                <label>
                  Horloge simulée ISO (test DEV — retry #1 dimanche
                  2026-08-22T22:05:00.000Z, retry #2 lundi
                  2026-08-23T22:05:00.000Z)
                  <input
                    defaultValue={DEV_RECOVERY_RETRY_DEFAULT_NOW}
                    name="simulatedNow"
                    style={{
                      boxSizing: "border-box",
                      display: "block",
                      font: "inherit",
                      marginTop: "0.35rem",
                      maxWidth: "100%",
                      padding: "0.4rem 0.5rem",
                      width: "100%",
                    }}
                    type="text"
                  />
                </label>
                <button style={recoveryDevButtonStyle} type="submit">
                  Déclencher retry recovery DEV
                </button>
              </s-stack>
            </Form>
          ) : null}
        </div>
      </s-box>
    </div>
  );
};
