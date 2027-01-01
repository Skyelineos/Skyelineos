// Consolidated trade progress + financial chart math. Pure, tested.
// Money in dollars (existing draws/budget shape); fee/admin/discount
// inputs may arrive in cents from project financial records.
export type ProgressStatus = 'awaiting_report'|'pending_review'|'approved'|'adjustment_requested'|'completed'|'rejected';
export interface Assignment {
  id: string; tradeKey: string; tradeLabel?: string; scope?: string;
  subName?: string; subContactId?: string; phone?: string; active?: boolean;
  weight?: number; approvedPct?: number|null; reportedPct?: number|null;
  status?: ProgressStatus; lastSubmittedAt?: any; lastApprovedAt?: any;
  approvedById?: string; approvedByName?: string; outstandingCents?: number;
}
export interface TradeRowInput { trade: string; tradeLabel: string; budget: number; drawn: number; pendingDrawn?: number; }
export interface ChartRow extends TradeRowInput {
  remaining: number; pctDrawn: number|null; overrun: number;
  subs: string[]; reportedPct: number|null; approvedPct: number|null;
  status: ProgressStatus; lastUpdate: any; approver: string|null; approvedAt: any;
  potentialSavings: number|null; savingsFinal: boolean;
}
const clampPct=(n:any)=>typeof n==='number'&&Number.isFinite(n)?Math.min(100,Math.max(0,n)):null;
export function weightedPct(list: Assignment[], field:'approvedPct'|'reportedPct'): number|null {
  let num=0, den=0;
  for(const a of list){ const p=clampPct(a[field]); if(p===null) continue; const w=typeof a.weight==='number'&&a.weight>0?a.weight:1; num+=p*w; den+=w; }
  return den? Math.round((num/den)*100)/100 : null;
}
export function buildChartRows(trades: TradeRowInput[], assignments: Assignment[]): ChartRow[] {
  const keys=new Map<string,TradeRowInput>();
  for(const t of trades) keys.set(t.trade,t);
  for(const a of assignments) if(!keys.has(a.tradeKey)) keys.set(a.tradeKey,{trade:a.tradeKey,tradeLabel:a.tradeLabel||a.tradeKey,budget:0,drawn:0});
  return [...keys.values()].map(t=>{
    const list=assignments.filter(a=>a.tradeKey===t.trade && a.active!==false);
    const approvedPct=weightedPct(list,'approvedPct');
    const reportedPct=weightedPct(list,'reportedPct');
    const remaining=t.budget-t.drawn;
    const outstanding=(t.pendingDrawn||0)+list.reduce((s,a)=>s+((a.outstandingCents||0)/100),0);
    const complete=approvedPct!==null&&approvedPct>=100;
    const status:ProgressStatus = complete?'completed'
      : list.some(a=>a.status==='pending_review')?'pending_review'
      : list.some(a=>a.status==='adjustment_requested')?'adjustment_requested'
      : list.length&&list.every(a=>a.status==='approved'||a.approvedPct!=null)?'approved':'awaiting_report';
    const last=[...list].sort((a,b)=>String(b.lastSubmittedAt||b.lastApprovedAt||'').localeCompare(String(a.lastSubmittedAt||a.lastApprovedAt||'')))[0];
    return {...t,remaining,pctDrawn:t.budget>0?Math.round(t.drawn/t.budget*10000)/100:null,
      overrun:Math.max(0,t.drawn-t.budget),subs:list.map(a=>a.subName||'Unassigned'),
      reportedPct,approvedPct,status,lastUpdate:last?.lastSubmittedAt||last?.lastApprovedAt||null,
      approver:last?.approvedByName||null,approvedAt:last?.lastApprovedAt||null,
      potentialSavings:complete&&remaining>0?remaining:null,savingsFinal:complete&&remaining>0&&outstanding<=0};
  }).sort((a,b)=>b.budget-a.budget);
}
export interface FeeInput { tradeBudget:number; tradeDrawn:number; feePct?:number|null; feeFixedCents?:number|null; feeDrawnCents?:number; adminCents?:number; discountCents?:number; }
export function feeTotals(i:FeeInput){
  const feeBudget = typeof i.feeFixedCents==='number'&&i.feeFixedCents>=0 ? i.feeFixedCents/100
    : typeof i.feePct==='number'&&i.feePct>=0&&i.feePct<=100 ? Math.round(i.tradeBudget*i.feePct)/100 : null;
  const feeDrawn=(i.feeDrawnCents||0)/100, admin=(i.adminCents||0)/100, discount=(i.discountCents||0)/100;
  return { feeBudget, feeDrawn, feeRemaining: feeBudget===null?null:feeBudget-feeDrawn,
    feePctDrawn: feeBudget&&feeBudget>0?Math.round(feeDrawn/feeBudget*10000)/100:null,
    admin, discount,
    totalBudget: feeBudget===null?null:i.tradeBudget+feeBudget+admin-discount,
    totalDrawn: i.tradeDrawn+feeDrawn,
    totalRemaining: feeBudget===null?null:(i.tradeBudget+feeBudget+admin-discount)-(i.tradeDrawn+feeDrawn) };
}
export const fmtExact=(n:number|null|undefined)=>n===null||n===undefined?'—':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2}).format(n);
