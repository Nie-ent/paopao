"use client"

import { useEffect, useRef, useState } from "react"
import { QRCodeSVG } from "qrcode.react"
import { CheckCircle2, Clock, ImageUp, Loader2, X } from "lucide-react"
import type { BillView } from "@/features/group/split"

type Debt = BillView["debts"][number]

const baht = (n: number) => `฿${n.toLocaleString("th-TH", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`

/**
 * Paying a closed bill from the page itself. The debtor scans the QR, then attaches the slip here
 * (checked with the bank) or says they paid cash; the creditor sees each slip and confirms the ones
 * that couldn't be checked. Both sides can open a slip; nobody else in the group can.
 */
export function DebtPayments({ view, name, busy, act, uploadSlip, reportCash, loadSlip }: {
  view: BillView
  name: (id: string) => string
  busy: string | null
  act: (key: string, body: unknown) => Promise<unknown>
  uploadSlip: (file: File) => Promise<unknown>
  reportCash: (debt: Debt) => Promise<unknown>
  loadSlip: (debtId: string) => Promise<string | null>
}) {
  const { me, bill } = view
  const [slipUrl, setSlipUrl] = useState<string | null>(null)
  const [loadingSlip, setLoadingSlip] = useState<string | null>(null)
  const [confirmCash, setConfirmCash] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => () => { if (slipUrl) URL.revokeObjectURL(slipUrl) }, [slipUrl])

  const openSlip = async (debtId: string) => {
    setLoadingSlip(debtId)
    const url = await loadSlip(debtId)
    setLoadingSlip(null)
    if (url) setSlipUrl(url)
  }
  const slipButton = (d: Debt) => d.hasSlip && (
    <button className="text-xs font-medium text-[#E5734F] underline" disabled={!!loadingSlip} onClick={() => openSlip(d.id)}>
      {loadingSlip === d.id ? <Loader2 className="inline h-3 w-3 animate-spin" /> : "ดูสลิป"}
    </button>
  )

  const myDebt = view.debts.find(d => d.debtorId === me)
  const owedToMe = bill.paidBy === me ? view.debts : []

  const filePicker = (
    <input ref={fileRef} type="file" accept="image/*" className="hidden"
      onChange={e => { const f = e.target.files?.[0]; if (fileRef.current) fileRef.current.value = ""; if (f) uploadSlip(f) }} />
  )
  const attachButton = (label: string, primary: boolean) => (
    <button className={primary ? primaryBtn : secondaryBtn} disabled={!!busy} onClick={() => fileRef.current?.click()}>
      {busy === "slip" ? <><Loader2 className="h-4 w-4 animate-spin" /> กำลังตรวจสลิปกับธนาคาร…</> : <><ImageUp className="h-4 w-4" /> {label}</>}
    </button>
  )

  return (
    <>
      {myDebt && (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 text-center">
          {filePicker}
          {myDebt.status === "PAID" ? (
            <div className="space-y-1">
              <CheckCircle2 className="mx-auto h-8 w-8 text-emerald-600" />
              <p className="font-semibold text-emerald-700">จ่ายให้ {name(bill.paidBy)} แล้ว {baht(myDebt.slipAmount ?? myDebt.amount)}</p>
              <p className="text-xs text-slate-500">{myDebt.verified ? "ตรวจสลิปกับธนาคารแล้ว" : `${name(bill.paidBy)} ยืนยันว่าได้รับแล้ว`}</p>
              {slipButton(myDebt)}
            </div>
          ) : myDebt.status === "CLAIMED" ? (
            <div className="space-y-2">
              <Clock className="mx-auto h-7 w-7 text-amber-600" />
              <p className="font-semibold">รอ {name(bill.paidBy)} ยืนยันว่าได้รับ {baht(myDebt.amount)}</p>
              {myDebt.slipAmount != null && (
                <p className="text-xs text-amber-700">สลิป {baht(myDebt.slipAmount)} ไม่ตรงกับยอด {baht(myDebt.amount)}</p>
              )}
              {myDebt.hasSlip && myDebt.slipAmount == null && <p className="text-xs text-slate-500">ตรวจสลิปกับธนาคารไม่ได้ตอนนี้ {name(bill.paidBy)} จะดูสลิปแล้วยืนยันเอง</p>}
              <div className="flex items-center justify-center gap-4">{slipButton(myDebt)}</div>
              {attachButton(myDebt.hasSlip ? "ส่งสลิปใหม่" : "แนบสลิปโอนเงิน", false)}
            </div>
          ) : (
            <>
              <div>
                <p className="text-sm text-slate-600">โอนให้ {name(bill.paidBy)}</p>
                <p className="text-2xl font-bold">{baht(myDebt.amount)}</p>
              </div>
              {view.payQr ? (
                <>
                  <div className="flex justify-center"><QRCodeSVG value={view.payQr.payload} size={200} /></div>
                  <p className="text-xs text-slate-500">
                    {view.payQr.exact ? "สแกนด้วยแอปธนาคาร ยอดจะขึ้นให้เอง" : `สแกนด้วยแอปธนาคาร แล้วพิมพ์ยอด ${baht(myDebt.amount)} (ปัดขึ้นได้ไม่เกิน ฿1)`}
                  </p>
                </>
              ) : <p className="text-xs text-slate-500">{name(bill.paidBy)} ยังไม่ได้ตั้งช่องทางรับเงิน โอนตามช่องทางที่ตกลงกัน</p>}
              {attachButton("โอนแล้ว แนบสลิป", true)}
              <p className="text-xs text-slate-400">ระบบตรวจสลิปกับธนาคาร ยอดตรงปิดยอดให้ทันที แล้วแจ้งในกลุ่มให้</p>
              {confirmCash ? (
                <div className="flex gap-2">
                  <button className={secondaryBtn} onClick={() => setConfirmCash(false)}>ยังก่อน</button>
                  <button className={secondaryBtn} disabled={!!busy} onClick={async () => { setConfirmCash(false); await reportCash(myDebt) }}>
                    ยืนยัน จ่ายเงินสดแล้ว
                  </button>
                </div>
              ) : (
                <button className="text-xs text-slate-500 underline" disabled={!!busy} onClick={() => setConfirmCash(true)}>จ่ายเงินสด / ไม่มีสลิป</button>
              )}
            </>
          )}
        </div>
      )}

      {owedToMe.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-slate-500">เงินที่ได้รับ</h2>
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
            {owedToMe.map(d => (
              <li key={d.id} className="space-y-2 px-3 py-2.5 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span className="min-w-0 truncate font-medium text-slate-900">{name(d.debtorId)}</span>
                  <span className="flex shrink-0 items-center gap-2">
                    <span className="font-semibold tabular-nums">{baht(d.amount)}</span>
                    <span className={`rounded-full px-2 py-0.5 text-xs ${d.status === "PAID" ? "bg-emerald-100 text-emerald-800" : d.status === "CLAIMED" ? "bg-amber-100 text-amber-800" : "bg-slate-100 text-slate-600"}`}>
                      {d.status === "PAID" ? "ได้รับแล้ว" : d.status === "CLAIMED" ? "รอคุณยืนยัน" : "ค้าง"}
                    </span>
                  </span>
                </div>
                {(d.hasSlip || d.slipAmount != null) && (
                  <div className="flex items-center justify-between gap-3 text-xs text-slate-500">
                    <span>
                      {d.verified && d.slipAmount != null
                        ? (d.status === "PAID" ? `สลิป ${baht(d.slipAmount)} ตรวจกับธนาคารแล้ว` : `สลิป ${baht(d.slipAmount)} ไม่ตรงกับยอด`)
                        : "ตรวจสลิปกับธนาคารไม่ได้ ดูสลิปแล้วยืนยันเอง"}
                    </span>
                    {slipButton(d)}
                  </div>
                )}
                {d.status === "CLAIMED" && (
                  <div className="flex gap-2">
                    <button className={secondaryBtn} disabled={!!busy} onClick={() => act(`reject-${d.id}`, { action: "rejectDebt", debtId: d.id })}>ยังไม่ได้รับ</button>
                    <button className={primaryBtn} disabled={!!busy} onClick={() => act(`confirm-${d.id}`, { action: "confirmDebt", debtId: d.id })}>ได้รับแล้ว</button>
                  </div>
                )}
                {d.status === "OPEN" && (
                  <button className="text-xs text-slate-500 underline" disabled={!!busy} onClick={() => act(`confirm-${d.id}`, { action: "confirmDebt", debtId: d.id })}>
                    ได้รับเงินแล้ว (เงินสด)
                  </button>
                )}
                {d.status === "PAID" && (
                  <button className="text-xs text-slate-400 underline" disabled={!!busy} onClick={() => act(`reject-${d.id}`, { action: "rejectDebt", debtId: d.id })}>
                    ยกเลิก (ยังไม่ได้รับจริง)
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {slipUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4" role="dialog" aria-label="สลิป" onClick={() => setSlipUrl(null)}>
          <button className="absolute right-4 top-4 rounded-full bg-white/90 p-2 text-slate-700" aria-label="ปิด" onClick={() => setSlipUrl(null)}><X className="h-5 w-5" /></button>
          {/* eslint-disable-next-line @next/next/no-img-element -- a private blob: URL, not an optimisable image */}
          <img src={slipUrl} alt="สลิปโอนเงิน" className="max-h-full max-w-full rounded-lg" />
        </div>
      )}
    </>
  )
}

const primaryBtn = "flex w-full flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#E5734F] px-3 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
const secondaryBtn = "flex w-full flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm font-medium text-slate-700 disabled:opacity-50"
