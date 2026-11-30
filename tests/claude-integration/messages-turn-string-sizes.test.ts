import { describe, expect, test } from "bun:test";
import { jsonUtf8Bytes } from "../../src/lib/json-byte-size";
import { countCjk, estimateTokens } from "../../src/lib/token-estimate";
import { TranslatorBudgetExceededError } from "../../src/lib/translator-budget";
import {
  MAX_REUSED_STRING_ENTRIES,
  MAX_REUSED_STRING_TOTAL_UNITS,
  MAX_REUSED_STRING_UNITS,
  MIN_REUSED_STRING_UNITS,
  TurnStringSizes,
} from "../../src/lib/turn-string-sizes";
import { messagesToResponsesTranslation } from "../../src/protocols/codecs/messages";
import { encodeReasoningEnvelope, OCX_REASONING_PREFIX } from "../../src/responses/reasoning-envelope";
import { serializedJsonByteLength } from "../../src/server/json-serialized-bytes";
import { estimateClaudeRequestTokens } from "../../src/server/messages-shared";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

type Rec = Record<string, unknown>;

const MODEL = "claude-sonnet-4-5";
const NO_THINKING = { text: false, signature: false, redacted: false };

/** What the exact counters compute for one string, taken from JSON.stringify itself. */
function exactMeasure(text: string): { bytes: number; chars: number; cjk: number } {
  const quoted = JSON.stringify(text);
  return { bytes: Buffer.byteLength(quoted, "utf8"), chars: quoted.length, cjk: countCjk(text) };
}

function stringValues(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const item of value) stringValues(item, found);
  else if (value !== null && typeof value === "object") for (const item of Object.values(value)) stringValues(item, found);
  return found;
}

const reusable = (text: string): boolean => text.length >= MIN_REUSED_STRING_UNITS && text.length <= MAX_REUSED_STRING_UNITS;

/**
 * Size one turn the way the Messages handler does (inbound walk, translation, translated-body
 * sizing, token estimate) with and without a table, and require identical numbers.
 * `translate: false` measures a plain wrapper of the messages instead of the real translation;
 * `capped: true` skips the per-string table check for a body larger than the table may hold.
 */
function expectReuseMatchesExact(body: Rec, options: { translate?: boolean; capped?: boolean } = {}): TurnStringSizes {
  const parsed = JSON.parse(JSON.stringify(body)) as Rec;
  const budget = createTestTranslatorBudget();
  const sizes = TurnStringSizes.open(budget);

  const inboundExact = serializedJsonByteLength(parsed);
  expect(inboundExact).toBe(Buffer.byteLength(JSON.stringify(parsed), "utf8"));
  expect(serializedJsonByteLength(parsed, sizes)).toBe(inboundExact);

  if (!options.capped) for (const text of stringValues(parsed).filter(reusable)) expect(sizes.lookup(text)).toEqual(exactMeasure(text));

  const translated: unknown = options.translate === false
    ? { model: MODEL, input: parsed.messages }
    : messagesToResponsesTranslation(parsed, undefined, budget).body;
  const translatedOracle = Buffer.byteLength(JSON.stringify(translated), "utf8");
  expect(jsonUtf8Bytes(translated)).toBe(translatedOracle);
  expect(jsonUtf8Bytes(translated, undefined, sizes)).toBe(translatedOracle);
  for (const text of stringValues(translated).filter(item => item.startsWith(OCX_REASONING_PREFIX) && reusable(item))) {
    expect(sizes.lookup(text)).toEqual(exactMeasure(text));
  }

  expect(estimateClaudeRequestTokens(parsed, MODEL, undefined, sizes)).toBe(estimateClaudeRequestTokens(parsed, MODEL));
  expect(estimateClaudeRequestTokens(parsed, MODEL, NO_THINKING, sizes)).toBe(estimateClaudeRequestTokens(parsed, MODEL, NO_THINKING));
  return sizes;
}

const ascii = "The quick brown fox jumps over the lazy dog. ".repeat(40);
const latin = "café über señor naïve — €5 ".repeat(60);
const cjk = "中文テスト한국어漢字 ".repeat(80);
const astral = "😀𠀀🙂".repeat(200);
const loneSurrogates = "a\ud800b\udc00c\ud83d".repeat(150);
const escaped = '"quoted" \\ back\n\t\r\b\f \u0001\u001f \u007f '.repeat(40);
const signature = "EqQBCkYIAxgCKkB".repeat(60);

const user = (content: unknown): Rec => ({ role: "user", content });
const assistant = (content: unknown): Rec => ({ role: "assistant", content });
const readTool = { name: "Read", description: "Read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } } } };
const turn = (messages: Rec[], extra: Rec = {}): Rec => ({ model: MODEL, max_tokens: 64, messages, ...extra });

const bodies: Array<[label: string, body: Rec, options?: { translate?: boolean }]> = [
  ["ASCII text", turn([user(ascii)], { system: ascii })],
  ["multi-byte UTF-8", turn([user([{ type: "text", text: latin }])])],
  ["CJK text", turn([user([{ type: "text", text: cjk }])])],
  ["surrogate pairs including astral Han", turn([user([{ type: "text", text: astral }])])],
  ["lone surrogates", turn([user([{ type: "text", text: loneSurrogates }])]), { translate: false }],
  ["escaped and control characters", turn([user([{ type: "text", text: escaped }])])],
  ["strings below, inside and beyond the reuse window", turn([user([
    { type: "text", text: "short" },
    { type: "text", text: "lorem ipsum ".repeat(5000) },
    { type: "text", text: `${"x".repeat(MAX_REUSED_STRING_UNITS + 1000)}中é` },
    { type: "text", text: "abcdé ".repeat(200_000) },
  ])])],
  ["the same value at several places", turn([
    user([{ type: "text", text: ascii }, { type: "text", text: ascii }]),
    assistant([{ type: "text", text: ascii }, { type: "tool_use", id: "toolu_1", name: "Read", input: { note: ascii } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: ascii }] }, { type: "text", text: ascii }]),
  ], { system: ascii, tools: [{ name: "Read", description: ascii, input_schema: { type: "object", properties: { p: { type: "string", description: ascii } } } }] })],
  ["empty strings and nested containers", turn([
    user([{ type: "text", text: "" }, { type: "text", text: ascii }]),
    assistant([{ type: "tool_use", id: "toolu_2", name: "Read", input: { a: [[], {}, [{ b: ["", ascii, null, true, 1.5e-7] }]], c: "" } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_2", content: "" }]),
  ], { tools: [readTool] })],
  ["tools, tool_use, tool_result, cache_control and thinking blocks", turn([
    user([{ type: "text", text: ascii, cache_control: { type: "ephemeral" } }]),
    assistant([
      { type: "thinking", thinking: astral, signature },
      { type: "redacted_thinking", data: "REDACTEDDATA".repeat(100) },
      { type: "text", text: escaped },
      { type: "tool_use", id: "toolu_3", name: "Read", input: { file_path: "/a/b.ts", note: latin } },
    ]),
    user([{ type: "tool_result", tool_use_id: "toolu_3", content: cjk }, { type: "text", text: ascii }]),
    assistant("done"),
    user([{ type: "text", text: latin, cache_control: { type: "ephemeral" } }]),
  ], {
    system: [{ type: "text", text: ascii, cache_control: { type: "ephemeral" } }, { type: "text", text: latin }],
    tools: [{ name: "Read", description: cjk, input_schema: { type: "object", properties: { file_path: { type: "string", description: ascii } } }, cache_control: { type: "ephemeral" } }],
  })],
];

describe("sizing a Messages turn with its string-size table equals the exact counters", () => {
  for (const [label, body, options] of bodies) {
    test(label, () => {
      expectReuseMatchesExact(body, options);
    });
  }
});

describe("the reuse caps", () => {
  test("more distinct large strings than the entry cap still size exactly, and the table keeps only the cap", () => {
    const texts = Array.from({ length: MAX_REUSED_STRING_ENTRIES + 100 }, (_, index) =>
      `${index}:`.padEnd(MIN_REUSED_STRING_UNITS + 8, "x"));
    const sizes = expectReuseMatchesExact(turn([user(texts.map(text => ({ type: "text", text })))]), { translate: false, capped: true });
    expect(texts.filter(text => sizes.lookup(text) !== undefined)).toHaveLength(MAX_REUSED_STRING_ENTRIES);
  });

  test("strings past the total unit cap still size exactly, and the table keeps only what fits", () => {
    const perString = MAX_REUSED_STRING_UNITS;
    const fitting = MAX_REUSED_STRING_TOTAL_UNITS / perString;
    const texts = Array.from({ length: fitting + 2 }, (_, index) => `${index}:`.padEnd(perString, "y"));
    const sizes = expectReuseMatchesExact(turn([user(texts.map(text => ({ type: "text", text })))]), { translate: false, capped: true });
    expect(texts.filter(text => sizes.lookup(text) !== undefined)).toHaveLength(fitting);
  });
});

describe("one turn's table is not another's", () => {
  test("a table opened for one budget is not the table of another, and release empties only its own", () => {
    const budgetA = createTestTranslatorBudget();
    const budgetB = createTestTranslatorBudget();
    const sizesA = TurnStringSizes.open(budgetA);
    const sizesB = TurnStringSizes.open(budgetB);
    expect(TurnStringSizes.of(budgetA)).toBe(sizesA);
    expect(TurnStringSizes.of(budgetB)).toBe(sizesB);
    expect(TurnStringSizes.of(createTestTranslatorBudget())).toBeUndefined();

    const text = "m".repeat(1000);
    serializedJsonByteLength({ text }, sizesA);
    expect(sizesA.lookup(text)).toEqual(exactMeasure(text));
    expect(sizesB.lookup(text)).toBeUndefined();
    expect(sizesB.empty).toBe(true);

    serializedJsonByteLength({ text }, sizesB);
    sizesA.release();
    expect(sizesA.lookup(text)).toBeUndefined();
    expect(sizesA.admits(text)).toBe(false);
    expect(sizesB.lookup(text)).toEqual(exactMeasure(text));
    // A released table sizes exactly like no table.
    expect(serializedJsonByteLength({ text }, sizesA)).toBe(serializedJsonByteLength({ text }));
    expect(sizesA.empty).toBe(true);
  });

  test("a string that looks like a measured one (same length, same prefix) gets its own size", () => {
    const sizes = TurnStringSizes.open(createTestTranslatorBudget());
    const measured = "a".repeat(1000);
    const lookalike = `${"a".repeat(999)}é`;
    serializedJsonByteLength({ text: measured }, sizes);
    expect(sizes.lookup(lookalike)).toBeUndefined();
    expect(serializedJsonByteLength({ text: lookalike }, sizes)).toBe(serializedJsonByteLength({ text: lookalike }));
    expect(sizes.lookup(lookalike)).toEqual(exactMeasure(lookalike));
    expect(sizes.lookup(measured)).toEqual(exactMeasure(measured));
    expect(exactMeasure(lookalike).bytes).toBe(exactMeasure(measured).bytes + 1);
  });

  test("an envelope is recorded in its turn's table only when the caller opts in, with its exact quoted size", () => {
    const budgetA = createTestTranslatorBudget();
    const budgetB = createTestTranslatorBudget();
    const sizesA = TurnStringSizes.open(budgetA);
    const sizesB = TurnStringSizes.open(budgetB);
    const envelope = { sig: signature, txt: cjk };
    serializedJsonByteLength(envelope, sizesB);

    const expected = encodeReasoningEnvelope(envelope, createTestTranslatorBudget());
    // Response-side encoders pass no opt-in and leave the table as it was.
    expect(encodeReasoningEnvelope(envelope, budgetB)).toBe(expected);
    expect(sizesB.lookup(expected)).toBeUndefined();

    const encoded = encodeReasoningEnvelope(envelope, budgetB, { recordSize: true });
    expect(encoded).toBe(expected);
    expect(encodeReasoningEnvelope(envelope)).toBe(expected);
    expect(sizesB.lookup(encoded)).toEqual(exactMeasure(encoded));
    expect(sizesA.lookup(encoded)).toBeUndefined();

    const translated = { input: [{ type: "reasoning", encrypted_content: encoded }] };
    expect(jsonUtf8Bytes(translated, undefined, sizesB)).toBe(Buffer.byteLength(JSON.stringify(translated), "utf8"));
  });
});

describe("a repeated string that mixes every case JSON and the estimator treat specially", () => {
  const wellFormed = `"q" \\ \n\t \u0001 \u2028 \u2029 中文 한국어 \ud83d\ude00 𠀀 `.repeat(30);
  const withLoneSurrogates = `${wellFormed}\ud800 \udc00 x\ud83d`.repeat(2);

  for (const [label, text, translate] of [
    ["well-formed, through the real translation", wellFormed, true],
    ["with lone surrogates, through a messages wrapper", withLoneSurrogates, false],
  ] as const) {
    test(`as a value in several places and as an object key: ${label}`, () => {
      const body = turn([
        user([{ type: "text", text }]),
        assistant([{ type: "tool_use", id: "toolu_9", name: "Read", input: { [text]: text, nested: [text] } }]),
        user([{ type: "tool_result", tool_use_id: "toolu_9", content: text }, { type: "text", text }]),
      ], {
        system: text,
        tools: [{ name: "Read", description: text, input_schema: { type: "object", properties: { [text]: { type: "string", description: text } } } }],
      });
      const sizes = expectReuseMatchesExact(body, { translate });
      const parsed = JSON.parse(JSON.stringify(body)) as Rec;

      expect(sizes.lookup(text)).toEqual(exactMeasure(text));
      expect(serializedJsonByteLength(parsed, sizes)).toBe(Buffer.byteLength(JSON.stringify(parsed), "utf8"));
      const joined = [parsed.system, JSON.stringify(parsed.messages), JSON.stringify(parsed.tools)].join("\n");
      expect(estimateClaudeRequestTokens(parsed, MODEL, undefined, sizes)).toBe(Math.max(1, estimateTokens(joined, MODEL)));
    });
  }
});

describe("translated-body sizing keeps its refusal point", () => {
  test("a measured string is admitted at exactly its size and refused one byte under it", () => {
    const sizes = TurnStringSizes.open(createTestTranslatorBudget());
    const text = `${latin}${astral}`;
    serializedJsonByteLength({ text }, sizes);
    expect(sizes.lookup(text)).toBeDefined();
    const exact = exactMeasure(text).bytes;

    expect(jsonUtf8Bytes(text, exact, sizes)).toBe(exact);
    expect(jsonUtf8Bytes(text, exact)).toBe(exact);
    expect(() => jsonUtf8Bytes(text, exact - 1, sizes)).toThrow(TranslatorBudgetExceededError);
    expect(() => jsonUtf8Bytes(text, exact - 1)).toThrow(TranslatorBudgetExceededError);
    const pair = [ascii, text];
    const pairBytes = 2 + 1 + ascii.length + 2 + exact;
    expect(jsonUtf8Bytes(pair, pairBytes, sizes)).toBe(pairBytes);
    expect(() => jsonUtf8Bytes(pair, pairBytes - 1, sizes)).toThrow(TranslatorBudgetExceededError);
    expect(() => jsonUtf8Bytes(pair, pairBytes - 1)).toThrow(TranslatorBudgetExceededError);
  });
});
