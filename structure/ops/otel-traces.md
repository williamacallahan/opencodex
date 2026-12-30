# Opt-in OTLP trace export

`src/lib/otel-traces.ts` provides a dependency-free, opt-in OTLP/HTTP JSON trace exporter and W3C
Trace Context helper.

## Activation and configuration

Export is disabled unless `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`
resolves to an `http:` or `https:` URL. When only `OTEL_EXPORTER_OTLP_ENDPOINT` is set, any query
or fragment is stripped and `/v1/traces` is appended to its path. An invalid explicit
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` disables export rather than falling back to the base endpoint.

`OTEL_EXPORTER_OTLP_TRACES_HEADERS` (or `OTEL_EXPORTER_OTLP_HEADERS`) parses comma-separated
`key=value` entries with URL decoding, lowercases keys, rejects control characters (`\x00-\x1f`,
`\x7f`) and non-Latin-1 code points (`> 0xff`), and ignores framing headers (`content-type`,
`content-length`, `host`). `OTEL_SERVICE_NAME` defaults to `opencodex`.

`OTEL_EXPORTER_OTLP_PROPAGATION_HOSTS` is an opt-in comma-separated allowlist of exact hostnames
or leading-dot domain suffixes (for example `.example.test`). It defaults to empty, so outbound
calls receive no injected `traceparent` header by default.

## Request path and shutdown

`src/server/index/serve-options.ts` activates the exporter synchronously from environment variables
when building serve options and registers shutdown flush/stop hooks through
`src/lib/optional-shutdown-hooks.ts`. When disabled, no exporter, hook, or timer is created and no
`AsyncLocalStorage` context is entered.

When enabled, proxied HTTP routes extract incoming W3C `traceparent` (rejecting malformed future
versions with a trailing empty extension) and validate `tracestate` against the W3C list-member
grammar for local span storage only. Unknown HTTP methods normalize to `_OTHER` in both span name
and `http.request.method` to bound cardinality. Routes emit a child `SERVER` span with normalized
low-cardinality `http.route` values (no query string, dynamic suffixes redacted,
health/readiness/management/static routes skipped). Outbound `traceparent` propagation via
`src/lib/proxy-env.ts` runs only for hosts matching `OTEL_EXPORTER_OTLP_PROPAGATION_HOSTS` when no
explicit `traceparent` header is already present; inbound `tracestate` is never forwarded outbound.

The exporter uses a bounded in-memory queue, lazy `unref`'d batch interval timer, bounded in-flight
HTTP `POST`s with `redirect: "manual"` and timeout abort, and drops spans silently on queue
overflow, non-2xx responses, timeouts, or network errors without affecting caller responses. Each
exporter `POST` runs inside `AsyncLocalStorage.exit` so it never inherits the triggering request's
`traceparent` or `tracestate` even when routed through `configuredOutboundFetch`.

`tests/lib/otel-traces.test.ts` covers configuration parsing, header sanitization, host-gated
outbound propagation, `tracestate` grammar validation, method cardinality normalization, exporter
context isolation through `configuredOutboundFetch`, overflow/error drops, and `serve-options`
integration.
