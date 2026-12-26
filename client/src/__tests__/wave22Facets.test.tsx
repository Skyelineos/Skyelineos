/**
 * @jest-environment node
 *
 * Wave22 facet guards: StyleQuiz, DependencyManager, ScheduleEditor
 * createdBy, SubPortal signoff.
 */
import { describe, test, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const root = path.join(__dirname, '..', '..', '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('wave22 facets', () => {
  test('StyleQuiz: real uid, save failure blocks advance, load error is not coming-soon', () => {
    const s = read('client/src/components/client-portal/StyleQuiz.tsx');
    expect(s).toContain('updatedByUid: auth.currentUser?.uid');
    expect(s).toContain('updatedByContactId: fromUserId');
    expect(s).not.toContain('updatedByUid: fromUserId');
    expect(s).toContain('if (!(await persist({ answers: next }))) return;');
    expect(s).toContain('Could not load your style discovery');
    expect(s).toContain('setReloadKey');
    const bridge = read('functions/src/projects/recommendationTaskBridge.ts');
    expect(bridge).toContain('t.projectId === projectId && t.recommendationId === recId');
    expect(bridge).not.toContain("where('role', 'in'");
    const rules = read('firestore.rules');
    expect(rules).toContain("docId.matches('auto__.*')");
    const rec = read('client/src/components/client-portal/RecommendedSelections.tsx');
    expect(rec).toContain("doc(db, 'projects', projectId, 'stylePreferences', 'quiz'),");
    expect(rec).toContain('onSnapshot(');
  });

  test('DependencyManager dead component stays deleted', () => {
    expect(fs.existsSync(path.join(root, 'client/src/components/timeline/DependencyManager.tsx'))).toBe(false);
  });

  test('ScheduleEditor/timeline retired; server stamps creator, rules guard it', () => {
    for (const f of [
      'client/src/components/schedule/ScheduleEditorModal.tsx',
      'client/src/components/timeline/AdvancedTimelineBuilder.tsx',
      'client/src/pages/FullscreenTimeline.tsx',
    ]) expect(fs.existsSync(path.join(root, f))).toBe(false);
    expect(read('client/src/App.tsx')).toContain('<Redirect to="/schedule" />');
    const idx = read('functions/src/index.ts');
    expect(idx).toContain('createdBy: req.user.uid');
    expect(idx).toContain('createdById: req.user.uid');
    expect(idx).toContain('createdBy: _tCreatedBy');
    const rules = read('firestore.rules');
    expect(rules).toContain("request.resource.data.createdBy == request.auth.uid");
    expect(rules).toContain(".hasAny(['createdBy', 'createdById', 'createdAt',");
  });

  test('SubPortal signoff: admin view read-only, busy guard, rejection shown', () => {
    const s = read('client/src/pages/SubcontractorPortal.tsx');
    expect(s).toContain('Read-only in admin view');
    expect(s).toContain('submittingTaskId');
    expect(s).toContain('Sent back: {task.rejectionNote}');
    const rules = read('firestore.rules');
    expect(rules).toContain('Sub submit is server-only');
    expect(read('client/src/pages/SubcontractorPortal.tsx')).toContain('/submit-signoff');
  });
});
