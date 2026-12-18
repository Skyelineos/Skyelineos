/**
 * @jest-environment node
 *
 * Review-queue + proposal-sign client logic. Mirrors server validation in
 * functions/src/ap/invoiceReviewQueue.ts and
 * functions/src/estimates/proposalSignRoutes.ts — if those rules change,
 * these tests should fail until the UI catches up.
 */
import { describe, test, expect } from '@jest/globals';
import {
  apiErrorMessage,
  buildEditPayload,
  buildSignPayload,
  confidenceLabel,
  emptySignForm,
  formatDateMaybe,
  formatMoney,
  itemToEditForm,
  jobLabel,
  matchesReviewSearch,
  parseAmount,
  signPagePath,
  sourceLabel,
  validateReviewForm,
  validateSignForm,
  type ReviewItem,
} from '../reviewSign';

const item: ReviewItem = {
  id: 'q_1',
  status: 'pending_review',
  vendor: 'Premier Truss',
  invoiceNumber: 'INV-9',
  amount: 1234.5,
  invoiceDate: '2026-12-01',
  dueDate: null,
  jobName: null,
  projectId: null,
  trade: 'Framing',
  confidence: 'high',
};

describe('review edit form', () => {
  test('item → form → payload round-trips, unknown job stays null', () => {
    const payload = buildEditPayload(itemToEditForm(item));
    expect(payload).toEqual({
      vendor: 'Premier Truss',
      invoiceNumber: 'INV-9',
      amount: 1234.5,
      invoiceDate: '2026-12-01',
      dueDate: null,
      jobName: null,
      projectId: null, // never guessed
      trade: 'Framing',
      description: null,
    });
  });

  test('blank fields clear to null; blank trade falls back to Other', () => {
    const payload = buildEditPayload({
      vendor: '  ', invoiceNumber: '', amount: '', invoiceDate: '',
      dueDate: '', jobName: '', projectId: '', trade: '', description: ' x ',
    });
    expect(payload.vendor).toBeNull();
    expect(payload.amount).toBeNull();
    expect(payload.trade).toBe('Other');
    expect(payload.description).toBe('x');
  });

  test('parseAmount accepts $/commas, cents-rounds, rejects non-positive', () => {
    expect(parseAmount('$1,234.567')).toBe(1234.57);
    expect(parseAmount('0')).toBeNull();
    expect(parseAmount('-5')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
    expect(parseAmount('')).toBeNull();
  });

  test('approve requires vendor + positive amount; saving edits does not', () => {
    const blank = itemToEditForm({ id: 'q_2', status: 'pending_review' });
    expect(validateReviewForm(blank, { forApprove: false })).toEqual([]);
    const errs = validateReviewForm(blank, { forApprove: true });
    expect(errs).toContain('Vendor is required to approve.');
    expect(errs).toContain('A positive amount is required to approve.');
  });

  test('bad amount/date flagged even when only saving', () => {
    const form = { ...itemToEditForm(item), amount: '-1', dueDate: '12/01/2026' };
    const errs = validateReviewForm(form, { forApprove: false });
    expect(errs).toContain('Amount must be a positive number.');
    expect(errs).toContain('Due date must be a valid date.');
  });

  test('valid approve form passes', () => {
    expect(validateReviewForm(itemToEditForm(item), { forApprove: true })).toEqual([]);
  });

  test('unparseable AI dates blank out instead of blocking approve', () => {
    const form = itemToEditForm({
      ...item, invoiceDate: 'sometime in Dec', dueDate: '2026-12-15T00:00:00Z',
    });
    expect(form.invoiceDate).toBe('');
    expect(form.dueDate).toBe('2026-12-15');
    expect(validateReviewForm(form, { forApprove: true })).toEqual([]);
  });
});

describe('review labels/search', () => {
  test('jobLabel never invents a job', () => {
    expect(jobLabel(item)).toBe('Job unknown');
    expect(jobLabel({ ...item, jobName: 'Gardanier' })).toContain('job unknown');
    expect(jobLabel({ ...item, projectId: 'p1', jobName: 'Gardanier' })).toBe('Gardanier');
  });

  test('confidence/source labels', () => {
    expect(confidenceLabel('high')).toBe('High confidence');
    expect(confidenceLabel(null)).toBe('Confidence unknown');
    expect(sourceLabel('gmail_scanner')).toBe('Gmail scan');
    expect(sourceLabel('something_new')).toBe('something new');
    expect(sourceLabel(null)).toBe('Unknown source');
  });

  test('search matches vendor/invoice/job, empty query matches all', () => {
    expect(matchesReviewSearch(item, 'premier')).toBe(true);
    expect(matchesReviewSearch(item, 'inv-9')).toBe(true);
    expect(matchesReviewSearch(item, 'nope')).toBe(false);
    expect(matchesReviewSearch(item, '  ')).toBe(true);
  });
});

describe('proposal sign form', () => {
  const good = {
    signerName: 'Steve Gardanier',
    typedSignature: 'steve gardanier', // case-insensitive, like the server
    signerEmail: '',
    consent: true,
  };

  test('valid form passes; payload trims and nulls empty email', () => {
    expect(validateSignForm(good)).toEqual([]);
    expect(buildSignPayload({ ...good, signerName: ' Steve Gardanier ' })).toEqual({
      signerName: 'Steve Gardanier',
      typedSignature: 'steve gardanier',
      signerEmail: null,
      consent: true,
    });
  });

  test('mismatched typed signature, missing consent, bad email all fail', () => {
    expect(validateSignForm({ ...good, typedSignature: 'S. Gardanier' }))
      .toContain('Typed signature must match the signer name exactly.');
    expect(validateSignForm({ ...good, consent: false }))
      .toContain('Consent to sign electronically is required.');
    expect(validateSignForm({ ...good, signerEmail: 'not-an-email' }))
      .toContain('Email is not a valid email address.');
    expect(validateSignForm(emptySignForm()).length).toBeGreaterThanOrEqual(3);
  });

  test('recipient name prefills signer name only', () => {
    expect(emptySignForm('Laura Gardanier')).toEqual({
      signerName: 'Laura Gardanier', typedSignature: '', signerEmail: '', consent: false,
    });
  });

  test('signPagePath is the canonical public route', () => {
    expect(signPagePath('abc-DEF_123')).toBe('/proposals/sign/abc-DEF_123');
  });
});

describe('formatting', () => {
  test('formatMoney', () => {
    expect(formatMoney(1234.5)).toBe('$1,234.50');
    expect(formatMoney(null)).toBe('—');
    expect(formatMoney(undefined)).toBe('—');
  });

  test('formatDateMaybe handles ymd, ISO, Firestore shapes, junk', () => {
    expect(formatDateMaybe('2026-12-01')).toBe('2026-12-01');
    expect(formatDateMaybe({ _seconds: 1767225600 })).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(formatDateMaybe(null)).toBe('—');
    expect(formatDateMaybe('not a date')).toBe('—');
    expect(formatDateMaybe({})).toBe('—');
  });

  test('apiErrorMessage prefers server error text', () => {
    expect(apiErrorMessage({ error: 'Duplicate invoice' }, 409, 'Failed'))
      .toBe('Duplicate invoice');
    expect(apiErrorMessage({}, 500, 'Failed')).toBe('Failed (status 500)');
    expect(apiErrorMessage(null, 404, 'Failed')).toBe('Failed (status 404)');
  });
});
