import { useEffect, useMemo, useState } from 'react';
import { doc, collection, onSnapshot, query, orderBy } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/hooks/use-toast';
import { PendingProgressApprovals } from './PendingProgressApprovals';
import { tradeProgress } from '@/lib/draws/aggregate';
import { buildChartRows, feeTotals, fmtExact, type Assignment } from '@/lib/tradeProgress/calc';

const TEAL='#173F47', TEAL2='#245B66', RED='#C0392B', GREEN='#2E7D5B', GOLD='#C9A96E';
const statusLabel:any={awaiting_report:'Awaiting report',pending_review:'Pending review',approved:'Approved',adjustment_requested:'Adjustment requested',completed:'Completed',rejected:'Rejected'};
const fmtDate=(v:any)=>{ if(!v) return '—'; const d=v?.toDate?v.toDate():new Date(v); return isNaN(d)?'—':d.toLocaleDateString(); };

export function TradeProgressPanel({projectId}:{projectId:string}){
  const [project,setProject]=useState<any>(null); const [draws,setDraws]=useState<any[]>([]);
  const [assigns,setAssigns]=useState<Assignment[]>([]); const [feeDrawnCents,setFeeDrawnCents]=useState(0);
  const [settings,setSettings]=useState<any>(null); const [slots,setSlots]=useState<any[]>([]); const [invLines,setInvLines]=useState<any[]>([]); const [form,setForm]=useState({tradeKey:'',subName:'',phone:'',scope:''});
  const {toast}=useToast();
  useEffect(()=>onSnapshot(doc(db,'projects',projectId),s=>setProject(s.data()||{})),[projectId]);
  useEffect(()=>onSnapshot(query(collection(db,'projects',projectId,'draws'),orderBy('createdAt','desc')),
    s=>setDraws(s.docs.map(d=>({id:d.id,...d.data()}))),()=>{}),[projectId]);
  useEffect(()=>onSnapshot(collection(db,'projects',projectId,'tradeProgressAssignments'),
    s=>setAssigns(s.docs.map(d=>({id:d.id,...d.data()} as Assignment))),()=>{}),[projectId]);
  useEffect(()=>onSnapshot(collection(db,'projects',projectId,'clientInvoices'),s=>{
    let cents=0; s.docs.forEach(d=>{const v:any=d.data();
      if(['submitted','approved','paid'].includes(v.status)) cents+=v.snapshot?.feeCents||v.feeCents||0;});
    setFeeDrawnCents(cents);
    const lines:any[]=[]; s.docs.forEach(d=>{const v:any=d.data();
      if(['submitted','approved','paid'].includes(v.status)) (v.snapshot?.lines||[]).forEach((l:any)=>lines.push(l));});
    setInvLines(lines);},()=>{}),[projectId]);
  useEffect(()=>onSnapshot(collection(db,'projects',projectId,'tradeBudgets'),
    s=>setSlots(s.docs.map(d=>({id:d.id,...d.data()}))),()=>{}),[projectId]);
  useEffect(()=>{authFetch(`/api/projects/${projectId}/trade-progress/settings`).then(r=>r.json()).then(setSettings).catch(()=>{});},[projectId]);

  const rows=useMemo(()=>{
    const base=tradeProgress(project?.budget,draws).map(p=>({trade:p.trade,tradeLabel:p.tradeLabel,
      budget:p.budgetAmount,drawn:p.drawsTotal,pendingDrawn:p.drawsPending}));
    const byKey=new Map(base.map(b=>[b.trade.toLowerCase(),b]));
    // Internal budget slots (60-line Gardanier shape) join the chart;
    // client-invoice lines are drawn source when milestone draws absent.
    for(const sl of slots){
      const key=String(sl.trade||'').toLowerCase(); if(!key) continue;
      const budget=((sl.awardedCents??sl.baselineCents)||0)/100;
      const invDrawn=invLines.filter(l=>String(l.trade||'').toLowerCase()===key)
        .reduce((sum,l)=>sum+((l.amountCents||0)/100),0);
      const ex=byKey.get(key);
      if(ex){ ex.budget=Math.max(ex.budget,budget); ex.drawn=Math.max(ex.drawn,invDrawn); }
      else { const row={trade:sl.trade,tradeLabel:sl.trade,budget,drawn:invDrawn,pendingDrawn:0};
        base.push(row); byKey.set(key,row); }
    }
    return buildChartRows(base,assigns);
  },[project,draws,assigns,slots,invLines]);
  const tradeBudget=rows.reduce((s,r)=>s+r.budget,0), tradeDrawn=rows.reduce((s,r)=>s+r.drawn,0);
  const fee=feeTotals({tradeBudget,tradeDrawn,feePct:project?.contractorFeePct??project?.projectMetadata?.contractorFeePercent??null,
    feeFixedCents:project?.contractorFeeCents??null,feeDrawnCents,adminCents:project?.adminFeeCents||0,discountCents:project?.discountCents||0});
  const overruns=rows.filter(r=>r.overrun>0), maxCost=Math.max(1,...rows.map(r=>Math.max(r.budget,r.drawn)));
  const entered=rows.filter(r=>r.approvedPct!==null).length;

  const saveSettings=async(patch:any)=>{ const next={...settings,...patch}; setSettings(next);
    const r=await authFetch(`/api/projects/${projectId}/trade-progress/settings`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(next)});
    if(!r.ok) toast({title:'Could not save automation settings',variant:'destructive'}); };
  const addAssignment=async()=>{ if(!form.tradeKey||!form.subName) return;
    const r=await authFetch(`/api/projects/${projectId}/trade-progress/assignments`,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...form,tradeLabel:form.tradeKey})});
    if(r.ok){setForm({tradeKey:'',subName:'',phone:'',scope:''});toast({title:'Subcontractor assigned'});}
    else toast({title:'Could not assign',variant:'destructive'}); };
  const requestNow=async(id:string)=>{ const r=await authFetch(`/api/projects/${projectId}/trade-progress/request`,
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({assignmentId:id})});
    const j=await r.json().catch(()=>({}));
    toast(r.ok?{title:'Progress request texted'}:{title:'Not sent',description:j.skipped||j.error||'',variant:'destructive'}); };

  return <div className="space-y-4">
    <PendingProgressApprovals projectId={projectId}/>
    <div className="rounded-xl px-5 py-4 text-white flex justify-between" style={{background:TEAL}}>
      <div><p className="font-bold">Budget, drawn &amp; completion</p>
      <p className="text-xs opacity-80">All {rows.length} trades in one chart • Financial and physical progress tracked independently</p></div>
      <p className="text-xs font-semibold uppercase">{project?.name||''}</p>
    </div>
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
      <Stat label="Trade budget" value={fmtExact(tradeBudget)} sub={`${rows.length} trade lines`}/>
      <Stat label="Drawn trade cost" value={fmtExact(tradeDrawn)} sub={tradeBudget?`${(tradeDrawn/tradeBudget*100).toFixed(1)}% of budget`:''}/>
      <Stat label="Trade overruns" value={fmtExact(overruns.reduce((s,r)=>s+r.overrun,0))} sub={`${overruns.length} trades over budget`} red/>
      <Stat label="Work completed entered" value={`${entered} / ${rows.length}`} sub="PM-approved completion"/>
    </div>

    <Card className="border-0 shadow-sm"><CardContent className="p-0 overflow-x-auto">
      <div className="px-4 py-3 border-b flex flex-wrap gap-3 items-center text-[11px] text-gray-500">
        <span className="text-sm font-semibold text-gray-900 mr-2">Trade cost &amp; completion</span>
        <Legend c="#D8DEDD" l="Estimate"/><Legend c={TEAL2} l="Drawn"/><Legend c={RED} l="Over budget"/>
        <Legend c={GREEN} l="Approved completion"/><span>Striped = not entered</span>
      </div>
      <div className="min-w-[980px]">
      <div className="grid grid-cols-12 gap-2 px-4 py-2 text-[10px] uppercase tracking-wider text-gray-500 bg-gray-50">
        <div className="col-span-3">Trade / subcontractor</div><div className="col-span-3">Cost &amp; completion</div>
        <div className="col-span-1 text-right">Budget</div><div className="col-span-1 text-right">Drawn</div>
        <div className="col-span-1 text-right">Remaining</div><div className="col-span-1 text-right">% drawn</div>
        <div className="col-span-2">Reported / approved • status</div>
      </div>
      {rows.map(r=><div key={r.trade} className="grid grid-cols-12 gap-2 px-4 py-3 border-t items-center hover:bg-gray-50">
        <div className="col-span-3 min-w-0"><p className="text-sm font-semibold truncate">{r.tradeLabel}</p>
          <p className="text-xs text-gray-500 truncate">{r.subs.length?r.subs.join(', '):'No subcontractor assigned'}</p>
          {r.potentialSavings!==null&&<p className="text-xs font-medium" style={{color:GREEN}}>
            Potential savings {fmtExact(r.potentialSavings)}{r.savingsFinal?'':' (not final — outstanding costs remain)'}</p>}</div>
        <div className="col-span-3 space-y-1.5">
          <div className="h-2.5 rounded bg-[#E3E8E7] relative overflow-hidden">
            <div className="absolute h-full rounded" style={{width:`${Math.min(100,r.budget/maxCost*100)}%`,background:'#CBD5D3'}}/>
            <div className="absolute h-full rounded" style={{width:`${Math.min(100,Math.min(r.drawn,r.budget)/maxCost*100)}%`,background:TEAL2}}/>
            {r.overrun>0&&<div className="absolute h-full" style={{left:`${r.budget/maxCost*100}%`,width:`${Math.min(100-r.budget/maxCost*100,r.overrun/maxCost*100)}%`,background:RED}}/>}
          </div>
          <div className="h-2 rounded overflow-hidden" style={r.approvedPct===null
            ?{background:'repeating-linear-gradient(45deg,#E5E7EB 0 6px,#F3F4F6 6px 12px)'}:{background:'#E3E8E7'}}>
            {r.approvedPct!==null&&<div className="h-full" style={{width:`${r.approvedPct}%`,background:GREEN}}/>}
          </div>
          <p className="text-[10px] text-gray-500">Completion {r.approvedPct===null?'—% not entered':`${r.approvedPct}% approved`}</p>
        </div>
        <div className="col-span-1 text-right text-sm tabular-nums">{fmtExact(r.budget)}</div>
        <div className="col-span-1 text-right text-sm font-semibold tabular-nums">{fmtExact(r.drawn)}</div>
        <div className="col-span-1 text-right text-sm tabular-nums" style={{color:r.remaining<0?RED:undefined}}>{fmtExact(r.remaining)}</div>
        <div className="col-span-1 text-right">{r.pctDrawn===null?'—':
          <span className="text-xs px-1.5 py-0.5 rounded tabular-nums" style={r.pctDrawn>100?{background:'#FDECEA',color:RED,fontWeight:700}:{}}>{r.pctDrawn}%</span>}</div>
        <div className="col-span-2 text-xs space-y-0.5">
          <p>Reported {r.reportedPct===null?'—':`${r.reportedPct}%`} • Approved {r.approvedPct===null?'—':`${r.approvedPct}%`}</p>
          <Badge variant="outline" className="text-[10px]">{statusLabel[r.status]}</Badge>
          <p className="text-gray-500">Updated {fmtDate(r.lastUpdate)}{r.approver?` • Approved by ${r.approver} ${fmtDate(r.approvedAt)}`:''}</p>
        </div>
      </div>)}
      {/* Contractor fee — always final row, exactly once, no progress requests */}
      <div className="grid grid-cols-12 gap-2 px-4 py-3 border-t-2 items-center" style={{borderColor:GOLD,background:'#FBF7EE'}}>
        <div className="col-span-3"><p className="text-sm font-bold">Contractor Fee</p>
          <p className="text-xs text-gray-500">Separate from trade costs • completion N/A</p></div>
        <div className="col-span-3"><div className="h-2.5 rounded bg-[#E3E8E7] overflow-hidden">
          <div className="h-full" style={{width:`${Math.min(100,fee.feePctDrawn||0)}%`,background:GOLD}}/></div></div>
        <div className="col-span-1 text-right text-sm tabular-nums">{fmtExact(fee.feeBudget)}</div>
        <div className="col-span-1 text-right text-sm font-semibold tabular-nums">{fmtExact(fee.feeDrawn)}</div>
        <div className="col-span-1 text-right text-sm tabular-nums">{fmtExact(fee.feeRemaining)}</div>
        <div className="col-span-1 text-right text-xs tabular-nums">{fee.feePctDrawn===null?'—':`${fee.feePctDrawn}%`}</div>
        <div className="col-span-2 text-xs text-gray-500">Admin {fmtExact(fee.admin)} • Discount −{fmtExact(fee.discount)}</div>
      </div>
      </div>
      <div className="px-4 py-3 border-t grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
        <span>Total trade budget <b>{fmtExact(tradeBudget)}</b></span>
        <span>Total trade drawn <b>{fmtExact(tradeDrawn)}</b></span>
        <span>Total project budget <b>{fmtExact(fee.totalBudget)}</b></span>
        <span>Total draws <b>{fmtExact(fee.totalDrawn)}</b> • Remaining <b>{fmtExact(fee.totalRemaining)}</b></span>
      </div>
    </CardContent></Card>

    <Card><CardContent className="p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div><p className="text-sm font-semibold">Automated progress texts</p>
        <p className="text-xs text-gray-500">Weekly by default. Off until an admin turns it on. STOP opt-outs honored.</p></div>
        <Switch checked={!!settings?.enabled} onCheckedChange={v=>saveSettings({enabled:v})}/>
      </div>
      <div className="flex flex-wrap gap-2 items-center text-xs">
        <select className="border rounded px-2 py-1.5" value={settings?.frequency||'weekly'} onChange={e=>saveSettings({frequency:e.target.value})}>
          <option value="weekly">Weekly</option><option value="biweekly">Every 2 weeks</option><option value="daily">Daily</option></select>
        <select className="border rounded px-2 py-1.5" value={settings?.dayOfWeek??1} onChange={e=>saveSettings({dayOfWeek:Number(e.target.value)})}>
          {['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].map((d,i)=><option key={d} value={i}>{d}</option>)}</select>
        <Input type="time" className="w-32" value={settings?.time||'09:00'} onChange={e=>saveSettings({time:e.target.value})}/>
        <span>Reminder after</span>
        <Input type="number" min={1} max={14} className="w-20" value={settings?.reminderAfterDays??2}
          onChange={e=>saveSettings({reminderAfterDays:Number(e.target.value)})}/><span>days</span>
      </div>
      <div className="grid md:grid-cols-5 gap-2">
        <Input placeholder="Trade key (e.g. framing)" value={form.tradeKey} onChange={e=>setForm({...form,tradeKey:e.target.value})}/>
        <Input placeholder="Subcontractor name" value={form.subName} onChange={e=>setForm({...form,subName:e.target.value})}/>
        <Input placeholder="Mobile phone" value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})}/>
        <Input placeholder="Scope" value={form.scope} onChange={e=>setForm({...form,scope:e.target.value})}/>
        <Button onClick={addAssignment} style={{background:TEAL}}>Assign subcontractor</Button>
      </div>
      {assigns.filter(a=>a.active!==false).map(a=><div key={a.id} className="flex justify-between text-xs border-t pt-2">
        <span>{a.tradeLabel||a.tradeKey} — {a.subName} • {statusLabel[a.status||'awaiting_report']}</span>
        <Button size="sm" variant="outline" onClick={()=>requestNow(a.id)}>Request update now</Button></div>)}
    </CardContent></Card>
  </div>;
}
function Stat({label,value,sub,red}:any){return <div className="bg-white border rounded-xl p-3">
  <p className="text-[10px] uppercase tracking-wider text-gray-500">{label}</p>
  <p className="text-xl font-bold tabular-nums" style={{color:red?RED:TEAL}}>{value}</p>
  <p className="text-xs text-gray-500">{sub}</p></div>;}
function Legend({c,l}:any){return <span className="flex items-center gap-1"><span className="w-3 h-2 rounded" style={{background:c}}/>{l}</span>;}
