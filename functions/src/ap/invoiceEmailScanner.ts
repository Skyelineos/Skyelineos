// AP Invoice Email Scanner
// ========================
//
// Scans the connected Gmail account for emails from the last 48 hours that
// look like invoices / bills. For each unprocessed candidate:
//   1. Extracts sender, subject, body text, and any PDF/image attachments.
//   2. Uploads attachments to Firebase Storage at ap-invoices/{YYYY-MM}/{msgId}/{filename}.
//   3. Calls Claude Haiku to classify vendor, amount, dates, job, trade, and confidence.
//   4. Queues the extraction in `invoice_review_queue` as pending_review
//      — nothing reaches `ap_invoices` until a human approves.
//   5. Emails a review prompt; approve/reject in SkyelineOS at /ap.
//
// Exports:
//   scanInvoices(db)   — shared async logic (used by both route + scheduled fn)
//   scheduledApScan    — Firebase onSchedule function (every 30 min)

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { google } from 'googleapis';
// Anthropic import removed — scanner is now zero-token (uses deterministic classifyInvoice)
import { getAuthorizedClient } from '../ingestionLab/googleClient';
import { extractInvoiceFromStoragePath } from './pdfExtractor';
import { classifyInvoice } from './invoiceClassifier';
import { sendAdminEmail, appBaseUrl } from '../notifications/adminEmail';
import { enqueueExtractedInvoice, REVIEW_QUEUE_COLLECTION } from './invoiceReviewQueue';

// admin.initializeApp() is called in index.ts — do not call here

// ── Secret refs ──────────────────────────────────────────────────────────────
const RESEND_API_KEY = defineSecret('RESEND_API_KEY');
const GOOGLE_CLIENT_ID_SECRET = defineSecret('GOOGLE_CLIENT_ID');
const GOOGLE_CLIENT_SECRET_SECRET = defineSecret('GOOGLE_CLIENT_SECRET');

// ── Constants ─────────────────────────────────────────────────────────────────
export const KNOWN_PROJECTS = [
  'Maple Manor',
  'Maple Lakes',
  'Rosecroft',
  'Crestview Solace',
  'Belmont',
  'Montclair',
  'Carrington',
  'Cascade',
  'Ashford',
];

export const VALID_TRADES = [
  'Framing',
  'Concrete',
  'Electrical',
  'Plumbing',
  'HVAC',
  'Roofing',
  'Drywall',
  'Flooring',
  'Painting',
  'Landscaping',
  'Cabinets',
  'Countertops',
  'Windows',
  'Doors',
  'Insulation',
  'Excavation',
  'Foundation',
  'Masonry',
  'Tile',
  'Hardware',
  'Materials',
  'Subcontractor',
  'Professional Services',
  'Other',
];

const INVOICE_SUBJECT_KEYWORDS = [
  'invoice',
  'bill',
  'statement',
  'receipt',
  'payment due',
  'amount due',
  'please remit',
  'remittance',
  'purchase order',
];

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

// ── AP Invoice document shape ─────────────────────────────────────────────────
export interface ApInvoice {
  gmailMessageId: string;
  gmailThreadId: string;
  source: 'gmail_scan';
  vendor: string;
  invoiceNumber?: string | null;
  dedupeKey?: string | null;
  amount: number | null;
  invoiceDate: string | null;
  dueDate: string | null;
  jobName: string | null;
  /** Stamped when jobName matched exactly one live project; else null. */
  projectId: string | null;
  projectIdSource: 'explicit' | 'name_match' | null;
  trade: string;
  confidence: 'high' | 'medium' | 'low';
  status: 'auto_approved' | 'pending_review' | 'approved' | 'rejected';
  paymentStatus: 'unpaid' | 'paid' | 'partial';
  paidDate: string | null;
  paidAmount: number | null;
  aiNotes: string;
  subject: string;
  fromEmail: string;
  fromName: string;
  attachmentPaths: string[];
  rawBodySnippet: string;
  createdAt: FieldValue;
  updatedAt: FieldValue;
  reviewedBy: string | null;
  reviewedAt: Timestamp | null;
}

// ── Claude AI classification ──────────────────────────────────────────────────
interface AiClassification {
  vendor: string;
  amount: number | null;
  invoiceDate: string | null;
  dueDate: string | null;
  jobName: string | null;
  trade: string;
  confidence: 'high' | 'medium' | 'low';
  notes: string;
}

// classifyWithClaude removed — replaced by deterministic classifyInvoice (zero tokens)

// ── Email review prompt ───────────────────────────────────────────────────────
// Approve/reject is in-app only (Accounts Payable page, PATCH status).
// The email just tells Tyler a medium/low-confidence invoice is waiting.
async function sendInvoiceReviewEmail(
  docId: string,
  invoice: Partial<ApInvoice> & { vendor: string },
): Promise<void> {
  const amt = invoice.amount != null
    ? new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(invoice.amount)
    : 'Unknown amount';
  const link = `${appBaseUrl()}/ap`;
  const subject = `AP invoice needs review: ${invoice.vendor} — ${amt}`;
  const lines = [
    `Vendor: ${invoice.vendor}`,
    `Amount: ${amt}`,
    `Job: ${invoice.jobName || 'Unknown'}`,
    `Trade: ${invoice.trade || 'Other'}`,
    `Confidence: ${invoice.confidence}`,
    `Subject: ${invoice.subject || ''}`,
    `From: ${invoice.fromName || ''} <${invoice.fromEmail || ''}>`,
    `Invoice date: ${invoice.invoiceDate || 'N/A'}`,
    `Due date: ${invoice.dueDate || 'N/A'}`,
    '',
    invoice.aiNotes || '',
    '',
    `Approve or reject in SkyelineOS: ${link}`,
    `(Invoice id: ${docId})`,
  ];
  const html =
    `<h2>AP Invoice — Needs Review</h2>` +
    `<p><b>Vendor:</b> ${escHtml(invoice.vendor)}<br>` +
    `<b>Amount:</b> ${amt}<br>` +
    `<b>Job:</b> ${escHtml(invoice.jobName || 'Unknown')}<br>` +
    `<b>Trade:</b> ${escHtml(invoice.trade || 'Other')}<br>` +
    `<b>Confidence:</b> ${escHtml(String(invoice.confidence || ''))}<br>` +
    `<b>Subject:</b> ${escHtml(invoice.subject || '')}<br>` +
    `<b>From:</b> ${escHtml(invoice.fromName || '')} &lt;${escHtml(invoice.fromEmail || '')}&gt;<br>` +
    `<b>Invoice date:</b> ${escHtml(invoice.invoiceDate || 'N/A')}<br>` +
    `<b>Due date:</b> ${escHtml(invoice.dueDate || 'N/A')}</p>` +
    `<p><i>${escHtml(invoice.aiNotes || '')}</i></p>` +
    `<p><a href="${link}">Approve or reject in SkyelineOS</a></p>`;
  await sendAdminEmail(subject, lines.join('\n'), html);
}

function escHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ── Gmail helpers ─────────────────────────────────────────────────────────────

function getHeader(headers: any[], name: string): string {
  return (
    (headers || []).find((h: any) => h.name?.toLowerCase() === name.toLowerCase())?.value || ''
  );
}

function extractEmail(rawFrom: string): string {
  const angle = rawFrom.match(/<([^>]+)>/);
  if (angle) return angle[1].trim();
  const bare = rawFrom.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return bare ? bare[0] : rawFrom;
}

function extractBodyText(payload: any): string {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    return decodeBase64Url(payload.body.data);
  }
  if (payload.parts && payload.parts.length) {
    const texts: string[] = [];
    for (const part of payload.parts) {
      const t = extractBodyText(part);
      if (t) texts.push(t);
    }
    if (texts.length) return texts.join('\n\n');
  }
  if (payload.mimeType === 'text/html' && payload.body?.data) {
    return stripHtml(decodeBase64Url(payload.body.data));
  }
  return '';
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeBase64Url(s: string): string {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
}

interface AttachmentPart {
  filename: string;
  mimeType: string;
  attachmentId: string;
}

function findAttachmentParts(payload: any): AttachmentPart[] {
  const parts: AttachmentPart[] = [];
  function walk(p: any) {
    if (!p) return;
    if (p.filename && p.filename.length > 0 && p.body?.attachmentId) {
      const mime = p.mimeType || 'application/octet-stream';
      // Only download PDFs and supported images
      if (mime === 'application/pdf' || SUPPORTED_IMAGE_MIMES.has(mime)) {
        parts.push({ filename: p.filename, mimeType: mime, attachmentId: p.body.attachmentId });
      }
    }
    for (const child of p.parts || []) walk(child);
  }
  walk(payload);
  return parts;
}

function isLikelyInvoiceEmail(subject: string, attachmentFilenames: string[]): boolean {
  const subjectLower = subject.toLowerCase();
  if (INVOICE_SUBJECT_KEYWORDS.some((kw) => subjectLower.includes(kw))) return true;
  // Has a PDF attachment — could be an invoice even without a keyword subject
  if (attachmentFilenames.some((f) => f.toLowerCase().endsWith('.pdf'))) return true;
  return false;
}

// ── Main scanner function ─────────────────────────────────────────────────────
export interface ScanResult {
  newCount: number;
  skippedCount: number;
  errorCount: number;
  errors: string[];
  scannedCount: number;
}

export async function scanInvoices(
  db: FirebaseFirestore.Firestore,
  options: {
    lookbackDays?: number; // default 2; pass 90 for historical backfill
  } = {},
): Promise<ScanResult> {
  const result: ScanResult = { newCount: 0, skippedCount: 0, errorCount: 0, errors: [], scannedCount: 0 };

  // ── Authorize Gmail ───────────────────────────────────────────────────────
  let auth: any;
  try {
    auth = await getAuthorizedClient(db, 'gmail');
  } catch (e: any) {
    const msg = `Gmail auth failed: ${e?.message}`;
    console.error('[apScan]', msg);
    result.errors.push(msg);
    result.errorCount += 1;
    return result;
  }

  const gmail = google.gmail({ version: 'v1', auth });

  // ── Fetch live project names from Firestore ──────────────────────────
  let liveProjects: string[] = [];
  let liveProjectRefs: Array<{ id: string; name: string }> = [];
  try {
    const projectsSnap = await db.collection('projects').get();
    liveProjectRefs = projectsSnap.docs
      .map((d) => ({
        id: d.id,
        name: String(d.data().name || d.data().projectName || '').trim(),
      }))
      .filter((p) => p.name);
    liveProjects = liveProjectRefs.map((p) => p.name);
    if (liveProjects.length === 0) liveProjects = KNOWN_PROJECTS;
    console.log(`[apScan] Using ${liveProjects.length} projects for classification`);
  } catch {
    liveProjects = KNOWN_PROJECTS;
  }

  // ── Build query window (default 48h; configurable via lookbackDays) ──────────
  const lookbackMs = (options.lookbackDays ?? 2) * 24 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - lookbackMs);
  const yyyy = cutoff.getFullYear();
  const mm = String(cutoff.getMonth() + 1).padStart(2, '0');
  const dd = String(cutoff.getDate()).padStart(2, '0');
  const dateStr = `${yyyy}/${mm}/${dd}`;

  const keywordQuery = INVOICE_SUBJECT_KEYWORDS
    .map((kw) => (kw.includes(' ') ? `subject:"${kw}"` : `subject:${kw}`))
    .join(' OR ');
  const gmailQuery = `after:${dateStr} (${keywordQuery} OR filename:pdf)`;

  // ── List matching messages ─────────────────────────────────────────────────
  const messageIds: string[] = [];
  let pageToken: string | undefined = undefined;
  try {
    do {
      const listRes: any = await gmail.users.messages.list({
        userId: 'me',
        q: gmailQuery,
        maxResults: 100,
        ...(pageToken ? { pageToken } : {}),
      });
      for (const m of listRes.data.messages || []) {
        if (m.id) messageIds.push(m.id);
      }
      pageToken = listRes.data.nextPageToken || undefined;
    } while (pageToken);
  } catch (e: any) {
    const msg = `Gmail list failed: ${e?.message}`;
    console.error('[apScan]', msg);
    result.errors.push(msg);
    result.errorCount += 1;
    return result;
  }

  result.scannedCount = messageIds.length;
  console.log(`[apScan] Found ${messageIds.length} candidate messages`);

  const storage = admin.storage().bucket('skyelineos.firebasestorage.app');
  const nowYYYYMM = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

  // ── Process each message ───────────────────────────────────────────────────
  for (const msgId of messageIds) {
    try {
      // Idempotency check
      const existing = await db
        .collection('ap_invoices')
        .where('gmailMessageId', '==', msgId)
        .limit(1)
        .get();
      const existingQueued = existing.empty
        ? await db.collection(REVIEW_QUEUE_COLLECTION)
            .where('gmailMessageId', '==', msgId).limit(1).get()
        : null;
      if (!existing.empty || (existingQueued && !existingQueued.empty)) {
        result.skippedCount += 1;
        continue;
      }

      // Fetch full message
      const msg: any = await gmail.users.messages.get({
        userId: 'me',
        id: msgId,
        format: 'full',
      });

      const headers = msg.data.payload?.headers || [];
      const fromHeader = getHeader(headers, 'From');
      const subject = getHeader(headers, 'Subject');
      const dateHeader = getHeader(headers, 'Date');
      const fromEmail = extractEmail(fromHeader);
      const fromName = fromHeader.replace(/<[^>]+>/, '').trim().replace(/^"/, '').replace(/"$/, '').trim() || fromEmail;

      const bodyText = extractBodyText(msg.data.payload);
      const attachmentParts = findAttachmentParts(msg.data.payload);
      const attachmentFilenames = attachmentParts.map((p) => p.filename);

      // Filter: only process if it looks like an invoice
      if (!isLikelyInvoiceEmail(subject, attachmentFilenames)) {
        result.skippedCount += 1;
        continue;
      }

      // Download and store attachments
      const attachmentPaths: string[] = [];
      for (const part of attachmentParts) {
        try {
          const attRes: any = await gmail.users.messages.attachments.get({
            userId: 'me',
            messageId: msgId,
            id: part.attachmentId,
          });
          if (attRes.data.data) {
            const buffer = Buffer.from(
              attRes.data.data.replace(/-/g, '+').replace(/_/g, '/'),
              'base64',
            );
            // Sanitize filename
            const safeFilename = part.filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
            const safeMsgId = msgId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
            const storagePath = `ap-invoices/${nowYYYYMM}/${safeMsgId}/${safeFilename}`;
            const file = storage.file(storagePath);
            await file.save(buffer, {
              metadata: { contentType: part.mimeType },
              resumable: false,
            });
            attachmentPaths.push(storagePath);
          }
        } catch (attErr: any) {
          console.warn(`[apScan] attachment download failed for ${part.filename}:`, attErr?.message);
        }
      }

      // ── PDF text extraction — deterministic, no AI ───────────────────────────
      // Reads the PDF text layer directly (pdf-parse). No Claude vision call.
      // Only falls back to AI if text layer is empty (image-only PDF).
      let pdfOcr: { amount: number | null; invoiceDate: string | null; dueDate: string | null; vendor: string | null; invoiceNumber: string | null; confidence: 'high' | 'medium' | 'low' } | null = null;
      const firstPdf = attachmentPaths.find((p) =>
        /\.(pdf|jpg|jpeg|png|webp)$/i.test(p)
      );
      if (firstPdf) {
        const extracted = await extractInvoiceFromStoragePath(firstPdf, admin.storage());
        if (extracted) {
          pdfOcr = {
            amount: extracted.amount,
            invoiceDate: extracted.invoiceDate,
            dueDate: extracted.dueDate,
            vendor: extracted.vendor,
            invoiceNumber: extracted.invoiceNumber,
            confidence: extracted.confidence,
            rawText: extracted.rawText,  // passed to classifier for job matching
          } as any;
          if (extracted.amount) {
            console.warn(`[apScan] PDF text extracted amount $${extracted.amount} from ${firstPdf}`);
          }
        }
      }

      // ── Deterministic classification — zero tokens, zero AI cost ──────────────────
      const classified = classifyInvoice({
        fromName,
        fromEmail,
        subject,
        bodySnippet: bodyText.slice(0, 1500),
        attachmentFilenames,
        pdfText: pdfOcr ? (pdfOcr as any).rawText || '' : '',
        knownProjects: liveProjects,
      });

      // Merge: PDF extractor wins on amounts/dates; classifier wins on vendor/trade/job
      const classification: AiClassification = {
        vendor:      classified.vendor,
        amount:      pdfOcr?.amount      ?? null,
        invoiceDate: pdfOcr?.invoiceDate ?? null,
        dueDate:     pdfOcr?.dueDate     ?? null,
        jobName:     classified.jobName,
        trade:       classified.trade,
        confidence:  classified.confidence,
        notes:       classified.notes,
      };

      // Human-review queue: EVERY extraction waits as pending_review —
      // no auto_approved path. In-app approval is the only route to
      // ap_invoices. Unmatched/ambiguous jobName stays projectId: null.
      const queued = await enqueueExtractedInvoice(db, {
        vendor: classification.vendor,
        invoiceNumber: pdfOcr?.invoiceNumber ?? null,
        amount: classification.amount,
        invoiceDate: classification.invoiceDate,
        dueDate: classification.dueDate,
        jobName: classification.jobName,
        trade: classification.trade,
        confidence: classification.confidence,
        aiNotes: classification.notes,
        attachmentPaths,
        gmailMessageId: msgId,
        gmailThreadId: msg.data.threadId || '',
        subject,
        fromEmail,
        fromName,
        rawBodySnippet: bodyText.slice(0, 500),
      }, 'gmail_scan');

      if (queued.duplicate) {
        result.skippedCount += 1;
        console.log(`[apScan] duplicate skipped for msg ${msgId} — ${classification.vendor} (queue ${queued.id})`);
        continue;
      }
      result.newCount += 1;
      console.log(`[apScan] queued ${queued.id} for msg ${msgId} — ${classification.vendor} / ${classification.trade} / pending_review`);

      // Email prompt for every queued invoice (all need a human).
      await sendInvoiceReviewEmail(queued.id, {
        vendor: classification.vendor,
        amount: classification.amount,
        jobName: classification.jobName,
        trade: classification.trade,
        confidence: classification.confidence,
        subject, fromEmail, fromName,
        invoiceDate: classification.invoiceDate,
        dueDate: classification.dueDate,
        aiNotes: classification.notes,
      } as any);
    } catch (e: any) {
      const errMsg = `${msgId}: ${e?.message || 'unknown'}`;
      console.error('[apScan] message processing error:', errMsg);
      result.errors.push(errMsg);
      result.errorCount += 1;
    }
  }

  console.log(
    `[apScan] done — scanned=${result.scannedCount} new=${result.newCount} skipped=${result.skippedCount} errors=${result.errorCount}`,
  );
  return result;
}

// ── Scheduled Cloud Function (every 30 minutes) ───────────────────────────────
export const scheduledApScan = onSchedule(
  {
    schedule: '*/30 * * * *',
    timeZone: 'America/Denver',
    secrets: [
      RESEND_API_KEY,
      GOOGLE_CLIENT_ID_SECRET,
      GOOGLE_CLIENT_SECRET_SECRET,
    ],
    memory: '512MiB',
    timeoutSeconds: 300,
  },
  async () => {
    const db = admin.firestore();
    void RESEND_API_KEY.value();
    await scanInvoices(db);
  },
);
