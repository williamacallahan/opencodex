import { countCjk } from "./token-estimate";

/** Shorter strings cost less to re-measure than to hash and look up. */
export const MIN_REUSED_STRING_UNITS = 512;
/** Longer strings are rare and would pin large memory; they are measured exactly each time. */
export const MAX_REUSED_STRING_UNITS = 65_536;
/** Bounds the table's own overhead on a body with very many distinct large strings. */
export const MAX_REUSED_STRING_ENTRIES = 4_096;
/** Bounds the UTF-16 units of string content the table can keep reachable (16 Mi units). */
export const MAX_REUSED_STRING_TOTAL_UNITS = 16_777_216;

/** Cheap pre-check for `countCjk`: the BMP ranges it counts, plus any high surrogate (astral Han). */
const MAY_CONTAIN_CJK = /[ᄀ-ᇿ぀-ヿ㄰-㆏㐀-䶿一-鿿가-힣\ud800-\udbff]/;

/** What the exact counters compute for one string, taken from the first measurement of it. */
export interface StringMeasure {
  /** UTF-8 bytes of `JSON.stringify(text)`. */
  readonly bytes: number;
  /** UTF-16 length of `JSON.stringify(text)`. */
  readonly chars: number;
  /** `countCjk(text)`. */
  readonly cjk: number;
}

/**
 * Measurements of the large strings in ONE Messages turn, so inbound sizing, translated-body
 * sizing and the token estimate walk each large string once instead of three times.
 *
 * Scope: `handleClaudeMessages` opens one table per request next to that request's translator
 * budget and releases it in a `finally`, so success, refusal, error and abort all drop the
 * entries. Only that handler and the budget it created reach the table (through `of`), and the
 * budget lookup is a WeakMap, so two requests never share one.
 *
 * Keys are string content, never identity. A measurement is a pure function of the text, so two
 * different strings cannot be given each other's measurements; the table only skips repeat work.
 * After `release` every lookup misses and nothing is stored, so callers fall back to the exact
 * counters with identical results.
 */
export class TurnStringSizes {
  private static readonly byBudget = new WeakMap<object, TurnStringSizes>();

  /** Create the table for `budget`'s turn. */
  static open(budget: object): TurnStringSizes {
    const sizes = new TurnStringSizes();
    TurnStringSizes.byBudget.set(budget, sizes);
    return sizes;
  }

  /** The open table for `budget`'s turn, if the turn has one. */
  static of(budget: object): TurnStringSizes | undefined {
    return TurnStringSizes.byBudget.get(budget);
  }

  private readonly measured = new Map<string, StringMeasure>();
  private units = 0;
  private released = false;

  get empty(): boolean {
    return this.measured.size === 0;
  }

  lookup(text: string): StringMeasure | undefined {
    return text.length >= MIN_REUSED_STRING_UNITS && text.length <= MAX_REUSED_STRING_UNITS ? this.measured.get(text) : undefined;
  }

  /** Whether `text` may be stored: in the length window, under both caps, and the turn still open. */
  admits(text: string): boolean {
    return !this.released
      && text.length >= MIN_REUSED_STRING_UNITS && text.length <= MAX_REUSED_STRING_UNITS
      && this.measured.size < MAX_REUSED_STRING_ENTRIES
      && this.units + text.length <= MAX_REUSED_STRING_TOTAL_UNITS;
  }

  /** Record a measurement the caller took with the exact counter. Callers check `admits` first. */
  store(text: string, bytes: number, chars: number): void {
    const cjk = MAY_CONTAIN_CJK.test(text) ? countCjk(text) : 0;
    this.units += text.length;
    this.measured.set(text, { bytes, chars, cjk });
  }

  /**
   * Record a string that needs no JSON escaping and is pure ASCII (a base64 reasoning envelope
   * the hub created): its quoted size is its length plus the two quotes. Callers check `admits` first.
   */
  storeAscii(text: string): void {
    if (this.measured.has(text)) return;
    this.units += text.length;
    this.measured.set(text, { bytes: text.length + 2, chars: text.length + 2, cjk: 0 });
  }

  /** Count projected, parsed JSON without serializing the conversation. Leave unusually deep,
   * large or non-JSON shapes to the existing serializer, including its refusal behavior. */
  projectedJsonMeasure(root: unknown): Pick<StringMeasure, "chars" | "cjk"> | undefined {
    let chars = 0;
    let cjk = 0;
    const string = (text: string) => {
      const known = this.lookup(text);
      if (known) { chars += known.chars; cjk += known.cjk; return; }
      chars += /["\\\x00-\x1f\ud800-\udfff]/.test(text) ? JSON.stringify(text).length : text.length + 2;
      if (MAY_CONTAIN_CJK.test(text)) cjk += countCjk(text);
    };
    const visit = (value: unknown, depth: number): boolean => {
      if (depth > 32 || chars > MAX_REUSED_STRING_TOTAL_UNITS) return false;
      if (typeof value === "string") { string(value); return true; }
      if (value === null || typeof value === "number" || typeof value === "boolean") {
        chars += JSON.stringify(value).length;
        return true;
      }
      if (typeof value !== "object" || typeof (value as { toJSON?: unknown }).toJSON === "function") return false;
      if (Array.isArray(value)) {
        chars += 2 + Math.max(0, value.length - 1);
        for (const entry of value) if (!visit(entry, depth + 1)) return false;
      } else {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return false;
        const keys = Object.keys(value);
        chars += 2 + Math.max(0, keys.length - 1) + keys.length;
        for (const key of keys) {
          string(key);
          if (!visit((value as Record<string, unknown>)[key], depth + 1)) return false;
        }
      }
      return true;
    };
    return visit(root, 0) && chars <= MAX_REUSED_STRING_TOTAL_UNITS ? { chars, cjk } : undefined;
  }

  /** Every recorded measurement, for a worker that measured this turn's strings off the serving thread. */
  snapshot(): [string, StringMeasure][] {
    return [...this.measured];
  }

  /**
   * Take measurements another table computed from the same strings. Each entry is still held to
   * this table's window and caps, so an adopted table can never exceed what `store` would allow.
   */
  adopt(entries: Iterable<readonly [string, StringMeasure]>): void {
    for (const [text, measure] of entries) {
      if (!this.admits(text) || this.measured.has(text)) continue;
      this.units += text.length;
      this.measured.set(text, measure);
    }
  }

  /** End of turn: drop every entry so the strings are no longer reachable through the table. */
  release(): void {
    this.released = true;
    this.measured.clear();
    this.units = 0;
  }
}
