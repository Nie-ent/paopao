/**
 * Pure rules for "ล้างข้อมูล" (reset data) and "การนำเข้าล่าสุด" (undo a statement import).
 * The server actions in src/features/data-reset/actions.ts do the database work. Safe in client code.
 */
import { z } from "zod"
import { bangkokDate } from "@/lib/dates"
import { roundMoney } from "@/lib/money"

/** What the user must type to enable the reset button */
export const RESET_CONFIRM_PHRASE = "ล้างข้อมูล"

/** How many recent imports the settings list shows */
export const RECENT_IMPORTS_LIMIT = 10

/** True when the typed text is the confirm phrase (spaces around it and Unicode forms ignored). */
export function isResetConfirmed(typed: string | null | undefined) {
  return (typed ?? "").normalize("NFC").trim() === RESET_CONFIRM_PHRASE.normalize("NFC")
}

const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const resetInputSchema = z.object({
  scope: z.enum(["all", "range"]),
  from: dayString.optional(),
  to: dayString.optional(),
  goals: z.boolean().default(false),
  recurringBills: z.boolean().default(false),
  categories: z.boolean().default(false),
  confirm: z.string().max(50),
})

export type ResetInput = z.input<typeof resetInputSchema>

/** What one reset deletes. `range` is null for all transactions. */
export type ResetPlan = {
  range: { gte: Date; lt: Date } | null
  goals: boolean
  recurringBills: boolean
  categories: boolean
}

export type ResetPlanError = "INVALID" | "NOT_CONFIRMED" | "BAD_RANGE"

/** A real calendar day ("2026-02-30" is not), as [year, monthIndex, day]. */
function parseDay(value: string): [number, number, number] | null {
  const [y, m, d] = value.split("-").map(Number)
  const check = new Date(Date.UTC(y, m - 1, d))
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null
  return [y, m - 1, d]
}

/**
 * Bangkok calendar days `from`..`to`, both included, as a [gte, lt) instant range.
 * Null when either day is invalid or `from` is after `to`.
 */
export function bangkokDayRange(from: string, to: string): { gte: Date; lt: Date } | null {
  const a = parseDay(from)
  const b = parseDay(to)
  if (!a || !b) return null
  const gte = bangkokDate(a[0], a[1], a[2])
  const lt = bangkokDate(b[0], b[1], b[2] + 1)
  return gte < lt ? { gte, lt } : null
}

/** Checks a reset request from the browser and turns it into what to delete. */
export function planReset(input: unknown): { ok: true; plan: ResetPlan } | { ok: false; error: ResetPlanError } {
  const parsed = resetInputSchema.safeParse(input)
  if (!parsed.success) return { ok: false, error: "INVALID" }
  const { scope, from, to, goals, recurringBills, categories, confirm } = parsed.data
  if (!isResetConfirmed(confirm)) return { ok: false, error: "NOT_CONFIRMED" }

  let range: ResetPlan["range"] = null
  if (scope === "range") {
    range = from && to ? bangkokDayRange(from, to) : null
    if (!range) return { ok: false, error: "BAD_RANGE" }
  }
  return { ok: true, plan: { range, goals, recurringBills, categories } }
}

/** Which of the user's transactions a reset deletes: always scoped to the user. */
export function resetTransactionWhere(userId: string, plan: ResetPlan) {
  return plan.range ? { userId, date: plan.range } : { userId }
}

/**
 * Whether a reset closes the user's installment plans: only a reset of all transactions does (the
 * plans' posted installments are gone, so continuing them would start mid-way). A date-range reset
 * leaves plans running; installments it deleted are not posted again (src/lib/installments.ts).
 */
export function resetClosesInstallmentPlans(plan: ResetPlan) {
  return plan.range === null
}

/** One row of `transaction.groupBy({ by: ["importBatchId", "type"] })` */
export type ImportBatchGroup = {
  importBatchId: string | null
  type: "INCOME" | "EXPENSE" | string
  _count: { _all: number }
  _sum: { amount: number | string | { toString(): string } | null }
  _min: { createdAt: Date | null; date: Date | null }
  _max: { date: Date | null }
}

export type ImportBatchSummary = {
  id: string
  importedAt: string
  rows: number
  income: number
  expense: number
  /** First and last transaction day in the import (ISO instants) */
  firstDate: string | null
  lastDate: string | null
}

const minDate = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a < b ? a : b)
const maxDate = (a: Date | null, b: Date | null) => (!a ? b : !b ? a : a > b ? a : b)

/** Folds per-type groups into one summary per import, newest import first, at most `limit`. */
export function summarizeImportBatches(groups: ImportBatchGroup[], limit = RECENT_IMPORTS_LIMIT): ImportBatchSummary[] {
  const by = new Map<string, { importedAt: Date | null; rows: number; income: number; expense: number; first: Date | null; last: Date | null }>()
  for (const g of groups) {
    if (!g.importBatchId) continue
    const s = by.get(g.importBatchId) ?? { importedAt: null, rows: 0, income: 0, expense: 0, first: null, last: null }
    const sum = Number(g._sum.amount ?? 0)
    s.rows += g._count._all
    if (g.type === "INCOME") s.income = roundMoney(s.income + sum)
    else s.expense = roundMoney(s.expense + sum)
    s.importedAt = minDate(s.importedAt, g._min.createdAt)
    s.first = minDate(s.first, g._min.date)
    s.last = maxDate(s.last, g._max.date)
    by.set(g.importBatchId, s)
  }
  return [...by.entries()]
    .map(([id, s]) => ({
      id,
      importedAt: (s.importedAt ?? new Date(0)).toISOString(),
      rows: s.rows,
      income: s.income,
      expense: s.expense,
      firstDate: s.first?.toISOString() ?? null,
      lastDate: s.last?.toISOString() ?? null,
    }))
    .sort((a, b) => b.importedAt.localeCompare(a.importedAt))
    .slice(0, limit)
}
