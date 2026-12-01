"use server"

import { redirect } from "next/navigation"
import { cookies } from "next/headers"
import prisma from "@/lib/db"
import { ensureDemoData } from "@/features/demo/seed"
import { verifySessionToken, SESSION_COOKIE } from "@/lib/session"
import { verifyLiffAccessToken } from "@/lib/line-login"
import { resolveLineId } from "@/lib/auth-user"
import { signInCookies, upsertLineUser } from "@/lib/line-user"
import { attachReferral, REFERRAL_COOKIE } from "@/lib/referral"
import { lineAddFriendUrl } from "@/lib/site"
import { lineClient } from "@/config/line"
import { logSecurityEvent } from "@/lib/security-log"

/**
 * Sign-in is LINE only: inside LINE through LIFF (this action), on the web through LINE Login
 * (/api/auth/line). Both verify the user with LINE; the client never chooses its own user id.
 */
export async function signInWithLiffAction(accessToken: string) {
  const profile = await verifyLiffAccessToken(accessToken)
  if (!profile) {
    await logSecurityEvent("line_login_failed", { detail: "LIFF token ไม่ผ่านการตรวจกับ LINE" })
    return redirect("/login?error=line_failed")
  }

  const user = await upsertLineUser({ userId: profile.userId, name: profile.displayName, picture: profile.pictureUrl ?? null })
  const signIn = await signInCookies(user)
  if (!signIn) return redirect("/login?error=line_not_configured")

  const cookieStore = await cookies()
  // Signed up through a friend's invite link: link the new account (no-op for existing ones)
  const refCode = cookieStore.get(REFERRAL_COOKIE)?.value
  let attached = false
  if (refCode) {
    attached = (await attachReferral(user, refCode).catch(e => { console.error("[referral] attach", e); return null })) === "ATTACHED"
    cookieStore.delete(REFERRAL_COOKIE)
  }
  for (const c of signIn) cookieStore.set(c.name, c.value, c.options)
  cookieStore.delete("demo_mode_bypass")
  // A friend who came through an invite link uses PaoPao by chatting with the LINE OA: if they
  // haven't added it yet, open "Add friend" (their Pro trial has already started)
  if (attached && !(await isLineOaFriend(profile.userId))) redirect(lineAddFriendUrl())
  redirect(user.hasAcceptedPDPA ? "/" : "/pdpa")
}

export async function signInAsDemo() {
  await ensureDemoData()
  const cookieStore = await cookies()
  cookieStore.set("demo_mode_bypass", "true", { maxAge: 60 * 60 * 24 * 7, path: '/' })
  cookieStore.set("pdpa_accepted", "true", { maxAge: 60 * 60 * 24 * 7, path: '/' })
  redirect("/")
}

export async function signOut() {
  const cookieStore = await cookies()
  cookieStore.delete("demo_mode_bypass")
  cookieStore.delete(SESSION_COOKIE)
  cookieStore.delete("pdpa_accepted")
  redirect("/login")
}

export async function acceptPDPA() {
  const userObj = await getUser()
  const cookieStore = await cookies()

  if (!userObj || userObj.id === "demo") {
    cookieStore.set("pdpa_accepted", "true", { maxAge: 60 * 60 * 24 * 30, path: '/' })
    redirect("/")
  }

  // Recorded for the user of the verified session
  const lineId = resolveLineId(userObj)
  // New users go on to the short, skippable first-run setup (payday, accounts, how to use LINE).
  // Existing users also land here when the PDPA cookie expires or on a new device: they go home.
  let next = "/"
  if (lineId) {
    try {
      const before = await prisma.user.findUnique({ where: { lineId }, select: { hasAcceptedPDPA: true, onboardedAt: true } })
      await prisma.user.update({ where: { lineId }, data: { hasAcceptedPDPA: true } })
      if (before && !before.hasAcceptedPDPA && !before.onboardedAt) next = "/setup"
    } catch (error) {
      console.error("Failed to update PDPA acceptance:", error)
    }
  }

  cookieStore.set("pdpa_accepted", "true", { maxAge: 60 * 60 * 24 * 30, path: '/' })
  redirect(next)
}

/** The signed-in identity: a signed LINE session, or the shared demo account. Null otherwise. */
export async function getUser() {
  const cookieStore = await cookies()

  // A missing, forged or expired session cookie is ignored
  const lineId = await verifySessionToken(cookieStore.get(SESSION_COOKIE)?.value)
  if (lineId) {
    return { id: lineId, app_metadata: { provider: 'line' }, user_metadata: { provider_id: lineId } }
  }

  if (cookieStore.get("demo_mode_bypass")?.value === "true") {
    return { id: "demo", app_metadata: { provider: 'demo' } }
  }

  return null
}

/** Whether the user has added PaoPao's LINE OA (the Messaging API only returns friends' profiles). */
async function isLineOaFriend(lineUserId: string) {
  try {
    await lineClient.getProfile(lineUserId)
    return true
  } catch (e) {
    // 404: not a friend. Anything else (LINE down, no token): don't send them away
    return (e as { status?: number })?.status !== 404
  }
}
