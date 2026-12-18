/**
 * Sub blacklist (Tyler, Dec 17, 2026): a contact flagged blacklisted is
 * do-not-use — excluded from bid outreach / candidate lists everywhere,
 * shown with a badge in Contacts, removable only by staff toggle.
 * Fields on contacts/{id}: blacklisted:boolean, blacklistReason:string,
 * blacklistedAt:Timestamp, blacklistedBy:string.
 */
export interface BlacklistFields {
  blacklisted?: boolean;
  blacklistReason?: string;
  blacklistedAt?: unknown;
  blacklistedBy?: string;
}

export const isBlacklisted = (c: BlacklistFields | null | undefined): boolean =>
  c?.blacklisted === true;

/** Candidate lists (bid outreach) never include blacklisted subs. */
export const excludeBlacklisted = <T extends BlacklistFields>(list: T[]): T[] =>
  list.filter((c) => !isBlacklisted(c));

export type BlacklistFilter = 'all' | 'hide' | 'only';

export const matchesBlacklistFilter = (
  c: BlacklistFields,
  filter: BlacklistFilter,
): boolean =>
  filter === 'all' ? true : filter === 'only' ? isBlacklisted(c) : !isBlacklisted(c);
