/**
 * /notifications — full-page view of the caller's own notification
 * inbox (the bell popover shows the same rows, capped at 50).
 *
 * This route did not exist: ProjectActivityFeed's "All notifications"
 * button navigated here and landed on the catch-all. The query is
 * userId-scoped because firestore.rules only allow reading your own
 * notifications; ?projectId= filters client-side over those rows.
 */
import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import {
  collection, doc, limit, onSnapshot, orderBy, query, where, writeBatch,
} from 'firebase/firestore';
import { Bell, CheckCheck } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { db } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { AppLayout } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/common/EmptyState';
import { markNotificationRead } from '@/lib/notifications';
import {
  filterNotifications, notificationTimeMs, safeNotificationLink,
  type NotificationRow,
} from '@/lib/notificationsPage';

export default function Notifications() {
  const { user } = useAuth();
  const [, setLocation] = useLocation();
  const [items, setItems] = useState<NotificationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  const uid = user?.firebaseUid || (user?.id != null ? String(user.id) : '');
  const projectId = useMemo(
    () => new URLSearchParams(window.location.search).get('projectId'),
    [],
  );

  useEffect(() => {
    if (!uid) { setLoading(false); return; }
    const q = query(
      collection(db, 'notifications'),
      where('userId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(100),
    );
    const unsub = onSnapshot(q, (snap) => {
      setItems(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })));
      setLoading(false);
      setLoadError(false);
    }, (err) => {
      console.warn('[Notifications] subscribe failed', err);
      setLoading(false);
      setLoadError(true);
    });
    return () => unsub();
  }, [uid]);

  const visible = filterNotifications(items, projectId);
  const unread = visible.filter((n) => !n.read);

  const open = async (n: NotificationRow) => {
    if (!n.read) await markNotificationRead(n.id);
    const link = safeNotificationLink(n.link);
    if (link) setLocation(link);
  };

  const markAllRead = async () => {
    if (!unread.length) return;
    const batch = writeBatch(db);
    for (const n of unread) batch.update(doc(db, 'notifications', n.id), { read: true });
    try { await batch.commit(); } catch (e) { console.warn('[Notifications] mark all read failed', e); }
  };

  return (
    <AppLayout>
      <div className="max-w-3xl mx-auto space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-3xl font-bold font-heading text-brand-black">Notifications</h1>
            <p className="text-brand-dark-gray-blue">
              {projectId ? 'Updates for this project' : 'Your updates across Skyeline OS'}
            </p>
          </div>
          {unread.length > 0 && (
            <Button variant="outline" size="sm" className="gap-1.5" onClick={markAllRead}>
              <CheckCheck className="w-4 h-4" /> Mark all read
            </Button>
          )}
        </div>

        {loading ? (
          <div className="flex items-center justify-center h-40">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2" style={{ borderColor: '#C9A96E' }} />
          </div>
        ) : loadError ? (
          <EmptyState
            size="compact"
            icon={<Bell className="h-5 w-5" />}
            title="Notifications could not load"
            description="Check your connection and refresh. Nothing was marked read."
          />
        ) : visible.length === 0 ? (
          <EmptyState
            size="compact"
            icon={<Bell className="h-5 w-5" />}
            title="No notifications"
            description={projectId
              ? 'No updates for this project yet.'
              : 'Task, bid, selection, and message updates will appear here.'}
          />
        ) : (
          <div className="rounded-2xl border border-gray-200 bg-white divide-y">
            {visible.map((n) => {
              const ms = notificationTimeMs(n);
              const link = safeNotificationLink(n.link);
              return (
                <button
                  key={n.id}
                  onClick={() => open(n)}
                  className={`w-full text-left px-4 py-3 flex items-start gap-3 transition-colors ${link ? 'hover:bg-gray-50 cursor-pointer' : 'cursor-default'} ${!n.read ? 'bg-blue-50/50' : ''}`}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`text-sm ${!n.read ? 'font-semibold text-gray-900' : 'text-gray-700'}`}>
                        {n.title || 'Update'}
                      </span>
                      {!n.read && <Badge variant="secondary" className="text-[10px]">New</Badge>}
                    </div>
                    {(n.body || n.message) && (
                      <p className="text-xs text-gray-500 mt-0.5">{n.body || n.message}</p>
                    )}
                    <div className="flex items-center gap-2 mt-1 text-[11px] text-gray-400">
                      {n.fromUserName && <span>from {n.fromUserName}</span>}
                      {ms > 0 && <span>{formatDistanceToNow(new Date(ms), { addSuffix: true })}</span>}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </AppLayout>
  );
}
