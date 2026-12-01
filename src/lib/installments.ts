/**
 * Credit card installment plans ("ผ่อน/แบ่งจ่าย"). Pure rules, Bangkok calendar days, safe in client code.
 *
 * - The plan costs principal + fee (total interest and fees). Each installment is that total divided
 *   by the months, in whole satang; the last installment takes whatever is left over.
 * - An installment counts as spending once it is billed: each one is posted as a normal EXPENSE
 *   transaction on the card, dated on its billing day. Nothing is spent on the purchase day.
 * - Billing days: on a card with a statement day, installment n is dated at the statement close of
 *   the month n − 1 months after the first billed month (short months close on their last day). On a
 *   card without one, it is the first billed date's day of the month, n − 1 months later (clamped
 *   the same way: 31 Jan, 28 Feb, 31 Mar).
 * - Posting only ever looks at `postedCount` (how many installments were posted), never at which
 *   rows exist, so an installment row the user deleted (or a data reset removed) never comes back.
 */
import { clampDay, currentCycle } from "@/lib/credit-cards"
import { bangkokDate, bangkokParts, startOfBangkokDay } from "@/lib/dates"
import { MAX_AMOUNT, roundMoney } from "@/lib/money"

export const MIN_MONTHS = 2
export const MAX_MONTHS = 60
export const PLAN_NAME_MAX = 60
/** How far after the purchase the first installment may be billed */
export const MAX_FIRST_BILLED_MONTHS = 12

export type PlanAmounts = { principal: number; fee: number; months: number }
export type PlanSchedule = { firstBilledOn: Date; months: number }
export type PlanState = PlanAmounts & PlanSchedule & { postedCount: number; closedAt: Date | string | null }

const toSatang = (baht: number) => Math.round(roundMoney(baht) * 100)
const toBaht = (satang: number) => satang / 100

export function isValidMonths(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= MIN_MONTHS && n <= MAX_MONTHS
}

/** Principal + fee, to the satang. */
export function planTotal(p: Pick<PlanAmounts, "principal" | "fee">) {
  return toBaht(toSatang(p.principal) + toSatang(p.fee))
}

/** A valid plan's amounts: principal > 0, fee ≥ 0, total no more than MAX_AMOUNT, 2–60 months. */
export function isValidPlanAmounts(p: PlanAmounts) {
  return Number.isFinite(p.principal) && p.principal > 0 && Number.isFinite(p.fee) && p.fee >= 0
    && planTotal(p) <= MAX_AMOUNT && isValidMonths(p.months) && toSatang(planTotal(p)) >= p.months
}

/** The amount of installment n (1-based): an equal share in whole satang, the last one takes the remainder. */
export function installmentAmount(p: PlanAmounts, n: number) {
  const total = toSatang(planTotal(p))
  const base = Math.floor(total / p.months)
  return toBaht(n >= p.months ? total - base * (p.months - 1) : base)
}

/** What installments 1..count add up to. */
export function billedAmount(p: PlanAmounts, count: number) {
  const total = toSatang(planTotal(p))
  if (count >= p.months) return toBaht(total)
  return toBaht(Math.floor(total / p.months) * Math.max(0, count))
}

/** Still to be billed: nothing once the plan is closed (paid off, cancelled or fully posted). */
export function remainingAmount(p: PlanState) {
  if (p.closedAt) return 0
  return roundMoney(planTotal(p) - billedAmount(p, p.postedCount))
}

/** The billing day (Bangkok midnight) of installment n (1-based). */
export function installmentDate(p: PlanSchedule, statementDay: number | null, n: number) {
  const { year, month, day } = bangkokParts(p.firstBilledOn)
  const at = new Date(Date.UTC(year, month + n - 1, 1))
  const y = at.getUTCFullYear(), m = at.getUTCMonth()
  return bangkokDate(y, m, clampDay(y, m, statementDay ?? day))
}

/**
 * Where the first billed date lands: on a card with a statement day, that month's statement close;
 * otherwise the Bangkok day itself.
 */
export function normalizeFirstBilled(date: Date, statementDay: number | null) {
  if (!statementDay) return startOfBangkokDay(date)
  const { year, month } = bangkokParts(date)
  return bangkokDate(year, month, clampDay(year, month, statementDay))
}

/**
 * The usual first billing day for a purchase: the close of the statement cycle it falls in, or the
 * purchase day itself on a card without a statement day.
 */
export function defaultFirstBilled(purchaseDate: Date, statementDay: number | null) {
  return statementDay ? currentCycle(statementDay, purchaseDate).statementDate : startOfBangkokDay(purchaseDate)
}

/** The first installment can't be billed before the purchase day, nor more than 12 months after it. */
export function isValidFirstBilled(firstBilledOn: Date, purchaseDate: Date) {
  const from = startOfBangkokDay(purchaseDate)
  const { year, month, day } = bangkokParts(purchaseDate)
  const to = bangkokDate(year, month + MAX_FIRST_BILLED_MONTHS, day + 1)
  return firstBilledOn >= from && firstBilledOn < to
}

export type DueInstallment = { no: number; date: Date; amount: number }

/** The installments to post now: those after `postedCount` whose billing day has come. None once closed. */
export function dueInstallments(p: PlanState, statementDay: number | null, now = new Date()): DueInstallment[] {
  if (p.closedAt) return []
  const due: DueInstallment[] = []
  for (let no = p.postedCount + 1; no <= p.months; no++) {
    const date = installmentDate(p, statementDay, no)
    if (date > now) break
    due.push({ no, date, amount: installmentAmount(p, no) })
  }
  return due
}

/** "Pay off": everything not yet billed, as one installment numbered after the last posted one. */
export function payOffInstallment(p: PlanState): { no: number; amount: number } | null {
  const amount = remainingAmount(p)
  return amount > 0 ? { no: p.postedCount + 1, amount } : null
}

/** The note on a posted installment: "iPhone 3/10", or "iPhone 4–10/10" for a payoff. */
export function installmentNote(name: string, from: number, months: number, to = from) {
  return `${name} ${from === to ? from : `${from}–${to}`}/${months}`
}

/** What the card shows for a plan: paid n of N, left to bill, the next and the last billing days. */
export function planProgress(p: PlanState, statementDay: number | null) {
  const open = !p.closedAt && p.postedCount < p.months
  return {
    posted: Math.min(p.postedCount, p.months),
    left: remainingAmount(p),
    perInstallment: installmentAmount(p, 1),
    nextOn: open ? installmentDate(p, statementDay, p.postedCount + 1) : null,
    endsOn: installmentDate(p, statementDay, p.months),
  }
}
