import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { encodeMessage } from "../../src/lib/eventstream-decoder";
import { saveCredential } from "../../src/oauth/store";
import { startServer } from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import { readUsageEntries, resetUsageReadCacheForTests } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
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
] as const;

describe("a request's persisted row records how its body arrived", () => {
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
      } finally {
        await proxy.stop(true);
      }
    });
  }
});
