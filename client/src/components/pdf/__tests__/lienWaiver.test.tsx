import { buildLienWaiverText } from '../LienWaiverPDFService';

const base = {
  subName: 'Sam Sub', subCompany: 'Sam Framing LLC', projectName: 'TEST Residence',
  invoiceId: 'INV-1', amount: 1234.5, throughDate: '2026-12-18', signedName: 'Sam Sub', signedDate: '2026-12-18',
};

describe('lien waiver text', () => {
  it('conditional: effective only on cleared payment', () => {
    const t = buildLienWaiverText({ ...base, type: 'conditional' }).join('\n');
    expect(t).toContain('CONDITIONAL WAIVER');
    expect(t).toContain('$1,234.50');
    expect(t).toContain('Sam Framing LLC');
    expect(t).toContain('effective only when the payment has actually been received');
    expect(t).toContain('DRAFT');
  });
  it('unconditional: effective on signing', () => {
    const t = buildLienWaiverText({ ...base, type: 'unconditional' }).join('\n');
    expect(t).toContain('UNCONDITIONAL WAIVER');
    expect(t).toContain('effective on signing');
  });
  it('refuses missing fields', () => {
    expect(() => buildLienWaiverText({ ...base, type: 'conditional', amount: 0 })).toThrow();
    expect(() => buildLienWaiverText({ ...base, type: 'conditional', subName: '' })).toThrow();
    expect(() => buildLienWaiverText({ ...base, type: 'conditional', throughDate: '' })).toThrow();
  });
});
