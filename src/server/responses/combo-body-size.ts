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
      bytes += serializedJsonByteLength(childValue, stringSizes) - serializedJsonByteLength(baseValue, stringSizes);
    }
  }
  for (let i = 0; i < baseKeys.length; i++) {
    const key = baseKeys[i]!;
    if (!Object.prototype.hasOwnProperty.call(childBody, key)) {
      bytes -= serializedJsonByteLength(key) + 1 + serializedJsonByteLength(baseBody[key], stringSizes);
    }
  }
  return bytes;
}
