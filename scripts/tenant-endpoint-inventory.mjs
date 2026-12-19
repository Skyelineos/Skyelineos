#!/usr/bin/env node
// Read-only: count literal Admin SDK collection/collectionGroup access.
// Underreports variable/template/doc() paths — floor, not ceiling.
// Admin SDK bypasses rules, so each hit is a server path that must scope
// by org itself (functions/src/lib/tenantAuth.ts) before enforcement.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '__tests__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}
const byFile = {}; const byCollection = {};
for (const file of walk(path.join(root, 'functions/src'))) {
  const text = fs.readFileSync(file, 'utf8');
  const hits = [...text.matchAll(/\.(?:collection|collectionGroup)\(\s*['"]([A-Za-z0-9_]+)['"]/g)];
  if (!hits.length) continue;
  byFile[path.relative(root, file)] = hits.length;
  for (const h of hits) byCollection[h[1]] = (byCollection[h[1]] || 0) + 1;
}
const sort = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
console.log(JSON.stringify({
  totalCollectionCalls: Object.values(byCollection).reduce((a, b) => a + b, 0),
  files: Object.keys(byFile).length,
  byCollection: sort(byCollection), byFile: sort(byFile),
}, null, 2));
