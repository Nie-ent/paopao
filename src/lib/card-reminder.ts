/**
 * The LINE push reminding that a credit card is due (3 days before and on the due day). One message
 * per user, listing every card due that day. Pure: no I/O.
 */
import { baht, box, bubble, clip, COLORS, flex, FLEX_LIMITS, header, text, uriButton } from "@/lib/line-cards"
import type { messagingApi } from "@line/bot-sdk"

export type DueCard = { name: string; due: number; dueDate: Date; daysLeft: number }

const bkkDay = (d: Date) => d.toLocaleDateString("th-TH", { day: "numeric", month: "short", timeZone: "Asia/Bangkok" })
const when = (c: DueCard) => (c.daysLeft === 0 ? "ครบกำหนดวันนี้" : `ครบกำหนด ${bkkDay(c.dueDate)} (อีก ${c.daysLeft} วัน)`)

export function cardDueReminder(cards: DueCard[], accountsUrl: string): messagingApi.FlexMessage {
  const shown = cards.slice(0, FLEX_LIMITS.rows)
  const today = shown.some(c => c.daysLeft === 0)
  const alt = shown.map(c => `${c.name} ${baht(c.due)} ${when(c)}`).join(", ")
  return flex(clip(`💳 ถึงเวลาจ่ายบัตร: ${alt}`, FLEX_LIMITS.altText), bubble({
    header: header(today ? "💳 วันนี้ครบกำหนดจ่ายบัตร" : "💳 ใกล้ครบกำหนดจ่ายบัตร"),
    body: box("vertical", [
      ...shown.map(c => box("horizontal", [
        box("vertical", [
          text(c.name, { weight: "bold" }),
          text(when(c), { size: "xs", color: c.daysLeft === 0 ? COLORS.expense : COLORS.muted }),
        ], { flex: 1 }),
        text(baht(c.due), { weight: "bold", align: "end", gravity: "center", flex: 0, wrap: false }),
      ], { spacing: "md" })),
      text("จ่ายแล้ว กด \"จ่ายบัตร\" ในหน้าบัญชีเงินเพื่อบันทึกเป็นการโอน (ไม่นับเป็นรายจ่าย)", { size: "xs", color: COLORS.muted, margin: "md" }),
    ], { spacing: "lg", paddingAll: "16px" }),
    footer: box("vertical", [uriButton("เปิดหน้าบัญชีเงิน", accountsUrl)], { paddingTop: "0px" }),
  }))
}
