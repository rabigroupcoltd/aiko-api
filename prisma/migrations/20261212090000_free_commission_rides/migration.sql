-- Free-ride promo: a customer's first few orders carry no platform commission.
-- The customer pays only the rider's share (fare = originalFare - commission).

-- AlterTable
ALTER TABLE "Order" ADD COLUMN "commissionWaived" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "originalFare" DOUBLE PRECISION;

-- CreateIndex
CREATE INDEX "Order_userId_commissionWaived_idx" ON "Order"("userId", "commissionWaived");
