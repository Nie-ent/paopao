# Plan: easier entries, clean resets, real balances, automatic updates

Written 1 December 2026. Source: product feedback from the owner (see "Problems"). Each workstream
below is one branch and one pull request. Wave 1 runs in parallel; wave 2 starts once wave 1 is merged.

## Status (1 December 2026)

| Workstream | PR | State |
|---|---|---|
| A. Save first, undo later | #68 | Merged, migration applied |
| B. Fewer confirm steps in groups | #66 | Merged |
| C. Reset data and undo an import | #67 | Merged, migration applied |
| D. Accounts, transfers, first-run flow | #69 | Merged, migration applied |
| E. Credit cards | #70 | Merged, migration applied |
| F. Accounts in LINE/imports, forwarded bank alerts | #71 | Merged (no migration) |
| G. Bank e-mail alerts | – | Paused: try F's forwarded LINE alerts with real users first |
| H. Card limits and installment plans | #75 | Merged, migration applied |
| I. Monthly salary | #74 | Merged, migration applied |

Open product questions: whether the built-in "Transfer In/Out" categories should become real
transfers (today they still count as income/expense); bank alert formats in F were written from
general knowledge and need checking against real alerts.

## Problems

1. **Confirm cards are tiring.** Every LINE entry ("กาแฟ 65", a slip) is kept as a draft
   (`PendingEntry`, `src/lib/pending-entry.ts`) and only saved when the user taps "บันทึก" on a Flex
   card. In groups, paying is "จ่ายแล้ว" → the payee taps "ได้รับแล้ว". Pretty, but slow.
2. **No way to start over.** Transactions can only be deleted one at a time. A wrong statement
   import or a few mistakes make the books look hopeless.
3. **Balances never match the bank.** "ยอดคงเหลือ" is income − expense of what was recorded
   (`src/features/dashboard/actions.ts:177`). There is no opening balance and no notion of an
   account, so however far back statements are imported the number never matches the bank app.
   People also have several bank accounts, cash, e-wallets and credit cards.
4. **Nothing updates by itself.** Users want money in/out to be recorded when the bank notifies them.
5. **No first-run flow.** New users land on an empty dashboard with no guidance.

## Waves and ownership

| Wave | Workstream | Branch | Migration folder (exact name) | Depends on |
|---|---|---|---|---|
| 1 | A. Save first, undo later (personal LINE entries) | `feat/entries-save-then-undo` | `20261201100000_confirm_before_save` | – |
| 1 | B. Fewer confirm steps in groups | `feat/group-fewer-confirms` | none | – |
| 1 | C. Reset data and undo an import | `feat/reset-and-undo-import` | `20261201110000_transaction_import_batch` | – |
| 1 | D. Accounts, opening balances, transfers, first-run flow | `feat/accounts` | `20261201120000_accounts` | – |
| 2 | E. Credit cards (cycle, due date, paying the card) | `feat/credit-cards` | `20261208100000_credit_cards` | D |
| 2 | F. Accounts in LINE and imports; bank notifications forwarded in LINE | `feat/bank-notifications` | as needed | A, D |
| 2 | G. Bank e-mail alerts forwarded automatically | `feat/email-ingest` | as needed | D, F; needs an inbound e-mail provider (owner decides) |

**File ownership in wave 1** (to keep merges clean; small shared edits are fine, see "Shared files"):

- A owns `src/services/line.service.ts`, `src/lib/pending-entry.ts`, `src/lib/line-cards.ts` (personal cards).
- B owns `src/services/group.service.ts`, `src/lib/group-cards.ts`, `src/components/split/*`, `src/features/group/*`.
- C owns `src/features/transactions/actions.ts` import path (`importStatementRows`), `src/services/statement.service.ts`, `src/app/api/statements/*`, and a new data-reset feature.
- D owns new account files, the transaction form/list components, `src/features/dashboard/*`, `src/components/dashboard/*`, onboarding.
- D must **not** touch `line.service.ts`, statement import, or group code: anything recorded there keeps `accountId = null`, which means "the user's default account" (see D).

**Shared files** everyone may append to (expect trivial merge conflicts, resolved at merge time):
`prisma/schema.prisma`, `src/i18n/messages.ts` (both TH and EN keys, always), `src/lib/feature-catalog.ts`,
`src/app/(dashboard)/settings/page.tsx` (add your own section only).

## Rules for every workstream

- Read `AGENTS.md`: this Next.js (16.4) differs from training data. Read the relevant guide in
  `node_modules/next/dist/docs/` before writing Next.js code.
- **Never touch the production database.** The main checkout's `.env` points at production. Do not
  copy `.env` into a worktree, do not run `prisma migrate dev`, `migrate deploy`, `db push` or any
  command that connects to a database. Write migration SQL by hand in the folder named above
  (additive, nullable or defaulted columns; follow the style of existing migrations) and keep
  `schema.prisma` in step. `npx prisma generate` and `npx prisma validate` are fine (no database).
- Fresh worktree: run `npm ci` first (Prisma's client is generated into `node_modules`, so worktrees
  must not share it).
- Every query is scoped to the signed-in user (`getCurrentUser()` / LINE user lookup). Updates and
  deletes always include `userId`.
- Money is `Decimal(12,2)` read as numbers (`src/lib/db.ts`); add new money columns to the result
  extension there. Sum with `roundMoney` / `sumMoney` (`src/lib/money.ts`).
- Thai first, English second, in `src/i18n/messages.ts`. Plain, short Thai copy.
- Keep LINE replies as replies (free). Pushes cost quota; don't add new pushes without saying why.
- Tests: add unit tests (Vitest) for pure logic. Done means `npm run typecheck`, `npx eslint <changed files>`,
  `npm test` and `npx next build` all pass.
- Commit on your branch with a clear message ending in
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`, push, and open a PR against `main`
  whose body ends with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
  Say in the PR what was not verified (anything needing LINE or a database). Do not merge.

---

## A. Save first, undo later (personal LINE entries)

Goal: one message → saved. Fix mistakes afterwards with one tap instead of confirming every time.

- New `User.confirmBeforeSave Boolean @default(false)`. Settings page gets a toggle
  "ยืนยันก่อนบันทึก (แบบเดิม)". When on, today's draft flow is unchanged.
- When off (default), entries read from text or a slip are **saved immediately** through the existing
  save path, and the reply is a "บันทึกแล้ว ✓" card listing what was saved with buttons:
  **แก้ไข** (per item: amount / category / income↔expense, reusing today's pickers but acting on the
  saved transaction) and **ยกเลิก** (deletes exactly those transactions).
- Undo/edit postbacks carry the transaction ids (postback data ≤ 300 chars; at most
  `EDITABLE_ITEMS` = 5 items get buttons). Every action re-checks the transaction belongs to the
  LINE user. Undo works for 24 hours; after that the card says to edit on the web.
- **Still ask first** (fall back to the draft card) when: a duplicate slip/reference is suspected,
  the slip's receiver doesn't match, the AI marked the read as uncertain (if no such signal exists,
  add one to the extraction result only if cheap; otherwise skip), or one message produced more
  than 5 items.
- "Change amount" on a saved item: the next number typed replaces the amount (same mechanism as
  `awaitingAmount`, pointed at a transaction).
- Keep quests/points, goal sync and anything else that today runs on save working for both paths.
- Unit tests for the decide-confirm-or-save rule and the new postback encode/parse.

## B. Fewer confirm steps in groups

Goal: paying back happens on the bill page (shipped in #65); chat cards only inform and link.

- `debtsCard`: replace the tiny per-row "จ่ายแล้ว" postback links with one primary button
  "จ่าย / แนบสลิป" opening the bill page (LIFF, `billUrl`); keep "ทวงทุกคน". With several bills,
  link the debtor-relevant bill (latest open bill is acceptable).
- `remindMessage` and the weekly reminder: add the bill-page link so a mention leads straight to paying.
- `claimCard` (cash claimed in chat): keep the payee's one-tap "ได้รับแล้ว" / "ยังไม่ได้รับ", add "ดูบิล".
- Stop the bot replying "ปุ่มนี้สำหรับ X" in the group to someone else's tap: ignore silently.
- After a bill is closed, the summary card should show each person's amount and one "จ่าย / แนบสลิป"
  button (the bill page shows each viewer their own QR).
- Keep old postback handlers working (cards already sent stay in chats).
- Update `src/lib/group-cards.test.ts`.

## C. Reset data and undo an import

- New `Transaction.importBatchId String?` with an index on `(userId, importBatchId)`.
  `importStatementRows` gives each import one id.
- "การนำเข้าล่าสุด" list (settings or transactions page): last 10 imports with date, row count and
  total; "ยกเลิกการนำเข้านี้" deletes that batch only (`userId` + `importBatchId`), with a confirm step.
- "ล้างข้อมูล" in settings, a danger zone:
  - Choose: all transactions, or a date range. Optional checkboxes: goals, recurring bills, my own
    categories. Never touches plan/Pro, points, referrals, payday, LINE link, payments.
  - Offers "ดาวน์โหลด Excel ก่อน" (existing export) and requires typing "ล้างข้อมูล" to enable the button.
  - Server action deletes in one database transaction, also clears the user's `PendingEntry` and
    saved AI monthly analyses (`AiInsight`), invalidates cached dashboard data (see
    `src/lib/data-cache.ts` / `cache-keys.ts`) and records a security event (`src/lib/security-events.ts`).
  - Leave accounts (workstream D) alone; after a reset the user re-sets real balances with D's reconcile.
- Unit tests for the date-range and scope logic.

## D. Accounts, opening balances, transfers, first-run flow

Goal: the total shown can be made to match the bank, per account, starting from today.

- Model `Account`: `id`, `userId`, `name`, `kind` (`BANK | CASH | EWALLET | CREDIT_CARD`),
  optional `bankCode` and `last4` (for matching slips in wave 2), `openingBalance Decimal(12,2)`,
  `openingDate`, `position`, `archivedAt`, timestamps. `User.defaultAccountId` (nullable).
- `Transaction.accountId String?` (null = the user's default account; LINE, statement import and
  anything else not yet account-aware keep writing null). Balance code must treat null as default.
- Migration creates no rows; the default account ("บัญชีหลัก", BANK, opening 0) is created lazily
  the first time account data is read, so existing users see the same numbers as today.
- **Transfers** between accounts (paying a card, withdrawing cash, moving money): not income, not
  expense. **Adjustments** ("ปรับยอดให้ตรงกับธนาคาร"): change an account's balance without counting
  as income/expense. Choose the representation (e.g. new `TransactionType` values or a separate
  field); then **audit every place that reads transactions by type** (dashboard, charts, fixed
  costs, AI context `finance-context.ts`, morning brief, goals sync, Excel export, pay cycle,
  admin stats) so transfers/adjustments never inflate income or spending. Add tests that prove it.
- Balance per account = opening + income − expense ± transfers ± adjustments since `openingDate`.
  Credit cards are liabilities (shown as owed; totals subtract them).
- **Reconcile:** on an account, "ยอดจริงตอนนี้" → enter the number from the bank app → an
  adjustment for the difference, dated now.
- UI: an accounts page (list with balances and a total, add/edit/archive, reconcile), account
  picker and a "โอน" mode in the transaction form, account filter on the transactions list,
  dashboard shows "เงินในบัญชีทั้งหมด" next to the period's income − expense. Mobile first.
- **First-run flow** (`User.onboardedAt DateTime?`): after PDPA, a short skippable wizard:
  payday (existing setting) → add accounts with today's balance (one bank account prefilled) →
  how to record in LINE (type "กาแฟ 65" or send a slip) → dashboard. Existing users are not forced
  through it; show a dismissible "ตั้งยอดเงินจริง" prompt on the dashboard instead.
- Demo account (`src/features/demo/seed.ts`) gets a couple of accounts so the demo shows the feature.

## E. Credit cards (wave 2)

Statement day and due day on `CREDIT_CARD` accounts; spending per statement cycle; "จ่ายบัตร" is a
transfer from a bank account; due-date reminder in the existing reminders cron (Pro only, like other
pushes); card balance in the accounts total as a liability.

## F. Accounts in LINE and imports; bank notifications forwarded in LINE (wave 2)

- Slips: match sender bank + last 4 digits to an account; otherwise the default account. Cards show
  the account; "เปลี่ยนบัญชี" button.
- Statement import: pick the account; rows go to it.
- Forwarded bank notifications: a user forwards a bank LINE OA alert (K PLUS, SCB, Krungthai, …)
  to PaoPao; parse amount, direction, time, account digits and, when present, the remaining balance.
  Record the transaction (A's save-then-undo), dedupe against existing ones, and when a balance is
  present offer one-tap reconcile of that account.

## G. Bank e-mail alerts (wave 2, needs a decision)

Each user gets a private forwarding address; a Gmail filter forwards bank alerts; an inbound webhook
parses them like F. Needs an inbound e-mail provider (owner chooses), per-user secret addresses,
SPF/DKIM checks and rate limits.

## Merge order for wave 1

B → A → C → D (smallest blast radius first). Conflicts in shared files are resolved at merge time.
Migrations are applied to production only by the owner (or on their explicit request), in folder
order, before deploying the code that needs them.

---

## Wave 3 (added 1 December 2026)

Owner decisions: an installment counts as spending **once per billed installment** (not the full
price on purchase day); a monthly salary is an **expected figure plus a one-tap "record it"
button**, never recorded by itself.

| Workstream | Branch | Migration folder (exact name) |
|---|---|---|
| H. Card limits and installment plans | `feat/card-installments` | `20261208120000_card_installments` |
| I. Monthly salary | `feat/monthly-salary` | `20261208130000_monthly_salary` |

Ownership: H owns the accounts page and its components, `src/lib/credit-cards*.ts`, new
installment files, the cron route that posts installments, and a "ผ่อน/แบ่งจ่าย" action on card
transactions in the transactions list. I owns settings (payday/salary), `/setup`, the dashboard,
`src/lib/pay-cycle.ts`, `src/lib/fixed-costs.ts`, `src/lib/finance-context.ts`, AI insight.
Neither touches `line.service.ts` or group code. Shared files as before.

### H. Card limits and installment plans

- `Account.creditLimit Decimal(12,2)?` (cards only).
- `InstallmentPlan`: user, card account, name, principal, months (2–60), optional total
  interest/fee, purchase date, first billed cycle, category, note (encrypted like other free
  text), `postedCount` (installments already posted), `closedAt` (paid off / cancelled).
- Per-installment amount = (principal + fee) / months in satang; the last one takes the remainder.
- Each billed installment is a normal `Transaction` (EXPENSE, the plan's category, `accountId` =
  the card, dated at that cycle's statement close, or monthly from the first billed date when the
  card has no statement day) with `installmentPlanId` + `installmentNo`, unique together. All
  reports, charts, AI and the card's statement figures then include it with no special cases.
- Posting is idempotent and driven by `postedCount`: a daily cron (and lazily when the user opens
  /accounts) posts installments whose date has come and bumps `postedCount`. Because it never
  looks for "missing rows", a user deleting an installment row, or workstream C's reset, never
  makes it reappear. C's reset of **all** transactions also closes the user's plans.
- Card shows: limit, **available credit = limit − owed − remaining unbilled installments**, and a
  list of plans (paid n/N, left, ends month). Actions: add plan; **pay off** (posts the whole
  remainder as one installment now and closes the plan); **cancel** (stops future postings).
- Convert a recorded card purchase into a plan ("ผ่อน/แบ่งจ่าย" on the row): one database
  transaction removes the original expense and creates the plan from its amount, date, category
  and note.
- Unit tests: amounts and rounding, schedule dates (short months, cards with/without statement
  day), available credit, idempotent posting.

### I. Monthly salary

- `User.monthlySalary Decimal(12,2)?` (take-home). Set next to payday in settings and on the
  payday step of `/setup`.
- "Salary received this cycle" = any INCOME in the `Salary` category within the pay cycle.
- Until received: the dashboard uses the salary as **expected income** for the cycle (clearly
  labelled as expected) in what's left and the daily allowance.
- From payday on, while not received: a dismissible card "บันทึกเงินเดือนรอบนี้ ฿X" that records
  it in one tap (amount editable; default account; Salary category). Dismissal is per cycle.
- Show spending as a share of salary for the cycle. Fixed costs compare against salary when the
  month's income hasn't arrived. AI finance context and the monthly insight know the salary.
- Unit tests for expected-income, received detection and allowance with/without salary.
