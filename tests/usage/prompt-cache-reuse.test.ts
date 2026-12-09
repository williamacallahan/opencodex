import { afterEach, describe, expect, test } from "bun:test";
import { fallbackCodexAccountLogLabel } from "../../src/codex/account-label";
import { classifyCredential } from "../../src/routing/identity-domains";
import { appOwnedBytesSnapshot, configureAppOwnedMemoryBudget, enforceAppOwnedMemoryBudget, DEFAULT_APP_OWNED_MEMORY_BUDGET_BYTES } from "../../src/lib/app-owned-memory";
import { walkPromptCachePrefix, type PrefixWalk } from "../../src/server/prompt-cache-prefix";
import { PromptCacheReuseLedger, promptCacheReuseLimits, type SendIdentity, type SendObservation } from "../../src/server/prompt-cache-reuse";

const ledgers: PromptCacheReuseLedger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  configureAppOwnedMemoryBudget(DEFAULT_APP_OWNED_MEMORY_BUDGET_BYTES);
});
function fixture() {
  let at = 0;
  let serial = 0;
  const ledger = new PromptCacheReuseLedger(() => at);
  ledgers.push(ledger);
  const send = (identity: Partial<SendIdentity> = {}) => ledger.observeSend({
    sendId: `physical-${++serial}`, destination: "direct", model: "test-model", account: "seat-a", bodyBytes: 200, ...identity,
  });
  const ready = async (ticket: SendObservation, prefix?: PrefixWalk, read = 0, write = 1000) => {
    expect(ledger.confirmPrefill(ticket, event(read, write))).toBe(true);
    expect(ledger.resolvePrefix(ticket, prefix ?? await prompt())).toBe(true);
  };
  const fill = async (prefix?: PrefixWalk, identity: Partial<SendIdentity> = {}) => {
    const ticket = send(identity);
    await ready(ticket, prefix);
    ledger.reconcileUsage(ticket, { read: 0, write: 1000 });
    ledger.releaseSend(ticket);
    return ticket;
  };
  return { ledger, send, ready, fill, time: (now: number) => { at = now; } };
}
function event(read: number, write: number) {
  return { type: "message_start", message: { id: "message-id", type: "message", role: "assistant", model: "test-model",
    usage: { input_tokens: 2, output_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: write } } };
}
function prompt(label = "shared", distance = 0, ttl: "5m" | "1h" = "5m"): Promise<PrefixWalk> {
  const content = Array.from({ length: distance + 1 }, (_, index) => ({ type: "text", text: index ? `tail-${index}` : label }));
  return walkPromptCachePrefix(Buffer.from(JSON.stringify({ model: "test-model", messages: [{ role: "user", content }], cache_control: { type: "ephemeral", ttl } })));
}
function outcome(ledger: PromptCacheReuseLedger, send: SendObservation, expectation: string, reason: string) {
  const result = ledger.classify(send);
  expect(result.reuse_expectation).toBe(expectation);
  expect(result.reuse_reason).toBe(reason);
  if (expectation !== "reuse") {
    expect(result).not.toHaveProperty("expected_cached_tokens");
    expect(result).not.toHaveProperty("lost_cached_tokens");
  }
  return result;
}

describe("prompt cache reuse evidence", () => {
  test("startup is unknown; one uninterrupted local maximum-TTL horizon permits a local fill", async () => {
    const { ledger, send, ready, time } = fixture();
    const first = send();
    (await ready(first));
    expect(outcome(ledger, first, "unknown", "no_observed_predecessor").reuse_coverage).toBe("partial");
    ledger.releaseSend(first);
    time(3600000);
    const cold = send();
    (await ready(cold, (await prompt("different"))));
    const result = outcome(ledger, cold, "fill", "tracking_horizon");
    expect(result.reuse_scope).toBe("process");
    expect(result.reuse_coverage).toBe("complete");
  });

  test("prefill fixes readiness but only finalized measurements authorize a loss denominator", async () => {
    const { ledger, send, ready, time } = fixture();
    const writing = send();
    time(10);
    (await ready(writing));
    const reading = send();
    time(20);
    (await ready(reading, (await prompt()), 400, 600));
    outcome(ledger, reading, "unknown", "predecessor_pending");
    ledger.reconcileUsage(writing, { read: 0, write: 1000 });
    expect(outcome(ledger, reading, "reuse", "same_account_anchor")).toMatchObject({ expected_cached_tokens: 1000, lost_cached_tokens: 600 });
    ledger.reconcileUsage(reading, { read: 400, write: 600 });
    const another = send();
    (await ready(another, (await prompt()), 1200, 0));
    expect(outcome(ledger, another, "reuse", "same_account_anchor").lost_cached_tokens).toBe(0);
    expect(ledger.coverage().pendingTickets).toBe(3);
  });

  test("dispatch order, not equal clock timestamps or completion order, separates overlap", async () => {
    const { ledger, send, ready } = fixture();
    const writing = send();
    const overlap = send();
    (await ready(writing));
    ledger.reconcileUsage(writing, { read: 0, write: 1000 });
    (await ready(overlap));
    outcome(ledger, overlap, "overlap", "prefill_overlap");
    ledger.reconcileUsage(overlap, { read: 0, write: 1000 });
    const later = send();
    (await ready(later, (await prompt()), 1000, 0));
    outcome(ledger, later, "reuse", "same_account_anchor");
  });

  test.each([300000, 3600000])("expiry is exact at %i ms from dispatch, not readiness", async ttl => {
    const { ledger, send, ready, time } = fixture();
    const prefix = (await prompt("shared", 0, ttl === 300000 ? "5m" : "1h"));
    const writing = send();
    time(10000);
    (await ready(writing, prefix));
    ledger.reconcileUsage(writing, { read: 0, write: 1000 });
    ledger.releaseSend(writing);
    time(ttl - 1);
    const warm = send();
    (await ready(warm, prefix, 0, 0));
    outcome(ledger, warm, "reuse", "same_account_anchor");
    ledger.releaseSend(warm);
    time(ttl);
    const expired = send();
    (await ready(expired, prefix, 0, 0));
    outcome(ledger, expired, "expired", "ttl_elapsed");
  });

  test("only a confirmed read refreshes a measured anchor, using the reading send's start", async () => {
    const { ledger, send, fill, ready, time } = fixture();
    (await fill());
    time(290000);
    const read = send();
    time(299999);
    (await ready(read, (await prompt()), 1000, 0));
    ledger.reconcileUsage(read, { read: 1000, write: 0 });
    ledger.releaseSend(read);
    time(589999);
    const unconfirmed = send();
    outcome(ledger, unconfirmed, "unknown", "prefill_unconfirmed");
    const warm = send();
    (await ready(warm, (await prompt()), 0, 0));
    outcome(ledger, warm, "reuse", "same_account_anchor");
    time(590000);
    const expired = send();
    (await ready(expired, (await prompt()), 0, 0));
    outcome(ledger, expired, "expired", "ttl_elapsed");
  });

  test("a later confirmed refresh cannot manufacture warmth at an earlier dispatch", async () => {
    const { ledger, send, fill, ready, time } = fixture();
    (await fill());
    time(300001);
    const early = send();
    time(300002);
    const later = send();
    (await ready(later));
    time(300003);
    (await ready(early, (await prompt()), 0, 0));
    outcome(ledger, early, "expired", "ttl_elapsed");
  });

  test("historical versions preserve a warm observation despite a later long-generation write", async () => {
    const { ledger, send, fill, ready, time } = fixture();
    const slow = send();
    time(200000);
    (await fill());
    time(300001);
    const observed = send();
    (await ready(slow));
    (await ready(observed, (await prompt()), 0, 0));
    outcome(ledger, observed, "reuse", "same_account_anchor");
  });

  test("prefill time is captured before worker hashing and unfinished hashing never blocks", async () => {
    const { ledger, send, ready, time } = fixture();
    const writing = send();
    time(10);
    expect(ledger.confirmPrefill(writing, event(0, 1000))).toBe(true);
    outcome(ledger, writing, "unknown", "hash_unavailable");
    time(20);
    const reading = send();
    (await ready(reading, (await prompt()), 0, 0));
    outcome(ledger, reading, "unknown", "predecessor_pending");
    time(30);
    expect(ledger.resolvePrefix(writing, (await prompt()))).toBe(true);
    outcome(ledger, reading, "unknown", "predecessor_pending");
    time(40);
    ledger.reconcileUsage(writing, { read: 0, write: 1000 });
    outcome(ledger, reading, "reuse", "same_account_anchor");
  });

  test("failed or cancelled prefill, pings and malformed events create no entry", async () => {
    const { ledger, send, ready } = fixture();
    for (const failure of [{ type: "ping" }, { type: "message_start" }, event(-1, 1000), { ...event(0, 1000), message: { ...event(0, 1000).message, model: "another-model" } }]) {
      const ticket = send();
      expect(ledger.confirmPrefill(ticket, failure)).toBe(false);
      expect(ledger.resolvePrefix(ticket, (await prompt()))).toBe(false);
      ledger.releaseSend(ticket);
    }
    expect(ledger.coverage().records).toBe(0);
    const next = send();
    (await ready(next, (await prompt()), 0, 0));
    outcome(ledger, next, "unknown", "prefill_unconfirmed");
  });

  test("cancellation after confirmed prefill does not erase the provider's completed write", async () => {
    const { ledger, send, fill, ready } = fixture();
    const first = (await fill());
    expect(ledger.confirmPrefill(first, event(0, 1000))).toBe(false);
    const next = send();
    (await ready(next, (await prompt()), 0, 0));
    outcome(ledger, next, "reuse", "same_account_anchor");
  });

  test("unknown workspace changes remain unknown, while destinations and models stay isolated", async () => {
    const { ledger, send, fill, ready } = fixture();
    (await fill());
    const moved = send({ account: "seat-b" });
    (await ready(moved, (await prompt()), 0, 0));
    outcome(ledger, moved, "unknown", "credential_changed");
    const other = send({ destination: "other" });
    (await ready(other, (await prompt()), 0, 0));
    outcome(ledger, other, "unknown", "no_observed_predecessor");
    const model = send({ model: "other-model" });
    expect(ledger.confirmPrefill(model, { ...event(0, 0), message: { ...event(0, 0).message, model: "other-model" } })).toBe(true);
    ledger.resolvePrefix(model, (await prompt()));
    outcome(ledger, model, "unknown", "no_observed_predecessor");
    outcome(ledger, send({ account: null }), "unknown", "hidden_account");
  });

  test("a credential change names the previous serving account, so a move off a released seat can be told apart", async () => {
    const { ledger, send, fill, ready } = fixture();
    (await fill((await prompt()), { account: "oauth:anthropic:acct-a:1" }));
    const moved = send({ account: "oauth:anthropic:acct-b:1" });
    (await ready(moved, (await prompt()), 0, 0));
    const result = outcome(ledger, moved, "unknown", "credential_changed");
    expect(result.account_move_from).toBe(`anthropic-${fallbackCodexAccountLogLabel("acct-a")}`);
    expect(result.account_move_since).toBe(0);
  });

  test("a prefix another conversation cached on a different account is not this conversation's account move", async () => {
    const { ledger, send, fill, ready } = fixture();
    const account = (id: string) => `oauth:anthropic:${id}:1`;
    (await fill((await prompt()), { account: account("acct-a"), conversation: "thread-a" }));
    // A new conversation that shares the same system prompt and tools has no predecessor of its own.
    const other = send({ account: account("acct-b"), conversation: "thread-b" });
    (await ready(other, (await prompt()), 0, 0));
    const foreign = outcome(ledger, other, "unknown", "credential_changed");
    expect(foreign.account_move_from).toBeUndefined();
    expect(foreign.account_move_since).toBeUndefined();

    // The same conversation on another account is still named as a move.
    const same = send({ account: account("acct-c"), conversation: "thread-a" });
    (await ready(same, (await prompt()), 0, 0));
    const own = outcome(ledger, same, "unknown", "credential_changed");
    expect(own.account_move_from).toBe(`anthropic-${fallbackCodexAccountLogLabel("acct-a")}`);
  });

  test("a prefix change on another account still names the account move, and later same-account turns do not repeat it", async () => {
    const { ledger, send, fill, ready, time } = fixture();
    const account = (id: string) => `oauth:anthropic:${id}:1`;
    const domain = (id: string) => classifyCredential({ credentialId: id, provider: "anthropic", workspaceId: "org" }).cacheDomain;
    (await fill((await prompt()), { account: account("acct-a"), cacheDomain: domain("acct-a"), conversation: "thread" }));
    time(3600000);
    const moved = send({ account: account("acct-b"), cacheDomain: domain("acct-b"), conversation: "thread" });
    (await ready(moved, (await prompt("changed")), 0, 5000));
    const result = outcome(ledger, moved, "unknown", "prefix_changed");
    expect(result.account_move_from).toBe(`anthropic-${fallbackCodexAccountLogLabel("acct-a")}`);
    expect(result.account_move_since).toBe(0);
    ledger.reconcileUsage(moved, { read: 0, write: 5000 });
    ledger.releaseSend(moved);

    // A later finalized prefix-changed turn on acct-b compares against acct-b's newest anchor, not stale acct-a.
    time(7200000);
    const stayed = send({ account: account("acct-b"), cacheDomain: domain("acct-b"), conversation: "thread" });
    (await ready(stayed, (await prompt("changed-again")), 0, 5000));
    const stayedResult = outcome(ledger, stayed, "unknown", "prefix_changed");
    expect(stayedResult.account_move_from).toBeUndefined();
    ledger.reconcileUsage(stayed, { read: 0, write: 5000 });
    ledger.releaseSend(stayed);

    // A subsequent move off acct-b onto acct-c names acct-b and its newest dispatch timestamp.
    time(10800000);
    const movedAgain = send({ account: account("acct-c"), cacheDomain: domain("acct-c"), conversation: "thread" });
    (await ready(movedAgain, (await prompt("changed-third")), 0, 5000));
    const movedAgainResult = outcome(ledger, movedAgain, "unknown", "prefix_changed");
    expect(movedAgainResult.account_move_from).toBe(`anthropic-${fallbackCodexAccountLogLabel("acct-b")}`);
    expect(movedAgainResult.account_move_since).toBe(7200000);
  });

  test("a later prefix change on the new seat uses the latest predecessor and does not blame an older anchor", async () => {
    const { ledger, send, fill, ready, time } = fixture();
    const account = (id: string) => `oauth:anthropic:${id}:1`;
    const domain = (id: string) => classifyCredential({ credentialId: id, provider: "anthropic", workspaceId: "org" }).cacheDomain;
    (await fill((await prompt("turn-1")), { account: account("acct-a"), cacheDomain: domain("acct-a"), conversation: "thread" }));
    time(1000);
    (await fill((await prompt("turn-2")), { account: account("acct-b"), cacheDomain: domain("acct-b"), conversation: "thread" }));
    time(1000);
    const sameSeatPrefixChanged = send({ account: account("acct-b"), cacheDomain: domain("acct-b"), conversation: "thread" });
    (await ready(sameSeatPrefixChanged, (await prompt("turn-3-compacted")), 0, 0));
    const result = outcome(ledger, sameSeatPrefixChanged, "unknown", "prefix_changed");
    expect(result.account_move_from).toBeUndefined();
    expect(result.account_move_since).toBeUndefined();
  });

  test.each([
    { workspace: "shared", next: "shared", expectation: "reuse", reason: "shared_cache_domain" },
    { workspace: "first", next: "second", expectation: "moved", reason: "cache_domain_changed" },
    { workspace: undefined, next: undefined, expectation: "unknown", reason: "credential_changed" },
  ])("cache namespaces distinguish shared, distinct and unknown workspaces: %j", async scenario => {
    const { ledger, fill, send, ready } = fixture();
    const first = { account: "key-a", cacheDomain: classifyCredential({ credentialId: "key-a", provider: "anthropic", workspaceId: scenario.workspace }).cacheDomain };
    const second = { account: "key-b", cacheDomain: classifyCredential({ credentialId: "key-b", provider: "anthropic", workspaceId: scenario.next }).cacheDomain };
    (await fill((await prompt()), first));
    const current = send(second);
    (await ready(current, (await prompt()), 0, 0));
    outcome(ledger, current, scenario.expectation, scenario.reason);
  });

  test.each([19, 20, 21])("matches identical content only within lookback at distance %i", async distance => {
    const { ledger, send, fill, ready } = fixture();
    (await fill());
    const next = send();
    (await ready(next, (await prompt("shared", distance)), 0, 0));
    outcome(ledger, next, distance === 19 ? "reuse" : "unknown", distance === 19 ? "same_account_anchor" : "lookback_gap");
  });

  test("removed breakpoints and conversation divergence never become a proven fill", async () => {
    const { ledger, send, fill, ready, time } = fixture();
    (await fill((await prompt()), { conversation: "opaque-thread" }));
    const prefix = (await prompt());
    if (prefix.status !== "supported") throw new Error("invalid fixture");
    const removed = send();
    (await ready(removed, { ...prefix, breakpoints: [] }, 0, 0));
    outcome(ledger, removed, "unknown", "breakpoints_removed");
    time(3600000);
    const edited = send({ conversation: "opaque-thread" });
    (await ready(edited, (await prompt("changed")), 0, 0));
    outcome(ledger, edited, "unknown", "prefix_changed");
  });

  test("aggregate writes at multiple or mixed TTL markers measure only the final marked prefix", async () => {
    const { ledger, send, ready } = fixture();
    const prefix = (await prompt("shared", 1));
    if (prefix.status !== "supported") throw new Error("invalid fixture");
    const ticket = send();
    (await ready(ticket, { ...prefix, breakpoints: [{ index: 0, ttl: 3600000 }, { index: 1, ttl: 300000 }] }));
    ledger.reconcileUsage(ticket, { read: 0, write: 1000 });
    expect(ledger.coverage().records).toBe(1);
  });

  test("a later five-minute marker does not shorten an explicit one-hour read checkpoint", async () => {
    const { ledger, fill, send, ready, time } = fixture();
    const hour = (await prompt("shared", 0, "1h"));
    (await fill(hour));
    const extended = (await prompt("shared", 1));
    if (extended.status !== "supported") throw new Error("invalid fixture");
    time(50 * 60000);
    const refresh = send();
    (await ready(refresh, { ...extended, breakpoints: [{ index: 0, ttl: 3600000 }, { index: 1, ttl: 300000 }] }, 1000, 0));
    ledger.reconcileUsage(refresh, { read: 1000, write: 0 });
    ledger.releaseSend(refresh);
    time(62 * 60000);
    const later = send();
    (await ready(later, hour, 0, 0));
    outcome(ledger, later, "reuse", "same_account_anchor");
  });

  test("an ambiguous read TTL lowers coverage without inserting a guessed refresh", async () => {
    const { ledger, fill, send, ready, time } = fixture();
    (await fill((await prompt("shared", 0, "1h"))));
    time(50 * 60000);
    const reading = send();
    (await ready(reading, (await prompt("shared", 1)), 1000, 0));
    ledger.reconcileUsage(reading, { read: 1000, write: 0 });
    expect(ledger.coverage()).toMatchObject({ records: 1, reason: "unmeasured_anchor", complete: false });
  });

  test("read-only usage without a matching measured anchor cannot invent an entry", async () => {
    const { ledger, send, ready } = fixture();
    const first = send();
    (await ready(first, (await prompt()), 1000, 0));
    ledger.reconcileUsage(first, { read: 1000, write: 0 });
    expect(ledger.coverage().records).toBe(0);
    const later = send();
    (await ready(later, (await prompt()), 0, 0));
    outcome(ledger, later, "unknown", "unmeasured_anchor");
  });

  test.each([true, false])("final usage reconciles anchors and pending expectations without moving readiness (hash first: %s)", async hashFirst => {
    const { ledger, send, ready, time } = fixture();
    const writing = send();
    time(10);
    expect(ledger.confirmPrefill(writing, event(0, 1000))).toBe(true);
    if (hashFirst) ledger.resolvePrefix(writing, (await prompt()));
    time(20);
    const reading = send();
    (await ready(reading, (await prompt()), 500, 0));
    time(30);
    ledger.reconcileUsage(writing, { read: 0, write: 500 });
    if (!hashFirst) ledger.resolvePrefix(writing, (await prompt()));
    expect(outcome(ledger, reading, "reuse", "same_account_anchor")).toMatchObject({ expected_cached_tokens: 500, lost_cached_tokens: 0 });
    ledger.releaseSend(writing);
    ledger.releaseSend(reading);
    time(300000);
    const expired = send();
    (await ready(expired, (await prompt()), 0, 0));
    outcome(ledger, expired, "expired", "ttl_elapsed");
  });

  test.each([undefined, { read: 0 }, { read: -1, write: 0 }, { read: 0, write: 0 }, { read: 500, write: 0 }])(
    "missing, contradictory or unattributable final usage removes provisional anchors: %j", async usage => {
      for (const hashFirst of [true, false]) {
        const { ledger, send, ready } = fixture();
        const writing = send();
        ledger.confirmPrefill(writing, event(0, 1000));
        if (hashFirst) ledger.resolvePrefix(writing, (await prompt()));
        const pendingRead = send();
        (await ready(pendingRead, (await prompt()), 0, 0));
        ledger.reconcileUsage(writing, usage);
        if (!hashFirst) ledger.resolvePrefix(writing, (await prompt()));
        outcome(ledger, pendingRead, "unknown", "unmeasured_anchor");
        ledger.releaseSend(writing);
        const next = send();
        (await ready(next, (await prompt()), 0, 0));
        outcome(ledger, next, "unknown", "unmeasured_anchor");
      }
    });

  test("final reads also reconcile the current cached loss", async () => {
    const { ledger, fill, send, ready } = fixture();
    (await fill());
    const reading = send();
    (await ready(reading, (await prompt()), 0, 0));
    ledger.reconcileUsage(reading, { read: 1000, write: 0 });
    expect(outcome(ledger, reading, "reuse", "same_account_anchor")).toMatchObject({ expected_cached_tokens: 1000, lost_cached_tokens: 0 });
  });

  test("contradictory finalized sizes cannot choose the larger loss denominator", async () => {
    const { ledger, fill, send, ready } = fixture();
    (await fill());
    const changed = send();
    (await ready(changed, (await prompt()), 0, 500));
    ledger.reconcileUsage(changed, { read: 0, write: 500 });
    const next = send();
    (await ready(next, (await prompt()), 500, 0));
    outcome(ledger, next, "unknown", "unmeasured_anchor");
  });

  test("restart has a new epoch, rejects old tickets, and still admits new positive evidence", async () => {
    const before = fixture();
    const old = (await before.fill());
    const after = fixture();
    expect(after.ledger.epoch).not.toBe(before.ledger.epoch);
    outcome(after.ledger, old, "unknown", "epoch_changed");
    const cold = after.send();
    (await after.ready(cold, (await prompt()), 0, 0));
    outcome(after.ledger, cold, "unknown", "no_observed_predecessor");
    (await after.fill());
    const warm = after.send();
    (await after.ready(warm, (await prompt()), 0, 0));
    outcome(after.ledger, warm, "reuse", "same_account_anchor");
  });

  test("unsupported shapes and late observation gaps explicitly lower coverage", async () => {
    const { ledger, send, ready, time } = fixture();
    time(3600000);
    const beforeGap = send();
    const unsupported = send();
    (await ready(unsupported, { status: "unsupported", reason: "unsupported_shape" }));
    outcome(ledger, unsupported, "unknown", "unsupported_shape");
    (await ready(beforeGap, (await prompt()), 0, 0));
    expect(outcome(ledger, beforeGap, "unknown", "unsupported_shape").reuse_coverage).toBe("partial");
    expect(ledger.coverage().complete).toBe(false);
    ledger.releaseSend(beforeGap);
    expect(ledger.memorySnapshot().pinnedBytes).toBeGreaterThan(0);
  });

  test("historical refresh versions count toward the record cap and eviction invalidates old snapshots", async () => {
    const { ledger, send, ready, fill, time } = fixture();
    const prefix = (await prompt());
    const captured = send();
    // Two refresh versions of one prefix, then distinct prefixes up to one record past the cap: the
    // versions count toward the cap exactly when the oldest of them is what the overflow evicts.
    // Refreshing a single prefix cap-many times would make every send scan all of its versions.
    const versions = 2;
    for (let index = 0; index < versions; index++) {
      time(index);
      (await fill(prefix));
    }
    for (let index = versions; index <= promptCacheReuseLimits.records; index++) {
      time(index);
      (await fill(await prompt(`filler-${index}`)));
    }
    expect(ledger.coverage()).toMatchObject({ records: 16384, evictions: 1, reason: "capacity_evicted", complete: false });
    (await ready(captured, prefix, 0, 0));
    outcome(ledger, captured, "unknown", "history_unavailable");
    const absent = send();
    (await ready(absent, (await prompt("never-seen")), 0, 0));
    outcome(ledger, absent, "unknown", "capacity_evicted");
    const stillWarm = send();
    (await ready(stillWarm, prefix, 0, 0));
    outcome(ledger, stillWarm, "reuse", "same_account_anchor");
  });

  test.each([true, false])("capacity must not hide a current warm-prefix loss (healthy read: %s)", async healthy => {
    const { ledger, fill, send, ready } = fixture();
    for (let index = 1; index < promptCacheReuseLimits.records; index++) (await fill(await prompt(`other-${index}`)));
    (await fill());
    const current = send();
    (await ready(current, (await prompt()), healthy ? 1000 : 0, healthy ? 0 : 1000));
    ledger.reconcileUsage(current, { read: healthy ? 1000 : 0, write: healthy ? 0 : 1000 });
    expect(outcome(ledger, current, "reuse", "same_account_anchor")).toMatchObject({
      expected_cached_tokens: 1000, lost_cached_tokens: healthy ? 0 : 1000,
    });
    expect(ledger.coverage().records).toBe(16384);
  });

  test("the ninth account evicts evidence instead of retaining an unbounded account roster", async () => {
    const { ledger, fill } = fixture();
    const prefix = (await prompt());
    for (let index = 0; index < 9; index++) (await fill(prefix, { account: `seat-${index}` }));
    expect(ledger.coverage()).toMatchObject({ records: 8, evictions: 1, reason: "capacity_evicted" });
  });

  test("pending admission caps both ticket count and retained bytes without blocking sends", () => {
    const tickets = fixture();
    const accepted = Array.from({ length: 64 }, () => tickets.send());
    expect(accepted.every(ticket => ticket.rejected === undefined)).toBe(true);
    outcome(tickets.ledger, tickets.send(), "unknown", "worker_backlog");
    tickets.ledger.releaseSend(accepted[0]!);
    expect(tickets.send().rejected).toBeUndefined();
    const bytes = fixture();
    expect(bytes.send({ bodyBytes: 32 * 1024 * 1024 }).rejected).toBeUndefined();
    outcome(bytes.ledger, bytes.send({ bodyBytes: 32 * 1024 * 1024 }), "unknown", "worker_backlog");
    expect(bytes.ledger.coverage().pendingBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  });

  test("a worker result that exceeds the pending byte cap retains an explicit backlog verdict", async () => {
    const { ledger, send } = fixture();
    const pending = Array.from({ length: 63 }, () => send({ bodyBytes: 1024 * 1024 }));
    const ticket = pending[0]!;
    expect(ledger.confirmPrefill(ticket, event(0, 1000))).toBe(true);
    expect(ledger.resolvePrefix(ticket, (await prompt("shared", 16383)))).toBe(false);
    outcome(ledger, ticket, "unknown", "worker_backlog");
    expect(ledger.coverage()).toMatchObject({ records: 0, pendingTickets: 63, reason: "worker_backlog" });
    expect(ledger.coverage().pendingBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
    ledger.releaseSend(ticket);
    expect(ledger.coverage()).toMatchObject({ pendingTickets: 62, reason: "worker_backlog" });
  });

  test("retained memory participates in the shared budget and is unregistered on close", async () => {
    const { ledger, fill, send, ready } = fixture();
    (await fill());
    const id = `prompt-cache-reuse:${ledger.epoch}`;
    expect(appOwnedBytesSnapshot().stores[id]?.evictableBytes).toBeGreaterThan(0);
    configureAppOwnedMemoryBudget(0);
    enforceAppOwnedMemoryBudget();
    expect(ledger.coverage()).toMatchObject({ records: 0, reason: "capacity_evicted" });
    const next = send();
    (await ready(next, (await prompt()), 0, 0));
    outcome(ledger, next, "unknown", "capacity_evicted");
    ledger.close();
    expect(appOwnedBytesSnapshot().stores[id]).toBeUndefined();
  });

  test("the send identity and resolved prefix cannot be mutated by their callers", async () => {
    const { ledger, send, ready } = fixture();
    const identity = { account: "seat-a" };
    const first = send(identity);
    identity.account = "seat-b";
    expect(Object.isFrozen(first)).toBe(true);
    const prefix = (await prompt());
    if (prefix.status !== "supported") throw new Error("invalid fixture");
    const mutable = { ...prefix, positions: prefix.positions.map(position => ({ ...position })) };
    (await ready(first, mutable));
    ledger.reconcileUsage(first, { read: 0, write: 1000 });
    mutable.positions[0]!.digest = "changed";
    const next = send();
    (await ready(next, (await prompt()), 0, 0));
    outcome(ledger, next, "reuse", "same_account_anchor");
  });
});
