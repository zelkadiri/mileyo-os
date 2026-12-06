-- Persist Mileyo paid-cycle due at claim time for deterministic NBD advance.
-- Additive / nullable — does not rewrite historical rows or charge anyone.

BEGIN;

ALTER TABLE "SubscriptionBillingCycleClaim"
  ADD COLUMN IF NOT EXISTS "billingCycleDueAt" TIMESTAMP(3);

COMMIT;
