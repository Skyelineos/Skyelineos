#!/usr/bin/env node
/**
 * Materio → SkyelineOS selection migration for the Gardanier Residence.
 *
 * Imports the Materio selections CSV export (625 option rows = 612
 * selection items at the Dec 20 2026 export) into
 * projects/{projectId}/selections/{deterministicId}, preserving Materio
 * status / options / vendor / notes / pricing:
 *   OPEN               → proposed / Pending Options
 *   APPROVAL_REQUESTED → proposed / Checking w/ Client (options[] carries
 *                        id + totalCost for the existing approve route)
 *   APPROVED           → approved / Approved with an UNSIGNED legacy
 *                        approval audit entry (no fabricated signature)
 * Internal pricing + internal notes go ONLY to
 * selections/{id}/internal/data (staff/designer). Blank price = unknown
 * (null), never $0. purchaseAuthorization is always 'not_authorized'.
 * Product images from the companion XLSX export (145 anchored PNGs) are
 * matched to option rows and uploaded to Storage at a deterministic
 * project-scoped path with a random download token.
 *
 * Safety:
 *   • DRY-RUN BY DEFAULT. Writes require --execute. Rollback requires
 *     --rollback <batchId> plus --execute to actually delete.
 *   • Verifies the target project doc exists and its name contains
 *     "Gardanier" before anything else.
 *   • Deterministic selection/option ids + batch id derived from the CSV
 *     SHA-256: re-running the same file targets the same docs (idempotent).
 *   • Change-after-approval guard: a selection that was approved in
 *     SkyelineOS (non-Materio approval history) or approved outside this
 *     import is NEVER overwritten — it is reported as a conflict and
 *     skipped, in dry-run and execute alike.
 *   • Before --execute writes, existing target docs (main + internal) are
 *     backed up to a JSON file (path printed; contains internal pricing —
 *     do not commit it).
 *   • Credentials come from GOOGLE_APPLICATION_CREDENTIALS (default
 *     $HOME/.config/skyelineos/muse-service-account.json, the robot
 *     account). Secret values are never printed.
 *
 * Usage:
 *   node scripts/import-materio-gardanier.mjs --csv <export.csv> [--xlsx <export.xlsx>]
 *   node scripts/import-materio-gardanier.mjs --csv <export.csv> --xlsx <export.xlsx> --execute
 *   node scripts/import-materio-gardanier.mjs --rollback <batchId> [--execute]
 *
 * Options: --project-id <id> (default Gardanier), --skip-images,
 *          --backup-dir <dir>, --json (machine-readable report).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import admin from 'firebase-admin';
import JSZip from 'jszip';
import { tsImport } from 'tsx/esm/api';

const {
  parseMaterioCsv,
  buildMaterioSelectionPayloads,
} = await tsImport('../client/src/lib/designer/materioCsv.ts', import.meta.url);

// ── Args ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
};
const EXECUTE = argv.includes('--execute');
const JSON_OUT = argv.includes('--json');
const SKIP_IMAGES = argv.includes('--skip-images');
const IMAGES_ONLY = argv.includes('--images-only');
const IMAGE_OFFSET = Number(arg('--image-offset') || 0);
const IMAGE_LIMIT = Number(arg('--image-limit') || 0);
const CSV_PATH = arg('--csv');
const XLSX_PATH = arg('--xlsx');
const ROLLBACK_BATCH = arg('--rollback');
const PROJECT_ID = arg('--project-id') || '1byrGkmDvVOmDMcnWmeN';
const BACKUP_DIR = arg('--backup-dir') || join(process.cwd(), 'materio-import-backups');
const STORAGE_BUCKET = process.env.FIREBASE_STORAGE_BUCKET || 'skyelineos.firebasestorage.app';
const FIREBASE_PROJECT = process.env.FIREBASE_PROJECT_ID || 'skyelineos';

if (!ROLLBACK_BATCH && !CSV_PATH) {
  console.error('Usage: --csv <export.csv> [--xlsx <export.xlsx>] [--execute]  |  --rollback <batchId> [--execute]');
  process.exit(2);
}
if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
  process.env.GOOGLE_APPLICATION_CREDENTIALS =
    join(homedir(), '.config', 'skyelineos', 'muse-service-account.json');
}
if (!existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
  console.error('Robot credentials not found at GOOGLE_APPLICATION_CREDENTIALS path. Aborting.');
  process.exit(2);
}

admin.initializeApp({
  credential: admin.credential.applicationDefault(),
  projectId: FIREBASE_PROJECT,
  storageBucket: STORAGE_BUCKET,
});
const db = admin.firestore();
const bucket = admin.storage().bucket();

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const norm = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const report = { mode: EXECUTE ? 'execute' : 'dry-run', projectId: PROJECT_ID };

// ── Verify target project (always, before any read/write of selections) ─────
const projectSnap = await db.collection('projects').doc(PROJECT_ID).get();
if (!projectSnap.exists) {
  console.error(`Project ${PROJECT_ID} does not exist. Aborting.`);
  process.exit(1);
}
const project = projectSnap.data() || {};
const projectName = String(project.name || project.projectName || project.title || '');
report.projectName = projectName;
if (!/gardanier/i.test(projectName)) {
  console.error(`Project ${PROJECT_ID} name "${projectName}" does not contain "Gardanier". Aborting.`);
  process.exit(1);
}
const selectionsCol = db.collection('projects').doc(PROJECT_ID).collection('selections');

// ── Rollback ─────────────────────────────────────────────────────────────────
if (ROLLBACK_BATCH) {
  if (!/^materio-[a-z0-9-]+$/.test(ROLLBACK_BATCH)) {
    console.error('Refusing rollback: batch id must look like materio-<hash>.');
    process.exit(2);
  }
  const snap = await selectionsCol.where('materioImportBatchId', '==', ROLLBACK_BATCH).get();
  report.rollbackBatch = ROLLBACK_BATCH;
  report.rollbackDocs = snap.size;
  console.log(`${EXECUTE ? 'EXECUTE' : 'DRY-RUN'} rollback batch ${ROLLBACK_BATCH}: ${snap.size} selection doc(s) on ${projectName}.`);
  if (EXECUTE && snap.size) {
    // Backup first, same as import.
    mkdirSync(BACKUP_DIR, { recursive: true });
    const backup = [];
    for (const doc of snap.docs) {
      const internal = await doc.ref.collection('internal').doc('data').get();
      backup.push({
        selectionId: doc.id,
        main: doc.data(),
        internal: internal.exists ? internal.data() : null,
      });
    }
    const backupPath = join(BACKUP_DIR, `rollback-${ROLLBACK_BATCH}-${Date.now()}.json`);
    writeFileSync(backupPath, JSON.stringify(backup, null, 2));
    console.log(`Backup written: ${backupPath} (contains internal pricing — do not commit)`);
    let batch = db.batch();
    let ops = 0;
    const flush = async () => { if (ops) { await batch.commit(); batch = db.batch(); ops = 0; } };
    for (const doc of snap.docs) {
      batch.delete(doc.ref.collection('internal').doc('data'));
      batch.delete(doc.ref);
      ops += 2;
      if (ops >= 400) await flush();
      // Deterministic image path prefix for this selection.
      await bucket.deleteFiles({
        prefix: `projects/${PROJECT_ID}/selections/${doc.id}/materio/`,
      }).catch(() => {});
    }
    await flush();
    console.log(`Deleted ${snap.size} selection(s) + internal docs + materio images.`);
  }
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

// ── Parse CSV ────────────────────────────────────────────────────────────────
const csvBuf = readFileSync(CSV_PATH);
const fileHash = sha256(csvBuf);
const batchId = `materio-${fileHash.slice(0, 16)}`;
const parsed = parseMaterioCsv(csvBuf.toString('utf8'));
if (parsed.fatalError) {
  console.error(`CSV parse failed: ${parsed.fatalError}`);
  process.exit(1);
}
report.csvFile = basename(CSV_PATH);
report.fileHash = fileHash;
report.batchId = batchId;
report.csvRows = parsed.rows.length;
report.unmappedHeaders = parsed.unmappedHeaders;
report.rowErrors = parsed.rows.filter((r) => r.errors.length).length;

// ── Rooms (match by name; room string is always preserved) ──────────────────
const roomsSnap = await db.collection('projects').doc(PROJECT_ID).collection('rooms').get();
const roomIdByName = new Map();
for (const doc of roomsSnap.docs) {
  const name = String(doc.data()?.name || '').trim().toLowerCase();
  if (name) roomIdByName.set(name, doc.id);
}
report.existingRooms = roomsSnap.size;

// ── XLSX images: extract anchors, match to CSV option rows ──────────────────
// The XLSX is a different Materio export (148 product rows, Image column
// with anchored PNGs). Rows match CSV option rows on
// Location+Category+Item, tie-broken by product-name token overlap.
async function extractXlsxImages(path) {
  const zip = await JSZip.loadAsync(readFileSync(path));
  const read = async (name) => {
    const f = zip.file(name);
    return f ? f.async('string') : '';
  };
  const decodeXml = (s) => s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const sharedStrings = [];
  const ssXml = await read('xl/sharedStrings.xml');
  for (const si of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    sharedStrings.push(
      [...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)]
        .map((m) => decodeXml(m[1])).join('')
    );
  }
  const sheetXml = await read('xl/worksheets/sheet1.xml');
  const sheetRows = [];
  for (const rowMatch of sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = {};
    for (const c of rowMatch[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*)>(?:<v>([\s\S]*?)<\/v>)?/g)) {
      const [, col, attrs, raw] = c;
      cells[col] = raw === undefined ? ''
        : /t="s"/.test(attrs) ? (sharedStrings[Number(raw)] ?? '')
        : decodeXml(raw);
    }
    sheetRows.push(cells);
  }
  const relsXml = await read('xl/drawings/_rels/drawing1.xml.rels');
  const relTarget = new Map(
    [...relsXml.matchAll(/Id="(rId\d+)"[^>]*Target="([^"]+)"/g)]
      .map((m) => [m[1], m[2].replace(/^\.\.\//, 'xl/')])
  );
  const drawingXml = await read('xl/drawings/drawing1.xml');
  const imageBySheetRow = new Map(); // 0-based sheet row → media path
  for (const a of drawingXml.matchAll(
    /<xdr:from><xdr:col>\d+<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>[\s\S]*?<a:blip r:embed="(rId\d+)"/g
  )) {
    const target = relTarget.get(a[2]);
    if (target) imageBySheetRow.set(Number(a[1]), target);
  }
  // Header: A Category, B Location, C Tag, D Scope item, E Product, F Image…
  const out = [];
  sheetRows.slice(1).forEach((cells, i) => {
    const mediaPath = imageBySheetRow.get(i + 1); // +1: header is row 0
    out.push({
      category: cells.A || '', location: cells.B || '',
      itemName: cells.D || '', product: cells.E || '',
      mediaPath: mediaPath || null,
    });
  });
  return { zip, rows: out, anchoredImages: imageBySheetRow.size };
}

function matchImages(xlsxRows, csvRows) {
  const candidatesByKey = new Map();
  for (const row of csvRows) {
    if (row.isPlaceholderOption) continue;
    const key = [norm(row.room), norm(row.category), norm(row.itemName)].join('|');
    if (!candidatesByKey.has(key)) candidatesByKey.set(key, []);
    candidatesByKey.get(key).push(row);
  }
  const tokens = (s) => new Set(norm(s).split(' ').filter(Boolean));
  const score = (a, b) => {
    const ta = tokens(a); const tb = tokens(b);
    let hit = 0;
    for (const t of ta) if (tb.has(t)) hit++;
    return hit / Math.max(1, Math.min(ta.size, tb.size));
  };
  const usedCsvRows = new Set();
  const matches = []; // { xlsxRow, csvRow, how }
  const unmatched = [];
  // Pass 1: exact/strong product match. Pass 2: leftovers in file order
  // within the same item (e.g. two garage-door options whose XLSX product
  // names are identical) — flagged so a human can eyeball them.
  for (const pass of [1, 2]) {
    for (const x of xlsxRows) {
      if (!x.mediaPath || matches.some((m) => m.xlsxRow === x)) continue;
      const key = [norm(x.location), norm(x.category), norm(x.itemName)].join('|');
      const candidates = (candidatesByKey.get(key) || [])
        .filter((r) => !usedCsvRows.has(r.rowNumber));
      if (!candidates.length) {
        if (pass === 2) unmatched.push(x);
        continue;
      }
      const ranked = candidates
        .map((r) => ({ r, s: score(x.product, r.productName || '') }))
        .sort((a, b) => b.s - a.s);
      const strong = ranked[0].s >= 0.5 &&
        (ranked.length === 1 || ranked[0].s > ranked[1].s);
      if (pass === 1 && !strong) continue;
      const pick = pass === 1 ? ranked[0].r : candidates[0];
      usedCsvRows.add(pick.rowNumber);
      matches.push({ xlsxRow: x, csvRow: pick, how: pass === 1 ? 'product-match' : 'order-within-item' });
    }
  }
  return { matches, unmatched };
}

let imageByRowNumber = new Map();
let imageUploads = []; // { rowNumber, buffer, ref }
if (XLSX_PATH && !SKIP_IMAGES) {
  const { zip, rows: xlsxRows, anchoredImages } = await extractXlsxImages(XLSX_PATH);
  const { matches, unmatched } = matchImages(xlsxRows, parsed.rows);
  report.xlsxRows = xlsxRows.length;
  report.xlsxAnchoredImages = anchoredImages;
  report.imagesMatched = matches.length;
  report.imagesOrderAssigned = matches.filter((m) => m.how === 'order-within-item')
    .map((m) => `${m.xlsxRow.location} / ${m.xlsxRow.itemName} → CSV row ${m.csvRow.rowNumber} (${m.csvRow.productName})`);
  report.imagesUnmatched = unmatched.map(
    (x) => `${x.location} / ${x.category} / ${x.itemName} / ${x.product}`
  );
  report.xlsxRowsWithoutImage = xlsxRows.filter((x) => !x.mediaPath).length;
  for (const m of matches) {
    const buffer = await zip.file(m.xlsxRow.mediaPath).async('nodebuffer');
    imageUploads.push({
      rowNumber: m.csvRow.rowNumber,
      filename: basename(m.xlsxRow.mediaPath),
      buffer,
      sha256: sha256(buffer),
    });
  }
}

// ── Build payloads (two passes so image paths can carry option ids) ────────
const importedAtIso = new Date().toISOString();
const baseOpts = {
  projectId: PROJECT_ID, batchId, fileHash, importedAtIso, roomIdByName,
};
let payloads = buildMaterioSelectionPayloads(parsed.rows, baseOpts);
if (imageUploads.length) {
  const optionIdByRow = new Map();
  for (const p of payloads) {
    for (const r of p.internal.materioImport.rows) {
      if (r.optionId) optionIdByRow.set(r.rowNumber, { selectionId: p.selectionId, optionId: r.optionId });
    }
  }
  imageByRowNumber = new Map(imageUploads.map((img) => {
    const { selectionId, optionId } = optionIdByRow.get(img.rowNumber);
    const storagePath =
      `projects/${PROJECT_ID}/selections/${selectionId}/materio/${optionId}.png`;
    // Random download token: never derivable from path/content (Claude
    // P0). Re-imports rotate the URL; rollback deletes the object.
    const token = randomUUID();
    img.storagePath = storagePath;
    img.token = token;
    return [img.rowNumber, {
      storagePath,
      filename: img.filename,
      sha256: img.sha256,
      downloadUrl:
        `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/` +
        `${encodeURIComponent(storagePath)}?alt=media&token=${token}`,
    }];
  }));
  payloads = buildMaterioSelectionPayloads(parsed.rows, { ...baseOpts, imageByRowNumber });
}

// ── Existing state + change-after-approval guard ────────────────────────────
const existingSnap = await selectionsCol.get();
report.existingSelections = existingSnap.size;
const existingById = new Map(existingSnap.docs.map((d) => [d.id, d.data() || {}]));
// Existing internal docs for target ids — approval history decides the
// change-after-approval guard and must survive a re-import.
const existingInternalById = new Map();
await Promise.all(payloads
  .filter((p) => existingById.has(p.selectionId))
  .map(async (p) => {
    const snap = await selectionsCol.doc(p.selectionId)
      .collection('internal').doc('data').get();
    if (snap.exists) existingInternalById.set(p.selectionId, snap.data() || {});
  }));
const conflicts = [];
const writable = [];
for (const p of payloads) {
  const existing = existingById.get(p.selectionId);
  if (!existing) { writable.push(p); continue; }
  const existingApproved =
    existing.pipelineStatus === 'approved' ||
    existing.clientApprovalStatus === 'Approved' ||
    ['ordered', 'delivered', 'installed'].includes(existing.pipelineStatus);
  const sameBatch = existing.materioImportBatchId === batchId;
  if (existingApproved && existing.source !== 'materio') {
    conflicts.push({
      selectionId: p.selectionId, item: `${p.item.room} / ${p.item.itemName}`,
      reason: 'existing selection is approved and was not created by Materio import — refusing to overwrite',
    });
    continue;
  }
  const history = existingInternalById.get(p.selectionId)?.approvalHistory || [];
  const approvedInApp = history.some((h) => h && h.source !== 'materio-import');
  const wouldChangeApproval =
    existing.selectedOptionId !== p.main.selectedOptionId ||
    existing.selectedAmount !== p.main.selectedAmount ||
    p.main.pipelineStatus !== 'approved';
  if (existingApproved && wouldChangeApproval && (approvedInApp || !sameBatch)) {
    // Approved after a previous import (possibly by the client in-app):
    // a changed re-import must not silently rewrite the approval.
    conflicts.push({
      selectionId: p.selectionId, item: `${p.item.room} / ${p.item.itemName}`,
      reason: approvedInApp
        ? 'selection was approved in SkyelineOS after import and this file would change its selected option/amount/status — refusing to overwrite (change-after-approval)'
        : 'existing Materio selection is approved and this file would change its selected option/amount/status — refusing to overwrite (change-after-approval)',
    });
    continue;
  }
  writable.push(p);
}
report.conflicts = conflicts;

// ── Plan summary ─────────────────────────────────────────────────────────────
const countBy = (fn) => {
  const out = {};
  for (const p of payloads) { const k = fn(p); out[k] = (out[k] || 0) + 1; }
  return out;
};
report.items = payloads.length;
report.byMaterioStatus = countBy((p) => p.item.materioStatus || 'NONE');
report.byPipelineStatus = countBy((p) => p.main.pipelineStatus);
report.byClientApprovalStatus = countBy((p) => p.main.clientApprovalStatus);
report.optionsTotal = payloads.reduce((n, p) => n + p.main.options.length, 0);
report.needsOptions = payloads.filter((p) => p.main.needsOptions).length;
report.pricingComplete = payloads.filter((p) => p.main.pricingComplete).length;
report.pricingUnknown = payloads.filter((p) => p.main.pricingState === 'unknown').length;
report.pricingZero = payloads.filter((p) => p.main.pricingState === 'zero').length;
report.vendorMissing = payloads.filter((p) => p.main.vendorMissing).length;
report.roomsMatched = payloads.filter((p) => p.main.roomId).length;
report.roomsUnmatchedLocations = [...new Set(
  payloads.filter((p) => !p.main.roomId).map((p) => p.item.room)
)];
report.writable = writable.length;
report.alreadyExisting = payloads.filter((p) => existingById.has(p.selectionId)).length;
const knownClientTotal = parsed.rows.reduce((s, r) => s + (r.selectedAmount ?? 0), 0);
report.knownClientPriceTotal = Math.round(knownClientTotal * 100) / 100;
report.unknownPriceRows = parsed.rows.filter((r) => r.selectedAmount === null).length;

console.log(
  `${EXECUTE ? 'EXECUTE' : 'DRY-RUN'} Materio import → ${projectName} (${PROJECT_ID})\n` +
  `  CSV rows ${report.csvRows} → items ${report.items} ` +
  `(OPEN ${report.byMaterioStatus.OPEN || 0}, APPROVAL_REQUESTED ${report.byMaterioStatus.APPROVAL_REQUESTED || 0}, ` +
  `APPROVED ${report.byMaterioStatus.APPROVED || 0}); options ${report.optionsTotal}, needs-options ${report.needsOptions}\n` +
  `  pricing: complete ${report.pricingComplete}, unknown ${report.pricingUnknown}, zero ${report.pricingZero}, ` +
  `vendor-missing ${report.vendorMissing}; known client total $${report.knownClientPriceTotal}\n` +
  `  existing selections ${report.existingSelections} (already-imported ids ${report.alreadyExisting}), ` +
  `rooms ${report.existingRooms} (matched items ${report.roomsMatched}), conflicts ${conflicts.length}\n` +
  `  batch ${batchId}, file sha256 ${fileHash.slice(0, 12)}…`
);
if (XLSX_PATH && !SKIP_IMAGES) {
  console.log(
    `  images: anchored ${report.xlsxAnchoredImages}, matched ${report.imagesMatched}, ` +
    `order-assigned ${report.imagesOrderAssigned.length}, unmatched ${report.imagesUnmatched.length}, ` +
    `xlsx rows without image ${report.xlsxRowsWithoutImage}`
  );
  for (const line of report.imagesOrderAssigned) console.log(`    order-assigned: ${line}`);
  for (const line of report.imagesUnmatched) console.log(`    unmatched image: ${line}`);
}
for (const c of conflicts) console.log(`  CONFLICT ${c.selectionId} ${c.item}: ${c.reason}`);
if (report.roomsUnmatchedLocations.length) {
  console.log(`  locations with no rooms doc (room string preserved, roomId null): ${report.roomsUnmatchedLocations.join('; ')}`);
}

if (!EXECUTE) {
  console.log('Dry-run only — nothing written. Re-run with --execute to import.');
  if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
  process.exit(conflicts.length ? 3 : 0);
}

// ── Execute: backup → upload images → batch writes ──────────────────────────
mkdirSync(BACKUP_DIR, { recursive: true });
const backup = [];
for (const p of IMAGES_ONLY ? [] : writable) {
  if (!existingById.has(p.selectionId)) continue;
  const internalSnap = await selectionsCol.doc(p.selectionId)
    .collection('internal').doc('data').get();
  backup.push({
    selectionId: p.selectionId,
    main: existingById.get(p.selectionId),
    internal: internalSnap.exists ? internalSnap.data() : null,
  });
}
const backupPath = join(BACKUP_DIR, `import-${batchId}-${Date.now()}.json`);
writeFileSync(backupPath, JSON.stringify({ batchId, fileHash, backup }, null, 2));
console.log(`Backup of ${backup.length} existing doc(s) written: ${backupPath} (contains internal pricing — do not commit)`);
report.backupPath = backupPath;

let uploaded = 0;
const uploadOne = async (img) => {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await bucket.file(img.storagePath).save(img.buffer, {
        resumable: false,
        contentType: 'image/png',
        metadata: { metadata: {
          firebaseStorageDownloadTokens: img.token,
          materioImportBatchId: batchId,
          sha256: img.sha256,
        } },
      });
      return;
    } catch (e) {
      if (attempt === 3) throw e;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
};
const uploadsSlice = IMAGE_LIMIT ? imageUploads.slice(IMAGE_OFFSET, IMAGE_OFFSET + IMAGE_LIMIT) : imageUploads.slice(IMAGE_OFFSET);
for (let i = 0; i < uploadsSlice.length; i += 2) {
  await Promise.all(uploadsSlice.slice(i, i + 2).map(uploadOne));
  uploaded += Math.min(2, uploadsSlice.length - i);
  console.log(`  images ${uploaded}/${uploadsSlice.length} (offset ${IMAGE_OFFSET})`);
}
report.imagesUploaded = uploaded;
console.log(`Uploaded ${uploaded} image(s) to Storage.`);

const now = admin.firestore.FieldValue.serverTimestamp();
let batch = db.batch();
let ops = 0;
let written = 0;
const flush = async () => { if (ops) { await batch.commit(); batch = db.batch(); ops = 0; } };
const writeList = IMAGES_ONLY ? writable.filter((p) => uploadsSlice.some((img) => img.storagePath.includes(`/${p.selectionId}/`))) : writable;
for (const p of writeList) {
  const existing = existingById.get(p.selectionId);
  const mainRef = selectionsCol.doc(p.selectionId);
  // Images-only chunk: keep existing imageUrls for options outside this
  // chunk (their tokens were minted by an earlier chunk run).
  const mainWrite = IMAGES_ONLY && existing?.options ? {
    ...p.main,
    options: (p.main.options || []).map((o) => {
      const uploadedHere = uploadsSlice.some((img) => img.storagePath.endsWith(`/${o.id}.png`));
      const prior = existing.options.find((e) => e.id === o.id);
      return uploadedHere || !prior?.imageUrl ? o : { ...o, imageUrl: prior.imageUrl };
    }),
  } : p.main;
  batch.set(mainRef, {
    ...mainWrite,
    ...(existing?.createdAt ? {} : { createdAt: now }),
    updatedAt: now,
  });
  // Preserve any in-app approval history; only the Materio legacy entry
  // is refreshed by a re-import.
  const priorHistory = existingInternalById.get(p.selectionId)?.approvalHistory || [];
  const keptHistory = priorHistory.filter((h) => h && h.source !== 'materio-import');
  const internalWrite = { ...p.internal, updatedAt: now };
  if (keptHistory.length || p.internal.approvalHistory) {
    internalWrite.approvalHistory = [
      ...(p.internal.approvalHistory || []),
      ...keptHistory,
    ];
  }
  batch.set(mainRef.collection('internal').doc('data'), internalWrite, { merge: true });
  ops += 2;
  written++;
  if (ops >= 400) await flush();
}
await flush();
report.written = written;
console.log(
  `Wrote ${written} selection(s) + internal docs (batch ${batchId}). ` +
  `${conflicts.length} conflict(s) skipped. Rollback: --rollback ${batchId} --execute`
);
if (JSON_OUT) console.log(JSON.stringify(report, null, 2));
process.exit(conflicts.length ? 3 : 0);
