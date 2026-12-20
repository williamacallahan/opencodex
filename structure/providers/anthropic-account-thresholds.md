# Anthropic Account Thresholds

`src/oauth/anthropic-account-threshold.ts` resolves `ProviderAccount.autoSwitchThresholdOverride`
against its instance's `anthropicAccountPool.autoSwitchThreshold` (default 80). Stored integers 0..100 survive
refresh, re-login and restart. Missing/null inherits; malformed disk values normalize to absent.
`setAnthropicAccountThreshold` in `src/oauth/store.ts` serializes writes with pause, refresh and
deletion and advances selection revision when policy changes. Account deletion removes it.
The required-instance resolver reads Pool 2's provider-local block; it never
inherits the primary pool's configured value. Legacy entrypoints retain primary
semantics. The store's required-instance setter publishes policy events with the
actual provider, including when both pools have the same stored account ID.
`src/server/responses/request-transport.ts` re-evaluates Anthropic selection after a revision
conflict during credential resolution, with or without a model route, before physical dispatch.
The policy-only post-persistence signal runs before the generic selection event and carries exact
previous/current revisions. A pending one-shot manual choice may adopt the new revision only while
it still owns the previous one; this fences old automatic proposals without silently discarding
operator intent. Ordinary selection publications clear stale ownership, including A→B→A and
same-account revision replacement.

Management reads and writes resolve Anthropic OAuth eligibility through the same configured-or-
built-in provider definition, so a separately persisted account store remains editable when the
explicit provider row is absent. A successful write returns its validated committed override and
derived effective value directly; it never re-reads a newer concurrent mutation into the response.

`src/oauth/anthropic-routing.ts` compares quota and fill-first source/candidates against each
account's effective threshold. Zero keeps an account sticky below 100%. When another account has
headroom, a fully spent shared window takes precedence over zero. This includes exhaustion of the
five-hour window when the pool ranks by weekly usage, even if the request names no model.
Unknown source usage does not force a switch, while a 5h-exempt seat carrying a current weekly bar ranks by its governing weekly score under `five-hour` rather than treating the absent 5h bar as unknown. Existing
reset-aware last-good normalization remains the freshness authority. Known below-threshold
candidates are preferred; unknown and all-drained sets retain the legacy ranking/fallback.
Thresholds are preferences, not exclusions: model routes do not widen merely because candidates
are drained. Manual/affinity and identity-less RR/fill-first priorities remain subject to the requested
model's shared/family exhaustion evidence; unrelated family windows cannot displace them.
Round-robin places a session that has no binding only on accounts with measured headroom for the
requested model and, among those, on accounts under their threshold; when none is under, it rotates
over all of them (`roundRobinCandidates`, the rule the Codex pool documents in
[codex-round-robin-placement.md](codex-round-robin-placement.md)). Resolve's peek, the commit's
pick and a refusal's alternate read that one list: while the commit also counted spent accounts,
each mismatch re-seeded the ring and every new session took the first account. Only a round-robin
placement or an operator's pick advances the ring, and only an operator's pick re-seeds it: a keyless
turn on the active account and a refusal's alternate are not placements.

A binding idle longer than the longest prompt-cache lifetime (one hour) is placed again like an
unbound session when its account is at or over its threshold and another eligible account with a
known reading and headroom is under its own. A manual selection still waiting for its first session
defers that. That move rewrites no cache, and staying would rewrite a live one when the
account runs out. A binding used within the hour, on an account under its threshold, or with no such
alternative stays. With pooling disabled, reactive recovery ignores stored policy.
Pause, reauthentication, cooldown and credential admission continue to take precedence over zero.

> Decision record: [ADR-6014](../decisions/ADR-6014-anthropic-account-threshold.md)

Model-scoped weekly evidence follows the [family admission contract](anthropic-account-pool.md#family-weekly-admission).
The configured quota window still determines the shared usage preference, with the requested
family's weekly counter also contributing to that preference. Numeric all-drained fallback
continues to exist; a fresh explicit upstream family rejection excludes only that family.
