import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { nativeAnthropicProjection } from "../../src/claude/inbound";
import { anthropicToResponsesTranslation } from "../../src/claude/inbound";
import { responsesSseToAnthropicSse } from "../../src/claude/outbound";
import { decodeReasoningEnvelope, encodeReasoningEnvelope, OCX_REASONING_PREFIX } from "../../src/responses/reasoning-envelope";
import { nativeReasoningTag } from "../../src/responses/reasoning-replay-cache";
import { bindRouteReasoningReplayScope, nativeReasoningOwnerForRoute } from "../../src/server/responses/core-replay";
import { parseRequest } from "../../src/responses/parser";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { captureConfigGeneration, reconcileStateGeneration } from "../../src/lib/state-store-sweeper";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { TranslatorBudgetExceededError } from "../../src/lib/translator-budget";

const BLOB = "fixture-native-ciphertext";
const MODEL = "m";
const previousFetch = globalThis.fetch;
let previousHome: string | undefined;
let home = "";
let releaseSpend: (() => void) | undefined;

function provider(baseUrl = "https://reasoning.example/v1", apiKey = "key-a", responsesPath?: string): OcxProviderConfig {
  return { adapter: "openai-responses", authMode: "key", baseUrl, apiKey, models: [MODEL], ...(responsesPath ? { responsesPath } : {}) } as OcxProviderConfig;
}

function config(selected: OcxProviderConfig = provider()): OcxConfig {
  return { defaultProvider: "a", providers: { a: selected } } as OcxConfig;
}

function turn(signature?: string, model = MODEL, stream = false) {
  return {
    model, max_tokens: 128, stream, thinking: { type: "adaptive" },
    messages: signature ? [
      { role: "user", content: "First." },
      { role: "assistant", content: [{ type: "thinking", thinking: "Visible plan.", signature }, { type: "text", text: "Done." }] },
      { role: "user", content: "Continue." },
    ] : [{ role: "user", content: "First." }],
  };
}

function upstreamResponse(blob = BLOB) {
  return Response.json({ id: "resp_fixture", object: "response", status: "completed", output: [
    { type: "reasoning", id: "rs_fixture", summary: [{ type: "summary_text", text: "Visible plan." }], encrypted_content: blob },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] },
  ], usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 } });
}

async function send(cfg: OcxConfig, payload: object, observe: (wire: Record<string, unknown>, url: string) => Response = () => upstreamResponse()) {
  const wires: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const wire = JSON.parse(String(init?.body)) as Record<string, unknown>;
    wires.push(wire);
    return observe(wire, String(input));
  }) as typeof fetch;
  try {
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    }), cfg, { model: "", provider: "" });
    const body = await response.json() as { content?: Array<{ type: string; signature?: string }> };
    expect(response.status).toBe(200);
    return { body, wires };
  } finally { globalThis.fetch = previousFetch; }
}

function signature(body: { content?: Array<{ type: string; signature?: string }> }): string {
  return body.content?.find(part => part.type === "thinking")?.signature ?? "";
}

beforeAll(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-native-provenance-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpend = acquireOwnedSpendHome();
});
afterAll(() => {
  releaseSpend?.();
  globalThis.fetch = previousFetch;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("Claude native reasoning provenance", () => {
  test("same route replays across a simulated restart; destination, credential and responsesPath switches strip before send", async () => {
    const first = await send(config(), turn());
    const signed = signature(first.body);
    expect(decodeReasoningEnvelope(signed)?.nat?.enc).toBe(BLOB);
    clearReasoningReplayCacheForTests();
    const same = await send(config(), turn(signed));
    expect(JSON.stringify(same.wires[0])).toContain(BLOB);
    for (const other of [provider("https://other.example/v1"), provider(undefined, "key-b"), provider(undefined, "key-a", "/custom/responses")]) {
      const switched = await send(config(other), turn(signed));
      expect(JSON.stringify(switched.wires[0])).not.toContain(BLOB);
      expect(JSON.stringify(switched.wires[0])).not.toContain("rs_fixture");
    }
  });

  test("pool reasoning survives configuration reconciliation but not a new login in the same slot", async () => {
    const isolated = installIsolatedCodexHome();
    const accountId = "fixture-replay-seat";
    const model = "openai/gpt-5.4";
    const cfg: OcxConfig = { ...config(), defaultProvider: "openai", activeCodexAccountId: accountId,
      codexAccounts: [{ id: accountId, label: "Replay seat" }], providers: { openai: {
        adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false,
        baseUrl: "https://chatgpt.com/backend-api/codex",
      } } };
    const login = (grant: string) => saveCodexAccountCredential(accountId, { accessToken: `fixture-access-${grant}`,
      refreshToken: `fixture-refresh-${grant}`, expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-workspace" });
    try {
      login("one");
      const signed = signature((await send(cfg, turn(undefined, model))).body);
      expect(decodeReasoningEnvelope(signed)?.nat?.enc).toBe(BLOB);
      const replay = async () => (await send(cfg, turn(signed, model))).wires[0]!.input;
      const original = expect.objectContaining({ type: "reasoning", encrypted_content: BLOB });
      expect(await replay()).toContainEqual(original);
      const before = captureConfigGeneration();
      reconcileStateGeneration({ generation: before, providerNames: new Set(["openai"]), codexAccountIds: new Set([accountId]),
        comboIds: new Set(), comboTargets: new Set(), oauthAccountKeys: new Set(), configRoots: new Set([home]) });
      expect(captureConfigGeneration()).toBe(before + 1);
      expect(await replay()).toContainEqual(original);
      login("two");
      const replaced = JSON.stringify(await replay());
      expect(replaced).not.toContain(BLOB);
      expect(replaced).not.toContain("rs_fixture");
    } finally { isolated.restore(); }
  });

  test.each(["json", "sse"])("%s reasoning keeps the normalized selector, not the displayed [1m] label", async format => {
    const display = format === "json" ? `${MODEL}[1m]` : "display-alias";
    const request = (signed?: string) => ({ ...turn(signed, display), ...(format === "sse" ? { system: `<!-- ocx-route: ${MODEL} -->` } : {}) });
    const first = await send(config(), request(), () => format === "json" ? upstreamResponse() : new Response(
      `event: response.output_item.done\ndata: ${JSON.stringify({ output_index: 0, item: { type: "reasoning", id: "rs_native", summary: [], encrypted_content: BLOB } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1 } } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    ));
    // The client sees the selector it sent, [1m] marker included (96c7e96405); only the signed envelope normalizes it.
    expect(first.body).toHaveProperty("model", display);
    const signed = signature(first.body);
    expect(decodeReasoningEnvelope(signed)?.nat?.model).toBe(MODEL);
    expect(JSON.stringify((await send(config(), request(signed))).wires[0])).toContain(BLOB);
    expect(JSON.stringify((await send(config(provider(undefined, "different-key")), request(signed))).wires[0])).not.toContain(BLOB);
  });

  test("model switch and transplanted, altered or conflicting tags never replay ciphertext", async () => {
    const signed = signature((await send(config(), turn())).body);
    const nat = decodeReasoningEnvelope(signed)!.nat!;
    const switched = await send(config(), turn(signed, "other"));
    expect(JSON.stringify(switched.wires[0])).not.toContain(BLOB);
    expect(JSON.stringify(switched.wires[0])).toContain("Visible plan.");
    for (const value of [
      { ...nat, enc: "other-ciphertext" },
      { ...nat, enc: BLOB + "altered" },
      { ...nat, tag: "0".repeat(64) },
    ]) {
      const forged = encodeReasoningEnvelope({ txt: "Visible plan.", nat: value });
      const replay = await send(config(), turn(forged));
      expect(JSON.stringify(replay.wires[0])).not.toContain(value.enc);
    }
    const duplicate = turn(signed);
    duplicate.messages.splice(2, 0, { role: "assistant", content: [{ type: "thinking", thinking: "Visible plan.", signature: encodeReasoningEnvelope({ nat: { ...nat, tag: "0".repeat(64) } }) }, { type: "text", text: "Done." }] } as typeof duplicate.messages[number]);
    const conflict = await send(config(), duplicate);
    expect(JSON.stringify(conflict.wires[0])).not.toContain(BLOB);
  });

  test("owner requires durable credential and generation and distinguishes route generations", () => {
    const key = provider();
    const owner = nativeReasoningOwnerForRoute({ provider: key });
    expect(owner).toBeDefined();
    expect(nativeReasoningTag(owner, BLOB)).toMatch(/^[a-f0-9]{64}$/);
    expect(nativeReasoningOwnerForRoute({ provider: { ...key, authMode: "forward" } })).toBeUndefined();
    expect(nativeReasoningOwnerForRoute({ provider: { ...key, apiKey: undefined } })).toBeUndefined();
    const oauth = { ...key, authMode: "oauth" } as OcxProviderConfig;
    const one = nativeReasoningOwnerForRoute({ provider: oauth, oauthCredentialSnapshot: { accountId: "slot", generation: 1 } });
    const same = nativeReasoningOwnerForRoute({ provider: oauth, oauthCredentialSnapshot: { accountId: "slot", generation: 1 } });
    const refreshed = nativeReasoningOwnerForRoute({ provider: oauth, oauthCredentialSnapshot: { accountId: "slot", generation: 2 } });
    expect(one).toEqual(same);
    expect(one).not.toEqual(refreshed);
    expect(nativeReasoningOwnerForRoute({ provider: oauth, oauthCredentialSnapshot: { accountId: "slot" } })).toBeUndefined();
  });

  test("rejects many distinct blobs in one history pass and preserves valid replay until a route switch", () => {
    const selected = provider();
    const owner = nativeReasoningOwnerForRoute({ provider: selected });
    const payload = turn();
    for (let i = 0; i < 128; i++) {
      const blob = `ciphertext-${i}`;
      payload.messages.push({ role: "assistant", content: [
        { type: "thinking", thinking: "Visible plan.", signature: encodeReasoningEnvelope({ nat: {
          enc: blob, model: MODEL, id: `rs_${i}`, tag: i === 0 ? nativeReasoningTag(owner, blob)! : "invalid",
        } }) },
        { type: "text", text: "Done." },
      ] } as typeof payload.messages[number]);
    }
    const translated = anthropicToResponsesTranslation(payload);
    const parsed = parseRequest(translated.body);
    parsed._nativeReasoningReplay = translated.nativeReasoningReplay;
    expect(parsed._nativeReasoningReplay?.size).toBe(128);
    let signatureReads = 0;
    let carriers = 0;
    for (const message of parsed.context.messages) {
      if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type !== "thinking" || typeof part.signature !== "string") continue;
        carriers++;
        let value = part.signature;
        Object.defineProperty(part, "signature", {
          enumerable: true, configurable: true,
          get() { signatureReads++; return value; },
          set(next: string) { value = next; },
        });
      }
    }
    expect(carriers).toBe(128);
    const bind = (target: OcxProviderConfig) => {
      signatureReads = 0;
      bindRouteReasoningReplayScope({ parsed, providerName: "a", provider: target, adapterName: "openai-responses" });
      expect(signatureReads).toBeLessThanOrEqual(2 * carriers);
    };
    bind(selected);
    for (const history of [parsed._rawBody, parsed.context]) {
      const encoded = JSON.stringify(history);
      expect(encoded).toContain("ciphertext-0");
      expect(encoded).not.toContain("ciphertext-1");
    }
    bind(provider(undefined, "key-b"));
    bind(selected);
    for (const history of [parsed._rawBody, parsed.context]) {
      const encoded = JSON.stringify(history);
      expect(encoded).not.toContain("ciphertext-");
      expect(encoded).not.toContain("rs_127");
      expect(encoded).toContain("Visible plan.");
    }
  });

  test("OAuth generation changes strip both replay carriers while the same generation keeps them", () => {
    const oauth = { ...provider(), authMode: "oauth" } as OcxProviderConfig;
    const minted = nativeReasoningOwnerForRoute({ provider: oauth, oauthCredentialSnapshot: { accountId: "slot", generation: 1 } })!;
    const signed = encodeReasoningEnvelope({ txt: "Visible plan.", nat: { enc: BLOB, model: MODEL, id: "rs_fixture", tag: nativeReasoningTag(minted, BLOB)! } });
    const bind = (generation: number) => {
      const translated = anthropicToResponsesTranslation(turn(signed));
      const parsed = parseRequest(translated.body);
      parsed._nativeReasoningReplay = translated.nativeReasoningReplay;
      bindRouteReasoningReplayScope({ parsed, providerName: "a", provider: oauth, adapterName: "openai-responses",
        oauthCredentialSnapshot: { accountId: "slot", generation } });
      return parsed;
    };
    const same = bind(1);
    expect(JSON.stringify(same._rawBody)).toContain(BLOB);
    const refreshed = bind(2);
    expect(JSON.stringify(refreshed._rawBody)).not.toContain(BLOB);
    expect(JSON.stringify(refreshed.context)).not.toContain(BLOB);
  });

  test("a thinking block closing before commit has no nat; one closing after commit is tagged", async () => {
    const owner = nativeReasoningOwnerForRoute({ provider: provider() });
    const frames = `event: response.output_item.done\ndata: ${JSON.stringify({ output_index: 0, item: { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: BLOB } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed", usage: {} } })}\n\n`;
    const translate = async (committed: boolean) => {
      const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(frames)); controller.close(); } });
      const text = await new Response(responsesSseToAnthropicSse(stream, MODEL, {
        translatorBudget: createTestTranslatorBudget(), nativeReasoningTagFor: blob => committed ? nativeReasoningTag(owner, blob) : undefined,
      })).text();
      const delta = text.split("\n\n").filter(frame => frame.includes('"type":"signature_delta"')).at(0);
      const data = delta?.split("data: ")[1];
      return data ? decodeReasoningEnvelope((JSON.parse(data) as { delta: { signature: string } }).delta.signature)?.nat : undefined;
    };
    expect(await translate(false)).toBeUndefined();
    expect((await translate(true))?.tag).toBe(nativeReasoningTag(owner, BLOB));
  });

  test("native Anthropic projection drops blob-only and undecodable blocks, preserves visible fields and input", () => {
    const nat = { enc: BLOB, model: MODEL, tag: "a".repeat(64) };
    const visible = encodeReasoningEnvelope({ txt: "Visible plan.", nat });
    const blobOnly = encodeReasoningEnvelope({ nat });
    const escaped = OCX_REASONING_PREFIX + Buffer.from('{"\\u006e\\u0061\\u0074":{"enc":"' + BLOB + '"}}').toString("base64");
    const raw = { messages: [{ role: "assistant", content: [
      { type: "thinking", thinking: "", signature: blobOnly },
      { type: "thinking", thinking: "Visible plan.", signature: visible },
      { type: "thinking", thinking: "", signature: escaped },
      { type: "thinking", thinking: "", signature: OCX_REASONING_PREFIX + "garbage" },
    ] }] };
    const projected = nativeAnthropicProjection(raw, createTestTranslatorBudget());
    expect(JSON.stringify(projected)).not.toContain(BLOB);
    expect((projected.messages as typeof raw.messages).at(0)?.content).toHaveLength(1);
    expect((projected.messages as typeof raw.messages)[0]!.content[0]!.signature).toBe(encodeReasoningEnvelope({ txt: "Visible plan." }));
    expect(raw.messages[0]!.content[0]!.signature).toBe(blobOnly);
  });

  test("native projection reserves decode and re-encode copies against the translator budget", () => {
    const nat = { enc: BLOB, model: MODEL, tag: "a".repeat(64) };
    const big = encodeReasoningEnvelope({ txt: "x".repeat(200_000), nat });
    const raw = { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "x", signature: big }] }] };
    // Eight bytes per code unit of a ~270 KB signature cannot fit a 1 MiB turn budget.
    expect(() => nativeAnthropicProjection(raw, createTestTranslatorBudget({ maxTurnBytes: 1024 * 1024 }))).toThrow(TranslatorBudgetExceededError);
    const roomy = createTestTranslatorBudget({ maxTurnBytes: 32 * 1024 * 1024 });
    expect(JSON.stringify(nativeAnthropicProjection(raw, roomy))).not.toContain(BLOB);
    expect(roomy.snapshot().currentBytes).toBeGreaterThan(0);
    // Room for the decode copies but not for decode, the retained signature and the encode copies:
    // the encode reservation must reject before stringify/base64 run.
    const sigBytes = 8 * big.length;
    expect(() => nativeAnthropicProjection(raw, createTestTranslatorBudget({ maxTurnBytes: sigBytes + 1024 }))).toThrow(TranslatorBudgetExceededError);
  });

  test("a direct-forward route cannot mint a native reasoning tag", async () => {
    const forward = { ...provider(), authMode: "forward" } as OcxProviderConfig;
    const result = await send(config(forward), turn(), () => upstreamResponse());
    expect(decodeReasoningEnvelope(signature(result.body))?.nat).toBeUndefined();
  });

  test("a request without reasoning does not ask upstream for encrypted content", async () => {
    const payload = { model: MODEL, max_tokens: 64, stream: false, messages: [{ role: "user", content: "Hello." }] };
    const sent = await send(config(), payload as ReturnType<typeof turn>);
    expect(sent.wires[0]).not.toHaveProperty("include");
  });

  test("a switched openai-chat destination receives no blob through its context signature carrier", async () => {
    const signed = signature((await send(config(), turn())).body);
    const chat = { ...provider("https://chat.example/v1"), adapter: "openai-chat" } as OcxProviderConfig;
    const sent = await send(config(chat), turn(signed), () => new Response(
      'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"OK"}}]}\n\n'
      + 'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
      + 'data: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } },
    ));
    expect(JSON.stringify(sent.wires)).not.toContain(BLOB);
  });

  test("streamed passthrough failover strips the failed route's blob and tags the serving route", async () => {
    const a = provider("https://route-a.example/v1", "key-a");
    const b = provider("https://route-b.example/v1", "key-b");
    const cfg = { defaultProvider: "a", providers: { a, b }, combos: { pair: {
      strategy: "failover", targets: [{ provider: "a", model: MODEL }, { provider: "b", model: MODEL }],
    } } } as OcxConfig;
    const first = await send(cfg, turn(undefined, "combo/pair"));
    const signed = signature(first.body);
    expect(decodeReasoningEnvelope(signed)?.nat).toBeDefined();
    const servedBlob = "fixture-serving-route-ciphertext";
    const second = await send(cfg, turn(signed, "combo/pair"), (_wire, url) => {
      if (url.includes("route-a.example")) return Response.json({ error: { message: "busy" } }, { status: 429 });
      return new Response(
        `event: response.output_item.done\ndata: ${JSON.stringify({ output_index: 0, item: { type: "reasoning", id: "rs_second", summary: [], encrypted_content: servedBlob } })}\n\n`
        + `event: response.completed\ndata: ${JSON.stringify({ response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    expect(second.wires).toHaveLength(2);
    expect(JSON.stringify(second.wires[0])).toContain(BLOB);
    expect(JSON.stringify(second.wires[1])).not.toContain(BLOB);
    const tag = decodeReasoningEnvelope(signature(second.body))?.nat?.tag;
    expect(tag).toBe(nativeReasoningTag(nativeReasoningOwnerForRoute({ provider: b }), servedBlob));
    expect(tag).not.toBe(nativeReasoningTag(nativeReasoningOwnerForRoute({ provider: a }), servedBlob));
  });

  test("both native Anthropic sends strip translated blobs, including escaped and undecodable envelopes", async () => {
    const signed = signature((await send(config(), turn())).body);
    const nat = decodeReasoningEnvelope(signed)!.nat!;
    const blobOnly = encodeReasoningEnvelope({ nat });
    const escaped = OCX_REASONING_PREFIX + Buffer.from('{"\\u006e\\u0061\\u0074":{"enc":"' + BLOB + '"}}').toString("base64");
    const malformed = OCX_REASONING_PREFIX + Buffer.from(JSON.stringify({ nat: { enc: BLOB, model: MODEL } })).toString("base64");
    for (const branch of ["caller", "managed"] as const) {
      const seen: Record<string, unknown>[] = [];
      const transport = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ id: "msg_fixture", type: "message", role: "assistant", model: "claude-x",
          content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } });
      }) as typeof fetch;
      const nativeProvider = { adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com", apiKey: "fixture-key",
        models: ["claude-x"], fetch: transport } as OcxProviderConfig & { fetch: typeof fetch };
      const cfg = branch === "managed"
        ? { defaultProvider: "native", providers: { native: nativeProvider }, protocols: { rollout: { managedMessagesNative: true } } } as OcxConfig
        : { defaultProvider: "native", providers: { native: nativeProvider }, claudeCode: { anthropicBaseUrl: "https://api.anthropic.com" } } as OcxConfig;
      const raw = {
        model: branch === "managed" ? "native/claude-x" : "claude-x", max_tokens: 128,
        messages: [
          { role: "user", content: "First." },
          { role: "assistant", content: [
            { type: "thinking", thinking: "", signature: blobOnly },
            { type: "thinking", thinking: "Visible plan.", signature: signed },
            { type: "thinking", thinking: "", signature: escaped },
            { type: "thinking", thinking: "", signature: malformed },
            { type: "thinking", thinking: "", signature: OCX_REASONING_PREFIX + "garbage" },
          ] },
          { role: "user", content: "Continue." },
        ],
      };
      globalThis.fetch = transport;
      try {
        const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
          method: "POST", headers: { "content-type": "application/json", "x-api-key": "sk-ant-fixture" }, body: JSON.stringify(raw),
        }), cfg, { model: "", provider: "" });
        await response.text();
        expect(response.status).toBe(200);
        expect(seen).toHaveLength(1);
        const wire = seen[0]!;
        const assistant = (wire.messages as Array<{ role: string; content: Array<{ signature?: string }> }>).find(message => message.role === "assistant");
        expect(assistant?.content).toHaveLength(1);
        expect(assistant?.content[0]?.signature).toBe(encodeReasoningEnvelope({ txt: "Visible plan." }));
        expect(JSON.stringify(wire)).not.toContain(blobOnly);
      } finally { globalThis.fetch = previousFetch; }
    }
  });
});

describe("Claude native reasoning replay through the Messages bridge", () => {
  const owner = () => nativeReasoningOwnerForRoute({ provider: provider() });
  const native = (enc: string, model = MODEL, thinking = `Plan ${enc.slice(0, 8)}.`) => ({
    role: "assistant",
    content: [
      { type: "thinking", thinking, signature: encodeReasoningEnvelope({ txt: thinking, nat: { enc, model, id: `rs_${enc.slice(0, 8)}`, tag: nativeReasoningTag(owner(), enc)! } }, createTestTranslatorBudget({ maxTurnBytes: 256 * 1024 * 1024 })) },
      { type: "text", text: "Step." },
    ],
  });
  const blob = (label: string, chars: number) => `${label}${"x".repeat(chars - label.length)}`;
  const replayed = (wire: Record<string, unknown>) => (wire.input as Record<string, unknown>[])
    .filter(item => typeof item.encrypted_content === "string").map(item => (item.encrypted_content as string).slice(0, 8));

  test("history whose ciphertext would push the reserved request copies over budget is trimmed oldest first and admitted", async () => {
    // 13.5 MiB of history and 1.8 MiB of ciphertext under the signature cap: one charged body copy,
    // one remaining outbound copy and twice the ciphertext come to about 34.2 MiB of the 32 MiB turn budget.
    const blobs = Array.from({ length: 18 }, (_, i) => blob(`blob${String(i).padStart(4, "0")}`, 100 * 1024));
    const messages: Record<string, unknown>[] = [{ role: "user", content: `Read this. ${"y".repeat(13.5 * 1024 * 1024)}` }];
    for (const enc of blobs) messages.push(native(enc), { role: "user", content: "Continue." });
    const { wires } = await send(config(), { model: MODEL, max_tokens: 128, thinking: { type: "adaptive" }, messages });
    const kept = replayed(wires[0]!);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(blobs.length);
    expect(kept).toEqual(blobs.slice(blobs.length - kept.length).map(enc => enc.slice(0, 8)));
  });

  test("oversized admission trims native reasoning in a quantized 1.25 MiB step while preserving the newest blob", async () => {
    const blobs = Array.from({ length: 18 }, (_, i) => blob(`step${String(i).padStart(4, "0")}`, 100 * 1024));
    // Push slightly over headroom so the old 1-by-1 loop dropped only a few blobs while quantization drops >= 1.25 MiB.
    const messages: Record<string, unknown>[] = [{ role: "user", content: `Trim step. ${"y".repeat(13.0 * 1024 * 1024)}` }];
    for (const enc of blobs) messages.push(native(enc), { role: "user", content: "Continue." });
    const { wires } = await send(config(), { model: MODEL, max_tokens: 128, thinking: { type: "adaptive" }, messages });
    const kept = replayed(wires[0]!);
    expect(kept.length).toBeGreaterThanOrEqual(1);
    expect(blobs.length - kept.length).toBeGreaterThanOrEqual(12);
    expect(kept).toEqual(blobs.slice(blobs.length - kept.length).map(enc => enc.slice(0, 8)));
  });

  test("an older blob of the requested model is kept when newer blobs of another model fill the cap", async () => {
    const older = blob("oldsol00", 64);
    const foreign = Array.from({ length: 3 }, (_, i) => blob(`foreign${i}`, 1024 * 1024));
    const messages: Record<string, unknown>[] = [{ role: "user", content: "Start." }, native(older), { role: "user", content: "Switch." }];
    for (const enc of foreign) messages.push(native(enc, "other-model"), { role: "user", content: "Continue." });
    const { wires } = await send(config(), { model: MODEL, max_tokens: 128, thinking: { type: "adaptive" }, messages });
    const wire = JSON.stringify(wires[0]);
    expect(replayed(wires[0]!)).toEqual(["oldsol00"]);
    for (const enc of foreign) expect(wire).not.toContain(enc);
    expect(wire).toContain("Plan foreign2.");
  });

  test("a single blob too large to replay is skipped without its decode reservation", async () => {
    // A 6 MiB signature would reserve 48 MiB to decode; the older blob after it still replays.
    const giant = blob("giant000", 4.5 * 1024 * 1024);
    const older = blob("oldsol00", 64);
    const messages = [
      { role: "user", content: "Start." }, native(older), { role: "user", content: "Continue." },
      native(giant), { role: "user", content: "Continue." },
    ];
    const { wires } = await send(config(), { model: MODEL, max_tokens: 128, thinking: { type: "adaptive" }, messages });
    const wire = JSON.stringify(wires[0]);
    expect(replayed(wires[0]!)).toEqual(["oldsol00"]);
    expect(wire).not.toContain(giant.slice(0, 64));
    expect(wire).toContain("Plan giant000.");
  });

  test("unmodified streamed Messages bridge turns do not re-run jsonUtf8Bytes for empty nativeReasoningReplay", async () => {
    const jsonByteSize = await import("../../src/lib/json-byte-size");
    const spy = spyOn(jsonByteSize, "jsonUtf8Bytes");
    const sse = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_stream"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_stream","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
    ].join("");
    globalThis.fetch = (async () => new Response(sse, { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    try {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: MODEL, max_tokens: 64, stream: true, messages: [{ role: "user", content: "Hi." }] }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(200);
      await response.text();
      // Single body measurement on translation; Finding 2 previously forced a second walk when replay Map was empty.
      expect(spy.mock.calls.length).toBe(1);
    } finally {
      spy.mockRestore();
      globalThis.fetch = previousFetch;
    }
  });
});
