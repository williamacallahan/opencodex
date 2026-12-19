import type { TurnStringSizes } from "./turn-string-sizes";
import { TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError } from "./translator-budget";

// Count UTF-8 natively. JSON only adds bytes for escapes and unpaired surrogates.
const NEEDS_ESCAPING = /["\\\x00-\x1f\ud800-\udfff]/g;

/** Count a single quoted string. Only ingress supplies a table to populate. */
export function jsonStringUtf8ByteLength(text: string, sizes?: TurnStringSizes): number {
  return sizes?.lookup(text)?.bytes ?? measureQuotedString(text, Infinity, sizes);
}

/** A bounded count stops at the first overflow; never cache a partial measurement. */
function measureQuotedString(text: string, remaining: number, sizes?: TurnStringSizes): number {
  let escapeChars = 0;
  let bytes = 2;
  let start = 0;
  // A single native scan still wins on a literal string near the budget. For
  // mixed text use the scalar counter's first-overflow exit when the limit is tight.
  if (text.length >= 512 && text.length * 3 + 2 > remaining) {
    NEEDS_ESCAPING.lastIndex = 0;
    if (!NEEDS_ESCAPING.test(text)) return 2 + Buffer.byteLength(text);
  } else if (text.length >= 512) {
    NEEDS_ESCAPING.lastIndex = 0;
    // Skip whole runs between sparse escapes. On a surrogate or dense escapes,
    // keep the scalar path for the suffix so pairs and lone halves stay exact.
    while (NEEDS_ESCAPING.test(text)) {
      const index = NEEDS_ESCAPING.lastIndex - 1;
      const code = text.charCodeAt(index);
      if (code >= 0xd800 || (start && index - start < 32)) break;
      escapeChars += code < 32 && code !== 8 && code !== 9 && code !== 10 && code !== 12 && code !== 13 ? 5 : 1;
      start = index + 1;
      if (text.length + 2 + escapeChars > remaining) return text.length + 2 + escapeChars;
    }
    if (NEEDS_ESCAPING.lastIndex === 0) start = text.length;
    bytes += escapeChars + Buffer.byteLength(start === text.length ? text : text.slice(0, start));
  }
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code < 0x80) {
      if (code === 0x22 || code === 0x5c) { bytes += 2; escapeChars++; } else bytes++;
    } else if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
      bytes += 2; escapeChars++;
    } else if (code < 0x20) {
      bytes += 6; escapeChars += 5;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
      else { bytes += 6; escapeChars += 5; }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6; escapeChars += 5;
    } else {
      bytes += 3;
    }
    if (bytes > remaining) return bytes;
  }
  if (sizes?.admits(text)) sizes.store(text, bytes, text.length + 2 + escapeChars);
  return bytes;
}

/** Count one JSON string formed from parts without joining, serializing or encoding it. */
export function jsonStringPartsUtf8Bytes(parts: readonly string[], limit = TRANSLATOR_MAX_TURN_BYTES): number {
  if (2 > limit) throw new TranslatorBudgetExceededError("request_copies", limit);
  let bytes = 2; // The joined string has one pair of JSON quotes.
  let highSurrogate = false;
  for (const text of parts) {
    if (text.length > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (highSurrogate) {
        highSurrogate = false;
        if (code >= 0xdc00 && code <= 0xdfff) {
          bytes += 4;
          if (bytes > limit) throw new TranslatorBudgetExceededError("request_copies", limit);
          continue;
        }
        bytes += 6;
      }
      if (code >= 0xd800 && code <= 0xdbff) highSurrogate = true;
      else if (code >= 0x20 && code < 0x80) bytes += code === 0x22 || code === 0x5c ? 2 : 1;
      else if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) bytes += 2;
      else if (code < 0x20) bytes += 6;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
      else bytes += 3;
      if (bytes > limit) throw new TranslatorBudgetExceededError("request_copies", limit);
    }
  }
  if (highSurrogate) {
    bytes += 6;
    if (bytes > limit) throw new TranslatorBudgetExceededError("request_copies", limit);
  }
  return bytes;
}

/**
 * Measure plain JSON data without allocating its serialized string or UTF-8 copy.
 * `sizes` lets a large string already measured this turn contribute its recorded size; the
 * limit is still checked against that size, so the result and the refusal point equal the walk's.
 */
export function jsonUtf8Bytes(value: unknown, limit = TRANSLATOR_MAX_TURN_BYTES, sizes?: TurnStringSizes): number {
  let bytes = 0;
  const countString = (text: string): void => {
    // Every UTF-16 code unit needs at least one JSON UTF-8 byte; reject large inputs
    // before walking them. Escapes and unpaired surrogates are counted below.
    if (text.length + 2 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    const measured = sizes?.lookup(text)?.bytes ?? measureQuotedString(text, limit - bytes);
    if (measured > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
    bytes += measured;
  };
  const visit = (item: unknown): void => {
    if (item === null) {
      if (4 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += 4;
      return;
    }
    if (typeof item === "string") { countString(item); return; }
    if (typeof item === "boolean") {
      const n = item ? 4 : 5;
      if (n > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += n;
      return;
    }
    if (typeof item === "number") {
      const n = Number.isFinite(item) ? String(item).length : 4;
      if (n > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += n;
      return;
    }
    if (Array.isArray(item)) {
      if (2 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += 2;
      for (let i = 0; i < item.length; i++) {
        if (i > 0) {
          if (1 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
          bytes += 1;
        }
        if (item[i] === undefined) {
          if (4 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
          bytes += 4;
        } else {
          visit(item[i]);
        }
      }
      return;
    }
    if (typeof item === "object" && item !== null) {
      if (2 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += 2;
      let first = true;
      for (const key of Object.keys(item)) {
        const field = (item as Record<string, unknown>)[key];
        if (field === undefined) continue;
        if (!first) {
          if (1 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
          bytes += 1;
        }
        first = false;
        countString(key);
        if (1 > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
        bytes += 1;
        visit(field);
      }
      return;
    }
    throw new TypeError("Expected plain JSON data for translation sizing");
  };
  visit(value);
  return bytes;
}
