import jsPDF from 'jspdf';

// Utah Conditional Final Lien Waiver — exact boilerplate from Tyler's email
// template (packet Dec 19 2026), "properly endorsed" corrected from the
// template typo per filled copies. Progress/unconditional/ACH wording is
// NOT sourced — do not invent it here; those variants need a source.
export interface LienWaiverData {
  type: 'conditional-final' | 'conditional-partial-draft';
  poTotal?: number; cumulativeInvoiced?: number;
  subName: string; // signer / undersigned contact
  subCompany?: string; // Company Name
  customer?: string; // Undersigned's Customer
  projectName: string; // Property Name
  projectAddress?: string; // Property Location
  invoiceId?: string;
  amount: number;
  disputedClaims?: number;
  signerTitle?: string; // It's:
  signedName?: string; // By:
  signedDate?: string; // Dated:
}
const money=(n:number)=>`$${n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
export function buildLienWaiverText(d:LienWaiverData):string[]{
  const partial=d.type==='conditional-partial-draft';
  if(!d.projectName?.trim()) throw new Error('Property Name required');
  if(!(d.amount>0)) throw new Error('Payment Amount must be positive');
  if((d.disputedClaims??0)<0) throw new Error('Disputed Claims cannot be negative');
  return [
    partial?'UTAH CONDITIONAL WAIVER AND RELEASE UPON PARTIAL PAYMENT':'UTAH CONDITIONAL WAIVER AND RELEASE UPON FINAL PAYMENT',...(partial?['DRAFT — partial wording adapted from final template, needs source/attorney confirmation before use.']:[]),'',
    `Property Name: ${d.projectName}`,
    `Property Location: ${d.projectAddress||'________________________'}`,
    `Undersigned's Customer: ${d.customer||'Skyeline Homes LLC'}`,
    `Invoice/Payment Application Number: ${d.invoiceId||'________________________'}`,
    `Payment Amount: ${money(d.amount)}`,
    `Amount of Disputed Claims: ${money(d.disputedClaims??0)}`,...(d.poTotal?[`Purchase Order Total: ${money(d.poTotal)}`,`Cumulative Invoiced Against PO: ${money(d.cumulativeInvoiced??d.amount)}`,`Remaining PO Balance: ${money(Math.max(0,d.poTotal-(d.cumulativeInvoiced??d.amount)))}`]:[]),'',
    "To the extent provided below, this document becomes effective to release and the undersigned is considered to waive any notice of lien or right under Utah Code Ann., Title 38, Chapter 1, Mechanics' Liens, or any bond right under Utah Code Ann., Title 14, Contractors Bonds, or Section 63-56-504 related to payment rights the undersigned has on the above described Property once:",
    '(1) the undersigned receives a check in the above referenced Payment Amount payable to the undersigned;',
    '(2) the check is properly endorsed; and',
    '(3) the check is paid by the depository institution on which it is drawn.','',
    partial?"This waiver and release applies to the partial payment for work, materials, equipment, or a combination of work, materials, and equipment furnished by the undersigned to the Property or to the Undersigned's Customer, up to the Payment Amount above. It does not waive rights for the remaining PO balance or future work. This waiver and release does not apply to payment of Disputed Claims, if any.":"This waiver and release applies to the final payment for work, materials, equipment, or a combination of work, materials, and equipment furnished by the undersigned to the Property or to the Undersigned's Customer. This waiver and release does not apply to payment of Disputed Claims, if any.",'',
    `The undersigned warrants that the undersigned either has already paid or will use the money the undersigned receives from the ${partial?'partial':'final'} payment promptly to pay in full all the undersigned's laborers, subcontractors, materialmen, and suppliers for all work, materials, equipment, or combination of work, materials, and equipment that are the subject of this waiver and release.`,'',
    `Dated: ${d.signedDate||'________________________'}`,
    `(${d.subCompany||d.subName||'Company Name'})`,
    `By: ${d.signedName||'________________________'}`,
    `It's: ${d.signerTitle||'________________________'}`,
  ];
}
export class LienWaiverPDFService{
  static generatePDF(d:LienWaiverData):jsPDF{
    const doc=new jsPDF();const lines=buildLienWaiverText(d);
    doc.setFontSize(13);doc.setFont('helvetica','bold');
    doc.text(doc.splitTextToSize(lines[0],182),14,18);
    doc.setFontSize(10);doc.setFont('helvetica','normal');let y=34;
    for(const line of lines.slice(1)){const w=doc.splitTextToSize(line||' ',182);doc.text(w,14,y);y+=w.length*6+2;}
    return doc;
  }
  static download(d:LienWaiverData):void{
    const safe=(d.invoiceId||d.projectName).replace(/[^a-z0-9_-]+/gi,'-');
    LienWaiverPDFService.generatePDF(d).save(`utah-conditional-final-lien-waiver-${safe}.pdf`);
  }
}

export function classifyLienWaiver(cumulativeInvoiced:number,poTotal:number){
  if(!(poTotal>0)) return 'unknown' as const;
  return cumulativeInvoiced>=poTotal-0.01 ? 'conditional-final' as const : 'conditional-partial-draft' as const;
}
