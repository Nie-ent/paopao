import { describe, expect, it } from "vitest"
import { cycleFor, dailyAllowance } from "./pay-cycle"
import { cycleKey, expectedIncome, fixedCostIncomeBase, monthlySalaryOf, parseSalary, salaryReceived, shareOfSalary, showRecordSalary } from "./salary"
import { summarizeFixedCosts } from "./fixed-costs"

// Bangkok time of a day, as UTC
const bkk = (y: number, m: number, d: number, h = 12) => new Date(Date.UTC(y, m - 1, d, h) - 7 * 3600_000)
const salary = (date: Date, amount = 30000, category = "Salary", type = "INCOME") => ({ type, amount, date, category })

// Payday 25: "December" is 25 Nov – 24 Dec
const dec = cycleFor(25, 2026, 11)

describe("salary received this cycle", () => {
  it("nothing recorded: not received", () => {
    expect(salaryReceived([], dec)).toEqual({ received: false, amount: 0 })
  })

  it("Salary income inside the cycle counts", () => {
    expect(salaryReceived([salary(bkk(2026, 11, 25, 9))], dec)).toEqual({ received: true, amount: 30000 })
  })

  it("other income categories and expenses don't count", () => {
    expect(salaryReceived([salary(bkk(2026, 11, 26), 5000, "Freelance"), salary(bkk(2026, 11, 26), 30000, "Salary", "EXPENSE")], dec).received).toBe(false)
  })

  it("adds up several Salary entries (salary + bonus)", () => {
    expect(salaryReceived([salary(bkk(2026, 11, 25), 30000), salary(bkk(2026, 12, 1), 0.1), salary(bkk(2026, 12, 2), 0.2)], dec).amount).toBe(30000.3)
  })

  it("paid a few days early (weekend) still counts for this cycle", () => {
    expect(salaryReceived([salary(bkk(2026, 11, 23))], dec).received).toBe(true)
  })

  it("last cycle's salary doesn't count", () => {
    expect(salaryReceived([salary(bkk(2026, 10, 25))], dec).received).toBe(false)
  })

  it("next cycle's salary doesn't count", () => {
    expect(salaryReceived([salary(bkk(2026, 12, 25, 9))], dec).received).toBe(false)
  })
})

describe("expected income", () => {
  it("is the salary until it's received", () => {
    expect(expectedIncome(30000, false)).toBe(30000)
    expect(expectedIncome(30000, true)).toBe(0)
  })

  it("is nothing without a salary", () => {
    expect(expectedIncome(null, false)).toBe(0)
    expect(expectedIncome(0, false)).toBe(0)
  })
})

describe("daily allowance with and without salary", () => {
  // 2,000 on hand, 3,000 of bills still due, 20 days left
  it("without a salary: a shortfall", () => {
    expect(dailyAllowance(2000, 3000, 20)).toEqual({ perDay: 0, spare: -1000, shortfall: 1000 })
  })

  it("with the expected salary added to money on hand", () => {
    const onHand = 2000 + expectedIncome(30000, false)
    expect(dailyAllowance(onHand, 3000, 20)).toEqual({ perDay: 1450, spare: 29000, shortfall: 0 })
  })

  it("once received, the salary is income already and isn't added again", () => {
    const onHand = 32000 + expectedIncome(30000, true)
    expect(dailyAllowance(onHand, 3000, 20).perDay).toBe(1450)
  })
})

describe("record-salary card", () => {
  const base = { monthlySalary: 30000, received: false, dismissedCycle: null, cycle: dec, isCurrent: true }

  it("shows in the current cycle while not received", () => {
    expect(showRecordSalary(base)).toBe(true)
  })

  it("hides when received, without a salary, or for another cycle", () => {
    expect(showRecordSalary({ ...base, received: true })).toBe(false)
    expect(showRecordSalary({ ...base, monthlySalary: null })).toBe(false)
    expect(showRecordSalary({ ...base, isCurrent: false })).toBe(false)
  })

  it("dismissal lasts for that cycle only", () => {
    expect(cycleKey(dec)).toBe("2026-12")
    expect(showRecordSalary({ ...base, dismissedCycle: "2026-12" })).toBe(false)
    expect(showRecordSalary({ ...base, dismissedCycle: "2026-11" })).toBe(true)
  })
})

describe("share of salary", () => {
  it("uses the amount received, else the monthly figure", () => {
    expect(shareOfSalary(12000, 0, 30000)).toBe(40)
    expect(shareOfSalary(12000, 24000, 30000)).toBe(50)
    expect(shareOfSalary(12000, 0, null)).toBeNull()
  })
})

describe("fixed costs against salary", () => {
  it("compares with the salary while this month's income hasn't arrived", () => {
    expect(fixedCostIncomeBase(40000, 30000, 0)).toEqual({ income: 30000, source: "salary" })
  })

  it("uses the average once income has arrived", () => {
    expect(fixedCostIncomeBase(40000, 30000, 30000)).toEqual({ income: 40000, source: "average" })
  })

  it("falls back to the salary without history, and to nothing without either", () => {
    expect(fixedCostIncomeBase(null, 30000, 500)).toEqual({ income: 30000, source: "salary" })
    expect(fixedCostIncomeBase(null, null, 0)).toEqual({ income: null, source: null })
    expect(fixedCostIncomeBase(40000, null, 0)).toEqual({ income: 40000, source: "average" })
  })

  it("the summary says which income it used", () => {
    const bills = [{ name: "Rent", category: "Housing", amount: 9000, frequency: "MONTHLY" as const, active: true, essential: true }]
    expect(summarizeFixedCosts(bills, 30000, "salary")).toMatchObject({ percentOfIncome: 30, incomeSource: "salary" })
    expect(summarizeFixedCosts(bills, null).incomeSource).toBeNull()
  })
})

describe("input", () => {
  it("parses typed amounts", () => {
    expect(parseSalary("25,000")).toBe(25000)
    expect(parseSalary("฿ 25000.456")).toBe(25000.46)
    expect(parseSalary(30000)).toBe(30000)
    expect(parseSalary("0")).toBeNull()
    expect(parseSalary("abc")).toBeNull()
    expect(parseSalary(-5)).toBeNull()
    expect(parseSalary(1e12)).toBeNull()
  })

  it("reads the stored column, Decimal-like or number", () => {
    expect(monthlySalaryOf({ monthlySalary: 30000 })).toBe(30000)
    expect(monthlySalaryOf({ monthlySalary: { toString: () => "25000.50" } })).toBe(25000.5)
    expect(monthlySalaryOf({ monthlySalary: null })).toBeNull()
    expect(monthlySalaryOf(null)).toBeNull()
  })
})
