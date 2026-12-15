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
import { createComboBodySizeTracker, measureComboBaseBodyBytes, measureComboChildBodyBytes } from "../../src/server/responses/combo-body-size";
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
  ["string system, image and document attachments, nested tool_result content", turn([
    user([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo".repeat(300) } },
      { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0x".repeat(500) } },
      { type: "text", text: cjk },
    ]),
    assistant([{ type: "tool_use", id: "toolu_4", name: "Read", input: { file_path: "/a", note: escaped } }]),
    user([{ type: "tool_result", tool_use_id: "toolu_4", content: [
      { type: "text", text: latin },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo".repeat(200) } },
    ] }]),
  ], { system: `${cjk}${ascii}`, tools: [readTool] })],
  ["array system with only short strings and a signed thinking block", turn([
    user("short question"),
    assistant([{ type: "thinking", thinking: "brief", signature }, { type: "text", text: "short answer" }]),
    user([{ type: "text", text: astral }]),
  ], { system: [{ type: "text", text: "be brief" }], tools: [readTool] })],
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
  test("long literal spans preserve exact bytes and characters around escapes and Unicode", () => {
    const line = "file:line checked; ".repeat(16);
    const sparse = `${line}\n`.repeat(256) + line;
    const mixed = `"${line}\u0000${line}é𠀀\ud800x\udc00${line}`;
    const body = { messages: [{ role: "user", content: [sparse, mixed] }] };
    const oracle = Buffer.byteLength(JSON.stringify(body), "utf8");
    const sizes = TurnStringSizes.open(createTestTranslatorBudget());

    expect(serializedJsonByteLength(body, sizes)).toBe(oracle);
    expect(sizes.lookup(mixed)).toEqual(exactMeasure(mixed));
    for (const known of [undefined, sizes]) {
      expect(jsonUtf8Bytes(body, oracle, known)).toBe(oracle);
      expect(() => jsonUtf8Bytes(body, oracle - 1, known)).toThrow(TranslatorBudgetExceededError);
    }
    const literalTailLimit = exactMeasure(sparse).bytes - 1;
    expect(() => jsonUtf8Bytes(sparse, literalTailLimit)).toThrow(TranslatorBudgetExceededError);
  });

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

describe("projectedJsonMeasure counts plain JSON exactly like serializing it", () => {
  const longAscii = "The quick brown fox. ".repeat(60);
  const longCjk = "中文テスト한국어漢字😀𠀀 ".repeat(60);
  const longEscaped = '"q" \\ \n\u0001 \u2028 \u2029 \ud800 x\udc00 y'.repeat(40);
  const strings = [
    "", "a", "plain", 'quo"te', "back\\slash", "line\nbreak\ttab\r", "\u0000\u001f\u007f", "\u2028\u2029",
    "\ud800", "\udc00", "a\ud800b", "\ud83d\ude00", "\ud83d", "中文", "한국어", "ひらがなカタカナ", "𠀀", "😀", "é€",
    longAscii, longCjk, longEscaped,
  ];
  const keys = ["", "a", "key with space", 'k"ey', "k\\ey", "k\ney", "\ud800", "中文", "한", "𠀀", "__proto__", "toJSON", longAscii, longCjk];
  const numbers = [0, -0, 1, -1, 1.5, -2.5e-7, 1e21, 1e-7, 123456789012345680000, Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, Number.MAX_VALUE, NaN, Infinity, -Infinity];

  /** A table holding every long string above, as the Messages handler's inbound walk would. */
  function populatedTable(): TurnStringSizes {
    const sizes = TurnStringSizes.open(createTestTranslatorBudget());
    for (const text of [...strings, ...keys]) if (sizes.admits(text)) sizes.store(text, exactMeasure(text).bytes, exactMeasure(text).chars);
    return sizes;
  }

  function expectExact(sizes: TurnStringSizes, value: unknown): void {
    const measured = sizes.projectedJsonMeasure(value);
    const serialized = JSON.stringify(value);
    expect(measured).toEqual({ chars: serialized.length, cjk: countCjk(serialized) });
  }

  function seededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), state | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  }

  function generate(random: () => number, depth: number): unknown {
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
    const roll = random();
    if (depth >= 6 || roll < 0.45) {
      const leaf = Math.floor(random() * 4);
      return leaf === 0 ? pick(strings) : leaf === 1 ? pick(numbers) : leaf === 2 ? pick([true, false, null]) : pick(strings);
    }
    if (roll < 0.7) return Array.from({ length: Math.floor(random() * 5) }, () => generate(random, depth + 1));
    const entries = Array.from({ length: Math.floor(random() * 5) }, () => [pick(keys), generate(random, depth + 1)] as const);
    return Object.fromEntries(entries);
  }

  test("empty containers, scalars and every special string, with and without a table", () => {
    for (const sizes of [TurnStringSizes.open(createTestTranslatorBudget()), populatedTable()]) {
      for (const value of [[], {}, [[]], [{}], { a: {} }, { a: [] }, null, true, false, ...numbers, ...strings]) expectExact(sizes, value);
    }
  });

  test("objects of zero, one and many keys keep braces, commas and colons exact", () => {
    const sizes = populatedTable();
    for (const count of [0, 1, 2, 3, 10]) {
      expectExact(sizes, Object.fromEntries(Array.from({ length: count }, (_, index) => [`key${index}`, index])));
      expectExact(sizes, Array.from({ length: count }, (_, index) => ({ [`k${index}`]: [index, null] })));
    }
  });

  test("seeded random nested documents measure exactly, every one of them on the exact path", () => {
    const random = seededRandom(20261130);
    for (const sizes of [TurnStringSizes.open(createTestTranslatorBudget()), populatedTable()]) {
      for (let index = 0; index < 1500; index++) {
        const value = generate(random, 0);
        expect(sizes.projectedJsonMeasure(value)).toBeDefined();
        expectExact(sizes, value);
      }
    }
  });

  test("a long string found in the table is counted from the table, an unlisted lookalike from its text", () => {
    const sizes = populatedTable();
    const lookalike = `${longCjk}\ud800`;
    expectExact(sizes, { [longCjk]: [longCjk, lookalike], longEscaped });
  });

  test("NaN and Infinity serialize as null and are counted as such", () => {
    const sizes = populatedTable();
    expect(JSON.stringify([NaN, Infinity, { a: -Infinity }])).toBe("[null,null,{\"a\":null}]");
    expectExact(sizes, [NaN, Infinity, { a: -Infinity }]);
  });

  test("a value JSON.stringify omits or rewrites is never miscounted: the measure refuses and the serializer runs", () => {
    const sizes = populatedTable();
    expect(JSON.stringify({ a: undefined, b: 1 })).toBe("{\"b\":1}");
    expect(JSON.stringify([undefined, () => 1])).toBe("[null,null]");
    for (const value of [
      { a: undefined, b: 1 }, [undefined], [1, () => 1], { f() { return 1; } }, { s: Symbol("x") },
      // eslint-disable-next-line no-sparse-arrays
      [1, , 3], { n: 10n },
      undefined, () => 1, Symbol("x"), 10n,
    ]) expect(sizes.projectedJsonMeasure(value)).toBeUndefined();
  });

  test("shapes with their own serialization are left to the serializer", () => {
    const sizes = populatedTable();
    class Point { x = 1; }
    for (const value of [new Date(0), new Map([["a", 1]]), new Set([1]), new Point(), { toJSON: () => 1 }, [new Date(0)], { nested: new Point() }, new Uint8Array(2)]) {
      expect(sizes.projectedJsonMeasure(value)).toBeUndefined();
    }
    expectExact(sizes, { toJSON: "not a function", __proto__: null });
    expectExact(sizes, Object.assign(Object.create(null) as object, { a: [1, "é"] }));
  });

  test("depth beyond the cap and cycles are left to the serializer", () => {
    const sizes = populatedTable();
    const nest = (levels: number): unknown => Array.from({ length: levels }).reduce<unknown>(inner => [inner], 1);
    expectExact(sizes, nest(32));
    expect(sizes.projectedJsonMeasure(nest(40))).toBeUndefined();
    const cycle: Rec = {};
    cycle.self = cycle;
    expect(sizes.projectedJsonMeasure(cycle)).toBeUndefined();
    expect(() => JSON.stringify(cycle)).toThrow(TypeError);
  });

  test("a body past the total unit cap is left to the serializer", () => {
    const sizes = TurnStringSizes.open(createTestTranslatorBudget());
    expect(sizes.projectedJsonMeasure(["a".repeat(MAX_REUSED_STRING_TOTAL_UNITS + 1)])).toBeUndefined();
  });

  test("the estimator gives the same count for a projected body that holds an undefined-valued property", () => {
    const body = turn([user([{ type: "text", text: ascii }]), assistant([{ type: "tool_use", id: "toolu_u", name: "Read", input: { a: undefined, b: ascii } }])], { tools: [readTool] });
    const sizes = TurnStringSizes.open(createTestTranslatorBudget());
    serializedJsonByteLength(JSON.parse(JSON.stringify(body)), sizes);
    expect(estimateClaudeRequestTokens(body, MODEL, undefined, sizes)).toBe(estimateClaudeRequestTokens(body, MODEL));
  });
});

describe("combo child body byte diffing", () => {
  test("matches full serializedJsonByteLength across unchanged, edited, added, removed, and empty keys", () => {
    const sharedText = "a".repeat(MIN_REUSED_STRING_UNITS + 32) + "日本語é\"\\";
    const base = {
      model: "claude-sonnet-4-5",
      input: [{ role: "user", content: [{ type: "input_text", text: sharedText }] }],
      reasoning: { effort: "medium" },
      metadata: { trace: "1" },
    };
    const { baseBodyBytes, stringSizes } = measureComboBaseBodyBytes(base);
    expect(stringSizes).toBeDefined();
    expect(measureComboChildBodyBytes(base, baseBodyBytes, base, stringSizes)).toBe(baseBodyBytes);

    const cases: unknown[] = [
      { ...base, model: "gpt-6.2-sol", reasoning: { effort: "high" }, store: false },
      { model: base.model, input: base.input },
      {},
      [base.input],
      "primitive",
    ];
    for (const variant of cases) {
      expect(measureComboChildBodyBytes(base, baseBodyBytes, variant, stringSizes))
        .toBe(serializedJsonByteLength(variant));
    }

    const emptyBase = {};
    const { baseBodyBytes: emptyBytes, stringSizes: smallSizes } = measureComboBaseBodyBytes(emptyBase);
    expect(smallSizes).toBeUndefined();
    expect(measureComboChildBodyBytes(emptyBase, emptyBytes, { a: 1 })).toBe(serializedJsonByteLength({ a: 1 }));
    expect(measureComboChildBodyBytes({ a: 1 }, serializedJsonByteLength({ a: 1 }), {})).toBe(2);
  });

  test("combo body tracker refreshes after in-place encrypted task recovery, avoids stale bytes, and releases on unwind", () => {
    const sharedText = "b".repeat(MIN_REUSED_STRING_UNITS + 64) + "é";
    const body: Record<string, unknown> = {
      model: "combo/test",
      input: [{ type: "reasoning", id: "rs_1", encrypted_content: "c".repeat(2048) }, { role: "user", content: sharedText }],
      tools: [{ type: "function", name: "t1", parameters: { type: "object" } }],
    };
    const tracker = createComboBodySizeTracker(body);
    // Lazy before first child dispatch.
    expect(tracker.stringSizes).toBeUndefined();

    const firstChild = structuredClone(body);
    firstChild.model = "codex-lb/gpt-6.2-sol";
    expect(tracker.measureChild(firstChild)).toBe(serializedJsonByteLength(firstChild));
    const retainedSizes = tracker.stringSizes;
    expect(retainedSizes).toBeDefined();
    expect(retainedSizes!.empty).toBe(false);

    // Cloned repeat attempt keeps exact byte parity while reusing base measurements.
    const secondChild = structuredClone(body);
    secondChild.model = "openrouter/model";
    expect(tracker.measureChild(secondChild)).toBe(serializedJsonByteLength(secondChild));

    // In-place encrypted recovery replaces input[0]; refresh invalidates cached base byte totals.
    (body.input as unknown[])[0] = { type: "input_text", text: "short" };
    tracker.refresh();
    const recoveredChild = structuredClone(body);
    recoveredChild.model = "deepseek/v4";
    expect(tracker.measureChild(recoveredChild)).toBe(serializedJsonByteLength(recoveredChild));

    tracker.release();
    expect(tracker.stringSizes).toBeUndefined();
    expect(retainedSizes!.empty).toBe(true);
  });
});
