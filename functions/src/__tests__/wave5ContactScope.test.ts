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

import { preferredVendorsForCaller } from '../contacts/contactScope';
describe('wave7 designer preferred vendors', () => {
  const contacts: any = {
    v1: { name: 'Vendor One', email: 'v1@test', role: 'sub', preferredCategories: ['Kitchen'], compliance: 'secret' },
    v2: { name: 'Blacklisted', role: 'vendor', preferredCategories: ['Kitchen'], blacklisted: true },
    v3: { name: 'Client', role: 'client', preferredCategories: ['Kitchen'] },
    v4: { name: 'Other Org', role: 'sub', preferredCategories: ['Kitchen'], orgId: 'orgB' },
  };
  const db: any = { collection: (name: string) => ({
    where: (f: string, _op: string, val: string) => ({
      limit: () => ({ get: async () => ({ docs: Object.entries(contacts)
        .filter(([, c]: any) => (c[f] || []).includes(val))
        .map(([id, c]) => ({ id, data: () => c })) }) }),
      get: async () => ({ docs: name === 'orgMemberships'
        ? [{ id: 'skyeline_des1', data: () => ({ orgId: 'skyeline', userId: 'des1', role: 'designer', status: 'active' }) }]
        : [] }),
    }),
    doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }),
  }) };
  test('designer gets category DTO, blacklist/client/other-org excluded, no compliance', async () => {
    const r: any = await preferredVendorsForCaller(db, 'des1', 'designer', 'Kitchen');
    expect(r.ok).toBe(true);
    expect(r.vendors.map((v: any) => v.id)).toEqual(['v1']);
    expect(r.vendors[0].compliance).toBeUndefined();
  });
  test('client/sub denied, empty category 400', async () => {
    expect((await preferredVendorsForCaller(db, 'c', 'client', 'Kitchen') as any).status).toBe(403);
    expect((await preferredVendorsForCaller(db, 'des1', 'designer', '') as any).status).toBe(400);
  });
});
