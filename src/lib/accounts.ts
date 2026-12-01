/**
 * Accounts: where money is kept (bank, cash, e-wallet, credit card). Pure rules, safe in client code.
 *
 * - Balance = opening balance + income − expense + transfers in − transfers out + adjustments,
 *   counting only entries dated on or after the account's opening date (none = everything).
 * - Transactions with no account (LINE entries, statement imports, older rows) belong to the
 *   user's default account.
 * - Transfers and adjustments are stored apart from transactions (AccountTransfer and
 *   AccountAdjustment), so they move balances but never count as income or spending.
 * - Balances are signed. A credit card owes money, so its balance is negative while something is
 *   owed; people type and read the amount owed as a positive number (enteredToSigned / signedToEntered).
 */
import { MAX_AMOUNT, roundMoney } from "@/lib/money"

export const ACCOUNT_KINDS = ["BANK", "CASH", "EWALLET", "CREDIT_CARD"] as const
export type AccountKind = (typeof ACCOUNT_KINDS)[number]

/** Name of the default account created for every user ("main account") */
export const DEFAULT_ACCOUNT_NAME = "บัญชีหลัก"
export const MAX_ACCOUNTS = 20
export const ACCOUNT_NAME_MAX = 40

/** Thai banks people pick from (short codes as banks and slips print them) */
export const BANKS = [
  { code: "KBANK", th: "กสิกรไทย", en: "Kasikorn" },
  { code: "SCB", th: "ไทยพาณิชย์", en: "SCB" },
  { code: "BBL", th: "กรุงเทพ", en: "Bangkok Bank" },
  { code: "KTB", th: "กรุงไทย", en: "Krungthai" },
  { code: "BAY", th: "กรุงศรี", en: "Krungsri" },
  { code: "TTB", th: "ทีทีบี", en: "ttb" },
  { code: "GSB", th: "ออมสิน", en: "GSB" },
  { code: "BAAC", th: "ธ.ก.ส.", en: "BAAC" },
  { code: "KKP", th: "เกียรตินาคินภัทร", en: "KKP" },
  { code: "UOB", th: "ยูโอบี", en: "UOB" },
  { code: "CIMBT", th: "ซีไอเอ็มบี", en: "CIMB Thai" },
  { code: "LHB", th: "แลนด์ แอนด์ เฮ้าส์", en: "LH Bank" },
  { code: "OTHER", th: "อื่นๆ", en: "Other" },
] as const
export const BANK_CODES: readonly string[] = BANKS.map(b => b.code)

/** A credit card is money owed, not money held: totals subtract it */
export function isLiability(kind: AccountKind) {
  return kind === "CREDIT_CARD"
}

/** The signed balance for what someone typed: for a card they type what they owe. */
export function enteredToSigned(kind: AccountKind, entered: number) {
  return roundMoney(isLiability(kind) ? -entered : entered)
}

/** What to show for a signed balance: a card shows what is owed (positive while owing). */
export function signedToEntered(kind: AccountKind, signed: number) {
  return roundMoney(isLiability(kind) ? -signed : signed) + 0 // + 0 turns -0 into 0
}

/** A signed balance someone may type (cash can't be negative here, but a bank overdraft can). */
export function isValidBalance(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= MAX_AMOUNT
}

/** Sums per account, as read from the database. accountId null = the default account. */
export type AccountFlows = {
  accountId: string | null
  income?: number
  expense?: number
  transfersIn?: number
  transfersOut?: number
  adjustments?: number
}

export type AccountBase = { id: string; openingBalance: number }

/**
 * Each account's balance from its opening balance and the sums dated on or after its opening date.
 * Rows with accountId null count for the default account; rows for unknown accounts are ignored.
 */
export function computeBalances<A extends AccountBase>(accounts: A[], defaultAccountId: string | null, flows: AccountFlows[]) {
  const balance = new Map<string, number>(accounts.map(a => [a.id, a.openingBalance]))
  for (const f of flows) {
    const id = f.accountId ?? defaultAccountId
    if (!id || !balance.has(id)) continue
    const change = (f.income ?? 0) - (f.expense ?? 0) + (f.transfersIn ?? 0) - (f.transfersOut ?? 0) + (f.adjustments ?? 0)
    balance.set(id, balance.get(id)! + change)
  }
  return accounts.map(a => ({ ...a, balance: roundMoney(balance.get(a.id)!) + 0 }))
}

/** Money held minus money owed, over accounts that aren't archived. */
export function totalBalance(accounts: { balance: number; archivedAt?: Date | string | null }[]) {
  return roundMoney(accounts.filter(a => !a.archivedAt).reduce((s, a) => s + a.balance, 0)) + 0
}

/** Income and spending over the same flows: transfers and adjustments never count. */
export function incomeAndExpense(flows: AccountFlows[]) {
  const income = roundMoney(flows.reduce((s, f) => s + (f.income ?? 0), 0))
  const expense = roundMoney(flows.reduce((s, f) => s + (f.expense ?? 0), 0))
  return { income, expense, net: roundMoney(income - expense) }
}

/**
 * The adjustment that makes an account show what the bank app shows ("ยอดจริงตอนนี้"), or null
 * when it already matches. Both numbers are signed balances.
 */
export function reconcileAdjustment(current: number, actual: number) {
  const diff = roundMoney(actual - current)
  return diff === 0 ? null : diff
}

/** Last 4 digits as typed ("x1234", "12-3456" → "3456"), or null when there aren't 4 digits. */
export function normalizeLast4(input: string | null | undefined) {
  const digits = (input ?? "").replace(/\D/g, "")
  return digits.length >= 4 ? digits.slice(-4) : null
}

/**
 * Whether the user has set accounts up (more than the untouched default account). Until then the
 * dashboard keeps showing exactly what it showed before accounts existed.
 */
export function accountsAreSetUp(accounts: { openingDate: Date | string | null; openingBalance: number; archivedAt?: Date | string | null }[], hasAdjustments: boolean) {
  if (hasAdjustments) return true
  const live = accounts.filter(a => !a.archivedAt)
  return live.length > 1 || accounts.some(a => a.openingDate != null || a.openingBalance !== 0)
}
