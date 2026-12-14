/**
 * The fetch guard keeps a fixture on its own listener: the wildcard address is dialed as loopback, no
 * environment proxy carries a request, and a redirect off the fixture is refused and recorded like any other.
 */
import { afterEach, expect, test } from "bun:test";
import { CODEX_USAGE_URL, guardExternalFetch, takeUnexpectedExternalFetches } from "../helpers/codex-usage-fetch-guard";

const servers: Array<ReturnType<typeof Bun.serve>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) void server.stop(true);
  takeUnexpectedExternalFetches();
});

const serve = (fetch: (req: Request) => Response): ReturnType<typeof Bun.serve> => {
  const server = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch });
  servers.push(server);
  return server;
};

test("a wildcard-bound fixture is dialed through 127.0.0.1", async () => {
  const server = serve(req => new Response(req.headers.get("host")));
  const guarded = guardExternalFetch(fetch);
  const response = await guarded(`http://0.0.0.0:${server.port}/`);
  expect(await response.text()).toBe(`127.0.0.1:${server.port}`);
});

test("a request the guard passes is never sent through an environment proxy", async () => {
  const seen: unknown[] = [];
  const stub = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push((init as { proxy?: unknown } | undefined)?.proxy);
    return new Response("ok");
  }, { preconnect() {} }) as unknown as typeof fetch;
  await guardExternalFetch(stub)("http://127.0.0.1:1/");
  expect(seen).toEqual([false]);
});

test("a redirect that leaves the fixture is refused and recorded, not followed", async () => {
  const server = serve(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/landing" } }));
  const guarded = guardExternalFetch(fetch);
  let failure = "";
  try { await guarded(`http://127.0.0.1:${server.port}/`); } catch (error) { failure = String(error); }
  expect(failure).toMatch(/unexpected external fetch/);
  expect(takeUnexpectedExternalFetches()).toEqual(["https://elsewhere.example.test/landing"]);
});

test("a redirect that stays on the fixture is followed", async () => {
  const server = serve(req => new URL(req.url).pathname === "/start"
    ? new Response(null, { status: 302, headers: { location: "/end" } })
    : new Response("arrived"));
  const response = await guardExternalFetch(fetch)(`http://127.0.0.1:${server.port}/start`);
  expect(await response.text()).toBe("arrived");
});

test("the usage URL is still answered locally", async () => {
  const response = await guardExternalFetch(fetch)(CODEX_USAGE_URL);
  expect(response.status).toBe(503);
});
