import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { ServerShutdownError } from "../../src/lib/abort";
import * as claudeModule from "../../src/server/claude-messages";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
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
    port: 0, hostname: "0.0.0.0", defaultProvider: "fixture",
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

// The cut escapes the handler, but the caller disconnected first: the wrapper has no answer to give, yet the
// request still owes exactly one row.
test("a restart escaping after the caller disconnected still writes exactly one request-log row", async () => {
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
    client.abort();
    await pending;
    const deadline = Date.now() + 3_000;
    while (getRequestLogEntries().length === 0 && Date.now() < deadline) await Bun.sleep(10);
    await Bun.sleep(100);
    const rows = getRequestLogEntries();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(499);
  } finally { handler.mockRestore(); for (const spy of quiet) spy.mockRestore(); }
});
