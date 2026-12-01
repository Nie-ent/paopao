/**
 * Account balances against a real database. Skipped unless TEST_DATABASE_URL points at a throwaway
 * database with the migrations applied:
 *   TEST_DATABASE_URL=postgresql://… npx vitest run src/lib/accounts.int.test.ts
 */
import { beforeAll, describe, expect, it, vi } from "vitest"

const url = process.env.TEST_DATABASE_URL

describe.skipIf(!url)("accounts (database)", () => {
  let prisma: typeof import("./db").default, loadAccounts: typeof import("./accounts-db").loadAccounts
  beforeAll(async () => {
    vi.stubEnv("DATABASE_URL", url!)
    prisma = (await import("./db")).default
    loadAccounts = (await import("./accounts-db")).loadAccounts
  })

  it("creates the default account lazily; transfers and adjustments move balances, not income or spending", async () => {
    await prisma.user.deleteMany({ where: { lineId: "Uaccounts" } }).catch(() => {})
    const user = await prisma.user.create({ data: { lineId: "Uaccounts" } })
    const salary = await prisma.category.findFirstOrThrow({ where: { name: "Salary", userId: null } })
    const food = await prisma.category.findFirstOrThrow({ where: { name: "Food", userId: null } })
    const now = new Date()
    await prisma.transaction.createMany({ data: [
      { userId: user.id, type: "INCOME", amount: 30000, categoryId: salary.id, date: now },
      { userId: user.id, type: "EXPENSE", amount: 120, categoryId: food.id, date: now },
    ] })
    const totals = async () => Object.fromEntries((await prisma.transaction.groupBy({ by: ["type"], where: { userId: user.id }, _sum: { amount: true } })).map(r => [r.type, Number(r._sum.amount)]))

    // Before any setup: one default account whose balance is income − expense, as before
    const first = await loadAccounts(user)
    expect(first.accounts).toHaveLength(1)
    expect(first.total).toBe(29880)
    expect(first.setUp).toBe(false)
    const before = await totals()

    const cash = await prisma.account.create({ data: { userId: user.id, name: "Cash", kind: "CASH", openingDate: new Date(now.getTime() - 1000) } })
    await prisma.accountTransfer.create({ data: { userId: user.id, fromAccountId: first.defaultAccountId, toAccountId: cash.id, amount: 1000, date: now } })
    await prisma.accountAdjustment.create({ data: { userId: user.id, accountId: first.defaultAccountId, amount: -80, date: now } })

    const after = await loadAccounts({ id: user.id, defaultAccountId: first.defaultAccountId })
    expect(after.accounts.find(a => a.id === cash.id)?.balance).toBe(1000)
    expect(after.accounts.find(a => a.isDefault)?.balance).toBe(29880 - 1000 - 80)
    expect(after.total).toBe(29800)
    expect(after.setUp).toBe(true)
    expect(await totals()).toEqual(before)

    await prisma.transaction.deleteMany({ where: { userId: user.id } })
    await prisma.user.delete({ where: { id: user.id } })
  })
})
