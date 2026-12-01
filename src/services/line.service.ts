import { lineClient, lineBlobClient } from "@/config/line";
import { setAiUser, withAiUser } from "@/lib/ai-usage";
import { handleGroupEvent, isGroupSource } from "@/services/group.service";
import { extractTransactionsFromText, extractTransactionFromImage, extractTransactionsFromImages, ExtractedTransaction } from "@/services/ai.service";
import prisma from "@/lib/db";
import { classifyByKeywords, quickParseTransaction } from "@/services/quick-parse";
import { FALLBACK_CATEGORY } from "@/lib/categories";
import { hashImage, normalizeReference } from "@/lib/slip";
import { Prisma, type User } from "@prisma/client";
import { bangkokDate, bangkokParts } from "@/lib/dates";
import { extendProExpiry, isProActive, LIMITS, planForAmount, PRO_PLANS, TRIAL_DAYS, type ProPlan } from "@/lib/subscription";
import { proPlanFor, verifySlipImage } from "@/lib/slip-verify";
import { startProTrial } from "@/lib/trial";
import { billReference, parseBillAnswer } from "@/lib/bills";
import { siteUrl } from "@/lib/site";
import { accountPickerMessage, alertDuplicateCard, askAmountMessage, budgetTone, categoryLabel, categoryPickerMessage, confirmCard, duplicateCard, inviteCard, loginCard, welcomeCard, proActivatedCard, recordedCard, savedCategoryPickerMessage, summaryCard, summaryPickerCard, upsellCard, type ReconcileOffer } from "@/lib/line-cards";
import { normalizeAmountText, parseAmountOnly } from "@/lib/amount-text";
import { AMOUNT_EDIT_TTL_MS, applyCaption, CAPTION_WINDOW_MS, canUndo, captionTarget, categoryChoices, decideEntryFlow, DRAFT_TTL_MS, editItem, encodeSavedAction, isCaptionText, parseDraftItems, parseEntryAction, parseSavedAction, typeForCategory, type DraftItem, type EntryAction, type SavedAction } from "@/lib/pending-entry";
import { buildSummary, isSummaryRequest, parseSummaryAnswer, summaryRange, type SummaryPeriod } from "@/lib/summary";
import { isTrialEligible } from "@/lib/subscription";
import type { messagingApi } from "@line/bot-sdk";
import { consumeDailyUsage } from "@/lib/usage";
import { isValidAmount } from "@/lib/money";
import { ensureReferralCode, isInviteRequest, referralSummary } from "@/lib/referral";
import { trackFeature } from "@/lib/feature-events";
import { alertCategory, alertNote, alertReference, bankOfText, isTransferText, looksLikeBankAlert, parseBankAlert, type BankAlert } from "@/lib/bank-alerts";
import { encodeReconcileAction, matchAccount, parseReconcileAction, type ReconcileAction } from "@/lib/bank-alerts/match";
import { accountContext, balanceAsOf, findDuplicateMovement, reconcileAt } from "@/lib/bank-alerts/db";
import { reconcileAdjustment } from "@/lib/accounts";

/**
 * Prepares the user entry in the DB.
 */
async function getOrCreateUser(lineId: string) {
  let user = await prisma.user.findUnique({ where: { lineId } });
  if (!user) {
    try {
      const profile = await lineClient.getProfile(lineId);
      user = await prisma.user.create({ data: { lineId, name: profile.displayName, avatarUrl: profile.pictureUrl } });
    } catch {
      user = await prisma.user.create({ data: { lineId, name: "LINE User" } });
    }
  } else {
    // If the user exists but lacks an avatar (or changed it), let's casually update it in the background if possible, but actually let's just do it on-the-fly to ensure it's fresh for Dashboard users
    try {
      const profile = await lineClient.getProfile(lineId);
      if (profile.pictureUrl && user.avatarUrl !== profile.pictureUrl) {
        user = await prisma.user.update({ where: { lineId }, data: { avatarUrl: profile.pictureUrl, name: profile.displayName } });
      }
    } catch {}
  }
  return user;
}

/**
 * Checks and resets AI quota if a new month has started.
 */
async function checkAndResetAiQuota<U extends Pick<User, "id" | "aiQuotaResetDate">>(user: U) {
  const now = new Date();
  if (!user.aiQuotaResetDate || now >= user.aiQuotaResetDate) {
    const { year, month } = bangkokParts(now);
    const nextMonth = bangkokDate(year, month + 1, 1);
    return await prisma.user.update({
      where: { id: user.id },
      data: {
        aiSlipsUsed: 0,
        aiQuotaResetDate: nextMonth
      }
    });
  }
  return user;
}

interface BatchQueue {
  buffers: Buffer[];
  replyToken: string;
  isProcessing: boolean;
}
const imageQueue = new Map<string, BatchQueue>();

/**
 * Handles incoming LINE Webhook events.
 */
/** AI calls made while handling the event are attributed to its user (src/lib/ai-usage.ts). */
/** A LINE webhook event, read loosely: each field is checked where it is used */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LineEvent = any;

export function handleLineEvent(event: LineEvent) {
  return withAiUser(null, () => handleEvent(event));
}

async function handleEvent(event: LineEvent) {
  // Groups and multi-person chats have their own features (bill splitting); never treat their chat as personal entries
  if (isGroupSource(event.source)) return handleGroupEvent(event);
  // Someone added PaoPao as a friend (or unblocked it): explain how to use it (a free reply)
  if (event.type === "follow" && event.source?.userId && event.replyToken) {
    const user = await getOrCreateUser(event.source.userId);
    const hasPaid = (await prisma.subscriptionPayment.count({ where: { userId: user.id } })) > 0;
    const card = welcomeCard({
      name: user.name,
      proUntil: isProActive(user) ? user.proExpiresAt : null,
      trialEligible: isTrialEligible(user, hasPaid),
      trialDays: TRIAL_DAYS,
      dashboardUrl: appUrl("/"),
    });
    return reply(event.replyToken, [card], card.altText);
  }
  if (event.type === "postback" && event.source?.userId && typeof event.postback?.data === "string") {
    const period = parseSummaryAnswer(event.postback.data);
    if (period) return handleSummaryAnswer(event.source.userId, event.replyToken, period);
    const entryAction = parseEntryAction(event.postback.data);
    if (entryAction) return handleEntryAction(event.source.userId, event.replyToken, entryAction);
    const savedAction = parseSavedAction(event.postback.data);
    if (savedAction) return handleSavedAction(event.source.userId, event.replyToken, savedAction);
    const reconcileAction = parseReconcileAction(event.postback.data);
    if (reconcileAction) return handleReconcileAction(event.source.userId, event.replyToken, reconcileAction);
    return handleBillAnswer(event.source.userId, event.replyToken, event.postback.data);
  }
  if (event.type !== "message" || !event.message || !event.source.userId) {
    return null;
  }

  const userId = event.source.userId;
  const messageEvent: LineEvent = event;
  let actualReplyToken = messageEvent.replyToken;

  try {
    const baseUser = await getOrCreateUser(userId);
    const user = await checkAndResetAiQuota(baseUser);
    setAiUser(user.id);
    
    // The user's own categories, offered to the AI alongside the built-in ones
    const userCategories = (await prisma.category.findMany({ where: { userId: user.id }, select: { name: true } })).map(c => c.name);

    let extractedDataArray: SlipTransaction[] = [];
    let duplicateNotice = "";
    let duplicateList: { date: Date; amount: number }[] = [];
    const slipNotices: string[] = [];
    let receiverMismatch = false;
    let captionReply: { caption: string; since: Date; wait: boolean } | null = null;

    if (messageEvent.message.type === "text") {
      const textMessage: LineEvent = messageEvent.message;
      const text = textMessage.text.trim().toLowerCase();

      // The user tapped "แก้ยอด" on a saved entry: a bare number now replaces that transaction's amount
      if (user.amountEditTarget) {
        const target = user.amountEditUntil && user.amountEditUntil > new Date() ? parseSavedAction(user.amountEditTarget) : null;
        await prisma.user.update({ where: { id: user.id }, data: { amountEditTarget: null, amountEditUntil: null } });
        const amount = parseAmountOnly(textMessage.text);
        if (target?.action === "amount" && amount) return applySavedAmount(user.id, actualReplyToken, target, amount);
        // Not a number: treat it as a new message below
      }

      // The user tapped "แก้ยอด" on a draft: a bare number now replaces that item's amount
      const awaiting = await openDraft(user.id);
      if (awaiting && awaiting.awaitingAmount != null) {
        const amount = parseAmountOnly(textMessage.text);
        await prisma.pendingEntry.update({ where: { id: awaiting.id }, data: { awaitingAmount: null } });
        const items = amount ? editItem(parseDraftItems(awaiting.items), awaiting.awaitingAmount, { amount }) : null;
        if (items) {
          await prisma.pendingEntry.update({ where: { id: awaiting.id }, data: { items } });
          return replyDraft(actualReplyToken, user.id, awaiting.id, items, noticesOf(awaiting.notices));
        }
        // Not a number: treat it as a new message below
      }
      
      if (text === "login" || text === "เข้าสู่ระบบ" || text === "รหัสผ่าน" || text === "dashboard") {
        const liffUrl = process.env.NEXT_PUBLIC_LIFF_ID 
          ? `https://liff.line.me/${process.env.NEXT_PUBLIC_LIFF_ID}` 
          : `${siteUrl()}/login`;

        // One-tap button inside LINE; on a computer the user signs in with LINE Login on the website
        return reply(actualReplyToken, [loginCard(liffUrl, `${siteUrl()}/login`)], `เปิดแดชบอร์ด: ${liffUrl}\nบนคอมพิวเตอร์ เข้า ${siteUrl()}/login แล้วกด "เข้าสู่ระบบด้วย LINE"`);
      }

      // "Invite friends": the user's own invite link with a share button (src/lib/referral.ts)
      if (isInviteRequest(text)) {
        await trackFeature("line_invite", { source: "line", userId: user.id });
        const code = await ensureReferralCode(user.id);
        const s = await referralSummary(user.id);
        const link = `${siteUrl()}/r/${code}`;
        return reply(actualReplyToken, [inviteCard({ link, rewarded: s.rewardedCount, maxRewards: s.maxRewards, rewardDays: s.rewardDays, friendTrialDays: s.friendTrialDays, qualifyDays: s.qualifyDays, qualifyWindowDays: s.qualifyWindowDays, progressUrl: appUrl("/subscription#invite"), shareUrl: process.env.NEXT_PUBLIC_LIFF_ID ? appUrl("/invite") : undefined })],
          `ชวนเพื่อน รับ Pro ฟรี ${s.rewardDays} วันต่อเพื่อน 1 คน (สูงสุด ${s.maxRewards} คน) ส่งลิงก์นี้ให้เพื่อน: ${link}`);
      }

      if (isSummaryRequest(text)) {
        await trackFeature("line_summary", { source: "line", userId: user.id });
        return reply(actualReplyToken, [summaryPickerCard()], `ดูสรุปรายรับรายจ่าย: แตะ "สรุปวันนี้" "สรุปเดือนนี้" หรือ "สรุปปีนี้" ด้านล่างได้เลยครับ`);
      }

      if (text === "ส่งสลิป") {
        // LINE permits camera/cameraRoll only in a quick reply, not a rich-menu
        // action. Once the image arrives, the normal image branch below enforces
        // the user's Free or Pro entitlement before doing any AI processing.
        return reply(actualReplyToken, [{
          type: "text",
          text: "ส่งสลิปได้เลยครับ เลือกถ่ายรูปใหม่หรือเลือกจากอัลบั้ม",
          quickReply: {
            items: [
              { type: "action", action: { type: "camera", label: "ถ่ายรูปสลิป" } },
              { type: "action", action: { type: "cameraRoll", label: "เลือกจากอัลบั้ม" } },
            ],
          },
        }], "ส่งสลิปได้เลยครับ เลือกถ่ายรูปใหม่หรือเลือกจากอัลบั้ม");
      }

      if (text === "ทดลองใช้" || text === "ทดลองใช้ pro" || text === "trial") {
        const expiresAt = await startProTrial(user.id);
        if (expiresAt) await trackFeature("trial_start", { source: "line", userId: user.id });
        if (!expiresAt) return replyText(actualReplyToken, "บัญชีนี้ใช้สิทธิ์ทดลองใช้ Pro ไปแล้ว หรือเป็น Pro อยู่ครับ ดูรายละเอียดแพ็กเกจ: " + subscriptionUrl());
        return reply(actualReplyToken, [proActivatedCard({ expiresAt, kind: "TRIAL", billsUrl: appUrl("/bills"), plansUrl: subscriptionUrl() })],
          `🎉 เริ่มทดลองใช้ PaoPao Pro ฟรี ${TRIAL_DAYS} วันแล้ว ใช้ได้ถึง ${bkkDate(expiresAt)}`);
      }

      // A bank notification copied from the bank's LINE account: recorded into the matching account,
      // checked against what is already recorded, with a one-tap balance fix (src/lib/bank-alerts)
      const receivedAt = new Date(Number(messageEvent.timestamp) || Date.now());
      const bankAlert = await handleBankAlertText(user, actualReplyToken, textMessage.text, userCategories, receivedAt);
      if (bankAlert.handled) return null;

      // "1,500", Thai digits and "1.5k" become plain numbers for the parser and the AI
      const cleanText = normalizeAmountText(textMessage.text.replace(/\n/g, ' '));

      // A slip, then "ค่าบะหมี่": the text says what the slip was for, so it becomes the slip's note
      // instead of a new entry with no amount. The slip may still be with the AI, so Pro users
      // (the only ones whose slips are read) wait for it a little before the text is read alone.
      if (isCaptionText(cleanText)) {
        const since = new Date((Number(messageEvent.timestamp) || Date.now()) - CAPTION_WINDOW_MS);
        captionReply = { caption: cleanText.trim(), since, wait: isProActive(user) };
        const captioned = await captionSlip(user.id, actualReplyToken, captionReply.caption, since, 0, !user.confirmBeforeSave);
        if (captioned) return captioned;
      }
      // Simple single-item messages are parsed without AI; anything else goes to the LLM
      const quick = bankAlert.extracted ? null : await quickParseTransaction(cleanText.trim(), user.id);
      if (bankAlert.extracted) {
        // Looked like a bank alert but the AI read something else: use what it read
        extractedDataArray.push(...bankAlert.extracted);
      } else if (quick) {
        console.info("[line] parsed without AI:", quick.category, quick.amount);
        extractedDataArray.push(quick);
        await trackFeature("line_entry_quick", { source: "line", userId: user.id });
      } else {
        const extracted = await extractTransactionsFromText(cleanText, userCategories);
        if (extracted.length) await trackFeature("line_entry_ai", { source: "line", userId: user.id });
        extractedDataArray.push(...extracted);
      }
    } 
    else if (messageEvent.message.type === "image") {
      const imageMessage: LineEvent = messageEvent.message;
      // Download the image stream from LINE
      const stream = await lineBlobClient.getMessageContent(imageMessage.id);
      
      // Convert stream to buffer
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      
      if (!imageQueue.has(userId)) {
        imageQueue.set(userId, { buffers: [], replyToken: actualReplyToken, isProcessing: false });
      }
      
      const userQueue = imageQueue.get(userId)!;
      userQueue.buffers.push(buffer);
      userQueue.replyToken = actualReplyToken;

      // Wait 1.0 second blockingly to allow other concurrent images to accumulate
      await new Promise(resolve => setTimeout(resolve, 1000));
      
      if (userQueue.isProcessing) {
        // Another concurrent request handled it
        return null;
      }
      userQueue.isProcessing = true;
      await trackFeature("line_slip", { source: "line", userId: user.id });
      
      const buffersToProcess = [...userQueue.buffers];
      actualReplyToken = userQueue.replyToken; // use the latest replyToken
      imageQueue.delete(userId);

      if (!isProActive(user)) {
        // The Free plan logs by typing. A photo can only be the Pro payment slip, which is checked
        // with the bank (no AI call); anything else gets the upgrade explanation.
        const result = await redeemProPaymentFromImages(user.id, buffersToProcess);
        if (result.kind === "reply") return reply(actualReplyToken, result.card ? [result.card] : [], result.text);
        if (result.kind === "receiver_mismatch") return replyText(actualReplyToken, RECEIVER_MISMATCH_NOTICE);
        const hasPaid = (await prisma.subscriptionPayment.count({ where: { userId: user.id } })) > 0;
        const wasOtherSlip = result.kind === "not_payment";
        return reply(actualReplyToken, [upsellCard({
          wasOtherSlip, trialEligible: isTrialEligible(user, hasPaid), trialDays: TRIAL_DAYS,
          monthly: PRO_PLANS.MONTHLY, yearlyThb: PRO_PLANS.YEARLY.priceThb, plansUrl: subscriptionUrl(),
        })], freePlanImageMessage(wasOtherSlip));
      }

      // Pro: fair-use cap on slips read by AI
      if (user.aiSlipsUsed + buffersToProcess.length > LIMITS.proSlipsPerMonth) {
        return replyText(actualReplyToken, `⚠️ เดือนนี้ส่งรูปสลิปครบ ${LIMITS.proSlipsPerMonth} ใบแล้ว (โควต้าการใช้งานที่เหมาะสมของ Pro) ระบบจะรีเซ็ตต้นเดือนหน้า ระหว่างนี้พิมพ์บันทึกได้ตามปกติครับ เช่น "กาแฟ 65"`);
      }

      const hashes = buffersToProcess.map(hashImage);
      let slips: SlipTransaction[] = [];
      if (buffersToProcess.length === 1) {
        const extracted = await extractTransactionFromImage(buffersToProcess[0], "image/jpeg", userCategories);
        if (extracted) slips = [{ ...extracted, reference: normalizeReference(extracted.referenceNo), slipHash: hashes[0] }];
      } else {
        const mappedImages = buffersToProcess.map(b => ({ buffer: b, mimeType: "image/jpeg" }));
        const extractedBatch = await extractTransactionsFromImages(mappedImages, userCategories);
        // The model returns slips in image order; only trust the image hash when the counts line up
        const aligned = extractedBatch.length === hashes.length;
        slips = extractedBatch.map((e, i) => ({ ...e, reference: normalizeReference(e.referenceNo), slipHash: aligned ? hashes[i] : null }));
      }
      // Every image read by AI counts toward the monthly cap, recorded or not
      await prisma.user.update({ where: { id: user.id }, data: { aiSlipsUsed: { increment: buffersToProcess.length } } });

      // The AI only hints that a slip renews Pro; the bank check decides. A slip that turns out not
      // to be a Pro payment is recorded like any other slip.
      if (slips.some(s => s.isSubscriptionPayment)) {
        const result = await redeemProPaymentFromImages(user.id, buffersToProcess);
        if (result.kind === "reply") return reply(actualReplyToken, result.card ? [result.card] : [], result.text);
        // A real transfer, so it is still recorded, but the user must know Pro wasn't renewed
        if (result.kind === "receiver_mismatch") { slipNotices.push(RECEIVER_MISMATCH_NOTICE); receiverMismatch = true; }
      }

      // The user's side of each slip (sender's bank and account digits) picks the account; else the default
      const { accounts } = await accountContext(user.id);
      slips = slips.map(slip => ({ ...slip, accountId: matchAccount(accounts, { bank: slip.accountBank, digits: slip.accountDigits }) }));

      const { fresh, duplicates } = await splitDuplicateSlips(user.id, slips);
      if (slips.length > 0 && fresh.length === 0) {
        return reply(actualReplyToken, [duplicateCard(duplicates)], duplicateSlipMessage(duplicates));
      }
      duplicateNotice = duplicates.length > 0 ? duplicateSlipMessage(duplicates) : "";
      duplicateList = duplicates;
      extractedDataArray.push(...fresh);
    } 
    else {
      return replyText(actualReplyToken, "ขออภัยครับ ตอนนี้ผมเข้าใจเฉพาะข้อความและภาพสลิปธนาคารเท่านั้นครับ 😅");
    }

    // Filter out logically invalid transactions (like 0 THB or negative) parsed by AI
    extractedDataArray = extractedDataArray.filter(d => d && isValidAmount(d.amount));

    if (extractedDataArray.length === 0 && captionReply?.wait) {
      const captioned = await captionSlip(user.id, actualReplyToken, captionReply.caption, captionReply.since, CAPTION_WAIT_MS, !user.confirmBeforeSave);
      if (captioned) return captioned;
    }

    if (extractedDataArray.length === 0) {
      return replyText(actualReplyToken, "ผมไม่สามารถอ่านจำนวนเงินที่ชัดเจนจากข้อความ/รูปภาพของคุณได้ รบกวนพิมพ์ให้ชัดเจนขึ้นหรือส่งสลิปมาอีกครั้งนะครับ! 🙏");
    }

    // Save straight away with edit/undo buttons on the reply, unless the user confirms every entry
    // or something needs a look first (src/lib/pending-entry.ts, decideEntryFlow)
    const flow = decideEntryFlow({
      confirmBeforeSave: !!user.confirmBeforeSave,
      itemCount: extractedDataArray.length,
      duplicates: duplicateList.length,
      receiverMismatch,
      uncertain: extractedDataArray.some(d => d.uncertain === true),
    });
    if (flow === "save") return recordAndReply(user.id, extractedDataArray, actualReplyToken, { notices: slipNotices, editable: true });

    // Show what was read and save only when the user confirms (or edits) it
    const notices = [...(duplicateNotice ? [duplicateNotice] : []), ...slipNotices];
    const draft = await addToDraft(user.id, extractedDataArray, notices);
    if (draft) return replyDraft(actualReplyToken, user.id, draft.id, draft.items, draft.notices);

    // No draft storage (e.g. the table isn't migrated yet): save straight away as before
    return recordAndReply(user.id, extractedDataArray, actualReplyToken, { duplicates: duplicateList, notices: slipNotices, duplicateNotice });


  } catch (caught) {
    console.error("Error processing line event:", caught);
    const error = caught as { message?: string; status?: number } | null;

    const errorMsg = error?.message?.toLowerCase() || "";
    if (error?.status === 429 || errorMsg.includes("429") || errorMsg.includes("quota") || errorMsg.includes("depleted") || errorMsg.includes("exhausted")) {
       console.error("AI quota exhausted: check the Gemini API billing in Google AI Studio");
       return replyText(actualReplyToken, "ระบบ AI ไม่ว่างชั่วคราว ลองใหม่อีกครั้งในอีกสักครู่ หรือพิมพ์ให้สั้นลง เช่น \"กาแฟ 65\" ครับ 🙏");
    }

    return replyText(actualReplyToken, "เกิดข้อผิดพลาดในระบบเซิร์ฟเวอร์ ไม่สามารถบันทึกข้อมูลของคุณได้ในขณะนี้ครับ 🙏");
  }
}

/**
 * Replies with cards (Flex messages). If LINE rejects them (e.g. a layout LINE doesn't accept),
 * falls back to the plain text so the user always gets an answer. A rejected request doesn't use
 * up the reply token.
 */
export async function reply(replyToken: string, messages: messagingApi.Message[], fallbackText: string) {
  if (messages.length === 0) return replyText(replyToken, fallbackText);
  try {
    await lineClient.replyMessage({ replyToken, messages });
  } catch (error) {
    const status = (error as { status?: number })?.status;
    console.error("Card reply failed, sending text instead:", status, (error as { body?: string })?.body ?? error);
    if (status === 400) await replyText(replyToken, fallbackText);
  }
}

/**
 * Helper to reply with a simple text message
 */
export async function replyText(replyToken: string, text: string) {
  try {
    await lineClient.replyMessage({
      replyToken: replyToken,
      messages: [
        {
          type: "text",
          text: text,
        },
      ],
    });
  } catch (error) {
    console.error("Error replying to LINE:", error);
  }
}

type SlipTransaction = ExtractedTransaction & {
  reference?: string | null;
  slipHash?: string | null;
  /** Matched account (null = the default account) */
  accountId?: string | null;
  /** ISO time it happened (bank alerts); absent = now */
  date?: string | null;
  /** Balance the bank alert showed after it */
  balance?: number | null;
};

/**
 * Writes the entries and replies with the "recorded" card (budget share of income included).
 * Called when the user confirms a draft, directly when no draft could be kept, and with
 * `editable` when an entry is saved without asking: the card then lists only what was written and
 * carries edit / undo buttons for those transactions.
 */
async function recordAndReply(
  userId: string,
  allItems: SlipTransaction[],
  replyToken: string,
  extras: { duplicates?: { date: Date; amount: number }[]; notices?: string[]; duplicateNotice?: string; editable?: boolean } = {},
) {
  const duplicateList = extras.duplicates ?? [];
  const slipNotices = extras.notices ?? [];
  const duplicateNotice = extras.duplicateNotice ?? "";
    // Fetch categories to map names to IDs
    const categories = await prisma.category.findMany({
      where: { OR: [{ userId: null }, { userId: userId }] }
    });

    const getCategoryId = (name: string, type: 'INCOME' | 'EXPENSE') => {
      const match = categories.find(c => c.name.toLowerCase() === name.toLowerCase());
      if (match) return match.id;
      const fallbackName = FALLBACK_CATEGORY[type];
      const fallback = categories.find(c => c.name === fallbackName);
      return fallback?.id || categories[0].id;
    };

    const savedIds: string[] = [];
    const savedItems: SlipTransaction[] = [];
    for (const data of allItems) {
      try {
        const created = await prisma.transaction.create({
          data: {
            userId: userId,
            type: data.type,
            amount: data.amount,
            categoryId: getCategoryId(data.category, data.type),
            note: data.note,
            reference: data.reference ?? null,
            slipHash: data.slipHash ?? null,
            accountId: data.accountId ?? null,
            ...(data.date ? { date: new Date(data.date) } : {}),
          },
          select: { id: true },
        });
        savedIds.push(created.id);
        savedItems.push(data);
      } catch (error) {
        // Same slip arriving twice at once: the unique index on reference/slipHash rejects the second
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      }
    }
    // Saved without asking: the card shows (and its buttons act on) exactly what was written
    const items = extras.editable ? savedItems : allItems;
    if (items.length === 0) return replyText(replyToken, "สลิปนี้เคยบันทึกไปแล้ว จึงไม่บันทึกซ้ำครับ");

    // Plain-text version, used as the fallback if LINE rejects the card
    let statusText = recordedText(items);
    if (duplicateNotice) statusText += `\n\n${duplicateNotice}`;
    for (const notice of slipNotices) statusText += `\n\n${notice}`;

    // This month's spending as a share of income (Bangkok month)
    let budgetRatio: number | null = null;
    try {
      const today = bangkokParts(new Date());
      const startOfMonth = bangkokDate(today.year, today.month, 1);
      const mtd = await prisma.transaction.groupBy({ by: ['type'], where: { userId: userId, date: { gte: startOfMonth } }, _sum: { amount: true } });
      const total = (type: string) => Number(mtd.find(t => t.type === type)?._sum.amount ?? 0);
      if (total("INCOME") > 0 && items.some(d => d.type === "EXPENSE")) {
        budgetRatio = (total("EXPENSE") / total("INCOME")) * 100;
        const tone = budgetTone(budgetRatio);
        if (tone) statusText += `\n\n${tone.message}`;
      }
    } catch (budgetError) {
      console.error("Failed to calculate budget ratio", budgetError);
    }

    const colorOf = (name: string) => categories.find(c => c.name.toLowerCase() === name.toLowerCase())?.color ?? null;
    // Accounts: shown (and changeable) once the user has more than one
    const ctx = await accountContext(userId);
    const many = ctx.accounts.length > 1;
    const reconcile = await reconcileOffer(userId, ctx, savedItems);
    if (reconcile) statusText += `\n\nธนาคารแจ้งยอดคงเหลือ ${bahtText(reconcile.balance)} ปรับยอด ${reconcile.accountName} ได้จากการ์ดนี้`;
    const card = recordedCard({
      items: items.map(d => ({ type: d.type, amount: d.amount, category: d.category, categoryColor: colorOf(d.category), note: d.note, account: many ? ctx.accountOf(d.accountId)?.name : null })),
      dashboardUrl: appUrl("/"),
      budgetRatio,
      duplicates: duplicateList,
      notices: slipNotices,
      savedIds: extras.editable ? savedIds : undefined,
      canChangeAccount: many,
      reconcile,
    });
    return reply(replyToken, [card], statusText);
}

/** Plain-text list of recorded entries (the fallback when LINE rejects a card) */
function recordedText(items: { type: "INCOME" | "EXPENSE"; amount: number; category: string; note?: string | null }[]) {
  if (items.length === 1) {
    const d = items[0];
    return `บันทึกรายการสำเร็จ ${d.type === "INCOME" ? "💵" : "💸"}\nยอดเงิน${d.type === "INCOME" ? "รับ" : "จ่าย"}: ฿${d.amount}\nหมวดหมู่: ${categoryLabel(d.category)}\nหมายเหตุ: ${d.note || "-"}`;
  }
  return `📝 บันทึกสำเร็จทั้งหมด ${items.length} รายการ:\n` +
    items.map((d, i) => `${i + 1}. ${d.type === "INCOME" ? "➕" : "➖"} ฿${d.amount} | ${categoryLabel(d.category)}`).join("\n");
}


const bahtText = (n: number) => `฿${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const bkkDate = (d: Date) => d.toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "2-digit", timeZone: "Asia/Bangkok" });

/** Splits slips into new ones and ones this user already recorded (same bank reference or same image). */
async function splitDuplicateSlips(userId: string, slips: SlipTransaction[]) {
  const refs = slips.map(s => s.reference).filter((r): r is string => !!r);
  const hashes = slips.map(s => s.slipHash).filter((h): h is string => !!h);
  if (refs.length === 0 && hashes.length === 0) return { fresh: slips, duplicates: [] };

  const existing = await prisma.transaction.findMany({
    where: { userId, OR: [{ reference: { in: refs } }, { slipHash: { in: hashes } }] },
    select: { reference: true, slipHash: true, date: true, amount: true },
  });
  const fresh: SlipTransaction[] = [];
  const duplicates: { date: Date; amount: number }[] = [];
  for (const slip of slips) {
    const match = existing.find(e => (slip.reference && e.reference === slip.reference) || (slip.slipHash && e.slipHash === slip.slipHash));
    if (match) duplicates.push({ date: match.date, amount: match.amount });
    else fresh.push(slip);
  }
  return { fresh, duplicates };
}

function duplicateSlipMessage(duplicates: { date: Date; amount: number }[]) {
  const lines = duplicates.map(d => `• ${bahtText(d.amount)} (บันทึกไว้เมื่อ ${bkkDate(d.date)})`).join("\n");
  return `⚠️ สลิปนี้เคยบันทึกไปแล้ว จึงไม่บันทึกซ้ำครับ\n${lines}`;
}

const subscriptionUrl = () => process.env.NEXT_PUBLIC_LIFF_ID
  ? `https://liff.line.me/${process.env.NEXT_PUBLIC_LIFF_ID}/subscription`
  : `${siteUrl()}/subscription`;

const appUrl = (path: string) => process.env.NEXT_PUBLIC_LIFF_ID
  ? `https://liff.line.me/${process.env.NEXT_PUBLIC_LIFF_ID}${path}`
  : `${siteUrl()}${path}`;

function freePlanImageMessage(wasOtherSlip: boolean) {
  const { MONTHLY, YEARLY } = PRO_PLANS;
  return [
    wasOtherSlip ? "สลิปนี้ไม่ใช่การชำระค่า PaoPao Pro ครับ" : null,
    `แพ็กเกจ Free บันทึกรายรับรายจ่ายด้วยการพิมพ์ เช่น "กาแฟ 65" หรือ "เงินเดือน 30000" ได้เลยครับ 📝`,
    `ส่งรูปสลิปให้บันทึกอัตโนมัติ บิลประจำที่เป๋าเป๋าถามให้ และสรุปการเงินทาง LINE เป็นฟีเจอร์ของ Pro (฿${MONTHLY.priceThb} / ${MONTHLY.days} วัน หรือ ฿${YEARLY.priceThb} / ปี)`,
    `ยังไม่เคยลอง? พิมพ์ "ทดลองใช้" เพื่อใช้ Pro ฟรี ${TRIAL_DAYS} วัน`,
    `อัปเกรด: โอนผ่านพร้อมเพย์ตามหน้านี้ แล้วส่งสลิปมาในแชทนี้ ${subscriptionUrl()}`,
  ].filter(Boolean).join("\n\n");
}

/** A tap on "สรุปวันนี้ / เดือนนี้ / ปีนี้": totals, a chart and top categories for that Bangkok period. */
async function handleSummaryAnswer(lineId: string, replyToken: string, period: SummaryPeriod) {
  const user = await prisma.user.findUnique({ where: { lineId } });
  const now = new Date();
  const transactions = user
    ? await prisma.transaction.findMany({
        where: { userId: user.id, date: summaryRange(period, now, user.payday) },
        select: { type: true, amount: true, date: true, category: { select: { name: true, color: true } } },
      })
    : [];
  const summary = buildSummary(period, transactions, now, user?.payday ?? null);
  const card = summaryCard(summary, appUrl("/"));
  return reply(replyToken, [card], card.altText);
}

/**
 * A tap on a recurring-bill quick reply. Records the bill as an expense (once per bill per day,
 * thanks to the unique reference) and remembers the amount for next time.
 */
async function handleBillAnswer(lineId: string, replyToken: string, data: string) {
  const answer = parseBillAnswer(data);
  if (!answer) return null;
  const user = await prisma.user.findUnique({ where: { lineId } });
  if (!user) return null;
  const bill = await prisma.recurringBill.findFirst({ where: { id: answer.billId, userId: user.id } });
  if (!bill) return replyText(replyToken, "ไม่พบรายการประจำนี้แล้ว อาจถูกลบไปครับ");
  if (!isProActive(user)) return replyText(replyToken, `บิลประจำเป็นฟีเจอร์ของ Pro ครับ ต่ออายุได้ที่ ${subscriptionUrl()}`);
  if (answer.kind === "other") return replyText(replyToken, `พิมพ์ยอดที่จ่ายได้เลยครับ เช่น "${bill.name} 920"`);

  const category = await prisma.category.findFirst({ where: { name: bill.category, OR: [{ userId: null }, { userId: user.id }] } })
    ?? await prisma.category.findFirst({ where: { name: FALLBACK_CATEGORY.EXPENSE, userId: null } });
  try {
    await prisma.transaction.create({
      data: { userId: user.id, type: "EXPENSE", amount: answer.amount, categoryId: category!.id, note: bill.name, reference: billReference(bill.id, answer.day) },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return replyText(replyToken, `บันทึก${bill.name}ของวันนี้ไปแล้วครับ ✅`);
    }
    throw error;
  }
  await prisma.recurringBill.update({ where: { id: bill.id }, data: { amount: answer.amount } });
  await trackFeature("line_bill_answer", { source: "line", userId: user.id });
  const card = recordedCard({ items: [{ type: "EXPENSE", amount: answer.amount, category: category!.name, categoryColor: category!.color, note: bill.name }], dashboardUrl: appUrl("/") });
  return reply(replyToken, [card], `บันทึกแล้ว ✅ ${bill.name} ${bahtText(answer.amount)}`);
}

type RedeemResult =
  | { kind: "reply"; text: string; card?: messagingApi.FlexMessage }
  /** The bank confirmed a transfer of exactly a plan price, but not to the account registered in EasySlip */
  | { kind: "receiver_mismatch" }
  | { kind: "not_payment" }
  | { kind: "not_slip" };

const RECEIVER_MISMATCH_NOTICE = "⚠️ ยอดตรงกับค่า Pro แต่ตรวจกับธนาคารแล้ว บัญชีผู้รับไม่ตรงกับบัญชีรับชำระของเป๋าเป๋า จึงยังไม่ได้เปิด/ต่ออายุ Pro ครับ\nถ้าโอนตาม QR ในหน้าแพ็กเกจแล้ว ทักแอดมินพร้อมสลิปนี้ได้เลย เราจะตรวจและเปิดให้ครับ";

/**
 * Looks for a Pro payment among the images by checking them with the bank (third-party slip
 * verification). Each check is metered per day so a stream of random photos can't run up the bill.
 */
async function redeemProPaymentFromImages(userId: string, images: Buffer[]): Promise<RedeemResult> {
  let sawOtherSlip = false;
  let receiverMismatch = false;
  for (const image of images.slice(0, 3)) {
    if (!await consumeDailyUsage(userId, "slip_verification", LIMITS.slipVerificationsPerDay)) {
      return { kind: "reply", text: `⚠️ วันนี้ส่งสลิปให้ตรวจสอบครบ ${LIMITS.slipVerificationsPerDay} ครั้งแล้ว ลองใหม่พรุ่งนี้ครับ` };
    }
    const result = await verifySlipImage(image);
    const plan = proPlanFor(result);
    if (plan && result.ok) return redeemVerifiedPayment(userId, result.transRef, result.amount, hashImage(image), plan);
    if (result.ok && planForAmount(result.amount)) {
      // Usually a setup problem: the PromptPay account isn't registered/linked in EasySlip
      console.warn(`Pro payment not credited: ฿${result.amount} to a receiver EasySlip didn't match (ref …${result.transRef.slice(-4)}). Check the bank account linked to the EasySlip branch.`);
      receiverMismatch = true;
      continue;
    }
    if (result.ok) { sawOtherSlip = true; continue; }
    if (result.reason === "NOT_CONFIGURED") {
      console.error("EASYSLIP_API_KEY is not set; Pro payments can't be verified.");
      return { kind: "reply", text: "⚠️ ระบบตรวจสอบสลิปยังไม่พร้อมใช้งาน กรุณาติดต่อแอดมินครับ" };
    }
    if (result.reason === "PENDING") return { kind: "reply", text: "⏳ ธนาคารยังไม่ยืนยันรายการนี้ รอประมาณ 5 นาทีแล้วส่งสลิปอีกครั้งครับ" };
    if (result.reason === "UNAVAILABLE") return { kind: "reply", text: "⚠️ ตรวจสอบสลิปกับธนาคารไม่สำเร็จชั่วคราว ลองส่งใหม่อีกครั้งในอีกสักครู่ครับ" };
  }
  return { kind: receiverMismatch ? "receiver_mismatch" : sawOtherSlip ? "not_payment" : "not_slip" };
}

/**
 * Records a bank-verified Pro payment and extends Pro by the plan's period (30 or 365 days). The bank reference is unique
 * across all users, so a slip (the user's own or someone else's) can only ever pay once.
 */
async function redeemVerifiedPayment(userId: string, transRef: string, amount: number, slipHash: string, plan: ProPlan): Promise<RedeemResult> {
  const reference = normalizeReference(transRef) ?? transRef.replace(/[\s-]/g, "").toUpperCase();
  const used = "⚠️ สลิปนี้ถูกใช้ชำระค่า Pro ไปแล้ว ไม่สามารถใช้ซ้ำได้ครับ";
  try {
    const expiresAt = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      if (await tx.subscriptionPayment.findFirst({ where: { OR: [{ reference }, { slipHash }] } })) return null;
      const current = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { proExpiresAt: true } });
      const proExpiresAt = extendProExpiry(current.proExpiresAt, new Date(), PRO_PLANS[plan].days);
      await tx.subscriptionPayment.create({ data: { userId, reference, slipHash, amount, plan } });
      await tx.user.update({ where: { id: userId }, data: { subscriptionTier: "PRO", proExpiresAt } });
      return proExpiresAt;
    });
    if (!expiresAt) return { kind: "reply", text: used };
    await trackFeature("line_pro_payment", { source: "line", userId });
    return {
      kind: "reply",
      text: `✅ ชำระเงินสำเร็จ! คุณใช้งาน PaoPao PRO ได้ถึงวันที่ ${bkkDate(expiresAt)} ขอบคุณที่สนับสนุนครับ 🎉`,
      card: proActivatedCard({ expiresAt, kind: plan, billsUrl: appUrl("/bills"), plansUrl: subscriptionUrl() }),
    };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { kind: "reply", text: used };
    throw error;
  }
}

// ---------- confirm before saving ----------

const noticesOf = (json: unknown) => (Array.isArray(json) ? json.filter((n): n is string => typeof n === "string") : []);

/** The user's unexpired draft, or null. Never throws, so a missing table only turns drafts off. */
async function openDraft(userId: string) {
  try {
    const draft = await prisma.pendingEntry.findUnique({ where: { userId } });
    return draft && draft.expiresAt > new Date() ? draft : null;
  } catch (error) {
    console.error("[line] drafts unavailable:", (error as Error)?.message);
    return null;
  }
}

/**
 * Adds what was just read to the user's open draft (or starts one), so several messages sent
 * before tapping confirm are saved together instead of the earlier ones being lost.
 * Returns null when drafts can't be stored, and the caller saves straight away.
 */
async function addToDraft(userId: string, entries: SlipTransaction[], notices: string[]) {
  const fresh: DraftItem[] = entries.map(e => ({
    type: e.type, amount: e.amount, category: e.category, note: e.note || null,
    reference: e.reference ?? null, slipHash: e.slipHash ?? null,
    ...(e.accountId ? { accountId: e.accountId } : {}),
    ...(e.date ? { date: e.date } : {}),
    ...(e.balance != null ? { balance: e.balance } : {}),
  }));
  try {
    const existing = await openDraft(userId);
    const previous = existing ? parseDraftItems(existing.items) : [];
    // A long-forgotten draft past the card's row limit is replaced rather than grown forever
    const items = previous.length + fresh.length <= 10 ? [...previous, ...fresh] : fresh;
    const allNotices = [...(existing && items.length > fresh.length ? noticesOf(existing.notices) : []), ...notices];
    const data = { items, notices: allNotices, awaitingAmount: null, expiresAt: new Date(Date.now() + DRAFT_TTL_MS) };
    const draft = await prisma.pendingEntry.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    return { id: draft.id, items, notices: allNotices };
  } catch (error) {
    console.error("[line] could not keep a draft, saving directly:", (error as Error)?.message);
    return null;
  }
}

/** How long a caption waits for the slip sent just before it to be read */
const CAPTION_WAIT_MS = 15_000;
const CAPTION_POLL_MS = 1_500;

/**
 * Puts `caption` on the latest slip in a draft updated since `since`, waiting up to `waitMs` for
 * one to appear. With `savedToo` (save-first users) a slip saved since `since` counts as well.
 * Replies with the updated card and returns true, or null when there's no slip.
 */
async function captionSlip(userId: string, replyToken: string, caption: string, since: Date, waitMs: number, savedToo = false) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const draft = await openDraft(userId);
    const items = draft && draft.updatedAt >= since ? parseDraftItems(draft.items) : [];
    const updated = applyCaption(items, caption, classifyByKeywords(caption));
    if (draft && updated) {
      await prisma.pendingEntry.update({ where: { id: draft.id }, data: { items: updated, awaitingAmount: null } });
      const slip = updated[captionTarget(updated)];
      await replyDraft(replyToken, userId, draft.id, updated, noticesOf(draft.notices),
        `📝 ใส่หมายเหตุ "${caption}" ให้สลิป ${bahtText(slip.amount)} แล้ว ตรวจแล้วกดยืนยันได้เลยครับ`);
      return true;
    }
    if (savedToo && await captionSavedSlip(userId, replyToken, caption, since)) return true;
    if (Date.now() + CAPTION_POLL_MS > deadline) return null;
    await new Promise(resolve => setTimeout(resolve, CAPTION_POLL_MS));
  }
}

/** The confirm card for a draft, with category colors, after an optional line of text */
async function replyDraft(replyToken: string, userId: string, draftId: string, items: DraftItem[], notices: string[], lead?: string) {
  const categories = await prisma.category.findMany({ where: { OR: [{ userId: null }, { userId }] }, select: { name: true, color: true } });
  const colorOf = (name: string) => categories.find(c => c.name.toLowerCase() === name.toLowerCase())?.color ?? null;
  const ctx = await accountContext(userId);
  const accountName = (i: DraftItem) => (ctx.accounts.length > 1 ? ctx.accountOf(i.accountId)?.name ?? null : null);
  const card = confirmCard({ draftId, items: items.map(i => ({ ...i, categoryColor: colorOf(i.category), accountName: accountName(i) })), notices });
  const fallback = `ตรวจสอบก่อนบันทึก:\n` + items.map((d, i) => `${i + 1}. ${d.type === "INCOME" ? "+" : "−"}${bahtText(d.amount)} ${categoryLabel(d.category)}${d.note ? ` (${d.note})` : ""}`).join("\n") +
    `\n\nแตะ "ยืนยันบันทึก" บนการ์ดเพื่อบันทึกครับ`;
  return reply(replyToken, lead ? [{ type: "text", text: lead }, card] : [card], lead ? `${lead}\n\n${fallback}` : fallback);
}

const DRAFT_GONE = "รายการนี้บันทึกหรือยกเลิกไปแล้ว หรือหมดเวลายืนยัน ส่งรายการใหม่ได้เลยครับ เช่น \"กาแฟ 65\"";

/** Buttons on the confirm card: save, cancel, change amount / category / income-expense */
async function handleEntryAction(lineUserId: string, replyToken: string, action: EntryAction) {
  const user = await prisma.user.findUnique({ where: { lineId: lineUserId }, select: { id: true } });
  if (!user) return replyText(replyToken, DRAFT_GONE);
  const draft = await openDraft(user.id);
  // Buttons on an older card (already saved, cancelled or replaced) do nothing
  if (!draft || draft.id !== action.draftId) return replyText(replyToken, DRAFT_GONE);
  const items = parseDraftItems(draft.items);
  const notices = noticesOf(draft.notices);

  if (action.action === "save" || action.action === "cancel") {
    // Deleting first makes a double tap save only once
    const { count } = await prisma.pendingEntry.deleteMany({ where: { id: draft.id } });
    if (count === 0) return replyText(replyToken, DRAFT_GONE);
    if (action.action === "cancel") return replyText(replyToken, "ยกเลิกแล้ว ไม่ได้บันทึกรายการนี้ครับ 👌");
    if (items.length === 0) return replyText(replyToken, DRAFT_GONE);
    return recordAndReply(user.id, items.map(i => ({ ...i, note: i.note ?? "" })), replyToken);
  }

  const item = items[action.index];
  if (!item) return replyText(replyToken, DRAFT_GONE);

  if (action.action === "amount") {
    await prisma.pendingEntry.update({ where: { id: draft.id }, data: { awaitingAmount: action.index } });
    // The next number goes to this draft, not to a saved entry whose "แก้ยอด" was tapped earlier
    await prisma.user.update({ where: { id: user.id }, data: { amountEditTarget: null, amountEditUntil: null } });
    return reply(replyToken, [askAmountMessage(item)], askAmountMessage(item).text);
  }

  const userCategories = (await prisma.category.findMany({ where: { userId: user.id }, select: { name: true } })).map(c => c.name);

  if (action.action === "pickCategory") {
    const message = categoryPickerMessage(draft.id, action.index, item, categoryChoices(item.type, userCategories, item.category));
    return reply(replyToken, [message], message.text);
  }

  let patch: Partial<DraftItem>;
  if (action.action === "setCategory") {
    const known = await prisma.category.findFirst({ where: { name: action.category, OR: [{ userId: null }, { userId: user.id }] }, select: { name: true } });
    if (!known) return replyText(replyToken, "ไม่พบหมวดนี้ ลองเลือกใหม่อีกครั้งครับ");
    patch = { category: known.name, type: typeForCategory(known.name, item.type) };
  } else {
    // Income ↔ expense: a built-in category of the old direction no longer fits
    const type = item.type === "INCOME" ? "EXPENSE" : "INCOME";
    patch = { type, category: typeForCategory(item.category, type) === type ? item.category : FALLBACK_CATEGORY[type] };
  }
  const updated = editItem(items, action.index, patch)!;
  await prisma.pendingEntry.update({ where: { id: draft.id }, data: { items: updated, awaitingAmount: null } });
  return replyDraft(replyToken, user.id, draft.id, updated, notices);
}

// ---------- save first, undo later ----------

const SAVED_GONE = "ไม่พบรายการนี้แล้ว อาจถูกยกเลิกหรือลบไปแล้วครับ";

const savedSelect = { id: true, type: true, amount: true, note: true, reference: true, slipHash: true, accountId: true, createdAt: true, category: { select: { name: true, color: true } } } as const;

/** The card's transactions that still exist and belong to this user, in the card's order */
async function savedTransactions(userId: string, ids: string[]) {
  const rows = await prisma.transaction.findMany({ where: { id: { in: ids }, userId }, select: savedSelect });
  return ids.map(id => rows.find(r => r.id === id)).filter((r): r is (typeof rows)[number] => !!r);
}

const asDraftItem = (t: Awaited<ReturnType<typeof savedTransactions>>[number]): DraftItem =>
  ({ type: t.type as DraftItem["type"], amount: t.amount, category: t.category.name, note: t.note, reference: t.reference, slipHash: t.slipHash });

/** A built-in category or one of the user's own, by exact name */
const findCategory = (userId: string, name: string) =>
  prisma.category.findFirst({ where: { name, OR: [{ userId: null }, { userId }] }, select: { id: true, name: true } });

/** The "saved" card again (after an edit), for the card's transactions that still exist */
async function replySaved(userId: string, replyToken: string, ids: string[], lead?: string) {
  const rows = await savedTransactions(userId, ids);
  if (rows.length === 0) return replyText(replyToken, SAVED_GONE);
  const ctx = await accountContext(userId);
  const many = ctx.accounts.length > 1;
  const items = rows.map(r => ({ type: r.type as DraftItem["type"], amount: r.amount, category: r.category.name, categoryColor: r.category.color, note: r.note, account: many ? ctx.accountOf(r.accountId)?.name : null }));
  const card = recordedCard({ items, dashboardUrl: appUrl("/"), savedIds: rows.map(r => r.id), canChangeAccount: many });
  const fallback = recordedText(items);
  return reply(replyToken, lead ? [{ type: "text", text: lead }, card] : [card], lead ? `${lead}\n\n${fallback}` : fallback);
}

/** The number typed after "แก้ยอด" on a saved entry */
async function applySavedAmount(userId: string, replyToken: string, target: Extract<SavedAction, { action: "amount" }>, amount: number) {
  const { count } = await prisma.transaction.updateMany({ where: { id: target.ids[target.index], userId }, data: { amount } });
  if (count === 0) return replyText(replyToken, SAVED_GONE);
  await trackFeature("line_entry_edit", { source: "line", userId });
  return replySaved(userId, replyToken, target.ids, `แก้ยอดเป็น ${bahtText(amount)} แล้วครับ ✓`);
}

/**
 * A slip saved since `since` gets the caption as its note (and the caption's category when it
 * names one). Replies with the saved card and returns true, or false when there's no such slip.
 */
async function captionSavedSlip(userId: string, replyToken: string, caption: string, since: Date) {
  const tx = await prisma.transaction.findFirst({
    where: {
      userId, createdAt: { gte: since },
      // Slips carry an image hash or a bank reference; bill answers' references start with BILL-
      OR: [{ slipHash: { not: null } }, { AND: [{ reference: { not: null } }, { NOT: { reference: { startsWith: "BILL-" } } }] }],
    },
    orderBy: { createdAt: "desc" },
    select: savedSelect,
  });
  if (!tx) return false;
  const item = asDraftItem(tx);
  const updated = applyCaption([item], caption, classifyByKeywords(caption))?.[0];
  if (!updated) return false;
  const category = updated.category !== item.category ? await findCategory(userId, updated.category) : null;
  await prisma.transaction.updateMany({ where: { id: tx.id, userId }, data: { note: updated.note, ...(category ? { categoryId: category.id } : {}) } });
  await replySaved(userId, replyToken, [tx.id], `📝 ใส่หมายเหตุ "${caption}" ให้สลิป ${bahtText(tx.amount)} แล้วครับ`);
  return true;
}

/**
 * Buttons on the "saved" card: undo (delete exactly those transactions, within 24 hours), change
 * the amount, the category or income ↔ expense of one of them. Every action is limited to the
 * tapping LINE user's own transactions.
 */
async function handleSavedAction(lineUserId: string, replyToken: string, action: SavedAction) {
  const user = await prisma.user.findUnique({ where: { lineId: lineUserId }, select: { id: true } });
  if (!user) return replyText(replyToken, SAVED_GONE);
  const rows = await savedTransactions(user.id, action.ids);

  if (action.action === "pickAccount" || action.action === "setAccount") {
    if (rows.length === 0) return replyText(replyToken, SAVED_GONE);
    const ctx = await accountContext(user.id);
    if (action.action === "pickAccount") {
      if (ctx.accounts.length < 2) return replyText(replyToken, `ตอนนี้มีบัญชีเดียวครับ เพิ่มบัญชีได้ที่ ${appUrl("/accounts")}`);
      const message = accountPickerMessage(rows.map(r => r.id), ctx.accounts, rows[0].accountId ?? ctx.defaultAccountId);
      return reply(replyToken, [message], message.text);
    }
    // Only one of the user's own live accounts
    const account = ctx.accounts.find(a => a.id === action.accountId);
    if (!account) return replyText(replyToken, "ไม่พบบัญชีนี้แล้ว อาจถูกเก็บหรือลบไปแล้วครับ");
    const { count } = await prisma.transaction.updateMany({ where: { id: { in: rows.map(r => r.id) }, userId: user.id }, data: { accountId: account.id } });
    if (count === 0) return replyText(replyToken, SAVED_GONE);
    await trackFeature("line_account_change", { source: "line", userId: user.id });
    return replySaved(user.id, replyToken, action.ids, `ย้ายไปบัญชี ${account.name} แล้วครับ ✓`);
  }

  if (action.action === "undo") {
    if (rows.length === 0) return replyText(replyToken, "ยกเลิกไปแล้วครับ ไม่มีรายการให้ลบ 👌");
    if (!rows.every(r => canUndo(r.createdAt))) {
      return replyText(replyToken, `บันทึกไว้เกิน 24 ชม. แล้ว จึงยกเลิกจากการ์ดนี้ไม่ได้ครับ แก้หรือลบได้ที่หน้ารายการ: ${appUrl("/transactions")}`);
    }
    const { count } = await prisma.transaction.deleteMany({ where: { id: { in: rows.map(r => r.id) }, userId: user.id } });
    // A pending "แก้ยอด" for one of them has nothing left to change
    await prisma.user.updateMany({ where: { id: user.id, amountEditTarget: { not: null } }, data: { amountEditTarget: null, amountEditUntil: null } });
    await trackFeature("line_entry_undo", { source: "line", userId: user.id });
    if (count === 0) return replyText(replyToken, "ยกเลิกไปแล้วครับ ไม่มีรายการให้ลบ 👌");
    return replyText(replyToken, count === 1 ? "ยกเลิกแล้ว ลบรายการนี้ออกให้แล้วครับ 👌" : `ยกเลิกแล้ว ลบ ${count} รายการออกให้แล้วครับ 👌`);
  }

  const tx = rows.find(r => r.id === action.ids[action.index]);
  if (!tx) return replyText(replyToken, SAVED_GONE);
  const item = asDraftItem(tx);

  if (action.action === "amount") {
    await prisma.user.update({ where: { id: user.id }, data: { amountEditTarget: encodeSavedAction(action), amountEditUntil: new Date(Date.now() + AMOUNT_EDIT_TTL_MS) } });
    // The next number goes to this transaction, not to an open draft
    await prisma.pendingEntry.updateMany({ where: { userId: user.id, awaitingAmount: { not: null } }, data: { awaitingAmount: null } }).catch(() => {});
    const message = askAmountMessage(item);
    return reply(replyToken, [message], message.text);
  }

  if (action.action === "pickCategory") {
    const userCategories = (await prisma.category.findMany({ where: { userId: user.id }, select: { name: true } })).map(c => c.name);
    const message = savedCategoryPickerMessage(action.ids, action.index, item, categoryChoices(item.type, userCategories, item.category));
    return reply(replyToken, [message], message.text);
  }

  let type: DraftItem["type"];
  let category: { id: string; name: string } | null;
  if (action.action === "setCategory") {
    category = await findCategory(user.id, action.category);
    if (!category) return replyText(replyToken, "ไม่พบหมวดนี้ ลองเลือกใหม่อีกครั้งครับ");
    type = typeForCategory(category.name, item.type);
  } else {
    // Income ↔ expense: a built-in category of the old direction no longer fits
    type = item.type === "INCOME" ? "EXPENSE" : "INCOME";
    category = await findCategory(user.id, typeForCategory(item.category, type) === type ? item.category : FALLBACK_CATEGORY[type]);
    if (!category) return replyText(replyToken, SAVED_GONE);
  }
  const { count } = await prisma.transaction.updateMany({ where: { id: tx.id, userId: user.id }, data: { type, categoryId: category.id } });
  if (count === 0) return replyText(replyToken, SAVED_GONE);
  await trackFeature("line_entry_edit", { source: "line", userId: user.id });
  return replySaved(user.id, replyToken, action.ids);
}

// ---------- accounts in LINE: bank alerts and "ปรับยอด" ----------

type AccountCtx = Awaited<ReturnType<typeof accountContext>>;

/** Whole seconds, so the "ปรับยอด" postback (which carries seconds) covers the entry itself */
const toSecond = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000);

/**
 * The one-tap "ปรับยอด <account> เป็น ฿X" for the first saved bank alert that showed a balance the
 * account doesn't have at the alert's time. None for credit cards: their alerts show the credit
 * left, not what is owed.
 */
async function reconcileOffer(userId: string, ctx: AccountCtx, items: SlipTransaction[]): Promise<ReconcileOffer | null> {
  const item = items.find(i => i.balance != null);
  if (!item || item.balance == null) return null;
  const account = ctx.accountOf(item.accountId);
  if (!account || account.kind === "CREDIT_CARD") return null;
  const at = toSecond(item.date ? new Date(item.date) : new Date());
  const current = await balanceAsOf(prisma, userId, account, ctx.defaultAccountId, at);
  if (current === null || reconcileAdjustment(current, item.balance) === null) return null;
  return { accountName: account.name, balance: item.balance, data: encodeReconcileAction({ accountId: account.id, balance: item.balance, at }) };
}

type AlertHandling = { handled: true } | { handled: false; extracted?: SlipTransaction[] };

/**
 * A pasted bank notification. Rules read the common Thai formats; text that only looks like one is
 * read by the AI. The entry goes to the account whose digits match (else the default account),
 * is skipped when it is already recorded (same bank reference or the same pasted alert, or the
 * same amount and direction within minutes), and is saved first with undo (or shown to confirm,
 * as decideEntryFlow says). Returns handled: false for anything that isn't a single alert, with
 * what the AI read when it was asked, so the message isn't read twice.
 */
async function handleBankAlertText(user: Pick<User, "id" | "confirmBeforeSave">, replyToken: string, raw: string, userCategories: string[], receivedAt: Date): Promise<AlertHandling> {
  let alert: BankAlert | null = parseBankAlert(raw, receivedAt);
  let ai: ExtractedTransaction | null = null;
  if (!alert) {
    if (!looksLikeBankAlert(raw)) return { handled: false };
    const extracted = (await extractTransactionsFromText(normalizeAmountText(raw.replace(/\n/g, " ")), userCategories)).filter(d => d && isValidAmount(d.amount));
    if (extracted.length !== 1) return { handled: false, extracted };
    ai = extracted[0];
    alert = {
      format: "ai",
      bank: ai.accountBank || bankOfText(raw),
      direction: ai.type === "INCOME" ? "IN" : "OUT",
      amount: ai.amount,
      at: null,
      accountDigits: ai.accountDigits || null,
      counterparty: null,
      balance: typeof ai.balanceAfter === "number" && Number.isFinite(ai.balanceAfter) ? ai.balanceAfter : null,
      reference: ai.referenceNo || null,
    };
  }
  await trackFeature("line_bank_alert", { source: "line", userId: user.id });
  console.info("[line] bank alert:", alert.format, alert.bank ?? "-", alert.direction);

  const ctx = await accountContext(user.id);
  const matched = matchAccount(ctx.accounts, { bank: alert.bank, digits: alert.accountDigits });
  const accountId = matched ?? ctx.defaultAccountId;
  const at = toSecond(alert.at ?? receivedAt);
  const type = alert.direction === "IN" ? "INCOME" as const : "EXPENSE" as const;
  // The bank's reference, or one made from the text so pasting the same alert twice is caught
  const reference = normalizeReference(alert.reference) ?? alertReference(raw);

  const byReference = await prisma.transaction.findFirst({ where: { userId: user.id, reference }, select: { id: true, date: true, amount: true, type: true, accountId: true } });
  const duplicate = byReference ?? await findDuplicateMovement(user.id, { type, amount: alert.amount, at, accountId, defaultAccountId: ctx.defaultAccountId });
  if (duplicate) {
    // Recorded before without an account (typed, or a slip that matched none): the alert says which
    let movedTo: string | null = null;
    if (!duplicate.accountId && matched && matched !== ctx.defaultAccountId) {
      const { count } = await prisma.transaction.updateMany({ where: { id: duplicate.id, userId: user.id, accountId: null }, data: { accountId: matched } });
      if (count) movedTo = ctx.accountOf(matched)?.name ?? null;
    }
    const reconcile = await reconcileOffer(user.id, ctx, [{ type, amount: alert.amount, category: "", note: "", accountId, date: at.toISOString(), balance: alert.balance }]);
    const accountName = ctx.accounts.length > 1 ? ctx.accountOf(movedTo ? matched : duplicate.accountId)?.name : null;
    const card = alertDuplicateCard({ type, amount: alert.amount, recordedAt: duplicate.date, accountName, movedTo, reconcile, dashboardUrl: appUrl("/") });
    await reply(replyToken, [card], `รายการนี้บันทึกไว้แล้ว จึงไม่บันทึกซ้ำครับ (${bahtText(alert.amount)})${reconcile ? `\nธนาคารแจ้งยอดคงเหลือ ${bahtText(reconcile.balance)}` : ""}`);
    return { handled: true };
  }

  const isTransfer = isTransferText(raw);
  let category = ai?.category || alertCategory(alert, isTransfer);
  const note = ai?.note || alertNote(alert, isTransfer);
  if (!ai && alert.counterparty) {
    const byKeyword = classifyByKeywords(alert.counterparty);
    if (byKeyword && byKeyword.type === type) category = byKeyword.category;
  }
  const item: SlipTransaction = {
    type, amount: alert.amount, category, note, reference,
    accountId: matched === ctx.defaultAccountId ? null : matched,
    date: at.toISOString(),
    balance: alert.balance,
  };

  const flow = decideEntryFlow({ confirmBeforeSave: !!user.confirmBeforeSave, itemCount: 1, duplicates: 0, receiverMismatch: false, uncertain: ai?.uncertain === true });
  if (flow === "save") {
    await recordAndReply(user.id, [item], replyToken, { editable: true });
    return { handled: true };
  }
  const draft = await addToDraft(user.id, [item], []);
  if (draft) await replyDraft(replyToken, user.id, draft.id, draft.items, draft.notices);
  else await recordAndReply(user.id, [item], replyToken);
  return { handled: true };
}

/** "ปรับยอด <account> เป็น ฿X": the account (the tapping user's own) is set to the alert's balance */
async function handleReconcileAction(lineUserId: string, replyToken: string, action: ReconcileAction) {
  const user = await prisma.user.findUnique({ where: { lineId: lineUserId }, select: { id: true } });
  if (!user) return replyText(replyToken, "ไม่พบบัญชีนี้แล้วครับ");
  const result = await reconcileAt(user.id, action.accountId, action.balance, action.at);
  if (result.status === "not_found") return replyText(replyToken, "ไม่พบบัญชีนี้แล้ว อาจถูกเก็บหรือลบไปแล้วครับ");
  if (result.status === "already") return replyText(replyToken, `ยอด${result.accountName}ตรงกับธนาคารแล้วครับ ✓`);
  if (result.status === "before_opening") return replyText(replyToken, `แจ้งเตือนนี้เก่ากว่าวันที่เริ่มนับของ${result.accountName} จึงปรับยอดจากแจ้งเตือนนี้ไม่ได้ ปรับได้ที่หน้าบัญชี: ${appUrl("/accounts")}`);
  await trackFeature("line_reconcile", { source: "line", userId: user.id });
  const diff = `${result.diff > 0 ? "+" : "−"}${bahtText(Math.abs(result.diff))}`;
  return replyText(replyToken, `ปรับยอด${result.accountName}เป็น ${bahtText(action.balance)} แล้วครับ ✓\nบันทึกเป็นรายการปรับยอด ${diff} (ไม่นับเป็นรายรับหรือรายจ่าย)`);
}
