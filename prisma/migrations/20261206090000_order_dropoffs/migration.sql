-- Multi-drop orders: one pickup, up to 3 drop-offs. Single-drop orders keep
-- using the Order.dropoff* columns and get no rows here.

-- CreateEnum
CREATE TYPE "DropoffStatus" AS ENUM ('PENDING', 'DELIVERED');

-- CreateTable
CREATE TABLE "order_dropoffs" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "location" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "phone" VARCHAR(20),
    "status" "DropoffStatus" NOT NULL DEFAULT 'PENDING',
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_dropoffs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_dropoffs_orderId_sequence_key" ON "order_dropoffs"("orderId", "sequence");

-- AddForeignKey
ALTER TABLE "order_dropoffs" ADD CONSTRAINT "order_dropoffs_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

