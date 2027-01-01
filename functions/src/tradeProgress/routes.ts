// Trade progress: public token submission + staff settings/request/review.
// Collections: projects/{id}/tradeProgressAssignments|Submissions|History,
// projects/{id}/tradeProgressSettings/config, tradeProgressTokens/{hash},
// tradeProgressRequests/{dedupeId}. Automation OFF until admin enables.
import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomBytes } from 'crypto';
import { hashBearerToken } from '../lib/tokenHash';
import { requireRole, normalizeRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { sendSms } from '../sms/smsService';
import { isSmsOptedOut, toE164 } from '../notifications/sms';
import { validateSubmission, canReview, reviewOutcome, DEFAULT_SETTINGS, isDue, periodKey, smsBody, type Settings } from './core';

const BASE=()=> (process.env.APP_BASE_URL||'https://skyelineos.web.app').replace(/\/$/,'');
const proj=(db:any,id:string)=>db.collection('projects').doc(id);
async function loadToken(db:any,token:string){
  if(!token||token.length<24) return null;
  const hash=hashBearerToken(token);
  const snap=await db.collection('tradeProgressTokens').doc(hash).get();
  if(!snap.exists||snap.data()?.tokenHash!==hash) return null;
  const t=snap.data();
  if(t.usedAt||(t.expiresAt?.toMillis?.()??0)<Date.now()) return {...t,expired:true};
  return t;
}
export function registerTradeProgressPublic(app:Express,db:admin.firestore.Firestore){
  app.get('/api/trade-progress/by-token/:token',async(req:any,res:any)=>{
    const t=await loadToken(db,req.params.token);
    if(!t) return res.status(404).json({error:'Link not found'});
    if(t.expired) return res.status(410).json({error:'Link expired or already used'});
    const [p,a]=await Promise.all([proj(db,t.projectId).get(),proj(db,t.projectId).collection('tradeProgressAssignments').doc(t.assignmentId).get()]);
    if(!p.exists||!a.exists) return res.status(404).json({error:'Assignment not found'});
    const ad=a.data();
    // Public-safe only: no budgets, fees, other subs, client financials.
    res.json({projectName:p.data()?.name||'Project',tradeLabel:ad.tradeLabel||ad.tradeKey,scope:ad.scope||'',
      subName:ad.subName||'',approvedPct:ad.approvedPct??null,expiresAt:t.expiresAt?.toDate?.()?.toISOString()});
  });
  app.post('/api/trade-progress/by-token/:token',async(req:any,res:any)=>{
    const v=validateSubmission(req.body);
    if(!v.ok) return res.status(400).json({error:(v as any).error});
    const t=await loadToken(db,req.params.token);
    if(!t) return res.status(404).json({error:'Link not found'});
    if(t.expired) return res.status(410).json({error:'Link expired or already used'});
    const pRef=proj(db,t.projectId), aRef=pRef.collection('tradeProgressAssignments').doc(t.assignmentId);
    const tokenRef=db.collection('tradeProgressTokens').doc(hashBearerToken(req.params.token));
    // Photos to Storage (server-side, scoped path), never public URLs in doc.
    const photoPaths:string[]=[];
    for(const [i,ph] of v.fields.photos.entries()){
      const m=ph.dataUrl.match(/^data:image\/(jpeg|png|webp);base64,(.+)$/);
      const path=`trade-progress/${t.projectId}/${t.assignmentId}/${Date.now()}-${i}.${m[1]==='jpeg'?'jpg':m[1]}`;
      await admin.storage().bucket().file(path).save(Buffer.from(m[2],'base64'),{contentType:`image/${m[1]}`});
      photoPaths.push(path);
    }
    try{
      const subId=await db.runTransaction(async(tx:any)=>{
        const [tSnap,aSnap,pSnap]=await Promise.all([tx.get(tokenRef),tx.get(aRef),tx.get(pRef)]);
        if(!tSnap.exists||tSnap.data()?.usedAt) throw Object.assign(new Error('already used'),{status:409});
        if(!aSnap.exists||!pSnap.exists) throw Object.assign(new Error('not found'),{status:404});
        const a=aSnap.data() as any, p=pSnap.data() as any;
        if(a.active===false) throw Object.assign(new Error('assignment inactive'),{status:409});
        const subRef=pRef.collection('tradeProgressSubmissions').doc();
        tx.set(subRef,{projectId:t.projectId,assignmentId:t.assignmentId,tradeKey:a.tradeKey,tradeLabel:a.tradeLabel||a.tradeKey,
          subName:a.subName||'',reportedPct:v.fields.reportedPct,previousApprovedPct:a.approvedPct??null,
          notes:v.fields.notes,delays:v.fields.delays,photoPaths,status:'pending_review',
          submittedAt:FieldValue.serverTimestamp(),...(p.orgId?{orgId:p.orgId}:{})});
        // Pending NEVER overwrites approvedPct.
        tx.update(aRef,{reportedPct:v.fields.reportedPct,status:'pending_review',lastSubmittedAt:FieldValue.serverTimestamp()});
        tx.update(tokenRef,{usedAt:FieldValue.serverTimestamp()});
        tx.set(pRef.collection('tradeProgressHistory').doc(),{type:'submitted',submissionId:subRef.id,assignmentId:t.assignmentId,
          reportedPct:v.fields.reportedPct,byName:a.subName||'',at:FieldValue.serverTimestamp()});
        const pmIds=[...new Set([p.assignedProjectManager,p.projectManagerId,
          ...(Array.isArray(p.assignedUserIds)?p.assignedUserIds:[])].filter(Boolean))];
        for(const pm of pmIds) tx.set(db.collection('notifications').doc(),{userId:pm,kind:'trade_progress_pending',
          title:'Progress report to review',body:`${a.subName||'Subcontractor'} reported ${v.fields.reportedPct}% on ${a.tradeLabel||a.tradeKey} (${p.name||'project'})`,
          emailSubject:'Progress report to review',emailBody:`${a.subName||'Subcontractor'} reported ${v.fields.reportedPct}% on ${a.tradeLabel||a.tradeKey} (${p.name||'project'}). Review it in SkyelineOS.`,
          smsBody:`SkyelineOS: progress report to review — ${a.tradeLabel||a.tradeKey} ${v.fields.reportedPct}%`,
          channels:{inApp:true,email:true,sms:false,push:true},forceSms:false,hidden:false,
          projectId:t.projectId,submissionId:subRef.id,read:false,createdAt:FieldValue.serverTimestamp()});
        return subRef.id;
      });
      res.json({ok:true,submissionId:subId});
    }catch(e:any){ res.status(e.status||500).json({error:e.message||'Submit failed'}); }
  });
}

export async function issueRequest(db:any,projectId:string,assignmentId:string,opts:{manual?:boolean;reminder?:boolean;dryRun?:boolean}={}){
  const pRef=proj(db,projectId);
  const [pSnap,aSnap,sSnap]=await Promise.all([pRef.get(),pRef.collection('tradeProgressAssignments').doc(assignmentId).get(),
    pRef.collection('tradeProgressSettings').doc('config').get()]);
  if(!pSnap.exists||!aSnap.exists) return {ok:false,error:'not found'};
  const p=pSnap.data(),a=aSnap.data(),settings={...DEFAULT_SETTINGS,...(sSnap.data()||{})} as Settings;
  if(a.active===false||(a.approvedPct??0)>=100) return {ok:false,skipped:'inactive_or_complete'};
  const phone=toE164(a.phone); if(!phone) return {ok:false,skipped:'no_phone'};
  if(a.smsOptOut||await isSmsOptedOut(db,phone)) return {ok:false,skipped:'opted_out'};
  const period=opts.manual?`manual-${new Date().toISOString().slice(0,10)}`:periodKey(settings);
  const dedupe=`${projectId}_${assignmentId}_${period}${opts.reminder?'-r'+(a.reminderCount||0):''}`;
  const reqRef=db.collection('tradeProgressRequests').doc(dedupe);
  if((await reqRef.get()).exists) return {ok:false,skipped:'duplicate'};
  const token=randomBytes(32).toString('base64url'), hash=hashBearerToken(token);
  const link=`${BASE()}/progress/${token}`;
  await db.collection('tradeProgressTokens').doc(hash).set({tokenHash:hash,projectId,assignmentId,
    expiresAt:Timestamp.fromMillis(Date.now()+7*864e5),createdAt:FieldValue.serverTimestamp(),...(p.orgId?{orgId:p.orgId}:{})});
  await reqRef.set({projectId,assignmentId,period,reminder:!!opts.reminder,status:opts.dryRun?'dry_run':'queued',
    createdAt:FieldValue.serverTimestamp(),...(p.orgId?{orgId:p.orgId}:{})});
  if(opts.dryRun) return {ok:true,dryRun:true,link};
  const sent=await sendSms(db,{to:phone,body:smsBody({subName:a.subName||'there',projectName:p.name||'your project',link,reminder:opts.reminder}),
    projectId,contactId:a.subContactId||null,skipBrandPrefix:true} as any);
  await reqRef.update({status:sent.ok?'sent':'failed',error:(sent as any).error||null,sentAt:FieldValue.serverTimestamp()});
  await pRef.collection('tradeProgressAssignments').doc(assignmentId).update({lastRequestedAt:FieldValue.serverTimestamp(),
    status:a.status==='pending_review'?'pending_review':'awaiting_report',...(opts.reminder?{reminderCount:(a.reminderCount||0)+1}:{})});
  return {ok:sent.ok,skipped:(sent as any).skipped,error:(sent as any).error};
}

export function registerTradeProgressStaff(app:Express,db:admin.firestore.Firestore){
  const staff=requireRole('admin','gc','projectManager'), gc=requireRole('admin','gc');
  app.get('/api/projects/:projectId/trade-progress/settings',staff,requireProjectAccess,async(req:any,res:any)=>{
    const s=await proj(db,req.params.projectId).collection('tradeProgressSettings').doc('config').get();
    res.json({...DEFAULT_SETTINGS,...(s.data()||{})});
  });
  app.put('/api/projects/:projectId/trade-progress/settings',gc,requireProjectAccess,async(req:any,res:any)=>{
    const b=req.body||{}; const settings:Settings={enabled:b.enabled===true,
      frequency:['weekly','biweekly','daily'].includes(b.frequency)?b.frequency:'weekly',
      dayOfWeek:Number.isInteger(b.dayOfWeek)&&b.dayOfWeek>=0&&b.dayOfWeek<=6?b.dayOfWeek:1,
      time:/^\d{2}:\d{2}$/.test(b.time)?b.time:'09:00',timezone:String(b.timezone||'America/Denver').slice(0,64),
      reminderAfterDays:Math.min(14,Math.max(1,Number(b.reminderAfterDays)||2)),
      maxReminders:Math.min(5,Math.max(0,Number(b.maxReminders??2)))};
    await proj(db,req.params.projectId).collection('tradeProgressSettings').doc('config')
      .set({...settings,updatedBy:req.user.uid,updatedAt:FieldValue.serverTimestamp()},{merge:true});
    res.json(settings);
  });
  app.post('/api/projects/:projectId/trade-progress/assignments',gc,requireProjectAccess,async(req:any,res:any)=>{
    const b=req.body||{};
    if(!b.tradeKey||!b.subName) return res.status(400).json({error:'tradeKey and subName required'});
    const p=(await proj(db,req.params.projectId).get()).data()||{};
    const ref=proj(db,req.params.projectId).collection('tradeProgressAssignments').doc();
    await ref.set({projectId:req.params.projectId,tradeKey:String(b.tradeKey).slice(0,120),
      tradeLabel:String(b.tradeLabel||b.tradeKey).slice(0,160),scope:String(b.scope||'').slice(0,2000),
      subName:String(b.subName).slice(0,160),subContactId:b.subContactId||null,subUid:b.subUid||null,
      phone:b.phone||null,weight:typeof b.weight==='number'&&b.weight>0?b.weight:1,active:b.active!==false,
      approvedPct:null,reportedPct:null,status:'awaiting_report',reminderCount:0,
      ...(p.orgId?{orgId:p.orgId}:{}),createdBy:req.user.uid,createdAt:FieldValue.serverTimestamp()});
    res.json({id:ref.id});
  });
  app.post('/api/projects/:projectId/trade-progress/request',staff,requireProjectAccess,async(req:any,res:any)=>{
    // Manual request: PM only on own project (requireProjectAccess), GC/admin anywhere.
    const r=await issueRequest(db,req.params.projectId,String(req.body?.assignmentId||''),{manual:true,dryRun:req.body?.dryRun===true});
    res.status(r.ok?200:409).json(r);
  });
  app.get('/api/trade-progress/pending',staff,async(req:any,res:any)=>{
    const role=normalizeRole(req.userProfile?.role);
    const snap=await db.collectionGroup('tradeProgressSubmissions').where('status','==','pending_review').limit(200).get();
    let items=snap.docs.map(d=>({id:d.id,...d.data()})) as any[];
    if(role==='projectManager'){
      const mine=new Set<string>();
      for(const pid of [...new Set(items.map(i=>i.projectId))]){
        const p=(await proj(db,pid).get()).data()||{};
        if(p.assignedProjectManager===req.user.uid||(p.assignedUserIds||[]).includes(req.user.uid)) mine.add(pid);
      }
      items=items.filter(i=>mine.has(i.projectId));
    }
    res.json({items});
  });
  app.post('/api/projects/:projectId/trade-progress/submissions/:submissionId/review',staff,requireProjectAccess,async(req:any,res:any)=>{
    const {projectId,submissionId}=req.params, action=req.body?.action;
    if(!['approve','adjust','reject','request_info'].includes(action)) return res.status(400).json({error:'bad action'});
    const pRef=proj(db,projectId), sRef=pRef.collection('tradeProgressSubmissions').doc(submissionId);
    try{
      const out=await db.runTransaction(async(tx:any)=>{
        const [pSnap,sSnap]=await Promise.all([tx.get(pRef),tx.get(sRef)]);
        if(!pSnap.exists||!sSnap.exists) throw Object.assign(new Error('not found'),{status:404});
        const p=pSnap.data() as any,s=sSnap.data() as any;
        const aRef=pRef.collection('tradeProgressAssignments').doc(s.assignmentId);
        const aSnap=await tx.get(aRef); if(!aSnap.exists) throw Object.assign(new Error('assignment gone'),{status:404});
        const a=aSnap.data() as any;
        // Backend authz: assigned PM (current assignment, handles reassignment) or admin/gc override.
        if(!canReview({uid:req.user.uid,role:normalizeRole(req.userProfile?.role),project:p,assignment:a}))
          throw Object.assign(new Error('Only the assigned project manager or an admin can review this report'),{status:403});
        if(s.status!=='pending_review') throw Object.assign(new Error('Already reviewed'),{status:409});
        const outcome=reviewOutcome(action,s.reportedPct,req.body?.adjustedPct);
        if(!outcome) throw Object.assign(new Error('adjustedPct must be 0-100'),{status:400});
        const reviewerName=req.userProfile?.name||req.userProfile?.displayName||req.user.email||req.user.uid;
        tx.update(sRef,{status:outcome.status,approvedPct:outcome.approvedPct,reviewedById:req.user.uid,
          reviewedByName:reviewerName,reviewedAt:FieldValue.serverTimestamp(),reviewNotes:String(req.body?.notes||'').slice(0,2000)});
        tx.update(aRef,outcome.approvedPct===null
          ?{status:outcome.status}
          :{approvedPct:outcome.approvedPct,status:outcome.approvedPct>=100?'completed':'approved',
            lastApprovedAt:FieldValue.serverTimestamp(),approvedById:req.user.uid,approvedByName:reviewerName,reminderCount:0});
        tx.set(pRef.collection('tradeProgressHistory').doc(),{type:'reviewed',action,submissionId,assignmentId:s.assignmentId,
          reportedPct:s.reportedPct,approvedPct:outcome.approvedPct,byId:req.user.uid,byName:reviewerName,
          notes:String(req.body?.notes||'').slice(0,2000),at:FieldValue.serverTimestamp()});
        return outcome;
      });
      res.json({ok:true,...out});
    }catch(e:any){ res.status(e.status||500).json({error:e.message}); }
  });
}

/** Hourly sweep: due projects + reminders. No-op unless admin enabled. */
export async function tradeProgressSweep(db:admin.firestore.Firestore,now=new Date()){
  const projects=await db.collection('projects').get(); let sent=0;
  for(const p of projects.docs){
    const sSnap=await p.ref.collection('tradeProgressSettings').doc('config').get();
    if(!sSnap.exists) continue;
    const settings={...DEFAULT_SETTINGS,...sSnap.data()} as Settings;
    if(!settings.enabled) continue;
    const assigns=await p.ref.collection('tradeProgressAssignments').where('active','==',true).get();
    for(const a of assigns.docs){
      const ad=a.data();
      if(isDue(settings,now)){ const r=await issueRequest(db,p.id,a.id,{}); if(r.ok) sent++; continue; }
      const last=ad.lastRequestedAt?.toMillis?.()||0;
      if(ad.status==='awaiting_report'&&last&&now.getTime()-last>(settings.reminderAfterDays||2)*864e5
        &&(ad.reminderCount||0)<(settings.maxReminders??2)){
        const r=await issueRequest(db,p.id,a.id,{reminder:true}); if(r.ok) sent++;
      }
    }
  }
  return sent;
}
