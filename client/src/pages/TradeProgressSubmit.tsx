import { useEffect, useState } from 'react';
import { useRoute } from 'wouter';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';

export default function TradeProgressSubmit(){
  const [,params]=useRoute('/progress/:token');
  const [ctx,setCtx]=useState<any>(null); const [err,setErr]=useState('');
  const [pct,setPct]=useState(0); const [notes,setNotes]=useState(''); const [delays,setDelays]=useState('');
  const [photos,setPhotos]=useState<any[]>([]); const [done,setDone]=useState(false); const [busy,setBusy]=useState(false);
  useEffect(()=>{fetch(`/api/trade-progress/by-token/${params?.token}`).then(async r=>{
    const j=await r.json(); if(!r.ok) throw new Error(j.error||'Link invalid'); return j;})
    .then(c=>{setCtx(c);setPct(c.approvedPct??0);}).catch(e=>setErr(e.message));},[params?.token]);
  const onFiles=(files:FileList|null)=>{ if(!files) return;
    [...files].slice(0,6).forEach(f=>{ const rd=new FileReader();
      rd.onload=()=>setPhotos(p=>[...p,{dataUrl:rd.result,name:f.name}].slice(0,6)); rd.readAsDataURL(f); }); };
  const submit=async()=>{ setBusy(true);
    const r=await fetch(`/api/trade-progress/by-token/${params?.token}`,{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({reportedPct:pct,notes,delays,photos})});
    const j=await r.json().catch(()=>({})); setBusy(false);
    if(r.ok) setDone(true); else setErr(j.error||'Could not submit'); };
  return <div className="min-h-screen bg-[#F4F6F5] p-4">
    <div className="max-w-md mx-auto space-y-4">
      <div className="rounded-xl px-5 py-4 text-white" style={{background:'#173F47'}}>
        <p className="font-bold">Skyeline Homes</p><p className="text-xs opacity-80">Progress update</p></div>
      <div className="bg-white rounded-xl shadow-sm p-5 space-y-4">
        {err&&<p className="text-sm text-red-600">{err}</p>}
        {done?<><h1 className="text-lg font-bold">Thank you — submitted.</h1>
          <p className="text-sm text-gray-600">Your project manager will review your update.</p></>
        :!ctx?<p className="text-sm text-gray-500">Loading…</p>
        :<><div><h1 className="text-lg font-bold">{ctx.projectName}</h1>
          <p className="text-sm">{ctx.tradeLabel}</p>
          {ctx.scope&&<p className="text-xs text-gray-500 mt-1">{ctx.scope}</p>}
          <p className="text-xs text-gray-500 mt-2">Previously approved: {ctx.approvedPct===null?'not entered':`${ctx.approvedPct}%`}</p></div>
          <div><Label>Current completion: {pct}%</Label>
            <input type="range" min={0} max={100} value={pct} onChange={e=>setPct(Number(e.target.value))} className="w-full"/>
            <Input type="number" min={0} max={100} value={pct} onChange={e=>setPct(Math.min(100,Math.max(0,Number(e.target.value))))}/></div>
          <div><Label>Progress notes (optional)</Label><Textarea value={notes} onChange={e=>setNotes(e.target.value)}/></div>
          <div><Label>Remaining work or delays (optional)</Label><Textarea value={delays} onChange={e=>setDelays(e.target.value)}/></div>
          <div><Label>Photos (optional, up to 6)</Label>
            <Input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={e=>onFiles(e.target.files)}/>
            {photos.length>0&&<p className="text-xs text-gray-500">{photos.length} photo(s) ready</p>}</div>
          <Button className="w-full" disabled={busy} onClick={submit} style={{background:'#173F47'}}>
            {busy?'Submitting…':'Submit progress update'}</Button></>}
      </div>
    </div></div>;
}
