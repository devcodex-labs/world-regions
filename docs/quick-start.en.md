# English quick start

Use Node.js 24.15.0 or a later release in the Node 24 line. Install the package from your application directory.

```sh
npm install @devcodex/world-regions@1.0.4
```

The [English README](../README.en.md) also covers installation from a local tarball, the ESM walkthrough, CommonJS and TypeScript examples, and the SQLite configuration.

A fresh offline database can look up bundled country IDs and search countries. Other scopes need data saved by an earlier online lookup. The default 10-second budget includes upstream requests, retries, and queue time. For frequently used scopes, reuse an instance and preload those scopes during an online window. Measure cold lookups, cache hits, and process restarts separately.

Pass `nextCursor` with the same scope, language, order, and page size. Use `refresh: true` on the first page of a manual refresh and omit it on continuation. Rechecking a saved range can invalidate its old cursor. A larger explicit `timeoutMs` can give a slow WDQS lookup more time while preserving the total deadline. Temporary Wikidata search saturation can return retryable `UPSTREAM_UNAVAILABLE`.

Scoped online enumeration follows up to five administrative edges. A detected deeper branch returns `SCOPE_TOO_BROAD`. Narrow the ancestor scope or search by name and verify the candidate's full path.

The [local demo](../examples/server.mjs) listens on `127.0.0.1:3000`. Its order flow uses China as the example scope. Use your application's authorization and persistence for a production integration.
