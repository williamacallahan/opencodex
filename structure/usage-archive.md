# Usage archive reads

Earlier builds' ledger trim moved the oldest rows of `usage.jsonl` into
`<config>/usage-archive/<first row UTC>_<ledger inode>-<cut offset>.jsonl[.gz]` segments (`bytes` is always
the uncompressed cut offset); that trim was replaced by the catalog-backed trim scheduled below, and
[Dashboard Surfaces And Usage](dashboard-and-usage.md#usage-accounting) owns the write path. This doc owns
what reads the archive. Segment names, compression pairing, the duplicate rule, and the head-row label live in
`src/usage/archive-segments.ts`, with bounded gzip/gunzip streaming in `src/usage/archive-gzip.ts` and atomic
legacy segment migration in `src/usage/archive-compress.ts`.

The hub serves inference on the same event loop that answers these reads, so the governing rule
here is that no request turn does work proportional to the archive's size.

## Startup and admission

`startUsageLedgerRetention(home, maxBytes)` in `src/server/usage-ledger-retention.ts` is the one startup call, made through
`spendLedgerLifecycle.startRetention` from `startServer` before any listener exists. A home with no `usage-store.json` (an `lstat`
of that literal name; any state counts, a creating or invalid marker included) and no applicable limit keeps the plain appender and
hydrates the Logs ring from disk at once; it loads no worker module and starts no timer. Any other home sets the process-wide
admission slot (`src/usage/ledger-admission.ts`, import-free, default `ready`) to `pending` synchronously and, on a later turn,
runs `runLedgerStartup({ home, allowBind: <limit applies> })`. `bound` activates the fenced appender with that exact binding,
replaces the Logs ring with the worker's located tail and sets `ready`; `unbound` (unsupported platform, unqualified storage,
missing archive directory, or no marker with no limit to bind for) takes the plain path and keeps the reason in the status. A
refusal in `USAGE_LEDGER_TRANSIENT_STARTUP_REASONS` (`src/usage/retention-contract.ts`: `catalog-busy`, `trim-in-progress`,
`appender-frozen`) keeps `pending` and retries after the previous worker has exited, at 1 s, 2 s, 5 s, then every 10 s, for at most
5 minutes before fencing with that reason; every other refusal, a thrown error, or no outcome after 5 minutes (`startup-timeout`;
the worker is left to finish or be cancelled by stop, and its late outcome is ignored) sets `failed`, logs one warning with the
closed reason, and never falls back to the plain appender. An existing binding is resolved, replayed and activated even when the
limit is unset. One owner serves a home per process: a second start for the same home joins it (reference-counted, so a failed
second start leaves the first untouched) and only the last stop cancels it. Once the fenced appender was activated for the home,
the final lease release marks the slot `failed`, so a late append is refused and counted instead of reaching a plain writer.

While the slot is not `ready`, `inferenceRefused()` in `src/server/lifecycle.ts` (a real drain, or an unproved ledger) refuses
the data plane: `tryAdmitTurn` (HTTP inference, a new turn on an open Responses WebSocket, the agy, devin and vibe passthroughs,
the jev model call, the Claude account probe) and the dispatch sites in `src/server/index/serve-options.ts` (WebSocket upgrade,
compact, images, context relay, alpha search, Responses, Messages and count_tokens, chat completions, audio, live and sideband)
and `ollama-routes.ts`. `isDraining()` stays a real drain, so Codex login, the standalone native-main claim and the catalog tick
are unaffected. The refusal is a 503 `usage_ledger_not_ready` (`Retry-After: 1` while starting), not the restart response.
`/readyz` reports `pending` while starting and `failed` once refused, which `ocx ready --wait` treats as terminal. `/healthz`,
authenticated settings and the other management routes stay up; `usageLedgerReaderRefusal` answers the usage and history readers
(`/api/usage*`, `/api/request-history*`, `/api/logs`, `/api/debug/usage-logs`) with a 503 before any route module runs
(`usage_ledger_starting` with `Retry-After`, or `usage_ledger_unavailable` once `failed`). `appendUsageEntry` refuses a plain
append while the slot is not `ready`, counts it as a failed append and writes nothing.

`stopUsageLedgerRetention(deadlineMs)` clears scheduling, cancels the worker and waits for it, bounded by the server's
`shutdownTimeoutMs` (5000 by default), and returns whether it exited; the worker holds its own lease reference, so a wait that runs
out leaves the home owned until the worker exits, and a restart then takes the parent-exit handoff instead of waiting for the
child's health (`usageLedgerStopWasClean`, `src/server/management/system-restart.ts`). The listener stop and a failed start
(`releaseAfterFailedStart`) both await it before this server's lease reference is released, and the final release deactivates the
fenced appender, leaving journaled rows on disk for the next replay. `UsageLedgerRetentionStatus.phase` is `starting`, `idle` or
`fenced` on such a home (absent on the plain path), with `reason` from the closed list in `src/usage/retention-contract.ts`.
`tests/usage/usage-ledger-startup.test.ts` covers it against a real server.

## Trim scheduler

`src/server/usage-ledger-scheduler.ts` starts when startup reaches `idle` on a bound home and stops with the owner's last hold.
One unref'd, coalescing one-second timer decides about a trim; a settings change and a landed append arm it (the append hook
now carries the row's end offset, which is how the size is learned, with the startup sample and each worker outcome: no stat
per append). It attempts `runLedgerTrim` only when the home is bound, the limit applies and the size is over it. One trim
archives about `USAGE_LEDGER_TRIM_PREFIX_CAP_BYTES` (512 MiB, approximate: the cut ends at the next row boundary and rows appended
since planning count; it bounds the raw bytes one totals build scans, while a totals object can still exceed its own byte
limit, which is `build-error`): over that the scheduler passes the cap to the engine as `maxPrefixBytes`, and the engine keeps
`max(floor(0.9 * maxBytes), size - cap + headroom + final delta)` bytes, so a cut archives at most the cap plus one row at any
ledger size, and the timer re-arms after each cut while the ledger is still over the configured limit. A transient deferral retries after 1,
5, then 15 minutes (at most one retry per 15 minutes after that, each with positive jitter), reset by a cut or a changed
limit. A result that is unknown (`trim-unresolved`, `cutover-uncertain`, a dead worker, an abort with objects left) is
resolved by `runLedgerTrimResolution` to a proved outcome in the same process before another trim; a confirmed journal loss, or
a resolution that names a replaced or foreign store, fences the ledger (`failed` admission, `phase: "fenced"`) and never
retries. Each published cut queues its own segment's totals directly (`queueCatalogSegmentTotals`, no listing of the store); the startup
pass (`src/server/usage-archive-totals-schedule.ts`: four segments per pass, a minute's delay, re-armed after any failure and after
the owner reaches `idle`) stays, and a stop closes the queue (`catalogTotalsAdmitted`) so no build is submitted after it. Every
timer sleeps in slices of at most 12 hours and rechecks its due time. A resolution is owed after `trim-unresolved`,
`cutover-uncertain`, an uncertain `beginTrim` result, a dead worker, `attempt-timeout`, `operation-unresolved` or an abort with objects left, and runs before any
trim or expiry pass; a pass that comes due meanwhile is armed again when the proof returns. `runLedgerTrim` writes newly cut catalog segments compressed as `segment-<uuid>.jsonl.gz` (recording uncompressed byte lengths and SHA-256 digests in the catalog, verified by round-trip streaming gunzip), while readers remain backward-compatible with uncompressed `segment-<uuid>.jsonl` objects. On a bound home, the scheduler also runs a bounded pass (`migrateNextLegacyArchiveSegment`, one legacy segment per tick, updating or building `.hourly.json` and verifying exact uncompressed length and SHA-256 before unlinking `.jsonl`) until no uncompressed legacy segments remain. A confirmed journal loss fences at
once (`setLedgerAppenderListener`, which also reports a refreeze). Only the last stop cancels a running trim: clearing the limit lets it finish, and withdraws
the expiry pass's own permission cell, which stops further retirements but not a deletion already recorded. Expiry (`runArchiveExpiry`, which
reads its own clock) runs a minute after startup proof. When the worker reports more unexamined segments past its cutoff,
the scheduler continues after its first retry interval, one minute plus jitter. Otherwise a settled pass checks again in 24 hours.
A deferral or timeout keeps the 1, 5, 15 minute backoff. One timer slot is cleared before each new schedule. The worker rereads
the pass's permission cell immediately before each retirement write, and a
bound home started with no limit runs one pass whose permission is already withdrawn, which only finishes a deletion the catalog
recorded. An appender frozen outside a running trim (a refused resume or a failed drain write) or under an unknown cut takes the ledger's
proof away: no trim starts, the running expiry pass may retire nothing more, and a resolution runs at once (on its own due time, not the trim backoff, which is left as it was) with a two-minute
deadline, whatever the size or limit, and again every five seconds until it has proved the ledger and the drain it started has held
(a freeze reported meanwhile keeps the obligation). Whether turns wait is the appender's own rule, not the scheduler's: a frozen
appender whose journal reaches 192 rows or 4 MiB (`src/usage/ledger-append-pressure.ts`, read through the admission
slot's probe; it applies for as long as appends must queue, so also after a resume until the applied batch is unlinked, and its latch belongs to one freeze) makes `inferenceRefused()` true, so inference answers the retryable 503 `usage_ledger_not_ready` with `Retry-After: 1` and
`/readyz` reports `pending`, until the appender is open again or the journal is below half of each refusal mark; an ordinary trim's freeze never gets there.
The journal's capacity above the refusal marks is one row of up to 16 KiB for every turn the active-turns gate can hold (`MAX_ACTIVE_TURNS`), because a request writes one row, at its final log, so the turns admitted before the refusal still land theirs. A row written by a request that holds no turn (a realtime WebSocket refused at turn capacity) or whose turn was released before its deferred final log is outside that reserve: with the journal full it is refused and counted as a failed append.
Outstanding cleanup of a staging file after a proved abort keeps trims and expiry waiting and is retried; it is not a frozen
appender and touches neither appends nor admission. The trim backoff survives a
resolution that proves the old ledger intact and ends only with a cut or a changed limit. After a fence a late trim or resolution
result queues nothing and records only the epoch it proved. A direct totals build that returns unfinished arms the ordinary
listing pass. Expiry has one timer and one running pass; a bound home started with no limit retries its reconcile-only pass on the
1, 5, 15 minute backoff until nothing is left to finish. Clearing the limit clears the trim and expiry timers; after any running expiry pass settles, a finish-only pass runs and retries on the same backoff. A running trim finishes,
and resolution, replay, reads and totals continue. A
limit set on a home with no binding is saved and reported `deferred` with `restart-required`: the first bind happens at the
next start. The status (`UsageLedgerRetentionStatus`) is memory-only apart from two 30-second `statfs` samples.
`tests/usage/usage-ledger-scheduler.test.ts` drives it with the real worker on a temporary home.

## Catalog and home binding

The serving thread never opens a raw descriptor on the catalog: POSIX releases a process's locks on a file when any of its descriptors is closed, which would make a Worker inside `BEGIN IMMEDIATE` look like a crashed writer. Its reader inspects with scope `reader` (and opens `passive`), skips the raw header read, and asks SQLite for `PRAGMA journal_mode`, refusing `wal` as `binding-invalid` and removing the `-wal` and `-shm` that Bun's SQLite on Linux creates when a read-only connection reads that header, so an inspection leaves no sidecar (weaker than the Worker's pre-open header check: every write goes through the Worker's check); Worker-side header checks, syncs and the exclusive create are unchanged because one Worker runs at a time. On macOS a Worker's `BEGIN IMMEDIATE` can fail with `SQLITE_IOERR_LOCK` while the serving thread holds a read transaction; `src/usage/archive-catalog-lock-retry.ts` retries it once on a Worker, only when the callback never ran.

`src/usage/archive-catalog.ts` (binding, creation, open), `src/usage/archive-catalog-schema.ts` (table
definitions and structural checks), `src/usage/archive-catalog-trim.ts` (the state machine of one trim),
`src/usage/archive-catalog-totals.ts` and `src/usage/archive-catalog-read.ts` (totals records and the
serving view, below) and `src/usage/archive-binding.ts` (marker format, filesystem checks, mount lookup)
hold the durable record of which archive objects are the hub's own. No production code binds a home, rolls
a hot journal back or resolves a trim operation except through startup and the trim scheduler above. The marker's filename alone lives in
`src/usage/archive-names.ts`, a module with no imports: config ownership reads it to preserve history on
uninstall, and that code loads on the proxy's core path. A home with no `usage-store.json` and no `usage-archive/.opencodex-usage-store` is `unbound` and
behaves as a plain ledger until a start with an applicable limit binds it; `tests/usage/usage-archive-leftovers.test.ts`
compares the status and both archive route bodies, values included, from before and after the module is
loaded and asked about the home, against bytes and values captured independently, and checks that no marker
or store directory appears and the legacy bytes are identical.

**The two records.** The home marker `usage-store.json` and the store's `catalog.sqlite` carry the same
random store id and schema version. The marker holds, for the home and the archive directory, the inode,
the birth time and the covering `/proc/self/mountinfo` line (`root`, `source`, `fsType`); for the store
directory, the catalog file and the live ledger (or its absence) only inode and birth time. `st_dev` is used
only to look up the mount line, by matching it against the line's `major:minor`, and is never persisted or
compared across runs, because btrfs allocates it at mount time and it can change across a reboot. A btrfs
mount that no line matches by device (btrfs reports a subvolume's files under an anonymous device) takes the
longest containing mount point. The catalog's `store` row holds the store id, the schema version and the
canonical JSON of the home, archive, store and live identities; the catalog file's own identity is in the
marker.

**What inspection answers.** `inspectArchiveBinding` is read-only on every platform and writes nothing,
including for a hot journal. It answers `unbound` only when neither the marker nor the store directory
exists. A verified binding is `bound`; an interrupted creation whose marker proves what exists is `creating`
with the step a bind performs next; everything else is `refused`, never unbound, never adopted, never
deleted:

| Reason | Meaning |
|---|---|
| `unsupported-platform`, `unqualified-storage` | creation only: not Linux, or a mount that is not ext4, xfs, btrfs, zfs or f2fs, has no mount line, a zero birth time or a failing directory sync |
| `not-owner`, `archive-missing` | creation and owner open only: the caller lacks the spend-ledger lease, or the archive directory does not exist |
| `unsafe-path` | a link, a non-directory, a wrong owner, loose permissions, a marker or catalog with a link count other than one, a `-wal` or `-shm` sidecar, an unsafe `-journal`, or an unreadable parent |
| `foreign-store` | a store directory with no marker (even empty), or an entry in a bound store that is not the catalog, a SQLite sidecar or a file named `segment-<uuid>.jsonl` that is a regular single-link file whose id the catalog accounts for (a published segment, or an object of the current or last trim operation); any other entry of that shape is refused like a foreign one; the refusal's `detail` is that entry's bare name |
| `store-missing` | the marker records an archive, store directory or catalog that is gone |
| `store-relocated` | the home or archive directory has another inode, birth time, mount root, source or filesystem type than recorded, or the mount table cannot describe it |
| `store-replaced` | the store directory or catalog file has another inode or birth time than recorded, even with identical bytes |
| `catalog-busy` | another connection holds a lock on the catalog while it is inspected or opened; the same call succeeds once the lock is released |
| `rollback-failed` | the lease holder's rollback of a hot journal did not complete; the code deletes no file, and a later lease-holding open examines whatever SQLite left |
| `schema-unsupported` | the marker records a schema version other than the one this code reads (5, so a version-3 or version-4 catalog is refused); a catalog is never migrated in place, because no production home has one |
| `rollback-required` | SQLite reports `SQLITE_READONLY_ROLLBACK`: a crash left a hot rollback journal that a read-only connection cannot read past |
| `creation-interrupted` | a `creating` marker that cannot be proved resumable; the refusal names the step (`marker-creating`, `store-created`, `catalog-created`, `catalog-initialized`) and, for `catalog-created`, says what to remove; for an unrecorded store directory or a stray entry the `detail` is that entry's bare name |
| `binding-invalid` | a malformed marker or catalog, a store id, schema or identity that differs between the records, a catalog whose objects (every `sqlite_master` row by type, name and owning table) or tables (strictness and every `table_xinfo` column, generated and hidden included) differ from the definitions, or whose header is not a rollback-journal database (read and write format versions 1), or whose object SQL text (whitespace-normalized) or foreign keys differ, so a dropped CHECK or foreign key is caught |

**Creation.** `bindArchiveStore` (which needs the spend-ledger lease) first requires an existing ledger to pass `liveLedgerRefusal` (a regular single-link file of this user on the home's mount, looked up by the ledger's own path, so a bind-mounted file fails; the same check as the epoch-0 resolution), else it writes nothing and startup answers `unbound` with the reason, and then runs seven durable steps, each synced
before the next: `marker-creating` (an exclusive `creating` marker: a temp file named from the store id, a
hard link to `usage-store.json`, the temp unlinked, the home synced); `store-created` (a nonrecursive `mkdir`
of the store directory, the archive synced); `store-recorded` (the directory's identity in the marker);
`catalog-created` (an empty `catalog.sqlite` created with `O_EXCL`, mode 0600, synced with the store
directory); `catalog-recorded` (the inode and birth time read from the descriptor that created the file, in
the marker, still `creating`);
`catalog-initialized` (schema and `store` row written into that file, its identity checked equal to the
record before and after, synced); `bound` (the marker replaced with `bound`). A fresh call resumes from the
marker's record and repeats the earlier steps' directory and file syncs first. It finishes a marker whose
temp name is a second link to the same inode, and initializes in place a recorded catalog that is a
zero-byte file or a SQLite database with no tables, which it never deletes. A file at the catalog name that
the marker does not record is never read, opened or adopted, even when it is empty or the sequence itself
created it; the same holds for a store directory made but not yet recorded. A recorded catalog of 1 to 99
bytes, one that SQLite cannot read for any reason but the hot journal, one holding other tables, and any
other link-count or entry state are refused and left as they are.

**Opening and hot journals.** `openArchiveCatalog` inspects the binding again and ignores the caller's copy,
refuses a `-wal` or `-shm` file or a header that is not a rollback-journal database before SQLite opens the
file, checks the file's identity before and after the open, and reads the `store` row after it. `read-only`
opens `readonly`, never rolls back, and throws `rollback-required` for a hot journal. `owner` mode and
`bindArchiveStore` need the lease. For `rollback-required` they call `rollBackHotJournal`, which takes
one verified binding (the catalog path and recorded identity come from it), checks the lease itself, and
requires the catalog and its `-journal` each to be a regular file owned by this user with one link and no
group or other permission bits, before anything is written. It then opens the catalog read-write so SQLite
rolls back, closes it, and the whole inspection runs again (header, structure, `store` row, identities). A
rollback SQLite cannot complete is `rollback-failed`; the code deletes no file in either case. A bad header
beside a zero-byte journal is the header refusal (`binding-invalid`), since an empty journal rolls nothing
back. The owner connection runs `synchronous = EXTRA` in rollback-journal mode: with `FULL` the unlink of
the journal after a commit can be lost on power failure, which would reopen the catalog one phase behind
the ledger. The connection is private to the catalog object. An owner object is bound to the spend-ledger
lease generation it was opened under and refuses every write once that is not the current generation; a
fresh owner opened under a later generation can still advance an older operation. Owner open compares the
marker's store id with the binding's before any read-write open or rollback, and refuses `store-replaced`
when they differ. A write or read that meets another connection's lock is the typed `busy` (open and
inspection report `catalog-busy`), and both succeed once the lock is released. An unexpected SQLite failure
closes the connection, and after `close` every call is `catalog-closed`. A write-ahead-log header is
refused before any rollback is considered. The
catalog holds the store identity, the `live` row (the ledger's identity, a publication epoch and `trimmedPrefixBytes`, the total ever cut from the ledger's front),
`segments` (published prefixes), `trim_operation`, `trim_object`, `trim_receipt`, `totals` (below) and
`pending_deletion` (the expiry slot, below).

**Trim operation, callable now.** `beginTrim`, `recordOwnedTrimObject`, `sealPrefix`, `recordCutoverReady`,
`finishTrim`, `abortTrim` and `confirmTrimCleanup` on an owner catalog move one operation, held in the
singleton `trim_operation` row, through the phases below. Each call is one transaction, refused with an
`ArchiveTrimError` naming the expected and the actual phase unless the operation is in the phase that
precedes it and the operation id matches. `pendingTrim`, `lastTrim`, `publishedSegments` and `liveState` also
work on a read-only catalog, which never writes: it exposes the pending operation, while its readers of
segments and live identity see nothing of that operation before publication. The operation id and the two
object ids (the prefix P and the successor S) are random, fixed at `beginTrim`, and kept in `trim_object`
for good, so no later operation reuses them. Birth times in every identity are positive canonical decimal
strings (on the deployed hub, Linux on btrfs under Bun 1.4.4 in the container, `birthtimeNs` of the ledger is a
real creation time distinct from its change time; a platform without a creation time is refused by the
binding's storage qualification, but one that silently reports the change time instead passes a positive-number
check, and nothing detects it), an object may not have the identity of the ledger or of the other object, and the successor may
not be the source. Once the live epoch is 1 or more, `beginTrim` requires the plan's source to equal the
committed live identity; at epoch 0 the marker's identity may predate the caller's ledger, so the caller's
descriptor proof stands. The catalog records identities the caller proved; it never opens, creates or
deletes a file. `finishTrim` makes S the live identity, raises the epoch by one, makes P a visible segment
and writes an immutable receipt holding the whole publication, in one transaction: the receipt's cumulative `trimmedPrefixBytes` and its source, archived and successor byte counts (source = archived + successor, enforced by a `CHECK`). `recordCutoverReady` takes the prefix's `prefixRevision` (size, nanosecond mtime and ctime as read from the descriptor the engine hashed), the receipt keeps it, `publishedSegments` returns it as `revision` (absent for a receipt without one), and resolving a `CUTOVER_READY` operation refuses to publish a prefix whose revision differs. A repeated `finishTrim`
for that operation is answered from the receipt alone (so it survives a missing segment row) and returns its
own publication (its epoch and segment, not the current state) and writes nothing, even after later
operations began; another successor is `successor-mismatch`. `abortTrim` works from any phase before
`PUBLISHED`; at `CUTOVER_READY` it needs the caller's observation of the live ledger under the append fence
to equal the recorded source (identity, final length, revision), is `cutover-happened` when it shows the
successor's identity and length, and is otherwise `cutover-unresolved`. After an abort, `beginTrim` is refused
(`cleanup-outstanding`) until `confirmTrimCleanup`, so the aborted operation's object records stay
readable through `lastTrim` until the caller has dealt with them.

**Next-start resolution.** `resolvePendingTrim` in `src/usage/ledger-retention-resolve.ts` performs the actions
below for a process that holds the lease (see Trim engine), but no startup path calls it yet. The
table is the contract it meets.

| Phase | Durable state | What the next start that holds the lease must do |
|---|---|---|
| `PREPARING` | source identity, captured length and revision, cut offset, `maxBytes`, lease generation, boot nonce; P's and S's opened identities once recorded, before any byte is written to them | The old ledger is authoritative and candidates are invisible. Resolve the same operation: first check the live path still names the planned source (it may have grown), then abort, then remove only objects whose recorded identity matches the file on disk (never before the abort is durable), sync their parents, confirm cleanup, and keep unexplained entries |
| `PREFIX_SEALED` | P's length, SHA-256 and first and last raw row times (or explicitly unknown) | P is invisible while the old ledger holds it. Abort and clean up proved staged objects as above |
| `CUTOVER_READY` | exact source identity and final captured end of file, S's identity, length and SHA-256, P again | Observe the live path under the fence. Still the recorded source: abort with that observation and retry from a fresh capture. Exactly S (length and hash verified): `finishTrim`. Anything else: refuse, no append and no claim of exact coverage |
| `PUBLISHED` | segment, live identity and receipt committed, epoch raised | Verify that the literal ledger path is a regular single-link file with the published live identity; only then is there nothing to resolve. The process that resolves it resumes appends itself on the file it was told is live and installs the publication in that same turn (`src/usage/ledger-publication.ts`, below) |
| `ABORTED` | the reason and every object record | Remove only recorded objects whose identity still matches, then `confirmTrimCleanup`. A file with no recorded identity is never removed here: `stagePrefix`/`stageSuccessor` remove a file they just created exclusively when its record fails (`recordCreated`, only if the path still names their descriptor's inode), and an unrecorded file at a reserved name is `unexplained`. A process killed between creating a staging file and recording it leaves `usage.jsonl.<id>` in the home or `segment-<id>.jsonl` in the store and keeps `cleanup-outstanding` until the operator removes it; it is safe to delete when the status shows that reason and no trim is running. |

`tests/usage/usage-archive-catalog-trim.test.ts` drives every phase, including a child process killed
after each one.

**What an operator sees and does.** There is no rebind, repair or adopt command; the hub never deletes or
replaces an object it cannot prove is its own, so every refusal below is resolved by hand, and the legacy
archive files are untouched by all of them. These describe what a bound home would show; no production code
binds one today.

- `store-relocated` or `store-replaced`: the directory or file is not the one the marker recorded, for
  instance after a restore, a different volume or a re-created directory. Put the recorded volume or file
  back. If the change is intended, remove `usage-store.json` and the `usage-archive/.opencodex-usage-store`
  directory by hand; the next bind then creates a new, empty store.
- `rollback-required`: a crash left a hot journal (`catalog.sqlite-journal`). Nothing in the hub rolls it back
  yet; only a lease-holding `openArchiveCatalog` or `bindArchiveStore` does. Do not delete the journal by hand:
  that discards the rollback and corrupts the catalog.
- `creation-interrupted` at `catalog-created`: the store directory is the hub's own (its identity is
  recorded), but the `catalog.sqlite` in it is not provably its own. Remove that one file by hand and
  creation continues.
- `creation-interrupted` at `marker-creating`, `store-created` or `catalog-initialized`: an extra link to
  the marker, a directory made but never recorded, or a recorded catalog that cannot be read. Inspect the
  named object; to start over, remove `usage-store.json` and the `.opencodex-usage-store` directory by hand.

## Trim engine

The scheduler above is the only production caller of these files; this section owns the crash-sensitive part.

**Lease authority.** The catalog asks a `LeaseAuthority` (`src/usage/archive-lease.ts`: a `generation` and `held()`)
before every owner write, instead of reading the lease module, whose state exists only in the serving thread's
realm. `openArchiveCatalog(binding, "owner", authority?)` uses the serving-thread authority when none is given
(unchanged behavior). A worker builds its authority from a ticket the serving thread sends with each command: the
generation, a boot nonce and a `SharedArrayBuffer` cell. The serving thread keeps the cell at 1, and stores 0 when
the final lease release begins; a cell at 0 refuses every mutation exactly as a released lease does. The cell is a cancellation request, not the hold: `runLedgerTrim` takes its own reference on the lease before the first worker command and gives it back only after the worker has replied to its last command, been terminated and its exit been observed, so a server release that arrives mid-trim cannot complete the final release. The worker asks the cell before every catalog write, before the rename and before each cleanup unlink, before every copy and hash chunk, and during boundary searches. The rollback of a hot journal also asks the authority it is given, so a worker can run it.

**Engine** (`src/usage/ledger-retention-engine.ts`, plain functions over paths, descriptors and a catalog; the
worker only calls them; copy, hash, row-time and boundary primitives are in `src/usage/ledger-retention-files.ts`, the fixed paths, live observation and cleanup by identity in `src/usage/ledger-retention-objects.ts`). Names: P is `segment-<prefix object id>.jsonl` in the store directory, S is
`usage.jsonl.<successor object id>` beside the ledger (uninstall preserves that prefix). Both are created
`O_EXCL | O_NOFOLLOW` mode 0600 and their identity is recorded in the catalog before the first data byte.

| Step | What happens |
|---|---|
| Plan | the ledger is opened `O_NOFOLLOW`, must be a regular single-link file on the home's mount. At or under `maxBytes`: `unchanged`. Otherwise the cut is the first LF boundary at or after `size - (keep - 262144 - H)` (`keep` is `floor(0.9 * maxBytes)`, or `max` of that and `size - maxPrefixBytes + 262144 + H` when the scheduler passes a prefix cap), where the preparation headroom `H = min(32 MiB, floor(0.05 * maxBytes))` (`usageLedgerTrimPreparationHeadroom`, `retention-contract.ts`) is the growth an attempt tolerates between capture and cutover, apart from the 262144-byte fenced delta: 100 KiB/s for the five-minute attempt is 29.3 MiB, so a 1 GiB ceiling is covered, and a 1 MiB ceiling gives up only 5% of it. A ceiling at or under `262144 + H` after the 0.9 factor is `ceiling-too-small`, searched at most one scanner row plus LF past that offset; no boundary, an empty prefix or an empty suffix defers. The archive volume must hold P and the live volume S plus 262144 plus a 64 MiB reserve (one shared filesystem: the sum), or `low-space` |
| `PREPARING` | `beginTrim`, then P is created, recorded and filled with `[0, cut)` by offset, hashed as it goes. Gzip reads full input chunks directly into buffers owned by each chunk. The minimum and maximum raw row times use the normal row validation without preparing display diagnostics. A row split across chunks is carried. Any non-blank oversized, malformed, or unsafe-integer timestamp makes the bounds unknown and the segment ineligible for expiry. A successor write that would take its unsynced backlog past 8 MiB is preceded by a sync, and the copy loop yields after each chunk |
| `PREFIX_SEALED` | P is `fsync`ed, its directory is synced, `sealPrefix`. S is created beside the ledger, recorded, and filled with `[cut, stagedEof)` |
| Verify | P is re-read through a descriptor with the recorded inode and birth time, a regular file with one link. The worker compares its hash and length and retains its nanosecond mtime and ctime. It checks both times again on that descriptor before rename so a same-length rewrite after hashing yields `verification-failed`. The worker reads the source range and S in matching chunks, compares their bytes, and hashes the matching bytes once to compare with the original copy hash. It checks S's revision on the same descriptor before and after the comparison. A revision change, byte mismatch, or short read aborts |
| Catch-up | up to two passes append the new complete rows to S. What still lies beyond S must be at most 262144 bytes (`oversized-final-delta` otherwise), and S may never exceed `keep` (growth beyond `H` plus that delta defers as `successor-too-large`): staging, catch-up and the fenced delta each check `final size - cut`, and a violation is `successor-too-large` before the fence when it is known then. The free-space check budgets that ceiling for S, not today's suffix. The worker calls `fdatasync` if S still has unsynced bytes |
| `CUTOVER_READY` | with the append fence held (below): `fdatasync` the detached descriptor, `fstat` it and require the planned identity, a size not below `stagedEof`, growth of at most 262144 bytes and a final LF; copy and read back the delta; `fsync` S and the ledger directory; `recordCutoverReady`; re-`fstat` source and S, re-`lstat` the ledger, S and P paths (P must still be the recorded file) |
| `PUBLISHED` | `rename(S, usage.jsonl)`, `fsync` the directory, `finishTrim`. A failure from the rename on is `cutover-uncertain`, never an abort |

An attempt that has not reached the fence within five minutes aborts; the serving thread enforces the same limit (cancelling through the cell, then terminating the worker) and checks it once more immediately before freezing. Every failure before the rename calls
`abortTrim` (with a live observation at `CUTOVER_READY`), removes only objects whose recorded identity matches the
file at the fixed path (unlink, then sync the parent), and confirms cleanup; both parent directories are synced even when an object is already gone, because a process killed between an unlink and its sync leaves exactly that. A file at a reserved name that the
catalog does not account for is left in place and cleanup is not confirmed, so the next trim is refused
(`cleanup-outstanding`): the intended stop. An abort the catalog refuses (a released lease, a busy catalog) leaves the operation
pending and touches no file; `runLedgerTrim` then returns `trim-unresolved`, keeps the appender frozen and leaves the operation for resolution. The appender resumes on the old file only after an abort has committed (cleanup may still be outstanding, which only blocks the next `beginTrim`); the old file is opened in one serving-thread turn, checked against the planned identity (inode and birth time) and resumed in the next, and a descriptor the appender did not take is closed in a third. A reopen that fails or names another file is `cutover-uncertain`. The engine retries nothing.

**Orchestration** (`runLedgerTrim` in `src/usage/ledger-retention.ts`, which loads `src/usage/ledger-retention-run.ts` on first use, so importing the retention module opens no database and starts no thread; production schedules no trim yet; worker `src/usage/ledger-retention-worker.ts`,
messages in `src/usage/ledger-retention-protocol.ts`, the worker's terminal-state tracking in `src/usage/ledger-retention-channel.ts`). The serving thread checks the binding, the lease and that the
fenced appender is already active, starts one worker, and commands it to prepare. A trim never starts appends: it needs a resolved home and an active appender, and returns `appender-inactive` otherwise, so the enabling unit resolves the home first and activates appends after. The engine refuses inputs that do not belong together (`binding-mismatch`: the binding's home must be the authority's home and its store id the owner catalog's) and defers on any unresolved operation (`operation-unresolved`, also an aborted one with cleanup outstanding) before it looks at the ledger's size, so a trim cannot run over a cutover that already happened. A worker that throws, exits, fails to construct or does not reply yields a typed outcome (`worker-failed`, `attempt-timeout`); a `finalize` that gets no reply within 30 seconds is `cutover-uncertain` with the fence kept and the lease reference held until the worker's exit is observed. The detached old descriptor is borrowed by the worker and closed once, by the coordinator, after the worker's exit is confirmed, so a lost command leaks nothing. Every descriptor has one owner with an idempotent close; the ledger and every hash open use `O_NONBLOCK` and check type and link count before reading, so a FIFO at the path defers instead of blocking. The serving thread inspects the binding at marker scope (it stops at the marker for every marker state, listing no store and opening no SQLite; anything but a bound marker is not bound); the worker does the full inspection, store inventory included, before `beginTrim`. A store entry named `segment-<uuid>.jsonl` is tolerated only as a regular single-link file whose id is a published segment or the prefix of the current operation while it is unresolved or aborted with cleanup outstanding; ids of older operations and every successor id are not accounted.
Cutover turn 1 is one synchronous turn with no file I/O: check the lease generation, `freezeLedgerAppends()`, post
`finalize` with the detached descriptor. After a `published` reply, one turn opens the successor with
`openLedgerSuccessor` and checks its inode equals the published identity, and the next turn calls
`resumeLedgerAppends`. After a deferral the old file is reopened (inode checked against the planned source) and the
appender resumes on it. The worker is terminated after its last reply. `settleLedgerTrim()` resolves when no trim
command is outstanding; the later wiring awaits it before the final lease release, and a release callback stores 0
in the liveness cell as the backstop. `settleLedgerTrim()` waits for the worker's confirmed exit with no time bound, because releasing the lease while a native call can still mutate is worse; `cancelLedgerTrim()` zeroes the cell so the worker stops at its next check and replies; every invocation is registered before the retention module's dynamic import is awaited, so a cancel that arrives while it is still loading returns `cancelled` without entering the coordinator, and `settleLedgerTrim()` awaits every registered invocation. The five-minute attempt limit can leave a pending operation: the cancelled worker cleans up if it can, and otherwise the operation waits for a resolution. A later `runLedgerTrim` while the appender is frozen or its journal is draining returns `appender-frozen`; a cutover that cannot freeze returns `trim-unresolved` unless the worker confirms a durable abort.

**An uncertain cutover freezes the appender.** When the worker reports `cutover-uncertain`, or dies during
finalize, or the reopened successor is not the published file, the appender is not resumed. Rows queue up to its
bound (1,216 rows, 20 MiB = `PRESSURE_ROWS + MAX_ACTIVE_TURNS`, `PRESSURE_BYTES + MAX_ACTIVE_TURNS * 16 KiB`; a build with a smaller limit refuses a larger journal at startup with `replay-unavailable`, so before rolling back to one, start this build once and let it replay) and are then refused and counted as failed appends; `runLedgerTrim` returns
`cutover-uncertain`. `trim-unresolved` means the abort was not confirmed; the next resolution must inspect the catalog and ledger before deciding what happened. The fence is kept in the coordinator: `runLedgerTrimResolution` in the same process, once it has proved which file the ledger path names (the old source after an abort, or the published successor), reopens it in one turn and resumes that exact fence in the next (the kept fence, or else the fence the frozen appender reports: a successor that fails its first recheck refreezes the appender under a fence this coordinator never held), so rows queued during the freeze land once and in order. Any other outcome keeps the fence, and when the process cannot reopen or resume after a resolution that proved the live file, `runLedgerTrimResolution` returns `appender-frozen` carrying the worker's outcome, never the bare success. The cleanup after a durable abort and the cleanup of an already-aborted operation found by resolution are one function; its status (`confirmed` or `outstanding`) is on the outcome of both entry points, an errno-coded failure of an unlink, stat or sync leaves it `outstanding`, and any other exception is raised after the appender has resumed on the proved old file. For a bound home the held rows are journaled (next paragraph) and a restart replays them; rows held only in memory are counted as failed appends. A later change turns this state into a not-ready status; today nothing reads it.

**Held-row journal** (`src/usage/ledger-append-journal.ts`; file format and checked reads in `ledger-append-journal-file.ts`; replay in `ledger-append-replay.ts`). With `activateFencedLedgerAppends(binding)` every row the appender holds (the cutover freeze, a kept fence, the refreeze after a failed first recheck, arrivals during a drain) is first written to `usage-replay-<storeId>.pending`: a synchronous write, no fsync, so it survives a process kill exactly as the plain append does and not a power loss. A journal write that fails (disk full, the name occupied, a retained descriptor that no longer matches its name) counts once and throws, and the row is never queued. Files are owner-only single-link regular files, created `O_EXCL | O_NOFOLLOW` under the lease: the header `OCX-HOLD-1 <storeId>`, then `R <row JSON>` records ending in LF. Reads open `O_NONBLOCK | O_NOFOLLOW`, check type, owner, link count and size (at most `JOURNAL_FILE_MAX_BYTES`) on the descriptor, then read that many bytes; each complete record's row must be valid UTF-8 and a JSON object (the appended bytes are the original ones), and the rows and payload bytes are bounded by `HELD_ROW_LIMIT` (1,216 rows) and `HELD_BYTE_LIMIT` (20 MiB) across both names together before either is deleted or applied. A retained descriptor is rechecked against its name before every write and before sealing. The sealed file's identity is held from the seal (or first read) until its unlink succeeds: before each slice and the unlink a missing or different `.applying` is refused on every retry, never read as a new batch, skipped for the intake or rebuilt. The rename that seals the intake follows an absence check and could replace a name another process created in between; the home is a private directory under this process's lease, so no mechanism guards that. A resume renames the intake to `usage-replay-<storeId>.applying`, settles a pre-existing torn ledger tail and appends the anchor `T <inode> <birthNs> <EOF>` (the proved live file and its size) before any batch byte reaches the ledger; the bytes already at that offset must be a prefix of the batch (anything else is refused), the missing bytes land in the usual slices with each hook after its row, and the file is unlinked only after the whole batch landed. Arrivals meanwhile form the next batch, no direct write happens and no new cutover may freeze (`EBUSY`; `runLedgerTrim` defers with `appender-frozen` before starting a worker) until both names are gone, and the limit and `heldLedgerAppends()` count every accepted row until its batch is unlinked, so the on-disk footprint is bounded by one limit, not two. Replay never compares a batch with the ledger's suffix, because two rows can be byte-identical; only the anchor says which bytes are the batch's. Crashes: before a frame completes, a torn final fragment is dropped and earlier frames are kept; before the anchor completes, no batch byte reached the ledger, so the tail is settled and the batch anchored; after the anchor, the prefix (a partly written row included) is verified and the rest appended; after the last LF, the batch is only unlinked; after the unlink, only the intake remains. A hook stays with its row until that row's bytes are in the ledger. Only a failed write of a row's own bytes counts, once per row however often retried; a rename, anchor, identity or unlink failure counts nothing, is reported, drops no hook, keeps both files and freezes the appender until a resolution resumes it. A journal name that is missing (only ENOENT) or now another file (device, inode or birth time) is a confirmed loss, latched at the first check: nothing recreates it, `heldLedgerAppends().journalLost` is raised, `usage-replay-<storeId>.blocked` is written under the lease (a startup replay refuses while it exists; a failed write is reported and the appender stays fenced), arrivals are refused and counted, and `deactivateFencedLedgerAppends()` counts the unapplied rows once, less a row whose failed write was already counted. A name that proves neither (the same inode with another link, a refused or failed lookup, any lookup error but ENOENT) keeps rows and names, fences the appender at once, and is retried by the next resume. With the hub stopped, a `.blocked` home is recovered by keeping the ledger and both journal names as they are, then either restoring the verified original journal under its expected name or reconciling the rows and accepting the loss offline, then removing the marker and restarting; startup answers `journal-lost` until then. If the marker could not be written the hub stays fenced and must not be restarted automatically. A drain slice is synchronous on the serving thread: it writes at most 256 KiB or 32 rows (its first row always, so at most 20 MiB), and the slice that loads a batch also reads that batch's file once (at most `JOURNAL_FILE_MAX_BYTES`, about 20 MiB) and compares the anchored prefix already in the ledger (no more than the batch); the intake is validated, anchors forbidden, before it is renamed to `.applying`. The journal is bounded by 1,216 rows and 20 MiB across both names, and a freeze lasts well under a second, so in practice it holds a few KiB. `replayHeldLedgerAppends(binding, resolution)` throws, touching no journal name, while an appender exists in this process; past that guard it withdraws any earlier grant, so only the latest successful replay can authorize an activation, and throws for every resolution but `finished`, `aborted` and `nothing-pending` (a refused or uncertain trim may still need the ledger as it is). It validates both names before deleting or applying either, applies `.applying` then `.pending` to the file the resolution proved live (`nothing-pending` with no live file allows only an empty journal), and issues the single-use grant a bound activation takes; on an identity mismatch, malformed or over-limit records or no live proof it throws and keeps the files. An unbound home journals nothing and creates no file. `applyHeldLedgerAppends` (`src/usage/ledger-append-apply.ts`) is the disk work of replay, run by the startup worker (`startupCommand`, `src/usage/ledger-retention-startup.ts`, which first checks that the directory at the leased path is the one the lease recorded; `runLedgerStartup` binds when `allowBind`, resolves, applies and samples). Its grant (`src/usage/ledger-replay-grant.ts`) is issued only after the worker exited and the pass is checked afresh (not cancelled, lease generation, marker store id), carries the live file the worker proved (the appender's first open must find it; a ledger proved absent is created exclusively, and a file there at activation refuses it), and any new startup withdraws an earlier one; an in-process replay is refused while a worker operation runs. The server calls the startup worker once per start (Startup and admission). Uninstall already preserves both names (`usage-replay*`). `tests/usage/usage-ledger-journal.test.ts` and `tests/usage/usage-ledger-journal-handoff.test.ts` (a real trim, a real short write cut off by a kill, the real resolution before each replay) cover it.

**Resolution** (`resolvePendingTrim(binding, lease)`, run by the worker through `runLedgerTrimResolution`, so the serving thread never hashes a ledger file; the worker also rolls a hot journal back first): `PREPARING` and `PREFIX_SEALED` abort first and clean up by
identity, but only when the live path still names the planned source (growth is expected); another file is `cutover-uncertain`. `PUBLISHED` returns nothing pending only when the live path is the published identity. `CUTOVER_READY` with the live path naming the recorded source (identity, length, revision) aborts and
cleans up; the live path naming exactly S (a regular single-link file with the recorded identity and length, S's staging name absent, S's and P's recorded hashes re-verified and the live and prefix paths re-checked to still name the hashed files)
syncs the directory and runs `finishTrim` for the same operation; anything else, a third file or a changed source
included, is `cutover-uncertain` and changes nothing. An `ABORTED` operation with unconfirmed cleanup is cleaned up
by identity. The crash cases are in `tests/usage/usage-ledger-trim-crash.test.ts` (a child process is killed at each durable boundary and a second child resolves it through the worker); `tests/usage/usage-ledger-trim-engine.test.ts` covers the engine in process (`usage-ledger-trim-engine-growth.test.ts`: growth headroom and the prefix revision check), `tests/usage/usage-ledger-trim-run.test.ts` the whole path through the worker, and `tests/usage/usage-ledger-retention-load.test.ts` that loading the retention module opens nothing.

**Authority.** A `LeaseAuthority` carries the home it was issued for; the catalog open, the binding recovery, the rollback and the cleanup refuse an authority for another home, and ask it again immediately before the read-write open that can roll a journal back. The worker-side constructor is in `src/usage/archive-worker-lease.ts`, which only the worker and tests import. **Contract.** The ledger is append-only under the spend lease. Another program rewriting rows in place or swapping the home or archive directories during a trim is outside what the engine defends against, and a power-loss simulation is not part of its tests. Object ids read from the catalog are validated as canonical lower-case UUIDs before any path is built from one (`corrupt-record` otherwise).

**Publication** (`src/usage/ledger-publication.ts`). A trim replaces `usage.jsonl` with a smaller file, so every offset, size and count derived from the old one is wrong. The module keeps one frozen token (`epoch`, `live` identity, cumulative `trimmedPrefixBytes`, absent only from legacy and test callers) per home that this process has seen a cutover for; `currentLedgerPublication(home)` returns it, or `undefined` for a home never trimmed here, which is then read exactly as before (a `Map` size check is the only added work). The rule for every reader of the live ledger: take the token before asynchronous work and compare it by identity (`!==`) before you reuse, publish or return what you derived; a difference means the work belongs to a retired file, and the reader takes the outcome it already has for a ledger that changed under it (the history index's busy answer, the filter index's rebuild-required error, a pending or retryable response), never a new response shape. The coordinator installs the token in the resume turn itself (`reopenAndResume`, after `resumeLedgerAppends` succeeds and before any await), from a `published` reply of the operation it started whose epoch advances, from a resolution that finished a cutover, or from a `nothing-pending` or `aborted` resolution with a positive epoch (an acknowledgement lost after the catalog commit, or a restart that rolled back a later trim; both carry the committed `trimmedPrefixBytes`). That turn does no I/O because resuming only queues draining on a later turn: no append callback or reader runs between the resume and the install, and a failed resume installs nothing. Only a direct cut with the next epoch, matching predecessor and matching cumulative byte count supplies `adjacentCut`: the operation id, predecessor identity, archived length and successor length. The successor reaches the ledger path before that token is installed, so the trim marks the home from before it freezes appends until its cutover returns (`markLedgerCutoverInFlight`); a reader that finds its file replaced while `ledgerCutoverInFlight` holds answers its busy or pending outcome and discards nothing. Startup and resolution never reconstruct it. [Usage accounting](dashboard-and-usage.md#usage-accounting) describes the reads this proof permits, and [the candidate index](usage-client-attribution.md) carries its generation across it, checking the stored boundary digest at the moved offset through an append-style scan of the successor (the scan reports `lastAnomalyRowStart`, the start of the last LF-terminated row it counted invalid or oversized, so the index can tell whether such a row survived the cut); the trim does not start or wait for any of them. A request-history build or filter-index write that began on the retired file is discarded or declines to publish, and a reader under a newer token neither joins the older build or ingest flight nor starts a second one (it takes the busy or rebuild-required outcome) (`tests/usage/usage-ledger-publication.test.ts`, `tests/usage/usage-filter-index-trust.test.ts`). The Logs ring (`src/server/request-log.ts`) records for each landed or hydrated insertion (a slot beside the ring entry, so one object inserted twice has two) `trimmedPrefixBytes + endOffset`, the offset past its row reported by `appendUsageEntry`'s `onLanded` (direct appends: descriptor size at verification plus bytes written; journal appends: anchored EOF plus row end) or by `readRecentUsageEntriesWithOffsets` (`hydrateLocatedRequestLogs`). The first `getRequestLogEntries` that sees a new token drops landed entries ending at or before the token's cut and keeps the rest and every entry that has not landed, with no ledger read. Usage-record reservations before dispatch, retry scheduling (1, 5, 15 minutes), status fields and startup wiring belong to later changes.

**Catalog totals and the serving view** (`src/usage/archive-catalog-totals.ts`, `src/usage/archive-catalog-read.ts`, `src/usage/ledger-retention-catalog-totals.ts`). A published segment's totals are a catalog-owned object, `totals-<segment id>.json` (`catalogTotalsFileName`), in the store directory and never in the legacy `usage-archive/` directory. Its `totals` row moves `reserved` (the name only), `created` (the file's inode and birth time, recorded before its first byte) and `attached` (its length and nanosecond revision), and only an attached record is readable. The file is the version-5 totals JSON of `buildArchiveTotals` built through a borrowed descriptor with the explicit `catalog` build option (a build that borrows a descriptor without it writes the legacy shape), with the trunk overlap shape (`buckets`, `count`, `final`). A catalog object adds one counter, `nonAdditiveRows` (rows whose live projection onto some provider or model filter, including one matching every attempt, counts tokens the matching attempts' own sums do not, such as an attempt that stores a total and no usage; `hasNonAdditiveProjection`), and `readArchiveTotals` (given the verified text) refuses version 4, a missing or fractional counter, and an overlap without `final` or with buckets not strictly ascending. A legacy decode ignores the counter and the catalog rules, and the answer reads the counter only for a catalog entry. Reserving, recording, resetting and attaching are owner transactions, refused unless the raw segment passed in is exactly the committed one (identity, length, hash, epoch and revision); attaching also needs the recorded identity and no pending trim. `runCatalogTotals` needs this process to hold the home's lease (without it nothing is spawned and the answer is `pending`) and shares the trim's single admission; its worker command `build-totals` opens the segment through `withVerifiedArchiveObject`, scans it once through that borrowed descriptor, then reserves, creates the file exclusively, records its identity, writes, syncs the file and the store directory, and attaches. The command carries the serving process's rate-overlay snapshot (`userCostSnapshot`), which the worker installs before pricing (each entry held once); no pricing revision is recorded (legacy files record none), so a later rate change leaves built totals as they were. A serialized object over `CATALOG_TOTALS_MAX_BYTES` (4 MiB) is `build-error`, and the worker clears its reservation under the lease, so the segment stays eligible for expiry; when a killed build left its zero-length file at the reserved name, the worker first adopts it by the rule below, records its identity and removes it by that identity, while any other occupant is refused and left with its reservation. A build that exceeds its deadline is `build-error` too, not `pending`, so its retry delay applies. A build cancelled before creating its file creates none, and one cancelled after its object exists removes it, the next build clearing the leftover record. A build that finds its record `reserved` and a zero-length regular single-link file at the totals name (a worker killed between creating the object and recording it) opens that file through its own descriptor, with no create, truncate or link followed, and adopts it as its object, so nothing is unlinked; any other occupant is refused and left untouched. A committed record that does not decode makes the view unavailable and drops the connection. A build that dies leaves a record the next one explains: `reserved` has no file yet; `created` (empty or complete) is removed only when the file at the name still has the recorded identity, after which the directory is synced, the record reset and the build starts over; `attached` is returned as it stands and nothing is rewritten, even when its reply was lost; a file at the name that no record explains is refused (`io-error` `EEXIST`) and never adopted. A segment whose receipt kept no revision, or that no longer matches its record, is `segment-changed` and gets no totals file. `tests/usage/usage-catalog-totals-crash.test.ts` kills a real child at each checkpoint and runs the next worker build. The serving process calls `readArchiveCatalogView` (marker-scope inspection reports unbound whenever the literal marker is absent, even for a linked home or archive directory or an existing store directory, so such a home keeps its legacy reads; a bound one gets a retained view, below) and `assertArchiveCatalogViewCurrent` before it serves; both throw `ArchiveCatalogViewError` while a trim is pending (never resolved here), when the live epoch or segments moved, when at a positive epoch the literal live ledger is not the published successor, or when the catalog is busy or refused. `withVerifiedArchiveObject` runs its callback on a segment or an attached totals object only while the path names a regular single-link file on the store's current device (a persisted device number is never compared) with the recorded inode, birth time, length and nanosecond revision, checks the same again afterwards, and returns nothing on any mismatch. It takes a shared `flock` (`tryFileFlock` in `src/lib/file-flock.ts`) on that same descriptor before the first check and holds it until the descriptor closes, so an exclusive holder (expiry) makes the read throw `changed` and a platform without `flock` makes it `unavailable`; neither is remembered as an object failure (`failureOf` rethrows), and a totals build that meets the lock answers `pending`. The view keeps one retained read-only connection per bound home and the last view read through it, and serves that view while the connection's `data_version` and the stats of the marker, the store directory, the catalog file and (at a positive epoch) the live ledger are unchanged. A version change rereads the records in one read transaction and redoes the store inventory, so a foreign file in the store is noticed at the next commit and not before, while object reads verify identity regardless; `assertArchiveCatalogViewCurrent` compares versions and stats and rereads nothing. Lock contention on that connection (`SQLITE_BUSY`, `SQLITE_LOCKED`, a hot journal) is reported as "changed" by both the view read and the currency check, and the connection is reopened on the retry. The connection closes through the optional shutdown hook `usage-archive-catalog-views`. `tests/usage/usage-archive-catalog-read.test.ts` covers the view, the records and the open.

**Expiry** (`src/usage/archive-catalog-expiry.ts`, composed into the trim operations). A segment is kept `USAGE_ARCHIVE_RETENTION_DAYS` (31) after the later of the catalog's own clock reading at the `PREFIX_SEALED` transition (`sealedAtMs`, stored with the sealed prefix) and the newest raw row time the trim engine recorded from the raw prefix before any normalization or totals cap. `finishTrim` writes that instant as the indexed `segments.expires_after_ms`, or `NULL` unless both row bounds are present, lie within what a `Date` holds, and `firstMs <= lastMs`; a `NULL` key is never listed or retired. `nextArchiveExpiry` returns the earliest key among the segments `archiveExpiryCandidate` would return, so one that cannot be retired never holds back a later one. `archiveExpiryCandidate(segmentId)` returns the segment's raw and totals records as a retirement would take them, and nothing for a segment with no key, no recorded revision, or a `reserved` or `created` totals record. `retireExpiredSegment(candidate, nowMs)` is one guarded write transaction with no file I/O: it re-reads that segment, its key and its exact totals record, refuses `not-expired` unless `nowMs` is strictly later than the key (the instant 31 days on does not qualify), `deletion-pending` while the slot is occupied and `operation-unresolved` while any trim is pending, then inserts the one-row `pending_deletion` slot (a validated copy of the raw and totals records with no foreign key to visible membership), deletes the totals and segment rows, and widens `live.retired_from_ms` and `live.retired_through_ms`, the oldest first row and newest last row of everything retired, which never narrow; a retired segment always had both bounds, so the span has no unknown end. `accountedObjectNames` includes the slot's names until `completeArchiveDeletion(segmentId)` clears the slot, which never clears another segment's; the caller clears it only after both objects are proved absent and the store directory is synced, since a file the catalog no longer accounts for makes the store foreign. Receipts and object ids stay, so a repeated `finishTrim` still returns its publication. The view carries that span as `retired`, and a legacy file whose span overlaps it, or has no span, stays withheld as ambiguous by the same rule as an overlap with a published segment (`reachesCatalogSegments`); a legacy file wholly outside it is not withheld by it. `openArchiveObjectForExpiry(binding, deletion, "raw" | "totals")` takes the exclusive lock first and then checks the object against the recorded identity, length and revision, answering `locked` (the caller owns the descriptor), `held` (a reader or build holds it), `absent` or `unverified` (a substituted or hard-linked file, or no `flock`). `runArchiveExpiry({ home })` (`src/usage/ledger-retention.ts`) is the only caller of `completeArchiveDeletion`. It runs `expire-archive` on the retention worker (`archive-expired` answers; the pass is `src/usage/ledger-retention-expiry.ts`), through the trim's single admission, so a trim, a totals build or another pass makes it answer `busy`. A pass defers as `busy` while a trim is pending, then completes at most four deletions, a recorded slot first, whose objects must verify or the pass stops. Otherwise it looks at up to 16 due segments in key order, skipping one whose objects it cannot lock and verify (held: `reader-held`; missing, substituted or hard-linked: `object-unverified`) and reporting the first as the outcome's `obstruction`; for each it takes the exclusive lock of both objects, retires membership, unlinks totals then raw, each by its recorded identity through `removeIfOwned` with its lock and the lease held, syncs the store directory and clears the slot. A restart resumes from the slot alone: an object already gone is done, one that does not match the record is left and the slot stays. The coordinator reads the wall clock itself, only after the binding, the lease and the worker slot are held; the first such reading anchors it, the cutoff is the lesser of the wall clock and the anchor plus the monotonic time since, never behind the last cutoff, and an invalid reading is `clock-untrusted`. The store inventory skips a listed name that was unlinked before its check. The trim scheduler runs the pass (`src/server/usage-ledger-scheduler.ts`), subject to the eligibility and deferrals above, and legacy archive files are never candidates. `tests/usage/usage-archive-catalog-expiry.test.ts` covers these rules.

## Known gaps

- Uninstall preserves usage history on every home, bound or not. The preserved set is one unit:
  `usage.jsonl`, `usage-archive` and everything under it, and every top-level entry named `usage.jsonl.*`,
  `usage-replay*` or `usage-store*` (the marker, its temp files, and the replay and pending-trim names). It holds even
  when an older manifest records those paths. Everything else the manifest owns is still removed, and the preserved
  entries are reported as residual paths of a partial result; a repeat uninstall reports them again. Uninstall never
  opens the catalog to decide this.
- A home whose catalog publishes segments also lists them (`src/usage/archive-catalog-entries.ts`: entries, the one-at-a-time totals queue, remembered failures); a bound home with none reads exactly as an unbound one. A totals request folds the listing's segments one at a time in `src/usage/archive-catalog-pass.ts` (asynchronous positional read through a verified descriptor, decode, fold, yield; sums in `src/usage/archive-sums.ts`), keeping decoded attached catalog totals (each up to 4 MiB) in a bounded LRU (capped at 4 MiB source JSON / ~20 MiB estimated heap, accounted under the `usage_snapshot` retained memory store and cleared when catalog views close) keyed by store id, totals identity, revision, and raw segment size while verifying both the raw and totals descriptors before returning any cached hit. A segment with no attached totals is pending only while its raw object still verifies (else `segment-changed`), and a failed build remains outstanding and is queued again after 1, 2, 4 ... up to 15 minutes by a request or the spaced pass, which keeps running while a failed segment waits and neither counts nor attempts one whose delay has reached the 15-minute cap (a request still asks for it); a schedule request during a pass arms another at the ordinary interval; an unreadable catalog (`unavailable`) is a 500 `archive_catalog_unavailable` without `Retry-After`, while `changed` and a pending trim stay the retryable 503; a failed or oversize (over 4 MiB) object is a typed failure, never pending. Each legacy contribution (and each legacy segment a cached span ruled out) is pinned to the file revisions seen when it was read, and those copies are checked against the files as the last step before the response is built; a change, or a catalog view that is no longer current, is the retryable 503, as is a pending trim. At most two catalog folds run at once, a third is the retryable 503 with `Retry-After`, and an abandoned request stops its fold between segments. The overlap-correction loop yields on the bucket loop's cadence. A rows read keeps only an attached object's span and hour offsets, in a cache of at most 192 entries (least recently used out first), and walks the eligible segments once under the five-second deadline. A legacy segment whose rows may repeat a catalog segment's is withheld as ambiguous. A home with no marker lists only the legacy directory.
- Archive segments and their totals files never change once written, and the only writers of the
  catalog archive are the trim and the expiry pass. Replacing or modifying archive
  files while a read or build runs is therefore unsupported until the catalog brings the only writer,
  with exclusive creation and fixed object ids. Reads check for static inconsistencies a restore or an
  operator can leave on disk (above), but not for these races, each a requirement for that writer:
  a segment swapped for another of equal size between a read's path check and its open; a segment
  replaced while its totals are built; a version-4 segment replaced after it was listed; and a
  cached span used while a totals file is removed partway through one read.
- Before new totals are published again, they must record each hour's last exclusive row end as
  observed while building, so a rows read can stop where the window's rows end. Until then a rows
  read runs to the segment's end (Rows route); legacy or unknown coverage keeps that fallback, and the
  inferred stop at a later hour's first row is never restored.
- The first read after a restart reads every legacy sidecar once, with no budget on that cold pass.

## Attribution

`src/usage/archive-row-attribution.ts` counts a row exactly as the live summary does, by reusing
its rules from `src/usage/summary.ts`: `attributionsWithEstimates` gives one attribution per attempt
(the row itself when it has none) with the resolved model (`attributedUsageModel`, so a Reserve
send is `gpt-reserve`) and the cost estimate the summary assigns it; the provider is
`baseProviderLabel` of the attempt's provider and the account `accountLabelForAttribution`. An
attribution's tokens and cost go to its own provider, model and account. The row-level figures the
live summary totals (the row's own usage, `computeEntryCost` through `addEstimatedCost`, and whether
it was priced, unpriced or unmetered) are kept beside them on the bucket of the row's final attempt.
Both routes say so with `attribution: "per-attempt"`.

## Hourly totals files

Each segment gets a sibling `<segment name without .jsonl>.hourly.json`, built by
`src/usage/archive-totals.ts`. A bucket is keyed by UTC hour, the row's own dimensions (harness, the
row's `client`; workload launcher, the `workload` before its first `:`; workload source,
`rowWorkloadSource` in `src/server/request-attribution.ts`; `clientHost`; `clientAddress`), and one
attribution's `provider`, `model` and `account`. A dimension a row lacks is stored as `""`. Each
bucket holds `requests` (rows touching it, each once), `attemptCount`, the attempt-level tokens
(input, output, cache-read, cache-creation, total) and `estimatedCostUsd`, and the row-level
`row*` tokens and cost with `pricedRequests`, `unpricedRequests` and `unmeteredRequests`. A row that
touches several buckets (a failover, or a retry on a second account) is recorded once more in
`overlaps` as the set of its bucket indices, the bucket of its final attempt (`final`, which holds
its row-level usage, cost and pricing class), and a count, so a reader counts it once in any total
those buckets share. No request body, API key or account identifier beyond the account log label
enters a bucket.

Every dimension is caller-influenced, so the builder bounds the file. Each dimension keeps the live
summary's `RETAINED_KEYS` (1,000) distinct values per segment and counts later ones as
`OVERFLOW_KEY` (`(other)`), both from `src/usage/attribution-breakdown.ts`. A segment keeps at most
`MAX_BUCKETS_PER_SEGMENT` (5,000) buckets plus one all-`(other)` bucket per hour for further
combinations, spans at most `MAX_HOURS_PER_SEGMENT` (744, the retention window's hours; a row that
would open one more is unparsable), and keeps at most `MAX_OVERLAPS_PER_SEGMENT` (5,000) overlap
records. A file is therefore at most about 5,744 buckets of roughly 600 bytes of JSON, under 4 MB.

The file carries `version` (`ARCHIVE_TOTALS_FORMAT_VERSION`, 5), the segment's `bytes`, the `rows`
counted, `unparsableRows`, `firstRowAt`/`lastRowAt` of the counted rows, `buckets`, `overlaps`,
`overlapRowsDropped`, `hourOffsets` (for each UTC hour, the byte offset of its first row in file
order), `overflowRows` per dimension, `foldedRows`, `uncounted`, `oversizedRows` and `malformedRows`. A row is
unparsable when it fails to parse or normalize, exceeds the 1 MiB row ceiling, is a torn final row,
has no integer timestamp in `[0, 8.64e15]`, has a non-string dimension, or contributes a non-finite or
negative sum. Of those, a row that parsed as a usage row but was not counted (no usable timestamp, no
attribution, a bad sum, or an hour past the cap) is recorded in `uncounted`: its count, how many had
no finite timestamp (`untimedRows`), and the span of the finite ones, taken before the row is
dropped. `oversizedRows` were never parsed and `malformedRows` (LF-complete rows that failed to parse
or failed the row schema) never had their time read, so either could be stamped anywhere; only a
torn final row (the scanner's `tornSuffix`), an uncommitted write, is a proven non-record.
`uncountedCoverage` reads that as `exact`, a span, or `anywhere` (any exclusion of unknown time); the segment's overlap with a window uses the counted span joined with the uncounted one,
or always overlaps when it is `anywhere`. A reader serves the file only when the version is 5, or
the previous version 4 (`ARCHIVE_TOTALS_LEGACY_VERSION`, same buckets, no `uncounted`: its
`unparsableRows` count as `anywhere`), and `bytes` equals the segment's length. Anything else is not
served, and while the trim is suspended it is not rebuilt either: the segment is reported failed
(`publishing-suspended`).

`buildArchiveTotals` reads the segment through `scanUsageLedgerCooperatively` in
`src/usage/ledger-scanner.ts` with its `path` option (or a `borrowedFd` the caller verified and keeps), so archive reads share the live ledger's chunked
reads, row ceiling, torn-row rule and yields (every 8 ms of row work, and every 1 MiB or 1,000 rows at
a chunk boundary), and returns the totals in memory; it publishes nothing. While the trim is suspended
no totals file is written: earlier builds wrote a temp file by name into the archive directory and
renamed it over its destination. `scheduleArchiveTotalsBuild` refuses every build with
`ArchiveTotalsPublishingSuspendedError` before reading anything, and remembers the refusal in process
by segment path and format version with reason `publishing-suspended`, so a read lists the segment in
`coverage.failed` and does not queue it again until the process restarts. The other reasons the type
keeps (`segment-changed`, `io-error` with the code, `build-error`) belong to builds into the hub's own
store once it exists.

A segment without current totals is asked for two ways, and both reach that refusal. A read that finds
one in its window queues it. And `scheduleArchiveTotalsStartupBuild`, called from the background
lifecycle's `scheduleStartupRun` in `src/server/background-lifecycle.ts`, arms one unref'd timer 60
seconds after the server starts serving (so `startServer` only sets a timer): each pass,
`buildMissingArchiveTotals` in `src/usage/archive-query.ts` takes at most
`ARCHIVE_TOTALS_PASS_SEGMENTS` (4) segments, newest first, and the timer re-arms after
`ARCHIVE_TOTALS_PASS_INTERVAL_MS` (5 minutes) while any remain. Releasing the last background
lifecycle lease cancels a pending pass and stops a running one from re-arming.

`tests/usage/usage-archive-totals.test.ts`, `tests/usage/usage-archive-totals-bounds.test.ts` and
`tests/usage/usage-archive-attribution.test.ts` cover the builds, the bounds, the refused startup
passes, and equality with `/api/usage` over the same rows, including a failover combo and a retry on
a second account. Their fixtures write segments and totals files directly
(`writeArchiveTotals` in `tests/helpers/usage-archive-rows.ts`), standing in for files earlier builds
published.

## Counting each row once

A completed trim publishes the new ledger through a rename, so each published segment comes from a
different ledger file (inode). Earlier builds also left copies: several segments of one file, and a
segment named with the live ledger's inode and head label (`ledgerHeadLabel`). A crashed copy taken
before a trim's rename, a published segment, and a published segment beside a restored ledger can be
byte-identical, so neither an mtime nor a name proves which rows are archived once.
`countedArchiveSegments` therefore counts a segment only when it is the only one of its inode and
nothing says it may be a prefix of the live ledger; every other segment is `ambiguous`. A possible
prefix is a segment named with the live ledger's inode (no trim of that file published, since a
publish renames a new ledger into place), one whose label is the live head's (a ledger restored onto
a new inode keeps its head, so a different inode is no evidence), and, while the live head has no
timed row among its first 64, any untimed one. Only a different first row is evidence of
disjointness from another segment. A restore can also put archived rows back into the live ledger
under any label, so a counted segment whose rows reach the live ledger's earliest timestamp or later
(or whose span is unknown) is withheld as well (`mayDuplicateLiveLedger`): a published segment's rows
all precede every live row. The live ledger's first row is not that bound, since a restore can put an
earlier row after it. The bound is `meta.min_timestamp` of the usage filter index's published
generation, accepted only when the generation passes `generationValidated` and its recorded ledger
revision is exactly the current one (`verifiedUsageLedgerMinimum`); the publish that records the
revision writes the minimum in the same transaction. A `MIN(timestamp)` over `usage_rows` gives the
same value but scans the generation (47 ms warm and 873 ms cold for 653,415 rows on a 968 MB
ledger), since no index leads with `(generation, timestamp)`. A read only reads that metadata
(0.4 ms). It never ingests to answer: inline catch-up once held the rows slot for 950 ms on a dense
8 MiB suffix and blocked the event loop for 598 ms under SQLite contention. Until the minimum is
verified, every counted segment in the window is withheld. An active route schedules one shared
background refresh (`scheduleUsageFilterIndexRefresh`, via `catchUpLiveLedgerMinimum`) only when its
read finished, was neither abandoned nor past its deadline, and withheld an in-window segment for
this reason. A later read then answers exactly. A rows read cut short by its deadline also queues no
totals builds, since its unread totals are not missing, and an abandoned totals request queues none. On prefixes of the 968 MB clone, that refresh caught up 8 MiB in 0.11 s and 64 MiB
in 0.71 s, and never kept a 5 ms timer waiting more than 22 ms. A passive read schedules nothing. Segments are filtered by their loaded span before this check, so a read
that learns a span agrees with one that knew it already. Ambiguous segments are read only to
learn their span and are reported: a window one may reach lists it in `coverage.ambiguousSegments`
(the deprecated `coverage.duplicateSegments` is the archive-wide count of the name and inode
groups and live-prefix copies above only, not of segments withheld here)
and answers `complete: false` with no numbers (the rows route answers `incomplete: true` and does not
read it). They are never counted, skipped silently, adopted, or deleted. The live head is cached by
the same identity `usageLogIdentityKey` uses (device, inode, birth time) and dropped on every
in-process archive write, so a new ledger that reuses a retired inode never makes a published segment
look ambiguous. These are read-side rules only: nothing deletes a segment any more.

## Reading without blocking

`readArchiveListing` lists the directory asynchronously and caches it for 5 seconds; after that it
re-lists only when the directory's mtime moved, at least every 60 seconds, and at once after any
in-process archive write. `entryMayOverlap` decides whether a segment may overlap a window by its
exact span once its totals have been read, and otherwise always answers yes: a name's first-row label
and a file's mtime are not a trustworthy span (a row is stamped when its request starts and appended
when it completes, no hub setting bounds a request's total duration, and an mtime can be changed), so
a segment is never dropped by them. Its totals file is read once to learn its span, which is then
cached by both files' revisions (`archiveFileRevision`: device, inode, size, nanosecond mtime and
ctime), or, without usable totals, it is reported pending or failed. A span only rules a segment out
while both files are still those revisions (`segmentMayOverlapNow` checks them), and `loadTotals`
judges a totals file against the files as they are now, before and after reading it; a change drops
the cached listing so the next read relists. A totals file must name its own segment (`segment`) and
match its actual length, and a version-5 file must record the segment it was built from (`source`:
device, inode, size, nanosecond mtime); for a version-4 file, which records none, the first segment
identity seen with it in this process stands in, and any other is a replacement it cannot verify.
Its span must also agree with what it counted (`spanConsistent` in `readArchiveTotals`). Counted rows
need ordered, non-null `firstRowAt` and `lastRowAt` whose hours are the first and last of the
buckets' hours. The buckets and `hourOffsets` must cover the same set of hours, with offsets rising
inside the segment. A file with no counted rows has no extrema, buckets, overlaps or offsets. Any
other combination is no file a build wrote, and its span cannot say which windows its rows reach.
The same holds for a version-5 file's excluded rows (`isUncounted`, `unparsableReconciles`). Their
counts must be whole numbers, with no more untimed rows than rows. Their times must be present and in
order exactly when a timed row was excluded, and equal when only one was. `unparsableRows` must equal the excluded, oversized and
malformed rows plus at most one torn final row. Otherwise `uncountedCoverage` could call a file
`exact` that is not. In every such case the file is unusable: a counted segment's answer is
incomplete, and a totals file left without
its segment reaches every window. A totals file left without its segment is a missing source: `missingWindowSegments` lets it rule a
window out only when it validates as that segment's totals (its own name, a supported version, the
length the name records) with known coverage; otherwise, and for a window it may reach, it is listed
in `coverage.missingSegments` and the answer is incomplete.

`answerArchiveTotals` in `src/usage/archive-answer.ts` loads, folds and drops one segment's totals at
a time, keeping only its span and hour index, so a request never holds more than one segment's
buckets beyond the totals cache, which is least-recently-used and bounded by
`TOTALS_CACHE_MAX_BUCKETS` (100,000). It yields every 2,000 buckets, and selects each breakdown's top
keys a slice at a time.

## Totals route

`GET /api/usage/archive` in `src/server/management/usage-archive-routes.ts` sits behind the same
management authentication as `/api/usage` and is declared in
`src/server/management/route-registry.ts` as a `deferred-verb` exemption owned by this doc. It
validates `since`/`until` with `parseUsageTimeWindow` (required, `until` strictly later, at most 32
days), rejects unknown or repeated parameters, and widens the window outward to whole UTC hours,
`until` exclusive. Filters normalize like the live ones through `parseAttributionFilter`; provider
and model compare case-insensitively, as the live filter does, and a blank value selects rows that
never recorded the dimension.

Provider, model and account breakdowns sum attempt-level figures. The summary, `byHour` and the row
dimensions' breakdowns sum row-level figures, except under a provider, model or account filter,
where, like the live projection to matching attempts, they sum the matching attempts' tokens and
the matched rows' once-recorded `estimatedCostUsd`. That cost is the row's, not the sum of its known
attempt costs: the live summary leaves a row with an unmeasured attempt unpriced at $0 even when
another attempt was measured. A row whose buckets only partly match is counted once, by the rule at `split-overlap` below.
Requests count each row once in every total, through the overlap records. `byHour` is every hour with
rows in chronological order; every other breakdown keeps its 200 top keys and reports the rest as
`truncated`. `coverage` sums `overflowRows`, `foldedRows` and `overlapRowsDropped` over the window's
segments and sets `capped` when any is positive, because a filtered or per-dimension figure may then
undercount. `coverage.inexact` lists each segment whose totals cannot make the window exact, with its
reason: `uncounted-rows` (its uncounted rows may lie in the window), `overlap-dropped` (it holds
multi-attempt rows whose once-only count was not recorded, so `requests` could count them twice), or
`folded-keys` (a filter selects a dimension it folded into `(other)`), `split-overlap` (a provider, model or account filter matches some but not all of a multi-attempt request's buckets: its pricing class is kept once, on one bucket, so no proper subset can rebuild it), or `non-additive-rows` (a catalog segment holds rows whose live projection counts tokens the matching attempts' sums do not, and the filter is a provider, model or account one). A catalog segment's provider or model selection of some of a request's buckets is not declined: its requests and tokens are the matched buckets' (requests deduplicated by the overlap records) and the answer sets `pricingWithheld`, on which the route (`archiveTotalsResponse`) returns `estimatedCostUsd`, `pricedRequests`, `unpricedRequests` and `unmeteredRequests` as `null` in the summary, every `byHour` row and every breakdown row, listing every breakdown in `coverage.unpricedBreakdowns`. An account filter always declines a partial selection, and so does a legacy sidecar, exactly as before. For the same
reason, a provider, model or account breakdown whose keys split one request's buckets carries
`pricedRequests`, `unpricedRequests` and `unmeteredRequests` as `null` and is listed in
`coverage.unpricedBreakdowns`; its other figures stay exact. When any segment that may
overlap the window has no usable totals or is inexact, the answer sets `complete: false` and carries
`summary`, `byHour` and every breakdown as `null`, because a number would look exact; otherwise it
sets `complete: true`. A segment without
current totals is listed as pending and queued; one whose build failed
or was refused (`publishing-suspended`) is listed in `coverage.failed`. `coverage.earliestRowAt`/`latestRowAt` are approximate
(`coverage.approximate`) while some totals file has not been read. `tests/usage/usage-archive-route.test.ts`
and `tests/usage/usage-archive-leftovers.test.ts` cover the route and the counting rule.

## Rows route

`GET /api/usage/archive/rows` reads archived rows for a window of at most six hours (not widened,
`until` exclusive) with the same filters plus an exact `workload`, and a `limit` of 1 to
`REQUEST_HISTORY_MAX_PAGE_SIZE` (100, from `src/routing/history/indexer.ts`). A provider, model or
account filter matches a row when any of its attributions matches. Reads run one at a time through
`inArchiveRowsReadQueue` in `src/usage/archive-rows.ts`; a request that waits longer than the
five-second deadline answers 503 `archive_rows_busy` with `Retry-After: 1`, and the request's own
abort signal ends its wait or its read at once. Each segment is read from `archiveSeekOffset` (the
smallest `hourOffsets` offset among hours at or after the hour before `since`'s, or byte 0 when its
uncounted rows, which have no hour offset, may lie in the window) to its end: a row is
stamped when its request starts and appended when it ends, and no setting bounds a request's
duration, so a row in the window can follow rows stamped hours later and no offset can prove the
window's rows are over. A read also stops at `limit + 1` matching rows or the deadline. Each scan is
bound to the segment revision the listing recorded (`archiveFileRevision`: device, inode, size and
nanosecond mtime and ctime), checked before the scan, against the size the scan opened, and after it;
a segment removed, replaced, grown or shortened since it was listed ends as `segment-changed`. A row
over the 1 MiB ceiling, an LF-complete row that fails to parse or the row schema, and a record with no
finite timestamp (counted before the window filter, since it cannot be placed in or out of a window)
are skipped and counted in the segment's `skippedRows`, since any could have matched; a torn final
write and a valid timestamp outside the window are not. The five-second deadline starts when the read takes its turn, so listing, loading totals and
the ambiguity check spend it too: each checks it before starting new I/O, and a listing it interrupts
is discarded rather than cached. Any of these answers `incomplete: true`. A segment without current totals is never
scanned from its start: it is reported pending (or failed) and its build is queued, and the answer
sets `incomplete: true`. Rows go through the same `requestLogEntryFromPersistedUsage` and
`requestLogDto` projection as `/api/request-history`. `tests/usage/usage-archive-rows.test.ts` covers
the window, filters, the seek, an in-window row appended after rows hours later, pending segments, the row shape, the limit, a mid-scan
deadline, and the read queue with abandoned and throwing reads.
