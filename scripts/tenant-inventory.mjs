#!/usr/bin/env node
// Dry-run multi-tenancy inventory v2: top-level collections in
// firestore.rules AND collection() references in client/functions code,
// flagged when unclassified in shared/tenant-types.ts.
// Reads files only — never connects to Firestore, never writes data.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
const types = fs.readFileSync(path.join(root, 'shared/tenant-types.ts'), 'utf8');
const fromRules = [...rules.matchAll(/^\s+match \/([A-Za-z0-9_]+)\//gm)].map((m) => m[1]);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '__tests__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}
const fromCode = [];
for (const dir of ['client/src', 'functions/src']) {
  for (const file of walk(path.join(root, dir))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\.collection\(\s*['"]([A-Za-z0-9_]+)['"]/g)) fromCode.push(m[1]);
    for (const m of text.matchAll(/collection\(db,\s*['"]([A-Za-z0-9_]+)['"]/g)) fromCode.push(m[1]);
  }
}
const collections = [...new Set([...fromRules, ...fromCode])].sort();
const mapBody = types.split('COLLECTION_TENANT_SCOPE')[1]?.split('};')[0] || '';
const classified = new Set([...mapBody.matchAll(/([A-Za-z0-9_]+): '/g)].map((m) => m[1]));
const unclassified = collections.filter((c) => !classified.has(c));
console.log(JSON.stringify({
  collections, unclassified,
  rulesCount: new Set(fromRules).size,
  codeCount: new Set(fromCode).size,
  inventoryComplete: unclassified.length === 0,
}, null, 2));
if (process.argv.includes('--strict') && unclassified.length) process.exit(1);
