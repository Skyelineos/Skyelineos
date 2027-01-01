import { buildChartRows, feeTotals } from '../calc';
describe('trade progress chart',()=>{
 it('includes zero-draw trades, red overrun, pending does not overwrite approved',()=>{
  const r=buildChartRows([{trade:'framing',tradeLabel:'Framing',budget:100,drawn:110},{trade:'paint',tradeLabel:'Paint',budget:50,drawn:0}],
   [{id:'a',tradeKey:'framing',subName:'A',approvedPct:85,reportedPct:90,status:'pending_review'}]);
  expect(r).toHaveLength(2); expect(r[0].overrun).toBe(10); expect(r[0].approvedPct).toBe(85); expect(r[0].reportedPct).toBe(90);
  expect(r[1].drawn).toBe(0); expect(r[1].status).toBe('awaiting_report');
 });
 it('multi-sub weighted rollup + savings not final with outstanding',()=>{
  const r=buildChartRows([{trade:'elec',tradeLabel:'Electrical',budget:100,drawn:80,pendingDrawn:5}],
   [{id:'a',tradeKey:'elec',approvedPct:100,weight:3,outstandingCents:100},{id:'b',tradeKey:'elec',approvedPct:100,weight:1}]);
  expect(r[0].approvedPct).toBe(100); expect(r[0].potentialSavings).toBe(20); expect(r[0].savingsFinal).toBe(false);
 });
 it('fee exactly once, admin/discount separate',()=>{
  const f=feeTotals({tradeBudget:1000,tradeDrawn:400,feePct:10,feeDrawnCents:4000,adminCents:2500,discountCents:1000});
  expect(f.feeBudget).toBe(100); expect(f.totalBudget).toBe(1115); expect(f.totalDrawn).toBe(440); expect(f.totalRemaining).toBe(675);
 });
});
