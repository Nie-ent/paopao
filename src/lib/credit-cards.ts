/**
 * Credit cards: statement cycles, due dates and what is left to pay. Pure rules, Bangkok calendar
 * days, safe in client code.
 *
 * - The statement closes on `statementDay` (1–31) every month. A month without that day closes on
 *   its last day (day 31 closes on 28/29 February). A cycle runs from the day after the previous
 *   close up to and including the close.
 * - Payment is due on `dueDay` (1–31), clamped the same way. The next due date is the first such
 *   day from today (today included).
 * - The last statement's balance is what the card owed when the current cycle started. What is
 *   left to pay is that, minus payments (transfers into the card) since, never more than the card
 *   owes now and never below 0.
 */
import { bangkokDate, bangkokParts, startOfBangkokDay } from "@/lib/dates"
import { roundMoney } from "@/lib/money"

const DAY_MS = 24 * 60 * 60 * 1000

/** Days to remind before the due date (and on the day itself) */
export const DUE_REMINDER_DAYS = [3, 0] as const

export function isValidCardDay(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 31
}

function daysInMonth(year: number, month: number) {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

/** The day `wanted` falls on in a month, or the month's last day when it is shorter. Month is 0-based. */
export function clampDay(year: number, month: number, wanted: number) {
  return Math.min(wanted, daysInMonth(year, month))
}

/** Year and 0-based month `delta` months from the given one. */
function addMonths(year: number, month: number, delta: number) {
  const d = new Date(Date.UTC(year, month + delta, 1))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() }
}

export type Cycle = {
  /** First instant of the cycle (Bangkok midnight of the day after the previous close) */
  start: Date
  /** End of the cycle, exclusive (Bangkok midnight after the close day) */
  end: Date
  /** The day this cycle's statement closes (Bangkok midnight) */
  statementDate: Date
  /** The previous statement's close day (Bangkok midnight): the last closed statement */
  lastStatementDate: Date
}

/** The statement cycle containing `now`. */
export function currentCycle(statementDay: number, now = new Date()): Cycle {
  const { year, month, day } = bangkokParts(now)
  const close = addMonths(year, month, day <= clampDay(year, month, statementDay) ? 0 : 1)
  const prev = addMonths(close.year, close.month, -1)
  const closeDay = clampDay(close.year, close.month, statementDay)
  const prevDay = clampDay(prev.year, prev.month, statementDay)
  return {
    start: bangkokDate(prev.year, prev.month, prevDay + 1),
    end: bangkokDate(close.year, close.month, closeDay + 1),
    statementDate: bangkokDate(close.year, close.month, closeDay),
    lastStatementDate: bangkokDate(prev.year, prev.month, prevDay),
  }
}

/** The next due date on or after today (Bangkok midnight) and the whole days until it (0 = today). */
export function nextDueDate(dueDay: number, now = new Date()) {
  const { year, month, day } = bangkokParts(now)
  const at = day <= clampDay(year, month, dueDay) ? { year, month } : addMonths(year, month, 1)
  const date = bangkokDate(at.year, at.month, clampDay(at.year, at.month, dueDay))
  return { date, daysLeft: Math.round((date.getTime() - startOfBangkokDay(now).getTime()) / DAY_MS) }
}

/** Sums on the card dated in the current cycle (and on or after the card's opening date). */
export type CycleFlows = { income?: number; expense?: number; transfersIn?: number; transfersOut?: number }

export type CardSettings = { statementDay: number | null; dueDay: number | null }

export type CardStatus = {
  /** Owed now (positive while owing) */
  owed: number
  cycle: Cycle | null
  /** Spending recorded on the card in the current cycle */
  spent: number | null
  /** Owed when the last statement closed */
  statementOwed: number | null
  /** Paid into the card since the last statement closed */
  paid: number | null
  /** Still to pay: the last statement minus payments (or everything owed when no statement day is set) */
  due: number
  dueDate: Date | null
  daysLeft: number | null
}

/**
 * A card's cycle, spending and what is left to pay. `balance` is the signed balance now (negative
 * while owing); `sinceClose` are the card's sums since the current cycle started. Adjustments
 * (reconciling) aren't backed out: a correction made after the close counts toward the statement.
 */
export function cardStatus(card: CardSettings & { balance: number }, sinceClose: CycleFlows, now = new Date()): CardStatus {
  const owed = Math.max(0, roundMoney(-card.balance)) + 0
  const due = card.dueDay ? nextDueDate(card.dueDay, now) : null
  const base = { owed, dueDate: due?.date ?? null, daysLeft: due?.daysLeft ?? null }
  if (!card.statementDay) return { ...base, cycle: null, spent: null, statementOwed: null, paid: null, due: owed }

  const income = sinceClose.income ?? 0, expense = sinceClose.expense ?? 0
  const tin = sinceClose.transfersIn ?? 0, tout = sinceClose.transfersOut ?? 0
  const atClose = roundMoney(card.balance - (income - expense + tin - tout))
  const statementOwed = Math.max(0, -atClose) + 0
  return {
    ...base,
    cycle: currentCycle(card.statementDay, now),
    spent: roundMoney(expense),
    statementOwed,
    paid: roundMoney(tin),
    due: Math.max(0, Math.min(roundMoney(statementOwed - tin), owed)) + 0,
  }
}

/** Whether to push a due reminder today: 3 days before or on the due day, while money is still due. */
export function needsDueReminder(status: Pick<CardStatus, "due" | "daysLeft">) {
  return status.due > 0 && status.daysLeft !== null && (DUE_REMINDER_DAYS as readonly number[]).includes(status.daysLeft)
}

/**
 * Where "จ่ายบัตร" pays from: the default account when it is a bank account, else the first bank
 * account, else any other account that isn't a card. Null when there is none.
 */
export function payFromAccount<A extends { id: string; kind: string; isDefault?: boolean }>(accounts: A[], cardId: string) {
  const others = accounts.filter(a => a.id !== cardId && a.kind !== "CREDIT_CARD")
  return others.find(a => a.isDefault && a.kind === "BANK") ?? others.find(a => a.kind === "BANK") ?? others[0] ?? null
}

/**
 * Credit still free on a card: the limit minus what is owed now minus installments not yet billed
 * (the bank holds the whole plan against the limit). Negative when over the limit. Null without a limit.
 */
export function availableCredit(limit: number | null, owed: number, unbilledInstallments: number) {
  if (limit == null) return null
  return roundMoney(limit - Math.max(0, owed) - Math.max(0, unbilledInstallments)) + 0
}
