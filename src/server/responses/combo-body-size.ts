import { TurnStringSizes } from "../../lib/turn-string-sizes";
import { serializedJsonByteLength } from "../json-serialized-bytes";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Measures the combo base request body once while populating a turn-scoped {@link TurnStringSizes}
 * table so every child target and concrete attempt reuses large-string UTF-8 and UTF-16 counts.
 */
export function measureComboBaseBodyBytes(body: unknown): {
  baseBodyBytes: number;
  stringSizes: TurnStringSizes | undefined;
} {
  if (body === null || typeof body !== "object") {
    return { baseBodyBytes: serializedJsonByteLength(body), stringSizes: undefined };
  }
  const stringSizes = new TurnStringSizes();
  const baseBodyBytes = serializedJsonByteLength(body, stringSizes);
  return {
    baseBodyBytes,
    stringSizes: stringSizes.empty ? undefined : stringSizes,
  };
}

function diffComboChildBodyBytes(
  baseBody: unknown,
  baseBodyBytes: number,
  childBody: unknown,
  stringSizes: TurnStringSizes | undefined,
  baseValueBytes: (key: string, value: unknown) => number,
): number {
  if (Object.is(childBody, baseBody)) return baseBodyBytes;
  if (!isPlainRecord(baseBody) || !isPlainRecord(childBody)) {
    return serializedJsonByteLength(childBody, stringSizes);
  }
  const baseKeys = Object.keys(baseBody);
  const childKeys = Object.keys(childBody);
  let bytes = baseBodyBytes
    + Math.max(0, childKeys.length - 1)
    - Math.max(0, baseKeys.length - 1);
  for (let i = 0; i < childKeys.length; i++) {
    const key = childKeys[i]!;
    if (!Object.prototype.hasOwnProperty.call(baseBody, key)) {
      bytes += serializedJsonByteLength(key) + 1 + serializedJsonByteLength(childBody[key], stringSizes);
      continue;
    }
    const baseValue = baseBody[key];
    const childValue = childBody[key];
    if (!Object.is(childValue, baseValue)) {
      bytes += serializedJsonByteLength(childValue, stringSizes) - baseValueBytes(key, baseValue);
    }
  }
  for (let i = 0; i < baseKeys.length; i++) {
    const key = baseKeys[i]!;
    if (!Object.prototype.hasOwnProperty.call(childBody, key)) {
      bytes -= serializedJsonByteLength(key) + 1 + baseValueBytes(key, baseBody[key]);
    }
  }
  return bytes;
}

/**
 * Tracks lazy, refreshable base-body and large-string measurements for a single combo turn so
 * failover attempts reuse top-level field byte counts across deep-cloned child bodies and release
 * retained {@link TurnStringSizes} entries once dispatch exits.
 */
export interface ComboBodySizeTracker {
  measureChild(childBody: unknown): number;
  refresh(): void;
  release(): void;
  readonly stringSizes: TurnStringSizes | undefined;
}

/**
 * Creates a turn-scoped {@link ComboBodySizeTracker} over {@link baseBody} that measures on first
 * concrete child dispatch, caches unchanged base-field sizes across cloned attempts, refreshes on
 * in-place encrypted task recovery, and releases retained string sizes in `finally`.
 */
export function createComboBodySizeTracker(baseBody: unknown): ComboBodySizeTracker {
  let initialized = false;
  let baseBodyBytes = 0;
  let stringSizes: TurnStringSizes | undefined;
  const baseKeyBytes = new Map<string, number>();

  const ensureInitialized = (): void => {
    if (initialized) return;
    initialized = true;
    if (baseBody !== null && typeof baseBody === "object" && !stringSizes) {
      stringSizes = new TurnStringSizes();
    }
    baseBodyBytes = serializedJsonByteLength(baseBody, stringSizes);
    if (stringSizes?.empty) {
      stringSizes.release();
      stringSizes = undefined;
    }
  };

  const lookupBaseValueBytes = (key: string, value: unknown): number => {
    const cached = baseKeyBytes.get(key);
    if (cached !== undefined) return cached;
    const measured = serializedJsonByteLength(value, stringSizes);
    baseKeyBytes.set(key, measured);
    return measured;
  };

  return {
    measureChild(childBody: unknown): number {
      ensureInitialized();
      return diffComboChildBodyBytes(baseBody, baseBodyBytes, childBody, stringSizes, lookupBaseValueBytes);
    },
    refresh(): void {
      initialized = false;
      baseBodyBytes = 0;
      baseKeyBytes.clear();
    },
    release(): void {
      stringSizes?.release();
      stringSizes = undefined;
      baseKeyBytes.clear();
      initialized = false;
      baseBodyBytes = 0;
    },
    get stringSizes(): TurnStringSizes | undefined {
      return stringSizes;
    },
  };
}

/**
 * Computes exact UTF-8 JSON byte length of {@link childBody} using O(top-level keys) diffing when
 * both bodies are plain records so shared arrays like `input`/`messages`/`tools` are not re-walked.
 */
export function measureComboChildBodyBytes(
  baseBody: unknown,
  baseBodyBytes: number,
  childBody: unknown,
  stringSizes?: TurnStringSizes,
): number {
  return diffComboChildBodyBytes(
    baseBody,
    baseBodyBytes,
    childBody,
    stringSizes,
    (_key, value) => serializedJsonByteLength(value, stringSizes),
  );
}
