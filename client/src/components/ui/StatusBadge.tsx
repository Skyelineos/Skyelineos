import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/**
 * StatusBadge — the one status pill for the whole app.
 *
 * Pass the raw status string from Firestore ('pending', 'on_hold',
 * 'Client-Reviewing', 'selected_pending_paperwork', …). It normalizes
 * casing/underscores, picks a tone from the brand palette
 * (cream / gold / charcoal, with muted semantic tints only where the
 * meaning is genuinely good/bad), and humanizes the label.
 *
 * Use this instead of hand-rolling `bg-amber-100 text-amber-700` maps
 * per page — those drift, and every drifted pill makes the app look
 * like five apps. `tone`/`label` override when a surface knows better
 * (e.g. Action Center severity).
 */

export type StatusTone =
  | 'neutral' // charcoal on cream — draft, not started
  | 'waiting' // gold tint — pending, sent, awaiting someone
  | 'active' // deeper gold — in progress, open, reviewing
  | 'good' // muted green — approved, paid, awarded, complete
  | 'bad' // muted red — overdue, declined, rejected
  | 'muted'; // gray — cancelled, voided, expired, closed

const TONE_CLASSES: Record<StatusTone, string> = {
  neutral: 'bg-brand-beige text-brand-black border-brand-light-gray-blue',
  waiting: 'bg-[#F3E9D2] text-[#7A5C1E] border-[#E3D2A8]',
  active: 'bg-[#EAD9AE] text-[#5F4712] border-[#D9BE7E]',
  good: 'bg-[#E2EFE4] text-[#2E5B34] border-[#BFD8C4]',
  bad: 'bg-[#F6E3E0] text-[#8C3226] border-[#E8C4BC]',
  muted: 'bg-[#ECEAE6] text-[#6B665E] border-[#DCD8D0]',
};

const STATUS_TONES: Record<string, StatusTone> = {
  // Waiting on someone
  pending: 'waiting',
  pending_review: 'waiting',
  waiting: 'waiting',
  waiting_approval: 'waiting',
  sent: 'waiting',
  sent_to_client: 'waiting',
  client_reviewing: 'waiting',
  checking_w_client: 'waiting',
  checking_w_builder: 'waiting',
  selected_pending_paperwork: 'waiting',
  due_soon: 'waiting',
  // Actively moving
  open: 'active',
  active: 'active',
  in_progress: 'active',
  estimating: 'active',
  bidding: 'active',
  actively_bidding: 'active',
  bids_received: 'active',
  received: 'active',
  viewed: 'active',
  planning: 'active',
  scheduled: 'active',
  designer_curating: 'active',
  awaiting_bids: 'active',
  partial: 'active',
  on_hold: 'active',
  // Done / good
  approved: 'good',
  gc_approved: 'good',
  accepted: 'good',
  awarded: 'good',
  jobs_awarded: 'good',
  job_awarded: 'good',
  awarded_job: 'good',
  client_signed: 'good',
  paid: 'good',
  complete: 'good',
  completed: 'good',
  ordered: 'good',
  received_goods: 'good',
  installed: 'good',
  auto_approved: 'good',
  // Bad / needs attention
  overdue: 'bad',
  critical: 'bad',
  declined: 'bad',
  rejected: 'bad',
  unpaid: 'bad',
  // Closed out / inert
  cancelled: 'muted',
  canceled: 'muted',
  voided: 'muted',
  expired: 'muted',
  closed: 'muted',
  archived: 'muted',
  draft: 'neutral',
  not_started: 'neutral',
  not_ordered: 'neutral',
  unknown: 'neutral',
};

function normalizeStatus(status: string): string {
  return status
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function humanizeStatus(status: string): string {
  const trimmed = status.trim();
  // Already human ("Actively Bidding", "Client-Reviewing") — keep as-is.
  if (/[A-Z]/.test(trimmed) && !trimmed.includes('_')) {
    return trimmed.replace(/-/g, ' ');
  }
  return normalizeStatus(trimmed)
    .split('_')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function toneForStatus(status: string): StatusTone {
  return STATUS_TONES[normalizeStatus(status)] ?? 'neutral';
}

interface StatusBadgeProps {
  status: string;
  /** Override the tone the status maps to. */
  tone?: StatusTone;
  /** Override the displayed label (defaults to humanized status). */
  label?: string;
  className?: string;
}

export function StatusBadge({ status, tone, label, className }: StatusBadgeProps) {
  return (
    <Badge
      variant="outline"
      className={cn(
        'font-sans font-medium whitespace-nowrap',
        TONE_CLASSES[tone ?? toneForStatus(status)],
        className,
      )}
    >
      {label ?? humanizeStatus(status)}
    </Badge>
  );
}

interface ApprovalStatusBadgeProps {
  approvalStatus: 'Pending' | 'Approved' | 'Rejected';
  className?: string;
}

export function ApprovalStatusBadge({
  approvalStatus,
  className,
}: ApprovalStatusBadgeProps) {
  return <StatusBadge status={approvalStatus} className={className} />;
}
