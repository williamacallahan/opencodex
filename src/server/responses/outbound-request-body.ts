import { isPlainObject } from "../responses-snapshot-codec";

/** Parse the physical outbound request without accepting arrays or primitive JSON. */
export function parseOutboundRequestBody(bodyText: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(bodyText);
    return isPlainObject(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

/** Reuse an already-built wire object when available, and skip parsing when no consumer needs it. */
export function resolvePassthroughOutboundRequestBody(
  builtRequest: { readonly body: string; readonly wireBodyObject?: Record<string, unknown> },
  needsOutboundBody: boolean,
): Record<string, unknown> | undefined {
  if (!needsOutboundBody) return undefined;
  if (builtRequest.wireBodyObject && isPlainObject(builtRequest.wireBodyObject)) {
    return builtRequest.wireBodyObject;
  }
  return parseOutboundRequestBody(builtRequest.body);
}
