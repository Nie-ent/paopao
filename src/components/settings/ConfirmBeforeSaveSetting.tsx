"use client"

import { useEffect, useState } from "react"
import { toast } from "sonner"

import { useLanguage } from "@/contexts/LanguageContext"
import { setConfirmBeforeSave } from "@/features/settings/actions"
import { fetchProfileDataCached } from "@/lib/clientCache"
import { invalidateAll } from "@/lib/data-cache"

/**
 * Settings row: entries sent in LINE are saved at once with "edit / undo" on the reply (default),
 * or wait for a tap on "ยืนยันบันทึก" like before (src/lib/pending-entry.ts).
 */
export function ConfirmBeforeSaveSetting() {
  const { t } = useLanguage()
  const [on, setOn] = useState<boolean | null>(null)

  useEffect(() => {
    fetchProfileDataCached().then(u => { if (u) setOn(!!(u as { confirmBeforeSave?: boolean }).confirmBeforeSave) }).catch(() => {})
  }, [])

  const toggle = async () => {
    if (on === null) return
    const next = !on
    setOn(next)
    const res = await setConfirmBeforeSave(next)
    if (res?.success) {
      invalidateAll()
      toast.success(t(next ? "settings.confirm_on" : "settings.confirm_off"))
    } else {
      setOn(!next)
      toast.error(t("common.something_wrong"))
    }
  }

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <h4 className="font-medium text-foreground">{t("settings.confirm_title")}</h4>
        <p className="text-sm text-muted-foreground">{t("settings.confirm_desc")}</p>
      </div>
      {on !== null && (
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={t("settings.confirm_title")}
          onClick={toggle}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${on ? "bg-primary" : "bg-muted-foreground/30"}`}
        >
          <span className={`inline-block h-5 w-5 rounded-full bg-background shadow transition-transform ${on ? "translate-x-5" : "translate-x-0.5"}`} />
        </button>
      )}
    </div>
  )
}
