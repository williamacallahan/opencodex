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
