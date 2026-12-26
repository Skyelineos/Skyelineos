// Company contact info shown to subs ("Who you're reporting to" in
// SubTodayFeed reads settings/companyInfo). Pure validation/normalization
// so the writer UI and tests share one contract. Empty fields are stored
// as null (honest "not set"), never fabricated defaults.

export interface CompanyContact {
  gcName: string;
  gcPhone: string;
  gcEmail: string;
}

export const EMPTY_COMPANY_CONTACT: CompanyContact = { gcName: '', gcPhone: '', gcEmail: '' };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Read-side mapping, incl. legacy companyPhone/companyEmail aliases. */
export function companyContactFromDoc(data: any): CompanyContact {
  if (!data || typeof data !== 'object') return { ...EMPTY_COMPANY_CONTACT };
  return {
    gcName: typeof data.gcName === 'string' ? data.gcName : '',
    gcPhone: typeof data.gcPhone === 'string' ? data.gcPhone
      : typeof data.companyPhone === 'string' ? data.companyPhone : '',
    gcEmail: typeof data.gcEmail === 'string' ? data.gcEmail
      : typeof data.companyEmail === 'string' ? data.companyEmail : '',
  };
}

export function validateCompanyContact(c: CompanyContact): string[] {
  const errors: string[] = [];
  const name = c.gcName.trim();
  const phone = c.gcPhone.trim();
  const email = c.gcEmail.trim();
  if ((phone || email) && !name) errors.push('Add a contact name so subs know who they are calling.');
  if (name.length > 120) errors.push('Contact name is too long (120 characters max).');
  if (phone) {
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) errors.push('Phone number must have 7–15 digits.');
    if (!/^[+()\-.\s\d]+$/.test(phone)) errors.push('Phone number has invalid characters.');
  }
  if (email && !EMAIL_RE.test(email)) errors.push('Email address is not valid.');
  return errors;
}

/** Firestore payload: trimmed strings, null when cleared. */
export function companyContactPayload(c: CompanyContact) {
  const clean = (v: string) => (v.trim() ? v.trim() : null);
  return {
    gcName: clean(c.gcName),
    gcPhone: clean(c.gcPhone),
    gcEmail: clean(c.gcEmail),
    // Keep legacy aliases in sync for any older reader.
    companyPhone: clean(c.gcPhone),
    companyEmail: clean(c.gcEmail),
  };
}
