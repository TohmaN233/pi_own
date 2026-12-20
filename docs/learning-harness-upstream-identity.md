# Learning Harness upstream identity

This file records the immutable source baselines and the current downstream integrations.

## Repository role

`TohmaN233/pi_own` is the **umbrella/core repository**, based on Pi monorepo commit `853a80d26c90a14c1886f0ebb8ffaae133ca2185`, with explicit downstream additions. The source core baseline remains 0.84.4; the Web application independently consumes Pi SDK 1.0.4.

That differs from the directory shape proposed in the planning document, which assumed a Pi Web fork as the product repository. The implementation rule is:

1. Keep Pi's Agent loop, provider layer, session format, queueing, retry, compaction, and tool loop native.
2. Put new deterministic Harness logic in new packages instead of modifying Pi runtime internals unless a later integration proves a thin hook is required.
3. Pi Web is now reproducibly vendored under `apps/pi-web`; keep downstream changes in the Harness routes, client, and component boundaries documented in `docs/pi-web-upstream-map.md`.
4. Treat Pi Web `v0.10.0` / `6fcd7d44981ab51a21d6cd6eb06d361d0e3d3068` as the current immutable frontend baseline (tree `ab7cdc0d41ea3412a9e5303fe2023527cde92536`). `docs/pi-web-upstream-manifest.json` records the exact upstream blobs; omitted demo and retired builtin subagent files are explicitly listed in the downstream identity.
5. Treat YN Translation Workshop `419dc457a8a4bccd2c6ce0f0d5f29faa68668c8c` as an architecture reference, never as a runtime dependency.

The machine-readable copy is `docs/learning-harness-upstream-identity.json`, checked by `scripts/learning-harness-baseline.test.mjs`. Every retained upstream file is either unchanged or has its downstream hash recorded. The Web runtime is split between native `lib/rpc-manager-base.ts` and the Mode Pack overlay in `lib/rpc-manager.ts`. Course and Study packages, Workflow cards, G-drive runtime storage, native Host plugins and TeX/PDF editing remain downstream integrations. Pi SDK stays at 1.0.4; Next.js and eslint-config-next are pinned to 16.3.8. See `docs/PI_WEB_UPSTREAM_SYNC.zh-CN.md` for the 0.10.0 merge decisions.
