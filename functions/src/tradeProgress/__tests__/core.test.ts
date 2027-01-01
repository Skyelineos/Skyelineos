import { describe, it, expect } from '@jest/globals';
import { canReview, validateSubmission, reviewOutcome, isDue, DEFAULT_SETTINGS } from '../core';
describe('trade progress core',()=>{
 const project={assignedProjectManager:'pm1'};
 it('only assigned PM or admin/gc; self/sub/unassigned denied',()=>{
  expect(canReview({uid:'pm1',role:'projectManager',project,assignment:{}})).toBe(true);
  expect(canReview({uid:'pm2',role:'projectManager',project,assignment:{}})).toBe(false);
  expect(canReview({uid:'sub1',role:'sub',project,assignment:{subUid:'sub1'}})).toBe(false);
  expect(canReview({uid:'a',role:'admin',project,assignment:{}})).toBe(true);
  // reassignment: old PM loses, new PM gains
  expect(canReview({uid:'pm1',role:'projectManager',project:{assignedProjectManager:'pm2'},assignment:{}})).toBe(false);
 });
 it('validation + adjust 90->85',()=>{
  expect(validateSubmission({reportedPct:101}).ok).toBe(false);
  expect(validateSubmission({reportedPct:90}).ok).toBe(true);
  expect(reviewOutcome('adjust',90,85)).toEqual({status:'approved',approvedPct:85});
  expect(reviewOutcome('reject',90)?.approvedPct).toBeNull();
 });
 it('automation off by default',()=>{
  expect(DEFAULT_SETTINGS.enabled).toBe(false);
  expect(isDue({...DEFAULT_SETTINGS},new Date())).toBe(false);
 });
});
