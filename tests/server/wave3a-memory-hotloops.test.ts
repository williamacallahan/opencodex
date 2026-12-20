import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getUsageSummaryCacheEntry,
  resetUsageSummaryCacheForTests,
  setUsageSummaryCacheEntry,
} from "../../src/server/management/usage-summary-cache";
import {
  evictOldestThoughtSignatureReplayForBudget,
  rememberThoughtSignatureForReplay,
  resetThoughtSignatureReplayForTests,
  thoughtSignatureReplayRetainedStoreSnapshot,
} from "../../src/responses/thought-signature-replay";
import {
  evictOldestSkillsSnapshotForBudget,
  resetSkillsSnapshotCacheForTests,
  skillsSnapshotRetainedStoreSnapshot,
  snapshotSkillsCatalogInBody,
} from "../../src/server/responses/skills-snapshot";
import { PromptCacheContinuity } from "../../src/server/prompt-cache-continuity";
import { walkPromptCachePrefix } from "../../src/server/prompt-cache-prefix";
import { PromptCacheReuseLedger } from "../../src/server/prompt-cache-reuse";
import { extractAgyOpeningShape, scanAgyBody } from "../../src/server/agy-passthrough";
import { clearAuthStoreCacheForTests, getAuthStorePath, peekAuthStore } from "../../src/oauth/store";
import { getProviderRegistryEntry, PROVIDER_REGISTRY } from "../../src/providers/registry";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-wave3a-"));
  process.env.OPENCODEX_HOME = home;
  resetUsageSummaryCacheForTests();
  resetThoughtSignatureReplayForTests();
  resetSkillsSnapshotCacheForTests();
  clearAuthStoreCacheForTests();
});

afterEach(() => {
  resetUsageSummaryCacheForTests();
  resetThoughtSignatureReplayForTests();
  resetSkillsSnapshotCacheForTests();
  clearAuthStoreCacheForTests();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

describe("Wave 3A memory bounds and pruning", () => {
  test("PromptCacheReuseLedger prunes anchors older than 2x horizon relative to oldest pending send without starving", () => {
    const HORIZON = 3_600_000;
    let now = 10_000_000;
    const ledger = new PromptCacheReuseLedger(() => now);
    try {
      const s1 = ledger.observeSend({
        sendId: "s1",
        destination: "https://api.anthropic.com",
        model: "claude-test",
        account: "acct-a",
        bodyBytes: 128,
        conversation: "conv-1",
      });
      expect(ledger.confirmPrefill(s1, {
        type: "message_start",
        message: {
          id: "msg-1",
          type: "message",
          role: "assistant",
          model: "claude-test",
          usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
        },
      })).toBe(true);
      expect(ledger.resolvePrefix(s1, {
        status: "supported",
        positions: [{ digest: "d".repeat(64), tier: "system", index: 0, blockEnd: 1 }],
        breakpoints: [{ index: 0, ttl: 300_000 }],
      })).toBe(true);
      ledger.reconcileUsage(s1, { read: 0, write: 100 });
      ledger.releaseSend(s1);
      expect(ledger.memorySnapshot().count).toBe(1);
      expect(ledger.memorySnapshot().evictableBytes).toBeGreaterThan(0);

      // Advance well past 2 * 1h horizon, start a pending send that stays in flight.
      now += 3 * HORIZON;
      ledger.observeSend({
        sendId: "s-pending-1",
        destination: "https://api.anthropic.com",
        model: "claude-test",
        account: "acct-a",
        bodyBytes: 128,
        conversation: "conv-2",
      });
      // Next send runs #prune() while s-pending-1 is still pending, pruning the expired anchor.
      ledger.observeSend({
        sendId: "s-pending-2",
        destination: "https://api.anthropic.com",
        model: "claude-test",
        account: "acct-a",
        bodyBytes: 128,
        conversation: "conv-3",
      });
      expect(ledger.memorySnapshot().evictableBytes).toBe(0);
    } finally {
      ledger.close();
    }
  });

  test("PromptCacheContinuity prunes expired >2h histories on observe and supports budget eviction", () => {
    const continuity = new PromptCacheContinuity();
    const base = 1_000_000_000;
    continuity.observe({
      conversation: "old-conv",
      provider: "openai",
      account: "acct-a",
      model: "gpt-test",
      promptTokens: 500,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      startedAt: base,
      finishedAt: base + 100,
    });
    expect(continuity.memorySnapshot().count).toBe(1);

    continuity.observe({
      conversation: "fresh-conv",
      provider: "openai",
      account: "acct-a",
      model: "gpt-test",
      promptTokens: 500,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      startedAt: base + 3 * 60 * 60_000,
      finishedAt: base + 3 * 60 * 60_000 + 100,
    });
    expect(continuity.memorySnapshot().count).toBe(1);
    expect(continuity.evictOldest()).toBeGreaterThan(0);
    expect(continuity.memorySnapshot().count).toBe(0);
  });

  test("thought_signature_replay and skills_snapshot expose memory snapshots and evict oldest entries", () => {
    const scope = {
      clientThreadId: "thread-1",
      current: {
        providerName: "google",
        adapterName: "google",
        modelId: "gemini-test",
        credentialDurableIdentity: "cred-1",
      },
    };
    const r1 = rememberThoughtSignatureForReplay("call-1", "sig-alpha-1234567890", scope);
    expect(r1.result).toBe("stored");
    expect(thoughtSignatureReplayRetainedStoreSnapshot().count).toBe(1);
    expect(evictOldestThoughtSignatureReplayForBudget()).toBeGreaterThan(0);
    expect(thoughtSignatureReplayRetainedStoreSnapshot().count).toBe(0);

    const commit = snapshotSkillsCatalogInBody(
      { instructions: "<skills_instructions>hello world</skills_instructions>" },
      '["skills_catalog_snapshot_v1",null,"t1"]',
      { providers: {} } as never,
    );
    commit?.();
    expect(skillsSnapshotRetainedStoreSnapshot().count).toBe(1);
    expect(evictOldestSkillsSnapshotForBudget()).toBeGreaterThan(0);
    expect(skillsSnapshotRetainedStoreSnapshot().count).toBe(0);
  });

  test("usage-summary-cache caps entries at 32", () => {
    const now = Date.now();
    for (let i = 0; i < 40; i += 1) {
      setUsageSummaryCacheEntry(`k-${i}`, {
        revisionKey: `r-${i}`,
        identityKey: "id",
        maxReadBytes: 1024,
        overlayVersion: 0,
        timeZone: "UTC",
        expiresAt: now + 60_000,
        freshUntil: now + 60_000,
        observed: { kind: "missing" } as never,
        revisionReadAt: now + i,
        summary: {
          totalRequests: i,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalCachedInputTokens: 0,
          totalCacheWriteTokens: 0,
          totalCostUsd: 0,
          byProvider: {},
          byModel: {},
          byDay: [],
          historyTruncated: false,
          truncatedPrefixBytes: 0,
          entriesTruncated: false,
          entriesDropped: 0,
          snapshotWindowStart: null,
          snapshotWindowEnd: null,
        } as never,
      });
    }
    expect(getUsageSummaryCacheEntry("k-0")).toBeUndefined();
    expect(getUsageSummaryCacheEntry("k-7")).toBeUndefined();
    expect(getUsageSummaryCacheEntry("k-39")?.summary.totalRequests).toBe(39);
  });
});

describe("Wave 3A parser, scanner, and cache hot loops", () => {
  test("walkPromptCachePrefix handles escaped and unescaped keys/strings identically and rejects bad escapes", async () => {
    const plain = Buffer.from(JSON.stringify({
      model: "claude-test",
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "hello" }],
    }));
    const escaped = Buffer.from(
      '{"mo\\u0064el":"claude-test","system":[{"type":"text","text":"s\\u0079s","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"user","content":"hello"}]}',
    );
    const plainWalk = await walkPromptCachePrefix(plain);
    const escapedWalk = await walkPromptCachePrefix(escaped);
    expect(plainWalk.status).toBe("supported");
    expect(escapedWalk.status).toBe("supported");
    if (plainWalk.status === "supported" && escapedWalk.status === "supported") {
      expect(escapedWalk.positions.length).toBe(plainWalk.positions.length);
      expect(escapedWalk.breakpoints).toEqual(plainWalk.breakpoints);
    }
    const invalidEscape = await walkPromptCachePrefix(Buffer.from('{"model":"a\\x"}'));
    expect(invalidEscape).toEqual({ status: "unsupported", reason: "invalid_json" });
  });

  test("fused scanAgyBody openingShape matches standalone extractAgyOpeningShape and excludes monitoring", () => {
    const body = Buffer.from(JSON.stringify({
      project: "proj-1",
      model: "gemini-test",
      request: {
        labels: {
          trajectory_id: "11111111-1111-1111-1111-111111111111",
          cascade_id: "22222222-2222-2222-2222-222222222222",
          root_cascade_id: "33333333-3333-3333-3333-333333333333",
        },
        systemInstruction: { parts: [{ text: "be concise" }] },
        tools: [{ functionDeclarations: [{ name: "ping" }] }],
        contents: [
          { role: "user", parts: [{ text: "hi" }] },
          { role: "model", parts: [{ text: "yo" }] },
        ],
      },
    }));
    const fused = scanAgyBody(body, "/v1internal:streamGenerateContent", { extractModel: true, extractOpeningShape: true });
    const standalone = extractAgyOpeningShape(body, fused.agent);
    expect(fused.openingShape).toEqual(standalone);

    const monitoringBody = Buffer.from(JSON.stringify({
      requestType: "agent_monitoring",
      request: {
        contents: [{ role: "user", parts: [{ text: "check" }] }],
      },
    }));
    const monitoringScan = scanAgyBody(monitoringBody, "/v1internal:streamGenerateContent", { extractModel: true, extractOpeningShape: true });
    expect(monitoringScan.monitoring).toBe(true);
    expect(monitoringScan.openingShape).toBeUndefined();
  });

  test("peekAuthStore caches unchanged files and reflects replacements immediately", () => {
    const path = getAuthStorePath();
    writeFileSync(path, JSON.stringify({
      anthropic: {
        accounts: [{
          id: "acct-1",
          credential: { access: "tok-1", refresh: "ref-1", expires: Date.now() + 3_600_000 },
        }],
      },
    }), { mode: 0o600 });
    expect(peekAuthStore().anthropic?.accounts[0]?.id).toBe("acct-1");

    writeFileSync(path, JSON.stringify({
      anthropic: {
        accounts: [{
          id: "acct-2",
          credential: { access: "tok-2", refresh: "ref-2", expires: Date.now() + 3_600_000 },
        }],
      },
    }), { mode: 0o600 });
    expect(peekAuthStore().anthropic?.accounts[0]?.id).toBe("acct-2");
  });

  test("getProviderRegistryEntry matches PROVIDER_REGISTRY entries via O(1) map lookup", () => {
    for (const entry of PROVIDER_REGISTRY.slice(0, 10)) {
      expect(getProviderRegistryEntry(entry.id)).toBe(entry);
    }
    expect(getProviderRegistryEntry("__no_such_provider__")).toBeUndefined();
  });
});
