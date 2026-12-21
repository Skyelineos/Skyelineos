import jsPDF from 'jspdf';

// Utah lien waivers.
//
// Sources (checked Dec 20, 2026):
// - Conditional FINAL: Tyler's email boilerplate (packet Dec 19, 2026),
//   preserved as-is below, including its older statutory citations.
// - Conditional PROGRESS (partial): Utah Code Ann. § 38-1a-802(4)(b),
//   the statutory progress-payment form. Utah prints only two forms —
//   conditional progress (4)(b) and final (4)(c) — plus a restrictive
//   check endorsement (4)(d). Both statutory forms are check-based and
//   become effective once the check is endorsed and paid; § 38-1a-802(2)
//   makes any waiver enforceable only when the claimant signs AND
//   receives the identified payment (progress: only to that extent), and
//   § 38-1a-802(3) voids the waiver if the check fails to clear.
// - UNCONDITIONAL and ACH variants: Utah has NO statutory unconditional
//   or ACH form. Those below are DRAFTS adapted from the statutory
//   progress/final structure and are labeled on the document itself
//   "DRAFT — attorney review required before use." Do not remove the
//   label until a Utah attorney approves the wording.
export type LienWaiverType =
  | 'conditional-final'
  | 'conditional-progress'
  /** @deprecated alias for conditional-progress (pre-Dec 20 name) */
  | 'conditional-partial-draft'
  | 'unconditional-progress-draft'
  | 'unconditional-final-draft'
  | 'conditional-progress-ach-draft'
  | 'conditional-final-ach-draft'
  | 'unconditional-progress-ach-draft'
  | 'unconditional-final-ach-draft';

export interface LienWaiverData {
  type: LienWaiverType;
  poTotal?: number; cumulativeInvoiced?: number;
  subName: string; // signer / undersigned contact
  subCompany?: string; // Company Name
  customer?: string; // Undersigned's Customer
  projectName: string; // Property Name
  projectAddress?: string; // Property Location
  invoiceId?: string;
  amount: number;
  disputedClaims?: number;
  paymentPeriod?: string; // progress forms: period / through date
  paymentReference?: string; // check number or ACH trace/reference
  signerTitle?: string; // It's:
  signedName?: string; // By:
  signedDate?: string; // Dated:
}

const DRAFT_LABEL =
  'DRAFT — attorney review required before use. Utah Code § 38-1a-802 prints no unconditional or ACH form; this wording is adapted from the statutory conditional forms.';

interface WaiverShape { progress: boolean; unconditional: boolean; ach: boolean; draft: boolean }
function shape(type: LienWaiverType): WaiverShape {
  switch (type) {
    case 'conditional-final': return { progress: false, unconditional: false, ach: false, draft: false };
    case 'conditional-progress':
    case 'conditional-partial-draft': return { progress: true, unconditional: false, ach: false, draft: false };
    case 'unconditional-progress-draft': return { progress: true, unconditional: true, ach: false, draft: true };
    case 'unconditional-final-draft': return { progress: false, unconditional: true, ach: false, draft: true };
    case 'conditional-progress-ach-draft': return { progress: true, unconditional: false, ach: true, draft: true };
    case 'conditional-final-ach-draft': return { progress: false, unconditional: false, ach: true, draft: true };
    case 'unconditional-progress-ach-draft': return { progress: true, unconditional: true, ach: true, draft: true };
    case 'unconditional-final-ach-draft': return { progress: false, unconditional: true, ach: true, draft: true };
  }
}

export function lienWaiverTitle(type: LienWaiverType): string {
  const s = shape(type);
  const kind = s.unconditional ? 'UNCONDITIONAL' : 'CONDITIONAL';
  const stage = s.progress ? 'PROGRESS' : 'FINAL';
  return `UTAH ${kind} WAIVER AND RELEASE UPON ${stage} PAYMENT${s.ach ? ' (ACH)' : ''}`;
}

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function buildLienWaiverText(d: LienWaiverData): string[] {
  const s = shape(d.type);
  if (!d.projectName?.trim()) throw new Error('Property Name required');
  if (!(d.amount > 0)) throw new Error('Payment Amount must be positive');
  if ((d.disputedClaims ?? 0) < 0) throw new Error('Disputed Claims cannot be negative');

  // Tyler's conditional-final boilerplate keeps its original citations;
  // every other variant uses the current § 38-1a-802 citations.
  const legacyFinal = d.type === 'conditional-final';
  const rights = legacyFinal
    ? "any notice of lien or right under Utah Code Ann., Title 38, Chapter 1, Mechanics' Liens, or any bond right under Utah Code Ann., Title 14, Contractors Bonds, or Section 63-56-504"
    : 'any notice of lien or right under Utah Code Ann., Title 38, Chapter 1a, Preconstruction and Construction Liens, or any bond right under Utah Code Ann., Title 14, Contractors\' Bonds, or Section 63G-6a-1103';

  const header = [
    lienWaiverTitle(d.type),
    ...(s.draft ? [DRAFT_LABEL] : []),
    '',
    `Property Name: ${d.projectName}`,
    `Property Location: ${d.projectAddress || '________________________'}`,
    `Undersigned's Customer: ${d.customer || 'Skyeline Homes LLC'}`,
    `Invoice/Payment Application Number: ${d.invoiceId || '________________________'}`,
    `Payment Amount: ${money(d.amount)}`,
    ...(s.progress ? [`Payment Period: ${d.paymentPeriod || '________________________'}`] : []),
    `Amount of Disputed Claims: ${money(d.disputedClaims ?? 0)}`,
    ...(s.ach ? [`ACH Reference: ${d.paymentReference || '________________________'}`] : []),
    ...(d.poTotal ? [
      `Purchase Order Total: ${money(d.poTotal)}`,
      `Cumulative Invoiced Against PO: ${money(d.cumulativeInvoiced ?? d.amount)}`,
      `Remaining PO Balance: ${money(Math.max(0, d.poTotal - (d.cumulativeInvoiced ?? d.amount)))}`,
    ] : []),
    '',
  ];

  let effectiveness: string[];
  if (legacyFinal) {
    effectiveness = [
      `To the extent provided below, this document becomes effective to release and the undersigned is considered to waive ${rights} related to payment rights the undersigned has on the above described Property once:`,
      '(1) the undersigned receives a check in the above referenced Payment Amount payable to the undersigned;',
      '(2) the check is properly endorsed; and',
      '(3) the check is paid by the depository institution on which it is drawn.',
      '',
    ];
  } else if (!s.unconditional && !s.ach) {
    // Statutory conditional progress form, § 38-1a-802(4)(b).
    effectiveness = [
      `To the extent provided below, this document becomes effective to release and the undersigned is considered to waive ${rights} related to payment rights the undersigned has on the above described Property once:`,
      '(1) the undersigned endorses a check in the above referenced Payment Amount payable to the undersigned; and',
      '(2) the check is paid by the depository institution on which it is drawn.',
      '',
    ];
  } else if (!s.unconditional && s.ach) {
    effectiveness = [
      `To the extent provided below, this document becomes effective to release and the undersigned is considered to waive ${rights} related to payment rights the undersigned has on the above described Property once:`,
      '(1) the undersigned receives an ACH payment in the above referenced Payment Amount payable to the undersigned; and',
      '(2) the ACH payment has settled and the funds are collected and not subject to reversal or return.',
      'If the ACH payment is reversed, returned, or fails to settle for any reason, this waiver and release is void and does not affect any lien, lien right, bond right, or contract right of the undersigned.',
      '',
    ];
  } else if (!s.ach) {
    effectiveness = [
      `The undersigned acknowledges receipt of payment in the above referenced Payment Amount. To the extent provided below, this document is effective upon signing to release and the undersigned waives ${rights} related to payment rights the undersigned has on the above described Property.`,
      'The undersigned should not sign this unconditional waiver until the payment has actually been received and has cleared.',
      '',
    ];
  } else {
    effectiveness = [
      `The undersigned acknowledges receipt of an ACH payment in the above referenced Payment Amount, settled and collected. To the extent provided below, this document is effective upon signing to release and the undersigned waives ${rights} related to payment rights the undersigned has on the above described Property.`,
      'The undersigned should not sign this unconditional waiver until the ACH funds have settled and are not subject to reversal or return.',
      '',
    ];
  }

  const scope = s.progress
    ? `This waiver and release applies to a progress payment for the work, materials, equipment, or a combination of work, materials, and equipment furnished by the undersigned to the Property or to the Undersigned's Customer which are the subject of the Invoice or Payment Application, but only to the extent of the Payment Amount. This waiver and release does not apply to any retention withheld; any items, modifications, or changes pending approval; disputed items and claims; or items furnished or invoiced after the Payment Period.`
    : `This waiver and release applies to the final payment for work, materials, equipment, or a combination of work, materials, and equipment furnished by the undersigned to the Property or to the Undersigned's Customer. This waiver and release does not apply to payment of Disputed Claims, if any.`;

  return [
    ...header,
    ...effectiveness,
    scope,
    '',
    `The undersigned warrants that the undersigned either has already paid or will use the money the undersigned receives from this ${s.progress ? 'progress' : 'final'} payment promptly to pay in full all the undersigned's laborers, subcontractors, materialmen, and suppliers for all work, materials, equipment, or combination of work, materials, and equipment that are the subject of this waiver and release.`,
    '',
    `Dated: ${d.signedDate || '________________________'}`,
    `(${d.subCompany || d.subName || 'Company Name'})`,
    `By: ${d.signedName || '________________________'}`,
    `${legacyFinal ? "It's" : 'Its'}: ${d.signerTitle || '________________________'}`,
  ];
}

export class LienWaiverPDFService {
  static generatePDF(d: LienWaiverData): jsPDF {
    const doc = new jsPDF(); const lines = buildLienWaiverText(d);
    doc.setFontSize(13); doc.setFont('helvetica', 'bold');
    doc.text(doc.splitTextToSize(lines[0], 182), 14, 18);
    doc.setFontSize(10); doc.setFont('helvetica', 'normal'); let y = 34;
    const draft = shape(d.type).draft;
    const footer = () => { if (draft) { doc.setFont('helvetica', 'bold'); doc.setTextColor(180, 0, 0); doc.text('DRAFT — ATTORNEY REVIEW REQUIRED BEFORE USE', 14, 290); doc.setFont('helvetica', 'normal'); doc.setTextColor(0, 0, 0); } };
    for (const line of lines.slice(1)) {
      const w = doc.splitTextToSize(line || ' ', 182);
      if (y + w.length * 6 > 282) { footer(); doc.addPage(); y = 18; }
      if (line.startsWith('DRAFT')) { doc.setFont('helvetica', 'bold'); doc.setTextColor(180, 0, 0); }
      doc.text(w, 14, y); y += w.length * 6 + 2;
      doc.setFont('helvetica', 'normal'); doc.setTextColor(0, 0, 0);
    }
    footer();
    return doc;
  }
  static download(d: LienWaiverData): void {
    const safe = (d.invoiceId || d.projectName).replace(/[^a-z0-9_-]+/gi, '-');
    LienWaiverPDFService.generatePDF(d).save(`utah-${d.type}-lien-waiver-${safe}.pdf`);
  }
}

export function classifyLienWaiver(cumulativeInvoiced: number, poTotal: number) {
  if (!(poTotal > 0)) return 'unknown' as const;
  return cumulativeInvoiced >= poTotal - 0.01 ? 'conditional-final' as const : 'conditional-progress' as const;
}

/** Pick the variant for a payment: stage from PO coverage, plus how it is paid and whether funds are already in hand. */
export function lienWaiverTypeFor(opts: {
  cumulativeInvoiced: number; poTotal: number;
  method?: 'check' | 'ach'; unconditional?: boolean;
}): LienWaiverType | 'unknown' {
  const stage = classifyLienWaiver(opts.cumulativeInvoiced, opts.poTotal);
  if (stage === 'unknown') return 'unknown';
  const progress = stage === 'conditional-progress';
  if (opts.method === 'ach') {
    return opts.unconditional
      ? (progress ? 'unconditional-progress-ach-draft' : 'unconditional-final-ach-draft')
      : (progress ? 'conditional-progress-ach-draft' : 'conditional-final-ach-draft');
  }
  if (opts.unconditional) return progress ? 'unconditional-progress-draft' : 'unconditional-final-draft';
  return stage;
}
