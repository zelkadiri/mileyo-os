-- Short-lived lease columns for post-payment NBD advance serialization.
-- Additive / nullable — crash auto-expires via nbdAdvanceLockExpiresAt.

BEGIN;

ALTER TABLE "SubscriptionMealSelection"
  ADD COLUMN IF NOT EXISTS "nbdAdvanceLockToken" TEXT,
  ADD COLUMN IF NOT EXISTS "nbdAdvanceLockExpiresAt" TIMESTAMP(3);

COMMIT;
