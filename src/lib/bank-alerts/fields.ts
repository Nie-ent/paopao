/**
 * Field readers shared by every bank alert format (src/lib/bank-alerts/formats.ts). Each takes the
 * normalized alert text and returns one field plus the span it used, so later readers can skip it
 * (the balance must never be read as the amount, nor an account number as a date). Pure.
 */
import { roundMoney } from "@/lib/money"
import { BKK_OFFSET_MS, bangkokParts } from "@/lib/dates"

export type Direction = "IN" | "OUT"
export type Span = [number, number]
type Found<T> = { value: T; span: Span }

const THAI_DIGITS = "๐๑๒๓๔๕๖๗๘๙"

/** Thai and full-width digits to ASCII, non-breaking and odd spaces to plain ones, CRLF to LF */
export function normalizeAlertText(raw: string) {
  return raw
    .replace(/[๐-๙]/g, d => String(THAI_DIGITS.indexOf(d)))
    .replace(/[０-９]/g, d => String(d.charCodeAt(0) - 0xff10))
    .replace(/，/g, ",").replace(/：/g, ":")
    .replace(/[  -​　]/g, " ")
    .replace(/\r\n?/g, "\n")
    .trim()
}

/** Replaces the spans with spaces (same length, so other spans stay valid) */
export function blank(text: string, spans: Span[]) {
  let out = text
  for (const [a, b] of spans) out = out.slice(0, a) + " ".repeat(b - a) + out.slice(b)
  return out
}

const MONEY = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`
const toMoney = (s: string) => roundMoney(Number(s.replace(/,/g, "")))

// ---------- direction ----------

// Earliest match wins: the headline ("เงินเข้า", "รับโอน") comes before details like "จากบัญชี"
const IN_WORDS = ["เงินเข้า", "รับโอน", "โอนเงินเข้า", "รับเงิน", "รับชำระ", "โอนเข้า", "เข้าบัญชี", "ฝากเงิน", "ฝาก", "คืนเงิน", "ดอกเบี้ย",
  "deposit", "received", "receive", "transfer in", "incoming", "credited", "money in"]
const OUT_WORDS = ["เงินออก", "โอนออก", "โอนเงินไป", "โอนไป", "โอนเงิน", "ถอนเงิน", "ถอน", "จ่ายเงิน", "จ่าย", "ชำระเงิน", "ชำระ", "หักบัญชี",
  "ตัดบัญชี", "จากบัญชี", "ซื้อ", "ใช้จ่าย", "withdraw", "payment", "paid", "purchase", "transfer to", "transferred to",
  "debited", "spent", "money out"]

export function findDirection(text: string, extra: { in?: string[]; out?: string[] } = {}): Direction | null {
  const lower = text.toLowerCase()
  let best: { at: number; dir: Direction } | null = null
  const scan = (words: string[], dir: Direction) => {
    for (const w of words) {
      const at = lower.indexOf(w.toLowerCase())
      // A tie (one word inside another at the same place) goes to the longer, earlier-listed IN word
      if (at >= 0 && (!best || at < best.at)) best = { at, dir }
    }
  }
  scan([...(extra.in ?? []), ...IN_WORDS], "IN")
  scan([...(extra.out ?? []), ...OUT_WORDS], "OUT")
  if (best) return (best as { dir: Direction }).dir
  // No words: a signed amount ("+1,000.00", "-250.00 บาท") still says which way
  const signed = text.match(new RegExp(String.raw`(?:^|\s)([+-])\s?(?:THB|฿)?\s?${MONEY}\s*(?:บาท|THB|฿|บ(?![ก-ฮ]))`, "i"))
  return signed ? (signed[1] === "+" ? "IN" : "OUT") : null
}

// ---------- account digits ----------

const ACCOUNT_LABEL = String.raw`(?:เลขที่บัญชี|หมายเลขบัญชี|บัญชี|บช\.?|a\/c|acct?\.?|account(?:\s*no\.?)?)`
const ACCOUNT_BODY = String.raw`([xX*•\d](?:[xX*•\d-]{1,22})[xX*•\d])`
const MASKED = String.raw`(?<![A-Za-z\d])((?:[xX*•]+[-xX*•\d]*\d{3,}[-xX*•\d]*)|(?:\d[-\d]*[xX*•]+[-xX*•\d]*))(?![A-Za-z\d])`

const digitCount = (s: string) => (s.match(/\d/g) ?? []).length

/**
 * The user's own account number as printed ("xxx-x-x1234-x", "X123456X", "x1234"). Labelled ones
 * ("บัญชี", "บช", "A/C") come first; a number right after "ไป/ถึง" (money out) or "จาก" (money in)
 * belongs to the other side and is skipped.
 */
export function findAccount(text: string, direction: Direction | null): Found<string> | null {
  const candidates: Found<string>[] = []
  for (const m of text.matchAll(new RegExp(`${ACCOUNT_LABEL}\\s*[:#]?\\s*${ACCOUNT_BODY}`, "gi"))) {
    const value = m[1]
    if (digitCount(value) < 3) continue
    const start = m.index! + m[0].length - value.length
    candidates.push({ value, span: [start, start + value.length] })
  }
  for (const m of text.matchAll(new RegExp(MASKED, "g"))) {
    const start = m.index! + m[0].indexOf(m[1])
    if (candidates.some(c => c.span[0] <= start && start < c.span[1])) continue
    candidates.push({ value: m[1], span: [start, start + m[1].length] })
  }
  candidates.sort((a, b) => a.span[0] - b.span[0])
  const otherSide = direction === "OUT" ? /(ไป(?:ยัง)?|ถึง|ให้|ผู้รับ|to)\s*(บัญชี|บช\.?|a\/c)?\s*[:#]?\s*$/i
    : direction === "IN" ? /(จาก|ผู้โอน|from)\s*(บัญชี|บช\.?|a\/c)?\s*[:#]?\s*$/i : null
  const own = candidates.find(c => !otherSide || !otherSide.test(text.slice(Math.max(0, c.span[0] - 16), c.span[0])))
  return own ?? null
}

// ---------- balance and amount ----------

const BALANCE_LABEL = String.raw`(?:ยอดเงินคงเหลือ|ยอดคงเหลือ|เงินคงเหลือ|คงเหลือ|ยอดเงินที่ใช้ได้|ยอดที่ใช้ได้|เงินที่ใช้ได้|ใช้ได้|avail(?:able)?\.?\s*bal(?:ance)?\.?|balance|bal\.)`

/** The remaining balance after the transaction, when the alert shows one */
export function findBalance(text: string): Found<number> | null {
  const m = new RegExp(`${BALANCE_LABEL}\\s*[:=]?\\s*(?:THB|฿)?\\s*(-)?\\s*${MONEY}(?:\\s*(?:บาท|THB|บ\\.?(?![ก-ฮ])))?`, "i").exec(text)
  if (!m) return null
  const value = toMoney(m[2]) * (m[1] ? -1 : 1)
  return { value: value + 0, span: [m.index, m.index + m[0].length] }
}

const AMOUNT_LABEL = String.raw`(?:จำนวนเงิน|จำนวน|ยอดเงิน(?!คงเหลือ|ที่ใช้ได้)|ยอดโอน|ยอดชำระ|amount|amt\.?)`

/** The transaction amount: a labelled one first, else the first sum written with บาท / THB / ฿ */
export function findAmount(text: string): Found<number> | null {
  const patterns = [
    new RegExp(`${AMOUNT_LABEL}\\s*[:=]?\\s*(?:THB|฿|บาท)?\\s*[+-]?\\s*${MONEY}`, "i"),
    new RegExp(`(?:THB|฿)\\s*[+-]?\\s*${MONEY}`, "i"),
    new RegExp(`[+-]?${MONEY}\\s*(?:บาท|baht|THB|บ\\.?(?![ก-ฮ]))`, "i"),
    // SMS style "รับโอนจากX987654X 500.00 คงเหลือ": a bare sum with satang (dates, times and the balance are blanked by then)
    /(?<![\d.,])(\d{1,3}(?:,\d{3})+\.\d{2}|\d+\.\d{2})(?![\d.])/,
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (!m) continue
    const value = toMoney(m[1])
    if (value > 0) return { value, span: [m.index, m.index + m[0].length] }
  }
  return null
}

// ---------- date and time ----------

const TH_MONTHS = ["มค", "กพ", "มีค", "เมย", "พค", "มิย", "กค", "สค", "กย", "ตค", "พย", "ธค"]
const TH_MONTH_RE = String.raw`(ม\.?ค\.?|ก\.?พ\.?|มี\.?ค\.?|เม\.?ย\.?|พ\.?ค\.?|มิ\.?ย\.?|ก\.?ค\.?|ส\.?ค\.?|ก\.?ย\.?|ต\.?ค\.?|พ\.?ย\.?|ธ\.?ค\.?)`
const EN_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const TIME = String.raw`(?:\s*(?:เวลา|time|at|@|,|-)?\s*(\d{1,2})[:.](\d{2})(?:[:.]\d{2})?\s*(?:น\.?)?)`

/** A Buddhist-era or two-digit year as a Gregorian one: 2569 → 2026, 69 → 2026, 26 → 2026 */
export function gregorianYear(raw: string) {
  const y = Number(raw)
  if (raw.length >= 4) return y > 2400 ? y - 543 : y
  return y >= 60 ? 2500 + y - 543 : 2000 + y
}

const bkkInstant = (y: number, mo: number, d: number, h: number, mi: number) => new Date(Date.UTC(y, mo, d, h, mi) - BKK_OFFSET_MS)

/**
 * When the alert happened (Bangkok time), or null when it shows no date or time or the date is
 * implausible (more than a day ahead, or over 400 days ago). Without a year the latest such date
 * that isn't in the future is used; a time alone means today (yesterday if that's still ahead).
 */
export function findDateTime(text: string, now: Date): Found<Date> | null {
  const today = bangkokParts(now)
  const ok = (d: Date) => d.getTime() <= now.getTime() + 24 * 3600_000 && d.getTime() >= now.getTime() - 400 * 24 * 3600_000
  const build = (y: number | null, mo: number, d: number, h?: string, mi?: string) => {
    if (mo < 0 || mo > 11 || d < 1 || d > 31) return null
    const hh = h === undefined ? 12 : Number(h), mm = mi === undefined ? 0 : Number(mi)
    if (hh > 23 || mm > 59) return null
    let year = y ?? today.year
    let at = bkkInstant(year, mo, d, hh, mm)
    if (y === null && at.getTime() > now.getTime() + 10 * 60_000) at = bkkInstant(--year, mo, d, hh, mm)
    return ok(at) ? at : null
  }
  const tries: { re: RegExp; read: (m: RegExpExecArray) => Date | null }[] = [
    { // 01/12/2569 14:30, 01-12-26 @ 14:30 น.
      re: new RegExp(String.raw`(?<![\d/.:-])(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4}|\d{2})(?!\d)${TIME}?`),
      read: m => build(gregorianYear(m[3]), Number(m[2]) - 1, Number(m[1]), m[4], m[5]),
    },
    { // 1 ธ.ค. 69 14:30
      re: new RegExp(String.raw`(?<!\d)(\d{1,2})\s*${TH_MONTH_RE}\s*(\d{4}|\d{2})?(?!\d)${TIME}?`),
      read: m => build(m[3] ? gregorianYear(m[3]) : null, TH_MONTHS.indexOf(m[2].replace(/\./g, "")), Number(m[1]), m[4], m[5]),
    },
    { // 01 Dec 2026 14:30, 1 Dec 26
      re: new RegExp(String.raw`(?<!\d)(\d{1,2})\s*(${EN_MONTHS.join("|")})[a-z]*\.?,?\s*(\d{4}|\d{2})?(?!\d)${TIME}?`, "i"),
      read: m => build(m[3] ? gregorianYear(m[3]) : null, EN_MONTHS.indexOf(m[2].toLowerCase()), Number(m[1]), m[4], m[5]),
    },
    { // 01/12@14:30 or 01/12 14:30 (no year)
      re: new RegExp(String.raw`(?<![\d/.:-])(\d{1,2})/(\d{1,2})(?![\d/])\s*(?:@|เวลา)?\s*(\d{1,2}):(\d{2})`),
      read: m => build(null, Number(m[2]) - 1, Number(m[1]), m[3], m[4]),
    },
    { // 14:30 น. alone: today, or yesterday when that is still ahead
      re: /(?<![\d.,])(\d{1,2}):(\d{2})(?::\d{2})?(?![\d,])\s*(?:น\.?)?/,
      read: m => {
        const hh = Number(m[1]), mm = Number(m[2])
        if (hh > 23 || mm > 59) return null
        const at = bkkInstant(today.year, today.month, today.day, hh, mm)
        return at.getTime() > now.getTime() + 10 * 60_000 ? new Date(at.getTime() - 24 * 3600_000) : at
      },
    },
  ]
  for (const { re, read } of tries) {
    const m = re.exec(text)
    if (!m) continue
    // A date that doesn't make sense ends the search: its time alone must not pass for today
    const value = read(m)
    return value ? { value, span: [m.index, m.index + m[0].length] } : null
  }
  return null
}

// ---------- reference and counterparty ----------

/** A bank reference ("เลขที่รายการ: 0160620925", "Ref. AB12CD34EF") */
export function findReference(text: string): Found<string> | null {
  const m = /(?:เลขที่รายการ|เลขที่อ้างอิง|รหัสอ้างอิง|เลขอ้างอิง|ref(?:erence)?\.?\s*(?:no\.?|id)?|transaction\s*id)\s*[:#]?\s*([A-Za-z0-9]{8,40})/i.exec(text)
  return m ? { value: m[1], span: [m.index, m.index + m[0].length] } : null
}

const STOP = /\s*(?:\n|จากบัญชี|จาก|เข้าบัญชี|ของคุณ|คงเหลือ|ยอดเงิน|ยอดคงเหลือ|ใช้ได้|จำนวน|วันที่|เวลา|เลขที่|รหัส|ref|avail|bal|on\s+\d|\d{1,2}[/:]\d{1,2}|\d[\d,]*\.\d{2}|(?:THB|฿)\s*\d)/i

/**
 * Who paid or was paid, when the alert names them: after "จาก/ผู้โอน/From" for money in, after
 * "ให้/ไปยัง/ถึง/To/At" for money out. Account numbers, bank names and amounts are dropped; null
 * when no name is left.
 */
export function findCounterparty(text: string, direction: Direction): string | null {
  const labels = direction === "IN"
    ? /(?:จาก|ผู้โอน|\bfrom\b)\s*[:]?\s*/gi
    : /(?:โอนไปยัง|ไปยัง|ไปที่|โอนไป|ถึง|ให้|ผู้รับ|ร้าน|\bto\b|\bat\b|merchant)\s*[:]?\s*/gi
  for (const m of text.matchAll(labels)) {
    const rest = text.slice(m.index! + m[0].length)
    const cut = rest.search(STOP)
    const raw = (cut >= 0 ? rest.slice(0, cut) : rest)
      .replace(new RegExp(MASKED, "g"), " ")
      .replace(new RegExp(`${ACCOUNT_LABEL}\\s*[:#]?`, "gi"), " ")
      .replace(/ธนาคาร\S*|\b(?:kbank|scb|ktb|bbl|bay|ttb|gsb|promptpay)\b|พร้อมเพย์|บาท|THB/gi, " ")
      .replace(/[()[\]:,]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    // At least two letters (Thai or Latin) make a name; "ของคุณ" ("yours") isn't one
    if ((raw.match(/[A-Za-zก-๙]/g) ?? []).length >= 2 && !/^(?:ของคุณ|คุณ|บัญชี)$/.test(raw)) return raw.slice(0, 60)
  }
  return null
}
