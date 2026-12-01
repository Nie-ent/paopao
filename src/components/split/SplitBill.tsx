"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { Check, Loader2, Minus, Pencil, Plus, Trash2 } from "lucide-react"
import type { BillView } from "@/features/group/split"
import { PayoutSettings } from "@/components/split/PayoutSettings"
import { DebtPayments } from "@/components/split/DebtPayments"
import { GROUP_LIMITS, paymentAnnouncement } from "@/lib/group-split"

type Liff = typeof import("@line/liff").default
type EditItem = { id?: string; name: string; amount: string; discount: string; quantity: string }

/** Whole baht without decimals, otherwise always two (฿2,407.50, not ฿2,407.5) */
const baht = (n: number) => `฿${n.toLocaleString("th-TH", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`
const POLL_MS = 8000

const ERRORS: Record<string, string> = {
  NOT_MEMBER: "หน้านี้สำหรับสมาชิกในกลุ่ม LINE ที่แยกบิลนี้เท่านั้น",
  NOT_FOUND: "ไม่พบบิลนี้",
  UNAUTHORIZED: "เข้าสู่ระบบ LINE ไม่สำเร็จ ลองเปิดจากการ์ดในกลุ่มอีกครั้ง",
  CLOSED: "บิลนี้ปิดไปแล้ว",
  HAS_PAYMENTS: "มีคนจ่ายเงินแล้ว จึงแก้หรือยกเลิกบิลไม่ได้",
  NO_PARTICIPANTS: "ยังไม่มีใครติ๊กรายการ",
  FORBIDDEN: "เฉพาะคนสร้างหรือคนจ่ายบิลเท่านั้น",
  INVALID: "ข้อมูลไม่ถูกต้อง ลองตรวจอีกครั้ง",
  NOT_A_SLIP: "รูปนี้ไม่ใช่สลิปโอนเงิน หรือ QR บนสลิปไม่ชัด ลองแคปหน้าจอสลิปจากแอปธนาคารอีกครั้ง",
  SLIP_PENDING: "สลิปนี้ยังไม่เข้าระบบธนาคาร รอสักครู่แล้วส่งใหม่นะ",
  SLIP_USED: "สลิปนี้ใช้ปิดยอดไปแล้ว",
  SLIP_LIMIT: "วันนี้กลุ่มนี้ตรวจสลิปครบโควต้าแล้ว กด \"จ่ายเงินสด / ไม่มีสลิป\" ให้คนรับเงินยืนยันแทน",
  NO_DEBT: "คุณไม่มียอดค้างในบิลนี้แล้ว",
}

type View = BillView

/** The view with my claim on one item changed, shown before the server answers. */
function withClaim(view: View, itemId: string, units: number): View {
  return {
    ...view,
    bill: {
      ...view.bill,
      items: view.bill.items.map(i => i.id !== itemId ? i : {
        ...i, claims: [...i.claims.filter(c => c.userId !== view.me), ...(units > 0 ? [{ userId: view.me, units }] : [])],
      }),
    },
  }
}

/** Phone photos are big: shrink to a size the slip check reads well, as JPEG. The original if that fails. */
async function shrinkImage(file: File): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(file)
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement("canvas")
    canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale)
    const ctx = canvas.getContext("2d")
    if (!ctx) return file
    ctx.fillStyle = "#ffffff"
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
    return await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b ?? file), "image/jpeg", 0.85))
  } catch {
    return file
  }
}

/**
 * The tick page for a group bill. Signs in with LIFF (no PaoPao account needed), polls so ticks
 * from friends show up, and after closing posts "สรุปบิล" into the chat as the user, so the bot
 * can answer with who owes what (a reply costs no LINE quota, a push would).
 */
export function SplitBill({ billId }: { billId: string }) {
  const [view, setView] = useState<BillView | null>(null)
  const [error, setError] = useState<string | null>(process.env.NEXT_PUBLIC_LIFF_ID ? null : "ยังไม่ได้ตั้งค่า LIFF")
  const [busy, setBusy] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ title: string; serviceCharge: string; vat: string; discount: string; printedTotal: string; items: EditItem[] } | null>(null)
  const [confirming, setConfirming] = useState<"close" | "cancel" | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** Items with a tick on its way to the server */
  const [pending, setPending] = useState<Record<string, number>>({})
  /** Bumped by every tick, so an older answer (or a poll) never overwrites a newer tick */
  const seqRef = useRef(0)
  const liffRef = useRef<Liff | null>(null)
  const tokenRef = useRef<string | null>(null)

  const call = useCallback(async (init?: { body: unknown }) => {
    const res = await fetch(`/api/split/${billId}`, {
      method: init ? "POST" : "GET",
      headers: { Authorization: `Bearer ${tokenRef.current}`, ...(init ? { "Content-Type": "application/json" } : {}) },
      body: init ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || "FAILED")
    return data as BillView
  }, [billId])

  useEffect(() => {
    let cancelled = false
    const liffId = process.env.NEXT_PUBLIC_LIFF_ID
    if (!liffId) return
    import("@line/liff").then(async ({ default: liff }) => {
      await liff.init({ liffId })
      if (!liff.isLoggedIn()) { liff.login({ redirectUri: window.location.href }); return }
      liffRef.current = liff
      tokenRef.current = liff.getAccessToken()
      const data = await call()
      if (!cancelled) setView(data)
    }).catch(e => !cancelled && setError(ERRORS[e?.message] ?? "เปิดบิลไม่สำเร็จ ลองใหม่อีกครั้ง"))
    return () => { cancelled = true }
  }, [call])

  // Friends tick at the same time: refresh while the bill is open and the page is on screen
  const ticking = Object.keys(pending).length > 0
  useEffect(() => {
    if (!view || view.bill.status !== "OPEN" || editing) return
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || busy || ticking) return
      const seq = seqRef.current
      call().then(data => { if (seq === seqRef.current) setView(data) }).catch(() => {})
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [view, editing, busy, ticking, call])

  /** Tick or change my units on an item: shown at once, saved in the background; other items stay usable. */
  const claim = async (itemId: string, units: number) => {
    const seq = ++seqRef.current
    setNotice(null)
    setView(v => (v ? withClaim(v, itemId, units) : v))
    setPending(p => ({ ...p, [itemId]: (p[itemId] ?? 0) + 1 }))
    try {
      const data = await call({ body: { action: "claim", itemId, units } })
      if (seq === seqRef.current) setView(data)
    } catch (e) {
      setNotice(ERRORS[(e as Error).message] ?? "บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง")
      call().then(setView).catch(() => {})
    } finally {
      setPending(p => {
        const next = { ...p }
        if ((next[itemId] = (next[itemId] ?? 1) - 1) <= 0) delete next[itemId]
        return next
      })
    }
  }

  const act = async (key: string, body: unknown) => {
    setBusy(key); setNotice(null)
    try {
      const data = await call({ body })
      setView(data)
      return data
    } catch (e) {
      setNotice(ERRORS[(e as Error).message] ?? "บันทึกไม่สำเร็จ ลองใหม่อีกครั้ง")
      return null
    } finally {
      setBusy(null)
    }
  }

  const closeBill = async () => {
    setConfirming(null)
    const data = await act("close", { action: "close" })
    if (!data) return
    try {
      // Posts as the user into the chat this page was opened from; the bot replies with the summary
      await liffRef.current?.sendMessages([{ type: "text", text: `สรุปบิล ${data.bill.title}` }])
      setNotice("ส่งสรุปยอดเข้ากลุ่มแล้ว")
    } catch {
      setNotice("ปิดบิลแล้ว กลับไปที่กลุ่มแล้วพิมพ์ \"ยอดค้าง\" เพื่อให้ทุกคนเห็นยอด")
    }
  }

  /** Posts the payment into the group as me; the bot answers with the card. False when it can't (page not opened from the group). */
  const announce = async (text: string) => {
    try {
      if (!liffRef.current) return false
      await liffRef.current.sendMessages([{ type: "text", text }])
      return true
    } catch {
      return false
    }
  }

  const payeeName = (v: View) => v.members.find(m => m.lineUserId === v.bill.paidBy)?.displayName ?? "คนจ่ายบิล"

  const uploadSlip = async (file: File) => {
    setBusy("slip"); setNotice(null)
    try {
      const form = new FormData()
      form.append("image", await shrinkImage(file), "slip.jpg")
      const res = await fetch(`/api/split/${billId}/slip`, { method: "POST", headers: { Authorization: `Bearer ${tokenRef.current}` }, body: form })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || "FAILED")
      const next = data.view as View
      setView(next)
      const debt = next.debts.find(d => d.debtorId === next.me)
      const posted = debt && await announce(paymentAnnouncement({ cash: false, amount: baht(data.slipAmount ?? debt.amount), creditorName: payeeName(next), billTitle: next.bill.title }))
      const result = data.outcome === "paid" ? "ปิดยอดแล้ว ✅" : data.outcome === "mismatch" ? `ยอดในสลิป ${baht(data.slipAmount)} ไม่ตรง รอ ${payeeName(next)} ยืนยัน` : `รอ ${payeeName(next)} ดูสลิปแล้วยืนยัน`
      setNotice(posted ? `${result} · แจ้งในกลุ่มแล้ว` : `${result} · แจ้งในกลุ่มไม่ได้ (เปิดหน้านี้จากการ์ดในกลุ่มเพื่อแจ้งอัตโนมัติ)`)
    } catch (e) {
      setNotice(ERRORS[(e as Error).message] ?? "ส่งสลิปไม่สำเร็จ ลองใหม่อีกครั้ง")
    } finally {
      setBusy(null)
    }
  }

  const reportCash = async (debt: View["debts"][number]) => {
    const next = await act("cash", { action: "reportCash", debtId: debt.id })
    if (!next) return
    const posted = await announce(paymentAnnouncement({ cash: true, amount: baht(debt.amount), creditorName: payeeName(next), billTitle: next.bill.title }))
    setNotice(posted ? `แจ้งในกลุ่มแล้ว รอ ${payeeName(next)} ยืนยัน` : `บันทึกแล้ว รอ ${payeeName(next)} ยืนยัน`)
  }

  const loadSlip = async (debtId: string) => {
    try {
      const res = await fetch(`/api/split/${billId}/slip?debt=${encodeURIComponent(debtId)}`, { headers: { Authorization: `Bearer ${tokenRef.current}` }, cache: "no-store" })
      if (!res.ok) throw new Error()
      return URL.createObjectURL(await res.blob())
    } catch {
      setNotice("เปิดสลิปไม่ได้ ลองใหม่อีกครั้ง")
      return null
    }
  }

  if (error) return <Shell><p className="py-16 text-center text-slate-600">{error}</p></Shell>
  if (!view) return <Shell><div className="flex justify-center py-24"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div></Shell>

  const { bill, split, me, canEdit } = view
  const name = (id: string) => (id === me ? "ฉัน" : view.members.find(m => m.lineUserId === id)?.displayName ?? "สมาชิก")
  const open = bill.status === "OPEN"
  const myShare = split.shares[me] ?? 0
  const people = Object.keys(split.shares).length

  if (editing) {
    const num = (s: string) => Number(s.replace(/,/g, "")) || 0
    const save = async () => {
      if (editing.items.filter(i => i.name.trim() && num(i.amount) > 0).length > GROUP_LIMITS.maxItems) {
        setNotice(`ใส่ได้สูงสุด ${GROUP_LIMITS.maxItems} รายการต่อบิล รวมรายการที่ราคาเท่ากันเป็นรายการเดียวแล้วใส่จำนวนแทน`)
        return
      }
      const data = await act("edit", {
        action: "edit", title: editing.title,
        serviceCharge: num(editing.serviceCharge), vat: num(editing.vat), discount: num(editing.discount), printedTotal: num(editing.printedTotal),
        items: editing.items.filter(i => i.name.trim() && num(i.amount) > 0).map(i => ({
          id: i.id, name: i.name, amount: num(i.amount), discount: Math.min(num(i.amount), num(i.discount)), quantity: Math.max(1, Math.round(num(i.quantity) || 1)),
        })),
      })
      if (data) setEditing(null)
    }
    const setItem = (i: number, patch: Partial<EditItem>) => setEditing({ ...editing, items: editing.items.map((it, j) => (j === i ? { ...it, ...patch } : it)) })
    return (
      <Shell>
        <h1 className="text-lg font-bold">แก้ไขบิล</h1>
        <Field label="ชื่อบิล"><input className={input} value={editing.title} onChange={e => setEditing({ ...editing, title: e.target.value })} /></Field>
        <div className="space-y-2">
          {editing.items.map((it, i) => (
            <div key={it.id ?? `new-${i}`} className="space-y-1 rounded-lg border border-slate-200 bg-white p-2">
              <div className="flex items-center gap-2">
                <input className={`${input} flex-1`} value={it.name} placeholder="รายการ" onChange={e => setItem(i, { name: e.target.value })} />
                <button className="p-2 text-slate-400" aria-label="ลบรายการ" onClick={() => setEditing({ ...editing, items: editing.items.filter((_, j) => j !== i) })}><Trash2 className="h-4 w-4" /></button>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <Field label="จำนวน"><input className={`${input} text-center`} inputMode="numeric" value={it.quantity} onChange={e => setItem(i, { quantity: e.target.value })} /></Field>
                <Field label="ราคารวม (บาท)"><input className={`${input} text-right`} inputMode="decimal" value={it.amount} onChange={e => setItem(i, { amount: e.target.value })} /></Field>
                <Field label="ส่วนลดรายการนี้"><input className={`${input} text-right`} inputMode="decimal" value={it.discount} placeholder="0" onChange={e => setItem(i, { discount: e.target.value })} /></Field>
              </div>
            </div>
          ))}
          {editing.items.length < GROUP_LIMITS.maxItems ? (
            <button className="flex items-center gap-1 text-sm font-medium text-[#E5734F]" onClick={() => setEditing({ ...editing, items: [...editing.items, { name: "", amount: "", discount: "", quantity: "1" }] })}>
              <Plus className="h-4 w-4" /> เพิ่มรายการ
            </button>
          ) : <p className="text-xs text-slate-500">ครบ {GROUP_LIMITS.maxItems} รายการแล้ว</p>}
        </div>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Service charge"><input className={input} inputMode="decimal" value={editing.serviceCharge} onChange={e => setEditing({ ...editing, serviceCharge: e.target.value })} /></Field>
          <Field label="VAT (บวกเพิ่ม)"><input className={input} inputMode="decimal" value={editing.vat} onChange={e => setEditing({ ...editing, vat: e.target.value })} /></Field>
          <Field label="ส่วนลดทั้งบิล"><input className={input} inputMode="decimal" value={editing.discount} onChange={e => setEditing({ ...editing, discount: e.target.value })} /></Field>
        </div>
        <Field label="ยอดสุทธิตามใบเสร็จ (TOTAL)">
          <input className={input} inputMode="decimal" value={editing.printedTotal} placeholder="ไม่ใส่ = คิดจากรายการ + service + VAT − ส่วนลด" onChange={e => setEditing({ ...editing, printedTotal: e.target.value })} />
        </Field>
        <p className="text-xs text-slate-400">ถ้าใส่ยอดสุทธิ ทุกคนจะจ่ายรวมกันเท่ายอดนี้พอดี ส่วนต่าง (เช่น VAT ของ service charge) เฉลี่ยตามสัดส่วน</p>
        {notice && <p className="text-sm text-red-600">{notice}</p>}
        <div className="flex gap-2">
          <button className={secondaryBtn} onClick={() => setEditing(null)}>ยกเลิก</button>
          <button className={primaryBtn} disabled={!!busy} onClick={save}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "บันทึก"}</button>
        </div>
      </Shell>
    )
  }

  return (
    <Shell>
      <header className="space-y-1">
        <div className="flex items-start justify-between gap-3">
          <h1 className="text-lg font-bold leading-tight">{bill.title}</h1>
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${open ? "bg-amber-100 text-amber-800" : bill.status === "CLOSED" ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-500"}`}>
            {open ? "กำลังแยก" : bill.status === "CLOSED" ? "ปิดบิลแล้ว" : "ยกเลิกแล้ว"}
          </span>
        </div>
        <p className="text-3xl font-bold text-[#E5734F]">{baht(split.total)}</p>
        <div className="flex items-center gap-2 text-sm text-slate-600">
          <span>คนจ่าย:</span>
          {canEdit && open ? (
            <select className="rounded-md border border-slate-200 bg-white px-2 py-1 text-sm" value={bill.paidBy} disabled={!!busy}
              onChange={e => act("payer", { action: "setPaidBy", lineUserId: e.target.value })}>
              {view.members.map(m => <option key={m.lineUserId} value={m.lineUserId}>{name(m.lineUserId)}</option>)}
            </select>
          ) : <span className="font-medium text-slate-800">{name(bill.paidBy)}</span>}
        </div>
      </header>

      {open && <p className="rounded-lg bg-[#FFF1EC] px-3 py-2 text-sm text-slate-700">ติ๊กรายการที่คุณกิน รายการที่มีหลายชิ้นให้กด + เลือกจำนวนของคุณ ถ้ากินด้วยกันหลายคนจะหารให้อัตโนมัติ</p>}

      <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
        {bill.items.map(item => {
          const myUnits = item.claims.find(c => c.userId === me)?.units ?? 0
          const taken = item.claims.reduce((n, c) => n + c.units, 0)
          const who = item.claims.length
            ? item.claims.map(c => (item.quantity > 1 ? `${name(c.userId)} ${c.units}` : name(c.userId))).join(", ")
            : "ยังไม่มีใครเลือก (หารทุกคน)"
          const setUnits = (units: number) => claim(item.id, Math.max(0, Math.min(item.quantity, units)))
          const saving = !!pending[item.id]
          const price = (
            <span className="text-right text-sm tabular-nums text-slate-700">
              {item.discount > 0 && <span className="block text-xs text-slate-400 line-through">{baht(item.amount)}</span>}
              {baht(item.amount - item.discount)}
            </span>
          )
          if (item.quantity === 1) {
            return (
              <li key={item.id}>
                <button disabled={!open} onClick={() => setUnits(myUnits ? 0 : 1)}
                  className="flex w-full items-start gap-3 px-3 py-3 text-left disabled:cursor-default" aria-pressed={myUnits > 0}>
                  <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border ${myUnits ? "border-[#E5734F] bg-[#E5734F] text-white" : "border-slate-300 bg-white"}`}>
                    {myUnits > 0 && <Check className="h-3.5 w-3.5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-slate-900">{item.name}</span>
                    <span className="block text-xs text-slate-500">{who}</span>
                  </span>
                  {price}
                </button>
              </li>
            )
          }
          // Several units (e.g. 19 plates): each person says how many were theirs
          return (
            <li key={item.id} className="flex items-start gap-3 px-3 py-3">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-slate-900">{item.name} <span className="text-slate-500">×{item.quantity}</span></span>
                <span className="block text-xs text-slate-500">{who}</span>
                <span className={`block text-xs ${taken === item.quantity ? "text-emerald-700" : taken > item.quantity ? "text-red-600" : "text-amber-700"}`}>
                  เลือกแล้ว {taken}/{item.quantity}{taken > item.quantity ? " (เกินจำนวน จะคิดตามสัดส่วน)" : taken < item.quantity && taken > 0 ? " (ที่เหลือหารทุกคน)" : ""}
                </span>
                {open && (
                  <span className="mt-2 flex items-center gap-2">
                    <button className={stepBtn} disabled={myUnits === 0} aria-label="ลดจำนวนของฉัน" onClick={() => setUnits(myUnits - 1)}><Minus className="h-4 w-4" /></button>
                    <QuantityInput value={myUnits} max={item.quantity} label={`จำนวน ${item.name} ของฉัน`} onCommit={setUnits} />
                    <button className={stepBtn} disabled={myUnits >= item.quantity} aria-label="เพิ่มจำนวนของฉัน" onClick={() => setUnits(myUnits + 1)}><Plus className="h-4 w-4" /></button>
                    {saving && <Loader2 className="h-3.5 w-3.5 animate-spin text-slate-400" aria-label="กำลังบันทึก" />}
                    {taken < item.quantity && (
                      <button className="text-xs font-medium text-[#E5734F]" onClick={() => setUnits(myUnits + item.quantity - taken)}>
                        +ที่เหลือ {item.quantity - taken}
                      </button>
                    )}
                  </span>
                )}
              </span>
              {price}
            </li>
          )
        })}
      </ul>

      <div className="space-y-1 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-600">
        <Row label="รวมรายการ" value={baht(split.subtotal)} />
        {split.subtotal - split.itemsNet > 0 && <Row label="ส่วนลดรายการ" value={`−${baht(split.subtotal - split.itemsNet)}`} />}
        {bill.discount > 0 && <Row label="ส่วนลดทั้งบิล" value={`−${baht(bill.discount)}`} />}
        {bill.serviceCharge > 0 && <Row label="Service charge" value={baht(bill.serviceCharge)} />}
        {bill.vat > 0 && <Row label="VAT" value={baht(bill.vat)} />}
        {Math.abs(split.adjustment) >= 0.01 && (
          <Row label={split.adjustment > 0 ? "ปรับให้ตรงยอดใบเสร็จ (เช่น VAT ของ service)" : "ปรับให้ตรงยอดใบเสร็จ"} value={`${split.adjustment > 0 ? "+" : "−"}${baht(Math.abs(split.adjustment))}`} />
        )}
        <div className="flex justify-between border-t border-slate-100 pt-1 font-semibold text-slate-900"><span>ยอดสุทธิ</span><span className="tabular-nums">{baht(split.total)}</span></div>
        <p className="text-xs text-slate-400">ส่วนลดทั้งบิล service และ VAT เฉลี่ยตามสัดส่วนรายการของแต่ละคน</p>
      </div>

      {people > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-slate-500">แต่ละคนต้องจ่าย{open && <span className="font-normal text-slate-400"> · เปลี่ยนตามที่ทุกคนเลือก</span>}</h2>
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {Object.entries(split.shares).sort(([, a], [, b]) => b - a).map(([id, amount]) => {
              const debt = view.debts.find(d => d.debtorId === id)
              return (
                <li key={id} className={`flex items-center justify-between gap-3 px-3 py-2.5 text-sm ${id === me ? "bg-[#FFF1EC]/60" : ""}`}>
                  <span className="min-w-0 truncate">
                    <span className="font-medium text-slate-900">{name(id)}</span>
                    {id === bill.paidBy && <span className="text-xs text-slate-500"> · จ่ายบิลไปแล้ว</span>}
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="font-semibold tabular-nums">{baht(amount)}</span>
                    {debt && (
                      <span className={`rounded-full px-2 py-0.5 text-xs ${debt.status === "PAID" ? "bg-emerald-100 text-emerald-800" : debt.status === "CLAIMED" ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-600"}`}>
                        {debt.status === "PAID" ? "จ่ายแล้ว" : debt.status === "CLAIMED" ? "รอยืนยัน" : "ค้าง"}
                      </span>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>
      )}

      {bill.status === "CLOSED" && view.debts.length > 0 && (
        <DebtPayments view={view} name={name} busy={busy} act={act} uploadSlip={uploadSlip} reportCash={reportCash} loadSlip={loadSlip} />
      )}

      {bill.paidBy === me && bill.status !== "CANCELLED" && (
        <PayoutSettings payout={view.myPayout} busy={busy} save={act} startOpen={bill.status === "CLOSED"} />
      )}

      {notice && <p className="text-center text-sm text-slate-600">{notice}</p>}

      {bill.status !== "CANCELLED" && (
        <div className="sticky bottom-0 -mx-4 space-y-2 border-t border-slate-200 bg-white/95 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
          <div className="flex items-baseline justify-between">
            <span className="text-sm text-slate-600">{open ? `ของฉัน · ติ๊กแล้ว ${people} คน` : "ส่วนของฉัน"}</span>
            <span className="text-xl font-bold tabular-nums">{baht(myShare)}</span>
          </div>
          {canEdit && open && (confirming === "close" ? (
            <div className="flex gap-2">
              <button className={secondaryBtn} onClick={() => setConfirming(null)}>ยังก่อน</button>
              <button className={primaryBtn} disabled={!!busy} onClick={closeBill}>ยืนยันปิดบิล</button>
            </div>
          ) : (
            <div className="flex gap-2">
              <button className={`${secondaryBtn} w-auto px-3`} aria-label="แก้ไขบิล" onClick={() => setEditing({
                title: bill.title, serviceCharge: String(bill.serviceCharge || ""), vat: String(bill.vat || ""), discount: String(bill.discount || ""),
                printedTotal: String(bill.printedTotal || ""),
                items: bill.items.map(i => ({ id: i.id, name: i.name, amount: String(i.amount), discount: String(i.discount || ""), quantity: String(i.quantity) })),
              })}><Pencil className="h-4 w-4" /></button>
              <button className={primaryBtn} disabled={!!busy || ticking || people === 0} onClick={() => setConfirming("close")}>
                {split.unclaimed.length || split.leftover.length
                  ? `ปิดบิล (${split.unclaimed.length + split.leftover.length} รายการยังเลือกไม่ครบ จะหารทุกคน)`
                  : "ปิดบิลและสรุปยอด"}
              </button>
            </div>
          ))}
          {canEdit && bill.status === "CLOSED" && !view.debts.some(d => d.status !== "OPEN") && (
            confirming === "cancel" ? (
              <div className="flex gap-2">
                <button className={secondaryBtn} onClick={() => setConfirming(null)}>ไม่ยกเลิก</button>
                <button className={`${secondaryBtn} text-red-600`} onClick={() => { setConfirming(null); act("cancel", { action: "cancel" }) }}>ยืนยันยกเลิกบิล</button>
              </div>
            ) : (
              <div className="flex gap-2">
                <button className={secondaryBtn} disabled={!!busy} onClick={() => act("reopen", { action: "reopen" })}>เปิดบิลเพื่อแก้</button>
                <button className={`${secondaryBtn} text-red-600`} onClick={() => setConfirming("cancel")}>ยกเลิกบิล</button>
              </div>
            )
          )}
        </div>
      )}
    </Shell>
  )
}

const input = "w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm outline-none focus:border-[#E5734F]"
const primaryBtn = "flex w-full flex-1 items-center justify-center rounded-lg bg-[#E5734F] px-3 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
const stepBtn = "flex h-8 w-8 items-center justify-center rounded-full border border-slate-300 bg-white text-slate-700 disabled:opacity-40"
const secondaryBtn = "flex w-full flex-1 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 disabled:opacity-50"

/** My units of a many-unit item: type the number, or use − / + beside it. Saved when the field is left or Enter is pressed. */
function QuantityInput({ value, max, label, onCommit }: { value: number; max: number; label: string; onCommit: (units: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    const units = Math.max(0, Math.min(max, Math.round(Number(draft) || 0)))
    setDraft(null)
    if (units !== value) onCommit(units)
  }
  return (
    <input
      className="h-8 w-12 rounded-lg border border-slate-300 bg-white text-center text-sm font-semibold tabular-nums outline-none focus:border-[#E5734F]"
      type="text" inputMode="numeric" pattern="[0-9]*" aria-label={label} enterKeyHint="done"
      value={draft ?? String(value)}
      onFocus={e => { setDraft(String(value)); e.currentTarget.select() }}
      onChange={e => setDraft(e.target.value.replace(/\D/g, "").slice(0, 3))}
      onBlur={commit}
      onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur() }}
    />
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto min-h-screen w-full max-w-md space-y-4 bg-slate-50 px-4 pt-5 text-slate-900">{children}</main>
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="block space-y-1 text-xs font-medium text-slate-500">{label}{children}</label>
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between"><span>{label}</span><span className="tabular-nums">{value}</span></div>
}
