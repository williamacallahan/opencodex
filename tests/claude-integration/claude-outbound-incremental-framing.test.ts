import { describe, expect, test } from "bun:test";
import { collectAnthropicMessage, responsesSseToAnthropicSse } from "../../src/claude/outbound";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

// Split from claude-outbound.test.ts, which sits at the file-size ratchet's ceiling.

function sse(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function collectEvents(stream: ReadableStream<Uint8Array>): Promise<{ name: string; data: Record<string, any> }[]> {
  const text = await new Response(stream).text();
  const events: { name: string; data: Record<string, any> }[] = [];
  for (const frame of text.split("\n\n")) {
    if (!frame.trim()) continue;
    let name = "";
    let data = "";
    for (const line of frame.split("\n")) {
      if (line.startsWith("event: ")) name = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    events.push({ name, data: JSON.parse(data) });
  }
  return events;
}

describe("claude outbound SSE: incremental framing and collected deltas", () => {
  test("one-byte upstream chunks preserve the translated event sequence", async () => {
    // This converter splices data fields even when the split is inside a JSON string.
    const wire = 'event: response.output_text.delta\ndata:{"delta":"Hello \ndata: 🌍"}\n\n'
      + sse("response.completed", { response: { status: "completed", usage: { input_tokens: 3, output_tokens: 2 } } });
    const bytes = new TextEncoder().encode(wire);
    const chunks = (singleBytes: boolean) => new ReadableStream<Uint8Array>({
      start(controller) {
        if (singleBytes) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        else controller.enqueue(bytes);
        controller.close();
      },
    });
    const whole = await collectEvents(responsesSseToAnthropicSse(chunks(false), "m", { pingIntervalMs: 0, translatorBudget: createTestTranslatorBudget() }));
    const split = await collectEvents(responsesSseToAnthropicSse(chunks(true), "m", { pingIntervalMs: 0, translatorBudget: createTestTranslatorBudget() }));
    whole[0]!.data.message.id = "generated";
    split[0]!.data.message.id = "generated";
    expect(whole).toContainEqual({ name: "content_block_delta", data: {
      type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello 🌍" },
    } });
    expect(whole.at(-1)?.name).toBe("message_stop");
    expect(split).toEqual(whole);
  });

  test("collects 20,000 text deltas with only field and closed-block retention", async () => {
    const budget = createTestTranslatorBudget();
    const initial = budget.snapshot().currentBytes;
    const delta = "abc🌍".repeat(20);
    const frame = sse("content_block_delta", { delta: { type: "text_delta", text: delta } });
    const wire = sse("content_block_start", { content_block: { type: "text", text: "" } })
      + frame.repeat(20_000) + sse("content_block_stop", {});
    const result = await collectAnthropicMessage(streamFromChunks([wire]), "m", budget);
    const block = { type: "text", text: delta.repeat(20_000) };
    expect(result.content).toEqual([block]);
    expect(budget.snapshot().currentBytes).toBe(Buffer.byteLength(block.text) + Buffer.byteLength(JSON.stringify(block)));
    budget.dispose();
    expect(budget.snapshot().currentBytes).toBe(initial);
  }, 60_000);

  test("tool collection admits the join at its exact byte limit, before discarding JSON whitespace", async () => {
    const chunks = Array<string>(16).fill(" ".repeat(128)).concat("{}");
    const bytes = Buffer.byteLength(chunks.join(""));
    const frames = [sse("content_block_start", { content_block: { type: "tool_use" } }),
      ...chunks.map(partial_json => sse("content_block_delta", { delta: { type: "input_json_delta", partial_json } }))];
    for (const cap of [2 * bytes - 1, 2 * bytes]) {
      const budget = createTestTranslatorBudget({ maxTurnBytes: cap });
      try {
        const message = collectAnthropicMessage(streamFromChunks(frames), "m", budget);
        if (cap < 2 * bytes) {
          await expect(message).rejects.toMatchObject({ code: "translation_buffer_limit", kind: "retained_collectors" });
        } else {
          const block = { type: "tool_use", input: {} };
          expect((await message).content).toEqual([block]);
          expect(budget.snapshot().highWaterBytes).toBe(2 * bytes);
          expect(budget.snapshot().currentBytes).toBe(bytes + Buffer.byteLength(JSON.stringify(block)));
        }
      } finally { budget.dispose(); }
    }
  });

  test("a split surrogate in seeded thinking retains only the joined delta bytes and the serialized block", async () => {
    const seed = "a\ud83c", thinking = "a🌍!";
    const block = { type: "thinking", thinking, signature: "sig" };
    const frames = [sse("content_block_start", { content_block: { ...block, thinking: seed } }),
      ...["", "\udf0d", "!"].map(thinking => sse("content_block_delta", { delta: { type: "thinking_delta", thinking } })),
      sse("content_block_stop", {})];
    const budget = createTestTranslatorBudget();
    try {
      const message = await collectAnthropicMessage(streamFromChunks(frames), "m", budget);
      expect(message.content).toEqual([block]);
      expect(budget.snapshot().currentBytes).toBe(Buffer.byteLength(thinking) - Buffer.byteLength(seed) + Buffer.byteLength(JSON.stringify(block)));
    } finally { budget.dispose(); }
  });

  test("a collector that overflows mid-stream cancels its still-open source and gives back its charges", async () => {
    const chunks = Array<string>(16).fill(" ".repeat(128)).concat("{}");
    const bytes = Buffer.byteLength(chunks.join(""));
    const frames = [sse("content_block_start", { content_block: { type: "tool_use" } }),
      ...chunks.map(partial_json => sse("content_block_delta", { delta: { type: "input_json_delta", partial_json } })),
      sse("content_block_stop", {})];
    const encoder = new TextEncoder();
    let cancelledWith: unknown;
    let cancelled = false;
    // Never closed: only a cancel from the collector can end this producer.
    const source = new ReadableStream<Uint8Array>({
      start(controller) { for (const frame of frames) controller.enqueue(encoder.encode(frame)); },
      cancel(reason) { cancelled = true; cancelledWith = reason; },
    });
    const budget = createTestTranslatorBudget({ maxTurnBytes: 2 * bytes - 1 });
    try {
      const failure = await collectAnthropicMessage(source, "m", budget).then(() => undefined, (error: unknown) => error);
      expect(failure).toMatchObject({ code: "translation_buffer_limit", kind: "retained_collectors" });
      expect(cancelled).toBe(true);
      expect(cancelledWith).toBe(failure);
      expect(budget.snapshot().currentBytes).toBe(0);
    } finally { budget.dispose(); }
  });
});
