#!/usr/bin/env node
// Dry-run multi-tenancy inventory: lists top-level collections in
// firestore.rules and flags unclassified ones. Reads files only —
// never connects to Firestore, never writes data.
import fs from 'node:fs';

const rules = fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8');
const types = fs.readFileSync(new URL('../shared/tenant-types.ts', import.meta.url), 'utf8');
const collections = [...new Set([...rules.matchAll(/^\s+match \/([A-Za-z0-9_]+)\//gm)].map((m) => m[1]))].sort();
const mapBody = types.split('COLLECTION_TENANT_SCOPE')[1]?.split('};')[0] || '';
const classified = new Set([...mapBody.matchAll(/([A-Za-z0-9_]+): '/g)].map((m) => m[1]));
const unclassified = collections.filter((c) => !classified.has(c));
console.log(JSON.stringify({ collections, unclassified, inventoryComplete: unclassified.length === 0 }, null, 2));
if (process.argv.includes('--strict') && unclassified.length) process.exit(1);
