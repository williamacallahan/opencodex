import { describe, expect, test } from "bun:test";
import { sanitizeReasoningInputContent } from "../../src/adapters/openai-responses/reasoning";
import { anthropicToResponsesBody, fitNativeReasoningReplayToBudget } from "../../src/claude/inbound";
import { jsonUtf8Bytes } from "../../src/lib/json-byte-size";
import { responsesJsonToAnthropicMessage, responsesSseToAnthropicSse } from "../../src/claude/outbound";
import {
  decodeReasoningEnvelope,
  encodeReasoningEnvelope,
  NATIVE_REASONING_REPLAY_MAX_SIGNATURE_CHARS,
  nativeReasoningReplayPlan,
  OCX_REASONING_PREFIX,
  quantizedNativeReasoningPruneChars,
} from "../../src/responses/reasoning-envelope";
import { responsesRequestSchema } from "../../src/responses/schema";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const MODEL = "ocx-claude-meta-muse--muse-spark-1.3-contributor";
const OTHER_MODEL = "ocx-claude-native--gpt-6.1-sol";
const BLOB = "Q-PaDg-provider-minted-reasoning-blob==";
const TAG = "a".repeat(64);

function sse(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

function streamFrom(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < text.length; i += 7) controller.enqueue(encoder.encode(text.slice(i, i + 7)));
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

async function streamedThinking(frames: string[]): Promise<{ thinking: string; signature: string }[]> {
  const events = await collectEvents(responsesSseToAnthropicSse(streamFrom([
    ...frames,
    sse("response.completed", { response: { status: "completed", usage: {} } }),
  ].join("")), MODEL, { translatorBudget: createTestTranslatorBudget(), nativeReasoningTagFor: () => TAG }));
  const blocks: { thinking: string; signature: string }[] = [];
  for (const event of events) {
    if (event.name === "content_block_start" && event.data.content_block?.type === "thinking") blocks.push({ thinking: "", signature: "" });
    const delta = event.data.delta;
    if (event.name !== "content_block_delta" || !delta) continue;
    if (delta.type === "thinking_delta") blocks[blocks.length - 1]!.thinking += delta.thinking;
    if (delta.type === "signature_delta") blocks[blocks.length - 1]!.signature += delta.signature;
  }
  return blocks;
}

function replay(model: string, thinking: string, signature: string, thinkingConfig?: Record<string, unknown>) {
  return {
    model, max_tokens: 1024,
    ...(thinkingConfig ? { thinking: thinkingConfig } : {}),
    messages: [
      { role: "user", content: "Start the task." },
      { role: "assistant", content: [{ type: "thinking", thinking, signature }, { type: "text", text: "Reading first." }] },
      { role: "user", content: "Continue." },
    ],
  };
}

describe("Claude route carries a provider's own encrypted reasoning", () => {
  test("a streamed blob with no summary still yields a signed thinking block that carries it", async () => {
    const blocks = await streamedThinking([
      sse("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_native", summary: [], encrypted_content: BLOB } }),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.thinking).toBe("");
    expect(decodeReasoningEnvelope(blocks[0]!.signature)?.nat).toEqual({ enc: BLOB, model: MODEL, id: "rs_native", tag: TAG });
  });

  test("streamed summary text and the blob share one thinking block", async () => {
    const blocks = await streamedThinking([
      sse("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_native" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_native", output_index: 0, summary_index: 0, delta: "Plan: read, then edit." }),
      sse("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_native", encrypted_content: BLOB } }),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.thinking).toBe("Plan: read, then edit.");
    const envelope = decodeReasoningEnvelope(blocks[0]!.signature);
    expect(envelope?.txt).toBe("Plan: read, then edit.");
    expect(envelope?.nat).toEqual({ enc: BLOB, model: MODEL, id: "rs_native", tag: TAG });
  });

  test("reasoning without a native blob keeps the summary-only signature", async () => {
    const blocks = await streamedThinking([
      sse("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_plain" } }),
      sse("response.reasoning_summary_text.delta", { item_id: "rs_plain", output_index: 0, summary_index: 0, delta: "hmm" }),
      sse("response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_plain" } }),
    ]);
    expect(decodeReasoningEnvelope(blocks[0]!.signature)).toEqual({ txt: "hmm" });
  });

  test("the JSON path signs the blob into its thinking block, with or without summary text", () => {
    const message = responsesJsonToAnthropicMessage({
      status: "completed",
      output: [
        { type: "reasoning", id: "rs_a", summary: [], encrypted_content: BLOB },
        { type: "reasoning", id: "rs_b", summary: [{ type: "summary_text", text: "Next: edit." }], encrypted_content: `${BLOB}b` },
        { type: "message", content: [{ type: "output_text", text: "Done." }] },
      ],
    }, MODEL, createTestTranslatorBudget(), () => TAG);
    const thinking = (message.content as Record<string, any>[]).filter(block => block.type === "thinking");
    expect(thinking.map(block => block.thinking)).toEqual(["", "Next: edit."]);
    expect(thinking.map(block => decodeReasoningEnvelope(block.signature)?.nat)).toEqual([
      { enc: BLOB, model: MODEL, id: "rs_a", tag: TAG },
      { enc: `${BLOB}b`, model: MODEL, id: "rs_b", tag: TAG },
    ]);
  });

  test("replay to the same model restores the blob and item id, and the sanitizer forwards it", () => {
    const signature = encodeReasoningEnvelope({ txt: "Plan.", nat: { enc: BLOB, model: MODEL, id: "rs_native", tag: TAG } });
    const body = anthropicToResponsesBody(replay(MODEL, "Plan.", signature, { type: "adaptive" }));
    expect(() => responsesRequestSchema.parse(body)).not.toThrow();
    const reasoning = (body.input as Record<string, unknown>[]).filter(item => item.type === "reasoning");
    expect(reasoning).toEqual([{
      type: "reasoning", id: "rs_native",
      summary: [{ type: "summary_text", text: "Plan." }],
      encrypted_content: BLOB,
    }]);
    const sanitized = sanitizeReasoningInputContent(body) as { input: Record<string, unknown>[] };
    expect(sanitized.input.find(item => item.type === "reasoning")?.encrypted_content).toBe(BLOB);
  });

  test("replay to a different model drops the blob and keeps the visible text", () => {
    const signature = encodeReasoningEnvelope({ txt: "Plan.", nat: { enc: BLOB, model: MODEL, id: "rs_native", tag: TAG } });
    const body = anthropicToResponsesBody(replay(OTHER_MODEL, "Plan.", signature));
    const reasoning = (body.input as Record<string, unknown>[]).filter(item => item.type === "reasoning");
    expect(reasoning).toHaveLength(1);
    expect(reasoning[0]).not.toHaveProperty("encrypted_content");
    expect(reasoning[0]!.summary).toEqual([{ type: "summary_text", text: "Plan." }]);
    expect(JSON.stringify(body)).not.toContain(BLOB);
  });

  test("a long session holds its replay cutoff between prune steps and moves it once per step", () => {
    const session = (turns: number) => {
      const messages: Record<string, unknown>[] = [{ role: "user", content: "Start." }];
      for (let turn = 0; turn < turns; turn++) {
        const enc = `${String(turn).padStart(4, "0")}${"x".repeat(100_000)}`;
        const signature = encodeReasoningEnvelope({ txt: `Plan ${turn}.`, nat: { enc, model: MODEL, id: `rs_${turn}`, tag: TAG } });
        messages.push({ role: "assistant", content: [{ type: "thinking", thinking: `Plan ${turn}.`, signature }, { type: "text", text: `Step ${turn}.` }] });
        messages.push({ role: "user", content: "Continue." });
      }
      const body = anthropicToResponsesBody({ model: MODEL, max_tokens: 1024, thinking: { type: "adaptive" }, messages });
      return (body.input as Record<string, unknown>[]).filter(item => item.type === "reasoning");
    };
    const ids = (turns: number) => session(turns).map(item => item.id);
    // The kept set is the newest completed turns. Between prune steps the oldest kept item holds, so
    // turn N's replayed reasoning is a byte-prefix of turn N+1's; the cutoff moves only when the
    // running total crosses a 1.25 MiB step, one break per step and nothing in between.
    let previous = ids(1);
    let crossing = -1;
    for (let turns = 2; turns <= 40 && crossing < 0; turns++) {
      const current = ids(turns);
      if (previous.every((id, i) => current[i] === id)) previous = current;
      else crossing = turns - 1;
    }
    expect(crossing).toBeGreaterThan(0);
    const beforeCross = ids(crossing);
    const atCross = ids(crossing + 1);
    expect(atCross.slice(0, beforeCross.length)).not.toEqual(beforeCross);
    const afterCross = ids(crossing + 2);
    expect(afterCross.slice(0, atCross.length)).toEqual(atCross);
    const reasoning = session(40);
    const replayedChars = reasoning.reduce((sum, item) => sum + (item.encrypted_content as string).length, 0);
    expect(reasoning.length).toBeGreaterThan(0);
    expect(reasoning.length).toBeLessThan(40);
    expect(replayedChars).toBeLessThanOrEqual(NATIVE_REASONING_REPLAY_MAX_SIGNATURE_CHARS);
    // Expired blobs leave no summary-only replacement; the survivors are the newest turns.
    expect(reasoning.every(item => typeof item.encrypted_content === "string")).toBe(true);
    expect(reasoning.map(item => item.id)).toEqual(Array.from({ length: reasoning.length }, (_, i) => `rs_${40 - reasoning.length + i}`));
  });

  test("an empty thinking block for a different model leaves no reasoning item", () => {
    const signature = encodeReasoningEnvelope({ txt: "", nat: { enc: BLOB, model: MODEL, tag: TAG } });
    const body = anthropicToResponsesBody(replay(OTHER_MODEL, "", signature));
    expect((body.input as Record<string, unknown>[]).some(item => item.type === "reasoning")).toBe(false);
  });

  test("a full turn round-trips the blob back to the provider", () => {
    const message = responsesJsonToAnthropicMessage({
      status: "completed",
      output: [
        { type: "reasoning", id: "rs_turn", summary: [], encrypted_content: BLOB },
        { type: "message", content: [{ type: "output_text", text: "OK" }] },
      ],
    }, MODEL, createTestTranslatorBudget(), () => TAG);
    const body = anthropicToResponsesBody({
      model: MODEL, max_tokens: 1024, thinking: { type: "adaptive" },
      messages: [
        { role: "user", content: "Remember a number privately." },
        { role: "assistant", content: message.content },
        { role: "user", content: "Which number?" },
      ],
    });
    const reasoning = (body.input as Record<string, unknown>[]).find(item => item.type === "reasoning");
    expect(reasoning).toMatchObject({ id: "rs_turn", encrypted_content: BLOB });
  });

  test("requests that reason ask for encrypted reasoning; disabled thinking does not", () => {
    const enabled = anthropicToResponsesBody({ model: MODEL, max_tokens: 64, thinking: { type: "adaptive" }, messages: [{ role: "user", content: "hi" }] });
    expect(enabled.include).toEqual(["reasoning.encrypted_content"]);
    const effort = anthropicToResponsesBody({ model: MODEL, max_tokens: 64, output_config: { effort: "high" }, messages: [{ role: "user", content: "hi" }] });
    expect(effort.include).toEqual(["reasoning.encrypted_content"]);
    const disabled = anthropicToResponsesBody({ model: MODEL, max_tokens: 64, thinking: { type: "disabled" }, messages: [{ role: "user", content: "hi" }] });
    expect(disabled).not.toHaveProperty("include");
  });

  test("a malformed native field is ignored rather than trusted", () => {
    const malformed = OCX_REASONING_PREFIX + Buffer.from(JSON.stringify({ txt: "t", nat: { enc: 7, model: MODEL } })).toString("base64");
    expect(decodeReasoningEnvelope(malformed)).toEqual({ txt: "t" });
    const noModel = OCX_REASONING_PREFIX + Buffer.from(JSON.stringify({ nat: { enc: BLOB } })).toString("base64");
    expect(decodeReasoningEnvelope(noModel)).toBeNull();
  });

  test("single-user-turn subagents prune native reasoning in quantized 1.25 MiB steps instead of one block per turn", () => {
    const budget = createTestTranslatorBudget({ maxTurnBytes: 256 * 1024 * 1024 });
    const signatureFor = (i: number) => encodeReasoningEnvelope(
      { txt: `step ${i}`, nat: { enc: `${i}`.padEnd(320_000, "z"), model: MODEL, id: `rs_${i}`, tag: TAG } },
      budget,
    );
    const messages: Record<string, unknown>[] = [{ role: "user", content: "Run single-turn tool loop." }];
    const blocks: { type: "thinking"; thinking: string; signature: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const signature = signatureFor(i);
      const block = { type: "thinking" as const, thinking: `step ${i}`, signature };
      blocks.push(block);
      messages.push({ role: "assistant", content: [block] });
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `call_${i}`, content: "ok" }] });
    }
    const totalChars = blocks.reduce((sum, block) => sum + block.signature.length, 0);
    expect(totalChars).toBeGreaterThan(NATIVE_REASONING_REPLAY_MAX_SIGNATURE_CHARS);
    const plan = nativeReasoningReplayPlan(messages, MODEL, budget);
    const dropped = blocks.filter(block => plan.get(block) === "omit");
    const droppedChars = dropped.reduce((sum, block) => sum + block.signature.length, 0);
    const kept = blocks.filter(block => plan.get(block) === "replay");
    expect(droppedChars).toBeGreaterThanOrEqual(quantizedNativeReasoningPruneChars(totalChars - NATIVE_REASONING_REPLAY_MAX_SIGNATURE_CHARS));
    expect(kept.length).toBeGreaterThanOrEqual(1);
    expect(blocks.slice(dropped.length).every(block => plan.get(block) === "replay")).toBe(true);
  });

  test("an identical request translates to a byte-identical body, so its prefix stays cacheable", () => {
    const body = replay(MODEL, "Plan.", "plain-anthropic-signature");
    expect(JSON.stringify(anthropicToResponsesBody(body))).toBe(JSON.stringify(anthropicToResponsesBody(body)));
  });

  test("an append-only turn keeps earlier replayed reasoning ids, so the provider prefix cache holds", () => {
    const turn = (i: number) => [
      { role: "user", content: `question ${i}` },
      { role: "assistant", content: [
        { type: "thinking", thinking: `reasoning ${i}`, signature: `plain-signature-${i}` },
        { type: "text", text: `answer ${i}` },
      ] },
    ];
    const reasoningIds = (turns: number) => {
      const body = anthropicToResponsesBody({
        model: MODEL, max_tokens: 1024, thinking: { type: "adaptive" },
        messages: [...turn(0), ...turn(1), ...(turns > 2 ? turn(2) : []), { role: "user", content: "continue" }],
      });
      return (body.input as Record<string, unknown>[]).filter(item => item.type === "reasoning").map(item => item.id);
    };
    const two = reasoningIds(2);
    const three = reasoningIds(3);
    expect(two.length).toBeGreaterThan(0);
    expect(three.slice(0, two.length)).toEqual(two);
  });

  describe("fitting the replay to the turn budget from the caller's measured body size", () => {
    const BLOB_CHARS = 4_000;
    const replayBlobs = [0, 1, 2].map(i => `${i}`.padEnd(BLOB_CHARS, "q"));
    const replayMap = (): ReadonlyMap<string, string> => new Map(replayBlobs.map(blob => [blob, TAG]));
    const buildBody = (): Record<string, unknown> => ({
      model: MODEL,
      stream: true,
      reasoning: { effort: "high", summary: "auto" },
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "first question" }] },
        ...replayBlobs.flatMap((blob, i) => [
          { type: "reasoning", id: `rs_${i}`, summary: [], encrypted_content: blob },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${i}` }] },
        ]),
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
      ],
    });
    /** A budget already holding the request copy and the replay blobs, with `slackBytes` to spare beyond one more copy. */
    function budgetFor(bodyBytes: number, slackBytes: number) {
      const charge = (target: ReturnType<typeof createTestTranslatorBudget>) => {
        target.chargeRetained(bodyBytes, { kind: "request_copies" });
        target.chargeRetained(2 * BLOB_CHARS * replayBlobs.length, { kind: "reasoning" });
      };
      const huge = 1 << 30;
      const probe = createTestTranslatorBudget({ maxTurnBytes: huge });
      charge(probe);
      const budget = createTestTranslatorBudget({ maxTurnBytes: huge - probe.snapshot().admissionHeadroomBytes + bodyBytes + slackBytes });
      charge(budget);
      return budget;
    }

    test("a body that exactly fills the headroom keeps every replayed item and releases nothing", () => {
      const body = buildBody();
      const bodyBytes = jsonUtf8Bytes(body);
      const budget = budgetFor(bodyBytes, 0);
      const before = budget.snapshot();
      expect(before.admissionHeadroomBytes).toBe(bodyBytes);
      const replay = replayMap();
      expect(fitNativeReasoningReplayToBudget(body, replay, budget, 1, bodyBytes)).toBe(replay);
      expect(body).toEqual(buildBody());
      expect(budget.snapshot()).toEqual(before);
    });

    test("one byte short prunes the oldest replayed items, releases their charges, and leaves the measured remainder", () => {
      const body = buildBody();
      const bodyBytes = jsonUtf8Bytes(body);
      const budget = budgetFor(bodyBytes, -1);
      const before = budget.snapshot();
      const replay = replayMap();
      const fitted = fitNativeReasoningReplayToBudget(body, replay, budget, 1, bodyBytes);
      const kept = [...fitted.keys()];
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(replayBlobs.length);
      // Oldest first: what remains is the newest suffix, in order.
      expect(kept).toEqual(replayBlobs.slice(replayBlobs.length - kept.length));
      const input = body.input as Record<string, unknown>[];
      expect(input.filter(item => item.type === "reasoning").map(item => item.encrypted_content)).toEqual(kept);
      const removed = replayBlobs.length - kept.length;
      const removedItemBytes = (buildBody().input as Record<string, unknown>[])
        .filter(item => item.type === "reasoning" && !kept.includes(item.encrypted_content as string))
        .reduce((sum, item) => sum + jsonUtf8Bytes(item) + 1, 0);
      expect(budget.snapshot().currentBytes).toBe(before.currentBytes - removedItemBytes - 2 * BLOB_CHARS * removed);
      expect(jsonUtf8Bytes(body)).toBe(bodyBytes - removedItemBytes);
    });

    test("a route edit before fitting is measured fresh: the edited body fits exactly while its pre-edit size would prune", () => {
      const edited = buildBody();
      const preEditBytes = jsonUtf8Bytes(edited);
      delete edited.reasoning;
      const editedBytes = jsonUtf8Bytes(edited);
      expect(editedBytes).toBeLessThan(preEditBytes);

      const fitsExactly = budgetFor(editedBytes, 0);
      const before = fitsExactly.snapshot();
      const replay = replayMap();
      expect(fitNativeReasoningReplayToBudget(edited, replay, fitsExactly, 1, editedBytes)).toBe(replay);
      expect(fitsExactly.snapshot()).toEqual(before);

      expect(fitNativeReasoningReplayToBudget(structuredClone(edited), replayMap(), budgetFor(editedBytes, 0), 1, preEditBytes).size)
        .toBeLessThan(replayBlobs.length);

      const oneShort = budgetFor(editedBytes, -1);
      const pruned = fitNativeReasoningReplayToBudget(edited, replayMap(), oneShort, 1, editedBytes);
      expect(pruned.size).toBeLessThan(replayBlobs.length);
      expect(jsonUtf8Bytes(edited)).toBeLessThan(editedBytes);
    });
  });
});
