import { NextResponse } from 'next/server';
import type { messagingApi } from "@line/bot-sdk";
import prisma from "@/lib/db";
import { lineClient } from "@/config/line";
import { isAuthorizedCron } from "@/lib/cron-auth";
import { logSecurityEvent } from "@/lib/security-log";
import { trackedGoalAmount } from "@/lib/goal-progress";
import { bangkokDayKey } from "@/lib/dates";
import { buildBillQuestion, isBillDue } from "@/lib/bills";
import { appLink } from "@/lib/site";
import { isProActive } from "@/lib/subscription";
import { loadAccounts } from "@/lib/accounts-db";
import { loadCardStatuses } from "@/lib/credit-cards-db";
import { DUE_REMINDER_DAYS, needsDueReminder, nextDueDate } from "@/lib/credit-cards";
import { cardDueReminder } from "@/lib/card-reminder";
import { postDueInstallments } from "@/lib/installments-db";

// This endpoint is triggered by Vercel Cron every morning at 7:00 AM BKK (0 0 * * *)
export async function GET(req: Request) {
  if (!isAuthorizedCron(req)) {
    await logSecurityEvent("cron_unauthorized", { detail: "/api/cron/reminders" });
    return new NextResponse("Unauthorized", { status: 401 });
  }

  try {
    const now = new Date();
    const bkkTime = new Date(now.getTime() + 7 * 60 * 60 * 1000);

    // Start of TODAY BKK (00:00:00)
    const todayStartBkk = new Date(Date.UTC(bkkTime.getUTCFullYear(), bkkTime.getUTCMonth(), bkkTime.getUTCDate(), 0, 0, 0, 0));
    // End of TODAY BKK (23:59:59)
    const todayEndBkk = new Date(Date.UTC(bkkTime.getUTCFullYear(), bkkTime.getUTCMonth(), bkkTime.getUTCDate(), 23, 59, 59, 999));

    // YESTERDAY BKK
    const yesterdayStartBkk = new Date(todayStartBkk.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayEndBkk = new Date(todayEndBkk.getTime() - 24 * 60 * 60 * 1000);

    const startOfTodayUtc = new Date(todayStartBkk.getTime() - 7 * 60 * 60 * 1000);
    const endOfTodayUtc = new Date(todayEndBkk.getTime() - 7 * 60 * 60 * 1000);
    const startOfYesterdayUtc = new Date(yesterdayStartBkk.getTime() - 7 * 60 * 60 * 1000);
    const endOfYesterdayUtc = new Date(yesterdayEndBkk.getTime() - 7 * 60 * 60 * 1000);

    let sentCount = 0;

    // ============================================
    // 1. EVALUATE YESTERDAY'S GOALS (Results)
    // ============================================
    const usersWithExpiredGoals = await prisma.user.findMany({
      where: {
        goals: {
          some: {
            deadline: { gte: startOfYesterdayUtc, lte: endOfYesterdayUtc }
          }
        }
      },
      include: {
        goals: {
          where: {
            deadline: { gte: startOfYesterdayUtc, lte: endOfYesterdayUtc }
          }
        }
      }
    });

    for (const user of usersWithExpiredGoals) {
      if (!user.lineId || user.lineId === "demo" || user.lineId === "demo_line_id") continue;

      const evalContents: messagingApi.FlexComponent[] = [];

      for (const goal of user.goals) {
        let isSuccess = false;
        let detailsText = "";

        const synced = goal.type === "FINANCIAL" ? await trackedGoalAmount(goal, startOfYesterdayUtc) : null;
        if (synced !== null) {
          isSuccess = synced >= goal.targetAmount;
          detailsText = `ยอด: ฿${synced.toLocaleString()} / ฿${goal.targetAmount.toLocaleString()}`;

          if (isSuccess && !goal.isCompleted) {
            await prisma.goal.update({ where: { id: goal.id }, data: { isCompleted: true } });
          }
        } else {
          isSuccess = goal.isCompleted;
          detailsText = isSuccess ? "เสร็จสมบูรณ์" : "ยังไม่เสร็จสิ้น";
        }

        const iconUrl = isSuccess ? "https://cdn-icons-png.flaticon.com/512/190/190411.png" : "https://cdn-icons-png.flaticon.com/512/190/190406.png";
        
        evalContents.push({
          type: "box",
          layout: "horizontal",
          spacing: "md",
          paddingAll: "8px",
          contents: [
            {
              type: "image",
              url: iconUrl,
              size: "xxs",
              flex: 0
            },
            {
              type: "box",
              layout: "vertical",
              contents: [
                {
                  type: "text",
                  text: goal.title,
                  weight: "bold",
                  size: "sm",
                  color: isSuccess ? "#00B900" : "#E2373C",
                  wrap: true
                },
                {
                  type: "text",
                  text: detailsText,
                  size: "xs",
                  color: "#888888"
                }
              ]
            }
          ]
        });
      }

      if (evalContents.length > 0) {
        const evalFlexMessage = {
          type: 'flex',
          altText: 'รายงานผลเป้าหมายที่ครบกำหนด',
          contents: {
            type: 'bubble',
            header: {
              type: 'box',
              layout: 'vertical',
              backgroundColor: '#4A55A2',
              contents: [
                {
                  type: 'text',
                  text: '📊 สรุปผลเป้าหมายเมื่อวาน',
                  weight: 'bold',
                  color: '#ffffff',
                  size: 'md'
                }
              ]
            },
            body: {
              type: 'box',
              layout: 'vertical',
              paddingAll: '12px',
              spacing: 'sm',
              contents: evalContents
            }
          }
        };

        try {
          await lineClient.pushMessage({
            to: user.lineId,
            messages: [evalFlexMessage as messagingApi.Message]
          });
          sentCount++;
        } catch (err) {
          console.error(`Failed to push evaluation to user ${user.id}:`, err);
        }
      }
    }

    // ============================================
    // 2. REMINDERS FOR TODAY'S GOALS
    // ============================================

    const usersWithDueTasks = await prisma.user.findMany({
      where: {
        goals: {
          some: {
            type: 'TODO',
            isCompleted: false,
            deadline: { gte: startOfTodayUtc, lte: endOfTodayUtc }
          }
        }
      },
      include: {
        goals: {
          where: {
            type: 'TODO',
            isCompleted: false,
            deadline: { gte: startOfTodayUtc, lte: endOfTodayUtc }
          },
          orderBy: { deadline: 'asc' }
        }
      }
    });

    if (usersWithDueTasks.length > 0) {
      for (const user of usersWithDueTasks) {
      if (!user.lineId || user.lineId === "demo" || user.lineId === "demo_line_id") continue;

      const flexContents = user.goals.map((task) => {
        let timeStr = "ไม่ระบุเวลา";
        if (task.deadline && !isNaN(task.deadline.getTime())) {
          timeStr = task.deadline.toLocaleTimeString('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' }) + ' น.';
        }
        
        return {
          type: 'box',
          layout: 'vertical',
          spacing: 'sm',
          paddingAll: '12px',
          cornerRadius: '8px',
          backgroundColor: '#f8f9fa',
          margin: 'md',
          action: {
            type: 'uri',
            label: 'View',
            uri: `https://liff.line.me/${process.env.NEXT_PUBLIC_LIFF_ID}/goals#${task.id}`
          },
          contents: [
            {
              type: 'text',
              text: `[${timeStr}] ${task.title}`,
              weight: 'bold',
              size: 'sm',
              wrap: true,
              color: '#333333'
            },
            ...(task.description ? [{
              type: 'text',
              text: task.description,
              size: 'xs',
              color: '#888888',
              wrap: true
            }] : [])
          ]
        };
      });

      const flexMessage = {
        type: 'flex',
        altText: `แจ้งเตือน ${user.goals.length} รายการที่ต้องทำวันนี้`,
        contents: {
          type: 'bubble',
          header: {
            type: 'box',
            layout: 'vertical',
            backgroundColor: '#ff7a59',
            contents: [
              {
                type: 'text',
                text: '⏰ รายการที่ต้องทำวันนี้',
                weight: 'bold',
                color: '#ffffff',
                size: 'md'
              }
            ]
          },
          body: {
            type: 'box',
            layout: 'vertical',
            paddingAll: '8px',
            contents: flexContents
          },
          footer: {
            type: 'box',
            layout: 'vertical',
            contents: [
              {
                type: 'button',
                style: 'link',
                height: 'sm',
                action: {
                  type: 'uri',
                  label: 'เปิดหน้าแดชบอร์ดเป้าหมาย',
                  uri: `https://liff.line.me/${process.env.NEXT_PUBLIC_LIFF_ID}/goals`
                }
              }
            ]
          }
        }
      };

      try {
        await lineClient.pushMessage({
          to: user.lineId,
          messages: [flexMessage as messagingApi.Message]
        });
        sentCount++;
      } catch (err) {
        console.error(`Failed to push reminder to user ${user.id}:`, err);
      }
    }
    }

    // ============================================
    // 3. RECURRING BILLS DUE TODAY (Pro): one message per user with one-tap answers
    // ============================================
    const today = bangkokDayKey(now);
    const billOwners = await prisma.user.findMany({
      where: {
        lineId: { notIn: ["", "demo", "demo_line_id"] },
        subscriptionTier: { not: "FREE" },
        proExpiresAt: { gt: now },
        recurringBills: { some: { active: true } },
      },
      include: { recurringBills: { where: { active: true }, orderBy: { createdAt: "asc" } } },
    });
    let billMessages = 0;
    for (const owner of billOwners) {
      // Not yet asked today, so a re-run of this cron doesn't ask twice
      const due = owner.recurringBills.filter(b => isBillDue(b, now) && b.lastAskedOn !== today);
      if (due.length === 0) continue;
      try {
        await lineClient.pushMessage({ to: owner.lineId, messages: [buildBillQuestion(due, now, appLink("/bills"))] });
        billMessages++;
      } catch (err) {
        console.error(`Failed to push bill question to user ${owner.id}:`, err);
        continue;
      }
      await prisma.recurringBill.updateMany({ where: { id: { in: due.map(b => b.id) } }, data: { lastAskedOn: today } });
    }

    // ============================================
    // 4a. INSTALLMENT PLANS: post every installment billed by today (all users, no push). Runs before
    // the due reminders so card balances include them. Idempotent: driven by each plan's postedCount.
    // ============================================
    let installmentsPosted = 0;
    try {
      installmentsPosted = await postDueInstallments(undefined, now);
    } catch (err) {
      console.error("Failed to post installments:", err);
    }

    // ============================================
    // 4. CREDIT CARDS DUE IN 3 DAYS OR TODAY (Pro): one message per user, only while money is due
    // ============================================
    const cardMessages = await remindCardDues(now);

    return NextResponse.json({ success: true, count: sentCount + billMessages + cardMessages, billMessages, cardMessages, installmentsPosted }, { status: 200 });

  } catch (error) {
    console.error("Cron Reminder Error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

/**
 * Pushes one LINE message per active Pro user whose credit cards are due in 3 days or today and
 * still owe on the last statement (src/lib/credit-cards.ts). Each card records the Bangkok day it
 * was reminded (Account.dueRemindedOn), so a re-run of this cron the same day doesn't push again.
 * Balances are read only for users with a card due today or in 3 days. Returns the messages sent.
 */
async function remindCardDues(now: Date) {
  const today = bangkokDayKey(now);
  const cardWhere = { kind: "CREDIT_CARD" as const, archivedAt: null, dueDay: { not: null } };
  const owners = await prisma.user.findMany({
    where: {
      lineId: { notIn: ["", "demo", "demo_line_id"] },
      subscriptionTier: { not: "FREE" },
      proExpiresAt: { gt: now },
      accounts: { some: cardWhere },
    },
    select: {
      id: true, lineId: true, defaultAccountId: true, subscriptionTier: true, proExpiresAt: true,
      accounts: { where: cardWhere, select: { id: true, dueDay: true, dueRemindedOn: true } },
    },
  });
  let sent = 0;
  for (const owner of owners) {
    if (!isProActive(owner, now)) continue;
    const dueSoon = owner.accounts.filter(c =>
      c.dueDay !== null && c.dueRemindedOn !== today && (DUE_REMINDER_DAYS as readonly number[]).includes(nextDueDate(c.dueDay, now).daysLeft));
    if (dueSoon.length === 0) continue;
    try {
      const { accounts, defaultAccountId } = await loadAccounts(owner);
      const ids = new Set(dueSoon.map(c => c.id));
      const cards = accounts.filter(a => ids.has(a.id));
      const statuses = await loadCardStatuses(owner.id, cards, defaultAccountId, now);
      const due = cards.flatMap(c => {
        const s = statuses.get(c.id);
        return s && s.dueDate && s.daysLeft !== null && needsDueReminder(s)
          ? [{ id: c.id, name: c.name, due: s.due, dueDate: s.dueDate, daysLeft: s.daysLeft }]
          : [];
      });
      if (due.length === 0) continue;
      await lineClient.pushMessage({ to: owner.lineId, messages: [cardDueReminder(due, appLink("/accounts"))] });
      sent++;
      await prisma.account.updateMany({ where: { userId: owner.id, id: { in: due.map(c => c.id) } }, data: { dueRemindedOn: today } });
    } catch (err) {
      console.error(`Failed to push card due reminder to user ${owner.id}:`, err);
    }
  }
  return sent;
}
