import { describe, test, expect } from '@jest/globals';
import { validateClientPayment, validateInvoicePayment } from '../paymentRecordValidation';

const good = {
  amount: 1250.5,
  paymentDate: '2026-12-20',
  paymentMethod: 'check',
  checkNumber: '1042',
  notes: 'draw 3',
};

describe('validateInvoicePayment', () => {
  test('accepts the shape AddPaymentModal / SubcontractorPaymentsTab send', () => {
    const r = validateInvoicePayment({ ...good, paidBy: 'Project Manager' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.record).toEqual({ ...good, paidBy: 'Project Manager' });
    }
  });

  test('drops forged/unknown fields instead of spreading the body', () => {
    const r = validateInvoicePayment({
      ...good,
      orgId: 'other-org',
      type: 'client-payment',
      status: 'paid',
      recordedByUid: 'spoofed',
      payments: [{ amount: 999999 }],
      nested: { evil: true },
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Object.keys(r.record).sort()).toEqual(
        ['amount', 'checkNumber', 'notes', 'paymentDate', 'paymentMethod'],
      );
    }
  });

  test('rejects non-positive, non-numeric, and absurd amounts', () => {
    for (const amount of [0, -5, 'abc', '', null, undefined, NaN, Infinity, 1e12]) {
      expect(validateInvoicePayment({ ...good, amount }).ok).toBe(false);
    }
  });

  test('rounds amount to cents and accepts numeric strings', () => {
    const r = validateInvoicePayment({ ...good, amount: '100.005' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.record.amount).toBe(100.01);
  });

  test('rejects bad dates and unknown methods; defaults method to check', () => {
    expect(validateInvoicePayment({ ...good, paymentDate: '12/20/2026' }).ok).toBe(false);
    expect(validateInvoicePayment({ ...good, paymentDate: '2026-02-30' }).ok).toBe(false);
    expect(validateInvoicePayment({ ...good, paymentDate: '' }).ok).toBe(false);
    expect(validateInvoicePayment({ ...good, paymentMethod: 'bitcoin' }).ok).toBe(false);
    const r = validateInvoicePayment({ amount: 10, paymentDate: '2026-12-20' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.record.paymentMethod).toBe('check');
  });

  test('rejects non-object bodies', () => {
    for (const body of [null, undefined, 'x', 42, [good]]) {
      expect(validateInvoicePayment(body).ok).toBe(false);
    }
  });
});

describe('validateClientPayment', () => {
  test('accepts string project id (Firestore doc id)', () => {
    const r = validateClientPayment({ ...good, projectId: 'projAbc123', description: 'Draw 3' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.record.projectId).toBe('projAbc123');
  });

  test('normalizes legacy numeric project id to string', () => {
    const r = validateClientPayment({ ...good, projectId: 42 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.record.projectId).toBe('42');
  });

  test('rejects the parseInt-of-string-id orphans: NaN / null / empty', () => {
    for (const projectId of [NaN, null, undefined, '', '   ', 'a/b']) {
      expect(validateClientPayment({ ...good, projectId }).ok).toBe(false);
    }
  });

  test('drops type/createdBy/orgId forgeries', () => {
    const r = validateClientPayment({
      ...good, projectId: 'p1', type: 'invoice', createdBy: 1, orgId: 'x', id: 'y',
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.record.type).toBeUndefined();
      expect(r.record.createdBy).toBeUndefined();
      expect(r.record.orgId).toBeUndefined();
      expect(r.record.id).toBeUndefined();
    }
  });
});
