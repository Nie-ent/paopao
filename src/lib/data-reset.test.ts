import { describe, expect, it } from "vitest"
import { RESET_CONFIRM_PHRASE, bangkokDayRange, isResetConfirmed, planReset, resetClosesInstallmentPlans, resetTransactionWhere, summarizeImportBatches, type ImportBatchGroup } from "./data-reset"

const confirm = RESET_CONFIRM_PHRASE

describe("reset confirm phrase", () => {
  it("needs exactly ล้างข้อมูล, ignoring surrounding spaces", () => {
    expect(isResetConfirmed("ล้างข้อมูล")).toBe(true)
    expect(isResetConfirmed("  ล้างข้อมูล ")).toBe(true)
    expect(isResetConfirmed("ล้างข้อมู")).toBe(false)
    expect(isResetConfirmed("ล้าง ข้อมูล")).toBe(false)
    expect(isResetConfirmed("")).toBe(false)
    expect(isResetConfirmed(null)).toBe(false)
  })
})

describe("bangkokDayRange", () => {
  it("covers whole Bangkok days, both ends included", () => {
    const r = bangkokDayRange("2026-11-01", "2026-11-30")!
    expect(r.gte.toISOString()).toBe("2026-10-31T17:00:00.000Z") // 1 Nov 00:00 Bangkok
    expect(r.lt.toISOString()).toBe("2026-11-30T17:00:00.000Z") // 1 Dec 00:00 Bangkok
  })

  it("a single day is 24 hours", () => {
    const r = bangkokDayRange("2026-12-01", "2026-12-01")!
    expect(r.lt.getTime() - r.gte.getTime()).toBe(24 * 3600_000)
  })

  it("crosses month and year ends", () => {
    const r = bangkokDayRange("2026-12-31", "2026-12-31")!
    expect(r.lt.toISOString()).toBe("2026-12-31T17:00:00.000Z")
  })

  it("rejects a reversed range and days that don't exist", () => {
    expect(bangkokDayRange("2026-12-02", "2026-12-01")).toBeNull()
    expect(bangkokDayRange("2026-02-30", "2026-03-01")).toBeNull()
    expect(bangkokDayRange("2026-13-01", "2026-12-01")).toBeNull()
  })
})

describe("planReset", () => {
  it("all transactions, nothing else by default", () => {
    expect(planReset({ scope: "all", confirm })).toEqual({ ok: true, plan: { range: null, goals: false, recurringBills: false, categories: false } })
  })

  it("keeps the optional choices", () => {
    const r = planReset({ scope: "all", goals: true, recurringBills: true, categories: true, confirm })
    expect(r).toMatchObject({ ok: true, plan: { goals: true, recurringBills: true, categories: true } })
  })

  it("refuses without the typed confirmation", () => {
    expect(planReset({ scope: "all", confirm: "yes" })).toEqual({ ok: false, error: "NOT_CONFIRMED" })
    expect(planReset({ scope: "all" })).toEqual({ ok: false, error: "INVALID" })
  })

  it("a range needs both days in order", () => {
    expect(planReset({ scope: "range", from: "2026-11-01", confirm })).toEqual({ ok: false, error: "BAD_RANGE" })
    expect(planReset({ scope: "range", from: "2026-11-10", to: "2026-11-01", confirm })).toEqual({ ok: false, error: "BAD_RANGE" })
    const ok = planReset({ scope: "range", from: "2026-11-01", to: "2026-11-10", confirm })
    expect(ok.ok && ok.plan.range?.gte.toISOString()).toBe("2026-10-31T17:00:00.000Z")
  })

  it("ignores range days when deleting everything", () => {
    const r = planReset({ scope: "all", from: "2026-11-10", to: "2026-11-01", confirm })
    expect(r).toMatchObject({ ok: true, plan: { range: null } })
  })

  it("rejects unknown scopes and malformed days", () => {
    expect(planReset({ scope: "everything", confirm })).toEqual({ ok: false, error: "INVALID" })
    expect(planReset({ scope: "range", from: "1/11/2026", to: "2026-11-02", confirm })).toEqual({ ok: false, error: "INVALID" })
    expect(planReset(null)).toEqual({ ok: false, error: "INVALID" })
  })
})

describe("resetTransactionWhere", () => {
  it("is always scoped to the user", () => {
    expect(resetTransactionWhere("u1", { range: null, goals: false, recurringBills: false, categories: false })).toEqual({ userId: "u1" })
    const range = { gte: new Date(0), lt: new Date(1) }
    expect(resetTransactionWhere("u1", { range, goals: false, recurringBills: false, categories: false })).toEqual({ userId: "u1", date: range })
  })
})

describe("resetClosesInstallmentPlans", () => {
  it("closes plans only when all transactions are reset", () => {
    const base = { goals: false, recurringBills: false, categories: false }
    expect(resetClosesInstallmentPlans({ ...base, range: null })).toBe(true)
    expect(resetClosesInstallmentPlans({ ...base, range: { gte: new Date(0), lt: new Date(1) } })).toBe(false)
  })
})

describe("summarizeImportBatches", () => {
  const at = (d: number, h = 0) => new Date(Date.UTC(2026, 10, d, h))
  const g = (id: string | null, type: string, count: number, sum: number | string, createdAt: Date, first: Date, last: Date): ImportBatchGroup => ({
    importBatchId: id, type, _count: { _all: count }, _sum: { amount: sum }, _min: { createdAt, date: first }, _max: { date: last },
  })

  it("folds income and expense rows of one import, newest import first", () => {
    const out = summarizeImportBatches([
      g("a", "EXPENSE", 3, 300.1, at(5), at(1), at(3)),
      g("a", "INCOME", 1, "1000.20", at(5), at(2), at(2)),
      g("b", "EXPENSE", 2, 50, at(20), at(10), at(12)),
      g(null, "EXPENSE", 9, 999, at(1), at(1), at(1)),
    ])
    expect(out.map(b => b.id)).toEqual(["b", "a"])
    expect(out[1]).toEqual({ id: "a", importedAt: at(5).toISOString(), rows: 4, income: 1000.2, expense: 300.1, firstDate: at(1).toISOString(), lastDate: at(3).toISOString() })
  })

  it("keeps the latest `limit` imports", () => {
    const groups = Array.from({ length: 12 }, (_, i) => g(`b${i}`, "EXPENSE", 1, 1, at(i + 1), at(1), at(1)))
    const out = summarizeImportBatches(groups)
    expect(out).toHaveLength(10)
    expect(out[0].id).toBe("b11")
    expect(out.at(-1)!.id).toBe("b2")
  })
})
