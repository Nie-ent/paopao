import { describe, expect, it } from "vitest"
import { cardDueReminder } from "./card-reminder"

const bkk = (s: string) => new Date(`${s}+07:00`)

describe("cardDueReminder", () => {
  it("lists each card with the amount and when it is due", () => {
    const msg = cardDueReminder([
      { name: "KTC", due: 4000, dueDate: bkk("2026-12-15T00:00:00"), daysLeft: 0 },
      { name: "UOB", due: 1250.5, dueDate: bkk("2026-12-18T00:00:00"), daysLeft: 3 },
    ], "https://example.com/accounts")
    expect(msg.type).toBe("flex")
    expect(msg.altText).toContain("KTC ฿4,000 ครบกำหนดวันนี้")
    expect(msg.altText).toContain("UOB ฿1,250.50")
    expect(msg.altText).toContain("อีก 3 วัน")
    const json = JSON.stringify(msg.contents)
    expect(json).toContain("วันนี้ครบกำหนดจ่ายบัตร")
    expect(json).toContain("https://example.com/accounts")
  })
  it("says 'coming up' when nothing is due today", () => {
    const msg = cardDueReminder([{ name: "KTC", due: 10, dueDate: bkk("2026-12-18T00:00:00"), daysLeft: 3 }], "/accounts")
    expect(JSON.stringify(msg.contents)).toContain("ใกล้ครบกำหนดจ่ายบัตร")
  })
})
