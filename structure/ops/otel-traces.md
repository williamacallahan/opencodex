# Opt-in OTLP trace export

`src/lib/otel-traces.ts` provides a dependency-free, opt-in OTLP/HTTP JSON trace exporter and W3C
Trace Context helper.

## Activation and configuration

Export is disabled unless `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` or `OTEL_EXPORTER_OTLP_ENDPOINT`
resolves to an `http:` or `https:` URL. When only `OTEL_EXPORTER_OTLP_ENDPOINT` is set, `/v1/traces`
is appended to its path. An invalid explicit `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` disables export
rather than falling back to the base endpoint.

`OTEL_EXPORTER_OTLP_TRACES_HEADERS` (or `OTEL_EXPORTER_OTLP_HEADERS`) parses comma-separated
`key=value` entries with URL decoding, drops entries carrying CR/LF/NUL characters, and ignores
framing headers (`content-type`, `content-length`, `host`). `OTEL_SERVICE_NAME` defaults to
`opencodex`.

## Request path and shutdown

`src/server/index/serve-options.ts` activates the exporter synchronously from environment variables
when building serve options and registers shutdown flush/stop hooks through
`src/lib/optional-shutdown-hooks.ts`. When disabled, no exporter, hook, or timer is created and no
`AsyncLocalStorage` context is entered.

When enabled, proxied HTTP routes extract incoming W3C `traceparent` (and bounded `tracestate`),
create a child `SERVER` span with normalized low-cardinality `http.route` values (no query string,
dynamic suffixes redacted, health/readiness/management/static routes skipped), propagate the active
trace context via `src/lib/proxy-env.ts` only when no explicit `traceparent` header is already
present, and enqueue the completed span synchronously after the route returns.

The exporter uses a bounded in-memory queue, lazy `unref`'d batch interval timer, bounded in-flight
HTTP `POST`s with `redirect: "manual"` and timeout abort, and drops spans silently on queue
overflow, non-2xx responses, timeouts, or network errors without affecting caller responses.
