import { Buffer } from "node:buffer";

const itemSerializedBytesCache = new WeakMap<object, number>();

export function serializedJsonBytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? null : Buffer.byteLength(serialized, "utf8");
  } catch {
    return null;
  }
}

/**
 * Measure JSON-serialized byte length of a response item array in O(1) per unchanged
 * item reference across multi-turn previous_response_id chains.
 */
export function measureResidentItemsBytes(items: readonly unknown[]): number | null {
  let total = 2; // "[]"
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) total += 1; // ","
    const item = items[i];
    if (item === undefined || typeof item === "function" || typeof item === "symbol") {
      total += 4; // JSON.stringify serializes undefined/function/symbol array elements as "null"
      continue;
    }
    if (item && typeof item === "object") {
      const cached = itemSerializedBytesCache.get(item);
      if (cached !== undefined) {
        total += cached;
        continue;
      }
      const measured = serializedJsonBytes(item);
      if (measured === null) return null;
      itemSerializedBytesCache.set(item, measured);
      total += measured;
    } else {
      const measured = serializedJsonBytes(item);
      if (measured === null) return null;
      total += measured;
    }
  }
  return total;
}

export interface ResidentItemsFrame {
  /** Exact UTF-8 byte length of `JSON.stringify(items)`: the logical size budgets charge. */
  itemsBytes: number;
  compressedItems: Uint8Array;
}

/**
 * Serialize resident items once, measure the logical JSON bytes, and keep only a level-1
 * zstd frame so the unpacked item graph becomes garbage as soon as the caller drops it.
 * Returns null for values JSON cannot represent (BigInt, cycles), like `serializedJsonBytes`.
 */
export function encodeResidentItemsFrame(items: readonly unknown[]): ResidentItemsFrame | null {
  let itemsJson: string | undefined;
  try {
    itemsJson = JSON.stringify(items);
  } catch {
    return null;
  }
  if (itemsJson === undefined) return null;
  const rawBytes = Buffer.from(itemsJson, "utf8");
  return {
    itemsBytes: rawBytes.byteLength,
    compressedItems: Bun.zstdCompressSync(rawBytes, { level: 1 }),
  };
}

interface ResidentItemsSource {
  items?: unknown[];
  compressedItems?: Uint8Array;
}

/** The resident items as the JSON array text they were stored from. */
export function readResidentItemsJson(state: ResidentItemsSource): string {
  if (state.compressedItems && !Array.isArray(state.items)) {
    const raw = Bun.zstdDecompressSync(state.compressedItems);
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
  }
  return JSON.stringify(state.items ?? []);
}

/** The resident items, decoding the zstd frame when the entry holds no unpacked array. */
export function readResidentItems(state: ResidentItemsSource): unknown[] {
  if (Array.isArray(state.items)) return state.items;
  if (!state.compressedItems) return [];
  const decoded: unknown = JSON.parse(readResidentItemsJson(state));
  if (!Array.isArray(decoded)) throw new TypeError("resident items frame did not decode to an array");
  return decoded;
}
