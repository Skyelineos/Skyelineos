import { app } from '@/lib/firebase';
import { assessEnvironment } from '@/lib/environmentGuard';

/**
 * Persistent environment banner (QA wave 2C). Renders nothing on
 * production and localhost. On a staging host it always shows; when
 * staging is wired to the production Firebase project (the current
 * setup — same project, same /api function) it is a red warning that
 * writes here are real. See lib/environmentGuard.ts.
 */
export function EnvironmentBanner() {
  if (typeof window === 'undefined') return null;
  const assessment = assessEnvironment({
    hostname: window.location.hostname,
    firebaseProjectId: app.options.projectId,
  });
  if (assessment.kind !== 'staging') return null;
  return (
    <div
      role="alert"
      className={
        assessment.pointsAtProduction
          ? 'bg-red-700 text-white text-center text-sm font-semibold px-4 py-2'
          : 'bg-amber-500 text-black text-center text-sm font-semibold px-4 py-2'
      }
    >
      {assessment.message}
    </div>
  );
}
