import { describe, expect, test } from "bun:test";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { chatStream } from "./combo-failover-upstream";

interface CompactFailoverHarness<Server> {
  serve(handler: (request: Request) => Response | Promise<Response>): Server;
  baseUrl(server: Server): string;
  provider(adapter: string, url: string, apiKey: string, extra?: Partial<OcxProviderConfig>): OcxProviderConfig;
  comboConfig(providers: OcxConfig["providers"], targets?: Array<{ provider: string; model: string }>,
    extra?: Partial<NonNullable<OcxConfig["combos"]>[string]>): OcxConfig;
  takeSpendHome(): void;
  trackTurn(response: Response): Response;
  handleResponsesCompact: typeof import("../../src/server/responses/compact").handleResponsesCompact;
  responseWithDeferredRequestLog: typeof import("../../src/server/relay").responseWithDeferredRequestLog;
  nextLoggedRequestSequence(): number;
  latestAttemptReceipts(config: OcxConfig): Promise<{ log: Record<string, unknown> }>;
  getOriginalFetch(): typeof globalThis.fetch;
}

/**
 * Register inside the parent describe: its isolated homes, mocks and cleanup still apply.
 *
 * Split out of tests/server/server-combo-failover-e2e.test.ts to reclaim file-size ratchet headroom.
 */
export function registerComboCompactFailoverCases<Server>({
  serve, baseUrl, provider, comboConfig, takeSpendHome, trackTurn,
  handleResponsesCompact, responseWithDeferredRequestLog, nextLoggedRequestSequence,
  latestAttemptReceipts, getOriginalFetch,
}: CompactFailoverHarness<Server>): void {
describe("combo compact failover", () => {
  function compactRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function postCompactLogged(config: OcxConfig): Promise<Response> {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const start = Date.now();
    takeSpendHome();
    const response = await handleResponsesCompact(compactRequest({
      model: "combo/free",
      stream: false,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "earlier turn" }] }],
    }), config, logCtx);
    const sequence = nextLoggedRequestSequence();
    return trackTurn(responseWithDeferredRequestLog(response, `combo-compact-${sequence}`, start, logCtx));
  }

  function canonicalPoolConfig(
    targets: Array<{ provider: string; model: string }>,
    backupUrl?: string,
  ): { config: OcxConfig } {
    const config = comboConfig({
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "key",
        apiKey: "combo-compact-key",
      },
      backup: provider("openai-chat", backupUrl ?? "http://127.0.0.1:9", "key-b"),
    }, targets);
    return { config };
  }

  test("native-capable first target 429 hops compact to the backup target", async () => {
    const childBodies: Array<Record<string, unknown>> = [];
    const b = serve(async request => {
      childBodies.push(JSON.parse(await request.text()) as Record<string, unknown>);
      return chatStream("compact backup");
    });
    const { config } = canonicalPoolConfig([
      { provider: "openai-apikey", model: "gpt-5.6-luna" },
      { provider: "backup", model: "m1" },
    ], baseUrl(b));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input ? String((input as Request).url) : String(input);
      if (url.includes("api.openai.com")) {
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      }
      return getOriginalFetch()(input as RequestInfo, init);
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(200);
    const json = await response.json() as { output?: unknown[] };
    expect(JSON.stringify(json.output)).toContain("compact backup");

    // The backup child received the synthetic summarizer turn as SSE, with the
    // summarizer prompt present in its chat wire body.
    expect(childBodies).toHaveLength(1);
    expect(childBodies[0]!.stream).toBe(true);
    expect(JSON.stringify(childBodies[0]!.messages)).toContain("CONTEXT CHECKPOINT COMPACTION");

    const { log } = await latestAttemptReceipts(config);
    const attempts = log.attempts as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      provider: "openai-apikey",
      adapter: "openai-responses",
      status: 429,
    });
    expect(attempts[1]).toMatchObject({ provider: "backup", adapter: "openai-chat", status: 200 });
  });

  test("account-gated first target failover decodes the backup ocx1 compaction", async () => {
    const b = serve(() => chatStream("mixed combo backup summary"));
    const { config } = canonicalPoolConfig([
      { provider: "openai-apikey", model: "gpt-daybreak-blue-latest" },
      { provider: "backup", model: "m1" },
    ], baseUrl(b));
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input ? String((input as Request).url) : String(input);
      if (url.includes("api.openai.com")) {
        return Response.json({ error: { message: "rate limited" } }, { status: 429 });
      }
      return getOriginalFetch()(input as RequestInfo, init);
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(200);
    const json = await response.json() as { output?: unknown[] };
    expect(JSON.stringify(json.output)).toContain("mixed combo backup summary");
    expect(JSON.stringify(json.output)).not.toContain("ocx1:");
  });

  test("combo compact runs the synthetic turn as SSE so a canonical child can serve it", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const { config } = canonicalPoolConfig([{ provider: "openai-apikey", model: "gpt-5.6-luna" }]);
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input
        ? String((input as Request).url)
        : String(input);
      if (!url.includes("api.openai.com")) {
        return getOriginalFetch()(input as RequestInfo, init);
      }
      // Only the codex/responses child turn is under test; side probes (e.g. the
      // wham/usage quota check) just get a tolerated non-2xx.
      if (!url.includes("api.openai.com/v1/responses")) {
        return Response.json({ error: { message: "probe not under test" } }, { status: 403 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      // Canonical ChatGPT Responses rejects non-streaming turns; a stream:false child
      // request would strand every canonical-only combo here before the SSE coercion.
      if (body.stream !== true) {
        return Response.json({ error: { message: "non-streaming turns are rejected" } }, { status: 400 });
      }
      const completed = {
        type: "response.completed",
        response: {
          id: "resp_compact",
          status: "completed",
          output: [{ type: "compaction", encrypted_content: "gAAAAABm-native-openai-ciphertext" }],
        },
      };
      return new Response([
        "event: response.created",
        'data: {"type":"response.created","response":{"id":"resp_compact","status":"in_progress"}}',
        "",
        `event: ${completed.type}`,
        `data: ${JSON.stringify(completed)}`,
        "",
        "",
      ].join("\n"), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(200);
    const json = await response.json() as { output?: unknown[] };
    expect(json.output).toEqual([expect.objectContaining({
      type: "compaction", encrypted_content: "gAAAAABm-native-openai-ciphertext",
    })]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.stream).toBe(true);
    expect(JSON.stringify(bodies[0]!.input)).toContain("CONTEXT CHECKPOINT COMPACTION");
  });

  test("native compact rejects an empty ciphertext item", async () => {
    const { config } = canonicalPoolConfig([{ provider: "openai-apikey", model: "gpt-5.6-luna" }]);
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "object" && input !== null && "url" in input
        ? String((input as Request).url)
        : String(input);
      if (!url.includes("api.openai.com/v1/responses")) {
        return Response.json({ error: { message: "probe not under test" } }, { status: 403 });
      }
      const completed = {
        type: "response.completed",
        response: {
          id: "resp_compact_empty",
          status: "completed",
          output: [{ type: "compaction", encrypted_content: "" }],
        },
      };
      return new Response([
        `event: ${completed.type}`,
        `data: ${JSON.stringify(completed)}`,
        "",
        "",
      ].join("\n"), { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const response = await postCompactLogged(config);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("empty summary");
  });
});
}
