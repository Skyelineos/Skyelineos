#!/usr/bin/env node
// Sam live takeoff probe PREP — dry-run default, no login.
const args=process.argv.slice(2); const get=k=>{const i=args.indexOf(k);return i>=0?args[i+1]:''};
const url=get('--url')||'https://skyelineos.web.app', pid=get('--project-id'), bid=get('--bid-request-id');
console.log(JSON.stringify({mode:'dry-run',url,projectId:pid||'<required TEST id>',bidRequestId:bid||'<required>',
 envPresent:{SAM_EMAIL:!!process.env.SAM_EMAIL,SAM_PASSWORD:!!process.env.SAM_PASSWORD,GC_EMAIL:!!process.env.GC_EMAIL,GC_PASSWORD:!!process.env.GC_PASSWORD},
 steps:['preflight Sam invite-proved (trusted uid or verified email)','Sam login -> bid request -> plans load','count (no scale) -> linear after scale calibrate','attach measurements -> submit synthetic only','GC verifies measurements visible','screenshots each step','teardown tagged subTakeoffs/bid in finally']},null,2));
if(args.includes('--execute')){console.error('Refused: live Sam run needs Tyler-approved TEST ids + credentials in env.');process.exit(2)}
