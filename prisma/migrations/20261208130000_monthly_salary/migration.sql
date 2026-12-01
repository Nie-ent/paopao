-- Monthly salary: the user's take-home pay (expected income until this cycle's salary is recorded;
-- never recorded automatically) and the pay cycle ("2026-12") whose "record salary" card was
-- dismissed. Additive and nullable: existing rows are unchanged.

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "monthlySalary" DECIMAL(12,2),
ADD COLUMN     "salaryCardDismissedCycle" TEXT;
