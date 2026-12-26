/**
 * @jest-environment node
 *
 * Wave34 storage proof: size/type caps + delete-split.
 * RUN via npm run test:wave34-rules (firestore+storage emulators).
 */
import { describe, test, beforeAll, afterAll, jest, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, setDoc } from 'firebase/firestore';
import { ref, uploadBytes, deleteObject } from 'firebase/storage';

jest.setTimeout(120000);
const FRESH = Math.max(Math.floor(Date.now() / 1000), 1796582400 + 3600);
let env: RulesTestEnvironment;
const ctx = (uid: string) => env.authenticatedContext(uid, { auth_time: FRESH, email: `${uid}@skyelineos.test`, email_verified: true });
const st = (uid: string) => ctx(uid).storage();
const PDF = new Uint8Array([37, 80, 68, 70]);

beforeAll(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-skyelineos-test',
    firestore: { rules: readFileSync(resolve(__dirname, '../../../firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
    storage: { rules: readFileSync(resolve(__dirname, '../../../storage.rules'), 'utf8'), host: '127.0.0.1', port: 9199 },
  });
  await env.clearFirestore();
  await env.clearStorage();
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'users/gc1'), { role: 'gc' });
    await setDoc(doc(db, 'users/sub1'), { role: 'sub' });
    await setDoc(doc(db, 'users/sub2'), { role: 'sub' });
    await setDoc(doc(db, 'users/client1'), { role: 'client', linkedContactId: 'contact-1' });
    await setDoc(doc(db, 'projects/p1'), { name: 'P1', assignedUserIds: ['sub1', 'sub2'], clientIds: ['contact-1'] });
    const s = c.storage();
    await uploadBytes(ref(s, 'projects/p1/documents/gc-doc.pdf'), PDF, { contentType: 'application/pdf', customMetadata: { uploaderUid: 'gc1' } });
    await uploadBytes(ref(s, 'projects/p1/rfis/sub1-photo.jpg'), PDF, { contentType: 'image/jpeg', customMetadata: { uploaderUid: 'sub1' } });
    await uploadBytes(ref(s, 'site-logs/p1/log1.jpg'), PDF, { contentType: 'image/jpeg', customMetadata: { uploaderUid: 'client1' } });
  });
});
afterAll(async () => { await env.cleanup(); });

describe('wave34 storage caps', () => {
  test('legit uploads still work; HTML/SVG/executable types denied', async () => {
    await assertSucceeds(uploadBytes(ref(st('gc1'), 'projects/p1/documents/plan.pdf'), PDF, { contentType: 'application/pdf' }));
    await assertSucceeds(uploadBytes(ref(st('sub1'), 'bids/p1/sub1/quote.pdf'), PDF, { contentType: 'application/pdf' }));
    await assertFails(uploadBytes(ref(st('gc1'), 'public/evil.html'), PDF, { contentType: 'text/html' }));
    await assertFails(uploadBytes(ref(st('gc1'), 'public/evil.svg'), PDF, { contentType: 'image/svg+xml' }));
    await assertFails(uploadBytes(ref(st('gc1'), 'projects/p1/documents/evil.html'), PDF, { contentType: 'text/html' }));
    await assertFails(uploadBytes(ref(st('sub1'), 'bids/p1/sub1/evil.exe'), PDF, { contentType: 'application/x-msdownload' }));
    await assertFails(uploadBytes(ref(st('client1'), 'users/client1/x.html'), PDF, { contentType: 'text/html' }));
    await assertFails(uploadBytes(ref(st('gc1'), 'public/evil2.html'), PDF, { contentType: 'text/html; charset=utf-8' }));
    await assertFails(uploadBytes(ref(st('gc1'), 'public/evil2.svg'), PDF, { contentType: 'image/svg+xml; charset=utf-8' }));
    await assertFails(uploadBytes(ref(st('gc1'), 'public/evil3.svg'), PDF, { contentType: 'image/SVG+XML' }));
    await assertFails(uploadBytes(ref(st('sub1'), 'projects/p1/rfis/evil.svg'), PDF, { contentType: 'Image/Svg+Xml;charset=utf-8' }));
    expect(true).toBe(true);
  });

  test('oversize denied (bids 25MB cap)', async () => {
    const big = new Uint8Array(26 * 1024 * 1024);
    await assertFails(uploadBytes(ref(st('sub1'), 'bids/p1/sub1/big.pdf'), big, { contentType: 'application/pdf' }));
  });
});

describe('wave35 overwrite-split', () => {
  test('folder member cannot overwrite others files; uploader can', async () => {
    await assertFails(uploadBytes(ref(st('sub2'), 'projects/p1/rfis/sub1-photo.jpg'), PDF, { contentType: 'image/jpeg', customMetadata: { uploaderUid: 'sub2' } }));
    await assertFails(uploadBytes(ref(st('client1'), 'site-logs/p1/log1.jpg'), PDF, { contentType: 'image/jpeg' }));
    await assertSucceeds(uploadBytes(ref(st('sub1'), 'projects/p1/rfis/sub1-photo.jpg'), PDF, { contentType: 'image/jpeg', customMetadata: { uploaderUid: 'sub1' } }));
  });
});

describe('wave34 delete-split', () => {
  test('shared-folder uploader cannot delete others files; uploader/staff can', async () => {
    // sub2 can upload to rfis but cannot delete sub1's photo or GC doc.
    await assertFails(deleteObject(ref(st('sub2'), 'projects/p1/rfis/sub1-photo.jpg')));
    await assertFails(deleteObject(ref(st('sub1'), 'projects/p1/documents/gc-doc.pdf')));
    // Uploader deletes own; staff deletes project files.
    await assertSucceeds(deleteObject(ref(st('sub1'), 'projects/p1/rfis/sub1-photo.jpg')));
    await assertSucceeds(deleteObject(ref(st('gc1'), 'projects/p1/documents/gc-doc.pdf')));
  });

  test('client cannot delete site-log media; staff can', async () => {
    await assertFails(deleteObject(ref(st('client1'), 'site-logs/p1/log1.jpg')));
    await assertSucceeds(deleteObject(ref(st('gc1'), 'site-logs/p1/log1.jpg')));
  });
});
