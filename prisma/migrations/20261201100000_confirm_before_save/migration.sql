-- AlterTable
ALTER TABLE "User" ADD COLUMN     "confirmBeforeSave" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "amountEditTarget" TEXT,
ADD COLUMN     "amountEditUntil" TIMESTAMP(3);
