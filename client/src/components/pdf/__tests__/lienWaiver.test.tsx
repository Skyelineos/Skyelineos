import { buildLienWaiverText, classifyLienWaiver, lienWaiverTypeFor } from '../LienWaiverPDFService';
const base={type:'conditional-final' as const,subName:'Sam Sub',subCompany:'Sam Framing LLC',customer:'Skyeline Homes LLC',projectName:'Gardanier Residence',projectAddress:'703 W 930 N, American Fork',invoiceId:'40115703',amount:86983.79,disputedClaims:0,signerTitle:'Owner',signedName:'Sam Sub',signedDate:'2026-12-19'};
describe('Utah lien waivers',()=>{
 it('conditional final matches Tyler email boilerplate fields and citations',()=>{
  const t=buildLienWaiverText(base).join('\n');
  expect(t).toContain('UTAH CONDITIONAL WAIVER AND RELEASE UPON FINAL PAYMENT');
  expect(t).toContain('Title 38, Chapter 1');expect(t).toContain('Section 63-56-504');
  expect(t).toContain('properly endorsed');expect(t).not.toContain('property endorsed');
  expect(t).toContain('$86,983.79');expect(t).toContain('Amount of Disputed Claims: $0.00');
  expect(t).toContain("(Sam Framing LLC)");expect(t).toContain("It's: Owner");
  expect(t).not.toContain('DRAFT');
 });
 it('refuses missing amount/project',()=>{
  expect(()=>buildLienWaiverText({...base,amount:0})).toThrow();
  expect(()=>buildLienWaiverText({...base,projectName:''})).toThrow();
 });
 it('classifies full PO final, partial as statutory conditional progress',()=>{
  expect(classifyLienWaiver(1000,1000)).toBe('conditional-final');
  expect(classifyLienWaiver(400,1000)).toBe('conditional-progress');
  const t=buildLienWaiverText({...base,type:'conditional-progress',amount:400,poTotal:1000,cumulativeInvoiced:400,paymentPeriod:'through 2026-12-15'}).join('\n');
  expect(t).toContain('UTAH CONDITIONAL WAIVER AND RELEASE UPON PROGRESS PAYMENT');
  expect(t).toContain('Payment Period: through 2026-12-15');
  expect(t).toContain('Title 38, Chapter 1a');expect(t).toContain('Section 63G-6a-1103');
  expect(t).toContain('only to the extent of the Payment Amount');
  expect(t).toContain('does not apply to any retention withheld');
  expect(t).toContain('Remaining PO Balance: $600.00');
  expect(t).not.toContain('DRAFT');
 });
 it('legacy conditional-partial-draft alias renders statutory progress form',()=>{
  const t=buildLienWaiverText({...base,type:'conditional-partial-draft',amount:400}).join('\n');
  expect(t).toContain('UPON PROGRESS PAYMENT');expect(t).not.toContain('DRAFT');
 });
 it.each([
  ['unconditional-progress-draft','UTAH UNCONDITIONAL WAIVER AND RELEASE UPON PROGRESS PAYMENT'],
  ['unconditional-final-draft','UTAH UNCONDITIONAL WAIVER AND RELEASE UPON FINAL PAYMENT'],
  ['conditional-progress-ach-draft','UTAH CONDITIONAL WAIVER AND RELEASE UPON PROGRESS PAYMENT (ACH)'],
  ['conditional-final-ach-draft','UTAH CONDITIONAL WAIVER AND RELEASE UPON FINAL PAYMENT (ACH)'],
  ['unconditional-progress-ach-draft','UTAH UNCONDITIONAL WAIVER AND RELEASE UPON PROGRESS PAYMENT (ACH)'],
  ['unconditional-final-ach-draft','UTAH UNCONDITIONAL WAIVER AND RELEASE UPON FINAL PAYMENT (ACH)'],
 ] as const)('%s is labeled draft for attorney review', (type,title)=>{
  const t=buildLienWaiverText({...base,type}).join('\n');
  expect(t).toContain(title);
  expect(t).toContain('DRAFT — attorney review required before use');
 });
 it('unconditional acknowledges receipt; ACH conditional voids on reversal',()=>{
  const u=buildLienWaiverText({...base,type:'unconditional-final-draft'}).join('\n');
  expect(u).toContain('acknowledges receipt of payment');
  expect(u).toContain('should not sign this unconditional waiver until');
  const a=buildLienWaiverText({...base,type:'conditional-progress-ach-draft',paymentReference:'TRACE123'}).join('\n');
  expect(a).toContain('ACH Reference: TRACE123');
  expect(a).toContain('settled and the funds are collected');
  expect(a).toContain('reversed, returned, or fails to settle');
  expect(a).not.toContain('endorses a check');
 });
 it('lienWaiverTypeFor picks stage/method/unconditional',()=>{
  expect(lienWaiverTypeFor({cumulativeInvoiced:400,poTotal:1000})).toBe('conditional-progress');
  expect(lienWaiverTypeFor({cumulativeInvoiced:1000,poTotal:1000})).toBe('conditional-final');
  expect(lienWaiverTypeFor({cumulativeInvoiced:400,poTotal:1000,method:'ach'})).toBe('conditional-progress-ach-draft');
  expect(lienWaiverTypeFor({cumulativeInvoiced:1000,poTotal:1000,method:'ach',unconditional:true})).toBe('unconditional-final-ach-draft');
  expect(lienWaiverTypeFor({cumulativeInvoiced:400,poTotal:1000,unconditional:true})).toBe('unconditional-progress-draft');
  expect(lienWaiverTypeFor({cumulativeInvoiced:400,poTotal:0})).toBe('unknown');
 });
});
