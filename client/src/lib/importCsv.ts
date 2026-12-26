/**
 * importCsv — CSV parsing for the Import Center.
 *
 * Extracted from ImportCenter.tsx (wave29) and fixed: the old parser
 * split the text into lines first, so a quoted field containing a
 * newline (common in scope-of-work text exported from Excel/Sheets)
 * shattered into bogus rows, and `""` escaped quotes toggled the
 * in-quote state instead of producing a literal quote.
 *
 * This is an RFC 4180-ish single-pass parser:
 *  - quoted fields may contain commas, CR, and LF;
 *  - `""` inside a quoted field is one literal `"`;
 *  - CRLF, LF, and bare CR all end a record outside quotes;
 *  - a leading UTF-8 BOM (Excel's default CSV export) is stripped;
 *  - unquoted fields are trimmed (matching the old parser); quoted
 *    field contents are preserved verbatim;
 *  - fully blank records are skipped;
 *  - an unterminated quote is lenient: the rest of the input is the
 *    field (a truncated export still imports what it has).
 */

export interface ParsedCsv {
  headers: string[];
  rows: Record<string, string>[];
}

export function parseCSV(text: string): ParsedCsv {
  const input = text.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let fieldQuoted = false;
  let fieldStarted = false;
  let inQuotes = false;

  const endField = () => {
    record.push(fieldQuoted ? field : field.trim());
    field = '';
    fieldQuoted = false;
    fieldStarted = false;
  };
  const endRecord = () => {
    endField();
    // Skip blank lines / records with no content at all.
    if (record.some(cell => cell.trim() !== '')) records.push(record);
    record = [];
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++; // consume the escaped quote
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted && field.trim() === '') {
      // Opening quote at the start of a field (leading spaces before
      // it are discarded, as spreadsheet exports sometimes pad).
      inQuotes = true;
      fieldQuoted = true;
      fieldStarted = true;
      field = '';
      continue;
    }
    if (ch === ',') {
      endField();
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++; // CRLF is one break
      endRecord();
      continue;
    }
    field += ch;
    fieldStarted = true;
  }
  // Flush the final record when the file has no trailing newline.
  if (fieldStarted || field !== '' || record.length > 0) endRecord();

  if (records.length === 0) return { headers: [], rows: [] };
  const headers = records[0].map(h => h.trim());
  const rows = records.slice(1).map(cells => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => { obj[h] = cells[i] ?? ''; });
    return obj;
  });
  return { headers, rows };
}

/**
 * col — fuzzy column pick: first alias whose header matches
 * case-insensitively, ignoring spaces/dashes/underscores, with a
 * non-blank value. Returns the trimmed value, or '' when no alias
 * matches. (Trimming here keeps imported names/statuses clean even
 * when the source cell was quoted with padding.)
 */
export function col(row: Record<string, string>, ...aliases: string[]): string {
  const normalize = (s: string) => s.toLowerCase().replace(/[\s_-]/g, '');
  for (const alias of aliases) {
    const target = normalize(alias);
    const key = Object.keys(row).find(k => normalize(k) === target);
    if (key && row[key] && row[key].trim() !== '') return row[key].trim();
  }
  return '';
}
