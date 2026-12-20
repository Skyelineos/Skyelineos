// Responsive audit: every route, horizontal overflow + small tap targets.
// Usage: node scripts/mobile-audit.mjs --url http://localhost:5173 --out /tmp/audit --width 390 --height 844
// iPad: --width 768 --height 1024 and --width 1024 --height 768
import { chromium } from 'playwright';
import fs from 'node:fs';
const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const BASE = get('--url', 'https://skyelineos.web.app');
const OUT = get('--out', '/tmp/mobile-audit');
fs.mkdirSync(OUT, { recursive: true });
const EMAIL = process.env.SMOKE_EMAIL || 'testgc@skyelineos.com';
const PASS = process.env.SMOKE_PASSWORD;
const WIDTH = parseInt(get('--width','390')), HEIGHT = parseInt(get('--height','844'));
const ROUTES = ['/dashboard','/sales','/estimates','/contracts','/contacts','/projects','/projects/setup','/schedule','/global-schedule','/tasks','/change-orders','/documents','/site-log','/daily','/timesheet','/safety','/catalogs','/cost-codes','/financials','/finance','/bills','/expenses','/ap','/reports','/messages','/communications','/comms-log','/design-board','/content-studio','/social-media','/templates','/playbook','/automations','/master-tasks','/task-library','/import-center','/settings','/users','/subscriptions','/tools','/tools/lumber','/tools/bid-compare','/timeline','/designer-portal','/designer-portal/selections','/subcontractor-portal','/subcontractor-portal/bid-requests','/subcontractor-portal/bids','/subcontractor-portal/purchase-orders','/client-portal','/client-portal/selections','/client-portal/decisions','/client-portal/design','/client-portal/estimates','/admin/ai-inbox','/admin/link-queue','/marketing','/hiring','/onboarding','/learned-rates','/ap/review-queue'];
const PROJ = ['','/overview','/estimates','/bids','/schedule','/budget','/documents','/photos','/tasks','/build-plan','/closeout','/change-orders','/site-log','/bills','/walkthroughs','/design','/designer','/move-in-binder','/takeoff','/rfis','/communications'];
if (args.includes('--dry-run')) { console.log(JSON.stringify({mode:'dry-run',base:BASE,width:WIDTH,height:HEIGHT,role:get('--role','gc'),projectId:process.env.AUDIT_PID||'<required TEST id>',routes:ROUTES.length+PROJ.length,routeList:[...ROUTES,...PROJ.map(x=>`/projects/<AUDIT_PID>${x}`)]},null,2)); process.exit(0); }
if (!/localhost|127\.0\.0\.1/.test(BASE) && !args.includes('--allow-production')) { console.error('Refused: prod audit needs --allow-production + AUDIT_PID TEST project'); process.exit(2); }
if (!/localhost|127\.0\.0\.1/.test(BASE) && !process.env.AUDIT_PID) { console.error('Refused: AUDIT_PID required (never first real project)'); process.exit(2); }
const SHOT = new Set(['/dashboard','/projects','/contacts','/financials','/schedule','/bids','/budget','/overview','/documents','/tasks']);
if (!PASS) { console.error('SMOKE_PASSWORD env required'); process.exit(1); }
const proxyUrl = process.env.AUDIT_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY;
let proxy;
if (proxyUrl) { const u = new URL(proxyUrl); proxy = { server: `${u.protocol}//${u.host}`, ...(u.username ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : {}), bypass: 'localhost,127.0.0.1' }; }
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'], ...(proxy ? { proxy } : {}) });
const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, ignoreHTTPSErrors: !!process.env.AUDIT_PROXY });
const page = await ctx.newPage();
await page.goto(`${BASE}/sign-in`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#email', { timeout: 20000 });
await page.fill('#email', EMAIL); await page.fill('#password', PASS);
await page.getByRole('button', { name: /^Sign In$/ }).click();
await page.waitForFunction(() => !location.pathname.startsWith('/sign-in'), { timeout: 25000 });
await page.waitForTimeout(2000);
// find a project id from /projects links
await page.goto(`${BASE}/projects`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500);
const pid = await page.evaluate(() => {
  const a = [...document.querySelectorAll('a[href^="/projects/"]')].map(x => x.getAttribute('href')).find(h => /^\/projects\/[^/]+$/.test(h) && !h.endsWith('setup'));
  return a ? a.split('/')[2] : '';
});
console.log('projectId', pid || '(none)');
const pid2 = process.env.AUDIT_PID || pid;
let all = [...ROUTES, ...(pid2 ? PROJ.map(s => `/projects/${pid2}${s}`) : [])];
const off=parseInt(get('--offset','0')), lim=parseInt(get('--limit','999')); all=all.slice(off,off+lim);
const results = [];
for (const r of all) {
  try {
    await page.goto(BASE + r, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3200);
    const m = await page.evaluate(() => {
      const W = innerWidth;
      const bad = [];
      for (const el of document.querySelectorAll('body *')) {
        const b = el.getBoundingClientRect(); const s = getComputedStyle(el);
        if (b.width === 0 || s.display === 'none' || s.visibility === 'hidden') continue;
        if (b.right > W + 2 && b.left < W) {
          // ignore elements inside an intentional horizontal scroller
          let p = el.parentElement, inScroll = false;
          while (p) { const ps = getComputedStyle(p); if ((ps.overflowX === 'auto' || ps.overflowX === 'scroll') && p.getBoundingClientRect().right <= W + 2) { inScroll = true; break; } p = p.parentElement; }
          if (!inScroll) bad.push({ tag: el.tagName, cls: (el.className.baseVal ?? el.className ?? '').toString().slice(0, 90), right: Math.round(b.right), text: (el.textContent || '').trim().slice(0, 50) });
        }
      }
      const smallEls = [...document.querySelectorAll('button,a,[role=button]')].filter(el => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.height < 36 && b.top < innerHeight && b.bottom > 0; });
      const small = smallEls.length;
      const smallSample = smallEls.slice(0,5).map(el=>({h:Math.round(el.getBoundingClientRect().height),text:(el.textContent||el.getAttribute('aria-label')||'').trim().slice(0,40),cls:(el.className.baseVal??el.className??'').toString().slice(0,70)}));
      const tinyInputs = [...document.querySelectorAll('input,select,textarea')].filter(el=>{const b=el.getBoundingClientRect();return b.width>0&&parseFloat(getComputedStyle(el).fontSize)<16;}).length;
      const h1 = document.querySelector('h1,h2')?.textContent?.trim().slice(0,60) || '';
      return { scrollW: document.documentElement.scrollWidth, bodyScrollW: document.body.scrollWidth, innerW: W, overflow: bad.slice(0, 6), overflowCount: bad.length, smallTap: small, smallSample, tinyInputs, h1, title: document.title, path: location.pathname };
    });
    const key = r.replace(`/projects/${pid2}`, '') || '/project';
    await page.screenshot({ path: `${OUT}/${r.replaceAll('/', '_')}.png` });
    results.push({ route: r, ...m });
    console.log(`${m.scrollW > WIDTH + 2 || m.overflowCount ? 'OVERFLOW' : 'ok      '} ${r} scrollW=${m.scrollW} bad=${m.overflowCount} smallTap=${m.smallTap} -> ${m.path}`);
    if (m.overflow.length) console.log('   ', JSON.stringify(m.overflow.slice(0, 3)));
  } catch (e) { results.push({ route: r, error: String(e).slice(0, 200) }); console.log('ERR', r, String(e).slice(0, 120)); }
}
fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
await browser.close();
const bad = results.filter(r => r.scrollW > WIDTH + 2 || r.overflowCount > 0);
console.log(`\nTOTAL ${results.length} routes, overflow routes: ${bad.length}`); if(bad.length||results.some(r=>r.error)) process.exitCode=1;
