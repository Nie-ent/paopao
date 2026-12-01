import { describe, expect, it } from "vitest"
import { armedCard, billCard, billSummaryCard, CAMERA_ROLL_URL, CAMERA_URL, claimCard, debtsCard, remindMessage, type DebtRow } from "./group-cards"
import { encodeGroupAction } from "./group-split"

const BILL_A = "https://liff.line.me/x/split/a"
const BILL_B = "https://liff.line.me/x/split/b"
const row = (over: Partial<DebtRow> = {}): DebtRow => ({
  debtId: "123e4567-e89b-12d3-a456-426614174000", debtorName: "เอ", creditorName: "บี", amount: 120, billTitle: "ส้มตำ", claimed: false, url: BILL_A, ...over,
})
const json = (x: unknown) => JSON.stringify(x)

describe("group cards", () => {
  it("mentions each debtor once, with everything they owe", () => {
    const msg = remindMessage([
      { debtorId: "Ua", creditorName: "บี", amount: 120, url: BILL_A },
      { debtorId: "Ua", creditorName: "ซี", amount: 30, url: BILL_A },
      { debtorId: "Ud", creditorName: "บี", amount: 80, url: BILL_A },
    ])
    expect(msg.type).toBe("textV2")
    if (msg.type !== "textV2") return
    expect(Object.keys(msg.substitution!)).toEqual(["u0", "u1"])
    expect(msg.text).toContain("{u0} ค้าง ฿120 ให้ บี, ฿30 ให้ ซี")
  })

  it("links the bill page once in a reminder for one bill", () => {
    const msg = remindMessage([{ debtorId: "Ua", creditorName: "บี", amount: 120, url: BILL_A }, { debtorId: "Ud", creditorName: "บี", amount: 80, url: BILL_A }])
    expect(msg.text.split(BILL_A)).toHaveLength(2)
    expect(msg.text).toContain("จ่าย / แนบสลิป")
  })

  it("gives each debtor their own bill link when the reminder spans bills", () => {
    const msg = remindMessage([
      { debtorId: "Ua", creditorName: "บี", amount: 120, url: BILL_A },
      { debtorId: "Ud", creditorName: "บี", amount: 80, url: BILL_B },
    ])
    expect(msg.text).toContain(`{u0} ค้าง ฿120 ให้ บี\n${BILL_A}`)
    expect(msg.text).toContain(`{u1} ค้าง ฿80 ให้ บี\n${BILL_B}`)
  })

  it("says there is nothing owed instead of an empty card", () => {
    expect(debtsCard([], { url: BILL_A })).toEqual({ type: "text", text: "ไม่มียอดค้างในกลุ่มนี้แล้ว 🎉" })
  })

  it("debts card opens the bill page to pay instead of an in-chat \"paid\" button", () => {
    const card = debtsCard([row(), row({ debtorName: "ดี", amount: 80 })], { url: BILL_A })
    const s = json(card)
    expect(s).not.toContain(encodeGroupAction({ kind: "paid", debtId: row().debtId }))
    expect(s).toContain(`"label":"จ่าย / แนบสลิป","uri":"${BILL_A}"`)
    expect(s).toContain(encodeGroupAction({ kind: "remind" }))
    // One bill: no per-row links
    expect(s).not.toContain("ดูบิล")
  })

  it("debts card links each row to its own bill when there are several", () => {
    const s = json(debtsCard([row(), row({ url: BILL_B })], { url: BILL_B }))
    expect(s).toContain(`"uri":"${BILL_A}"`)
    expect(s.split("ดูบิล").length - 1).toBeGreaterThanOrEqual(2)
  })

  it("claim card keeps the payee's one-tap answers and links the bill", () => {
    const id = row().debtId
    const plain = json(claimCard({ debtId: id, debtorName: "เอ", creditorName: "บี", amount: 120, url: BILL_A }))
    expect(plain).toContain(encodeGroupAction({ kind: "confirm", debtId: id }))
    expect(plain).toContain(encodeGroupAction({ kind: "reject", debtId: id }))
    expect(plain).toContain(`"label":"ดูบิล","uri":"${BILL_A}"`)
    expect(json(claimCard({ debtId: id, debtorName: "เอ", creditorName: "บี", amount: 120, url: BILL_A, hasSlip: true }))).toContain(`"label":"ดูสลิป"`)
  })

  it("bill summary shows each person's amount and one pay button", () => {
    const card = billSummaryCard({
      title: "ส้มตำ", total: 600, payerName: "บี", url: BILL_A,
      rows: [{ debtorName: "เอ", amount: 250, status: "OPEN" }, { debtorName: "ดี", amount: 150, status: "PAID" }],
    })
    const s = json(card.contents)
    expect(s).toContain("฿250")
    expect(s).toContain("฿150")
    expect(s).toContain("จ่ายแล้ว ✓")
    expect(s.match(/"type":"button"/g)).toHaveLength(1)
    expect(s).toContain(`"label":"จ่าย / แนบสลิป","uri":"${BILL_A}"`)
    expect(card.altText.length).toBeLessThanOrEqual(400)
  })

  it("bill summary with nothing left to pay just links the bill", () => {
    const s = json(billSummaryCard({ title: "ส้มตำ", total: 600, payerName: "บี", url: BILL_A, rows: [] }))
    expect(s).toContain("ไม่มีใครต้องโอนคืน")
    expect(s).toContain(`"label":"ดูบิล"`)
  })

  it("keeps alt text within LINE's limit", () => {
    const card = billCard({ title: "ร้าน".repeat(200), total: 1240, itemCount: 8, payerName: "เอ", url: "https://liff.line.me/x/split/1" })
    expect(card.altText.length).toBeLessThanOrEqual(400)
  })

  it("offers the camera and the album both as buttons and as quick replies", () => {
    const card = armedCard()
    const json = JSON.stringify(card.contents)
    expect(json).toContain(CAMERA_URL)
    expect(json).toContain(CAMERA_ROLL_URL)
    expect(card.quickReply?.items?.map(i => i.action?.type)).toEqual(["camera", "cameraRoll"])
  })
})
