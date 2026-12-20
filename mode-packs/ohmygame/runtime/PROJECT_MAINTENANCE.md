# Project checkpoint maintenance — runtime protocol and Host integration

`project-maintenance.mjs` supplies the Host authority and asynchronous transport.
The daemon service and Worker import it, the staging composition includes
the runtime sidecar and maintenance overlay, and the production Host (`apps/pi-web/lib/ohmygame-session-broker.ts`, `ohmygame-session-broker-host.ts`, and `ohmygame-runtime-host.ts`) wires the writer-coverage fence, completed-run proof, full-inventory project authorization, cross-restart unresolved fence restoration, and durable SQLite CAS receipt writer (`writeMaintenanceReceipt`).
When any owner record is unverified, a writer barrier is held, or a prior receipt is unresolved, cleanup fails closed, logs an explicit diagnostic, and retains snapshots.

Service configuration is optional and remains disabled until all writers are
covered:

```js
projectMaintenance: {
  packageContentHash,
  assertWriterCoverage({projectId, workerGeneration}) { /* synchronous or throw */ },
  async proveCompletedRun({binding,turnId,session,context}) {
    // Verify the consumed Host input and actual persisted checkpoint/turn-end.
    return {proofId, assertCurrent() { /* synchronous */ }};
  },
  authorizeProject, writeReceipt,
}
```

The service first matches an exact consumed execution and finalization ticket;
the Host callback then proves durable completion. A Worker-reported callback is
insufficient. `binding` is `{sessionId,projectId,conversationId}` and `context`
has the exact owner and `admissionKind:"finalization"`. The proof must also
establish that all other admitted project runs have reached closure before
allowing the project-wide prune; the originating turn alone cannot prove idle.
`assertWriterCoverage` must throw until every writer below actually shares the
barrier, including direct Host and Worker-local paths. It is rechecked throughout
the lease. `service.getProjectMaintenanceAuthority()` is Host-only;
`service.withProjectReferenceMutation(projectId,work)` exposes the common gate.
The service wraps its broker manager append/branch/navigation operations and
mutating conversation RPCs, but that does not cover every SDK or plugin writer.

Staging applies `adaptOhMyGameMaintenanceSources({app,agent,checkpoints})`
from `build-maintenance-overlay.mjs` after existing conversation/admission/
background transforms. It returns those three compiled sources, never modifies
the pinned input, rejects duplicate/changed anchors, and is included in
the build receipt. `project-maintenance.mjs` is included in runtime sidecars
and the package integrity manifest. The overlay carries the source turn to cleanup,
replaces the conversation-wide scanner with Host claim references, guards each
object removal and PRUNED marker, and forbids cross-claim pending-prune sharing.

The pinned upstream `AgentManager.#finishRun` still knows the conversation and
turn, but `onRunCompleted` currently receives only the project. Its detached
`pruneCheckpoints` scans every conversation and plugin-write history.
`CheckpointStore.prune` checks `proceed` once, then deletes many objects and
writes `PRUNED_FILE`. A conversation finalization ticket cannot authorize that
project-wide scan, and a request RPC counter cannot cover the detached prune.

## Host construction and exact authorization

```js
const authority = createProjectMaintenanceAuthority({
  workerGeneration, packageContentHash,
  authorizeProject, writeReceipt, logger,
  lifetimeMs: 120000, drainTimeoutMs: 10000,
});
```

`authorizeProject({projectId,workerGeneration,packageContentHash,run,signal})`
must acquire a real Host project/reference lease and return:

```js
{
  projectId, inventoryRevision,
  // Complete authoritative durable inventory, including every owner,
  // archived/imported conversations, and non-open Host sessions:
  inventory: [{ownerSessionId,conversationId,piSessionId,
               authorizationRevision,state: "active" /* or "archived" */}],
  grants: [{ownerSessionId,conversationId,piSessionId,authorizationRevision,
            assertCurrent() {}, async readReferences() { return [oid]; }}],
  assertCurrent() {},
  async readProjectReferences() { return [oid]; }, // includes pluginWrites
  async release() {},
}
```

The Host derives inventory from its durable binding index, never the requesting
owner's visible subset or Worker input. `inventoryRevision` and all synchronous
assertions must continue proving complete coverage while the lease exists.
Unknown owner, pending deletion, unverified ledger or missing grant must reject.
An equal-size but different grant list also rejects. `readReferences` reads all
branches of the exact Host Pi ledger. The coordinator limits each result and
their union to `maxReferences` (default 1,000,000), validates 40-character Git
object IDs, and never starts deletion until every grant and plugin-write scan
has succeeded. Parent/child reachability remains the checkpoint engine's job;
the coordinator's direct-root check does not replace tree/blob reachability.

`writeReceipt(payload)` is a Host-only **durable journal CAS writer**, not a
Worker acknowledgment. It must persist/fsync each exact claim and monotonically
increasing sequence before returning `{...payload,receiptId,durable:true}`.
Payload fields are `format`, `workerGeneration`, `packageContentHash`, `claimId`,
`projectId`, `ownerSessionId`, `conversationId`, `turnId`, `inventoryRevision`,
`phase`, `sequence`, `referencesHash`, `removals`, `marker`, `error`, `outcome`,
and `recovery`.
`removals` contains `{objectId,state:"unconfirmed"|"removed"}`. `marker` is
`null`, `"unconfirmed"`, or `"written"`. Journal phases:
`prepared`, `removal-intent`, `removal-confirmed`, `completed`, `failed-safe`,
`unconfirmed`, `marker-intent`, `marker-confirmed`, `released`, `resolved`.
`outcome` starts as null and becomes `"completed"` or `"failed-safe"` when that
work outcome is confirmed; it remains unchanged thereafter. `recovery` is null
except on `resolved`, where it is `{receiptId,resolution:"restored"|"committed"}`
for the Host's independently durable recovery proof. Every removal intent is acknowledged durably before filesystem
work. A changed/missing receipt leaves the project fenced. The writer must
preserve the earlier intent if a later receipt fails; no last-write-wins replay.
Persisted recovery diagnostics remain permitted after the owner is revoked,
because they cannot authorize new reads, input, or removals.

## Run, cleanup and project deletion

1. Host registers a real admitted run with
   `registerRun({ownerSessionId,projectId,conversationId,turnId,assertCurrent})`.
   This returns an opaque Host handle. Do not expose it or registration RPC to
   the Worker. `completeRun(handle,{status})` runs only after actual checkpoint
   and turn-end closure. Only status `completed` is cleanup-eligible.
2. `begin(handle)` consumes that completion once and returns
   `{ticket,claimId,projectId,workerGeneration}`. Other active project runs block
   maintenance. A project barrier is installed before waiting for existing
   reference writers or acquiring the complete inventory. The originating HTTP
   request need not remain open. A consumed claim is never a new run permit.
3. `references(ticket)` performs the single all-owner and plugin scan.
   `withDeletion(ticket,objectId,remove)` surrounds **each** removal with all
   owner checks, durable intent and confirmation. The Host-supplied `remove`
   receives `{projectId,objectId,claimId,signal}` and must restrict filesystem
   effects to the exact authenticated physical checkpoint store. Never accept
   a Worker-supplied path or caller-supplied deletion callback over RPC.
4. `finish(ticket)` writes `completed`, releases the real Host authorization,
   writes durable `released`, then unlocks the internal project barrier. Neither
   `completed` nor external release alone proves full closure. Safe scan failure
   similarly writes `failed-safe`, releases, then writes `released`. Release
   failure or post-commit revocation retains exact `unconfirmed` and the barrier.
   The upstream `PRUNED_FILE` marker must also be checked and
   written inside this lease, only after successful prune work; an unauthorized
   scan must not write it. Do not share the upstream `#prunes` pending promise
   across different claim IDs. The new build overlay enforces these boundaries.
5. Every possible reference-adding writer uses
   `withReferenceMutation(projectId,work)`: branch/import/unarchive/restore,
   manager appends/branch changes, checkpoint-turn metadata, and plugin history
   or Undo writes. This is required beyond gateway routes, including direct Host
   wrapper input, background callbacks and SDK extensions. No ALS nesting bypass
   is allowed. A rejected writer is conservatively fenced until
   `recoverReferenceMutation(projectId,mutationId,verify)` proves quiescence.
6. Project deletion first calls `fenceProject(projectId)`, preventing new runs,
   maintenance and reference mutations. It then drains real owner bindings and
   calls `waitForProjectDrain(handle)`. This waits for active registered runs,
   existing reference writers, the entire cleanup and receipt/release. Timeout
   retains the fence. `resumeProject(handle)` requires confirmed drain.

The asynchronous Worker transport routes `begin/references/per-object-delete/
marker/finish` through this Host authority. The service validates its consumed
execution and Host proof before creating the completed-run handle. It does not
accept an arbitrary owner/project/turn tuple as completion evidence. Existing
request/finalization admissions stay narrow. Same-Worker
plugins able to steal a live bearer ticket or bypass ordinary filesystem calls
are still inside the trusted runtime boundary; this module is not a sandbox.

## Interruption and restart

Before any deletion, failed authorization or scan releases safely, leaves all
objects intact, and emits an explicit failure. Once removal begins, even a
rejected filesystem operation may have changed storage. `cancel(ticket)` stops
new operations but does not release an in-flight or uncertain operation. The
remaining objects are retained. `status()` exposes exact uncertain object IDs;
the durable journal retains the same evidence. There is no successful final
prune receipt on failure. Authorization failure before marker work prevents its
write. If revocation or I/O failure occurs during the marker write itself, its
result is uncertain and the project remains fenced; the marker is not treated
as a closure receipt and must be reconciled before future work.

`recover(ticket,verify)` needs an operation that has actually stopped and a Host
verifier returning `{claimId,projectId,quiescent:true,durable:true,receiptId,
resolution:"restored"|"committed"}`. Verification must reconcile every removal
against the actual store and prove the original writer/Worker can no longer
mutate it. A timeout or Worker exit event alone is insufficient.

The same Host recovery is available by `recoverClaim(claimId,verify)`; it finds
the private ticket without returning it to the Worker. This is necessary when
the first `prepared` write failed and `begin()` never returned a ticket.
After verification, the coordinator copies the last durable ledger, marker,
reference hash, original error and outcome unchanged, confirms an idempotent
real authorization release, writes `resolved`, then unlocks. Resolved rows may
retain historically uncertain removal states; the independent recovery receipt
resolves them instead of rewriting the original evidence.

A failed/mismatched writer reply leaves `pendingReceipt` as the exact attempted
payload and prevents replacing that sequence with different diagnostics.
The verifier receives both `receipt` (last confirmed) and `pendingReceipt`.
After proving the SQLite writer transaction quiescent, it must return
`latestReceipt` equal to the exact pending durable acknowledgment, or the exact
previous durable acknowledgment/null proving the attempted step did not commit.
Only then may sequence advance. A proven committed `released`/`resolved` step
after actual release permits internal unlock without rewriting that terminal
step. Otherwise recovery writes `resolved` at the established latest sequence+1.
No timeout establishes whether COMMIT happened.

If the initial prepared transaction did not commit and no row exists, Host-only
recovery may create sequence 1 `resolved`: referencesHash, marker and outcome
are null, removals is empty, error retains the original in-memory failure, and
recovery carries the independently durable proof. No scan or removal occurred.

On Host restart, authenticate outstanding journal records before admitting any
project work, then call `restoreProjectFence(receipt,verifySource)`; its verifier
is synchronous and must return true only for a Host-authenticated journal.
Old Worker tickets are not imported. `resolveRestoredFence(handle,verify)` needs
the exact original claim, project and `sourceWorkerGeneration`, durable recovery
receipt and quiescence proof. It can reconcile a prior package generation
without granting that old package any execution rights. This module supplies
the fence seam, not a persistent store, process-identity verifier, or automatic
recovery loader. Those remain Host integration requirements.
The Host resolver must persist its `resolved` decision before returning that
proof. Startup only excludes confirmed `released`/`resolved` rows; prior
`completed`/`failed-safe` rows remain recoverable. A release/closure write asserts
the exact Host claim and release proof, not an execution lease already released.

Validation:

```powershell
node --test mode-packs/ohmygame/runtime/project-maintenance.test.mjs
node --test mode-packs/ohmygame/runtime/build-maintenance-overlay.test.mjs
```

Authority tests perform real temporary-file removals plus controlled callbacks.
They cover unknown owners, cross-owner active runs, concurrent branch/import,
mid-removal revocation, interruption, durable-receipt failure, delete drain,
expiry and new-generation restoration. Overlay tests use the real pinned
CheckpointStore, real reachability/object deletion and asynchronous transport,
plus an actual Worker running the pinned AgentManager with an injected local
session factory. They verify missing/denied Host proof and forged source input.
Their Host registry/grants and receipt callbacks remain controlled fixtures;
they do not prove a persistent Host CAS writer, native process crash recovery,
complete writer coverage or a complete packaged game turn.

## Available Host journal seam

The existing guarded background SQLite journal exposes Host-only
`writeMaintenanceReceipt(payload,{assertCurrent})`, `getMaintenanceReceipt`,
and `listUnresolvedMaintenanceReceipts`, and is connected to the production Host's `writeReceipt` and startup fence-restoration callbacks in `apps/pi-web/lib/ohmygame-runtime-host.ts`. Its maintenance table uses FULL/WAL,
per-claim sequence CAS and exact step hash/id replay.

The current protocol serializes the cumulative `removals` ledger at every step;
each receipt has a 2 MiB and 20,000-removal limit. Million-object cleanup performance has not been
validated. A large claim can reach this explicit limit and retain its fence,
requiring Host reconciliation; do not call this an unbounded cleanup engine.
An incremental object ledger is a future protocol change, not a silent writer
fallback. The Host strictly asserts authorization for executable phases. After
revocation, `unconfirmed`/`failed-safe` preserve diagnostics and
`released`/`resolved` record verified closure of the original claim; none can
authorize another scan, removal, marker or run.
