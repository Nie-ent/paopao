/** Server only: posting billed installments as transactions (rules in src/lib/installments.ts). */
import prisma from "@/lib/db"
import { FALLBACK_CATEGORY } from "@/lib/categories"
import { roundMoney } from "@/lib/money"
import { dueInstallments, installmentNote, remainingAmount, type PlanState } from "@/lib/installments"

type Db = Pick<typeof prisma, "transaction" | "installmentPlan" | "category">

/** A plan as posting needs it, with its card's statement day */
export type PostablePlan = PlanState & {
  id: string
  userId: string
  cardAccountId: string
  name: string
  category: string
  cardAccount: { statementDay: number | null }
}

const MAX_CUSTOM_CATEGORIES = 50

/**
 * The id of the expense category with this name (built-in or the user's own), creating the user's
 * own if it doesn't exist and there is room, else "Other Expense".
 */
export async function expenseCategoryId(db: Db, userId: string, name: string) {
  const found = await db.category.findFirst({ where: { name, OR: [{ userId: null }, { userId }] }, select: { id: true } })
  if (found) return found.id
  if (await db.category.count({ where: { userId } }) < MAX_CUSTOM_CATEGORIES) {
    return (await db.category.create({ data: { name, type: "EXPENSE", userId, icon: "📝" }, select: { id: true } })).id
  }
  const fallback = await db.category.findFirst({ where: { name: FALLBACK_CATEGORY.EXPENSE, OR: [{ userId: null }, { userId }] }, select: { id: true } })
  if (fallback) return fallback.id
  return (await db.category.create({ data: { name: FALLBACK_CATEGORY.EXPENSE, type: "EXPENSE", userId }, select: { id: true } })).id
}

/**
 * Posts one plan's installments whose billing day has come, inside the caller's database
 * transaction. `postedCount` is bumped first, guarded by the value read: if another request posted
 * in between, nothing happens here. The (plan, installment no) unique index is the second guard.
 * A plan whose last installment is posted is closed. Returns the number posted.
 */
export async function postPlanInstallments(db: Db, plan: PostablePlan, now = new Date()) {
  const due = dueInstallments(plan, plan.cardAccount.statementDay, now)
  if (due.length === 0) return 0
  const last = due[due.length - 1].no
  const { count } = await db.installmentPlan.updateMany({
    where: { id: plan.id, userId: plan.userId, postedCount: plan.postedCount, closedAt: null },
    data: { postedCount: last, ...(last >= plan.months ? { closedAt: now } : {}) },
  })
  if (!count) return 0
  const categoryId = await expenseCategoryId(db, plan.userId, plan.category)
  await db.transaction.createMany({
    data: due.map(d => ({
      userId: plan.userId,
      type: "EXPENSE" as const,
      amount: d.amount,
      categoryId,
      note: installmentNote(plan.name, d.no, plan.months),
      date: d.date,
      accountId: plan.cardAccountId,
      installmentPlanId: plan.id,
      installmentNo: d.no,
    })),
    skipDuplicates: true,
  })
  return due.length
}

/**
 * Posts every due installment of the open plans (of one user, or everyone for the daily cron).
 * Each plan is posted in its own database transaction, so one failure doesn't stop the rest.
 * Returns the number of installments posted.
 */
export async function postDueInstallments(userId?: string, now = new Date()) {
  const plans = await prisma.installmentPlan.findMany({
    where: { closedAt: null, firstBilledOn: { lte: now }, ...(userId ? { userId } : {}) },
    include: { cardAccount: { select: { statementDay: true } } },
  })
  let posted = 0
  for (const plan of plans) {
    if (dueInstallments(plan, plan.cardAccount.statementDay, now).length === 0) continue
    try {
      posted += await prisma.$transaction(tx => postPlanInstallments(tx, plan, now))
    } catch (err) {
      console.error(`[installments] posting plan ${plan.id} failed:`, err)
    }
  }
  return posted
}

/** Sum of installments not yet billed on each card (open plans only), by card id. */
export async function unbilledByCard(userId: string) {
  const plans = await prisma.installmentPlan.findMany({
    where: { userId, closedAt: null },
    select: { cardAccountId: true, principal: true, fee: true, months: true, firstBilledOn: true, postedCount: true, closedAt: true },
  })
  const result = new Map<string, number>()
  for (const p of plans) result.set(p.cardAccountId, roundMoney((result.get(p.cardAccountId) ?? 0) + remainingAmount(p)))
  return result
}
