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

/** A request the guard lets through: an address a wildcard bind answers on is dialed as the loopback address it is reached by. */
function dialLoopback(input: RequestInfo | URL, url: URL): RequestInfo | URL {
  if (url.hostname !== "0.0.0.0") return input;
  const dialed = new URL(url.href);
  dialed.hostname = "127.0.0.1";
  return input instanceof Request ? new Request(dialed, input) : dialed;
}

const MAX_FIXTURE_REDIRECTS = 5;

/**
 * Wrap `realFetch`: usage URL answered locally, loopback passed through (never via an environment proxy, and
 * redirects judged hop by hop), any other host refused and recorded.
 */
export function guardExternalFetch(realFetch: typeof fetch, usage: () => Response = unavailableUsageResponse): typeof fetch {
  const guarded = async (input: RequestInfo | URL, init?: RequestInit, hops = 0): Promise<Response> => {
    const url = requestUrl(input);
    if (`${url.origin}${url.pathname}` === CODEX_USAGE_URL) return usage();
    if (!LOOPBACK_HOSTNAMES.has(url.hostname)) {
      const target = `${url.origin}${url.pathname}`;
      unexpectedExternalFetches.push(target);
      throw new Error(`unexpected external fetch in a fixture that redirects its upstream: ${target}`);
    }
    // Followed here, one hop at a time, so a redirect off the fixture is refused like any other external request.
    const wantsFollow = (init?.redirect ?? (input instanceof Request ? input.redirect : "follow")) === "follow";
    const response = await realFetch(dialLoopback(input, url), { ...init, proxy: false, redirect: "manual" } as RequestInit);
    const location = response.headers.get("location");
    if (!wantsFollow || response.status < 300 || response.status >= 400 || location === null) return response;
    if (hops >= MAX_FIXTURE_REDIRECTS) throw new TypeError("too many redirects in a fixture fetch");
    await response.body?.cancel().catch(() => undefined);
    return guarded(new URL(location, url), { ...init, redirect: "follow" }, hops + 1);
  };
  return Object.assign((input: RequestInfo | URL, init?: RequestInit) => guarded(input, init), { preconnect: realFetch.preconnect }) as typeof fetch;
}

/** The hosts the guard refused since the last call; a case's `afterEach` expects this to be empty. */
export function takeUnexpectedExternalFetches(): string[] {
  return unexpectedExternalFetches.splice(0);
}
