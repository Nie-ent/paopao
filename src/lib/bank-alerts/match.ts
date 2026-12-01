/**
 * Which of the user's accounts a slip or bank alert belongs to, whether an alert repeats something
 * already recorded, and the one-tap "ปรับยอด" button's postback. Pure.
 */
import { roundMoney } from "@/lib/money"

export type MatchableAccount = { id: string; bankCode: string | null; last4: string | null }

/**
 * Whether an account number as printed ("xxx-x-x1234-x", "X45678X", "x1234") fits the last 4
 * digits the user saved. Banks hide different digits, so either a run of visible digits ends with
 * them (or is them), or, lining the printed number up from the right, at least 3 of the 4
 * positions show the same digit and the others are hidden.
 */
export function digitsMatchLast4(printed: string | null | undefined, last4: string | null | undefined) {
  if (!printed || !last4 || !/^\d{4}$/.test(last4)) return false
  const p = printed.toLowerCase().replace(/[*•]/g, "x").replace(/[^0-9x]/g, "")
  if (!/\d/.test(p)) return false
  if ((p.match(/\d+/g) ?? []).some(run => run.length >= 4 && run.endsWith(last4))) return true
  const tail = p.slice(-4)
  if (tail.length < 4) return false
  let same = 0
  for (let i = 0; i < 4; i++) {
    if (tail[i] === "x") continue
    if (tail[i] !== last4[i]) return false
    same++
  }
  return same >= 3
}

/**
 * The account a slip or alert belongs to: its printed digits must fit an account's last 4 and the
 * banks must not disagree. When several fit, the one with the same bank wins; still several (or
 * none) → null, and the caller uses the default account.
 */
export function matchAccount(accounts: MatchableAccount[], read: { bank?: string | null; digits?: string | null }): string | null {
  if (!read.digits) return null
  const fits = accounts.filter(a => a.last4 && digitsMatchLast4(read.digits, a.last4) && !(read.bank && a.bankCode && a.bankCode !== read.bank))
  if (fits.length === 1) return fits[0].id
  const sameBank = read.bank ? fits.filter(a => a.bankCode === read.bank) : []
  return sameBank.length === 1 ? sameBank[0].id : null
}

/** An alert this close in time to a recorded entry of the same amount and direction is the same money */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000

/**
 * Whether a recorded transaction is the movement an alert reports: same direction and amount, and
 * recorded (or dated) within DUPLICATE_WINDOW_MS of the alert. Slips and typed entries are dated
 * when they were sent, a little after the bank's time, so both timestamps are checked.
 */
export function isSameMovement(
  existing: { type: "INCOME" | "EXPENSE"; amount: number; date: Date; createdAt: Date },
  alert: { type: "INCOME" | "EXPENSE"; amount: number; at: Date },
  windowMs = DUPLICATE_WINDOW_MS,
) {
  if (existing.type !== alert.type || roundMoney(existing.amount) !== roundMoney(alert.amount)) return false
  const near = (d: Date) => Math.abs(d.getTime() - alert.at.getTime()) <= windowMs
  return near(existing.date) || near(existing.createdAt)
}

// ---------- "ปรับยอด <account> เป็น ฿X" ----------

/**
 * The button sets an account's balance to what the bank said it was at the alert's time. It carries
 * the account, the balance (signed, baht) and that time (seconds), all re-checked on tap.
 */
export type ReconcileAction = { accountId: string; balance: number; at: Date }

const ID_RE = /^[\w-]{8,64}$/

export function encodeReconcileAction(a: ReconcileAction) {
  return `reconcile|${a.accountId}|${roundMoney(a.balance)}|${Math.floor(a.at.getTime() / 1000)}`
}

export function parseReconcileAction(data: string): ReconcileAction | null {
  const [tag, accountId, rawBalance, rawAt, ...rest] = data.split("|")
  if (tag !== "reconcile" || rest.length || !accountId || !ID_RE.test(accountId)) return null
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(rawBalance ?? "") || !/^\d{9,11}$/.test(rawAt ?? "")) return null
  const balance = Number(rawBalance)
  if (Math.abs(balance) > 100_000_000) return null
  return { accountId, balance, at: new Date(Number(rawAt) * 1000) }
}
