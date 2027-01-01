import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import * as admin from 'firebase-admin';
import { tradeProgressSweep } from './routes';
if(!admin.apps.length) admin.initializeApp();
const TWILIO_ACCOUNT_SID=defineSecret('TWILIO_ACCOUNT_SID');
const TWILIO_AUTH_TOKEN=defineSecret('TWILIO_AUTH_TOKEN');
const TWILIO_FROM_NUMBER=defineSecret('TWILIO_FROM_NUMBER');
const TWILIO_MESSAGING_SERVICE_SID=defineSecret('TWILIO_MESSAGING_SERVICE_SID');
const APP_BASE_URL=defineSecret('APP_BASE_URL');
export const tradeProgressHourlySweep=onSchedule(
 {schedule:'5 * * * *',timeZone:'America/Denver',memory:'512MiB',
  secrets:[TWILIO_ACCOUNT_SID,TWILIO_AUTH_TOKEN,TWILIO_FROM_NUMBER,TWILIO_MESSAGING_SERVICE_SID,APP_BASE_URL]},
 async()=>{ const n=await tradeProgressSweep(admin.firestore()); console.log('[tradeProgress] requests sent',n); });
