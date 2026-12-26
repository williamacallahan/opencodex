# Usage client attribution

`src/usage/client.ts` defines the closed client-attribution roster and recognizes bounded
request-header signatures without retaining the header values. HTTP request contexts in
`src/server/index/` and the Responses WebSocket handshake carry that observational label through
`src/server/request-log.ts` (backed by the head-indexed O(1) ring buffer in `src/server/request-log-ring.ts`, with attempt send/finish and usage-aggregation helpers in
`src/server/request-log-attempt-usage.ts`) projection and `src/usage/log.ts` normalization. Older rows without
the field remain absent, while invalid present values become `unknown`. Combo child adoption
cannot replace the inbound label. The label is caller-supplied evidence, not an authorization
decision. New direct log writes without a valid client record `unknown`; reading an older row
without the field still preserves its absence. The live log detaches mutable caller rows so a
later caller mutation cannot replace a recorded client with raw text; frozen normalized rows with
only data properties can retain their identity. Client values and bounded failure details are
captured before error projection, and normalizing a new write also preserves any existing
attempt-loss marker.
`tests/usage/usage-client-attribution.test.ts` and
`tests/usage/request-log-normalization.test.ts` cover those boundaries.

The label is computed once per admitted request, by `computeRequestAttribution` in
`src/server/request-attribution.ts`, and reaches every log context through `admissionFields`; no
route classifies the headers a second time. Pi (`pi/<version>`), Amp (`OpenAI/JS` plus
`X-Amp-Thread-Id`) and the Antigravity CLI (the hub's `/agy/` mount, since agy sends no identifying
header) are recognized beside the existing signatures. The same pass records the harness's own
session id from the first native header present (`X-Claude-Code-Session-Id`, `X-Amp-Thread-Id`,
`X-Opencode-Session`, `session_id`, `session-id`) as `harnessSessionId`, read from the original
headers before any session rewriting, and its agent or thread id as `harnessAgentId`
(`X-Claude-Code-Agent-Id`, else a Codex `thread-id` that differs from the session). Both must pass
`safeCallerSessionId`; a failing value is dropped, never shortened. agy sends no identifying header, so
the `/agy` pass-through reads its session during the one walk over the decoded body that also finds the
routing `project` (`scanAgyBody` in `src/server/agy-passthrough.ts`; it descends into `request` and
`request.labels` instead of skipping and re-reading them, and stops once the call's fields are found):
`request.labels.trajectory_id` when a canonical UUID, else a decimal `request.sessionId` (Cloud Code's
leading `-` accepted and dropped), else a `writeTrajectoryAcls` call's `trajectoryId`, with
`request.labels.cascade_id` as the agent only when `root_cascade_id` is a different canonical UUID
(compared case-insensitively). `withBodyHarnessSession`
records them on the hub's own row only (workload `antigravity:<session>`); the forwarded bytes are agy's,
and `project` and the per-request ids are never recorded. `metadata.user_id`,
`x-codex-installation-id` and the agy body's `project` are never read for this. The row's
`workload` is the declared `X-User-ID` (`workloadSource: "declared"`), else
`<client with hyphens>:<harnessSessionId>` (`harness`), else the hub's `<product>:via-opencodex`
(`hub`); a sessionless agy call carries a fixed per-class operation in that label instead
(`antigravity:monitoring`, `:account`, `:quota`, `:models`, `:analytics`; see the
[agy pass-through](transports/agy-passthrough.md#calls-that-name-no-session)). `tests/usage/request-attribution.test.ts` covers each harness's header set.
A provider row whose `forwardClientHeaders` lists `x-user-id` or `x-lgw-cache-key` is an LLM gateway row:
`forwardableClientHeaders` in `src/lib/provider-client-headers.ts` sends it that admitted attribution's
`workload`, its declared `conversationKey`, its validated `clientHost` and the `clientAddress` the hub
observed. A row listing `user-agent` gets the incoming header, else the attribution's recorded (sanitized)
`userAgent`, which an internal hop's rebuilt headers no longer carry. The attribution reaches every send through `IncomingMeta.attribution` (Responses dispatch, tool
loops, compaction), `restoreResponsesClientMetadata`, the native Chat builder and the strict Messages lane,
and the Chat and Messages internal hops carry the same workload through `requestWorkload`, so no send derives
it again from rebuilt headers. The hub never invents an `X-LGW-Cache-Key` for a gateway row, because a
gateway may route prompt caching on that header. `tests/responses/gateway-row-attribution-live.test.ts`
proves each lane, the absence of workload, cache key, machine name and caller address on rows without the
opt-in (which still receive the caller's `User-Agent` on Responses, as before), and byte-identical bodies.

`src/usage/source-filter.ts` defines app and device filters. The usage report a linked client reads
(`src/remote/hub-usage.ts`) shows `LINKED_CLIENT_FOLDED_CLIENTS` (clients newer than its roster) as
`unknown`, so `src/server/hub-usage.ts` sets `linkedClientRoster` and that report's `client=unknown` selects
them too, in `matchesUsageSource` and the filter index alike; the hub's own dashboard keeps them apart. A Codex filter includes recognized
Codex clients and legacy Codex-surface rows; it reports the latter as a separate unclassified
count, without assigning a client subtype. A no-key filter means the stored key ID is absent,
including pre-attribution and environment-admitted rows; it does not prove physical origin.
`src/usage/summary.ts` applies filters before aggregation and retains range-aware unclassified
counts. When provider/model filtering removes combo attempts, it recomputes the retained request
status using the same status facts as model and provider counts, excluding usage-less attempts
that never sent or were answered locally. Model and provider attempt counts use the same eligibility
in unfiltered reports; unchanged attempt sets retain the recorded row status.
`src/server/management/usage-aggregate-cache.ts` keys retained aggregates by both source
dimensions, and `src/server/management/logs-usage-routes.ts` validates the complete query before
special projections. The device inventory requires a dashboard session and refuses child scope.
`src/usage/filter-index.ts` reads candidates for those dimensions and for provider, model,
API-key, client IP (`clientAddress`), and window bounds. `src/usage/filter-index-candidate-plan.ts` builds the shared SQL for
candidate reads and plan diagnostics. The client, surface, admission, and `client_address` columns mirror `source-filter.ts` and `request-attribution.ts`
exactly (`scanUsageLedgerCooperatively` normalizes `clientAddress` before indexing), so the index can over-select but never reject a row the accumulator would keep. The
accumulator re-applies the authoritative filter to every candidate, and whole-ledger invalid and
oversized diagnostics come from the index rather than from the selected rows.

The candidate index is a disposable SQLite projection (`usage-filter-index-v10.sqlite`, the schema version being part of the name) that records each
complete row's byte offset, the fields above, and one attribution per provider/model the row can
match. Schema version 10 makes its three sparse row indexes partial, so each holds only the rows its
candidate branch can select: `idx_usage_rows_client_address` (`client_address IS NOT NULL`),
`idx_usage_rows_admission` (configured admission with a non-empty key), and
`idx_usage_rows_unattributable` (`unattributable = 1`). `idx_usage_rows_key` and
`idx_usage_rows_client` stay full because candidate reads seek them for `IS NULL` rows. `src/usage/ledger-scanner.ts` supplies both halves: `scanUsageLedgerCooperatively` reports the
row offset during ingest, and `readUsageLedgerRowsAtOffsets` re-reads only the selected rows under the
same identity, row-ceiling and torn-suffix rules. The first filtered request after a cold start (the
index missing or invalid) gets the pending answer, a 503 with `Retry-After`, while the background
build runs one cooperative full ingest; it never ingests inline. Appends ingest only new bytes, and
every later filter reuses the projection. Candidate offsets are selected and consumed in bounded keyset pages, with a
timer yield between pages; each page rechecks the published generation before it is read, so broad
filters neither retain the complete offset set nor monopolize the event loop. A replaced, truncated
or same-size rewritten ledger rebuilds it, a write
observed during a row read re-verifies the selected bytes before publishing them, and a recorded
offset that no longer frames a complete row drops the projection instead of serving a partial
answer. `usage.jsonl` stays authoritative and is never truncated or rewritten.

The archive reads use the same projection for one more fact: the live ledger's earliest finite row
timestamp (`verifiedUsageLedgerMinimum`), which bounds where the archive's coverage ends. It is the
published generation's `min_timestamp` meta, accepted only when `generationValidated` holds and the
recorded ledger revision is exactly the current one; reading it writes nothing. Both it and the
passive candidate read decline a generation whose ledger is the same file but shorter than before,
or as long but different. They mark the generation in memory only, with one ticket per change, and
the next writer-owned refresh records the mark and rebuilds. `src/usage/filter-index-invalidation.ts`
owns that in-memory state (the pending ticket and the live observation); `filter-index.ts` reaches it
only through the module's functions. Every read keeps a live observation per
index path (`liveObservations`), whether or not it issued a ticket. Before any SQLite access
(`observeLiveRevision`), the first sight of the file sets a baseline, same-file growth advances it,
and a shrink below it, or a same-length rewrite, issues a ticket at once. A truncation a process
sees while another connection holds the index locked is therefore kept, even in a process whose
earlier reads only saw the full file. Every sample, growth included, stays unresolved until a
metadata comparison, since a file longer than this process last saw can still be shorter than
another process indexed it, and a later, larger EOF never erases it. After a successful metadata read
(`observeAgainstIndex`, also in `refreshOnce` before it chooses an append), the unresolved sample and
the live revision are compared with the persisted source revision. A sample shorter than it
declines that generation, which covers a process whose first read happened under the lock. A ticket
issued before the metadata read is bound to that generation without a second ticket, and a declined
generation issues no more. The published generation keeps describing the longer file until its
rebuild publishes, so a fresh ticket from every read meanwhile would fail that rebuild's
publication fence each time. Growth during the rebuild therefore issues nothing, while a genuine
second shrink issues a new ticket and retires the staging. A regrowth that restores the last 64 KiB
before the indexed
boundary would otherwise pass the append's boundary digest and keep the old rows and minimum. An
archive read never ingests to answer. When the minimum is unverified, an active read that finished
within its deadline, and withheld an archive segment for that reason, calls
`scheduleUsageFilterIndexRefresh`, which starts one shared refresh per home on a later
turn. That refresh uses busy timeout 0 and retries on timers, so SQLite's synchronous busy wait never
holds the event loop. It joins no running ingest and does nothing unless the index is still behind. A
passive read schedules nothing (`structure/usage-archive.md`).

Each candidate page is one keyset statement per branch, and every branch index is ordered
`(generation_id, <equality prefix>, byte_offset, ...)` so its own `ORDER BY byte_offset LIMIT` is
served by the index walk. A window disjoint from the published span needs no candidate branch, and a window that contains neither
published endpoint first seeks `idx_usage_rows_timestamp` for one published row in the interval, so an empty window
costs a seek and not a walk of the generation. A non-empty window pages on `idx_usage_rows_window` rather than a
timestamp-ordered index, why a lone provider or model pages from
`idx_usage_attr_{provider,model}_offset`, and why the Codex roster is expanded one label per branch
instead of `client IN (...)`: each of those alternatives would otherwise force SQLite to sort the
whole match set on every page, which made a deep page cost seconds on a large ledger -- more than the
streaming scan the projection exists to replace. The pager keeps one fetch cursor and one surplus
buffer per branch, so merging the branch heads returns one ascending, de-duplicated page bounded by
`CANDIDATE_PAGE_SIZE` while each candidate is fetched about once; a branch that fetched past what
the merge needed carries that surplus into the next page instead of reading it again.
`tests/usage/usage-filter-paging.test.ts` asserts that no paged branch plan carries a temp B-tree,
and pins branch-cursor order, the page bound, and the corrupt-projection rebuild.

The index keeps its `-wal` and `-shm` sidecars after the last connection closes
(`SQLITE_FCNTL_PERSIST_WAL` on every connection that can write, set only once the file classified
as this projection). No refresh forces a checkpoint. SQLite checkpoints automatically at 1000
frames, and the 4 MiB `journal_size_limit` is the size the WAL file is truncated back to when a
checkpoint lets the log restart, not a cap: a reader holding a read transaction keeps the log from
restarting, so the WAL grows past the limit until that reader releases, while new readers see every
commit throughout. A writer connection runs `synchronous = NORMAL`, so a commit does not sync the
WAL on the serving thread; the index is a projection of the append-only ledger and stores the ledger
offset it covers in the same database, so a power loss drops the last commits together and the next
refresh replays them. What still syncs under NORMAL is a checkpoint, which runs inside the commit
that crosses the 1000-frame threshold, and the last close. The one explicit checkpoint is a `PASSIVE` one at the end of a reclaim run that
returned pages with `incremental_vacuum`, so the main file shrinks on disk. Creation registers the
sidecar names up front; an existing projection whose names were never recorded (a 0-byte file left
by a crash before the first open) registers them on the first open after they exist. SQLite's
default deletes them on the final close, which changed the config directory on
every filtered query. On Windows, rewriting a directory’s inheritable ACL can move `usage.jsonl`'s
ChangeTime without a content write. A stale directory observation now gets a fresh ACL check
before that rewrite (see [configuration](config.md)); a real change of ledger revision still invalidates the index.
`tests/usage/usage-filter-index.test.ts` asserts that filtered queries after the first leave the
directory's entries and times unchanged.

The reader also receives the snapshot's revision, boundary offset and trailing digest. When the
revision moved since the snapshot it re-verifies that boundary before trusting any offset, so a
rewrite between the index refresh and the row read becomes a rebuild rather than a silently
different row set; a candidate that no longer normalizes is reported unreadable for the same reason.
At an unchanged size a moved revision is always a rebuild, because the file cannot have grown: the
trailing digest is only the append contract for a file that grew, and a rewrite earlier than that
window accompanied by growth remains the base aggregate's documented limit. An empty selection still
performs this validation, so a query with no candidates cannot skip it, and a retained projection
that reports "unchanged" validates the ledger the same way before returning.

Growth is measured against the physical file size the snapshot recorded, not the processed byte
boundary. A torn final row leaves the file larger than the boundary without being new content, so a
snapshot taken with a torn suffix has a physical size above its cursor; a later same-size rewrite is
therefore a rebuild rather than an append, while an unchanged torn suffix settles as "unchanged"
without re-reading the ledger.

Rows belong to a generation. SQLite keys rows and attributions on an integer `generation_id`
allocated by the registry (`INTEGER PRIMARY KEY AUTOINCREMENT`, so a retired number is never reused
in one file); the UUID stays the public token in meta, snapshots, pagers and test hooks, because a
number identifies a generation only within one file. A published token the registry cannot map is an
unusable projection, never generation zero. The registry lists every generation and meta names the one
published. A rebuild stages a fresh generation under a writer lease and publishes it in one short
transaction fenced on the generation and cursor it started from. That transaction switches the
generation and ends the writer's lease and deletes no rows: the replaced generation's registry row,
now without a lease, is its durable retirement record, and a reader only ever sees one complete
generation. A
crash before publish leaves the previously published generation complete. An append writes into the
published generation and publishes its cursor, digest, counts and span in the same transaction,
fenced on the cursor so a stale append cannot regress it. Each candidate page re-reads meta and
selects inside its own short read transaction, and a generation or schema change aborts the read --
the per-page recheck described with the paging contract above. A published
generation that claims rows it no longer holds is rebuilt rather than served as a complete zero, in
both the active and the passive read.

The index judges an append from its own recorded size and boundary digest, so it cannot see a
shrink another cache observed if the file then grows past the indexed size again. Whether the
published generation may be extended or served is therefore recorded in the index database, so a
restarted process, a peer process and a passive reader reach the same verdict. A writer-owned path
that observes a destructive change (`src/usage/revision-observation.ts`) increments
`source_invalidations` in the index of that ledger's own home. Within a process, the index and aggregate
consume the same observed transition once, in either order. A full ingest records the count it
started under as the generation's `validated_invalidations` inside its publish transaction, which
is refused, and the staging retired for a retry, if the count moved or the live file changed
identity. Two writes switch the connection to `synchronous = FULL` outside any transaction and
restore NORMAL on every path: the `source_invalidations` increment and a full ingest's publish, so
that after a reboot a ledger that shrank and regrew cannot look valid to another process. When an active or passive observer sees the change, it takes a fresh read-only snapshot of the registry's
allocation counter, including unpublished writers. An unreadable registry supplies no ordering evidence. A valid full
ingest covers the observation if it read the exact observed revision or its generation was allocated later in that same
registry. File timestamps can move between the observation and the scan without affecting this ordering. The published
`ingest_order` is bound to its generation UUID; allocation numbers from another index or an older writer's unmatched
stamp prove nothing. A legacy carry can have an exact revision key without a full scan, so that key alone never suffices. Appends preserve the full ingest's order and a carry supplies no full-ingest proof. A writer rechecks
coverage under the lock before incrementing; a reader may adopt a provably later scan without writing
(`tests/usage/usage-filter-index-trust.test.ts`). A generation is valid while the two counts are equal: any process adopts it, and only an
invalid one is replaced. An invalid generation is never extended or served: the active refresh
ingests in full, the active reader and every candidate or projected-row page re-check the counts in
their own read transaction (a page of an invalidated generation throws rather than return partial
counts), the published-generation lookup behind cached filtered and picker answers returns no
generation, an extend-only refresh and `usageFilterIndexExtendable` refuse, and the passive read
returns no answer. A passive read (a Remote Link request, and the background work it starts)
writes nothing to the index: a destructive change it observes, in the passive index read or in any
usage cache lookup, is only marked in memory, which declines the generation in that process, and the
next writer-owned index refresh records it unless a full ingest covers it. While the write is deferred
(busy timeout 0 with backoff), the observer declines any generation it cannot validate.

Rewriting the live `usage.jsonl` in place is unsupported. Nothing in the product does it: one
appender writes the ledger, and the scheduled trim replaces it only through a published cutover. Truncation and
replacement by a different file are detected from the file's identity and size wherever they are
read. An in-place rewrite that keeps the same file and the index's boundary digest is detected only
on a best-effort basis, and only by a process that saw the larger file first: an increment that
process could not commit before it exited is lost, and another process's retained answers do not
learn of it. The usage archive catalog's generations (slice 3) replace the live file instead of
rewriting it, which removes this case.

A staging generation registers itself and its writer pid before its first row. A failed attempt
ends its own lease in a finally; a process that dies without running it leaves a lease whose pid is
no longer alive. Retired, failed and abandoned generations are all removed by one background
reclaimer (`scheduleRetiredGenerationReclaim` in `src/usage/filter-index.ts`), scheduled after a
publish or a failed attempt and whenever a refresh notices a leftover; neither publication nor a
refresh deletes rows itself. Deleting a whole generation in one write transaction stalled the event
loop for seconds (1.7 s, 1.3 s and a 1.3 s commit on a 725,946-row index), so the reclaimer removes
at most 2,000 rows per table per transaction in primary-key order (for attributions the whole
`(byte_offset, provider, model)` key, since one ledger row can carry thousands), commits, and yields a
timer turn before the next batch; the registry and lease rows go with the last batch. Another
writer's lock fails the reclaimer at once, from its first schema read on (it opens the index with
busy timeout 0, so the event loop never waits on it); the
reclaimer closes its connection and tries again after a backoff from 50 ms capped at 2 s, so the
backlog drains after the lock is released without another index read. A generation whose writer
is alive is never reclaimed. The registry row and the lease commit together, and every batch re-reads
the published generation and the lease inside its own write transaction before deleting, so a
generation that registered, or was published, after the candidate check is never treated as retired;
a live writer's staging is left alone and its own publish fails the fence and retries. A lease whose
generation is no longer registered cannot belong to a live writer and is pruned. After a reclaim
pass, `PRAGMA incremental_vacuum(64)` runs one step per timer turn, outside any delete or publish
transaction, until the freelist is empty or a step frees nothing, so retired pages leave the file;
a refresh that finds free pages schedules the same maintenance. A fresh file sets
`auto_vacuum = INCREMENTAL` before any table exists.

A trim replaces the ledger with a smaller file, which the refresh sees as a new identity. When the
publication carries a proved direct cut (`filterIndexCutProof` in `src/usage/adjacent-cut-read.ts`: the
index describes that cut's predecessor, its recorded size fits inside the file that was cut, at least
64 KiB of its processed region survives the cut, and the row the index last counted invalid or oversized
lies before the archived bytes), `rebuild` in `src/usage/filter-index.ts` carries the published generation
instead of reading the successor from byte 0. It first ingests the successor from the moved watermark;
that scan checks the stored boundary digest against the successor's bytes at the moved offset, so nothing
before the watermark is read and a successor that does not verify costs no copy, and rows written between
the index's last refresh and the freeze arrive with it. It then copies the rows at or after the archived
byte count, each moved down by that count, in `USAGE_FILTER_INDEX_INSERT_BATCH` batches with a timer turn
between them (`copySurvivingRowsBatch` in `src/usage/filter-index-schema.ts`), and refuses the carry unless
the copied rows plus the archived ones add up to the generation's recorded row count. Invalid and oversized counts are the tail scan's alone, and the
timestamp span is read from the staged rows. It publishes through the same fenced, durable transaction as
a rebuild and does not count as a full ingest pass. Anything else (no proof, which includes every restart,
an unknown anomaly position, an unvalidated generation or one invalidated since the proof, a generation
missing rows, a successor that fails the digest, a newer cut while it copies, a rebuild that was ordered)
is the ordinary rebuild from byte 0, and a proved carry that falls back logs its reason. An ordered rebuild
that a cut interrupts stays ordered until a full rebuild publishes. While a trim has put the successor at the ledger path but not
yet installed its cutover, a refresh that sees the new identity answers `UsageFilterIndexObsoleteIngestError`
(a pending 503) and ingests nothing. The position behind the anomaly check is the `anomaly_through` meta row,
stored bound to the generation and watermark it was written with, so a publish by a build that does not
maintain it leaves it unknown, except that a generation whose invalid and oversized counters are both 0 has
none. A full rebuild whose publication changes mid-ingest stops at its next batch.
A filtered build started, or refused because another build holds the cold-rebuild slot, schedules the carry outside the
slot (`scheduleUsageFilterIndexRefresh("restage")`, only once a cut with `adjacentCut` is installed, and only
when the successor's unindexed tail is at most 8 MiB, and not again for a publication it already settled), so
the build that runs later re-reads candidates only. A full refresh that finds such a narrower flight running
waits for it and then refreshes itself.
`tests/usage/usage-ledger-publication-caches.test.ts` compares the carried answers with a fresh rebuild of the
successor.

The schema lives in `src/usage/filter-index-schema.ts` (version 9, adding `client_address` and
`idx_usage_rows_client_address`), and the version is part of the
index's filename, so a new version is a new file built by the ordinary fresh-create path. A file at
this build's name whose stamp is not exactly this version (older, newer, absent while tables exist,
or unreadable) is refused: it is never repaired, never has its schema or rows written, and is never
deleted; the writer reports it unusable and reads decline it. SQLite itself may create or checkpoint
that file's `-wal`/`-shm` when it is opened, including through the read-only handle the stamp is read
through, and this build does not prevent that. The one case that opens such a file read-write is a
file whose read-only look fails with `SQLITE_CANTOPEN`, which is what a WAL database without its
`-wal` and `-shm` sidecars does (a crash cleanup, a restore of the main file alone): the
non-`extendOnly` writer, after the private-file checks, opens it once, which recreates the sidecars,
and then judges the stamp as above, so a file stamped otherwise is still refused. A file with no
tables (zero bytes, or a crash before the first table) is initialized. `verifiedUsageLedgerMinimum`
reports a refused newer file unverified without scheduling a refresh. This build never opens, reads
or deletes the pre-v7 file `usage-filter-index.sqlite` or its sidecars; it is left in place for the
operator to remove. `extendOnly` can never create or repair: it accepts only an existing, private,
complete, current file through a non-creating open, and reports `UsageFilterIndexRebuildNeededError`
for a missing, empty or incomplete file, for a file that vanishes before the open, and for a
corrupt or missing-table failure during the append, so the background build does the repair.

Metadata is read with one `SELECT key, value` into a map, so the cursor, digest, counts and both
invalidation counters that `generationValidated` compares come from one snapshot; write fences keep
their own point reads. Reads share one read-only connection (`src/usage/filter-index-reader.ts`),
kept while the file's (dev, inode) is unchanged, closed on shutdown through the optional shutdown
registry, the serving home’s last lease release, and the test reset. On Windows an unleased home
uses one connection per borrow so an idle read cannot block file replacement. A connection is borrowed for synchronous work only: every read transaction ends
on every return and throw, a pager borrows it per page, and closing a pager retires only that pager.
The passive read commits its first snapshot before awaiting the ledger check and validates a second
one afterward. Reads that return early because the file is gone or the home changed tell the reader owner,
which closes the stale handle; after the shutdown sweep nothing opens, neither a reader nor a writer,
and the read declines. Anything that needs
the index exclusively (a lock-contention test, an operator) must release that connection first.

Opening the projection is safe against a concurrent first open. The busy timeout is set before the
first read, and a classification that meets another writer's lock rethrows the busy error into the
caller's retry; it never reads as a foreign file. A fresh file gets its whole schema in one
`BEGIN IMMEDIATE` transaction that re-classifies under the lock, so no process can observe the meta
table without the data tables, and a schema another process committed first is adopted and
verified. Under the write lock the writer rechecks the stamp and the table set, so two processes that both saw it stale cannot
drop each other's fresh tables. Loss of a data table invalidates the publication and requires a full ledger rebuild;
surviving rows and live writer leases stay in place and retired rows are reclaimed in bounded batches. Corruption, or
loss of the registry or lease table, requires a full table reset. Every ingest batch, heartbeat, lease end and publish
still re-checks that its (public token, integer id) pair is registered before writing.

The projection is created 0600 through the shared private-SQLite path. It and its WAL and
shared-memory sidecars are registered for uninstall when this module creates them, or, beside an
existing file that classified as this projection, once they appear; a file at that path that is
not this projection is never registered or modified. A passive management read opens an existing
projection read-only, requires this projection's full table set rather than a coincidental meta
table, and only uses it when it is current for the exact ledger revision; otherwise it streams,
and it never creates, writes or registers anything. The passive read makes a single attempt and
degrades to the streaming scan on any error; it does not retry. Only the active index read
(`readUsageFilterCandidates`) retries contention on three short delays (85 ms, plus SQLite's
250 ms busy timeout per attempt) before streaming, and runs a
foreign or unsafe open and a rebuild-required read through three short delays before degrading.
Any other
index-side failure -- unwritable home,
full disk, a corrupt file -- falls back to the authoritative streaming scan
instead of failing a request the scan can answer; a failure to read `usage.jsonl` itself is
propagated. A `UsageFilterIndexPageError` from a `src/usage/filter-index.ts` page read clears the
retained filtered aggregate, then retries the authoritative streaming scan under
`withFilterIndexRetry` (`MAX_FILTER_INDEX_ATTEMPTS` attempts) in
`src/server/management/usage-aggregate-cache.ts`: only a concurrent ledger replacement or an
aggregation-input change is retried, the unusable index is never re-entered, and unrelated ledger
I/O failures still propagate. A nonselective filter (`client=all`, `device=all`, no provider/model/key) still reads
every row in its window; `candidateRows` counts the rows selected and normalized for that call and
`scope` says whether that is the whole candidate set or only the appended suffix, not how many SQL
index entries were examined. `tests/usage/usage-filter-index.test.ts` asserts candidate counts against the whole
ledger, the append cursor, crash and two-writer generation handling, passive and fallback behavior,
row tolerance, query plans, and parity with a full-scan oracle.

`src/usage/app-breakdown.ts` maps only the closed recorded-client roster to report app categories:
the three Codex variants share one category, absent client fields are unclassified, and invalid
present values are unknown. `src/usage/summary.ts` accumulates per-app request, token and price
coverage within each date/surface partition after source and model projection. Clone and retained
memory accounting include these counters; filtered snapshot projection replaces them with the
filtered totals. `src/remote/hub-usage.ts` accepts the optional bounded app list while stripping
undeclared fields, and the hub computes it only for the authenticated key. Tests in
`tests/usage/usage-client-attribution.test.ts`, `tests/usage/usage-aggregate-cache.test.ts` and
`tests/server/hub-usage.test.ts` cover classification, projection, append and hub scope. The GUI
validates app categories against the backend roster, and `gui/tests/usage-app-breakdown.test.tsx`
checks that the source picker exposes the same categories apart from its all-app option.

The unconfigured-key filter compares configured-admission rows to a captured snapshot of all
currently configured key IDs; it does not prove historical deletion or device identity. Its
snapshot is included in filtered-cache identity. `src/usage/source-facets.ts` folds the bounded
30-day app/device counts in one pass, retaining individual counters only for configured IDs;
its legacy count is the unclassified subset of the Codex app option for the selected device.
Unselectable padded IDs remain in the configured membership set but are omitted from individual
rows and counted separately, so they neither hide valid choices nor become unconfigured traffic.
`src/server/management/usage-source-facets.ts` folds them from the candidate index's own columns
(`usage_rows`: timestamp, client, surface, admission kind, key id) in pages of at most 2,000 physical
rows by offset against one published generation (`nextIndexedRows` in `src/usage/filter-index.ts`),
re-checking it between pages, applying the window in the accumulator, yielding after every page even
one with no row in the window, and reading no JSONL row, since ingest already validated those rows. It keeps at
most four completed answers for 15 seconds, keyed by home, filter, key inventory and time zone and
tagged with the index generation, the last observed ledger revision and the captured window; a hit
checks the published generation from index metadata alone, the revision (growth reuses, a shrink or
same-length rewrite never does) and that local midnight has not moved the window start. A request
never folds: it answers from that cache or registers the fold in the cold-rebuild slot
(`src/usage/cold-rebuild-slot.ts`) and answers 503 with `Retry-After` at once, as it does when the
index is unusable. The session-only facets
route rechecks session and inventory after scanning, fails closed on changes and sets no-store.
Expiration after an authorized scan starts returns 401 so the dashboard clears session-scoped
results; an initial credential lacking the required dashboard scope still receives 403.
Snapshots exceeding 1,024 configured keys, 256 characters per ID or 65,536 total ID characters
are refused rather than truncated; retained accumulator estimates include the snapshot and cache
identity. Invalid ledger rows mark unconfigured reports incomplete without claiming they were
oversized. `tests/usage/usage-aggregate-cache.test.ts` covers append and snapshot identity.

`src/server/index/link-management.ts` binds new source-filtered relay reads to the admitted link
key, and `src/server/management/logs-usage-routes.ts` rejects repeated `clientAddress` params with HTTP 400. Source-filtered snapshot bounds cover only matching rows. `src/client/link-management-relay.ts`
requires JSON, a byte-limited body with a deadline, and the Home's matching source and `filter.clientAddress` echo (returning 400 on repeated `clientAddress` before relay and 502 on mismatch); it refuses
source-filtered or `clientAddress`-filtered HEAD reads with 405 because an empty body cannot confirm the scope. Summary responses enrich `attribution.byClientAddress` with per-IP tokens, measured/pricing/cost metrics, `shareRatio`, `(other)` overflow beyond top 49 IPs, and `unattributedClientAddressRequests`, and the GUI `#usage-section-client-ips` panel supports one-click client IP filtering while failing closed unless `filter.clientAddress` is confirmed. Requests without these dimensions retain the previous relay behavior and are not
newly scoped by that rule. `src/server/hub-usage.ts` binds a client-filtered data-plane read to its authenticated
key and echoes a safe scope echo without client-IP attribution; `src/remote/hub-usage.ts` projects it without key IDs, and
`src/client/hub-client.ts` rejects a missing or mismatched echo.

## Anthropic pool account tag

Anthropic pool attempts carry no `accountLogLabel`; the pool folds the account into the logged
provider (`anthropic-p<hex6>`, `formatAnthropicProviderForLog`). `anthropicAccountTag` in
`src/providers/label.ts` exposes that same suffix as a separate `accountTag` field and mints no
new identifier. `sealRequestAttemptIdentity` (`src/server/request-log-account-rotation.ts`)
derives it from the attempt's frozen provider, so a failover split carries the next account's
tag; the row's tag comes from the row's provider in `src/server/request-log.ts`. `src/usage/log.ts`
and the request-log hydration keep only `p` plus six lowercase hex digits and drop anything else.
Per-account summaries still key on `accountLogLabel` and ignore the tag
(`tests/usage/request-log-anthropic-account-tag.test.ts`).

## Prompt cache reuse

`GET /api/diagnostics/prompt-cache` reports turns that expected reuse, lost at least 100,000 cached tokens, and were their conversation's third or later consecutive such turn (`PROMPT_CACHE_BREAK_MIN_STREAK`, the streak `opencodex-prompt-cache-break` pages on) in the last 15 minutes. `src/server/prompt-cache-outcome.ts` keys `break_streak` by provider family, conversation `key_hash`, and subagent scope (never served model), so healthy turns on another served model lane reset an earlier model's streak while concurrent subagents stay isolated (`tests/usage/prompt-cache-continuity.test.ts`). A single miss is left out: Antigravity's provider evicts an idle prefix on about 1% of turns, so a per-turn notice never cleared. `src/server/prompt-cache-breaks.ts` holds the newest 200 breaks in memory, cleared when the hub restarts. `tests/server/prompt-cache-breaks.test.ts` covers the threshold and retention; `tests/server/link-management-relay.test.ts` covers the authenticated endpoint.

`outbound_prefix` and `outbound_items` describe physical attempts made through the Responses pipeline, including Messages requests translated through it. Direct native Anthropic Messages bypass that pipeline and emit neither field; use their native cache-reuse observations instead. Managed Grok uses its validated conversation id, even if it supplies a thread header; an invalid id is uncomparable. Other callers need an admitted principal and a distinct thread or Claude agent. There is no sampling by key. The observer hashes the accepted WebSocket frame or the final HTTP JSON before content coding. It compares the serialized ordered field (`input`, `messages`, `contents` or Cloud Code Assist `request.contents`), not tools, instructions or provider cache state. Only an original upstream completion and a successful client outcome can install or refresh a predecessor. A repaired terminal, a buffered nonterminal, and an unsupported or truncated wire cannot. Web search and image/video rounds bind parser evidence to the individual physical response; a hidden round cannot confirm its replacement. A native injection acknowledgement does not replace the upstream completion. A client-facing refusal vetoes prefix history, not upstream accounting. The request log records the origin terminal without waiting for the client relay. If the rewritten terminal has not yet been read, the origin still emits `prompt_cache.outcome` immediately. A separate `prompt_cache.prefix` line later carries the prefix verdict and the same `request_id`, without another usage sample. A preflight read or translator enqueue is not client delivery. The final HTTP reader must take the successful terminal on its own wire (Responses terminal, Messages `message_stop` or Chat `[DONE]`); for a translated JSON snapshot or its synthesized SSE stream, taking the last output byte is sufficient without a separate EOF read. An upstream JSON read or a rejected translation is not delivery. Chat accepts a data-only Responses event by its payload type when no SSE event name is present. Native Responses, WebSocket, Messages and web search retain their existing terminal behavior and accounting even when a completion snapshot is invalid. The prefix verdict is then uncomparable. Only the Chat translator rejects the malformed snapshot on its own wire and records that failure. Error-free Responses JSON with an output array can be delivered without a status, but cannot confirm prefix history. A buffered 502 for an invalid completion carries `x-should-retry: false` even when the error frame cannot be emitted. Chat classifies a terminal by the same provider event and diagnostics whether its type comes from the payload or the SSE event name. The log keeps that status, kind and failure attribution even if the Chat client receives a different finish or HTTP status. A rejected completion snapshot fails the Chat row without counting the provider’s reported completion as a failed attempt. An eager reader and a held-open provider follow the same rule. The first terminal Chat honors supplies the request status and error code; later frames cannot turn it into a client cancellation. A failed request records the vetted request ID from the selected provider response even if its HTTP status was 200. If Chat reports a failure but the provider attempt explicitly succeeded, the warning remains and that attempt does not increment the upstream-failure counter. A completion synthesized from nonterminal WebSocket JSON is attributed to the proxy and cannot advance prefix history. Sparse completion events may omit a snapshot or status. Output limits and content filters retain their Chat finish reasons and HTTP 200, but the request row records `incomplete` and the cache outcome records `succeeded=false`. These normal cutoffs do not increment the upstream-failure counter or emit an upstream-failure warning; failed attempts and abnormal incompletes still do. An Anthropic pause belongs to the selected attempt and is reported even though its client-facing reason is `max_output_tokens`. A WebSocket completion reported as queued waits for an empty socket drain on the same turn. Closing, superseding, or exceeding the socket’s terminal wait vetoes only the prefix verdict; origin status and usage are recorded without waiting. The ordered field is limited to 4 MiB of UTF-8 JSON and 4,096 items; in an oversized envelope its location must also be found within the first 4 Mi UTF-16 code units. A large unrelated suffix does not truncate it. There are at most 4,096 committed transcripts and a separate 4,096 pending reservations. For a client-facing stream, physical reads (including upstream SSE comments, not proxy keepalives) and downstream demand are tracked separately. Client inactivity starts when the selected body is made available, not while preflight holds its head. Reading ahead or dispatching a web-search continuation does not renew that deadline. A pending outer read can survive that long only while the physical response stays active. Receipts expire after 30 minutes without observed response progress (one-second resolution); an active stream renews its own receipt but cannot revive an expired or evicted one. No prompt bytes are retained.

An outbound comparison that selects a predecessor includes `outbound_predecessor_request_id`, the
hub request ID recorded by that predecessor when it advanced the transcript. A rejected, cancelled,
or truncated attempt does not replace it. The row carrying the verdict includes the current
`request_id`, whether it is the immediate outcome or the deferred prefix event.

For translated Messages over HTTP through a key-authenticated Codex relay, the same event can
include `codex_lb_send_id`. It joins the relay's `http_bridge_send_receipt` log for the acknowledged
physical send that answered, even if the downstream response ID was rewritten. The relay log
reports whether the final sent frame carried an anchor and how many input items it contained
(`unknown` for non-list input). The hub accepts only the original completion for its own send;
replayed, repaired, or unbound terminals cannot supply the ID. An older relay can omit the
receipt without affecting the response or usage. The per-send nonce is not stored in usage samples.

When a translated Claude Messages turn reports `outbound_prefix=changed`, `inbound_prefix` compares
its parsed, ordered client messages against the same delivery-confirmed predecessor. It uses the
predecessor's message count, independently of how many items the translation produced. `match`
allows a tail append; `changed` includes changes to any prior message, including cache-control
fields; `shorter` means the client sent fewer messages. An unavailable source, a replaced
predecessor between capture and settlement, or a source exceeding any inspection limit reports
`uncomparable`. The limits are 4 MiB of serialized message items, 4,096 messages, 64 nesting levels,
and 65,536 JSON fragments (including punctuation), so a dense array of tiny values cannot consume
unbounded traversal work. Small fragments are hashed in batches of at most 16 KiB. `match` does not
prove the full prompt matched. The comparison excludes top-level tools and system fields; for
example, a changed system notice can become a different outbound input item even when the incoming
messages match. The verdict does not change usage estimates or alerts.

When the comparison identifies a field on a translated Messages request sent as Responses `input`,
the prefix verdict also includes `inbound_change` or `outbound_change`. Each path is local to its
side: `1.content[0].text` names the second message or input item and its first content block. The
observer inspects item fields and direct `content` and `summary` blocks in order. It reports `other`
for names outside the protocol allowlist, `item` for a whole item, and `field_order` when fields move.
Deeper values are compared as a unit. If `cache_control` differs first on ingress,
`inbound_non_marker_change` reports the first remaining difference, or `none` if the entire
established prefix matches after excluding the observed marker fields. An unavailable, evicted, or
incomplete capture omits a location it cannot determine; omission does not mean the input matched.
At most 128 snapshots of up to 2,048 tags each retain field labels and digests in process memory.
The log contains only positions and fixed labels, never field values, caller-defined names, or digests.
The paths identify the first observed differences, not the program that caused them or the state of
an upstream provider's cache.

`src/server/prompt-cache-outcome.ts` emits `reuse_schema=1` with a process epoch, expectation,
reason and coverage alongside the usage fields. `succeeded` reports the finalized request outcome;
`usage_status` reports the usage status of the answering attempt when known. On Antigravity pass-through
generation turns, the line also emits typed `agy_usage_observation` when an observer records a reason,
including on a failed relay, and closed-enum relay upload telemetry (`relay_decoded`, `relay_encoding`, optional `content_encoding`,
`wire_bytes`, `decoded_bytes`). This distinguishes a
successful request with missing usage from a failed request or a short measured prompt. The line also carries `account`, the
serving account's digest log label when `ACCOUNT_LOG_LABEL_RE` accepts it (never on a combo parent's
line, which stands for every leg), and derives `key_hash`
from the conversation id or else the harness session, so a conversation served by two accounts is
visible for providers whose `provider_id` names no account. `src/server/prompt-cache-observer.ts`
binds the final native physical send to its response and supplies its completed, merged usage;
opening counters cannot replace later cache counters or determine final lost tokens. Final usage also
reconciles the ledger anchors created by that physical send, preserving their original prefill readiness
and dispatch-based expiry. A reader finishing before its matching predecessor finalizes reports
`unknown/predecessor_pending` without expected or lost tokens; prefill alone does not authorize a
loss denominator. Missing, contradictory or unattributable final measurements leave the affected
prefix unknown rather than retain or select an opening denominator. Failed sends,
local answers and combo-parent summaries do not supply expected-token denominators. Combo children
are excluded before capture. A combo request is logged as the leg that answered it: its line carries
that leg's provider, account, model and usage, counts as a cache-eligible turn, and is judged by the
token estimate below, so a Claude Code slot routed through a failover combo is covered by the same
alerts as a direct route. A combo that no leg answered keeps `provider_id=combo` and
`unknown/combo_parent`. Translated transports and relays with hidden accounts get no ledger
verdict; relay detection uses the matching `nativeCacheProvider` and `sentProvider` context fields.

`src/server/prompt-cache-continuity.ts` estimates reuse for every eligible turn the ledger leaves
`unknown`, except `worker_failed`, `credential_changed` and `cache_domain_changed`, which recordings
count by name, and the turn keeps a history only when its request recorded a Claude Messages shape
or its lane sets `cacheHistoryModel`. That covers every route that is not a first-party Anthropic
send (the ChatGPT pool, codex-lb, Kimi) and Anthropic turns whose prefix the ledger could not anchor.
A Responses or Chat Completions client records no shape, and a conversation key alone can span
parallel transcripts, so its turns stay unjudged rather than compare transcripts with each other. It keeps, per
conversation key, served model and Claude Code agent id (a subagent that shares its parent's key has
its own transcript), the previous turn's provider, serving account, prompt size, what it left
cached, arrival and finish times and request-shape hashes, for up to 16,384 histories. What a turn
leaves cached is its reads plus its writes on either Anthropic account-pool instance, which cache only up to the client's breakpoints, and the whole prompt elsewhere. The instance is the one the request path resolved (`configuredAnthropicInstance`, carried as `anthropicInstance` on the request log context), never the provider's name: a custom provider named `anthropic2` is judged by the whole-prompt rule. A turn that arrives within the horizon of the previous
finish (30 minutes on the ChatGPT backend, direct or through codex-lb, whose usage reports
`ttl_30m_tokens` and `ttl_12h_tokens` write classes; 5 minutes elsewhere, including Antigravity
independently of its 30-minute session-account pin `AGY_CACHE_LIFETIME_MS`), from the same provider and
account, with a prompt at least half the previous one, reports `reuse/token_continuity`. It expected
the smaller of the cached amount and its own prompt, rounded down to 128 tokens; a turn that read
under 90% of that reports the difference as `lost_cached_tokens` with a `break_cause`
(`tools_changed`, `system_changed`, `first_message_changed`, `prompt_shrunk`, `opening_unchanged`
when tools, system and first message all match, or `opening_unknown` when the request was not
Claude Messages and recorded no shape). Where no shape was recorded, a loss is reported only after a
turn of that history held its cache (read at least 90% of what the previous turn left cached) on the
same provider and account: token continuity alone cannot show the provider holds a prompt it has
never served from cache, so a served model that never does reports
`unknown/no_observed_cache_read` instead of its whole prompt as lost on every turn. A turn that read
90% or more expects what it read, capped at the cached amount, so an ordinary shortfall is never loss.
A first turn reports
`fill/no_observed_predecessor`, a later arrival `expired/ttl_elapsed`, another provider
`moved/cache_domain_changed`, another account `moved/credential_changed` (replaced in
`src/server/prompt-cache-outcome.ts` with `account_move_cause` — `pool_usage_limit`,
`pool_transient_detour`, `pool_placement`, `pool_binding_moved`, or `pool_key_rotation` — whenever
`account_move_class=pool`), and a prompt under half the previous one `fill/prefix_changed`; none of
those carries expected or lost tokens. An OpenAI account move with an `unusable` affinity release
reports `account_move_cause=unknown` instead of inferring a credential change. Its legacy
`account_move_class=credential` keeps the move visible to account-move alerts; the class does not
identify the cause. When the original bound-account eligibility check observed the usability failure,
`prompt_cache.outcome` logs its code as `affinity_unusable_reason`. Request history keeps the same
optional code as `affinityUnusableReason` and returns it as `affinity.unusableReason` in the route
explanation. An earlier clear with no observed check leaves the code absent.

`src/server/prompt-cache-observer.ts` persists
`pool-seat-releases.json` beside `prompt-cache-continuity.json` so usage-limit seat releases survive
restarts. A turn that
arrived before the remembered turn finished is not judged and never replaces a later arrival. A
read counter that is negative or larger than the prompt is not scored. The estimate reads token
counts, not prefix bytes: it under-counts loss after the horizon and after a compaction that kept a
warm opening, cannot say which bytes changed, and identifies a transcript by the request shape's
agent id or, on the Antigravity pass-through, the cascade id its body labels name: a turn with
neither keeps no history, so parallel transcripts sharing one caller-supplied session id are never
compared with each other, though a real loss on such a lane is not reported. A request
answered on a retry is judged by the answering attempt's own usage status. A lane whose logged model
is not a model sets `cacheHistoryModel` on its log context: the Antigravity pass-through starts it at
null, which leaves the turn unjudged, and sets it from the response's `modelVersion`, which is what
keeps its turns judged without a request shape and is also the served model the cache line reports.
Before the estimate
existed no alert evaluated an OpenAI turn: all 16,540 turns of the two OpenAI routes logged
`unknown` over 12 hours on 2026-11-30 while 62 of them re-read 22 million tokens the turn before
had cached (`tests/usage/prompt-cache-continuity.test.ts`).

The native observer records dispatch identity before sending and readiness from a valid complete
`message_start`, or a valid buffered Messages result. Non-strict prefill is observed before OAuth
name restoration and model echo, so a qualified client selector cannot hide or invent a model mismatch.
Configured authentication headers remain unknown; OAuth identity includes the credential generation.
Native completion releases captured observations even when no outcome log is emitted. Only a confirmed
hashing job can outlive that completion, until its worker reply or bounded deadline releases it.

Response chunks are forwarded before observation. Validated prefill yields to the event loop before
copying or starting the resident `src/server/prompt-cache-observation-worker.ts`. Copying yields between
256 KiB binary chunks or 32,768-code-unit string segments without splitting surrogate pairs. The worker
concatenates transferred chunks and hashes them. Admission reserves the source, transferred chunks,
worker concatenation and bounded scratch within the ledger's pending budget; insufficient capacity
reports `worker_backlog` without rejecting the request. Neither forwarding nor final logging waits for
hashing: a fast buffered reply can report `hash_unavailable` while its confirmed prefill subsequently
becomes evidence for a later request. A walk that throws inside the worker marks only its own turn
`worker_failed`. A worker fault (its `error` event, a failed spawn or post, or 10 seconds without a
completion while jobs are outstanding) terminates the worker and marks every pending turn
`worker_failed`. Completions are read from a counter the worker shares with the main thread, so a
reply still queued behind a stalled main loop counts. The window starts when a job is posted, not
when copying starts, and a 250 ms check that fires more than 250 ms late restarts it: on a
CPU-starved hub, main-thread stalls of up to 5.7 seconds had faulted a worker that answers in
milliseconds. Lag never extends a window past 60 seconds without a completion, so a hung worker on a
chronically lagging hub still faults. New
sends stay `worker_failed` for a doubling backoff from 1 second up to 5 minutes, which resets on the
next successful reply, and the next send after it rebuilds the worker. Each fault logs its path and
detail without prompt bytes. A latch for the observer's lifetime blinded production cache alerts
within 52 to 82 minutes of every hub start.

`src/server/prompt-cache-prefix.ts` owns byte-preserving position identities and unsupported shapes.
A string message content or system prompt and its single `type,text` block share one identity, because
Claude Code sends the block form only while that message carries the cache marker.
`src/server/prompt-cache-reuse.ts` owns dispatch-time history, bounded pending memory, expiry and
measured anchors. Each prefix indexes the retained records directly, in account and insertion order;
classifying a send does not look each historical version up again by ID. On `prefix_changed`, account
move attribution compares against the conversation's newest ready predecessor rather than an older
pre-handoff anchor, and when the per-transcript continuity estimate takes ownership of an unknown
ledger verdict, `src/server/prompt-cache-outcome.ts` derives `account_move_cause` solely from that
estimate. Exact credentials share their observed cache namespace; different credentials
share only with evidence from `src/routing/identity-domains.ts`. With no workspace evidence a
credential change reports `unknown/credential_changed`, not a proven cache-domain move.
Expected and per-event lost tokens require a reachable, unexpired measured anchor. The
`tests/usage/prompt-cache-reuse-paths.test.ts` boundary proves native byte preservation, prefill
observation, answering-send attribution and exclusions; the two adjacent cache tests own hashing
and ledger timing semantics.
