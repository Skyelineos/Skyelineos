/**
 * Portal sub-invoice submission: deterministic duplicate guard id +
 * sub_invoice_submitted notification (admin/GC only, submitter excluded).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';

jest.mock('../../notifications/fireTrigger', () => ({
  fireTriggerForMany: jest.fn(async () => undefined),
}));
jest.mock('../../notifications/audienceResolvers', () => ({
  resolveAudience: jest.fn(async () => ['admin-1', 'gc-1', 'sub-uid']),
}));

import { notifySubInvoiceSubmitted, portalInvoiceId } from '../submitInvoiceRoute';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { fireTriggerForMany } = require('../../notifications/fireTrigger');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { resolveAudience } = require('../../notifications/audienceResolvers');

describe('portalInvoiceId', () => {
  test('stable for the same sub + project + invoice number', () => {
    expect(portalInvoiceId('c1', 'p1', 'INV-100')).toBe(portalInvoiceId('c1', 'p1', ' INV-100 '));
  });

  test('same invoice number on another project or from another sub differs', () => {
    const base = portalInvoiceId('c1', 'p1', 'INV-100');
    expect(portalInvoiceId('c1', 'p2', 'INV-100')).not.toBe(base);
    expect(portalInvoiceId('c2', 'p1', 'INV-100')).not.toBe(base);
    expect(portalInvoiceId('c1', 'p1', 'INV-101')).not.toBe(base);
  });

  test('punctuation variants do not collide', () => {
    expect(portalInvoiceId('c1', 'p1', 'INV/100')).not.toBe(portalInvoiceId('c1', 'p1', 'INV_100'));
  });
});

describe('notifySubInvoiceSubmitted', () => {
  beforeEach(() => {
    fireTriggerForMany.mockClear();
    resolveAudience.mockClear();
    resolveAudience.mockResolvedValue(['admin-1', 'gc-1', 'sub-uid']);
  });

  test('fires sub_invoice_submitted to admin/GC audience, submitter excluded', async () => {
    const recipients = await notifySubInvoiceSubmitted({} as any, {
      projectId: 'p1',
      projectName: 'Gardanier',
      subName: 'Acme Framing',
      amount: 12345.6,
      submitterUid: 'sub-uid',
    });
    expect(resolveAudience).toHaveBeenCalledWith(expect.anything(), 'admin_gc', { projectId: 'p1' });
    expect(recipients).toEqual(['admin-1', 'gc-1']);
    expect(fireTriggerForMany).toHaveBeenCalledTimes(1);
    const [base, uids] = fireTriggerForMany.mock.calls[0];
    expect(base.triggerKey).toBe('sub_invoice_submitted');
    expect(base.variables).toMatchObject({
      subName: 'Acme Framing',
      projectName: 'Gardanier',
      amount: '12345.60',
      link: '/bills',
    });
    expect(uids).toEqual(['admin-1', 'gc-1']);
  });

  test('no recipients -> no fire', async () => {
    resolveAudience.mockResolvedValue(['sub-uid']);
    const recipients = await notifySubInvoiceSubmitted({} as any, {
      projectId: 'p1', projectName: '', subName: 'Acme', amount: 1, submitterUid: 'sub-uid',
    });
    expect(recipients).toEqual([]);
    expect(fireTriggerForMany).not.toHaveBeenCalled();
  });
});
