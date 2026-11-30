import type { TurnStringSizes } from "./turn-string-sizes";
import { TRANSLATOR_MAX_TURN_BYTES, TranslatorBudgetExceededError } from "./translator-budget";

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
    const known = sizes?.lookup(text);
    if (known) {
      if (known.bytes > limit - bytes) throw new TranslatorBudgetExceededError("request_copies", limit);
      bytes += known.bytes;
      return;
    }
    let local = bytes + 2;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x20 && code < 0x80) {
        local += code === 0x22 || code === 0x5c ? 2 : 1;
      } else if (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
        local += 2;
      } else if (code < 0x20) {
        local += 6;
      } else if (code < 0x800) {
        local += 2;
      } else if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { local += 4; i++; }
        else local += 6;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        local += 6;
      } else {
        local += 3;
      }
      if (local > limit) throw new TranslatorBudgetExceededError("request_copies", limit);
    }
    bytes = local;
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
