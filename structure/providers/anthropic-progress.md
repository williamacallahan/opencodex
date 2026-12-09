# Anthropic progress updates

`src/adapters/anthropic.ts` selects `thinking: {type: "adaptive", display: "updates"}` with
`thinking-display-updates-2026-08-18` by default only for Opus 5.5 on `api.anthropic.com`, for key and OAuth sends.
An explicit request `reasoning.summary` of `concise` or `detailed` selects
`display: "summarized"` instead, without the updates beta or progress-to-commentary classification.
This display choice also applies when effort is absent or `none`; it does not add or change effort.
Omitted summary, `auto` (the Codex default) and `none` keep the updates default. Local `hideThinkingSummary` controls summary
presentation independently; it does not select the upstream display. The selected display controls
both the generated beta header and response classification on every request, including adapter reuse.
An operator override sits above that default without changing it when unset (#8363): the provider
`thinkingDisplay` value, or the exact-model `modelThinkingDisplay` entry that wins over it, can force
`summarized`, keep `updates`, or select `omitted` (adaptive thinking with no display field). `updates`
is treated as `auto` on any model this adapter never sent it to, an explicit request summary still
forces `summarized` on every adaptive model, and `hideThinkingSummary` keeps its meaning only under
the `auto` policy. Every branch derives `progressUpdates` from the final body's `display`.
`src/types/request.ts` carries the complete signed update on its text-delta event.
`src/adapters/anthropic-progress.ts` uses this documented display contract to classify nonempty
thinking text as commentary, buffering one block under the translator budget until its final signature.
Signatures remain opaque; compatible gateways and other models keep their prior display mode.
Hidden-summary preferences suppress reasoning, not user-facing updates when the updates display is selected.
Signed history preserves source block order, including thinking between tool calls; unsigned
cross-provider history retains the adapter's preface-before-tools repair.
`tests/adapters/anthropic/anthropic-progress-updates.test.ts` exercises SSE/JSON presentation,
exact replay, mixed block order, explicit summary opt-in, adapter reuse, OAuth beta preservation and cancellation cleanup.

## Signed Anthropic progress commentary

`src/responses/anthropic-progress.ts` creates an empty-summary reasoning carrier followed by one
visible `phase: "commentary"` message for a documented Anthropic progress update. Its `ocxr1`
envelope stores the exact signed text and signature plus `upd`, the following message's ID.
`src/bridge/sse.ts` and `src/bridge/response-json.ts` preserve this pair even when summaries are hidden.
Compaction ignores signed progress events: only ordinary summary text enters the checkpoint,
and neither bridge emits the commentary pair during compaction.
`src/responses/parser.ts` removes only the adjacent commentary copy with matching ID (or no ID),
phase and text, leaving the original thinking block in source order. The text matches when it equals the
signed text exactly or its memory-citation-escaped form (the visible copy on a Responses delivery escapes a
quoted `<oai-mem-citation>` tag; the envelope keeps the raw text). Other edited copies remain.
`src/claude/outbound.ts` restores the signed thinking block and consumes the presentation copy on
both JSON and SSE conversions; ordinary locally hidden envelope text remains undisclosed.

`src/responses/assistant-replay.ts` preserves text, empty signed blocks, signature updates and
redacted blocks in order for the internal continuation builders in
`src/server/responses/terminal-guard.ts` and `src/server/responses/advisor-slot.ts`.
Search sidecar Responses text follows the shared [identity snapshot reconciliation contract](../data-planes/search.md).

The hosted tool loops in `src/web-search/loop.ts`, `src/web-search/run-turn-loop.ts` and
`src/images/loop.ts` reconstruct progress events as signed thinking parts. Search's early
commentary path retains these events for the next iteration.
Intercepted search and image iterations emit their validated signed progress before fulfilling
the hosted calls, retaining the same blocks for replay and avoiding duplicate live updates. Unfinished calls never become executable search/media/advisor continuations; search history rejects an explicitly incomplete tool end.

## Refusal fallback, thinking binding and the effort floor

Native Opus 5.5 on `api.anthropic.com` (first party as `credentialDomainFor` defines it: HTTPS, default port, no
userinfo) also sends `thinking.block_binding: {prefix_mismatch_behavior: "drop_block"}` with
`thinking-binding-controls-2026-08-01`, because this lane rebuilds history from Codex's replay plus per-request
additions (Advisor preflight, named tool narrowing) and a changed prefix must drop the bound block, not fail the turn.
On an API key (not a subscription token, where the field is undocumented and cannot be probed outside the Claude Code
harness) it sends `fallbacks: "default"` with `server-side-fallback-2026-07-01` when `request-prepare.ts` admitted the
request: a Responses client, not a combo or routing-profile candidate (their selectors need the refusal), and a
fallback policy that allows the model hop ([Fallback Policy](../fallback-policy.md)). Opus 5.5 and later and
every Fable reject both thinking off switches, so a Codex effort of `none` sends `output_config.effort: "low"`.

A fallback reply carries a `fallback` content block at the model boundary. `src/adapters/anthropic.ts` emits it as
`anthropic_fallback`; `src/adapters/anthropic-progress.ts` flushes the block before it and promotes no later block,
and a reply whose `message_start` (or JSON `model`) names another model promotes none. The terminal event's
`servedModel` reaches the request log through `src/server/responses/adapter-delivery.ts`; pricing stays on the routed
model. Both bridges seal the block at once in a reasoning item of its own whose `ocxr1` envelope holds only `fbk`
(rebuilt on decode from the documented `from`, `to` and `trigger` fields, bounded), so it keeps its output position
with or without later thinking. `src/responses/parser.ts` restores it as an unsigned marker thinking part, and
`src/responses/assistant-replay.ts`, the web-search and image loops, the terminal guard and the Advisor slot keep the
event for their rebuilt continuations. On replay the adapter drops every thinking and redacted block before the
marker, back through the turn (consecutive assistant messages, which Codex splits by phase, and tool_result-only user
messages of a tool loop), and puts the block back only where that request opts into fallback. `src/adapters/anthropic-replay.ts` still invalidates its lossless
capture on the unknown block, so a fallback turn replays through this path.
`tests/adapters/anthropic/anthropic-refusal-fallback.test.ts` covers the opt-in matrix, mid-output, text-only and
sticky replies, replay through both bridges with and without hidden summaries, rebuilt continuations, the tool-loop
drop, envelope sanitizing, and named-choice narrowing of hosted tools; the route-level opt-in is in
`tests/responses/responses-anthropic-refusal-fallback.test.ts`.
