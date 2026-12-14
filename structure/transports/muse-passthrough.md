# Meta Muse Code CLI Pass-through

`src/server/muse-passthrough.ts`, `src/server/muse-passthrough-keys.ts`, and
`src/server/passthrough-dispatch.ts` own the public `/muse/*` byte-preserving pass-through and
origin-root `/muse-code/*` product routing for the native Meta Muse Code CLI (`muse-build/...`).

## Contracts

1. **Strict harness gating**: Every `/muse/*` and native `/muse-code/*` request must present a
   genuine `muse-build/<version>` User-Agent, valid Bearer admission admitting `meta-muse`, no
   browser `Origin` or `sec-fetch-*` headers, no unsafe path traversal, and `nativeHarnessOnly: true`
   enabled on the hub. When enabled, `src/lib/native-harness.ts` (`nativeHarnessFor` /
   `nativeHarnessVendorForName`) reports `nativeHarness: "muse"` on `/api/providers` and refuses
   bare routing, catalog discovery, provider completion tests, Lab probes, and translated
   Chat/Responses/Messages requests targeting `meta-muse`, while keeping metered `meta-model` active.
2. **Path allowlist and origin-root product routes**: Inference endpoints (`/muse/v1/responses`,
   `/muse/v1/chat/completions`, plus slashless `/responses`, `/chat/completions`, `/v1/responses/input_tokens`,
   `/v1/chat/completions/control`, `/v1/chat/completions/input_tokens`, `/v1/models`,
   `/v1/embeddings`, `/v1/audio/transcriptions`) forward to `https://api.meta.ai` (or a loopback
   `baseUrl` when `allowPrivateNetwork: true`). Origin-root `POST /muse-code/search` and
   `POST /muse-code/browser_open` (plus `/muse/muse-code/*`) route to the same pass-through, while
   `GET /muse-code/models` preserves `/v1/models` compatibility for unscoped or model-filtered
   `muse-oc` callers and forwards to `api.meta.ai/muse-code/models` when authenticated with a
   dedicated, model-unrestricted `meta-muse`-scoped key (accepting `resolveApiAuth` headers).
   Dot segments under `/muse-code/` are rejected before URL normalization rewrites `/muse-code/models`,
   and key-minting or logout endpoints (`/muse-code/key`, `/muse-code/logout`) are never exposed.
3. **OAuth pool selection, failover, and passive quota**: `chooseMuseAccount` selects enabled,
   non-paused, non-reauth `meta-muse` OAuth accounts from `auth.json` (`listAccounts` /
   `getAccountSet`), returns clean HTTP `503` when zero accounts are enrolled, pins sessions via
   O(1) bounded LRU affinity (`x-affinity`, `x-tbh-root-session-id`, `x-tbh-session-id`,
   `x-meta-ai-gateway-session-id`), ranks by passive headroom when available, cools 429 and 401/plan-refusal
   403s (rotating to a sibling pre-output on 401/402-budget/403-plan-refusal/429/5xx without
   replaying content-policy 403s), persists monthly 402 parks in `muse-account-cooldowns.json`,
   and records in-band `response.subscription_usage` frames through `recordPassiveAccountQuota`.
