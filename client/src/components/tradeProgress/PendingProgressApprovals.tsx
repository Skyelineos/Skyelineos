import { useEffect, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { useToast } from '@/hooks/use-toast';
import { ClipboardCheck } from 'lucide-react';

export function PendingProgressApprovals({projectId}:{projectId?:string}={}){
  const [items,setItems]=useState<any[]>([]); const [adj,setAdj]=useState<Record<string,string>>({});
  const [notes,setNotes]=useState<Record<string,string>>({}); const {toast}=useToast();
  useEffect(()=>{
    if(projectId) return onSnapshot(query(collection(db,'projects',projectId,'tradeProgressSubmissions'),where('status','==','pending_review')),
      s=>setItems(s.docs.map(d=>({id:d.id,...d.data()}))),()=>setItems([]));
    // Dashboard: server-scoped queue (PM sees only assigned projects).
    const load=()=>authFetch('/api/trade-progress/pending').then(r=>r.json()).then(j=>setItems(j.items||[])).catch(()=>{});
    load(); const t=setInterval(load,60000); return ()=>clearInterval(t);
  },[projectId]);
  const review=async(it:any,action:string)=>{
    const r=await authFetch(`/api/projects/${it.projectId}/trade-progress/submissions/${it.id}/review`,
      {method:'POST',headers:{'Content-Type':'application/json'},
       body:JSON.stringify({action,adjustedPct:adj[it.id]?Number(adj[it.id]):undefined,notes:notes[it.id]||''})});
    const j=await r.json().catch(()=>({}));
    toast(r.ok?{title:'Review saved'}:{title:'Not saved',description:j.error||'',variant:'destructive'});
    if(r.ok) setItems(prev=>prev.filter(x=>x.id!==it.id));
  };
  if(!items.length) return null;
  return <Card className="border-0 shadow-sm"><CardContent className="p-4 space-y-3">
    <h3 className="text-sm font-semibold flex items-center gap-2"><ClipboardCheck className="w-4 h-4"/>
      Pending Progress Approvals <Badge>{items.length}</Badge></h3>
    {items.map(it=><div key={it.id} className="border rounded-lg p-3 space-y-2 text-sm">
      <p><b>{it.tradeLabel||it.tradeKey}</b> — {it.subName} reported <b>{it.reportedPct}%</b>
        <span className="text-gray-500"> (previously approved {it.previousApprovedPct??'—'}%)</span></p>
      {it.notes&&<p className="text-xs">Notes: {it.notes}</p>}
      {it.delays&&<p className="text-xs text-amber-700">Remaining/delays: {it.delays}</p>}
      {it.photoPaths?.length>0&&<p className="text-xs text-gray-500">{it.photoPaths.length} photo(s) attached</p>}
      <div className="flex flex-wrap gap-2 items-center">
        <Button size="sm" onClick={()=>review(it,'approve')}>Approve {it.reportedPct}%</Button>
        <Input className="w-24" type="number" min={0} max={100} placeholder="Adjust %"
          value={adj[it.id]||''} onChange={e=>setAdj({...adj,[it.id]:e.target.value})}/>
        <Button size="sm" variant="outline" onClick={()=>review(it,'adjust')}>Approve adjusted</Button>
        <Button size="sm" variant="outline" onClick={()=>review(it,'request_info')}>Request info/photos</Button>
        <Button size="sm" variant="destructive" onClick={()=>review(it,'reject')}>Reject</Button>
        <Input className="flex-1 min-w-[160px]" placeholder="Internal review notes"
          value={notes[it.id]||''} onChange={e=>setNotes({...notes,[it.id]:e.target.value})}/>
      </div>
    </div>)}
  </CardContent></Card>;
}
