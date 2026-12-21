-- Additive recovery deadline / finalization metadata.
-- Does not rewrite historical rows, does not charge, does not backfill PROD.

BEGIN;

ALTER TABLE "SubscriptionPaymentRecovery"
  ADD COLUMN IF NOT EXISTS "finalizationReason" TEXT,
  ADD COLUMN IF NOT EXISTS "finalizedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "recoveryAnchorAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deadlinesElapsed" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lastDeadlineOutcome" TEXT;

COMMIT;
