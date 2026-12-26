// Pure helpers for the /notifications page (own inbox, full-page view
// of the same rows the bell popover shows). Kept out of the page
// component so the link-safety + project-filter rules are unit-tested.

export interface NotificationRow {
  id: string;
  title?: string;
  body?: string;
  message?: string;
  link?: string;
  projectId?: string;
  kind?: string;
  triggerKey?: string;
  fromUserName?: string;
  read?: boolean;
  createdAt?: any;
}

/**
 * Only same-app paths are navigable. Notification links are written by
 * server triggers and (allowlisted) client creates, but a stored link
 * must never become an open redirect / javascript: URL on click.
 */
export function safeNotificationLink(link: unknown): string | null {
  if (typeof link !== 'string') return null;
  const s = link.trim();
  if (s === '/') return s;
  if (!/^\/[^/@\\\s]/.test(s)) return null;
  if (s.includes('://') || s.includes('\\') || /%(2f|5c|09|0a|0d)/i.test(s)) return null;
  if ([...s].some((ch) => ch.charCodeAt(0) < 32)) return null;
  return s.slice(0, 500);
}

/** Project filter from ?projectId= — applied client-side over the
 *  caller's own rows (rules only allow reading own notifications, so
 *  the query itself is userId-scoped; see Notifications page). */
export function filterNotifications<T extends NotificationRow>(
  rows: T[],
  projectId: string | null | undefined,
): T[] {
  if (!projectId) return rows;
  return rows.filter((r) => String(r.projectId || '') === projectId);
}

export function notificationTimeMs(row: NotificationRow): number {
  const c: any = row.createdAt;
  if (!c) return 0;
  if (typeof c.toMillis === 'function') return c.toMillis();
  const ms = new Date(c).getTime();
  return Number.isFinite(ms) ? ms : 0;
}
