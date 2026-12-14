import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { ServerShutdownError } from "../../src/lib/abort";
import * as claudeModule from "../../src/server/claude-messages";
import { abortAndReleaseAllTurns, resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import * as responsesModule from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * A forced restart that escapes a route handler as a thrown exception is answered by the admitted-turn
 * wrapper, with the envelope of the matched route (Anthropic for every /v1/messages spelling, the strict
 * alias and token counting included) and exactly one request-log row, never a 500 or a second row.
 */
const hubKey = `ocx_data_${"e".repeat(40)}`;
let home: string;
let savedHome: string | undefined;
let release: (() => void) | undefined;
let proxy: ReturnType<typeof import("../../src/server").startServer> | undefined;

beforeEach(async () => {
  savedHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-escaped-restart-"));
  process.env.OPENCODEX_HOME = home;
  release = acquireOwnedSpendHome();
  clearRequestLogsForTests();
  const config = {
    port: 0, hostname: "0.0.0.0", defaultProvider: "fixture", websockets: true,
    apiKeys: [{ id: "k", name: "fixture", key: hubKey, createdAt: "2026-01-01T00:00:00.000Z" }],
    providers: { fixture: { adapter: "openai-chat", authMode: "key", apiKey: "fixture-key", baseUrl: "https://fixture.test/v1", models: ["m"] } },
    clientIntegrations: { codex: false }, checkForUpdates: false, syncResumeHistory: false,
  } as unknown as OcxConfig;
  saveConfig(config);
  proxy = (await import("../../src/server")).startServer(0);
});
afterEach(async () => {
  await proxy?.stop(true); proxy = undefined;
  resetLifecycleDrainStateForTests();
  release?.();
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = savedHome;
  removeTreeWithRetry(home);
});

const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${proxy!.port}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${hubKey}`, "x-forwarded-for": "203.0.113.10" },
  body: JSON.stringify(body),
});

test("a restart escaping the Responses route is the no-retry refusal with exactly one request-log row", async () => {
  const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of quiet) spy.mockImplementation(() => {});
  const handler = spyOn(responsesModule, "handleResponses").mockImplementation((async (_req: Request, _config: OcxConfig, _log: unknown, options: { turnAdmissionLease?: { dispatchReceipt: { commit(): void } } }) => {
    options.turnAdmissionLease!.dispatchReceipt.commit();
    throw new ServerShutdownError();
  }) as unknown as typeof responsesModule.handleResponses);
  try {
    const response = await post("/v1/responses", { model: "m", input: "hi", stream: false });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    await response.text();
    // Exactly one final row: the handler no longer finalizes an escaped restart before the wrapper does.
    const rows = getRequestLogEntries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(429);
  } finally { handler.mockRestore(); for (const spy of quiet) spy.mockRestore(); }
});

test("an unsent restart on the strict Messages alias and its token count is the Anthropic 529", async () => {
  const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of quiet) spy.mockImplementation(() => {});
  const messages = spyOn(claudeModule, "handleClaudeMessages").mockImplementation((async () => { throw new ServerShutdownError(); }) as unknown as typeof claudeModule.handleClaudeMessages);
  const counting = spyOn(claudeModule, "handleClaudeCountTokens").mockImplementation((async () => { throw new ServerShutdownError(); }) as unknown as typeof claudeModule.handleClaudeCountTokens);
  try {
    for (const path of ["/strict/v1/messages", "/strict/v1/messages/count_tokens", "/v1/messages"]) {
      const response = await post(path, { model: "m", max_tokens: 4, messages: [{ role: "user", content: "hi" }] });
      const text = await response.text();
      expect(`${path} ${response.status}`).toBe(`${path} 529`);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(text).toContain('"type":"error"');
    }
  } finally { messages.mockRestore(); counting.mockRestore(); for (const spy of quiet) spy.mockRestore(); }
});

// The lease is cut, then the caller disconnects, then the cut escapes the handler: the wrapper has no answer to
// give the departed caller, yet the request owes exactly one row. The caller saw nothing, so the row is its own
// 499 client_cancel, and it still records the cut (server_shutdown).
test("a restart cut, then the caller leaving, writes exactly one 499 row that still records the cut", async () => {
  const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of quiet) spy.mockImplementation(() => {});
  const started = Promise.withResolvers<void>();
  const handler = spyOn(responsesModule, "handleResponses").mockImplementation((async (req: Request, _config: OcxConfig, _log: unknown, options: { turnAdmissionLease?: { dispatchReceipt: { commit(): void } } }) => {
    options.turnAdmissionLease!.dispatchReceipt.commit();
    started.resolve();
    await new Promise<void>(resolve => req.signal.addEventListener("abort", () => resolve(), { once: true }));
    throw new ServerShutdownError();
  }) as unknown as typeof responsesModule.handleResponses);
  const client = new AbortController();
  try {
    const pending = fetch(`http://127.0.0.1:${proxy!.port}/v1/responses`, {
      method: "POST", signal: client.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${hubKey}`, "x-forwarded-for": "203.0.113.10" },
      body: JSON.stringify({ model: "m", input: "hi", stream: false }),
    }).catch(() => undefined);
    await started.promise;
    abortAndReleaseAllTurns();
    client.abort();
    await pending;
    const deadline = Date.now() + 3_000;
    while (getRequestLogEntries().length === 0 && Date.now() < deadline) await Bun.sleep(10);
    await Bun.sleep(100);
    const rows = getRequestLogEntries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(499);
    expect(rows[0]!.closeReason).toBe("client_cancel");
    expect(rows[0]!.errorCode).toBe("server_shutdown");
    // The status stays the caller's own, but restart impact stays visible: the cause is the restart, not a client cancel.
    expect(rows[0]!.failureCause).toBe("server-restart");
  } finally { handler.mockRestore(); for (const spy of quiet) spy.mockRestore(); }
});

// A Responses WebSocket turn that throws the forced-restart exception is framed like a returned cut answer.
async function wsErrorFrame(commit: boolean): Promise<{ status: number; headers: Record<string, string>; error: { code?: string } }> {
  const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
  for (const spy of quiet) spy.mockImplementation(() => {});
  const handler = spyOn(responsesModule, "handleResponses").mockImplementation((async (_req: Request, _config: OcxConfig, _log: unknown, options: { turnAdmissionLease?: { dispatchReceipt: { commit(): void } } }) => {
    if (commit) options.turnAdmissionLease!.dispatchReceipt.commit();
    throw new ServerShutdownError();
  }) as unknown as typeof responsesModule.handleResponses);
  try {
    const target = new URL("/v1/responses", `http://127.0.0.1:${proxy!.port}`);
    target.protocol = "ws:";
    return await new Promise(resolve => {
      const socket = new WebSocket(target, { headers: { "X-OpenCodex-API-Key": hubKey } } as unknown as string[]);
      const timer = setTimeout(() => { socket.close(); throw new Error("no error frame arrived"); }, 5_000);
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "response.create", model: "m", input: "hi" })));
      socket.addEventListener("message", event => {
        const frame = JSON.parse(String(event.data));
        if (frame.type !== "error") return;
        clearTimeout(timer); socket.close(); resolve(frame);
      });
    });
  } finally { handler.mockRestore(); for (const spy of quiet) spy.mockRestore(); }
}

test("a restart escaping a Responses WebSocket turn after a send is the no-retry error frame", async () => {
  const frame = await wsErrorFrame(true);
  expect(frame.status).toBe(429);
  expect(frame.error.code).toBe("upstream_reset_replay_refused");
  // A WebSocket frame carries only the headers its framing allows (as for a returned cut answer): the 429 status and the
  // refusal code are the no-retry signal, and no Retry-After advice rides on it.
  expect(frame.headers["retry-after"]).toBeUndefined();
});

test("a restart escaping a Responses WebSocket turn before a send is the retryable error frame", async () => {
  const frame = await wsErrorFrame(false);
  expect(frame.status).toBe(503);
  expect(frame.error.code).toBe("server_shutdown");
  expect(frame.headers["retry-after"]).toBe("5");
});

// A translated provider streams a first delta over the Responses WebSocket, then the lease is cut while the next
// read is pending. The tracked stream rejects (or, when the upstream closes cleanly, ends with no terminal): either
// way the frames already sent stay, and the turn ends with the receipt's no-retry answer, not a 502.
for (const closeOnAbort of [false, true]) {
  test(`a restart cutting a translated Responses WebSocket stream mid-delta (${closeOnAbort ? "clean close" : "rejected read"}) is the no-retry error frame`, async () => {
    const quiet = [spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "error")];
    for (const spy of quiet) spy.mockImplementation(() => {});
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
    try {
      const target = new URL("/v1/responses", `http://127.0.0.1:${proxy!.port}`);
      target.protocol = "ws:";
      const frames: Array<{ type: string; status?: number; delta?: string; error?: { code?: string }; headers?: Record<string, string> }> = [];
      const done = await new Promise<(typeof frames)[number]>((resolve, reject) => {
        const socket = new WebSocket(target, { headers: { "X-OpenCodex-API-Key": hubKey } } as unknown as string[]);
        const timer = setTimeout(() => { socket.close(); reject(new Error(`no final frame; saw ${frames.map(frame => frame.type)}`)); }, 8_000);
        let cut = false;
        socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "response.create", model: "m", input: "hi" })));
        socket.addEventListener("message", event => {
          const frame = JSON.parse(String(event.data));
          frames.push(frame);
          if (frame.type === "response.output_text.delta" && !cut) { cut = true; abortAndReleaseAllTurns(); }
          if (frame.type === "error") { clearTimeout(timer); socket.close(); resolve(frame); }
        });
      });
      expect(sends).toBe(1);
      expect(frames.some(frame => frame.type === "response.output_text.delta")).toBe(true);
      expect(done.status).toBe(429);
      expect(done.error?.code).toBe("upstream_reset_replay_refused");
      expect(done.headers?.["retry-after"]).toBeUndefined();
    } finally { globalThis.fetch = realFetch; for (const spy of quiet) spy.mockRestore(); }
  });
}
