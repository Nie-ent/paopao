"use client"

import { useState } from "react"
import { Plus } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { baht } from "@/components/dashboard/Overview"
import { useLanguage } from "@/contexts/LanguageContext"
import { useSingleFlight } from "@/hooks/use-single-flight"
import { cancelInstallmentPlan, convertToInstallments, createInstallmentPlan, payOffInstallmentPlan } from "@/features/installments/actions"
import { EXPENSE_CATEGORIES } from "@/lib/categories"
import { MAX_MONTHS, MIN_MONTHS, installmentAmount, isValidPlanAmounts } from "@/lib/installments"
import { cn } from "@/lib/utils"

// YYYY-MM-DD in the viewer's local time
const today = () => new Date().toLocaleDateString("en-CA")

export type PlanView = {
  id: string; name: string; total: number; months: number; posted: number; left: number; perInstallment: number
  nextOn: Date | string | null; endsOn: Date | string; closedAt: Date | string | null
}
export type CardCredit = { limit: number | null; unbilled: number; available: number | null }

/** The card's limit and the credit still free (after what is owed and installments not yet billed). */
export function CardCreditLine({ credit, onSetLimit }: { credit: CardCredit; onSetLimit: () => void }) {
  const { t } = useLanguage()
  if (credit.limit == null) {
    return <button type="button" onClick={onSetLimit} className="text-left text-xs font-medium text-primary hover:underline">{t("cards.set_limit")}</button>
  }
  const over = (credit.available ?? 0) < 0
  return (
    <div className="flex items-baseline justify-between gap-2 text-sm">
      <span className="min-w-0 text-muted-foreground">
        {t("cards.available")}
        <span className="block truncate text-[11px]">{t("cards.limit_of", { amount: baht(credit.limit) })}{credit.unbilled > 0 ? ` · ${t("cards.unbilled", { amount: baht(credit.unbilled) })}` : ""}</span>
      </span>
      <span className={cn("shrink-0 font-semibold tabular-nums", over ? "text-destructive" : "text-foreground")}>
        {over ? t("cards.over_limit", { amount: baht(-(credit.available ?? 0)) }) : baht(credit.available ?? 0)}
      </span>
    </div>
  )
}

/** A card's installment plans: paid n/N, left, next and last billing; pay off or cancel; add one. */
export function CardPlans({ plans, onAdd, onChanged, fmtMonth }: {
  plans: PlanView[]; onAdd: () => void; onChanged: () => Promise<unknown>; fmtMonth: (d: Date | string) => string
}) {
  const { t } = useLanguage()
  const [confirm, setConfirm] = useState<{ id: string; kind: "payoff" | "cancel" } | null>(null)
  const { run, pendingKey } = useSingleFlight()

  const act = (id: string, kind: "payoff" | "cancel") => run(async () => {
    const res = kind === "payoff" ? await payOffInstallmentPlan(id) : await cancelInstallmentPlan(id)
    setConfirm(null)
    if ("success" in res) { toast.success(t(kind === "payoff" ? "inst.paid_off" : "inst.cancelled")); await onChanged() }
    else toast.error(t("common.something_wrong"))
  }, id)

  return (
    <div className="space-y-2">
      {plans.length > 0 && <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t("inst.title")}</p>}
      {plans.map(p => (
        <div key={p.id} className={cn("rounded-xl bg-muted/50 p-3", p.closedAt && "opacity-60")}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate text-sm font-medium text-foreground">{p.name}</span>
            <span className="shrink-0 text-sm font-semibold tabular-nums">{p.closedAt ? t("inst.closed") : t("inst.left", { amount: baht(p.left) })}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {[t("inst.progress", { n: p.posted, total: p.months }), t("inst.per_installment", { amount: baht(p.perInstallment) }),
              p.nextOn && t("inst.next", { date: fmtMonth(p.nextOn) }), !p.closedAt && t("inst.ends", { date: fmtMonth(p.endsOn) })].filter(Boolean).join(" · ")}
          </p>
          {!p.closedAt && (
            confirm?.id === p.id ? (
              <div className="mt-2 space-y-2">
                <p className="text-xs text-foreground">{confirm.kind === "payoff" ? t("inst.pay_off_confirm", { amount: baht(p.left) }) : t("inst.cancel_confirm")}</p>
                <div className="flex gap-2">
                  <Button size="sm" variant={confirm.kind === "cancel" ? "destructive" : "default"} loading={pendingKey === p.id} onClick={() => act(p.id, confirm.kind)}>
                    {t(confirm.kind === "payoff" ? "inst.pay_off" : "inst.cancel")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
                </div>
              </div>
            ) : (
              <div className="mt-2 flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setConfirm({ id: p.id, kind: "payoff" })}>{t("inst.pay_off")}</Button>
                <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setConfirm({ id: p.id, kind: "cancel" })}>{t("inst.cancel")}</Button>
              </div>
            )
          )}
        </div>
      ))}
      <button type="button" onClick={onAdd} className="flex items-center gap-1 text-xs font-medium text-primary hover:underline">
        <Plus className="h-3.5 w-3.5" /> {t("inst.add")}
      </button>
    </div>
  )
}

/**
 * The plan form. "add": a new plan on `card` (name, price, purchase day, category, terms).
 * "convert": an existing card purchase (`transaction`) split into installments (terms only).
 */
export function InstallmentForm({ card, transaction, onSaved }: {
  card: { id: string; statementDay: number | null }
  transaction?: { id: string; amount: number; note: string | null }
  onSaved: () => void
}) {
  const { t, tc } = useLanguage()
  const convert = !!transaction
  const [name, setName] = useState(transaction?.note ?? "")
  const [principal, setPrincipal] = useState(transaction ? String(transaction.amount) : "")
  const [purchaseDate, setPurchaseDate] = useState(today)
  const [category, setCategory] = useState("Shopping")
  const [months, setMonths] = useState("10")
  const [fee, setFee] = useState("")
  // Empty = the usual first billing (the purchase's statement close, or the purchase day)
  const [firstBilled, setFirstBilled] = useState("")
  const { run, pending } = useSingleFlight()

  const amounts = { principal: Number(principal), fee: Number(fee || 0), months: Number(months) }
  const valid = isValidPlanAmounts(amounts)
  const firstBilledDay = !firstBilled ? null : card.statementDay ? `${firstBilled}-01` : firstBilled

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!valid) { toast.error(t("inst.invalid")); return }
    void run(async () => {
      const terms = { months: amounts.months, fee: amounts.fee, firstBilled: firstBilledDay }
      const res = convert
        ? await convertToInstallments(transaction.id, { ...terms, name })
        : await createInstallmentPlan({ ...terms, cardAccountId: card.id, name, principal: amounts.principal, purchaseDate, category })
      if ("success" in res) { toast.success(t("inst.saved")); onSaved() }
      else toast.error(t(res.error === "Bad first billing" ? "inst.bad_first" : res.error === "Not a card purchase" ? "inst.not_card" : "common.something_wrong"))
    })
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      {convert && <p className="text-sm text-muted-foreground">{t("inst.convert_desc")}</p>}
      <label className="block space-y-2">
        <span className="text-sm font-medium">{t("inst.name")}</span>
        <Input required={!convert} maxLength={60} value={name} placeholder={t("inst.name_placeholder")} onChange={e => setName(e.target.value)} className="bg-background" />
      </label>
      {!convert && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-2">
              <span className="text-sm font-medium">{t("inst.principal")}</span>
              <Input type="number" inputMode="decimal" step="0.01" min="0.01" required placeholder="0.00" value={principal} onChange={e => setPrincipal(e.target.value)} className="bg-background" />
            </label>
            <label className="block space-y-2">
              <span className="text-sm font-medium">{t("inst.purchase_date")}</span>
              <Input type="date" required value={purchaseDate} onChange={e => setPurchaseDate(e.target.value)} className="bg-background" />
            </label>
          </div>
          <div className="space-y-2">
            <span className="text-sm font-medium">{t("transactions.table.category")}</span>
            <Select aria-label={t("transactions.table.category")} className="h-10" value={category} onValueChange={setCategory}
              options={EXPENSE_CATEGORIES.map(c => ({ value: c, label: tc(c) }))} />
          </div>
        </>
      )}
      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-2">
          <span className="text-sm font-medium">{t("inst.months")}</span>
          <Input type="number" inputMode="numeric" min={MIN_MONTHS} max={MAX_MONTHS} step={1} required value={months} onChange={e => setMonths(e.target.value)} className="bg-background" />
        </label>
        <label className="block space-y-2">
          <span className="text-sm font-medium">{t("inst.fee")}</span>
          <Input type="number" inputMode="decimal" min={0} step="0.01" placeholder="0.00" value={fee} onChange={e => setFee(e.target.value)} className="bg-background" />
        </label>
      </div>
      <label className="block space-y-2">
        <span className="text-sm font-medium">{t("inst.first_billed")}</span>
        <Input type={card.statementDay ? "month" : "date"} value={firstBilled} onChange={e => setFirstBilled(e.target.value)} className="bg-background" />
        <span className="block text-xs text-muted-foreground">
          {card.statementDay ? t("inst.first_billed_hint_cycle", { day: card.statementDay }) : t("inst.first_billed_hint")}
        </span>
      </label>
      {valid && (
        <p className="rounded-xl bg-primary/5 p-3 text-sm text-foreground">
          {t("inst.per_installment", { amount: baht(installmentAmount(amounts, 1)) })} · {t("inst.months_count", { months: amounts.months })}
        </p>
      )}
      <Button type="submit" loading={pending} className="w-full">{t(convert ? "inst.convert" : "inst.add")}</Button>
    </form>
  )
}
