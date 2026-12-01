import { describe, expect, it } from "vitest"
import { cardStatus, clampDay, currentCycle, isValidCardDay, needsDueReminder, nextDueDate, payFromAccount } from "./credit-cards"
import { bangkokDayKey } from "./dates"

// An instant at a Bangkok wall-clock time
const bkk = (s: string) => new Date(`${s}+07:00`)
const key = (d: Date) => bangkokDayKey(d)

describe("clampDay / isValidCardDay", () => {
  it("falls back to the month's last day", () => {
    expect(clampDay(2027, 1, 31)).toBe(28)
    expect(clampDay(2028, 1, 31)).toBe(29)
    expect(clampDay(2027, 3, 31)).toBe(30)
    expect(clampDay(2027, 0, 15)).toBe(15)
  })
  it("accepts whole days 1–31 only", () => {
    expect(isValidCardDay(1)).toBe(true)
    expect(isValidCardDay(31)).toBe(true)
    expect(isValidCardDay(0)).toBe(false)
    expect(isValidCardDay(32)).toBe(false)
    expect(isValidCardDay(2.5)).toBe(false)
    expect(isValidCardDay("5")).toBe(false)
  })
})

describe("currentCycle", () => {
  it("runs from the day after the last close to the close day, inclusive", () => {
    const c = currentCycle(25, bkk("2026-12-10T12:00:00"))
    expect(key(c.start)).toBe("2026-11-26")
    expect(key(c.statementDate)).toBe("2026-12-25")
    expect(key(c.lastStatementDate)).toBe("2026-11-25")
    expect(c.end.getTime()).toBe(bkk("2026-12-26T00:00:00").getTime())
  })
  it("the close day belongs to the cycle it closes; the next day starts a new one", () => {
    expect(key(currentCycle(25, bkk("2026-12-25T23:59:00")).statementDate)).toBe("2026-12-25")
    const next = currentCycle(25, bkk("2026-12-26T00:00:00"))
    expect(key(next.start)).toBe("2026-12-26")
    expect(key(next.statementDate)).toBe("2027-01-25")
  })
  it("uses Bangkok days, not UTC (18:00 UTC is already tomorrow in Bangkok)", () => {
    const c = currentCycle(25, new Date("2026-12-25T18:00:00Z"))
    expect(key(c.start)).toBe("2026-12-26")
  })
  it("day 31 closes on the last day of short months", () => {
    const feb = currentCycle(31, bkk("2027-02-15T09:00:00"))
    expect(key(feb.start)).toBe("2027-02-01")
    expect(key(feb.statementDate)).toBe("2027-02-28")
    expect(key(currentCycle(31, bkk("2027-03-01T09:00:00")).start)).toBe("2027-03-01")
    expect(key(currentCycle(31, bkk("2027-03-01T09:00:00")).statementDate)).toBe("2027-03-31")
    expect(key(currentCycle(31, bkk("2028-02-29T09:00:00")).statementDate)).toBe("2028-02-29")
    const apr = currentCycle(31, bkk("2027-05-01T09:00:00"))
    expect(key(apr.lastStatementDate)).toBe("2027-04-30")
    expect(key(apr.start)).toBe("2027-05-01")
  })
  it("day 30 after February: the cycle starts on 1 March", () => {
    const c = currentCycle(30, bkk("2027-03-05T09:00:00"))
    expect(key(c.lastStatementDate)).toBe("2027-02-28")
    expect(key(c.start)).toBe("2027-03-01")
    expect(key(c.statementDate)).toBe("2027-03-30")
  })
  it("crosses the year", () => {
    const c = currentCycle(5, bkk("2027-01-03T09:00:00"))
    expect(key(c.start)).toBe("2026-12-06")
    expect(key(c.statementDate)).toBe("2027-01-05")
  })
})

describe("nextDueDate", () => {
  it("counts today as 0 days left", () => {
    expect(nextDueDate(15, bkk("2026-12-15T22:00:00"))).toEqual({ date: bkk("2026-12-15T00:00:00"), daysLeft: 0 })
  })
  it("moves to next month once the day has passed", () => {
    const d = nextDueDate(15, bkk("2026-12-16T08:00:00"))
    expect(key(d.date)).toBe("2027-01-15")
    expect(d.daysLeft).toBe(30)
  })
  it("clamps to short months", () => {
    const d = nextDueDate(31, bkk("2027-02-10T08:00:00"))
    expect(key(d.date)).toBe("2027-02-28")
    expect(d.daysLeft).toBe(18)
    expect(key(nextDueDate(30, bkk("2027-03-01T08:00:00")).date)).toBe("2027-03-30")
  })
  it("3 days before", () => {
    expect(nextDueDate(5, bkk("2027-01-02T07:00:00")).daysLeft).toBe(3)
  })
})

describe("cardStatus", () => {
  const now = bkk("2026-12-10T12:00:00")

  it("statement balance backs out what happened since the close", () => {
    // Owes 7,000 now: 5,000 at the close, 3,000 spent since, 1,000 paid since
    const s = cardStatus({ balance: -7000, statementDay: 25, dueDay: 15 }, { expense: 3000, transfersIn: 1000 }, now)
    expect(s.owed).toBe(7000)
    expect(s.statementOwed).toBe(5000)
    expect(s.spent).toBe(3000)
    expect(s.paid).toBe(1000)
    expect(s.due).toBe(4000)
    expect(key(s.dueDate!)).toBe("2026-12-15")
    expect(s.daysLeft).toBe(5)
  })
  it("nothing due once the statement is paid in full (new spending waits for the next statement)", () => {
    const s = cardStatus({ balance: -3000, statementDay: 25, dueDay: 15 }, { expense: 3000, transfersIn: 5000 }, now)
    expect(s.statementOwed).toBe(5000)
    expect(s.due).toBe(0)
  })
  it("never more than owed now (e.g. a refund or a correction)", () => {
    const s = cardStatus({ balance: -1000, statementDay: 25, dueDay: 15 }, { income: 4000 }, now)
    expect(s.statementOwed).toBe(5000)
    expect(s.due).toBe(1000)
  })
  it("a card in credit owes nothing", () => {
    const s = cardStatus({ balance: 200, statementDay: 25, dueDay: 15 }, {}, now)
    expect(s.owed).toBe(0)
    expect(s.statementOwed).toBe(0)
    expect(s.due).toBe(0)
  })
  it("without a statement day, everything owed is due", () => {
    const s = cardStatus({ balance: -2500, statementDay: null, dueDay: 15 }, {}, now)
    expect(s.cycle).toBeNull()
    expect(s.spent).toBeNull()
    expect(s.due).toBe(2500)
  })
  it("without a due day there is no due date", () => {
    const s = cardStatus({ balance: -2500, statementDay: 25, dueDay: null }, {}, now)
    expect(s.dueDate).toBeNull()
    expect(s.daysLeft).toBeNull()
  })
})

describe("needsDueReminder", () => {
  it("3 days before and on the day, only while money is due", () => {
    expect(needsDueReminder({ due: 100, daysLeft: 3 })).toBe(true)
    expect(needsDueReminder({ due: 100, daysLeft: 0 })).toBe(true)
    expect(needsDueReminder({ due: 100, daysLeft: 2 })).toBe(false)
    expect(needsDueReminder({ due: 0, daysLeft: 0 })).toBe(false)
    expect(needsDueReminder({ due: 100, daysLeft: null })).toBe(false)
  })
})

describe("payFromAccount", () => {
  it("prefers the default bank account, then any bank, then anything but a card", () => {
    const card = { id: "c", kind: "CREDIT_CARD" }
    expect(payFromAccount([card, { id: "b1", kind: "BANK" }, { id: "b2", kind: "BANK", isDefault: true }], "c")?.id).toBe("b2")
    expect(payFromAccount([{ id: "cash", kind: "CASH", isDefault: true }, { id: "b1", kind: "BANK" }, card], "c")?.id).toBe("b1")
    expect(payFromAccount([{ ...card, isDefault: true }, { id: "w", kind: "EWALLET" }], "c")?.id).toBe("w")
    expect(payFromAccount([card, { id: "c2", kind: "CREDIT_CARD" }], "c")).toBeNull()
  })
})
