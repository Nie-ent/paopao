"use client"

import { useEffect, useState } from "react"
import { toast } from "sonner"
import { Input } from "@/components/ui/input"
import { useLanguage } from "@/contexts/LanguageContext"
import { getSalarySetting, setMonthlySalary } from "@/features/salary/actions"
import { invalidateAll } from "@/lib/data-cache"

/**
 * Settings row (and the payday step of /setup): monthly take-home salary. Counted as expected income
 * until this cycle's salary is recorded; never recorded by itself (src/lib/salary.ts). Saved on blur.
 */
export function SalarySetting() {
  const { t } = useLanguage()
  const [value, setValue] = useState<string | null>(null)
  const [saved, setSaved] = useState("")

  useEffect(() => {
    getSalarySetting().then(s => {
      const v = s?.monthlySalary ? String(s.monthlySalary) : ""
      setValue(v); setSaved(v)
    }).catch(() => setValue(""))
  }, [])

  const save = async () => {
    if (value === null || value.trim() === saved) return
    const res = await setMonthlySalary(value.trim())
    if (res && "success" in res) {
      const v = res.monthlySalary ? String(res.monthlySalary) : ""
      setValue(v); setSaved(v)
      invalidateAll()
      toast.success(t(v ? "salary.saved" : "salary.cleared"))
    } else {
      toast.error(t("salary.invalid"))
    }
  }

  return (
    <div data-tour="salary" className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
      <div>
        <h4 className="font-medium text-foreground">{t("salary.setting_title")}</h4>
        <p className="text-sm text-muted-foreground">{t("salary.setting_desc")}</p>
      </div>
      {value !== null && (
        <div className="relative w-full shrink-0 sm:w-56">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">฿</span>
          <Input aria-label={t("salary.setting_title")} inputMode="decimal" placeholder={t("salary.placeholder")} className="pl-7"
            value={value} onChange={e => setValue(e.target.value)} onBlur={save}
            onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur() }} />
        </div>
      )}
    </div>
  )
}
