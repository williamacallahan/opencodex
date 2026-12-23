# Dashboard Surfaces And Usage

Dashboard page contracts, usage accounting and request metrics, and the management settings that
back individual dashboard surfaces. An already-issued, otherwise valid remembered session can Forget after a User-Agent change; access and resumption still require the original browser binding. Serving, authentication boundaries, and `/api/*` ownership are
in [GUI and management API](gui-and-management-api.md). Model-price editing and estimate selection follow [pricing](pricing.md).

## UX boundary

The dashboard is a local control surface, not a separate service. It should reflect the same config
and catalog invariants documented in this folder rather than inventing parallel state. The sign-in form offers opt-in **Remember this device** for direct HTTPS dashboards or loopback, storing an HttpOnly device cookie plus a separate proof in this site's origin-scoped localStorage; neither is the admin token or works alone, cookies span ports of one hostname so the proof binds the dashboard origin (still prefer a dedicated hostname), and storage failure reports Remember unavailable. Both mobile and sidebar **Forget this device** actions use logout to revoke the record and derived sessions immediately after successful publication and remove the proof, retaining it on failure for retry (directory-entry crash durability is best effort); remembered sessions cannot approve GitHub stars, reset-credit consumption, prompt-layer edits, Meta Muse sign-in, desktop compatibility changes or quota validation, which require a fresh local or paired session, and session-change events update both surfaces under [GUI and management API](gui-and-management-api.md).

Codex quota cards consume the display cache from `src/codex/quota.ts`. Partial refreshes remove
omitted short tuples after their reset deadline; validated main-window absence, or validated complete WHAM absence for a pool account (#7961), also removes
future-reset short tuples. Main-account hard-lock evidence and reset-notification history follow
separate retention rules in
[OpenAI account modes](providers/openai-tiers.md#quota-cache-and-short-window-history). See [permanent refusal auto-pause](account-auto-pause.md).
Codex account panels expose no Spark quota toggle or setting and retain quota refresh, pause/resume, selection order, reset-credit confirmation and Advanced settings; account/provider quota DTOs suppress retired windows upstream of the generic quota renderer, under [OpenAI quota scopes](providers/openai-tiers.md#public-provider-contract).

## Dashboard surfaces

Dashboard localization uses the English `gui/src/i18n/en.ts` catalog as the complete key and
placeholder contract. Every registered locale, including Vietnamese and Brazilian Portuguese (`pt`, HTML `pt-BR`), supplies the same keys;
locale-specific Compatibility Lab, log-guard, routing, vision, status-code, and quota-formatting
maps remain total rather than silently falling back to English. The Dashboard registers Qoder for export and managed integration under the [Qoder settings ownership contract](clients/qoder.md#qoder-settings-ownership). T3 Code is registered the same way under the [T3 Code settings ownership contract](clients/t3code.md#t3-code-settings-ownership).

The Models catalog names three distinct delivery states. A successful management mutation confirms
only that the catalog is saved on the hub. `gui/src/api-targets.ts` carries the local machine's
`catalogSyncedAt` into `gui/src/pages/Models.tsx` as the time this client last fetched a catalog; the
timestamp does not prove that fetch contains a later hub save. Runtime activation remains explicitly
unverified because process age and catalog-file age are not client acknowledgement.

`src/server/management/api-access.ts` publishes an `audio` projection through the
existing `/api/keys` response in `src/server/management/oauth-account-routes.ts`.
URLs derive from the same advertised inference base as text APIs, with HTTP(S)
mapped to WS(S). Configuration flags inspect enabled canonical providers only;
they do not read credentials, inspect account health or prove entitlement.
`gui/src/pages/api-keys-utils.ts` validates the same projection on network and
cache reads. Missing or malformed audio metadata disables only audio controls.

Connections/API keys has separate Dictation and Live Voice sections in
`gui/src/components/apikeys-workspace/AudioApiPanel.tsx`. Transient data keys never
enter caches or generated samples. `gui/src/audio-api-client.ts` owns bounded
uploads and a connection-only native voice probe; `gui/src/api.ts` sends uploads
without management auth injection or 401 recovery. Voice readiness requires a
nonterminal session acknowledgment with `session.id`, not merely socket open.
Changing keys, inference metadata, API origin or leaving the active panel releases
requests/sockets. Only allowlisted event types and localized error categories are
displayed. Tests live in `gui/tests/audio-api-client.test.ts`,
`gui/tests/audio-api-panel.test.tsx`, `gui/tests/api-auth-memory.test.ts` and
`tests/server/api-access-endpoints.test.ts`.

The endpoints panel (`gui/src/pages/api-keys-endpoints-panel.tsx`) shows the base URL and models
endpoint, then one card per public API from `gui/src/pages/api-surface-cards.tsx`: state, endpoint
and the decision source (always served, explicit, inherited from Claude settings, or invalid and
closed). The Messages card stays visible while closed, carries the toggle that calls
`PATCH /api/protocols/settings` on the page's `apiBase` (machine or shared target) before reloading
the keys payload, and links to `#integrations/claude`. `parseApiSurfaces`
(`gui/src/pages/api-keys-utils.ts`) validates `surfaces` from the keys payload and the session
cache; a server without it keeps the flat endpoint list gated on `claudeCodeEnabled`. Tests live in
`gui/tests/api-surface-cards.test.tsx`.

The API page's request path preview is
`gui/src/components/protocols/ProtocolPlanPanel.tsx`, placed after the endpoints section. It asks
`POST /api/protocols/plan` through `gui/src/protocol-api.ts`, which validates the answer with the
shared `isProtocolPlanV1` and caches it per target, selector, sorted features and policy revision;
a 404 from an older server turns the preview off without an error. The panel shows each candidate's
path, delivery mode, fidelity, reasons and feature effects (`FeatureDispositionList.tsx`), and the
features every eligible candidate guarantees apart from those only some keep. Delivery mode is not a
verification verdict, so the panel shows no Lab badge and does not read `ExternalModelRow.native`.
Tests live in `gui/tests/protocol-api.test.ts` and `tests/server/protocol-routes.test.ts`.

The same vocabulary appears on three more screens, each answering one question and each hiding
quietly when the server predates its route:

- Provider settings: `gui/src/components/provider-workspace/ProviderProtocolPanel.tsx` sits under
  the adapter field and reads `GET /api/protocols?provider=<name>` on the settings `apiBase`
  (`fetchProtocolProviderSummary`; a 404 or a body without `provider` hides it). It names the
  adapter as the upstream wire the provider receives, the decision source and the per-model
  overrides, and has no control of its own: the adapter field above it still saves through
  `onUpdateProvider` → `PATCH /api/providers`, and the panel only says what an unsaved choice would
  send. It is not an API exposure switch; those are the API page's cards.
- Compatibility matrix: inbound and upstream protocol filters
  (`gui/src/pages/compatibility-protocol-filter.tsx`). The Lab subject list has no protocol, so
  while a filter is active `gui/src/pages/compatibility-protocol-pairs.ts` reads the listed
  subjects' details (at most 200, six at a time, cached per target) and maps their Lab identities
  with `protocolFromLabProtocol`. A subject whose pair is unknown is left out; a pair with no
  matching row reads "unverified, not failed", never failed or unsupported. The matrix shows Lab
  verdicts only; delivery mode stays on the path preview, so the two never share a badge.
- Combo detail: `gui/src/components/protocols/ComboProtocolPlan.tsx` in the saved combo's config
  tab runs `POST /api/protocols/plan` on an explicit click for every feature the chosen client API
  can express, and renders the shared `PlanResult`: each target's path and feature effects, and the
  guaranteed/partial split. It reads the saved combo, and says so while edits are unsaved.

Deep links (`gui/src/protocol-deep-links.ts`) carry their target in the hash query, which
`resolveAppHashChange` keeps only on `#providers` and `#models/compatibility` (`QUERY_HASH_PATHS`)
and drops elsewhere. Each plan candidate links to `#providers?provider=<name>` (`gui/src/pages/providers-deep-link.ts` selects that provider and opens its Settings tab, and drops
the query once another provider is chosen) and to `#models/compatibility?inbound=…&upstream=…`; a traced Logs row links to the compatibility pair it took. Each chip of the header quota strip
(`gui/src/components/quota-summary-bar/QuotaSummaryBar.tsx`, one scrolling row with « / » paging and calendar date+time stamps via `formatQuotaDateTime` in `gui/src/intl-formatters.ts`) opens a native `<dialog>` showing windows, accounts with `>10%` capacity left (or empty state), refresh timestamp with zero extra fetches, and an `#providers?provider=<name>&tab=accounts` link (`AnthropicResetGrantBadge.tsx` renders read-only observed Anthropic reset grants); popover links re-dispatch `hashchange` via `revealProviderAccounts`. The Codex Auth mode badge and its Direct-mode help link (`gui/src/pages/codex-set-multiauth.tsx`) open `#providers?provider=openai&focus=account-mode` (#8501): the hook carries the `field` with the Settings focus, `ProviderDetails` hands `ProviderSettings` a pending token that a fresh mount still honors, and the form scrolls to and focuses the `pws-codex-account-mode` Select (or its field while the trigger is disabled). The badge only navigates; changing the mode stays the Select's confirmed choice. `tab=accounts` wins over `focus`, and choosing another provider drops the whole query. A transparent hit area above the fixed quota popover spans both its width and the visible chip width and bridges their measured gap, keeping details open during pointer travel. The popover is a named group with an account-management link; its text-only quota table describes the chip; focus stays open between its chip and link, and Escape restores focus to the chip. When no native Muse report exists, `gui/src/muse-limit-observation.ts` derives a `meta-muse:rate-limit-observation` row only if the active account's latest-started retained matching request is an explicit quota refusal (it selects by start timestamp across server-bounded history, not finalization order; local management reads only; a native report always wins); the strip drops that observation at its named reset time without waiting for another successful poll, and `gui/tests/muse-limit-expiry.test.tsx` covers expiry and native-report retention. Links push history, the matrix replaces
the entry when its filter is edited, and both targets re-read the hash on `hashchange`/`popstate`,
so Back and Forward restore the prefilter. Tests live in `gui/tests/provider-protocol-panel.test.tsx`,
`gui/tests/compatibility-protocol-filter.test.tsx`, `gui/tests/protocol-deep-links.test.ts`, `gui/tests/providers-deep-link.test.tsx`,
`gui/tests/quota-summary-bar.test.tsx` and `gui/tests/combo-protocol-plan.test.tsx`; `gui/tests/quota-summary-hover-browser.ts` checks real pointer travel across the quota popover gap with production CSS. Anthropic (both Claude pools), Google Antigravity and OpenAI (Codex login) lead both the provider rail, in every sort mode, and the quota bar: `pinnedProviderRank` in `gui/src/provider-workspace/catalog.ts` is the one order both apply as a final stable sort (`gui/tests/provider-pin-order.test.ts`). `gui/src/quota-summary.ts` headlines the fullest measured window, so a fuller 5-hour, weekly, monthly or provider window is never hidden behind an emptier one; equally full windows prefer weekly, monthly, then 5h (selected by semantic label), then provider windows in report order, and prepaid credits headline only when critical while no plan window is. Model-family windows (`modelId` or `scope: "model"`, such as Anthropic Opus) never headline or color a provider, and a window whose reset has passed yields to a current one. `gui/src/hooks/useProviderAccountPools.ts` holds a quota read that lands before any roster (the page-load push refresh supersedes the first roster read) and lends its quota by ID to the next roster, so those rows are never blanked and never take membership or selection from the older read. For a positive WorkBuddy credit total it derives the unavailable share from remaining credits, including frozen amounts, with neutral severity, nearest-whole-percent display and no partial expiry presented as a balance reset. `gui/tests/quota-summary.test.ts` covers this projection, precedence and provider-label collisions. Dashboard health probes (`gui/src/lib/proxy-health.ts`, #8506): Home and the self-update reload check read the authenticated `/api/system/health` on the shared base, and the sidebar reads `machineHealthPath` on the machine base: `/healthz` only for a connected Child (`targets.connected || isConnectedRuntime()`), whose machine listener admits nothing else, and `/api/system/health` everywhere else, because a Remote Hub's management ingress denies `/healthz`. `readManagementHealth` counts a 401/403 as reachable with unknown version, so a public standalone before its token prompt or a hub before pairing does not read as Offline. `gui/tests/management-health-probe.test.ts`, `gui/tests/home-management-health.test.tsx` and `gui/tests/dashboard-contracts.test.ts` cover the rule.

The API workspace gives `gui/src/components/section-tabs.tsx` its mobile reading
line so scroll-spy and the top-bar offset agree; other consumers keep their
existing reading line. The section strip stays one row at every width.

Provider Overview consumes the existing shared `add-provider-presets` resource for sponsor
presentation. `matchingWorkspacePreset` requires the configured id, adapter and normalized
endpoint to match; a custom endpoint or absent sponsor metadata suppresses the introduction.
`ProviderSponsor` keeps localized promotional copy and outbound HTTP(S) links separate from
operator notes; its brand table maps each sponsor preset id (OrcaRouter, TokenLab) to a
name and i18n copy, and a sponsor preset without a row renders nothing. Notes stay editable once in
the main column; stats and account quota stay in the side column. Nothing here writes config or routes.

Provider marks remain a name-to-asset projection in `gui/src/provider-icons.ts`. The Crusoe preset
maps to the self-hosted multicolor `gui/public/provider-icons/crusoe.svg`; the gradient is rendered
as an image rather than flattened through the monochrome mask path.

The sidebar exposes eight rows (`gui/src/nav-groups.ts` `NAV_GROUPS`), in order: Dashboard, Connect, Codex, Providers, Models, Subagents, Usage & Logs, and Remote Link. Connect opens Integrations with the heading Connect; its tab strip orders Codex, Claude, Claude Desktop, and Grok Build before the remaining integrations. Claude is marked by `NavGroup.embedded` and has no sub-tabs and renders the Claude Code settings directly; `#claude` and `#claude/code` both open it and the former `#claude/settings` redirects to `#claude/code`. Claude Desktop is a separate Connect tab at `#claude/desktop`, containing the status row with Save / Save & apply, mode picker, and model families. Connect has no section switcher. Usage & Logs contains Usage (opened first), Logs & Debug, and Storage with the pill section switcher. The last row, Remote Link, groups Remote Link (`#remote`) and Remote Workspace (`#remote-workspace`, only when available) with the pill section switcher. Codex is the renamed Codex Set and retains `#codex-set`; preserved Claude URLs are `#claude`, `#claude/code`, and `#claude/desktop`. Account management lives only on Providers > Anthropic > Accounts; the former `#claude/account` bookmark redirects to `#providers?provider=anthropic&tab=accounts`. Legacy `#integrations/claude` and `#integrations/claude/desktop` still redirect to `#claude/code` and `#claude/desktop`. Startup (`#startup`) stays outside the sidebar. Several member pages are workspace shells rather than single forms, and the shell pattern is the part worth keeping stable:

| Surface | Shape |
| --- | --- |
| Providers | Rail of configured providers plus a detail pane whose tabs are Overview, Models, Usage, then Accounts or API Keys when the provider has an auth surface, then Settings (`gui/src/components/provider-workspace/ProviderDetails.tsx`). Settings and the raw JSON editor keep unsaved drafts in memory per logical dashboard target (`gui/src/provider-workspace/target-drafts.ts`, keyed by hub origin plus link id in link mode because a relay apiBase is shared across re-pairs; API-key rotation is not a target change and labels show only the origin): switching targets parks the draft and shows the new target's saved values, a save only ever writes to the target that started it (the form owns the capture and passes it through the typed update callback; a remove or mode confirmation keeps the capture from when it opened), and a changed saved baseline requires an explicit keep-draft or use-saved choice. JSON keep-draft merges only the user delta into the latest config and reports same-field, deletion and rename conflicts; Settings patches only changed fields. App discovery coalesces session/focus/mismatch refreshes into one in-flight read, so a relay re-pair updates identity and session readiness without remounting the draft owner. An embedded surface that supplies its own `apiBase` uses that base only while no topology has been discovered; a configured relay always wins, and a relay capability string this dashboard does not recognize reads as legacy. Nothing is persisted to browser storage. |
| API keys | Key table plus per-key detail (`gui/src/components/apikeys-workspace/`). The page requests metadata with `Prefer: return=minimal` and loads historical usage separately; slow statistics never gate key management and missing readings render unavailable, not zero. The list payload carries masked prefixes only; each row deletes in place behind a two-step confirm, and clicking a key fetches the full value from `POST /api/keys/reveal`, which requires a current pairing or trusted Tailscale-identity session and answers `no-store`; automatic loopback sessions and raw admin tokens cannot reveal stored values, and a refusal there answers with the pairing surface — on the same-origin standalone transport the local pairing form, elsewhere the explanation alone — and requires a fresh reveal click after pairing. Displayed secrets and copy feedback are cleared on shared-session loss, pairing, inactive/hidden views, or a target change; stale asynchronous completions cannot restore them. |
| Storage | Rail plus cleanup and trash detail (`gui/src/components/storage-workspace/`). |
| Subagents | Featured-roster selection workspace (`gui/src/components/subagents-workspace/`). |
| Combos | Rail, detail panel, and an add flow (`gui/src/components/ComboWorkspace.tsx`). |
| Add provider | Catalog browser plus form and OAuth panes (`gui/src/components/provider-catalog/`, `gui/src/components/AddProviderModal.tsx`). The catalog browses four tabs — Accounts, Free, Local, Paid — where Local is a catalog-only bucket peeled out of `bucketPresets` after `presetTier` has classified; the workspace `providerTier` stays three-way, so the rail, the free-paid sort and the Free count still treat a local runtime as free. Search sits above the tabs and reaches every tab at once: while a query is live the list renders all four groups with headings and the strip becomes jump chips with counts rather than a tablist, because moving the selected tab would change the row kind under the user (a preset-select button becomes a login row). ArrowDown from the search input focuses the first enabled result action; if none is available, focus stays in the input. The tab strip wraps within narrow modals. Every nonempty note has a full-text button so narrow rows never hide content permanently; the native note dialog closes during teardown and restores focus to its trigger. Provider notes clamp to two lines and open in full in a stacked native `<dialog>` owned by `AddProviderModal`, which also owns the search text so its `window` Escape handler can unwind popup, then query, then dialog. |
| Codex accounts | Account pool cards, add-account flow, switch and reset modals (`gui/src/components/CodexAccountPool.tsx`, `gui/src/components/AddCodexAccountModal.tsx`), plus the generic account-targeting picker opt-in on `gui/src/pages/codex-set-multiauth.tsx`. Add/delete/login completion is projected to one boolean before presentation; pending catalog work is a warning, not a failed account mutation. The main card's native-main device reauth (#3898) is owned by `gui/src/components/use-main-device-reauth.ts`: the dedicated `/api/codex-auth/main/reauth-device` namespace only — never the pool login route — with flowId-owned polling, an allowlisted verification URL, and no token fields accepted from payloads. The main-device reauth hook retains flow ownership from the Cancel click, while DELETE is unresolved and after retryable failure; polling normally continues. A concurrent GET HTTP error cannot expose a replacement login POST before DELETE settles. If a retryable DELETE failure races with a non-2xx GET while the flow is pending or committing, either response order preserves same-flow Cancel retry, restores the last server-provided device code, verification URL, and phase when needed, and keeps the existing poll cadence so a later terminal result remains observable. Outside same-flow cancellation ownership, a GET HTTP failure still stops polling without starting a second login POST. The cancellation-failure indication survives pending status updates until a trusted terminal result releases ownership. A successful DELETE with a terminal `failed` DTO releases it and uses the same closed failure-code mapping as polling; only `succeeded` notifies login completion. Unrecognized or nonterminal DTO status values remain retryable. A DELETE response with HTTP 404 and code `unknown_flow` releases the expired flow and shows the existing generic failure state so device re-login is available again; it claims neither login success nor confirmed cancellation. Confirmed cancellation also makes device re-login available. Start, polling and cancellation completions verify their controller or flow ownership after asynchronous response reads; replaced flows and unmounted hooks cannot update a newer flow or notify completion. Effect setup restores mounted state after the StrictMode development cleanup cycle. |
| Dashboard overview | Overview, Providers, and Models tabs at the page level (`gui/src/pages/Dashboard.tsx`), the 30-day token and coverage stats in the overview head (`gui/src/pages/dashboard-overview-head.tsx`), and the effort-cap, injection, maintenance, sidecar, reasoning-retention, and memory panels below it (`gui/src/pages/dashboard-overview-panels.tsx`). The Reasoning retention controls (`gui/src/components/ReasoningRetentionPanel.tsx`) live in a collapsed Advanced settings disclosure at the end of Overview. They read and save `reasoningRetention` via GET/PUT `/api/settings` in `src/server/management/config-routes.ts`: only explicit `enabled: true` activates retention; absent, disabled, and legacy threshold-only settings remain off. The enable switch exposes numeric controls with defaults of 20% and 100000 tokens; disabling saves `enabled: false`, and null reset removes the setting and turns it off. Omission preserves it, validation precedes mutation, and save failure restores value and key presence. Copy warns that opt-in can preserve plaintext reasoning in local history/archive and that completed archives have no aggregate quota or expiry and require manual deletion. Loading disables writes, failures permit retry without losing edits, and stale responses cannot update a new API target. Its scope is the [routed v1/v2 compaction contract](transports/responses-failover.md#compaction-routing-overrides); opaque output stays unchanged. `tests/config/settings-reasoning-retention.test.ts` and `gui/tests/reasoning-retention-panel.test.tsx` cover the API and controls. Inputs expose invalid state and reference the validation alert only for the failing field. |

JEV setup and its Stats tab reuse these shells; omitted advanced quota fields survive editor saves without new GUI controls. Content-free v1 quota tier counts/selection follow [loaded advisory quota](providers/jev-decision.md#loaded-advisory-quota); see [providers/jev-decision.md](./providers/jev-decision.md).

The native-main reauth poller captures an immutable accepted flow id for queued callbacks.
Its POST, GET and DELETE JSON reads retain API error codes, but non-2xx responses never
become successful flow DTOs. The three local React Doctor response-body exceptions preserve
that tested contract without disabling the rule for other calls.

Rail selection is component-local state today, so a reload returns to the workspace's default
selection rather than the previously selected row. An OAuth ToS warning is shown before a login that
requires acceptance (`gui/src/components/OAuthTosWarningModal.tsx`); `oauthTosCopyKeys` in `gui/src/oauth-tos-risk.ts` picks every key it renders, and Anthropic has its own subscription-connection title, conditions, API-key alternative, acknowledgement and continue copy. Each mount starts unchecked, and Cancel, Escape and the backdrop never start OAuth (`gui/tests/oauth-tos-warning-modal.test.tsx`). The Claude account-pool card states its usage conditions as static helper text with a closed details disclosure. Only a failed save is announced as an alert (`role="alert"`); a failed load replaces the status line with static text and disables the toggle. The enabled status line is chosen by strategy, so round-robin never claims to read usage, the threshold or the quota window (`gui/tests/anthropic-pool-conditions.test.tsx`). Provider-login polling follows the [current continuation contract](gui-and-management-api.md#oauth-login-continuations): device approval shows its code and verification link without a callback paste field; a later manual step replaces that hint and restores paste. Discovery reflects the current management principal.

The `/#codex-auth` add-account modal has a three-step manual-code UX contract on top of the existing
OAuth polling API: submit request, waiting-for-login completion, and terminal success/failure. Once
`POST /api/codex-auth/login/code` succeeds, the GUI must keep the input disabled, expose an
`aria-live` status message that the code was accepted, and surface repeated `login-status` polling
network failures as a visible warning instead of silently looking idle again.

Fixed provider redirect URIs keep their registered port. If that port is already in use, a login
controller with `onManualCodeInput` enters manual-only mode: it must still publish the authorization
URL and accept the final redirect URL or code through the same state/PKCE session. A controller
without manual input must fail closed; it must not silently move a fixed redirect URI to another port.

The account-targeting control reads the effective flag from `GET /api/settings`; it must not infer
state from the redacted config DTO or expose selector mappings. It renders no actionable off switch
before hydration, serializes rapid clicks, rejects stale poll results that started before a mutation,
and accepts the server-confirmed state after PUT. Product copy describes arbitrary public selectors
and exact account binding only—there are no built-in Personal/Work roles. A pending catalog refresh
keeps the saved state and renders fixed `ocx sync` guidance without server/account detail.

## Usage accounting

Day and app rows from `src/usage/summary.ts` include numeric inputTokens, outputTokens, cacheReadInputTokens and cacheCreationInputTokens, accumulated using the same normalization as summary totals; every aggregate row (summary, day, day model, model, provider, app, account, JEV) also carries `cacheCreationReported`, true once any contributing request reported a cache-write count (an explicit 0 counts), so a 0 beside `false` is "not reported". `src/usage/token-breakdown.ts` is the only place that applies it and the legacy rule (`cachedInputTokens` minus `cacheCreationInputTokens`, floored at 0, when no `cacheReadInputTokens`). Input already includes cache reads and writes; they are not added to total tokens. `OcxUsage.providerCredits` preserves provider-reported credit spend in request and attempt rows
through `src/usage/log.ts` normalization and ledger reloads. Missing readings stay absent, and zero
is a measured value. Separate attempts add credits when usage is merged. The field is independent
of token estimation (`estimated` describes tokens) and is never treated as USD or token usage. The shared heuristic in `src/lib/token-estimate.ts` counts supplementary Han pairs as two CJK units. It can skip classification when UTF-8 byte length equals UTF-16 length: ASCII contributes one byte per unit, non-ASCII BMP characters and lone surrogates contribute at least two, and a supplementary character contributes four bytes for two units. All differences are nonnegative, so equality proves every unit is ASCII. The human log projection in `src/cli/observe.ts` includes the persisted request ID as `id=...` for direct use with `ocx logs get` and `ocx logs explain`. Rows without an ID or with control characters in their ID omit it rather than rewriting the lookup key; JSON and JSONL keep the API payload. `ocx logs history` pages the same derived index the dashboard uses (`GET /api/request-history`) with a resumable `nextCursor`. Client labels follow the [attribution contract](usage-client-attribution.md).

### Upstream key account attribution

API-key attempts in `src/usage/log.ts` carry `accountLogLabel` as `k` plus 32 lowercase
hex digits. `src/codex/account-label.ts` derives it from the first 128 bits of SHA-256 over
`JSON.stringify(["ocx-key-account-v1", providerName, entryId ?? null, reference])`.
`reference` is the configured value captured for the physical send, before environment or
keychain resolution. The log contains the digest, not raw keys, references, or pool IDs.
Existing Codex and OAuth label formats remain valid. Replacing a literal or reference changes
identity; rotating the secret behind the same reference preserves the logical account.

`src/usage/jev-stats.ts` owns the parallel content-free JEV projection; its accumulator contract lives in [providers/jev-decision.md](./providers/jev-decision.md).

`src/providers/label.ts` stamps only key authentication, including implicit custom-provider
keys. `src/server/request-log.ts` (with recovery markers in `src/server/request-log-attempt-recovery.ts`) commits identity at dispatch after queued selection changes,
retains separate flat records when retries change keys, and isolates each record's raw usage
from parent combo totals and adapter-loop aggregation. Reported failure usage is retained;
missing usage and historical identities remain unknown. Native wire snapshots replace only the
current physical response contribution, preserving prior sends on the same key without counting
repeated inspections twice. A row with two or more attempts, combo or not, takes its request total from those attempts, so a key or account rotation is not reported as its last record alone; a single-attempt or locally answered row keeps its request-level usage. Consumers sum the flat attempts once and keep subscription quota
observations separate from token or API-equivalent cost totals.

`src/server/hub-usage.ts` serves `GET /v1/usage` for an explicit configured data key, on hubs and standalone gateways. `Authorization: Bearer` and the existing dedicated header identify the same client; the dedicated header takes precedence. The authenticated key selects the aggregate; query parameters cannot select an API-key identity. Unscoped environment/admin credentials and loopback bypass are not admitted. The response projects only this client's numeric totals, provider/model/day rows and incomplete-history metadata through `src/remote/hub-usage.ts`; accounts, raw records and key IDs are omitted. Unknown fields are stripped at every object boundary and the serialized body is capped at 1 MiB, including optional capacity. `include=capacity` adds the passive projection owned by `src/quota-pool/client.ts`: scoped provider windows from the same caches, without account identities or sums across delegated pools. Model-restricted keys require explicit provider scope; missing evidence is unavailable, never zero. Revocation or scope changes during the read refuse the result.

Custom usage windows are immutable bounds on the streaming accumulator, applied before attribution and daily
aggregation. The filtered cache includes both inclusive millisecond bounds in its identity and retains the existing ledger revision, overlay-version and timezone checks.
At most four distinct filtered reads may run concurrently; identical requests share one flight and excess distinct
work fails closed. Preset warming never consumes custom summaries.
The response retains its preset range discriminator for compatibility and explicitly marks
`customWindow`, `since`, and `until`; the chart uses the window's local calendar days with
the existing 366-day cap. GUI custom reports bypass the held preset/session cache.
Both dashboard and CLI reject a custom report unless the server echoes `customWindow: true`
and the exact requested numeric `since` and `until`. An older daemon that silently returns a
preset report cannot supply totals labelled with the requested custom interval.

Resetting a manual model price keeps the map, even when temporarily empty, through persistence
reconciliation. This removes only the requested entry and preserves sibling rates independently
written to disk. The Desktop sign-in preference likewise distinguishes saved from applied state:
its pending flag survives cache refresh/remount until a successful sync confirms application.

Subagent fallback settings load independently of the main roster. Their failure disables only
fallback controls and provides a retry; available fallback options come from that endpoint's
availability list while already-configured stale values remain editable.

Subagents → Advanced uses the current API server's recommendation for **Always proactive
delegation** (formerly Ultra mode). Enabling requires the native v2 flag, explicit v2 mode
and a recommendation with nonblank string text and revision. Missing or malformed
recommendations disable preset installation and restoration while existing custom hints
remain editable and clearable. Restore changes only the editor draft; Save writes it.
Recommendation-only refreshes preserve unsaved drafts. Switching API servers hides the
previous hint and blocks mode writes until the new server's settings arrive.

An explicit `multiAgentModeHintText` write canonicalizes only the two byte-exact legacy
OpenCodex presets; other valid custom text keeps its bytes. GET, unrelated PUTs and upgrades
leave stored hints unchanged. `null` clears the hint, blank strings are rejected, and the
existing native capability check still precedes writes. The text and revision recommendation
is supplied independently of stored TOML and is not evidence of native runtime support.

Account quota discovery is capability-based. Cheap OAuth and provider-key lists include
`quotaMode` (`probe`, `passive`, or `unsupported`) without contacting upstream quota APIs.
`GET /api/oauth/accounts?provider=...&quota=1` and
`GET /api/providers/keys?name=...&quota=1` enrich each supported credential separately;
`refresh=1` bypasses settled quota cache while joining a current same-identity read.
OAuth readers use the named stored account; key readers use isolated per-key configuration,
never active-key mutation or the provider-wide cache. Response projection rechecks key identity
and exposes only quota/availability fields, not its internal identity guard. Passive observations
retain their original timestamp and never trigger inference or token renewal. Unsupported,
unobserved, failed and measured-zero readings remain distinct; multiple keys are not summed
because they may share one upstream balance. Unknown readings carry the closed `quotaUnknownReason` from `src/providers/quota-types.ts` (`no_balance_source`, `passive_not_observed`, `read_failed`, `not_read`, `not_reported` for a successful read the provider reported as empty), and key probe rows carry `quotaReadAt` from the per-key cache entry's read time, omitted when no read happened. Both fields are additive: older clients ignore them and the CLI drops reasons it does not know, so an unknown balance is never projected as zero (#8397).

Provider details use one account-quota reading renderer for Overview, Usage and Accounts/API
keys. Current-account usage sits below usage statistics; a known-mode active row is authoritative
even when empty, so a newly selected passive account cannot inherit a previous account's cached
report. Pool reports project only `aggregation.currentAccount.quota` with its own timestamp;
missing or malformed aggregation stays unknown rather than using total capacity. Shared states
include credits-only and measured-zero readings, unsupported, unobserved, explicit pending and
unavailable-with-last-good. Forced account/key enrichment settles before its control reports a
completed check, and provider-report waiters are bound to the exact refresh epoch.

Main-account WHAM refresh diagnostics are an ephemeral `quotaRefresh` outcome carried
from `fetchMainAccountInfoWhileOwned` to the generation-checked account DTO and the
opt-in CLI quota JSON. They are not persisted or consumed by admission/rotation.
A private per-dispatch identity generation fences the diagnostic independently of ordinary
quota metadata. Both snapshot and account DTO publication omit externally invalidated
attempts; the generation itself is never serialized or stored in the quota cache.
The CLI reconstructs the object using a fixed vocabulary and bounded numeric HTTP
status, so an unexpected management response cannot add raw upstream material. An `http_error` may carry `code` only from `CODEX_TERMINAL_AUTH_CODES` (`src/codex/quota-refresh-outcome.ts`; e.g. `token_invalidated` after a plan change revokes the session), and a failed read keeps the main row's last-known plan. Reauth attribution uses current terminal-auth evidence behind the same generation fence; a transient HTTP401 diagnostic does not replace an existing refresh-failure cause.

> Decision record: [ADR-0078](decisions/ADR-0078-usage-accounting.md)

`src/usage/log.ts` writes append-only JSONL to `~/.opencodex/usage.jsonl` with file mode `0o600`
inside an owner-only `0o700` directory. Consecutive appends reuse the directory and permission
check for at most one second; the first append at or after that boundary attempts to reapply both
modes, and an `ENOENT` append invalidates the cache and recreates the path immediately. This is a
bounded, write-triggered repair of externally widened POSIX modes, not continuous filesystem
monitoring or protection against another process changing the path again after the check. Readers of the live ledger treat only LF-terminated bytes as rows: they split bytes at LF before decoding and charge everything after the last LF to the trailing skipped bytes, so an unfinished or torn write is never a row. `src/usage/ledger-append.ts` (file operations in `src/usage/ledger-append-io.ts`) is the fenced serving-thread coordinator that `appendUsageEntry` hands each serialized row to once `activateFencedLedgerAppends()` has run under the spend lease; `src/server/usage-ledger-retention.ts` activates it with `{ asyncWorker: true }` on bound homes and enables the off-serving-thread worker on unbound homes (`setPlainUsageAppendWorkerEnabled(true)`), routing steady-state `usage.jsonl` appends through `src/usage/ledger-append-worker.ts` and `src/usage/ledger-append-worker-client.ts` (unbound plain worker helpers live in `src/usage/ledger-append-plain.ts`) so blocked buffered `write(2)` calls never stall the serving event loop. In worker mode, steady-state fenced appends micro-batch up to 32 rows, 256 KiB, or 100 ms into one `appendBatch` worker IPC/write call (flushing immediately on `freezeLedgerAppends`, `heldLedgerAppendsDrained`, and `flushFencedLedgerAppends`), `onLanded({ endOffset })` and `afterUsageLedgerAppend` still fire strictly in FIFO order after the worker confirms the full batch bytes landed on disk, queued and in-flight worker writes count toward `heldLedgerAppends()` and `appendPressure()`, and `quiesceLedgerAppendWorker()` drains in-flight writes and detaches the worker's open descriptor right after `freezeLedgerAppends()` before a trim cutover's `finalizeTrim`. Shutdown (`flushUsageLedgerAppends`) drains pending plain and fenced worker writes and closes the worker descriptor before releasing the spend lease. Direct callers without `{ asyncWorker: true }` keep the synchronous path unchanged. Active, each row first proves the lease generation and that the open descriptor, the literal `usage.jsonl` and the leased directory are one single-link file and one directory; a row refused inside the call is counted once and then thrown like the plain append, while a held row that fails later is only counted; a short or failed write is counted once (`src/usage/ledger-append-accounting.ts`), never resent, and the next row first writes `NUL LF` (or `LF` after a NUL) through the same descriptor. `freezeLedgerAppends` holds rows in a FIFO (256 rows or 8 MiB; the newest row beyond that fails with `ENOBUFS`) while a cutover swaps the file, and `resumeLedgerAppends` installs only a handle from `openLedgerSuccessor` (O_RDWR | O_APPEND | O_NOFOLLOW, regular single-link file) (one that is not the literal file is closed and the appender freezes again under a new fence, `heldLedgerAppends().fence`, with every row still held) and drains in slices of at most 32 rows or 256 KiB; for a home bound to an archive each held row is first written to a journal file (`src/usage/ledger-append-journal.ts`; checked reads in `src/usage/ledger-append-journal-file.ts`, startup replay in `src/usage/ledger-append-replay.ts`) before the call returns, a journal write that fails counts once and throws without queuing the row, the row limit counts rows until their batch is removed from disk, and direct writes and new cutovers wait until the journal is applied and removed (`structure/usage-archive.md`); releasing the lease fails rows held only in memory with `ESHUTDOWN` and keeps journaled ones for replay (external deletion of a journal file is outside that guarantee: the next arrival is refused and counted, the appender stays frozen, `heldLedgerAppends().journalLost` is raised and shutdown counts the rows lost), and a descriptor that may end in a fragment gets its marker before it is closed. Fences come from one process-wide counter, so a fence from an earlier activation is never accepted; the lease is judged without resolving the home path, and a row resolved under another config home is refused. `tests/usage/usage-ledger-append-worker.test.ts`, `tests/usage/usage-ledger-append.test.ts`, `tests/usage/usage-ledger-journal.test.ts`, `tests/usage/usage-ledger-journal-handoff.test.ts` and `tests/usage/usage-ledger-torn-reads.test.ts` cover it.
An opt-in shadow-call rewrite persists the bounded, redacted original helper model as
`shadowCallRewrittenFrom`, so helper traffic remains identifiable after restart without storing
request content or inferring a helper subtype from timing.
A failed request persists closed `failureStage` and `failureCause` members on the attempt that ended
it and on the logical row, derived once at `addFinalRequestLog` from facts that are themselves
closed; `errorCode` and the context's `upstreamError` are open inputs and are deliberately not read there. The
resend verdict they imply is never stored — `/api/logs` computes `resendPermission` at read time, so
a row written by an older build cannot assert a permission the current tables refuse. An attempt also
carries `deliverySummary`: adapter events, relayed frames, semantic bytes, side effects and terminal
frames, counted where each event is delivered rather than where it is read, so the gap between the
first two is the loss signal. Provider debug formats one ring line per finalized attempt from those
counts and writes no second record. `GET /api/usage?failures=1` groups failed rows by a versioned
fingerprint over closed vocabularies only, rebuilt through the same cooperative scanner and
inheriting its bounds, so deleting a ledger row removes it from the grouping.
`usageLedgerMaxBytes` is unset by default and can be set at startup, in `config.json`, or via `PUT /api/settings`. The first start with an applicable limit binds the home's archive (a limit set while running on an unbound home is saved and reported `enforcement: "deferred"`, `reason: "restart-required"`); on a bound home a new limit applies from the next attempt (a running attempt finishes with the limit it started with) and clearing it (`null`) pauses new trims and expiry without unbinding. The scheduler in `src/server/usage-ledger-scheduler.ts` (owned by [Usage archive reads](usage-archive.md#trim-scheduler)) trims an oversized ledger through the worker, keeping at most 90% of the limit and archiving at most 512 MiB per trim, and removes archive segments within a day after the 31 days following their sealing. `usageLedgerRetention` in `GET`/`PUT /api/settings` carries `enforcement` (`active`, `paused` or `deferred` with a closed `reason`), `phase` (`starting`, `idle`, `trimming`, `resolving`, `fenced`), `publicationEpoch`, `lastTrim` (`sourceBytes = archivedBytes + liveBytes`), `journal`, `expiry`, and `disk` and `archiveDisk`, the free bytes of the filesystems holding the live ledger and the archive (`statfs`, resampled at most every 30 seconds, with `sampledAt`; `availableBytes: null` and an `unknownReason` when the sample fails, never zero), and `appendFailures`, the count, time and error code of appends that threw since start. `appendUsageEntry` in `src/usage/log.ts` records each failure and writes at most one `[usage-ledger]` error line a minute, carrying the code and counts but never the row, before rethrowing to `request-log.ts`, whose catch keeps the request alive. Uninstall preserves `usage.jsonl`, `usage-archive/` and the binding names on every home and reports them as residual paths of a partial result ([Usage archive reads](usage-archive.md)). Segment names are parsed in `src/usage/archive-segments.ts`. Both archive routes also list a bound home's catalog segments (pending until their totals attach, exact after; a trim in progress is a retryable 503), and every read of the archive is described in [Usage archive reads](usage-archive.md). `tests/usage/usage-ledger-scheduler.test.ts`, `tests/usage/usage-ledger-retention.test.ts` and `tests/config/settings-stream-mode.test.ts` cover the scheduled trim, the status and the settings path.
That index (`src/routing/history/`) rebuilds a ledger of at least `REQUEST_HISTORY_WORKER_REBUILD_MIN_BYTES` (1 MiB) on a worker thread (#6990): `rebuild-worker.ts`, driven by `rebuild-job.ts`, ingests the ledger snapshot the refresh recorded into a private `<index>.rebuild-<pid>-<n>` file through the same `ingest.ts` the inline path uses, switches it to WAL and closes it; the serving thread then closes the old index and renames the build over it. Filter indexes in `src/routing/history/schema.ts` (schema version 6 added the `client_address`, `workload`, and `client_host` filter columns; schema version 10 dropped the `route_kind`, `total_tokens`, `user_agent`, and `conversation_key` columns, which no query selects or filters and readers hydrate from `usage.jsonl`, and made every index on a nullable filter column partial, `WHERE <col> IS NOT NULL`, because each filter on one is an equality that never matches a row without the value) use composite `(col, timestamp DESC, request_id DESC)` definitions — with `idx_requests_provider_model_ts` (`(provider, model, timestamp DESC, request_id DESC)`) declared ahead of single-column filter indexes — paired with SQLite row-value keyset cursor seeks `(timestamp, request_id) < (?, ?)` (emitting one upper bound across `filters.to` and `cursor`) in `src/routing/history/indexer.ts` so filtered and `to`-bounded `/api/request-history` pages seek by index. The undeclared-caller filter takes one page plus a lookahead row per matching workload source, then merges those bounded results using the same cursor order. Except for a verified adjacent cut, async readers wait for the build; the routing-time sync entry never does and throws `RequestHistoryIndexBusyError`, which health scoring reads as unknown evidence. Health scoring (`src/routing/health.ts`) counts physical sends only: a request answered locally or refused before any send is no evidence for any target, and a row's terminal status and close reason score its last physical send, so a 200 stream cut mid-flight after a failover counts against the target that dropped it (`tests/server/health-scoring.test.ts`). A close discards the build, rejects waiting readers with `RequestHistoryIndexClosedError`, and removes the build files only after the worker thread exits. For 30 s after a worker build fails (other than on a replaced ledger), readers and routing-time reads both report busy. A reader rebuilds inline only after three consecutive worker failures or when no worker can start, and only a ledger under `INLINE_REBUILD_MAX_BYTES` (64 MiB), ingesting at most the size it checked against that ceiling (later appends arrive as a tail); a larger ledger reports busy during the cooldown and starts a new worker once it has passed, so no serving-thread path does work proportional to the ledger. Every inline reset of an existing index (a missing, truncated or replaced ledger, a schema change, corruption) replaces the index file (close, unlink with its sidecars, create, in WAL with `synchronous = NORMAL` because a power loss costs only a replay from the ledger; an unlink that still fails after five tries reports the index busy, with a fixed message that carries no path or errno text, instead of creating over the old file; that failure is remembered per index path with the device and inode of the entry (`lstat`, taken before the unlink) for 60 s on a monotonic clock: while that same entry is still there, every open of the index reports busy at once, before SQLite or the integrity check touches it, and its `Retry-After` is the remaining window; an entry confirmed absent (`ENOENT`) or replaced by another file forgets the failure, a lookup that fails for another reason keeps it until the window ends, a failure recorded without a readable identity holds only while the path exists, and recording a new failure drops every expired one, and one warning names only the errno code; a failed best-effort removal, the legacy index file in the config directory or the old file ahead of a worker build's rename, is remembered the same way and skipped silently, with no sleep and no further warning, until the window passes) instead of dropping its populated tables, which would free every page on the serving thread; a ledger revision captured as missing ingests nothing, whatever appears afterwards. A manual rebuild still falls back to inline after a worker failure. The index (since schema version 8) holds locators, not row copies: each `requests` row records `byte_offset` and `byte_length` (LF included, measured on the ledger bytes, so CRLF and multi-byte text stay exact) plus `top_mode` (0: the row is no health sample, 1: the row itself is the sample, 2: use its attempts), and `request_attempts` holds one row per physical attempt of a multi-attempt request, projected at ingest by `src/routing/history/health-samples.ts` (a physical send is `locallyAnswered !== true && sendCount !== 0`; `pos` is the array position; the parent's close reason and terminal status go only on the last physical send). Attempt rows are written only when the parent insert won, so a duplicate request id keeps its first occurrence and adds no attempts. Pages, `GET /api/request-history/:id`, route explanations and routing analytics select locators from SQLite first, release that read, then hydrate rows from `usage.jsonl` through `readUsageLedgerRowsAtOffsets` (`src/routing/history/hydrate.ts`), which verifies on the opened descriptor that the file is still the indexed one (path, device, inode and birth time), that every span ends at or before the indexed offset, and that each decoded row carries the selected request id and timestamp. The lookahead row of a page is never hydrated. Nothing else about a row's content is compared, so a same-inode in-place rewrite that keeps a row's id, timestamp, offset and length is not detected; the hub only appends to or replaces the ledger. Any failed verification discards the whole answer, refreshes the index once and retries; a second failure is `RequestHistoryIndexBusyError` (503 with `Retry-After` on the routes), never a partial page or a false 404. Analytics keeps denominators and group keys in SQL columns and hydrates only successful rows (pricing) and non-429 failures (cooldown classification), at most 500 rows per read. If pricing changes during hydration, analytics discards the mixed estimate and tries once more. A detail lookup missing a row after joining a refresh that did not reach the size it observed tries one newer refresh before returning not found. Health scoring reads two bounded index seeks with no JSON and no `LIKE`: the newest 100 direct parents for the candidate in the 14-day window (`idx_requests_provider_model_ts`, or `idx_health_account` when an account is given), joined to the candidate's own attempts for `top_mode = 2` parents, and the newest 100 `request_attempts` rows for the candidate with `top_target = 0` (no account filter; `idx_attempts_other_parent` is a partial index holding only those rows, so the seek never walks the candidate's own-target attempts). This is a deliberate scoring change from schema version 7, whose second query took the newest 100 multi-attempt parents whose serialized JSON merely contained the provider and the model anywhere, so a parent with no matching attempt could use up a place and hide an older real attempt; the limit now counts only rows that can contribute. The fold order is unchanged: timestamp descending, direct before other-parent on ties, attempt position ascending within a parent. After a verified direct cut, `src/routing/history/indexer.ts` may lend its already trusted index to readers while a worker builds its replacement. A page marked `index.rebuilding: true` omits archived rows; hydration subtracts the archived byte length and verifies the surviving span against the successor. New rows may not be visible, so a missing detail is retryable, not a 404. The predecessor index is never modified. The loan lasts only beside a rebuild that is running or just started, and never reaches routing-time health scoring, which reports busy as during any rebuild so archived rows are not counted as evidence, nor routing analytics (`src/routing/analytics.ts`), whose totals could not flag the rows the old index lacks. A second cut, lost trust, failed row verification or a rebuild that cannot run ends the loan, and the previous rebuild path decides what follows. While a trim is between freezing appends and returning from its cutover (`ledgerCutoverInFlight`), a reader that finds the file replaced answers busy, and bare usage `usage_rebuilding`, without discarding anything, because the successor reaches disk before the token that explains it. A cold open or a cut learned through resolution rebuilds without it.

`src/routing/history/integrity.ts` validates an existing persisted index on first use with a read-only worker `PRAGMA quick_check` (#7966); serving refreshes retain schema/source/offset checks without a synchronous integrity scan. Async readers await initial validation; synchronous routing reports busy/unknown meanwhile. A successful fresh inline reconstruction is immediately usable, and a private worker build is integrity-checked before publication. After validation or reconstruction, the next refresh at least 24 hours later starts one background check; verified reads remain available during it, and idle indexes start no timer. A read served from a carried predecessor index (above) starts no periodic check: it reads the monitor's existing verdict only, so no scan starts on a file about to be replaced (`tests/usage/usage-ledger-publication.test.ts`). A check that has not answered within its limit is stopped and reported as an operational failure; the limit is 300 s or the time to read the index file at 8 MiB/s, whichever is longer (`integrityCheckTimeoutMs`), because `quick_check` reads the whole file and a fixed limit would refuse a large index forever; waiting readers are released without waiting for the worker's actual exit, and no new check starts while a timed-out scanner is still draining. Operational check failures leave the index intact and delay retry for 30 s; an unverified index remains unavailable. A corrupt verdict or `SQLITE_CORRUPT`/`SQLITE_NOTADB` invalidates the live handle and enters the existing rebuild path; async history and analytics reads retry once after recovery. Close/rebuild discards stale verdicts and drains all scanners through actual thread exit before index replacement, including timed-out scanners. Neither validation nor recovery rewrites canonical `usage.jsonl`. `tests/usage/request-history-integrity.test.ts` covers scan scheduling, corruption recovery and lifecycle isolation. No refresh indexes an unbounded ledger tail on the serving thread: a routing-time refresh indexes at most `ROUTING_TAIL_INGEST_MAX_BYTES` (8 MiB) and leaves the rest, and an async reader indexes `READER_TAIL_PASS_BYTES` (2 MiB) per pass, pausing between passes for as long as the pass took (10 ms to 500 ms) until it reaches the size of the ledger it saw when its flight began, identified by device and inode (no pass reads past that size, so appends arriving meanwhile wait for the next flight, and a shrunk or replaced ledger resets the pin). A line over the 1 MiB record ceiling is skipped across passes at the same fixed width: the pass that ends inside it commits `indexed_offset` inside the line with the `tail_in_oversized_record` flag, and the next pass skips to its LF. Each batch of rows commits with its watermark and a row count taken from the stored count, and only while the stored offset and flag still match the pair the pass started from (read by its caller in one statement) or last wrote, so a pass whose index another process advanced since writes nothing and reports stale, a reader whose pinned size is at or below the stored offset skips its pass, and a failed or superseded pass leaves no row beyond `indexed_offset` and `indexed_rows` equals the rows present. Locators and the ledger identity they address are selected in one read transaction that ends before any ledger I/O. `tests/usage/request-history-reader-passes.test.ts` covers the passes and the limit.

Ledger revisions in `src/usage/log.ts` capture device/inode identifiers from bigint descriptor stats as exact decimal strings; history metadata, ingestion, cooperative scans and retention compare them without narrowing to Numbers, preserving distinct NTFS identifiers above 2^53. An older index containing a rounded identifier fails the identity check and rebuilds once. `src/usage/summary.ts` turns that file into the `/api/usage` shape — totals, daily zero-filled grid, model and provider breakdowns, and `measured / reported / unreported / unsupported / estimated` counts. Each scope also aggregates end-to-end output throughput (#6309): measured output tokens and wall-clock `durationMs` are summed over attempts reporting both, exposing `throughputTokensPerSec` — a token-sum-over-duration-sum, never a mean of per-request rates. `throughputSamples` counts qualifying attempts (legacy rows without attempts contribute one); nonpositive or nonfinite tokens/timing are excluded. The Usage summary and Models/Providers tables display the rate and sample basis, or unavailable when none qualify.
All three throughput displays use the same finite-number guard as their tooltip; malformed or nonfinite rates are unavailable rather than formatted.
The management route scans the ledger from its beginning in fixed 1 MiB chunks on a
cold rebuild, then retains compact numeric aggregate state and resumes at the last verified LF for
ordinary appends. It does not retain the full input or a normalized object for every request, and
neither the old byte window nor the parsed-entry cap can discard an earlier prefix before range and
surface filtering. `managementUsageMaxReadBytes` remains a recognized compatibility setting for
bounded legacy readers, but it is not an accuracy limit or tuning knob for `GET /api/usage`.
A Codex-surface response includes an `accounts` breakdown keyed by stable non-PII `accountLogLabel`; cards join it to the management account DTO for 30-day tokens, API-equivalent cost and coverage. New main-pool rows use `main`; legacy bare `openai` rows remain ambiguous.
A missing `usage.jsonl` returns a zeroed summary with 200 because a fresh install has no usage. Unmeasured requests remain distinct from measured zero through `measured / reported / unreported / unsupported / estimated` counts and their coverage totals. Cost estimates in `src/usage/cost.ts` price only `reported` or `estimated` usage, so a partly measured row is never given a confident, understated cost; per-row `pricedRequests` / `unpricedRequests` count a request once, unpriced when any attempt is unpriceable, while a usage-less attempt that made no physical send (`sendCount === 0` or `locallyAnswered`) or was refused with an HTTP status >= 400 other than a 499 client cancel before any output (no `streamAborted`, no `firstOutputMs`) is a known zero, and a row with any measured attempt counts priced or unpriced, never unmetered, whatever its aggregate status. A usage-less attempt whose response began, aborted, was cancelled by the client, or has no error status may have been billed and stays unpriced.
Normal dashboard pages use the document as their vertical scroller. In `gui/src/styles.css`, body horizontal overflow is clipped without creating a second scrollport; the mobile open-drawer state also locks document overflow. The shared sidebar stays viewport-height through the end of Codex and Claude account pages. `gui/tests/shared-scroll-browser.ts` checks the built entry and App styles with short/long content, both themes, desktop chrome, collapsed navigation and mobile widths. The Usage tab renders that shape and the main Dashboard shows its 30-day summary. The 200-entry in-memory `requestLog` is not the aggregation source; the JSONL ledger is. Usage table scrollports in `gui/src/styles-usage-workspace.css` contain absolute screen-reader captions so long tables do not extend the outer document beyond the report; `gui/tests/usage-scroll-browser.ts` measures that boundary and last-row reachability at desktop and mobile widths.
Ledger read failures instead return `500 { error: "read_failed" }`. Shared GUI usage admission reads that body before classifying HTTP failure and also rejects the legacy HTTP-200 envelope, so every shared cache retains its last valid report rather than fabricating zero totals.
> Decision record: [ADR-0106](decisions/ADR-0106-usage-read-failure-contract.md)

A row also records the upstream cost of its logical request. `logicalRequestId` names the turn
that a retry leg, a repair refetch and a combo child all belong to, and `spend` aggregates their
physical sends: `sends` totals every attempt on the row, `settled` counts the sends whose attempt
reached a terminal status, and `unresolved` holds the rest — an attempt abandoned in flight, or a
budget charge no attempt row accounted for. Unresolved spend is never folded into settled, because
an unexplained send is the quantity the record exists to expose. `reserved` and `policyVersion`
report the request execution budget's final state, and `moveReasons` names every pool-binding move
that discarded a warmed prompt-cache prefix. `/api/usage` totals these as `sends`,
`settledSends`, `unresolvedSends` and `spendRequests`; per-attempt `sendCount` remains the
accounting source, and `attemptCount` is the smaller number because retry layers re-send inside
one attempt.

Cache detail is qualified by provenance rather than read as a measurement. `cacheProvenance` is
`observed`, `synthesized` or `unknown`: strict-client normalization emits zero-default
token-detail objects on every bridged wire, so a `cached_tokens: 0` recovered from a parsed wire
is a wire-compatibility artifact, and a row with no cache fields measured nothing at all. Only
observed input tokens reach the `cacheHitRate` denominator, reported alongside it as
`cacheObservedInputTokens`, and the summary counts the three provenances separately. A row
written before the field existed is reconstructed from its own shape, so historical rows keep
their previous reading. `/api/logs` marks a non-observed detail with `cache_detail_missing` on
the cost estimate rather than pricing the turn as a measured uncached send.

A pool selection that produced no account reaches no auth context, so its cause is recorded on
the request that failed for it: reasons are held per (thread, model lane) and consumed by that
lane alone, because a thread holds one binding per lane and a thread-keyed reason lets one lane
report a cause that fired on another. The failing row carries `affinity: "cleared"`, its reason
and `errorCode: "codex_no_account"`; no synthetic row is emitted, since `/api/usage` counts one
row as one request. Affinity now reaches disk with the rest of the row — the field-by-field
projection in `addRequestLog` did not name it, so a move survived only until the next restart.

Usage aggregation does not infer confirmed model identity merely from a requested selector.
Model rows with saved unchanged
default-provider route evidence carry `hasUnresolvedRequestedModel`: their tokens stay under
the recorded serving provider, with an unresolved-request annotation. For those slash-containing
selectors, a vendor-only inferred price is unavailable; exact provider and user prices remain
eligible. Missing trace evidence is not reconstructed from today's configuration. Provider-detail
model shares use that provider's token total, not the global total. Unknown reserved `policy/`
selectors are rejected before upstream dispatch; historical rows remain unchanged.
Haiku 5.5 in `src/usage/expected-prices.ts` uses 0.10/0.50/0.01/0.125 USD per MTok (input/output/cache read/5m write), with all four rates multiplied by five above 100,000 raw prompt tokens; exactly 100,000 stays base. Exact provider/id bands include Cursor regular effort spellings and reference-priced preemptive surfaces; Kilo stays untiered. Sonnet 5.5 cache read is 0.10 (0.05x input), except Bedrock retains partner rates and Venice has its 1.25x exact overlay. Expected-price overlays are estimates, not billing reproductions: the Z.AI GLM rows (`zai`, `zhipu-bigmodel`, `zhipu-bigmodel-coding`, `zhipu-bigmodel-responses`) display the published z.ai USD list price on surfaces that actually bill by Coding Plan subscription or CNY-tiered domestic PAYG, and every such row is marked `verified-derived` so the estimate flag reaches the UI. Antigravity Claude Sonnet and Opus 5.5 base/tier overlays in `src/usage/expected-prices.ts` likewise use Anthropic reference prices with `verified-derived`, so even reported tokens retain an estimated-cost flag.

The management API retains the compact accumulator plus bounded query summaries; it never retains
normalized per-request rows after a response. File identity changes, shrinkage, same-size metadata
changes, pricing-overlay changes, and local-time-zone changes force a cold rebuild. Ordinary growth
is treated as an append: the scanner verifies the previous LF and its trailing 64 KiB digest, then
folds only the suffix into a cloned accumulator and publishes it after validation. Concurrent callers
share that work. Cold rebuilds and append scans read fixed-size chunks, yield between chunks after a full
chunk or 1,000 rows, and yield between rows once 8 ms have passed, including within the final chunk, then recheck cancellation. This keeps costly normalization and
aggregation cooperative; one row remains atomic. The first read is proportional to ledger size; later refreshes hash the bounded retained window once and parse only the appended suffix, rather than rescanning the whole ledger. `tests/usage/usage-ledger-scanner.test.ts` covers slow-row scheduling and cancellation.
No request waits for, or races, a whole-ledger read. A cold base rebuild, every full filtered build (index ingest and candidate pages, or the streaming fallback when the index is unusable), the `/api/keys` rollup and the source-picker fold are registered in the one slot `src/usage/cold-rebuild-slot.ts` owns and start on the next timer turn, because the scanner reads its first chunk before it first yields; nothing queues behind the slot, so a request for a different answer while it is busy is told to retry. The request answers at once: `/api/usage` and the hub's client usage with 503 `usage_rebuilding` (`hub_usage_pending`) and `Retry-After: 5` (`USAGE_COLD_READ_RETRY_AFTER_SECONDS`), or with a dated summary (`snapshotAt`). For unfiltered usage, `src/server/management/logs-usage-routes.ts` may return the preceding ledger's cached answer across one verified cut (`src/usage/adjacent-cut-read.ts`), provided that summary fits inside the file that was cut and no destructive change was observed on that file after it was built. It describes the ledger as of `snapshotAt`, so it can include rows archived since and lacks rows written since; a build that failed is reported as that failure (500 `read_failed`) for one retry interval instead of being started again, but only to a request on the ledger publication that was current when the build was admitted; after a cutover the same query starts or awaits a fresh build. A retained filtered answer follows the same rule through the same predicate (`carriedAcrossAdjacentCut`, which also needs the birth time of the file the answer was built from, kept on the answer): across one verified cut it is served dated (`snapshotAt` the time it was built) while a build on the successor replaces it under the same key, unless that key's last build failed, which is reported as that failure. Any other publication change (a second cut, a replacement no cut explains, no retained answer) drops it and answers `usage_rebuilding` until a build publishes, and so does a build that straddled a cut. That build re-reads only candidates when the filter index was carried across the cut (`usage-client-attribution.md`), which every filtered build admitted or refused by a busy slot starts outside the slot. A finished base build publishes every range's summary and holds the requested one for 15 seconds past memory-budget eviction (`holdUsageSummaryForRetry`). A filtered build is admitted only with one of four delivery slots (at most 32 MiB each) reserved, after expired slots are pruned; a reservation the admitting call created is released again when the scan slot is busy or the start fails, so only a started or running build holds an open reservation; its result is published into the slot, protected from trimming and counted as pinned, and the slot is freed when a request receives it or 15 seconds after publication; with all four holding undelivered answers a new filter is busy and starts no scan, and an answer too large for its slot is reported as a failed read. Every cached answer (base summaries, key rollup, filtered results, picker facets) records the ledger revision last observed with it (`src/usage/revision-observation.ts`), used only to detect a destructive change: except for that one dated answer, a replaced file, a shrink below the last observed size, or a same-length change drops it before any ordinary or dated hit, and retires every base summary of that revision, held copies included. A trim or its resolution also installs a cutover token per home (`src/usage/ledger-publication.ts`, absent until one is installed, so an untrimmed home reads as before). Every cache above, the aggregates and their flights, retained text snapshots, the failure projection, routing health evidence, the Logs ring's imported rows and the archive answers take the token once before their asynchronous work and compare it by identity before they reuse, publish or return, taking the reader's existing pending, retry or `usage_rebuilding` outcome on a difference; a request after the cutover never joins a flight begun before it. Every observation is also recorded against the largest revision the process has seen for the file; a revision below that mark, or equal in size but different, advances the file's destructive epoch. An answer or accumulator from an older epoch is dropped wherever it is next read, so the base accumulator is rebuilt (pending until the full build publishes, never extended by the append path) even when the cache holding it never saw the larger revision, and a build that started under an older epoch never publishes. Exactness is the revision the answer was built from: a streaming result is `unchanged` only while the file is still that revision, and after growth stays dated (`snapshotAt` the build time) until a new build publishes. A warm indexed filter extends the index by appended rows only when the index metadata says it can (`usageFilterIndexExtendable`), and reads in `extendOnly` mode, which throws rather than run a full ingest; anything else is admitted as a build. `/api/keys` serves a completed rollup with `usageAsOf` (and `usageDated` when it is from an earlier revision or past its freshness), and otherwise the keys without `usage`, with `usageIncluded: false` and `usagePending: true` while a build runs or `usageUnavailable: true` after a failed one: only a completed rollup establishes that a key was unused. The GUI reads `usage_rebuilding` as `UsageRebuildingError`, keeps its last valid snapshot or shows the loading state, and asks once more after Retry-After; the API keys page does the same for `usagePending` only, and both show the as-of time beside dated figures; the Remote Link relay and its CLI reader forward `Retry-After`; CLI reads wait through it for up to 12 rounds (`runtimeRequest`), and `ocx usage compare` retries its frozen windows (a dated 200, one with `snapshotAt`, counts as pending) within one invocation under one 120-second deadline that spans both windows: runtime discovery gets the deadline (`deadlineAt`), every attempt is a whole read with a fresh single-use grant whose timeout is capped by the time left, the deadline's abort signal ends the request, its body and the retry wait (`runtimeRequest`'s wait is abortable the same way), and a read that finishes after the deadline is not accepted. `tests/server/api-usage.test.ts`, `tests/server/api-key-attribution.test.ts` and `tests/usage/usage-aggregate-cache.test.ts` cover no-wait answers, eviction before the retry, in-place rewrites and shrinks. The Dashboard polls its 30-day usage independently once per minute, separate from five-second state polls.
An unchanged retained snapshot reuses its verified region digest only for identical bounds; appends or trimming hash the returned region, preserving same-inode rewrite detection.
> Decision record: [ADR-0102](decisions/ADR-0102-incremental-stream-accounting.md)

An oversized row is skipped inside the scanner bound without shortening identities. Accumulators keep normal rows plus `usageIncomplete` / `usageIncompleteReason: "oversized_rows"` on caches and rollups; append ORs the flag and a rebuild recalculates it. Invalid-row counts are not sticky, and absence of the flag is not completeness. GUI caches warn on Usage, Dashboard, provider and key views; CLI warns in human output only; most-used order save refuses an incomplete snapshot. Quota surfaces stay separate. Legacy truncation fields keep their meaning; read/mutation failures still fail closed. After a published ledger cut (`trimmedPrefixBytes` > 0), one projection in `logs-usage-routes.ts` adds `retainedHistory: { archiveRetentionDays }` (`USAGE_ARCHIVE_RETENTION_DAYS`) to every fresh, cached, dated and filtered `/api/usage` answer and the usage notice names it; before a cut the field is absent (`tests/usage/usage-retained-history-field.test.ts`).

`usage.jsonl` is an append-only runtime ledger. A manual in-place edit earlier than the trailing
64 KiB checkpoint followed by file growth is intentionally outside the incremental detector's
contract: validating arbitrary historical rewrites on every refresh would require rereading the
whole prefix. Replace or truncate the file, or restart the proxy, after manually changing historical
rows so the next request performs a cold rebuild. The candidate index shares that contract and is stricter about it: any same-size metadata movement rebuilds it.

The wire fields `historyTruncated`, `truncatedPrefixBytes`, `entriesTruncated`, and `entriesDropped`
remain in the response for compatibility with older GUI and CLI clients. A successful whole-ledger
scan reports `false`, `0`, `false`, and `0`; clients must not interpret those fields as evidence that
`managementUsageMaxReadBytes` was raised or that a bounded tail was selected.

> Decision record: [ADR-0079](decisions/ADR-0079-usage-accounting.md)

## Opt-in aggregate request metrics

`metricsExport.enabled` is default-off and fixed for one process lifetime. When enabled,
`src/server/index/serve-options.ts` creates one `src/server/request-metrics.ts` owner before the
shared fetch closure, so every listener spread records into the same bounded cells. Request logging
calls the injected recorder once from `addFinalRequestLog`; the management route receives only a
snapshot capability. There is no module-global active registry, timer, outbound connection, scrape-time
log scan, or persistence. Restart creates a fresh owner, resets every counter/histogram, and changes
`opencodex_metrics_process_start_time_seconds`.
The opt-in owner also renders bounded runtime telemetry (memory segments, active turns/session lanes, inbound body admission, separate [upload and parse queues](transports/byte-accounting.md) with waiting wire bytes and codec occupancy, event-loop delay/stalls, response continuation hot/spilled state and spill events, storage write latency/failures, usage ledger pressure, upstream failures, and 15-second-memoized passive pool account states) via `src/server/runtime-metrics-collector.ts` and `src/lib/runtime-telemetry-store.ts` with no scrape-time upstream calls.

The label vocabularies are closed: protocol is `responses`, `chat`, `messages`, `agy`, `agy_rpc`, `vibe`, `devin`, `ollama`, `images`, `audio`, `live`, or `unknown`; result
is `completed`, `failed`, `incomplete`, or `aborted`; recovery is one of the coarse classes listed in
`REQUEST_METRICS_RECOVERY_CLASSES`, and cause is one of the shared failure causes in
`REQUEST_METRICS_FAILURE_CAUSES`, which aliases the dictionary rather than copying it. Each is the
roster the exporter itself iterates. That roster determines the number of labels.
Each logical request increments once, physical sends sum the finalized attempt counts, and each distinct
recovery kind already retained on an attempt contributes once to its coarse class. The Antigravity validation-refusal sibling resend records `oauth-account-403`, which Logs labels from the shared recovery roster. A Codex HTTP 402 account move records `oauth-account-402`, maps to `quota-exhausted` and the `quota` metric class, and has a localized Logs label; HTTP 429 remains a rate-limit recovery.
`opencodex_request_failures_total` counts the cause the recorder derived and never re-derives one,
and it labels a counter only: no histogram carries a cause. HTTP 200 never
overrides a failed terminal event. Duration observes every valid finalized duration; TTFT observes
only finite nonnegative first-output values, while `opencodex_ttft_missing_total` is the complementary
denominator. The only account-specific metric label is the bounded Kiro opaque digest; no raw request, credential, account, provider, model, conversation, error, prompt, tool, body, header, or URL value enters a label or sample.

For streaming Messages translated from Responses, the live `/api/logs` row can include `translatedMessagesTiming`. `attemptStartMs` reuses the start of the routed attempt. `physicalSendMs` marks dispatch to the HTTP executor or a successful WebSocket create-frame write; `upstreamHeadersMs` marks the HTTP executor returning headers and is absent on WebSocket turns. `firstUpstreamEventMs` marks the first parsed upstream Responses event on the observed response, excluding keepalives. `firstUpstreamContentMs` records the first nonempty text delta, function-call start or web-search completion the physical stream inspector sees. It excludes reasoning. A guard may reject that event or stop inspecting before it, and HTTP inspection can run separately from client delivery. Do not treat its difference from enqueue time as an exact translation cost. Transport timings are projected only for a single recorded OpenAI Responses attempt and send. `firstVisibleOutputMs` marks proxy enqueue of the first nonempty answer-text delta or tool-use start; it excludes reasoning and protocol-only frames. It may arrive after upstream finalization, so read the full live log snapshot after consuming the response. These are request-relative proxy observations, not provider generation, socket delivery, or client receipt times. Unobserved phases are omitted; the existing `firstOutputMs`, aggregate TTFT, and durable usage rows are unchanged.

For diagnosing upstream-shape / usage-extraction issues run `ocx debug usage on` (or set
`OPENCODEX_USAGE_DEBUG=1` before start). The proxy then writes a rolling debug record per finalized
request to `~/.opencodex/usage-debug.jsonl` (mode `0o600`, auto-trimmed to the most-recent 100 lines
once it exceeds 200) with the upstream content-type, body kind (`sse / json / other / none`), a 2KB
body sample, and the extracted usage. Off by default; the hot path is guarded so production stays
untouched.

For content-free cache-read diagnostics, `OPENCODEX_CACHE_DEBUG=1` enables `src/usage/cache-diagnostic.ts`; otherwise hooks return before body/header inspection, hashing or file access. Its live `enabled()` hook remains registered. Every observed on/off transition (the gate is evaluated on each diagnostic call, so an idle process keeps its history until the next call) starts a new retention epoch: continuation history and pending drafts are cleared, and a draft from an earlier epoch is neither compared nor written (`tests/usage/cache-diagnostic.test.ts`).
It writes one finalized request to `~/.opencodex/cache-debug.jsonl` (mode `0o600`, 200-to-100 rolling lines), preserving raw cache-counter evidence.
Process-local HMAC tags cover prompt keys, explicit account labels and ordered instructions/tools/messages; no prompt, tool name or raw identifier is retained, and keys never persist.
Session-header tags cover `session_id`, `session-id`, `thread-id` and `x-session-id`, sharing a value domain but not merging header identities; an unobserved side is omitted. `accountAffinity` uses read-only `codexConversationIdentity` and states `derived-key-not-binding`; neither a key nor a route label proves a binding.
`prefix.comparison` compares observed sides; `continuation` compares their previous finalization under the complete nonempty inbound session-header set, authenticated admission principal, protocol, model and config directory. `src/server/responses/request-prepare.ts` carries the admission identity through the request-log hook; only its private diagnostic HMAC is retained, never serialized or reconstructed from bridge headers.
Provider changes preserve correlation; prompt-key and explicit account-label changes are separate. Synthesized outbound headers and prompt keys never replace missing inbound identity.
Comparisons distinguish first/equal/message-tail append/different/truncated/uncomparable; instructions and tools grow before messages, while system/developer input rows retain wire order.
Missing or unsupported observations are uncomparable. Missing admission identity, including unauthenticated loopback, disables cross-request history while preserving per-request comparisons. Sections retain 128 tags and never claim equality across hidden tails; history evicts beyond 512 entries.
These are parsed hook projections in completion order, not exact network bytes or proof of cache reuse; `tests/usage/cache-diagnostic.test.ts`, `tests/usage/cache-diagnostic-hook-compat.test.ts` and `tests/usage/cache-diagnostic-caller-isolation.test.ts` pin the contract.

## Z.ai quota destination ownership

`src/providers/quota/vendor-probes-key.ts` uses one exact normalized-base mapping for both Z.ai quota
eligibility and monitor selection. International root, coding Chat, Anthropic and
Responses bases use `api.z.ai` with Bearer authentication. Existing BigModel CN root,
coding Chat and Responses bases use `open.bigmodel.cn` with the raw key. Unsupported
bases produce no probe; redirect refusal and quota parsing/cache semantics are unchanged.

> Decision record: [ADR-0096](decisions/ADR-0096-z-ai-quota-destination-ownership.md)

## Provider debug logging

Provider transport diagnostics (dropped SSE frames, adapter dial/stream events, etc.) are opt-in:
`ocx debug provider on` / `ocx debug provider off` on the running proxy, the Debug-page toggle, or `OCX_DEBUG=1` on
the next start (legacy `OCX_DEBUG_FRAMES` still enables the same path). Lines
use the `[ocx:<adapter>:<event>]` prefix, go to the proxy terminal, and are buffered for
`ocx debug provider logs` / `ocx debug provider logs -f`. Usage JSONL tails with
`ocx debug usage logs [-f]`. Separate from provider buffered logs above.

The shared Responses path follows the [bounded multipart recovery contract](subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.

## Remote credentials and bounded sessions

Data keys authorize only the data matrix and authenticated catalog. Admin credentials authorize ordinary management and key rotation but cannot mint, exchange, or refresh a `gui-session`. Pairing grants are digest-only, origin-bound, one-use, capped at 128 live grants, burned after five grant failures, and source-limited after ten failures in ten minutes with at most 1,024 source buckets. `POST /api/session/logout` invalidates only the current origin/CSRF-authorized browser session; for a remembered device, a successful logout additionally forgets that device record and every session derived from it.

### Model picker ordering settings

`GET /api/subagent-models` retains `chosen`, `available`, and `catalogState`, and adds routed-only
`pickerAvailable`, saved `pickerOrder`, and nullable `pickerOrderMode`. `available` still includes
saved disabled/missing roster choices; it is not the eligible-picker set. Bare aliases are excluded
from the routed preset surface because a bare id activates complete Codex-picker ordering.

PUT accepts `models` and/or `pickerOrder`; `pickerOrderMode` requires `pickerOrder` and accepts
`alphabetical`, `provider`, `most-used`, or null. Roster arrays keep their existing exact string
values and five-slot cap. Picker arrays reject blank, duplicate or ineligible ids. Null/empty
order clears order and mode; a nonempty order without a mode clears only the mode. Validation
finishes before a synchronous live mutation/save. An unsupported future deletion-provenance format
returns 409 for picker writes instead of losing clear intent. Deletion intent is staged separately and
materialized as existing config rebase provenance, so failed persistence restores the touched
fields without contaminating the live object's pending-deletion state. Absent fields are not
copied back from a snapshot taken before discovery, preserving concurrent roster changes.

Only roster writes sync Claude agent definitions/auto-apply Desktop profiles. Picker writes
converge the Codex catalog once and return its disposition. The Models UI owns a separate bounded
picker data resource so failure cannot erase the ordinary model inventory; Apply publishes through
the resource's generation fence, and Most used reads usage only on explicit Apply. Stored mode
survives availability drift, while complete/native custom orders await explicit replacement.

The shared atomic replacement publisher also identifies explicit Remote Workspace file writes as `remote-workspace`. Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](remote-workspace.md) owns that integration and records its isolated owner and support limits.

Listener startup diagnostics follow [the runtime lifecycle contract](runtime.md#lifecycle); malformed optional listener blocks follow [config loading](config.md#config-surface).

Chat helper admission in `src/server/responses/core.ts` follows the [deferred stored-main contract](providers/openai-tiers.md): only a needed Direct OpenAI helper claims stored main, after terminal vision, routed vision and search exclusions.

## Combo editor routing quota

`gui/src/pages/Combos.tsx` supplies all non-Combo management catalog rows to internal model selectors, including hidden models. Catalog visibility does not restrict Combo member or JEV decision-model selection and selecting a hidden model does not change its external visibility. Disabled-provider, decision-service and recursion exclusions remain unchanged; the v2 workspace cache avoids reusing v1 visibility-filtered candidates.

`src/server/management/provider-routes.ts` projects `routingQuota` after each quota read using the current provider
configuration and [scoped inference evidence](runtime.md#scoped-provider-quota-for-combo-selection). The DTO carries only state,
observation time and an exclusive `validUntil`; cached display reports and private credential bindings are unchanged. Known states
expire within 30 minutes; exhaustion may expire earlier when the runtime predicate clears at a reset boundary, accounting for other windows and persistent USD blockers.

`gui/src/combo-workspace-data.ts` accepts only this projection for quota-based Save/Create blocking.
Missing, invalid or expired evidence is unknown. `gui/src/pages/Combos.tsx` wakes at the rendered
expiry, including a deadline crossed before effects run, rechecks activation and visibility, and
refreshes quota with Combo data while preserving drafts. Each successful quota snapshot also
advances the observation clock, so a retained older row cannot defer evaluation of a fresh row.

Optional Codex transport-hint suppression is scoped to canonical Responses client output;
its defaults and exclusions are owned by [Responses transport](transports/responses.md).

The custom Responses provider add/settings form exposes `preserveResponsesReasoningContent` as a default-off checkbox with a plaintext forwarding/token-use note. It saves only explicit choices, resets/discards drafts with the saved row, and hides the control for curated presets, OAuth/forward and OpenAI-operated destinations. `gui/src/responses-reasoning-replay.ts` owns the UI eligibility check; the Responses serializer continues to own wire policy. The provider editor field policy exposes `showThinkingSummary` as a boolean provider option; it controls Responses summary defaults without a dashboard rendering change. See [Google provider](providers/google.md). It also exposes `hideRawReasoning` as a boolean option, which suppresses only the raw reasoning channel and leaves provider-authored summaries visible; a dashboard save keeps an omitted value for the same provider name even after a destination move, while `PATCH` accepts a boolean or `null` to clear it. The display contract is owned by [Chat compatibility](providers/chat-compat.md#reasoning-display-parity-hidethinkingsummary).

The same editor policy accepts the per-model `inlineThinkTagModels` string list. Its opt-in
format contract is owned by [Chat compatibility](providers/chat-compat.md#inline-think-tag-recovery).

Paginated and migration-capable history follows the [authoritative writer contract](codex-home.md#paginated-history-writer-boundary); this document adds no independent writer guarantee.

Codex pool settings and their consumers follow the [reset-first ordering contract](providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback, preserved affinity, strategy-specific threshold summaries, and shared short-observation freshness for switch warnings. Codex account DTOs and cards expose the routing-plan exclusion separately from credential health; the [plan exclusion contract](providers/openai-accounts.md#automatic-pool-plan-exclusions) also governs CLI projection. Private pool credential metadata follows the [quota-history publication identity contract](providers/openai-accounts.md#quota-history-publication-identity); credential-only and account DTO projections omit it.

Claude replay carries [Go conversation affinity](data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch) privately to final dispatch; preliminary route selection does not inject Go-only headers.

The connected browser shell reuses `SESSION_UNAVAILABLE_EVENT` and its shared-session readiness state. Terminal 401 recovery failure exposes pairing without a restart instruction; a newer session or aborted request cannot publish an unavailable notice. Successful pairing changes dashboard resource revalidation dependencies, so retained failed stores are explicitly refreshed. Dashboard reads distinguish authentication, permission denial, request failure, invalid payload and transport failure; protected data is hidden for authentication/denial, while other failed refreshes label retained data as stale.

Cline journal Undo eligibility reads both native configuration files through the paired integration IO adapter; [the integration contract](clients/integrations.md#cline-paired-files) defines recovery.

The existing dashboard file-client maps include Cline CLI and reuse its committed color mark. The export panel labels its download as a settings/catalog bundle; all locales explain that Undo restores both original files.

Native Chat applies qualifying effort ceilings independently of model pins; pin selection precedes the cap and only pins or cap rewrites enter wire mapping. The [catalog effort contract](catalog.md#ultra-reasoning-level) records the V1/compaction exemptions and caller-preservation boundary.
Pool quota producers and account commands follow the [bounded raw-observation contract](providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates. The account history response can include a [low-confidence effective capacity estimate](providers/openai-accounts.md#observed-effective-token-capacity); usage normalization retains local-answer provenance so local responses cannot supply samples. Account quota surfaces use [safe probe diagnostics](transports/inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority.

Combo child requests normalize effort and thinking controls against the selected target while retaining reasoning summaries; strict unknown targets preserve caller controls. The [Responses transport owner](transports/responses.md) documents this boundary, and native Chat also honors explicit per-axis capability declarations; in the default `decide` mode an initial JEV null choice separately strips caller effort.

Live sideband admission and its bounded upstream handshake follow the [runtime contract](runtime.md#live-sideband-handshake); the ordinary Responses WebSocket exchange remains separate.
Dashboard overview polling observes authorization failures independently of stalled or rejected peer requests, cancels remaining child requests after a decisive result, and exposes resource-level deadline failures without rewriting them as authentication failures. The overview polls `GET /api/diagnostics/prompt-cache` every 30 seconds for losses of at least 100,000 tokens in the last 15 minutes, drawn from a 200-entry in-memory ring cleared on hub restart; `tests/server/prompt-cache-breaks.test.ts` and `tests/server/link-management-relay.test.ts` cover its source and endpoint.

The [explicit model-capability contract](config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Exact [model input declarations](config.md#explicit-per-model-capability-declarations) now feed text-only eligibility and catalog hints; existing image-description/omission handling consumes them before the main upstream send. The Combos page sends non-image members as the request-only `visionSidecarTargets` field on `PUT /api/combos` whenever the Image switch is enabled, so text-only enrollment needs no manual provider edit. The GUI classifies members from the authoritative `visionSidecarConsumer` flag served on `/api/models` rows, so a member covered only by legacy `noVisionModels` keeps its sidecar classification after reload. Members whose modalities are unknown or have no text input keep the switch unavailable and are named in the hint; a member later removed from the combo keeps its provider declaration until cleared in the provider editor.

The raw provider editor round-trips `autoReviewModel` and `autoReviewModelOverrides` through editor-owned DTO fields. POST/PATCH/PUT share validation; PUT copies schema-normalized values into the persisted and live candidate before adoption. Canonical `openai` rejects these fields, including clear forms. Field-masked writes (PATCH, editor PUT, reload) pin every registry-seed key and ignore operator overlays the seed never defines, most commonly `selectedModels`; POST keeps the exact-key comparison. Canonical `openai` still rejects `allowPrivateNetwork`, which must not short-circuit destination DNS checks on the ChatGPT forward row. Existing authentication, origin checks and stale-baseline protection still govern the writes. See [reviewer projection](catalog.md#provider-scoped-approval-reviewer). Stored Direct substitution follows the [credential identity contract](providers/openai-accounts.md#sidecars-management-and-ui): both synchronous and asynchronous materializers discard the caller account header before applying the stored credential; ordinary native Direct passthrough is unchanged.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](transports/byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](transports/streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

`compactionRouting` is a persisted configuration setting. Its model and optional effort follow the
[Responses trigger contract](transports/responses-failover.md#compaction-routing-overrides). Dashboard Overview
provides labeled model, trigger, source-scope and effort selectors and warns which provider (or combo targets,
via `GET /api/combos`) receives the full conversation. The source-scope picker edits `sourceModels` as exact
model or `provider/*` selectors, keeps saved selectors missing from the catalog visible, and refuses an empty
selection because the schema would drop the override. The model checklist is searchable and renders at most 300 matches without dropping hidden selections. `GET /api/settings` returns the override or null;
`PUT /api/settings` accepts a validated object or null to clear it; a failed save restores live settings and deletion provenance while the dashboard keeps the draft for retry.

`src/server/gui-static.ts` serves the dashboard from `gui/dist`, with `OPENCODEX_GUI_DIST` taking
priority. A standalone binary resolves the copied directory beside `ocx`, then the desktop bundle's resource directory
(`../Resources` on macOS, `../lib/OpenCodex` on Linux), so a runtime the desktop shell did not start still serves it.
Runtime package metadata comes from the bundled `src/lib/package-version.ts` manifest import so compiled binaries do not read a source-tree `package.json`.

## Quota-reset notifications

`src/quota/` implements the opt-in `quotaResetNotify` section. With the section absent, or enabled
without a sink, no reset is detected or delivered and no new baseline is created. Cleanup can still
write when an existing baseline is forgotten: `src/quota/reset-observer.ts` runs
`forgetQuotaBaseline` without a sink. Startup still arms one unref'd poller interval
(`src/server/background-lifecycle.ts`) whose tick is a no-op until the section is enabled, so
enabling it takes effect without a restart.

- `src/quota/window-mapping.ts` maps provider and Codex quota snapshots to one neutral window list, and
  `src/quota/reset-detector.ts` emits at most one reset per window, scheduled or surprise; Mistral's `retainUnknownWindows` keeps a baseline through an unknown window only while a deadline identifies it. The selection of those Mistral windows lives in `src/providers/quota-mistral-budget.ts`, not under `src/quota/`, because `src/providers/quota.ts` imports it statically on the core path.
- `src/quota/reset-observer.ts` is the only place a snapshot becomes a delivered notification, and it
  never throws into the quota write that triggered it. `src/codex/quota.ts` and `src/providers/quota.ts`
  reach it only through a lazy import, because both are statically reachable from `src/server/responses/core.ts`.
  A probe-bound report may carry a private credential digest (`keyReportCredentialIds` in
  `src/providers/quota/report-cache.ts`); only opted-in producers (today Mistral) bind it, reset identity
  uses it instead of `apiKeyPoolEntryId`, and cached rows re-validate against the current credential and
  destination; passive reads use literal or environment keys without publishing evidence and withhold keychain-backed rows. Others keep identity byte for byte.
- `src/quota/reset-seen-store.ts` keeps a durable already-notified ledger; the observer claims a reset there
  before dispatch, so each reset is attempted at most once across restarts and racing observers, and a failed
  delivery is not retried. `src/quota/reset-sinks.ts` delivers to a webhook or local command, each best-effort and isolated.
- `src/quota/reset-poller.ts` is an opt-in idle refresh (default 15 min, floor 10). Without it,
  quota reports are fetched only when the dashboard or CLI asks, and an overnight reset goes
  unobserved. `src/quota/reset-activation.ts` installs the sink independently of the poller, so
  `pollSeconds: 0` observes live traffic only.

## Usage history and model identity

`src/server/request-log-terminal-status.ts` owns the diagnostics shared by request contexts and final rows in `src/server/request-log.ts`. It provisionally maps bare upstream `error` events with recognized rate-limit classes to 429 and explicit overload to 503. It uses the [bare-error context rule](transports/responses-wire-shapes.md#passthrough-sse-stream-shapes-314) for context limits. An unknown code takes the 5xx its Codex WebSocket wrapper states (top-level integer `status` or `status_code`, not both, read by `codexWsWrapperStatus` in `src/server/responses/codex-ws-wire.ts`, as the native client does), otherwise it remains 502; a wrapper 4xx is not adopted because it would move quota or credential routing, and policy refusals retain precedence (#6740). Genuine completed, failed, or incomplete terminals supersede provisional status before account-health recording. The request context keeps the first `upstreamErrorType` (closed provider-class vocabulary), `upstreamErrorCode` (nested envelopes, or a known bare class) and `upstreamRequestId` within the 128-character token allowlist for classification, the service warning and durable row diagnostics (rows keep all three only while they pass the credential check, see [proxy-owned error detail](data-planes/error-detail.md)), and drops any value that repeats a credential: `src/server/configured-credentials.ts` reads every configured provider key, pool key, header value and OAuth-store token when checking (observe-only and quiet; rebuilt when the bytes of `config.json` or `auth.json` change (every check reads both stores and compares a content digest, never inode/size/mtime, so a same-length rewrite inside one timestamp tick or a timestamp-preserving writer is still seen), when a keychain secret is replaced in this process, or when a referenced env value changes; an incomplete set is retried after 30 s; `upstreamDiagnosticLogFields` takes one snapshot per projected row, only once a field is populated), and `src/lib/outbound-credential-registry.ts` records final HTTP (`sendWithConnectionPolicy`) and Codex WebSocket headers in a strict tier (credential-named, any length) and a best-effort tier (8+ characters, never disabling), split into components. The check runs at capture, in warnings and at projection; an incomplete configured source (until it recovers) or an evicted strict value (until restart) makes all three fields fail closed; the event discriminator is not an error class. It preserves upstream `servedModel` independently of route-derived
`resolvedModel`; `src/usage/log.ts` persists it with `wireModel`. The Logs model column and detail view
compare `servedModel` with `wireModel ?? model`. `recordObservedServedModel` in `src/usage/log.ts` refuses
the client's own selector echoed in `response.model` (Anthropic routes keep `anthropic/<model>` there), and
`modelIdentityLogFields` drops the same echo from older rows on read, so neither draws a false reroute.
An absent upstream model stays absent; the tooltip
retains all available model identities. Historical Codex `openai`, `chatgpt` and `openai-multi` main
labels collapse for reporting; configured provider names ending in `-main` remain separate. Native Messages request and attempt `requestedEffort` labels follow the [native Messages logging contract](data-planes/protocol-paths.md#managed-native-messages). Row error fields follow [Proxy-Owned Error Detail](data-planes/error-detail.md): closed codes, a classified condition, a numeric quota reset and proxy-authored failure detail; upstream error text never reaches a row. JSONL append and historical readback preserve `apiKeyId`, `admissionKind`, `inboundProtocol`, local-answer provenance, and sanitized upstream diagnostics; older rows may omit these fields. Request attribution (`client`, `harnessSessionId`, `harnessAgentId`, `userAgent`, `peerAddress`, `forwardedFor`, `clientAddress`, `workload`, `workloadSource`, `conversationKey`, `clientHost`; the harness fields follow the [client attribution contract](usage-client-attribution.md)) is computed once per admitted request by `computeRequestAttribution` in `src/server/request-attribution.ts`, carried on the admission object, and spread into every log context by `admissionFields`; `requestAttributionLogFields` re-bounds it on each row write and readback, so rows written before it existed read back without it. X-Forwarded-For (else X-Real-IP) sets `clientAddress`, and `forwardedFor` is recorded, only when the socket peer is one of `dashboardTrustedProxy.proxyAddresses` (`markDashboardProxyPeer` in `src/server/auth-cors.ts` records that at ingress), and then only its rightmost entry; any other peer, loopback and LAN included, is recorded as the caller. A declared `X-User-ID` or `X-LGW-Cache-Key` counts only in a launcher's form, `<launcher>:<session or operation>` with a lowercase launcher name of at most 32 characters (`isDeclaredGatewayIdentity`), and never when it ends in the hub's own `:via-opencodex` or `:hub-internal`. These values are observational: no admission, routing, account-selection, or cache-key decision reads them. `/api/request-history` and `/api/usage` accept `workload`, `clientHost`, `clientAddress`, `harness`, `harnessSession`, and `undeclared=true` (a `workloadSource` of `harness` or `hub`; `rowWorkloadSource` classifies rows written before that field by the old `:via-opencodex` suffix rule, and history ingest stores the result in `workload_source`, so the filter seeks `idx_requests_workload_source` instead of a `LIKE` walk) through `parseAttributionFilter` (repeated `clientAddress` params on `/api/usage` return 400); `/api/usage` applies them as a filtered projection that never reaches the summary cache, echoes `filter.clientAddress`, and every summary carries `attribution.{byHarness,byWorkloadSource,byWorkload,byClientHost,byClientAddress}` (using `usageDisplayTotalTokens`), the top 50 keys by requests from `src/usage/attribution-breakdown.ts` with `byClientAddress` enriched with measured/token/cost/`shareRatio` metrics, top 49 IPs plus `(other)` overflow, and `unattributedClientAddressRequests` when rows lack a client IP; `byHarness` keys on the recorded `client`. The candidate index indexes `clientAddress` via `client_address` (`idx_usage_rows_client_address` in `usage-filter-index-v10.sqlite`, a partial index holding only rows with a client address); other attribution filters still read every candidate row and let the accumulator filter. The GUI `#usage-section-client-ips` panel supports one-click client IP filtering with fail-closed `filter.clientAddress` validation. A Reserve send records `gpt-reserve` only as its `wireModel`; `attributedUsageModel` in `src/usage/model-identity.ts` reports it under that model in the summary's model rows and model filter instead of merging it into the client-facing model. Bulk reads, ledger scans, startup hydration, and history pages use `upstreamDiagnosticLogProjection` to acquire credential sources once per batch instead of once per row. Each read or publication creates a fresh projection, preserving content-based credential checks without repeated file reads inside its row loop.

The Logs request detail headline prefers a recognized request-level cause over the HTTP status label and omits the status description; unknown persisted causes are dropped and use the status fallback without raw attribution. Physical sends are unavailable for absent or invalid spend; retries appear only for one attempt with fully settled, consistent accounting and no flagged loss during attempt normalization, as sends after the first, floored at zero. Direct request-log ingress validates attempts with the persistence normalization rule, marks any loss, and retains the original live roster and its metadata. The ledger writer removes malformed attempts and persists the loss flag, so hydrated rosters can differ from live ones; both suppress retries when loss is marked. A loss detected while normalizing a legacy row is a non-enumerable in-memory flag, retained through re-normalization without changing JSON serialization; an explicitly persisted true flag stays enumerable. The persisted-to-request-log conversion and direct DTO projection preserve the flag. Other attempts and recovery reasons remain visible. Rows also carry the observed protocol path (`protocolTrace`), persisted in `usage.jsonl` and
re-validated on read; the Logs list shows it as a text badge, the detail dialog as a section, and
`src/server/request-log-filter.ts` owns the `/api/logs` query filters including `protocolMode`; its single-pass query applies provider, conversation, model, account, protocol mode and status before `tail`, then reports the pre-pagination count alongside the offset/limit page. `src/server/request-log-filter.ts` accepts the full provider/model label shown by `ocx logs` and bare model IDs, including IDs containing slashes. Qualified failover matches bind provider/model from the same attempt; matching occurs before the row cap and pagination.
[Protocol Paths](data-planes/protocol-paths.md) owns its derivation.

Conversation searches in the dashboard, `/api/logs` and `ocx logs filter --conversation` accept `codex://threads/<id>` links up to 512 characters, including query/fragment metadata, trailing slashes and surrounding whitespace. The server matcher in `src/server/request-log-conversation.ts` and its browser mirror in `gui/src/log-conversation-id.ts` try both the extracted single-segment id and the original trimmed query, preserving raw-id and whole-literal-URI digest matching. The prefix is case-insensitive; the id retains its case. Malformed or longer links remain plain queries subject to the existing 4096-character digest-input bound. A pasted Claude Code `metadata.user_id` adds one more candidate, the JSON object without its per-turn `tk` (`claudeSessionUserId`), because the Messages inbound stores the session under that form; any turn's `user_id` therefore finds the whole session, and the raw candidate still matches rows logged before `tk` was stripped. A query over 4096 characters is not parsed, and `conversationIdFromClaudeMetadata` skips a `user_id` over that bound before parsing, while the inbound cache key still drops `tk` at any length. Persistence is unchanged.
Rows may also carry `genStartMs` and `lastOutputMs`, an observed request-relative pair recorded by `src/server/request-log-generation-window.ts` from the Responses and Anthropic SSE taps: the first output item or content block (reasoning included) to the last output delta. They are proxy observation times, not provider-internal token timing, and `src/usage/log.ts` keeps them only as a pair of nonnegative finite values with `lastOutputMs >= genStartMs`. `decodeTokPerSecondResult` in `src/server/management/shared.ts` prefers that window when the pair is valid and otherwise falls back to the post-TTFT window (`durationMs - firstOutputMs`); both keep the one-second minimum, the `ttft_missing` / `decode_window_too_short` unavailable reasons and `estimated: true`, so a short measured window is still an estimate rather than a provider decode benchmark. The end-to-end tok/s column is unchanged, attempts carry no generation window of their own, and the request-history view does not present one. Successful decode DTOs additionally expose `timingBasis: "generation-window" | "legacy-post-visible-output"`, derived at read time only. Logs labels the method “Generation window” or “After visible output” in the list and attempt table and uses “Output rate during generation (est.)” or “Output rate after first visible output (est.)” in request details. Missing or unfamiliar bases show “Timing unknown” and “Output rate (est.; timing method unknown)” in details rather than inferring a method. The detail grid shows a full-width muted caption explaining the method only when the decode rate is available. Both numerators include reported reasoning output tokens, so the two estimates are not directly comparable. Historical JSONL and end-to-end rates are unchanged.

Request-history selectors longer than 130 characters persist as a prefix plus a digest of the complete
selector; exact-match filtering uses the same idempotent encoding. The derived index rebuilds when its
projection version changes and encodes older raw-selector rows from canonical JSONL so exact filters
still find them. CLI access-key usage is unavailable without an ISO-8601 UTC attribution timestamp,
rather than a measured zero or never-used key.

Kimi Coding K3/K3.1 Pro (and `moonshot` `kimi-k3.1-pro*`) price rows are API-reference estimates at the 5-minute cache-write rate,
not Code Plan billing or quota. The three Coding presets have explicit price namespaces. The
retargeted `kimi-for-coding` alias stays unpriced until a verified K2.8 price or a user `modelCosts`
override exists; the retired K2.7 mapping is not reused. Request, attempt and combo estimates remain
unknown rather than zero or partial totals. User prices take precedence and existing unknown-price
and unknown-cap policies still govern cost evidence and routing.

The Models app-server status read is owned by its API-base/restart effect, not the picker tab; switching
to Combos preserves a pending read and its existing stale-state banner.

Anthropic Fast pricing applies a 2x list-price multiplier only when the response confirms
`usage.speed: "fast"`; an absent echo or standard-speed downgrade retains standard pricing.
`tests/usage/usage-anthropic-fast-pricing.test.ts` pins that distinction. The request-metrics recovery
label `anthropic-fast-downgrade` projects to `fast_downgrade`, separate from reasoning-effort
`effort_downgrade`.

Cursor Claude Fast pricing applies the published Fast tuples to Opus 4.8, Opus 5 and Opus 5.5.
Explicit `-fast` model IDs use the Fast tuple directly; a Cursor variant tier outcome applies
the same 2x multiplier to a base model estimate. Opus 4.7 remains standard-priced because its
upstream Fast mode is unavailable. Configured model prices retain precedence over compiled rows. Main-account protection copy uses the effective short/long thresholds from the server projection. The main account card and setting render an amber advisory for possible usage outside opencodex, including when the admission policy is off; warning detection and expiry belong to [main-account observations](providers/openai-accounts.md#main-account-policy-observations).
