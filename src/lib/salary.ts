/**
 * Monthly salary (User.monthlySalary, take-home): an expected figure, never recorded by itself.
 * Until this cycle's salary is recorded, the dashboard counts it as expected income in what's left
 * and the daily allowance, and offers a one-tap "record it" card (dismissible per cycle).
 *
 * "Received" = any INCOME in the built-in Salary category within the pay cycle, or in the few days
 * before it starts: pay due on a weekend or holiday often arrives a day or two early, and that money
 * is already in the carry-over, so counting it again as expected would show it twice. Pure.
 */
import type { Cycle } from "@/lib/pay-cycle"
import { MAX_AMOUNT, roundMoney, sumMoney } from "@/lib/money"

/** The built-in income category salary is recorded in (src/lib/categories.ts) */
export const SALARY_CATEGORY = "Salary"
/** Days before a cycle starts in which a salary still counts as that cycle's (paid early) */
export const EARLY_PAY_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

/** The window a salary for cycle `c` may be dated in: from EARLY_PAY_DAYS before it starts to its end. */
export function salaryWindow(c: Pick<Cycle, "gte" | "lt">) {
  return { gte: new Date(c.gte.getTime() - EARLY_PAY_DAYS * DAY_MS), lt: c.lt }
}

/** A cycle's key ("2026-12", 1-based month), used to remember a dismissed record card. */
export const cycleKey = (c: Pick<Cycle, "year" | "month">) => `${c.year}-${String(c.month + 1).padStart(2, "0")}`

type Income = { type: string; amount: number; date: Date; category: string | null | undefined }

/** Salary recorded for cycle `c` (see the rule at the top): its total and whether any arrived. */
export function salaryReceived(incomes: Income[], c: Pick<Cycle, "gte" | "lt">) {
  const w = salaryWindow(c)
  const rows = incomes.filter(t => t.type === "INCOME" && t.category === SALARY_CATEGORY && t.date >= w.gte && t.date < w.lt)
  const amount = sumMoney(rows.map(t => t.amount))
  return { received: rows.length > 0, amount }
}

/** Income still expected this cycle: the monthly salary until it's received, otherwise nothing. */
export function expectedIncome(monthlySalary: number | null | undefined, received: boolean) {
  return !received && monthlySalary && monthlySalary > 0 ? roundMoney(monthlySalary) : 0
}

/**
 * Whether to offer "บันทึกเงินเดือนรอบนี้": a salary is set, it isn't recorded yet, the card wasn't
 * dismissed for this cycle, and it's the current cycle (which starts on payday, so it's payday or later).
 */
export function showRecordSalary(o: { monthlySalary: number | null | undefined; received: boolean; dismissedCycle: string | null | undefined; cycle: Pick<Cycle, "year" | "month">; isCurrent: boolean }) {
  return !!o.monthlySalary && o.monthlySalary > 0 && !o.received && o.isCurrent && o.dismissedCycle !== cycleKey(o.cycle)
}

/** Spending as a whole-number share of salary (the amount received, else the monthly figure), or null. */
export function shareOfSalary(expense: number, receivedAmount: number, monthlySalary: number | null | undefined) {
  const base = receivedAmount > 0 ? receivedAmount : monthlySalary && monthlySalary > 0 ? monthlySalary : 0
  return base > 0 ? Math.round((expense / base) * 100) : null
}

/**
 * The income fixed costs are compared with: the monthly salary while this month's income hasn't
 * arrived (or there's no history to average), otherwise the average monthly income.
 */
export function fixedCostIncomeBase(avgIncome: number | null, monthlySalary: number | null | undefined, incomeThisMonth: number): { income: number | null; source: "average" | "salary" | null } {
  const salary = monthlySalary && monthlySalary > 0 ? roundMoney(monthlySalary) : null
  if (salary !== null && (incomeThisMonth <= 0 || avgIncome === null)) return { income: salary, source: "salary" }
  if (avgIncome !== null && avgIncome > 0) return { income: avgIncome, source: "average" }
  return { income: null, source: null }
}

/**
 * User.monthlySalary as a number. The query extension in src/lib/db.ts already returns a number at
 * run time, but the column stays out of its typed result extension: that would change Prisma's
 * `User` type, which LINE code passes around as-is. Number() is right for both.
 */
export function monthlySalaryOf(user: { monthlySalary?: unknown } | null | undefined): number | null {
  const v = user?.monthlySalary
  if (v == null) return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? roundMoney(n) : null
}

/** Validates a salary amount typed by the user: positive, at most MAX_AMOUNT, rounded to the satang. Null when invalid. */
export function parseSalary(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value.replace(/[,\s฿]/g, "")) : value
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return null
  return roundMoney(n)
}
