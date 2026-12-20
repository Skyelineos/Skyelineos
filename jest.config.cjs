/**
 * Jest config — SkyelineOS (first test files: SKY-004 listener-loop regression).
 *
 * Runner: ts-jest (CJS transform) + jsdom. The repo has zero test files
 * before this; jest 30, ts-jest, jsdom and @testing-library/react were
 * already in package.json dependencies with no config and no `test` script.
 *
 * Notes:
 * - `testMatch` picks up `__tests__/*.test.ts(x)` under client/src, so
 *   the e2e node-runner scripts (scripts/e2e) are untouched. (Wave29
 *   widened .tsx-only to .ts(x) for importCsv.test.ts — no .test.ts
 *   files existed before, so nothing else starts running.)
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
  // jsdom + Node's built-in fetch globals — importing firebase/auth in a
  // test otherwise dies at module load (see jest.environment.cjs).
  testEnvironment: '<rootDir>/jest.environment.cjs',
  // Resolve packages to their CommonJS builds. Under jsdom defaults Jest
  // picked wouter's ESM build (esm/index.js) and its CJS runtime died on
  // the import syntax at SignoffQueueCard load — zero tests executed
  // (CI run 3 on draft PR #129, Dec 12, 2026). 'require'/'node'
  // conditions make the resolver prefer CJS entries across the import
  // graph (wouter, lucide-react, radix, clsx, ...) instead of fixing
  // one package per CI run.
  testEnvironmentOptions: {
    customExportConditions: ['require', 'node', 'default'],
  },
  roots: ['<rootDir>/client/src'],
  testMatch: ['**/__tests__/**/*.test.ts?(x)'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/client/src/$1',
    '^@shared/(.*)$': '<rootDir>/shared/$1',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }],
    // wouter 3.3.5 is ESM-only (exports default -> esm/index.js, no CJS
    // build exists — proven by CI run 4 on draft PR #129, where a mapper
    // to cjs/index.js failed to locate the module). Let ts-jest transform
    // its JS to CJS instead; regexparam (its dep) ships a require build.
    '^.+\\.jsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }],
  },
  transformIgnorePatterns: ['/node_modules/(?!(wouter)/)'],
};
