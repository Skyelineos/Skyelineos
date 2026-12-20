// CSV export of already-loaded rows (wave33: three Financials Export
// buttons were dead). RFC4180 quoting; formula-injection guard for
// cells starting with = + - @ (spreadsheet apps execute those).
export function rowsToCsv(rows: Record<string, unknown>[]): string {
  if (!rows.length) return '';
  const headers: string[] = [];
  for (const r of rows) for (const k of Object.keys(r)) {
    if (!headers.includes(k)) headers.push(k);
  }
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Wave35: leading-space formula cells are trimmed then evaluated
    // by spreadsheet importers; plain negative numbers stay numeric.
    const numeric = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(s);
    if (!numeric && /^[\s\u0000-\u001f\u007f\u200b-\u200d]*[=+\-@|]/.test(s)) s = `'${s}`;
    // Quote on ; and tab too: semicolon-locale Excel / TSV import
    // would otherwise split 'a;=SUM(1+1)' into a live formula cell.
    return /[",\n\r;\t]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.map(h => cell(h)).join(','), ...rows.map(r => headers.map(h => cell(r[h])).join(','))].join('\r\n');
}

export function downloadCsv(filename: string, rows: Record<string, unknown>[]): boolean {
  const csv = rowsToCsv(rows);
  if (!csv) return false;
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  return true;
}
