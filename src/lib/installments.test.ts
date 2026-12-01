import { describe, expect, it } from "vitest"
import { availableCredit } from "./credit-cards"
import { bangkokDayKey } from "./dates"
import {
  billedAmount, defaultFirstBilled, dueInstallments, installmentAmount, installmentDate, installmentNote,
  isValidFirstBilled, isValidPlanAmounts, normalizeFirstBilled, payOffInstallment, planProgress, planTotal,
  remainingAmount, type PlanState,
} from "./installments"

const bkk = (s: string) => new Date(`${s}+07:00`)
const key = (d: Date) => bangkokDayKey(d)
const plan = (over: Partial<PlanState> = {}): PlanState => ({
  principal: 10000, fee: 0, months: 3, firstBilledOn: bkk("2027-01-25T00:00:00"), postedCount: 0, closedAt: null, ...over,
})

describe("amounts and rounding", () => {
  it("splits evenly in satang, the last installment takes the remainder", () => {
    const p = plan()
    expect(installmentAmount(p, 1)).toBe(3333.33)
    expect(installmentAmount(p, 2)).toBe(3333.33)
    expect(installmentAmount(p, 3)).toBe(3333.34)
    expect(billedAmount(p, 2)).toBe(6666.66)
    expect(billedAmount(p, 3)).toBe(10000)
  })
  it("adds the fee before splitting", () => {
    const p = plan({ principal: 1000, fee: 0.05, months: 4 })
    expect(planTotal(p)).toBe(1000.05)
    expect(installmentAmount(p, 1)).toBe(250.01)
    expect(installmentAmount(p, 4)).toBe(250.02)
    expect([1, 2, 3, 4].reduce((s, n) => s + Math.round(installmentAmount(p, n) * 100), 0)).toBe(100005)
  })
  it("sums exactly for awkward totals and long plans", () => {
    const p = plan({ principal: 99999.99, fee: 1234.56, months: 60 })
    const sum = Array.from({ length: 60 }, (_, i) => Math.round(installmentAmount(p, i + 1) * 100)).reduce((a, b) => a + b, 0)
    expect(sum).toBe(Math.round(planTotal(p) * 100))
  })
  it("validates amounts and months", () => {
    expect(isValidPlanAmounts({ principal: 100, fee: 0, months: 2 })).toBe(true)
    expect(isValidPlanAmounts({ principal: 100, fee: 0, months: 1 })).toBe(false)
    expect(isValidPlanAmounts({ principal: 100, fee: 0, months: 61 })).toBe(false)
    expect(isValidPlanAmounts({ principal: 0, fee: 0, months: 3 })).toBe(false)
    expect(isValidPlanAmounts({ principal: 100, fee: -1, months: 3 })).toBe(false)
    // Less than a satang per installment
    expect(isValidPlanAmounts({ principal: 0.1, fee: 0, months: 12 })).toBe(false)
  })
  it("remaining is the total minus what was billed, and nothing once closed", () => {
    expect(remainingAmount(plan({ postedCount: 1 }))).toBe(6666.67)
    expect(remainingAmount(plan({ postedCount: 3 }))).toBe(0)
    expect(remainingAmount(plan({ postedCount: 1, closedAt: new Date() }))).toBe(0)
  })
})

describe("schedule dates", () => {
  it("with a statement day: each month's statement close", () => {
    const p = plan({ months: 4 })
    expect([1, 2, 3, 4].map(n => key(installmentDate(p, 25, n)))).toEqual(["2027-01-25", "2027-02-25", "2027-03-25", "2027-04-25"])
  })
  it("short months close on their last day, then go back to the statement day", () => {
    const p = plan({ firstBilledOn: bkk("2027-01-31T00:00:00"), months: 4 })
    expect([1, 2, 3, 4].map(n => key(installmentDate(p, 31, n)))).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"])
    // Leap year
    expect(key(installmentDate(plan({ firstBilledOn: bkk("2028-01-31T00:00:00") }), 30, 2))).toBe("2028-02-29")
  })
  it("follows a changed statement day in the same months", () => {
    const p = plan({ firstBilledOn: bkk("2027-01-25T00:00:00") })
    expect(key(installmentDate(p, 10, 2))).toBe("2027-02-10")
  })
  it("without a statement day: monthly on the first billed day, clamped, without drifting", () => {
    const p = plan({ firstBilledOn: bkk("2027-01-31T00:00:00"), months: 3 })
    expect([1, 2, 3].map(n => key(installmentDate(p, null, n)))).toEqual(["2027-01-31", "2027-02-28", "2027-03-31"])
  })
  it("crosses the year", () => {
    expect(key(installmentDate(plan({ firstBilledOn: bkk("2026-11-15T00:00:00") }), null, 3))).toBe("2027-01-15")
  })
  it("default first billing: the purchase's statement close, or the purchase day", () => {
    expect(key(defaultFirstBilled(bkk("2026-12-10T15:00:00"), 25))).toBe("2026-12-25")
    expect(key(defaultFirstBilled(bkk("2026-12-26T09:00:00"), 25))).toBe("2027-01-25")
    expect(key(defaultFirstBilled(bkk("2026-12-10T15:00:00"), null))).toBe("2026-12-10")
  })
  it("normalizes a picked date to the statement close of its month", () => {
    expect(key(normalizeFirstBilled(bkk("2027-02-01T00:00:00"), 31))).toBe("2027-02-28")
    expect(key(normalizeFirstBilled(bkk("2027-02-03T22:00:00"), null))).toBe("2027-02-03")
  })
  it("first billing can't be before the purchase or more than 12 months after", () => {
    const bought = bkk("2026-12-26T09:00:00")
    expect(isValidFirstBilled(normalizeFirstBilled(bkk("2026-12-01T00:00:00"), 25), bought)).toBe(false)
    expect(isValidFirstBilled(normalizeFirstBilled(bkk("2027-01-01T00:00:00"), 25), bought)).toBe(true)
    expect(isValidFirstBilled(bkk("2026-12-26T00:00:00"), bought)).toBe(true)
    expect(isValidFirstBilled(bkk("2027-12-27T00:00:00"), bought)).toBe(false)
  })
})

describe("idempotent posting", () => {
  it("posts only installments whose day has come, after postedCount", () => {
    const p = plan({ months: 3 })
    expect(dueInstallments(p, 25, bkk("2027-01-24T23:59:00"))).toEqual([])
    expect(dueInstallments(p, 25, bkk("2027-01-25T07:00:00")).map(d => d.no)).toEqual([1])
    expect(dueInstallments(p, 25, bkk("2027-03-30T07:00:00")).map(d => d.no)).toEqual([1, 2, 3])
  })
  it("running again after posting finds nothing new", () => {
    const now = bkk("2027-02-26T07:00:00")
    const first = dueInstallments(plan(), 25, now)
    expect(first.map(d => d.no)).toEqual([1, 2])
    expect(dueInstallments(plan({ postedCount: first.at(-1)!.no }), 25, now)).toEqual([])
  })
  it("never looks for missing rows: only postedCount decides", () => {
    // Rows 1 and 2 may have been deleted; with postedCount 2 only 3 is due
    expect(dueInstallments(plan({ postedCount: 2 }), 25, bkk("2027-12-01T00:00:00")).map(d => d.no)).toEqual([3])
  })
  it("closed and finished plans post nothing", () => {
    expect(dueInstallments(plan({ closedAt: new Date() }), 25, bkk("2027-12-01T00:00:00"))).toEqual([])
    expect(dueInstallments(plan({ postedCount: 3 }), 25, bkk("2027-12-01T00:00:00"))).toEqual([])
  })
  it("posts the right amounts and dates", () => {
    const [d] = dueInstallments(plan({ postedCount: 2 }), 25, bkk("2027-04-01T00:00:00"))
    expect(d).toEqual({ no: 3, date: bkk("2027-03-25T00:00:00"), amount: 3333.34 })
  })
  it("pay off takes everything left as the next installment", () => {
    expect(payOffInstallment(plan({ postedCount: 1 }))).toEqual({ no: 2, amount: 6666.67 })
    expect(payOffInstallment(plan({ postedCount: 3 }))).toBeNull()
    expect(payOffInstallment(plan({ closedAt: new Date() }))).toBeNull()
  })
  it("notes and progress", () => {
    expect(installmentNote("iPhone", 3, 10)).toBe("iPhone 3/10")
    expect(installmentNote("iPhone", 4, 10, 10)).toBe("iPhone 4–10/10")
    const pr = planProgress(plan({ postedCount: 1 }), 25)
    expect(pr.posted).toBe(1)
    expect(pr.left).toBe(6666.67)
    expect(key(pr.nextOn!)).toBe("2027-02-25")
    expect(key(pr.endsOn)).toBe("2027-03-25")
    expect(planProgress(plan({ postedCount: 3 }), 25).nextOn).toBeNull()
  })
})

describe("availableCredit", () => {
  it("is limit − owed − unbilled installments", () => {
    expect(availableCredit(50000, 12000, 20000)).toBe(18000)
    expect(availableCredit(50000, 0, 0)).toBe(50000)
  })
  it("goes negative over the limit and ignores a card in credit", () => {
    expect(availableCredit(10000, 9000, 3000.5)).toBe(-2000.5)
    expect(availableCredit(10000, -500, 0)).toBe(10000)
  })
  it("is null without a limit", () => {
    expect(availableCredit(null, 100, 100)).toBeNull()
  })
})
