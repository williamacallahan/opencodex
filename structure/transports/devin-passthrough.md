# Devin CLI Pass-through (`/devin`)

The native Devin CLI reaches the hub's pooled `devin` accounts on `POST /devin/exa.<service>/<method>`
(Connect-RPC over HTTP). `src/server/devin-passthrough.ts` serves the `/devin/` prefix on the public
listener only, dispatched from the pass-through branch in `src/server/index/serve-options.ts`.

- **Admission by header only.** The data-plane key is read from `X-OpenCodex-API-Key` and resolved by
  `resolveDataPlaneAdmissionSecret`: a missing or wrong key is 401, and a key whose `allowedProviders`
  omits `devin` is 403. No URL path segment is ever read as a key, because an ingress access log records
  every request path and a secret in one is readable by anyone who can read that log. A first segment
  after `/devin/` that is not an `exa.*` service, a key included, is a local 404 that reaches no
  upstream. The CLI cannot add a header, so a supported client points `WINDSURF_API_SERVER_URL` at a
  loopback relay that adds `X-OpenCodex-API-Key` and forwards to `<hub>/devin`.
- **Allowed RPCs.** `SeatManagementService` `GetUserStatus`, `GetPlanStatus` and `GetCliTeamSettings`,
  plus `ApiServerService`, `ProductAnalyticsService`, `cortex_pb` and `chat_pb` methods whose names
  avoid Auth, Jwt, Token, Key, Secret, Password, Credential and Register (`isAllowedDevinRpcPath`).
  `exa.auth_pb.*` and every other method are a local 404.
- **What changes.** The hub key, cookies, `Referer` and every `x-opencodex-*` header are dropped. A call
  that carries `Authorization` is authenticated: the lane rewrites `Metadata.api_key` in the proto or
  Connect body and sends `Authorization: Basic <key>-<key>` with a pooled account's session token. A call
  with no `Authorization` (the analytics RPC) is forwarded byte for byte with no credential added; the
  caller's own `Authorization` never serves as the hub credential. The upstream is the chosen account's
  allowlisted tenant, `https://server.codeium.com` by default.
- **Pool.** Accounts are balanced per caller (a hashed principal plus `Authorization`, 1,024 entries,
  6-hour TTL). An HTTP 429, or a 200 whose Connect end-of-stream trailer reports `resource_exhausted`,
  cools that account and the next call takes another. Every account paused or needing sign-in is 503;
  every account cooling is 429 with `Retry-After`.
- **Limits.** A request with `Origin` or `sec-fetch-*` headers is 403, a non-`POST` method 405, a body
  over 32 MiB 413, and a body not finished within 120 seconds 408. At most 64 uploads are in flight.
