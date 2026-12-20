#!/usr/bin/env node
// Wave25-C: import-graph dead-code guard for client/src.
//
// Builds the static + dynamic import graph from the real entry points
// (client/src/main.tsx plus every test file, which legitimately imports
// modules the app entry may not reach) and reports client .ts/.tsx files
// that nothing reachable imports. Known-unreachable files that are kept on
// purpose (shadcn ui primitives, auth helpers, recently-touched modules
// awaiting a routing decision) are listed in ALLOWLIST below; anything
// unreachable that is NOT allowlisted fails the check, so new dead code
// cannot land silently. `--list` prints the current unreachable set (used
// to regenerate the allowlist after a deliberate cleanup).
//
// Resolution mirrors tsconfig/vite: "@/..." -> client/src, "@shared/..." ->
// shared, relative paths, extensionless + /index resolution. Comments are
// stripped first so commented-out lazy routes in App.tsx do not count as
// imports. Template-literal dynamic imports do not exist in client/src
// (verified Wave25-C); if one is added, extend the regex below.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const ALLOWLIST = new Set([
  'client/src/components/auth/AuthProvider.tsx',
  'client/src/components/auth/ProtectedProjectRoute.tsx',
  'client/src/components/auth/ProtectedRoute.tsx',
  'client/src/components/client-portal/SelectionsTab.tsx',
  'client/src/components/designer/RequestBidUpdate.tsx',
  'client/src/components/designer/RequestBidUpdateAuto.tsx',
  'client/src/components/layout/ClientSidebar.tsx',
  'client/src/components/layout/DesignerLayout.tsx',
  'client/src/components/layout/DesignerSidebar.tsx',
  'client/src/components/ui/accordion.tsx',
  'client/src/components/ui/aspect-ratio.tsx',
  'client/src/components/ui/breadcrumb.tsx',
  'client/src/components/ui/calendar.tsx',
  'client/src/components/ui/carousel.tsx',
  'client/src/components/ui/chart.tsx',
  'client/src/components/ui/collapsible.tsx',
  'client/src/components/ui/context-menu.tsx',
  'client/src/components/ui/drawer.tsx',
  'client/src/components/ui/hover-card.tsx',
  'client/src/components/ui/input-otp.tsx',
  'client/src/components/ui/loading-skeleton.tsx',
  'client/src/components/ui/menubar.tsx',
  'client/src/components/ui/mobile-nav.tsx',
  'client/src/components/ui/mobile-table.tsx',
  'client/src/components/ui/multi-subcontractor-select.tsx',
  'client/src/components/ui/multi-trade-select.tsx',
  'client/src/components/ui/navigation-menu.tsx',
  'client/src/components/ui/pagination.tsx',
  'client/src/components/ui/radio-group.tsx',
  'client/src/components/ui/resizable.tsx',
  'client/src/components/ui/sidebar.tsx',
  'client/src/components/ui/slider.tsx',
  'client/src/components/ui/theme-toggle.tsx',
  'client/src/components/ui/tooltip.tsx',
  'client/src/components/ui/virtualized-list.tsx',
  'client/src/hooks/useFinancialData.ts',
  'client/src/hooks/usePreferredVendors.ts',
  'client/src/hooks/useProjectPermissions.ts',
  'client/src/i18n.ts',
  'client/src/lib/firestore-api.ts',
  'client/src/modules/gantt/demo/sampleWbs.ts',
  'client/src/pages/PortalLogin.tsx',
  'client/src/types/plotly.d.ts',
  'client/src/types/wbs.ts',
]);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (/\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

const clientFiles = walk('client/src');
const allFiles = new Set([...clientFiles, ...walk('shared')]);
const importRe = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"]([^'"]+)['"]/g;

function resolveImport(fromFile, spec) {
  let base;
  if (spec.startsWith('@/')) base = join('client/src', spec.slice(2));
  else if (spec.startsWith('@shared/')) base = join('shared', spec.slice(8));
  else if (spec.startsWith('.')) base = normalize(join(dirname(fromFile), spec));
  else return null; // bare package import
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (allFiles.has(candidate)) return candidate;
  }
  return null; // e.g. .css imports — not part of the TS graph
}

const edges = new Map();
for (const file of allFiles) {
  const source = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const targets = [];
  for (const match of source.matchAll(importRe)) {
    const resolved = resolveImport(file, match[1]);
    if (resolved) targets.push(resolved);
  }
  edges.set(file, targets);
}

const roots = [
  'client/src/main.tsx',
  ...clientFiles.filter((f) => f.includes('__tests__') || f.includes('/tests/') || /\.test\.tsx?$/.test(f) || f.endsWith('setupTests.ts')),
];
const reachable = new Set();
const stack = [...roots];
while (stack.length) {
  const file = stack.pop();
  if (reachable.has(file)) continue;
  reachable.add(file);
  stack.push(...(edges.get(file) || []));
}

const unreachable = clientFiles.filter((f) => !reachable.has(f)).sort();
if (process.argv.includes('--list')) {
  console.log(unreachable.join('\n'));
  process.exit(0);
}
const unexpected = unreachable.filter((f) => !ALLOWLIST.has(f));
const stale = [...ALLOWLIST].filter((f) => !unreachable.includes(f));
if (stale.length) {
  console.error(`Allowlist entries no longer unreachable (remove them):\n${stale.join('\n')}`);
}
if (unexpected.length) {
  console.error(`Unreachable client files not in the allowlist (delete them or allowlist with a reason):\n${unexpected.join('\n')}`);
}
if (unexpected.length || stale.length) process.exit(1);
console.log(`unreachable-client check OK: ${reachable.size} reachable, ${unreachable.length} allowlisted unreachable`);
