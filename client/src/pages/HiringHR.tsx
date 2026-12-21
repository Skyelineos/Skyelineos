import React,{useEffect,useMemo,useState} from 'react';
import {filterRowsForActiveOrg,orgStamp} from '@/lib/settingsDoc';
import {AppLayout} from '@/components/layout/AppLayout';
import {Button} from '@/components/ui/button';import {Input} from '@/components/ui/input';
import {Badge} from '@/components/ui/badge';import {Card,CardContent} from '@/components/ui/card';
import {collection,onSnapshot,addDoc,updateDoc,doc,serverTimestamp} from 'firebase/firestore';
import {db} from '@/lib/firebase';
import {APPLICANT_STAGES,SCORECARD_FIELDS,ONBOARDING_ITEMS,TRAINING_MODULES,scorecardVerdict,nextStage,onboardingProgress,kpiFlag} from '@/lib/hr/hr';
type Row={id:string;[k:string]:any};
const useCol=(name:string)=>{const[rows,setRows]=useState<Row[]>([]);useEffect(()=>onSnapshot(collection(db,name),s=>setRows(filterRowsForActiveOrg(s.docs.map(d=>({id:d.id,...d.data()})))),()=>setRows([])),[name]);return rows;};
const stamp=()=>({createdAt:serverTimestamp(),updatedAt:serverTimestamp(),...orgStamp()});
export default function HiringHR(){
 const openings=useCol('hrOpenings'),applicants=useCol('hrApplicants'),onboard=useCol('hrOnboarding'),training=useCol('hrTraining'),kpis=useCol('hrKpiAudits');
 const[tab,setTab]=useState('pipeline');const[title,setTitle]=useState('Assistant / Junior Superintendent — McCall, Idaho');const[pay,setPay]=useState('60000');const[name,setName]=useState('');const[sel,setSel]=useState('');const[scores,setScores]=useState<any>({});const[video,setVideo]=useState<Record<string,string>>({});const[kpi,setKpi]=useState<any>({name:'',month:'',gate:'',punch:'',log:'',safety:'0'});
 const applicant=applicants.find(a=>a.id===sel);const verdict=useMemo(()=>scorecardVerdict(scores),[scores]);
 const addOpening=()=>title&&addDoc(collection(db,'hrOpenings'),{title,payAnnual:Number(pay)||null,status:'open',location:'McCall, Idaho',...stamp()});
 const addApplicant=()=>name&&addDoc(collection(db,'hrApplicants'),{name,stage:'applied',openingId:openings[0]?.id||null,...stamp()}).then(()=>setName(''));
 const move=(a:Row)=>{const n=nextStage(a.stage);if(n)updateDoc(doc(db,'hrApplicants',a.id),{stage:n,updatedAt:serverTimestamp()});};
 const saveScore=()=>applicant&&updateDoc(doc(db,'hrApplicants',applicant.id),{scorecard:scores,scoreAverage:verdict.average,scoreVerdict:verdict.reason,updatedAt:serverTimestamp()});
 const toggleOnboard=(r:Row,item:string)=>updateDoc(doc(db,'hrOnboarding',r.id),{done:{...(r.done||{}),[item]:!r.done?.[item]},updatedAt:serverTimestamp()});
 const startOnboard=()=>applicant&&addDoc(collection(db,'hrOnboarding'),{applicantId:applicant.id,name:applicant.name,done:{},...stamp()});
 const completeTraining=(m:any)=>addDoc(collection(db,'hrTraining'),{moduleId:m.id,title:m.title,person:applicant?.name||'Unassigned',videoUrl:video[m.id]||'',status:'complete',...stamp()});
 const saveKpi=()=>kpi.name&&addDoc(collection(db,'hrKpiAudits'),{name:kpi.name,month:kpi.month,gateFirstPassPct:Number(kpi.gate)||null,punchItems:Number(kpi.punch)||0,logOnTimePct:Number(kpi.log)||null,safetyIncidents:Number(kpi.safety)||0,flag:kpiFlag({gateFirstPassPct:kpi.gate===''?undefined:Number(kpi.gate),punchItems:Number(kpi.punch)||0,logOnTimePct:kpi.log===''?undefined:Number(kpi.log),safetyIncidents:Number(kpi.safety)||0}),...stamp()});
 return <AppLayout><div className="p-3 sm:p-6 space-y-4 max-w-6xl mx-auto">
 <div><h1 className="text-2xl font-bold">Hiring / HR</h1><p className="text-sm text-muted-foreground">Staff only. Openings, applicants, scorecards, onboarding, training, super KPIs. No payroll/tax here.</p></div>
 <div className="flex gap-2 flex-wrap">{['pipeline','scorecard','onboarding','training','kpi'].map(t=><Button key={t} variant={tab===t?'default':'outline'} onClick={()=>setTab(t)}>{t}</Button>)}</div>
 {tab==='pipeline'&&<><Card><CardContent className="p-4 space-y-2"><b>New opening</b><div className="flex gap-2 flex-wrap"><Input className="flex-1 min-w-48" value={title} onChange={e=>setTitle(e.target.value)}/><Input className="w-28" value={pay} onChange={e=>setPay(e.target.value)} aria-label="Annual pay"/><Button onClick={addOpening}>Add opening</Button></div>
 {openings.map(o=><div key={o.id} className="flex justify-between border-t pt-2"><span>{o.title}</span><Badge>{o.status} ${o.payAnnual?.toLocaleString()}</Badge></div>)}</CardContent></Card>
 <Card><CardContent className="p-4 space-y-2"><b>Applicants</b><div className="flex gap-2"><Input value={name} onChange={e=>setName(e.target.value)} placeholder="Applicant name"/><Button onClick={addApplicant}>Add</Button></div>
 {APPLICANT_STAGES.map(s=><div key={s}><div className="text-xs uppercase text-muted-foreground mt-3">{s.replace('_',' ')}</div>{applicants.filter(a=>a.stage===s).map(a=><div key={a.id} className="flex gap-2 items-center border-t py-2 flex-wrap"><button className="font-medium" onClick={()=>{setSel(a.id);setScores(a.scorecard||{});}}>{a.name}</button>{a.scoreAverage&&<Badge>{a.scoreAverage.toFixed(2)}</Badge>}<Button size="sm" variant="outline" onClick={()=>move(a)}>Advance</Button><Button size="sm" variant="ghost" onClick={()=>updateDoc(doc(db,'hrApplicants',a.id),{stage:'rejected'})}>Reject</Button></div>)}</div>)}
 </CardContent></Card></>}
 {tab==='scorecard'&&<Card><CardContent className="p-4 space-y-3"><b>Interview scorecard</b><select className="border rounded p-2 w-full" value={sel} onChange={e=>{setSel(e.target.value);setScores(applicants.find(a=>a.id===e.target.value)?.scorecard||{});}}><option value="">Pick applicant</option>{applicants.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select>
 <div className="grid sm:grid-cols-3 gap-2">{SCORECARD_FIELDS.map(f=><label key={f} className="text-sm">{f}<Input type="number" min={1} max={5} value={scores[f]||''} onChange={e=>setScores({...scores,[f]:Number(e.target.value)})}/></label>)}</div>
 <p>{verdict.average?`Average ${verdict.average.toFixed(2)} — `:''}{verdict.reason}</p><Button disabled={!applicant||!verdict.complete} onClick={saveScore}>Save scorecard</Button></CardContent></Card>}
 {tab==='onboarding'&&<Card><CardContent className="p-4 space-y-3"><b>Onboarding checklist</b><div className="flex gap-2"><select className="border rounded p-2 flex-1" value={sel} onChange={e=>setSel(e.target.value)}><option value="">Pick applicant</option>{applicants.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select><Button disabled={!applicant} onClick={startOnboard}>Start</Button></div>
 {onboard.map(r=><div key={r.id} className="border-t pt-2"><b>{r.name}</b> <Badge>{onboardingProgress(r.done||{}).pct}%</Badge>{ONBOARDING_ITEMS.map(i=><label key={i} className="flex gap-2 text-sm py-1"><input type="checkbox" checked={!!r.done?.[i]} onChange={()=>toggleOnboard(r,i)}/>{i}</label>)}</div>)}</CardContent></Card>}
 {tab==='training'&&<Card><CardContent className="p-4 space-y-2"><b>Training modules / videos</b><p className="text-sm text-muted-foreground">Record 5–10 min each, paste video link, mark complete with field task.</p>
 {TRAINING_MODULES.map(m=><div key={m.id} className="flex gap-2 flex-wrap items-center border-t py-2"><span className="flex-1 min-w-48">{m.title} <Badge variant="outline">{m.phase}</Badge></span><Input className="w-56" placeholder="Video URL" value={video[m.id]||''} onChange={e=>setVideo({...video,[m.id]:e.target.value})}/><Button size="sm" onClick={()=>completeTraining(m)}>Complete</Button></div>)}
 {training.slice(0,20).map(t=><div key={t.id} className="text-sm">✓ {t.person}: {t.title} {/^https?:\/\//.test(t.videoUrl||'')&&<a className="underline" rel="noopener noreferrer" target="_blank" href={t.videoUrl}>video</a>}</div>)}</CardContent></Card>}
 {tab==='kpi'&&<Card><CardContent className="p-4 space-y-2"><b>Super KPI / audit</b><div className="grid sm:grid-cols-3 gap-2">{(['name','month','gate','punch','log','safety'] as const).map(k=><label key={k} className="text-sm">{k}<Input value={kpi[k]} onChange={e=>setKpi({...kpi,[k]:e.target.value})}/></label>)}</div><Button onClick={saveKpi}>Save audit</Button>
 {kpis.map(k=><div key={k.id} className="border-t py-2 flex justify-between"><span>{k.name} {k.month}</span><Badge>{k.flag}</Badge></div>)}</CardContent></Card>}
 </div></AppLayout>;
}
