/**
 * Custom Jest environment: jsdom + Node's built-in fetch globals.
 *
 * Why: importing `firebase/auth` in a test pulls the @firebase/auth Node
 * build, whose platform_node entry references the global `fetch` at module
 * load. fetch is undefined under jsdom, so the listener-lifecycle suite
 * died at import with `ReferenceError: fetch is not defined` and zero
 * tests executed (first CI run, draft PR #129, Dec 12, 2026).
 *
 * First fix attempt polyfilled fetch from node-fetch in a setup file —
 * that failed too: node-fetch v3 is ESM-only and Jest's CommonJS runtime
 * cannot require() it (SyntaxError: Cannot use import statement outside
 * a module), which also broke the previously-passing identity suite.
 *
 * This environment file runs in the Node context, where Node 22's
 * built-in fetch/Headers/Request/Response exist, and copies them into
 * the jsdom sandbox global before any test file loads. No new
 * dependency, no ESM/CJS clash. TextEncoder/TextDecoder and
 * FormData/Blob/File are filled only where jsdom lacks them.
 */
const JsdomEnvironmentModule = require('jest-environment-jsdom');
const BaseEnvironment =
  JsdomEnvironmentModule.TestEnvironment ||
  JsdomEnvironmentModule.default ||
  JsdomEnvironmentModule;

class FetchJsdomEnvironment extends BaseEnvironment {
  constructor(config, context) {
    super(config, context);
    this.global.fetch = fetch;
    this.global.Headers = Headers;
    this.global.Request = Request;
    this.global.Response = Response;
    if (typeof this.global.TextEncoder === 'undefined') {
      this.global.TextEncoder = TextEncoder;
    }
    if (typeof this.global.TextDecoder === 'undefined') {
      this.global.TextDecoder = TextDecoder;
    }
    if (typeof this.global.FormData === 'undefined' && typeof FormData !== 'undefined') {
      this.global.FormData = FormData;
    }
    if (typeof this.global.Blob === 'undefined' && typeof Blob !== 'undefined') {
      this.global.Blob = Blob;
    }
    if (typeof this.global.File === 'undefined' && typeof File !== 'undefined') {
      this.global.File = File;
    }
  }
}

module.exports = FetchJsdomEnvironment;
