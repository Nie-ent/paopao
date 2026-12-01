/**
 * Entries read from LINE messages. By default the bot saves "กาแฟ 65" (or a slip) right away and
 * the reply lets the user fix or undo it (see "save first, undo later" below). When the user turns
 * on confirm-before-save, or something needs a look (decideEntryFlow), it keeps a draft instead and
 * shows a card: confirm, change the amount, change the category or cancel; only "confirm" writes
 * transactions. Pure helpers; the database side lives in line.service.
 */
import { EXPENSE_CATEGORIES, INCOME_CATEGORIES } from "@/lib/categories"
import { isValidAmount } from "@/lib/money"

export type DraftItem = {
  type: "INCOME" | "EXPENSE"
  amount: number
  category: string
  note: string | null
  reference?: string | null
  slipHash?: string | null
  /** The account it goes to (a slip or bank alert matched to one); null/absent = the default account */
  accountId?: string | null
  /** When it happened (ISO), for bank alerts; absent = when it is saved */
  date?: string | null
  /** The balance the bank alert showed after it, offered as a one-tap "ปรับยอด" once saved */
  balance?: number | null
}

/** A draft not confirmed within this time is dropped */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000
/** Items that get their own edit buttons on the card (more would make it too long) */
export const EDITABLE_ITEMS = 5

export type EntryAction =
  | { action: "save"; draftId: string }
  | { action: "cancel"; draftId: string }
  | { action: "amount"; draftId: string; index: number }
  | { action: "pickCategory"; draftId: string; index: number }
  | { action: "setCategory"; draftId: string; index: number; category: string }
  | { action: "flipType"; draftId: string; index: number }

// Postback data is limited to 300 characters; a draft id (36) plus a category name fits easily
export function encodeEntryAction(a: EntryAction): string {
  switch (a.action) {
    case "save": case "cancel": return `entry|${a.action}|${a.draftId}`
    case "amount": case "pickCategory": case "flipType": return `entry|${a.action}|${a.draftId}|${a.index}`
    case "setCategory": return `entry|setCategory|${a.draftId}|${a.index}|${a.category}`
  }
}

export function parseEntryAction(data: string): EntryAction | null {
  const [tag, action, draftId, rawIndex, ...rest] = data.split("|")
  if (tag !== "entry" || !draftId || !/^[\w-]{8,64}$/.test(draftId)) return null
  if ((action === "save" || action === "cancel") && rawIndex === undefined) return { action, draftId }
  const index = Number(rawIndex)
  if (!Number.isInteger(index) || index < 0 || index > 50) return null
  if ((action === "amount" || action === "pickCategory" || action === "flipType") && rest.length === 0) return { action, draftId, index }
  if (action === "setCategory" && rest.length > 0) {
    const category = rest.join("|").trim()
    return category ? { action, draftId, index, category } : null
  }
  return null
}

// Most-used first, so the common fixes fit in LINE's 13 quick-reply buttons
const EXPENSE_ORDER = ["Food", "Groceries", "Transport", "Shopping", "Utilities", "Housing", "Debt Payment", "Saving",
  "Investment", "Health & Medical", "Entertainment", "Family & Pets", "Personal Care", "Education", "Gift & Donation", "Transfer Out"]

/**
 * Categories offered when changing an item's category (a LINE quick reply holds 13 buttons):
 * the user's own categories of any type first, then built-in ones of the item's type.
 */
export function categoryChoices(type: DraftItem["type"], userCategories: string[], current: string, max = 13): string[] {
  const fallback = type === "INCOME" ? "Other Income" : "Other Expense"
  const builtIn = type === "INCOME" ? INCOME_CATEGORIES.filter(c => c !== fallback) : EXPENSE_ORDER.filter(c => EXPENSE_CATEGORIES.includes(c))
  const all = [...userCategories.filter(c => !EXPENSE_CATEGORIES.includes(c) && !INCOME_CATEGORIES.includes(c)), ...builtIn]
  // "Other" always stays as the last button
  return [...[...new Set(all)].filter(c => c !== current && c !== fallback).slice(0, max - 1), ...(current === fallback ? [] : [fallback])]
}

/** Which way money goes for a category: built-in categories decide, the user's own keep the item's type */
export function typeForCategory(category: string, fallback: DraftItem["type"]): DraftItem["type"] {
  if (INCOME_CATEGORIES.includes(category)) return "INCOME"
  if (EXPENSE_CATEGORIES.includes(category)) return "EXPENSE"
  return fallback
}

/** Applies an edit to a copy of the items; null when the index is out of range */
export function editItem(items: DraftItem[], index: number, patch: Partial<DraftItem>): DraftItem[] | null {
  if (!items[index]) return null
  return items.map((it, i) => (i === index ? { ...it, ...patch } : it))
}

/** Reads the stored JSON back, dropping anything malformed */
export function parseDraftItems(json: unknown): DraftItem[] {
  if (!Array.isArray(json)) return []
  return json.filter((x): x is DraftItem =>
    !!x && typeof x === "object" && (x.type === "INCOME" || x.type === "EXPENSE") &&
    isValidAmount(x.amount) && typeof x.category === "string")
}

/** A slip read this recently can take the next text without an amount as its note ("ค่าบะหมี่") */
export const CAPTION_WINDOW_MS = 3 * 60 * 1000
const MAX_NOTE = 120

/**
 * Text that describes something rather than records it: no digits and short. Sent right after a
 * slip it says what the transfer was for. Expects text already passed through normalizeAmountText.
 */
export function isCaptionText(text: string): boolean {
  const t = text.trim()
  return t.length > 0 && t.length <= 60 && !/\d/.test(t)
}

/** Index of the item a caption describes: the latest slip in the draft, or -1 */
export function captionTarget(items: DraftItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].slipHash || items[i].reference) return i
  return -1
}

/**
 * Puts the caption on the latest slip as its note, keeping what the slip said after it, and uses
 * the caption's category when it names one of the same direction ("ค่าบะหมี่" → Food).
 * Null when the draft has no slip.
 */
export function applyCaption(items: DraftItem[], caption: string, category: { type: DraftItem["type"]; category: string } | null): DraftItem[] | null {
  const index = captionTarget(items)
  if (index < 0) return null
  const item = items[index]
  const text = caption.trim()
  const note = (item.note && !item.note.includes(text) ? `${text} · ${item.note}` : item.note?.includes(text) ? item.note : text).slice(0, MAX_NOTE)
  return editItem(items, index, { note, ...(category && category.type === item.type ? { category: category.category } : {}) })
}

// ---------- save first, undo later ----------
//
// With User.confirmBeforeSave off (the default), an entry is saved as soon as it is read and the
// "บันทึกแล้ว" card carries buttons that act on the saved transactions: change the amount, the
// category or income ↔ expense, or undo (delete exactly those transactions).

/** What the reply to an entry does: save straight away, or keep a draft and ask first */
export type EntryFlow = "save" | "confirm"

export type EntrySignals = {
  /** The user chose to confirm every entry (settings, "ยืนยันก่อนบันทึก (แบบเดิม)") */
  confirmBeforeSave: boolean
  /** Items read from this message */
  itemCount: number
  /** Slips in this message that look already recorded (same reference or image) */
  duplicates: number
  /** A slip at a Pro price whose receiver didn't match */
  receiverMismatch: boolean
  /** The AI said it wasn't sure of what it read */
  uncertain: boolean
}

/**
 * Save straight away unless something needs a look first: the user wants to confirm every entry,
 * a slip may be a duplicate, a Pro-price slip went to someone else, the AI wasn't sure, or the
 * message held more items than the saved card can give buttons to.
 */
export function decideEntryFlow(s: EntrySignals): EntryFlow {
  if (s.confirmBeforeSave) return "confirm"
  if (s.duplicates > 0 || s.receiverMismatch || s.uncertain) return "confirm"
  if (s.itemCount > EDITABLE_ITEMS) return "confirm"
  return "save"
}

/** Saved entries can be undone from the card for this long; after that they are edited on the web */
export const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000
/** "แก้ยอด" on a saved entry waits this long for the number */
export const AMOUNT_EDIT_TTL_MS = 60 * 60 * 1000

export function canUndo(createdAt: Date, now = new Date()): boolean {
  return now.getTime() - createdAt.getTime() <= UNDO_WINDOW_MS
}

/**
 * Buttons on the "saved" card. Each carries the ids of every transaction on the card (so the card
 * can be shown again after an edit) and, for per-item edits, which one.
 */
export type SavedAction =
  | { action: "undo"; ids: string[] }
  | { action: "amount"; ids: string[]; index: number }
  | { action: "pickCategory"; ids: string[]; index: number }
  | { action: "setCategory"; ids: string[]; index: number; category: string }
  | { action: "flipType"; ids: string[]; index: number }
  /** "เปลี่ยนบัญชี": list the user's accounts, then move every transaction on the card to the one picked */
  | { action: "pickAccount"; ids: string[] }
  | { action: "setAccount"; ids: string[]; accountId: string }

const ID_RE = /^[\w-]{8,64}$/

// Postback data is limited to 300 characters: 5 ids (36 each) + a 60-character category (or an account id) fit
export function encodeSavedAction(a: SavedAction): string {
  const ids = a.ids.join(",")
  switch (a.action) {
    case "undo": case "pickAccount": return `saved|${a.action}|${ids}`
    case "setAccount": return `saved|setAccount|${ids}|${a.accountId}`
    case "amount": case "pickCategory": case "flipType": return `saved|${a.action}|${ids}|${a.index}`
    case "setCategory": return `saved|setCategory|${ids}|${a.index}|${a.category}`
  }
}

export function parseSavedAction(data: string): SavedAction | null {
  const [tag, action, rawIds, rawIndex, ...rest] = data.split("|")
  if (tag !== "saved" || !rawIds) return null
  const ids = rawIds.split(",")
  if (ids.length > EDITABLE_ITEMS || !ids.every(id => ID_RE.test(id)) || new Set(ids).size !== ids.length) return null
  if ((action === "undo" || action === "pickAccount") && rawIndex === undefined) return { action, ids }
  if (action === "setAccount") return rest.length === 0 && rawIndex && ID_RE.test(rawIndex) ? { action, ids, accountId: rawIndex } : null
  const index = Number(rawIndex)
  if (rawIndex === undefined || !Number.isInteger(index) || index < 0 || index >= ids.length) return null
  if ((action === "amount" || action === "pickCategory" || action === "flipType") && rest.length === 0) return { action, ids, index }
  if (action === "setCategory" && rest.length > 0) {
    const category = rest.join("|").trim()
    return category ? { action, ids, index, category } : null
  }
  return null
}
