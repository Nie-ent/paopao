-- Credit cards: statement and due days (1–31, CREDIT_CARD accounts only), and the Bangkok day the
-- due-date reminder was last pushed. Additive and nullable: existing rows are unchanged.

-- AlterTable
ALTER TABLE "Account" ADD COLUMN     "statementDay" INTEGER,
ADD COLUMN     "dueDay" INTEGER,
ADD COLUMN     "dueRemindedOn" TEXT;
