// node --test scripts/verify-firestore-indexes.test.mjs
// Pure comparison logic for the P0 round 2 / P1 index readiness check.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diffIndexes, normalizeIndex, parseArgs } from './verify-firestore-indexes.mjs';

const REQ = {
  collectionGroup: 'decisions',
  queryScope: 'COLLECTION',
  fields: [
    { fieldPath: 'projectId', order: 'ASCENDING' },
    { fieldPath: 'createdAt', order: 'DESCENDING' },
  ],
};
const REQ_ARRAY = {
  collectionGroup: 'bidRequests',
  queryScope: 'COLLECTION_GROUP',
  fields: [
    { fieldPath: 'invitedSubIds', arrayConfig: 'CONTAINS' },
    { fieldPath: 'createdAt', order: 'DESCENDING' },
  ],
};
const live = (ix, state = 'READY') => ({
  name: `projects/p/databases/(default)/collectionGroups/${ix.collectionGroup}/indexes/abc`,
  queryScope: ix.queryScope,
  state,
  // REST appends the implicit __name__ field.
  fields: [...ix.fields, { fieldPath: '__name__', order: 'DESCENDING' }],
});

describe('normalizeIndex', () => {
  test('file shape and REST shape (with implicit __name__) compare equal', () => {
    assert.equal(normalizeIndex(REQ), normalizeIndex(live(REQ)));
    assert.equal(normalizeIndex(REQ_ARRAY), normalizeIndex(live(REQ_ARRAY)));
  });
  test('order / scope / field differences produce different keys', () => {
    const flipped = { ...REQ, fields: [REQ.fields[0], { fieldPath: 'createdAt', order: 'ASCENDING' }] };
    assert.notEqual(normalizeIndex(REQ), normalizeIndex(flipped));
    assert.notEqual(normalizeIndex(REQ), normalizeIndex({ ...REQ, queryScope: 'COLLECTION_GROUP' }));
  });
});

describe('diffIndexes', () => {
  test('all READY → no missing / notReady', () => {
    const r = diffIndexes([REQ, REQ_ARRAY], [live(REQ), live(REQ_ARRAY)]);
    assert.equal(r.ready.length, 2);
    assert.deepEqual(r.missing, []);
    assert.deepEqual(r.notReady, []);
  });
  test('CREATING index is reported not-ready; absent index is missing', () => {
    const r = diffIndexes([REQ, REQ_ARRAY], [live(REQ, 'CREATING')]);
    assert.equal(r.notReady.length, 1);
    assert.equal(r.notReady[0].state, 'CREATING');
    assert.equal(r.missing.length, 1);
  });
  test('extra live indexes are ignored', () => {
    const r = diffIndexes([REQ], [live(REQ), live(REQ_ARRAY)]);
    assert.equal(r.ready.length, 1);
  });
  test('every index in firestore.indexes.json normalizes without UNKNOWN modes', () => {
    const file = JSON.parse(readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8'));
    for (const ix of file.indexes) assert.ok(!normalizeIndex(ix).includes('UNKNOWN'), normalizeIndex(ix));
  });
});

describe('parseArgs', () => {
  test('parses flags and rejects unknown ones', () => {
    assert.deepEqual(parseArgs(['--project', 'x']).project, 'x');
    assert.throws(() => parseArgs(['--bogus']));
  });
});
