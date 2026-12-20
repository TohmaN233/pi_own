# Pi Web upstream map

Frozen upstream: `agegr/pi-web` v0.17.0 at `174bff967807cdb59abb0204198d3d7cc19c862d`.

The application tree is integrated under `apps/pi-web`. `docs/pi-web-upstream-manifest.json` records the complete upstream Git tree. Omitted demo files, upstream automation and the retired builtin subagent scheduler are explicitly recorded as downstream removals. The baseline test verifies every retained file and requires all downstream modifications to be named explicitly.

## Retained directly

- Native Pi `AgentSession` creation and registry in `lib/rpc-manager-base.ts`, with the Mode Pack overlay in `lib/rpc-manager.ts`.
- Pi JSONL session browsing, restoration, branching, and export.
- Agent command transport and SSE reconnection.
- Provider/model, native MCP configuration and OAuth, Codemode preferences, embedded terminal, plugin, Skill, file, worktree, Markdown, KaTeX, Mermaid, and PWA behavior.

## Thin adaptations to upstream files

- `app/layout.tsx` uses the existing local monospace fallback stack instead of build-time Google Fonts fetching. `app/offline-font.test.mjs` guards offline builds; no font files are bundled and the upstream manifest is unchanged.

- `app/page.tsx` mounts the Learning Harness shell around the native `AppShell`.
- Pi agent routes bind or reconcile Harness metadata before a model command and on SSE restoration; fork/clone recovery validates arbitrary copied binding ancestry and only re-adopts from an exact durable ancestor. A direct empty fork is the sole exception: the privileged adapter first verifies that its JSONL header names the supplied parent exactly.
- `lib/rpc-manager-base.ts` materializes direct empty fork headers and preserves the SDK-native lifecycle. `lib/rpc-manager.ts` owns the Mode Pack overlay, course grounding and current tool selection. Native MCP is prepared before prompts only for eligible sessions; its read-only policy uses the current Mode Pack selection rather than stale generic transcript pins. Scoped course/Study workflow children retain their existing MCP policy. The overlay gates only grounded assistant output; user messages and tool execution progress remain on the native transport.
- `components/SessionSidebar.tsx` invalidates stale running-session polling responses by generation instead of aborting normal development-mode fetches, which Next reported as an issue during StrictMode cleanup. `components/SessionSidebar.test.mjs` guards that polling boundary.
- Source-inspection tests normalize CRLF where necessary, and React fixtures import the same explicit module identity as production. Filesystem and MCP tests isolate the effective Windows home, use directory junctions for directory-link fixtures, and quote shell paths. The terminal lease tests wait for the real asynchronous Windows ConPTY startup before advancing fake timers.
- `next.config.ts`, its tracing contract test, and `tsconfig.json` allow the vendored app to consume typed Harness source packages from the repository root.
- `package.json` retains course archive/PDF/plugin dependencies and newer Pi SDK 1.0.4, with Next 16.3.8 and upstream xterm/node-pty terminal dependencies. Standalone compilation remains a Host tool and the sole general subagent scheduler remains Host-owned pi-subagents.
- `lib/directory-browser.ts` and `lib/file-access.ts` resolve the host home directory through `lib/runtime-home.ts` at runtime. Static file tracing previously traversed the Windows user's unrelated files and exhausted the build heap; `lib/runtime-home.test.mjs` runs the actual Next file tracer against a private-home fixture to guard the boundary.
- `app/api/sessions/[id]/export/route.ts` leaves the SDK's absolute exporter URL as a native runtime import with `webpackIgnore`, preserving the CLI fallback without generating an unresolved Webpack dependency context.

## Downstream additions

- `components/harness/*`: course switcher, Student Learn snapshot identity, course import, clickable Source Inspector, shared Timeline, and bound-session Practice panel.
- `app/api/harness/*`: typed local course, status, search, source, Timeline, and Practice endpoints. Practice keeps public DTOs allowlisted and returns private solution text only from its one-use `practice/solution` POST response; all Practice responses are `private, no-store`. Shared status mapping keeps validation and scope errors in the 4xx range, while Harness persistence, SQLite/unknown operational failures, and extractor configuration/spawn/stdout/stderr/cleanup/timeout failures are logged and returned as 500; validated size budgets return 413.
- `lib/harness-server.ts`: one process-wide SQLite composition root plus Pi JSONL reconciliation and child-session inheritance adapter. Failed inheritance or failed new-session course binding shuts down only the new wrapper, discards only its new JSONL, and invalidates its path/list caches.
- `lib/harness-course-import.ts`: wire-bounded and decompression-bounded ZIP/PDF/text/code/notebook import classification; the Course Host bounds PDF input/stdout/stderr/time plus extracted-text, course-text, and span expansion.
- `lib/harness-client.ts`: browser API types and fetch helpers.
- `lib/learning-harness-extension.ts`: the per-session Pi inline extension that injects a Grounding Packet, accepts structured claims through `submit_grounded_answer`, and replaces only a receipt-backed final assistant message. The extension and wrapper keep Pi's one AgentSession, tool loop, JSONL, and SSE registry.

## Deliberate boundary

The integration does not add a second transcript, agent loop, retry queue, or SSE registry. Pi Web still owns browser transport and Pi still owns `AgentSession` plus the JSONL transcript. Harness state contains course, profile, learning, and validation state together with references written into Pi custom entries. This is an audited vertical slice, not a complete Learning Harness V1.
