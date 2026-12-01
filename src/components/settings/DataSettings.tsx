"use client"

import React, { useEffect, useRef, useState } from "react"
import { AlertTriangle, ChevronRight, Download, FileClock, Trash2, Undo2 } from "lucide-react"
import { toast } from "sonner"

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useLanguage } from "@/contexts/LanguageContext"
import { getRecentImports, resetData, undoImport } from "@/features/data-reset/actions"
import { getTransactions } from "@/features/transactions/actions"
import { RESET_CONFIRM_PHRASE, isResetConfirmed, type ImportBatchSummary } from "@/lib/data-reset"
import { bangkokDayKey } from "@/lib/dates"
import { invalidateAll } from "@/lib/data-cache"

const BKK = "Asia/Bangkok"
/** Same as the settings page group headings */
const GROUP_TITLE = "px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground"

/** A settings row that opens a dialog (same look as the settings page rows) */
function RowButton({ icon: Icon, title, desc, onClick, danger }: { icon: React.ElementType; title: string; desc: string; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-muted/40">
      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${danger ? "bg-destructive/10 text-destructive" : "bg-primary/10 text-primary"}`}><Icon className="h-4 w-4" /></span>
      <span className="min-w-0 flex-1">
        <span className={`block font-medium ${danger ? "text-destructive" : "text-foreground"}`}>{title}</span>
        <span className="block text-xs text-muted-foreground">{desc}</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  )
}

/** "การนำเข้าล่าสุด": the last statement imports, each with "ยกเลิกการนำเข้านี้" and a confirm step. */
function RecentImports() {
  const { t, locale } = useLanguage()
  const [imports, setImports] = useState<ImportBatchSummary[] | null>(null)
  const [confirming, setConfirming] = useState<ImportBatchSummary | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    getRecentImports().then(r => setImports(r ?? [])).catch(() => setImports([]))
  }, [])

  const when = (iso: string) => new Date(iso).toLocaleString(locale, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: BKK })
  const day = (iso: string) => new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "short", timeZone: BKK })
  const baht = (n: number) => `฿${n.toLocaleString(locale, { maximumFractionDigits: 2 })}`

  const undo = async () => {
    if (!confirming || busy) return
    setBusy(true)
    const res = await undoImport(confirming.id).catch(() => null)
    setBusy(false)
    if (res?.success) {
      toast.success(t("imports.undone", { count: res.deleted }))
      setImports(prev => prev?.filter(i => i.id !== confirming.id) ?? null)
      setConfirming(null)
      invalidateAll()
    } else {
      toast.error(t("common.something_wrong"))
    }
  }

  if (confirming) {
    return (
      <div className="space-y-4">
        <p className="font-semibold text-foreground">{t("imports.undo_title")}</p>
        <p className="text-sm text-foreground/80">{t("imports.undo_desc", { count: confirming.rows, date: when(confirming.importedAt) })}</p>
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="outline" className="h-11 rounded-xl sm:w-auto" disabled={busy} onClick={() => setConfirming(null)}>{t("common.cancel")}</Button>
          <Button className="h-11 rounded-xl bg-destructive text-white hover:bg-destructive/90 sm:w-auto" loading={busy} onClick={undo}>
            {t("imports.undo_confirm", { count: confirming.rows })}
          </Button>
        </div>
      </div>
    )
  }

  if (!imports) return <div className="h-24 animate-pulse rounded-xl bg-muted/50" />

  return (
    <div className="space-y-3">
      {imports.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{t("imports.empty")}</p>
      ) : (
        <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60">
          {imports.map(i => (
            <li key={i.id} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-foreground">{when(i.importedAt)}</p>
                <p className="text-xs text-muted-foreground">
                  {t("imports.rows", { count: i.rows })}
                  {i.firstDate && i.lastDate && ` · ${day(i.firstDate)}${bangkokDayKey(new Date(i.firstDate)) !== bangkokDayKey(new Date(i.lastDate)) ? ` – ${day(i.lastDate)}` : ""}`}
                </p>
                <p className="text-xs">
                  {i.income > 0 && <span className="text-[#00B900]">+{baht(i.income)}</span>}
                  {i.income > 0 && i.expense > 0 && <span className="text-muted-foreground"> · </span>}
                  {i.expense > 0 && <span className="text-foreground/80">-{baht(i.expense)}</span>}
                </p>
              </div>
              <Button variant="outline" size="sm" className="h-9 shrink-0 rounded-lg text-destructive" onClick={() => setConfirming(i)}>
                <Undo2 className="h-3.5 w-3.5" /> {t("imports.undo")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">{t("imports.only_new")}</p>
    </div>
  )
}

/** Downloads every transaction as Excel, with the same columns as the transactions page export. */
async function downloadAllAsExcel(t: (key: string, vars?: Record<string, string | number>) => string, tc: (c: string) => string, locale: string) {
  const res = await getTransactions({ page: 1, limit: 100_000 })
  if (!res.data?.length) {
    toast.error(t("transactions.export.empty"))
    return
  }
  const XLSX = await import("xlsx")
  const rows = res.data.map(tx => ({
    [t("transactions.table.date")]: new Date(tx.date).toLocaleDateString(locale, { timeZone: BKK }),
    [t("transactions.table.type")]: tx.type === "INCOME" ? t("common.income") : t("common.expense"),
    [t("transactions.table.category")]: tc(tx.category || "Other Expense"),
    [t("transactions.table.amount")]: tx.amount,
    [t("transactions.table.notes")]: tx.note || "",
  }))
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), "Transactions")
  XLSX.writeFile(workbook, `PaoPao_Transactions_all_${bangkokDayKey(new Date())}.xlsx`)
  toast.success(t("transactions.export.success"))
}

/** "ล้างข้อมูล": choose what to delete, offer an Excel backup, and require typing the confirm phrase. */
function ResetForm({ onDone }: { onDone: () => void }) {
  const { t, tc, locale } = useLanguage()
  const today = bangkokDayKey(new Date())
  const [scope, setScope] = useState<"all" | "range">("all")
  const [from, setFrom] = useState(today.slice(0, 8) + "01")
  const [to, setTo] = useState(today)
  const [also, setAlso] = useState({ goals: false, recurringBills: false, categories: false })
  const [typed, setTyped] = useState("")
  const [busy, setBusy] = useState<"export" | "reset" | null>(null)
  const busyRef = useRef(false)

  const rangeOk = scope === "all" || (!!from && !!to && from <= to)
  const canReset = isResetConfirmed(typed) && rangeOk && !busy

  const exportFirst = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy("export")
    try {
      toast.info(t("transactions.export.preparing"))
      await downloadAllAsExcel(t, tc, locale)
    } catch {
      toast.error(t("common.something_wrong"))
    } finally {
      setBusy(null)
      busyRef.current = false
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canReset || busyRef.current) return
    busyRef.current = true
    setBusy("reset")
    const res = await resetData({ scope, from: scope === "range" ? from : undefined, to: scope === "range" ? to : undefined, ...also, confirm: typed }).catch(() => null)
    setBusy(null)
    busyRef.current = false
    if (!res?.success) {
      const code = res && !res.success ? res.error : "FAILED"
      toast.error(code === "BAD_RANGE" || code === "DEMO" ? t(`reset.error.${code}`) : t("common.something_wrong"))
      return
    }
    invalidateAll()
    const extra = also.goals || also.recurringBills || also.categories
      ? t("reset.done_extra", { goals: res.goals, bills: res.recurringBills, categories: res.categories })
      : undefined
    toast.success(t("reset.done", { count: res.transactions }), extra ? { description: extra } : undefined)
    onDone()
  }

  const check = (key: keyof typeof also, label: string, hint?: string) => (
    <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-border/60 p-3 hover:bg-muted/40">
      <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[var(--destructive)]" checked={also[key]} onChange={e => setAlso(a => ({ ...a, [key]: e.target.checked }))} />
      <span className="min-w-0">
        <span className="block text-sm font-medium text-foreground">{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
    </label>
  )

  return (
    <form onSubmit={submit} className="space-y-5">
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-semibold text-foreground">{t("reset.what")}</legend>
        <div className="grid grid-cols-2 gap-2">
          {(["all", "range"] as const).map(s => (
            <label key={s} className={`flex cursor-pointer items-center justify-center rounded-xl border p-3 text-center text-sm font-medium ${scope === s ? "border-destructive bg-destructive/5 text-destructive" : "border-border/60 text-foreground hover:bg-muted/40"}`}>
              <input type="radio" name="scope" value={s} className="sr-only" checked={scope === s} onChange={() => setScope(s)} />
              {t(s === "all" ? "reset.scope_all" : "reset.scope_range")}
            </label>
          ))}
        </div>
        {scope === "range" && (
          <div className="grid grid-cols-2 gap-2 pt-1">
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">{t("reset.from")}</span>
              <Input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} className="h-11" />
            </label>
            <label className="space-y-1">
              <span className="text-xs text-muted-foreground">{t("reset.to")}</span>
              <Input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} className="h-11" />
            </label>
            {!rangeOk && <p className="col-span-2 text-xs text-destructive">{t("reset.error.BAD_RANGE")}</p>}
          </div>
        )}
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-semibold text-foreground">{t("reset.also")}</legend>
        {check("goals", t("reset.goals"))}
        {check("recurringBills", t("reset.bills"))}
        {check("categories", t("reset.categories"), t("reset.categories_hint"))}
      </fieldset>

      <div className="space-y-1 rounded-xl bg-muted/50 p-3 text-xs text-muted-foreground">
        <p>{t("reset.cleared_too")}</p>
        <p>{t("reset.keeps")}</p>
      </div>

      <div className="space-y-2 rounded-xl border border-border/60 p-3">
        <p className="text-xs text-muted-foreground">{t("reset.export_hint")}</p>
        <Button type="button" variant="outline" className="h-11 w-full rounded-xl" onClick={exportFirst} loading={busy === "export"} disabled={busy === "reset"}>
          {busy !== "export" && <Download className="h-4 w-4" />} {t("reset.export")}
        </Button>
      </div>

      <label className="block space-y-1.5">
        <span className="text-sm font-medium text-foreground">{t("reset.type_to_confirm", { phrase: RESET_CONFIRM_PHRASE })}</span>
        <Input value={typed} onChange={e => setTyped(e.target.value)} placeholder={RESET_CONFIRM_PHRASE} autoComplete="off" autoCapitalize="off" spellCheck={false} className="h-11" />
      </label>

      <Button type="submit" disabled={!canReset} loading={busy === "reset"} className="h-12 w-full rounded-xl bg-destructive text-base font-semibold text-white hover:bg-destructive/90">
        {busy !== "reset" && <Trash2 className="h-4 w-4" />} {t("reset.button")}
      </Button>
    </form>
  )
}

/**
 * Settings sections for the user's data: "การนำเข้าล่าสุด" (undo a statement import) and the
 * "ล้างข้อมูล" danger zone. Rendered by the settings page.
 */
export function DataSettings() {
  const { t } = useLanguage()
  const [open, setOpen] = useState<"imports" | "reset" | null>(null)
  // A new key each time, so the reset form always opens blank (nothing left typed from last time)
  const [formKey, setFormKey] = useState(0)

  const openReset = () => { setFormKey(k => k + 1); setOpen("reset") }

  return (
    <>
      <section className="space-y-2">
        <h3 className={GROUP_TITLE}>{t("data.group")}</h3>
        <div className="overflow-hidden rounded-2xl border border-border/60 bg-card">
          <RowButton icon={FileClock} title={t("imports.title")} desc={t("imports.desc")} onClick={() => setOpen("imports")} />
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="px-1 text-xs font-semibold uppercase tracking-wide text-destructive">{t("reset.danger")}</h3>
        <div className="overflow-hidden rounded-2xl border border-destructive/30 bg-card">
          <RowButton icon={AlertTriangle} title={t("reset.title")} desc={t("reset.desc")} onClick={openReset} danger />
        </div>
      </section>

      <Dialog open={open === "imports"} onOpenChange={o => setOpen(o ? "imports" : null)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("imports.title")}</DialogTitle>
            <DialogDescription>{t("imports.desc")}</DialogDescription>
          </DialogHeader>
          {open === "imports" && <RecentImports />}
        </DialogContent>
      </Dialog>

      <Dialog open={open === "reset"} onOpenChange={o => setOpen(o ? "reset" : null)}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive"><AlertTriangle className="h-5 w-5" /> {t("reset.title")}</DialogTitle>
            <DialogDescription>{t("reset.desc")}</DialogDescription>
          </DialogHeader>
          <ResetForm key={formKey} onDone={() => setOpen(null)} />
        </DialogContent>
      </Dialog>
    </>
  )
}
