/**
 * Jest setup — polyfill globals the jsdom environment does not provide.
 *
 * `fetch` is undefined under jsdom (proven Dec 8, 2026 — SKY-003 fixes
 * round; the emulatorHttp test utils use node:http for this reason). But
 * importing `firebase/auth` in a test pulls the @firebase/auth Node build,
 * whose platform_node entry references the global `fetch` at module load
 * and dies with `ReferenceError: fetch is not defined` before any test
 * runs (proven Dec 12, 2026 — first CI run of the listener-lifecycle
 * suite on draft PR #129: emulators started, zero tests executed).
 *
 * node-fetch is already a dependency; Node 22 (CI) can require() it.
 * Only fill globals that are missing, so the identity suite and any
 * future suite are unaffected where jsdom already provides them.
 */
if (typeof globalThis.fetch === 'undefined') {
  const nodeFetch = require('node-fetch');
  globalThis.fetch = nodeFetch.default || nodeFetch;
  if (typeof globalThis.Headers === 'undefined') {
    globalThis.Headers = nodeFetch.Headers;
  }
  if (typeof globalThis.Request === 'undefined') {
    globalThis.Request = nodeFetch.Request;
  }
  if (typeof globalThis.Response === 'undefined') {
    globalThis.Response = nodeFetch.Response;
  }
}

if (typeof globalThis.TextEncoder === 'undefined') {
  const { TextEncoder, TextDecoder } = require('node:util');
  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;
}
