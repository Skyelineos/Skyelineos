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
  roots: ['<rootDir>/functions/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/functions/tsconfig.jest.json' }],
  },
};
