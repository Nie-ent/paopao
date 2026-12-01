"use server"

import prisma from "@/lib/db"
import { getCurrentUser } from "@/lib/current-user"
import { DEMO_LINE_ID } from "@/lib/auth-user"
import { planReset, resetClosesInstallmentPlans, resetTransactionWhere, summarizeImportBatches, type ImportBatchGroup, type ResetPlanError } from "@/lib/data-reset"
import { logSecurityEvent } from "@/lib/security-log"
import { trackFeature } from "@/lib/feature-events"
import { bangkokDayKey } from "@/lib/dates"

/** The user's last statement imports (settings > "การนำเข้าล่าสุด"), newest first. */
export async function getRecentImports() {
  const user = await getCurrentUser()
  if (!user) return null
  const groups = await prisma.transaction.groupBy({
    by: ["importBatchId", "type"],
    where: { userId: user.id, importBatchId: { not: null } },
    _count: { _all: true },
    _sum: { amount: true },
    _min: { createdAt: true, date: true },
    _max: { date: true },
  })
  return summarizeImportBatches(groups as unknown as ImportBatchGroup[])
}

/** Deletes every transaction saved by one statement import, and nothing else. */
export async function undoImport(batchId: unknown) {
  const user = await getCurrentUser()
  if (!user) return { success: false as const, error: "UNAUTHORIZED" as const }
  if (typeof batchId !== "string" || !/^[0-9a-f-]{36}$/i.test(batchId)) return { success: false as const, error: "INVALID" as const }

  try {
    const { count } = await prisma.transaction.deleteMany({ where: { userId: user.id, importBatchId: batchId } })
    if (!count) return { success: false as const, error: "NOT_FOUND" as const }
    await trackFeature("web_import_undo", { source: "web", userId: user.id })
    return { success: true as const, deleted: count }
  } catch (error) {
    console.error("[undoImport]", error)
    return { success: false as const, error: "FAILED" as const }
  }
}

export type ResetResult =
  | { success: true; transactions: number; goals: number; recurringBills: number; categories: number; categoriesKept: number; installmentPlans: number }
  | { success: false; error: ResetPlanError | "UNAUTHORIZED" | "DEMO" | "FAILED" }

/**
 * "ล้างข้อมูล": deletes the user's transactions (all, or a Bangkok date range) and, if asked, their
 * goals, recurring bills and own categories, in one database transaction. Always clears the LINE
 * draft (PendingEntry) and saved AI monthly analyses (AiInsight), which describe the old data.
 * Resetting all transactions also closes the user's installment plans (nothing more is posted).
 * Never touches the plan/Pro, points, referrals, payday, LINE link, payments, quests or chat.
 */
export async function resetData(input: unknown): Promise<ResetResult> {
  const user = await getCurrentUser()
  if (!user) return { success: false, error: "UNAUTHORIZED" }
  // The demo account is shared by every visitor
  if (user.lineId === DEMO_LINE_ID) return { success: false, error: "DEMO" }

  const planned = planReset(input)
  if (!planned.ok) return { success: false, error: planned.error }
  const { plan } = planned
  const userId = user.id

  try {
    const result = await prisma.$transaction(async tx => {
      const transactions = await tx.transaction.deleteMany({ where: resetTransactionWhere(userId, plan) })
      const goals = plan.goals ? (await tx.goal.deleteMany({ where: { userId } })).count : 0
      const recurringBills = plan.recurringBills ? (await tx.recurringBill.deleteMany({ where: { userId } })).count : 0
      let categories = 0
      let categoriesKept = 0
      if (plan.categories) {
        // Own categories still used by transactions outside the date range stay, so those keep their category
        categories = (await tx.category.deleteMany({ where: { userId, transactions: { none: {} } } })).count
        categoriesKept = await tx.category.count({ where: { userId } })
      }
      // Resetting all transactions also closes installment plans, so they don't keep posting into the fresh start
      const installmentPlans = resetClosesInstallmentPlans(plan)
        ? (await tx.installmentPlan.updateMany({ where: { userId, closedAt: null }, data: { closedAt: new Date() } })).count
        : 0
      await tx.pendingEntry.deleteMany({ where: { userId } })
      await tx.aiInsight.deleteMany({ where: { userId } })
      return { transactions: transactions.count, goals, recurringBills, categories, categoriesKept, installmentPlans }
    }, { maxWait: 10_000, timeout: 60_000 })

    const scope = plan.range ? `ช่วง ${bangkokDayKey(plan.range.gte)} ถึง ${bangkokDayKey(new Date(plan.range.lt.getTime() - 1))}` : "ทั้งหมด"
    await logSecurityEvent("user_data_reset", {
      userId,
      detail: `${scope}: รายการ ${result.transactions}, เป้าหมาย ${result.goals}, บิลประจำ ${result.recurringBills}, หมวด ${result.categories}, ปิดแผนผ่อน ${result.installmentPlans}`,
    })
    await trackFeature("web_data_reset", { source: "web", userId })
    return { success: true, ...result }
  } catch (error) {
    console.error("[resetData]", error)
    return { success: false, error: "FAILED" }
  }
}
