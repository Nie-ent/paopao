"use client"

import { Banknote, CreditCard, Landmark, Smartphone } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { useLanguage } from "@/contexts/LanguageContext"
import { ACCOUNT_KINDS, ACCOUNT_NAME_MAX, BANKS, isLiability, type AccountKind } from "@/lib/accounts"

/** What the add/edit form and the setup rows hold; balance is as the person reads it (owed, for a card) */
export type AccountDraft = { name: string; kind: AccountKind; bankCode: string; last4: string; balance: string; statementDay?: string; dueDay?: string; creditLimit?: string }

export const emptyDraft = (name = "", kind: AccountKind = "BANK"): AccountDraft => ({ name, kind, bankCode: "", last4: "", balance: "", statementDay: "", dueDay: "", creditLimit: "" })

// A typed day of the month (1–31), or null when empty or not a day
const cardDay = (s: string | undefined) => {
  const n = Number(s)
  return s && Number.isInteger(n) && n >= 1 && n <= 31 ? n : null
}

// A typed positive amount, or null when empty or not a number
const positiveAmount = (s: string | undefined) => {
  const n = Number(s)
  return s && Number.isFinite(n) && n > 0 ? n : null
}

export const KIND_ICONS: Record<AccountKind, React.ElementType> = { BANK: Landmark, CASH: Banknote, EWALLET: Smartphone, CREDIT_CARD: CreditCard }

/** The draft as the server actions take it */
export function draftPayload(d: AccountDraft) {
  const card = d.kind === "CREDIT_CARD"
  return {
    name: d.name.trim(), kind: d.kind, bankCode: d.bankCode || null, last4: d.last4 || null, balance: Number(d.balance || 0),
    statementDay: card ? cardDay(d.statementDay) : null, dueDay: card ? cardDay(d.dueDay) : null,
    creditLimit: card ? positiveAmount(d.creditLimit) : null,
  }
}

/** Name, type, bank, last 4 digits and (optionally) today's balance of one account. */
export function AccountFields({ value, onChange, withBalance, compact }: {
  value: AccountDraft; onChange: (next: AccountDraft) => void; withBalance?: boolean; compact?: boolean
}) {
  const { t, language } = useLanguage()
  const set = (patch: Partial<AccountDraft>) => onChange({ ...value, ...patch })
  const showBank = value.kind === "BANK" || value.kind === "CREDIT_CARD"
  return (
    <div className={compact ? "grid grid-cols-2 gap-2" : "space-y-4"}>
      <label className={compact ? "col-span-2 space-y-1" : "block space-y-2"}>
        {!compact && <span className="text-sm font-medium">{t("accounts.name")}</span>}
        <Input required maxLength={ACCOUNT_NAME_MAX} value={value.name} placeholder={t("accounts.name_placeholder")} aria-label={t("accounts.name")}
          onChange={e => set({ name: e.target.value })} className="bg-background" />
      </label>
      <div className={compact ? "space-y-1" : "space-y-2"}>
        {!compact && <span className="text-sm font-medium">{t("accounts.kind")}</span>}
        <Select aria-label={t("accounts.kind")} className="h-10" value={value.kind} onValueChange={v => set({ kind: v as AccountKind })}
          options={ACCOUNT_KINDS.map(k => ({ value: k, label: t(`accounts.kind.${k}`) }))} />
      </div>
      {showBank ? (
        <div className={compact ? "space-y-1" : "space-y-2"}>
          {!compact && <span className="text-sm font-medium">{t("accounts.bank")}</span>}
          <Select aria-label={t("accounts.bank")} className="h-10" value={value.bankCode || "NONE"} onValueChange={v => set({ bankCode: v === "NONE" ? "" : v })}
            options={[{ value: "NONE", label: t("accounts.bank_none") }, ...BANKS.map(b => ({ value: b.code, label: language === "th" ? b.th : b.en }))]} />
        </div>
      ) : compact ? <div /> : null}
      {showBank && !compact && (
        <label className="block space-y-2">
          <span className="text-sm font-medium">{t("accounts.last4")}</span>
          <Input inputMode="numeric" maxLength={30} value={value.last4} placeholder="1234" onChange={e => set({ last4: e.target.value })} className="bg-background" />
        </label>
      )}
      {value.kind === "CREDIT_CARD" && !compact && (
        <div className="space-y-1.5">
          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-2">
              <span className="text-sm font-medium">{t("cards.statement_day")}</span>
              <Input type="number" inputMode="numeric" min={1} max={31} step={1} value={value.statementDay ?? ""} placeholder="25"
                onChange={e => set({ statementDay: e.target.value })} className="bg-background" />
            </label>
            <label className="block space-y-2">
              <span className="text-sm font-medium">{t("cards.due_day")}</span>
              <Input type="number" inputMode="numeric" min={1} max={31} step={1} value={value.dueDay ?? ""} placeholder="15"
                onChange={e => set({ dueDay: e.target.value })} className="bg-background" />
            </label>
          </div>
          <span className="block text-xs text-muted-foreground">{t("cards.days_hint")}</span>
          <label className="block space-y-2 pt-2.5">
            <span className="text-sm font-medium">{t("cards.limit")}</span>
            <Input type="number" inputMode="decimal" min={0} step="0.01" value={value.creditLimit ?? ""} placeholder="50000"
              onChange={e => set({ creditLimit: e.target.value })} className="bg-background" />
          </label>
        </div>
      )}
      {withBalance && (
        <label className={compact ? "col-span-2 space-y-1" : "block space-y-2"}>
          {!compact && <span className="text-sm font-medium">{t(isLiability(value.kind) ? "accounts.owed_now" : "accounts.balance_now")}</span>}
          <Input type="number" inputMode="decimal" step="0.01" value={value.balance} placeholder={compact ? t(isLiability(value.kind) ? "accounts.owed_now" : "accounts.balance_now") : "0.00"}
            aria-label={t(isLiability(value.kind) ? "accounts.owed_now" : "accounts.balance_now")}
            onChange={e => set({ balance: e.target.value })} className="bg-background" />
          {!compact && <span className="block text-xs text-muted-foreground">{t("accounts.balance_hint")}</span>}
        </label>
      )}
    </div>
  )
}
