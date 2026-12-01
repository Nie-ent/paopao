// Sample alerts below are written for these tests from how Thai banks generally word their LINE
// and SMS notifications. Names and numbers are made up.
import { describe, expect, it } from "vitest"
import { alertCategory, alertNote, alertReference, isTransferText, looksLikeBankAlert, parseBankAlert } from "@/lib/bank-alerts"
import { findDateTime, gregorianYear } from "@/lib/bank-alerts/fields"
import { digitsMatchLast4, encodeReconcileAction, isSameMovement, matchAccount, parseReconcileAction } from "@/lib/bank-alerts/match"

// 1 Dec 2026, 17:00 Bangkok
const NOW = new Date("2026-12-01T10:00:00Z")
const bkk = (iso: string) => new Date(`${iso}+07:00`)

describe("parseBankAlert: bank formats", () => {
  it("K PLUS money in, card style", () => {
    const a = parseBankAlert(`K PLUS
เงินเข้า
บัญชี xxx-x-x1234-x
จำนวนเงิน 1,500.00 บาท
จาก นายสมชาย ใจดี
คงเหลือ 12,345.67 บาท
01/12/69 14:32`, NOW)
    expect(a).toMatchObject({ format: "kbank", bank: "KBANK", direction: "IN", amount: 1500, accountDigits: "xxx-x-x1234-x", balance: 12345.67, counterparty: "นายสมชาย ใจดี" })
    expect(a?.at).toEqual(bkk("2026-12-01T14:32"))
  })

  it("KBank SMS style, money in from a masked account", () => {
    const a = parseBankAlert("01/12/69 09:41 บชX123456X รับโอนจากX987654X 500.00 คงเหลือ 1,234.56 บ.", NOW)
    // No bank name in the text, so the generic format reads it
    expect(a).toMatchObject({ direction: "IN", amount: 500, accountDigits: "X123456X", balance: 1234.56, counterparty: null })
    expect(a?.at).toEqual(bkk("2026-12-01T09:41"))
  })

  it("KBank money out, with K PLUS named", () => {
    const a = parseBankAlert("KBank: 30/11/69 20:15 บชX123456X เงินออก 250.00 บ. ใช้ได้ 980.50 บ.", NOW)
    expect(a).toMatchObject({ bank: "KBANK", direction: "OUT", amount: 250, balance: 980.5, accountDigits: "X123456X" })
    expect(a?.at).toEqual(bkk("2026-11-30T20:15"))
  })

  it("SCB money in, no year", () => {
    const a = parseBankAlert("SCB: มีเงิน 2,000.00 บาท โอนเข้าบัญชี x123456 ของคุณ เมื่อ 01/12@10:35 ยอดเงินที่ใช้ได้ 5,432.10 บาท", NOW)
    expect(a).toMatchObject({ bank: "SCB", direction: "IN", amount: 2000, accountDigits: "x123456", balance: 5432.1, counterparty: null })
    expect(a?.at).toEqual(bkk("2026-12-01T10:35"))
  })

  it("SCB money out to someone", () => {
    const a = parseBankAlert(`SCB EASY
รายการถอน/โอนเงิน 350.00 บาท
จากบัญชี x123456
ไปยัง น.ส. มะลิ สวยงาม
วันที่ 30/11/2026 เวลา 18:05 น.
ยอดเงินที่ใช้ได้ 4,082.10 บาท`, NOW)
    expect(a).toMatchObject({ bank: "SCB", direction: "OUT", amount: 350, accountDigits: "x123456", balance: 4082.1, counterparty: "น.ส. มะลิ สวยงาม" })
    expect(a?.at).toEqual(bkk("2026-11-30T18:05"))
  })

  it("Krungthai Connext, labelled lines", () => {
    const a = parseBankAlert(`Krungthai Connext
รายการ: เงินโอนเข้า
บัญชี: XXX-X-XX123-4
จำนวนเงิน: +1,000.00 บาท
ยอดเงินคงเหลือ: 10,250.00 บาท
วันที่: 01-12-69 08:12`, NOW)
    expect(a).toMatchObject({ bank: "KTB", direction: "IN", amount: 1000, accountDigits: "XXX-X-XX123-4", balance: 10250 })
    expect(a?.at).toEqual(bkk("2026-12-01T08:12"))
  })

  it("Krungthai money out", () => {
    const a = parseBankAlert("กรุงไทย: เงินโอนออก -799.00 บาท บัญชี XXX-X-XX123-4 ยอดเงินคงเหลือ 9,451.00 บาท 01-12-69 12:00", NOW)
    expect(a).toMatchObject({ bank: "KTB", direction: "OUT", amount: 799, balance: 9451 })
  })

  it("Bangkok Bank in English", () => {
    const a = parseBankAlert("Bangkok Bank: Deposit THB 15,000.00 to A/C x1234 on 25/11/26 09:00 Avail Bal THB 48,200.00", NOW)
    expect(a).toMatchObject({ bank: "BBL", direction: "IN", amount: 15000, accountDigits: "x1234", balance: 48200 })
    expect(a?.at).toEqual(bkk("2026-11-25T09:00"))
  })

  it("Bangkok Bank in Thai", () => {
    const a = parseBankAlert("บัวหลวง: เงินออกจากบัญชี xxx-x-x5678-x จำนวน 1,200.00 บาท วันที่ 1 ธ.ค. 69 เวลา 11:20 น. ยอดคงเหลือ 3,800.00 บาท", NOW)
    expect(a).toMatchObject({ bank: "BBL", direction: "OUT", amount: 1200, accountDigits: "xxx-x-x5678-x", balance: 3800 })
    expect(a?.at).toEqual(bkk("2026-12-01T11:20"))
  })

  it("Krungsri money in", () => {
    const a = parseBankAlert("Krungsri: รับเงินโอน 1,000.00 บาท เข้าบัญชี XXX-X-X1234-X วันที่ 01/12/2026 14:30 น. ยอดเงินคงเหลือ 5,000.00 บาท", NOW)
    expect(a).toMatchObject({ bank: "BAY", direction: "IN", amount: 1000, accountDigits: "XXX-X-X1234-X", balance: 5000 })
    expect(a?.at).toEqual(bkk("2026-12-01T14:30"))
  })

  it("Krungsri card payment", () => {
    const a = parseBankAlert("กรุงศรี ชำระเงิน 89.00 บาท ที่ร้าน CAFE AMAZON จากบัญชี XXX-X-X1234-X 01/12/2569 07:45 คงเหลือ 4,911.00 บาท", NOW)
    expect(a).toMatchObject({ bank: "BAY", direction: "OUT", amount: 89, balance: 4911, counterparty: "CAFE AMAZON" })
  })

  it("ttb money in with a sender name", () => {
    const a = parseBankAlert("ttb: เงินเข้า 3,500.00 บาท บัญชี xx1234 จาก บจก. ตัวอย่าง 01/12/26 16:00 คงเหลือ 7,700.25 บาท", NOW)
    expect(a).toMatchObject({ bank: "TTB", direction: "IN", amount: 3500, accountDigits: "xx1234", balance: 7700.25, counterparty: "บจก. ตัวอย่าง" })
  })

  it("Thai digits and a bank reference", () => {
    const a = parseBankAlert("SCB: เงินออก ๑๒๐.๐๐ บาท จากบัญชี x๑๒๓๔๕๖ เลขที่รายการ 2026120112345678 ยอดเงินที่ใช้ได้ ๘๘๐.๐๐ บาท", NOW)
    expect(a).toMatchObject({ amount: 120, balance: 880, accountDigits: "x123456", reference: "2026120112345678" })
  })
})

describe("parseBankAlert: not alerts", () => {
  it.each([
    "กาแฟ 65",
    "เงินเดือน 30000",
    "ข้าวมันไก่ 50 ชาไทย 35",
    "สรุปเดือนนี้",
    "โอนให้แม่ 2000",
    "",
  ])("%s", text => expect(parseBankAlert(text, NOW)).toBeNull())

  it("a typed entry with a bank name but no amount", () => expect(parseBankAlert("SCB เงินเข้าแล้ว", NOW)).toBeNull())
  it("long pasted text", () => expect(parseBankAlert("เงินเข้า 100 บาท คงเหลือ 200 บาท ".repeat(40), NOW)).toBeNull())
})

describe("looksLikeBankAlert", () => {
  it("balance word or masked account with direction", () => {
    expect(looksLikeBankAlert("แจ้งรายการ ยอดคงเหลือ 1,000")).toBe(true)
    expect(looksLikeBankAlert("โอนเงิน บัญชี xxx-x-x1234-x")).toBe(true)
  })
  it("ordinary entries", () => {
    expect(looksLikeBankAlert("กาแฟ 65")).toBe(false)
    expect(looksLikeBankAlert("ค่าไฟ 1200 ค่าน้ำ 150")).toBe(false)
  })
})

describe("dates", () => {
  it("years", () => {
    expect(gregorianYear("2569")).toBe(2026)
    expect(gregorianYear("69")).toBe(2026)
    expect(gregorianYear("26")).toBe(2026)
    expect(gregorianYear("2026")).toBe(2026)
  })
  it("no year: the latest date not in the future", () => {
    expect(findDateTime("31/12@23:00", NOW)?.value).toEqual(bkk("2025-12-31T23:00"))
  })
  it("a time alone is today, or yesterday when still ahead", () => {
    expect(findDateTime("เวลา 09:15 น.", NOW)?.value).toEqual(bkk("2026-12-01T09:15"))
    expect(findDateTime("เวลา 23:15 น.", NOW)?.value).toEqual(bkk("2026-11-30T23:15"))
  })
  it("implausible dates are ignored", () => {
    expect(findDateTime("01/01/2020 10:00", NOW)).toBeNull()
    expect(findDateTime("45/13/69 10:00", NOW)).toBeNull()
  })
})

describe("note, category and reference", () => {
  it("notes and categories", () => {
    expect(alertNote({ direction: "IN", counterparty: "สมชาย" }, true)).toBe("รับเงินจาก สมชาย")
    expect(alertNote({ direction: "OUT", counterparty: null }, true)).toBe("โอนออก (แจ้งเตือนธนาคาร)")
    expect(alertCategory({ direction: "OUT" }, false)).toBe("Other Expense")
    expect(alertCategory({ direction: "IN" }, false)).toBe("Transfer In")
    expect(isTransferText("รายการถอน/โอนเงิน")).toBe(true)
    expect(isTransferText("ชำระเงิน ที่ร้าน")).toBe(false)
  })
  it("the same alert gives the same key, whitespace aside", () => {
    const a = alertReference("เงินเข้า 100 บาท\nคงเหลือ 200")
    expect(a).toMatch(/^ALERT-[0-9A-F]{24}$/)
    expect(alertReference("เงินเข้า 100 บาท คงเหลือ 200 ")).toBe(a)
    expect(alertReference("เงินเข้า 100 บาท")).not.toBe(a)
  })
})

describe("account matching", () => {
  it("printed digits against last 4", () => {
    expect(digitsMatchLast4("xxx-x-x1234-x", "1234")).toBe(true) // visible run equals what the user saved
    expect(digitsMatchLast4("XXX-X-XX123-4", "1234")).toBe(true)
    expect(digitsMatchLast4("x123456", "3456")).toBe(true)
    expect(digitsMatchLast4("X45678X", "6789")).toBe(true) // last digit hidden, 3 of 4 shown
    expect(digitsMatchLast4("x1234", "1235")).toBe(false)
    expect(digitsMatchLast4("xxxx", "1234")).toBe(false)
    expect(digitsMatchLast4("x1234", null)).toBe(false)
  })
  it("picks one account or none", () => {
    const accounts = [
      { id: "acc-kbank-1", bankCode: "KBANK", last4: "1234" },
      { id: "acc-scb-01", bankCode: "SCB", last4: "1234" },
      { id: "acc-cash-1", bankCode: null, last4: null },
    ]
    expect(matchAccount(accounts, { bank: "SCB", digits: "x1234" })).toBe("acc-scb-01")
    expect(matchAccount(accounts, { bank: null, digits: "x1234" })).toBeNull() // two fit
    expect(matchAccount(accounts, { bank: "KTB", digits: "x1234" })).toBeNull() // banks disagree
    expect(matchAccount(accounts, { bank: "KBANK", digits: null })).toBeNull()
    expect(matchAccount([accounts[0]], { bank: null, digits: "xxx-x-x1234-x" })).toBe("acc-kbank-1")
  })
})

describe("duplicates", () => {
  const alert = { type: "EXPENSE" as const, amount: 65, at: bkk("2026-12-01T12:00") }
  it("same amount and direction within the window", () => {
    expect(isSameMovement({ type: "EXPENSE", amount: 65, date: bkk("2026-12-01T12:06"), createdAt: bkk("2026-12-01T12:06") }, alert)).toBe(true)
    expect(isSameMovement({ type: "EXPENSE", amount: 65, date: bkk("2026-12-01T11:00"), createdAt: bkk("2026-12-01T12:03") }, alert)).toBe(true)
  })
  it("different amount, direction or time", () => {
    expect(isSameMovement({ type: "EXPENSE", amount: 64, date: alert.at, createdAt: alert.at }, alert)).toBe(false)
    expect(isSameMovement({ type: "INCOME", amount: 65, date: alert.at, createdAt: alert.at }, alert)).toBe(false)
    expect(isSameMovement({ type: "EXPENSE", amount: 65, date: bkk("2026-12-01T12:30"), createdAt: bkk("2026-12-01T12:30") }, alert)).toBe(false)
  })
})

describe("reconcile postback", () => {
  it("round trip", () => {
    const action = { accountId: "6f1c2a9e-1111-4222-8333-944455556666", balance: -1234.5, at: new Date("2026-12-01T07:32:00Z") }
    const data = encodeReconcileAction(action)
    expect(data.length).toBeLessThanOrEqual(300)
    expect(parseReconcileAction(data)).toEqual(action)
  })
  it("rejects junk", () => {
    expect(parseReconcileAction("reconcile|bad id|1|1764574320")).toBeNull()
    expect(parseReconcileAction("reconcile|6f1c2a9e-1111|1e9|1764574320")).toBeNull()
    expect(parseReconcileAction("reconcile|6f1c2a9e-1111|10|abc")).toBeNull()
    expect(parseReconcileAction("saved|undo|x")).toBeNull()
  })
})
