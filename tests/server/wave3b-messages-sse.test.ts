import { describe, expect, test } from "bun:test";
import {
  buildStrictMessagesShape,
  buildStrictMessagesToolScopeBody,
  buildStrictMetadataBody,
  estimateStrictScanInputTokens,
  scanStrictMessagesJsonBytes,
} from "../../src/server/claude-messages-byte-scan";
import { claudeRequestShape } from "../../src/server/claude-request-shape";
import { DuplicateJsonKeyError } from "../../src/server/json-body-parse";
import { createStrictSseFrameBridge, NativeMessagesIntegrity, publicStrictMessagesResponse } from "../../src/server/messages-native-integrity";
import { registerUpstreamRewriter } from "../../src/plugins/upstream-hooks";
import { handleStrictNativeMessages } from "../../src/server/messages-native";
import { requestPreparationMetrics } from "../../src/server/request-decompress";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { estimateClaudeRequestTokens, tapAnthropicSseForLog } from "../../src/server/messages-shared";
import { BoundedSseFrameBuffer, SseFrameCountLimitError, SseFrameTooLargeError } from "../../src/server/sse-frame-buffer";
import type { CredentialMask } from "../../src/lib/outbound-credential-registry";
import type { RequestLogContext } from "../../src/server/request-log";

const enc = new TextEncoder();
const dec = new TextDecoder();

// 1x1 PNG encoded as base64.
const PNG_1X1_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function makeMask(secret: string): CredentialMask {
  const mask = ((value: string) => value.split(secret).join("[REDACTED]")) as CredentialMask;
  mask.redirectBody = body => body;
  return mask;
}

describe("Wave 3B zero-AST Messages scanner", () => {
  test("rejects malformed JSON and duplicate top-level keys including escapes", () => {
    const invalid = [
      "",
      "   ",
      '{"a":1,}',
      '{"a":01}',
      '{"a":1. }',
      '{"a":1e}',
      '{"a":"unterminated}',
      '{"a":"raw\ncontrol"}',
      '{"a":"\\x20"}',
      '{"a":"\\u123g"}',
      '{"a":tru}',
      '{"a":1} trailing',
    ];
    for (const sample of invalid) {
      expect(() => scanStrictMessagesJsonBytes(enc.encode(sample))).toThrow(SyntaxError);
    }

    expect(() =>
      scanStrictMessagesJsonBytes(enc.encode('{"model":"claude-x","model":"claude-y"}'), {
        rejectDuplicateTopLevelKeys: true,
      }),
    ).toThrow(DuplicateJsonKeyError);

    expect(() =>
      scanStrictMessagesJsonBytes(enc.encode('{"model":"claude-x","m\\u006fdel":"claude-y"}'), {
        rejectDuplicateTopLevelKeys: true,
      }),
    ).toThrow(DuplicateJsonKeyError);
  });

  test("preserves root non-object validation and last-writer-wins when duplicate rejection is off", () => {
    const nonObj = scanStrictMessagesJsonBytes(enc.encode('[1, "two", true, null]'));
    expect(nonObj.isObject).toBe(false);
    expect(nonObj.messagesCount).toBe(0);

    const dup = scanStrictMessagesJsonBytes(enc.encode('{"model":"claude-a","model":"claude-b","stream":true,"max_tokens":128}'));
    expect(dup.isObject).toBe(true);
    expect(dup.model).toBe("claude-b");
    expect(dup.stream).toBe(true);
    expect(dup.maxTokens).toBe(128);
    expect(buildStrictMetadataBody(dup)).toEqual({ model: "claude-b", stream: true, max_tokens: 128 });
  });

  test("buildStrictMessagesShape matches claudeRequestShape bit-for-bit", () => {
    const headers = new Headers({
      "x-claude-code-agent-id": "agent-alpha",
      "x-claude-code-parent-agent-id": "agent-parent",
    });
    const cases: Array<Record<string, unknown>> = [
      { model: "claude-sonnet-4-6", system: "Be concise.", messages: [] },
      {
        model: "claude-sonnet-4-6",
        system: Array.from({ length: 15 }, (_, i) => ({
          type: "text",
          text: `block-${i}`,
          ...(i === 14 ? { cache_control: { type: "ephemeral" } } : {}),
        })),
        tools: [{ name: "read", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
        messages: Array.from({ length: 8 }, (_, i) => ({
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `turn ${i} 한국어 你好` }],
        })),
      },
      {
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "single" }],
      },
    ];
    for (const body of cases) {
      const bytes = enc.encode(JSON.stringify(body));
      const scan = scanStrictMessagesJsonBytes(bytes);
      expect(buildStrictMessagesShape(headers, bytes, scan)).toEqual(claudeRequestShape(headers, body));
    }
  });

  test("estimateStrictScanInputTokens matches estimateClaudeRequestTokens across CJK, escapes, and attachments", () => {
    const cases: Array<Record<string, unknown>> = [
      {
        model: "claude-sonnet-4-6",
        system: "System prompt with 한국어 and 日本語 and \"quotes\" \n / slash \\u4e2d",
        messages: [{ role: "user", content: "Hello world 中文 こんにちは 🚀" }],
      },
      {
        model: "claude-sonnet-4-6",
        system: [{ type: "text", text: "alpha" }, { type: "text", text: "beta" }],
        tools: [
          {
            name: "image_tool",
            input_schema: {
              type: "object",
              example: { type: "image", source: { type: "base64", data: PNG_1X1_BASE64.repeat(20) } },
            },
          },
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Look at this image:" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1_BASE64 } },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_1",
                content: [
                  { type: "document", source: { type: "base64", media_type: "application/pdf", data: "QUJDRA==".repeat(300) } },
                ],
              },
              {
                type: "tool_use",
                id: "tu_2",
                name: "emit",
                input: {
                  type: "image",
                  source: { type: "base64", data: PNG_1X1_BASE64.repeat(40) },
                },
              },
            ],
          },
        ],
      },
      {
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "\u4e2d\u6587 \/ escaped \u0007" }],
      },
      {
        model: "claude-sonnet-4-6",
        system: "Escaped unicode \\n",
        messages: [{ role: "user", content: [{ type: "text", text: "plain" }] }],
      },
    ];
    for (const body of cases) {
      const bytes = enc.encode(JSON.stringify(body));
      const scan = scanStrictMessagesJsonBytes(bytes);
      expect(estimateStrictScanInputTokens(scan, "claude-sonnet-4-6")).toBe(
        estimateClaudeRequestTokens(body, "claude-sonnet-4-6"),
      );
    }
  });

  test("buildStrictMessagesToolScopeBody extracts system-role messages regardless of key order", () => {
    const body = {
      model: "claude-sonnet-4-6",
      tools: [{ name: "t1", type: "custom" }],
      messages: [
        { role: "user", content: "hi" },
        { content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: "adv", type: "advisor_20250101", model: "claude-opus-4-6" } } }], role: "system" },
        { role: "assistant", content: "ok" },
      ],
    };
    const bytes = enc.encode(JSON.stringify(body));
    const scan = scanStrictMessagesJsonBytes(bytes);
    expect(buildStrictMessagesToolScopeBody(bytes, scan)).toEqual({
      tools: body.tools,
      messages: [body.messages[1]],
    });
  });

  test("handles nested tool_result attachments and ill-formed UTF-8 maximal subpart parity", () => {
    const nested = {
      model: "claude-sonnet-4-6",
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_outer",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "tu_inner",
                  content: [
                    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1_BASE64.repeat(30) } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const nestedBytes = enc.encode(JSON.stringify(nested));
    const nestedScan = scanStrictMessagesJsonBytes(nestedBytes);
    expect(estimateStrictScanInputTokens(nestedScan, "claude-sonnet-4-6")).toBe(
      estimateClaudeRequestTokens(nested, "claude-sonnet-4-6"),
    );

    const prefix = enc.encode('{"model":"claude-sonnet-4-6","system":"');
    const badUtf8 = new Uint8Array([0xe0, 0x80, 0x80, 0xed, 0xa0, 0x80, 0xf0, 0x80, 0x80, 0x80]);
    const suffix = enc.encode('","messages":[]}');
    const raw = new Uint8Array(prefix.length + badUtf8.length + suffix.length);
    raw.set(prefix, 0);
    raw.set(badUtf8, prefix.length);
    raw.set(suffix, prefix.length + badUtf8.length);
    const parsed = JSON.parse(dec.decode(raw)) as Record<string, unknown>;
    const scan = scanStrictMessagesJsonBytes(raw);
    expect(estimateStrictScanInputTokens(scan, "claude-sonnet-4-6")).toBe(
      estimateClaudeRequestTokens(parsed, "claude-sonnet-4-6"),
    );
  });
});

describe("Wave 3B BoundedSseFrameBuffer fast paths", () => {
  test("zero-copy single-chunk fast path returns subarray and preserves delimiter and split CRLF", () => {
    const framer = new BoundedSseFrameBuffer(4096);
    const chunk = enc.encode('data: {"a":1}\r\n\r\ndata: {"b":2}\n\n');
    const frames = framer.feed(chunk);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.block.buffer).toBe(chunk.buffer);
    expect(dec.decode(frames[0]!.block)).toBe('data: {"a":1}');
    expect(dec.decode(frames[0]!.delimiter)).toBe("\r\n\r\n");
    expect(dec.decode(frames[1]!.block)).toBe('data: {"b":2}');
    expect(dec.decode(frames[1]!.delimiter)).toBe("\n\n");
  });

  test("reuses capped scratch slab across multi-chunk frames and enforces frame limits", () => {
    const framer = new BoundedSseFrameBuffer(64 * 1024);
    expect(framer.feed(enc.encode("data: hel"))).toEqual([]);
    const f1 = framer.feed(enc.encode("lo\n\n"));
    expect(dec.decode(f1[0]!.block)).toBe("data: hello");

    // Second multi-chunk frame reuses the slab without losing accuracy.
    expect(framer.feed(enc.encode("data: wor"))).toEqual([]);
    const f2 = framer.feed(enc.encode("ld\n\n"));
    expect(dec.decode(f2[0]!.block)).toBe("data: world");

    // Oversized single frame fails closed.
    const small = new BoundedSseFrameBuffer(8);
    expect(() => small.feed(enc.encode("123456789\n\n"))).toThrow(SseFrameTooLargeError);

    // Frame count amplification limit still fires.
    const counter = new BoundedSseFrameBuffer(2048);
    expect(() => counter.feed(enc.encode("\n\n".repeat(3)))).toThrow(SseFrameCountLimitError);
  });
});

describe("Wave 3B fused single-gunzip strict SSE", () => {
  const sseText = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":5,"cache_read_input_tokens":2}}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" there"}}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
    "",
  ].join("\n\n");

  test("gzip strict SSE preserves wire bytes verbatim and records usage, prefill, and first output", async () => {
    const gzipped = Bun.gzipSync(enc.encode(sseText));
    const bridge = createStrictSseFrameBridge();
    const raw = new Response(gzipped, {
      status: 200,
      headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
    });
    const screened = await publicStrictMessagesResponse(
      raw,
      makeMask("sk-secret-value"),
      new AbortController().signal,
      { sseFrameSink: bridge.sink },
    );
    const logCtx: RequestLogContext = {
      model: "claude-sonnet-4-6",
      provider: "anth",
      generationStartedAt: Date.now(),
    };
    let firstOutputCalls = 0;
    let prefillSeen = false;
    let finalStatus = 0;
    const tapped = tapAnthropicSseForLog(
      screened.body!,
      logCtx,
      status => { finalStatus = status; },
      {
        stallMs: 0,
        maxBytes: 1024 * 1024,
        onFirstOutput: () => { firstOutputCalls += 1; },
        onPrefill: () => { prefillSeen = true; },
        verbatim: {
          status: 200,
          inspectSse: true,
          contentEncoding: "gzip",
          preDecodedFrames: bridge.consumer,
        },
      },
    );
    const wire = new Uint8Array(await new Response(tapped).arrayBuffer());
    expect(wire).toEqual(gzipped);
    expect(finalStatus).toBe(200);
    expect(firstOutputCalls).toBe(1);
    expect(prefillSeen).toBe(true);
    expect(logCtx.usage).toMatchObject({ inputTokens: 7, outputTokens: 9, cacheReadInputTokens: 2 });
  });

  test("credential-bearing frame in gzip strict SSE withholds stream and fires zero callbacks", async () => {
    const secret = "fixture-credential-marker-123";
    const poisoned = Bun.gzipSync(
      enc.encode(`event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"${secret}"}}\n\n`),
    );
    const bridge = createStrictSseFrameBridge();
    const raw = new Response(poisoned, {
      status: 200,
      headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
    });
    const screened = await publicStrictMessagesResponse(
      raw,
      makeMask(secret),
      new AbortController().signal,
      { sseFrameSink: bridge.sink },
    );
    const logCtx: RequestLogContext = {
      model: "claude-sonnet-4-6",
      provider: "anth",
      generationStartedAt: Date.now(),
    };
    let firstOutputCalls = 0;
    let prefillSeen = false;
    const tapped = tapAnthropicSseForLog(
      screened.body!,
      logCtx,
      () => {},
      {
        stallMs: 0,
        maxBytes: 1024 * 1024,
        onFirstOutput: () => { firstOutputCalls += 1; },
        onPrefill: () => { prefillSeen = true; },
        verbatim: {
          status: 200,
          inspectSse: true,
          contentEncoding: "gzip",
          preDecodedFrames: bridge.consumer,
        },
      },
    );
    await expect(new Response(tapped).arrayBuffer()).rejects.toThrow();
    expect(firstOutputCalls).toBe(0);
    expect(prefillSeen).toBe(false);
  });

  test("handleStrictNativeMessages releases parseInputs lease on non-object or missing-model JSON", async () => {
    const before = requestPreparationMetrics().parse_reserved_bytes;
    const req = new Request("http://localhost/strict/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      body: Bun.gzipSync(enc.encode("[]")),
    });
    const res = await handleStrictNativeMessages({
      req,
      config: {
        defaultProvider: "anth",
        providers: { anth: { adapter: "anthropic", authMode: "key", apiKey: "fixture", baseUrl: "http://127.0.0.1:1" } },
        claudeCode: { strictPassthrough: true },
      },
      logCtx: { model: "unknown", provider: "unknown" },
      translatorBudget: createTranslatorBudget(),
    });
    expect(res.status).toBe(400);
    expect(requestPreparationMetrics().parse_reserved_bytes).toBe(before);
  });

  test("NativeMessagesIntegrity fails closed if an upstream rewriter registers after zero-copy build()", () => {
    const raw = enc.encode('{"model":"claude-sonnet-4-6","stream":false,"messages":[]}');
    const req = new Request("http://localhost/strict/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    });
    const integrity = new NativeMessagesIntegrity(req, raw, { model: "claude-sonnet-4-6", stream: false }, {});
    const provider = { adapter: "anthropic" as const, authMode: "key" as const, apiKey: "fixture-key", baseUrl: "https://api.anthropic.com" };
    const built = integrity.build(provider, "claude-sonnet-4-6", { model: "claude-sonnet-4-6", stream: false });
    const init = integrity.sendInit(provider, "claude-sonnet-4-6", { model: "claude-sonnet-4-6", stream: false }, () => {}) as Record<symbol, unknown>;
    const assertIntegrity = init[Object.getOwnPropertySymbols(init).find(s => s.description === "physical-send-integrity")!] as (url: string, requestInit: RequestInit) => void;
    const unregister = registerUpstreamRewriter(() => {});
    try {
      expect(() => assertIntegrity(built.url, { method: "POST", headers: built.headers, body: built.body, redirect: "manual", decompress: false } as RequestInit)).toThrow();
    } finally {
      unregister();
    }
  });
});
