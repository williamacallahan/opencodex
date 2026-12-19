# Account Quota Snapshots

`src/codex/quota.ts` and `src/providers/account-quota-disk.ts` persist last-known account
quotas for restart recovery. The ownership marker, snapshot shapes, and bounded legacy-file reads live in
`src/codex/quota-handoff.ts`; WHAM usage parsing lives in `src/codex/quota-wham-parse.ts`. The Codex snapshot is the JSON file `codex-quota-cache.json`, the only read authority. With
`OPENCODEX_QUOTA_SQLITE=1` a shadow copy is also written to `codex-quota.sqlite`
(`src/codex/quota-store.ts`: WAL, `synchronous=FULL`, the private-file and sidecar protections of
the affinity store) from the same in-memory state: a `quota` table (display quota and main-policy
evidence, independently nullable) and a `sample` table of bounded observation history keyed by a
stable insertion `seq`, so equal timestamps keep arrival order. The shadow is never read, so it
cannot win over a newer JSON. It is replaced wholesale on the first commit after hydration, after a
clear-all and after any failed commit; otherwise a flush is one transaction over the rows marked
changed plus the history inserts and evictions `CodexQuotaHistory`
(`src/codex/quota-history.ts`) tracks by key. A single worker thread
(`src/codex/quota-store-worker.ts`, driven by `src/codex/quota-store-client.ts`) owns every shadow
write; after a request timeout the worker is terminated and no replacement is spawned until the old
one has exited, and memory keeps serving meanwhile. Unset, no database or worker exists.
With `OPENCODEX_QUOTA_SQLITE_AUTHORITY=1` as well (a second default-off switch, effective only with
the first) the store is the read and write authority. Ownership moves one way, by an explicit
marker and the database's own identity, never by timestamps (`src/codex/quota-handoff.ts`). The
marker is `codex-quota-handoff.json` (`{owner, store_id, generation}`, written with fsync of the
file and its directory, and a failed directory sync fails the write). States: `json` (the switches
off, byte-identical to the behavior before the store) and `sqlite`. The only automatic transition
is JSON to SQLite, once: the first start with authority on and no database identity imports the
JSON snapshot in one transaction that also stamps a random 128-bit `store_id` and `generation = 1`
into the store's `meta` table, and only after that commit is acknowledged writes the marker. A
failed marker write aborts the process into the held state. There is no automatic return to the
JSON, no re-import, and no epoch, mtime, or "marker accepts the database" window. With a marker
naming `sqlite`, the store loads only when its `store_id` equals the marker's and its `generation`
is at least the marker's; every later commit is refused unless the store still carries that
`store_id`. Anything else is ambiguity: a missing, empty, or replaced database, a missing identity,
a different `store_id`, an older generation, an unreadable or malformed marker, a database that
carries an identity but no marker (a crash between the import and the marker), a marker naming
`sqlite` while authority is off (the JSON is stale), and authority on over a marker naming `json`.
Ambiguity never writes either store and never picks a side: inference admission and readiness stay
held (`src/lib/inference-hold.ts`; routes answer the retryable `server_restarting` 503;
`getMainAccountHardLockStatus` reports the existing blocked state), the exact reason is logged once
a minute (`quota ownership is held: ...`), and each log line also increments
`opencodex_storage_write_failures_total{store="quota_store"}`, so an alert on that rate fires while the
hold lasts. The hold is re-evaluated every five seconds, so an operator repair (restoring the
matching database, or removing a stray marker and database to start over) takes effect without
a restart; fresh main-account observations never lift it.
The only way back to the JSON is the operator's `POST /api/codex-auth/quota/handoff`
`{"action":"export"}` (`runQuotaHandoffAction` in `src/codex/quota.ts`): it pauses every store
write (a save already in flight finishes or fails and is never dropped; a failed one is still in
memory), writes the hydrated in-memory state, pending hard locks included, to the legacy JSON
durably (file and directory fsync), bumps the generation, writes the marker `{owner: "json"}`
durably, and leaves the process in a terminal held state ("exported; restart with the switches
unset") that never resumes store writes. A failure at any step fails the action, keeps the saves
paused and the marker on `sqlite`, and the action can be repeated. With the switches unset and
marker `json` (or no marker) the next start uses the JSON as before. With the switches unset and
a marker naming `sqlite` (a rollback without an export) the process stays held and alerts rather
than silently reading the stale JSON. Ordinary JSON saves with the switches off keep their old
write path; only the marker and an exported JSON use strict directory-sync failures.

Hardening around that design. With the switches unset a marker is ignored unless it names `sqlite`
(a malformed file, an unreadable one, a `json` one, or a version 1 `{owner, epoch}` one never changes
the legacy path, and the inference hold stays gated on the authority switch as before; only a marker
naming `sqlite` raises it). A marker write that fails after the import commit pauses saves and holds, and
is retried in place every five seconds until it lands, then the hold lifts; a clear-all during the import
window does not skip it. Every owned commit advances `meta.commit_seq` inside its transaction, and the
process keeps a high-water mark outside the database (`codex-quota-highwater.json`, `{store_id,
commit_seq}`, written durably at the import, at most every 30 seconds after a commit, and at shutdown):
a database with the marker's `store_id` whose `commit_seq` is below that mark (a restored backup) is
held. The bound: a copy older than the last mark write by less than 30 seconds of commits is not
detectable. A `-wal` or `-shm` file with no database beside it is held rather than adopted by the next
commit, so replacing the database means replacing or removing its `-wal` and `-shm` with it (a main
file restored without its log cannot be opened read-only and also holds). An export that fails part way
holds, counts a storage failure, and can be repeated; concurrent exports share one run, so the
generation advances once. The handoff route sits under the existing management authentication; it has
no CLI verb. Coming back to SQLite after an export is a new first enable: stop the hub, remove
`codex-quota-handoff.json`, `codex-quota-highwater.json`, `codex-quota.sqlite`, `-wal` and `-shm`,
then start with both switches set; the JSON written by the export is imported once.
A first-start clear-all that commits an empty store owes its marker exactly like an import (hold,
saves paused, retry every five seconds); a clear-all that arrives while a marker is owed empties the
store as soon as the marker lands, so cleared rows cannot return; a shutdown flush makes one last
marker attempt; and while a marker is owed the process does not re-read the store, because a file
left behind by a failed durable write is not ownership.
Until the store is read and the process's first whole-state commit is acknowledged, inference
admission and readiness are held (`src/lib/inference-hold.ts`; routes answer the retryable
`server_restarting` 503) and `getMainAccountHardLockStatus` reports the existing blocked state.
The retired short or monthly window a live main observation proved while the disk read was pending stays retired when the late read replays, and a partial reading made while hydration was pending is replayed over the hydrated policy rather than replacing it. Each store commit is timed from post to acknowledgment on its own `store="quota_store"` storage-write series (the in-worker BEGIN to COMMIT time is `opencodex_quota_store_commit_seconds`; the JSON files whose names contain quota, cooldown or reset-seen stay on `store="quota"`), and the first acknowledgment logs the startup-to-ready duration once. With the store on, a shutdown flush that is not acknowledged within two seconds, or whose commit
failed, rejects and is logged. Hydration retries an I/O failure (at most once a second; held ownership every five seconds) and merges the late read beneath live
updates, explicit clears and a main policy replaced meanwhile; no flush rewrites the JSON while it
is unread. A clear-all and a queued flush never cross: the coalesced write slot belongs to one clear
generation. Failed flushes retry with a capped backoff and the shutdown flush retries dirty state.
The Codex data also carries
bounded observation history
and separately identity-bound main-policy evidence; provider snapshots include Kiro's
identity-bound exhaustion verdicts and Anthropic's private credential-generation digest (plus optional private `anthropicSharedRelayedAt` timestamp for cold-start shared-hold hydration, coalesced with snapshot timestamps) in the
existing row snapshot. Anthropic hydration strips that metadata from public quota bars, keeps its
probe clock at zero, and treats missing or mismatched ownership as historical rather than current
routing evidence. Only matching current ownership is persisted. Beyond six hours, a future reset keeps only its own window (or current `resetGrant` within `PASSIVE_OBSERVATION_MAX_AGE_MS` and before `validUntil`) for up to eight days; it cannot extend an undated sibling measurement.

## Automatic Pool Luna Reserve

Pool WHAM reads opt in with `x-openai-codex-luna-reserve: 1`, including a 401 replay.
`src/codex/pool-reserve.ts` reuses the Reserve grant predicates and stores an independently timed
`Luna Reserve` custom window with its own `observedAt`. A non-granting response retracts that window
without changing the ordinary weekly bar. The existing account DTO, persistence and dashboard carry it.
Only automatic stored-account requests for `gpt-6-luna` may use it. Every such request goes first to
Reserve on a seat whose included usage is spent; only when no such seat can serve Reserve does it use
Luna on a seat with included usage, then previously consented fresh credits, then the existing refusal.
Among eligible seats, the router prefers a fresh reported grant below 100% or a completed Reserve
turn observed within six hours on the current credential. Reported grants are also fresh for six hours.
ChatGPT serves `gpt-reserve` without reporting a grant, so when neither kind of evidence is available,
one real turn at a time can try an unreported seat. Inconclusive trials are paced five minutes apart.
Every refusal holds the seat for six hours plus 0 to 15% deterministic per-seat jitter, so spent seats
do not re-ask together. The episode count is the `reserve` scope's `consecutiveFailures`; a refusal inside the
previous wait without a lease belongs to the same episode. A served Reserve turn resets it, and so does
an ordinary quota cycle that follows the refusal (the seat's quota read unspent, or its spent window
is a newer one). The count and its hold persist across restarts for 12 hours past the wait
(`codexReserveProbeHorizonMs` in `src/codex/routing/cooldown-math.ts`). There is no additional usage poll.
The same holds for every Reserve judgment: a missing grant window, a `pro_rate_limit_reached` banner,
an absent catalog row or one refused request never shows that Reserve is unavailable; only served
`gpt-reserve` requests show that it works. Each attempt of an automatic pool Reserve turn
logs `wireModel: "gpt-reserve"`, and `/api/usage` and `/api/usage/archive` report model `gpt-reserve`
for those attempts, so the hub counts them; codex-lb's `/v1/usage` `luna_reserve.served_*` fields
report them for the codex-lb route. A
stored window that is full, elapsed or stale keeps the seat out, and `poolReserveHoldResetAt` holds a
selected seat in that state for 60 seconds rather than sending. A thread bound to a seat with included
capacity does not keep Luna there: a soft binding never outranks Reserve, while a thread already
served by Reserve keeps that seat. A genuine completion on an alternate establishes Reserve affinity
without changing shared affinity. An operator pin requires a fresh reported grant both at selection
and at dispatch, because a pinned request cannot move after a refusal.
A Reserve refusal cools only the seat's `reserve` health scope and leaves its shared quota untouched.
That cool ignores the refusal's announced reset, which names the seat's spent plan window rather than
Reserve: the cooldown lasts the default minute, or an explicit Retry-After. Refused seats stayed
refused until their plan window cycled (0 of 41 hours of probes recovered), so a refusal also holds the
seat off Reserve for six hours plus per-seat jitter (`isReserveRefusalHeld` in
`src/codex/routing/cooldown-math.ts`); an explicit Retry-After replaces that hold with its own wait. Graceful restart retains refusal and served evidence when
cooldown state saves successfully; listener shutdown reports a failed final save. A completion from
a send that preceded a newer refusal does not clear it, and a Pool quota refusal from a replaced
credential does not cool the replacement.
Ordinary Luna (direct `openai/gpt-6-luna` and native `/v1/responses/compact`) has one account move: another verified Reserve seat, then included Luna. It never probes an unknown seat on that retry; walking every spent seat is the job of the combo Reserve leg below, and `accountPoolStrategy` does not change for ordinary Luna.
A portable Luna combo's `reserve-only` leg snapshots the spent seats it may try. Before output, a seat-local 429 (`rate_limit_exceeded` or `usage_limit_reached`) cools that seat and can move the turn to another untried seat, including a leased unreported seat. The move rechecks that included quota is still spent and that the seat remains selectable at dispatch. A candidate lost before any send is removed from this request and selection resumes; a pool-window or spend refusal ends placement. Routed portable compaction uses the same account walk but keeps its summarizer request and compaction-item encoder. Only `gpt-reserve` may leave the strict leg. The shared pool recovery window never gates this walk, which bounds ordinary failover and transient retries instead: each seat is limited by its own probe lease, its five-minute probe interval and six-hour refusal hold with per-seat jitter, the request's send budget and the leg deadline. The walk includes a stored pool copy of the hard-locked native main login, because `gpt-reserve` spends neither included quota nor credits (`isCodexMainDuplicateExcluded` in `src/codex/account-usability.ts` returns false for `poolCapacity: "reserve"`); ordinary and credit routing still exclude that copy. A probe lease handed back before any physical send restores the seat's previous probe stamp, so a locally refused send does not lock the seat out for the interval; a dispatched probe keeps it. If placement expires before a replacement send, the alternate seat’s complete refusal remains its outcome; caller cancellation and failures after physical dispatch do not reuse that refusal. [Reserve retry accounting](transports/responses-spend.md) describes the body and send bounds. A local `CodexReserveUnavailableError` means the proposed send was not admitted; refused sends are not evidence that the provider has no Reserve capacity. The `ordinary-only` leg never consults Reserve. A portable turn leaving its spent owner retries the native target Reserve-only only while a seat can be offered Reserve; otherwise it retries native Luna on ordinary selection, because a Reserve-only retry with no seat is refused before sending and has no leg plan to fall back from. An `owner-only` turn restricts placement to the credential proved by its turn-state handle, explicit selector or recorded issuer; it does not rotate on refusal. Without a usable owner it fails closed. Coverage: `tests/server/server-combo-luna-reserve-order.test.ts` and `tests/codex-integration/codex-pool-reserve.test.ts`.
Before the selector changes scope, `src/codex/auth-context.ts` still adopts a live legacy parent binding onto the current cohort key in the existing quota scope; it decides the seat only when no seat is offerable for Reserve.
The existing selector still enforces pause, plan, credential, failure-window and account-wide holds.
Reserve uses its independent quota scope; shared Responses serialization changes only the wire model
to `gpt-reserve` for HTTP and WebSocket. The canonical Responses routing hint is derived from the final wire body, including the Reserve model and any service tier. Ordinary headers cannot renew its five-minute WHAM observation,
and Reserve headers do not overwrite ordinary quota, even when an optional Pool history writer was not
captured. The header publisher uses the normalized wire model and automatic Reserve request mode;
writer availability does not determine which quota the response describes. At the physical send, a
stored seat must still have live evidence or own the current trial; a grant that expires in the queue
cannot become an unleased trial. The trial ends on completion, failure, or cancellation. Streamed
quota refusals retain upstream retry timing. Explicit Desktop Reserve and native-main authorization
remain separate and unchanged.
The native `__main__` login has no stored row and is outside the automatic Reserve candidate set.
Without a live credential it is never chosen at all. With one it joins only the included
Luna fallback, after every seat that can serve Reserve, and it is still held at its own 100% usage.
Coverage: `tests/codex-integration/codex-pool-reserve.test.ts` and `codex-pool-reserve-main.test.ts`.

## Bounded write deferral

Both writers coalesce updates with a 2 s idle debounce and a 10 s maximum
deferral from the first pending update, measured on the monotonic clock. The provider writer skips
rewrites whose serialized content matches the last persisted snapshot; the Codex writer commits only
changed rows. `src/providers/account-quota-disk.ts`
also computes a deterministic semantic signature (sorted keys with volatile `updatedAt`,
`observedAt`, and `passiveObservedAt` timestamps stripped) and coalesces timestamp-only
refreshes — plus continuous fractional percentage drift strictly inside `(0, 100)` under
`5` percentage points from the last persisted snapshot — for 5 minutes (`1` minute while Kiro rows
or verdicts are present), while writing any integer bar change, `0%`/`100%` boundary transition,
fractional shift of `>= 5` percentage points, reset, grant, identity, or verdict change after the
normal 2 s debounce. Similarly, `src/codex/quota.ts` coalesces unchanged per-account header and
refresh touches within a 5-minute window (`CODEX_HEADER_PERSIST_TOUCH_INTERVAL_MS`), and both
shutdown flush hooks force-flush pending coalesced timestamp touches on exit.
Codex history observations deduplicate unchanged same-source (`wham` or `response-header`) samples
within a 5-minute window while preserving source transitions, and startup/periodic
temp recovery reclaims stale `codex-quota-cache` (legacy) and `provider-account-quota-cache`
atomic-write temps. Continued
observations cannot postpone the scheduled write beyond that deadline; event-loop delays
and disk failures remain best-effort. This uses bounded deferral matching the quota
reset ledger in `src/quota/reset-seen-store.ts` without making producer calls write synchronously.

`src/codex/routing/health-cooldown-store.ts` persists `codex-health-cooldowns.json` lazily per
config dir, coalescing background flushes off the synchronous event loop on POSIX via
`atomicWriteFileAsync` inside `withConfigDirHardeningSettled` (Windows keeps synchronous
publication inside ACL admission). Pure `reserveSuccess.at` advances on the `reserve` scope
within `CODEX_RESERVE_SUCCESS_PERSIST_INTERVAL_MS` (15 minutes of the 6-hour Reserve evidence
TTL) with identical remaining fields are deferred without rewriting disk during steady-state
traffic, piggybacked on unrelated flushes, and flushed cleanly on shutdown via both
`registerOptionalAsyncFlushHook` and `flushForShutdown`. `tests/storage/storage-wal-and-cooldown-coalesce.test.ts`
covers async coalesced cooldown writes and provider quota timestamp-only write reduction.

Each timer queues at most one write behind an in-flight write, replacing the queued request;
the snapshot is built when that write starts. Writes are async except on Windows, where the
synchronous writer prevents config-root ACL propagation racing publication. Atomic rename keeps
the prior complete file if the process exits before publication. Both writers register an async
flush with `registerOptionalAsyncFlushHook` (`src/lib/optional-shutdown-hooks.ts`), which
`drainAndShutdown` awaits: a debounce timer still pending is fired at once, and the wait for the
asynchronous part of the resulting write is bounded to 500 ms (`boundedSettle`), so a restart keeps the
latest snapshot and a wedged filesystem cannot hold the drain; synchronous steps (a Windows write, the
ownership lock's up-to-50 ms wait) run inside it and are not interruptible. Registration is a
module-load side effect, and `optional-shutdown-hooks.ts` imports nothing, so no `src/lab/` module
enters the core import graph.

Both asynchronous writes register their file with the uninstall manifest of the config home captured when the timer fired, independent of fsync, as the synchronous writer does: registration creates a missing home, refuses once the uninstall tombstone exists, and is checked again immediately before the rename, so a tombstone written during the write leaves the prior snapshot untouched. See [Config Ownership](config-ownership.md).
Completion, failure, and cancellation reset the deadline. Clearing all Codex quotas
cancels its pending snapshot; clearing one account persists the remaining rows with the
existing deadline. Provider cancellation discards the pending row and verdict callbacks.
Atomic replacement and account identity checks stay with the existing writer and producer.

`tests/codex-integration/codex-quota-persistence.test.ts` and
`tests/providers/provider-account-quota-persistence.test.ts` check real disk contents under
controlled timers: idle debounce, consecutive sustained-update windows, cancellation and
home reset, removed rows, latest provider callbacks, and recovery after a failed write.

When Reserve is offerable on a depleted seat, a Luna thread moves to it even from an eligible included owner; a live Reserve binding keeps its seat after the old owner's ordinary quota resets. The canonical legacy-lineage adoption preserves the original binding clocks, and the planner compares those last-use times; it creates no separate owner record.

`tests/codex-integration/codex-quota-shutdown-flush.test.ts` and
`tests/providers/provider-account-quota-shutdown-flush.test.ts` check that a snapshot still waiting on
its timer is on disk after the shutdown flush hooks settle; the Codex test also checks `boundedSettle`
returns at its bound for a write that never settles.
