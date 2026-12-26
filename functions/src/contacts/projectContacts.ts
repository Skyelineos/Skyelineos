// Project-scoped contact listing (isolation round, Dec 14 2026 — P0 #3).
//
// GET /api/contacts/project/:projectId used to return the ENTIRE contacts
// collection (every sub, vendor, client, phone number, email) to anyone who
// passed requireProjectAccess — including the homeowner and every sub on
// any one project. It now returns only the people actually on THIS project,
// and only directory fields (no notes, tax ids, compliance, link metadata).
//
// "On the project" means any of:
//   - the contact id is a client contact of the project (clientId /
//     clientContactId / clientIds[])
//   - the contact's linkedUserId is on projects.assignedUserIds (team,
//     designer, subs) or is the designer of record (assignedDesignerId)
//   - the contact id is listed in assignedSubIds / assignedContactIds /
//     contactIds / subContactIds (legacy shapes) on the project
//   - the contact itself lists the project in associatedProjects /
//     projectIds (contact-side linkage)

import type * as admin from 'firebase-admin';
import { isArchivedContact } from './archivedContact';

/** Directory fields only — never the whole contact doc. */
export const PROJECT_CONTACT_FIELDS = [
  'name',
  'firstName',
  'lastName',
  'company',
  'role',
  'type',
  'trade',
  'trades',
  'email',
  'phone',
  'linkedUserId',
  'rating',
  'blacklisted',
] as const;

function idList(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((v) => v != null && v !== '').map(String);
  if (typeof raw === 'string') return raw ? [raw] : [];
  return [];
}

export interface ProjectMemberKeys {
  contactIds: Set<string>;
  userIds: Set<string>;
}

/** The contact ids + auth uids that make a contact a member of the project. */
export function projectMemberKeys(project: Record<string, any>): ProjectMemberKeys {
  const contactIds = new Set<string>([
    ...idList(project.clientId),
    ...idList(project.clientContactId),
    ...idList(project.clientIds),
    ...idList(project.assignedSubIds),
    ...idList(project.assignedContactIds),
    ...idList(project.contactIds),
    ...idList(project.subContactIds),
  ]);
  const userIds = new Set<string>([
    ...idList(project.assignedUserIds),
    ...idList(project.assignedDesignerId),
  ]);
  return { contactIds, userIds };
}

/** True when the contact (id + data) belongs to the project. */
export function isProjectContact(
  projectId: string,
  keys: ProjectMemberKeys,
  contactId: string,
  contact: Record<string, any>,
): boolean {
  if (keys.contactIds.has(contactId)) return true;
  const linked = contact?.linkedUserId ? String(contact.linkedUserId) : '';
  if (linked && keys.userIds.has(linked)) return true;
  const contactProjects = [
    ...idList(contact?.associatedProjects),
    ...idList(contact?.projectIds),
  ];
  return contactProjects.includes(projectId);
}

/** Strip a contact down to directory fields. */
export function minimalContact(id: string, contact: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { id };
  for (const f of PROJECT_CONTACT_FIELDS) {
    if (contact?.[f] !== undefined) out[f] = contact[f];
  }
  return out;
}

/**
 * Load the project's contacts with targeted reads (doc gets by id + an `in`
 * query on linkedUserId + array-contains on associatedProjects), never a
 * whole-collection scan.
 */
export async function loadProjectContacts(
  db: admin.firestore.Firestore,
  projectId: string,
  project: Record<string, any>,
): Promise<Record<string, any>[]> {
  const keys = projectMemberKeys(project);
  const found = new Map<string, Record<string, any>>();

  const contactIds = Array.from(keys.contactIds);
  if (contactIds.length) {
    const refs = contactIds.map((id) => db.collection('contacts').doc(id));
    const snaps = await db.getAll(...refs);
    snaps.forEach((s) => { if (s.exists) found.set(s.id, s.data() || {}); });
  }

  const uids = Array.from(keys.userIds);
  for (let i = 0; i < uids.length; i += 30) {
    const chunk = uids.slice(i, i + 30);
    const snap = await db.collection('contacts').where('linkedUserId', 'in', chunk).get();
    snap.docs.forEach((d) => found.set(d.id, d.data() || {}));
  }

  try {
    const snap = await db
      .collection('contacts')
      .where('associatedProjects', 'array-contains', projectId)
      .get();
    snap.docs.forEach((d) => found.set(d.id, d.data() || {}));
  } catch {
    /* field/index absent — the id + uid linkage above is authoritative */
  }

  return Array.from(found.entries())
    .filter(([id, data]) => isProjectContact(projectId, keys, id, data) && !isArchivedContact(data))
    .map(([id, data]) => minimalContact(id, data));
}
