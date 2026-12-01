"use server"

import prisma from "@/lib/db"
import { Prisma } from "@prisma/client"
import { getCurrentUser } from "@/lib/current-user"
import { bangkokDate, bangkokDayKey, bangkokParts } from "@/lib/dates"
import { currentCycle, cycleFor, dailyAllowance, daysLeft, previousCycle, upcomingBills } from "@/lib/pay-cycle"
import { roundMoney } from '@/lib/money'
import { loadAccounts } from "@/lib/accounts-db"
import { expectedIncome, monthlySalaryOf, salaryReceived, salaryWindow, shareOfSalary, showRecordSalary, SALARY_CATEGORY } from "@/lib/salary"

const BKK = "Asia/Bangkok"

export async function getDashboardData(timeframe: 'ALL' | 'YTD' | 'MONTH' | 'WEEK' = 'MONTH', selectedMonth?: number, selectedYear?: number, locale: 'th-TH' | 'en-US' = 'en-US') {
  const prismaUser = await getCurrentUser()
  if (!prismaUser) return { error: "User not found" }

  // All calendar math is in Bangkok time; the server runs in UTC
  const now = new Date()
  const today = bangkokParts(now)
  // Months follow the user's pay cycle (payday to payday) when they set a payday: src/lib/pay-cycle.ts
  const payday = prismaUser.payday ?? null
  const current = currentCycle(payday, now)
  const cycle = selectedMonth && selectedYear ? cycleFor(payday, selectedYear, selectedMonth - 1) : current
  const isCurrent = cycle.gte.getTime() === current.gte.getTime()
  let dateFilter: { gte: Date; lt?: Date } | null = null

  if (timeframe === 'YTD') {
    dateFilter = { gte: bangkokDate(today.year, 0, 1) }
  } else if (timeframe === 'MONTH') {
    dateFilter = { gte: cycle.gte, lt: cycle.lt }
  } else if (timeframe === 'WEEK') {
    dateFilter = { gte: bangkokDate(today.year, today.month, today.day - 6) }
  }

  const whereClause: Prisma.TransactionWhereInput = { userId: prismaUser.id }
  if (dateFilter) whereClause.date = dateFilter

  const transactions = await prisma.transaction.findMany({
    where: whereClause,
    orderBy: { date: 'asc' },
    include: { category: true }
  })
  
  // _sortKey orders the ALL view's months and is dropped before returning
  const chartDataMap: Record<string, { name: string, income: number, expense: number, _sortKey?: string }> = {}

  if (timeframe === 'YTD') {
    for (let i = 0; i <= today.month; i++) {
      const key = bangkokDate(today.year, i, 1).toLocaleString(locale, { month: 'short', timeZone: BKK })
      chartDataMap[i.toString()] = { name: key, income: 0, expense: 0 }
    }
    for (const t of transactions) {
      const month = bangkokParts(t.date).month.toString()
      if (chartDataMap[month]) {
        if (t.type === 'INCOME') chartDataMap[month].income += Number(t.amount)
        if (t.type === 'EXPENSE') chartDataMap[month].expense += Number(t.amount)
      }
    }
  } else if (timeframe === 'MONTH') {
    // One column per day of the cycle; a cycle crossing months labels days "25/10"
    const crosses = bangkokParts(cycle.gte).month !== bangkokParts(new Date(cycle.lt.getTime() - 1)).month
    for (let d = cycle.gte; d < cycle.lt; d = new Date(d.getTime() + 86_400_000)) {
      const p = bangkokParts(d)
      chartDataMap[bangkokDayKey(d)] = { name: crosses ? `${p.day}/${p.month + 1}` : String(p.day), income: 0, expense: 0 }
    }
    for (const t of transactions) {
      const day = chartDataMap[bangkokDayKey(t.date)]
      if (!day) continue
      if (t.type === 'INCOME') day.income += Number(t.amount)
      if (t.type === 'EXPENSE') day.expense += Number(t.amount)
    }
  } else if (timeframe === 'WEEK') {
    for (let i = 6; i >= 0; i--) {
      const d = bangkokDate(today.year, today.month, today.day - i)
      chartDataMap[bangkokDayKey(d)] = { name: d.toLocaleDateString(locale, { weekday: 'short', timeZone: BKK }), income: 0, expense: 0 }
    }
    for (const t of transactions) {
      const day = chartDataMap[bangkokDayKey(t.date)]
      if (!day) continue
      if (t.type === 'INCOME') day.income += Number(t.amount)
      if (t.type === 'EXPENSE') day.expense += Number(t.amount)
    }
  } else if (timeframe === 'ALL') {
    for (const t of transactions) {
      const { year, month: monthIndex } = bangkokParts(t.date);
      const month = t.date.toLocaleString(locale, { month: 'short', timeZone: BKK });
      const key = `${month} ${locale === 'th-TH' ? year + 543 : year}`;
      const sortKey = `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
      
      if (!chartDataMap[key]) {
        chartDataMap[key] = { name: key, income: 0, expense: 0, _sortKey: sortKey };
      }
      
      if (t.type === 'INCOME') chartDataMap[key].income += Number(t.amount);
      if (t.type === 'EXPENSE') chartDataMap[key].expense += Number(t.amount);
    }
  }


  // Totals and Breakdown using the Filtered Transactions!
  let totalIncome = 0
  let totalExpense = 0
  const incomeCategoryMap: Record<string, { value: number, color: string }> = {}
  const expenseCategoryMap: Record<string, { value: number, color: string }> = {}

  for (const agg of transactions) {
    const amt = Number(agg.amount)
    const catName = agg.category?.name || 'Other'
    const catColor = agg.category?.color || '#888'
    
    if (agg.type === 'INCOME') {
      totalIncome += amt
      if (!incomeCategoryMap[catName]) incomeCategoryMap[catName] = { value: 0, color: catColor }
      incomeCategoryMap[catName].value += amt
    } else if (agg.type === 'EXPENSE') {
      totalExpense += amt
      if (!expenseCategoryMap[catName]) expenseCategoryMap[catName] = { value: 0, color: catColor }
      expenseCategoryMap[catName].value += amt
    }
  }

  const incomeByCategory = Object.entries(incomeCategoryMap).map(([name, data]) => ({ name, value: roundMoney(data.value), color: data.color })).sort((a,b) => b.value - a.value)
  const expenseByCategory = Object.entries(expenseCategoryMap).map(([name, data]) => ({ name, value: roundMoney(data.value), color: data.color })).sort((a,b) => b.value - a.value)

  const points = Object.values(chartDataMap)
  if (timeframe === 'ALL') points.sort((a, b) => (a._sortKey ?? '').localeCompare(b._sortKey ?? ''))
  const chartDataValues = points.map(d => ({ name: d.name, income: roundMoney(d.income), expense: roundMoney(d.expense) }))

  const sumsOf = (rows: { type: string; _sum: { amount: number | null } }[]) => ({
    totalIncome: roundMoney(Number(rows.find(s => s.type === 'INCOME')?._sum.amount ?? 0)),
    totalExpense: roundMoney(Number(rows.find(s => s.type === 'EXPENSE')?._sum.amount ?? 0)),
  })
  // The cycle before, so the dashboard can say whether spending went up or down
  let previous: { totalIncome: number; totalExpense: number } | null = null
  // Money left from before this cycle, so a cycle doesn't start at zero (and look like a loss until payday)
  let carryOver: number | null = null
  // What can be spent per day until the next payday, after fixed costs still to come
  let allowance: (ReturnType<typeof dailyAllowance> & { daysLeft: number; upcoming: number; onHand: number; expected: number }) | null = null
  // Monthly salary (src/lib/salary.ts): expected income until this cycle's salary is recorded
  let salary: { monthly: number; received: boolean; receivedAmount: number; expected: number; share: number | null; showRecord: boolean } | null = null
  const monthly = monthlySalaryOf(prismaUser)
  if (timeframe === 'MONTH' && monthly) {
    // Salary paid a few days early (weekend, holiday) is dated just before the cycle: fetch that too
    const salaryRows = await prisma.transaction.findMany({
      where: { userId: prismaUser.id, type: 'INCOME', category: { name: SALARY_CATEGORY, userId: null }, date: salaryWindow(cycle) },
      select: { type: true, amount: true, date: true },
    })
    const got = salaryReceived(salaryRows.map(r => ({ ...r, category: SALARY_CATEGORY })), cycle)
    salary = {
      monthly, received: got.received, receivedAmount: got.amount,
      // Only the current cycle can still expect it; a past cycle's missing salary is just missing
      expected: isCurrent ? expectedIncome(monthly, got.received) : 0,
      share: shareOfSalary(totalExpense, got.amount, monthly),
      showRecord: showRecordSalary({ monthlySalary: monthly, received: got.received, dismissedCycle: prismaUser.salaryCardDismissedCycle, cycle, isCurrent }),
    }
  }
  if (timeframe === 'MONTH') {
    const prev = previousCycle(payday, cycle)
    const [prevSums, beforeSums] = await Promise.all([
      prisma.transaction.groupBy({ by: ['type'], where: { userId: prismaUser.id, date: { gte: prev.gte, lt: prev.lt } }, _sum: { amount: true } }),
      prisma.transaction.groupBy({ by: ['type'], where: { userId: prismaUser.id, date: { lt: cycle.gte } }, _sum: { amount: true } }),
    ])
    previous = sumsOf(prevSums)
    const before = sumsOf(beforeSums)
    // Only money left over carries; a negative history (often: only spending was logged, never
    // income) would make every cycle start in the red again
    carryOver = Math.max(0, roundMoney(before.totalIncome - before.totalExpense))

    // Without income or money carried over there is nothing to spread over the days
    const expected = salary?.expected ?? 0
    if (isCurrent && (totalIncome > 0 || carryOver > 0 || expected > 0)) {
      const bills = await prisma.recurringBill.findMany({ where: { userId: prismaUser.id, active: true } })
      const paid = await prisma.transaction.findMany({
        where: { userId: prismaUser.id, reference: { startsWith: 'BILL-' }, date: { gte: cycle.gte } },
        select: { reference: true },
      })
      // References look like BILL-<billId>-<YYYY-MM-DD>
      const paidKeys = new Set(paid.map(p => p.reference!.slice(5)).map(r => `${r.slice(0, -11)}|${r.slice(-10)}`))
      const upcoming = upcomingBills(bills, cycle, paidKeys, now)
      const onHand = roundMoney(carryOver + totalIncome - totalExpense)
      const days = daysLeft(cycle, now)
      // The salary not recorded yet counts as money that will be there (labelled as expected)
      allowance = { ...dailyAllowance(roundMoney(onHand + expected), upcoming, days), daysLeft: days, upcoming, onHand, expected }
    }
  }

  // Money in all accounts now (whatever period is shown). Transfers and adjustments live outside
  // Transaction, so nothing above (income, spending, carry-over, allowance) can count them.
  const acc = await loadAccounts(prismaUser)

  return {
    /** Shown once accounts are set up; before that the dashboard looks exactly as it did */
    accounts: { total: acc.total, setUp: acc.setUp, onboarded: !!prismaUser.onboardedAt },
    previous,
    carryOver,
    allowance,
    salary,
    /** The cycle shown: its name (1-based month) and first/last day, and the payday behind it */
    period: { year: cycle.year, month: cycle.month + 1, start: bangkokDayKey(cycle.gte), end: bangkokDayKey(new Date(cycle.lt.getTime() - 1)), payday, isCurrent },
    chartData: chartDataValues,
    incomeByCategory,
    expenseByCategory,
    stats: {
      totalBalance: roundMoney(totalIncome - totalExpense),
      totalIncome: roundMoney(totalIncome),
      totalExpense: roundMoney(totalExpense),
    },
    paoPoints: prismaUser.paoPoints,
    lastDailyQuestAt: prismaUser.lastDailyQuestAt
  }
}
