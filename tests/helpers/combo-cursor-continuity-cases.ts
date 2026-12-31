import { describe, expect, test } from "bun:test";
import type { CursorTransportFactory } from "../../src/adapters/cursor/transport";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

interface CursorContinuityHarness {
  provider(adapter: string, url: string, apiKey: string, extra?: Partial<OcxProviderConfig>): OcxProviderConfig;
  takeSpendHome(): void;
  trackTurn(response: Response): Response;
  handleResponses: typeof import("../../src/server/responses").handleResponses;
  setCursorTransportFactory(factory: CursorTransportFactory): void;
}

/**
 * Register inside the parent describe: its isolated homes, mocks and cleanup still apply.
 *
 * Split out of tests/server/server-combo-failover-e2e.test.ts to reclaim file-size ratchet headroom.
 */
export function registerComboCursorContinuityCases({
  provider, takeSpendHome, trackTurn, handleResponses, setCursorTransportFactory,
}: CursorContinuityHarness): void {
describe("cursor conversation continuity across store:false chains", () => {
  function fakeCursorTransportFactory(seenConversationIds: string[]): CursorTransportFactory {
    return () => ({
      async *run(request) {
        seenConversationIds.push(request.conversationId);
        yield { type: "text", text: "cursor ok" };
        yield { type: "done", usage: { inputTokens: 10, outputTokens: 2, estimated: true } };
      },
      writeClient() {},
      close() {},
    });
  }

  async function postCursor(config: OcxConfig, raw: Record<string, unknown>): Promise<Response> {
    takeSpendHome();
    return trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stream: false, store: false, ...raw }),
    }), config, { model: "", provider: "" }, {}));
  }

  function cursorConfig(): OcxConfig {
    return {
      port: 0,
      // Registry forces authMode=oauth for the canonical "cursor" name; a non-registry
      // provider name keeps key auth so the fake transport is reachable without a login.
      defaultProvider: "cursortest",
      providers: {
        cursortest: provider("cursor", "https://api2.cursor.sh", "fake-cursor-token"),
      },
    };
  }

  test("ownerless legacy Cursor state fails closed before adapter dispatch", async () => {
    const { rememberResponseState } = await import("../../src/responses/state");
    rememberResponseState(
      { model: "cursortest/composer-2", input: "legacy" },
      {
        id: "resp_cursor_ownerless_legacy",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: "legacy reply" }],
      },
      { cursor: { conversationId: "legacy-cursor-conversation" } },
      { force: true },
    );
    const seen: string[] = [];
    setCursorTransportFactory(fakeCursorTransportFactory(seen));

    const response = await postCursor(cursorConfig(), {
      model: "cursortest/composer-2",
      previous_response_id: "resp_cursor_ownerless_legacy",
      input: "continue",
    });

    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe("legacy-cursor-conversation");
  });

  test("store:false chain reuses the SAME cursor conversationId (native model)", async () => {
    const seen: string[] = [];
    setCursorTransportFactory(fakeCursorTransportFactory(seen));
    const config = cursorConfig();

    const first = await postCursor(config, { model: "cursortest/composer-2", input: "hello" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    expect(seen).toHaveLength(1);

    const second = await postCursor(config, {
      model: "cursortest/composer-2",
      previous_response_id: firstJson.id,
      input: [{ role: "user", content: "continue" }],
    });
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(2);
    // The whole point of forced continuation: the second turn continues the SAME
    // Cursor conversation instead of minting a fresh id (which would miss the
    // context-usage carry-forward and report output-delta-sized totals).
    expect(seen[1]).toBe(seen[0]);
  });

  test("external-model toolResult continuation preserves and persists the same id", async () => {
    const seen: string[] = [];
    setCursorTransportFactory(fakeCursorTransportFactory(seen));
    const config = cursorConfig();

    const first = await postCursor(config, { model: "cursortest/grok-4.5", input: "use tools" });
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    expect(seen).toHaveLength(1);

    const second = await postCursor(config, {
      model: "cursortest/grok-4.5",
      previous_response_id: firstJson.id,
      input: [{ type: "function_call_output", call_id: "call_x", output: "tool says hi" }],
    });
    expect(second.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);

    const secondJson = await second.json() as { id: string };
    const { previousResponseProviderState } = await import("../../src/responses/state");
    expect(previousResponseProviderState(secondJson.id)?.cursor?.conversationId).toBe(seen[1]);
  });

  test("external store:false full-history turns reuse the client thread identity", async () => {
    const seen: string[] = [];
    setCursorTransportFactory(fakeCursorTransportFactory(seen));
    const config = cursorConfig();
    takeSpendHome();
    const postThreadTurn = async (input: unknown) => trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-codex-parent-thread-id": "desktop-thread-external",
      },
      body: JSON.stringify({
        model: "cursortest/grok-4.5",
        input,
        stream: false,
        store: false,
        prompt_cache_key: "shared-cache-key",
      }),
    }), config, { model: "", provider: "" }, {}));

    expect((await postThreadTurn("start")).status).toBe(200);
    expect((await postThreadTurn([
      { role: "user", content: "start" },
      { role: "assistant", content: "working" },
      { type: "function_call_output", call_id: "call_x", output: "tool result" },
    ])).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });

  test("Desktop session and thread headers retain Cursor ownership without a parent-thread header", async () => {
    const seen: string[] = [];
    setCursorTransportFactory(fakeCursorTransportFactory(seen));
    const config = cursorConfig();
    takeSpendHome();
    const postDesktopTurn = async (input: unknown) => trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "session-id": "desktop-session-owner",
        "thread-id": "desktop-thread-owner",
      },
      body: JSON.stringify({
        model: "cursortest/grok-4.5",
        input,
        stream: false,
        store: false,
      }),
    }), config, { model: "", provider: "" }, {}));

    expect((await postDesktopTurn("start")).status).toBe(200);
    expect((await postDesktopTurn([
      { role: "user", content: "start" },
      { role: "assistant", content: "working" },
      { role: "user", content: "continue" },
    ])).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });

  test("native composer reuses conversationId across store:false turns via parent thread id", async () => {
    const seen: string[] = [];
    setCursorTransportFactory(fakeCursorTransportFactory(seen));
    const config = cursorConfig();
    takeSpendHome();
    const postThreadTurn = async (input: unknown) => trackTurn(await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-codex-parent-thread-id": "desktop-thread-native",
      },
      body: JSON.stringify({
        model: "cursortest/composer-2.5",
        input,
        stream: false,
        store: false,
        prompt_cache_key: "shared-cache-key",
      }),
    }), config, { model: "", provider: "" }, {}));

    expect((await postThreadTurn("hello")).status).toBe(200);
    expect((await postThreadTurn([
      { role: "user", content: "hello" },
      { role: "assistant", content: "cursor ok" },
      { role: "user", content: "continue" },
    ])).status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });
});
}
