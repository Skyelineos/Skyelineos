// Bid-submission validation (UX audit P0-14, Tyler Dec 16 2026).
//
// Insurance / W-9 / license paperwork is required at AWARD time, never at
// bid time: "insurance/W-9 only from awarded subs, never bid outreach."
// The award endpoint (functions/src/bids/awardBidRoute.ts) enforces the
// compliance gate server-side; this validator deliberately does NOT check
// insurance, W-9, or license fields, so a sub with no paperwork on file can
// still submit a bid. Those fields stay on the form as optional uploads.

export interface BidValidationInput {
  bidMode: 'lineItems' | 'pdfQuote';
  /** Line descriptions (lineItems mode). */
  lineDescriptions: string[];
  hasQuoteFile: boolean;
  quoteTotal: number;
  daysToComplete: number;
  agreementAcknowledged: boolean;
  addendaCount: number;
  addendaAcknowledged: boolean;
}

/** Returns the first blocking problem, or null when the bid may submit. */
export function validateBidSubmission(input: BidValidationInput): string | null {
  if (input.bidMode === 'lineItems') {
    if (
      input.lineDescriptions.length === 0 ||
      input.lineDescriptions.every((d) => !d.trim())
    ) {
      return 'Add at least one line item';
    }
  } else {
    if (!input.hasQuoteFile) return 'Upload your quote PDF';
    if (!input.quoteTotal || input.quoteTotal <= 0)
      return 'Enter the total bid amount';
  }
  if (!input.daysToComplete || input.daysToComplete <= 0)
    return 'Enter estimated business days to complete';
  // NOTE: no insurance / W-9 / license checks here — award-time only.
  if (!input.agreementAcknowledged)
    return 'You must acknowledge the subcontractor agreement requirement';
  if (input.addendaCount > 0 && !input.addendaAcknowledged) {
    return 'Confirm your bid includes the listed changes to the plans';
  }
  return null;
}
