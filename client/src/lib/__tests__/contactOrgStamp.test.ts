import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Builder2 contact-create org stamp guard.
 *
 * Server contact create/import already stamp orgId from the caller's
 * membership (contactRoutes/contactImportRoute). The client direct-write
 * paths below created contacts (and their sibling clients/projects docs)
 * with NO orgId: under dual-read an unstamped doc belongs to the legacy
 * org, so a Builder 2 contact would escape that builder's own org-scoped
 * lists and blacklist gate, and leak into the legacy org's lists.
 *
 * orgStamp() is empty in legacy mode (no active membership) and
 * { orgId } for an active org; firestore.rules orgIdCreateOk verifies
 * the stamp against the caller's membership, so it cannot be forged.
 * Each file must spread orgStamp() into every contact/client/project
 * doc it creates — counts below are the minimum per file.
 */
const SRC = join(__dirname, '..', '..');

const EXPECTED: Record<string, number> = {
  // GC/admin direct addDoc (PM path goes through the stamped API)
  'lib/contacts/loadContacts.ts': 1,
  // contact + CRM client + optional project, one batch
  'components/contacts/NewClientModal.tsx': 3,
  // lead mode client + contact, contact mode contact
  'components/sales/VcardImportZone.tsx': 3,
  // client dual-write contact + CRM client (plus the existing trade stamp)
  'pages/Contacts.tsx': 3,
  // lead dual-write CRM client + contact
  'pages/Sales.tsx': 2,
  // seed contact (seed trades were already stamped)
  'lib/skyelineSubcontractors.ts': 2,
  // one-time Jack import contact + lead
  'lib/jackPipeline/seed.ts': 2,
};

describe('contact creation org stamp', () => {
  for (const [rel, min] of Object.entries(EXPECTED)) {
    it(`${rel} stamps every created doc with orgStamp()`, () => {
      const src = readFileSync(join(SRC, rel), 'utf8');
      const count = (src.match(/\.\.\.orgStamp\(\)/g) || []).length;
      expect(count).toBeGreaterThanOrEqual(min);
    });
  }
});
