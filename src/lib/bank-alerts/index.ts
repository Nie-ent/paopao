/**
 * Bank alerts forwarded into the PaoPao chat: a user copies a bank's LINE notification ("เงินเข้า
 * 1,500.00 บาท บัญชี xxx-x-x1234-x คงเหลือ 12,345.67 บาท") and pastes it. parseBankAlert reads it
 * with rules (formats.ts + fields.ts); when no rule matches but the text still looks like an alert
 * (looksLikeBankAlert), line.service asks the AI instead. Pure: no database, no network.
 */
import { createHash } from "crypto"
import { isValidAmount } from "@/lib/money"
import { ALERT_FORMATS, type AlertFormat } from "@/lib/bank-alerts/formats"
import {
  blank, findAccount, findAmount, findBalance, findCounterparty, findDateTime, findDirection, findReference,
  normalizeAlertText, type Direction, type Span,
} from "@/lib/bank-alerts/fields"

export type { Direction }

export type BankAlert = {
  /** Which format read it ("kbank", "generic", "ai") */
  format: string
  /** Bank code (src/lib/accounts.ts BANKS), null when the alert doesn't name the bank */
  bank: string | null
  direction: Direction
  amount: number
  /** When it happened; null = not shown (use the time the message arrived) */
  at: Date | null
  /** The user's account number as printed, masked digits included */
  accountDigits: string | null
  /** Who paid or was paid, when named */
  counterparty: string | null
  /** Balance left after the transaction, when shown */
  balance: number | null
  /** Bank reference, when shown */
  reference: string | null
}

/** Longer texts are not alerts (a pasted statement or a chat log) */
const MAX_ALERT_LENGTH = 600

function read(format: AlertFormat, text: string, now: Date): BankAlert | null {
  const direction = findDirection(text, format.words)
  if (!direction) return null
  const used: Span[] = []
  const account = findAccount(text, direction)
  if (account) used.push(account.span)
  const reference = findReference(blank(text, used))
  if (reference) used.push(reference.span)
  const at = findDateTime(blank(text, used), now)
  if (at) used.push(at.span)
  const balance = findBalance(blank(text, used))
  if (balance) used.push(balance.span)
  const amount = findAmount(blank(text, used))
  if (!amount || !isValidAmount(amount.value)) return null
  // Without a bank name, ask for more than "a direction and an amount" (that's a typed entry)
  if (!format.signature && !account && !balance) return null
  return {
    format: format.id,
    bank: format.bank,
    direction,
    amount: amount.value,
    at: at?.value ?? null,
    accountDigits: account?.value ?? null,
    counterparty: findCounterparty(blank(text, used), direction),
    balance: balance?.value ?? null,
    reference: reference?.value ?? null,
  }
}

/** The alert in `raw`, or null when it isn't one the rules can read */
export function parseBankAlert(raw: string, now = new Date()): BankAlert | null {
  const text = normalizeAlertText(raw)
  if (!text || text.length > MAX_ALERT_LENGTH) return null
  for (const format of ALERT_FORMATS) {
    if (format.signature && !format.signature.test(text)) continue
    const alert = read(format, text, now)
    if (alert) return alert
  }
  return null
}

/** The bank named in the text, if any (for an alert the AI had to read) */
export function bankOfText(raw: string): string | null {
  const text = normalizeAlertText(raw)
  return ALERT_FORMATS.find(f => f.signature?.test(text))?.bank ?? null
}

const BALANCE_WORD = /คงเหลือ|ยอดเงินที่ใช้ได้|ยอดที่ใช้ได้|avail(?:able)?\.?\s*bal|balance/i
const MASK = /(?<![A-Za-z\d])[xX*•]+[-xX*•\d]*\d{3,}|\d[-\d]*[xX*•]{2,}/

/**
 * Text that reads like a bank notification even though no rule parsed it: it shows a balance, or
 * a masked account number together with a bank name or money-in/out words. Such text goes to the
 * AI, and what it reads is handled as an alert (account match, duplicate check, balance).
 */
export function looksLikeBankAlert(raw: string): boolean {
  const text = normalizeAlertText(raw)
  if (!text || text.length > MAX_ALERT_LENGTH || !/\d/.test(text)) return false
  if (BALANCE_WORD.test(text)) return true
  return MASK.test(text) && (!!bankOfText(text) || findDirection(text) !== null)
}

/**
 * A key for "this exact alert", used as the transaction's reference when the bank printed none,
 * so pasting the same alert twice is caught (Transaction has a unique userId + reference).
 */
export function alertReference(raw: string) {
  const key = normalizeAlertText(raw).replace(/\s+/g, " ").toLowerCase()
  return `ALERT-${createHash("sha256").update(key).digest("hex").slice(0, 24).toUpperCase()}`
}

/** Category for an alert before keywords or the user's history say better */
export function alertCategory(alert: Pick<BankAlert, "direction">, isTransfer: boolean) {
  if (alert.direction === "IN") return "Transfer In"
  return isTransfer ? "Transfer Out" : "Other Expense"
}

/** Short Thai note: "รับโอนจาก สมชาย", "โอนให้ ร้านป้าแดง", "จ่าย 7-Eleven" */
export function alertNote(alert: Pick<BankAlert, "direction" | "counterparty">, isTransfer: boolean) {
  const who = alert.counterparty
  if (alert.direction === "IN") return who ? `รับเงินจาก ${who}` : "เงินเข้า (แจ้งเตือนธนาคาร)"
  if (isTransfer) return who ? `โอนให้ ${who}` : "โอนออก (แจ้งเตือนธนาคาร)"
  return who ? `จ่าย ${who}` : "เงินออก (แจ้งเตือนธนาคาร)"
}

/** Whether money out was a transfer to someone (vs a card or bill payment) */
export function isTransferText(raw: string) {
  return /โอน|transfer|พร้อมเพย์|promptpay/i.test(raw) && !/ชำระ|payment|purchase|ซื้อ/i.test(raw)
}
