# Bundled plugin roots across execution views

`PluginIndex` now persists the canonical physical plugin root plus
`piOwnBundledOrigin` (`format`, exact package content hash, prepared-index folder,
upstream digest). Its in-memory entries use the current short execution view.
The pinned `plugin-index.js` overlay calls the provider's `loadStoreIndex` and
`persistStoreIndex`; all writes use the same projection, including later plugin
index saves. The immutable prepared index is the metadata authority. Complete
entry metadata, plugin id/version and digest must agree before rebinding.

Before normal Host gateway startup authorization, call:

```js
await daemon.prepareBundledPluginStore({
  assertCurrent() { /* synchronously validate owner/package generation */ },
  // Optional, Host-only proof retained independently of plugin-store/index.json:
  legacySources: [{ packageContentHash, bundledDirectory: oldLogicalPluginsRoot }],
});
```

`assertCurrent` is mandatory and synchronous on the service API. It runs at
entry and immediately before synchronous atomic replacement, without an
intervening await. Revocation preserves the original index. Preparation rejects
concurrent acquire; a live Worker may validate an already canonical index but
cannot request a rewrite. The Host must still perform normal gateway startup
authorization afterwards. This method does not authorize projects or plugins.

The service authenticates only `sourceRoot/pi-own-bundled-plugins.json` through
`invokeSynchronous("integrity.lookup", [{ packageContentHash, path }],
{ activeSessionIds: [] })`. File identity changes invalidate its cached bytes;
the bounded bytes are hashed against that exact declaration. Index and origins
JSON are also cached by identity. There is no package, project or dependency
scan. The additional runtime sidecar is `bundled-plugin-store.mjs`; the updated
`build-bundled-index-overlay.mjs` must be reapplied during staging and its source
included in the build receipt.

Legacy records without provenance are rebound only if their existing root
resolves to the authenticated physical bundle, is already its exact physical
root, or an independent Host proof identifies the same package and old source.
A disappeared path, a familiar temporary directory name, matching metadata, or
absence of an external origins record alone never proves bundled source.
Unconfirmed records produce `BUNDLED_PLUGIN_STORE_UNCONFIRMED` with per-plugin
diagnostics and leave the original file unchanged. The existing failed smoke
fixture has no independent provenance; it requires explicit Host recovery
evidence and cannot be silently migrated. A package change likewise requires
explicit provenance migration; markers from another package are rejected.

Explicit external origins are retained; their plugin ids are excluded from
automatic bundled replacement. A conflicting bundled marker is rejected.
Malformed origins are errors, not empty defaults. A same-id external replacement
without an origins record is conservatively rejected rather than classified as
bundled. Plugin-source installation ordering needs a separate explicit source
transaction if such replacements must be supported before origins are written.

Preparation uses an in-process per-store queue, exact file identity checks, an
exclusive temporary file, fsync, and atomic replacement. It does not provide an
OS-wide daemon lock or stop a same-account attacker swapping paths between
native filesystem operations. Concurrent independent Host processes writing the
same mode-data remain outside this helper's guarantee. No stale lock file is
introduced. Tests prove the real pinned PluginServices restart after destroying
its first junction, plus metadata/source conflicts and Host revocation; they do
not replace a full packaged Host startup/restart acceptance run.
