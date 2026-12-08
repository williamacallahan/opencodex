import { TurnStringSizes, type StringMeasure } from "../lib/turn-string-sizes";
import { serializedJsonByteLength } from "./json-serialized-bytes";

/** A body whose top-level object repeats a key: parsers disagree on which value wins. */
export class DuplicateJsonKeyError extends Error {
  constructor(readonly key: string) {
    super(`duplicate top-level key "${key.slice(0, 80)}"`);
    this.name = "DuplicateJsonKeyError";
  }
}

/** Throws on the first repeated key of the top-level object (escapes decoded). One linear pass. */
export function assertNoDuplicateTopLevelKey(text: string): void {
  const seen = new Set<string>();
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      let end = text.indexOf('"', i + 1);
      // A quote is escaped when an odd run of backslashes precedes it.
      while (end !== -1) {
        let slashes = 0;
        while (text[end - 1 - slashes] === "\\") slashes++;
        if (slashes % 2 === 0) break;
        end = text.indexOf('"', end + 1);
      }
      if (end === -1) end = text.length;
      if (depth === 1 && expectKey) {
        const rawKey = text.slice(i + 1, end);
        const key = rawKey.includes("\\") ? (JSON.parse(text.slice(i, end + 1)) as string) : rawKey;
        if (seen.has(key)) throw new DuplicateJsonKeyError(key);
        seen.add(key);
        expectKey = false;
      }
      i = end;
    } else if (ch === "{" || ch === "[") {
      depth++;
      expectKey = depth === 1 && ch === "{";
    } else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) expectKey = true;
  }
}

export interface JsonBodyParseRequest {
  /** Return `{ empty: true }` for a body that is only whitespace instead of failing the parse. */
  readonly allowEmpty: boolean;
  /** Refuse a repeated top-level key. */
  readonly rejectDuplicateTopLevelKeys: boolean;
  /** Record the large strings measured while sizing the parsed body. */
  readonly collectSizes: boolean;
}

export type JsonBodyParseResult =
  | { readonly empty: true; readonly textBytes: number }
  | {
    readonly empty: false;
    readonly value: unknown;
    /** UTF-8 bytes of the decoded text, as `Buffer.byteLength` counts them. */
    readonly textBytes: number;
    /** UTF-8 bytes of the value re-serialized, as `serializedJsonByteLength` counts them. */
    readonly parsedBytes: number;
    readonly sizes: [string, StringMeasure][];
  };

/**
 * Decode, parse and size one request body: the same steps, in the same order, that
 * `readBoundedJsonRequestBody` runs inline, so the serving thread and the parse worker cannot
 * disagree. Throws what the inline steps throw (`SyntaxError`, `DuplicateJsonKeyError`).
 */
export function parseJsonBodyBytes(decoded: Uint8Array, request: JsonBodyParseRequest): JsonBodyParseResult {
  const text = new TextDecoder().decode(decoded);
  const textBytes = Buffer.byteLength(text, "utf8");
  if (request.allowEmpty && text.trim() === "") return { empty: true, textBytes };
  const value = JSON.parse(text);
  if (request.rejectDuplicateTopLevelKeys) assertNoDuplicateTopLevelKey(text);
  const sizes = request.collectSizes ? new TurnStringSizes() : undefined;
  const parsedBytes = serializedJsonByteLength(value, sizes);
  return { empty: false, value, textBytes, parsedBytes, sizes: sizes ? sizes.snapshot() : [] };
}
