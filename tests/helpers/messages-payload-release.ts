import { saveConfig } from "../../src/config";
import { isTestHomeGuardArmed } from "../../src/lib/test-home-guard";
import type { OcxConfig } from "../../src/types";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { routeModel } from "../../src/router";
import { handleNativeMessages, handleStrictNativeMessages } from "../../src/server/messages-native";
import { firstRetainingPath } from "./heap-retaining-path";
import { acquireOwnedSpendHome } from "./owned-spend-home";

// The controls retain one target through a closure on the live response and must
// be found with their path, so the detector is shown to fail on a real retention rather than pass vacuously.
type Control = "body" | "wire";
export const payloadReleaseCases: Array<{ lane: "strict" | "managed"; control?: Control }> = [
  { lane: "strict" }, { lane: "managed" },
  { lane: "strict", control: "body" }, { lane: "strict", control: "wire" }, { lane: "managed", control: "body" },
];

if (import.meta.main) {
  const selected = payloadReleaseCases[Number(process.argv[2])];
  const output = process.argv[3];
  if (!selected || !output) throw new Error("Missing payload release fixture inputs");
  if (!isTestHomeGuardArmed() || !process.env.OPENCODEX_HOME?.trim()) {
    throw new Error("Messages payload checks require an isolated test home");
  }
  const { lane, control } = selected;
  const sseStart = new TextEncoder().encode(
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m_gc","type":"message","role":"assistant","model":"claude-sonnet-4-6","content":[],"usage":{"input_tokens":5,"output_tokens":0}}}\n\n',
  );
  const sseDone = new TextEncoder().encode(
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
  );

  // This proves JavaScript ownership only: a heap snapshot lists every strong path through the proxy's JS objects but
  // cannot show that native backing storage held through another view was released, so "no recorded path" is not
  // universal proof that the bytes are freeable. It replaces a collection race, whose outcome depended on host load.
  const ANCHOR = "__payloadReleaseAnchor";
  // A closure over one value only: a closure written inline in the dispatch function shares that function's scope, which
  // would keep every other payload variable in it alive too and blur which retention a control stands for.
  const holdOnly = (value: object) => () => value;
  const TARGETS = { strict: ["body", "wire", "outbound"], managed: ["body", "outbound"] } as const;

  const upstreamHold = Promise.withResolvers<void>();
  const releaseSpendHome = acquireOwnedSpendHome();
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(sseStart);
            await upstreamHold.promise;
            controller.enqueue(sseDone);
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    const config: OcxConfig = {
      defaultProvider: "anth",
      providers: {
        anth: {
          adapter: "anthropic",
          authMode: "key",
          apiKey: "fixture-anth-key",
          baseUrl: `http://127.0.0.1:${server.port}`,
          allowPrivateNetwork: true,
          models: ["claude-sonnet-4-6"],
        },
      },
      protocols: { rollout: { managedMessagesNative: true } },
      claudeCode: lane === "strict" ? { strictPassthrough: true } : undefined,
    };
    saveConfig(config);

    const witness: Record<string, unknown> = {};
    const dispatch = async (): Promise<Response> => {
      const padding = "x".repeat(64 * 1024);
      const body: Record<string, unknown> = {
        model: "claude-sonnet-4-6",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: padding }],
      };
      const jsonText = JSON.stringify(body);
      const wire = new TextEncoder().encode(jsonText);
      witness.body = body;
      const retain = (response: Response): Response => {
        if (control === "body") Object.defineProperty(response, "retainedByControl", { value: holdOnly(body) });
        if (control === "wire") Object.defineProperty(response, "retainedByControl", { value: holdOnly(wire) });
        return response;
      };
      const translatorBudget = createTranslatorBudget();
      const logCtx = { model: "claude-sonnet-4-6", provider: "anth" };
      if (lane === "strict") {
        witness.wire = wire;
        translatorBudget.chargeRetained(wire.byteLength, { kind: "request_copies" });
        const req = new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        });
        const response = await handleStrictNativeMessages({
          req, config, logCtx, translatorBudget, preRead: { wire, body },
        });
        return retain(response);
      }
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
      });
      const route = routeModel(config, "claude-sonnet-4-6");
      const response = await handleNativeMessages({
        req, config, logCtx, route, body, requestedModel: "claude-sonnet-4-6", translatorBudget,
      });
      return retain(response);
    };

    const outboundFetch = globalThis.fetch;
    const origin = `http://127.0.0.1:${server.port}`;
    globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      // Only the fixture server's outbound payload is kept, in the witness (never expanded by the walk), not init or a call history.
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(origin) && init?.body !== undefined && init.body !== null) witness.outbound = init.body;
      return outboundFetch(input, init);
    }, { preconnect: outboundFetch.preconnect }) as typeof fetch;
    let response: Response;
    try { response = await dispatch(); } finally { globalThis.fetch = outboundFetch; }
    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    (globalThis as Record<string, unknown>)[ANCHOR] = { response, reader, witness };
    const path = firstRetainingPath(ANCHOR, TARGETS[lane]);
    upstreamHold.resolve();
    while (!(await reader.read()).done) { /* drain SSE stream */ }
    await Bun.write(output, JSON.stringify({ status: response.status, done: firstChunk.done, path }));
  } finally {
    delete (globalThis as Record<string, unknown>)[ANCHOR];
    upstreamHold.resolve();
    try { releaseSpendHome(); } finally { await server?.stop(true); }
  }
}
