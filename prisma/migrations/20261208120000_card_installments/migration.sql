-- Card limits and installment plans: a credit limit on cards, installment plans, and a link from the
-- transactions a plan posts. Additive: a new table, nullable columns and a unique index; existing
-- rows are unchanged.

-- AlterTable
ALTER TABLE "Account" ADD COLUMN     "creditLimit" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "installmentPlanId" TEXT,
ADD COLUMN     "installmentNo" INTEGER;

-- CreateTable
CREATE TABLE "InstallmentPlan" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cardAccountId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "principal" DECIMAL(12,2) NOT NULL,
    "fee" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "months" INTEGER NOT NULL,
    "purchaseDate" TIMESTAMP(3) NOT NULL,
    "firstBilledOn" TIMESTAMP(3) NOT NULL,
    "category" TEXT NOT NULL,
    "note" TEXT,
    "postedCount" INTEGER NOT NULL DEFAULT 0,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstallmentPlan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "InstallmentPlan_userId_idx" ON "InstallmentPlan"("userId");

-- CreateIndex
CREATE INDEX "InstallmentPlan_cardAccountId_idx" ON "InstallmentPlan"("cardAccountId");

-- CreateIndex
CREATE INDEX "InstallmentPlan_closedAt_idx" ON "InstallmentPlan"("closedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_installmentPlanId_installmentNo_key" ON "Transaction"("installmentPlanId", "installmentNo");

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_installmentPlanId_fkey" FOREIGN KEY ("installmentPlanId") REFERENCES "InstallmentPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstallmentPlan" ADD CONSTRAINT "InstallmentPlan_cardAccountId_fkey" FOREIGN KEY ("cardAccountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Like every table: only the app's server role reads it, never the public Supabase API
ALTER TABLE "InstallmentPlan" ENABLE ROW LEVEL SECURITY;
