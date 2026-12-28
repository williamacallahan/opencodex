import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { usageLimitEvidence, usageLimitEvidenceFromBody } from "../../src/lib/usage-limit";
import { distributedKeyPhysicalFetch, recordDistributedResponseFailure } from "../../src/providers/api-key-response-ownership";
import { apiKeyPoolUsageLimit, clearKeyCooldowns } from "../../src/providers/key-failover";
import { rotatePassthroughKeyOn429 } from "../../src/server/responses/passthrough-key-rotation";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { guardOperatorLogs, KEY_FAILOVER_LINE } from "../helpers/operator-log-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "ocx-pool-usage-")); process.env.OPENCODEX_HOME = home; clearKeyCooldowns(); });
afterEach(() => {
  clearKeyCooldowns();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

const DAY = 86_400_000;
const inDays = (days: number): number => Math.floor((Date.now() + days * DAY) / 1000) * 1000;
const spent = (resetsAt: number): Response => Response.json(
  { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: resetsAt / 1000 } },
  { status: 429, headers: { "retry-after": "259200" } });
const throttled = (): Response => Response.json(
  { error: { type: "rate_limit_error", message: "Rate limit reached for requests" } }, { status: 429, headers: { "retry-after": "20" } });

function pool(): OcxConfig {
  const config = { port: 10100, defaultProvider: "p", providers: { p: {
    adapter: "openai-responses", baseUrl: "https://p.example/v1", authMode: "key", apiKey: "sk-k1", models: ["m"],
    apiKeyPool: ["k1", "k2"].map(id => ({ id, key: `sk-${id}`, addedAt: 0 })),
  } } } as unknown as OcxConfig;
  saveConfig(config);
  return config;
}

/** The native Responses lane's own rotation, fed the refusal the active key received. */
async function refuse(config: OcxConfig, response: Response): Promise<void> {
  await rotatePassthroughKeyOn429({
    config, route: { providerName: "p", provider: { ...config.providers.p! } }, response, adapterName: "openai-responses",
    parsed: { options: {}, context: { messages: [] } } as unknown as OcxParsedRequest,
    budgetSpent: () => false, refetch: async () => true,
  });
}

const verdict = (config: OcxConfig, resetsAt: number, now = Date.now()) =>
  apiKeyPoolUsageLimit("p", config.providers.p!, { resetsAt }, now);

describe("a key pool's usage limit", () => {
  guardOperatorLogs({ warn: [KEY_FAILOVER_LINE] });
  test("stays retryable while a sibling is only rate limited", async () => {
    const config = pool();
    const at = inDays(3);
    await refuse(config, throttled());
    await refuse(config, spent(at));
    expect(verdict(config, at)).toBeUndefined();
  });

  test("is dated by the first spent key to return, though each is held for minutes only", async () => {
    const config = pool();
    const [early, late] = [inDays(1), inDays(3)];
    await refuse(config, spent(early));
    await refuse(config, spent(late));
    expect(verdict(config, late)).toEqual({ resetsAt: early });
    // The mark dies with its ten-minute cooldown.
    expect(verdict(config, late, Date.now() + 11 * 60_000)).toBeUndefined();
  });

  test("records what a distributed send's refusal states", async () => {
    const config = pool();
    config.providers.p!.requestPacing = { enabled: true, keySelection: "round-robin" } as OcxProviderConfig["requestPacing"];
    const [early, late] = [inDays(1), inDays(3)];
    for (const [id, at] of [["k1", early], ["k2", late]] as const) {
      const provider = { ...config.providers.p!, apiKey: `sk-${id}`, _apiKeyAttempt: {
        entryId: id, reference: `sk-${id}`, revision: config.providers.p!.apiKeySelectionRevision, distributed: true,
      } } as OcxProviderConfig;
      const send = distributedKeyPhysicalFetch((async () => spent(at)) as unknown as typeof fetch, "p", provider, "https://p.example/v1/responses");
      const response = await send("https://p.example/v1/responses", { headers: { authorization: `Bearer sk-${id}` } });
      recordDistributedResponseFailure(response, config, "p");
      expect((await response.json() as { error: { code: string } }).error.code).toBe("usage_limit_reached");
    }
    expect(verdict(config, late)).toEqual({ resetsAt: early });
  });
});

describe("dated wordings and long waits", () => {
  const now = Date.UTC(2026, 11, 23, 22, 0, 0);
  const window = Date.UTC(2026, 11, 26, 22, 12, 34);
  const openRouter = { code: "rate_limit_error", message: "Weekly Limit Exhausted. Your limit will reset at 2026-12-26 22:12:34" };
  const clinePass = { message: "You have reached your weekly ClinePass limit. Your limit resets in 3d 2h" };

  test.each([
    ["OpenRouter", openRouter, window],
    ["ClinePass", clinePass, now + 3 * DAY + 2 * 3_600_000],
    ["a short ClinePass window", { message: "You have reached your 5-hour ClinePass limit. Your limit resets in 20m" }, now + 1_200_000],
  ] as Array<[string, Record<string, unknown>, number]>)("%s is a usage limit, sent directly or wrapped by a combo", (_name, error, resetsAt) => {
    expect(usageLimitEvidenceFromBody(429, JSON.stringify({ error }), null, now)).toEqual({ resetsAt });
    expect(usageLimitEvidence(429, { message: `Provider error 429: ${JSON.stringify({ error })}` }, null, now)).toEqual({ resetsAt });
    expect(usageLimitEvidence(400, error, null, now)).toBeUndefined();
  });

  test("a 30-day Retry-After is stated as sent, not at the header's eight-day ceiling", () => {
    const month = 30 * DAY;
    expect(usageLimitEvidence(429, { code: "usage_limit_reached" }, "2592000", now)).toEqual({ resetsAt: now + month });
    expect(usageLimitEvidence(429, { type: "rate_limit_error" }, new Date(now + month).toUTCString(), now)).toEqual({ resetsAt: now + month });
  });
});
