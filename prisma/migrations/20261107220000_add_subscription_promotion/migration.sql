-- Native Shopify SubscriptionManualDiscount orchestration for existing contracts.
-- Shopify remains the discount engine; Mileyo schedules / verifies only.

CREATE TABLE "SubscriptionPromotion" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "subscriptionContractId" TEXT NOT NULL,
    "subscriptionMealSelectionId" TEXT,
    "operationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "valueCents" INTEGER,
    "valuePercent" INTEGER,
    "cycleLimit" INTEGER,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "status" TEXT NOT NULL,
    "commercialReason" TEXT,
    "shopifyDiscountId" TEXT,
    "shopifyDiscountTitle" TEXT,
    "appliedAt" TIMESTAMP(3),
    "removedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "lastVerifiedAmountCents" INTEGER,
    "lastVerifiedAt" TIMESTAMP(3),
    "historyJson" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionPromotion_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SubscriptionPromotion_shop_operationId_key"
ON "SubscriptionPromotion"("shop", "operationId");

CREATE INDEX "SubscriptionPromotion_shop_status_idx"
ON "SubscriptionPromotion"("shop", "status");

CREATE INDEX "SubscriptionPromotion_subscriptionContractId_status_idx"
ON "SubscriptionPromotion"("subscriptionContractId", "status");

CREATE INDEX "SubscriptionPromotion_subscriptionMealSelectionId_status_idx"
ON "SubscriptionPromotion"("subscriptionMealSelectionId", "status");

CREATE INDEX "SubscriptionPromotion_shop_startsAt_status_idx"
ON "SubscriptionPromotion"("shop", "startsAt", "status");

ALTER TABLE "SubscriptionPromotion"
ADD CONSTRAINT "SubscriptionPromotion_subscriptionMealSelectionId_fkey"
FOREIGN KEY ("subscriptionMealSelectionId") REFERENCES "SubscriptionMealSelection"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
