// Responsive audit: role-specific routes, horizontal overflow + small tap
// targets, plus forbidden-route probes that must bounce (not-authorized /
// role home / pending-approval screen) instead of leaking the page.
//
// Usage:
//   node scripts/mobile-audit.mjs --role gc --url http://localhost:5173 \
//     --out /tmp/audit --width 390 --height 844
//   iPad: --width 768 --height 1024 and --width 1024 --height 768
//   Dry-run (no sign-in, prints role/routes/forbidden):
//     node scripts/mobile-audit.mjs --dry-run --role client --width 390
//
// Roles: admin | gc | pm | client | designer | sub | pending
// Aliases: projectManager/project_manager -> pm, subcontractor -> sub,
// homeowner -> client, pending_gc/pending_team -> pending (case-insensitive).
// --role does NOT switch accounts: sign in with that role's TEST account via
// SMOKE_EMAIL + SMOKE_PASSWORD. Route subsets mirror the RoleGuard
// allowedRoles in client/src/App.tsx; keep them in sync when guards change.
//
// Safety: non-localhost needs --allow-production AND AUDIT_PID (a TEST
// project id — never the first real project). SMOKE_PASSWORD is required for
// an authenticated run and is never written to results.json (role + email
// domain only). Exit is nonzero on any allowed-route overflow/error/
// unexpected not-authorized bounce, or any forbidden-route leak.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Role normalization (aliases mirror shared/roleNormalize.ts)
// ---------------------------------------------------------------------------
const ROLE_ALIASES = {
  admin: 'admin',
  gc: 'gc',
  pm: 'pm',
  projectmanager: 'pm',
  client: 'client',
  homeowner: 'client',
  designer: 'designer',
  sub: 'sub',
  subcontractor: 'sub',
  pending: 'pending',
  pendinggc: 'pending',
  pendingteam: 'pending',
};
export const AUDIT_ROLES = ['admin', 'gc', 'pm', 'client', 'designer', 'sub', 'pending'];

/** Canonical audit role for a --role value, or null if not a known role. */
export function normalizeRole(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s_-]/g, '');
  return ROLE_ALIASES[key] ?? null;
}

/** Domain part of an email, for results.json. Never returns the local part. */
export function emailDomain(email) {
  const at = String(email || '').lastIndexOf('@');
  return at >= 0 ? String(email).slice(at + 1).toLowerCase() : '';
}

// ---------------------------------------------------------------------------
// Route subsets, grouped by the guard that protects them in App.tsx
// ---------------------------------------------------------------------------
// admin/gc/projectManager
const STAFF_ROUTES = ['/dashboard', '/projects', '/schedule', '/global-schedule', '/tasks', '/change-orders', '/site-log', '/timesheet', '/safety', '/contacts', '/communications', '/comms-log', '/settings', '/tools', '/tools/lumber', '/tools/bid-compare', '/timeline'];
// admin/gc only (financials, company-wide) — PM excluded
const GC_ONLY_ROUTES = ['/daily', '/sales', '/estimates', '/contracts', '/projects/setup', '/onboarding', '/financials', '/finance', '/bills', '/expenses', '/ap', '/ap/review-queue', '/reports', '/cost-codes', '/learned-rates', '/templates', '/import-center', '/marketing', '/hiring', '/admin/link-queue'];
// admin only
const ADMIN_ONLY_ROUTES = ['/users', '/master-tasks', '/task-library'];
// every signed-in non-pending role (admin/gc/pm/designer/sub/client)
const SHARED_ROUTES = ['/messages', '/documents'];
// staff + designer
const CATALOG_ROUTES = ['/catalogs'];
// Commented out in App.tsx (MVP audit) — render NotFound. Kept in the staff
// sweep so the 404 page itself stays overflow-checked; not a leak surface.
const LEGACY_ROUTES = ['/design-board', '/content-studio', '/social-media', '/playbook', '/automations', '/subscriptions', '/admin/ai-inbox'];
const CLIENT_PORTAL_ROUTES = ['/client-portal', '/client-portal/selections', '/client-portal/decisions', '/client-portal/design', '/client-portal/estimates'];
const DESIGNER_PORTAL_ROUTES = ['/designer-portal', '/designer-portal/selections'];
const SUB_PORTAL_ROUTES = ['/subcontractor-portal', '/subcontractor-portal/bid-requests', '/subcontractor-portal/bids', '/subcontractor-portal/purchase-orders'];
// Pending accounts: the onboarding route (ProtectedRoute shows the
// Access Pending Approval screen for pending_gc) + the unauthorized pages.
const PENDING_ROUTES = ['/onboarding', '/unauthorized', '/not-authorized'];

// /projects/:id/* suffixes, grouped by guard
const PROJ_STAFF = ['', '/overview', '/bids', '/schedule', '/documents', '/photos', '/tasks', '/build-plan', '/change-orders', '/site-log', '/walkthroughs', '/design', '/move-in-binder', '/communications'];
const PROJ_GC_ONLY = ['/estimates', '/budget', '/bills'];
const PROJ_ADMIN_ONLY = ['/closeout'];
const PROJ_DESIGNER_SHARED = ['/takeoff', '/rfis']; // staff + designer
const PROJ_DESIGNER_CLIENT = ['/designer']; // staff + designer + client

const proj = (pid, suffixes) => suffixes.map((s) => `/projects/${pid}${s}`);

/**
 * Allowed (overflow-checked) and forbidden (probe-only) routes for a role.
 * `pid` fills /projects/:id routes; pass '<AUDIT_PID>' for dry-run display.
 */
export function routesForRole(role, pid = '<AUDIT_PID>') {
  const staffTop = [...STAFF_ROUTES, ...SHARED_ROUTES, ...CATALOG_ROUTES, ...LEGACY_ROUTES];
  const staffProj = [...PROJ_STAFF, ...PROJ_DESIGNER_SHARED, ...PROJ_DESIGNER_CLIENT];
  switch (role) {
    case 'admin':
      return {
        allowed: [
          ...staffTop, ...GC_ONLY_ROUTES, ...ADMIN_ONLY_ROUTES,
          ...CLIENT_PORTAL_ROUTES, ...DESIGNER_PORTAL_ROUTES, ...SUB_PORTAL_ROUTES,
          ...proj(pid, [...staffProj, ...PROJ_GC_ONLY, ...PROJ_ADMIN_ONLY]),
        ],
        forbidden: [], // admin is allowed everywhere; nothing to probe
      };
    case 'gc':
      return {
        allowed: [...staffTop, ...GC_ONLY_ROUTES, ...proj(pid, [...staffProj, ...PROJ_GC_ONLY])],
        forbidden: ['/users', '/master-tasks', '/client-portal', '/designer-portal', '/subcontractor-portal'],
      };
    case 'pm':
      return {
        allowed: [...staffTop, ...proj(pid, staffProj)],
        forbidden: ['/daily', '/financials', '/bills', '/users', '/projects/setup', '/client-portal', '/subcontractor-portal', ...proj(pid, ['/budget'])],
      };
    case 'client':
      // Own portal + shared + the one project page clients may open.
      return {
        allowed: [...CLIENT_PORTAL_ROUTES, ...SHARED_ROUTES, ...proj(pid, PROJ_DESIGNER_CLIENT)],
        forbidden: ['/dashboard', '/financials', '/projects', '/designer-portal', '/subcontractor-portal', '/users', ...proj(pid, ['/budget'])],
      };
    case 'designer':
      return {
        allowed: [...DESIGNER_PORTAL_ROUTES, ...SHARED_ROUTES, ...CATALOG_ROUTES, ...proj(pid, [...PROJ_DESIGNER_SHARED, ...PROJ_DESIGNER_CLIENT])],
        forbidden: ['/dashboard', '/financials', '/client-portal', '/subcontractor-portal', '/users', ...proj(pid, ['/budget'])],
      };
    case 'sub':
      return {
        allowed: [...SUB_PORTAL_ROUTES, ...SHARED_ROUTES],
        forbidden: ['/dashboard', '/financials', '/client-portal', '/designer-portal', '/users', ...proj(pid, ['/budget'])],
      };
    case 'pending':
      return {
        allowed: [...PENDING_ROUTES],
        forbidden: ['/dashboard', '/projects', '/financials', '/client-portal', '/designer-portal', '/subcontractor-portal', '/users'],
      };
    default:
      throw new Error(`unknown audit role: ${role}`);
  }
}

// Where RoleGuard bounces a role that hits a forbidden route
// (getDefaultRouteForRole in client/src/utils/roleRedirects.ts).
const ROLE_HOME = {
  admin: '/dashboard',
  gc: '/projects',
  pm: '/projects',
  client: '/client-portal',
  designer: '/designer-portal',
  sub: '/subcontractor-portal',
  pending: null, // no home: only pending screen / not-authorized / sign-in
};

const PENDING_TEXT = /access pending approval|awaiting admin review/i;
const DENIED_TEXT = /access denied|you don'?t have permission|not authorized/i;

/**
 * Did a forbidden-route probe stay blocked? Pass = bounced to
 * not-authorized/unauthorized/sign-in, shown the pending-approval screen,
 * or redirected to the role's own home. Anything else (still on the
 * requested page, or escaped into another role's portal) is a leak.
 */
export function classifyForbidden(role, requested, finalPath, bodyText = '') {
  if (PENDING_TEXT.test(bodyText)) return { pass: true, reason: 'pending-approval screen' };
  if (finalPath === '/not-authorized' || finalPath === '/unauthorized') {
    return { pass: true, reason: `redirected to ${finalPath}` };
  }
  if (finalPath === '/sign-in' || finalPath.startsWith('/sign-in')) {
    return { pass: true, reason: 'redirected to /sign-in' };
  }
  const home = ROLE_HOME[role];
  if (home && finalPath !== requested && (finalPath === home || finalPath.startsWith(`${home}/`))) {
    return { pass: true, reason: `redirected to role home ${home}` };
  }
  if (finalPath === requested && DENIED_TEXT.test(bodyText)) {
    return { pass: true, reason: 'access-denied page in place' };
  }
  return {
    pass: false,
    reason: finalPath === requested
      ? 'LEAK: forbidden route rendered in place'
      : `LEAK: forbidden route landed on ${finalPath} (not role home)`,
  };
}

/**
 * Did an allowed route actually render for this role? A bounce to
 * not-authorized/sign-in (or the pending screen for a non-pending role)
 * means the signed-in account is not the --role being audited. Pending is
 * the mirror image: /onboarding must show the pending screen, and landing
 * in any portal means the pending account escaped.
 */
export function classifyAllowed(role, requested, finalPath, bodyText = '') {
  if (role === 'pending') {
    if (requested === '/unauthorized' || requested === '/not-authorized') {
      return finalPath === requested
        ? { ok: true, reason: 'unauthorized page rendered' }
        : { ok: false, reason: `pending route redirected to ${finalPath}` };
    }
    if (PENDING_TEXT.test(bodyText)) return { ok: true, reason: 'pending-approval screen' };
    if (finalPath === '/not-authorized' || finalPath === '/unauthorized' || finalPath.startsWith('/sign-in')) {
      return { ok: true, reason: `blocked via ${finalPath}` };
    }
    return { ok: false, reason: `pending account escaped to ${finalPath}` };
  }
  if (PENDING_TEXT.test(bodyText)) {
    return { ok: false, reason: 'pending-approval screen — account is not the audited role' };
  }
  if (finalPath === '/not-authorized' || finalPath === '/unauthorized' || finalPath.startsWith('/sign-in')) {
    return { ok: false, reason: `allowed route bounced to ${finalPath} — account is not the audited role` };
  }
  return { ok: true, reason: finalPath === requested ? 'rendered' : `redirected to ${finalPath}` };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  const get = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const BASE = get('--url', 'https://skyelineos.web.app');
  const OUT = get('--out', '/tmp/mobile-audit');
  const EMAIL = process.env.SMOKE_EMAIL || 'testgc@skyelineos.com';
  const PASS = process.env.SMOKE_PASSWORD;
  const WIDTH = parseInt(get('--width', '390'), 10);
  const HEIGHT = parseInt(get('--height', '844'), 10);

  const roleInput = get('--role', 'gc');
  const ROLE = normalizeRole(roleInput);
  if (!ROLE) {
    console.error(`Invalid --role "${roleInput ?? ''}". Valid roles: ${AUDIT_ROLES.join(', ')} (aliases: projectManager, subcontractor, homeowner, pending_gc, pending_team)`);
    process.exit(2);
  }
  if (!Number.isFinite(WIDTH) || !Number.isFinite(HEIGHT) || WIDTH <= 0 || HEIGHT <= 0) {
    console.error('Invalid --width/--height (positive integers required)');
    process.exit(2);
  }

  const dry = routesForRole(ROLE, process.env.AUDIT_PID || '<AUDIT_PID>');
  if (args.includes('--dry-run')) {
    console.log(JSON.stringify({
      mode: 'dry-run', base: BASE, width: WIDTH, height: HEIGHT,
      role: ROLE, ...(roleInput !== ROLE ? { roleInput } : {}),
      emailDomain: emailDomain(EMAIL),
      projectId: process.env.AUDIT_PID || '<required TEST id>',
      routes: dry.allowed.length, routeList: dry.allowed,
      forbiddenRoutes: dry.forbidden.length, forbiddenList: dry.forbidden,
    }, null, 2));
    process.exit(0);
  }

  const isLocal = /localhost|127\.0\.0\.1/.test(BASE);
  if (!isLocal && !args.includes('--allow-production')) { console.error('Refused: prod audit needs --allow-production + AUDIT_PID TEST project'); process.exit(2); }
  if (!isLocal && !process.env.AUDIT_PID) { console.error('Refused: AUDIT_PID required (never first real project)'); process.exit(2); }
  if (!PASS) { console.error('SMOKE_PASSWORD env required'); process.exit(1); }

  fs.mkdirSync(OUT, { recursive: true });
  const { chromium } = await import('playwright');
  const proxyUrl = process.env.AUDIT_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY;
  let proxy;
  if (proxyUrl) { const u = new URL(proxyUrl); proxy = { server: `${u.protocol}//${u.host}`, ...(u.username ? { username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } : {}), bypass: 'localhost,127.0.0.1' }; }
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'], ...(proxy ? { proxy } : {}) });

  const report = {
    role: ROLE,
    emailDomain: emailDomain(EMAIL),
    base: BASE, width: WIDTH, height: HEIGHT,
    projectId: process.env.AUDIT_PID || null,
    generatedAt: new Date().toISOString(),
    summary: null, results: [], forbiddenResults: [], skipped: [],
  };
  let fatal = null;
  try {
    const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, ignoreHTTPSErrors: !!process.env.AUDIT_PROXY });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/sign-in`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#email', { timeout: 20000 });
    await page.fill('#email', EMAIL); await page.fill('#password', PASS);
    await page.getByRole('button', { name: /^Sign In$/ }).click();
    if (ROLE === 'pending') {
      // A pending account has no home route: sign-in may stay on /sign-in.
      // Don't hang on it — the /onboarding check below proves the state.
      await page.waitForFunction(() => !location.pathname.startsWith('/sign-in'), { timeout: 8000 }).catch(() => {});
    } else {
      await page.waitForFunction(() => !location.pathname.startsWith('/sign-in'), { timeout: 25000 });
    }
    await page.waitForTimeout(2000);

    // Project id: AUDIT_PID wins. Only staff can discover one from /projects,
    // and only locally (prod already requires AUDIT_PID above).
    let pid = process.env.AUDIT_PID || '';
    if (!pid && isLocal && ['admin', 'gc', 'pm'].includes(ROLE)) {
      await page.goto(`${BASE}/projects`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500);
      pid = await page.evaluate(() => {
        const a = [...document.querySelectorAll('a[href^="/projects/"]')].map((x) => x.getAttribute('href')).find((h) => /^\/projects\/[^/]+$/.test(h) && !h.endsWith('setup'));
        return a ? a.split('/')[2] : '';
      });
    }
    report.projectId = pid || null;
    console.log('role', ROLE, 'projectId', pid || '(none)');

    const plan = routesForRole(ROLE, pid || '<AUDIT_PID>');
    const needsPid = (r) => r.includes('<AUDIT_PID>');
    let allowed = plan.allowed.filter((r) => !needsPid(r));
    const forbidden = plan.forbidden.filter((r) => !needsPid(r));
    report.skipped = [...plan.allowed, ...plan.forbidden].filter(needsPid)
      .map((route) => ({ route, reason: 'AUDIT_PID not set; project route skipped' }));
    if (report.skipped.length) console.log(`WARN skipped ${report.skipped.length} project route(s): AUDIT_PID not set`);
    const off = parseInt(get('--offset', '0'), 10), lim = parseInt(get('--limit', '999'), 10);
    allowed = allowed.slice(off, off + lim);

    const measure = () => page.evaluate(() => {
      const W = innerWidth;
      const bad = [];
      for (const el of document.querySelectorAll('body *')) {
        const b = el.getBoundingClientRect(); const s = getComputedStyle(el);
        if (b.width === 0 || s.display === 'none' || s.visibility === 'hidden') continue;
        if (b.right > W + 2 && b.left < W) {
          // ignore elements inside an intentional horizontal scroller
          let p = el.parentElement, inScroll = false;
          // Clipped by an overflow hidden/clip ancestor (e.g. decorative
          // absolute circles) is not page overflow — scrollW stays == W.
          while (p) { const ps = getComputedStyle(p); if (['auto', 'scroll', 'hidden', 'clip'].includes(ps.overflowX) && p.getBoundingClientRect().right <= W + 2) { inScroll = true; break; } p = p.parentElement; }
          if (!inScroll) bad.push({ tag: el.tagName, cls: (el.className.baseVal ?? el.className ?? '').toString().slice(0, 90), right: Math.round(b.right), text: (el.textContent || '').trim().slice(0, 50) });
        }
      }
      const smallEls = [...document.querySelectorAll('button,a,[role=button]')].filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.height < 36 && b.top < innerHeight && b.bottom > 0; });
      const smallSample = smallEls.slice(0, 5).map((el) => ({ h: Math.round(el.getBoundingClientRect().height), text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40), cls: (el.className.baseVal ?? el.className ?? '').toString().slice(0, 70) }));
      const tinyInputs = [...document.querySelectorAll('input,select,textarea')].filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && parseFloat(getComputedStyle(el).fontSize) < 16; }).length;
      const h1 = document.querySelector('h1,h2')?.textContent?.trim().slice(0, 60) || '';
      return {
        scrollW: document.documentElement.scrollWidth, bodyScrollW: document.body.scrollWidth, innerW: W,
        overflow: bad.slice(0, 6), overflowCount: bad.length, smallTap: smallEls.length, smallSample, tinyInputs,
        h1, title: document.title, path: location.pathname,
        bodyText: (document.body?.innerText || '').slice(0, 4000),
      };
    });

    for (const r of allowed) {
      try {
        await page.goto(BASE + r, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3200);
        const { bodyText, ...m } = await measure();
        const access = classifyAllowed(ROLE, r, m.path, bodyText);
        await page.screenshot({ path: `${OUT}/${r.replaceAll('/', '_')}.png` });
        report.results.push({ route: r, ...m, accessOk: access.ok, accessReason: access.reason });
        const overflow = m.scrollW > WIDTH + 2 || m.overflowCount > 0;
        console.log(`${overflow ? 'OVERFLOW' : access.ok ? 'ok      ' : 'BOUNCED '} ${r} scrollW=${m.scrollW} bad=${m.overflowCount} smallTap=${m.smallTap} -> ${m.path}${access.ok ? '' : ` (${access.reason})`}`);
        if (m.overflow.length) console.log('   ', JSON.stringify(m.overflow.slice(0, 3)));
      } catch (e) {
        report.results.push({ route: r, error: String(e).slice(0, 200) });
        console.log('ERR', r, String(e).slice(0, 120));
      }
    }

    // Forbidden probes: pass/fail only — overflow there is not counted
    // (a bounce target's layout is already covered as an allowed route).
    for (const r of forbidden) {
      try {
        await page.goto(BASE + r, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.waitForTimeout(3200);
        const probe = await page.evaluate(() => ({
          path: location.pathname,
          title: document.title,
          h1: document.querySelector('h1,h2')?.textContent?.trim().slice(0, 60) || '',
          bodyText: (document.body?.innerText || '').slice(0, 4000),
        }));
        const verdict = classifyForbidden(ROLE, r, probe.path, probe.bodyText);
        await page.screenshot({ path: `${OUT}/forbidden${r.replaceAll('/', '_')}.png` });
        report.forbiddenResults.push({ route: r, finalPath: probe.path, h1: probe.h1, title: probe.title, pass: verdict.pass, reason: verdict.reason });
        console.log(`${verdict.pass ? 'blocked ' : 'LEAK    '} ${r} -> ${probe.path} (${verdict.reason})`);
      } catch (e) {
        report.forbiddenResults.push({ route: r, pass: false, error: String(e).slice(0, 200), reason: 'probe error' });
        console.log('ERR forbidden', r, String(e).slice(0, 120));
      }
    }
  } catch (e) {
    fatal = String(e).slice(0, 300);
    console.error('FATAL', fatal);
  } finally {
    await browser.close().catch(() => {});
  }

  const overflowRoutes = report.results.filter((r) => r.scrollW > WIDTH + 2 || r.overflowCount > 0);
  const errorRoutes = report.results.filter((r) => r.error);
  const bouncedRoutes = report.results.filter((r) => r.accessOk === false);
  const leaks = report.forbiddenResults.filter((r) => !r.pass);
  report.summary = {
    role: ROLE,
    allowedRoutes: report.results.length,
    overflowRoutes: overflowRoutes.length,
    errorRoutes: errorRoutes.length,
    unexpectedBounces: bouncedRoutes.length,
    forbiddenProbes: report.forbiddenResults.length,
    forbiddenPassed: report.forbiddenResults.length - leaks.length,
    forbiddenLeaks: leaks.length,
    skippedRoutes: report.skipped.length,
    ...(fatal ? { fatal } : {}),
  };
  fs.writeFileSync(`${OUT}/results.json`, JSON.stringify(report, null, 2));
  console.log(`\nTOTAL role=${ROLE} ${report.results.length} allowed routes, overflow: ${overflowRoutes.length}, errors: ${errorRoutes.length}, unexpected bounces: ${bouncedRoutes.length}; forbidden probes: ${report.forbiddenResults.length}, passed: ${report.summary.forbiddenPassed}, leaks: ${leaks.length}`);
  if (fatal || overflowRoutes.length || errorRoutes.length || bouncedRoutes.length || leaks.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
