# Subscription prices and harness jobs

What a ChatGPT, Claude or Google AI subscription charges per million tokens, and the jobs that refresh it and check
Claude limit resets. The hub calls no provider for any of it: it stores a small posted
result and does arithmetic. The work runs in a separate runner program, which holds the admin token.

## Code

| Path | Owns |
| --- | --- |
| `src/usage/subscription-capacity.ts` | The estimate and the fit. `scripts/subscription-capacity.ts` drives the same code from a terminal. |
| `src/usage/subscription-capacity.calibration.json` | The bundled calibration. |
| `src/usage/subscription-capacity-store.ts` | Posted fits, reset checks, the prices file and the price report. |
| `src/server/harness-jobs.ts` | The in-memory job store. |
| `gui/src/pages/Prices.tsx` | The `#prices` page, a sidebar row of its own (`gui/src/nav-groups.ts`). It reads the report on opening and after a recalculation, and never polls it. |
| `src/server/management/harness-job-routes.ts` | The routes below, loaded on demand by `src/server/management-api.ts`, so no other dashboard request loads the calibration. |

## Routes

| Route | Who | Does |
| --- | --- | --- |
| `GET /api/subscription-capacity?period=ordinary\|now` | any management read | Every plan on every current model: prices for uncached input, cache writes, cache reads and output, and the tokens a week buys at the standard mix, split by kind, and with no caching. `updates` gives each provider's date, whether its numbers are recalculated, and `stale` once they are over two days old. `ordinary` ignores promotions; `now` prices the week and month starting now. |
| `GET /api/harness-jobs` | any management read | Runner presence per kind (`runners`), the latest job of each kind and the last reset check per account id. |
| `POST /api/harness-jobs` `{kind}` | admin token or any dashboard session, remembered ones included | Queues `recalculate-prices` or `check-resets`; it spends nothing. |
| `POST /api/harness-jobs/claim` `{kinds?}` | admin token | Holds up to 25 seconds for a queued job of those kinds, every kind by default, and marks it running. |
| `POST /api/harness-jobs/result` | admin token | Ends a running job. An unknown, finished or expired id answers 409. |

## Jobs

Jobs live in memory only: every kind is a repeatable read, so a restart may drop them. Only the latest job
of each kind is kept and at most one is open: a second request returns it. A price request within ten
minutes of a successful one returns that one; a failed one is never returned in place of a new attempt. A job unclaimed for two minutes expires as `runner_offline`, one
running for ten as `timed_out`. Expiry is worked out when a job is read, with no timer. Different
runners may serve different kinds: one claim waits per set of kinds, a newer claim ends the older one for the
same set, and a claim whose client has gone is never handed a job. A kind has a runner online while a claim
that serves it waits, or for 90 seconds after the last one.

The daily refresh has no timer. A claim that serves `recalculate-prices` first queues that job when
`pricesDue` says so, unless the latest one is open or ended within the hour; one that expired
as `runner_offline` was never tried and does not count. A failure is therefore tried
again hourly, and the first claim after an outage catches up.

## Results

A result body is untrusted: it is capped at 256 KiB, typed before use, and no email is echoed.

A price result carries one fit per provider, and each is accepted on its own: a provider whose fit is missing or
rejected keeps the prices and the date it had, and only a result with no acceptable fit fails, as `fit_rejected`.
A fit replaces measured values only (plan units, measured model charges, the headless rate and unlogged spend);
published and reference charges stay. It is applied over the bundled calibration, never over the previous fit, so a
measured value the fit lacks is the bundled one. It is rejected when it has no steps,
covers under 2 seats, measures no plan, has a median error above 5% on its own steps or on seats left out of it,
or finds no spend behind more than a tenth of the steps; or when a value is not finite, not positive, outside half
to twice the bundled one or has a standard error above 20% of itself. Unlogged spend only has to be finite and not
negative. A model the calibration lacks stops that provider's fit, so a new model needs a calibration row before
its provider's prices move again.

Google publishes that Antigravity charges Gemini quota by the API price of the tokens. Its model charges are
therefore API dollars, and a fit measures the week and the one model that departs from its list price. The
ledger names no Gemini model for these calls, so the private collector joins it to the hub's
`prompt_cache.outcome` log line. Claude models in Antigravity draw on an allowance of their own
(`ownWeeklyUnits`), which a fit of the Gemini meter leaves out.

A reset check matches each email to the one account of each Anthropic pool instance that holds it
(`src/providers/quota/anthropic-quota-observation.ts`) and skips unknown ones. It keeps
`{status, checkedAt, validUntil}` per account id, serves it until `validUntil` (Claude Code's own limit, at
most 72 hours after the check) and records Claude Code's own reset cache through the same function a
relayed quota observation uses, so the quota badge shows it.

## The prices file

`subscription-capacity.json` in the OpenCodex config directory holds each provider's accepted
fit with its `fittedAt`, and the reset checks, written atomically and read once per process. A missing,
unreadable or invalid file means the bundled calibration, and a stored fit that the bundled calibration now
rejects means the bundled values for that provider; it is logged once and never fails a request.
