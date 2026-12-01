"use server"

import { z } from "zod"
import prisma from "@/lib/db"
import { getCurrentUser } from "@/lib/current-user"
import { parseBangkokDateTime } from "@/lib/dates"
import { trackFeature } from "@/lib/feature-events"
import { MAX_AMOUNT } from "@/lib/money"
import { ensureDefaultAccount } from "@/lib/accounts-db"
import { expenseCategoryId, postPlanInstallments } from "@/lib/installments-db"
import {
  MAX_MONTHS, MIN_MONTHS, PLAN_NAME_MAX, defaultFirstBilled, installmentNote, isValidFirstBilled,
  isValidPlanAmounts, normalizeFirstBilled, payOffInstallment,
} from "@/lib/installments"

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const termsSchema = z.object({
  months: z.coerce.number().int().min(MIN_MONTHS).max(MAX_MONTHS),
  fee: z.coerce.number().finite().min(0).max(MAX_AMOUNT).default(0),
  /** The first installment's day (or any day in the first billed month, on a card with a statement day). Empty = the usual one */
  firstBilled: day.nullish(),
})

const planSchema = termsSchema.extend({
  cardAccountId: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(PLAN_NAME_MAX),
  principal: z.coerce.number().positive().max(MAX_AMOUNT),
  purchaseDate: day,
  category: z.string().trim().min(1).max(40),
  note: z.string().max(200).default(""),
})

type Card = { id: string; statementDay: number | null }

/** One of the user's live credit cards, or null. */
async function findCard(userId: string, id: string): Promise<Card | null> {
  return prisma.account.findFirst({ where: { id, userId, kind: "CREDIT_CARD", archivedAt: null }, select: { id: true, statementDay: true } })
}

/** The first billing day from what was picked (or the usual one), or null when it isn't allowed. */
function firstBilledOn(card: Card, purchaseDate: Date, picked: string | null | undefined) {
  const at = picked ? parseBangkokDateTime(picked) : null
  const first = at ? normalizeFirstBilled(at, card.statementDay) : defaultFirstBilled(purchaseDate, card.statementDay)
  return isValidFirstBilled(first, purchaseDate) ? first : null
}

type PlanData = {
  userId: string; card: Card; name: string; principal: number; fee: number; months: number
  purchaseDate: Date; firstBilledOn: Date; category: string; note: string | null
}

/** Creates the plan and posts the installments already due, in the caller's database transaction. */
async function createAndPost(tx: Parameters<typeof postPlanInstallments>[0] & Pick<typeof prisma, "installmentPlan">, d: PlanData) {
  const plan = await tx.installmentPlan.create({
    data: {
      userId: d.userId, cardAccountId: d.card.id, name: d.name, principal: d.principal, fee: d.fee, months: d.months,
      purchaseDate: d.purchaseDate, firstBilledOn: d.firstBilledOn, category: d.category, note: d.note,
    },
  })
  await postPlanInstallments(tx, { ...plan, cardAccount: { statementDay: d.card.statementDay } })
  return plan.id
}

/** "เพิ่มแผนผ่อน" on a card: a new plan; installments already billed are posted at once. */
export async function createInstallmentPlan(input: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" as const }
  const parsed = planSchema.safeParse(input)
  if (!parsed.success) return { error: "Invalid" as const }
  const p = parsed.data
  if (!isValidPlanAmounts(p)) return { error: "Invalid" as const }
  const card = await findCard(user.id, p.cardAccountId)
  if (!card) return { error: "Not found" as const }
  // Noon, so the purchase stays on the picked Bangkok day
  const purchaseDate = parseBangkokDateTime(`${p.purchaseDate}T12:00`)
  if (!purchaseDate) return { error: "Invalid" as const }
  const first = firstBilledOn(card, purchaseDate, p.firstBilled)
  if (!first) return { error: "Bad first billing" as const }

  const id = await prisma.$transaction(tx => createAndPost(tx, {
    userId: user.id, card, name: p.name, principal: p.principal, fee: p.fee, months: p.months,
    purchaseDate, firstBilledOn: first, category: p.category, note: p.note || null,
  }))
  await trackFeature("web_installment", { source: "web", userId: user.id })
  return { success: true as const, id }
}

/**
 * "ผ่อน/แบ่งจ่าย" on a recorded card purchase: in one database transaction the expense is removed
 * and a plan is created from its amount, date, category and note, so the purchase then counts as
 * spending once per billed installment instead of all at once.
 */
export async function convertToInstallments(transactionId: unknown, input: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" as const }
  const parsed = termsSchema.extend({ name: z.string().trim().max(PLAN_NAME_MAX).default("") }).safeParse(input)
  if (!parsed.success || typeof transactionId !== "string") return { error: "Invalid" as const }
  const t = parsed.data

  const tx0 = await prisma.transaction.findFirst({ where: { id: transactionId, userId: user.id }, include: { category: { select: { name: true } } } })
  if (!tx0) return { error: "Not found" as const }
  if (tx0.type !== "EXPENSE" || tx0.installmentPlanId) return { error: "Not a card purchase" as const }
  // No account = the default account, which may itself be a card
  const accountId = tx0.accountId ?? await ensureDefaultAccount(user)
  const card = await findCard(user.id, accountId)
  if (!card) return { error: "Not a card purchase" as const }
  if (!isValidPlanAmounts({ principal: tx0.amount, fee: t.fee, months: t.months })) return { error: "Invalid" as const }
  const first = firstBilledOn(card, tx0.date, t.firstBilled)
  if (!first) return { error: "Bad first billing" as const }
  const category = tx0.category?.name ?? "Other Expense"
  const name = (t.name || tx0.note || "").trim().slice(0, PLAN_NAME_MAX) || category

  try {
    const id = await prisma.$transaction(async tx => {
      const { count } = await tx.transaction.deleteMany({ where: { id: tx0.id, userId: user.id, installmentPlanId: null } })
      if (count !== 1) throw new Error("gone")
      return createAndPost(tx, {
        userId: user.id, card, name, principal: tx0.amount, fee: t.fee, months: t.months,
        purchaseDate: tx0.date, firstBilledOn: first, category, note: tx0.note || null,
      })
    })
    await trackFeature("web_installment", { source: "web", userId: user.id })
    return { success: true as const, id }
  } catch {
    return { error: "Not found" as const }
  }
}

/**
 * "ปิดยอดผ่อน" (pay off): installments already due are posted on their days first, then
 * everything still unbilled is posted now as one installment, and the plan is closed.
 */
export async function payOffInstallmentPlan(id: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" as const }
  if (typeof id !== "string") return { error: "Invalid" as const }
  const now = new Date()
  try {
    const amount = await prisma.$transaction(async tx => {
      const load = () => tx.installmentPlan.findFirst({ where: { id, userId: user.id, closedAt: null }, include: { cardAccount: { select: { statementDay: true } } } })
      const before = await load()
      if (!before) throw new Error("not found")
      await postPlanInstallments(tx, before, now)
      const plan = await load()
      if (!plan) return 0 // the last installment was just posted, which closed it
      const payoff = payOffInstallment(plan)
      const { count } = await tx.installmentPlan.updateMany({
        where: { id, userId: user.id, postedCount: plan.postedCount, closedAt: null },
        data: { closedAt: now, ...(payoff ? { postedCount: payoff.no } : {}) },
      })
      if (!count) throw new Error("changed")
      if (!payoff) return 0
      await tx.transaction.create({
        data: {
          userId: user.id, type: "EXPENSE", amount: payoff.amount, date: now, accountId: plan.cardAccountId,
          categoryId: await expenseCategoryId(tx, user.id, plan.category),
          note: installmentNote(plan.name, payoff.no, plan.months, plan.months),
          installmentPlanId: plan.id, installmentNo: payoff.no,
        },
      })
      return payoff.amount
    })
    return { success: true as const, amount }
  } catch {
    return { error: "Not found" as const }
  }
}

/** "ยกเลิกแผน": no more installments are posted; those already posted stay. */
export async function cancelInstallmentPlan(id: unknown) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" as const }
  if (typeof id !== "string") return { error: "Invalid" as const }
  const { count } = await prisma.installmentPlan.updateMany({ where: { id, userId: user.id, closedAt: null }, data: { closedAt: new Date() } })
  return count ? { success: true as const } : { error: "Not found" as const }
}
