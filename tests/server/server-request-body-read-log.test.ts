import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { encodeMessage } from "../../src/lib/eventstream-decoder";
import { saveCredential } from "../../src/oauth/store";
import { startServer } from "../../src/server";
import { handleResponsesCompact } from "../../src/server/responses";
import { clearRequestLogsForTests, getRequestLogEntries, requestLogEntryFromPersistedUsage, type RequestLogContext } from "../../src/server/request-log";
import { readUsageEntries, resetUsageReadCacheForTests } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { loopbackAdmission } from "../helpers/combo-recall-admission";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const CHAT_ENDPOINT = "https://runtime.us-east-1.kiro.dev/";
const originalFetch = globalThis.fetch;
const enc = new TextEncoder();
const PROMPT = "Summarise the repository layout. ".repeat(500);

let testDir = "";
let previousOpenCodexHome: string | undefined;
let previousRegion: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  previousOpenCodexHome = process.env.OPENCODEX_HOME;
  previousRegion = process.env.KIRO_REGION;
  isolatedCodexHome = installIsolatedCodexHome("ocx-body-read-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-body-read-"));
  process.env.OPENCODEX_HOME = testDir;
  process.env.KIRO_REGION = "us-east-1";
  clearRequestLogsForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpenCodexHome;
  if (previousRegion === undefined) delete process.env.KIRO_REGION;
  else process.env.KIRO_REGION = previousRegion;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  removeTreeWithRetry(testDir);
});

function eventFrame(eventType: string, payload: Record<string, unknown>): Uint8Array {
  return encodeMessage({ ":message-type": "event", ":event-type": eventType }, enc.encode(JSON.stringify(payload)));
}

async function startStubbedProxy(): Promise<ReturnType<typeof startServer>> {
  await saveCredential("kiro", {
    access: "synthetic-access",
    refresh: "synthetic-refresh",
    expires: Date.now() + 3_600_000,
    accountId: "kiro-body-read-account",
    source: "oauth",
  });
  saveConfig({
    port: 0,
    hostname: "127.0.0.1",
    websockets: true,
    defaultProvider: "kiro",
    providers: { kiro: { adapter: "kiro", baseUrl: CHAT_ENDPOINT.slice(0, -1), authMode: "oauth", models: ["claude-sonnet-4.5"] } },
  } as unknown as OcxConfig);
  globalThis.fetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== CHAT_ENDPOINT) return originalFetch(input, init);
    const frames = [
      eventFrame("assistantResponseEvent", { content: "The layout is flat." }),
      eventFrame("meteringEvent", { unit: "credit", unitPlural: "credits", usage: 0.01 }),
    ];
    return new Response(new Blob(frames as BlobPart[]), { headers: { "content-type": "application/vnd.amazon.eventstream" } });
  }) as typeof fetch;
  return startServer(0);
}

const WIRES = [
  { label: "/v1/responses", path: "/v1/responses", body: { model: "kiro/claude-sonnet-4.5", input: PROMPT, stream: true } },
  { label: "/v1/messages", path: "/v1/messages", body: { model: "kiro/claude-sonnet-4.5", max_tokens: 64, stream: false, messages: [{ role: "user", content: PROMPT }] } },
  { label: "/v1/chat/completions", path: "/v1/chat/completions", body: { model: "kiro/claude-sonnet-4.5", stream: false, messages: [{ role: "user", content: PROMPT }] } },
  { label: "/api/chat", path: "/api/chat", body: { model: "kiro/claude-sonnet-4.5", stream: false, messages: [{ role: "user", content: PROMPT }] } },
] as const;

describe("a request's persisted row records how its body arrived", () => {
  test("a WebSocket turn does not record a synthetic HTTP body", async () => {
    const proxy = await startStubbedProxy();
    const url = new URL("/v1/responses", proxy.url); url.protocol = "ws:";
    const socket = new WebSocket(url);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
      });
      const completed = new Promise<void>((resolve, reject) => {
        socket.addEventListener("message", event => {
          const frame = JSON.parse(String(event.data));
          if (frame.type === "response.completed") resolve();
          if (frame.type === "error" || frame.type === "response.failed") reject(new Error("WebSocket turn failed"));
        });
        socket.addEventListener("error", () => reject(new Error("WebSocket turn failed")), { once: true });
      });
      socket.send(JSON.stringify({ type: "response.create", model: "kiro/claude-sonnet-4.5", input: PROMPT }));
      await completed;
      for (let attempt = 0; attempt < 100 && getRequestLogEntries().length === 0; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      const row = getRequestLogEntries().at(-1);
      if (!row) throw new Error("no request log row was written");
      expect(row).not.toHaveProperty("bodyReadMs");
      expect(row).not.toHaveProperty("bodyBytes");
    } finally {
      socket.close();
      await proxy.stop(true);
    }
  });
  for (const wire of WIRES) {
    test(`${wire.label} carries bodyReadMs and the sent body's byte length`, async () => {
      const proxy = await startStubbedProxy();
      try {
        const sent = JSON.stringify(wire.body);
        const response = await originalFetch(new URL(wire.path, proxy.url), {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
          body: sent,
        });
        expect(response.status).toBe(200);
        await response.text();
        for (let attempt = 0; attempt < 100 && getRequestLogEntries().length === 0; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const memory = getRequestLogEntries().at(-1);
        if (!memory) throw new Error("no request log row was written");
        resetUsageReadCacheForTests();
        const row = readUsageEntries().find(entry => entry.requestId === memory.requestId);
        if (!row) throw new Error("the row never reached usage.jsonl");
        expect(Number.isInteger(row.bodyReadMs)).toBe(true);
        expect(row.bodyReadMs).toBeGreaterThanOrEqual(0);
        expect(row.bodyBytes).toBe(Buffer.byteLength(sent));
        const projected = requestLogEntryFromPersistedUsage({ ...row, bodyReadMs: 1234, bodyBytes: 5678 });
        expect(projected.bodyReadMs).toBe(1234);
        expect(projected.bodyBytes).toBe(5678);
        const invalid = requestLogEntryFromPersistedUsage(JSON.parse(JSON.stringify({ ...row, bodyReadMs: -1, bodyBytes: "5678" })));
        expect(invalid).not.toHaveProperty("bodyReadMs");
        expect(invalid).not.toHaveProperty("bodyBytes");
      } finally {
        await proxy.stop(true);
      }
    });
  }
});

describe("a compaction request records the body the client sent", () => {
  test("the read stamps the wire byte length and read time on the request's log context", async () => {
    // The request is refused for lacking a model, which happens after the body is read and before any routing.
    const sent = JSON.stringify({ input: PROMPT });
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponsesCompact(
      new Request("http://localhost/v1/responses/compact", { method: "POST", headers: { "content-type": "application/json" }, body: sent }),
      { port: 0, defaultProvider: "kiro", providers: {} } as unknown as OcxConfig, log, undefined, loopbackAdmission);
    expect(response.status).toBe(400);
    expect(log.bodyBytes).toBe(Buffer.byteLength(sent));
    expect(Number.isInteger(log.bodyReadAt)).toBe(true);
  });
});
