import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterRequest } from "../../src/adapters/base";
import { saveConfig } from "../../src/config";
import { observeBuiltResponsesRequest } from "../helpers/responses-wire-preflight";
import { isNonReplayableResponse, markResponseNonReplayable } from "../../src/lib/upstream-retry";
import { captureProviderApiKeySelection } from "../../src/providers/api-key-selection";
import { clearKeyCooldowns, forgetApiKeyRotationCursor, getKeyCooldownUntil, recordDistributedKeyFailure } from "../../src/providers/key-failover";
import { providerRequestPacingStatus, resetProviderRequestPacingForTest, setProviderRequestPacingLimitsForTest, waitForProviderRequestSlot } from "../../src/providers/request-pacing";
import { clearComboSelectionState } from "../../src/combos/resolve";
import { clearComboTargetCooldowns } from "../../src/combos/failover";
import { ServerShutdownError } from "../../src/lib/abort";
import { turnCutResponse } from "../../src/server/responses/core-errors";
import { beginShutdownDrain, getActiveTurnCount, resetLifecycleDrainStateForTests, tryAdmitTurn } from "../../src/server/lifecycle";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeCompactionFixture } from "../helpers/compaction-routing-fixtures";

import { KEY_FAILOVER_LINE, PROMPT_CACHE_OUTCOME_LINE, UPSTREAM_FAILURE_LINE, guardOperatorLogs } from "../helpers/operator-log-guard";

// The translated Messages cases log their interrupted turn and its prompt-cache outcome.
guardOperatorLogs({ info: [PROMPT_CACHE_OUTCOME_LINE], warn: [KEY_FAILOVER_LINE, UPSTREAM_FAILURE_LINE, /^\[combo\] combo \d+: target \d+ \(\w+\) failed with 502 after \d+ms: upstream_failed$/], error: [] });

const NAME = "native-key-fixture";
const KEYS = ["fixture-key-alpha", "fixture-key-beta"];
const originalFetch = globalThis.fetch;
let home: string;
let previousHome: string | undefined;
let releaseOwner: () => void;
let seen: string[];
beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-native-keys-"));
  process.env.OPENCODEX_HOME = home;
  releaseOwner = acquireOwnedSpendHome();
  seen = [];
  clearKeyCooldowns(); forgetApiKeyRotationCursor(); resetProviderRequestPacingForTest();
  clearComboSelectionState(); clearComboTargetCooldowns();
});
afterEach(async () => {
  globalThis.fetch = originalFetch;
  releaseOwner();
  clearKeyCooldowns(); forgetApiKeyRotationCursor(); resetProviderRequestPacingForTest();
  resetLifecycleDrainStateForTests();
  await removeCompactionFixture(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
});
function fixture(): OcxConfig {
  const config = { port: 0, defaultProvider: NAME, providers: { [NAME]: {
    adapter: "openai-responses", baseUrl: "https://gateway.example/v1", authMode: "key",
    apiKey: KEYS[0], apiKeySelectionRevision: "fixture-revision",
    apiKeyPool: KEYS.map((key, index) => ({ id: `k${index + 1}`, key, addedAt: index + 1 })),
    requestPacing: { enabled: true, keySelection: "round-robin", keys: { maxConcurrentRequests: 1 } },
  } } } as OcxConfig;
  saveConfig(config);
  return config;
}
function start(config: OcxConfig, signal?: AbortSignal) {
  const req = new Request("http://localhost/v1/responses", { method: "POST", signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: `${NAME}/test`, input: "fixture question", stream: false, store: false }),
  });
  return handleResponses(req, config, { model: "", provider: "" }).then(async response => ({ response, text: await response.text() }));
}
function intercept(reply: (headers: Headers) => Response | Promise<Response>) {
  globalThis.fetch = (async (input, init) => {
    expect(String(input)).toBe("https://gateway.example/v1/responses");
    const headers = new Headers(init?.headers);
    seen.push(headers.get("authorization")!);
    return reply(headers);
  }) as typeof fetch;
}
function unchanged(config: OcxConfig) {
  for (const provider of [config.providers[NAME]!, JSON.parse(readFileSync(join(home, "config.json"), "utf8")).providers[NAME]]) {
    expect(provider.apiKey).toBe(KEYS[0]);
    expect(provider.apiKeySelectionRevision).toBe("fixture-revision");
    expect(provider._apiKeyAttempt).toBeUndefined();
  }
  const status = providerRequestPacingStatus(NAME, config.providers[NAME]!);
  expect(status.queued).toBe(0); expect(status.inFlight ?? 0).toBe(0);
}
const completed = () => Response.json({ id: "resp_fixture", object: "response", status: "completed", output: [] });
for (const status of [401, 429] as const) test(`native Responses cools genuine distributed ${status} without replay`, async () => {
  const config = fixture(); const began = Date.now();
  intercept(headers => headers.get("authorization") === `Bearer ${KEYS[0]}`
    ? Response.json({ error: { message: "fixture refusal", type: "upstream_error" } }, { status, headers: { "retry-after": "45" } }) : completed());
  const first = await start(config);
  expect(first.response.status).toBe(status);
  if (status === 429) expect(first.response.headers.get("retry-after")).toBe("45");
  expect(seen).toHaveLength(1);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThanOrEqual(began + (status === 401 ? 600_000 : 45_000));
  expect((await start(config)).response.status).toBe(200);
  expect((await start(config)).response.status).toBe(200);
  expect(seen).toEqual([`Bearer ${KEYS[0]}`, `Bearer ${KEYS[1]}`, `Bearer ${KEYS[1]}`]);
  unchanged(config);
});
test("native same-key 429 retry succeeds without cooling the credential", async () => {
  const config = fixture(); config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 1 };
  intercept(() => seen.length === 1 ? Response.json({ error: { message: "fixture capacity" } }, { status: 429, headers: { "retry-after": "0" } }) : completed());
  expect((await start(config)).response.status).toBe(200);
  expect(seen).toEqual([`Bearer ${KEYS[0]}`, `Bearer ${KEYS[0]}`]);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeNull();
  unchanged(config);
});
for (const mode of ["override", "synthetic", "revision"] as const) test(`native Responses does not cool an unowned refusal (${mode})`, async () => {
  const config = fixture();
  if (mode === "override") config.providers[NAME]!.headers = { Authorization: "Bearer fixture-header-override" };
  intercept(() => {
    if (mode === "revision") config.providers[NAME]!.apiKeySelectionRevision = "replacement-revision";
    const response = Response.json({ error: { message: "fixture refusal" } }, { status: 401 });
    if (mode === "synthetic") markResponseNonReplayable(response);
    return response;
  });
  expect((await start(config)).response.status).toBe(401);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeNull();
  expect(getKeyCooldownUntil(NAME, "k2")).toBeNull();
  expect(seen).toHaveLength(1);
});
async function queued(config: OcxConfig) {
  const deadline = Date.now() + 2_000;
  while (providerRequestPacingStatus(NAME, config.providers[NAME]!).queued !== 1) {
    if (Date.now() >= deadline) throw new Error("native fixture never queued");
    await Bun.sleep(5);
  }
}
function cool(config: OcxConfig, index: number) {
  expect(recordDistributedKeyFailure(config, NAME, {
    ...captureProviderApiKeySelection({ ...config.providers[NAME]!, apiKey: KEYS[index] }), distributed: true,
  }, 429, Date.now(), "45")).toBe(true);
}
test.each(["initial send", "429 retry"] as const)("a queued key replacement releases the live and temporary wire objects (%s)", async phase => {
  const config = fixture();
  const provider = config.providers[NAME]!;
  const abort = new AbortController();
  const holder = Promise.withResolvers<Awaited<ReturnType<typeof waitForProviderRequestSlot>>>();
  const holdFirstKey = () => holder.resolve(waitForProviderRequestSlot(NAME, provider, undefined, abort.signal));
  if (phase === "429 retry") provider.retryOn429 = { attempts: 1, intervalMs: 1 };
  else { holdFirstKey(); await holder.promise; }
  const builds: AdapterRequest[] = [];
  const createSpy = observeBuiltResponsesRequest(built => { builds.push(built); });
  let sharedAtSend = false;
  intercept(() => {
    if (phase === "429 retry" && seen.length === 1) {
      holdFirstKey();
      return Response.json({ error: { message: "fixture capacity" } }, { status: 429, headers: { "retry-after": "0" } });
    }
    const [live, replacement] = builds;
    sharedAtSend = !!replacement?.wireBodyObject && live?.wireBodyObject === replacement.wireBodyObject;
    return completed();
  });
  const pending = start(config, abort.signal);
  let slot: Awaited<typeof holder.promise> | undefined;
  try {
    slot = await Promise.race([holder.promise, pending.then(() => { throw new Error("request finished before pacing hold"); })]);
    await queued(config);
    cool(config, 0);
    slot.release();
    const result = await pending;
    expect(result.response.status).toBe(200);
    expect(result.text).toContain("resp_fixture");
    expect(seen).toEqual(phase === "429 retry" ? [`Bearer ${KEYS[0]}`, `Bearer ${KEYS[1]}`] : [`Bearer ${KEYS[1]}`]);
    expect(sharedAtSend).toBe(true);
    expect(builds.map(built => built.wireBodyObject)).toEqual([undefined, undefined]);
  } finally {
    abort.abort();
    slot?.release();
    await pending.catch(() => {}); createSpy.mockRestore();
  }
});
for (const mode of ["exhausted", "expired", "cancelled"] as const) test(`queued native key refusal maps to local status (${mode})`, async () => {
  const config = fixture();
  if (mode === "expired") setProviderRequestPacingLimitsForTest({ maxQueueAgeMs: 50 });
  intercept(completed);
  const first = await waitForProviderRequestSlot(NAME, config.providers[NAME]!);
  const second = await waitForProviderRequestSlot(NAME, { ...config.providers[NAME]!, apiKey: KEYS[1] });
  const abort = new AbortController();
  const pending = start(config, abort.signal); void pending.catch(() => {});
  try {
    await queued(config); cool(config, 0);
    if (mode === "exhausted") cool(config, 1);
    first.release();
    if (mode !== "exhausted") await queued(config);
    if (mode === "cancelled") abort.abort();
    const result = await pending;
    expect(result.response.status).toBe(mode === "cancelled" ? 499 : 429);
    if (mode !== "cancelled") expect(Number(result.response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(seen).toEqual([]);
    second.release(); unchanged(config);
  } finally { abort.abort(); first.release(); second.release(); await pending.catch(() => undefined); }
}, 10_000);
for (const mode of ["exhausted", "expired", "cancelled"] as const) test(`native replay admission keeps local refusal semantics (${mode})`, async () => {
  const config = fixture();
  config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 1, respectRetryAfter: false };
  let holder: ReturnType<typeof waitForProviderRequestSlot> | undefined;
  intercept(() => {
    holder = waitForProviderRequestSlot(NAME, config.providers[NAME]!);
    return Response.json({ error: { message: "fixture capacity" } }, { status: 429, headers: { "retry-after": "45" } });
  });
  const abort = new AbortController();
  const pending = start(config, abort.signal); void pending.catch(() => {});
  while (!holder) await Bun.sleep(5);
  const slot = await holder;
  try {
    await queued(config);
    if (mode === "expired") {
      // Existing waiter uses the new bound on the next queue evaluation.
      setProviderRequestPacingLimitsForTest({ maxQueueAgeMs: 30 });
      const wake = new AbortController();
      const waiter = waitForProviderRequestSlot(NAME, config.providers[NAME]!, "other", wake.signal);
      void waiter.catch(() => {}); wake.abort(); await waiter.catch(() => {});
    } else if (mode === "exhausted") {
      cool(config, 0); cool(config, 1); slot.release();
    } else abort.abort();
    const result = await pending;
    expect(result.response.status).toBe(mode === "cancelled" ? 499 : 429);
    if (mode !== "cancelled") expect(Number(result.response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
    if (mode === "expired") expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThan(Date.now());
    if (mode === "cancelled") expect(getKeyCooldownUntil(NAME, "k1")).toBeNull();
  } finally { abort.abort(); slot.release(); await pending.catch(() => undefined); }
}, 10_000);
for (const mode of ["active", "disabled"] as const) test(`native Responses retains opt-out key behavior (${mode})`, async () => {
  const config = fixture();
  if (mode === "active") config.providers[NAME]!.requestPacing!.keySelection = "active";
  else config.providers[NAME]!.requestPacing!.enabled = false;
  intercept(() => Response.json({ error: { message: "fixture rejection" } }, { status: 401 }));
  for (let i = 0; i < 3; i++) expect((await start(config)).response.status).toBe(401);
  expect(seen).toEqual(Array(3).fill(`Bearer ${KEYS[0]}`));
  expect(getKeyCooldownUntil(NAME, "k1")).toBeNull();
  unchanged(config);
});
test("native Responses cools a terminal 429 after the configured same-key retry", async () => {
  const config = fixture();
  config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 1, respectRetryAfter: false };
  intercept(() => Response.json({ error: { message: "fixture capacity" } }, { status: 429, headers: { "retry-after": "45" } }));
  const result = await start(config);
  expect(result.response.status).toBe(429);
  expect(result.response.headers.get("retry-after")).toBe("45");
  expect(seen).toEqual([`Bearer ${KEYS[0]}`, `Bearer ${KEYS[0]}`]);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThan(Date.now());
  unchanged(config);
});
test("an in-flight 401 extends the same key's earlier short 429 cooldown", async () => {
  const config = fixture(); config.providers[NAME]!.requestPacing!.keys!.maxConcurrentRequests = 2;
  let rejectFirst: ((response: Response) => void) | undefined;
  let firstKeySends = 0;
  intercept(headers => {
    if (headers.get("authorization") !== `Bearer ${KEYS[0]}`) return completed();
    if (++firstKeySends === 1) return new Promise<Response>(resolve => { rejectFirst = resolve; });
    return Response.json({ error: { message: "fixture capacity" } }, { status: 429, headers: { "retry-after": "1" } });
  });
  const pending = start(config);
  while (!rejectFirst) await Bun.sleep(5);
  try {
    expect((await start(config)).response.status).toBe(200);
    expect((await start(config)).response.status).toBe(429);
    expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThan(Date.now());
  } finally { rejectFirst(Response.json({ error: { message: "fixture rejection" } }, { status: 401 })); }
  expect((await pending).response.status).toBe(401);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThanOrEqual(Date.now() + 599_000);
  unchanged(config);
});
test("a synthetic replay refusal retains the preceding genuine key rejection", async () => {
  const config = fixture();
  config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 1, respectRetryAfter: false };
  intercept(() => {
    const response = Response.json({ error: { message: "fixture capacity" } }, {
      status: seen.length === 1 ? 429 : 502, headers: { "retry-after": "45" },
    });
    if (seen.length > 1) markResponseNonReplayable(response);
    return response;
  });
  expect((await start(config)).response.status).toBe(502);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThan(Date.now());
  unchanged(config);
});
test("native Responses rotates a non-distributed key pool on 429 before output", async () => {
  const config = fixture(); delete config.providers[NAME]!.requestPacing; saveConfig(config);
  intercept(headers => headers.get("authorization") === `Bearer ${KEYS[0]}`
    ? Response.json({ error: { message: "fixture capacity" } }, { status: 429, headers: { "retry-after": "45" } }) : completed());
  expect((await start(config)).response.status).toBe(200);
  expect(seen).toEqual([`Bearer ${KEYS[0]}`, `Bearer ${KEYS[1]}`]);
  expect(getKeyCooldownUntil(NAME, "k1")).toBeGreaterThan(Date.now());
});

// A forced restart cuts the admitted turn's lease and frees its capacity without touching the
// client's request signal; a send still queued for a pacing slot must not leave afterwards.
async function leasedRequest(config: OcxConfig, holdSlots: boolean, wire: "responses" | "messages" = "responses") {
  const provider = config.providers[NAME]!;
  const client = new AbortController();
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const lease = tryAdmitTurn(undefined, client.signal, logCtx)!;
  const held: Awaited<ReturnType<typeof waitForProviderRequestSlot>>[] = [];
  const req = new Request(`http://localhost/v1/${wire}`, { method: "POST", signal: client.signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(wire === "messages"
      ? { model: `${NAME}/test`, max_tokens: 16, messages: [{ role: "user", content: "fixture question" }] }
      : { model: `${NAME}/test`, input: "fixture question", stream: false, store: false }),
  });
  let pending: ReturnType<typeof settled> | undefined;
  const cleanup = async () => { client.abort(); lease.release(); for (const slot of held) slot.release(); await pending?.catch(() => undefined); };
  const settled = (work: Promise<Response>) => work.then(async response => ({ response, text: await response.text() }));
  try {
    if (holdSlots) {
      held.push(await waitForProviderRequestSlot(NAME, provider));
      // A key pool paces per key: hold the second key too so the request has nowhere to go.
      if (provider.apiKeyPool) held.push(await waitForProviderRequestSlot(NAME, { ...provider, apiKey: KEYS[1] }));
    }
    pending = settled(wire === "messages"
      ? handleClaudeMessages(req, config, logCtx, { requestId: "fixture-messages", start: Date.now(), turnAdmissionLease: lease })
      : handleResponses(req, config, logCtx, { turnAdmissionLease: lease }));
    void pending.catch(() => {});
    if (holdSlots) await queued(config);
  } catch (error) { await cleanup(); throw error; }
  return { client, logCtx, lease, held, pending, cleanup };
}
/** A turn that may have run: the replay refusal, which no client resends and no 5xx rule reaches. */
function expectNotResendable(response: Response, text: string) {
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(response.headers.has("retry-after")).toBe(false);
  expect(shutdownBody(text).code).toBe("upstream_reset_replay_refused");
}
const shutdownBody = (text: string) => JSON.parse(text).error as { code: string; message: string };
test("a lease cut while a send waits for its pacing slot settles it as a shutdown while the slots stay held", async () => {
  const config = fixture();
  intercept(completed);
  const { client, logCtx, lease, held, pending, cleanup } = await leasedRequest(config, true);
  try {
    lease.cancel(new ServerShutdownError());
    expect(client.signal.aborted).toBe(false);
    const result = await Promise.race([pending, Bun.sleep(1_000).then(() => { throw new Error("cut was not noticed while the slots were held"); })]);
    expect(providerRequestPacingStatus(NAME, config.providers[NAME]!).queued).toBe(0);
    expect(result.response.status).toBe(503);
    expect(shutdownBody(result.text).code).toBe("server_shutdown");
    expect(result.response.headers.get("retry-after")).toBe("5");
    expect(result.response.headers.has("x-opencodex-restarting")).toBe(false);
    expect(isNonReplayableResponse(result.response)).toBe(true);
    expect(logCtx.cancellationReason).toBeInstanceOf(ServerShutdownError);
    for (const slot of held) slot.release();
    expect(seen).toEqual([]);
    expect(getActiveTurnCount()).toBe(0);
    unchanged(config);
  } finally { await cleanup(); }
}, 10_000);
test("a cut landing in the same turn a slot is granted sends nothing", async () => {
  const config = fixture();
  intercept(completed);
  const { lease, held, pending, cleanup } = await leasedRequest(config, true);
  try {
    // The release grants the queued wait in a microtask; the cut lands after the grant resolved the
    // wait and before the request resumes from it.
    for (const slot of held) slot.release();
    await Promise.resolve();
    const granted = providerRequestPacingStatus(NAME, config.providers[NAME]!);
    expect(granted.queued).toBe(0);
    expect(granted.inFlight).toBe(1);
    expect(seen).toEqual([]);
    lease.cancel(new ServerShutdownError());
    expect((await pending).response.status).toBe(503);
    expect(seen).toEqual([]);
    expect(getActiveTurnCount()).toBe(0);
  } finally { await cleanup(); }
}, 10_000);
// OAuth and local routes count the attempt's send before it waits for pacing; the retry advice
// must follow the physical dispatch receipt instead.
test("a cut while a non-key send waits for its pacing slot is still an unsent, retryable shutdown", async () => {
  const config = fixture();
  const provider = config.providers[NAME]!;
  provider.authMode = "local";
  delete provider.apiKey; delete provider.apiKeyPool; delete provider.apiKeySelectionRevision;
  provider.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
  saveConfig(config);
  intercept(completed);
  const { lease, held, pending, cleanup } = await leasedRequest(config, true);
  try {
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(1_000).then(() => { throw new Error("cut was not noticed while the slot was held"); })]);
    expect(result.response.status).toBe(503);
    expect(result.response.headers.get("retry-after")).toBe("5");
    expect(shutdownBody(result.text).code).toBe("server_shutdown");
    expect(seen).toEqual([]);
    for (const slot of held) slot.release();
  } finally { await cleanup(); }
}, 10_000);
test("a lease cut while a native JSON body is read answers the post-send refusal", async () => {
  const config = fixture();
  delete config.providers[NAME]!.requestPacing;
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_input, init) => {
    seen.push("json");
    const signal = init?.signal as AbortSignal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"id":"resp_fixture","object":"resp'));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const { lease, pending, cleanup } = await leasedRequest(config, false);
  try {
    while (seen.length === 0) await Bun.sleep(5);
    await Bun.sleep(50);
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(2_000).then(() => { throw new Error("body read outlived the cut"); })]);
    expectNotResendable(result.response, result.text);
  } finally { await cleanup(); }
}, 10_000);
test("a client abort while a send waits for its pacing slot keeps its 499", async () => {
  const config = fixture();
  intercept(completed);
  const { client, pending, cleanup } = await leasedRequest(config, true);
  try {
    client.abort();
    expect((await pending).response.status).toBe(499);
    expect(seen).toEqual([]);
    expect(getActiveTurnCount()).toBe(0);
  } finally { await cleanup(); }
}, 10_000);
test("graceful draining alone leaves a send waiting for its pacing slot to send when the slot opens", async () => {
  const config = fixture();
  intercept(completed);
  const { held, pending, cleanup } = await leasedRequest(config, true);
  try {
    beginShutdownDrain();
    for (const slot of held) slot.release();
    const result = await pending;
    expect(result.response.status).toBe(200);
    expect(seen).toHaveLength(1);
  } finally { await cleanup(); }
}, 10_000);
test("a lease cut during 429 backoff answers a shutdown promptly", async () => {
  const config = fixture();
  config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 30_000, respectRetryAfter: false };
  intercept(() => Response.json({ error: { message: "fixture capacity" } }, { status: 429 }));
  const { lease, logCtx, pending, cleanup } = await leasedRequest(config, false);
  try {
    while (seen.length === 0) await Bun.sleep(5);
    await Bun.sleep(20);
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(2_000).then(() => { throw new Error("backoff outlived the cut"); })]);
    expectNotResendable(result.response, result.text);
    expect(isNonReplayableResponse(result.response)).toBe(true);
    expect(logCtx.cancellationReason).toBeInstanceOf(ServerShutdownError);
    expect(seen).toHaveLength(1);
  } finally { await cleanup(); }
}, 10_000);
test("a lease cut while the upstream SSE is folded into JSON answers a shutdown, not a 502", async () => {
  const config = fixture();
  config.providers[NAME]!.responsesStreamOnly = true;
  delete config.providers[NAME]!.requestPacing;
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_input, init) => {
    seen.push("sse");
    const signal = init?.signal as AbortSignal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_fixture","status":"in_progress","output":[]}}\n\n'));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const { lease, pending, cleanup } = await leasedRequest(config, false);
  try {
    while (seen.length === 0) await Bun.sleep(5);
    await Bun.sleep(50);
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(2_000).then(() => { throw new Error("fold outlived the cut"); })]);
    expectNotResendable(result.response, result.text);
  } finally { await cleanup(); }
}, 10_000);
// The translated adapter dispatch owns its own failure boundary and 429 backoff.
const chatFixture = () => {
  const config = fixture();
  config.providers[NAME]!.adapter = "openai-chat";
  saveConfig(config);
  return config;
};
test("a cut while a translated send waits for its pacing slot answers a retryable shutdown, not a 502", async () => {
  const config = chatFixture();
  globalThis.fetch = (async () => { seen.push("chat"); return completed(); }) as unknown as typeof fetch;
  const { lease, held, pending, cleanup } = await leasedRequest(config, true);
  try {
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(1_000).then(() => { throw new Error("cut was not noticed while the slots were held"); })]);
    expect(result.response.status).toBe(503);
    expect(shutdownBody(result.text).code).toBe("server_shutdown");
    expect(seen).toEqual([]);
    for (const slot of held) slot.release();
  } finally { await cleanup(); }
}, 10_000);
test("a lease cut during a translated 429 backoff is not resendable and returns promptly", async () => {
  const config = chatFixture();
  config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 30_000, respectRetryAfter: false };
  globalThis.fetch = (async () => { seen.push("chat"); return Response.json({ error: { message: "fixture capacity" } }, { status: 429 }); }) as unknown as typeof fetch;
  const { lease, pending, cleanup } = await leasedRequest(config, false);
  try {
    while (seen.length === 0) await Bun.sleep(5);
    await Bun.sleep(20);
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(2_000).then(() => { throw new Error("backoff outlived the cut"); })]);
    expectNotResendable(result.response, result.text);
    expect(seen).toHaveLength(1);
  } finally { await cleanup(); }
}, 10_000);
test("a cut before any send advises a retry and a cut after one is not resendable", async () => {
  const lease = tryAdmitTurn()!;
  try {
    expect(turnCutResponse(new ServerShutdownError(), lease.dispatchReceipt).headers.get("retry-after")).toBe("5");
    lease.dispatchReceipt.commit();
    const sent = turnCutResponse(new ServerShutdownError(), lease.dispatchReceipt);
    expectNotResendable(sent, await sent.text());
    expect(turnCutResponse(new Error("client gone"), lease.dispatchReceipt).status).toBe(499);
  } finally { lease.release(); }
});
test("translated Messages keeps a cut before any send retryable and a cut after one not resendable", async () => {
  const config = fixture();
  config.providers[NAME]!.retryOn429 = { attempts: 1, intervalMs: 30_000, respectRetryAfter: false };
  intercept(() => Response.json({ error: { message: "fixture capacity" } }, { status: 429 }));
  const unsent = await leasedRequest(config, true, "messages");
  try {
    unsent.lease.cancel(new ServerShutdownError());
    const result = await unsent.pending;
    expect(result.response.status).toBe(529);
    expect(result.response.headers.get("x-should-retry")).toBeNull();
    expect(seen).toEqual([]);
  } finally { await unsent.cleanup(); }
  for (const slot of unsent.held) slot.release();
  resetProviderRequestPacingForTest();
  const sent = await leasedRequest(config, false, "messages");
  try {
    while (seen.length === 0) await Bun.sleep(5);
    await Bun.sleep(20);
    sent.lease.cancel(new ServerShutdownError());
    const result = await sent.pending;
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get("x-should-retry")).toBe("false");
    expect(result.response.headers.has("retry-after")).toBe(false);
    expect(result.text).toContain("upstream_reset_replay_refused");
    // The restart, not a closed provider connection, is why the turn stopped.
    expect(result.text).toContain("OpenCodex was restarting");
    expect(result.text).not.toContain("connection closed");
  } finally { await sent.cleanup(); }
}, 10_000);

test("a non-streaming Messages turn cut while its internal SSE is held answers by the receipt, not a 502", async () => {
  const config = fixture();
  delete config.providers[NAME]!.requestPacing;
  const encoder = new TextEncoder();
  globalThis.fetch = (async (_input, init) => {
    seen.push("sse");
    const signal = init?.signal as AbortSignal;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"resp_fixture","status":"in_progress","output":[]}}\n\n'));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const sent = await leasedRequest(config, false, "messages");
  try {
    while (seen.length === 0) await Bun.sleep(5);
    await Bun.sleep(50);
    sent.lease.cancel(new ServerShutdownError());
    const result = await Promise.race([sent.pending, Bun.sleep(2_000).then(() => { throw new Error("the internal stream outlived the cut"); })]);
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get("x-should-retry")).toBe("false");
    expect(result.response.headers.has("retry-after")).toBe(false);
    expect(result.text).toContain("OpenCodex was restarting");
  } finally { await sent.cleanup(); }
  // Cut before anything is sent: the retryable shutdown answer.
  seen.length = 0;
  const unsent = await leasedRequest(fixture(), true, "messages");
  try {
    unsent.lease.cancel(new ServerShutdownError());
    const result = await unsent.pending;
    expect(result.response.status).toBe(529);
    expect(result.response.headers.get("x-should-retry")).toBeNull();
    expect(seen).toEqual([]);
  } finally { await unsent.cleanup(); }
}, 10_000);

// A combo is one turn: what its first target sent counts when a later target is cut.
function comboConfig(sent: string[], queuedTarget: string[], firstTargetSends: boolean): OcxConfig {
  const failure = () => Response.json({ error: { message: "fixture upstream failure", type: "server_error" } }, { status: 502 });
  const chat = (record: string[], reply: () => Response) => ({
    adapter: "openai-chat", baseUrl: "https://combo.test/v1", authMode: "key", apiKey: "fixture-combo-key", models: ["m"],
    fetch: (async () => { record.push("request"); return reply(); }) as unknown as typeof fetch,
  });
  return {
    port: 0, defaultProvider: "first",
    providers: {
      first: firstTargetSends ? chat(sent, failure) : { ...chat(sent, failure), requestPacing: { enabled: true, maxConcurrentRequests: 1 } },
      second: { ...chat(queuedTarget, failure), requestPacing: { enabled: true, maxConcurrentRequests: 1 } },
    },
    combos: { "cut-chain": { alias: "chain/cut", strategy: "failover", targets: [{ provider: "first", model: "m" }, { provider: "second", model: "m" }] } },
  } as unknown as OcxConfig;
}
async function comboCut(firstTargetSends: boolean, wire: "responses" | "chat" | "messages") {
  const first: string[] = [], second: string[] = [];
  const cfg = comboConfig(first, second, firstTargetSends);
  // The combo hops past a saturated target, so the unsent case saturates both and the turn queues on the last.
  const blocked = cfg.providers.second!;
  const blockedName = "second";
  const holds = [await waitForProviderRequestSlot("second", blocked, "m")];
  if (!firstTargetSends) holds.push(await waitForProviderRequestSlot("first", cfg.providers.first!, "m"));
  const client = new AbortController();
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const lease = tryAdmitTurn(undefined, client.signal, logCtx)!;
  const path = wire === "responses" ? "responses" : wire === "chat" ? "chat/completions" : "messages";
  const body = wire === "responses" ? { model: "chain/cut", input: "fixture question", stream: false, store: false }
    : wire === "chat" ? { model: "chain/cut", messages: [{ role: "user", content: "fixture question" }] }
      : { model: "chain/cut", max_tokens: 16, messages: [{ role: "user", content: "fixture question" }] };
  const req = new Request(`http://localhost/v1/${path}`, { method: "POST", signal: client.signal, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const work = wire === "chat" ? handleChatCompletions(req, cfg, logCtx, { requestId: "fixture-chat", start: Date.now(), turnAdmissionLease: lease })
    : wire === "messages" ? handleClaudeMessages(req, cfg, logCtx, { requestId: "fixture-messages", start: Date.now(), turnAdmissionLease: lease })
      : handleResponses(req, cfg, logCtx, { turnAdmissionLease: lease });
  const pending = work.then(async response => ({ response, text: await response.text() }));
  void pending.catch(() => {});
  const cleanup = async () => { client.abort(); lease.release(); for (const hold of holds) hold.release(); await pending.catch(() => undefined); };
  try {
    const deadline = Date.now() + 3_000;
    while (providerRequestPacingStatus(blockedName, blocked).queued + (firstTargetSends ? 0 : providerRequestPacingStatus("first", cfg.providers.first!).queued) !== 1) {
      if (Date.now() >= deadline) throw new Error("the combo never queued on a held target");
      await Bun.sleep(5);
    }
    lease.cancel(new ServerShutdownError());
    const result = await Promise.race([pending, Bun.sleep(1_500).then(() => { throw new Error("cut was not delivered while the slot was held"); })]);
    for (const hold of holds) hold.release();
    await Bun.sleep(30);
    return { result, first, second, logCtx };
  } finally { await cleanup(); }
}
test("a combo cut while its second target is queued, after the first target sent, is not resendable", async () => {
  const { result, first, second } = await comboCut(true, "responses");
  expectNotResendable(result.response, result.text);
  expect(result.text).toContain("OpenCodex was restarting");
  expect(first).toHaveLength(1);
  expect(second).toHaveLength(0);
});
test("a combo cut before any target sent keeps the retryable shutdown, not an overload", async () => {
  const { result, first, second } = await comboCut(false, "responses");
  expect(result.response.status).toBe(503);
  expect(result.response.headers.get("retry-after")).toBe("5");
  expect(shutdownBody(result.text).code).toBe("server_shutdown");
  expect(first).toHaveLength(0);
  expect(second).toHaveLength(0);
});
for (const wire of ["chat", "messages"] as const) {
  test(`a combo cut after its first target sent is not resendable on translated ${wire}`, async () => {
    const { result, first, second } = await comboCut(true, wire);
    expect(result.response.status).toBe(429);
    expect(result.response.headers.get("x-should-retry")).toBe("false");
    expect(result.response.headers.has("retry-after")).toBe(false);
    expect(result.text).toContain("upstream_reset_replay_refused");
    expect(result.text).toContain("OpenCodex was restarting");
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });
  test(`a combo cut before any target sent stays retryable on translated ${wire}`, async () => {
    const { result, first, second } = await comboCut(false, wire);
    expect(result.response.status).toBe(wire === "messages" ? 529 : 503);
    expect(result.response.headers.get("retry-after")).toBe("5");
    expect(result.response.headers.has("x-should-retry")).toBe(false);
    if (wire === "chat") expect(result.text).toContain("server_shutdown");
    expect(result.text).not.toContain("server_is_overloaded");
    expect(first).toHaveLength(0);
    expect(second).toHaveLength(0);
  });
}
