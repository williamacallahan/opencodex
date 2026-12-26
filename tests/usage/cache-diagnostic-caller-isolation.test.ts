import { snapshotRuntimeTelemetryCounters } from "../../src/lib/runtime-telemetry-store";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { createServeOptions } from "../../src/server/index/serve-options";
import { setRelayPlatformForTests } from "../../src/server/responses/passthrough-delivery";
import { GROK_FORBIDDEN_TOOL_CALL_REASON } from "../../src/server/grok-responses-snapshot-repair";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import { bindOutboundPrefix, captureOutboundPrefix, settleOutboundPrefix, upstreamPrefixTerminal } from "../../src/usage/outbound-prefix";
import { withGrokSessionIdentity } from "../../src/grok/session-identity";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextPrincipalIdOf, requireResponsesApiAuth, resolveApiAuth, resolveResponsesApiAuth } from "../../src/server/auth-cors";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleResponses } from "../../src/server/responses/core";
import { tryAdmitTurn } from "../../src/server/lifecycle";
import { getRequestLogEntries, beginRequestAttempt, nextRequestLogId, type RequestLogContext } from "../../src/server/request-log";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { clearResponseStateForTests, flushResponseState } from "../../src/responses/state";
import { cacheDiagnosticPath, observeInbound, tagCacheDiagnosticValue, type PrefixComparison } from "../../src/usage/cache-diagnostic";
import { USAGE_DEBUG_ENV, usageDebugPath } from "../../src/usage/debug";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { responsesSuccess } from "../helpers/combo-failover-upstream";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { captureConsoleEachTest, unexpectedLines } from "../helpers/captured-console";
import { PROMPT_CACHE_PREFIX_LINE } from "../helpers/operator-log-families";

// Reject unexpected console output while allowing the cache outcome and deferred prefix verdict.
const captured = captureConsoleEachTest(["debug", "log", "info", "warn", "error"]);
const OPERATOR_LINES = [/^\[opencodex\] level=info event=prompt_cache\.outcome /, PROMPT_CACHE_PREFIX_LINE];
const expectedFailedTurns: RegExp[] = [];
afterEach(() => {
  const printed = (["debug", "log", "info", "warn", "error"] as const).flatMap(level => captured.lines(level));
  expect(unexpectedLines(printed, [...OPERATOR_LINES, ...expectedFailedTurns.splice(0)])).toEqual([]);
});

type Protocol = "responses" | "chat" | "messages";
type CredentialHeader = "authorization" | "x-opencodex-api-key" | "x-api-key";
interface DiagnosticRow {
  protocol: Protocol;
  continuation: { inbound: PrefixComparison; outbound: PrefixComparison };
}
const CALLER_A = "synthetic-diagnostic-caller-a";
const CALLER_B = "synthetic-diagnostic-caller-b";
const PROVIDER_KEY = "synthetic-diagnostic-provider";
const UNRELATED_BEARERS = ["synthetic-unrelated-bearer-one", "synthetic-unrelated-bearer-two"];
const FORGED_PRINCIPAL = "synthetic-forged-principal";
const HOOK = Symbol.for("opencodex.cache-diagnostic.v1");
type DiagnosticHook = { observeInbound: typeof observeInbound } & Record<string, unknown>;
const hookRegistry = globalThis as unknown as Record<symbol, DiagnosticHook>;
let registeredHook: DiagnosticHook;
let home: string;
let codex: IsolatedCodexHome;
let releaseSpend: () => void;
let previousHome: string | undefined;
let previousDebug: string | undefined;
let previousUsageDebug: string | undefined;
let originalFetch: typeof fetch;
let networkCalls: number;
let inboundHeaders: Headers[];
let wireHeaders: Headers[];
let wireBodies: unknown[];
let principals: Set<string>;
let serializedContexts: string[];

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousDebug = process.env.OPENCODEX_CACHE_DEBUG;
  previousUsageDebug = process.env[USAGE_DEBUG_ENV];
  home = mkdtempSync(join(tmpdir(), "ocx-cache-caller-"));
  process.env.OPENCODEX_HOME = home;
  process.env.OPENCODEX_CACHE_DEBUG = "1";
  codex = installIsolatedCodexHome("ocx-cache-caller-codex-");
  releaseSpend = acquireOwnedSpendHome();
  networkCalls = 0;
  inboundHeaders = [];
  wireHeaders = [];
  wireBodies = [];
  principals = new Set();
  serializedContexts = [];
  originalFetch = globalThis.fetch;
  const rejectNetwork = () => {
    networkCalls++;
    throw new Error("Network forbidden in cache caller isolation regression");
  };
  globalThis.fetch = Object.assign(async () => rejectNetwork(), { preconnect: rejectNetwork });
  // Observe the real bridge seam without replacing auth, handlers, adapters, or diagnostics.
  registeredHook = hookRegistry[HOOK]!;
  hookRegistry[HOOK] = { ...registeredHook, observeInbound(...args) {
    inboundHeaders.push(new Headers(args[1]));
    return registeredHook.observeInbound(...args);
  } };
});

afterEach(async () => {
  releaseSpend();
  closeRequestHistoryIndex();
  await flushResponseState();
  clearResponseStateForTests();
  hookRegistry[HOOK] = registeredHook;
  globalThis.fetch = originalFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousDebug === undefined) delete process.env.OPENCODEX_CACHE_DEBUG;
  else process.env.OPENCODEX_CACHE_DEBUG = previousDebug;
  if (previousUsageDebug === undefined) delete process.env[USAGE_DEBUG_ENV];
  else process.env[USAGE_DEBUG_ENV] = previousUsageDebug;
  codex.restore();
  removeTreeWithRetry(home);
});

function config(provide: () => Response = () => Response.json(responsesSuccess("synthetic cache answer", "model"))): OcxConfig {
  const fixture: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "openai-responses", baseUrl: "https://cache-fixture.invalid/v1", authMode: "key",
    apiKey: PROVIDER_KEY, models: ["model"], liveModels: false,
    fetch: Object.assign(async (_url: RequestInfo | URL, init?: RequestInit) => {
      wireHeaders.push(new Headers(init?.headers));
      wireBodies.push(JSON.parse(String(init?.body)));
      return provide();
    }, { preconnect: fetch.preconnect }),
  };
  return {
    port: 0, hostname: "0.0.0.0", defaultProvider: "fixture",
    apiKeys: [CALLER_A, CALLER_B].map((key, index) => ({
      id: `fixture-caller-${index}`, name: `Fixture caller ${index}`, key, createdAt: "2026-01-01",
    })),
    providers: { fixture },
    claudeCode: { enabled: true },
  };
}

function rows(): DiagnosticRow[] {
  return readFileSync(cacheDiagnosticPath(), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

async function send(protocol: Protocol, cfg: OcxConfig, key: string, header: CredentialHeader,
  appended = false, extraHeaders: Record<string, string> = {},
  outbound?: { system: string } | { model: string; prompt_cache_key: string; input: { type: string; role: string; id: string; content: string }[] }): Promise<string | undefined> {
  const messages = [{ role: "user", content: "synthetic shared prefix" },
    ...(appended ? [{ role: "assistant", content: "synthetic first answer" },
      { role: "user", content: "synthetic next turn" }] : [])];
  const body = { model: "fixture/model", stream: false, max_tokens: 32,
    ...(protocol === "responses" ? { input: messages } : { messages }), ...outbound };
  const req = withGrokSessionIdentity(new Request(`http://localhost/v1/${protocol === "chat" ? "chat/completions" : protocol}`, {
    method: "POST", headers: { "content-type": "application/json", ...(!extraHeaders["x-grok-conv-id"] ? { session_id: "synthetic-shared-session" } : {}),
      [header]: header === "authorization" ? `Bearer ${key}` : key, ...extraHeaders }, body: JSON.stringify(body),
  }));
  const admission = (protocol === "messages" ? resolveApiAuth : resolveResponsesApiAuth)(req, cfg);
  expect(admission).not.toBeNull();
  const principal = contextPrincipalIdOf(admission!);
  if (principal) principals.add(principal);
  const start = Date.now();
  // This fixture acts as the outer HTTP ingress; its row and deferred event share the public ID.
  const requestId = nextRequestLogId(start);
  // These are the same log fields the HTTP ingress owns before invoking each handler.
  const log: RequestLogContext = { model: "", provider: "", inboundProtocol: protocol };
  const before = wireBodies.length;
  const turnAdmissionLease = tryAdmitTurn()!;
  expect(turnAdmissionLease).not.toBeNull();
  try {
    const response = protocol === "responses"
      ? await handleResponses(req, cfg, log, { admission: admission!, abortSignal: req.signal, turnAdmissionLease })
      : await (protocol === "chat" ? handleChatCompletions : handleClaudeMessages)(
        req, cfg, log, { requestId, start, admission: admission!, turnAdmissionLease });
    const logged = protocol === "responses" ? responseWithDeferredRequestLog(response, requestId, start, log) : response;
    const text = await logged.text();
    expect(response.status).toBe(200);
    expect(text).toContain("synthetic cache answer");
    expect(wireBodies).toHaveLength(before + 1);
    expect(rows()).toHaveLength(before + 1);
    serializedContexts.push(JSON.stringify(log));
    return principal;
  } finally {
    turnAdmissionLease.release();
  }
}

function expectPrivacy(): void {
  const persisted = readFileSync(cacheDiagnosticPath(), "utf8");
  const contexts = serializedContexts.join("\n");
  const forwarded = JSON.stringify(wireHeaders.map(headers => Object.fromEntries(headers)));
  for (const secret of [CALLER_A, CALLER_B, ...UNRELATED_BEARERS, FORGED_PRINCIPAL, ...principals]) {
    expect(persisted).not.toContain(secret);
    expect(contexts).not.toContain(secret);
    expect(forwarded).not.toContain(secret);
    expect(JSON.stringify(wireBodies)).not.toContain(secret);
  }
  for (const principal of principals) {
    expect(persisted).not.toContain(tagCacheDiagnosticValue("caller-scope", principal));
    expect(contexts).not.toContain(tagCacheDiagnosticValue("caller-scope", principal));
    expect(forwarded).not.toContain(tagCacheDiagnosticValue("caller-scope", principal));
  }
  for (const headers of wireHeaders) {
    expect(headers.get("authorization")).toBe(`Bearer ${PROVIDER_KEY}`);
    expect(headers.has("x-opencodex-api-key")).toBe(false);
    expect(headers.has("x-api-key")).toBe(false);
    expect([...headers.keys()].some(name => /principal|caller|diagnostic/i.test(name))).toBe(false);
  }
  expect(networkCalls).toBe(0);
}

describe("cache diagnostic authenticated caller isolation", () => {
  const prefixVerdicts = () => {
    const lines = captured.lines("info");
    return lines.filter(line => line.includes("event=prompt_cache.outcome ")).map(origin => {
      const id = origin.match(/ request_id=(ocx-[0-9a-f]{32})(?: |$)/)?.[1];
      const deferred = id ? lines.filter(line => line.includes(`event=prompt_cache.prefix request_id=${id} `)) : [];
      const verdicts = origin.includes(" outbound_prefix=") ? [origin, ...deferred] : deferred;
      expect(verdicts.length).toBeLessThanOrEqual(1);
      return verdicts[0]?.match(/\boutbound_prefix=(\w+)/)?.[1];
    });
  };
  const latestPrefix = () => prefixVerdicts().at(-1);
  test("Claude agents in one session have separate predecessors; a Desktop system cohort has none", async () => {
    const cfg = config();
    const session = crypto.randomUUID();
    for (const agent of ["worker-a", "worker-b", "worker-a"]) {
      await send("messages", cfg, CALLER_A, "authorization", false, { session_id: session, "x-claude-code-agent-id": agent });
    }
    expect(prefixVerdicts()).toEqual(["first", "first", "match"]);
    for (let turn = 0; turn < 2; turn++) {
      await send("messages", cfg, CALLER_A, "authorization", false, { session_id: "" }, { system: "shared desktop instructions" });
      expect(latestPrefix()).toBe("uncomparable");
    }
  });
  test("only managed Grok's validated conversation id identifies a transcript after session promotion", async () => {
    const cfg = config(), id = crypto.randomUUID();
    const cases: [Record<string, string>, string][] = [
      [{ "x-opencodex-grok": "1", "x-grok-conv-id": id }, "first"],
      [{ "x-opencodex-grok": "1", "x-grok-conv-id": id }, "match"],
      [{ "x-opencodex-grok": "1", "x-grok-conv-id": id, "thread-id": "different-thread" }, "match"],
      [{ "x-opencodex-grok": "1", "x-grok-conv-id": "invalid id", "thread-id": "different-thread" }, "uncomparable"],
      [{ session_id: id }, "uncomparable"],
      [{ session_id: id, "x-grok-conv-id": id }, "uncomparable"],
      [{ "x-opencodex-grok": "1", "x-grok-conv-id": "not a valid id" }, "uncomparable"],
    ];
    for (const [headers, verdict] of cases) {
      await send("responses", cfg, CALLER_A, "authorization", false, headers);
      expect(latestPrefix()).toBe(verdict);
    }
  });
  // Only the listener and the provider are fixtures. Authentication, serialization, rewrite,
  // HTTP finalization, attempt selection, usage persistence and prefix logging run normally.
  function publicHttp(cfg: OcxConfig) {
    const options = createServeOptions({ config: cfg, deps: {}, managementApiDeps: {}, ingressForServer: () => "public",
      packageTreeIntegrity: { status: () => ({ ok: true }) },
      runAdmittedHttpTurn: (_request: Request, _policy: unknown, run: () => Promise<Response>) => run(),
    } as unknown as Parameters<typeof createServeOptions>[0]);
    const listener = { timeout() {}, requestIP: () => null } as unknown as Parameters<typeof options.fetch>[1];
    return (req: Request) => options.fetch(req, listener);
  }
  function nativeHttp(provide: () => Response, combo = false) {
    const cfg = config(provide);
    if (combo) cfg.combos = { prefix: { strategy: "failover", targets: [{ provider: "fixture", model: "model" }] } };
    cfg.providers.fixture!.responsesStreamOnly = true;
    const fetch = publicHttp(cfg);
    const conversation = crypto.randomUUID();
    return (stream: boolean, tool_choice = "auto") => fetch(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { authorization: `Bearer ${CALLER_A}`, "content-type": "application/json",
        "x-opencodex-grok": "1", "x-grok-conv-id": conversation },
      body: JSON.stringify({ model: combo ? "combo/prefix" : "fixture/model", stream, input: [{ role: "user", content: "one" }],
        tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }], tool_choice }),
    }));
  }
  const event = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const completed = { type: "response.completed", response: { ...responsesSuccess("ok", "model"),
    usage: { input_tokens: 89, output_tokens: 13, total_tokens: 102 } } };
  const streamHeaders = { "content-type": "text/event-stream" };
  const rowsFor = (response: Response) => getRequestLogEntries().filter(row => row.requestId === response.headers.get("x-opencodex-request-id"));

  function translatedCombo(protocol: "chat" | "messages", provide: () => Response, relay = false) {
    const cfg = config(provide), session = crypto.randomUUID();
    if (relay) cfg.providers.fixture!.baseUrl = "https://cache-fixture.invalid/backend-api/codex";
    cfg.combos = { prefix: { strategy: "failover", targets: [{ provider: "fixture", model: "model" }] } };
    const fetch = publicHttp(cfg);
    return (stream = true, content = "same input") => fetch(new Request(`http://localhost/v1/${protocol === "chat" ? "chat/completions" : "messages"}`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${CALLER_A}`,
        "anthropic-version": "2023-06-01", "thread-id": session, session_id: session, "x-claude-code-agent-id": "worker-a" },
      body: JSON.stringify({ model: "combo/prefix", stream, max_tokens: 32, messages: [{ role: "user", content }] }),
    }));
  }

  test("translated Messages log changed field positions only after delivery without duplicating usage", async () => {
    const request = translatedCombo("messages", () => Response.json(completed.response));
    const first = await request(false, "synthetic original prompt");
    expect(first.status).toBe(200);
    await first.text();
    expect(latestPrefix()).toBe("first");
    const cancelled = await request(false, "synthetic unread prompt");
    await cancelled.body!.cancel();
    expect(latestPrefix()).toBe("uncomparable");

    const response = await request(false, "synthetic changed prompt");
    expect(response.status).toBe(200);
    const id = response.headers.get("x-opencodex-request-id");
    const records = () => captured.lines("info").filter(line => (` ${line} `).includes(` request_id=${id} `));
    expect(records()).toEqual([expect.stringContaining("event=prompt_cache.outcome ")]);
    expect((await response.json()).stop_reason).toBe("end_turn");
    expect(wireBodies.at(-1)).toMatchObject({ input: [{ role: "user", content: [{ type: "input_text", text: "synthetic changed prompt" }] }] });
    expect(records()).toEqual([expect.stringContaining("event=prompt_cache.outcome "),
      `[opencodex] level=info event=prompt_cache.prefix request_id=${id} outbound_items=1 outbound_prefix=changed inbound_prefix=changed inbound_change=0.content outbound_change=0.content[0].text outbound_predecessor_request_id=${first.headers.get("x-opencodex-request-id")}`]);
    expect(records().join("\n")).not.toMatch(/synthetic (original|unread|changed) prompt/);
    expect(rowsFor(response)).toHaveLength(1);
  });

  test("translated Messages join only the answering relay send without exposing its receipt", async () => {
    process.env[USAGE_DEBUG_ENV] = "1";
    const sendId = "abc12345".repeat(4);
    const nonces = new Set<string>();
    let mode: "live" | "stale" | "old-peer" = "live";
    const request = translatedCombo("messages", () => {
      const nonce = wireHeaders.at(-1)?.get("x-ocx-bridge-send-nonce");
      const earlier = nonces.values().next().value;
      return new Response(event(mode === "old-peer" ? completed : {
        ...completed, codex_lb_send_receipt: `${mode === "stale" ? earlier : nonce}.${sendId}`,
      }), { headers: streamHeaders });
    }, true);
    for (mode of ["live", "stale", "old-peer"] as const) {
      const response = await request();
      expect(response.status).toBe(200);
      const text = await response.text();
      const nonce = wireHeaders.at(-1)?.get("x-ocx-bridge-send-nonce");
      expect(nonce).toMatch(/^[0-9a-f]{32}$/);
      expect(nonces.has(nonce!)).toBe(false);
      nonces.add(nonce!);
      expect(text).toContain("message_stop");
      expect(text).not.toContain(sendId);
      expect(rowsFor(response)).toHaveLength(1);
      const id = response.headers.get("x-opencodex-request-id");
      const records = captured.lines("info").filter(line => (` ${line} `).includes(` request_id=${id} `)).join("\n");
      expect(records).toContain(`outbound_prefix=${mode === "live" ? "first" : "match"}`);
      if (mode === "live") expect(records).toContain(`codex_lb_send_id=${sendId}`);
      else expect(records).not.toContain("codex_lb_send_id=");
      for (const nonce of nonces) expect(records).not.toContain(nonce);
    }
    const debug = readFileSync(usageDebugPath(), "utf8");
    const debugRows = debug.trim().split("\n").map(line => JSON.parse(line));
    expect(debugRows.map(row => row.extractedUsage?.inputTokens)).toEqual([89, 89, 89]);
    expect(debug).not.toContain("codex_lb_send_receipt");
    expect(debug).not.toContain(sendId);
    for (const nonce of nonces) expect(debug).not.toContain(nonce);
  });

  for (const [protocol, mediaType] of [["messages", "application/json"], ["messages", "Application/JSON; charset=utf-8"], ["chat", "application/json"]] as const) test.each([false, true])(
    `${protocol}: ${mediaType} confirms only after the client takes the successful projection (stream=%s)`, async stream => {
      let invalid = false;
      const request = translatedCombo(protocol, () => Response.json(invalid ? { ...completed.response, end_turn: false } : completed.response,
        { headers: { "content-type": mediaType } }));
      for (const mode of protocol === "messages" ? ["unread", "invalid", "first", "match"] : ["unread", "first", "match"]) {
        invalid = mode === "invalid";
        const response = await request(stream), id = response.headers.get("x-opencodex-request-id");
        expect(id).toMatch(/^ocx-/);
        const entries = () => captured.lines("info").filter(line => (` ${line} `).includes(` request_id=${id} `));
        const settled = [expect.stringContaining("event=prompt_cache.outcome "),
          expect.stringContaining(`outbound_prefix=${invalid || mode === "unread" ? "uncomparable" : mode}`)];
        expect(rowsFor(response)).toHaveLength(1);
        expect(rowsFor(response)[0]).toMatchObject({ status: 200, terminalStatus: "completed", usage: { inputTokens: 89, outputTokens: 13 } });
        expect(response.status).toBe(invalid ? 529 : 200);
        if (invalid) expect((await response.json()).error).toBeDefined();
        else {
          expect(entries()).toEqual([expect.stringContaining("event=prompt_cache.outcome ")]);
          const reader = response.body!.getReader();
          if (mode !== "unread") {
            const decoder = new TextDecoder(); let text = "";
            for (;;) {
              const part = await reader.read(); expect(part.done).toBe(false);
              text += decoder.decode(part.value, { stream: true });
              if (stream ? text.includes(protocol === "messages" ? "event: message_stop" : "data: [DONE]") : text.endsWith("}")) break;
              expect(entries()).toHaveLength(1);
            }
            if (!stream) expect(JSON.parse(text)).toBeDefined();
            await Promise.resolve();
            expect(entries()).toEqual(settled); // Reading the last bytes, not cancel or EOF, confirmed this request.
          }
          await reader.cancel(); // No extra EOF read after the terminal bytes.
        }
        await Promise.resolve();
        expect(entries()).toEqual(settled);
      }
    },
  );

  test.each(["messages", "chat"] as const)("%s combo: origin completion waits for a successful terminal on the final wire", async protocol => {
    let broken = false;
    const provide = () => {
      const snapshot = !broken ? completed.response : protocol === "messages" ? { ...completed.response, end_turn: false }
        : { ...completed.response, output: [{ type: "message", content: [{ type: "refusal", refusal: 7 }] }] };
      return new Response(event({ ...completed, response: snapshot }), {
        headers: protocol === "chat" ? { "content-type": "Text/Event-Stream; charset=utf-8" } : streamHeaders,
      });
    };
    const request = translatedCombo(protocol, provide);
    for (const mode of ["unread", "partial", "invalid", "first", "match"]) {
      broken = mode === "invalid";
      const response = await request(), id = response.headers.get("x-opencodex-request-id");
      expect(id).toMatch(/^ocx-/);
      const records = () => captured.lines("info").filter(line => (` ${line} `).includes(` request_id=${id} `));
      expect(rowsFor(response)).toHaveLength(1);
      expect(rowsFor(response)[0]).toMatchObject({ status: 200, terminalStatus: "completed", usage: { inputTokens: 89, outputTokens: 13 } });
      if (mode === "unread" || mode === "partial") {
        const reader = response.body!.getReader();
        if (mode === "partial") {
          const head = new TextDecoder().decode((await reader.read()).value);
          expect(head).not.toContain(protocol === "messages" ? "event: message_stop" : "data: [DONE]");
        }
        expect(records()).toEqual([expect.stringContaining("event=prompt_cache.outcome ")]);
        await reader.cancel();
      } else if (broken) {
        const wire = await response.text();
        expect(wire).toContain('"error"');
        expect(wire).not.toContain(protocol === "messages" ? "event: message_stop" : "data: [DONE]");
      } else {
        const reader = response.body!.getReader(), terminal = protocol === "messages" ? "event: message_stop" : "data: [DONE]";
        for (;;) {
          expect(records()).toHaveLength(1);
          const part = await reader.read(); expect(part.done).toBe(false);
          if (new TextDecoder().decode(part.value).includes(terminal)) break;
        }
        await reader.cancel(); // The caller need not request EOF after taking the wire terminal.
      }
      await Promise.resolve();
      expect(records()).toEqual([expect.stringContaining("event=prompt_cache.outcome "),
        expect.stringContaining(`outbound_prefix=${mode === "first" || mode === "match" ? mode : "uncomparable"}`)]);
    }
  });

  test.each(["responses", "messages"] as const)("%s preserves the terminal but a rejected snapshot cannot become history", async protocol => {
    const usage = { input_tokens: 89, output_tokens: 13 };
    const invalid = 'data: { "type" : "response.completed", "response" : null, "usage" : {"input_tokens":89,"output_tokens":13} }\n\n';
    let malformed = true;
    const provide = () => new Response(event({ type: "response.output_text.delta", delta: "partial" })
      + (malformed ? invalid + event(completed) : event({ ...completed, response: { ...completed.response, usage } })), { headers: streamHeaders });
    const request = protocol === "messages" ? translatedCombo("messages", provide) : nativeHttp(provide);
    for (const verdict of ["uncomparable", "first", "match"]) {
      malformed = verdict === "uncomparable";
      const reply = await request(true), wire = await reply.text();
      expect(reply.status).toBe(200);
      expect(rowsFor(reply)).toHaveLength(1);
      expect(rowsFor(reply)[0]).toMatchObject({ status: 200, terminalStatus: "completed", usage: { inputTokens: 89, outputTokens: 13 } });
      if (protocol === "responses" && malformed) {
        expect(wire).toContain(invalid);
        expect(wire.match(/"response\.completed"/g)).toHaveLength(1); // The valid record behind the terminal is not the answer.
      }
      if (protocol === "messages") { expect(wire).toContain('"stop_reason":"end_turn"'); expect(wire).toContain("event: message_stop"); }
      expect(wire).not.toContain("response.failed"); expect(wire).not.toContain("event: error");
      expect(latestPrefix()).toBe(verdict);
    }
  });

  test.each([false, true])("Chat delivers a statusless JSON snapshot without making it the predecessor (stream=%s)", async stream => {
    let status: "completed" | undefined;
    const request = translatedCombo("chat", () => Response.json({ ...completed.response, status }));
    for (const expected of [undefined, "first", "match"]) {
      status = expected ? "completed" : undefined;
      const reply = await request(stream);
      expect(reply.status).toBe(200);
      expect(await reply.text()).toContain('"content":"ok"');
      expect(rowsFor(reply)).toHaveLength(1);
      const prefix = latestPrefix();
      if (expected) expect(prefix).toBe(expected);
      else expect([undefined, "uncomparable"]).toContain(prefix);
    }
  });

  test("Chat and the origin row reject invalid completion snapshots and accept sparse completions", async () => {
    let payload: { type: string; response?: unknown } = completed;
    const request = translatedCombo("chat", () => new Response(event(payload), { headers: streamHeaders }));
    for (const response of [null, [], 42, { ...completed.response, status: "in_progress" },
      { ...completed.response, error: { type: "server_error" } }, { ...completed.response, last_error: { code: "server_error" } }]) {
      payload = { type: "response.completed", response };
      const before = captured.lines("info").length;
      const rejected = await request(), wire = await rejected.text();
      expect(rejected.status).toBe(200); // Streaming headers have already been sent.
      expect(rejected.headers.get("x-should-retry")).toBeNull();
      expect(wire).toContain('"error"');
      expect(wire).not.toContain('"finish_reason":"stop"');
      expect(wire).not.toContain("data: [DONE]");
      const rows = rowsFor(rejected);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 502, terminalStatus: "failed" });
      const warning = new RegExp(`^\\[opencodex\\] level=warn upstream failure request=${rows[0]!.requestId} .* final=502(?: |$)`);
      expectedFailedTurns.push(warning);
      expect(captured.lines("warn").filter(line => warning.test(line))).toHaveLength(1);
      expect(captured.lines("info").slice(before).filter(line => line.includes("event=prompt_cache.outcome ")))
        .toEqual([expect.stringContaining(" succeeded=false ")]);
    }
    for (const valid of [{ type: "response.completed" }, { type: "response.completed", response: {} },
      { type: "response.completed", response: { output: [], error: null } }, completed]) {
      payload = valid;
      const accepted = await request();
      expect(await accepted.text()).toContain("data: [DONE]");
      expect(rowsFor(accepted)).toHaveLength(1);
      expect(rowsFor(accepted)[0]).toMatchObject({ status: 200, terminalStatus: "completed" });
      expect(latestPrefix()).toBe("response" in valid ? "match" : "first");
    }
  });

  test("Chat uses the explicit terminal event name for both its wire and its request row", async () => {
    let valid = false;
    const request = translatedCombo("chat", () => new Response(event({ type: "response.output_text.delta", delta: "partial" })
      + `event: response.completed\ndata: ${JSON.stringify({ type: "response.output_text.delta", response: valid ? completed.response : null })}\n\n`, { headers: streamHeaders }));
    for (valid of [false, true]) {
      const reply = await request(), wire = await reply.text(), rows = rowsFor(reply);
      expect(wire.includes("data: [DONE]")).toBe(valid);
      expect(wire.includes('"error"')).toBe(!valid);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: valid ? 200 : 502, terminalStatus: valid ? "completed" : "failed" });
      if (!valid) {
        const warning = new RegExp(`^\\[opencodex\\] level=warn upstream failure request=${rows[0]!.requestId} .* final=502(?: |$)`);
        expectedFailedTurns.push(warning);
        expect(captured.lines("warn").filter(line => warning.test(line))).toHaveLength(1);
      }
    }
  });

  const failureCount = () => snapshotRuntimeTelemetryCounters().upstreamFailures.reduce((sum, row) => sum + row.count, 0);

  // A change of SSE spelling cannot change persisted attribution or meter another failed attempt.
  const complete = [200, "completed", null, null, 0], cutoff = [200, "incomplete", null, null, 0];
  const badCompletion = [502, "failed", "upstream-fault", "upstream_server_error", 0];
  const failed = [502, "failed", "upstream-fault", "upstream_server_error", 1];
  const incomplete = [502, "incomplete", null, "upstream_server_error", 1];
  const quota = [429, "failed", "rate-limit", "rate_limit_exceeded", 1];
  const quotaStop = [429, "incomplete", null, "rate_limit_exceeded", 1];
  const policy = [400, "failed", "payload-rejected", "cyber_policy", 1];
  const profiles = [
    ["output limit", "max_output_tokens", undefined, { code: "output_limit" }, complete, cutoff, failed],
    ["content filter", "content_filter", undefined, null, complete, cutoff, failed],
    ["policy rejection", "content_filter", "cyber_policy", null, badCompletion, policy, policy],
    ["other policy code", "content_filter", "bio_policy", null, badCompletion, incomplete, failed],
    ["rate-limited cutoff", "max_output_tokens", "rate_limit_exceeded", null, badCompletion, quotaStop, quota],
    ["quota", "insufficient_quota", "insufficient_quota", null, badCompletion, quotaStop, quota],
    ["server error", undefined, "server_error", null, badCompletion, incomplete, failed],
    ["message-only error", undefined, null, null, badCompletion, incomplete, failed],
    ["missing reason", undefined, undefined, null, complete, incomplete, failed],
    ["adapter EOF", "adapter_eof", undefined, { code: "adapter_eof" }, complete, incomplete, failed],
  ] as const;
  for (const kind of ["completed", "incomplete", "failed"] as const) {
    test.each(profiles)(`typed and name-only response.${kind} agree for %s`, async (_label, reason, code, detail, success, cutoff, failure) => {
      const expected = { completed: success, incomplete: cutoff, failed: failure }[kind];
      const response = { status: kind, output: [], usage: completed.response.usage,
        ...(reason && { incomplete_details: { reason } }),
        ...(code !== undefined && { error: { ...(code && { code }), message: "Try again later" } }) };
      const type = `response.${kind}`;
      setRelayPlatformForTests("darwin");
      try {
        for (const close of [false, true]) for (const stream of [false, true]) {
          const outcomes = [], providerRequestId = `provider-${crypto.randomUUID()}`;
          for (const named of [false, true]) {
            const form = named ? `event: ${type}\ndata: ${JSON.stringify({ response })}\n\n` : event({ type, response });
            const cfg = config(() => new Response(new ReadableStream<Uint8Array>({ start(c) {
              c.enqueue(new TextEncoder().encode(event({ type: "response.output_text.delta", delta: "answer" }) + form));
              if (close) c.close();
            } }), { headers: { ...streamHeaders, "x-request-id": providerRequestId } }));
            cfg.streamMode = "eager-relay";
            const before = failureCount();
            const reply = await publicHttp(cfg)(new Request("http://localhost/v1/chat/completions", { method: "POST",
              headers: { "content-type": "application/json", authorization: `Bearer ${CALLER_A}` },
              body: JSON.stringify({ model: "fixture/model", stream, messages: [{ role: "user", content: "hello" }] }) }));
            await reply.arrayBuffer();
            const rows = rowsFor(reply); expect(rows).toHaveLength(1);
            const row = rows[0]!;
            outcomes.push([row.status, row.terminalStatus, row.failureCause ?? null, row.errorCode ?? null, failureCount() - before, row.upstreamRequestId ?? null, row.failureDetail ?? null]);
            if (row.status >= 400) {
              const warning = new RegExp(`^\\[opencodex\\] level=warn upstream failure request=${row.requestId} .* final=${row.status}(?: |$)`);
              expectedFailedTurns.push(warning);
              expect(captured.lines("warn").filter(line => warning.test(line))).toHaveLength(1);
            }
          }
          const expectedRow = [...expected, expected[0] === 200 ? null : providerRequestId, detail];
          expect(outcomes).toEqual([expectedRow, expectedRow]);
        }
      } finally { setRelayPlatformForTests(undefined); }
    });
  }

  const neutralRateLimit = { response: { status: "failed", error: { code: "rate_limit_exceeded", message: "Try again later" }, usage: completed.response.usage } };
  const messageLessServerFailure = { response: { status: "failed", error: { code: "server_error" } } };
  const laterEof = { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "adapter_eof" } } };
  test.each([
    ["response.failed", neutralRateLimit, "failed", 429, completed, 200, undefined],
    ["response.failed", { response: { status: "failed", error: { code: "server_error", message: "Try again later" } } }, "failed", 502,
      { type: "response.failed", response: { status: "failed", error: { code: "insufficient_quota", message: "Try again later" } } }, 429, undefined],
    ["response.failed", neutralRateLimit, "failed", 429,
      { type: "response.failed", response: { status: "failed", error: { code: "invalid_api_key", message: "Try again later" } } }, 401, undefined],
    ["response.failed", messageLessServerFailure, "failed", 502, laterEof, 502, undefined],
    ["response.failed", messageLessServerFailure, "failed", 502,
      { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "adapter_eof", message: "Provider connect timeout after 43ms" } } }, 502, undefined],
    ["response.failed", { response: { status: "failed", error: { code: "rate_limit_exceeded", message: "Provider connect timeout after 17ms" } } },
      "failed", 429, laterEof, 502, { code: "connect_timeout", value: 17 }],
    ["response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }, "incomplete", 200, completed, 200, { code: "output_limit" }],
    ["response.incomplete", { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }, "incomplete", 200, null, 200, { code: "output_limit" }],
  ] as const)("eager Chat keeps the first named %s ahead of the native terminal or EOF", async (name, payload, terminalStatus, status, later, originStatus, detail) => {
    const before = failureCount();
    const chunk = event({ type: "response.output_text.delta", delta: "partial" }) + `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n` + (later ? event(later) : "");
    const cfg = config(() => new Response(chunk, { headers: streamHeaders }));
    cfg.streamMode = "eager-relay";
    setRelayPlatformForTests("darwin"); // Explicit eager mode also handles inline rewrites on this platform.
    try {
      const reply = await publicHttp(cfg)(new Request("http://localhost/v1/chat/completions", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${CALLER_A}` },
        body: JSON.stringify({ model: "fixture/model", stream: true, messages: [{ role: "user", content: "hello" }] }) }));
      const wire = await reply.text(), rows = rowsFor(reply);
      expect(reply.status).toBe(200); expect(wire).toContain('"content":"partial"');
      expect(wire.includes('"error"')).toBe(terminalStatus === "failed");
      expect(wire.includes("data: [DONE]")).toBe(terminalStatus === "incomplete");
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row).toMatchObject({ status, terminalStatus, terminalSource: "upstream" });
      expect(row.attempts?.at(-1)?.status).toBe(originStatus); // The physical attempt still uses its native terminal.
      if (terminalStatus === "failed") {
        const warning = new RegExp(`^\\[opencodex\\] level=warn upstream failure request=${row.requestId} .* final=${status}(?: |$)`);
        expectedFailedTurns.push(warning); expect(captured.lines("warn").filter(line => warning.test(line))).toHaveLength(1);
        expect(row.upstreamErrorCode).toBe(status === 502 ? "server_error" : "rate_limit_exceeded");
        expect(row.failureCause).toBe(status === 502 ? "upstream-fault" : "rate-limit");
      } else expect(wire).toContain('"finish_reason":"length"');
      expect(failureCount() - before).toBe(originStatus >= 400 ? 1 : 0);
      expect(row.failureDetail).toEqual(detail);
    } finally { setRelayPlatformForTests(undefined); }
  });

  test.each([
    [{ code: "server_error" }, "Client closed request", 502, "upstream_server_error"],
    [{ code: "rate_limit_exceeded" }, "Client closed request", 429, "rate_limit_exceeded"],
    [{ type: "permission_error", message: "This model requires a subscription, upgrade for access" }, "Client closed request", 403, "subscription_required"],
    [{ message: "Client closed request" }, "Try again later", 499, "client_closed_request"],
  ] as const)("the first named failure owns its status and code before a bare error (%j)", async (error, later, status, errorCode) => {
    const chunk = event({ type: "response.output_text.delta", delta: "partial" })
      + `event: response.failed\ndata: ${JSON.stringify({ response: { status: "failed", error } })}\n\n`
      + event({ type: "error", message: later });
    const cfg = config(() => new Response(chunk, { headers: streamHeaders }));
    cfg.streamMode = "eager-relay";
    setRelayPlatformForTests("darwin");
    try {
      const reply = await publicHttp(cfg)(new Request("http://localhost/v1/chat/completions", { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${CALLER_A}` },
        body: JSON.stringify({ model: "fixture/model", stream: true, messages: [{ role: "user", content: "hello" }] }) }));
      const wire = await reply.text(), rows = rowsFor(reply);
      expect(reply.status).toBe(200); expect(wire).toContain('"error"'); expect(wire).not.toContain("[DONE]");
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      if (status !== 499) expectedFailedTurns.push(new RegExp(`^\\[opencodex\\] level=warn upstream failure request=${row.requestId} .* final=${status}(?: |$)`));
      expect(row).toMatchObject({ status, errorCode, terminalStatus: "failed", closeReason: status === 499 ? "client_cancel" : "terminal" });
    } finally { setRelayPlatformForTests(undefined); }
  });

  const quotaCutoff = { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
    error: neutralRateLimit.response.error, usage: completed.response.usage } };
  const namedTerminals = {
    namedQuotaCutoff: { name: "response.incomplete", data: quotaCutoff, row: "incomplete", status: 429, finish: "length" },
    typedQuotaCutoff: { name: null, data: { type: "response.incomplete", ...quotaCutoff }, row: "incomplete", status: 429, finish: "length" },
    completed: { name: "response.completed", data: { type: "response.output_text.delta", response: completed.response }, row: "completed", status: 200, finish: "stop" },
    malformed: { name: "response.completed", data: { type: "response.output_text.delta", response: null }, row: "failed", status: 502, finish: null },
    limit: { name: "response.incomplete", data: { response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: completed.response.usage } }, row: "incomplete", status: 200, finish: "length" },
    failed: { name: "response.failed", data: { response: { status: "failed", error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "rate limit" }, usage: completed.response.usage } }, row: "failed", status: 429, finish: null },
    neutralFailed: { name: "response.failed", data: neutralRateLimit, row: "failed", status: 429, finish: null },
    typedFailed: { name: "response.failed", data: { type: "response.failed", ...neutralRateLimit }, row: "failed", status: 429, finish: null },
    truncated: { name: "response.incomplete", data: { response: { status: "incomplete", incomplete_details: { reason: "adapter_eof" } } }, row: "incomplete", status: 502, finish: null },
  } as const;
  test.each([["buffered", "completed"], ["buffered", "malformed"], ["stream-eof", "completed"], ["stream-cancel", "completed"], ["stream-eof", "malformed"],
    ["buffered", "typedQuotaCutoff"], ["stream-eof", "typedQuotaCutoff"], ["buffered", "namedQuotaCutoff"], ["stream-eof", "namedQuotaCutoff"],
    ["buffered", "limit"], ["stream-eof", "limit"], ["stream-cancel", "limit"], ["buffered", "failed"], ["stream-eof", "failed"], ["buffered", "neutralFailed"], ["stream-eof", "neutralFailed"], ["buffered", "typedFailed"], ["stream-eof", "typedFailed"], ["stream-eof", "truncated"]] as const)(
    "%s Chat finishes a terminal while the provider still holds SSE open (%s)", async (mode, kind) => {
      const terminal = namedTerminals[kind];
      const terminalBytes = new TextEncoder().encode(`${terminal.name ? `event: ${terminal.name}\n` : ""}data: ${JSON.stringify(terminal.data)}\n\n`);
      let source!: ReadableStreamDefaultController<Uint8Array>;
      const cancelled = Promise.withResolvers<string | undefined>();
      const request = translatedCombo("chat", () => new Response(new ReadableStream<Uint8Array>({ start(c) {
        source = c;
        c.enqueue(new TextEncoder().encode(event({ type: "response.output_text.delta", delta: "answer" })));
        if (mode === "buffered") c.enqueue(terminalBytes);
      }, cancel() { cancelled.resolve(getRequestLogEntries().at(-1)?.requestId); } }), { headers: streamHeaders }));
      const stream = mode !== "buffered", pending = request(stream);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Chat waited for provider EOF after its terminal")), 3000);
        });
        const reply = await Promise.race([pending, stalled]), { finish, status } = terminal;
        const neutral = kind === "neutralFailed" || kind === "typedFailed";
        expect(reply.status).toBe(stream || finish ? 200 : neutral ? 502 : status); // Only the row uses the structured code.
        if (stream) {
          const reader = reply.body!.getReader(), decoder = new TextDecoder(); let wire = "";
          const readUntil = async (marker: string) => {
            while (!wire.includes(marker)) {
              const next = await Promise.race([reader.read(), stalled]); expect(next.done).toBe(false);
              wire += decoder.decode(next.value, { stream: true });
            }
          };
          await readUntil('"content":"answer"'); expect(rowsFor(reply)).toHaveLength(0);
          source.enqueue(terminalBytes);
          await readUntil(finish ? "data: [DONE]" : '"error"');
          if (finish) expect(wire).toContain(`"finish_reason":"${finish}"`);
          else expect(wire).not.toContain("[DONE]");
          if (mode === "stream-cancel") await Promise.race([reader.cancel(), stalled]);
          else expect((await Promise.race([reader.read(), stalled])).done).toBe(true);
          reader.releaseLock();
        } else expect(await reply.json()).toMatchObject(finish ? { choices: [{ finish_reason: finish, message: { content: "answer" } }] } : { error: expect.any(Object) });
        expect(rowsFor(reply)).toHaveLength(1);
        const row = rowsFor(reply)[0]!;
        expect(row).toMatchObject({ status, terminalStatus: terminal.row, closeReason: "terminal" });
        if (neutral) expect(row.upstreamErrorCode).toBe("rate_limit_exceeded");
        if (finish === "length" || kind === "failed" || neutral) expect(row.usage).toMatchObject({ inputTokens: 89, outputTokens: 13 });
        expect(await Promise.race([cancelled.promise, stalled])).toBe(row.requestId);
        if (status >= 400) {
          expect(reply.headers.get("x-should-retry")).toBe(!stream && kind === "malformed" ? "false" : null);
          const warning = new RegExp(`^\\[opencodex\\] level=warn upstream failure request=${row.requestId} .* final=${status}(?: |$)`);
          expectedFailedTurns.push(warning);
          expect(captured.lines("warn").filter(line => warning.test(line))).toHaveLength(1);
        }
      } finally { clearTimeout(timer); try { source?.close(); } catch { /* already cancelled */ } await pending; }
    });

  test("upstream keepalives preserve a combo while preflight holds its head for 32 minutes", async () => {
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const ready = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>(), encoder = new TextEncoder();
    let first = true, published = false;
    const request = nativeHttp(() => {
      if (!first) return new Response(event(completed), { headers: streamHeaders });
      first = false;
      return new Response(new ReadableStream<Uint8Array>({ start(c) { ready.resolve(c); } }), { headers: streamHeaders });
    }, true);
    try {
      const head = request(true).then(response => { published = true; return response; });
      const source = await ready.promise;
      source.enqueue(encoder.encode(": start\n\n")); await Bun.sleep(0);
      for (const stamp of [1, 2]) {
        now += 16 * 60_000; source.enqueue(encoder.encode(`: keepalive ${stamp}\n\n`)); await Bun.sleep(0);
        expect(published).toBe(false); // Reading was impossible; the client was not idle.
      }
      source.enqueue(encoder.encode(event(completed))); source.close();
      const replay = await head;
      expect(await replay.text()).toContain("response.completed");
      const follow = await request(false); await follow.text();
      expect(latestPrefix()).toBe("match");
    } finally { clock.mockRestore(); }
  });

  test("a buffered Grok tool-choice refusal keeps one origin success with provider usage but no predecessor", async () => {
    const item = { id: "fc_lookup", call_id: "call_lookup", type: "function_call", name: "lookup", arguments: "{}", status: "completed" };
    const sparse = { ...completed, response: { ...completed.response, output: [] } };
    const request = nativeHttp(() => new Response(event({ type: "response.output_item.done", output_index: 0, item }) + event(sparse), { headers: streamHeaders }));
    for (const [choice, status, verdict] of [["none", "incomplete", "uncomparable"], ["auto", "completed", "first"], ["auto", "completed", "match"]] as const) {
      const response = await request(false, choice), client = await response.json();
      expect(response.status).toBe(200);
      expect(wireBodies.at(-1)).toMatchObject({ stream: true, tools: [expect.objectContaining({ name: "lookup" })] });
      if (choice === "none") expect(wireBodies.at(-1)).toMatchObject({ tool_choice: "none" });
      expect(client.status).toBe(status);
      if (choice === "none") expect(client.incomplete_details.reason).toBe(GROK_FORBIDDEN_TOOL_CALL_REASON);
      expect(rowsFor(response)).toHaveLength(1);
      expect(rowsFor(response)[0]).toMatchObject({ status: 200, terminalStatus: "completed", usage: { inputTokens: 89, outputTokens: 13 } });
      expect(latestPrefix()).toBe(verdict);
    }
  });

  test("an unread eager terminal logs origin usage immediately; cancel cannot seed the next request", async () => {
    setRelayPlatformForTests("win32");
    const request = nativeHttp(() => new Response(event(completed), { headers: streamHeaders }));
    try {
      const unread = await request(true), id = unread.headers.get("x-opencodex-request-id");
      for (let i = 0; i < 100 && rowsFor(unread).length === 0; i++) await Bun.sleep(1);
      expect(rowsFor(unread)).toHaveLength(1);
      expect(rowsFor(unread)[0]).toMatchObject({ status: 200, usage: { inputTokens: 89, outputTokens: 13 } });
      const correlated = () => captured.lines("info").filter(line => (` ${line} `).includes(` request_id=${id} `));
      expect(correlated()).toHaveLength(1);
      expect(correlated()[0]).toContain("event=prompt_cache.outcome ");
      expect(correlated()[0]).toContain("prompt_tokens=89 ");
      expect(correlated()[0]).not.toContain("outbound_prefix=");
      await unread.body!.cancel();
      expect(correlated()).toHaveLength(2);
      expect(correlated()[1]).toContain("event=prompt_cache.prefix ");
      expect(correlated()[1]).toContain("outbound_prefix=uncomparable");
      const next = await request(false);
      expect((await next.json()).status).toBe("completed");
      expect(latestPrefix()).toBe("first");
    } finally { setRelayPlatformForTests(undefined); }
  });

  test.each(["win32", "darwin"] as const)("%s: a combo preflight cannot confirm the terminal it buffers for the client", async platform => {
    setRelayPlatformForTests(platform);
    // A single chunk both commits the route and completes the response during preflight.
    const request = nativeHttp(() => new Response(event(completed), { headers: streamHeaders }), true);
    try {
      const replay = await request(true), id = replay.headers.get("x-opencodex-request-id");
      const events = () => captured.lines("info").filter(line => (` ${line} `).includes(` request_id=${id} `));
      expect(rowsFor(replay)).toHaveLength(1);
      expect(rowsFor(replay)[0]).toMatchObject({ status: 200, usage: { inputTokens: 89, outputTokens: 13 } });
      expect(events()).toHaveLength(1);
      expect(events()[0]).toContain("event=prompt_cache.outcome ");
      await replay.body!.cancel();
      expect(events()).toHaveLength(2);
      expect(events()[1]).toContain("outbound_prefix=uncomparable");
      const read = await request(true), readId = read.headers.get("x-opencodex-request-id");
      expect(await read.text()).toContain("response.completed");
      expect(captured.lines("info").filter(line => line.includes(`event=prompt_cache.prefix request_id=${readId} `)))
        .toEqual([expect.stringContaining("outbound_prefix=first")]);
      const follow = await request(false);
      expect((await follow.json()).status).toBe("completed");
      expect(latestPrefix()).toBe("match");
    } finally { setRelayPlatformForTests(undefined); }
  });

  test.each([false, true])("web search keeps a malformed leg and quarantines only its prefix (repair=%s)", async repair => {
    const call = { type: "function_call", id: "fc", call_id: "call", name: "web_search", arguments: '{"query":"fixture"}' };
    const invalid = { type: "response.completed", response: null, usage: { input_tokens: 89, output_tokens: 13 } };
    const first = [event({ type: "response.output_item.added", output_index: 0, item: call }),
      event({ type: "response.output_item.done", output_index: 0, item: call }), event(invalid)].join("");
    let sends = 0, searches = 0;
    const provide = () => new Response(++sends === 1 ? first : event(sends === 2 ? invalid : completed), { headers: streamHeaders });
    const cfg = config(provide), denied = globalThis.fetch;
    const model = repair ? "deepseek/deepseek-v4-flash" : "fixture/model";
    if (repair) cfg.providers.deepseek = { ...providerConfigSeed(getProviderRegistryEntry("deepseek")!), apiKey: PROVIDER_KEY,
      webSearchBridge: { enabled: true, backend: "exa" } };
    else cfg.providers.fixture!.webSearchBridge = { enabled: true, backend: "exa" };
    cfg.webSearchSidecar = { exaApiKey: "fixture-search" };
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "api.exa.ai" && url.pathname === "/search") { searches++; return Response.json({ results: [] }); }
      if (repair && url.hostname === "api.deepseek.com") return provide();
      return denied(input, init);
    }, { preconnect: denied.preconnect });
    const post = publicHttp(cfg), thread = crypto.randomUUID();
    try {
      for (const [i, verdict] of ["uncomparable", "first", "match"].entries()) {
        const reply = await post(new Request("http://localhost/v1/responses", { method: "POST", headers: {
          authorization: `Bearer ${CALLER_A}`, "thread-id": thread, "content-type": "application/json" },
          body: JSON.stringify({ model, stream: true, input: [{ role: "user", content: "one" }], tools: [{ type: "web_search" }] }) }));
        const wire = await reply.text();
        const frames = wire.split(/\r?\n/).filter(l => l.startsWith("data: ") && l !== "data: [DONE]").map(l => JSON.parse(l.slice(6)));
        const terminals = frames.filter(f => f.type === "response.failed" || f.type === "response.completed");
        expect(terminals).toHaveLength(1);
        expect(terminals[0]).toMatchObject(i === 0 ? invalid : { type: "response.completed", response: { status: "completed" } });
        if (i === 0) expect(frames).toContainEqual(expect.objectContaining({ type: "response.output_item.done", item: expect.objectContaining({ type: "web_search_call" }) }));
        expect(rowsFor(reply)).toHaveLength(1);
        expect(rowsFor(reply)[0]).toMatchObject({ status: 200, terminalStatus: "completed", usage: { inputTokens: 89, outputTokens: 13 } });
        expect(latestPrefix()).toBe(verdict);
        expect(sends).toBe(i + 2); expect(searches).toBe(1);
      }
    } finally { globalThis.fetch = denied; }
  });

  test("a web-search continuation inherits the outer reader's deadline instead of buying 30 more minutes", async () => {
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const searchStarted = Promise.withResolvers<void>(), releaseSearch = Promise.withResolvers<void>();
    const allowedSearch = "https://ollama.com/api/web_search", deniedFetch = globalThis.fetch;
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== allowedSearch) return deniedFetch(input, init);
      searchStarted.resolve(); await releaseSearch.promise;
      return Response.json({ results: [{ title: "fixture", url: "https://example.invalid", content: "one" }] });
    }, { preconnect: deniedFetch.preconnect });
    const search = { type: "function_call", id: "fc_search", call_id: "call_search", name: "web_search", arguments: '{"query":"fixture"}' };
    const firstLeg = [
      { type: "response.created", response: { id: "search", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...search, arguments: "" } },
      { type: "response.function_call_arguments.done", item_id: search.id, output_index: 0, arguments: search.arguments },
      { type: "response.output_item.done", output_index: 0, item: search },
      { type: "response.completed", response: { id: "search", status: "completed", output: [search] } },
    ].map(event).join("");
    let sends = 0;
    const cfg = config(() => new Response(++sends === 1 ? firstLeg : event(completed), { headers: streamHeaders }));
    cfg.providers.fixture!.baseUrl = "https://ollama.com/v1";
    cfg.providers.fixture!.webSearchBridge = { enabled: true, backend: "ollama" };
    const post = publicHttp(cfg), thread = crypto.randomUUID();
    const request = () => post(new Request("http://localhost/v1/responses", { method: "POST",
      headers: { authorization: `Bearer ${CALLER_A}`, "thread-id": thread, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture/model", stream: true, input: [{ role: "user", content: "one" }], tools: [{ type: "web_search" }] }),
    }));
    try {
      const response = await request(), reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false); // Last downstream progress is at minute zero.
      await searchStarted.promise;
      now += 29 * 60_000; releaseSearch.resolve();
      for (let i = 0; i < 100 && !rowsFor(response).length; i++) await Bun.sleep(1);
      expect(sends).toBe(2);
      expect(wireBodies[1]).toMatchObject({ input: expect.arrayContaining([expect.objectContaining({ type: "function_call_output", call_id: search.call_id })]) });
      expect(rowsFor(response)).toHaveLength(1);
      now += 2 * 60_000;
      while (!(await reader.read()).done) { /* The continuation is two minutes old; the client has been idle for 31. */ }
      const id = response.headers.get("x-opencodex-request-id");
      expect(captured.lines("info").filter(line => line.includes(`event=prompt_cache.prefix request_id=${id} `)))
        .toEqual([expect.stringContaining("outbound_prefix=uncomparable")]);
      const beforeNext = captured.lines("info").length;
      const next = await request(); await next.text();
      expect(rowsFor(next)).toHaveLength(1);
      expect(captured.lines("info").slice(beforeNext).filter(line => line.includes("outbound_prefix=")))
        .toEqual([expect.stringContaining("outbound_prefix=first")]);
    } finally { releaseSearch.resolve(); clock.mockRestore(); globalThis.fetch = deniedFetch; }
  });

  test("HTTP inspection cannot renew an idle tee by reading keepalives ahead of the client", async () => {
    setRelayPlatformForTests("darwin"); // the native tee, not the forced-eager rewrite
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const encoder = new TextEncoder();
    let source!: ReadableStreamDefaultController<Uint8Array>, first = true;
    const request = nativeHttp(() => {
      if (!first) return new Response(event(completed), { headers: streamHeaders });
      first = false;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller; } }), { headers: streamHeaders });
    });
    try {
      const response = await request(true), reader = response.body!.getReader();
      source.enqueue(encoder.encode(": initial\n\n"));
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(": initial");
      for (const stamp of [1, 2]) {
        now += 16 * 60_000;
        source.enqueue(encoder.encode(`: inspector only ${stamp}\n\n`));
        await Bun.sleep(0); // Let tee inspect these bytes with no outstanding downstream read.
      }
      source.enqueue(encoder.encode(event(completed))); source.close();
      for (let i = 0; i < 100 && !rowsFor(response).length; i++) await Bun.sleep(1);
      expect(rowsFor(response)[0]).toMatchObject({ status: 200, terminalStatus: "completed" });
      while (!(await reader.read()).done) { /* A late successful read cannot revive the receipt. */ }
      const follow = await request(false);
      expect((await follow.json()).status).toBe("completed");
      expect(latestPrefix()).toBe("first");
    } finally { clock.mockRestore(); setRelayPlatformForTests(undefined); }
  });

  test.each(["win32", "darwin"] as const)("%s: comment-only physical progress keeps a 32-minute Responses stream comparable", async platform => {
    setRelayPlatformForTests(platform);
    let now = performance.now();
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    let first = true;
    const request = nativeHttp(() => {
      if (!first) return new Response(event(completed), { headers: streamHeaders });
      first = false;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller; } }), { headers: streamHeaders });
    });
    try {
      const streamed = await request(true), reader = streamed.body!.getReader();
      for (const stamp of [1, 2]) {
        now += 16 * 60_000;
        source.enqueue(encoder.encode(`: keepalive ${stamp}\n\n`));
        const chunk = await reader.read();
        expect(new TextDecoder().decode(chunk.value)).toContain(`: keepalive ${stamp}`);
        await Bun.sleep(0); // Let the other tee branch consume this same read before advancing the fixture clock.
      }
      source.enqueue(encoder.encode(event(completed))); source.close();
      while (!(await reader.read()).done) { /* Consume the actual terminal and sentinel. */ }
      await Bun.sleep(0);
      const follow = await request(false);
      expect((await follow.json()).status).toBe("completed");
      expect(latestPrefix()).toBe("match");
    } finally { clock.mockRestore(); setRelayPlatformForTests(undefined); }
  });
  test.each(["reset", "cancel"] as const)("a 200 plain stream does not install a predecessor before body %s", async ending => {
    const transcript = crypto.randomUUID();
    const attempt = beginRequestAttempt(1, "fixture", "model", "openai-responses");
    bindOutboundPrefix(attempt, captureOutboundPrefix(transcript, '{"input":["unconfirmed"]}', "input"));
    const upstream = new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error("synthetic body reset")); } }, { highWaterMark: 0 });
    const response = responseWithDeferredRequestLog(new Response(upstream, { headers: { "content-type": "text/plain" } }),
      crypto.randomUUID(), Date.now(), { model: "model", provider: "fixture", activeAttempt: attempt }, () => {});
    if (ending === "reset") expect(await response.text().catch((error: unknown) => error)).toEqual(new Error("synthetic body reset"));
    else await response.body!.cancel();
    expect(latestPrefix()).toBeUndefined();
    const next = {};
    bindOutboundPrefix(next, captureOutboundPrefix(transcript, '{"input":["confirmed"]}', "input"));
    upstreamPrefixTerminal(next)?.();
    expect(settleOutboundPrefix(next)?.verdict).toBe("first");
  });
  for (const route of ["fixture/model", "combo/prefix"]) {
    test(`${route}: the answering wire, not the input to preparation, owns one verdict per caller and thread`, async () => {
      const cfg = config();
      cfg.combos = { prefix: { strategy: "failover", targets: [{ provider: "fixture", model: "model" }] } };
      const thread = crypto.randomUUID();
      const turn = async (caller: string, ownThread: string, id: string, content: string, parent = "shared-parent") => {
        const headers: Record<string, string> = { "x-codex-parent-thread-id": parent };
        if (ownThread) headers["thread-id"] = ownThread;
        await send("responses", cfg, caller, "authorization", false, headers, {
          model: route, prompt_cache_key: "prefix-key-0", input: [{ type: "message", role: "user", id, content }],
        });
        expect(JSON.stringify(wireBodies.at(-1))).not.toContain(id); // the adapter strips the invalid message id
        return latestPrefix();
      };
      expect(await turn(CALLER_A, thread, "invalid-first-id", "first")).toBe("first");
      expect(await turn(CALLER_A, thread, "invalid-second-id", "first")).toBe("match");
      expect(await turn(CALLER_B, thread, "invalid-first-id", "other caller")).toBe("first");
      expect(await turn(CALLER_A, `${thread}-sibling`, "invalid-first-id", "other child")).toBe("first");
      expect(await turn(CALLER_A, thread, "invalid-first-id", "other parent", "different-parent")).toBe("first");
      expect(await turn(CALLER_A, thread, "invalid-first-id", "first")).toBe("match");
      expect(await turn(CALLER_A, thread, "invalid-first-id", "edited")).toBe("changed");
      expect(await turn(CALLER_A, "", "invalid-first-id", "unidentified sibling")).toBe("uncomparable");
    });
  }
  for (const protocol of ["responses", "chat", "messages"] as const) {
    const acceptedHeaders: CredentialHeader[] = protocol === "messages"
      ? ["authorization", "x-opencodex-api-key", "x-api-key"] : ["authorization", "x-opencodex-api-key"];
    for (const header of acceptedHeaders) {
      test(`${protocol}: ${header} isolates interleaved callers and preserves identity across header aliases`, async () => {
        const cfg = config();
        const a = await send(protocol, cfg, CALLER_A, header);
        const b = await send(protocol, cfg, CALLER_B, header);
        expect(a).toBeDefined();
        expect(b).toBeDefined();
        expect(a).not.toBe(b);
        const alias = header === "authorization" ? "x-opencodex-api-key" : "authorization";
        expect(await send(protocol, cfg, CALLER_A, alias)).toBe(a);
        expect(await send(protocol, cfg, CALLER_A, header, true)).toBe(a);
        expect(await send(protocol, cfg, CALLER_B, alias)).toBe(b);
        for (const side of ["inbound", "outbound"] as const) {
          expect(rows().map(row => row.continuation[side].status)).toEqual([
            "first", "first", "equal", "append-only", "equal",
          ]);
        }
        expect(rows().map(row => row.protocol)).toEqual(Array(5).fill(protocol));
        expect(captured.lines("info").filter(line => line.includes("event=prompt_cache.outcome"))).toHaveLength(5);
        if (protocol !== "responses") {
          expect(inboundHeaders).toHaveLength(5);
          for (const headers of inboundHeaders) expect(headers.has("authorization")).toBe(false);
        }
        expectPrivacy();
      });
    }

    test(`${protocol}: unrelated bearer and forged identity headers cannot override the admitted dedicated key`, async () => {
      const cfg = config();
      const forged = { authorization: `Bearer ${UNRELATED_BEARERS[0]}`,
        "x-opencodex-context-principal": FORGED_PRINCIPAL };
      const a = await send(protocol, cfg, CALLER_A, "x-opencodex-api-key", false, forged);
      const b = await send(protocol, cfg, CALLER_B, "x-opencodex-api-key", false, forged);
      expect(a).not.toBe(b);
      expect(await send(protocol, cfg, CALLER_A, "x-opencodex-api-key", false, {
        ...forged, authorization: `Bearer ${UNRELATED_BEARERS[1]}`,
      })).toBe(a);
      for (const side of ["inbound", "outbound"] as const) {
        expect(rows().map(row => row.continuation[side].status)).toEqual(["first", "first", "equal"]);
      }
      expectPrivacy();
    });

    if (protocol !== "messages") {
      test(`${protocol}: x-api-key alone remains rejected by its real ingress resolver`, () => {
        const req = new Request(`http://localhost/v1/${protocol === "chat" ? "chat/completions" : protocol}`, {
          method: "POST", headers: { "x-api-key": CALLER_A, session_id: "synthetic-shared-session" },
        });
        expect(resolveResponsesApiAuth(req, config())).toBeNull();
        expect(requireResponsesApiAuth(req, config())?.status).toBe(401);
        expect(wireBodies).toHaveLength(0);
        expect(inboundHeaders).toHaveLength(0);
        expect(networkCalls).toBe(0);
      });
    }

    test(`${protocol}: loopback admission never treats unverified credential headers as caller identity`, async () => {
      const cfg = { ...config(), hostname: "127.0.0.1" };
      for (const header of ["authorization", "x-opencodex-api-key", "x-api-key"] as const) {
        expect(await send(protocol, cfg, CALLER_A, header)).toBeUndefined();
        expect(await send(protocol, cfg, CALLER_A, header)).toBeUndefined();
      }
      for (const row of rows()) {
        expect(row.continuation.inbound.status).toBe("uncomparable");
        expect(row.continuation.outbound.status).toBe("uncomparable");
      }
      expectPrivacy();
    });
  }

  for (const protocol of ["chat", "messages"] as const) {
    test(`${protocol}: changing synthetic stored-main Authorization cannot replace the admission principal`, async () => {
      const cfg = config();
      const first = await send(protocol, cfg, CALLER_A, "authorization");
      const replacements = ["synthetic-bridge-main-one", "synthetic-bridge-main-two"];
      for (const access of replacements) {
        writeFileSync(join(codex.path, "auth.json"), JSON.stringify({
          tokens: { access_token: access, account_id: "synthetic-bridge-main-account" },
        }));
        expect(await send(protocol, cfg, CALLER_A, "authorization")).toBe(first);
      }
      expect(inboundHeaders.map(headers => headers.get("authorization"))).toEqual([
        null, ...replacements.map(access => `Bearer ${access}`),
      ]);
      for (const side of ["inbound", "outbound"] as const) {
        expect(rows().map(row => row.continuation[side].status)).toEqual(["first", "equal", "equal"]);
      }
      for (const access of replacements) expect(readFileSync(cacheDiagnosticPath(), "utf8")).not.toContain(access);
      expectPrivacy();
    });
  }
});
