// POST /api/sms/inbound
//
// Twilio inbound-message webhook. Point your Twilio messaging number's
// "A MESSAGE COMES IN" webhook here:
//   https://skyelineos.web.app/api/sms/inbound   (HTTP POST)
//
// Honors the carrier-mandated keywords so we stay TCPA / CTIA compliant and
// keep our own opt-out ledger (`sms_opt_outs/{e164}`) in sync:
//   STOP / UNSUBSCRIBE / CANCEL / END / QUIT  → opt the number out
//   START / UNSTOP / YES                       → opt the number back in
//   HELP / INFO                                → reply with help text
//
// Twilio's Advanced Opt-Out already blocks STOPed numbers at the carrier level,
// but mirroring the state lets our own senders skip the number (no wasted
// Twilio errors) and lets START re-enable it. We respond with TwiML; for STOP
// we send an empty <Response/> because the carrier injects the confirmation.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { classifySmsKeyword, applySmsKeyword } from './sms';
import { verifyTwilioSignature } from '../sms/smsService';
import { claimTwilioEvent, completeTwilioEvent } from '../sms/twilioClaim';

const HELP_REPLY =
  'Skyeline Homes alerts. Reply STOP to unsubscribe, START to resubscribe. Msg & data rates may apply. Questions: call your Skyeline contact.';

// Opt-in confirmation sent when someone texts START/YES/UNSTOP. Mirrors the
// opt-in message registered with the A2P campaign: brand name + enrollment
// confirmation + help + opt-out instructions.
const START_REPLY =
  "Skyeline Homes: You're now subscribed to text alerts. Message frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to unsubscribe.";

function twiml(message?: string): string {
  if (!message) return '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
  const escaped = message
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escaped}</Message></Response>`;
}

export function registerSmsInboundRoute(app: Express, db: admin.firestore.Firestore) {
  app.post('/api/sms/inbound', async (req: any, res: any) => {
    // Wave33: was unsigned — anyone could poison the opt-out ledger
    // (STOP a victim / START after a real STOP). Same hard reject as
    // /api/sms/webhook.
    if (!verifyTwilioSignature(req)) {
      console.warn('[sms-inbound] signature invalid — rejecting with 403');
      return res.status(403).type('text/plain').send('invalid signature');
    }
    const messageSid = String(req.body?.MessageSid || req.body?.SmsMessageSid || '').trim();
    res.set('Content-Type', 'text/xml');
    if (!messageSid) {
      console.warn('[sms-inbound] missing MessageSid, dropping');
      return res.send(twiml());
    }
    // Wave38: shared sms:{sid} claim with /api/sms/webhook — replay
    // (incl. cross-route and old-START-after-STOP) is a no-op that
    // returns the stored TwiML.
    const claimKey = `sms:${messageSid}`;
    let claim;
    try {
      claim = await claimTwilioEvent(db, claimKey);
    } catch (e: any) {
      console.error('[sms-inbound] claim failed:', e?.message);
      return res.status(503).type('text/plain').send('retry');
    }
    if (!claim.claimed) return res.send(claim.response ?? twiml());
    let response = twiml();
    try {
      const from = String(req.body?.From || '').trim();
      const body = String(req.body?.Body || '');
      const keyword = classifySmsKeyword(body);
      if (from && (keyword === 'stop' || keyword === 'start')) {
        await applySmsKeyword(db, from, keyword);
        console.log(`[sms-inbound] ${keyword.toUpperCase()} from ${from}`);
      }
      let reply: string | undefined;
      if (keyword === 'help') reply = HELP_REPLY;
      else if (keyword === 'start') reply = START_REPLY;
      response = twiml(reply);
    } catch (e: any) {
      console.error('[sms-inbound] error:', e);
      response = twiml();
    }
    await completeTwilioEvent(db, claimKey, response).catch(() => undefined);
    return res.send(response);
  });
}
