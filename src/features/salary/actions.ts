"use server"

/**
 * Monthly salary (src/lib/salary.ts): the setting, the dashboard's one-tap "record this cycle's
 * salary" and its per-cycle dismissal. Salary is never recorded without that tap.
 */
import prisma from "@/lib/db"
import { getCurrentUser } from "@/lib/current-user"
import { currentCycle } from "@/lib/pay-cycle"
import { cycleKey, monthlySalaryOf, parseSalary, salaryReceived, salaryWindow, SALARY_CATEGORY } from "@/lib/salary"
import { ensureDefaultAccount } from "@/lib/accounts-db"
import { trackFeature } from "@/lib/feature-events"

/** The user's monthly take-home salary, or null when not set. */
export async function getSalarySetting() {
  const user = await getCurrentUser()
  if (!user) return null
  return { monthlySalary: monthlySalaryOf(user) }
}

/** Sets the monthly take-home salary, or clears it with null / an empty value. */
export async function setMonthlySalary(value: number | string | null) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const empty = value === null || (typeof value === "string" && value.trim() === "")
  const amount = empty ? null : parseSalary(value)
  if (!empty && amount === null) return { error: "Invalid" }
  await prisma.user.update({ where: { id: user.id }, data: { monthlySalary: amount } })
  return { success: true, monthlySalary: amount }
}

/**
 * Records this cycle's salary as income now (Salary category, the default account). Refuses when
 * a salary is already recorded for the cycle: checked again here, under a lock on the user row, so
 * a double tap or two open tabs can't save it twice.
 */
export async function recordSalary(value: number | string) {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  const amount = parseSalary(value)
  if (amount === null) return { error: "Invalid" }

  const category = await prisma.category.findFirst({ where: { name: SALARY_CATEGORY, userId: null }, select: { id: true } })
  if (!category) return { error: "Category not found" }
  const accountId = await ensureDefaultAccount(user)
  const now = new Date()
  const cycle = currentCycle(user.payday ?? null, now)

  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`
    const incomes = await tx.transaction.findMany({
      where: { userId: user.id, type: "INCOME", categoryId: category.id, date: salaryWindow(cycle) },
      select: { type: true, amount: true, date: true },
    })
    if (salaryReceived(incomes.map(t => ({ ...t, category: SALARY_CATEGORY })), cycle).received) return "already" as const
    await tx.transaction.create({ data: { userId: user.id, type: "INCOME", categoryId: category.id, amount, date: now, accountId } })
    return "saved" as const
  })
  if (result === "already") return { error: "Already recorded" }
  await trackFeature("web_salary_record", { source: "web", userId: user.id })
  return { success: true }
}

/** Hides the "record this cycle's salary" card until the next cycle. */
export async function dismissSalaryCard() {
  const user = await getCurrentUser()
  if (!user) return { error: "Unauthorized" }
  await prisma.user.update({ where: { id: user.id }, data: { salaryCardDismissedCycle: cycleKey(currentCycle(user.payday ?? null)) } })
  return { success: true }
}
