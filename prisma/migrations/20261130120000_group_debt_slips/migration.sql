-- AlterTable
ALTER TABLE "GroupDebt" ADD COLUMN     "announcedAt" TIMESTAMP(3),
ADD COLUMN     "reportedAt" TIMESTAMP(3),
ADD COLUMN     "slipAmount" DECIMAL(12,2),
ADD COLUMN     "slipPath" TEXT;
