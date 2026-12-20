// Wave 25-B: CSV contact import parsing (pure, unit-tested).
//
// The Import Contacts modal promised CSV/Excel import against a
// POST /api/contacts/import route that never existed, and sent the file
// with a bare unauthenticated fetch. The route now exists
// (contactImportRoute.ts); this module turns CSV text into validated
// contact rows. Excel (.xlsx/.xls) is NOT parsed — the modal now says
// CSV only instead of silently failing. No new dependency for a
// spreadsheet parser was added for this wave.

export interface ImportedContact {
  name: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  company?: string;
  role: string;
  type: string;
  trades?: string[];
}

export interface ContactImportParse {
  contacts: ImportedContact[];
  /** 1-based CSV line numbers (header is line 1) with the reason. */
  errors: Array<{ line: number; error: string }>;
}

export const MAX_IMPORT_ROWS = 500;

const ROLE_ALIASES: Record<string, string> = {
  client: 'client',
  homeowner: 'client',
  subcontractor: 'subcontractor',
  sub: 'subcontractor',
  vendor: 'vendor',
  supplier: 'vendor',
  designer: 'designer',
};

/** Minimal RFC-4180-style CSV split: quoted fields, "" escapes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const HEADER_ALIASES: Record<string, string> = {
  name: 'name', fullname: 'name', contactname: 'name',
  firstname: 'firstName', first: 'firstName',
  lastname: 'lastName', last: 'lastName',
  email: 'email', emailaddress: 'email',
  phone: 'phone', phonenumber: 'phone', mobile: 'phone', cell: 'phone',
  company: 'company', companyname: 'company', business: 'company',
  role: 'role', type: 'role', contacttype: 'role',
  trade: 'trade', trades: 'trade',
};

export function parseContactImportCsv(text: string): ContactImportParse {
  const rows = parseCsv(text);
  const errors: ContactImportParse['errors'] = [];
  const contacts: ImportedContact[] = [];
  if (rows.length === 0) {
    return { contacts, errors: [{ line: 1, error: 'File is empty' }] };
  }
  const headers = rows[0].map((h) => HEADER_ALIASES[h.trim().toLowerCase().replace(/[^a-z]/g, '')] || '');
  if (!headers.includes('name') && !(headers.includes('firstName') || headers.includes('lastName'))) {
    return {
      contacts,
      errors: [{ line: 1, error: 'CSV needs a name column (or firstName/lastName). Expected columns: name, email, phone, company, role, trade' }],
    };
  }
  if (rows.length - 1 > MAX_IMPORT_ROWS) {
    return {
      contacts,
      errors: [{ line: 1, error: `Too many rows: ${rows.length - 1} (max ${MAX_IMPORT_ROWS} per import)` }],
    };
  }
  for (let r = 1; r < rows.length; r++) {
    const line = r + 1;
    const cell: Record<string, string> = {};
    headers.forEach((h, i) => { if (h) cell[h] = (rows[r][i] || '').trim(); });
    const firstName = cell.firstName || undefined;
    const lastName = cell.lastName || undefined;
    const name = cell.name || [firstName, lastName].filter(Boolean).join(' ');
    if (!name) { errors.push({ line, error: 'Missing name' }); continue; }
    const email = cell.email ? cell.email.toLowerCase() : undefined;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.push({ line, error: `Invalid email: ${cell.email}` });
      continue;
    }
    const rawRole = (cell.role || 'client').toLowerCase().replace(/[^a-z]/g, '');
    const role = ROLE_ALIASES[rawRole];
    if (!role) {
      errors.push({ line, error: `Unknown role "${cell.role}" (use client, subcontractor, vendor, or designer)` });
      continue;
    }
    const trades = cell.trade
      ? cell.trade.split(/[;|]/).map((t) => t.trim()).filter(Boolean)
      : undefined;
    contacts.push({
      name: name.slice(0, 200),
      ...(firstName ? { firstName: firstName.slice(0, 100) } : {}),
      ...(lastName ? { lastName: lastName.slice(0, 100) } : {}),
      ...(email ? { email } : {}),
      ...(cell.phone ? { phone: cell.phone.slice(0, 40) } : {}),
      ...(cell.company ? { company: cell.company.slice(0, 200) } : {}),
      role,
      type: role,
      ...(trades && trades.length ? { trades } : {}),
    });
  }
  return { contacts, errors };
}
