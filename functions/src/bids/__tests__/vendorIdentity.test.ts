/**
 * Unit tests for the shared vendor identity resolver
 * (functions/src/bids/vendorIdentity.ts — SKY-003 round 10, D1).
 *
 * Pure function, no mocks: pins the precedence table both routes
 * (submit and award) rely on. A populated linkedUserId is
 * authoritative — a conflicting uid is never rescued by a weaker
 * claim (email, contact).
 */
import { describe, test, expect } from '@jest/globals';
import { vendorRowIdentifiesSub } from '../vendorIdentity';
import type { VendorIdentity } from '../vendorIdentity';

const candidate: VendorIdentity = {
  uid: 'sub-uid-1',
  verifiedEmail: 'sub@test.local',
  trustedContactIds: ['contact-1'],
  bidContactId: 'contact-1',
  bidContactTrusted: true,
};

describe('vendorRowIdentifiesSub — precedence', () => {
  test('conflicting linked UID is not rescued by a matching verified email', () => {
    expect(
      vendorRowIdentifiesSub(
        { linkedUserId: 'sub-uid-2', email: 'sub@test.local', contactId: 'contact-2' },
        candidate,
      ),
    ).toBe(false);
  });

  test('conflicting linked UID is not rescued by the bid contact arm', () => {
    expect(
      vendorRowIdentifiesSub(
        { linkedUserId: 'sub-uid-2', contactId: 'contact-1' },
        candidate,
      ),
    ).toBe(false);
  });

  test('matching linked UID with trusted contact proof identifies the sub', () => {
    expect(
      vendorRowIdentifiesSub(
        { linkedUserId: 'sub-uid-1', email: 'other@test.local', contactId: 'contact-1' },
        candidate,
        { contactProvesUid: true },
      ),
    ).toBe(true);
  });

  test('matching linked UID with a contradicting contact does not identify the sub', () => {
    expect(
      vendorRowIdentifiesSub(
        { linkedUserId: 'sub-uid-1', contactId: 'contact-1' },
        candidate,
        { contactProvesUid: false },
      ),
    ).toBe(false);
  });

  test('matching linked UID with no contact fails closed on the submit side', () => {
    // contactProvesUid undefined + no contactId: the submit side
    // requires a trusted contact on the row (round-6 P2a).
    expect(
      vendorRowIdentifiesSub({ linkedUserId: 'sub-uid-1', email: 'sub@test.local' }, candidate),
    ).toBe(false);
  });

  test('email-only row with a verified email match identifies the sub', () => {
    expect(vendorRowIdentifiesSub({ email: 'sub@test.local' }, candidate)).toBe(true);
  });

  test('email-only row does not match an unverified email', () => {
    expect(
      vendorRowIdentifiesSub({ email: 'sub@test.local' }, { ...candidate, verifiedEmail: '' }),
    ).toBe(false);
  });

  test('contact-only row with a trusted contact identifies the sub', () => {
    expect(vendorRowIdentifiesSub({ contactId: 'contact-1' }, candidate)).toBe(true);
  });

  test('contact-only row with an untrusted contact does not identify the sub', () => {
    expect(vendorRowIdentifiesSub({ contactId: 'contact-9' }, candidate)).toBe(false);
  });

  test('bid-contact arm admits the bid own trusted contact', () => {
    expect(
      vendorRowIdentifiesSub(
        { contactId: 'contact-1' },
        { ...candidate, trustedContactIds: [] },
      ),
    ).toBe(true);
  });

  test('bid-contact arm does not admit an untrusted bid contact', () => {
    expect(
      vendorRowIdentifiesSub(
        { contactId: 'contact-1' },
        { ...candidate, trustedContactIds: [], bidContactTrusted: false },
      ),
    ).toBe(false);
  });
});
