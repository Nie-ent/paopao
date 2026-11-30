/**
 * Server side of the bill-splitting page (/split/[billId], opened from a group's bill card in LINE).
 * The viewer proves who they are with their LIFF access token, and must be a member of the group
 * the bill belongs to. They need no PaoPao account.
 */
import { z } from "zod"
import prisma from "@/lib/db"
import { verifyLiffAccessToken } from "@/lib/line-login"
import { debtsFor, GROUP_LIMITS, slipCovers, splitBill } from "@/lib/group-split"
import { isValidAmount } from "@/lib/money"
import { startOfBangkokDay } from "@/lib/dates"
import { verifySlipImage } from "@/lib/slip-verify"
import { readSlipImage, saveSlipImage } from "@/lib/slip-storage"
import { fetchMemberProfile, reopenDebt } from "@/services/group.service"
import { isPaymentQr, maskPromptPay, payQr } from "@/lib/emv-qr"
import { trackFeature } from "@/lib/feature-events"

export class SplitError extends Error {
  constructor(
    public code: "UNAUTHORIZED" | "NOT_FOUND" | "NOT_MEMBER" | "FORBIDDEN" | "INVALID" | "CLOSED" | "HAS_PAYMENTS" | "NO_PARTICIPANTS"
      | "NOT_A_SLIP" | "SLIP_PENDING" | "SLIP_USED" | "SLIP_LIMIT" | "NO_DEBT",
    public status: number,
  ) {
    super(code)
  }
}

/** The viewer's LINE user id, after checking the bill exists and they are in its group. */
export async function authorize(accessToken: string | null, billId: string) {
  const profile = accessToken ? await verifyLiffAccessToken(accessToken) : null
  if (!profile) throw new SplitError("UNAUTHORIZED", 401)
  const bill = await prisma.groupBill.findUnique({ where: { id: billId }, include: { group: true } })
  if (!bill) throw new SplitError("NOT_FOUND", 404)

  const known = await prisma.groupMember.findUnique({ where: { groupId_lineUserId: { groupId: bill.groupId, lineUserId: profile.userId } } })
  if (!known) {
    // Not seen in this group yet: LINE answers the member-profile call only for current members
    const member = await fetchMemberProfile(bill.group, profile.userId)
    if (!member) throw new SplitError("NOT_MEMBER", 403)
  }
  // The page polls, so only write when the name or picture changed
  if (known && known.displayName === profile.displayName && known.pictureUrl === (profile.pictureUrl ?? null)) return { me: profile.userId, bill }
  await prisma.groupMember.upsert({
    where: { groupId_lineUserId: { groupId: bill.groupId, lineUserId: profile.userId } },
    create: { groupId: bill.groupId, lineUserId: profile.userId, displayName: profile.displayName, pictureUrl: profile.pictureUrl ?? null },
    update: { displayName: profile.displayName, pictureUrl: profile.pictureUrl ?? null },
  })
  return { me: profile.userId, bill }
}

/** Everything the page shows. */
export async function billView(billId: string, me: string) {
  const bill = await prisma.groupBill.findUniqueOrThrow({
    where: { id: billId },
    include: { items: { orderBy: { position: "asc" }, include: { claims: true } }, debts: { orderBy: { createdAt: "asc" } } },
  })
  const members = await prisma.groupMember.findMany({ where: { groupId: bill.groupId }, orderBy: { displayName: "asc" } })
  const items = bill.items.map(i => ({
    id: i.id, name: i.name, amount: i.amount, discount: i.discount, quantity: i.quantity,
    claims: i.claims.map(c => ({ userId: c.lineUserId, units: c.units })),
  }))
  const split = splitBill(items, bill)
  // The payer's payment details reach only people who owe them, as a QR for their own amount
  const myDebt = bill.debts.find(d => d.debtorId === me && (d.status === "OPEN" || d.status === "CLAIMED"))
  const payee = myDebt ? await prisma.linePayee.findUnique({ where: { lineUserId: bill.paidBy } }) : null
  const mine = await prisma.linePayee.findUnique({ where: { lineUserId: me } })

  return {
    me,
    canEdit: me === bill.createdBy || me === bill.paidBy,
    bill: {
      id: bill.id, title: bill.title, status: bill.status, paidBy: bill.paidBy, createdBy: bill.createdBy,
      serviceCharge: bill.serviceCharge, vat: bill.vat, discount: bill.discount, printedTotal: bill.printedTotal, items,
    },
    members: members.map(m => ({ lineUserId: m.lineUserId, displayName: m.displayName, pictureUrl: m.pictureUrl })),
    split: {
      shares: Object.fromEntries(split.shares), unclaimed: split.unclaimed, leftover: split.leftover,
      subtotal: split.subtotal, itemsNet: split.itemsNet, total: split.total, adjustment: split.adjustment,
    },
    debts: bill.debts.map(d => {
      // Only the two people a debt is between see its slip details
      const party = me === d.debtorId || me === d.creditorId
      return {
        id: d.id, debtorId: d.debtorId, creditorId: d.creditorId, amount: d.amount, status: d.status,
        slipAmount: party ? d.slipAmount : null, hasSlip: party && !!d.slipPath, verified: party && !!d.slipRef,
      }
    }),
    /** What I scan to pay what I owe on this bill (null when I owe nothing or the payer set no way to pay) */
    payQr: myDebt && payee ? payQr(payee, myDebt.amount) : null,
    /** How I get paid, for my own settings (my own data only) */
    myPayout: mine?.promptPayId ? { kind: "promptpay" as const, label: maskPromptPay(mine.promptPayId) }
      : mine?.qrPayload ? { kind: "qr" as const, payload: mine.qrPayload, withAmount: isPaymentQr(mine.qrPayload) }
        : null,
  }
}

export type BillView = Awaited<ReturnType<typeof billView>>

const amount = z.number().refine(n => n === 0 || isValidAmount(n))
const ActionSchema = z.discriminatedUnion("action", [
  /** How many units of the item the viewer had; 0 removes their claim */
  z.object({ action: z.literal("claim"), itemId: z.string().uuid(), units: z.number().int().min(0).max(999) }),
  z.object({ action: z.literal("setPaidBy"), lineUserId: z.string().min(1).max(64) }),
  z.object({
    action: z.literal("edit"),
    title: z.string().trim().min(1).max(60),
    serviceCharge: amount, vat: amount, discount: amount,
    /** Grand total on the receipt; 0 = not known (shares then add up to items + extras) */
    printedTotal: amount,
    items: z.array(z.object({
      id: z.string().uuid().optional(), name: z.string().trim().min(1).max(80), amount: z.number().refine(isValidAmount),
      discount: amount, quantity: z.number().int().min(1).max(999),
    })).min(1).max(GROUP_LIMITS.maxItems),
  }),
  z.object({ action: z.literal("close") }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("cancel") }),
  /** Thai mobile (10 digits), national/tax ID (13) or e-wallet (15) */
  z.object({ action: z.literal("setPromptPay"), promptPayId: z.string().transform(s => s.replace(/[\s-]/g, "")).refine(s => /^(0\d{9}|\d{13}|\d{15})$/.test(s)) }),
  /** Text of the user's own payment QR, decoded from their photo in the browser */
  z.object({ action: z.literal("setPayQr"), payload: z.string().trim().min(8).max(512) }),
  z.object({ action: z.literal("clearPayout") }),
  /** Debtor: I paid in cash / without a slip (the creditor confirms) */
  z.object({ action: z.literal("reportCash"), debtId: z.string().uuid() }),
  /** Creditor: yes, I got it */
  z.object({ action: z.literal("confirmDebt"), debtId: z.string().uuid() }),
  /** Creditor: I didn't get it (undoes a slip too) */
  z.object({ action: z.literal("rejectDebt"), debtId: z.string().uuid() }),
])

export async function applyAction(billId: string, me: string, body: unknown) {
  const parsed = ActionSchema.safeParse(body)
  if (!parsed.success) throw new SplitError("INVALID", 400)
  const input = parsed.data
  const bill = await prisma.groupBill.findUniqueOrThrow({ where: { id: billId }, include: { debts: true } })
  const canEdit = me === bill.createdBy || me === bill.paidBy
  const requireEdit = () => { if (!canEdit) throw new SplitError("FORBIDDEN", 403) }
  const requireOpen = () => { if (bill.status !== "OPEN") throw new SplitError("CLOSED", 409) }

  switch (input.action) {
    case "claim": {
      requireOpen()
      const item = await prisma.groupBillItem.findFirst({ where: { id: input.itemId, billId } })
      if (!item) throw new SplitError("NOT_FOUND", 404)
      const units = Math.min(input.units, item.quantity)
      if (units > 0) {
        await trackFeature("group_claim", { source: "group", lineUserId: me })
        await prisma.groupBillClaim.upsert({ where: { itemId_lineUserId: { itemId: item.id, lineUserId: me } }, create: { itemId: item.id, lineUserId: me, units }, update: { units } })
      } else {
        await prisma.groupBillClaim.deleteMany({ where: { itemId: item.id, lineUserId: me } })
      }
      break
    }
    case "setPaidBy": {
      requireEdit(); requireOpen()
      const member = await prisma.groupMember.findUnique({ where: { groupId_lineUserId: { groupId: bill.groupId, lineUserId: input.lineUserId } } })
      if (!member) throw new SplitError("INVALID", 400)
      await prisma.groupBill.update({ where: { id: billId }, data: { paidBy: input.lineUserId } })
      break
    }
    case "edit": {
      requireEdit(); requireOpen()
      const existing = await prisma.groupBillItem.findMany({ where: { billId }, select: { id: true } })
      const keep = new Set(input.items.flatMap(i => (i.id ? [i.id] : [])))
      if ([...keep].some(id => !existing.some(e => e.id === id))) throw new SplitError("INVALID", 400)
      await prisma.$transaction([
        prisma.groupBillItem.deleteMany({ where: { billId, id: { notIn: [...keep] } } }),
        ...input.items.map((i, position) => i.id
          ? prisma.groupBillItem.update({ where: { id: i.id }, data: { name: i.name, amount: i.amount, discount: i.discount, quantity: i.quantity, position } })
          : prisma.groupBillItem.create({ data: { billId, name: i.name, amount: i.amount, discount: i.discount, quantity: i.quantity, position } })),
        // A smaller quantity caps what people already claimed
        ...input.items.flatMap(i => (i.id ? [prisma.groupBillClaim.updateMany({ where: { itemId: i.id, units: { gt: i.quantity } }, data: { units: i.quantity } })] : [])),
        prisma.groupBill.update({
          where: { id: billId },
          data: { title: input.title, serviceCharge: input.serviceCharge, vat: input.vat, discount: input.discount, printedTotal: input.printedTotal || null },
        }),
      ])
      break
    }
    case "close": {
      requireEdit(); requireOpen()
      const items = await prisma.groupBillItem.findMany({ where: { billId }, include: { claims: true } })
      const { shares } = splitBill(items.map(i => ({
        id: i.id, amount: i.amount, discount: i.discount, quantity: i.quantity, claims: i.claims.map(c => ({ userId: c.lineUserId, units: c.units })),
      })), bill)
      if (shares.size === 0) throw new SplitError("NO_PARTICIPANTS", 409)
      const debts = debtsFor(shares, bill.paidBy)
      await prisma.$transaction(async tx => {
        const { count } = await tx.groupBill.updateMany({ where: { id: billId, status: "OPEN" }, data: { status: "CLOSED", closedAt: new Date() } })
        if (count === 0) throw new SplitError("CLOSED", 409)
        await tx.groupDebt.createMany({ data: debts.map(d => ({ groupId: bill.groupId, billId, debtorId: d.debtorId, creditorId: bill.paidBy, amount: d.amount })) })
      })
      await trackFeature("group_close", { source: "group", lineUserId: me })
      break
    }
    case "reopen": {
      requireEdit()
      if (bill.status !== "CLOSED") throw new SplitError("INVALID", 400)
      // Once someone has paid, changing the bill would leave their payment pointing at old numbers
      if (bill.debts.some(d => d.status === "PAID" || d.status === "CLAIMED")) throw new SplitError("HAS_PAYMENTS", 409)
      await prisma.$transaction([
        prisma.groupDebt.deleteMany({ where: { billId } }),
        prisma.groupBill.update({ where: { id: billId }, data: { status: "OPEN", closedAt: null } }),
      ])
      break
    }
    case "cancel": {
      requireEdit()
      if (bill.debts.some(d => d.status === "PAID" || d.status === "CLAIMED")) throw new SplitError("HAS_PAYMENTS", 409)
      await prisma.$transaction([
        prisma.groupDebt.deleteMany({ where: { billId } }),
        prisma.groupBill.update({ where: { id: billId }, data: { status: "CANCELLED" } }),
      ])
      break
    }
    // One way to get paid at a time: setting one clears the other
    case "setPromptPay": {
      await trackFeature("group_payout", { source: "group", lineUserId: me })
      const data = { promptPayId: input.promptPayId, qrPayload: null }
      await prisma.linePayee.upsert({ where: { lineUserId: me }, create: { lineUserId: me, ...data }, update: data })
      break
    }
    case "setPayQr": {
      await trackFeature("group_payout", { source: "group", lineUserId: me })
      const data = { promptPayId: null, qrPayload: input.payload }
      await prisma.linePayee.upsert({ where: { lineUserId: me }, create: { lineUserId: me, ...data }, update: data })
      break
    }
    case "clearPayout": {
      await prisma.linePayee.updateMany({ where: { lineUserId: me }, data: { promptPayId: null, qrPayload: null } })
      break
    }
    case "reportCash": {
      const debt = bill.debts.find(d => d.id === input.debtId)
      if (!debt) throw new SplitError("NOT_FOUND", 404)
      if (debt.debtorId !== me) throw new SplitError("FORBIDDEN", 403)
      if (debt.status !== "OPEN") throw new SplitError("INVALID", 400)
      await prisma.groupDebt.update({ where: { id: debt.id }, data: { status: "CLAIMED", reportedAt: new Date(), announcedAt: null } })
      await trackFeature("group_paid_claim", { source: "group", lineUserId: me })
      break
    }
    case "confirmDebt": {
      const debt = bill.debts.find(d => d.id === input.debtId)
      if (!debt) throw new SplitError("NOT_FOUND", 404)
      if (debt.creditorId !== me) throw new SplitError("FORBIDDEN", 403)
      if (debt.status !== "OPEN" && debt.status !== "CLAIMED") throw new SplitError("INVALID", 400)
      await prisma.groupDebt.update({ where: { id: debt.id }, data: { status: "PAID", paidAt: new Date() } })
      break
    }
    case "rejectDebt": {
      const debt = bill.debts.find(d => d.id === input.debtId)
      if (!debt) throw new SplitError("NOT_FOUND", 404)
      if (debt.creditorId !== me) throw new SplitError("FORBIDDEN", 403)
      if (debt.status !== "CLAIMED" && debt.status !== "PAID") throw new SplitError("INVALID", 400)
      await reopenDebt(debt)
      break
    }
  }
  return billView(billId, me)
}

/** Largest slip photo accepted (the page shrinks photos well below this before sending) */
export const MAX_SLIP_BYTES = 3 * 1024 * 1024

/**
 * The debtor sends their transfer slip from the bill page. It is checked with the bank: an amount
 * that covers the debt (up to ฿1 over) pays it; anything else, or a check that can't be done right
 * now, waits for the creditor to confirm with the slip in front of them. The image is kept so both
 * of them can see it. The page then posts "โอนแล้ว …" into the group and the bot answers.
 */
export async function submitSlip(billId: string, me: string, image: Buffer, contentType: string) {
  if (image.length === 0 || image.length > MAX_SLIP_BYTES || !/^image\/(jpeg|png|webp)$/.test(contentType)) throw new SplitError("INVALID", 400)
  const bill = await prisma.groupBill.findUniqueOrThrow({ where: { id: billId }, include: { debts: true } })
  if (bill.status !== "CLOSED") throw new SplitError("INVALID", 400)
  const debt = bill.debts.find(d => d.debtorId === me && (d.status === "OPEN" || d.status === "CLAIMED"))
  if (!debt) throw new SplitError("NO_DEBT", 409)

  const checks = await prisma.groupUsageEvent.count({ where: { groupId: bill.groupId, kind: "slip_check", createdAt: { gte: startOfBangkokDay() } } })
  if (checks >= GROUP_LIMITS.slipChecksPerDay) throw new SplitError("SLIP_LIMIT", 429)
  await prisma.groupUsageEvent.create({ data: { groupId: bill.groupId, kind: "slip_check", lineUserId: me } })

  const slip = await verifySlipImage(image, contentType)
  if (!slip.ok && slip.reason === "NOT_A_SLIP") throw new SplitError("NOT_A_SLIP", 422)
  if (!slip.ok && slip.reason === "PENDING") throw new SplitError("SLIP_PENDING", 409)
  if (slip.ok && await prisma.groupDebt.count({ where: { slipRef: slip.transRef, id: { not: debt.id } } }) > 0) throw new SplitError("SLIP_USED", 409)

  const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg"
  const slipPath = await saveSlipImage(`${bill.groupId}/${debt.id}-${Date.now()}.${ext}`, image, contentType)
  const paid = slip.ok && slipCovers(debt.amount, slip.amount)
  await prisma.groupDebt.update({
    where: { id: debt.id },
    data: {
      status: paid ? "PAID" : "CLAIMED",
      paidAt: paid ? new Date() : null,
      slipRef: slip.ok ? slip.transRef : null,
      slipAmount: slip.ok ? slip.amount : null,
      slipPath: slipPath ?? debt.slipPath,
      reportedAt: new Date(),
      announcedAt: null,
    },
  })
  await trackFeature(paid ? "group_slip_paid" : "group_slip_liff", { source: "group", lineUserId: me })
  return {
    outcome: paid ? "paid" as const : slip.ok ? "mismatch" as const : "unverified" as const,
    slipAmount: slip.ok ? slip.amount : null,
    view: await billView(billId, me),
  }
}

/** A debt's slip image, for its debtor or creditor only. */
export async function slipImage(billId: string, me: string, debtId: string) {
  const debt = await prisma.groupDebt.findFirst({ where: { id: debtId, billId } })
  if (!debt?.slipPath) throw new SplitError("NOT_FOUND", 404)
  if (me !== debt.debtorId && me !== debt.creditorId) throw new SplitError("FORBIDDEN", 403)
  const image = await readSlipImage(debt.slipPath)
  if (!image) throw new SplitError("NOT_FOUND", 404)
  return image
}
