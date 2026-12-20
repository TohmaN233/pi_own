# Legacy scheduled-message migration

The pinned upstream saves `scheduled-messages.json` as
`{messages:[{id,projectId,conversationId,prompt,at}]}`. Its loader marks overdue
messages missed in memory; its writer drops that flag. The new reader also
accepts an explicit boolean `missed` flag. The original file is never rewritten,
renamed or removed. No source directory is enumerated.

`createLegacyScheduledMessageMigration()` is a Host-side controller. The
isolated development branch wires it through the authenticated Host gateway
and a collapsed Home/Projects panel. Nothing is read merely by mounting the
panel; expansion is an explicit request. The current product route exposes
only records whose original owner and package match the authenticated viewer.
Unowned or cross-owner records remain in the original file and are not shown
or assigned without a separate Host repair authority. This branch is not yet
installed into the user's running instance.

## Required trusted callbacks

Construct with `{dataDirectory,journal,findOwners,authorizeOwner,authorizeView,
assertModeSelected,now?,logger?}`. The directory must be the selected runtime's
canonical mutable data directory. The journal is a guarded Host-owned
`openBackgroundJobJournal()` connection. Package code must already have passed
the normal portable runtime integrity loader.

- `assertModeSelected()` synchronously rejects an unselected game runtime or
  changed package generation. Run it before source reads and at import commit.
- `findOwners({projectId,conversationId})` returns **all** matching authoritative
  `OhMyGameBindingRecord` records. The normal Host broker's
  `listProjectConversationBindings(projectId)` can be filtered by conversation
  ID. Returning the first match is not an acceptable implementation. Zero or
  multiple records remain unresolved. No iframe-supplied owner is consulted.
- `authorizeOwner({binding,entry,existingJob})` revalidates the real project,
  original owner JSONL/Pi identity, selected exact package, permissions and
  deletion/archive state through normal Host admission. It may restore only
  that original owner when necessary. Return
  `{ownerSessionId,projectId,conversationId,piSessionId,packageContentHash,
  authorizationRevision,assertCurrent}`. `authorizationRevision` is the normal
  Host permissions hash. `assertCurrent()` must synchronously throw if the
  exact binding, package, permission or lifetime witness changed. It runs
  before the SQLite transaction and again immediately before commit. The
  existing job's revision must not be silently replaced by current permissions.
- `authorizeView({projectId?,conversationId?,invalid?})` is read-only. Return
  `{metadata:boolean,prompt?:boolean,ownerSessionId?,authorizationRevision?}`
  from the authenticated Host viewer, never request-body claims. Metadata-only
  access allows unassigned tasks to be shown without exposing their prompt.
  The prompt is returned only for a unique binding matching the trusted viewer
  owner and an explicit `prompt:true`. This callback must not start an owner,
  daemon or model merely to display status.

The migration invokes no model, session input or scheduler dispatch method.
Host-owned routing must validate request fields; migration accepts task IDs,
not requested owners, packages, prompts or due-time replacements.

## Integration surface

`await controller.inspect({projectId?,conversationId?,after?:number,
limit?:number,includePrompts?:boolean})` returns
`{sourcePresent,records,nextAfter?,sourceError?}`. Pages contain at most 100
records. `after` is the source record index. A source-level failure has
`sourcePresent:null` and a bounded diagnostic. Invalid individual records are
retained as `invalid` diagnostics rather than disappearing.

`await controller.migrate({jobIds?:string[]})` returns
`{sourcePresent,records}`. Omitting IDs attempts all metadata-visible records.
Each source row still requires its unique durable owner and current Host
authorization. Missing/ambiguous/archived targets and denied permissions are
returned as pending diagnostics. Failures for one row do not erase other rows.
This controller-level API is not the product HTTP contract: the Host route
requires an explicit individual task selection and never accepts an owner or
prompt from the client.

The authenticated route is exposed as `legacy-scheduled-messages` and through
`/__pi-own/legacy-scheduled-messages` on the isolated frontend gateway. The
panel reads only after expansion, hides prompts by default and requires an
explicit action for each migration. A successful import preserves the normal
journal state, and a scheduler-start failure is reported separately. A changed
permission requires explicit rescheduling rather than silent repinning. A
separate repair view with explicit Host authority is still needed to inspect
and resolve unowned records without guessing or leaking them to another owner.

`journal.importLegacySchedule(input,{initialState,assertCurrent})` is Host-only;
the ordinary Worker RPC still exposes only its existing schedule operations.
It atomically inserts `missed` or `pending`, choosing `missed` if the due time
has passed at insertion. It preserves source text and due time. The stable ID
uses the upstream global legacy ID; a changed project, conversation, prompt,
due time or source fingerprint conflicts with the original import. Repeating
or restarting migration preserves accepted/completed/cancelled states and
their receipts. Duplicate legacy IDs are rejected rather than replaying the
upstream loader's last-entry-wins behavior.

`runtime/legacy-scheduled-messages.mjs` is included in the portable runtime file
list. The journal imports its stable ID and source-format definitions; source
changes require a fresh staging receipt and package identity.

## Bounds and limits

The source reader caps input at 64 MiB and 10000 records. It verifies canonical
directory/file identities, no-follow when supported, one hardlink only, and
unchanged size/timestamps while reading and before commit. It does not delete
ordinary legacy temporary files or attempt to infer an owner from a workspace
path. Status reads can parse up to the configured source bound; they are an
explicit migration/UI operation, not a package-tree startup scan.

The permission/source assertion and SQLite commit are synchronous in the Host
process, with no intervening awaited operation. Separate files are not one OS
transaction: same-UID malicious filesystem replacement and uncoordinated old
process writers remain outside this module's isolation guarantee. The journal
guard has the same documented native SQLite VFS race boundary. Headless
integration tests do not establish real GUI, cross-process or power-loss
acceptance, and they do not assign ownerless tasks.
