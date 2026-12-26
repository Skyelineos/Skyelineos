// Printable approval snapshot — pure HTML builder (no DOM access here;
// the caller opens a print window and writes this document into it, so the
// browser's own "Save as PDF" produces the PDF). Everything interpolated is
// HTML-escaped; unknown values print as "—", never as $0 or blank guesses.
import {
  PIPELINE_LABELS,
  derivePipelineStatus,
  groupSelectionsByRoom,
  isPurchaseAuthorized,
  type PipelineSelection,
} from './pipeline';

export function escapeHtml(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) && v !== 0
    ? `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : '—';
}

export interface SnapshotSelection extends PipelineSelection {
  allowanceAmount?: number | null;
}

export function buildSelectionSnapshotHtml(opts: {
  projectName: string;
  roomName?: string;
  selections: SnapshotSelection[];
  rooms?: { id: string; name: string }[];
  generatedAtIso?: string;
}): string {
  const generated = opts.generatedAtIso || new Date().toISOString();
  const boards = groupSelectionsByRoom(opts.selections, opts.rooms || []);
  const sections = boards
    .filter((b) => b.selections.length)
    .map((board) => {
      const rows = board.selections
        .map((s) => {
          const status = derivePipelineStatus(s);
          const approval =
            status === 'proposed'
              ? 'Not approved'
              : `Approved v${Number(s.approvalVersion) || 1}` +
                (isPurchaseAuthorized(s)
                  ? ' · purchase authorized'
                  : ' · purchase NOT authorized');
          return `<tr>
            <td>${escapeHtml(s.itemName || s.category || 'Untitled')}</td>
            <td>${escapeHtml(s.category || '—')}</td>
            <td>${escapeHtml(s.vendor || '—')}</td>
            <td>${escapeHtml(s.sku || '—')}</td>
            <td>${escapeHtml(s.manufacturer || '—')}</td>
            <td class="num">${money(s.unitPrice)}</td>
            <td class="num">${s.quantity ?? '—'}</td>
            <td class="num">${money(s.selectedAmount)}</td>
            <td class="num">${s.leadTimeDays != null ? `${s.leadTimeDays}d` : '—'}</td>
            <td>${PIPELINE_LABELS[status]}<br><small>${escapeHtml(approval)}</small></td>
          </tr>`;
        })
        .join('\n');
      const unknownNote = board.unknownPriceCount
        ? ` <small>(${board.unknownPriceCount} item(s) with unknown price not included)</small>`
        : '';
      return `<h2>${escapeHtml(board.roomName)}</h2>
      <table><thead><tr>
        <th>Item</th><th>Category</th><th>Vendor</th><th>SKU</th>
        <th>Manufacturer</th><th class="num">Unit price</th><th class="num">Qty</th>
        <th class="num">Selected</th><th class="num">Lead</th><th>Status</th>
      </tr></thead><tbody>${rows}</tbody></table>
      <p class="total">Known total: ${money(board.knownTotal)}${unknownNote}</p>`;
    })
    .join('\n');

  return `<!doctype html>
<html><head><meta charset="utf-8">
<title>Selections snapshot — ${escapeHtml(opts.projectName)}</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;color:#141414;margin:32px}
  h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:24px 0 8px}
  .meta{color:#666;font-size:12px;margin-bottom:8px}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th,td{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}
  th{border-bottom:2px solid #C9A96E}
  .num{text-align:right;font-variant-numeric:tabular-nums}
  .total{font-size:12px;font-weight:600}
  .disclaimer{margin-top:28px;border:1px solid #C9A96E;padding:10px 12px;font-size:12px}
  @media print{body{margin:16px}}
</style></head><body>
<h1>Selections snapshot — ${escapeHtml(opts.projectName)}${opts.roomName ? ` · ${escapeHtml(opts.roomName)}` : ''}</h1>
<p class="meta">Generated ${escapeHtml(generated.slice(0, 10))} · ${opts.selections.length} selection(s)</p>
${sections || '<p>No selections.</p>'}
<p class="disclaimer"><strong>Approval is not purchase authorization.</strong>
An approved selection records the client's design choice (with its approval
version). Nothing is ordered until a staff member separately authorizes the
purchase for that item.</p>
</body></html>`;
}
