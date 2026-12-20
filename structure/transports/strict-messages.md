# Strict Messages Transport

The public listener exposes `/strict/v1/messages` and `/strict/v1/messages/count_tokens` through
`src/server/index/serve-options.ts`. These use a request-local strict configuration, retain the
normal authentication/origin/admission checks, and remove only the `/strict` route prefix upstream.
They neither mutate shared configuration nor expand the other listeners' route allowlists.

`claudeCode.strictPassthrough` in `src/types/config.ts` is an opt-in boolean preserved by the
Claude configuration block. Set it in config.json and restart to make the ordinary endpoints strict
too. Absence/false retains their legacy behavior; any other present value refuses ordinary
Messages/count_tokens rather than silently translating.
It needs no separate native-rollout flag.

## Hybrid Messages ingress

The public listener also exposes `/hybrid/v1/messages` and `/hybrid/v1/messages/count_tokens`.
`GET /hybrid/v1/models` reuses the root discovery handler and its authentication/origin checks.
Anthropic discovery uses the shared ModelInfo capability serializer with genuine native Claude
ids and readable routed selectors, filtered by `hybridMessagesModelLane` in the Messages owner.
This read-only predicate also owns ingress lane selection, including selectable combo targets.
`AmbiguousModelIdError` from the canonical slug codec is an incompatible selector, including
when a combo resolves to an ambiguous target; unrelated routing errors still propagate.
discovery never advances round-robin state. Unsupported generated variants, ambiguous encoded
model selectors, and Desktop hashes are omitted. OpenAI/Codex query shapes retain root behavior; Desktop config export requires the root endpoint.
`src/server/claude-messages.ts` reads each body once with the bounded reader (`readBoundedStrictMessagesBody`)
and retains the wire bytes. The single-pass byte scanner (`src/server/claude-messages-byte-scan.ts`)
validates RFC 8259 syntax, enforces duplicate top-level key rejection, extracts routing and log metadata,
records byte spans for `system`, `tools`, the opening three messages, and system-role messages, and computes
input token estimates without parsing `messages[3..N-1]` into a full JS AST. An unchanged `claude-` model
accepted by the strict route predicate enters the strict handler with those bytes and the already-resolved
route, unless a Desktop 3P registry entry or a nonempty exact/date-stripped `modelMap` entry claims it. Those
claimed selectors receive 400. A current `ocx-claude-` or `ocx-claude2-` alias, or a decoded legacy
`claude-ocx-` or `claude-ocx2-` alias, resolving outside Anthropic enters the existing bridge via
`parseFullBody()` on the already-decoded bytes; its caller-credential passthrough, managed native and
Antigravity direct lanes are disabled. Every combo candidate must resolve outside Anthropic; policy or nested
combo candidates are refused. The same route predicate checks the settled bridge route after fast/effort
row rewrites. Other selectors receive a local 400 before any upstream request.
Native counts forward the original bytes; routed counts use the root endpoint's local estimate.
Only the bridge promotes the caller session header. Bridge responses and logged refusals before
lane selection carry the request-log response header; strict responses do not.
The hybrid turn defers its session-lane capacity check until lane selection, then claims the
selected lane through its existing lease, which owns the capacity check and releases the lane at
settlement: `src/server/admitted-http-turn.ts` defers only that claim and `src/server/lifecycle.ts`
admits it. The strict lane keeps the original session identity and headers. Cancelling the bounded read returns 499.
`tests/claude-integration/messages-hybrid.test.ts` exercises these public HTTP boundaries with
synthetic pooled credentials and a streaming Chat upstream.

## Byte-preserving transport

`claudeCode.strictPassthrough: true` selects the strict variant of
`src/server/messages-native.ts` for both Messages POST endpoints, before caller passthrough or
managed-client transformations. The public listener and enabled intercept listener share this
branch. Interception cannot bypass it through client classification or opt-out.

`src/server/messages-native-integrity.ts` owns the bounded original HTTP entity bytes, including
request content coding, original query and end-to-end headers. Parsed JSON supplies only routing,
authorization and observations. The destination must resolve to the exact unchanged model on a
direct managed Anthropic route. Cross-wire, combo/policy, provider-header overrides, custom fetch,
TLS-profile and SOCKS transports are refused. Strict mode overrides optional prompt/tool/cache
transformations; it never repairs ids, inserts account metadata, filters unknown fields or adds betas.

Authentication is replaced with the selected managed credential. Cookies and `x-opencodex-*`
headers are removed, as are hop-by-hop fields (including Connection nominations), Host and framing.
The request header filter also excludes ingress topology/identity: `Forwarded`, `X-Real-IP`,
`X-Forwarded-*`, `Tailscale-User-*` and `Tailscale-Headers-Info`. These reserved ingress fields
are not application headers. The same filter drops the gateway attribution headers (`X-User-ID` and
every `X-LGW-*`, `isGatewayAttributionHeader` in `src/lib/provider-client-headers.ts`): the hub
records them on its own row from the original request, and no vendor receives them. A provider row
that opted in through `forwardClientHeaders` (an LLM gateway row) gets its opted-in names back from
the caller's headers through `copyForwardedClientHeaders`, the same gate the translated lanes use;
the caller-credential lane sends to `claudeCode.anthropicBaseUrl`, which has no opt-in. This filter also
feeds the `agy`, Devin and `/vibe` pass-throughs; the caller-credential native lane in
`src/server/claude-messages.ts` and the Claude intercept relay apply the same predicate. Other caller
application headers and response end-to-end fields remain intact.
Fetch owns header casing/order, framing, and connection freshness; gateway CORS/security response
headers remain gateway policy. These exceptions do not permit request-body changes.
One end-to-end header is narrowed: for a streaming request `Accept-Encoding` is rewritten to the
caller-acceptable subset of `gzip` (including `x-gzip`), `deflate` and `identity`, honoring exclusions
and quality values, and the request is refused before dispatch when none is acceptable. Success
streams are screened for a sent credential before delivery, and only those codings can be inspected
incrementally, so an event-stream response in any other coding (`br`, `zstd`) is rejected at its headers
with a 502. Identity frames are masked in place; a credential-bearing frame in a coded stream aborts it,
and an upstream cut discards the unfinished frame and any held coded bytes.
The final physical-send boundary asserts bytes, method, approved URL, headers, credential currentness,
manual redirects and disabled decompression after plugin hooks. When no upstream plugin rewriter is
registered (`!hasUpstreamRewriters()`), `NativeMessagesIntegrity` passes a trusted-code zero-copy view
of the private wire snapshot and skips redundant byte-by-byte equality comparison when that exact view
reaches the executor (failing closed if a rewriter registers between `build()` and dispatch); whenever
any upstream rewriter is registered, it copies the buffer and performs full byte-by-byte comparison. A
mutation or throwing hook refuses the send before spend commitment. Nested policy layers defer that
commitment to the innermost executor check. Plugins are trusted process code, not a security sandbox.

Managed admission, model/Advisor scope, pacing, pre-send account selection/refresh, quota attribution,
spend and cancellation stay with their existing owners. There is one physical send: no reset retry,
response-triggered resend, redirect following or translation fallback. A distributed key's terminal
refusal still records its cooldown for subsequent independent requests. OAuth refusals use the existing
generation-fenced refusal owner with `canRetry: false`: revoked-token reauthentication, account cooldowns,
rate admission and affinity settlement affect subsequent requests only. No recovery candidate is selected
or refreshed by that observation. Optional auto-pause retains its existing policy and incarnation fences. The first response retains
its status and entity bytes, including malformed SSE tails and unknown fields, with one response-replacement
exception; every request still makes one physical send. A generation request (never `count_tokens`) from a recognized
Claude Code client, refused with a shared-quota or recognized family-quota 429 or with an account refusal 403 the settlement classified (an organization refusing subscription OAuth, for one), is answered with the hub's retryable hold
instead of the upstream refusal when `anthropicRetryHasAlternate` proves, read-only after the settlement and against the
route re-resolved at that moment, that the refused account stays excluded for the route and model by a spent-quota or account-refusal hold that lasts past the advertised
delay plus `ANTHROPIC_RETRY_HINT_MARGIN_MS` (an account-wide rate pause does not qualify), and that every other route
candidate has a refresh grant or an access token that outlasts that horizon plus the refresh skew. The hold is a 429 `rate_limit_error`, marked proxy-authored, with `retry-after: 1`, no `anthropic-ratelimit-*`
header and no `x-should-retry`, logged as `account_quota_retry` (`account_refusal_retry` for a 403), which the `level=warn upstream failure` line also prints as `code=` (the refusal's own diagnostics are discarded). The client's own retry is a new request under fresh
admission: it is not guaranteed to succeed, and the alternate can still reject account-bound request metadata. A
shared-quota refusal cools the account and releases its sessions; a family-only refusal excludes the account for that
model only. In every other case (any condition unproven, a cancelled caller, a changed route, another client,
`count_tokens`, transient or headerless 429s) the upstream refusal is forwarded unchanged. Nothing counts a client's retry chain (Claude Code sends `x-stainless-retry-count: 0` and identical bodies on every attempt). The bound is that each hold is answered at most once per refused account while its hold lasts, so a turn receives at most one hint per account the route can use, and Claude Code stops after its own ten retries. Public headers and refusal bodies withhold reflected credentials. Unchanged encoded refusals keep their wire bytes; a refusal that cannot be inspected within the bounded decoder uses a status-only diagnostic. Transport
failure terminates the body without synthetic frames. The streaming relay records first output once the log tap has parsed a content frame, passing every chunk through unmodified, so a later upstream loss logs as committed output (`semantic-output`) rather than a prelude failure. Verified decoded SSE frames produced by the credential screen feed directly into the log tap via `createStrictSseFrameBridge()`, so gzip/deflate strict SSE streams decompress once instead of twice; unsupported or malformed coding and inspection overflow leave usage unresolved rather than inventing it. Counting goes upstream and settles as non-generation work.
Body/turn leases last through response completion or cancellation for both endpoints.
Strict dispatch uses the first nonblank `session_id` or `x-claude-code-session-id` as its
session key. Logs store only its digest, so a CLI session can be matched to the serving
account without changing the forwarded headers or body.
Passive refusal inspection opts into the existing bounded-body reader and bounded request-content decoder
for identity, gzip/x-gzip, deflate, br and zstd. Both compressed input and inflated output are capped;
malformed, unsupported, oversized or interrupted bodies cannot authorize body-based refusal changes. This clone-only
inspection never changes the original encoded response bytes or relaxes the separate usage-inspection limits.
The private wire snapshot and the separate outbound copy each consume the existing 32 MiB retained-turn
budget; inbound admission is a separate ceiling, not permission to exceed retained-memory limits.
The final `commitSend` also captures cache observation identity without hashing or changing the body.
The original response chunk is enqueued before usage inspection, including compressed inspection.
Validated prefill schedules a bounded, yielding worker handoff after forwarding; unavailable cache
evidence never delays forwarding. Native completion owns observation release, independently of logging.
The [prompt-cache reuse contract](../usage-client-attribution.md#prompt-cache-reuse) owns the event
fields, coverage limitations, identity domains and accounting rules.

The strict blocks in `tests/claude-integration/messages-native.test.ts` and
`tests/claude-integration/messages-native-oauth.test.ts` use synthetic credentials and actual loopback
HTTP boundaries. They compare bytes independently of production serializers and test fail-closed
mutations, scope, OAuth selection, first-response errors and cancellation.

> Decision record: [ADR-9901](../decisions/ADR-9901-strict-messages-quota-retry.md)
