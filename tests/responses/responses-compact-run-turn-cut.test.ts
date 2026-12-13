import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "../../src/adapters/base";
import { saveConfig } from "../../src/config";
import { ServerShutdownError } from "../../src/lib/abort";
import { resetLifecycleDrainStateForTests, tryAdmitTurn } from "../../src/server/lifecycle";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeCompactionFixture } from "../helpers/compaction-routing-fixtures";

/**
 * A compact combo can select a runTurn adapter. Its internal stream is a lease-tracked body, so a cut
 * after the provider was called rejects the read that compact's inspection is waiting on, and the
 * inspection reports that rejection as a synthetic `failed` terminal. Compact must tell that apart from
 * a failed terminal the stream actually carried: the first is the restart, the second keeps its answer.
 */
const actualResolver = await import("../../src/server/adapter-resolve");
const actualResolveAdapter = actualResolver.resolveAdapter;
let runTurnBehavior: "hold" | "observed-failed";
let providerCalls = 0;

function runTurnAdapter(provider: OcxProviderConfig): ProviderAdapter {
  return {
    name: "test-run-turn",
    buildRequest: () => { throw new Error("runTurn adapter never builds an HTTP request"); },
    fetchResponse: async () => { throw new Error("runTurn adapter never fetches"); },
    async *parseStream() { /* unused */ },
    async parseResponse() { return []; },
    async runTurn(_parsed: OcxParsedRequest, incoming: unknown, emit: (event: AdapterEvent) => void) {
      const { providerFetch } = incoming as { providerFetch: typeof fetch };
      providerCalls += 1;
      if (runTurnBehavior === "observed-failed") {
        await providerFetch(provider.baseUrl, { method: "POST", signal: (incoming as { abortSignal?: AbortSignal }).abortSignal });
        emit({ type: "error", message: "fixture provider failure", status: 500 } as AdapterEvent);
        return;
      }
      // The provider has been called and has streamed a first delta that the bounded preflight holds
      // for a second before releasing a live stream with no terminal; no terminal follows until the cut errors the tracked body.
      const signal = (incoming as { abortSignal?: AbortSignal }).abortSignal;
      await providerFetch(provider.baseUrl, { method: "POST", signal });
      emit({ type: "text_delta", text: "partial summary" } as AdapterEvent);
      await new Promise<void>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  };
}

mock.module("../../src/server/adapter-resolve", () => ({
  ...actualResolver,
  resolveAdapter(provider: OcxProviderConfig, cacheRetention?: "none" | "short" | "long") {
    return provider.adapter === "test-run-turn" ? runTurnAdapter(provider) : actualResolveAdapter(provider, cacheRetention);
  },
}));
const { handleResponsesCompact } = await import("../../src/server/responses");

const originalFetch = globalThis.fetch;
let home: string;
let previousHome: string | undefined;
let releaseOwner: () => void;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-compact-run-turn-cut-"));
  process.env.OPENCODEX_HOME = home;
  releaseOwner = acquireOwnedSpendHome();
  providerCalls = 0;
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  releaseOwner();
  resetLifecycleDrainStateForTests();
  await removeCompactionFixture(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
});

function comboConfig(): OcxConfig {
  const built = { port: 0, defaultProvider: "runner", providers: { runner: {
    adapter: "test-run-turn", baseUrl: "https://runner.test/v1", authMode: "key", apiKey: "fixture-key", models: ["m"],
    fetch: (async () => new Response("{}")) as unknown as typeof fetch,
  } }, combos: { "compact-chain": { alias: "chain/compact", strategy: "failover", targets: [{ provider: "runner", model: "m" }] } },
  } as unknown as OcxConfig;
  saveConfig(built);
  return built;
}

function compact(lease: NonNullable<ReturnType<typeof tryAdmitTurn>>) {
  const req = new Request("http://localhost/v1/responses/compact", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "chain/compact", input: [{ role: "user", content: "fixture question" }], stream: false }) });
  return handleResponsesCompact(req, comboConfig(), { model: "", provider: "" }, lease)
    .then(async response => ({ response, text: await response.text() }));
}

test("a cut that rejects the tracked body while compact's read is pending is the no-retry refusal, not a 502", async () => {
  runTurnBehavior = "hold";
  const spies = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of spies) spy.mockImplementation(() => {});
  const lease = tryAdmitTurn()!;
  const pending = compact(lease);
  void pending.catch(() => {});
  try {
    const deadline = Date.now() + 3_000;
    while (providerCalls === 0) {
      if (Date.now() > deadline) throw new Error("the runTurn provider was never called");
      await Bun.sleep(5);
    }
    // Past the preflight's one-second reasoning hold, which releases the live stream before any terminal.
    await Bun.sleep(1_300);
    lease.cancel(new ServerShutdownError());
    const { response, text } = await Promise.race([pending, Bun.sleep(3_000).then(() => { throw new Error("compact outlived the cut"); })]);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    expect(text).toContain("upstream_reset_replay_refused");
  } finally { for (const spy of spies) spy.mockRestore(); lease.release(); await pending.catch(() => undefined); }
}, 10_000);

test("a failed terminal the stream carried keeps its own answer even when the lease is cut afterwards", async () => {
  runTurnBehavior = "observed-failed";
  const spies = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of spies) spy.mockImplementation(() => {});
  const lease = tryAdmitTurn()!;
  try {
    const { response, text } = await compact(lease);
    // A cut recorded in the same turn as the terminal would abort the tracked body before compact read the
    // frame (queued frames are discarded), so an observed terminal can only precede the cut.
    lease.cancel(new ServerShutdownError());
    expect(providerCalls).toBeGreaterThan(0);
    expect(response.status).not.toBe(429);
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(text).not.toContain("upstream_reset_replay_refused");
    expect(response.status).toBeGreaterThanOrEqual(500);
  } finally { for (const spy of spies) spy.mockRestore(); lease.release(); }
}, 10_000);
