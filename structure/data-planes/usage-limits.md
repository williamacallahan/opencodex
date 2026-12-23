# Usage Limits And Rate Limits

A usage limit is a spent allowance that returns on a date. A rate limit is too many requests and clears in
seconds or minutes. Upstream reports both as HTTP 429, so `src/lib/usage-limit.ts` records which one a
refusal states (`usageLimitEvidence`) and owns every client sentence that names one. A usage limit needs a
structured code (`usage_limit_reached`, `usage_limit_exceeded`, `1308`), the shared exhaustion prose on a
402, 429 or 5xx, or a 429 that asks for a wait of more than one hour (`Retry-After`, Google `quotaResetDelay` and
`quotaResetTimeStamp`, Meta Muse's "usage window resets at"). Nothing in that module decides routing.

The fact travels beside the response (`attachModelHolds`, carried by `carryProxyError`), never in the body
another layer rebuilds. `src/server/responses/provider-usage-limit.ts` turns one account's refusal into the
provider's: while another account, key or the main login can serve, tried or not, the refusal is not the
provider's usage limit. A pooled key or account counts as spent only when its
running cooldown carries the refusal's usage evidence or is held over an hour; that mark is in memory and dies
with the cooldown. Dates come only from spent usage windows, never from a routing hold: a probe cooldown
ends in a minute and quota avoidance in hours, and both also follow ordinary request-rate refusals. A hold
with `recheckAt` (a stale credit reading, or a provider that says to look again within minutes) stays
retryable however far away its reset is. Combo cooldown rows keep `usageLimit.resetsAt`, so a request refused
before dispatch gives the same dates as the request that was refused upstream.

A limit stated inside a 200 stream is read by the converters, which ask the served route through their
`usageHolds` option; a collected turn is answered like a refusal received before the stream. For a
combo it stays retryable (`comboStreamHolds`), because the retry is what reaches the next target. A combo's answer
comes from `src/server/responses/combo-limit-ledger.ts`, and a local ChatGPT account refusal from
`src/codex/cooldown-refusal.ts`.

| Situation | Responses and Chat | Messages |
| --- | --- | --- |
| Every provider for the model is out of usage | 429 `usage_limit_reached`, `resets_at`, `x-should-retry: false` | the same sentence; 402 `billing_error` for Claude Code, 429 `rate_limit_error` for other clients |
| One is out of usage, another only cooling down, and this request tried them | 429 `rate_limit_exceeded` naming each reason, `Retry-After` of the earliest; callers start their own fallback on that status | 529 for Claude Code, 429 for other clients |
| The same, with nothing sent for this request | 503 `combo_unavailable` with the same reasons | 529 |
| One account or key is out of usage and another can serve | 429 `rate_limit_exceeded` saying so, `Retry-After: 2` | 529 for Claude Code, 429 for other clients |
| Rate limited | 429 `rate_limit_exceeded` | 429 `rate_limit_error` |

Claude Code writes "Server is temporarily limiting requests (not your usage limit)" before the message of
every 429 that a subscription session receives, whatever the body says, so only a 402 can state a usage
limit there. Coverage: `tests/responses/responses-usage-limit-answers.test.ts`, `tests/responses/responses-stream-usage-limit.test.ts`,
`tests/responses/responses-usage-limit-paths.test.ts`, `tests/lib/spent-allowance-evidence.test.ts`.
