import { useEffect, useState } from 'react';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';

function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="p-6 max-w-3xl mx-auto">
      <h1 className="text-xl font-bold text-gray-900 mb-4">{title}</h1>
      {children}
    </div>
  );
}
const empty = (msg: string) => <p className="text-sm text-gray-500">{msg}</p>;

export function ClientContractTab({ projectId }: { projectId: string }) {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => {
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    getDocs(query(collection(db, 'contracts'), where('other.userId', '==', uid)))
      .then((s) => setRows(s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r: any) => !projectId || r.projectId === projectId)))
      .catch(() => setRows([]));
  }, [projectId]);
  return (
    <Shell title="Your contract">
      {rows.length === 0 ? empty('No contract on file yet. Your builder will share it here once signed.') : (
        <ul className="space-y-3">
          {rows.map((r) => (
            <li key={r.id} className="rounded-xl border border-gray-200 p-4">
              <p className="font-medium">{r.title || r.projectName || 'Construction contract'}</p>
              <p className="text-sm text-gray-500">
                Status: {r.status || '—'}
                {r.contractAmount ? ` · $${Number(r.contractAmount).toLocaleString()}` : ''}
                {r.signedAt ? ` · Signed ${String(r.signedAt?.toDate ? r.signedAt.toDate().toISOString() : r.signedAt).slice(0, 10)}` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
    </Shell>
  );
}

export function ClientPunchTab({ projectId }: { projectId: string }) {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => {
    if (!projectId) return;
    getDocs(query(collection(db, 'walkthroughIssues'), where('projectId', '==', projectId)))
      .then((s) => setRows(s.docs.map((d) => ({ id: d.id, ...d.data() }))))
      .catch(() => setRows([]));
  }, [projectId]);
  return (
    <Shell title="Punch list">
      {rows.length === 0 ? empty('No punch items yet. Walkthrough items will appear here near completion.') : (
        <ul className="space-y-3">
          {rows.map((r) => (
            <li key={r.id} className="rounded-xl border border-gray-200 p-4">
              <p className="font-medium">{r.title || r.description || 'Punch item'}</p>
              <p className="text-sm text-gray-500">{r.room ? `${r.room} · ` : ''}Status: {r.status || 'open'}</p>
            </li>
          ))}
        </ul>
      )}
    </Shell>
  );
}

export function ClientWarrantyTab({ project }: { project: any }) {
  const raw = project?.certificateOfOccupancyDate || null;
  const cooDate = raw?.toDate ? raw.toDate() : raw ? new Date(raw) : null;
  const coo = cooDate && !isNaN(cooDate.getTime()) ? cooDate.toISOString().slice(0, 10) : null;
  const end = cooDate && coo ? new Date(cooDate.getTime() + 365 * 24 * 3600 * 1000) : null;
  return (
    <Shell title="Warranty">
      <div className="rounded-xl border border-gray-200 p-4 space-y-2 text-sm text-gray-700">
        <p>Your home includes a <strong>1-year warranty from the certificate of occupancy</strong>.</p>
        {coo ? (
          <p>Certificate of occupancy: {coo} · Warranty through {end?.toISOString().slice(0, 10)}.</p>
        ) : (
          <p>Warranty start date will appear here once the certificate of occupancy is issued.</p>
        )}
        <p>To report a warranty item, message your builder from the Messages tab with a photo and description.</p>
      </div>
    </Shell>
  );
}
