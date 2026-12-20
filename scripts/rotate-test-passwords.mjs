#!/usr/bin/env node
// Test-password rotation PREP — dry-run default, execution gated.
// Allowlist: plus-addressed test accounts only. Never prints passwords.
const args = process.argv.slice(2);
const get=(k)=>{const i=args.indexOf(k);return i>=0?args[i+1]:''};
const project=get('--project');
// VERIFY exact role-matrix emails in Auth before execute; only testgc is repo-documented.
const TEST_EMAILS=['testgc@skyelineos.com','tyler+super@skyelinehomes.com','tyler+alex@skyelinehomes.com','tyler+nicole@skyelinehomes.com','tyler+sam@skyelinehomes.com','tyler+pat@skyelinehomes.com'];
export function validateRotation({project,emails,execute,allowProd,confirm}){
  if(!project) return 'required --project';
  const bad=emails.filter(e=>!TEST_EMAILS.includes(e));
  if(bad.length) return `refused non-test accounts: ${bad.join(',')}`;
  if(execute && project==='skyelineos' && !allowProd) return 'prod requires --allow-production';
  if(execute && !confirm) return 'execute requires --confirm-rotate';
  return null;
}
if(import.meta.url===`file://${process.argv[1]}`){
  const emails=(get('--emails')||TEST_EMAILS.join(',')).split(',').map(s=>s.trim()).filter(Boolean);
  const err=validateRotation({project,emails,execute:args.includes('--execute'),allowProd:args.includes('--allow-production'),confirm:args.includes('--confirm-rotate')});
  if(err){console.error(err);process.exit(2)}
  console.log(JSON.stringify({mode:args.includes('--execute')?'execute-gated-not-implemented':'dry-run',project,accounts:emails,steps:['unique password per account in memory, never print','update Auth + revoke refresh tokens','verify sign-in','update GitHub secrets/local env in order','no rollback to history-exposed password']},null,2));
  if(args.includes('--execute')){console.error('Refused: execution needs Tyler gate + secret-store order confirmed.');process.exit(2)}
}
