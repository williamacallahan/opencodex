# Usage archive reads

Earlier builds' ledger trim moved the oldest rows of `usage.jsonl` into
`<config>/usage-archive/<first row UTC>_<ledger inode>-<cut offset>.jsonl` segments; that trim is
now suspended (below), and [Dashboard Surfaces And Usage](dashboard-and-usage.md#usage-accounting)
owns the write path. This doc owns what reads the archive. Segment names, the duplicate rule, and
the head-row label live in `src/usage/archive-segments.ts`.

The hub serves inference on the same event loop that answers these reads, so the governing rule
here is that no request turn does work proportional to the archive's size.

## Suspended trim

The archive directory holds files earlier builds wrote, and the hub can no longer prove which of them
are its own: a crashed copy and a published segment can be byte-identical, and an operator may have
added files. So while the trim is suspended no code path writes, renames or deletes anything in it:
`enforceUsageLedgerSizeLimit` in `src/usage/ledger-retention.ts` defers (`archive-suspended`) before
it opens the archive directory, the runtime owner in `src/server/usage-ledger-retention.ts` only warns,
and every totals build is refused before it reads the segment (below). Uninstall is not covered
by this suspension (Known gaps). Existing segments and totals files are only read. `tests/usage/usage-archive-leftovers.test.ts` drives a trim over the limit, a
totals build and the startup pass over an archive holding a valid-looking segment and totals name, a
temp-style name, a nested directory, an operator file and a link, and checks every byte, the link and
its target, and the ledger are unchanged.

## Catalog and home binding

`src/usage/archive-catalog.ts` (binding, creation, open), `src/usage/archive-catalog-schema.ts` (table
definitions and structural checks), `src/usage/archive-catalog-trim.ts` (the state machine of one trim) and
`src/usage/archive-binding.ts` (marker format, filesystem checks, mount lookup) hold the durable record of
which archive objects are the hub's own. No production code calls any of them: no start binds a home,
rolls a hot journal back or resolves a trim operation, because nothing opens the catalog, and the trim
below stays suspended until a caller exists. The marker's filename alone lives in
`src/usage/archive-names.ts`, a module with no imports: config ownership reads it to preserve history on
uninstall, and that code loads on the proxy's core path. A home with no `usage-store.json` and no `usage-archive/.opencodex-usage-store` is `unbound` and
behaves exactly as the suspended trim above describes; `tests/usage/usage-archive-leftovers.test.ts`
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
| `foreign-store` | a store directory with no marker (even empty), or an entry in a bound store that is not the catalog or a SQLite sidecar; the refusal's `detail` is that entry's bare name |
| `store-missing` | the marker records an archive, store directory or catalog that is gone |
| `store-relocated` | the home or archive directory has another inode, birth time, mount root, source or filesystem type than recorded, or the mount table cannot describe it |
| `store-replaced` | the store directory or catalog file has another inode or birth time than recorded, even with identical bytes |
| `catalog-busy` | another connection holds a lock on the catalog while it is inspected or opened; the same call succeeds once the lock is released |
| `rollback-failed` | the lease holder's rollback of a hot journal did not complete; the code deletes no file, and a later lease-holding open examines whatever SQLite left |
| `schema-unsupported` | the marker records a schema version other than the one this code reads (2); a catalog is never migrated in place, because no production home has one |
| `rollback-required` | SQLite reports `SQLITE_READONLY_ROLLBACK`: a crash left a hot rollback journal that a read-only connection cannot read past |
| `creation-interrupted` | a `creating` marker that cannot be proved resumable; the refusal names the step (`marker-creating`, `store-created`, `catalog-created`, `catalog-initialized`) and, for `catalog-created`, says what to remove; for an unrecorded store directory or a stray entry the `detail` is that entry's bare name |
| `binding-invalid` | a malformed marker or catalog, a store id, schema or identity that differs between the records, a catalog whose objects (every `sqlite_master` row by type, name and owning table) or tables (strictness and every `table_xinfo` column, generated and hidden included) differ from the definitions, or whose header is not a rollback-journal database (read and write format versions 1), or whose object SQL text (whitespace-normalized) or foreign keys differ, so a dropped CHECK or foreign key is caught |

**Creation.** `bindArchiveStore` (which needs the spend-ledger lease) runs seven durable steps, each synced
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
catalog holds the store identity, the `live` row (the ledger's identity and a publication epoch),
`segments` (published prefixes), `trim_operation`, `trim_object`, `trim_receipt`, and the empty `totals`
and `pending_deletion`.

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
and writes an immutable receipt holding the whole publication, in one transaction. A repeated `finishTrim`
for that operation is answered from the receipt alone (so it survives a missing segment row) and returns its
own publication (its epoch and segment, not the current state) and writes nothing, even after later
operations began; another successor is `successor-mismatch`. `abortTrim` works from any phase before
`PUBLISHED`; at `CUTOVER_READY` it needs the caller's observation of the live ledger under the append fence
to equal the recorded source (identity, final length, revision), is `cutover-happened` when it shows the
successor's identity and length, and is otherwise `cutover-unresolved`. After an abort, `beginTrim` is refused
(`cleanup-outstanding`) until `confirmTrimCleanup`, so the aborted operation's object records stay
readable through `lastTrim` until the caller has dealt with them.

**Not built yet.** No startup path opens the catalog, so nothing performs the next-start actions below. The
table is the contract a later startup path must meet.

| Phase | Durable state | What the next start that holds the lease must do |
|---|---|---|
| `PREPARING` | source identity, captured length and revision, cut offset, `maxBytes`, lease generation, boot nonce; P's and S's opened identities once recorded, before any byte is written to them | The old ledger is authoritative and candidates are invisible. Resolve the same operation: remove only objects whose recorded identity matches the file on disk, sync their parents, abort, confirm cleanup, and keep unexplained entries |
| `PREFIX_SEALED` | P's length, SHA-256 and first and last raw row times (or explicitly unknown) | P is invisible while the old ledger holds it. Abort and clean up proved staged objects as above |
| `CUTOVER_READY` | exact source identity and final captured end of file, S's identity, length and SHA-256, P again | Observe the live path under the fence. Still the recorded source: abort with that observation and retry from a fresh capture. Exactly S (length and hash verified): `finishTrim`. Anything else: refuse, no append and no claim of exact coverage |
| `PUBLISHED` | segment, live identity and receipt committed, epoch raised | Nothing to resolve: install the publication once and continue from S |
| `ABORTED` | the reason and every object record | Remove only recorded objects whose identity still matches, then `confirmTrimCleanup` |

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

## Known gaps

- Uninstall preserves usage history on a home that has a binding marker (`usage-store.json`, decided by an
  `lstat` of that literal name; a corrupt or unreadable marker still counts). The preserved set is one unit:
  `usage.jsonl`, `usage-archive` and everything under it, and every top-level entry named `usage.jsonl.*`,
  `usage-replay*` or `usage-store*` (the marker, its temp files, and the replay and pending-trim names later
  changes will create). It holds even when an older manifest records those paths. Everything else the manifest
  owns is still removed, and the preserved entries are reported as residual paths of a partial result; a
  repeat uninstall reports them again. A home without a marker is unchanged: uninstall still removes
  `usage.jsonl` and any recorded `usage-archive` until trimming is enabled and the preservation becomes
  unconditional. Uninstall never opens the catalog to decide this.
- Reads use only the legacy listing, which ignores the store directory. The catalog's segments are
  published by no production code and no reader lists them, so the listing tells an absent segment from an ambiguous or missing one and declines
  exactness when it cannot.
- Archive segments and their totals files never change once written, and nothing writes the archive
  today (the trim is suspended and every totals build is refused; the binding code is uncalled). Replacing or modifying archive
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
- The first read after a restart reads every segment's totals file once, with no budget on that cold
  pass.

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
its row-level usage, cost and pricing class) and a count, so a reader counts it once in any total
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
`src/usage/ledger-scanner.ts` with its `path` option, so archive reads share the live ledger's chunked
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
another attempt was measured. The `split-overlap` check below guarantees every matched row's buckets
all matched, so each row's cost is counted exactly once.
Requests count each row once in every total, through the overlap records. `byHour` is every hour with
rows in chronological order; every other breakdown keeps its 200 top keys and reports the rest as
`truncated`. `coverage` sums `overflowRows`, `foldedRows` and `overlapRowsDropped` over the window's
segments and sets `capped` when any is positive, because a filtered or per-dimension figure may then
undercount. `coverage.inexact` lists each segment whose totals cannot make the window exact, with its
reason: `uncounted-rows` (its uncounted rows may lie in the window), `overlap-dropped` (it holds
multi-attempt rows whose once-only count was not recorded, so `requests` could count them twice), or
`folded-keys` (a filter selects a dimension it folded into `(other)`), or `split-overlap` (a provider,
model or account filter matches some but not all of a multi-attempt request's buckets: its pricing
class is kept once, so no proper subset can rebuild it, whichever bucket holds it). For the same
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
