// Communication Center — the unified hub. One place to see every conversation
// across leads, clients, and projects. Thin wrapper around CommunicationPanel
// (the same component the per-project / per-client surfaces use).
//
// Phase 1/2 search is a client-side filter over the most-recently-active threads
// and previews. A backend/full-text index is deferred (see
// docs/communication-center-schema.md "Search").

import { useMemo } from 'react';
import { Link, useSearch } from 'wouter';
import { AppLayout } from '@/components/layout/AppLayout';
import { CommunicationPanel } from '@/components/communications/CommunicationPanel';

export default function CommunicationCenter() {
  const searchStr = useSearch();
  // Deep-link: /communications?thread=<id> (used by mention notifications).
  const initialThreadId = useMemo(() => new URLSearchParams(searchStr).get('thread') || undefined, [searchStr]);

  return (
    <AppLayout>
      <div className="h-full">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-3xl font-bold font-heading text-brand-black">Communication</h1>
            <p className="text-brand-dark-gray-blue">Every conversation — lead to warranty — in one place.</p>
          </div>
          {/* Contextual shortcuts (Slice C): Communication is the one
              sidebar door; project chat channels and the comms log are
              reached from here. Routes unchanged. */}
          <div className="flex gap-2">
            <Link
              href="/messages"
              className="rounded-md border border-brand-light-gray-blue bg-brand-cream px-3 py-1.5 text-sm font-sans font-medium text-brand-black hover:bg-brand-beige transition-colors"
            >
              Project messages
            </Link>
            <Link
              href="/comms-log"
              className="rounded-md border border-brand-light-gray-blue bg-brand-cream px-3 py-1.5 text-sm font-sans font-medium text-brand-black hover:bg-brand-beige transition-colors"
            >
              Comms log
            </Link>
          </div>
        </div>
        <CommunicationPanel initialThreadId={initialThreadId} />
      </div>
    </AppLayout>
  );
}
