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
 * setImmediate/clearImmediate (needed by grpc-js inside the Firestore
 * Node build) and a guard for Buffer are filled the same way. See the
 * comments in the constructor.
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

    // setImmediate / clearImmediate: jest-environment-jsdom deliberately
    // strips these (browsers don't have them), but the Firestore Node build
    // talks to the emulator over @grpc/grpc-js, which schedules work with
    // setImmediate. CI run 5 on draft PR #129: emulators up, the real
    // SignoffQueueCard rendered, then grpc-js threw `ReferenceError:
    // setImmediate is not defined` (DnsResolver.startResolution,
    // resolver-dns.ts), the listener never delivered docs and the test
    // timed out waiting for '+ 92 more'. Filled only where missing. The
    // suite uses no fake timers, so real Node timers are what it needs.
    // Side effect (acceptable): React's scheduler prefers setImmediate when
    // present, same as under jest-environment-node.
    if (typeof this.global.setImmediate === 'undefined') {
      this.global.setImmediate = setImmediate;
    }
    if (typeof this.global.clearImmediate === 'undefined') {
      this.global.clearImmediate = clearImmediate;
    }

    // Buffer: grpc-js and protobufjs use the global Buffer for every frame.
    // jest-environment-jsdom has historically installed it already, so this
    // is expected to be a no-op — it is a guard so a Jest upgrade that
    // drops it fails loudly in our own code, not deep inside gRPC.
    if (typeof this.global.Buffer === 'undefined') {
      this.global.Buffer = Buffer;
    }

    // Audited and deliberately NOT injected:
    // - queueMicrotask, performance, URL/URLSearchParams, atob/btoa,
    //   AbortController/AbortSignal, Event/EventTarget, WebSocket, crypto
    //   (getRandomValues): jsdom 26 provides these. Replacing them with
    //   Node's versions would mix realms (e.g. a Node AbortSignal handed
    //   to a jsdom EventTarget) and could break DOM-dependent tests.
    //   Firestore's Node build uses gRPC rather than WebSocket and pulls
    //   randomness from require('crypto'), not the global.
    // - structuredClone, MessageChannel/MessagePort, BroadcastChannel:
    //   jsdom lacks them, but nothing in the failure trail needs them.
    //   BroadcastChannel is only used by browser builds of Auth, and React
    //   falls back from MessageChannel (and now uses setImmediate anyway).
    //   Node's MessagePort also keeps the event loop alive, which can hang
    //   Jest at exit. Add one only when CI shows a ReferenceError for it.
  }
}

module.exports = FetchJsdomEnvironment;
