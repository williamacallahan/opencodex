import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as clientEncoderDelivery from "../../src/server/inference/client-encoder-delivery";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { ServerShutdownError } from "../../src/lib/abort";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../src/providers/key-failover";
import { resetProviderRequestPacingForTest } from "../../src/providers/request-pacing";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { resetLifecycleDrainStateForTests, tryAdmitTurn } from "../../src/server/lifecycle";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeCompactionFixture } from "../helpers/compaction-routing-fixtures";

/**
 * Every place the hub buffers or collects an upstream stream or body before answering the caller
 * must answer a forced restart by the turn's receipt (restart-cut-answer.ts): after one send and
 * before any terminal output, the no-retry refusal in the route's own envelope; with nothing sent,
 * the retryable shutdown answer. Each row is one collector; the unsent control cuts the lease before
 * the handler runs, so the upstream is never reached.
 */
type Envelope = "openai" | "anthropic";
interface Row {
  readonly name: string;
  readonly envelope: Envelope;
  /** What the held upstream answers: its status, content type and the first bytes it sends before stalling. */
  readonly upstream: { readonly status: number; readonly type: string; readonly first: string };
  readonly config: () => OcxConfig;
  /** The direct client encoder this row must reach (asserted, so a row cannot silently take the native lane). */
  readonly direct?: "chat" | "messages";
  readonly call: (config: OcxConfig, lease: NonNullable<ReturnType<typeof tryAdmitTurn>>) => Promise<Response>;
}

const NAME = "collector-fixture";
const KEY = "fixture-key-alpha";
const originalFetch = globalThis.fetch;
let home: string;
let previousHome: string | undefined;
let releaseOwner: () => void;
let sends: number;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-restart-cut-collectors-"));
  process.env.OPENCODEX_HOME = home;
  releaseOwner = acquireOwnedSpendHome();
  sends = 0;
  clearKeyCooldowns(); forgetApiKeyRotationCursor(); resetProviderRequestPacingForTest();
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

function config(adapter: string, extra: Record<string, unknown> = {}, baseUrl = "https://gateway.example/v1", name = NAME, direct = false): OcxConfig {
  const built = { port: 0, defaultProvider: name, protocols: { rollout: { managedMessagesNative: true, ...(direct ? { directEncoders: true } : {}) } }, providers: { [name]: {
    adapter, baseUrl, authMode: "key", apiKey: KEY, apiKeySelectionRevision: "fixture-revision", models: ["test", "claude-x"],
    allowPrivateNetwork: true, ...extra,
  } } } as unknown as OcxConfig;
  saveConfig(built);
  return built;
}
const json = (body: unknown): BodyInit => JSON.stringify(body);
const postJson = (path: string, body: unknown): Request => new Request(`http://localhost${path}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: json(body),
});
const ids = () => ({ requestId: "fixture-collector", start: Date.now() });
const chat = (c: OcxConfig, lease: Parameters<Row["call"]>[1]) => handleChatCompletions(
  postJson("/v1/chat/completions", { model: `${NAME}/test`, messages: [{ role: "user", content: "fixture question" }], stream: false }),
  c, { model: "", provider: "" }, { ...ids(), turnAdmissionLease: lease });
const messages = (model: string) => (c: OcxConfig, lease: Parameters<Row["call"]>[1]) => handleClaudeMessages(
  postJson("/v1/messages", { model: `${NAME}/${model}`, max_tokens: 16, messages: [{ role: "user", content: "fixture question" }] }),
  c, { model: "", provider: "" }, { ...ids(), turnAdmissionLease: lease });
const responses = (c: OcxConfig, lease: Parameters<Row["call"]>[1]) => handleResponses(
  postJson("/v1/responses", { model: `${NAME}/test`, input: "fixture question", stream: false, store: false }),
  c, { model: "", provider: "" }, { turnAdmissionLease: lease });
const compact = (c: OcxConfig, lease: Parameters<Row["call"]>[1]) => handleResponsesCompact(
  postJson("/v1/responses/compact", { model: `${c.defaultProvider}/test`, input: [{ role: "user", content: "fixture question" }], stream: false }),
  c, { model: "", provider: "" }, lease);

const RESPONSES_SSE = { status: 200, type: "text/event-stream",
  first: 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_fixture","status":"in_progress","output":[]}}\n\n' };
const CHAT_SSE = { status: 200, type: "text/event-stream",
  first: 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n' };
const ANTHROPIC_SSE = { status: 200, type: "text/event-stream",
  first: 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-x","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' };
const UNRECOGNIZED_BODY = { status: 200, type: "text/plain", first: '{"id":"partial","output":[' };
const PARTIAL_JSON = { status: 200, type: "application/json", first: '{"id":"partial","choices":[' };
const CHAT_FINISHED = { status: 200, type: "text/event-stream",
  first: 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"done"},"finish_reason":"stop"}]}\n\n' };
const PARTIAL_ERROR = { status: 503, type: "application/json", first: '{"error":{"message":"fixture over' };

const ROWS: readonly Row[] = [
  { name: "translated Chat (chat-completions.ts collectChatCompletion)", envelope: "openai", upstream: RESPONSES_SSE, config: () => config("openai-responses"), call: chat },
  { name: "native Chat JSON read (chat-native.ts readBoundedResponseBody)", envelope: "openai", upstream: PARTIAL_JSON, config: () => config("openai-chat"), call: chat },
  { name: "native Chat SSE fold (chat-native.ts collectChatCompletion)", envelope: "openai", upstream: CHAT_SSE, config: () => config("openai-chat"), call: chat },
  { name: "native Chat error body (chat-native.ts upstream error read)", envelope: "openai", upstream: PARTIAL_ERROR, config: () => config("openai-chat"), call: chat },
  { name: "translated Messages (claude-messages.ts collectAnthropicMessage)", envelope: "anthropic", upstream: RESPONSES_SSE, config: () => config("openai-responses"), call: messages("test") },
  { name: "native Messages JSON read (messages-native.ts readBoundedResponseBody)", envelope: "anthropic", upstream: PARTIAL_JSON, config: () => config("anthropic"), call: messages("claude-x") },
  { name: "native Messages SSE fold (messages-native.ts collectAnthropicMessage)", envelope: "anthropic", upstream: ANTHROPIC_SSE, config: () => config("anthropic"), call: messages("claude-x") },
  { name: "native Messages error body (messages-native.ts upstream error read)", envelope: "anthropic", upstream: PARTIAL_ERROR, config: () => config("anthropic"), call: messages("claude-x") },
  { name: "Responses SSE fold (handleResponses non-streaming)", envelope: "openai", upstream: RESPONSES_SSE, config: () => config("openai-responses", { responsesStreamOnly: true }), call: responses },
  { name: "native compact buffer (compact-buffer.ts bufferCompactResponse)", envelope: "openai", upstream: PARTIAL_JSON,
    config: () => config("openai-responses", {}, "https://api.openai.com/v1", "openai-apikey"), call: compact },
  // Mechanism sweep (restart-cut inventory): the direct encoders and the direct Responses error-body reads.
  // Native Chat answers before direct-encoder selection, so the Chat row needs a concrete Anthropic provider.
  { name: "direct-encoder Chat (client-encoder-delivery.ts collectChatCompletionResponse)", envelope: "openai", upstream: ANTHROPIC_SSE, direct: "chat",
    config: () => config("anthropic", {}, undefined, undefined, true), call: chat },
  { name: "direct-encoder Messages (client-encoder-delivery.ts collectAnthropicMessageResponse)", envelope: "anthropic", upstream: CHAT_SSE, direct: "messages",
    config: () => config("openai-chat", {}, undefined, undefined, true), call: messages("test") },
  // A successful body with no recognized content type is relayed live, tracked by the lease: its json() read.
  { name: "translated Chat unrecognized body (chat-completions.ts response.json)", envelope: "openai", upstream: UNRECOGNIZED_BODY, config: () => config("openai-responses"), call: chat },
  { name: "translated Messages unrecognized body (claude-messages.ts response.json)", envelope: "anthropic", upstream: UNRECOGNIZED_BODY, config: () => config("openai-responses"), call: messages("test") },
  { name: "routed compact unrecognized body (compact.ts response.json)", envelope: "openai", upstream: UNRECOGNIZED_BODY, config: () => config("openai-responses"), call: compact },
  { name: "routed compact held internal SSE (compact.ts consumeForInspection)", envelope: "openai", upstream: RESPONSES_SSE, config: () => config("openai-responses"), call: compact },
  { name: "Responses native error body (passthrough-delivery.ts readDisplaySafeErrorBody)", envelope: "openai", upstream: PARTIAL_ERROR, config: () => config("openai-responses"), call: responses },
  { name: "Responses translated error body (adapter-dispatch.ts readDisplaySafeErrorBody)", envelope: "openai", upstream: PARTIAL_ERROR, config: () => config("openai-chat"), call: responses },
  { name: "Responses translated fold (adapter-delivery.ts non-streaming buffer)", envelope: "openai", upstream: CHAT_SSE, config: () => config("openai-chat"), call: responses },
  { name: "routed compact fallback (compact.ts routed fold)", envelope: "openai", upstream: CHAT_SSE, config: () => config("openai-chat"), call: compact },
];

function heldFetch(upstream: Row["upstream"]): typeof fetch {
  return (async (_input, init) => {
    sends += 1;
    const signal = init?.signal as AbortSignal | undefined;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(upstream.first));
        signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    }), { status: upstream.status, headers: { "content-type": upstream.type } });
  }) as typeof fetch;
}

function quietLogs() {
  const spies = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of spies) spy.mockImplementation(() => {});
  return () => { for (const spy of spies) spy.mockRestore(); };
}

for (const row of ROWS) {
  test(`${row.name}: a cut after one send, before any terminal output, is the no-retry refusal`, async () => {
    const restore = quietLogs();
    globalThis.fetch = heldFetch(row.upstream);
    const lease = tryAdmitTurn()!;
    const delivery = spyOn(clientEncoderDelivery, "deliverClientEncodedResponse");
    const pending = row.call(row.config(), lease).then(async response => ({ response, text: await response.text() }));
    void pending.catch(() => {});
    try {
      const deadline = Date.now() + 2_000;
      while (sends === 0) {
        if (Date.now() > deadline) throw new Error("the upstream was never reached");
        await Bun.sleep(5);
      }
      await Bun.sleep(60);
      lease.cancel(new ServerShutdownError());
      const { response, text } = await Promise.race([pending, Bun.sleep(3_000).then(() => { throw new Error("the collector outlived the cut"); })]);
      expect(response.status).toBe(429);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.has("retry-after")).toBe(false);
      expect(text).toContain(row.envelope === "anthropic" ? "OpenCodex was restarting" : "upstream_reset_replay_refused");
      if (row.envelope === "anthropic") expect(text).toContain('"type":"error"');
      expect(sends).toBe(1);
      if (row.direct) expect(delivery.mock.calls.map(call => call[0].encoder.protocol)).toContain(row.direct);
      else expect(delivery).not.toHaveBeenCalled();
    } finally { delivery.mockRestore(); restore(); lease.release(); await pending.catch(() => undefined); }
  }, 10_000);

  test(`${row.name}: an unsent control is the retryable shutdown answer`, async () => {
    const restore = quietLogs();
    globalThis.fetch = heldFetch(row.upstream);
    const lease = tryAdmitTurn()!;
    lease.cancel(new ServerShutdownError());
    try {
      const response = await row.call(row.config(), lease);
      const text = await response.text();
      expect(response.headers.get("retry-after")).toBe("5");
      expect(response.headers.get("x-should-retry")).toBeNull();
      expect(response.status).toBe(row.envelope === "anthropic" ? 529 : 503);
      expect(text).not.toContain("upstream_reset_replay_refused");
      expect(sends).toBe(0);
    } finally { restore(); lease.release(); }
  }, 10_000);
}

/**
 * Native Chat with a parsed finish_reason but no [DONE] or EOF when the cut arrives. The relay has not
 * delivered a terminal yet, so the collected completion is not served: the receipt's answer wins over
 * the buffered prefix, and no finish_reason in hand turns a turn that may have run into a 200 or a
 * retryable failure. (A terminal the relay already accepted keeps precedence; that ordering is not
 * provable here because the collector keeps reading to EOF, which is why the receipt decides.)
 */
test("native Chat with a parsed finish_reason but no [DONE] at the cut is the no-retry refusal", async () => {
  const restore = quietLogs();
  globalThis.fetch = heldFetch(CHAT_FINISHED);
  const lease = tryAdmitTurn()!;
  const pending = chat(config("openai-chat"), lease).then(async response => ({ response, text: await response.text() }));
  void pending.catch(() => {});
  try {
    while (sends === 0) await Bun.sleep(5);
    await Bun.sleep(60);
    lease.cancel(new ServerShutdownError());
    const { response, text } = await Promise.race([pending, Bun.sleep(3_000).then(() => { throw new Error("the collector outlived the cut"); })]);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(text).toContain("upstream_reset_replay_refused");
  } finally { restore(); lease.release(); await pending.catch(() => undefined); }
}, 10_000);

/**
 * `consumeForInspection` labels where a reported terminal came from. A terminal in the bytes is
 * `observed`; a clean end with none is `eof`; a rejected read is `read_error`. (A frame the relay wrote
 * itself is recorded beside the stream, not in it, so client bytes stay unchanged; see
 * `hasProxySynthesizedTerminal`.)
 */
test("consumeForInspection labels an observed terminal, a clean end and a rejected read apart", async () => {
  const { consumeForInspection } = await import("../../src/server/relay");
  const run = (make: (controller: ReadableStreamDefaultController<Uint8Array>) => void) => new Promise<[string, string | undefined]>(resolve => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { make(controller); } });
    consumeForInspection(body, (status, _override, origin) => resolve([status, origin]));
  });
  const failed = new TextEncoder().encode('event: response.failed\ndata: {"type":"response.failed","response":{"id":"r","status":"failed","error":{"message":"fixture"}}}\n\n');
  expect(await run(controller => { controller.enqueue(failed); })).toEqual(["failed", "observed"]);
  expect(await run(controller => { controller.close(); })).toEqual(["incomplete", "eof"]);
  expect(await run(controller => { controller.error(new Error("reset")); })).toEqual(["failed", "read_error"]);
});

/**
 * When the cut closes a passthrough body cleanly with no terminal, the relay writes its own
 * response.incomplete. Its bytes are the same frame a provider could send, so the proxy records that it
 * wrote one beside the stream (the request context), never in it: a consumer that parses the frame is
 * labelled "observed" by `consumeForInspection` and must still ask `hasProxySynthesizedTerminal` before
 * taking it as evidence of what the provider did. Client bytes are unchanged.
 */
test("a relay-synthesized incomplete is recorded as the proxy's and leaves client bytes unchanged", async () => {
  const { relaySseWithFailedTail, consumeForInspection, adapterEofIncompleteFrame, doneFrame } = await import("../../src/server/relay");
  const { relaySseEagerBounded: eager } = await import("../../src/server/relay-eager");
  const { hasProxySynthesizedTerminal } = await import("../../src/lib/client-error-body");
  const encoder = new TextEncoder();
  const created = encoder.encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r","status":"in_progress","output":[]}}\n\n');
  const closedBody = () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(created); controller.close(); } });
  const drain = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); }
    return new Uint8Array(Buffer.concat(chunks));
  };
  const expected = new Uint8Array(Buffer.concat([created, adapterEofIncompleteFrame(encoder), doneFrame(encoder)]));
  const plainContext = {};
  const plain = await drain(relaySseWithFailedTail(closedBody(), new AbortController(), undefined, {}));
  const markedContext = {};
  const marked = await drain(relaySseWithFailedTail(closedBody(), new AbortController(), undefined, { proxyErrorContext: markedContext }));
  // The proxy's mark leaves the bytes exactly as they were without it.
  expect(Buffer.from(marked).equals(Buffer.from(plain))).toBe(true);
  expect(Buffer.from(marked).equals(Buffer.from(expected))).toBe(true);
  expect(hasProxySynthesizedTerminal(markedContext)).toBe(true);
  expect(hasProxySynthesizedTerminal(plainContext)).toBe(false);
  // The inspector sees the frame as a terminal in the bytes: the origin alone cannot tell it from a provider's.
  const label = await new Promise<string | undefined>(resolve => {
    consumeForInspection(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(marked); controller.close(); } }), (_status, _override, origin) => resolve(origin));
  });
  expect(label).toBe("observed");
  // The eager relay marks its synthesized terminal the same way.
  const eagerContext = {};
  const eagerBytes = await drain(eager(closedBody(), new AbortController(), { inspectChunk: () => {}, finishInspection: () => {}, sawTerminal: () => false, onSynthetic: () => {}, onClientCancel: () => {} } as never, { proxyErrorContext: eagerContext }));
  expect(Buffer.from(eagerBytes).includes(Buffer.from(adapterEofIncompleteFrame(encoder)))).toBe(true);
  expect(hasProxySynthesizedTerminal(eagerContext)).toBe(true);
});
