import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs'; import * as path from 'path';
import { activeMemberships, TenantDb } from '../lib/tenantAuth';
import { isDeactivatedProfile } from '../middleware/authMiddleware';
const root = path.join(__dirname, '../../..');
const rules = fs.readFileSync(path.join(root,'firestore.rules'),'utf8');
const storage = fs.readFileSync(path.join(root,'storage.rules'),'utf8');
function db(orgStatus: string|null, m: any): TenantDb { return { collection: (n:string)=>({ doc:()=>({get:async()=> orgStatus===null?{exists:false,data:()=>undefined}:{exists:true,data:()=>({status:orgStatus})}}), where:()=>({get:async()=>({docs:[{id:`${m.orgId}_u1`,data:()=>m}]})}) }) }; }
const M={orgId:'orgA',userId:'u1',role:'gc',status:'active'};
describe('wave14',()=>{
 test('org status join: suspended/archived grants nothing, missing=legacy', async()=>{
   expect(await activeMemberships(db('active',M),'u1')).toHaveLength(1);
   expect(await activeMemberships(db('suspended',M),'u1')).toHaveLength(0);
   expect(await activeMemberships(db('archived',M),'u1')).toHaveLength(0);
   expect(await activeMemberships(db(null,M),'u1')).toHaveLength(1); // legacy pre-seed
 });
 test('bad role / underscore orgId ignored', async()=>{
   expect(await activeMemberships(db('active',{...M,role:'superuser'}),'u1')).toHaveLength(0);
   expect(await activeMemberships(db('active',{...M,orgId:'org_A'}),'u1')).toHaveLength(0);
 });
 test('deactivation dead statuses',()=>{
   for(const s of ['deactivated','disabled','inactive','suspended']) expect(isDeactivatedProfile({status:s})).toBe(true);
   expect(isDeactivatedProfile({status:'active'})).toBe(false);
   expect(isDeactivatedProfile({})).toBe(false);
 });
 test('rules org write server-only + status read + dead statuses',()=>{
   expect(rules).toContain("resource.data.get('status','active') == 'active'");
   const orgBlock = rules.slice(rules.indexOf('match /organizations'), rules.indexOf('// Deny everything else'));
   expect(orgBlock).not.toContain('allow write: if isGCOnly()');
   expect(orgBlock.match(/allow write: if false/g)).toHaveLength(2);
   expect(rules).toContain("'disabled','inactive','suspended'");
   expect(storage).toContain("'disabled','inactive','suspended'");
 });
});
