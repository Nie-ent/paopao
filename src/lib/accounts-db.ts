/** Server only: reading accounts and their balances (rules in src/lib/accounts.ts). */
import prisma from "@/lib/db"
import { accountsAreSetUp, computeBalances, DEFAULT_ACCOUNT_NAME, totalBalance, type AccountFlows } from "@/lib/accounts"

/**
 * The id of the user's default account, creating "บัญชีหลัก" (bank, opening 0, counting everything
 * ever recorded) the first time. Its balance then equals the user's recorded income − expense, the
 * number they saw before accounts existed. The user row is locked so two requests can't both create one.
 */
export async function ensureDefaultAccount(user: { id: string; defaultAccountId: string | null }) {
  if (user.defaultAccountId) return user.defaultAccountId
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`
    const fresh = await tx.user.findUnique({ where: { id: user.id }, select: { defaultAccountId: true } })
    if (fresh?.defaultAccountId) return fresh.defaultAccountId
    const existing = await tx.account.findFirst({ where: { userId: user.id, archivedAt: null }, orderBy: [{ position: "asc" }, { createdAt: "asc" }] })
    const account = existing ?? await tx.account.create({ data: { userId: user.id, name: DEFAULT_ACCOUNT_NAME, kind: "BANK" } })
    await tx.user.update({ where: { id: user.id }, data: { defaultAccountId: account.id } })
    return account.id
  })
}

/** Where-clause for "this account's transactions": the default account also owns those with no account. */
export function accountTransactionFilter(accountId: string, defaultAccountId: string | null) {
  return accountId === defaultAccountId ? { OR: [{ accountId }, { accountId: null }] } : { accountId }
}

/**
 * Every account of the user (archived ones too, flagged) with its balance, the total over the live
 * ones, and whether accounts have been set up. Four grouped queries, whatever the number of accounts.
 */
export async function loadAccounts(user: { id: string; defaultAccountId: string | null }) {
  const defaultAccountId = await ensureDefaultAccount(user)
  const accounts = await prisma.account.findMany({
    where: { userId: user.id },
    orderBy: [{ position: "asc" }, { createdAt: "asc" }],
  })
  const since = (a: { openingDate: Date | null }) => (a.openingDate ? { gte: a.openingDate } : undefined)

  // One OR branch per account, each with its own opening date; a row matches at most one branch
  const txBranches = accounts.map(a => ({
    ...(a.id === defaultAccountId ? { OR: [{ accountId: a.id }, { accountId: null }] } : { accountId: a.id }),
    ...(a.openingDate ? { date: { gte: a.openingDate } } : {}),
  }))
  const [txSums, outSums, inSums, adjSums] = await Promise.all([
    prisma.transaction.groupBy({ by: ["accountId", "type"], where: { userId: user.id, OR: txBranches }, _sum: { amount: true } }),
    prisma.accountTransfer.groupBy({ by: ["fromAccountId"], where: { userId: user.id, OR: accounts.map(a => ({ fromAccountId: a.id, date: since(a) })) }, _sum: { amount: true } }),
    prisma.accountTransfer.groupBy({ by: ["toAccountId"], where: { userId: user.id, OR: accounts.map(a => ({ toAccountId: a.id, date: since(a) })) }, _sum: { amount: true } }),
    prisma.accountAdjustment.groupBy({ by: ["accountId"], where: { userId: user.id, OR: accounts.map(a => ({ accountId: a.id, date: since(a) })) }, _sum: { amount: true }, _count: { _all: true } }),
  ])

  const flows: AccountFlows[] = [
    ...txSums.map(s => ({ accountId: s.accountId, [s.type === "INCOME" ? "income" : "expense"]: Number(s._sum.amount ?? 0) })),
    ...outSums.map(s => ({ accountId: s.fromAccountId, transfersOut: Number(s._sum.amount ?? 0) })),
    ...inSums.map(s => ({ accountId: s.toAccountId, transfersIn: Number(s._sum.amount ?? 0) })),
    ...adjSums.map(s => ({ accountId: s.accountId, adjustments: Number(s._sum.amount ?? 0) })),
  ]
  const withBalances = computeBalances(accounts, defaultAccountId, flows).map(a => ({ ...a, isDefault: a.id === defaultAccountId }))
  const hasAdjustments = adjSums.some(s => s._count._all > 0)
  return {
    accounts: withBalances,
    defaultAccountId,
    total: totalBalance(withBalances),
    setUp: accountsAreSetUp(accounts, hasAdjustments),
  }
}
