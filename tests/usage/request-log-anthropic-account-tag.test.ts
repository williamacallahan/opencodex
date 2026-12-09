/**
 * Anthropic pool attempts carry an opaque `accountTag` (#8383): the `p<hex6>` label that
 * `formatAnthropicProviderForLog` already folds into the logged provider, as its own field on each
 * attempt and on the row. `accountLogLabel` and the per-account summaries stay exactly as before.
 * Every credential is synthetic and any real network call fails the case.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promptCacheOutcomeLine, providerReportsNativeCache } from "../../src/server/prompt-cache-outcome";
import { saveConfig } from "../../src/config";
import { clearPoolSeatReleases } from "../../src/lib/pool-seat-release";
import { anthropicRoutingFor, clearAnthropicAccountPoolState, forgetAnthropicFailoverQuorum, formatAnthropicProviderForLog, recordAnthropicAccount429 } from "../../src/oauth/anthropic-routing";
import { clearAccountQuotaCache, setCachedProviderAccountQuotaForTests } from "../../src/providers/quota";
import { getAccountSet, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { clearUpstreamHostHealth } from "../../src/codex/upstream-host-health";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleResponses } from "../../src/server/responses";
import { clearResponseStateForTests } from "../../src/responses/state";
import {
  addFinalRequestLog, getRequestLogEntries, requestLogEntryFromPersistedUsage,
  type RequestLogContext, type RequestLogEntry,
} from "../../src/server/request-log";
import { normalizeUsageEntryForTest, readUsageEntries, type PersistedUsageEntry } from "../../src/usage/log";
import { summarizeUsage } from "../../src/usage/summary";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";

let home = "";
let previousHome: string | undefined;
let originalFetch: typeof globalThis.fetch;
let unexpectedFetches = 0;
let releaseSpendHome: (() => void) | undefined;
let sent: string[] = [];
const logs = captureConsoleEachTest(["log", "info", "warn", "error"]);
// Operator log lines these tests provoke on purpose; any other line fails the test that printed it.
const EXPECTED_LOGS = [
  /^\[opencodex\] level=info event=prompt_cache\.outcome /,
  /^\[opencodex\] level=warn upstream failure request=\S+ /,
  /^\[anthropic-pool\] (\d+ on \S+; failing over to \S+|usage limit \(\d+\) on \S+; held \d+s, its sessions move on their next turn|account unavailable \(\d+\)( on \S+; held \d+s, its sessions move on their next turn|; failing over)|Fable usage limit on \S+; requests for Fable models go to another account until it resets)$/,
];
afterEach(() => { expect(unexpectedLines([...logs.lines("log"), ...logs.lines("info"), ...logs.lines("warn"), ...logs.lines("error")], EXPECTED_LOGS)).toEqual([]); });

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-account-tag-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  originalFetch = globalThis.fetch;
  unexpectedFetches = 0;
  globalThis.fetch = (async () => {
    unexpectedFetches += 1;
    throw new Error("unexpected global fetch in the Anthropic account tag test");
  }) as unknown as typeof fetch;
  clearAnthropicAccountPoolState();
  clearUpstreamHostHealth();
  forgetAnthropicFailoverQuorum();
  clearResponseStateForTests();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  try {
    expect(unexpectedFetches).toBe(0);
  } finally {
    clearAnthropicAccountPoolState();
    clearAccountQuotaCache();
    clearUpstreamHostHealth();
    forgetAnthropicFailoverQuorum();
    clearResponseStateForTests();
    globalThis.fetch = originalFetch;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (home) removeTreeWithRetry(home);
  }
});

function credential(index: number) {
  return {
    access: `synthetic-anthropic-access-${index}`,
    refresh: `synthetic-anthropic-refresh-${index}`,
    expires: Date.now() + 3_600_000,
    accountId: `synthetic-account-${index}`,
    email: `synthetic-${index}@example.test`,
    source: "oauth" as const,
  };
}

async function seed(count: number): Promise<string[]> {
  for (let index = 0; index < count; index++) await saveCredential("anthropic", credential(index));
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  forgetAnthropicFailoverQuorum();
  return ids;
}

const tagOf = (accountId: string) => formatAnthropicProviderForLog("anthropic", accountId).slice("anthropic-".length);

const MESSAGE = {
  id: "msg_fixture", type: "message", role: "assistant", model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "fixture answer" }], stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 9, output_tokens: 4 },
};

function limited(): Response {
  return Response.json({ type: "error", error: { type: "rate_limit_error", message: "fixture quota" } }, {
    status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "30" },
  });
}

/** One pooled Anthropic OAuth provider whose transport answers each send through `reply`. */
function poolConfig(reply: (send: number) => Response, native: boolean, pooled = true): OcxConfig {
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth", models: ["claude-sonnet-4-5"],
    fetch: (async (_input, init) => {
      sent.push(new Headers(init?.headers).get("authorization") ?? "");
      return reply(sent.length);
    }) as typeof fetch,
  };
  const config = {
    port: 0, defaultProvider: "anthropic", anthropicAccountPool: { enabled: pooled }, providers: { anthropic: provider },
    ...(native ? { protocols: { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } } } : {}),
  } as OcxConfig;
  saveConfig(config);
  return config;
}

async function sendNative(config: OcxConfig): Promise<RequestLogEntry> {
  const requestId = `account-tag-native-${crypto.randomUUID()}`;
  const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", max_tokens: 64, stream: false,
      messages: [{ role: "user", content: "fixture question" }] }),
  }), config, { model: "", provider: "" }, { requestId, start: Date.now() });
  expect(response.status).toBe(200);
  await response.text();
  const rows = getRequestLogEntries().filter(entry => entry.requestId === requestId);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.protocolTrace?.mode).toBe("native");
  return rows[0]!;
}

async function sendTranslated(config: OcxConfig): Promise<RequestLogEntry> {
  const requestId = `account-tag-translated-${crypto.randomUUID()}`;
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const start = Date.now();
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false }),
  }), config, logCtx);
  expect(response.status).toBe(200);
  await response.text();
  const rows: RequestLogEntry[] = [];
  addFinalRequestLog(requestId, start, logCtx, response.status, undefined, row => rows.push(row));
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

function expectNoIdentityLeak(row: unknown, ids: readonly string[]): void {
  const serialized = JSON.stringify(row);
  for (const id of ids) expect(serialized).not.toContain(id);
  expect(serialized).not.toContain("synthetic-account-");
  expect(serialized).not.toContain("synthetic-anthropic-");
  expect(serialized).not.toContain("@example.test");
}

describe("Anthropic pool attempts carry the served account's tag", () => {
  for (const [path, native] of [["native Messages", true], ["translated Responses", false]] as const) {
    test(`${path}: a single attempt carries the account tag on the attempt and the row`, async () => {
      const ids = await seed(1);
      const row = await (native ? sendNative : sendTranslated)(poolConfig(() => Response.json(MESSAGE), native));
      expect(row.attempts).toHaveLength(1);
      expect(row.attempts![0]!.accountTag).toBe(tagOf(ids[0]!));
      expect(row.accountTag).toBe(tagOf(ids[0]!));
      // The provider label still carries the same p-label: the tag adds no new identifier.
      expect(row.provider).toBe(`anthropic-${tagOf(ids[0]!)}`);
      expect(row.accountLogLabel).toBeUndefined();
      expect(row.attempts![0]!.accountLogLabel).toBeUndefined();
      expectNoIdentityLeak(row, ids);
    });

    test(`${path}: a failover attempt carries the second account's tag`, async () => {
      const ids = await seed(2);
      const row = await (native ? sendNative : sendTranslated)(poolConfig(send => send === 1 ? limited() : Response.json(MESSAGE), native));
      expect(sent).toEqual([`Bearer ${credential(0).access}`, `Bearer ${credential(1).access}`]);
      expect(row.attempts?.map(attempt => attempt.status)).toEqual([429, 200]);
      expect(row.attempts?.map(attempt => attempt.accountTag)).toEqual([tagOf(ids[0]!), tagOf(ids[1]!)]);
      expect(tagOf(ids[0]!)).not.toBe(tagOf(ids[1]!));
      expect(row.attempts?.map(attempt => attempt.provider)).toEqual(ids.map(id => `anthropic-${tagOf(id)}`));
      expect(row.accountTag).toBe(tagOf(ids[1]!));
      expect(row.attempts?.map(attempt => attempt.accountLogLabel)).toEqual([undefined, undefined]);
      expectNoIdentityLeak(row, ids);
      if (native) {
        // The native row is persisted by the default writer; the tag survives usage.jsonl and hydration.
        const persisted = readUsageEntries().filter(entry => entry.requestId === row.requestId);
        expect(persisted).toHaveLength(1);
        expect(persisted[0]!.accountTag).toBe(tagOf(ids[1]!));
        expect(persisted[0]!.attempts?.map(attempt => attempt.accountTag)).toEqual([tagOf(ids[0]!), tagOf(ids[1]!)]);
        expectNoIdentityLeak(persisted[0], ids);
        const hydrated = requestLogEntryFromPersistedUsage(persisted[0]!);
        expect(hydrated.accountTag).toBe(tagOf(ids[1]!));
        expect(hydrated.attempts?.map(attempt => attempt.accountTag)).toEqual([tagOf(ids[0]!), tagOf(ids[1]!)]);
      }
    });
  }
});

test("translated Responses with the pool off logs no p-label, so it carries no tag", async () => {
  const ids = await seed(1);
  const row = await sendTranslated(poolConfig(() => Response.json(MESSAGE), false, false));
  // Nothing is minted: without the account-qualified provider there is no label to reuse.
  expect(row.provider).toBe("anthropic");
  expect(row.attempts?.map(attempt => attempt.provider)).toEqual(["anthropic"]);
  expect(Object.hasOwn(row, "accountTag")).toBe(false);
  expect(Object.hasOwn(row.attempts![0]!, "accountTag")).toBe(false);
  expectNoIdentityLeak(row, ids);
});

describe("persisted account tags", () => {
  const attempt = (accountTag: unknown) => ({
    ordinal: 1, provider: "anthropic-p2e22d0", model: "claude-sonnet-4-5", adapter: "anthropic", status: 200,
    durationMs: 1, sendCount: 1, recoveryKinds: [], usageStatus: "reported" as const,
    usage: { inputTokens: 9, outputTokens: 4 }, accountTag,
  });
  const entry = (accountTag: unknown): PersistedUsageEntry => ({
    requestId: "persisted-tag", timestamp: 1_000, provider: "anthropic-p2e22d0", model: "claude-sonnet-4-5",
    status: 200, durationMs: 1, usageStatus: "reported", usage: { inputTokens: 9, outputTokens: 4 },
    accountTag, attempts: [attempt(accountTag)],
  } as unknown as PersistedUsageEntry);

  test("a well-formed p-label survives normalization and hydration", () => {
    const normalized = normalizeUsageEntryForTest(entry("p2e22d0"));
    expect(normalized.accountTag).toBe("p2e22d0");
    expect(normalized.attempts?.[0]?.accountTag).toBe("p2e22d0");
    const hydrated = requestLogEntryFromPersistedUsage(entry("p2e22d0"));
    expect(hydrated.accountTag).toBe("p2e22d0");
    expect(hydrated.attempts?.[0]?.accountTag).toBe("p2e22d0");
  });

  test.each([
    "main", "o2e22d0", "P2E22D0", "p2e22d", "p2e22d0f", " p2e22d0", "k" + "0".repeat(32),
    "someone@example.test", "synthetic-account-0", 42, null, { tag: "p2e22d0" },
  ])("a malformed persisted tag %p is dropped", value => {
    const normalized = normalizeUsageEntryForTest(entry(value));
    expect(Object.hasOwn(normalized, "accountTag")).toBe(false);
    expect(Object.hasOwn(normalized.attempts![0]!, "accountTag")).toBe(false);
    const hydrated = requestLogEntryFromPersistedUsage(entry(value));
    expect(Object.hasOwn(hydrated, "accountTag")).toBe(false);
    expect(Object.hasOwn(hydrated.attempts![0]!, "accountTag")).toBe(false);
  });

  test("per-account usage summaries ignore the tag", () => {
    const strip = (value: PersistedUsageEntry): PersistedUsageEntry => {
      const { accountTag: _row, ...rest } = value as PersistedUsageEntry & { accountTag?: unknown };
      return { ...rest, attempts: rest.attempts?.map(({ accountTag: _attempt, ...attemptRest }) => attemptRest) } as PersistedUsageEntry;
    };
    const tagged = [normalizeUsageEntryForTest(entry("p2e22d0"))];
    expect(tagged[0]!.accountTag).toBe("p2e22d0");
    for (const surface of ["all", "codex"] as const) {
      expect(summarizeUsage(tagged, "all", 2_000, surface)).toEqual(summarizeUsage(tagged.map(strip), "all", 2_000, surface));
    }
  });
});

describe("Anthropic account-move prompt_cache.outcome attribution", () => {
  const CACHEABLE_MESSAGE = {
    ...MESSAGE,
    usage: { input_tokens: 2_048, cache_creation_input_tokens: 1_500, cache_read_input_tokens: 500, output_tokens: 8 },
  };
  const outcomeLinesFor = async (run: () => Promise<void>): Promise<string[]> => {
    const seen = logs.lines("info").length;
    await run();
    return logs.lines("info").slice(seen).filter(text => text.includes("event=prompt_cache.outcome"));
  };

  for (const [path, native] of [["native Messages", true], ["translated Responses", false]] as const) {
    test(`${path}: transient detour and return home report pool_transient_detour rather than credential_changed`, async () => {
      clearPoolSeatReleases();
      const ids = await seed(2);
      const sessionId = `anthropic-detour-${native ? "native" : "translated"}-${crypto.randomUUID()}`;
      let phase: "warm" | "overload" | "recovered" = "warm";
      const config = poolConfig(sendCount => {
        if (phase === "overload" && sendCount === 2) {
          return native
            ? new Response(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), {
              status: 529, headers: { "content-type": "application/json" },
            })
            : new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Rate limit" } }), {
              status: 429, headers: { "content-type": "application/json", "retry-after": "2", "anthropic-ratelimit-unified-status": "allowed" },
            });
        }
        return Response.json(CACHEABLE_MESSAGE);
      }, native);
      const runTurn = async () => {
        await Bun.sleep(3);
        if (native) {
          const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
            method: "POST", headers: { "content-type": "application/json", "x-session-id": sessionId },
            body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", max_tokens: 64, stream: false,
              messages: [{ role: "user", content: "fixture question" }] }),
          }), config, { model: "", provider: "" }, { requestId: `attr-n-${crypto.randomUUID()}`, start: Date.now() });
          expect(response.status).toBe(200);
          await response.text();
          return undefined;
        }
        const logCtx: RequestLogContext = { model: "", provider: "" };
        const start = Date.now();
        const response = await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST", headers: { "content-type": "application/json", session_id: sessionId },
          body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false }),
        }), config, logCtx);
        expect(response.status).toBe(200);
        await response.text();
        // Translated Responses sets logCtx.poolMove / returnedFromTransientDetourAccount; feed logCtx into outcome evaluation.
        const finishedAt = Date.now();
        return promptCacheOutcomeLine({
          provider: logCtx.provider,
          requestedModel: "anthropic/claude-sonnet-4-5",
          servedModel: "claude-sonnet-4-5",
          nativeCacheWire: providerReportsNativeCache(logCtx.provider, "anthropic", logCtx.nativeCacheProvider, logCtx.sentProvider),
          usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
          usageStatus: "reported",
          wireParsed: true,
          succeeded: true,
          startedAt: start,
          finishedAt,
          conversationId: sessionId,
        }, { ...logCtx, cacheHistoryModel: "claude-sonnet-4-5" });
      };

      const translatedLines: string[] = [];
      const nativeLines = await outcomeLinesFor(async () => {
        const line1 = await runTurn(); // Turn 1 on seat A
        if (line1) translatedLines.push(line1);
        phase = "overload";
        const line2 = await runTurn(); // Turn 2 hits upstream 529 / transient 429 on seat A -> inline detour to seat B (200)
        if (line2) translatedLines.push(line2);
        if (!native) {
          const { clearAllAnthropicRatePauses } = await import("../../src/oauth/anthropic-rate-limit-policy");
          clearAllAnthropicRatePauses();
        }
        phase = "recovered";
        const line3 = await runTurn(); // Turn 3 returns home to seat A
        if (line3) translatedLines.push(line3);
      });

      const lines = native ? nativeLines : translatedLines;
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain(`provider_id=${formatAnthropicProviderForLog("anthropic", ids[1])}`);
      expect(lines[1]).toContain("reuse_expectation=moved");
      expect(lines[1]).toContain("account_move_cause=pool_transient_detour");
      expect(lines[2]).toContain(`provider_id=${formatAnthropicProviderForLog("anthropic", ids[0])}`);
      expect(lines[2]).toContain("reuse_expectation=moved");
      expect(lines[2]).toContain("account_move_cause=pool_transient_detour");
    });

    test(`${path}: shared-quota 429 attributes pool_usage_limit while 403 refusal stays credential_changed`, async () => {
      clearPoolSeatReleases();
      const ids = await seed(2);
      const sessionQuota = `anthropic-quota-${native ? "native" : "translated"}-${crypto.randomUUID()}`;
      let mode: "ok" | "429" | "403" = "ok";
      const config = poolConfig(sendCount => {
        if (mode === "429" && sendCount === 2) return limited();
        if (mode === "403" && sendCount === 4) {
          return Response.json({
            type: "error",
            error: { type: "permission_error", code: "oauth_not_allowed_for_organization", message: "OAuth authentication is currently not allowed for this organization." },
          }, { status: 403 });
        }
        return Response.json(CACHEABLE_MESSAGE);
      }, native);
      const runWithSession = async (session: string) => {
        await Bun.sleep(3);
        if (native) {
          const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
            method: "POST", headers: { "content-type": "application/json", "x-session-id": session },
            body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", max_tokens: 64, stream: false,
              messages: [{ role: "user", content: "fixture question" }] }),
          }), config, { model: "", provider: "" }, { requestId: `quota-n-${crypto.randomUUID()}`, start: Date.now() });
          expect(response.status).toBe(200);
          await response.text();
          return undefined;
        }
        const logCtx: RequestLogContext = { model: "", provider: "" };
        const start = Date.now();
        const response = await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST", headers: { "content-type": "application/json", session_id: session },
          body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false }),
        }), config, logCtx);
        expect(response.status).toBe(200);
        await response.text();
        return promptCacheOutcomeLine({
          provider: logCtx.provider,
          requestedModel: "anthropic/claude-sonnet-4-5",
          servedModel: "claude-sonnet-4-5",
          nativeCacheWire: providerReportsNativeCache(logCtx.provider, "anthropic", logCtx.nativeCacheProvider, logCtx.sentProvider),
          usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
          usageStatus: "reported",
          wireParsed: true,
          succeeded: true,
          startedAt: start,
          finishedAt: Date.now(),
          conversationId: session,
        }, { ...logCtx, cacheHistoryModel: "claude-sonnet-4-5" });
      };

      const translatedLines: string[] = [];
      const nativeLines = await outcomeLinesFor(async () => {
        const line1 = await runWithSession(sessionQuota); // Turn 1 on seat A
        if (line1) translatedLines.push(line1);
        mode = "429";
        const line2 = await runWithSession(sessionQuota); // Turn 2 429 on seat A -> seat B
        if (line2) translatedLines.push(line2);
        anthropicRoutingFor("anthropic").clearAnthropicAccountCooldown(ids[0]!);
        mode = "403";
        const line3 = await runWithSession(sessionQuota); // Turn 3 bound on seat B -> 403 -> moves to seat A
        if (line3) translatedLines.push(line3);
      });

      const lines = native ? nativeLines : translatedLines;
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain("account_move_cause=pool_usage_limit");
      expect(lines[2]).toContain("account_move_cause=credential_changed");
    });
  }

  test("translated Responses with pool disabled: reactive 429 failover still attributes pool_usage_limit", async () => {
    clearPoolSeatReleases();
    const ids = await seed(2);
    const session = `anthropic-reactive-pool-off-${crypto.randomUUID()}`;
    const config = poolConfig(sendCount => sendCount === 2 ? limited() : Response.json(CACHEABLE_MESSAGE), false, false);
    const runTurn = async () => {
      await Bun.sleep(3);
      const logCtx: RequestLogContext = { model: "", provider: "" };
      const start = Date.now();
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", session_id: session },
        body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false }),
      }), config, logCtx);
      expect(response.status).toBe(200);
      await response.text();
      return promptCacheOutcomeLine({
        provider: logCtx.provider,
        requestedModel: "anthropic/claude-sonnet-4-5",
        servedModel: "claude-sonnet-4-5",
        nativeCacheWire: providerReportsNativeCache(logCtx.provider, "anthropic", logCtx.nativeCacheProvider, logCtx.sentProvider),
        usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
        usageStatus: "reported",
        wireParsed: true,
        succeeded: true,
        startedAt: start,
        finishedAt: Date.now(),
        conversationId: session,
      }, { ...logCtx, cacheHistoryModel: "claude-sonnet-4-5" });
    };

    const line1 = await runTurn();
    const line2 = await runTurn();
    expect(line1).toContain("provider_id=anthropic");
    expect(line2).toContain(`provider_id=${formatAnthropicProviderForLog("anthropic", ids[1])}`);
    expect(line2).toContain("reuse_expectation=moved");
    expect(line2).toContain("account_move_cause=pool_usage_limit");
  });

  test("native Messages: upstream 429 family-quota (7d_oi) attributes pool_usage_limit end-to-end", async () => {
    clearPoolSeatReleases();
    await seed(2);
    const session = `anthropic-family-quota-${crypto.randomUUID()}`;
    const config = poolConfig(sendCount => sendCount === 2
      ? Response.json({ type: "error", error: { type: "rate_limit_error", message: "family exhausted" } }, {
        status: 429, headers: { "anthropic-ratelimit-unified-7d_oi-status": "rejected", "retry-after": "30" },
      })
      : Response.json(CACHEABLE_MESSAGE), true);
    const send = async () => {
      await Bun.sleep(3);
      const res = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json", "x-session-id": session },
        body: JSON.stringify({ model: "anthropic/claude-fable-5-2", max_tokens: 64, stream: false,
          messages: [{ role: "user", content: "fixture question" }] }),
      }), config, { model: "", provider: "" }, { requestId: `fam-${crypto.randomUUID()}`, start: Date.now() });
      expect(res.status).toBe(200);
      await res.text();
    };
    const lines = await outcomeLinesFor(async () => { await send(); await send(); });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("account_move_cause=pool_usage_limit");
  });

  test("classifyAnthropicRecoveryOutcome handles family-quota, synthesized retry-after, and retriesSameAccount provenance", async () => {
    const ids = await seed(2);
    const routing = anthropicRoutingFor("anthropic");
    const { classifyAnthropicRecoveryOutcome, applyAnthropicRecoveryAttribution } = await import("../../src/server/request-log");
    const { resolveNativeOAuthBindingForInstance } = await import("../../src/server/messages-native-oauth");
    const { captureOAuthAccountSelection } = await import("../../src/oauth/store");

    const okAdm = routing.anthropicAdmissionFor(ids[0]!, Date.now(), "claude-sonnet-4-5");
    expect(classifyAnthropicRecoveryOutcome(okAdm, 429, new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "rejected" })).cause).toBe("pool_usage_limit");
    expect(classifyAnthropicRecoveryOutcome(okAdm, 429, new Headers({ "retry-after": "2" })).cause).toBe("pool_transient_detour");

    const logTarget: { affinity?: "reused" | "detour" | "new_bind" | "unbound" | "rebound"; affinityReason?: "healthy" | "transient" | "no_conversation" | "quota_headroom" | "quota_refusal" | "unusable"; returnedFromTransientDetourAccount?: string; poolMove?: { from: string; to: string; cause: "pool_usage_limit" | "pool_transient_detour" } } = {
      returnedFromTransientDetourAccount: formatAnthropicProviderForLog("anthropic", ids[1]!),
    };
    applyAnthropicRecoveryAttribution(
      logTarget, "anthropic", logTarget.returnedFromTransientDetourAccount, ids[1]!,
      { cause: "pool_usage_limit", affinity: "rebound", affinityReason: "quota_refusal" },
    );
    expect(logTarget.returnedFromTransientDetourAccount).toBeUndefined();
    expect(logTarget.poolMove).toBeUndefined();

    applyAnthropicRecoveryAttribution(
      logTarget, "anthropic", formatAnthropicProviderForLog("anthropic", ids[1]!), ids[0]!,
      { cause: "pool_usage_limit", affinity: "rebound", affinityReason: "quota_refusal" },
    );
    expect(logTarget.poolMove).toEqual({
      from: formatAnthropicProviderForLog("anthropic", ids[1]!),
      to: formatAnthropicProviderForLog("anthropic", ids[0]!),
      cause: "pool_usage_limit",
    });

    const config = poolConfig(() => Response.json(CACHEABLE_MESSAGE), true);
    const preserved = await resolveNativeOAuthBindingForInstance("anthropic", config, {
      sessionKey: `same-retry-${crypto.randomUUID()}`,
      model: "claude-sonnet-4-5",
      candidateAccountId: ids[0]!,
      previousAccountId: ids[0]!,
      previousAffinityMove: "reused",
      previousAffinityReason: "healthy",
      previousPoolMove: { fromAccountId: ids[1]!, cause: "pool_transient_detour" },
      expectedRecoverySelection: captureOAuthAccountSelection("anthropic"),
      expectedRecoveryRouteDecision: null,
    });
    expect(preserved.sameAccountRetry).toBe(true);
    expect(preserved.affinityMove).toBe("reused");
    expect(preserved.poolMove).toEqual({ fromAccountId: ids[1]!, cause: "pool_transient_detour" });
  });

  test("translated Responses refreshDispatchAdapter re-commits non-detour move with intent=place", async () => {
    clearPoolSeatReleases();
    const ids = await seed(2);
    const session = `anthropic-refresh-place-${crypto.randomUUID()}`;
    let holdFirst!: () => void;
    const firstEntered = new Promise<void>(resolve => { holdFirst = resolve; });
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const config = poolConfig(() => Response.json(CACHEABLE_MESSAGE), false);
    config.providers.anthropic!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    const origFetch = config.providers.anthropic!.fetch!;
    let call = 0;
    config.providers.anthropic!.fetch = (async (input, init) => {
      call++;
      if (call === 2) {
        holdFirst();
        await gate;
        return limited();
      }
      return origFetch(input, init);
    }) as typeof fetch;
    saveConfig(config);

    // Warm session onto seat A first.
    const r1 = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: session },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "turn 1", stream: false }),
    }), config, { model: "", provider: "" });
    expect(r1.status).toBe(200);
    await r1.text();

    // Concurrent request triggers 429 on seat A while session queued request waits on dispatchGate -> refreshDispatchAdapter commits B as "place".
    const reqA = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: `other-${crypto.randomUUID()}` },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "other", stream: false }),
    }), config, { model: "", provider: "" });
    await firstEntered;

    const queuedLogCtx: RequestLogContext = { model: "", provider: "" };
    const reqQueued = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: session },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "turn 2", stream: false }),
    }), config, queuedLogCtx);
    await Bun.sleep(20);
    releaseFirst();

    const [resA, resQueued] = await Promise.all([reqA, reqQueued]);
    expect(resA.status).toBe(200);
    expect(resQueued.status).toBe(200);
    await resA.text();
    await resQueued.text();
    expect(queuedLogCtx.provider).toBe(formatAnthropicProviderForLog("anthropic", ids[1]!));
    // Verify affinity moved cleanly onto seat B ("place") even if seat A is uncooled afterwards.
    anthropicRoutingFor("anthropic").clearAnthropicAccountCooldown(ids[0]!);
    expect(anthropicRoutingFor("anthropic").resolveAnthropicAccountForSession(session, config, Date.now(), null, "claude-sonnet-4-5")).toMatchObject({
      accountId: ids[1]!,
      reason: "affinity",
    });
  });

  test("post-failover refreshDispatchAdapter preserves recovery poolMove and affinityReason instead of clobbering with healthy", async () => {
    clearPoolSeatReleases();
    const ids = await seed(3);
    const session = `anthropic-post-failover-refresh-${crypto.randomUUID()}`;
    let holdReq2Send1!: () => void;
    const req2Send1Entered = new Promise<void>(resolve => { holdReq2Send1 = resolve; });
    let releaseReq2Send1!: () => void;
    const req2Send1Gate = new Promise<void>(resolve => { releaseReq2Send1 = resolve; });
    let holdBlocker!: () => void;
    const blockerEntered = new Promise<void>(resolve => { holdBlocker = resolve; });
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve; });

    const config = poolConfig(() => Response.json(CACHEABLE_MESSAGE), false);
    config.providers.anthropic!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    const origFetch = config.providers.anthropic!.fetch!;
    let call = 0;
    config.providers.anthropic!.fetch = (async (input, init) => {
      call++;
      if (call === 2) {
        holdReq2Send1();
        await req2Send1Gate;
        return limited(); // req2 fails 429 on seat A -> rotates A -> B (anthropicPoolFailovers = 1)
      }
      if (call === 3) {
        holdBlocker();
        await blockerGate;
        return limited(); // blocker fails 429 on seat B -> cools B so req2 wakes into refreshDispatchAdapter (B -> C)
      }
      return origFetch(input, init);
    }) as typeof fetch;
    saveConfig(config);

    // Warm session onto seat A.
    const r1LogCtx: RequestLogContext = { model: "", provider: "" };
    const r1Start = Date.now();
    const r1 = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: session },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "turn 1", stream: false }),
    }), config, r1LogCtx);
    expect(r1.status).toBe(200);
    await r1.text();
    promptCacheOutcomeLine({
      provider: r1LogCtx.provider,
      requestedModel: "anthropic/claude-sonnet-4-5",
      servedModel: "claude-sonnet-4-5",
      nativeCacheWire: true,
      usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
      usageStatus: "reported", wireParsed: true, succeeded: true,
      startedAt: r1Start, finishedAt: Date.now(), conversationId: session,
    }, { ...r1LogCtx, cacheHistoryModel: "claude-sonnet-4-5" });

    const req2LogCtx: RequestLogContext = { model: "", provider: "" };
    const req2Start = Date.now();
    const req2 = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: session },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "turn 2", stream: false }),
    }), config, req2LogCtx);
    await req2Send1Entered;

    // Queue blocker behind req2's send 1 so blocker acquires the single slot next while req2 rotates A -> B and queues on rebuildAndRefetch.
    const blocker = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", session_id: `blocker-${crypto.randomUUID()}` },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "blocker", stream: false }),
    }), config, { model: "", provider: "" });
    await Bun.sleep(15);
    releaseReq2Send1();

    await blockerEntered;
    await Bun.sleep(15);
    releaseBlocker();

    const [res2, resBlocker] = await Promise.all([req2, blocker]);
    expect(res2.status).toBe(200);
    expect(resBlocker.status).toBe(200);
    await res2.text();
    await resBlocker.text();

    const pA = formatAnthropicProviderForLog("anthropic", ids[0]!);
    const pC = formatAnthropicProviderForLog("anthropic", ids[2]!);
    expect(req2LogCtx.provider).toBe(pC);
    expect(req2LogCtx.affinity).toBe("rebound");
    expect(req2LogCtx.affinityReason).toBe("quota_refusal");
    expect(req2LogCtx.poolMove).toEqual({ from: pA, to: pC, cause: "pool_usage_limit" });

    const outcome = promptCacheOutcomeLine({
      provider: req2LogCtx.provider,
      requestedModel: "anthropic/claude-sonnet-4-5",
      servedModel: "claude-sonnet-4-5",
      nativeCacheWire: true,
      usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
      usageStatus: "reported", wireParsed: true, succeeded: true,
      startedAt: req2Start, finishedAt: Date.now(), conversationId: session,
    }, { ...req2LogCtx, cacheHistoryModel: "claude-sonnet-4-5" });
    expect(outcome).toContain("account_move_cause=pool_usage_limit");
    expect(outcome).toContain("reuse_expectation=moved");
  });

  test("native Messages: subagents retire 429-cooled Fable family seat to pool_usage_limit and pin sibling without touching base affinity", async () => {
    clearPoolSeatReleases();
    const ids = await seed(3);
    const [a, b, c] = [ids[0]!, ids[1]!, ids[2]!];
    const pA = formatAnthropicProviderForLog("anthropic", a);
    const session = `claude-fable-subagent-${crypto.randomUUID()}`;
    const config = poolConfig(() => Response.json(MESSAGE), true);
    config.anthropicAccountPool = { enabled: true, autoSwitchThreshold: 80, strategy: "fill-first", stickyLimit: 1 };
    config.providers.anthropic!.models = ["claude-sonnet-4-5", "claude-fable-5-2"];
    saveConfig(config);
    setCachedProviderAccountQuotaForTests("anthropic", a, {
      fiveHourPercent: 20, weeklyPercent: 20, customWindows: [{ label: "Fable", scope: "model", percent: 100 }],
    });
    setCachedProviderAccountQuotaForTests("anthropic", b, { fiveHourPercent: 25, weeklyPercent: 25 });
    setCachedProviderAccountQuotaForTests("anthropic", c, { fiveHourPercent: 10, weeklyPercent: 10 });

    const callTurn = async (modelId: string, agentId?: string) => {
      const logCtx: RequestLogContext = { model: "", provider: "" };
      const start = Date.now();
      const res = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "claude-cli/2.1.0",
          "x-claude-code-session-id": session,
          ...(agentId ? { "x-claude-code-agent-id": agentId } : {}),
        },
        body: JSON.stringify({ model: modelId, max_tokens: 64, stream: false, messages: [{ role: "user", content: "turn" }] }),
      }), config, logCtx, { requestId: crypto.randomUUID(), start });
      expect(res.status).toBe(200);
      await res.text();
      return { logCtx, start, end: Date.now() };
    };

    // Main loop establishes Sonnet affinity on `a`; subagent-0 establishes Fable family affinity on `firstFable`.
    const mainSonnet = await callTurn("claude-sonnet-4-5");
    expect(mainSonnet.logCtx.provider).toBe(pA);
    const mainFable = await callTurn("claude-fable-5-2", "sub-agent-0");
    const firstFable = ids.find(id => formatAnthropicProviderForLog("anthropic", id) === mainFable.logCtx.provider)!;
    const secondFable = ids.find(id => id !== a && id !== firstFable)!;
    const [pFirstFable, pSecondFable] = [
      formatAnthropicProviderForLog("anthropic", firstFable),
      formatAnthropicProviderForLog("anthropic", secondFable),
    ];
    expect(firstFable).not.toBe(a);

    // Seat `firstFable` hits a 429 usage limit before subagent-1 runs.
    expect(recordAnthropicAccount429(config, firstFable, "120", Date.now(), new Headers({ "anthropic-ratelimit-unified-5h-status": "rejected" }))).toBe(true);

    // Subagent-1 detours to `secondFable` and pins `secondFable` in familyRows, carrying pool_usage_limit.
    const sub1 = await callTurn("claude-fable-5-2", "sub-agent-1");
    expect(sub1.logCtx.provider).toBe(pSecondFable);
    expect(sub1.logCtx.affinity).toBe("detour");
    expect(sub1.logCtx.affinityReason).toBe("quota_headroom");
    expect(sub1.logCtx.poolMove?.cause).toBe("pool_usage_limit");
    expect(sub1.logCtx.poolMove?.to).toBe(pSecondFable);

    // Even when prompt_cache.outcome compares against a predecessor on `firstFable`, cause must be pool_usage_limit (never pool_transient_detour).
    promptCacheOutcomeLine({
      provider: pFirstFable, requestedModel: "claude-fable-5-2", servedModel: "claude-fable-5-2", nativeCacheWire: true,
      usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
      usageStatus: "reported", wireParsed: true, succeeded: true, startedAt: sub1.start - 500, finishedAt: sub1.start - 200,
      conversationId: session,
    }, { ...mainFable.logCtx, claudeRequestShape: sub1.logCtx.claudeRequestShape, provider: pFirstFable, cacheHistoryModel: "claude-fable-5-2" });
    const sub1Outcome = promptCacheOutcomeLine({
      provider: sub1.logCtx.provider, requestedModel: "claude-fable-5-2", servedModel: "claude-fable-5-2", nativeCacheWire: true,
      usage: { inputTokens: 2_048, cacheCreationInputTokens: 1_500, cacheReadInputTokens: 500, outputTokens: 8 },
      usageStatus: "reported", wireParsed: true, succeeded: true, startedAt: sub1.start, finishedAt: sub1.end,
      conversationId: session,
    }, { ...sub1.logCtx, cacheHistoryModel: "claude-fable-5-2" });
    expect(sub1Outcome).toContain("account_move_cause=pool_usage_limit");
    expect(sub1Outcome).not.toContain("pool_transient_detour");

    // Sibling subagent-2 hits `secondFable` directly as reused, while main Sonnet remains bound on `a`.
    const sub2 = await callTurn("claude-fable-5-2", "sub-agent-2");
    expect(sub2.logCtx.provider).toBe(pSecondFable);
    expect(sub2.logCtx.affinity).toBe("reused");
    expect(sub2.logCtx.poolMove).toBeUndefined();
    const mainSonnetAfter = await callTurn("claude-sonnet-4-5");
    expect(mainSonnetAfter.logCtx.provider).toBe(pA);
    expect(mainSonnetAfter.logCtx.affinity).toBe("reused");
  });
});

