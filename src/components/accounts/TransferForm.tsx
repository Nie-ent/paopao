"use client"

import { useState } from "react"
import { ArrowDown } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { useLanguage } from "@/contexts/LanguageContext"
import { useSingleFlight } from "@/hooks/use-single-flight"
import { createTransfer } from "@/features/accounts/actions"

export type AccountOption = { id: string; name: string; isDefault?: boolean }

// YYYY-MM-DD in the viewer's local time
const today = () => new Date().toLocaleDateString("en-CA")

/**
 * Moves money between two accounts (not income, not spending). Calls onSaved after a save.
 * initialTo / initialAmount / initialNote prefill it (paying a credit card: "จ่ายบัตร").
 */
export function TransferForm({ accounts, onSaved, initialFrom, initialTo, initialAmount, initialNote }: {
  accounts: AccountOption[]; onSaved: () => void; initialFrom?: string; initialTo?: string; initialAmount?: number; initialNote?: string
}) {
  const { t } = useLanguage()
  const first = initialFrom ?? accounts.find(a => a.isDefault)?.id ?? accounts[0]?.id ?? ""
  const [from, setFrom] = useState(first)
  const [to, setTo] = useState(initialTo && initialTo !== first ? initialTo : accounts.find(a => a.id !== first)?.id ?? "")
  const [amount, setAmount] = useState(initialAmount && initialAmount > 0 ? String(initialAmount) : "")
  const [date, setDate] = useState(today)
  const [note, setNote] = useState(initialNote ?? "")
  const { run, pending } = useSingleFlight()

  if (accounts.length < 2) return <p className="rounded-xl bg-muted/50 p-4 text-sm text-muted-foreground">{t("accounts.need_two")}</p>

  const options = accounts.map(a => ({ value: a.id, label: a.name }))
  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (from === to) { toast.error(t("accounts.transfer_same")); return }
    void run(async () => {
      const res = await createTransfer({ fromAccountId: from, toAccountId: to, amount, date, note })
      if (res.success) { toast.success(t("accounts.transfer_saved")); onSaved() }
      else toast.error(t("common.something_wrong"))
    })
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("accounts.transfer_desc")}</p>
      <div className="space-y-2">
        <span className="text-sm font-medium">{t("accounts.from")}</span>
        <Select aria-label={t("accounts.from")} className="h-10" value={from} onValueChange={setFrom} options={options} />
      </div>
      <div className="flex justify-center text-muted-foreground"><ArrowDown className="h-4 w-4" /></div>
      <div className="space-y-2">
        <span className="text-sm font-medium">{t("accounts.to")}</span>
        <Select aria-label={t("accounts.to")} className="h-10" value={to} onValueChange={setTo} options={options} />
      </div>
      <label className="block space-y-2">
        <span className="text-sm font-medium">{t("transactions.table.amount")}</span>
        <Input type="number" inputMode="decimal" step="0.01" min="0.01" required placeholder="0.00" value={amount} onChange={e => setAmount(e.target.value)} className="bg-background" />
      </label>
      <label className="block space-y-2">
        <span className="text-sm font-medium">{t("transactions.table.date")}</span>
        <Input type="date" required value={date} onChange={e => setDate(e.target.value)} className="bg-background" />
      </label>
      <label className="block space-y-2">
        <span className="text-sm font-medium">{t("transactions.table.notes")}</span>
        <Input maxLength={200} value={note} placeholder={t("transactions.notes_placeholder")} onChange={e => setNote(e.target.value)} className="bg-background" />
      </label>
      <Button type="submit" loading={pending} className="w-full">{t("accounts.transfer")}</Button>
    </form>
  )
}
