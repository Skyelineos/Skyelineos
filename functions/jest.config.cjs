/**
 * Jest config — functions-side tests (SKY-003 fixes round).
 *
 * Node environment (no jsdom: server code). Only the functions tree is in
 * scope; the client tests live under the root jest.config.cjs. Run:
 * `npm run test:bids-security`. The functions `tsc` build also typechecks
 * these files (functions/tsconfig.json includes src/**), so keep the test
 * code type-clean — no ambient jest globals (explicit @jest/globals
 * imports only).
 *
 * @type {import('jest').Config}
 */
module.exports = {
  testEnvironment: 'node',
  // SKY-003 round 3 (Claude D1, ChatGPT 2c109b1 — same defect, two
  // reviewers): Jest resolves <rootDir> to the directory containing THIS
  // config file, i.e. functions/ — so '<rootDir>/functions/src' pointed
  // at functions/functions/src, which does not exist, and the
  // test:bids-security step failed before running a single test. The
  // paths below are relative to functions/ itself.
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }],
  },
};
