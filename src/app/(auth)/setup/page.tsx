"use client"

import React, { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { motion } from "framer-motion"
import { Camera, MessageCircle, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { LanguageToggle } from "@/components/layouts/LanguageToggle"
import { PaydaySetting } from "@/components/settings/PaydaySetting"
import { SalarySetting } from "@/components/settings/SalarySetting"
import { AccountFields, draftPayload, emptyDraft, type AccountDraft } from "@/components/accounts/AccountFields"
import { completeOnboarding, getSetupState, setupAccounts } from "@/features/accounts/actions"
import { useLanguage } from "@/contexts/LanguageContext"
import { useSingleFlight } from "@/hooks/use-single-flight"
import { DEFAULT_ACCOUNT_NAME, MAX_ACCOUNTS } from "@/lib/accounts"
import { lineAddFriendUrl } from "@/lib/site"

const STEPS = 3

/**
 * First-run setup after PDPA, every step skippable: payday → accounts with today's balance (one bank
 * account prefilled) → how to record in LINE → dashboard. Existing users never see it; the dashboard
 * offers "ตั้งยอดเงินจริง" instead.
 */
export default function SetupPage() {
  const { t } = useLanguage()
  const router = useRouter()
  const [step, setStep] = useState(0)
  const [defaultName, setDefaultName] = useState(DEFAULT_ACCOUNT_NAME)
  const [rows, setRows] = useState<AccountDraft[]>([emptyDraft(DEFAULT_ACCOUNT_NAME)])
  // Saved once: going back and on again doesn't create the extra accounts a second time
  const [saved, setSaved] = useState(false)
  const { run, pending } = useSingleFlight()

  useEffect(() => {
    getSetupState().then(s => {
      if (!s) return
      setDefaultName(s.defaultName)
      setRows(r => (r.length === 1 && r[0].name === DEFAULT_ACCOUNT_NAME ? [{ ...r[0], name: s.defaultName }] : r))
    }).catch(() => {})
  }, [])

  const finish = () => run(async () => {
    await completeOnboarding().catch(() => null)
    router.replace("/")
  })

  // Saves the accounts unless the step was left as it came (one untouched row, no balance)
  const saveAccounts = () => run(async () => {
    const untouched = rows.length === 1 && rows[0].balance === "" && rows[0].name.trim() === defaultName && rows[0].kind === "BANK" && !rows[0].bankCode
    if (!untouched && !saved) {
      if (rows.some(r => !r.name.trim())) { toast.error(t("accounts.name")); return }
      const res = await setupAccounts(rows.map(draftPayload))
      if (!res.success) { toast.error(t("common.something_wrong")); return }
      setSaved(true)
    }
    setStep(2)
  })

  const setRow = (i: number, next: AccountDraft) => setRows(rs => rs.map((r, j) => (j === i ? next : r)))

  return (
    <div className="relative flex min-h-[100dvh] items-start justify-center overflow-hidden bg-background px-3 py-6 sm:items-center sm:px-4 sm:py-10">
      <div className="pointer-events-none absolute left-0 top-0 h-1/2 w-full bg-primary/10 blur-[100px]" />
      <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }}
        className="relative z-10 flex w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-border/50 bg-card shadow-2xl">
        <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/30 px-4 py-3">
          <LanguageToggle />
          <span className="text-xs text-muted-foreground">{t("setup.step", { n: step + 1, total: STEPS })}</span>
          <button type="button" onClick={finish} disabled={pending} className="rounded-lg px-2 py-1 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground">
            {t("setup.skip")}
          </button>
        </div>
        <div className="flex gap-1.5 px-4 pt-4" aria-hidden>
          {Array.from({ length: STEPS }, (_, i) => <span key={i} className={`h-1.5 flex-1 rounded-full ${i <= step ? "bg-primary" : "bg-muted"}`} />)}
        </div>

        <div className="space-y-5 p-4 sm:p-6">
          {step === 0 && (
            <>
              <div>
                <p className="text-sm font-medium text-primary">{t("setup.welcome")}</p>
                <h1 className="mt-1 text-2xl font-bold text-foreground">{t("setup.payday.title")}</h1>
                <p className="mt-1 text-sm text-muted-foreground">{t("setup.payday.desc")}</p>
              </div>
              <div className="space-y-4 rounded-xl border border-border/60 p-4"><PaydaySetting /><SalarySetting /></div>
              <Button className="h-11 w-full" onClick={() => setStep(1)}>{t("setup.next")}</Button>
            </>
          )}

          {step === 1 && (
            <>
              <div>
                <h1 className="text-2xl font-bold text-foreground">{t("setup.accounts.title")}</h1>
                <p className="mt-1 text-sm text-muted-foreground">{t("setup.accounts.desc")}</p>
              </div>
              {saved && <p className="rounded-xl bg-emerald-500/10 px-3 py-2 text-sm text-emerald-700 dark:text-emerald-300">✓ {t("accounts.saved")}</p>}
              <div className={`space-y-3 ${saved ? "pointer-events-none opacity-60" : ""}`}>
                {rows.map((r, i) => (
                  <div key={i} className="relative rounded-xl border border-border/60 p-3">
                    <AccountFields compact withBalance value={r} onChange={next => setRow(i, next)} />
                    {i > 0 && (
                      <button type="button" onClick={() => setRows(rs => rs.filter((_, j) => j !== i))} aria-label={t("setup.accounts.remove")}
                        className="absolute -right-2 -top-2 rounded-full border border-border bg-card p-1 text-muted-foreground shadow-sm hover:text-destructive">
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
                {rows.length < MAX_ACCOUNTS && (
                  <button type="button" onClick={() => setRows(rs => [...rs, emptyDraft("", "CASH")])}
                    className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-border py-2.5 text-sm font-medium text-primary hover:bg-primary/5">
                    <Plus className="h-4 w-4" /> {t("setup.accounts.add")}
                  </button>
                )}
                <p className="text-xs text-muted-foreground">{t("accounts.balance_hint")}</p>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" className="h-11" onClick={() => setStep(0)}>{t("setup.back")}</Button>
                <Button className="h-11" loading={pending} onClick={saveAccounts}>{t("setup.next")}</Button>
              </div>
            </>
          )}

          {step === 2 && (
            <>
              <h1 className="text-2xl font-bold text-foreground">{t("setup.line.title")}</h1>
              <div className="space-y-3">
                <div className="flex items-start gap-3 rounded-xl bg-muted/40 p-4">
                  <MessageCircle className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
                  <p className="text-sm text-foreground">{t("setup.line.type")}</p>
                </div>
                <div className="flex items-start gap-3 rounded-xl bg-muted/40 p-4">
                  <Camera className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
                  <p className="text-sm text-foreground">{t("setup.line.slip")}</p>
                </div>
                <a href={lineAddFriendUrl()} target="_blank" rel="noopener noreferrer"
                  className="flex h-11 w-full items-center justify-center rounded-xl bg-[#06C755] text-sm font-semibold text-white hover:bg-[#05b34c]">
                  {t("setup.line.open")}
                </a>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" className="h-11" onClick={() => setStep(1)}>{t("setup.back")}</Button>
                <Button className="h-11" loading={pending} onClick={finish}>{t("setup.done")}</Button>
              </div>
            </>
          )}
        </div>
      </motion.div>
    </div>
  )
}
