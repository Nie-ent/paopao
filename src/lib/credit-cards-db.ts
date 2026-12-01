/** Server only: each credit card's cycle, spending and what is left to pay (rules in src/lib/credit-cards.ts). */
import prisma from "@/lib/db"
import { cardStatus, currentCycle, type CardStatus, type CycleFlows } from "@/lib/credit-cards"

type Card = {
  id: string
  kind: string
  balance: number
  openingDate: Date | null
  statementDay: number | null
  dueDay: number | null
}

/**
 * Status per card id for the user's credit cards (others are skipped). Sums are taken from the start
 * of each card's current cycle (or its opening date, if later): three grouped queries for all cards.
 */
export async function loadCardStatuses(userId: string, accounts: Card[], defaultAccountId: string | null, now = new Date()) {
  const cards = accounts.filter(a => a.kind === "CREDIT_CARD")
  const result = new Map<string, CardStatus>()
  if (cards.length === 0) return result

  // Sums only matter for cards with a statement day: they give the balance when the last statement closed
  const since = new Map<string, Date>()
  for (const c of cards) {
    if (!c.statementDay) continue
    const start = currentCycle(c.statementDay, now).start
    since.set(c.id, c.openingDate && c.openingDate > start ? c.openingDate : start)
  }
  const flows = new Map<string, CycleFlows>()
  const add = (id: string | null, patch: CycleFlows) => {
    const key = id ?? defaultAccountId
    if (!key || !since.has(key)) return
    const f = flows.get(key) ?? {}
    for (const [k, v] of Object.entries(patch) as [keyof CycleFlows, number][]) f[k] = (f[k] ?? 0) + v
    flows.set(key, f)
  }

  if (since.size > 0) {
    const entries = [...since.entries()]
    const txBranches = entries.map(([id, gte]) => ({
      ...(id === defaultAccountId ? { OR: [{ accountId: id }, { accountId: null }] } : { accountId: id }),
      date: { gte },
    }))
    const [txSums, inSums, outSums] = await Promise.all([
      prisma.transaction.groupBy({ by: ["accountId", "type"], where: { userId, OR: txBranches }, _sum: { amount: true } }),
      prisma.accountTransfer.groupBy({ by: ["toAccountId"], where: { userId, OR: entries.map(([id, gte]) => ({ toAccountId: id, date: { gte } })) }, _sum: { amount: true } }),
      prisma.accountTransfer.groupBy({ by: ["fromAccountId"], where: { userId, OR: entries.map(([id, gte]) => ({ fromAccountId: id, date: { gte } })) }, _sum: { amount: true } }),
    ])
    for (const s of txSums) add(s.accountId, { [s.type === "INCOME" ? "income" : "expense"]: Number(s._sum.amount ?? 0) })
    for (const s of inSums) add(s.toAccountId, { transfersIn: Number(s._sum.amount ?? 0) })
    for (const s of outSums) add(s.fromAccountId, { transfersOut: Number(s._sum.amount ?? 0) })
  }

  for (const c of cards) result.set(c.id, cardStatus(c, flows.get(c.id) ?? {}, now))
  return result
}
