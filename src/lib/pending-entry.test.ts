import { describe, expect, it } from "vitest"
import { applyCaption, canUndo, captionTarget, categoryChoices, decideEntryFlow, editItem, encodeEntryAction, encodeSavedAction, isCaptionText, parseDraftItems, parseEntryAction, parseSavedAction, typeForCategory, UNDO_WINDOW_MS, type DraftItem, type EntryAction, type EntrySignals, type SavedAction } from "./pending-entry"

const id = "3bfdc40d-2881-47b7-a31e-85e9897df35a"

describe("entry postbacks", () => {
  it("round-trips every action within LINE's 300-character limit", () => {
    const actions: EntryAction[] = [
      { action: "save", draftId: id }, { action: "cancel", draftId: id },
      { action: "amount", draftId: id, index: 2 }, { action: "pickCategory", draftId: id, index: 0 },
      { action: "flipType", draftId: id, index: 1 },
      { action: "setCategory", draftId: id, index: 0, category: "Debt Payment" },
      { action: "setCategory", draftId: id, index: 3, category: "หนี้บัตร | ร้าน A" },
    ]
    for (const a of actions) {
      const data = encodeEntryAction(a)
      expect(data.length).toBeLessThanOrEqual(300)
      expect(parseEntryAction(data)).toEqual(a)
    }
  })
  it("rejects other postbacks and malformed data", () => {
    for (const d of ["summary|DAY", "entry|save", "entry|save|x", `entry|amount|${id}`, `entry|amount|${id}|-1`, `entry|setCategory|${id}|0|`, `entry|delete|${id}`, `entry|save|${id}|0`]) {
      expect(parseEntryAction(d), d).toBeNull()
    }
  })
})

describe("draft helpers", () => {
  it("offers the user's own categories first, without the current one, max 13, Other last", () => {
    const c = categoryChoices("EXPENSE", ["หนี้บัตร", "Food"], "Food")
    expect(c[0]).toBe("หนี้บัตร")
    expect(c).not.toContain("Food")
    expect(c).toContain("Debt Payment")
    expect(c.length).toBeLessThanOrEqual(13)
    expect(c.at(-1)).toBe("Other Expense")
    expect(categoryChoices("INCOME", [], "Salary")).not.toContain("Food")
  })
  it("a built-in category decides income vs expense", () => {
    expect(typeForCategory("Salary", "EXPENSE")).toBe("INCOME")
    expect(typeForCategory("Debt Payment", "INCOME")).toBe("EXPENSE")
    expect(typeForCategory("ของฉัน", "INCOME")).toBe("INCOME")
  })
  it("edits one item and validates stored JSON", () => {
    const items = [{ type: "EXPENSE" as const, amount: 65, category: "Food", note: "กาแฟ" }]
    expect(editItem(items, 0, { amount: 80 })![0].amount).toBe(80)
    expect(items[0].amount).toBe(65)
    expect(editItem(items, 1, { amount: 80 })).toBeNull()
    expect(parseDraftItems([...items, { type: "X", amount: 1, category: "a" }, { type: "INCOME", amount: 0, category: "a" }, null])).toEqual(items)
    expect(parseDraftItems("nope")).toEqual([])
  })
})

describe("slip captions", () => {
  const slip: DraftItem = { type: "EXPENSE", amount: 120, category: "Transfer Out", note: "โอนเงินให้ น.ส. ก", reference: "016313224002ATF04414", slipHash: "h1" }
  const typed: DraftItem = { type: "EXPENSE", amount: 65, category: "Food", note: "กาแฟ" }

  it("treats short text without numbers as a caption", () => {
    expect(isCaptionText("ค่าบะหมี่")).toBe(true)
    expect(isCaptionText("ข้าว 60")).toBe(false)
    expect(isCaptionText("  ")).toBe(false)
    expect(isCaptionText("ก".repeat(61))).toBe(false)
  })

  it("notes the latest slip and takes the caption's category", () => {
    const out = applyCaption([slip, typed], "ค่าบะหมี่", { type: "EXPENSE", category: "Food" })!
    expect(out[0]).toMatchObject({ note: "ค่าบะหมี่ · โอนเงินให้ น.ส. ก", category: "Food", amount: 120 })
    expect(out[1]).toEqual(typed)
  })

  it("keeps the category when the caption names none or the other direction", () => {
    expect(applyCaption([slip], "ของฝาก", null)![0].category).toBe("Transfer Out")
    expect(applyCaption([slip], "เงินเดือน", { type: "INCOME", category: "Salary" })![0].category).toBe("Transfer Out")
    expect(applyCaption([{ ...slip, note: null }], "ค่าบะหมี่", null)![0].note).toBe("ค่าบะหมี่")
  })

  it("has nothing to caption without a slip", () => {
    expect(captionTarget([typed])).toBe(-1)
    expect(applyCaption([typed], "ค่าบะหมี่", null)).toBeNull()
  })
})

describe("save or confirm", () => {
  const plain: EntrySignals = { confirmBeforeSave: false, itemCount: 1, duplicates: 0, receiverMismatch: false, uncertain: false }

  it("saves a plain entry straight away by default, up to 5 items", () => {
    expect(decideEntryFlow(plain)).toBe("save")
    expect(decideEntryFlow({ ...plain, itemCount: 5 })).toBe("save")
  })
  it("asks first when the user turned confirm-before-save on", () => {
    expect(decideEntryFlow({ ...plain, confirmBeforeSave: true })).toBe("confirm")
  })
  it("asks first when something needs a look", () => {
    expect(decideEntryFlow({ ...plain, duplicates: 1 })).toBe("confirm")
    expect(decideEntryFlow({ ...plain, receiverMismatch: true })).toBe("confirm")
    expect(decideEntryFlow({ ...plain, uncertain: true })).toBe("confirm")
    expect(decideEntryFlow({ ...plain, itemCount: 6 })).toBe("confirm")
  })
  it("undo works for 24 hours", () => {
    const now = new Date("2026-12-01T12:00:00Z")
    expect(canUndo(new Date(now.getTime() - UNDO_WINDOW_MS), now)).toBe(true)
    expect(canUndo(new Date(now.getTime() - UNDO_WINDOW_MS - 1), now)).toBe(false)
  })
})

describe("saved-entry postbacks", () => {
  const ids = ["3bfdc40d-2881-47b7-a31e-85e9897df35a", "9c1e6a52-0d1f-4b0e-8d43-0f1c2a7b5e11", "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", "b1c2d3e4-f5a6-4b7c-9d8e-0f1a2b3c4d5e", "c2d3e4f5-a6b7-4c8d-8e9f-1a2b3c4d5e6f"]

  it("round-trips every action within LINE's 300-character limit, even 5 ids and a long category", () => {
    const actions: SavedAction[] = [
      { action: "undo", ids }, { action: "undo", ids: [id] },
      { action: "amount", ids, index: 4 }, { action: "pickCategory", ids: [id], index: 0 },
      { action: "flipType", ids, index: 2 },
      { action: "setCategory", ids, index: 1, category: "Debt Payment" },
      { action: "setCategory", ids, index: 4, category: "ค".repeat(60) },
      { action: "setCategory", ids: [id], index: 0, category: "หนี้บัตร | ร้าน A" },
      { action: "pickAccount", ids }, { action: "pickAccount", ids: [id] },
      { action: "setAccount", ids, accountId: "e4f5a6b7-c8d9-4e0f-8a1b-3c4d5e6f7a8b" },
    ]
    for (const a of actions) {
      const data = encodeSavedAction(a)
      expect(data.length).toBeLessThanOrEqual(300)
      expect(parseSavedAction(data)).toEqual(a)
    }
  })
  it("rejects other postbacks and malformed data", () => {
    const six = [...ids, "d3e4f5a6-b7c8-4d9e-8f0a-2b3c4d5e6f7a"].join(",")
    for (const d of [
      `entry|save|${id}`, "saved|undo", "saved|undo|x", `saved|undo|${id}|0`, `saved|undo|${six}`, `saved|undo|${id},${id}`,
      `saved|amount|${id}`, `saved|amount|${id}|1`, `saved|amount|${id}|-1`, `saved|setCategory|${id}|0|`, `saved|delete|${id}`,
      `saved|undo|${id};drop`,
      `saved|pickAccount|${id}|0`, `saved|setAccount|${id}`, `saved|setAccount|${id}|bad id`, `saved|setAccount|${id}|${id}|x`,
    ]) {
      expect(parseSavedAction(d), d).toBeNull()
    }
  })
  it("draft and saved postbacks never parse as each other (cards already sent keep working)", () => {
    expect(parseEntryAction(encodeSavedAction({ action: "undo", ids: [id] }))).toBeNull()
    expect(parseSavedAction(encodeEntryAction({ action: "save", draftId: id }))).toBeNull()
    expect(parseEntryAction(`entry|amount|${id}|2`)).toEqual({ action: "amount", draftId: id, index: 2 })
  })
})
