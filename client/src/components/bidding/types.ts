// Modern Firestore-direct bid request + bid submission schema.
// Lives at:
//   projects/{projectId}/bidRequests/{requestId}
//   bids/{bidId}            (top-level for sub-portal access; bidRequestId links back)

export interface BidRequestPlan {
  name: string;
  url: string;       // Firebase Storage download URL
  storagePath: string;
}

export interface BidRequest {
  id: string;
  projectId: string;
  projectName?: string;
  trade: string;             // e.g. "Framing", "Plumbing"
  scope: string;             // free-text scope of work
  callouts?: string;         // important notes / markup
  plans: BidRequestPlan[];   // PDFs the sub should review
  designBoardId?: string;    // optional link to design selections
  designSelectionsRoom?: string;
  // IA-audit gap #1 + #3: per-trade auto-attachments from the bid package
  // modal. attachedPlanIds reference documents/, attachedSelectionIds
  // reference projects/{projectId}/selections.
  attachedPlanIds?: string[];
  attachedSelectionIds?: string[];
  dueDate: string;           // YYYY-MM-DD
  invitedSubIds: string[];   // contact IDs of subs invited
  invitedByUserId: string;
  invitedByName?: string;
  status: 'open' | 'closed' | 'awarded';
  awardedBidId?: string;
  createdAt?: any;
  updatedAt?: any;
}

export interface BidLineItem {
  id: string;
  description: string;
  qty: number;
  unit: string;            // 'lump sum', 'sq ft', 'hr', etc.
  unitCost: number;
  total: number;
  notes?: string;
}

// Sub-declared pricing build-up (percentages) + the derived, server-authored
// snapshot. See client/src/lib/bidPricing.ts for the math.
export interface BidPricing {
  markupPct: number;    // sub's profit %
  overheadPct: number;  // sub's operating overhead %
  taxPct: number;       // sales/use tax %
}

export interface BidPricingSnapshot extends BidPricing {
  baseSubtotal: number;
  overheadAmt: number;
  markupAmt: number;
  preTax: number;
  taxAmt: number;
  total: number;
}

export interface BidInsurance {
  carrier: string;
  policyNumber: string;
  expiration: string;        // YYYY-MM-DD
  certificateUrl?: string;   // Storage URL for COI upload (optional)
  certificateStoragePath?: string;
}

export interface ContractorLicense {
  number: string;
  state: string;
  type?: string;             // 'general', 'plumbing', etc.
  expiration?: string;
}

export interface PortalBid {
  id: string;
  bidRequestId?: string;       // links back to BidRequest if portal-submitted
  projectId: string;
  projectName?: string;
  trade?: string;
  // Sub identity
  subContactId?: string;
  subUserId?: string;
  subName: string;
  subCompany?: string;
  subEmail?: string;
  subPhone?: string;
  // Bid contents
  lineItems: BidLineItem[];
  subtotal: number;
  taxAmount?: number;
  totalAmount: number;
  // Line-item build-up the sub declared (markup/overhead/tax percentages) and
  // the server-computed, immutable snapshot of the resulting totals. Present
  // only for lineItems-mode bids; pdfQuote bids carry a flat totalAmount.
  pricing?: BidPricing;
  pricingSnapshot?: BidPricingSnapshot;
  notes?: string;
  attachments?: { name: string; url: string; storagePath: string }[];
  // Flat-quote attachment (pdfQuote mode): the single quote file, also
  // mirrored in attachments[0]. Written by the submission form.
  quoteFile?: { name: string; url: string; storagePath?: string };
  // Compliance
  insurance: BidInsurance;
  contractorLicense?: ContractorLicense;
  agreementAcknowledged: boolean;
  agreementAcknowledgedAt?: any;
  // Lifecycle
  status: 'received' | 'awarded' | 'declined' | 'expired';
  submittedViaPortal: true;
  // Simple-bids layer (Dec 2026): how the bid arrived. 'portal' = the full
  // SubBidSubmissionForm; 'simple' = SimpleBidForm (?simple=1); 'email' =
  // GmailBidImporter; 'manual' = RecordManualBidModal. The board groups by
  // trade regardless of source; this field is only a badge/filter.
  submissionMethod?: 'portal' | 'simple' | 'email' | 'manual';
  submittedByUid?: string;
  submittedByName?: string;
  submittedAt: any;
  awardedAt?: any;
  awardedByUserId?: string;
  declinedAt?: any;
  declinedReason?: string;
  // Client visibility + confirmation (simple award flow). Awarded bids are
  // flagged visibleToClient by the simple board after award; the client
  // confirms in the client portal (ClientBidConfirm). Firestore rules let
  // the owning client read visible bids and touch ONLY these two fields.
  visibleToClient?: boolean;
  clientConfirmedAt?: any;
  clientConfirmedBy?: string;
}

// Estimate conversion config for the Award flow
export interface MarkupConfig {
  type: 'percent' | 'flat';
  value: number;
  label: string;             // e.g. "Project Coordination & Material Management"
  description?: string;
  // Apply to all lines or specific ones
  appliesTo: 'all' | 'specific';
  appliedToLineItemIds?: string[];
  // Display: separate line on client view, OR rolled into base
  displayMode: 'separateLine' | 'rolledIn';
}

// Saved markup template for re-use
export interface MarkupTemplate {
  id: string;
  name: string;
  config: MarkupConfig;
  createdBy: string;
  createdAt?: any;
}
