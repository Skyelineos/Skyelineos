// Telegram Callback Handler for AP Invoice Review
// ================================================
//
// Processes inline keyboard button presses from Telegram for invoice review.
// Called via POST /api/ap/telegram-callback (public endpoint — no Firebase auth).
//
// Supported callback_data patterns:
//   ap_approve:{docId}           → sets status to 'approved'
//   ap_reject:{docId}            → sets status to 'rejected'
//   ap_edit_job:{docId}          → sends job selection keyboard
//   ap_edit_trade:{docId}        → sends trade selection keyboard
//   ap_set_job:{docId}:{jobName} → sets jobName (+ projectId stamp when unambiguous)
//   ap_set_trade:{docId}:{trade} → sets trade on the invoice

import type { Request, Response } from 'express';
import * as admin from 'firebase-admin';
import { timingSafeEqual } from 'crypto';
import { KNOWN_PROJECTS, VALID_TRADES } from './invoiceEmailScanner';
import { attributeByJobName, type ProjectRef } from './projectAttribution';
import {
  approveQueueItem, rejectQueueItem, REVIEW_QUEUE_COLLECTION,
} from './invoiceReviewQueue';

// feat/70-ai: new prompts carry invoice_review_queue ids; pre-existing
// prompts carry legacy ap_invoices ids. Resolve which collection owns
// the id so both keyboards keep working.
async function reviewCollectionFor(
  db: FirebaseFirestore.Firestore, docId: string,
): Promise<string> {
  const q = await db.collection(REVIEW_QUEUE_COLLECTION).doc(docId).get();
  return q.exists ? REVIEW_QUEUE_COLLECTION : 'ap_invoices';
}

async function fetchProjectRefs(db: FirebaseFirestore.Firestore): Promise<ProjectRef[]> {
  const snap = await db.collection('projects').get();
  return snap.docs.map((d) => {
    const data = d.data() as any;
    return { id: d.id, name: String(data?.name || data?.projectName || '') };
  });
}

// ── Webhook authenticity ────────────────────────────────────────────────────
// This endpoint is public (Telegram can't send a Firebase JWT) and its
// actions approve/reject AP invoices, so an unverified POST was a forged
// approval. Fail closed:
//   1. If TELEGRAM_WEBHOOK_SECRET is configured, the
//      X-Telegram-Bot-Api-Secret-Token header must match it (set the same
//      value via Telegram setWebhook secret_token; bind the secret on the
//      api function once created in Secret Manager).
//   2. The callback must come from the configured review chat
//      (TELEGRAM_CHAT_ID, already a bound secret). Unconfigured → reject.
// A forged POST that doesn't know the review chat id (and, once provisioned,
// the webhook secret) can no longer approve anything.
// Provisioning (blocked Dec 17: Firebase CLI auth expired — needs
// `firebase login --reauth`): a. firebase functions:secrets:set
// TELEGRAM_WEBHOOK_SECRET (32+ chars [A-Za-z0-9_-]); b. setWebhook with
// same secret_token (read getWebhookInfo first, preserve url/updates)
// BEFORE deploying, since deployed code ignores the header; c. bind the
// secret in index.ts, make this gate mandatory, deploy functions.
export function verifyTelegramCallback(req: any): boolean {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  if (!secret) console.warn('[apCallback] TELEGRAM_WEBHOOK_SECRET unset — chat-id gate only; provision secret + setWebhook secret_token');
  if (secret) {
    const presented = String(req.headers?.['x-telegram-bot-api-secret-token'] || '');
    const a = Buffer.from(presented);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  }
  const allowedChat = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!allowedChat) return false;
  const chatId = req.body?.callback_query?.message?.chat?.id;
  return chatId != null && String(chatId) === allowedChat;
}

// Bot token is bound to the api Express function via the secrets array in index.ts.
// Access it via process.env.
function getBotToken(): string {
  return process.env.TELEGRAM_BOT_TOKEN || '';
}

// ── Telegram API helpers ──────────────────────────────────────────────────────

async function answerCallbackQuery(
  botToken: string,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text: text || '' }),
    });
  } catch (e) {
    console.error('[apCallback] answerCallbackQuery error:', e);
  }
}

async function editMessage(
  botToken: string,
  chatId: string | number,
  messageId: number,
  text: string,
  inlineKeyboard?: any[][],
): Promise<void> {
  try {
    const body: any = {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
    };
    if (inlineKeyboard) {
      body.reply_markup = { inline_keyboard: inlineKeyboard };
    } else {
      body.reply_markup = { inline_keyboard: [] };
    }
    await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    console.error('[apCallback] editMessage error:', e);
  }
}

async function sendMessage(
  botToken: string,
  chatId: string | number,
  text: string,
  inlineKeyboard?: any[][],
): Promise<void> {
  try {
    const body: any = {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
    };
    if (inlineKeyboard) {
      body.reply_markup = { inline_keyboard: inlineKeyboard };
    }
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) {
    console.error('[apCallback] sendMessage error:', e);
  }
}

function escHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function fmtAmount(amount: number | null): string {
  if (amount == null) return 'Unknown amount';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);
}

// ── Build updated invoice summary text ────────────────────────────────────────
function buildSummaryText(data: any, statusLine: string): string {
  return (
    `📨 <b>AP Invoice — ${statusLine}</b>\n\n` +
    `<b>Vendor:</b> ${escHtml(data.vendor || 'Unknown')}\n` +
    `<b>Amount:</b> ${fmtAmount(data.amount)}\n` +
    `<b>Job:</b> ${escHtml(data.jobName || 'Unknown')}\n` +
    `<b>Trade:</b> ${escHtml(data.trade || 'Other')}\n` +
    `<b>Confidence:</b> ${data.confidence || 'low'}\n` +
    `<b>Subject:</b> ${escHtml(data.subject || '')}\n` +
    `<b>Invoice Date:</b> ${data.invoiceDate || 'N/A'}\n` +
    `<b>Due Date:</b> ${data.dueDate || 'N/A'}`
  );
}

// ── Main callback handler ─────────────────────────────────────────────────────
export async function handleTelegramCallback(req: Request, res: Response): Promise<void> {
  // Always respond 200 to Telegram immediately so it doesn't retry
  res.status(200).json({ ok: true });

  const update = req.body;
  const callbackQuery = update?.callback_query;
  if (!callbackQuery) return; // Not a callback update (could be a regular message)
  if (!verifyTelegramCallback(req)) {
    console.warn('[apCallback] rejected unverified telegram callback');
    return;
  }

  const callbackQueryId: string = callbackQuery.id;
  const chatId: number = callbackQuery.message?.chat?.id;
  const messageId: number = callbackQuery.message?.message_id;
  const data: string = callbackQuery.data || '';

  const botToken = getBotToken();
  if (!botToken) {
    console.error('[apCallback] TELEGRAM_BOT_TOKEN not set');
    return;
  }

  const db = admin.firestore();

  try {
    // ── Parse callback data ─────────────────────────────────────────────────
    if (data.startsWith('ap_approve:')) {
      const docId = data.slice('ap_approve:'.length);
      const coll = await reviewCollectionFor(db, docId);
      const preSnap = await db.collection(coll).doc(docId).get();
      if (!preSnap.exists || preSnap.data()?.status !== 'pending_review') {
        await answerCallbackQuery(botToken, callbackQueryId, 'Already reviewed');
        return;
      }
      if (coll === REVIEW_QUEUE_COLLECTION) {
        // Approval creates the AP invoice — the only queue→ledger path.
        try {
          await approveQueueItem(db, docId, 'telegram');
        } catch (e: any) {
          await answerCallbackQuery(botToken, callbackQueryId, `⚠️ ${e?.message || 'Approve failed'}`);
          return;
        }
        await answerCallbackQuery(botToken, callbackQueryId, '✅ Invoice approved');
        const qSnap = await db.collection(coll).doc(docId).get();
        await editMessage(botToken, chatId, messageId,
          buildSummaryText(qSnap.data() || {}, '✅ Approved'));
        return;
      }
      // Legacy prompt (pre-queue ap_invoices doc): approve in place.
      // Intentional transition path — scanner no longer creates these,
      // so it dies out as old keyboards are used/ignored (Claude F6).
      await answerCallbackQuery(botToken, callbackQueryId, '✅ Invoice approved');
      const pre = preSnap.data() as any;
      const stampPatch: Record<string, any> = {};
      if (!pre.projectId && pre.jobName) {
        const attr = attributeByJobName(pre.jobName, await fetchProjectRefs(db));
        if (attr.projectId) {
          stampPatch.projectId = attr.projectId;
          stampPatch.projectIdSource = attr.source;
          stampPatch.jobName = attr.jobName;
        }
      }
      await db.collection('ap_invoices').doc(docId).update({
        ...stampPatch,
        status: 'approved',
        reviewedBy: 'telegram',
        reviewedAt: admin.firestore.Timestamp.now(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      const snap = await db.collection('ap_invoices').doc(docId).get();
      const invoiceData = snap.data() || {};
      await editMessage(
        botToken,
        chatId,
        messageId,
        buildSummaryText(invoiceData, '✅ Approved'),
      );

    } else if (data.startsWith('ap_reject:')) {
      const docId = data.slice('ap_reject:'.length);
      const coll = await reviewCollectionFor(db, docId);
      const preSnap = await db.collection(coll).doc(docId).get();
      if (!preSnap.exists || preSnap.data()?.status !== 'pending_review') {
        await answerCallbackQuery(botToken, callbackQueryId, 'Already reviewed');
        return;
      }
      if (coll === REVIEW_QUEUE_COLLECTION) {
        await rejectQueueItem(db, docId, 'telegram');
        await answerCallbackQuery(botToken, callbackQueryId, '❌ Invoice rejected');
        const qSnap = await db.collection(coll).doc(docId).get();
        await editMessage(botToken, chatId, messageId,
          buildSummaryText(qSnap.data() || {}, '❌ Rejected'));
        return;
      }
      await answerCallbackQuery(botToken, callbackQueryId, '❌ Invoice rejected');
      await db.collection('ap_invoices').doc(docId).update({
        status: 'rejected',
        reviewedBy: 'telegram',
        reviewedAt: admin.firestore.Timestamp.now(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      const snap = await db.collection('ap_invoices').doc(docId).get();
      const invoiceData = snap.data() || {};
      await editMessage(
        botToken,
        chatId,
        messageId,
        buildSummaryText(invoiceData, '❌ Rejected'),
      );

    } else if (data.startsWith('ap_edit_job:')) {
      const docId = data.slice('ap_edit_job:'.length);
      await answerCallbackQuery(botToken, callbackQueryId, 'Select the correct job');
      // Build a keyboard with all known projects (2 per row)
      const rows: any[][] = [];
      for (let i = 0; i < KNOWN_PROJECTS.length; i += 2) {
        const row = [
          { text: KNOWN_PROJECTS[i], callback_data: `ap_set_job:${docId}:${KNOWN_PROJECTS[i]}` },
        ];
        if (KNOWN_PROJECTS[i + 1]) {
          row.push({
            text: KNOWN_PROJECTS[i + 1],
            callback_data: `ap_set_job:${docId}:${KNOWN_PROJECTS[i + 1]}`,
          });
        }
        rows.push(row);
      }
      rows.push([{ text: '❌ No Job Match', callback_data: `ap_set_job:${docId}:none` }]);
      await sendMessage(
        botToken,
        chatId,
        '🏗️ Select the correct job for this invoice:',
        rows,
      );

    } else if (data.startsWith('ap_edit_trade:')) {
      const docId = data.slice('ap_edit_trade:'.length);
      await answerCallbackQuery(botToken, callbackQueryId, 'Select the correct trade');
      // Build a keyboard with all valid trades (3 per row)
      const rows: any[][] = [];
      for (let i = 0; i < VALID_TRADES.length; i += 3) {
        const row: any[] = [];
        for (let j = 0; j < 3 && i + j < VALID_TRADES.length; j++) {
          row.push({
            text: VALID_TRADES[i + j],
            callback_data: `ap_set_trade:${docId}:${VALID_TRADES[i + j]}`,
          });
        }
        rows.push(row);
      }
      await sendMessage(
        botToken,
        chatId,
        '🔧 Select the correct trade for this invoice:',
        rows,
      );

    } else if (data.startsWith('ap_set_job:')) {
      const rest = data.slice('ap_set_job:'.length);
      const colonIdx = rest.indexOf(':');
      const docId = rest.slice(0, colonIdx);
      const jobName = rest.slice(colonIdx + 1);
      const resolvedJob = jobName === 'none' ? null : jobName;
      await answerCallbackQuery(botToken, callbackQueryId, `Job set to: ${resolvedJob || 'None'}`);
      // Stamp projectId only when the picked name is exactly one live
      // project; a duplicate name stays unassigned for the web UI,
      // where the picker carries the real project id.
      const attr = attributeByJobName(resolvedJob, await fetchProjectRefs(db));
      const coll = await reviewCollectionFor(db, docId);
      const preSnap = await db.collection(coll).doc(docId).get();
      if (!preSnap.exists || preSnap.data()?.status !== 'pending_review') return;
      await db.collection(coll).doc(docId).update({
        jobName: attr.jobName,
        projectId: attr.projectId,
        projectIdSource: attr.source,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      // Update the original message if we have messageId in the doc
      const snap = await db.collection(coll).doc(docId).get();
      const invoiceData = snap.data() || {};
      if (invoiceData.telegramMessageId && invoiceData.status === 'pending_review') {
        await editMessage(
          botToken,
          chatId,
          invoiceData.telegramMessageId,
          buildSummaryText(invoiceData, '🟡 Pending Review (Job Updated)'),
          [
            [
              { text: '✅ Approve', callback_data: `ap_approve:${docId}` },
              { text: '❌ Reject', callback_data: `ap_reject:${docId}` },
            ],
            [
              { text: '✏️ Edit Job', callback_data: `ap_edit_job:${docId}` },
              { text: '🔧 Edit Trade', callback_data: `ap_edit_trade:${docId}` },
            ],
          ],
        );
      }

    } else if (data.startsWith('ap_set_trade:')) {
      const rest = data.slice('ap_set_trade:'.length);
      const colonIdx = rest.indexOf(':');
      const docId = rest.slice(0, colonIdx);
      const trade = rest.slice(colonIdx + 1);
      await answerCallbackQuery(botToken, callbackQueryId, `Trade set to: ${trade}`);
      const coll = await reviewCollectionFor(db, docId);
      const preSnap = await db.collection(coll).doc(docId).get();
      if (!preSnap.exists || preSnap.data()?.status !== 'pending_review') return;
      await db.collection(coll).doc(docId).update({
        trade,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      // Update the original message
      const snap = await db.collection(coll).doc(docId).get();
      const invoiceData = snap.data() || {};
      if (invoiceData.telegramMessageId && invoiceData.status === 'pending_review') {
        await editMessage(
          botToken,
          chatId,
          invoiceData.telegramMessageId,
          buildSummaryText(invoiceData, '🟡 Pending Review (Trade Updated)'),
          [
            [
              { text: '✅ Approve', callback_data: `ap_approve:${docId}` },
              { text: '❌ Reject', callback_data: `ap_reject:${docId}` },
            ],
            [
              { text: '✏️ Edit Job', callback_data: `ap_edit_job:${docId}` },
              { text: '🔧 Edit Trade', callback_data: `ap_edit_trade:${docId}` },
            ],
          ],
        );
      }

    } else {
      // Unknown callback — just answer to prevent spinner
      await answerCallbackQuery(botToken, callbackQueryId);
    }
  } catch (e: any) {
    console.error('[apCallback] handler error:', e?.message || e);
    try {
      await answerCallbackQuery(botToken, callbackQueryId, '⚠️ An error occurred');
    } catch {}
  }
}
