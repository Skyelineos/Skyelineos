#!/usr/bin/env node
// Wave25-C/26-C: import-graph dead-code guard for client/src.
//
// Builds the static + dynamic import graph from the real entry points
// (client/src/main.tsx plus every test file, which legitimately imports
// modules the app entry may not reach) and reports client .ts/.tsx files
// that nothing reachable imports. Wave26-C reviewed the residual 44
// allowlisted files: 40 truly dead were deleted, the ambient plotly.d.ts
// was restored under the *.d.ts exemption below, and the one real missing
// facet (RequestBidUpdate/RequestBidUpdateAuto/usePreferredVendors) was
// wired into SelectionsManager, so the allowlist is now EMPTY — any
// unreachable client file fails the check, so new dead code cannot land
// silently. `--list` prints the current unreachable set.
//
// Ambient *.d.ts files are exempt: tsconfig `include` picks them up
// globally, so they are live by inclusion, not by import (e.g.
// types/plotly.d.ts declares the react-plotly.js module). They stay in
// the import graph as resolution targets but are never reported
// unreachable and must not be allowlisted.
//
// Resolution mirrors tsconfig/vite: "@/..." -> client/src, "@shared/..." ->
// shared, relative paths, extensionless + /index resolution. Comments are
// stripped first so commented-out lazy routes in App.tsx do not count as
// imports. Template-literal dynamic imports do not exist in client/src
// (verified Wave25-C); if one is added, extend the regex below.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

// Empty since Wave26-C. Add an entry only with a comment here explaining
// why a file must exist despite nothing importing it.
const ALLOWLIST = new Set([]);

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

const unreachable = clientFiles.filter((f) => !f.endsWith('.d.ts') && !reachable.has(f)).sort();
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
