/**
 * Routing health reads two bounded windows from the request-history index: the newest direct parents
 * for a candidate, and the newest attempts other parents sent to it. These cases pin the evidence
 * each window produces, including the scoring rule that a parent without a matching attempt never
 * uses up a place in the other-parent window.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendUsageEntry, resetUsageReadCacheForTests, type PersistedUsageAttempt, type PersistedUsageEntry } from "../../src/usage/log";
import { closeRequestHistoryIndex, requestHistoryDb } from "../../src/routing/history/indexer";
import {
  clearHealthHistoryCacheForTests,
  healthEvidenceForCandidate,
  HEALTH_MAX_SAMPLES,
  HEALTH_WINDOW_MS,
  OTHER_PARENT_HEALTH_SQL,
} from "../../src/routing/health";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";
let previousHome: string | undefined;
const NOW = Date.now();

function attempt(provider: string, model: string, status: number, ordinal: number): PersistedUsageAttempt {
  return {
    ordinal, provider, model, adapter: "openai-chat", status, durationMs: 100 * ordinal, sendCount: 1,
    recoveryKinds: [], usageStatus: "unreported",
  };
}

function parent(requestId: string, timestamp: number, overrides: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return {
    requestId, timestamp, provider: "t", model: "t1", status: 200, durationMs: 50, usageStatus: "reported", ...overrides,
  };
}

/** A failover whose own target is `t/t1` and whose attempts are `sent`, in order. */
function failover(requestId: string, timestamp: number, sent: PersistedUsageAttempt[], overrides: Partial<PersistedUsageEntry> = {}) {
  return parent(requestId, timestamp, { attempts: sent, ...overrides });
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-health-windows-"));
  process.env.OPENCODEX_HOME = testDir;
  resetUsageReadCacheForTests();
  clearHealthHistoryCacheForTests();
  closeRequestHistoryIndex();
});

afterEach(() => {
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
});

describe("routing health windows", () => {
  test("an older real attempt is found behind many newer parents that only mention its provider and model", async () => {
    // Each newer parent names provider `a` (on model `y`) and model `x` (on provider `b`) but never `a/x`.
    for (let index = 0; index < HEALTH_MAX_SAMPLES + 20; index++) {
      appendUsageEntry(failover(`mention-${index}`, NOW - 1_000 - index, [
        attempt("a", "y", 200, 1), attempt("b", "x", 200, 2), attempt("t", "t1", 200, 3),
      ]));
    }
    appendUsageEntry(failover("real", NOW - 600_000, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)]));

    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(1);
    expect(evidence.failures).toBe(1);
    expect(evidence.successRate).toBe(0);
  });

  test("the direct window counts 100 parents and the other window 100 attempts, not parents", async () => {
    // Each other-parent has three attempts to the candidate: 100 parents would give 300 samples.
    for (let index = 0; index < HEALTH_MAX_SAMPLES + 30; index++) {
      appendUsageEntry(parent(`direct-${index}`, NOW - 10_000 - index, { provider: "a", model: "x" }));
      appendUsageEntry(failover(`other-${index}`, NOW - 10_000 - index, [
        attempt("a", "x", 503, 1), attempt("a", "x", 503, 2), attempt("a", "x", 503, 3), attempt("t", "t1", 200, 4),
      ]));
    }
    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(HEALTH_MAX_SAMPLES * 2);
    expect(evidence.successRate).toBeCloseTo(0.5, 1);
  });

  test("a candidate's own-target attempts never push other-parent attempts out of reach", async () => {
    // 300 newer parents of the candidate itself, each with an own-target attempt row.
    for (let index = 0; index < 300; index++) {
      appendUsageEntry(parent(`own-${index}`, NOW - 1_000 - index, {
        provider: "a", model: "x", attempts: [attempt("a", "x", 200, 1), attempt("b", "y", 200, 2)],
      }));
    }
    for (let index = 0; index < 5; index++) {
      appendUsageEntry(failover(`older-${index}`, NOW - 500_000 - index, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)]));
    }
    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(HEALTH_MAX_SAMPLES + 5);
    expect(evidence.successRate).toBeLessThan(1);
  });

  test("the other-parent read seeks the partial attempts index", async () => {
    appendUsageEntry(failover("one", NOW - 1_000, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)]));
    healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    const plan = requestHistoryDb().query(`EXPLAIN QUERY PLAN ${OTHER_PARENT_HEALTH_SQL}`)
      .all("a", "x", NOW - HEALTH_WINDOW_MS) as Array<{ detail: string }>;
    expect(plan.map(step => step.detail).join("\n")).toContain("idx_attempts_other_parent");
  });

  test("the account filter scopes the direct window only", async () => {
    appendUsageEntry(parent("mine", NOW - 1_000, { provider: "a", model: "x", apiKeyId: "k1" }));
    appendUsageEntry(parent("theirs", NOW - 2_000, { provider: "a", model: "x", apiKeyId: "k2", status: 503 }));
    appendUsageEntry(parent("anonymous", NOW - 3_000, { provider: "a", model: "x", status: 503 }));
    appendUsageEntry(failover("other", NOW - 4_000, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)], { apiKeyId: "k2" }));

    const scoped = healthEvidenceForCandidate({ provider: "a", model: "x", accountRef: "k1", now: NOW });
    expect(scoped.sampleCount).toBe(2);
    expect(scoped.successRate).toBeGreaterThan(0.5);
    const unscoped = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(unscoped.sampleCount).toBe(4);
  });

  test("a sample exactly at the 14-day boundary counts and one millisecond earlier does not", async () => {
    appendUsageEntry(parent("edge", NOW - HEALTH_WINDOW_MS, { provider: "a", model: "x", status: 503 }));
    appendUsageEntry(parent("outside", NOW - HEALTH_WINDOW_MS - 1, { provider: "a", model: "x", status: 503 }));
    appendUsageEntry(failover("edge-attempt", NOW - HEALTH_WINDOW_MS, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)]));
    appendUsageEntry(failover("outside-attempt", NOW - HEALTH_WINDOW_MS - 1, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)]));
    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(2);
  });

  test("tied timestamps fold direct parents by descending request id, then other-parent attempts", async () => {
    const tied = NOW - 5_000;
    // Newest-first order is direct `r-b` (success), direct `r-a` (failure), other attempt (failure).
    appendUsageEntry(parent("r-a", tied, { provider: "a", model: "x", status: 503 }));
    appendUsageEntry(parent("r-b", tied, { provider: "a", model: "x" }));
    appendUsageEntry(failover("other", tied, [attempt("a", "x", 503, 1), attempt("t", "t1", 200, 2)]));
    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(3);
    // The walk stops at the newest success, so no consecutive failures are counted.
    expect(evidence.failures).toBeUndefined();
  });

  test("a parent that sent nothing, or only answered locally, is no evidence for its own target", async () => {
    appendUsageEntry(parent("empty", NOW - 1_000, { provider: "a", model: "x", status: 503, attempts: [] }));
    appendUsageEntry(parent("refused", NOW - 2_000, { provider: "a", model: "x", status: 503, failureCause: "local-refusal" }));
    appendUsageEntry(parent("ok", NOW - 3_000, { provider: "a", model: "x" }));
    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(1);
    expect(evidence.successRate).toBe(1);
  });

  test("repeated sends to the candidate are separate samples and the stream error scores its last send", async () => {
    appendUsageEntry(parent("retry", NOW - 1_000, {
      provider: "a", model: "x", closeReason: "stream_error", terminalStatus: "incomplete",
      attempts: [attempt("a", "x", 503, 1), attempt("a", "x", 200, 2)],
    }));
    const evidence = healthEvidenceForCandidate({ provider: "a", model: "x", now: NOW });
    expect(evidence.sampleCount).toBe(2);
    expect(evidence.incompleteStreamRate).toBe(0.5);
    expect(evidence.failures).toBe(2);
  });
});
