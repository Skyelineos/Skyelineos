/**
 * Staging-vs-production environment guard (QA wave 2C, Dec 17 2026).
 *
 * The staging hosting site (firebase.staging.json → skyelineos-staging)
 * lives in the SAME Firebase project as production, rewrites /api/**
 * to the same `api` function, and client/src/lib/firebase.ts silently
 * defaults projectId to the production project when build env vars are
 * absent. So a staging deploy can look like a safe sandbox while every
 * read and write hits production data. There is no separate staging
 * backend to point at yet — until one exists, the honest guard is a
 * loud, persistent banner whenever a staging-looking host is wired to
 * the production Firebase project, so nobody write-tests there
 * believing it is isolated.
 */

export const PRODUCTION_FIREBASE_PROJECT_ID = 'skyelineos';

export type EnvironmentAssessment =
  | { kind: 'production' }
  | { kind: 'development' }
  | { kind: 'staging'; pointsAtProduction: boolean; message: string };

export function isStagingHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host.includes('staging');
}

export function assessEnvironment(input: {
  hostname: string;
  firebaseProjectId: string | undefined | null;
}): EnvironmentAssessment {
  const host = (input.hostname || '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '') {
    return { kind: 'development' };
  }
  if (!isStagingHostname(host)) {
    return { kind: 'production' };
  }
  const pointsAtProduction =
    !input.firebaseProjectId || input.firebaseProjectId === PRODUCTION_FIREBASE_PROJECT_ID;
  return {
    kind: 'staging',
    pointsAtProduction,
    message: pointsAtProduction
      ? 'STAGING SITE — CONNECTED TO PRODUCTION DATA. This staging address uses the live SkyelineOS database and API. Anything you create, edit, or delete here is real. Do not use it for testing writes.'
      : 'Staging site — connected to a non-production backend.',
  };
}
