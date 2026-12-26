/**
 * Staging-vs-production environment guard (QA wave 2C, Dec 17 2026).
 *
 * skyelineos-staging is a SEPARATE Firebase project (Dec 13, 2026;
 * Blaze on the same billing account, staging-only deploy identities).
 * But client/src/lib/firebase.ts defaults projectId to production
 * when build env vars are absent, so a misbuilt staging bundle can
 * still hit production data. The honest guard is a
 * loud, persistent banner whenever a non-production host is wired to
 * the production Firebase project, so nobody write-tests there
 * believing it is isolated.
 *
 * Detection is an allowlist (Claude check, Dec 17): only the known
 * production hosts (DEPLOY.md / setup-runbook: skyelineos.web.app)
 * and localhost are quiet. Any other host — staging site, preview
 * channel (skyelineos--*.web.app), stg/test/dev subdomain — connected
 * to the production project gets the red warning. If a custom
 * production domain is adopted, add it to PRODUCTION_HOSTS in the
 * same change.
 */

export const PRODUCTION_FIREBASE_PROJECT_ID = 'skyelineos';

export const PRODUCTION_HOSTS = ['skyelineos.web.app', 'skyelineos.firebaseapp.com'];

export type EnvironmentAssessment =
  | { kind: 'production' }
  | { kind: 'development' }
  | { kind: 'staging'; pointsAtProduction: boolean; message: string };

export function assessEnvironment(input: {
  hostname: string;
  firebaseProjectId: string | undefined | null;
}): EnvironmentAssessment {
  const host = (input.hostname || '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '') {
    return { kind: 'development' };
  }
  if (PRODUCTION_HOSTS.includes(host)) {
    return { kind: 'production' };
  }
  const pointsAtProduction =
    !input.firebaseProjectId || input.firebaseProjectId === PRODUCTION_FIREBASE_PROJECT_ID;
  return {
    kind: 'staging',
    pointsAtProduction,
    message: pointsAtProduction
      ? 'STAGING SITE — CONNECTED TO PRODUCTION DATA. This address is not the production site, but it uses the live SkyelineOS database and API. Anything you create, edit, or delete here is real. Do not use it for testing writes.'
      : 'Staging site — connected to a non-production backend.',
  };
}
