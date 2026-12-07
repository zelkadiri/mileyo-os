/**
 * Temporary P0 billing holds — contract stays ACTIVE; all charge entry points skip.
 * Clear an id only after deliveries / refunds / NBD are reconciled by ops.
 * Never auto-schedule the next renewal for held contracts.
 *
 * 2026-11-10: 26652508488 (Hossam) cleared after Shopify A3 Saturday realign +
 * calendar sync (NBD 2026-11-13T23:05:00Z / NSDD 2026-11-19). List empty until
 * the next incident — re-add numeric contract ids here to re-enable a hold.
 *
 * 2026-12-06 Phase 12: Rania Omari (27190526280) + Abdou Tounkara (27247182152)
 * — misaligned Shopify calendar, NBD 2026-12-05 unpaid, delivery 2026-12-10.
 *
 * 2026-12-07 Phase 17: commercial abandon of Dec 5 (€240); no Dec 10 delivery;
 * resume Sat 12 Dec 00:05 Paris / delivery Thu 17 after payment. A3 applied
 * under hold. Cleared after NBD reprogramming to 2026-12-11T23:05:00Z + ops GO.
 */
export const SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS = [] as const;

export const isSubscriptionBillingIncidentHeld = (
  subscriptionContractId: string | null | undefined,
): boolean => {
  if (!subscriptionContractId) {
    return false;
  }
  const normalized = subscriptionContractId.replace(
    /^gid:\/\/shopify\/SubscriptionContract\//,
    "",
  );
  return (SUBSCRIPTION_BILLING_INCIDENT_HOLD_CONTRACT_IDS as readonly string[]).includes(
    normalized,
  );
};
