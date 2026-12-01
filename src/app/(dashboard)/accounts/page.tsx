"use client"

import React, { useEffect, useState } from "react"
import { ArrowLeftRight, ArrowRight, ChevronDown, Plus, Scale, Star, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { AccountFields, KIND_ICONS, draftPayload, emptyDraft, type AccountDraft } from "@/components/accounts/AccountFields"
import { TransferForm } from "@/components/accounts/TransferForm"
import { baht } from "@/components/dashboard/Overview"
import {
  createAccount, deleteAdjustment, deleteTransfer, getAccounts, reconcileAccount,
  setAccountArchived, setDefaultAccount, updateAccount,
} from "@/features/accounts/actions"
import { useLanguage } from "@/contexts/LanguageContext"
import { useSingleFlight } from "@/hooks/use-single-flight"
import { BANKS, isLiability, signedToEntered } from "@/lib/accounts"
import { cacheKeys } from "@/lib/cache-keys"
import { invalidateAll, load as loadCached, peek } from "@/lib/data-cache"
import { cn } from "@/lib/utils"

type Data = NonNullable<Awaited<ReturnType<typeof getAccounts>>>
type Account = Data["accounts"][number]

/**
 * Accounts: the money in each bank account, cash, e-wallet and card, with the total. Tap an
 * account to set its real balance ("ยอดจริงตอนนี้"), rename it, make it the default or archive it.
 * Transfers between accounts and balance adjustments are listed below.
 */
export default function AccountsPage() {
  const { t, language, locale } = useLanguage()
  const [data, setData] = useState<Data | null>(() => peek<Data | null>(cacheKeys.accounts) ?? null)
  const [adding, setAdding] = useState<AccountDraft | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [transferOpen, setTransferOpen] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const [confirmMove, setConfirmMove] = useState<string | null>(null)
  const { run, pending, pendingKey } = useSingleFlight()

  const load = (force = false) => loadCached(cacheKeys.accounts, getAccounts, { force }).then(d => d && setData(d)).catch(() => {})
  useEffect(() => { load() }, [])
  const refresh = () => { invalidateAll(); return load(true) }

  if (!data) {
    return <div className="flex min-h-[50vh] items-center justify-center text-muted-foreground"><span className="animate-pulse">{t("common.loading")}</span></div>
  }

  const live = data.accounts.filter(a => !a.archivedAt)
  const archived = data.accounts.filter(a => a.archivedAt)
  const open = data.accounts.find(a => a.id === openId) ?? null
  const nameOf = (id: string | null) => data.accounts.find(a => a.id === id)?.name ?? "–"
  const bankName = (code: string | null) => { const b = BANKS.find(x => x.code === code); return b ? (language === "th" ? b.th : b.en) : null }
  const fmtDate = (d: Date | string) => new Date(d).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Bangkok" })

  const saveNew = () => adding && run(async () => {
    const res = await createAccount(draftPayload(adding))
    if (res.success) { toast.success(t("accounts.saved")); setAdding(null); await refresh() }
    else toast.error(t(res.error === "Too many accounts" ? "accounts.too_many" : "common.something_wrong"))
  })

  const deleteMove = (kind: "TRANSFER" | "ADJUSTMENT", id: string) => run(async () => {
    const res = kind === "TRANSFER" ? await deleteTransfer(id) : await deleteAdjustment(id)
    setConfirmMove(null)
    if (res.success) { toast.success(t("accounts.deleted")); await refresh() }
    else toast.error(t("common.something_wrong"))
  }, id)

  return (
    <div className="mx-auto max-w-2xl space-y-5 pb-8">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-3xl font-bold tracking-tight text-foreground/90">{t("accounts.title")}</h2>
          <p className="text-muted-foreground">{t("accounts.subtitle")}</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setTransferOpen(true)} className="bg-background/50"><ArrowLeftRight className="mr-2 h-4 w-4" /> {t("accounts.transfer")}</Button>
          <Button onClick={() => setAdding(emptyDraft())}><Plus className="mr-2 h-4 w-4" /> {t("accounts.add")}</Button>
        </div>
      </div>

      <section className="rounded-3xl bg-gradient-to-br from-[#F28C6E] via-[#EC7656] to-[#D45E3E] p-5 text-white shadow-lg shadow-primary/20">
        <p className="text-sm text-white/80">{t("accounts.total")}</p>
        <p className="mt-1 text-4xl font-bold tracking-tight tabular-nums max-[359px]:text-3xl">{baht(data.total)}</p>
        <p className="mt-1 text-xs text-white/75">{t("accounts.total_hint")}</p>
      </section>

      <div className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border/60 bg-card">
        {live.map(a => <AccountRow key={a.id} account={a} bank={bankName(a.bankCode)} onOpen={() => setOpenId(a.id)} t={t} />)}
      </div>
      <p className="px-1 text-xs text-muted-foreground">{t("accounts.default_hint")}</p>

      {archived.length > 0 && (
        <div className="space-y-2">
          <button type="button" onClick={() => setShowArchived(v => !v)} className="flex items-center gap-1 px-1 text-sm font-medium text-muted-foreground hover:text-foreground">
            {t("accounts.archived")} ({archived.length}) <ChevronDown className={cn("h-4 w-4 transition-transform", showArchived && "rotate-180")} />
          </button>
          {showArchived && (
            <div className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border/60 bg-card opacity-75">
              {archived.map(a => <AccountRow key={a.id} account={a} bank={bankName(a.bankCode)} onOpen={() => setOpenId(a.id)} t={t} />)}
            </div>
          )}
        </div>
      )}

      <section className="space-y-2">
        <h3 className="px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("accounts.moves")}</h3>
        <div className="divide-y divide-border/60 overflow-hidden rounded-2xl border border-border/60 bg-card">
          {data.moves.length === 0 && <p className="p-4 text-sm text-muted-foreground">{t("accounts.moves_empty")}</p>}
          {data.moves.map(m => (
            <div key={m.id} className="flex items-center gap-3 px-4 py-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                {m.kind === "TRANSFER" ? <ArrowLeftRight className="h-4 w-4" /> : <Scale className="h-4 w-4" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1 truncate text-sm font-medium text-foreground">
                  {m.kind === "TRANSFER" ? <>{nameOf(m.fromAccountId)} <ArrowRight className="h-3.5 w-3.5 shrink-0" /> {nameOf(m.toAccountId)}</> : <>{t("accounts.adjustment")} · {nameOf(m.accountId)}</>}
                </span>
                <span className="block truncate text-xs text-muted-foreground">{fmtDate(m.date)}{m.note ? ` · ${m.note}` : ""}</span>
              </span>
              <span className="shrink-0 font-semibold tabular-nums">{m.kind === "ADJUSTMENT" && m.amount > 0 ? "+" : ""}{m.kind === "ADJUSTMENT" && m.amount < 0 ? "−" : ""}{baht(Math.abs(m.amount))}</span>
              {confirmMove === m.id ? (
                <Button size="sm" variant="destructive" loading={pendingKey === m.id} onClick={() => deleteMove(m.kind, m.id)}>{t("common.delete")}</Button>
              ) : (
                <button type="button" aria-label={t("accounts.delete_move")} onClick={() => setConfirmMove(m.id)} className="shrink-0 rounded-lg p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive">
                  <Trash2 className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Add an account */}
      <Dialog open={!!adding} onOpenChange={o => !o && setAdding(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
          <DialogHeader><DialogTitle>{t("accounts.add")}</DialogTitle></DialogHeader>
          {adding && (
            <form onSubmit={e => { e.preventDefault(); saveNew() }} className="space-y-5">
              <AccountFields value={adding} onChange={setAdding} withBalance />
              <Button type="submit" loading={pending} className="w-full">{t("common.save")}</Button>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* One account: reconcile, edit, default, archive */}
      <Dialog open={!!open} onOpenChange={o => !o && setOpenId(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
          {open && <AccountDetail key={open.id} account={open} onChanged={refresh} onClose={() => setOpenId(null)} fmtDate={fmtDate} />}
        </DialogContent>
      </Dialog>

      <Dialog open={transferOpen} onOpenChange={setTransferOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
          <DialogHeader><DialogTitle>{t("accounts.transfer_title")}</DialogTitle></DialogHeader>
          <TransferForm accounts={live} onSaved={() => { setTransferOpen(false); refresh() }} />
        </DialogContent>
      </Dialog>
    </div>
  )
}

function AccountRow({ account: a, bank, onOpen, t }: { account: Account; bank: string | null; onOpen: () => void; t: ReturnType<typeof useLanguage>["t"] }) {
  const Icon = KIND_ICONS[a.kind]
  const owed = isLiability(a.kind)
  const shown = signedToEntered(a.kind, a.balance)
  return (
    <button type="button" onClick={onOpen} className="flex w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-muted/40">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"><Icon className="h-5 w-5" /></span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-medium text-foreground">{a.name}</span>
          {a.isDefault && <span className="flex shrink-0 items-center gap-0.5 rounded-full bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary"><Star className="h-2.5 w-2.5" /> {t("accounts.default_badge")}</span>}
        </span>
        <span className="block truncate text-xs text-muted-foreground">{[t(`accounts.kind.${a.kind}`), bank, a.last4 && `•••${a.last4}`].filter(Boolean).join(" · ")}</span>
      </span>
      <span className="shrink-0 text-right">
        <span className={cn("block font-semibold tabular-nums", (owed ? shown > 0 : a.balance < 0) ? "text-destructive" : "text-foreground")}>
          {owed ? t("accounts.owed", { amount: baht(shown) }) : baht(a.balance)}
        </span>
      </span>
    </button>
  )
}

function AccountDetail({ account: a, onChanged, onClose, fmtDate }: { account: Account; onChanged: () => Promise<unknown>; onClose: () => void; fmtDate: (d: Date | string) => string }) {
  const { t } = useLanguage()
  const owed = isLiability(a.kind)
  const [actual, setActual] = useState("")
  const [draft, setDraft] = useState<AccountDraft>({ name: a.name, kind: a.kind, bankCode: a.bankCode ?? "", last4: a.last4 ?? "", balance: "" })
  const { run, pendingKey } = useSingleFlight()

  const reconcile = (e: React.FormEvent) => {
    e.preventDefault()
    if (actual === "") return
    void run(async () => {
      const res = await reconcileAccount(a.id, Number(actual))
      if (res.success) { toast.success(t(res.adjusted ? "accounts.reconciled" : "accounts.already_match")); setActual(""); await onChanged() }
      else toast.error(t("common.something_wrong"))
    }, "reconcile")
  }
  const save = (e: React.FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const res = await updateAccount(a.id, draftPayload(draft))
      if (res.success) { toast.success(t("accounts.saved")); await onChanged() }
      else toast.error(t("common.something_wrong"))
    }, "save")
  }
  const makeDefault = () => run(async () => {
    const res = await setDefaultAccount(a.id)
    if (res.success) { toast.success(t("accounts.saved")); await onChanged() }
    else toast.error(t("common.something_wrong"))
  }, "default")
  const archive = (archived: boolean) => run(async () => {
    const res = await setAccountArchived(a.id, archived)
    if (res.success) { toast.success(t("accounts.saved")); onClose(); await onChanged() }
    else toast.error(t(res.error === "Default account" ? "accounts.default_cant_archive" : "common.something_wrong"))
  }, "archive")

  return (
    <div className="space-y-6">
      <DialogHeader>
        <DialogTitle>{a.name}</DialogTitle>
        <DialogDescription>
          {owed ? t("accounts.owed", { amount: baht(signedToEntered(a.kind, a.balance)) }) : baht(a.balance)}
          {a.openingDate && <span className="block text-xs">{t("accounts.since", { date: fmtDate(a.openingDate) })}</span>}
        </DialogDescription>
      </DialogHeader>

      {!a.archivedAt && (
        <form onSubmit={reconcile} className="space-y-2 rounded-2xl border border-primary/30 bg-primary/5 p-4">
          <p className="font-semibold text-foreground">{t("accounts.reconcile")}</p>
          <p className="text-xs text-muted-foreground">{t("accounts.reconcile_desc")}</p>
          <div className="flex gap-2">
            <Input type="number" inputMode="decimal" step="0.01" required value={actual} onChange={e => setActual(e.target.value)}
              placeholder={String(signedToEntered(a.kind, a.balance))} aria-label={t(owed ? "accounts.owed_now" : "accounts.reconcile")} className="bg-background" />
            <Button type="submit" loading={pendingKey === "reconcile"} className="shrink-0">{t("common.save")}</Button>
          </div>
        </form>
      )}

      <form onSubmit={save} className="space-y-4">
        <AccountFields value={draft} onChange={setDraft} />
        <Button type="submit" variant="outline" loading={pendingKey === "save"} className="w-full">{t("common.save")}</Button>
      </form>

      <div className="grid grid-cols-2 gap-2">
        {!a.isDefault && !a.archivedAt && (
          <Button variant="outline" loading={pendingKey === "default"} onClick={makeDefault}><Star className="mr-1.5 h-4 w-4" /> {t("accounts.make_default")}</Button>
        )}
        {a.archivedAt ? (
          <Button variant="outline" loading={pendingKey === "archive"} onClick={() => archive(false)}>{t("accounts.unarchive")}</Button>
        ) : !a.isDefault && (
          <Button variant="outline" loading={pendingKey === "archive"} onClick={() => archive(true)} className="text-destructive">{t("accounts.archive")}</Button>
        )}
      </div>
    </div>
  )
}
