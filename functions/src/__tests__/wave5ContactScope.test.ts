import { describe, test, expect } from '@jest/globals';
import { callerCanAccessContact, pmContactCreateAllowed } from '../contacts/contactScope';
// Minimal fake: projects where assignedUserIds array-contains uid; doc get.
function fakeDb(){
  const projects:any={projA:{assignedUserIds:['pm1'],assignedContactIds:['cA']},projB:{assignedUserIds:['pm2'],assignedContactIds:['cB']}};
  return { collection:(name:string)=>({
    where:(_f:string,_op:string,uid:string)=>({get:async()=>({docs:Object.entries(projects).filter(([,p]:any)=>p.assignedUserIds.includes(uid)).map(([id,p])=>({id,data:()=>p}))})}),
    doc:(id:string)=>({get:async()=>({exists:!!projects[id],id,data:()=>projects[id]})}),
  }) } as any;
}
describe('wave5 PM contact scope',()=>{
  test('PM own project contact yes, other no, GC yes, designer no',async()=>{
    const db=fakeDb();
    expect(await callerCanAccessContact(db,'pm1','projectManager','cA',{})).toBe(true);
    expect(await callerCanAccessContact(db,'pm1','projectManager','cB',{})).toBe(false);
    expect(await callerCanAccessContact(db,'g','gc','cB',{})).toBe(true);
    expect(await callerCanAccessContact(db,'d','designer','cA',{})).toBe(false);
  });
  test('PM create only assigned project',async()=>{
    const db=fakeDb();
    expect(await pmContactCreateAllowed(db,'pm1',{associatedProjects:['projA']})).toBe(true);
    expect(await pmContactCreateAllowed(db,'pm1',{associatedProjects:['projB']})).toBe(false);
    expect(await pmContactCreateAllowed(db,'pm1',{})).toBe(false);
  });
});

import { accessibleProjectIds } from '../middleware/projectScope';
describe('wave5 designer document scope basis',()=>{
  test('designer scope is assigned only, never all',async()=>{
    const db=fakeDb();
    // fakeDb projects assignedUserIds pm1/pm2; designer uid not assigned
    expect(await accessibleProjectIds(db,'designer1','designer')).toEqual([]);
    expect(await accessibleProjectIds(db,'pm1','projectManager')).toEqual(['projA']);
    expect(await accessibleProjectIds(db,'x','client')).toEqual([]);
  });
});
