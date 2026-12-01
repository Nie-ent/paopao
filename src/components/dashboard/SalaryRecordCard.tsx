"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useLanguage } from "@/contexts/LanguageContext"
import { useSingleFlight } from "@/hooks/use-single-flight"
import { dismissSalaryCard, recordSalary } from "@/features/salary/actions"
import { baht } from "@/components/dashboard/Overview"

/**
 * "บันทึกเงินเดือนรอบนี้ ฿X": records this cycle's salary in one tap (amount editable; default
 * account, Salary category). Shown from payday until it's recorded; "not now" hides it for the cycle.
 */
export function SalaryRecordCard({ amount, onDone }: { amount: number; onDone: () => void }) {
  const { t } = useLanguage()
  const [value, setValue] = useState(String(amount))
  const [editing, setEditing] = useState(false)
  const [hidden, setHidden] = useState(false)
  const { run, pending } = useSingleFlight()
  if (hidden) return null

  const record = () => run(async () => {
    const res = await recordSalary(value)
    if (res.success) { setHidden(true); toast.success(t("salary.recorded")); onDone() }
    else if (res.error === "Already recorded") { setHidden(true); toast.info(t("salary.already")); onDone() }
    else toast.error(t(res.error === "Invalid" ? "salary.invalid" : "common.something_wrong"))
  })
  const dismiss = () => {
    setHidden(true)
    dismissSalaryCard().then(onDone).catch(() => {})
  }

  const shown = Number(value.replace(/[,\s฿]/g, ""))
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0">
        <p className="font-semibold text-foreground">💰 {t("salary.card_title", { amount: Number.isFinite(shown) && shown > 0 ? baht(shown) : "" })}</p>
        <p className="text-xs text-muted-foreground">{t("salary.card_why")}</p>
        {editing && (
          <Input aria-label={t("salary.amount")} inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} className="mt-2 h-9 w-40" autoFocus />
        )}
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        <Button size="sm" loading={pending} onClick={record} className="rounded-xl">{t("salary.record")}</Button>
        {!editing && <Button size="sm" variant="outline" onClick={() => setEditing(true)} className="rounded-xl">{t("salary.edit_amount")}</Button>}
        <Button size="sm" variant="ghost" onClick={dismiss} disabled={pending} className="rounded-xl text-muted-foreground">{t("salary.not_now")}</Button>
      </div>
    </div>
  )
}
