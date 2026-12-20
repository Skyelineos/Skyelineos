import { buildLienWaiverText, classifyLienWaiver } from '../LienWaiverPDFService';
const base={type:'conditional-final' as const,subName:'Sam Sub',subCompany:'Sam Framing LLC',customer:'Skyeline Homes LLC',projectName:'Gardanier Residence',projectAddress:'703 W 930 N, American Fork',invoiceId:'40115703',amount:86983.79,disputedClaims:0,signerTitle:'Owner',signedName:'Sam Sub',signedDate:'2026-12-19'};
describe('Utah conditional final lien waiver',()=>{
 it('matches email boilerplate fields and citations',()=>{
  const t=buildLienWaiverText(base).join('\n');
  expect(t).toContain('UTAH CONDITIONAL WAIVER AND RELEASE UPON FINAL PAYMENT');
  expect(t).toContain('Title 38, Chapter 1');expect(t).toContain('Section 63-56-504');
  expect(t).toContain('properly endorsed');expect(t).not.toContain('property endorsed');
  expect(t).toContain('$86,983.79');expect(t).toContain('Amount of Disputed Claims: $0.00');
  expect(t).toContain("(Sam Framing LLC)");expect(t).toContain("It's: Owner");
 });
 it('refuses missing amount/project',()=>{
  expect(()=>buildLienWaiverText({...base,amount:0})).toThrow();
  expect(()=>buildLienWaiverText({...base,projectName:''})).toThrow();
 });
 it('classifies full PO final, partial draft',()=>{
  expect(classifyLienWaiver(1000,1000)).toBe('conditional-final');
  expect(classifyLienWaiver(400,1000)).toBe('conditional-partial-draft');
  const t=buildLienWaiverText({...base,type:'conditional-partial-draft',amount:400,poTotal:1000,cumulativeInvoiced:400}).join('\n');
  expect(t).toContain('PARTIAL PAYMENT');expect(t).toContain('DRAFT');expect(t).toContain('Remaining PO Balance: $600.00');
 });
});
