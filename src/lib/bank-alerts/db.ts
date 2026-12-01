/**
 * Server only: the database side of accounts in LINE (slips, bank alerts, "เปลี่ยนบัญชี",
 * "ปรับยอด"). Rules live in match.ts and src/lib/accounts.ts. Every query is scoped to the user.
 */
import prisma from "@/lib/db"
import { ensureDefaultAccount } from "@/lib/accounts-db"
import { reconcileAdjustment, type AccountKind } from "@/lib/accounts"
import { roundMoney } from "@/lib/money"
import { DUPLICATE_WINDOW_MS, isSameMovement } from "@/lib/bank-alerts/match"

export type LineAccount = {
  id: string
  name: string
  kind: AccountKind
  bankCode: string | null
  last4: string | null
  openingBalance: number
  openingDate: Date | null
}

/** The user's live accounts (default first) and the default account's id, creating it if needed */
export async function accountContext(userId: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, defaultAccountId: true } })
  const defaultAccountId = await ensureDefaultAccount(user)
  const rows = await prisma.account.findMany({
    where: { userId, archivedAt: null },
    orderBy: [{ position: "asc" }, { createdAt: "asc" }],
    select: { id: true, name: true, kind: true, bankCode: true, last4: true, openingBalance: true, openingDate: true },
  })
  const accounts: LineAccount[] = [...rows.filter(a => a.id === defaultAccountId), ...rows.filter(a => a.id !== defaultAccountId)]
  /** The account a transaction is in (null = default) */
  const accountOf = (accountId: string | null | undefined) => accounts.find(a => a.id === (accountId ?? defaultAccountId)) ?? null
  return { accounts, defaultAccountId, accountOf }
}

/** Where-clause for an account's transactions: the default account also owns rows with no account */
const inAccount = (accountId: string, defaultAccountId: string) =>
  accountId === defaultAccountId ? { OR: [{ accountId }, { accountId: null }] } : { accountId }

/**
 * A recorded transaction that is the money an alert reports (match.ts isSameMovement): same
 * direction and amount, close in time, in the alert's account or not assigned to any account
 * (typed entries and unmatched slips sit there).
 */
export async function findDuplicateMovement(userId: string, alert: { type: "INCOME" | "EXPENSE"; amount: number; at: Date; accountId: string; defaultAccountId: string }) {
  const from = new Date(alert.at.getTime() - DUPLICATE_WINDOW_MS)
  const to = new Date(alert.at.getTime() + DUPLICATE_WINDOW_MS)
  const rows = await prisma.transaction.findMany({
    where: {
      userId, type: alert.type, amount: alert.amount,
      AND: [
        { OR: [{ accountId: alert.accountId }, { accountId: null }] },
        { OR: [{ date: { gte: from, lte: to } }, { createdAt: { gte: from, lte: to } }] },
      ],
    },
    select: { id: true, type: true, amount: true, date: true, createdAt: true, accountId: true },
    orderBy: { createdAt: "desc" },
    take: 5,
  })
  return rows.find(r => isSameMovement({ ...r, type: r.type as "INCOME" | "EXPENSE" }, alert)) ?? null
}

type Db = Pick<typeof prisma, "transaction" | "accountTransfer" | "accountAdjustment">

/**
 * An account's balance at `at`: opening balance plus everything dated from its opening date up to
 * and including `at`. Null when `at` is before the opening date (the bank's number then can't be
 * compared).
 */
export async function balanceAsOf(db: Db, userId: string, account: Pick<LineAccount, "id" | "openingBalance" | "openingDate">, defaultAccountId: string, at: Date) {
  if (account.openingDate && at < account.openingDate) return null
  const date = { ...(account.openingDate ? { gte: account.openingDate } : {}), lte: at }
  const [byType, out, inn, adj] = await Promise.all([
    db.transaction.groupBy({ by: ["type"], where: { userId, ...inAccount(account.id, defaultAccountId), date }, _sum: { amount: true } }),
    db.accountTransfer.aggregate({ where: { userId, fromAccountId: account.id, date }, _sum: { amount: true } }),
    db.accountTransfer.aggregate({ where: { userId, toAccountId: account.id, date }, _sum: { amount: true } }),
    db.accountAdjustment.aggregate({ where: { userId, accountId: account.id, date }, _sum: { amount: true } }),
  ])
  const sum = (type: string) => Number(byType.find(t => t.type === type)?._sum.amount ?? 0)
  return roundMoney(account.openingBalance + sum("INCOME") - sum("EXPENSE") - Number(out._sum.amount ?? 0) + Number(inn._sum.amount ?? 0) + Number(adj._sum.amount ?? 0)) + 0
}

export type ReconcileResult =
  | { status: "adjusted"; diff: number; accountName: string }
  | { status: "already"; accountName: string }
  | { status: "before_opening"; accountName: string }
  | { status: "not_found" }

/**
 * "ปรับยอด": makes the account show `balance` as of `at` (the alert's time) with an adjustment dated
 * `at`. Tapping again finds nothing left to adjust, and entries recorded after the alert keep
 * counting on top. The account row is locked so two taps at once can't both adjust.
 */
export async function reconcileAt(userId: string, accountId: string, balance: number, at: Date): Promise<ReconcileResult> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Account" WHERE id = ${accountId} AND "userId" = ${userId} FOR UPDATE`
    const account = await tx.account.findFirst({ where: { id: accountId, userId, archivedAt: null } })
    if (!account) return { status: "not_found" as const }
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { defaultAccountId: true } })
    const current = await balanceAsOf(tx, userId, account, user.defaultAccountId ?? "", at)
    if (current === null) return { status: "before_opening" as const, accountName: account.name }
    const diff = reconcileAdjustment(current, balance)
    if (diff === null) return { status: "already" as const, accountName: account.name }
    await tx.accountAdjustment.create({ data: { userId, accountId, amount: diff, date: at, note: "ปรับยอดตามแจ้งเตือนธนาคาร" } })
    return { status: "adjusted" as const, diff, accountName: account.name }
  })
}
