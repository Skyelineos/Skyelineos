// Pure trade-progress rules: validation, approval authz, schedule due-check.
export type ReviewAction='approve'|'adjust'|'reject'|'request_info';
export function validPct(v:unknown):number|null{
  return typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=100?Math.round(v*100)/100:null;
}
export function validateSubmission(body:any):{ok:true;fields:any}|{ok:false;error:string}{
  const pct=validPct(body?.reportedPct);
  if(pct===null) return {ok:false,error:'reportedPct must be 0-100'};
  const notes=String(body?.notes||'').slice(0,2000);
  const delays=String(body?.delays||'').slice(0,2000);
  const photos=Array.isArray(body?.photos)?body.photos.slice(0,6):[];
  for(const p of photos){
    if(!p||typeof p.dataUrl!=='string'||!/^data:image\/(jpeg|png|webp);base64,/.test(p.dataUrl)||p.dataUrl.length>4_000_000)
      return {ok:false,error:'photos must be jpeg/png/webp under ~3MB each, max 6'};
  }
  return {ok:true,fields:{reportedPct:pct,notes,delays,photos}};
}
/** Only assigned PM or admin/gc override may review. Sub/self never. */
export function canReview(opts:{uid:string;role:string;project:any;assignment:any}):boolean{
  if(!opts.uid) return false;
  if(opts.assignment?.subUid && opts.assignment.subUid===opts.uid) return false;
  if(opts.role==='admin'||opts.role==='gc') return true;
  if(opts.role!=='projectManager') return false;
  const pm=opts.project?.assignedProjectManager||opts.project?.projectManagerId
    ||opts.project?.projectMetadata?.assignedProjectManager;
  const assigned=Array.isArray(opts.project?.assignedUserIds)?opts.project.assignedUserIds:[];
  return pm===opts.uid || assigned.includes(opts.uid);
}
export function reviewOutcome(action:ReviewAction,reportedPct:number,adjustedPct?:unknown){
  if(action==='approve') return {status:'approved',approvedPct:reportedPct};
  if(action==='adjust'){ const p=validPct(adjustedPct); if(p===null) return null; return {status:'approved',approvedPct:p}; }
  if(action==='reject') return {status:'rejected',approvedPct:null};
  return {status:'adjustment_requested',approvedPct:null};
}
export interface Settings{enabled?:boolean;frequency?:string;dayOfWeek?:number;time?:string;timezone?:string;reminderAfterDays?:number;maxReminders?:number}
export const DEFAULT_SETTINGS:Required<Settings>={enabled:false,frequency:'weekly',dayOfWeek:1,time:'09:00',timezone:'America/Denver',reminderAfterDays:2,maxReminders:2};
/** Due when enabled and local dow/time matches (hourly sweep granularity). */
export function isDue(s:Settings,now=new Date()):boolean{
  if(!s.enabled) return false;
  const tz=s.timezone||'America/Denver';
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:tz,weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(now);
  const get=(t:string)=>parts.find(p=>p.type===t)?.value||'';
  const dow=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(get('weekday'));
  const [h,m]=String(s.time||'09:00').split(':').map(Number);
  const freq=s.frequency||'weekly';
  if(freq==='daily') return Number(get('hour'))===h;
  if(freq==='biweekly'){
    const week=Math.floor(now.getTime()/(7*864e5));
    return dow===(s.dayOfWeek??1)&&Number(get('hour'))===h&&week%2===0;
  }
  return dow===(s.dayOfWeek??1)&&Number(get('hour'))===h;
}
export function periodKey(s:Settings,now=new Date()):string{
  const d=now.toISOString().slice(0,10);
  return s.frequency==='daily'?d:`${now.getUTCFullYear()}-W${Math.ceil(((now.getTime()-Date.UTC(now.getUTCFullYear(),0,1))/864e5+1)/7)}`;
}
export function smsBody(o:{subName:string;projectName:string;link:string;reminder?:boolean}):string{
  return `Hi ${o.subName}, ${o.reminder?'reminder: ':''}it's time for your Skyeline Homes progress update for ${o.projectName}. Please confirm the current percentage of your contracted work completed using the link below. Your project manager will review your submission.\n${o.link}\nThank you! Reply STOP to opt out.`;
}
