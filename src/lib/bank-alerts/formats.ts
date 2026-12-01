/**
 * Bank alert formats, one entry per bank. The texts are what people copy from a bank's LINE
 * official account (or SMS) and paste into the PaoPao chat. Thai banks word them differently but
 * share the same pieces (direction, amount, masked account, date-time, balance), so every format
 * uses the shared readers in fields.ts and only adds what is special to that bank.
 *
 * To add a bank: add an entry here (the `signature` is how its alerts name the bank), add its
 * extra direction words if it uses unusual ones, and add sample texts to bank-alerts.test.ts.
 * The formats were written from how these alerts are generally worded, not from a corpus of
 * real alerts; when a real alert doesn't parse, the AI reads it instead (line.service).
 */
import type { Direction } from "@/lib/bank-alerts/fields"

export type AlertFormat = {
  /** Short id, shown in logs and tests */
  id: string
  /** Bank code as in src/lib/accounts.ts BANKS, or null for the generic format */
  bank: string | null
  /** The alert names this bank (app or bank name). Null = the generic format, tried last. */
  signature: RegExp | null
  /** Direction words this bank uses beyond the common ones (fields.ts) */
  words?: { in?: string[]; out?: string[] }
}

export const ALERT_FORMATS: AlertFormat[] = [
  {
    // K PLUS / KBank: "เงินเข้า บัญชี xxx-x-x1234-x ... คงเหลือ", SMS style "บชX123456X รับโอนจากX987654X 500.00 คงเหลือ 1,234.56 บ"
    id: "kbank",
    bank: "KBANK",
    signature: /k\s?plus|kbank|kasikorn|กสิกร/i,
    words: { in: ["รับโอนจาก"], out: ["โอนเงินออก", "หักบช"] },
  },
  {
    // SCB Connect / SCB EASY: "มีเงิน 500.00 บาท โอนเข้าบัญชี x123456 ... ยอดเงินที่ใช้ได้", "รายการถอน/โอนเงิน"
    id: "scb",
    bank: "SCB",
    signature: /\bscb\b|ไทยพาณิชย์|scb\s?easy|scb\s?connect/i,
    words: { in: ["มีเงิน"], out: ["ถอน/โอน"] },
  },
  {
    // Krungthai NEXT / Krungthai Connext: "รายการ: เงินโอนเข้า / บัญชี: XXX-X-XX123-4 / ยอดเงินคงเหลือ"
    id: "ktb",
    bank: "KTB",
    signature: /krungthai|กรุงไทย|connext|\bktb\b/i,
    words: { in: ["เงินโอนเข้า"], out: ["เงินโอนออก"] },
  },
  {
    // Bangkok Bank / Bualuang: "เงินเข้าบัญชี xxx-x-x1234-x จำนวน ...", "Deposit THB 1,000.00 to A/C x1234 ... Avail Bal"
    id: "bbl",
    bank: "BBL",
    signature: /bangkok\s?bank|ธนาคารกรุงเทพ|ธ\.กรุงเทพ|bualuang|บัวหลวง|\bbbl\b/i,
  },
  {
    // Krungsri / KMA: "Krungsri: รับเงินโอน 1,000.00 บาท เข้าบัญชี XXX-X-X1234-X ... ยอดเงินคงเหลือ"
    id: "krungsri",
    bank: "BAY",
    signature: /krungsri|กรุงศรี|\bkma\b/i,
    words: { in: ["รับเงินโอน"] },
  },
  {
    // ttb touch: "ttb: เงินเข้า 1,000.00 บาท บัญชี xx1234 จาก ... คงเหลือ"
    id: "ttb",
    bank: "TTB",
    signature: /\bttb\b|ทีทีบี|ทหารไทยธนชาต|tmbthanachart/i,
  },
  {
    // Any bank: needs more evidence (see parseBankAlert) because no bank name vouches for it
    id: "generic",
    bank: null,
    signature: null,
  },
]

export type { Direction }
