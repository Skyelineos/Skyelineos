import {scorecardVerdict,nextStage,onboardingProgress,kpiFlag,SCORECARD_FIELDS} from '../hr';
const full=(n:number)=>Object.fromEntries(SCORECARD_FIELDS.map(f=>[f,n]));
test('scorecard hire bar + honesty veto',()=>{expect(scorecardVerdict(full(4)).hire).toBe(true);expect(scorecardVerdict({...full(5),honesty:1}).hire).toBe(false);expect(scorecardVerdict({honesty:5}).complete).toBe(false);});
test('pipeline + onboarding + kpi',()=>{expect(nextStage('applied')).toBe('phone_screen');expect(nextStage('hired')).toBeNull();expect(onboardingProgress({}).pct).toBe(0);expect(kpiFlag({safetyIncidents:1})).toBe('red');expect(kpiFlag({gateFirstPassPct:95,punchItems:2,logOnTimePct:100,safetyIncidents:0})).toBe('green');});
