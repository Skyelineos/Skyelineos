import jsPDF from 'jspdf';

export interface LienWaiverData {
  type: 'conditional' | 'unconditional';
  subName: string;
  subCompany?: string;
  projectName: string;
  projectAddress?: string;
  invoiceId?: string;
  amount: number;
  throughDate: string; // YYYY-MM-DD
  signedName?: string;
  signedDate?: string;
}

export function buildLienWaiverText(d: LienWaiverData): string[] {
  if (!d.subName?.trim()) throw new Error('subName required');
  if (!d.projectName?.trim()) throw new Error('projectName required');
  if (!(d.amount > 0)) throw new Error('amount must be positive');
  if (!d.throughDate) throw new Error('throughDate required');
  const amt = `$${d.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const who = d.subCompany ? `${d.subName} (${d.subCompany})` : d.subName;
  const title = d.type === 'conditional'
    ? 'CONDITIONAL WAIVER AND RELEASE ON PROGRESS PAYMENT'
    : 'UNCONDITIONAL WAIVER AND RELEASE ON PROGRESS PAYMENT';
  const lines = [
    title,
    'DRAFT — pending attorney review of final wording.',
    '',
    `Project: ${d.projectName}${d.projectAddress ? ` — ${d.projectAddress}` : ''}`,
    d.invoiceId ? `Invoice: ${d.invoiceId}` : '',
    `Amount: ${amt}`,
    `Through date: ${d.throughDate}`,
    '',
  ].filter(Boolean);
  if (d.type === 'conditional') {
    lines.push(
      `Upon receipt by ${who} of payment in the amount of ${amt} for labor, services, equipment, or materials furnished to the project through ${d.throughDate}, ${who} waives and releases any mechanic's lien, stop payment notice, or bond right it may have for the work covered by this payment.`,
      'This waiver is conditional: it is effective only when the payment has actually been received and has cleared. If payment is not received, this waiver is void.',
    );
  } else {
    lines.push(
      `${who} has received payment in the amount of ${amt} for labor, services, equipment, or materials furnished to the project through ${d.throughDate}, and waives and releases any mechanic's lien, stop payment notice, or bond right it may have for the work covered by this payment.`,
      'This waiver is unconditional: it is effective on signing, whether or not any further payment is made for the work covered above.',
    );
  }
  lines.push(
    '',
    'This waiver covers only the payment and through-date stated above. It does not waive rights for work performed after the through-date, retention not yet due, or amounts not included in this payment.',
    '',
    `Signed: ${d.signedName || '________________________'}`,
    `Date: ${d.signedDate || '________________________'}`,
  );
  return lines;
}

export class LienWaiverPDFService {
  static generatePDF(d: LienWaiverData): jsPDF {
    const doc = new jsPDF();
    const lines = buildLienWaiverText(d);
    doc.setFontSize(13);
    doc.setFont('helvetica', 'bold');
    doc.text(doc.splitTextToSize(lines[0], 182), 14, 18);
    doc.setFontSize(10);
    doc.setFont('helvetica', 'normal');
    let y = 34;
    for (const line of lines.slice(1)) {
      const wrapped = doc.splitTextToSize(line || ' ', 182);
      doc.text(wrapped, 14, y);
      y += wrapped.length * 6 + 2;
    }
    return doc;
  }

  static download(d: LienWaiverData): void {
    const safe = (d.invoiceId || d.projectName).replace(/[^a-z0-9-_]+/gi, '-');
    LienWaiverPDFService.generatePDF(d).save(`lien-waiver-${d.type}-${safe}.pdf`);
  }
}
