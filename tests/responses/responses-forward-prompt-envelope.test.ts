import { describe, expect, test } from "bun:test";
import { anthropicToResponsesBody } from "../../src/claude/inbound";
import { createResponsesPassthroughAdapter as createProductionAdapter } from "../../src/adapters/openai-responses";
import type { OcxProviderConfig } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const createAdapter = (provider: OcxProviderConfig, cacheRetention?: "none" | "short" | "long") =>
  withTestTranslatorBudget(createProductionAdapter(provider, cacheRetention));

const canonicalForward: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
};

function outboundBody(
  provider: OcxProviderConfig,
  rawBody: Record<string, unknown>,
  translated = false,
  cacheRetention?: "none" | "short" | "long",
): Record<string, unknown> {
  const adapter = createAdapter(provider, cacheRetention);
  const request = adapter.buildRequest(
    {
      modelId: String(rawBody.model ?? "gpt-5.6-luna"),
      context: { messages: [] },
      stream: rawBody.stream === true,
      options: {},
      _rawBody: rawBody,
      ...(translated ? { _translatedInbound: true as const } : {}),
    },
    { headers: new Headers({ authorization: "Bearer test-token" }) },
  );
  try {
    return JSON.parse(request.body) as Record<string, unknown>;
  } finally {
    request.releaseBodyObservation?.();
  }
}

describe("canonical ChatGPT forward prompt envelope", () => {
  test("folds textual system messages after existing instructions and strips truncation", () => {
    const functionCall = {
      type: "function_call",
      call_id: "call_keep",
      name: "shell",
      arguments: "{}",
    };
    const body = outboundBody(canonicalForward, {
      model: "gpt-5.6-luna",
      instructions: "Existing instructions",
      truncation: "disabled",
      input: [
        { type: "message", role: "system", content: "First system instruction" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        {
          type: "message",
          role: "system",
          content: [
            { type: "input_text", text: "Second" },
            { type: "text", text: " system instruction" },
          ],
        },
        functionCall,
      ],
    });

    expect(body.truncation).toBeUndefined();
    expect(body.instructions).toBe(
      "Existing instructions\n\nFirst system instruction\n\nSecond system instruction",
    );
    expect(body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
      functionCall,
    ]);
  });

  test("sends a translated request's instructions as the leading developer message", () => {
    const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: "Baseline" }] };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    const raw = { model: "gpt-6.2-sol", instructions: "Baseline", input: [user] };
    const body = outboundBody(canonicalForward, raw, true);
    expect(body.instructions).toBeUndefined();
    expect(body.input).toEqual([developer, user]);
    expect(raw.input).toEqual([user]);

    // A native Responses caller keeps its envelope: its WebSocket successors resend only `instructions`.
    const native = outboundBody(canonicalForward, raw);
    expect(native.instructions).toBe("Baseline");
    expect(native.input).toEqual([user]);

    // Every other destination keeps the translated layout.
    const keyed = outboundBody({ ...canonicalForward, baseUrl: "https://api.openai.com/v1", authMode: "key" }, raw, true);
    expect(keyed.instructions).toBe("Baseline");
    expect(keyed.input).toEqual([user]);
  });

  test("keeps a per-turn notice at the end of the system text out of the cached opening", () => {
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    const notice = "<total_tokens>1234 tokens left</total_tokens>";
    const body = outboundBody(canonicalForward, {
      model: "gpt-6.2-sol", instructions: `Baseline\n\n${notice}`, input: [user],
    }, true);
    expect(body.instructions).toBe(notice);
    expect(body.input).toEqual([
      { type: "message", role: "developer", content: [{ type: "input_text", text: "Baseline" }] },
      user,
    ]);
    // System text that is only a notice has nothing stable to lead with.
    const only = outboundBody(canonicalForward, { model: "gpt-6.2-sol", instructions: notice, input: [user] }, true);
    expect(only.instructions).toBe(notice);
    expect(only.input).toEqual([user]);
  });

  test("places the developer message after the opening tool bundle that survives normalization", () => {
    const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: "Baseline" }] };
    const bundle = { type: "additional_tools", role: "developer", tools: [] };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    const loaded = { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "late", parameters: { type: "object" } }] };
    const body = outboundBody(canonicalForward, {
      model: "gpt-6.2-sol", instructions: "Baseline", input: [bundle, user, loaded],
    }, true);
    expect(body.instructions).toBeUndefined();
    expect(body.input).toEqual([bundle, developer, user, loaded]);

    // A system message ahead of the bundle is folded away first; its text stays in `instructions`
    // so a system message from a later turn cannot rewrite the cached opening.
    const folded = outboundBody(canonicalForward, {
      model: "gpt-6.2-sol", instructions: "Baseline",
      input: [{ type: "message", role: "system", content: "Later note" }, bundle, user],
    }, true);
    expect(folded.instructions).toBe("Later note");
    expect(folded.input).toEqual([bundle, developer, user]);
  });

  test("places opening-turn developer messages ahead of opening user messages while keeping later reminders chronological", () => {
    const bundle = { type: "additional_tools", role: "developer", tools: [] };
    const baseline = { type: "message", role: "developer", content: [{ type: "input_text", text: "Baseline" }] };
    const env = { type: "message", role: "developer", content: [{ type: "input_text", text: "# Environment\nSkills list" }] };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "Check package.json" }] };
    const call = { type: "function_call", call_id: "call_1", name: "Glob", arguments: "{}" };
    const output = { type: "function_call_output", call_id: "call_1", output: "package.json" };
    const midReminder = { type: "message", role: "developer", content: [{ type: "input_text", text: "Mid-turn reminder" }] };

    // Turn 1: [bundle, user, developer(# Env)] -> [bundle, developer(instructions), developer(# Env), user]
    const turn1 = outboundBody(canonicalForward, {
      model: "gpt-6.2-astra",
      instructions: "Baseline",
      input: [bundle, user, env],
    }, true);
    expect(turn1.instructions).toBeUndefined();
    expect(turn1.input).toEqual([bundle, baseline, env, user]);

    // Turn 2 with a mid-conversation developer reminder keeps the exact Turn 1 prefix and leaves the reminder in place.
    const turn2 = outboundBody(canonicalForward, {
      model: "gpt-6.2-astra",
      instructions: "Baseline",
      input: [bundle, user, env, call, output, midReminder],
    }, true);
    expect(turn2.input).toEqual([bundle, baseline, env, user, call, output, midReminder]);
    expect((turn2.input as unknown[]).slice(0, (turn1.input as unknown[]).length)).toEqual(turn1.input);

    // Works even when top-level instructions are absent or contain only a dynamic notice.
    const noInstructions = outboundBody(canonicalForward, {
      model: "gpt-6.2-astra",
      input: [bundle, user, env],
    }, true);
    expect(noInstructions.input).toEqual([bundle, env, user]);

    // Native Responses callers and non-canonical keyed destinations keep their original order.
    const native = outboundBody(canonicalForward, {
      model: "gpt-6.2-astra",
      instructions: "Baseline",
      input: [bundle, user, env],
    });
    expect(native.input).toEqual([bundle, user, env]);
    const keyed = outboundBody({ ...canonicalForward, baseUrl: "https://api.openai.com/v1", authMode: "key" }, {
      model: "gpt-6.2-astra",
      instructions: "Baseline",
      input: [bundle, user, env],
    }, true);
    expect(keyed.input).toEqual([bundle, user, env]);
  });

  test("a translated request to the codex-lb relay moves instructions behind its opening tool bundle", () => {
    const relay: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://lb.example.test/backend-api/codex", apiKey: "k" };
    const developer = { type: "message", role: "developer", content: [{ type: "input_text", text: "Baseline" }] };
    const bundle = { type: "additional_tools", role: "developer", tools: [] };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] };
    const notice = "<total_tokens>1234 tokens left</total_tokens>";

    // codex-lb requires the field, so it stays, empty.
    // Top-level tools beside the bundle: the hub's layout, which codex-lb does not treat as Lite.
    const tools = [{ type: "function", name: "lookup", parameters: { type: "object" } }];
    const body = outboundBody(relay, { model: "gpt-6.2-sol", instructions: "Baseline", tools, input: [bundle, user] }, true);
    expect(body.instructions).toBe("");
    expect(body.input).toEqual([bundle, developer, user]);
    expect((body.tools as unknown[]).length).toBe(1);
    const noticed = outboundBody(relay, { model: "gpt-6.2-sol", instructions: `Baseline\n\n${notice}`, input: [bundle, user] }, true);
    expect(noticed.instructions).toBe(notice);
    expect(noticed.input).toEqual([bundle, developer, user]);

    // Without a bundle codex-lb would lift the message straight back, so the layout stays.
    const plain = outboundBody(relay, { model: "gpt-6.2-sol", instructions: "Baseline", input: [user] }, true);
    expect(plain.instructions).toBe("Baseline");
    expect(plain.input).toEqual([user]);
    // With top-level tools and no bundle, a synthetic empty bundle keeps instructions behind the tool anchor.
    const toolsOnly = outboundBody(relay, { model: "gpt-6.2-sol", instructions: "Baseline", tools, input: [user] }, true);
    expect(toolsOnly.instructions).toBe("");
    expect(toolsOnly.input).toEqual([bundle, developer, user]);
    // Opening-turn developer messages behind the user message also move ahead of it on the relay.
    const env = { type: "message", role: "developer", content: [{ type: "input_text", text: "# Environment" }] };
    const withOpeningDev = outboundBody(relay, { model: "gpt-6.2-astra", instructions: "Baseline", tools, input: [bundle, user, env] }, true);
    expect(withOpeningDev.instructions).toBe("");
    expect(withOpeningDev.input).toEqual([bundle, developer, env, user]);
    // A native Responses caller and a keyed destination that is not the relay keep their envelope.
    const native = outboundBody(relay, { model: "gpt-6.2-sol", instructions: "Baseline", input: [bundle, user] });
    expect(native.instructions).toBe("Baseline");
    expect(native.input).toEqual([bundle, user]);
    const other = outboundBody({ ...relay, baseUrl: "https://api.example.test/v1" }, { model: "gpt-6.2-sol", instructions: "Baseline", input: [bundle, user] }, true);
    expect(other.instructions).toBe("Baseline");
    expect(other.input).toEqual([bundle, user]);
  });

  test("wraps a plain-string input as one user message, which the backend requires", () => {
    const raw = { model: "gpt-5.6-luna", input: "Reply with ok" };
    const body = outboundBody(canonicalForward, raw);
    expect(body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with ok" }] },
    ]);
    expect(raw.input).toBe("Reply with ok");
    // Every other destination accepts the public API's string form unchanged.
    const keyed = outboundBody({ ...canonicalForward, baseUrl: "https://api.openai.com/v1", authMode: "key" }, raw);
    expect(keyed.input).toBe("Reply with ok");
  });

  test("keeps every system message when any one contains non-text content", () => {
    const input = [
      { type: "message", role: "system", content: "text" },
      {
        type: "message",
        role: "system",
        content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }],
      },
      { type: "message", role: "user", content: "hello" },
    ];
    const body = outboundBody(canonicalForward, {
      model: "gpt-5.6-luna",
      truncation: "disabled",
      input,
    });

    expect(body.truncation).toBeUndefined();
    expect(body.instructions).toBeUndefined();
    expect(body.input).toEqual(input);
  });

  test("folds only message-shaped system items", () => {
    const externalAgentMessage = {
      type: "agent_message",
      role: "system",
      content: [{ type: "input_text", text: "external agent content" }],
    };
    const body = outboundBody(canonicalForward, {
      model: "gpt-5.6-luna",
      instructions: "Existing instructions",
      input: [
        { type: "message", role: "system", content: "Typed system instruction" },
        { role: "system", content: "Easy input system instruction" },
        externalAgentMessage,
      ],
    });

    expect(body.instructions).toBe(
      "Existing instructions\n\nTyped system instruction\n\nEasy input system instruction",
    );
    expect(body.input).toEqual([externalAgentMessage]);
  });

  test.each([
    {
      name: "key-auth public Responses provider",
      provider: {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        authMode: "key" as const,
        apiKey: "test-key",
      },
    },
    {
      name: "noncanonical forward gateway",
      provider: {
        adapter: "openai-responses",
        baseUrl: "https://gateway.example/v1",
        authMode: "forward" as const,
      },
    },
  ])("preserves the public Responses envelope for $name", ({ provider }) => {
    const input = [{ type: "message", role: "system", content: "keep me" }];
    const body = outboundBody(provider, {
      model: "gpt-5.6-luna",
      instructions: "existing",
      truncation: "disabled",
      input,
    });

    expect(body.truncation).toBe("disabled");
    expect(body.instructions).toBe("existing");
    expect(body.input).toEqual(input);
  });
});

describe("canonical forward user metadata boundary", () => {
  test.each(["gpt-5.3-codex-spark", "gpt-5.6-luna"])(
    "strips top-level user and safety_identifier for %s",
    (model) => {
      const raw = {
        model,
        user: "synthetic-client",
        prompt_cache_key: "synthetic-cache",
        safety_identifier: "synthetic-safety",
        stream: true,
        input: [{ type: "message", role: "user", content: "hello" }],
        tools: [
          {
            type: "function",
            name: "lookup",
            parameters: {
              type: "object",
              properties: { user: { type: "string" } },
              required: ["user"],
            },
          },
        ],
      };
      const snapshot = structuredClone(raw);
      const body = outboundBody(canonicalForward, raw);
      expect(Object.hasOwn(body, "user")).toBe(false);
      expect(body.prompt_cache_key).toBe(raw.prompt_cache_key);
      expect(Object.hasOwn(body, "safety_identifier")).toBe(false);
      expect(body.input).toEqual(raw.input);
      expect(body.tools).toEqual(raw.tools);
      expect(raw).toEqual(snapshot);
    },
  );
  test("Claude translation retains session metadata locally but omits user on the native wire", () => {
    const raw = anthropicToResponsesBody({
      model: "gpt-5.3-codex-spark",
      max_tokens: 32,
      metadata: { user_id: "synthetic-claude-session" },
      messages: [{ role: "user", content: "hello" }],
    });
    expect(raw.user).toBe("synthetic-claude-session");
    const snapshot = structuredClone(raw);
    const body = outboundBody(canonicalForward, raw);
    expect(Object.hasOwn(body, "user")).toBe(false);
    expect(body.prompt_cache_key).toBe(raw.prompt_cache_key);
    expect(String(body.prompt_cache_key)).toMatch(/^[a-f0-9]{32}$/);
    expect(raw).toEqual(snapshot);
  });
  test.each([
    { ...canonicalForward, baseUrl: "https://api.openai.com/v1", authMode: "key" as const },
    { ...canonicalForward, baseUrl: "https://gateway.example/v1" },
    { ...canonicalForward, baseUrl: "https://chatgpt.com.example/backend-api/codex" },
    { ...canonicalForward, authMode: "key" as const },
  ])("does not strip user or safety_identifier from a different destination: %j", (provider) => {
    const body = outboundBody(provider, {
      model: "model",
      user: "synthetic-client",
      safety_identifier: "synthetic-safety",
      input: "hello",
    });
    expect(body.user).toBe("synthetic-client");
    expect(body.safety_identifier).toBe("synthetic-safety");
  });
  test("normalizes the canonical trailing slash without changing field-absent requests", () => {
    const provider = { ...canonicalForward, baseUrl: canonicalForward.baseUrl + "/" };
    const raw = { model: "gpt-5.3-codex-spark", user: "synthetic-client", input: "hello" };
    expect(Object.hasOwn(outboundBody(provider, raw), "user")).toBe(false);
    const without = { model: raw.model, input: raw.input };
    expect(Object.hasOwn(outboundBody(provider, without), "user")).toBe(false);
    expect(without).toEqual({ model: raw.model, input: raw.input });
  });
  test("injects prompt_cache_retention: 24h on first-party api.openai.com only for verified 24h models when cacheRetention is long", () => {
    const openaiKey: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key", apiKey: "test-key" };
    for (const model of ["gpt-5.4", "gpt-5.5", "gpt-4.1"]) {
      expect(outboundBody(openaiKey, { model, input: "hello" }, false, "long").prompt_cache_retention).toBe("24h");
    }
    const explicit = outboundBody(openaiKey, { model: "gpt-5.4", prompt_cache_retention: "in_memory", input: "hello" }, false, "long");
    expect(explicit.prompt_cache_retention).toBe("in_memory");
    const withOptions = outboundBody(openaiKey, { model: "gpt-5.4", prompt_cache_options: { ttl: "30m" }, input: "hello" }, false, "long");
    expect(withOptions.prompt_cache_retention).toBeUndefined();
    for (const model of ["gpt-5.6-luna", "gpt-6.2-sol", "gpt-6-astra", "gpt-4.1-mini", "gpt-5.4-nano", "gpt-4o", "o3"]) {
      expect(outboundBody(openaiKey, { model, input: "hello" }, false, "long").prompt_cache_retention).toBeUndefined();
    }
    const shortRet = outboundBody(openaiKey, { model: "gpt-5.4", input: "hello" }, false, "short");
    expect(shortRet.prompt_cache_retention).toBeUndefined();
    const customGateway = outboundBody({ ...openaiKey, baseUrl: "https://gateway.example/v1" }, { model: "gpt-5.4", input: "hello" }, false, "long");
    expect(customGateway.prompt_cache_retention).toBeUndefined();
  });
});
