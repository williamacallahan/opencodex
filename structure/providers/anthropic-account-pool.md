# Anthropic Account Pool

## Instance identity and credential registration

`src/providers/anthropic-instance-id.ts` owns the fixed `anthropic` and `anthropic2`
identifiers. The registry declares both as Anthropic OAuth family members; they share
one adapter and model metadata. `src/providers/anthropic-instance.ts` distinguishes
instance identity from configured admission. Pool 2 requires an enabled Anthropic
OAuth row with its own `anthropicOAuthInstance: "anthropic2"` marker. Explicit
builtin creation supplies the marker; load, enrichment and reconciliation never
adopt an existing unmarked row, even at the canonical endpoint. Both pools retain
the existing endpoint override behavior. The marker records configuration intent,
not a cryptographic or OS boundary.

`src/types/anthropic-account-pool.ts` defines the shared configuration shape.
`src/oauth/anthropic-pool-config.ts` reads the primary pool from the top-level
`anthropicAccountPool` and Pool 2 from its provider row, without inheriting the
primary pool's settings. Malformed native preference remains false on tolerant load;
strict write diagnostics reject unsupported field locations.

`src/oauth/anthropic-oauth-definitions.ts` shares the OAuth engine while Pool 2
disables local Claude CLI import and continuity. `src/oauth/store-anthropic-instance.ts`
checks cross-instance token fingerprints and bearer-bound UUID proofs inside the
existing auth-store write lock. Display identities do not establish a duplicate.
Refresh intent paths and credential-owner checks retain the actual instance.
Pool 2 config publication rechecks the latest provider row under the config mutation
lock; a collision preserves the custom row and reports any already-written orphan
credential. No default-provider change accompanies that publication. CLI preflight checks raw
config ownership before tolerant loading and reports a custom-row collision or unreadable/malformed
config through the fixed `configuration_error` reporter before prompting.

Regression coverage: `tests/providers/provider-anthropic-instance.test.ts`,
`tests/config/config-anthropic-instance-pool.test.ts`,
`tests/oauth/oauth-anthropic-instance-registration.test.ts`, and
`tests/oauth/oauth-anthropic-instance-refresh.test.ts`.

## Subscription labels

`src/oauth/anthropic-identity.ts` reads organization tiers from the authenticated profile
without changing bearer-bound UUID proof. Browser login, refresh, local import and proven
CLI rotation persist a validated display-only `plan`; both Anthropic instances project it
through `src/oauth/index.ts`. Known tiers strip `default_claude_` or `claude_`, with organization
kinds as fallback. Safe future tier strings retain their original spelling; malformed
or absent tiers project null and never come from quota percentages. Same-account refreshes
retain an unobserved plan; an observed invalid tier clears it.
Refresh gives the profile read a 2-second deadline because a refresh can sit on a request path;
a missed read leaves the stored label in place.
An account replacement cannot inherit another account's label. `src/providers/anthropic-subscription.ts`
projects optional management `planLabel`: Pro, Max 5x, Ultra (both `ultra` and `max_20x`),
or the original unfamiliar validated tier. Dashboard OAuth rows prefer a user alias, then the
management roster's `accountLabel`, then its always-masked `maskedLabel`, then a localized
ordinal. `accountLabel` follows `privacy.maskEmails` (#8286): the validated masked identity by
default, the trimmed stored email when the operator sets the flag to `false`. The same
policy in `gui/src/provider-workspace/auth.ts` covers account mutation
confirmations/notifications through `gui/src/hooks/useProviderAccountPools.ts`. The roster label
`maskedLabel`, which tray surfaces read, never follows the unmasked email projection; malformed
identities are omitted from both labels in masked mode.
`gui/src/pages/providers-page-utils.ts` also strips
Claude email metadata from the catalog/Add Provider account-status projection without mutating
the source OAuth status; generic/custom account-status labels remain intact. The current quota section keeps
that label even if usage is unavailable. Pro, Max 5x and Team retain measured five-hour and
weekly windows regardless of which is binding. An explicitly null five-hour bucket permits
a session meter only when its finite measurement is explicitly active.

`src/oauth/google-antigravity.ts` persists `loadCodeAssist`'s `paidTier.id`, falling back
to `currentTier.id` (paid accounts report `free-tier` there), alongside the discovered project
on login and refresh. An unanswered `loadCodeAssist` observes nothing and keeps the stored label;
only a parsed body can clear it. `src/oauth/plan.ts` accepts only trimmed lowercase labels of at
most 64 characters in `[a-z0-9_.-]`. `src/oauth/store.ts` preserves this allowlisted metadata and
`src/oauth/index.ts` projects validated stored labels for every provider, with explicit null for
an unknown subscription. Subscription labels never establish identity, entitlement or quota capacity.

Antigravity failed-login text includes a content-free discovery summary from
`src/oauth/antigravity-discovery-diagnostics.ts`: stage, HTTP status, root category, done/error
presence and types of only the three known project fields at the root and fixed `response` container.
Only the last response per stage is retained; values and arbitrary keys never enter the summary.
`AntigravityProjectDiscoveryError` constructs this public text only from sanitizer outputs;
the public OAuth mapper preserves it for CLI reporting and background login/status settlement.
Project-required admission, import codes, polling and request budgets remain unchanged.

## Discovery credential ownership

`src/oauth/model-discovery-auth.ts` checks the configured Pool 2 row before a
catalog resolver observes or refreshes its OAuth credential. Observed gathers use
their captured provider snapshot. `src/oauth/index.ts` applies the same policy
when building the final models request; Pool 2 OAuth authorization is scoped to
the target authorized by its marked configuration. Connection probes capture the
provider row and recheck live ownership and target before sending. A custom key provider named `anthropic2`
continues to use its own configured key, including legacy rows with no auth mode.
Coverage: `tests/oauth/anthropic2-discovery-ownership.test.ts`.

## Instance-scoped runtime

Pool 2 is reached only by an explicit `anthropic2/<model>` selector, its alias, or
`defaultProvider: "anthropic2"`. `activeProviderEntries` in `src/router.ts` leaves the marked
builtin row out of bare-model fallback (configured default model, model lists, model
aliases), so a bare `claude-*` never resolves to Pool 2 whatever the row order or the
primary row's state; an unmarked custom `anthropic2` row keeps ordinary fallback. A
Pool 2 selector leaves `anthropic2` only through an operator blocked-model redirect.

`anthropicRoutingFor(instance)` in `src/oauth/anthropic-routing.ts` binds account
selection, affinity, quorum, manual preference, cooldown and rotation to one
instance. Legacy named exports mean the primary pool. Model routes widen only
within that instance's roster. Pure protocol/model transformations remain shared.
Pause, policy and selection notifications affect only the matching existing state.

`src/oauth/anthropic-model-quota.ts`, `src/oauth/anthropic-rate-limit-policy.ts` and `src/providers/quota/anthropic-cooldown-recovery.ts`
expose corresponding instance-bound owners. Family leases, admission pauses and probe generations include the instance and
account. Clear/removal fences prevent an older claim from becoming current after the same account ID is re-added.
`src/lib/state-store-registrations.ts` sweeps and reconciles existing instance buckets without starting dormant pools. On that
sweep `src/providers/quota/anthropic-cooldown-recovery-worker.ts` forces the usage read that lifts a claimable 429 quota cooldown
(#6989) on enabled OAuth instances only. A windowless `Retry-After` cooldown waits for its deadline.
Retained reads back off per account from one sweep interval, doubling to ten minutes. The delay
survives reopening one window while another remains spent. A replacement refusal starts a fresh
schedule. A cooldown due to expire by the next sweep sends no read.

Responses and native Messages retain the configured instance and authorized
target through preparation, retries and continuations. Named Pool 2 OAuth routes
that fail configured admission refuse before generic OAuth resolution.
Physical response attribution checks the sent provider, bearer and credential
generation; native also checks its UUID. The header writer's numeric config
generation is separate from the credential-generation string and preserves the
existing live-roster exception. Explicit combos retain their declared targets;
direct Pool 2 account recovery never selects the primary pool.

`src/oauth/anthropic-send-ownership.ts` captures the account incarnation and
login identity before the physical fetch. Header publication and refusal binding
retain that same owner after the await; response arrival cannot adopt a newly
registered row with identical credentials. Ordinary cooldown observations do not
invalidate the send incarnation. Numeric config generation remains a separate
roster fence.

`src/server/responses/request-prepare.ts` preserves explicit Pool 2 intent before
default routing can discard an unavailable qualifier. Exact configured provider
keys precede aliases; unrelated uppercase custom keys retain their own meaning.
Messages ingress and protocol preview share the corresponding selector rule.
`src/router.ts` also reserves unavailable literal Pool 2 selectors before the
default-provider path. Its dedicated refusal maps to authentication errors in Chat
and Responses ingress, including native Chat, which may bypass the Responses
preparation pipeline. The router uses the import-free identity leaf.

## Pool-bound helpers

Vision and web search choose their backend family first, by the existing rules:
web search defaults to OpenAI and vision keeps its automatic order.
Only an Anthropic family result consults a pool. `resolveAnthropicHelperInstance` in
`src/sidecar/auth.ts` takes the explicit `anthropicInstance` of `webSearchSidecar`,
`visionSidecar` or the matching `claudeCode` override, then the parent request's
builtin instance, resolved through `inheritedAnthropicInstance`: a present custom unmarked
`anthropic2` row is never inherited as Pool 2, while a parent pool whose row was removed or
disabled mid-request is still inherited, so its helper refuses instead of discovering
another pool. A target is available when it is
configured and holds any account that is neither paused nor awaiting reauth; which
account sends is decided at snapshot time. An explicit or inherited target that is
unavailable raises `AnthropicHelperUnavailableError` (`anthropic_helper_unavailable`).
The planners (`planWebSearch`, `planVisionSidecar`, the passthrough bridge) convert
that refusal into "no helper plan" through `withAnthropicHelperRefusal`, so the main
request proceeds exactly as it does when no helper is configured, and nothing
discovers another pool. With neither target, legacy discovery keeps its order and
never adds Pool 2. `resolveAnthropicSidecarAuth` is an exact instance lookup with no
fallback.

`src/sidecar/anthropic-binding.ts` gives builtin helpers the selected instance's
model-route admission, account selection and credential snapshot through
`resolveAnthropicHelperSnapshot`. Like the legacy helper token path, it reads the
pool's selection without promoting the active account, so a helper never moves the
active pointer or spends a one-dispatch manual preference. `fetchAnthropicHelper`
rechecks the configured row, captured target, live account and bearer before each
physical send, so a removed, paused or replaced account refuses rather than sending.
Callers and the send fence build the Messages URL with the same
`anthropicHelperMessagesUrl`, so a trailing slash on `baseUrl` cannot split them.
Generated image descriptions are cached per resolved pool, model and reasoning;
settings that do not change the description (`enabled`, `timeoutMs`) leave the
cache intact. Custom helper providers keep
their own credential path. `src/vision/plan.ts`, `src/vision/anthropic-describe.ts`
and `src/web-search/` consume this binding; account-refusal recovery in
`src/web-search/loop.ts` and `src/images/loop.ts` stays within the sending instance.
Compatibility Lab live probes (`src/lib/lab-live-route-production.ts`) fetch an `anthropic2`
bearer only for the marked builtin row; an unmarked or orphaned row refuses before any credential
lookup.

`src/config/schema/anthropic-account-pool.ts` accepts `anthropicInstance` only as
`anthropic` or `anthropic2`, only with an Anthropic backend, and rejects a
provider-qualified helper model naming the other instance. Claude Code overrides are
validated after inheriting the global helper fields; an inherited pool is checked only
while the merged backend is Anthropic. In
`src/server/management/config-routes.ts` and `agent-settings-routes.ts` a missing field
preserves, `null` deletes and an instance sets; an unset choice is never written as
`anthropic`. The option DTOs in `web-search-sidecar-options.ts` and
`vision-sidecar-options.ts` report the selected, parent, mixed and available pools.

## Pool-bound quota

`src/providers/quota/anthropic-usage-windows.ts` selects the same source windows for
`src/providers/claude-cli-usage.ts` display and the raw advisory projection in
`src/providers/quota/anthropic-decision-windows.ts`. Recognized `limits` rows take
precedence over their legacy buckets: `session`, `weekly_all`, and model-scoped
`weekly_scoped`. Each recognized row is represented before any skip, so duplicates
and malformed shared measurements cannot revive legacy data and make family enumeration
incomplete. Shared finite measurements are used regardless of the binding `is_active` flag;
a non-boolean flag also makes enumeration incomplete. When legacy `five_hour` is explicitly null (or omitted alongside `is_active: false`), only a finite session marked active creates a five-hour meter. Inactive shared weekly usage is valid routing and cooldown recovery evidence, whereas a relayed complete shared observation (`recordAnthropicAccountQuotaObservation`) carrying `weeklyPercent` without `fiveHourPercent` clears stale `fiveHourPercent`/`fiveHourResetAt` so seats newly eligible for no 5-hour limit shed old 5h bars. When ranking Anthropic seats, a measured seat with `weeklyPercent` and no `fiveHourPercent` counts as 0% on the 5h tie-break under `weekly`/`max-utilization` and falls back to `weeklyScore` under `five-hour`. Scoped rows retain active-only semantics
for routing; an inactive scoped row is published only as `displayWindows`, which quota
display renders and routing, exhaustion, cooldown recovery, pool assembly and reset ordering
never read, so Fable shows whether or not it binds, regardless of plan name. The GUI keeps them in
`AccountQuota.displayWindows` (a routed label wins); only `gui/src/components/QuotaBars.tsx`
draws them, marked not in effect (`gui/tests/quota-display-only-window.test.tsx`).
Unknown kinds or model families preserve usable shared windows without claiming a complete
family enumeration. An authoritative inactive family row can retire a previous
passive family refusal; an incomplete enumeration cannot. Shared cooldown recovery
still requires finite headroom for each rejected window, never an invented zero.
`weekly_scoped_shares[]` names, by raw `limits` index, the share of the weekly limit a
recognized scoped row, routed or display-only, may consume (Fable: "up to 50% of your weekly
limit"); the window carries it as `weeklyAllowancePercent`, shown under the bar label, whose
value stays the family's own `percent`. It is read from upstream and never inferred from a
plan; a share pointing at no recognized scoped row, outside (0, 100] or conflicting is ignored.
`tests/providers/provider-anthropic-usage-windows.test.ts` covers source precedence, scoped
admission, raw precision, pool projection, weekly shares and legacy compatibility.

Profile tiers in `src/oauth/anthropic-identity.ts` accept both `default_claude_`
and `claude_` prefixes and the Ultra display spelling. `max_20x` remains the legacy
Ultra alias. Unknown safe tier strings remain display metadata and never grant
quota, billing credit or routing capacity.

`src/providers/quota/anthropic-account-quota.ts` probes per-account usage for either
instance. It refuses an unconfigured instance, resolves token renewal before keying its
flight on the credential actually dispatched, and publishes only while the instance's
quota epoch, configured row, account incarnation, login identity and pause revision are unchanged.
A pause retires in-flight usage evidence even if the account resumes before the response arrives;
neither cooldown recovery nor cache/decision publication adopts that result. Both account and
shared vendor flight keys include the pause revision, so a resumed read cannot join a pre-pause read.
Failed probes retain last-good bars only when `anthropicQuotaEntryIsCurrent` still accepts their
credential generation and flight; a failed replacement probe never renews old-credential bars.
The existing account-quota snapshot stores the non-secret `credentialGeneration` digest as private
Anthropic metadata. Hydration removes it from public bars and keeps the probe clock at zero.
Matching digests preserve last-good retention after restart; legacy unbound or mismatched snapshots
remain historical and cannot seed routing, failed-probe retention, or a fresh header merge.
A refresh merge (`mergeAccountCredential` with `expectedGeneration`) that keeps the login identity
prepares `prepareOAuthCredentialRotation` before the write; after it persists the cache moves that account's current reading to
the new generation, so a refreshed account keeps its usage and threshold standing. Login, re-auth
and a different-identity replacement publish no rotation, so their old readings stay historical.
`captureProviderAccountQuotaEpoch(instance)` and the cache keys in
`src/providers/quota/account-cache.ts` are per instance, so clearing Pool 2 quota never
invalidates the primary pool. `fetchAnthropicQuota` (`src/providers/quota/vendor-probes-oauth.ts`)
uses the same account reader as the Accounts tab. An enabled pool with two or more accounts
waits for the bounded reads and then computes an equal-weight estimate from current account
readings. Setup tokens contribute from observed headers (retained up to `PASSIVE_OBSERVATION_MAX_AGE_MS`
while a reset stays future; tagged `observed: true`), and `fiveHourOptional: true` seats carrying a
governing weekly/monthly window with no 5-hour bar contribute 0% to pooled 5h estimates whenever at
least one other pooled seat has an active 5-hour window so 5h-exempt seats never mark the pool partial. Missing, stale, paused, or reauthenticating seats
flag incomplete; if none contribute, coverage reports no percentage. A single account or disabled pool
uses the active reading. Report ownership follows the instance and roster; a newer reading updates the
estimate without probing, and reset detection sees only the active seat (`tests/providers/provider-anthropic-pool-capacity.test.ts`). On HTTP 429, `parseAnthropicRateLimitHeaders` records `100%` for `5h-status: rejected` and `7d-status: rejected` windows when utilization is omitted while preserving measured utilization fractions when present, `overlayAnthropicQuotaHold` (`peekAnthropicQuotaHold`) projects active 429 holds at `100%` into `fetchAnthropicQuota` (even when utilization read `< 1` or a concurrent in-flight 2xx wrote `< 1`), and relayed `fiveHourPercent >= 100` / `weeklyPercent >= 100` observations (`recordAnthropicRelayedQuotaHold`, hydrated across restarts via private `anthropicSharedRelayedAt` or setup-token snapshots) hold spent seats in `upstreamHealth` (`cooldownSource: "reset-derived"`). Routing holds a seat whose reading is spent, so no request reaches it and its observed reading cannot change before the window resets, although upstream can restore the seat earlier. `POST /api/oauth/accounts/quota-observations` (`src/providers/quota/anthropic-quota-observation.ts`) therefore accepts shared five-hour and weekly readings another reader measured, each named by account email and dated by `observedAt`: the newest reading wins, so one no newer than the stored reading is `stale`; a future-dated entry, a percent without its reset, or a reset outside the window that follows the reading is `invalid`; an email no single account holds is `unknown_account`. A recorded reading lifts a 429 quota cooldown only when the refusal is older than the reading, named at least one window, and every named window reads below 100; as with a usage probe, no reading covers a refusal that named none. An entry may also carry the Fable window (`fablePercent`, `fableResetAt`, the reset within seven days of the reading); it is stamped with its own `observedAt` (retained until `fableResetAt` without thirty-minute passive expiry) so a spent reading holds the seat for Fable models until reset, a newer open reading lifts that hold, and an owned 2xx (`familyClearedAt`) fences older relayed readings as `stale`. Without it the pool learned a seat's Fable was spent only by sending to it, one client retry per seat (`tests/providers/provider-anthropic-quota-observation.test.ts`). Passively observed Claude Code usage-limit resets (`cedar_ember` / `unusedLimitResetStatusCache`, parsed by `src/providers/quota/anthropic-cedar-ember-parse.ts`) arrive through TLS intercept response teeing (`src/claude/intercept/listener.ts`, `runtime.ts`) on relayed `/api/oauth/usage` and `/api/organizations/*/reset_rate_limits` responses or via `POST /api/oauth/accounts/quota-observations`, never via hub-originated Claude probes (`tests/claude-integration/claude-intercept-reset-grant-observe.test.ts`). Claude Code's own cache shape carries only `holdsUnusedReset`, read as one reset held or none when no explicit status is present. A grant dated after the reader's clock is refused in memory, on disk load, and in a relayed observation, and an active usage read whose body carries no `cedar_ember` keeps the newer passively observed grant (`tests/providers/provider-anthropic-quota-observation.test.ts`, `tests/adapters/anthropic/anthropic-quota-cooldown-recovery.test.ts`).

A probe that yields no quota names one closed `quotaFailure` code from
`src/providers/quota/failure-codes.ts`: `account_unavailable` when no usable credential could
be obtained (no request is sent), the HTTP status class (`access_denied`, `rate_limited`,
`upstream_error`, `redirect_blocked`), `response_unusable` for an unparsable or empty body,
and `timeout` or `transport_error` for a thrown dispatch. Ownership and cooldown refusals set
no code. The code is published only while the flight is current, never carries upstream text,
and never changes account health or `needsReauth`.

## Pool-bound management surfaces

`src/server/management/anthropic-pool-settings.ts` owns Anthropic pool persistence.
`writeAnthropicPoolSettings` writes exactly one location (top-level for the primary pool,
the provider row for Pool 2) and never recreates a deleted Pool 2 row.
`persistAnthropicPoolPatch` takes a required instance for the durable mutation, the
uncertain-save comparison and live publication; an unknown outcome returns 409
`config_save_state_unknown`. `src/server/management/oauth-account-routes.ts` serves
`/api/oauth/accounts/pool` and `/api/pool/settings` for both instances with DTO kind
`anthropic` and the actual provider. An unconfigured Pool 2 is refused: 409 from
`/api/oauth/accounts/pool` and 400 from `/api/pool/settings`, which has no pool kind for it.

`src/cli/account.ts` and its siblings accept `anthropic2` for pool, auto-switch, routes
and account selection. `src/codex/catalog/provider-models.ts` discovers Pool 2
like the primary pool. `src/providers/label.ts` and `src/usage/cost.ts` keep Pool 2's own
label and grouping while pricing it from the shared Anthropic family metadata.
`gui/src/provider-icons.ts` maps `anthropic2` to the green Claude mark, mirrored by
`desktop/src-tauri/src/provider_icons.rs`; GUI query keys and mutation state carry the
provider.

Regression coverage: `tests/vision/vision-anthropic-instance-sidecar.test.ts`,
`tests/web-search/web-search-anthropic-instance.test.ts`,
`tests/providers/provider-anthropic-instance-quota.test.ts`,
`tests/server/anthropic2-management.test.ts`,
`tests/server/management-sidecar-anthropic-instance.test.ts`,
`tests/cli/cli-anthropic2-account.test.ts`, `tests/codex-integration/anthropic2-catalog.test.ts`,
`tests/usage/anthropic2-usage-attribution.test.ts`, `gui/tests/anthropic2-provider-mark.test.ts`
and `gui/tests/anthropic-instance-helper-controls.test.tsx`.

## Anthropic account pause

Paused-row semantics (`ProviderAccount.paused`, selection fallback, routing exclusion and refresh handling) live in [`anthropic-account-pause.md`](anthropic-account-pause.md).

## Claude credential identity

`src/oauth/anthropic-identity.ts` observes only authenticated `account.uuid` from the exact
bearer's fixed-origin profile response or the token exchange in `src/oauth/anthropic.ts`.
Its private versioned proof binds the UUID to SHA-256 of the access bearer. Store normalization
in `src/oauth/store.ts` drops malformed or stale proofs; account summaries omit the entire field.
Profile observations reject redirects and use a ten-second deadline and 64 KiB body limit.
Organization, email, generic account ID, disk location and active selection do not establish proof.

`src/oauth/anthropic-continuity.ts` permits usable changed local-CLI generations with a shared
nonempty token. A fully rotated pair instead requires matching authenticated account UUIDs.
The old bearer may use its stored bound proof or a fresh observation; independent old/new
observations run in parallel. Shared-refresh adoption cannot copy proof to a new access bearer.
A provider refresh also drops proof unless its new bearer carries fresh authenticated evidence;
conflicting authenticated UUIDs refuse persistence. Generic display metadata is not promoted to proof.

The refresh owner captures login ID, token generation and identity metadata before observation.
It rechecks them, pause/removal and selection revision after observation and inside serialized persistence.
The CLI generation is re-read by an awaited `claudeCredentialGenerationCurrent`: once after observation, and for adoption again inside the serialized writer through `afterPrePersistRead`, so a rotation while the writer was queued is caught (the read is async, so the synchronous predicate only consumes its result and fails closed on a missing, unreadable, near-expiry or different generation). A read that arrives while a metadata probe holds the Keychain slot waits for that probe instead of reading as absent. Superseding writes win. An unresolved full rotation leaves the row and
pending intent intact, without replaying a possibly consumed refresh or setting reauthentication
solely from the identity failure. A proven different account may use its own stored refresh only
when no pending intent blocks it. Intent cleanup follows successful durable adoption.
An unsent token request proven by structured `getaddrinfo` `ENOTFOUND` for the token host,
with no outbound proxy configured in either the startup or current environment and a single
HTTP/1.1 attempt without keep-alive reuse or redirect following, releases its intent as
`pre-dispatch`. So does a refused first connection (#8577), in either transport's exact shape:
Bun fetch's `ECONNREFUSED` naming this token URL in `path` (direct or through an HTTP proxy that
is not listening), or the SOCKS5 transport's node `ECONNREFUSED` on `syscall: "connect"` to its
proxy. Redirects, message text, a refusal for another URL or outside connect, and every other
transport failure keep the intent. `tests/oauth/oauth-refresh.test.ts` and
`tests/oauth/oauth-refresh-connection-refused.test.ts` cover this boundary.
An already-expired identityless row whose old bearer no longer authenticates cannot establish
continuity to a fully rotated pair automatically; explicit import can create a separate slot.

Explicit local import observes the bearer when usable and enriches only a shared-token or
verified-UUID slot, retaining that slot's ID and selection. It preserves unrelated identityless
slots. If profile evidence is unavailable, import remains identityless with the same automatic
recovery limitation. These rules do not authenticate the local host owner who can edit the store.

Regression coverage: `tests/oauth/oauth-anthropic-identity.test.ts`, `tests/oauth/oauth-refresh.test.ts`.

On macOS the local Claude Code credential is read from the Keychain with `security -w`, and `src/oauth/claude-keychain-read.ts` never signals that child: killing `security` while an unlock prompt is pending can crash `securityd` and re-lock the keychain (#8161).
Every lookup is asynchronous, because a synchronous child can only be bounded by killing it. A credential read resolves null after five seconds and leaves the child to exit on its own, keeps one child per process, and backs off for sixty seconds after a timeout; a child that never exits keeps that slot, so the process stays on the credentials file rather than raising a second prompt. Only the child's own close frees the slot once it has a process: an error event after spawn does not prove it ended.
The metadata probe (`probe()`, no `-w` or `-g`, output discarded) shares that slot and backoff: exit 0 is `present`, 44 is `absent`, and a 1.5-second deadline, busy slot, active backoff or other failure is `unknown`, never `absent`. `resolveClaudeKeychainPresence` in `src/claude/auth-detect.ts` runs it once per asynchronous boundary (`GET /api/claude-code`, system-env injection and its shell env file, `ocx claude`) and hands the result to the synchronous detector through `defaultAuthDetectDeps`, which reads `unknown` on macOS when none was resolved. Every null falls back to the credentials file.
`tests/oauth/claude-keychain-read.test.ts`, `tests/oauth/local-token-detect.test.ts` and `tests/claude-integration/claude-auth-detect.test.ts` cover the reader and detectors; `tests/claude-integration/claude-keychain-healthz.test.ts` holds a probe open in a separate server process and requires `/healthz` to answer within 750 ms.

## Model routes

For Anthropic OAuth, `src/oauth/anthropic-routing.ts` applies the first matching `anthropicAccountPool.routes` rule to every eligible pick. The declared account order is stable while its candidates remain eligible; active, manual, affinity, quota and strategy preferences only choose inside that set. A healthy session affinity outside a model route is ignored for that request and retained for later unrouted or differently routed models; the routed commit does not overwrite it. An explicit fallback widens an empty route to the ordinary pool, and fill-first then advances in ordinary pool order from the active account. A missing eligible route fails locally without that fallback. The rules are operator allowlists, not provider entitlement evidence. Request logs use `route:#<n>` for the 1-based rule position, not the operator name.

## Quota labels

Anthropic model-scoped quota labels in `src/providers/quota/vendor-probes-oauth.ts` publish
only canonical Fable, Opus, or Sonnet labels after removing terminal controls; unknown upstream display names are omitted.

## Account entitlement refusal recovery

`src/oauth/anthropic-account-refusal.ts` accepts an HTTP 403 only when a complete bounded
JSON `error` envelope has `permission_error` or `billing_error` and a whole-message
account subscription/Claude Code entitlement or Anthropic credit-balance refusal, or when
the envelope carries a structured organization refusal: the `oauth_org_not_allowed` type or code,
or Anthropic's `oauth_not_allowed_for_organization` code under `permission_error`. Anthropic sends that code with
`permission_error` and "OAuth authentication is currently not allowed for this organization"
(also matched as a whole message without the code) when an organization refuses subscription
OAuth, including after a missed plan renewal; Claude Code displays it as "Your organization has
disabled Claude subscription access".
Generic permission, resource/model access, content policy, quoted diagnostics, conflicting
error codes and incomplete/malformed bodies remain terminal. The shared physical dispatch
in `src/server/responses/request-transport.ts` binds the refusal to the stored bearer it sent;
overridden headers, additional API keys and replaced credentials cannot cool that account.
Combo 402 credit-balance refusals carry that immutable send proof across bounded error
normalization in `src/server/responses/core-combo-failure.ts`. The combo rechecks instance,
account incarnation, credential generation and pause/reauth state before recording entitlement cooldown.

`src/oauth/anthropic-routing.ts` records a process-local cooldown, clears account affinity,
and applies the existing strategy, pause/reauth exclusions, model route and selection commit.
Retry-After wins; an undated account 403 uses ten minutes, independently of quota resets.
A usage probe cannot clear this non-reset-derived cooldown. Plan renewal therefore requires
no permanent reauthentication flag, though a renewed account waits for cooldown expiry.
The main dispatch, pre-output empty-completion retry, web-search and image bridge use the
same bounded recovery and record the final refusal even when no retry sends remain.
Each records the rotated send as `oauth-account-403` (cause `credential-rejected`), not the
quota recovery `anthropic-oauth-429`, as the native Messages path already did.
A streamed terminal continuation after assistant output and search after live output or a
published search call cannot rotate on 403. Non-streaming buffered continuations may recover.
No eligible replacement preserves the upstream 403; generic 401 handling is unchanged.
Reactive recovery also works with proactive pooling disabled when multiple accounts are stored.

Regression coverage: `tests/adapters/anthropic/anthropic-quota-dispatch.test.ts`.

## Revoked OAuth access-token recovery

`src/oauth/anthropic-account-refusal.ts` treats only pre-output HTTP 401 with a complete bounded
JSON error envelope, root type error, authentication_error type, and the exact message
“OAuth access token has been revoked.” as terminal for the sent OAuth account.
Other 401 responses retain their existing behavior. The matching credential is marked
needsReauth through the generation-fenced writer in `src/oauth/store.ts`;
a new login is preserved. Successful marking clears all affinities for the account and
invalidates that instance's cached quorum, even when no retry send remains.
This is durable reauthentication state rather than a subscription/quota cooldown.

Native Messages, translated Responses, pre-output continuations and fetch search/image
bridges may select an eligible sibling within the same instance under existing send
and failover limits. Model routes and exclusions remain binding. Pool-off reactive
recovery uses quota ordering. No eligible sibling preserves the original 401.
Native `src/server/messages-native-oauth.ts` validates captured selection/revision and model route before admitting a proposed recovery sibling; ordinary active admission is retained when those proposal fences no longer match. Credential usability and selection CAS still precede physical dispatch.
Committed output disables this account-refusal branch. A new login clears the flag
through existing registration. Recovery sends use the existing oauth-401 telemetry.

Regression coverage: `tests/adapters/anthropic/anthropic-revoked-token.test.ts` and
`tests/claude-integration/messages-revoked-token.test.ts`.

## Classified 429 admission

`src/oauth/anthropic-rate-limit-policy.ts` classifies trusted unified headers before
`src/oauth/anthropic-account-refusal.ts` changes health. Shared 5h/7d rejection or an
aggregate unified rejection without a family-specific rejection cools only the sending
credential's account, including the final budget refusal. An aggregate-only refusal uses
its unified reset or the sixty-second default; Retry-After retains precedence. Family-only
rejection does not assert shared exhaustion. A transient Retry-After pauses account admission
without clearing affinity; a request gets one same-account wait up to one second and at most
one eligible sibling detour. Repeated consecutive 429 refusals without an intervening success escalate a deadline (15s to 120s).
A transient or stated delay pauses admission for everyone; a repeat the caller classified `request-scoped-unknown` (never inferred from a zero delay) only steers (`steers` beside `pauses`, same generation fence): the verdict stays `ok` with `steeredUntil` in `src/oauth/anthropic-admission.ts` (`anthropicAdmission`), while `hasAnthropicFailoverQuorum` counts `anthropicRecoverable` without running hold or steer probes. Placement (new sessions, alternates, the manual and keyless-active picks) drops steered accounts before the route filter, using them all only for a new placement with nothing else; unrouted pool commits still gate through `isAnthropicAccountAdmitted` / `admittedCandidates` and keep a pending `manualPreference` while its chosen account is steered until a placement actually reaches it. The own audience (bound session, commit and send re-checks) ignores steering, so bound sessions keep their cache. A steered account's refused request skips the same-account retry and resends to the sibling; non-retryable single-send refusals (`canRetry: false`) follow the same strike rule without an inline retry, never marking shared-quota health. No count of these refusals releases the account's bindings (a release re-reads each session's prompt cache elsewhere), and a detour commit never rebinds after the deadline expires. A session's second refused request on its bound account within `ANTHROPIC_DETOUR_GRACE_MS` proposes a move (`anthropic-session-moves.ts`, 60 s, bounded): its next requests detour to the sibling, the binding moving only on its 2xx under the same reset generation; any other 2xx (checked after lapsing expired proposals) drops it, and the sibling's 429 or 5xx (seen at `bindAnthropicRefusalCredentialForSend`) or a 60 s lapse drops it with the refusals that raised it, so a fresh move needs two new refusals. A request never proposes a move back to the account it began on. One strike per request (`anthropicStrikeKey` carries that identity across combo children in `core-combo.ts`, `core-combo-native.ts`, `adapter-dispatch.ts`, `adapter-continuation.ts`, `sidecar-execution.ts` and `messages-native.ts`); a valid Retry-After always sets its deadline, including on an inline retry, while `isAnthropicAccountScoped429` and `cooledPoolAccountLabel` keep cooled, rate-paused, steered, family-rejected and request-scoped 429s off combo target cooldowns. Success clears strikes only for the credential generation that physically sent it. Timer rounding at the captured retry deadline permits that retry, while a concurrent admission-pause extension still blocks it. Headerless/invalid-hint refusals get at most one short same-account retry and never cool the roster or invent a client Retry-After. Main, pre-output continuation and sidecars share the request-local allowance and physical-send budget. Cancellation, ambiguous-send markers, replaced credentials and committed streaming output forbid replay. Default single-account users acquire no new retry or admission pause. A strict-lane quota refusal is answered with a retryable hold only when the routing owner proves the retry leaves the refused account ([strict Messages](../transports/strict-messages.md#byte-preserving-transport)).

Regression coverage: `tests/adapters/anthropic/anthropic-429-policy.test.ts`, `tests/adapters/anthropic/anthropic-steering.test.ts`, `tests/adapters/anthropic/anthropic-combo-steering.test.ts`.

## Quota exhaustion answer and fresh-read recovery

`anthropicPoolCooldownError` in `src/oauth/anthropic-routing.ts` builds the local refusal for a
pool or model route with no admissible account. Per account, the latest hold decides: a 429 health
entry is spent quota whatever its deadline source (only a shared-quota classification records one),
a 403 entry is an entitlement refusal, an admission pause is a transient throttle, and a family
exclusion is spent quota unless its revalidation send is in flight. Ties go to the transient hold.
The refusal carries `usageLimit` only when no route candidate is eligible and every held account is
on spent quota. Its `resetsAt` is computed apart from admission order: an account reopens when the
last of its quota holds' upstream windows resets (`quotaResetAt`, recorded only when every rejected
window carried a reset, even when Retry-After set the deadline; or the family window reset), and the
pool reports the earliest such account. It is null when any held account's reset is unknown. When a
Fable request is exhausted on `usageLimit` while at least one seat remains admissible with unspent
shared quota for non-Fable models, `AnthropicAccountCooldownError` carries `modelFamilyExhausted: "Fable"`,
selecting `"usage_fable"` on Messages surfaces (`src/lib/messages-error-body.ts`).
Retry-After remains the admission deadline.

`anthropicPoolCooldownResponse` in `src/server/responses/core-errors.ts` answers a usage limit with
`formatUsageLimitReachedResponse` (`src/bridge/errors.ts`): 429, `usage_limit_reached` type and
code, optional `resets_at` in epoch seconds, no `plan_type`, Retry-After, and the
`usage_limit_reached` request-log code. Codex treats that class as final. The local sites are the
pool-enabled selection refusal in `request-transport.ts`, both `AnthropicAccountCooldownError`
catches in `adapter-dispatch.ts` and the passthrough catch; the final non-combo upstream 429 in
`adapter-dispatch.ts` and the first-iteration 429 of a routed web-search loop in `sidecar-execution.ts`
use `anthropicPoolUsageLimitAfterRefusal` after recovery found no replacement.
Combo children keep the earlier `rate_limit_error` body and wording, so combo hop and target-cooldown
classification are unchanged; the usage limit itself travels beside that body
([usage limits and rate limits](../data-planes/usage-limits.md)). Native Messages answers
Claude Code with 402 `billing_error` and other clients with Anthropic's `rate_limit_error` type; the strict lane forwards the refusal unchanged except for that proven-alternate hold ([strict Messages](../transports/strict-messages.md#byte-preserving-transport)). The image
bridge terminal and opt-in empty-completion continuations keep their existing rate-limit identity.

`captureAnthropicCooldownRecovery` claims any live 429 refusal that named a rejected window, plus a
reset-derived aggregate refusal, regardless of deadline source. A claim forces a fresh usage
dispatch. Settlement requires the same credential and cooldown generation and a read at or after
the claim. Each named window measured below 100 percent reopens. The cooldown lifts when all
held windows reopen, or when pruning a reset-derived hold leaves no usable future reset.
A replacement credential retires the original hold and its pending read.
A refusal recorded while a read is in flight also invalidates that read. Entitlement 403 cooldowns
and windowless Retry-After refusals are never claimed.

Regression coverage: `tests/adapters/anthropic/anthropic-pool-usage-limit.test.ts` and
`tests/adapters/anthropic/anthropic-quota-cooldown-recovery.test.ts`.

## Family weekly admission

`src/providers/quota/anthropic-family-headers.ts` attributes 7d_oi only to fixture-confirmed
Fable 5 models. It preserves independent shared and model windows, including rejection-only
family evidence only on HTTP 429, without advancing the usage-probe clock. Other response
statuses retain soft utilization without creating a hard family refusal. A relayed Fable reading
at 100 (`quota-observations`, above) is the one other source of a hard family refusal; its freshness
is judged against the stored Fable window, not the account row every served response advances.
`src/oauth/anthropic-model-quota.ts` reads shared 5h/weekly and only the requested family's scoped weekly. Manual, affinity,
strategy, reactive selection and physical dispatch use that model. A family-only refusal
preserves unrelated sessions and account-wide health. Numeric thresholds stay soft: zero
and the all-drained fallback remain preferences, with no hard billing cap introduced.
Under the `weekly` and `max-utilization` windows, lowest-usage ranking restates a family window
that carries a weekly allowance on the shared weekly scale (`anthropicModelRankPercent`): Fable
at 60% of a 50% allowance ranks at 80, because it has 20 weekly points left. The default
`five-hour` window has no five-hour tie-break, so it keeps the family's own percent rather than
let a fresh seat's 50 mask lower five-hour readings. Auto-switch thresholds keep it too, so
a fresh Fable seat does not read as half spent. Exhaustion is unchanged, since both scales
reach 100 together, and a passive header reading keeps the allowance the last usage probe read.
`tests/adapters/anthropic/anthropic-account-threshold.test.ts` covers both sides.

Passive family evidence from HTTP headers (`passiveObservedAt`) expires after thirty minutes or its known reset; relayed Fable readings carrying `observedAt` (`quota-observations`) persist until their known `fableResetAt` without thirty-minute passive expiry. An expired passive exclusion admits one request-driven revalidation send at a time, released at response headers or error, without a background probe. An owned 2xx retires the requested family exclusion even without family headers (restoring concurrent sends), records `familyClearedAt` (`clearAnthropicRequestedFamilyQuota`), and clears any stale spent `customWindows` row for that family when response headers omit it so delayed older relayed `100%` readings (`observedAt <= familyClearedAt`) return `stale` instead of re-holding the seat. Family mutations use a
separate generation fence: a newer family observation preserves its own evidence while an
in-flight usage probe may still recover shared cooldown and publish shared utilization.
Credential replacement discards old passive ownership. Active non-enumerating probes preserve absent family windows; an authoritative
limits array retires absent families. Shared rejection and family rejection keep independent
resets, so Fable must wait for both relevant windows while Sonnet need only wait for shared quota.

Regression coverage: `tests/adapters/anthropic/anthropic-model-weekly-admission.test.ts`.

## Native Messages dispatch

`src/server/messages-native-oauth.ts` binds native Claude Messages through the same session,
model-route and generation-fenced account authority as Responses. It rechecks current model routes
across asynchronous preparation and before sending. An already-bound session, native or Responses, keeps its
eligible account without changing the active account for new sessions. A manual selection fences in-flight
picks and steers unbound sessions; a bound session keeps its account while that account can serve it.
`src/server/messages-native.ts` preserves caller message/cache structure while substituting the
committed credential and provider UUID. Physical sends acquire family admission before spend/send
accounting, release the lease on every exit and attribute quota only to the actual sending generation.
Bounded pre-output refusal recovery uses `src/oauth/anthropic-account-refusal.ts`; optional tried-account
exclusions apply only to alternate selection. A same-account throttle retry never changes Active or
replaces a newer session binding; it only sends if the original account still owns the route or session.
The original refusal body is released before awaiting the replacement account. If an explicit
affinity reset vetoes the retry before a replacement sends, the client or combo still receives the
original refusal status and retry advice. Output consumption never re-enters account recovery.
Account changes may start a cold cache. The proxy does not share caches across accounts. The [strict variant](../transports/strict-messages.md) keeps this account authority, replaces authentication only, returns the first response without replay (the one response replacement is the quota retry hold), and settles refusals for subsequent requests only (`canRetry: false`).

## Native request preference

`anthropicAccountPool.nativeMessages` is an optional per-instance boolean, defaulting to true.
`src/protocols/settings.ts` applies this default to the settled builtin Anthropic instance with
the pool enabled and only to absent native rollout flags. Explicit false or malformed present
flags stay off; a false/malformed pool preference vetoes pooled native dispatch, and OAuth requires
managed native. Pool-off and other providers retain explicit settings. Policy revisions include
normalized input states as well as effective policy, so masked setting changes invalidate previews.
The config schema salvages malformed present native policy conservatively without discarding
unrelated providers. Validated writes reject malformed input.

`src/server/management/oauth-account-routes.ts` exposes the preference through unified and legacy
pool settings. Anthropic writes patch the latest persisted config through its mutation owner before
updating live state. A confirmed published write followed by bookkeeping failure adopts the saved
pool and returns a fixed warning; an unpublished failure keeps old state. Unknown outcomes require
reload and are not represented as a successful save. The GUI checkbox is a saved preference rather
than a promise that a route is eligible; explicit rollout opt-outs still apply.

The shared conversation-key precedence is implemented by `src/oauth/session-affinity-key.ts` and re-exported as `anthropicSessionKeyFromParts`; Anthropic routing semantics remain owned here. [Generic OAuth affinity](generic-account-pool.md#conversation-affinity) uses independent request-local receipts.

### Durable session affinity

`src/oauth/anthropic-session-affinity-store.ts` lazily hydrates an incremental SQLite WAL store
`anthropic-affinity-<instance-digest>.sqlite` (shared primitive `src/lib/session-affinity-sqlite.ts`)
under the current config home before affinity selection, importing any valid legacy
`anthropic-affinity-<instance-digest>.json` once (`meta.migrated_json = '1'`) so active pins survive rollout. Each row contains only a domain-separated SHA-256
session digest, opaque account ID, last-use timestamp and hashed persistent login identity. Legacy accounts
without `loginId` retain runtime-only affinity. Token refresh preserves the fence; replacement login,
removal/re-add, pause and reauthentication invalidate it. Invalid, oversized, future and expired rows are ignored;
the newest 2,000 entries survive, with a 24-hour idle lifetime. A subagent's per-family binding is saved in the same table under `<session digest>:<family>`, with the same fence, lifetime and its own 2,000-row cap, so a restart returns Fable subagents to the seat that holds their prompt cache; a build that predates it discards those rows as malformed. Startup judges each family row on its own fence and age: one whose session row is missing or rejected stays, and so does one whose parent was mid-move, unconfirmed, when the process died, because that seat still holds the cached prompt. A restored binding precedes the startup active
preference; a confirmed management selection clears bindings and persists the reset.

Temporary throttle and model-route detours retain a valid binding with a warm prompt cache, even when its account crosses the configured usage threshold. A binding idle past one hour on an account at or over that threshold may move to an account under its own threshold ([thresholds](anthropic-account-thresholds.md)) with `pool_usage_limit` move attribution.
A commit carries an explicit intent. `serve` (a recovery candidate, or a pick the resolver marks `detour` because a live binding survives elsewhere, as for a route exclusion or rate pause) leaves a binding that can still serve the request, even after its pause expired during preparation, and even when it is idle past an hour over its threshold (its cache is cold, so the next request's idle check moves it); `place`, the default, binds. The alternate does not refresh the original account's idle clock.
When a parent session's bound account hits model-family exhaustion (`anthropicModelExhausted` or `anthropicFamilyRejected`) or measured account-wide exhaustion (`anthropicAccountQuotaExhausted`), the parent moves and rebinds the whole session (`baseAffined`) once onto the replacement with `poolMove` (`pool_usage_limit`), storing `previousBinding` in `unconfirmedNewBinds` so `releaseUnconfirmedAnthropicSessionAffinity` restores the prior surviving seat if the replacement fails before its first `2xx`. Under `strategy: "quota"`, rerouting a bound session off an exhausted, held, idle-over-threshold, or unusable account ranks candidates by lowest utilization via `pickLowestUsage` (bypassing the `activeAccountId < threshold` shortcut while still honoring a pending one-shot operator `manualPreference`). Parent requests and parent `count_tokens` ignore per-family overrides (`ignoreFamilyAffinity`). Only subagent turns (`x-claude-code-agent-id`) read per-family overrides (`readOnly: true`) and bind or retire missing/exhausted `familyRows` on inference (`allowFamilyAffinityBind`, `bindAnthropicFamilyAffinity`, `commitAnthropicSelectionRouting` `preParentFamilyRetire`) — including pre-parent family-quota 429 recovery and family-seat detours/retires while keeping parent base affinity and store selection read-only (`bindAnthropicFamilyAffinity` preserves an already-healthy recent family override across concurrent subagents so sibling subagents converge on one family seat), and initial parent base binding (`bindAnthropicSessionAffinity`) clears family/detour state only when moving from an existing different base account while collapsing redundant family entries matching the newly bound base account so pre-parent subagent family bindings for other seats and detour origins survive — and record per-`(session, model, agentId)` `detourOrigins` (`recordDetour: true`, `detourAgentId`) for both transient and `pool_usage_limit` non-family detours (including inline 429/529 recovery) while isolating `confirmDetourHome` on `2xx` from concurrent parent or sibling subagent turns and leaving `count_tokens` pure read-only. Shared-quota and entitlement refusals move/rebind the session as a whole and explicitly invalidate bindings. Hydration and pause, selection, removal and reconciliation events validate
rows against one auth snapshot, deriving each account's login fence once. Hot reads and writes validate only the
touched row; ordinary publication writes only incremental row deltas without rereading auth or revalidating every binding. Structural writes use the config
ACL settlement barrier and `src/lib/private-sqlite-path.ts` regular-file and sidecar (`-wal`/`-shm`/`-journal`) checks; hydration and publication reject final-entry symlinks,
junctions and non-regular files with identifier-free warnings. Aliases above the config root remain supported.
Memory and pending writes belong to the resolved config home; reset or an observed home change retires that scope.
Ordinary routing mutations coalesce behind a one-second publication timer so caller-selected session keys cannot trigger
synchronous snapshot writes. A manual management selection clears no binding; its request only finishes an explicit reset still awaiting
publication. Every management pause, including one that changes the active account, hydrates and confirms targeted invalidation of the paused account's bindings,
preserving unrelated eligible bindings even when no routing owner observed the pause event. A failed publication leaves the account mutation committed and returns
503 `affinity_reset_not_persisted` with `selectionCommitted` or `pauseCommitted` and `retryable: true`; repeating the
selection request finishes the pending reset; pause retries preserve the account and desired state and add `retryAffinityReset: true` to rebuild reset intent even after restart. Without an active-account change, this uses reset-only confirmation and creates no manual one-dispatch preference or rotation-ring seed. The synchronous routing-reset API is preserved. Account deletion with that explicit retry flag and the provider-only affinity-reset endpoint re-arm and confirm a global reset independently of the removed account, including an empty roster; failure after deletion reports `deletionCommitted` while retaining a retryable warning. This explicit retry also clears bindings formed since the first failure but never selects or resumes an account. Plain deletion preserves surviving bindings and only flushes an already pending reset. UI absence is not proof of durable publication, and a reset-only response must carry `affinityResetConfirmed: true` before its warning clears.
Explicit best-effort and shutdown flushes remain distinct from confirmed operator publication. Failures emit identifier-free
warnings and preserve the previous snapshot. `tests/adapters/anthropic/anthropic-affinity-restart.test.ts`,
`tests/adapters/anthropic/anthropic-affinity-store.test.ts`, and `tests/storage/storage-wal-and-cooldown-coalesce.test.ts` exercise routing, persistence, and JSON-to-SQLite migration boundaries.
Responses captures the routing-reset generation before credential resolution and checks it before and after the asynchronous OAuth commit. A changed generation rejects obsolete admission or recovery rather than restoring an old session binding; a fresh request can admit under the new generation. This does not roll back a completed OAuth selection commit or cancel sends already admitted to transport. `tests/adapters/anthropic/anthropic-quota-dispatch.test.ts` covers reset interleavings during credentials, commit and refusal recovery.

## JEV advisory publication

While a live JEV combo enables quota signals, auth-store load/persist and accepted quota producer
boundaries hand bounded secret-free rosters/windows to the core slot `src/lib/decision-quota-sink.ts`,
which forwards them to the activation-owned snapshot; otherwise those calls are no-ops
([activation](jev-decision.md#loaded-advisory-quota)). These owner-observed generations
are separate from display caches and serving-account selection. Request decisions consume only
loaded evidence; cold or mismatched generations remain unknown. Usability, partial-window clocks
and late-writer fences follow [loaded advisory quota](jev-decision.md#loaded-advisory-quota). Only the primary `anthropic` pool publishes; `anthropic2` is excluded and stays unknown.

## Permanent refusal auto-pause

The separate `providers.<instance>.accountAutoPause` policy is default off. Physical
Responses and native Messages sends observe their captured bearer before recovery. Exact
organization/OAuth or subscription refusals can persist `pauseDetails` with a fixed reason
and timestamp. `pauseRevision` changes on resume, so earlier responses cannot pause the account again.
Selectors can use an eligible sibling within their send budgets without proactive-pool activation.
