import React,{useState} from 'react';import {useLocation} from 'wouter';
import {Button} from '@/components/ui/button';import {Card,CardContent} from '@/components/ui/card';import {useAuth} from '@/auth/AuthContext';
// Button: "Guide me through this page" (ChatGPT winner; "Train me" felt mandatory).
const PAGE_GUIDES:Record<string,{t:string;d:string}[]>={
 '/dashboard':[{t:'Dashboard',d:'Action Center first: what needs you today. Then schedule, money, selections.'},{t:'Rule',d:'Unknowns show unknown, never zero. Click to source before deciding.'}],
 '/projects':[{t:'Projects',d:'Open a job: baseline, selections, bids, schedule, financials.'},{t:'New project',d:'Client, address, fee %, baseline by trade. Baseline internal, never billable.'}],
 '/contacts':[{t:'Contacts',d:'Subs by trade. Blacklist blocks bid sends.'},{t:'Paperwork',d:'Insurance/W-9 only after award.'}],
 '/hiring':[{t:'Hiring / HR',d:'Applied → phone → field test → panel → references → offer → hired.'},{t:'Scorecard',d:'1–5, hire 3.5+, no 1s honesty/safety.'},{t:'Training + KPI',d:'12 modules, video + field task. Monthly KPI green/yellow/red.'}],
 '/financials':[{t:'Money',d:'AP, bills, client invoice builder. Client pays first, then sub.'},{t:'Builder',d:'Approved + waiver + PO verified. Submit closes/snapshots.'}],
 '/schedule':[{t:'Schedule',d:'Cross-job schedule + sub load. Weekly lookahead.'}],
 '/sales':[{t:'Sales & CRM',d:'Leads → estimate → contract.'}],
 '/settings':[{t:'Settings',d:'Company, logo, fee, warranty 1yr from C of O.'}]};
const FIRST_RUN=[{t:'Set up company',d:'Settings first.',href:'/settings'},{t:'Team + subs',d:'Contacts, trades, blacklist.',href:'/contacts'},{t:'First project',d:'Baseline, schedule, selections.',href:'/projects'},{t:'Selections → bids',d:'Packages, level side by side.',href:'/projects'},{t:'Money loop',d:'PO → invoice+waiver → builder.',href:'/financials'},{t:'Optional AI marketing',d:'Planned: your AI of choice, drafts only, nothing auto-posts.',href:'/sales'}];
export default function OnboardingTour(){
 const{hasRole}=useAuth();const[loc]=useLocation();
 const[open,setOpen]=useState(()=>localStorage.getItem('skyeline-tour-done')!=='1');const[mode,setMode]=useState<'first'|'page'>('first');const[i,setI]=useState(0);
 if(!hasRole(['Admin','GC','ProjectManager']))return null;
 const steps:any[]=mode==='page'?(PAGE_GUIDES[loc]||[{t:'This page',d:'Status first, then actions. Unknown = unknown.'}]):FIRST_RUN;
 if(!open)return <Button className="fixed top-16 right-3 z-40" variant="outline" onClick={()=>{setMode('page');setI(0);setOpen(true);}}>Guide me through this page</Button>;
 const s=steps[Math.min(i,steps.length-1)];
 return <Card className="fixed bottom-20 right-3 z-40 w-[min(92vw,360px)] shadow-xl border-2 border-primary"><CardContent className="p-4 space-y-2">
 <div className="text-xs text-muted-foreground">{mode==='page'?'Guide me through this page':'First-time tour'} · {Math.min(i+1,steps.length)}/{steps.length} →</div><b>{s.t}</b><p className="text-sm">{s.d}</p>
 <div className="flex gap-2 flex-wrap">{s.href&&<a href={s.href}><Button size="sm">Go there →</Button></a>}
 {i>0&&<Button size="sm" variant="outline" onClick={()=>setI(i-1)}>← Back</Button>}
 {i<steps.length-1?<Button size="sm" variant="outline" onClick={()=>setI(i+1)}>Next →</Button>:<Button size="sm" onClick={()=>{localStorage.setItem('skyeline-tour-done','1');setOpen(false);}}>Finish</Button>}
 <Button size="sm" variant="ghost" onClick={()=>setOpen(false)}>Close</Button></div></CardContent></Card>;
}
