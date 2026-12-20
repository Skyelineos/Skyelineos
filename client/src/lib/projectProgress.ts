// Wave 25-B: honest project progress.
//
// A project with no progress on file used to render a fabricated 0%
// everywhere (`project.progress ?? 0`, `completionPercentage || 0`).
// Unknown is not zero: 0% is a real measurement (work tracked, none
// done), while a missing/invalid value means nobody has set or computed
// progress yet and must render as not-set.

/** A finite 0–100 number is known progress; anything else is unknown. */
export function knownProgress(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0 || value > 100) return null;
  return value;
}

/** "42%" for known progress (including a real 0%), "Not set" otherwise. */
export function formatProgress(value: unknown): string {
  const known = knownProgress(value);
  return known === null ? 'Not set' : `${Math.round(known)}%`;
}

/** Bar width: unknown renders an empty bar (pair with formatProgress). */
export function progressBarValue(value: unknown): number {
  return knownProgress(value) ?? 0;
}
