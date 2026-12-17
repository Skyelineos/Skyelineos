// Admin email notifications via Resend (Tyler, Dec 17 2026).
//
// Recipient: AP_NOTIFY_EMAIL env when set, else Tyler's Skyeline inbox.
// Fire-and-forget safe: never throws; a missing RESEND_API_KEY logs and
// returns false so callers (AP scan, feedback) never fail on notify.
import { Resend } from 'resend';

export function adminNotifyEmail(): string {
  return (process.env.AP_NOTIFY_EMAIL || 'tyler@skyelinehomes.com').trim();
}

export function appBaseUrl(): string {
  return (process.env.APP_BASE_URL || 'https://skyelineos.web.app').replace(/\/$/, '');
}

export async function sendAdminEmail(
  subject: string,
  text: string,
  html?: string,
): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('[adminEmail] RESEND_API_KEY not set — skipping email:', subject);
    return false;
  }
  try {
    const resend = new Resend(apiKey);
    const { error } = await resend.emails.send({
      from: 'Skyeline Homes <tyler@skyelinehomes.com>',
      to: adminNotifyEmail(),
      subject,
      text,
      ...(html ? { html } : {}),
    });
    if (error) {
      console.error('[adminEmail] Resend error:', error.message);
      return false;
    }
    return true;
  } catch (e: any) {
    console.error('[adminEmail] send failed:', e?.message);
    return false;
  }
}
