import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { abortAndReleaseAllTurns, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { ServerShutdownError } from "../../src/lib/abort";
import { createTurnDispatchReceipt } from "../../src/lib/provider-admission-wait";
import type { ServerWebSocket } from "bun";
import { relaySseWithFailedTail } from "../../src/server/relay";
import { restartRefusalFrame } from "../../src/server/restart-refusal-tail";
import { turnCutResponse } from "../../src/server/responses/core-errors";
import { pumpResponsesSseToWebSocket, type WsData } from "../../src/server/ws-bridge";
import { codexRetryVerdict } from "../helpers/codex-sse-retry-rule";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
const hubKey = `ocx_data_${"e".repeat(40)}`;
let home: string, saved: string | undefined, rel: (() => void) | undefined, proxy: ReturnType<typeof startServer> | undefined;
beforeEach(() => {
  saved = process.env.OPENCODEX_HOME; home = mkdtempSync(join(tmpdir(), "ocx-probe-")); process.env.OPENCODEX_HOME = home; rel = acquireOwnedSpendHome();
  saveConfig({ port: 0, hostname: "0.0.0.0", defaultProvider: "fixture", apiKeys: [{ id: "k", name: "f", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
    providers: { fixture: { adapter: "openai-chat", authMode: "key", apiKey: "k", baseUrl: "https://fixture.test/v1", models: ["m"] } },
    clientIntegrations: { codex: false }, checkForUpdates: false, syncResumeHistory: false } as never);
  proxy = startServer(0);
});
afterEach(async () => { await proxy?.stop(true); resetLifecycleDrainStateForTests(); rel?.(); if (saved === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = saved; });
// A translated or native provider streams a first delta, then a forced restart cuts the turn while the next read
// is pending. The client already holds deltas, so the last thing it reads must say the request may have run and was
// not retried (the replay refusal), never a transport failure, an overload, or a bare end that a retry loop resends.
const routes = [
  ["/v1/responses", { model: "m", input: "hi", stream: true }],
  ["/v1/chat/completions", { model: "m", messages: [{ role: "user", content: "hi" }], stream: true }],
  ["/v1/messages", { model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }], stream: true }],
] as const;
for (const [path, body] of routes) for (const closeOnAbort of [false, true]) {
  test(`a restart cutting ${path} after a delta (${closeOnAbort ? "clean close" : "rejected read"}) ends with the no-retry error`, async () => {
    const realFetch = globalThis.fetch;
    let sends = 0;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("https://fixture.test/")) return realFetch(input, init);
      sends += 1;
      const signal = init?.signal as AbortSignal;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"first delta"},"finish_reason":null}]}\n\n'));
          signal.addEventListener("abort", () => { try { if (closeOnAbort) controller.close(); else controller.error(signal.reason); } catch { /* already closed */ } }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } }));
    }) as unknown as typeof fetch;
    const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
    for (const spy of quiet) spy.mockImplementation(() => {});
    try {
      const res = await realFetch(`http://127.0.0.1:${proxy!.port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${hubKey}`, "x-forwarded-for": "203.0.113.10" },
        body: JSON.stringify(body),
      });
      const reader = res.body!.getReader();
      let text = "";
      let cut = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += new TextDecoder().decode(value);
          if (!cut && text.includes("first delta")) { cut = true; abortAndReleaseAllTurns(); }
        }
      } catch { /* a reset is asserted below by the missing tail */ }
      expect(sends).toBe(1);
      expect(text).toContain("first delta");
      expect(text).toContain("upstream_reset_replay_refused");
      expect(text).not.toContain("overloaded_error");
      expect(text).not.toContain("could not reach");
      expect(text).not.toContain("server_shutdown");
      // The Responses route speaks to Codex, which resends anything it does not recognize as final.
      if (path === "/v1/responses") expect(codexRetryVerdict(text)).toBe("final");
    } finally { globalThis.fetch = realFetch; for (const spy of quiet) spy.mockRestore(); }
  });
}

// The native Responses relay writes its own failed tail when the upstream read dies. A shutdown read error after a
// possible send carries the replay refusal; before a send it stays the retryable server_shutdown error.
for (const sent of [true, false]) {
  test(`the native relay tail for a restart cut ${sent ? "after" : "before"} a send is ${sent ? "the replay refusal" : "server_shutdown"}`, async () => {
    const receipt = createTurnDispatchReceipt();
    if (sent) receipt.commit();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n'));
      },
      pull() { throw new ServerShutdownError(); },
    });
    const text = await new Response(relaySseWithFailedTail(source, new AbortController(), undefined, { restartReceipt: receipt })).text();
    expect(text).toContain(sent ? "upstream_reset_replay_refused" : "server_shutdown");
    expect(codexRetryVerdict(text)).toBe(sent ? "final" : "retried");
    expect(text).not.toContain(sent ? "server_shutdown" : "upstream_reset_replay_refused");
  });
}

// A native stream a restart cut ends in the proxy's refusal tail. On a Responses WebSocket that tail is not forwarded
// as an event: it becomes the same top-level 429 error frame every other WebSocket cut answers with.
test("the pump turns the proxy's restart refusal tail into the top-level 429 error frame", async () => {
  const receipt = createTurnDispatchReceipt();
  receipt.commit();
  const frames: Array<{ type: string; status?: number; error?: { code?: string }; headers?: Record<string, string> }> = [];
  const ws = { readyState: 1, data: {} as WsData, send(message: string) { frames.push(JSON.parse(message)); return 1; } } as unknown as ServerWebSocket<WsData>;
  const encoder = new TextEncoder();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n'));
      controller.enqueue(restartRefusalFrame(encoder, "responses"));
      controller.close();
    },
  });
  await pumpResponsesSseToWebSocket(ws, source, { restartCut: () => turnCutResponse(new ServerShutdownError(), receipt) });
  expect(frames.map(frame => frame.type)).toEqual(["response.output_text.delta", "error"]);
  expect(frames[1]!.status).toBe(429);
  expect(frames[1]!.error?.code).toBe("upstream_reset_replay_refused");
  expect(frames[1]!.headers?.["retry-after"]).toBeUndefined();
});

// A terminal whose closing blank line never arrived, then the cut. The native tee relay flushes the buffered frame into
// the body, so the caller does receive the genuine terminal there.
test("the native tee relay delivers an undelimited terminal that the cut interrupts", async () => {
  const receipt = createTurnDispatchReceipt();
  receipt.commit();
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"id":"r"}}'));
    },
    pull() { throw new ServerShutdownError(); },
  });
  const text = await new Response(relaySseWithFailedTail(source, new AbortController(), undefined, { restartReceipt: receipt })).text();
  expect(codexRetryVerdict(text)).toBe("completed");
  expect(text).not.toContain("upstream_reset_replay_refused");
});

// The WebSocket pump counts a terminal as seen only after it sent the frame, so a buffered undelimited terminal that the
// cut ended is answered with the refusal.
test("the pump answers a buffered undelimited terminal that a cut ended with the 429 error frame", async () => {
  const receipt = createTurnDispatchReceipt();
  receipt.commit();
  const frames: Array<{ type: string; status?: number; error?: { code?: string } }> = [];
  const ws = { readyState: 1, data: {} as WsData, send(message: string) { frames.push(JSON.parse(message)); return 1; } } as unknown as ServerWebSocket<WsData>;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","response":{"id":"r"}}'));
    },
    pull() { throw new ServerShutdownError(); },
  });
  await pumpResponsesSseToWebSocket(ws, source, { restartCut: () => turnCutResponse(new ServerShutdownError(), receipt) });
  expect(frames.map(frame => frame.type)).toEqual(["error"]);
  expect(frames[0]!.status).toBe(429);
  expect(frames[0]!.error?.code).toBe("upstream_reset_replay_refused");
});

// The provider sends a delta and then a bare error event, and the body closes cleanly as the cut lands. The saved
// provider error (rate_limit_exceeded) is a terminal Codex retries; the cut decides the answer, by the receipt.
const savedErrorBody = () => new TextEncoder().encode(
  'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n'
  + 'event: error\ndata: {"type":"error","error":{"code":"rate_limit_exceeded","message":"Rate limit reached"}}\n\n');
for (const sent of [true, false]) {
  test(`the native tee relay answers a clean close during a cut by the receipt, not the saved provider error (${sent ? "sent" : "unsent"})`, async () => {
    const receipt = createTurnDispatchReceipt();
    if (sent) receipt.commit();
    const upstream = new AbortController();
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(savedErrorBody()); },
      pull(controller) { upstream.abort(new ServerShutdownError()); controller.close(); },
    });
    const text = await new Response(relaySseWithFailedTail(source, upstream, undefined, { restartReceipt: receipt })).text();
    expect(text).not.toContain("rate_limit_exceeded\",\"message\":\"Rate limit reached\"}},\"last_error");
    expect(text).toContain(sent ? "upstream_reset_replay_refused" : "server_shutdown");
    expect(codexRetryVerdict(text)).toBe(sent ? "final" : "retried");
  });
}

test("the tee relay keeps translating the saved provider error when no cut was recorded", async () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(savedErrorBody()); controller.close(); },
  });
  const text = await new Response(relaySseWithFailedTail(source, new AbortController(), undefined, { restartReceipt: createTurnDispatchReceipt() })).text();
  expect(text).toContain("rate_limit_exceeded");
  expect(text).not.toContain("upstream_reset_replay_refused");
});

// After a delta, the lease records the cut and a transport reset rejects the next read with an ordinary Error (not a
// ServerShutdownError). The reset is the cut's consequence, so the answer is the receipt's, not a retryable upstream_reset.
for (const sent of [true, false]) {
  test(`the native tee relay answers a read rejection that follows a cut by the receipt (${sent ? "sent" : "unsent"})`, async () => {
    const receipt = createTurnDispatchReceipt();
    if (sent) receipt.commit();
    const upstream = new AbortController();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n'));
      },
      pull() { upstream.abort(new ServerShutdownError()); throw new Error("socket reset"); },
    });
    const text = await new Response(relaySseWithFailedTail(source, upstream, undefined, { restartReceipt: receipt })).text();
    expect(text).not.toContain("upstream_reset\"");
    expect(text).toContain(sent ? "upstream_reset_replay_refused" : "server_shutdown");
    expect(codexRetryVerdict(text)).toBe(sent ? "final" : "retried");
  });
}

test("the tee relay keeps the transport tail for a read rejection when no cut was recorded", async () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\n'));
    },
    pull() { throw new Error("socket reset"); },
  });
  const text = await new Response(relaySseWithFailedTail(source, new AbortController(), undefined, { restartReceipt: createTurnDispatchReceipt() })).text();
  expect(text).toContain("upstream_reset");
  expect(text).not.toContain("upstream_reset_replay_refused");
});
