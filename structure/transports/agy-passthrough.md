# Antigravity CLI Pass-through and Native Harness Accounts

## The `/agy` lane

`agy` reaches the hub with `CLOUD_CODE_URL=<hub>/agy`; the CLI keeps that path prefix on every
Cloud Code call (`POST /agy/v1internal:<method>`). The CLI cannot add a header, so a loopback relay between
agy and the hub adds the data-plane key as `X-OpenCodex-API-Key`; the key is never part of a URL. `src/server/agy-passthrough.ts` serves the
prefix on the public listener only, through one dynamic-import line in
`src/server/index/serve-options.ts`.

- **Admission.** The `X-OpenCodex-API-Key` header is the data-plane key, resolved by
  `resolveDataPlaneAdmissionSecret`; a missing or wrong key is 401. A key in the URL path is never read: the
  first segment after `/agy/` must be `v1internal:<method>`, an allowlisted read-only `v1internal/<resource>`, or `recheck/<run id>`, so a keyed URL is a local 404
  that reaches no account. A reverse proxy still logs a stale client's request path, so a client that places a
  key in a URL discloses it to that log even though the hub refuses the request. A key whose `allowedProviders` omits
  `google-antigravity` is refused. The inbound `User-Agent` must start with `antigravity/`. Only
  `POST /v1internal:<method>` RPC paths and the closed allowlist of read-only `GET /v1internal/<resource>` paths
  (`cascadeNuxes`, `buildWithGooglePlugins`, `webDocsOptions`, `agentPlugins`, and `agentPlugins/<id>`) exist;
  mismatched HTTP methods return local 405 and anything else returns local 404. The active-turn lease is taken
  after those checks and before the request body is read, so a request already uploading when a hub drain
  starts is a turn the drain waits for instead of a 503 refused at the end of its upload. At most 192
  bulk or unbounded uploads (`streamGenerateContent`, `generateContent`, `countTokens`, or `Content-Length > 16 KiB`)
  hold a turn at once under the shared `inboundBodyBudget`, kept well below the 1,024-turn gate so a burst
  of slow uploads cannot occupy every slot and refuse unrelated inference, while tiny `<= 16 KiB` non-generation
  control RPCs and bodyless read-only `GET` calls bypass that upload cap so control traffic never starves. Upload reads enforce a 120-second
  total deadline and a 60-second chunk-idle timeout (`408`), release buffered request bytes immediately after
  upstream send completes so SSE streams never retain multi-MB uploads, and decode optional hop-by-hop relay
  compression (`X-OpenCodex-Relay-Encoding: gzip|zstd`, advertised on `/readyz` as `relay-body-encoding/1`)
  before forwarding uncompressed bytes with an updated `Content-Length`. Every refusal the
  lane decides logs one `[agy-passthrough] local refusal` line carrying the request id,
  status, a reason slug, the decision stage (`admission` or `post-admission`), elapsed
  milliseconds, closed-enum encoding state (`relayEncoding`, `relayDecoded`, `contentEncoding`) and
  byte counts (`declaredBytes`, `wireBytes`, `decodedBytes`); it never carries raw header values, the path,
  the body or the account. Forwarded generation turns record the same relay upload summary
  (`relay_decoded`, `relay_encoding`, optional `content_encoding`, `wire_bytes`, `decoded_bytes`) on
  `event=prompt_cache.outcome`. The refusal response
  carries the same request id in `x-opencodex-request-id`, so an ingress access record that
  keeps that header joins its 503 to this line instead of inferring the hop from the body
  size or the timing. An upload deadline also records when body reading started (null if it
  did not) and whether the byte-budget wait, the total deadline or the chunk-idle timer ended it.
- **What changes.** The bearer becomes a pooled account's access token. The `/agy` prefix,
  hop-by-hop fields, Host, cookies, `x-opencodex-*` and the ingress forwarding headers
  (`messagesEndToEndHeaders(…, true)`) are removed. Everything else agy sent, its own `User-Agent`
  included, and the request bytes go to agy's default origin
  (`https://daily-cloudcode-pa.googleapis.com`, from the registry) unchanged. Google's status,
  headers and body return unchanged except for hop-by-hop framing; SSE streams pass through as bytes.
- **Single bounded 503 resend, connect-phase DNS invalidation, and refresh fallback.** No translation. If pre-send OAuth token refresh fails on the chosen account (outside `/recheck`), the lane tries an alternate healthy same-project owner (`chooseAlternateAgyOwnerOnRefreshFailure`, tagged as a transient detour) before refusing with HTTP 503. An unstarted headers-only upstream HTTP 503
  (`upstream-declined`, authorized by `authorizeResend("headers-only", …)` and not carrying
  `x-should-retry: false`) gets at most one bounded jittered resend (`RETRY_AFTER_CEILING_MS` cap
  honoring `Retry-After`) rotating across resolved upstream IP addresses (`resolvedAddresses`), while transport throws, non-503 statuses, client aborts, and draining stop
  without resending. Positive DNS caches (`resolvePublicAddresses` in `src/lib/destination-policy.ts`) cap IPv6-only answers to 2 s (after prior IPv4) or 5 s (initial) instead of caching a blackholed single family for 60 s, and `resolveAndSendExactly` in `src/server/agy-passthrough-send.ts` (shared across `/agy`, `/devin`, and `/vibe`) invalidates the positive DNS cache and performs a single uncached re-resolution and send when a fresh socket fails during `phase: "connect"`. Warm pinned sessions resend to the **same** account because Google scopes Gemini
  implicit prompt caches per credential; cold or sessionless calls rotate to another healthy
  same-project seat (tagged as a transient detour). A 429 cools the account in the generic OAuth pool
  (`rotateGenericOAuthAccountOn429`) at once, scoped by model family for short (`<= 60 s`) transient
  rate limits and account-wide for longer or spent holds; warm pinned sessions detour for a single
  turn across a short transient cooldown without losing their persisted pin. A bounded copy of the
  429 is then read: a quota-exhausted body (`isQuotaExhaustedBody`), or a kept reading of any age that shows a whole
  Gemini bucket spent, lengthens the hold (`agySpentHoldSeconds`) until that bucket resets, else for Google's stated
  delay, at most `SPENT_RECHECK_MS` (8 hours) less a fixed per-account stagger of up to an hour, so accounts held
  together come back one at a time. A quota refusal with no stated delay and no spent reading may name one model, so it
  holds the account for 1 hour (`UNSTATED_REFUSAL_HOLD_MS`). A running hold is never cut short by a later, shorter
  cooldown (`extendAgyHold`). A body naming a short-lived limit (per minute, "too many requests") keeps the short
  cooldown even when an older reading shows the account spent, because it says nothing about quota. After the hold the account is eligible but still ranks
  full (it is never assumed unused) until its spent bucket resets or a newer reading shows capacity; a quota answer
  that shows capacity also ends the hold at once. So a used-up account is retried only when no account with known
  capacity is left, in case Google restored it early. A 403 passes through while a bounded copy of its body is read: when
  `classifyAntigravityRefusal` (`src/adapters/antigravity-refusal.ts`) finds Google's verification
  demand, the account is marked `needs-reauth(verify)` with `markAccountNeedsReauthIfGeneration`,
  fenced to the sign-in that was sent, the same durable mark the translated lane writes. The chooser
  skips it until a new sign-in clears it; without the mark, an unused account ranks least used and
  drew every new caller. Any other 403 (a model or project refusal) leaves the account in the pool.
  Local refusals use Google's error shape with an `opencodex:` message prefix.
- **Provider row optional.** The pool is the `google-antigravity` OAuth store; the lane needs no
  `config.providers["google-antigravity"]` row. With the switch on, a row (a Google login adds one)
  is listed by `GET /api/providers` with `nativeHarness: "agy"`, the catalog lists none of its
  models, and any translated route to it refuses with a 400 naming the agy harness.

## Observed generation usage

Successful `streamGenerateContent` and `generateContent` answers expose the last wrapped Gemini `usageMetadata`
to the request log through `src/server/agy-passthrough-usage.ts`, so the request's `prompt_cache.outcome` line
carries its prompt and cached token counts. Cloud Code Assist's counters are proto3 JSON, which omits
`cachedContentTokenCount` at its default, so this reader records an absent counter as a measured zero; only
an unread usage block or a cache count larger than the inclusive prompt count leaves the cache reading
unknown. Partial or zeroed trailing SSE updates keep the largest counts reported so far, and a cache count
that contradicted its prompt stays unknown until a later update reports a cache count again. Successful
generation replies without
usable usage and failed relays with a recorded observer result carry `agy_usage_observation` with one typed cause: `unsupported_media_type`,
`unsupported_encoding`, `sse_line_too_large` (at least one SSE line exceeded 64 KiB and no
normal-sized line supplied `usageMetadata`), `json_body_too_large` (non-SSE JSON exceeded 512 KiB),
`backpressure`, `drain_timeout`, `decoder_error`, `stream_incomplete`, or `no_usage_observed`. The last case
does not by itself prove that Google omitted usage. The lane logs the RPC method as its
request-log model, so its prompt-cache history is kept per the `modelVersion` the response names, and the
cache line reports that model as the served model so the model's own minimum cacheable prompt applies; a
response that names none is not judged for cache reuse, because two models' turns would otherwise share one
history. Each subagent cascade keeps its own history too, keyed by the cascade id the body's labels name, so
a cold subagent turn is not judged against its parent's prompt. The reader sees each chunk after the relay has
enqueued it for the client and never changes, delays or fails the relayed bytes: every fault and every bound
gives the usage up instead. It reads SSE and JSON through the bounded payload observer
(`createPassthroughPayloadObserver` in `src/server/agy-passthrough-send.ts`), and gzip and deflate
through a decoder with 16 KiB output blocks fed without awaiting; brotli, zstd and stacked codings are not
read, and a body that is neither SSE nor JSON is not read at all. An SSE line exceeding 64 KiB
(`MAX_PASSTHROUGH_SSE_LINE_BYTES`) is skipped in O(1) memory until the next newline without abandoning the
turn, so trailing `usageMetadata` on large tool-call turns is still captured. Usage is dropped, and a compressed
body is no longer inflated, when decoded non-SSE JSON passes 512 KiB (`json_body_too_large`), when 256 writes
or 1 MiB wait on the decoder (`backpressure`), when the decoder errors (`decoder_error`), when the stream does
not complete (`stream_incomplete`), and when a finished response's compressed copy has not drained within 100 ms
(`drain_timeout`), which bounds how long the request log and the turn lease wait on the reader. A cancelled or failed relay records no usage. The
reader adds about 1 microsecond per SSE event (measured on a 2,000-event stream), independent of chunking
(`tests/server/agy-passthrough-usage.test.ts`).

## Observed quota

Under `nativeHarnessOnly` the hub sends Google no quota probe, so the pool's quota comes only from
Google's answers to agy's own quota calls. `src/server/agy-passthrough.ts` copies a 2xx answer to
`retrieveUserQuotaSummary` or `fetchAvailableModels` (and `loadCodeAssist`, for its project) with a
`tee`, reads at most 4 MiB of the copy, and leaves agy's bytes untouched. The reading is parsed by
`antigravityQuotaFromRelayedAnswer` (`src/providers/quota/antigravity.ts`); a models answer keeps only
its per-model rows, because its Gem/Cla rows copy one model's counter. The reading is recorded for
the serving account with `recordPassiveAccountQuota`, fenced by the config generation captured at the
account choice and bound to that slot's sign-in (`antigravityLoginIdentity`, which an access-token
refresh keeps and another login in the slot changes). The sign-in is rechecked before the write and
rides beside the row on disk (the cache entry's `identity`), and `observedAntigravityAccountQuota`
returns a row only while it matches the slot's current sign-in, so a probe-era row or another login's
row is never shown as an observation. A models answer never replaces a kept reading that has family
windows, however old, because only the summary reports the 5-hour and weekly buckets that balancing ranks by. `hasPassiveAccountQuota` treats `google-antigravity` as observed while the switch
is on: the Accounts tab shows each account's last observation (or "not observed yet"). The
Providers overview and quota bar reuse the [passive quota pool](../quota-pool.md#capacity-left)
instead of treating the freshest account as the whole provider. An observation is persisted with its
sign-in and kept on disk for 8 days (`src/providers/account-quota-disk.ts`), because an account agy
is not using gets no newer reading. Pool estimates apply the pool's shorter freshness bound. A
partial answer carries a previously spent bucket until its reset without advancing that bucket's
observation time. The chooser retains its existing hold behavior. The hub's own probe
rechecks the switch before every physical send, so turning it on mid-probe stops the retry and the
fallback. `tests/server/agy-passthrough.test.ts` and
`tests/providers/provider-antigravity-quota-retry.test.ts` cover it.

## Account choice

`src/server/agy-passthrough-accounts.ts` keeps every body valid for the token it is sent with:

- A body naming `project` goes to an account that owns that project: the stored
  `credential.projectId`, or the project Google returned on a `loadCodeAssist` this lane relayed for
  that account. Google can hand several accounts the same project (two pooled sign-ins shared one on
  2026-11-22), so among owners a bound warm conversation (`body.session`) wins first, then sessionless
  calls (`agent_monitoring`) on a fresh bound caller, then an idle (30m–24h) bound conversation on its
  10pp-rebalance check (unless `providers["google-antigravity"].oauthAccountFailover` enables sticky mode with `autoSwitchThreshold: 0`, in which case sessions and callers remain pinned until spent or cooled, then rotate once to the highest-capacity non-spent owner), then any pending manual selection for an unbound placement, and otherwise the
  least-used owner that is not cooling down (falling back to the first usable owner). An unowned
  project is a local 400; a project whose owners are all paused or reauth-marked is a local 503.
- **Per-session persisted affinity (`src/server/agy-session-affinity-store.ts`).** Every request carrying
  a session identifier (`trajectory_id`, `sessionId`, or top-level `trajectoryId` from `agyBodyView`, which also extracts top-level `model` / duplicate-`model` in that same single walk) is
  pinned to its serving account by a SHA-256 session digest in `agy-session-affinity.sqlite`
  (incremental SQLite WAL backed by `src/lib/session-affinity-sqlite.ts`, bounded to
  `MAX_AGY_AFFINITY_ENTRIES = 2_000`, `AGY_AFFINITY_IDLE_TTL_MS` 24-hour disk TTL, and fenced by
  `antigravityLoginIdentity` so changing the Google login in a slot voids its pins; flushed and
  checkpointed on shutdown via `flushAgySessionAffinity`). On first load without an existing
  database, any valid legacy `agy-session-affinity.json` snapshot is imported once into SQLite WAL
  (`meta.migrated_json = '1'`) so active seat pins survive rollout idempotently. Within the 30-minute session-account
  pin (`AGY_CACHE_LIFETIME_MS = 30 * 60_000`, kept to catch tail hits past the 5-minute continuity horizon), a warm session stays pinned across hourly
  local-bearer rotations (`callerKey` changes), sibling sessions' `loadCodeAssist` rebalances, and hub
  restarts, without touching the shared `callerAccounts` map. An idle session past 30 minutes (or an
  unbound caller at `loadCodeAssist`) rebalances via `rebalancedAccount`
  only if another eligible same-project owner is at least `BALANCE_MARGIN_PERCENT` (10) points less used,
  recording `recordPoolSeatRelease` on move so `prompt_cache.outcome` attributes the change instead of reporting `unknown`;
  otherwise it keeps its pinned account. A session leaves its account early only if that account cools
  (HTTP 429 or spent hold), is paused or marked for reauth, or no longer owns `request.project` (with
  `writeTrajectoryAcls` staying on the pinned/usable account even while cooling). Calling
  `coolAgyAccount` on a long (`> 60 s`) or spent hold records the seat release so
  `prompt_cache.outcome` can attribute the move to `pool_usage_limit`. Short (`<= 60 s`) transient
  rate limits and immediate `Retry-After` values do not record a release or evict warm session pins;
  translated family cooldowns do not update the account-wide record.
- **One-shot active-account steering (`PUT /api/oauth/accounts/active`).** Setting the active
  `google-antigravity` account commits `commitOAuthAccountSelection` and records a one-shot
  `noteAgyManualSelection` consumed (`takeAgyManualSelection`) by the next unbound conversation or truly
  unbound caller—without moving running warm conversations or letting bound sessionless calls (`loadCodeAssist`
  or `agent_monitoring` on an already-bound caller) steal the pick—and ignores picks that are 100% Gemini
  spent, cooling, paused, or unowned for the request's project.
- Accounts are balanced by usage: `bindingUsage` is an account's most-used current Gem window (5-hour or weekly family bucket) from agy's reading of the slot's current sign-in within the last 6 hours (an unread account, or one whose reading belongs to a replaced sign-in, counts as 0); a spent Gemini bucket, or a quota 429 with no reading since, counts as full until it resets or a newer reading replaces it, because an account nobody uses gets no newer reading and would otherwise rank unused and draw every new caller (2026-11-29: five weekly-spent accounts drew callers this way and answered each turn with 429). When agy's own quota answer reads the serving account spent, the hub holds it the same way at once, so its caller moves at the next turn or `loadCodeAssist` before meeting another 429. An unbound conversation or caller starts on the least-used eligible account (ties take turns), and a bound `loadCodeAssist` caller or cache-expired (>30m idle) session moves when another eligible account that owns its current project is at least `BALANCE_MARGIN_PERCENT` (10) points less used. Only a same-project move keeps agy's cached project and open trajectories valid on the new token; accounts with different projects never trade callers mid-session, and a bound caller never moves to an account whose project is not known yet (its other sessions' trajectory writes would follow it there first).
- A newly added account staying unused for up to about an hour is intended; do not change it. An account imported under nativeHarnessOnly has no project until Google answers it a `loadCodeAssist` that agy sent through it. It therefore first serves a caller with no binding (a hub restart, a new agy sign-in, or agy refreshing its own token, about hourly), since an unread account ranks least used; from that answer on it is an ordinary owner, and bound callers move to it at their next turn. Every agy session on one sign-in is one caller, so new sessions alone do not reach it sooner. Both faster designs were rejected:
  - Moving a bound caller to the unknown account: its other sessions' `writeTrajectoryAcls` would follow before the answer shows whether the account owns their project.
  - Learning the project with a request of the hub's own (a background copy of a caller's `loadCodeAssist`, or a try-and-resend of the caller's turn): Antigravity accounts carry only agy's own requests under nativeHarnessOnly.

  To use a new account at once, start one agy session from a fresh sign-in.
- A project-less call with a session (`writeTrajectoryAcls`) uses the session's persisted affinity (staying on
  its pinned account while usable, even during cooldown) or, if unpinned on `!mayRotate`, falls back to the
  caller's fresh usable account without consuming manual picks. A sessionless project-less call (`loadCodeAssist`)
  stays on the caller's account across the 6-hour caller TTL (`CALLER_AFFINITY_TTL_MS`), rebalances at
  `loadCodeAssist` once >= 10pp gap exists (unless `steered` is still waiting on Turn 1), and otherwise moves
  off a cooling account to a same-project owner.
- A learned project is bound to the sign-in it was returned to: another login in the slot voids it,
  and it is written back to the stored credential only while that sign-in still holds the slot. While
  `callerAccounts` is process-local (rebuilt by `loadCodeAssist` on restart or hourly bearer refreshes),
  per-session conversation pins in `agy-session-affinity.sqlite` persist across both restarts and bearer
  rotations until 24 hours idle or a slot login change.
- A recheck run is genuine `agy usage --json` (adding global `--no-server` when the installed `agy` binary supports it) with `CLOUD_CODE_URL=<hub>/agy/recheck/<run id>`, scheduled outside the
  hub (`agy-recheck`, which gives each invocation its own id). Before launching `agy`, callers can poll the
  read-only data-plane `GET /agy/recheck/status` endpoint (authenticated with `X-OpenCodex-API-Key` and
  `google-antigravity` provider scope, `Cache-Control: no-store`, no upstream call or body read), which queries
  `isAgyRecheckDue` (sharing `chooseAgyRecheckAccount`'s exact due predicate without mutating recheck runs) and
  returns `{"due": boolean}`. The recheck run path admits only the read-only calls `agy usage --json` and older `agy models` callers send
  (`loadCodeAssist`, `fetchAdminControls`, `fetchUserInfo`, `retrieveUserQuotaSummary`, `fetchAvailableModels`,
  `listExperiments`, and `GET /v1internal/cascadeNuxes`) and refuses every other method, model turns and quota-changing calls included, with 403 before an
  account is chosen. `chooseAgyRecheckAccount` starts a run only at a project-less first call and gives it the held or
  spent account read longest ago (the later of this process's last recheck and the saved reading, so the order survives
  a restart), once per `SPENT_RECHECK_MS` less that account's stagger; when no held/spent account is due, it refreshes at most one active seat that served `agy` traffic after a `> DISK_MAX_AGE_MS` (6-hour) quota reading (idle accounts trigger no recheck). One run reads one account, and runs with
  different ids never share one, so two hosts on the schedule read two held accounts at once. A run
  keeps that account for 15 minutes, an expired run id gets 409, and the caller map is never touched, so sessions on the
  same sign-in stay put; 409 also means no account is due. The relayed quota answer renews the hold, or releases it only
  when the reading shows every bucket that was spent below 100% (`agyReadingShowsCapacity`); an answer that omits a
  spent bucket keeps that bucket from the earlier reading, so repeated partial answers never release the account. This
  is how the pool learns that Google restored an account early without the hub sending Google anything of its own.
- The Accounts tab shows which account serves agy: `agyServing` reports, from these choices alone,
  whether an account served an agy sign-in in the last 10 minutes and when it last served one
  (process-local, so empty after a restart). agy's own screen shows its local sign-in's email, which
  the hub replaces on every call, so it never names the serving account.
- The catalog gather leaves a Cloud Code row out while the switch is on (`captureGatherFlight`), so an
  operator row left from before the switch neither lists models nor breaks other providers' listing.

## `nativeHarnessOnly`

`src/lib/native-harness.ts` owns the top-level switch, bound once from the live config by
`setLiveStateStoreConfig` (and claimed transiently by offline CLI `gatherRoutedModelsWithAuth` and `handleOAuthLogin` when `config.nativeHarnessOnly` is true and no server policy is bound). The binding is process-wide, so `startServer` claims it and releases it:
a start that fails puts back the policy that was bound before, and a stopped server puts it back
after its listeners drain only while its own policy is still the bound one
(`tests/server/harness-only-server-lifecycle.test.ts`). A malformed hand edit parses as on. When it is on:

- Antigravity accounts serve only the `/agy` lane. Building a Cloud Code request in the Google adapter
  (`src/adapters/google.ts`), Cloud Code image generation (`src/server/images.ts`), Cloud Code model
  discovery for the catalog (`src/codex/catalog/gather-capture.ts`), quota probes
  (`src/providers/quota/antigravity.ts`) and login/refresh project discovery
  (`src/oauth/google-antigravity.ts`) refuse or skip before any send. Quota is observed instead (see Observed quota). Account import admits a credential
  with no project, because the lane learns it from agy's own traffic.
  The Gemini web-search sidecar, sibling model discovery (`src/codex/catalog/antigravity-discovery.ts`,
  `mayResolveModelsOAuth`), the provider connectivity test and Lab live probes skip Antigravity too.
- Token refresh at Google's standard OAuth endpoint and the import identity read remain.
- `nativeHarnessFor` names the one client a row is reserved to (`agy` for a Cloud Code OAuth row,
  `claude-code` for an Anthropic OAuth row); `GET /api/providers` returns it as `nativeHarness`, and the
  dashboard's provider rail and details header show it as an "agy only" / "Claude Code only" badge.
- Anthropic subscription (OAuth) accounts serve inference only through the strict lane
  (`src/server/messages-native-integrity.ts`), which then also requires a `claude-cli/` User-Agent.
  The translated adapter (`createAnthropicAdapter().buildRequest`), the non-strict managed native
  builder (`buildAnthropicMessagesPassthroughRequest`), the Anthropic web-search and vision sidecars,
  the `claude-cli` adapter and Lab probes refuse. The account profile read
  (`resolveAnthropicAccountIdentity`, which presents the Claude Code identity) sends nothing either: sign-in, refresh
  and local token import keep the credential without the profile's plan label. Usage and model-list reads are
  management, not inference, and are unchanged.
- The `/agy` lane itself refuses while the switch is off, so it never runs beside hub-originated
  Cloud Code traffic.

## Ingress headers

`messagesEndToEndHeaders(…, true)` strips the headers the hub's own ingress adds and no client sends:
`Forwarded`, `X-Real-IP`, `X-Forwarded-*`, Envoy's `X-Request-Id` and `X-Envoy-*`, and Tailscale
identity headers. The strict Claude lane and the `/agy` lane share it.

## Unlabelled generate diagnostic

When the body scan finds no session for a `streamGenerateContent` or `generateContent` request that is not a
monitoring call (below), `src/server/agy-unlabelled-shape.ts` logs one `[opencodex] level=info event=agy.unlabelled_generate_shape`
line describing the body's shape and nothing in it: the top-level, `request` and `request.labels` key names in
order (only names from closed lists of the envelope's, the Gemini request's and agy's label fields, else `other`, 40 at most), the JSON type of `request.sessionId`,
top-level `requestType` and `request.labels.trajectory_id` (strings add their byte length and one class of
`uuid`, `signed-digits`, `digits`, `hex`, `empty`, `other`), `requestType` itself when it is `agent` or
`agent_monitoring` (another string is `other`), a closed format label for the top-level `requestId` (`request_id_pattern`: `uuid`, `word/uuid`, `word-uuid`, `digits`, `hex`, `empty`, `other`, `toolong` over 200 characters, `absent` when not a string; no character of the value survives and the label is not part of the shape signature), and the body size rounded up to a power of two. Values, the project, request ids, prompt
text, headers, and any key name or mode the caller chose outside those lists are never copied into it. It is bounded for the process lifetime (one line per distinct shape,
8 lines, 64 remembered shapes, 64 body walks in all, the body untouched afterwards), runs one extra walk of the top level and of
`request`'s direct members only when no session was found, never throws, and leaves the forwarded bytes
untouched. `tests/server/agy-unlabelled-shape.test.ts` covers it.

For non-monitoring generation calls, `agyBodyView` also runs `extractAgyOpeningShape` over the decoded body
without copying prompt text, computing 16-hex SHA-256 digests of `request.systemInstruction`, `request.tools`,
and `request.contents[0]` plus the `contents` item count into `claudeRequestShape` alongside `observeCacheBeforeJudge: true`.
Uncached models before any observed cache read continue to classify as `unknown/no_observed_cache_read`, while
breaks after a held cache report `tools_changed`, `system_changed`, `first_message_changed`, or `prompt_shrunk`
instead of `opening_unknown`.

## Calls that name no session

agy 1.5.16 sends its `agent_monitoring` generate calls with no labels and no `sessionId`, and builds their
top-level `requestId` as `<mode>/<random UUID>`, which names no session either, so the hub cannot attribute
them to one; only agy can. The same single walk (`scanAgyBody`) reads the top-level `requestType` of a generate
call that names no session, and `agent_monitoring` marks it a monitoring call, however its JSON string is
escaped. agy writes `requestType` after `request` among short scalars, so once the project and the session
fields are settled the walk reads at most `REQUEST_TYPE_SEARCH_BYTES` (4096) further for it; a large `contents`
after the session fields is never walked, and a `requestType` beyond that keeps the hub's own label. A monitoring call that does carry
`request.labels.trajectory_id` is attributed through the labelled path above like any other generate call.

Every call that names no session keeps the hub-sourced workload, with a fixed operation in place of
`via-opencodex` (`withHubWorkloadOperation` in `src/server/request-attribution.ts`), so each class can be
filtered on its own: `antigravity:monitoring` for a monitoring call; `antigravity:account` for
`loadCodeAssist`, `onboardUser` and `fetchUserInfo`; `antigravity:quota` for `retrieveUserQuotaSummary`;
`antigravity:models` for `fetchAvailableModels`; `antigravity:analytics` for `recordTrajectoryAnalytics`. Any
other sessionless call, and a generate call that is neither labelled nor a monitoring call, keeps
`antigravity:via-opencodex`. The harness, client host and address are unchanged. `tests/server/agy-passthrough.test.ts` covers it.

## Physical send

`src/server/agy-passthrough-send.ts` sends with the Node HTTP client because `fetch` adds a wildcard
`Accept` to a request that has none; the Node client adds only `Host` and connection framing, follows
no redirect, reuses a bounded LIFO HTTP/HTTPS agent pool (`AGENT_OPTIONS`) with idle-only 10-second
keep-alive socket eviction (`DEFAULT_AGY_IDLE_SOCKET_TIMEOUT_MS`), enforces separate 15-second connect and
200-second generation / 30-second non-generation RPC (`DEFAULT_AGY_RPC_HEADER_TIMEOUT_MS`) response-header deadlines (`AgyUpstreamSendError`), and decodes nothing. Cold TLS handshakes across passthrough sends and `src/lib/pinned-http.ts` share one FIFO concurrency gate (`DEFAULT_MAX_CONCURRENT_COLD_TLS_DIALS = 4` via `configurePinnedAgent` and `sharedColdTlsDialGate` in `src/lib/pinned-dial.ts`) held only from dial until `secureConnect` / `error` / `close` so connection bursts cannot overflow Bun's per-loop low-priority socket cap into LIFO starvation while pooled keep-alive reuse bypasses the gate. Pre-header transport resets (`ECONNRESET`, `EPIPE`, `ERR_SOCKET_CLOSED`, `ECONNABORTED`) receive at most one bounded fresh-socket retry inside the caller deadline for stale reused sockets, verified zero-bytes-written failures (`bytesWritten === 0` with no `writeFinishMs`), or explicitly idempotent read-only control RPCs (`loadCodeAssist`, `fetchAvailableModels`, `retrieveUserQuotaSummary`, `fetchUserInfo`, `fetchAdminControls`, `listExperiments`, and allowlisted read-only `GET` paths); non-idempotent requests whose bytes already flushed are never retried. Compressed ingress payloads
for the one-pass body scan (`scanAgyBody` with SIMD `Buffer.indexOf` string skipping: routing project, agy session, and single-pass `model` / duplicate-`model`; the trajectory UUID is preferred and the decimal `request.sessionId` is used only when no trajectory id is present) and relayed quota
answers decode asynchronously via promisified `node:zlib` helpers. Caught transport errors on send and mid-stream body reads emit a single-line JSON redacted
`[agy-passthrough] upstream failure` warning (recording the same hub-generated `request` id as the local refusal, `phase`, `code`, `syscall`, sanitized
`message`, `reusedSocket`, `elapsedMs`, `connectMs`, `writeFinishMs`, and `bytesWritten`, omitting clean client-aborted streams); non-cancelled pre-header
send failures return HTTP 503 while client-cancelled ones return HTTP 499. Once a response has
started, a forced hub drain is recorded as a shutdown, not a Google failure or a caller cancellation;
it does not rewrite headers already sent. A reply Google already finished stays complete, with its
usage, even when the drain's abort lands before the relay reads its end. Cooled-down project
owners rotate onto another healthy owner of the same project in `src/server/agy-passthrough-accounts.ts`.
Every address the destination policy validated for the host reaches the dial through `pinnedDialOptions`
(`src/lib/pinned-dial.ts`, shared with devin, vibe and `src/lib/pinned-http.ts`): `lookup` answers with all of them and
`autoSelectFamily` falls back to the next on a refused or unreachable connect, so one dead IPv6 route does not fail a
request an IPv4 address serves (`tests/lib/pinned-dial.test.ts`). A 503 resend starts from the next address in the list.
The response streams back through a wrapper that writes the request
log and releases the active-turn lease when the body ends or the client cancels. Cancellation aborts
upstream without waiting for a response observer on a separate tee branch. A hub drain waits for open
streams; the lease released is the one taken at admission, and every refusal between
admission and the send releases that same turn itself. A 401 from Google forces a token refresh for the
next request.

Coverage: `tests/server/agy-passthrough.test.ts` drives the real public listener against a loopback
Cloud Code capture with synthetic accounts: byte, path, query and header preservation; caller
affinity, persisted per-session pinning across rebalances, bearer refreshes, and hub restarts, login-fenced
invalidations, one-shot active-account steering, and project learning; usage balancing, idle-expired moves,
and quota-release `pool_usage_limit` outcome attribution; 429 pass-through and cooldown; the verify-refusal
quarantine and an untouched non-verify 403; refusals before any upstream call; and
a translated Responses turn refused with the switch on. `tests/server/agy-passthrough-resilience.test.ts`
covers zero-AST project extraction, cooled-down project-owner failover, async gzip/deflate/brotli decoding,
bounded header timeouts, single bounded same-account resend on headers-only 503s, and redacted upstream failure logging.
