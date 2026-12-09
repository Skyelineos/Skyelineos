/**
 * Jest config — SkyelineOS (first test files: SKY-004 listener-loop regression).
 *
 * Runner: ts-jest (CJS transform) + jsdom. The repo has zero test files
 * before this; jest 30, ts-jest, jsdom and @testing-library/react were
 * already in package.json dependencies with no config and no `test` script.
 *
 * Notes:
 * - `testMatch` only picks up `__tests__/*.test.tsx` under client/src, so
 *   the e2e node-runner scripts (scripts/e2e) are untouched.
 * - Test files use explicit `import ... from '@jest/globals'` (no ambient
 *   jest globals) so root `tsc` (`npm run check`) still typechecks them —
 *   root tsconfig excludes test.ts files but NOT test.tsx files.
 * - The read-budget test needs the Firestore + Auth emulators running
 *   (see `test:listener-budget`); the identity test needs none.
 *
 * @type {import('jest').Config}
 */
module.exports = {
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/client/src'],
  testMatch: ['**/__tests__/**/*.test.tsx'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/client/src/$1',
    '^@shared/(.*)$': '<rootDir>/shared/$1',
  },
  transform: {
    '^.+\\.tsx?$': [
      'ts-jest',
      { tsconfig: '<rootDir>/tsconfig.json', isolatedModules: true },
    ],
  },
};
