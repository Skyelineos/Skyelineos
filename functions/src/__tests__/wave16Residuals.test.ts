import * as fs from 'fs'; import * as path from 'path';
const root=path.join(__dirname,'../../..');
const read=(f:string)=>fs.readFileSync(path.join(root,f),'utf8');
describe('wave16 residuals',()=>{
 it('audience resolvers filter deactivated',()=>{
  for(const f of ['functions/src/notifications/audienceResolvers.ts','functions/src/leads/newLeadAlert.ts','functions/src/projects/recommendationTaskBridge.ts'])
   expect(read(f)).toContain('isDeactivatedProfile');
 });
 it('bare signed-in reads exclude deactivated; templates staff-only',()=>{
  const r=read('firestore.rules');
  expect(r).toContain('function isActiveSignedIn()');
  expect(r).toContain("match /scheduleTemplates/{templateId} {\n      allow read: if isGC() && templateVisible(resource.data);"); // wave23 org/draft
  expect(r).toContain("isActiveSignedIn() && settingId in ['companyInfo','google','pipeline']"); // wave33 allowlist
 });
});
