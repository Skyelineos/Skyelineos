// HR v1 — hiring/onboarding/training/KPI. No payroll/tax data ever stored here.
export const APPLICANT_STAGES=['applied','phone_screen','field_test','panel','references','offer','hired','rejected'] as const;
export type ApplicantStage=typeof APPLICANT_STAGES[number];
export const SCORECARD_FIELDS=['honesty','qualityEye','planReading','schedule','tradeKnowledge','clientComms','writingPhotos','calm','teachability','safety','references','fit'] as const;
export type ScorecardField=typeof SCORECARD_FIELDS[number];
export const ONBOARDING_ITEMS=['Paperwork I-9/W-4 (outside app)','Truck/phone/tools issued','SkyelineOS login + role','Safety + handbook','Shadow senior super','Photo + daily log standard','Client update template','Sub list + blacklist','PO/invoice/lien rules','90-day probation + raise path in writing'] as const;
export const TRAINING_MODULES=[
 {id:'m1',title:'Who we are — documented client experience',phase:'1-30'},{id:'m2',title:'SkyelineOS daily: photos, log, schedule',phase:'1-30'},
 {id:'m3',title:'Client communication — bad news early',phase:'1-30'},{id:'m4',title:'Safety + site setup',phase:'1-30'},
 {id:'m5',title:'Foundation gate',phase:'31-60'},{id:'m6',title:'Framing / dry-in gate',phase:'31-60'},
 {id:'m7',title:'Rough MEP gate',phase:'31-60'},{id:'m8',title:'Envelope / drywall',phase:'31-60'},
 {id:'m9',title:'Finishes sequence + protection',phase:'61-90'},{id:'m10',title:'Punch / closeout / warranty',phase:'61-90'},
 {id:'m11',title:'Money discipline: PO, invoice, lien waiver',phase:'61-90'},{id:'m12',title:'Commercial add-on: RFI/submittal/OSHA',phase:'later'}] as const;
export function scorecardVerdict(scores:Partial<Record<ScorecardField,number>>){
 const vals=SCORECARD_FIELDS.map(f=>scores[f]).filter((v):v is number=>typeof v==='number'&&v>=1&&v<=5);
 if(vals.length<SCORECARD_FIELDS.length) return {complete:false,average:null,hire:false,reason:'Score every field 1-5'};
 const average=vals.reduce((a,b)=>a+b,0)/vals.length;
 if((scores.honesty??0)<=1||(scores.safety??0)<=1) return {complete:true,average,hire:false,reason:'No 1s in honesty/safety'};
 return {complete:true,average,hire:average>=3.5,reason:average>=3.5?'Meets 3.5 hire bar':'Below 3.5 hire bar'};
}
export function nextStage(s:ApplicantStage):ApplicantStage|null{const i=APPLICANT_STAGES.indexOf(s);return i<0||i>=6?null:APPLICANT_STAGES[i+1];}
export function onboardingProgress(done:Record<string,boolean>){const n=ONBOARDING_ITEMS.filter(i=>done[i]).length;return{done:n,total:ONBOARDING_ITEMS.length,pct:Math.round(n/ONBOARDING_ITEMS.length*100)};}
export function kpiFlag(v:{gateFirstPassPct?:number;punchItems?:number;logOnTimePct?:number;safetyIncidents?:number}){
 if((v.safetyIncidents??0)>0||(v.gateFirstPassPct??100)<70||(v.logOnTimePct??100)<80) return 'red';
 if((v.gateFirstPassPct??100)<90||(v.punchItems??0)>10||(v.logOnTimePct??100)<95) return 'yellow';
 return 'green';
}
