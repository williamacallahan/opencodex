import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { relayToUpstream, startClaudeInterceptListener } from "../../src/claude/intercept/listener";
import { createLocalInterceptCa, issueLocalInterceptLeaf } from "../../src/claude/intercept/local-ca";
import { CLAUDE_INTERCEPT_HOSTS } from "../../src/claude/intercept/connect-proxy";
import { observeRelayedClaudeUsageResponse } from "../../src/claude/intercept/runtime";
import { clearAnthropicAccountPoolState } from "../../src/oauth/anthropic-routing";
import { clearAccountQuotaCache, getCachedProviderAccountQuota } from "../../src/providers/quota/account-cache";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const HOUR = 3_600_000;
let home: TempHome;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  home = createTempHome("ocx-intercept-reset-grant-");
  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();
  writeFileSync(
    home.path("auth.json"),
    JSON.stringify({
      anthropic: {
        activeAccountId: "seat-a",
        accounts: [
          { id: "seat-a", credential: { access: "tok-seat-a", refresh: "", expires: Date.now() + 24 * HOUR, email: "a@example.test" } },
          { id: "seat-b", credential: { access: "tok-seat-b", refresh: "", expires: Date.now() + 24 * HOUR, email: "b@example.test" } },
        ],
      },
    }),
    { mode: 0o600 },
  );
});

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  clearAnthropicAccountPoolState();
  clearAccountQuotaCache();
  home.remove();
});

test("relayToUpstream passively tees /api/oauth/usage cedar_ember without touching client body or extra upstream fetches", async () => {
  const validUntil = new Date(Date.now() + 24 * HOUR).toISOString();
  const payload = {
    five_hour: { utilization: 42 },
    cedar_ember: {
      eligible: true,
      remaining_count: 2,
      total_count: 3,
      valid_until: validUntil,
      grants: [{ id: "grant-1", expires_at: validUntil, status: "available" }],
    },
  };
  let upstreamHits = 0;
  const fakeUpstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      upstreamHits += 1;
      expect(new URL(req.url).pathname).toBe("/api/oauth/usage");
      expect(new URL(req.url).search).toBe("?cedar_ember=1&skip_spend=1");
      return Response.json(payload);
    },
  });
  cleanups.push(() => fakeUpstream.stop(true));

  const seen = new Promise<void>(resolve => {
    const req = new Request(`https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1`, {
      method: "GET",
      headers: { Authorization: "Bearer tok-seat-a" },
    });
    void relayToUpstream(req, fakeUpstream.url.toString(), fetch, event => {
      expect(observeRelayedClaudeUsageResponse(event)).toBe(true);
      resolve();
    }).then(async clientResponse => {
      expect(clientResponse.status).toBe(200);
      expect(await clientResponse.json()).toEqual(payload);
    });
  });

  await seen;
  expect(upstreamHits).toBe(1);
  expect(getCachedProviderAccountQuota("anthropic", "seat-a")?.resetGrant).toMatchObject({
    eligible: true,
    remainingCount: 2,
    totalCount: 3,
    source: "intercept",
  });
  expect(getCachedProviderAccountQuota("anthropic", "seat-b")).toBeNull();
});

test("startClaudeInterceptListener tees reset_rate_limits responses passively and ignores unrecognized bearers", async () => {
  const validUntil = new Date(Date.now() + 12 * HOUR).toISOString();
  const ca = createLocalInterceptCa();
  const leaf = issueLocalInterceptLeaf(ca, CLAUDE_INTERCEPT_HOSTS);
  let upstreamHits = 0;
  const fakeUpstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      upstreamHits += 1;
      expect(req.method).toBe("POST");
      expect(new URL(req.url).pathname).toBe("/api/organizations/org-123/reset_rate_limits");
      return Response.json({
        cedar_ember: {
          eligible: false,
          ineligible_reason: "limit_recently_reset",
          remaining_count: 1,
          total_count: 3,
          valid_until: validUntil,
        },
      });
    },
  });
  cleanups.push(() => fakeUpstream.stop(true));

  let observedEvents = 0;
  const listener = startClaudeInterceptListener({
    leaf,
    upstreamBase: fakeUpstream.url.toString(),
    dispatch: async () => new Response("unexpected dispatch", { status: 500 }),
    onRelayedResponse: event => {
      observedEvents += 1;
      observeRelayedClaudeUsageResponse(event);
    },
  });
  cleanups.push(() => listener.stop(true));

  const resUnknown = await fetch(`https://127.0.0.1:${listener.port}/api/organizations/org-123/reset_rate_limits`, {
    method: "POST",
    headers: { Authorization: "Bearer unknown-token", "Content-Type": "application/json" },
    body: JSON.stringify({}),
    tls: { ca: ca.certPem, serverName: "api.anthropic.com" },
  });
  expect(resUnknown.status).toBe(200);
  await resUnknown.text();

  const resKnown = await fetch(`https://127.0.0.1:${listener.port}/api/organizations/org-123/reset_rate_limits`, {
    method: "POST",
    headers: { Authorization: "Bearer tok-seat-b", "Content-Type": "application/json" },
    body: JSON.stringify({}),
    tls: { ca: ca.certPem, serverName: "api.anthropic.com" },
  });
  expect(resKnown.status).toBe(200);
  const body = await resKnown.json() as { cedar_ember: { remaining_count: number } };
  expect(body.cedar_ember.remaining_count).toBe(1);

  for (let i = 0; i < 40 && !getCachedProviderAccountQuota("anthropic", "seat-b")?.resetGrant; i++) {
    await Bun.sleep(10);
  }
  expect(observedEvents).toBe(2);
  expect(upstreamHits).toBe(2);
  expect(getCachedProviderAccountQuota("anthropic", "seat-a")).toBeNull();
  expect(getCachedProviderAccountQuota("anthropic", "seat-b")?.resetGrant).toMatchObject({
    eligible: false,
    ineligibleReason: "limit_recently_reset",
    remainingCount: 1,
    totalCount: 3,
    source: "intercept",
  });
});
