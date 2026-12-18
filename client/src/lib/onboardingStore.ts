/**
 * Firestore access for onboarding v1. Staff-only: every read/write here hits
 * collections gated by isGCOnly() (onboardingChecklists, portalInvites read)
 * or existing staff collections. No tenant scoping — single-tenant app.
 */
import {
  addDoc, collection, deleteDoc, doc, getCountFromServer, getDocs, limit,
  onSnapshot, orderBy, query, serverTimestamp, updateDoc, where,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import {
  computeInviteReadiness, computeTemplateSeedingStatus, validateChecklistInput,
  type InviteReadiness, type OnboardingChecklist, type OnboardingKind,
  type OnboardingStepState, type TemplateSeedingStatus,
} from '@/lib/onboarding';

export const ONBOARDING_COLLECTION = 'onboardingChecklists';

export function subscribeChecklists(
  onData: (rows: OnboardingChecklist[]) => void,
  onError: (e: Error) => void,
): () => void {
  const q = query(collection(db, ONBOARDING_COLLECTION), orderBy('createdAt', 'desc'));
  return onSnapshot(q, (snap) => {
    onData(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<OnboardingChecklist, 'id'>) })));
  }, onError);
}

export async function createChecklist(input: {
  name: string; kind: OnboardingKind; projectId?: string; projectName?: string; createdBy?: string;
}): Promise<string> {
  const errors = validateChecklistInput(input);
  if (errors.length) throw new Error(errors.join(' '));
  const ref = await addDoc(collection(db, ONBOARDING_COLLECTION), {
    name: input.name.trim(),
    kind: input.kind,
    projectId: input.projectId || '',
    projectName: input.projectName || '',
    steps: {},
    version: 1,
    createdBy: input.createdBy || '',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

export async function setStepState(
  checklistId: string, stepId: string, state: OnboardingStepState,
): Promise<void> {
  await updateDoc(doc(db, ONBOARDING_COLLECTION, checklistId), {
    [`steps.${stepId}`]: { ...state, updatedAt: new Date().toISOString() },
    updatedAt: serverTimestamp(),
  });
}

export async function deleteChecklist(checklistId: string): Promise<void> {
  await deleteDoc(doc(db, ONBOARDING_COLLECTION, checklistId));
}

async function count(q: ReturnType<typeof query>): Promise<number> {
  try { return (await getCountFromServer(q)).data().count; } catch { return 0; }
}

export async function loadTemplateSeedingStatus(): Promise<TemplateSeedingStatus> {
  const templates = collection(db, 'templates');
  const [estimate, selections, tasks, styleQuiz, schedule, email] = await Promise.all([
    count(query(templates, where('category', '==', 'estimate'))),
    count(query(templates, where('category', '==', 'selections'))),
    count(query(templates, where('category', '==', 'job'))),
    count(query(templates, where('category', '==', 'styleQuiz'))),
    count(query(collection(db, 'scheduleTemplates'))),
    count(query(collection(db, 'emailTemplates'))),
  ]);
  return computeTemplateSeedingStatus({ estimate, selections, tasks, styleQuiz, schedule, email });
}

export interface LiveOnboardingData {
  projectCount: number;
  projects: Array<{ id: string; name: string }>;
  users: Array<Record<string, unknown>>;
  readiness: InviteReadiness;
  templates: TemplateSeedingStatus;
}

/** Bounded reads for readiness panels; counts use aggregation where possible. */
export async function loadLiveOnboardingData(): Promise<LiveOnboardingData> {
  const [projectCount, projectSnap, userSnap, contactSnap, inviteSnap, templates] = await Promise.all([
    count(query(collection(db, 'projects'))),
    getDocs(query(collection(db, 'projects'), limit(100))).catch(() => null),
    getDocs(query(collection(db, 'users'), limit(500))).catch(() => null),
    getDocs(query(collection(db, 'contacts'), limit(1000))).catch(() => null),
    getDocs(query(collection(db, 'portalInvites'), limit(1000))).catch(() => null),
    loadTemplateSeedingStatus(),
  ]);
  const rows = (snap: typeof userSnap) => (snap ? snap.docs.map((d) => d.data() as Record<string, unknown>) : []);
  const users = rows(userSnap);
  return {
    projectCount,
    projects: projectSnap
      ? projectSnap.docs.map((d) => ({ id: d.id, name: String((d.data() as any).name || d.id) }))
      : [],
    users,
    readiness: computeInviteReadiness(rows(contactSnap), rows(inviteSnap), users),
    templates,
  };
}
