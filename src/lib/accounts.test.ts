import { describe, expect, it } from "vitest"
import {
  accountsAreSetUp, computeBalances, enteredToSigned, incomeAndExpense, normalizeLast4,
  reconcileAdjustment, signedToEntered, totalBalance, type AccountFlows,
} from "./accounts"

const bank = { id: "bank", kind: "BANK" as const, openingBalance: 10_000 }
const cash = { id: "cash", kind: "CASH" as const, openingBalance: 500 }
const card = { id: "card", kind: "CREDIT_CARD" as const, openingBalance: -2_000 }

describe("computeBalances", () => {
  it("adds income, subtracts spending, and gives rows with no account to the default account", () => {
    const flows: AccountFlows[] = [
      { accountId: null, income: 30_000, expense: 1_200 }, // LINE entries and imports: no account
      { accountId: "bank", expense: 300 },
      { accountId: "cash", expense: 120.5 },
    ]
    const [b, c] = computeBalances([bank, cash], "bank", flows)
    expect(b.balance).toBe(10_000 + 30_000 - 1_200 - 300)
    expect(c.balance).toBe(379.5)
  })

  it("ignores rows for accounts it doesn't know and rows with no account when there is no default", () => {
    const [b] = computeBalances([bank], null, [{ accountId: null, income: 99 }, { accountId: "other", income: 5 }])
    expect(b.balance).toBe(10_000)
  })

  it("keeps the total the same when money moves between accounts", () => {
    const before = computeBalances([bank, cash], "bank", [])
    // Withdraw 1,000 cash: out of the bank, into cash
    const after = computeBalances([bank, cash], "bank", [
      { accountId: "bank", transfersOut: 1_000 },
      { accountId: "cash", transfersIn: 1_000 },
    ])
    expect(after.map(a => a.balance)).toEqual([9_000, 1_500])
    expect(totalBalance(after)).toBe(totalBalance(before))
  })

  it("paying a card from the bank lowers what is owed and the bank balance, not the total", () => {
    const after = computeBalances([bank, card], "bank", [
      { accountId: "bank", transfersOut: 2_000 },
      { accountId: "card", transfersIn: 2_000 },
    ])
    expect(after.map(a => a.balance)).toEqual([8_000, 0])
    expect(totalBalance(after)).toBe(8_000)
  })

  it("spending on a card adds to what is owed; totals subtract cards", () => {
    const [b, c] = computeBalances([bank, card], "bank", [{ accountId: "card", expense: 450 }])
    expect(signedToEntered("CREDIT_CARD", c.balance)).toBe(2_450)
    expect(totalBalance([b, c])).toBe(10_000 - 2_450)
  })

  it("adjustments change the balance by their signed amount", () => {
    const [b] = computeBalances([bank], "bank", [{ accountId: "bank", adjustments: -250.25 }])
    expect(b.balance).toBe(9_749.75)
  })
})

describe("transfers and adjustments are never income or spending", () => {
  const recorded: AccountFlows[] = [
    { accountId: null, income: 20_000, expense: 5_000 },
    { accountId: "cash", expense: 300 },
  ]
  const moves: AccountFlows[] = [
    { accountId: "bank", transfersOut: 3_000, adjustments: 125 },
    { accountId: "cash", transfersIn: 3_000 },
    { accountId: "card", transfersIn: 1_000, adjustments: -40 },
    { accountId: "bank", transfersOut: 1_000 },
  ]

  it("income and spending stay the same when transfers and adjustments are added", () => {
    expect(incomeAndExpense([...recorded, ...moves])).toEqual(incomeAndExpense(recorded))
    expect(incomeAndExpense(recorded)).toEqual({ income: 20_000, expense: 5_300, net: 14_700 })
  })

  it("but they do change account balances", () => {
    const without = computeBalances([bank, cash, card], "bank", recorded)
    const withMoves = computeBalances([bank, cash, card], "bank", [...recorded, ...moves])
    expect(withMoves.map(a => a.balance)).toEqual([
      10_000 + 20_000 - 5_000 - 3_000 + 125 - 1_000,
      500 - 300 + 3_000,
      -2_000 + 1_000 - 40,
    ])
    expect(withMoves.map(a => a.balance)).not.toEqual(without.map(a => a.balance))
    // Transfers cancel out across accounts; only the adjustments move the total
    expect(totalBalance(withMoves)).toBe(totalBalance(without) + 125 - 40)
  })
})

describe("totalBalance", () => {
  it("leaves archived accounts out", () => {
    expect(totalBalance([{ balance: 100 }, { balance: 50, archivedAt: new Date() }])).toBe(100)
  })
})

describe("credit card signs", () => {
  it("stores what is owed as a negative balance and shows it as positive", () => {
    expect(enteredToSigned("CREDIT_CARD", 1_500)).toBe(-1_500)
    expect(signedToEntered("CREDIT_CARD", -1_500)).toBe(1_500)
    expect(enteredToSigned("BANK", 1_500)).toBe(1_500)
    expect(signedToEntered("CASH", 0)).toBe(0)
    expect(Object.is(signedToEntered("CREDIT_CARD", 0), -0)).toBe(false)
  })
})

describe("reconcileAdjustment", () => {
  it("is the difference to what the bank shows, or null when it already matches", () => {
    expect(reconcileAdjustment(1_000, 1_250.5)).toBe(250.5)
    expect(reconcileAdjustment(1_000, 900)).toBe(-100)
    expect(reconcileAdjustment(0.1 + 0.2, 0.3)).toBeNull()
  })

  it("brings the balance to the bank's number once applied", () => {
    const [before] = computeBalances([bank], "bank", [{ accountId: null, income: 1_000, expense: 333.33 }])
    const diff = reconcileAdjustment(before.balance, 5_000)!
    const [after] = computeBalances([bank], "bank", [{ accountId: null, income: 1_000, expense: 333.33 }, { accountId: "bank", adjustments: diff }])
    expect(after.balance).toBe(5_000)
  })
})

describe("normalizeLast4", () => {
  it("keeps the last four digits", () => {
    expect(normalizeLast4("xxx-x-x1234-x")).toBe("1234")
    expect(normalizeLast4("123-4-56789-0")).toBe("7890")
    expect(normalizeLast4("12")).toBeNull()
    expect(normalizeLast4(null)).toBeNull()
  })
})

describe("accountsAreSetUp", () => {
  const untouched = { openingDate: null, openingBalance: 0 }
  it("is false for the lazily created default account alone, so the dashboard looks as before", () => {
    expect(accountsAreSetUp([untouched], false)).toBe(false)
  })
  it("is true once a balance was set, another account added or a reconcile done", () => {
    expect(accountsAreSetUp([{ openingDate: new Date(), openingBalance: 0 }], false)).toBe(true)
    expect(accountsAreSetUp([untouched, untouched], false)).toBe(true)
    expect(accountsAreSetUp([untouched], true)).toBe(true)
  })
})
