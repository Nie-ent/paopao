"use server"

import { z } from "zod"
import prisma from "@/lib/db"
import { getCurrentUser } from "@/lib/current-user"
import { dayWithTimeOf } from "@/lib/dates"
import { MAX_AMOUNT, roundMoney } from "@/lib/money"
import { trackFeature } from "@/lib/feature-events"
import { ensureDefaultAccount, loadAccounts } from "@/lib/accounts-db"
import { loadCardStatuses } from "@/lib/credit-cards-db"
import { availableCredit } from "@/lib/credit-cards"
import { postDueInstallments } from "@/lib/installments-db"
import { planProgress, planTotal } from "@/lib/installments"
import {
  ACCOUNT_KINDS, ACCOUNT_NAME_MAX, BANK_CODES, DEFAULT_ACCOUNT_NAME, MAX_ACCOUNTS,
  enteredToSigned, normalizeLast4, reconcileAdjustment,
} from "@/lib/accounts"

const RECENT_MOVES = 30
/** Finished plans shown under a card, newest first */
const RECENT_CLOSED_PLANS = 5

/** The user's accounts with balances, the total, and recent transfers and adjustments. */
export async function getAccounts() {
  const user = await getCurrentUser()
  if (!user) return null
  // Installments billed since the last visit or cron run are posted first, so balances include them
  await postDueInstallments(user.id).catch(err => console.error("[getAccounts] posting installments", err))
  const data = await loadAccounts(user)
  const planInclude = { cardAccount: { select: { statementDay: true } } }
  const [transfers, adjustments, cardStatuses, openPlans, closedPlans] = await Promise.all([
    prisma.accountTransfer.findMany({ where: { userId: user.id }, orderBy: { date: "desc" }, take: RECENT_MOVES }),
    prisma.accountAdjustment.findMany({ where: { userId: user.id }, orderBy: { date: "desc" }, take: RECENT_MOVES }),
    loadCardStatuses(user.id, data.accounts.filter(a => !a.archivedAt), data.defaultAccountId),
    prisma.installmentPlan.findMany({ where: { userId: user.id, closedAt: null }, include: planInclude, orderBy: { purchaseDate: "desc" } }),
    prisma.installmentPlan.findMany({ where: { userId: user.id, closedAt: { not: null } }, include: planInclude, orderBy: { closedAt: "desc" }, take: RECENT_CLOSED_PLANS }),
  ])
  const moves = [
    ...transfers.map(t => ({ kind: "TRANSFER" as const, id: t.id, date: t.date, amount: t.amount, note: t.note, fromAccountId: t.fromAccountId, toAccountId: t.toAccountId, accountId: null })),
    ...adjustments.map(a => ({ kind: "ADJUSTMENT" as const, id: a.id, date: a.date, amount: a.amount, note: a.note, fromAccountId: null, toAccountId: null, accountId: a.accountId })),
  ].sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, RECENT_MOVES)
  // Credit cards: cycle, spending this cycle, last statement and due date (src/lib/credit-cards.ts)
  // Installment plans (src/lib/installments.ts) and, per card, the limit and credit still free
  const plans = [...openPlans, ...closedPlans].map(p => ({
    id: p.id, cardAccountId: p.cardAccountId, name: p.name, note: p.note, category: p.category,
    principal: p.principal, fee: p.fee, total: planTotal(p), months: p.months, purchaseDate: p.purchaseDate,
    closedAt: p.closedAt, ...planProgress(p, p.cardAccount.statementDay),
  }))
  const cards = Object.fromEntries([...cardStatuses].map(([id, status]) => {
    const unbilled = plans.filter(p => p.cardAccountId === id).reduce((s, p) => s + p.left, 0)
    const limit = data.accounts.find(a => a.id === id)?.creditLimit ?? null
    return [id, { ...status, limit, unbilled: roundMoney(unbilled), available: availableCredit(limit, status.owed, unbilled) }]
  }))
  return { ...data, onboarded: !!user.onboardedAt, moves, cards, plans }
}

const accountSchema = z.object({
  name: z.string().trim().min(1).max(ACCOUNT_NAME_MAX),
  kind: z.enum(ACCOUNT_KINDS),
  bankCode: z.string().refine(c => BANK_CODES.includes(c)).nullish(),
  last4: z.string().max(30).nullish(),
  statementDay: z.number().int().min(1).max(31).nullish(),
  dueDay: z.number().int().min(1).max(31).nullish(),
  creditLimit: z.number().positive().max(MAX_AMOUNT).nullish(),
})
/** Balance as the person reads it: for a card, the amount owed */
const enteredBalance = z.number().finite().min(-MAX_AMOUNT).max(MAX_AMOUNT)

function accountData(input: z.infer<typeof accountSchema>) {
  return {
    name: input.name,
    kind: input.kind,
    // A bank code only means something for bank accounts and cards
    bankCode: input.kind === "BANK" || input.kind === "CREDIT_CARD" ? input.bankCode ?? null : null,
    last4: normalizeLast4(input.last4),
    // Statement and due days only mean something for credit cards
    statementDay: input.kind === "CREDIT_CARD" ? input.statementDay ?? null : null,
    dueDay: input.kind === "CREDIT_CARD" ? input.dueDay ?? null : null,
    creditLimit: input.kind === "CREDIT_CARD" ? input.creditLimit ?? null : null,
  }
}

/** A new account holding `balance` today (for a card: owing it). Entries before now don't count. */
export async function createAccount(input: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const parsed = accountSchema.extend({ balance: enteredBalance }).safeParse(input)
  if (!parsed.success) return { error: "Invalid" }
  await ensureDefaultAccount(user)
  const count = await prisma.account.count({ where: { userId: user.id, archivedAt: null } })
  if (count >= MAX_ACCOUNTS) return { error: "Too many accounts" }
  const account = await prisma.account.create({
    data: {
      userId: user.id,
      ...accountData(parsed.data),
      openingBalance: enteredToSigned(parsed.data.kind, parsed.data.balance),
      openingDate: new Date(),
      position: count,
    },
  })
  await trackFeature("web_account", { source: "web", userId: user.id })
  return { success: true, id: account.id }
}

/** Renames an account or changes its kind, bank or last 4 digits. The balance changes only by reconciling. */
export async function updateAccount(id: string, input: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const parsed = accountSchema.safeParse(input)
  if (!parsed.success || typeof id !== "string") return { error: "Invalid" }
  const { count } = await prisma.account.updateMany({ where: { id, userId: user.id }, data: accountData(parsed.data) })
  return count ? { success: true } : { error: "Not found" }
}

/**
 * Hides an account from lists and totals (its history stays). The default account can't be
 * archived: pick another default first.
 */
export async function setAccountArchived(id: string, archived: boolean) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const defaultId = await ensureDefaultAccount(user)
  if (archived && id === defaultId) return { error: "Default account" }
  const { count } = await prisma.account.updateMany({ where: { id, userId: user.id }, data: { archivedAt: archived ? new Date() : null } })
  return count ? { success: true } : { error: "Not found" }
}

/**
 * Makes another account the default (where LINE entries and imports go). Transactions that had no
 * account stay with the old default, so its history and balance don't move with the switch.
 */
export async function setDefaultAccount(id: string) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const oldId = await ensureDefaultAccount(user)
  if (id === oldId) return { success: true }
  const target = await prisma.account.findFirst({ where: { id, userId: user.id, archivedAt: null } })
  if (!target) return { error: "Not found" }
  await prisma.$transaction([
    prisma.transaction.updateMany({ where: { userId: user.id, accountId: null }, data: { accountId: oldId } }),
    prisma.user.update({ where: { id: user.id }, data: { defaultAccountId: id } }),
  ])
  return { success: true }
}

/**
 * "ยอดจริงตอนนี้": records an adjustment, dated now, so the account shows `actual` (as the person
 * reads it: for a card, the amount owed). Nothing is recorded when it already matches.
 */
export async function reconcileAccount(id: string, actual: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const parsedActual = enteredBalance.safeParse(actual)
  if (!parsedActual.success || typeof id !== "string") return { error: "Invalid" }
  const { accounts } = await loadAccounts(user)
  const account = accounts.find(a => a.id === id && !a.archivedAt)
  if (!account) return { error: "Not found" }
  const diff = reconcileAdjustment(account.balance, enteredToSigned(account.kind, parsedActual.data))
  if (diff !== null) {
    await prisma.accountAdjustment.create({ data: { userId: user.id, accountId: id, amount: diff, date: new Date() } })
    await trackFeature("web_reconcile", { source: "web", userId: user.id })
  }
  if (!user.onboardedAt) await prisma.user.update({ where: { id: user.id }, data: { onboardedAt: new Date() } })
  return { success: true, adjusted: diff ?? 0 }
}

export async function deleteAdjustment(id: string) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const { count } = await prisma.accountAdjustment.deleteMany({ where: { id, userId: user.id } })
  return count ? { success: true } : { error: "Not found" }
}

const transferSchema = z.object({
  fromAccountId: z.string().min(1),
  toAccountId: z.string().min(1),
  amount: z.coerce.number().positive().max(MAX_AMOUNT),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().max(200).default(""),
}).refine(t => t.fromAccountId !== t.toAccountId)

/** Money moved between two of the user's accounts: neither income nor expense. */
export async function createTransfer(input: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const parsed = transferSchema.safeParse(input)
  if (!parsed.success) return { error: "Invalid" }
  const { fromAccountId, toAccountId, amount, date, note } = parsed.data
  const owned = await prisma.account.count({ where: { userId: user.id, archivedAt: null, id: { in: [fromAccountId, toAccountId] } } })
  if (owned !== 2) return { error: "Not found" }
  await prisma.accountTransfer.create({
    data: { userId: user.id, fromAccountId, toAccountId, amount, date: dayWithTimeOf(date, new Date()), note: note || null },
  })
  await trackFeature("web_transfer", { source: "web", userId: user.id })
  return { success: true }
}

export async function deleteTransfer(id: string) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const { count } = await prisma.accountTransfer.deleteMany({ where: { id, userId: user.id } })
  return count ? { success: true } : { error: "Not found" }
}

const setupSchema = z.array(accountSchema.extend({ balance: enteredBalance })).min(1).max(MAX_ACCOUNTS)

/**
 * First-run setup: the first row becomes the default account (renamed, with today's balance), the
 * rest are new accounts. Every balance counts from now. Marks setup as done.
 */
export async function setupAccounts(input: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const parsed = setupSchema.safeParse(input)
  if (!parsed.success) return { error: "Invalid" }
  const defaultId = await ensureDefaultAccount(user)
  const now = new Date()
  const existing = await prisma.account.count({ where: { userId: user.id, archivedAt: null } })
  if (existing - 1 + parsed.data.length > MAX_ACCOUNTS) return { error: "Too many accounts" }
  const [first, ...rest] = parsed.data
  await prisma.$transaction([
    prisma.account.update({
      where: { id: defaultId, userId: user.id },
      data: { ...accountData(first), openingBalance: enteredToSigned(first.kind, first.balance), openingDate: now },
    }),
    ...rest.map((row, i) => prisma.account.create({
      data: { userId: user.id, ...accountData(row), openingBalance: enteredToSigned(row.kind, row.balance), openingDate: now, position: existing + i },
    })),
    prisma.user.update({ where: { id: user.id }, data: { onboardedAt: user.onboardedAt ?? now } }),
  ])
  await trackFeature("web_account", { source: "web", userId: user.id })
  return { success: true }
}

/** Setup finished or skipped, or the dashboard prompt dismissed: don't ask again. */
export async function completeOnboarding() {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  if (!user.onboardedAt) await prisma.user.update({ where: { id: user.id }, data: { onboardedAt: new Date() } })
  return { success: true }
}

/** What the setup screen starts from: the default account's name and the payday (if any). */
export async function getSetupState() {
  const user = await getCurrentUser()
  if (!user) return null
  const defaultId = await ensureDefaultAccount(user)
  const account = await prisma.account.findFirst({ where: { id: defaultId, userId: user.id } })
  return { defaultName: account?.name ?? DEFAULT_ACCOUNT_NAME, onboarded: !!user.onboardedAt }
}
