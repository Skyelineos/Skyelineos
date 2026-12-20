/**
 * Slice D — approval audit stamp: versioned history, pipeline status, and
 * approval explicitly NOT authorizing purchase.
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect } from '@jest/globals';
import { buildApprovalAudit } from '../selectionApproveRoute';

describe('buildApprovalAudit', () => {
  test('first approval is v1 with snapshot, purchase not authorized', () => {
    const out = buildApprovalAudit(
      { itemName: 'Faucet', room: 'Kitchen', sku: 'K-1', selectedAmount: 400, leadTimeDays: 14 },
      { approvedBy: 'client1', approvedByName: 'Steve' },
      '2026-12-17T12:00:00.000Z',
    );
    expect(out.pipelineStatus).toBe('approved');
    expect(out.approvalVersion).toBe(1);
    expect(out.approvalHistory).toHaveLength(1);
    expect(out.approvalHistory[0].snapshot.sku).toBe('K-1');
    expect(out.purchaseAuthorization).toBe('not_authorized');
    expect(out.purchaseAuthorizedBy).toBeNull();
  });

  test('re-approval increments version and appends, never rewrites history', () => {
    const first = buildApprovalAudit(
      { itemName: 'Faucet', sku: 'K-1' },
      { approvedBy: 'client1', approvedByName: 'Steve' },
      '2026-12-17T12:00:00.000Z',
    );
    const second = buildApprovalAudit(
      {
        itemName: 'Faucet v2', sku: 'K-2',
        approvalVersion: first.approvalVersion,
        approvalHistory: first.approvalHistory,
        purchaseAuthorization: 'authorized',
      },
      { approvedBy: 'client1', approvedByName: 'Steve' },
      '2026-12-18T12:00:00.000Z',
    );
    expect(second.approvalVersion).toBe(2);
    expect(second.approvalHistory).toHaveLength(2);
    expect(second.approvalHistory[0].snapshot.sku).toBe('K-1');
    // A fresh approval resets any prior purchase authorization.
    expect(second.purchaseAuthorization).toBe('not_authorized');
  });
});
