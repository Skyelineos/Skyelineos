/**
 * Designer selection-write restrictions in firestore.rules (Dec 17
 * NO-GO). Emulator rule tests live in client isolationRules; this
 * source pin runs in the functions suite so the restrictions cannot
 * be silently dropped from the selections block.
 *
 * RUN: npm run test:bids-security (functions jest config).
 */
import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const rules = fs.readFileSync(
  path.join(__dirname, '../../../../firestore.rules'),
  'utf8',
);
const start = rules.indexOf('match /projects/{projectId}/selections/{selectionId}');
const end = rules.indexOf('match /projects/{projectId}/moodBoards/{boardId}');
const block = rules.slice(start, end);

describe('selections designer rules', () => {
  test('selections block found', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
  });

  test('designer update cannot touch approval audit or authorization stamps', () => {
    expect(block).toContain(
      "!request.resource.data.diff(resource.data).affectedKeys().hasAny([",
    );
    for (const f of [
      'approvalHistory', 'approvalVersion',
      'purchaseAuthorizedBy', 'purchaseAuthorizedByName', 'purchaseAuthorizedAt',
    ]) {
      expect(block).toContain(`'${f}'`);
    }
  });

  test('designer pipeline limited to proposed/approved, cannot leave fulfillment', () => {
    expect(block).toContain(
      "request.resource.data.get('pipelineStatus', 'proposed') in ['proposed', 'approved']",
    );
    expect(block).toContain("in ['ordered', 'delivered', 'installed']");
  });

  test('designer create cannot forge history, version, stamps, or fulfillment state', () => {
    expect(block).toContain(
      "request.resource.data.get('approvalHistory', []).size() == 0",
    );
    expect(block).toContain("request.resource.data.get('approvalVersion', 0) == 0");
    expect(block).toContain(
      "request.resource.data.get('purchaseAuthorizedBy', null) == null",
    );
    expect(block).toContain(
      "request.resource.data.get('purchaseAuthorizedAt', null) == null",
    );
  });

  test('commercial fields frozen for designer once authorized / ordered', () => {
    for (const f of [
      'unitPrice', 'selectedAmount', 'allowanceAmount', 'varianceAmount',
      'vendor', 'sku', 'manufacturer', 'quantity', 'orderQuantity',
      'sqftOrQuantity', 'items', 'options',
    ]) {
      expect(block).toContain(`'${f}'`);
    }
    // Clearing authorization only as part of reopening to proposed.
    expect(block).toContain(
      "request.resource.data.get('pipelineStatus', 'proposed') == 'proposed'",
    );
  });
});
