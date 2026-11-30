import type { TurnStringSizes } from "../lib/turn-string-sizes";

type Frame =
  | { items: readonly unknown[]; index: number }
  | { record: Record<string, unknown>; keys: readonly string[]; index: number };

/** From this length a string with nothing to escape is counted by one native call instead of a per-unit loop. */
const BULK_COUNT_MIN_UNITS = 512;
/** Characters `JSON.stringify` rewrites: quote, backslash, controls, and surrogate halves (a lone one is escaped). */
const NEEDS_ESCAPING = /["\\\x00-\x1f\ud800-\udfff]/;

/**
 * Count UTF-8 bytes of `JSON.stringify(text)` without allocating a serialized string or Buffer copy.
 * With `sizes`, a large string already measured this turn is not walked again, and a new
 * measurement (bytes and quoted UTF-16 length) is recorded for the translated-body sizing and the
 * token estimate.
 */
function jsonStringUtf8ByteLength(text: string, sizes?: TurnStringSizes): number {
  const known = sizes?.lookup(text);
  if (known) return known.bytes;
  if (text.length >= BULK_COUNT_MIN_UNITS && !NEEDS_ESCAPING.test(text)) {
    const bytes = 2 + Buffer.byteLength(text, "utf8");
    if (sizes?.admits(text)) sizes.store(text, bytes, text.length + 2);
    return bytes;
  }
  let escapeChars = 0; // UTF-16 units the quoted form adds to the raw text, beyond the two quotes.
  let bytes = 2; // Opening and closing JSON quotes.
  for (let i = 0; i < text.length; i++) {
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
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 6; escapeChars += 5;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6; escapeChars += 5;
    } else {
      bytes += 3;
    }
  }
  if (sizes?.admits(text)) sizes.store(text, bytes, text.length + 2 + escapeChars);
  return bytes;
}

function primitiveJsonByteLength(item: unknown): number {
  if (typeof item === "boolean") return item ? 4 : 5;
  if (typeof item === "number") return Number.isFinite(item) ? String(item).length : 4;
  return 4;
}

/**
 * UTF-8 byte length of JSON.stringify(value) for a JSON.parse result, computed without
 * recursion: a valid body nested deeper than the call stack must be measured, not crash.
 * Each open container keeps one cursor frame, so arrays add no per-element queue; an object
 * frame retains its key list, which stays bounded by the input size.
 */
export function serializedJsonByteLength(value: unknown, sizes?: TurnStringSizes): number {
  let bytes = 0;
  const stack: Frame[] = [];
  const visit = (item: unknown): void => {
    if (item === null || typeof item !== "object") {
      bytes += typeof item === "string" ? jsonStringUtf8ByteLength(item, sizes) : primitiveJsonByteLength(item);
    } else if (Array.isArray(item)) {
      bytes += 2 + Math.max(0, item.length - 1);
      stack.push({ items: item, index: 0 });
    } else {
      const record = item as Record<string, unknown>;
      const keys = Object.keys(record);
      bytes += 2 + Math.max(0, keys.length - 1);
      stack.push({ record, keys, index: 0 });
    }
  };
  visit(value);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if ("items" in frame) {
      if (frame.index < frame.items.length) visit(frame.items[frame.index++]);
      else stack.pop();
    } else if (frame.index < frame.keys.length) {
      const key = frame.keys[frame.index++]!;
      bytes += jsonStringUtf8ByteLength(key) + 1;
      visit(frame.record[key]);
    } else {
      stack.pop();
    }
  }
  return bytes;
}
