/**
 * @jest-environment node
 *
 * Wave21: DocumentsTab must ride canonical surfaces only. The legacy tab
 * called routes that do not exist on the server (manual PO create/edit/
 * delete, document upload, invoice create/approve/mark-paid) and rendered
 * fake CO approve/reject buttons. Source guard so they cannot creep back.
 */
import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const src = fs.readFileSync(path.join(__dirname, '..', 'DocumentsTab.tsx'), 'utf8');
// Strip the header comment, which names the retired routes on purpose.
const code = src.replace(/\/\*[\s\S]*?\*\//g, '');

describe('DocumentsTab canonical surfaces', () => {
  test('no non-existent legacy routes', () => {
    for (const dead of [
      '/api/documents/upload',
      '`/api/purchase-orders/${',
      "apiRequest('/api/purchase-orders'",
      'apiRequest(`/api/purchase-orders?',
      "apiRequest('POST', '/api/invoices'",
      '/approve`',
      '/mark-paid',
      '/api/estimates/approved',
      'fetch(`/api/',
    ]) {
      expect(code).not.toContain(dead);
    }
  });

  test('PO list/send, CO decision, invoices use canonical routes', () => {
    expect(code).toContain('/purchase-orders`');
    expect(code).toContain('/send`');
    expect(code).toContain('/decision`');
    expect(code).toContain('/api/invoices/project/');
    expect(code).toContain('PO_OVER_BUDGET');
    expect(code).toContain('overrideReason');
  });

  test('upload is Storage + documents doc, never client-visible by default', () => {
    expect(code).toContain('projects/${projectId}/documents/');
    expect(code).toContain("collection(db, 'documents')");
    expect(code).toContain('visibleToClient: false');
    expect(code).toContain('inSsot: false');
    expect(code).toContain('uploaderUid: uid');
  });

  test('role gates: finance invoices/CO, admin delete, staff upload/send', () => {
    expect(code).toContain("hasRole(['admin', 'gc'])");
    expect(code).toContain("hasRole(['admin'])");
    expect(code).toContain('enabled: isFinance');
  });

  test('unknown money is never $0', () => {
    expect(code).toContain("'Amount unknown'");
  });
});
