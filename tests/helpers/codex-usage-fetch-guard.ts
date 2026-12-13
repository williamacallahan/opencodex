/**
 * Fetch guard for fixtures that point a Codex pool at a local upstream.
 *
 * Those fixtures redirect `https://chatgpt.com/backend-api/codex`, but quota probes (startup
 * priming, lazy pre-route priming, 401 recovery) ask a different URL, `wham/usage`, which no
 * redirect covers. Left alone it reaches the real service with a fixture token: a 401 would
 * quarantine the pool account, and a 200 would publish quota whose debounced write lands in
 * whichever home is current when the timer fires.
 *
 * The guard answers the usage URL locally with a reply that is not a 401 and carries no quota
 * evidence, lets loopback requests through to the real fetch, and records every other host so the
 * case can fail on it (`takeUnexpectedExternalFetches`). A fixture that needs a healthy reading
 * passes its own `usage` reply and settles the quota producers before restoring anything
 * (`settleQuotaProducers`).
 */
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "0.0.0.0", "localhost", "[::1]", "::1"]);
const unexpectedExternalFetches: string[] = [];

/** Not a 401 and no quota payload: nothing is published and no account is marked for reauthentication. */
export function unavailableUsageResponse(): Response {
  return new Response("usage unavailable in this fixture", { status: 503 });
}

function requestUrl(input: RequestInfo | URL): URL {
  return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
}

/** Wrap `realFetch`: usage URL answered locally, loopback passed through, any other host refused and recorded. */
export function guardExternalFetch(realFetch: typeof fetch, usage: () => Response = unavailableUsageResponse): typeof fetch {
  return Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    if (`${url.origin}${url.pathname}` === CODEX_USAGE_URL) return Promise.resolve(usage());
    if (LOOPBACK_HOSTNAMES.has(url.hostname)) return realFetch(input, init);
    const target = `${url.origin}${url.pathname}`;
    unexpectedExternalFetches.push(target);
    return Promise.reject(new Error(`unexpected external fetch in a fixture that redirects its upstream: ${target}`));
  }, { preconnect: realFetch.preconnect }) as typeof fetch;
}

/** The hosts the guard refused since the last call; a case's `afterEach` expects this to be empty. */
export function takeUnexpectedExternalFetches(): string[] {
  return unexpectedExternalFetches.splice(0);
}
