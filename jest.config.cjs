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
 * - ts-jest points at `tsconfig.jest.json`, NOT the root tsconfig: the root
 *   sets `"jsx": "preserve"`, which makes ts-jest emit JSX unchanged and
 *   Jest dies with `SyntaxError: Unexpected token '<'` before any assertion
 *   runs (proven Dec 8, 2026 — SKY-003 fixes round). The jest tsconfig
 *   overrides only `jsx: react-jsx` (and carries `isolatedModules`, which
 *   ts-jest 29 wants in the tsconfig, not the transform options). The root
 *   tsconfig is untouched, so `npm run check` and Vite behave exactly as
 *   before.
 * - The listener-lifecycle test needs the Firestore + Auth emulators running
 *   (see `test:listener-lifecycle`); the identity test needs none.
 *
 * @type {import('jest').Config}
 */
module.exports = {
  testEnvironment: 'jsdom',
  // Polyfills fetch/TextEncoder for jsdom — importing firebase/auth in a
  // test otherwise dies at module load (see jest.setup.cjs).
  setupFiles: ['<rootDir>/jest.setup.cjs'],
  roots: ['<rootDir>/client/src'],
  testMatch: ['**/__tests__/**/*.test.tsx'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/client/src/$1',
    '^@shared/(.*)$': '<rootDir>/shared/$1',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }],
  },
};
