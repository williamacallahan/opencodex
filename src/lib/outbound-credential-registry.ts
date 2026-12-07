/**
 * Process-local record of credential values this process has handed to an upstream.
 *
 * Upstream diagnostics (error codes, request ids) are provider-controlled. A gateway can echo a
 * credential it received back into those fields, and a credential with no recognizable format slips
 * past pattern redaction. Configured credentials are read directly at capture time (see
 * server/configured-credentials); this registry adds the values that only exist at send time, such
 * as a client-forwarded bearer or a plugin-added header.
 *
 * Two tiers keep ordinary traffic from disabling diagnostics. Values of credential-named headers are
 * strict: they match at any length, and once one is evicted coverage is incomplete for the rest of
 * the process, so callers fail closed. Every other header value is best effort: it matches only at
 * eight characters or more and its eviction never disables diagnostics, so per-turn metadata cannot
 * exhaust anything that matters. Correlation and attribution headers (request/correlation ids, trace
 * context, gateway workload, cache keys, client host/address, routing hints) are left out of the
 * best-effort tier because logs and gateways legitimately carry or echo them; a configured header of
 * that name is still covered by the configured set. Values are held in memory only: nothing here
 * is serialized, persisted or exposed.
 */
import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN } from "./redact";

/** Containment only for credentials long enough that a diagnostic cannot contain one by chance. */
export const CREDENTIAL_SUBSTRING_MIN_LENGTH = 8;
const CREDENTIAL_HEADER_NAME = /api[-_]?key|secret|passw|credential|auth|(?:^|[-_])token$/i;
const CORRELATION_HEADER_NAME = /^(?:x-(?:client-)?request-id|request-id|x-correlation-id|traceparent|tracestate|x-codex-routing-hint|x-user-id|x-lgw-cache-key|x-lgw-client-(?:host|address))$/i;
const AUTH_SCHEMES = new Set(["bearer", "basic", "token", "digest", "apikey", "api-key", "key", "sso-key", "negotiate", "dpop"]);
const TOKEN_CHAR = /[!#$%&'*+.^_`|~0-9A-Za-z-]/;
const BASIC_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const PRINTABLE_USER_PASS = /^[\x20-\x7e]*:[\x20-\x7e]*$/;

/** True for a header (or config field) name whose value is a credential by its name. */
export function isCredentialName(name: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(name) || CREDENTIAL_HEADER_NAME.test(name);
}

/**
 * Values of RFC 9110 auth-params (token BWS "=" BWS ( token / quoted-string )), cookie pairs and
 * other name=value pairs, in one linear pass: every character is visited a bounded number of times,
 * so a long header value cannot stall the event loop.
 */
function parameterValues(value: string): string[] {
  const out: string[] = [];
  const n = value.length;
  let unclosedFrom = n; // no closing quote exists for any opening quote at or after this index
  let i = 0;
  while (i < n) {
    if (!TOKEN_CHAR.test(value[i]!)) { i++; continue; }
    while (i < n && TOKEN_CHAR.test(value[i]!)) i++;
    let j = i;
    while (j < n && (value[j] === " " || value[j] === "\t")) j++;
    if (value[j] !== "=") { i = j; continue; }
    j++;
    while (j < n && (value[j] === " " || value[j] === "\t")) j++;
    if (value[j] === "\"") {
      let k = j + 1;
      let text = "";
      let closed = false;
      if (j < unclosedFrom) {
        while (k < n) {
          const char = value[k]!;
          if (char === "\\" && k + 1 < n) { text += value[k + 1]; k += 2; continue; }
          if (char === "\"") { closed = true; break; }
          text += char;
          k++;
        }
      }
      if (closed) {
        if (text) out.push(text);
        i = k + 1;
      } else {
        unclosedFrom = Math.min(unclosedFrom, j);
        i = j + 1;
      }
      continue;
    }
    const start = j;
    while (j < n && !/[\s,;"]/.test(value[j]!)) j++;
    const raw = value.slice(start, j);
    if (raw && !/^=+$/.test(raw)) out.push(raw);
    i = j;
  }
  return out;
}

/**
 * The whole value plus every part a server could authenticate with on its own: tokens split on
 * whitespace, commas and semicolons with auth scheme words dropped, the value of each name=value
 * parameter (cookies, digest; whitespace around "=" and quoted strings with escapes are parsed
 * first, before any splitting), and both halves of a standard Basic credential.
 */
export function credentialComponents(value: string): string[] {
  const whole = value.trim();
  if (!whole) return [];
  const out = new Set([whole]);
  for (const param of parameterValues(whole)) out.add(param);
  let previous: string | undefined;
  for (const part of whole.split(/[\s,;]+/)) {
    if (!part) continue;
    const lower = part.toLowerCase();
    if (AUTH_SCHEMES.has(lower)) { previous = lower; continue; }
    out.add(part);
    if (previous === "basic" && BASIC_BASE64.test(part)) {
      const decoded = Buffer.from(part, "base64").toString("utf8");
      if (PRINTABLE_USER_PASS.test(decoded) && Buffer.from(decoded, "utf8").toString("base64").replace(/=+$/, "") === part.replace(/=+$/, "")) {
        const colon = decoded.indexOf(":");
        out.add(decoded.slice(0, colon));
        out.add(decoded.slice(colon + 1));
      }
    }
    previous = undefined;
  }
  out.delete("");
  return [...out];
}

/** Exact equality at any length at or above minLength; containment for values of 8+ characters. */
export function credentialSetMatches(values: Iterable<string>, has: (value: string) => boolean, value: string, minLength = 1): boolean {
  if (value.length >= minLength && has(value)) return true;
  for (const secret of values) {
    if (secret.length >= Math.max(minLength, CREDENTIAL_SUBSTRING_MIN_LENGTH) && value.includes(secret)) return true;
  }
  return false;
}

export interface OutboundCredentialRegistryOptions {
  maxEntries?: number;
  maxBytes?: number;
  maxValueBytes?: number;
}

/** Bounded LRU of values; eviction marks it incomplete. */
class BoundedValueSet {
  readonly values = new Map<string, number>();
  private totalBytes = 0;
  complete = true;
  constructor(private readonly maxEntries: number, private readonly maxBytes: number, private readonly maxValueBytes: number) {}

  add(value: string): void {
    if (!value) return;
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > this.maxValueBytes) {
      this.complete = false;
      return;
    }
    if (this.values.has(value)) {
      this.values.delete(value);
      this.values.set(value, bytes);
      return;
    }
    this.values.set(value, bytes);
    this.totalBytes += bytes;
    while (this.values.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.values.keys().next().value as string;
      this.totalBytes -= this.values.get(oldest)!;
      this.values.delete(oldest);
      this.complete = false;
    }
  }

  matches(value: string, minLength: number): boolean {
    return credentialSetMatches(this.values.keys(), candidate => this.values.has(candidate), value, minLength);
  }
}

export class OutboundCredentialRegistry {
  private readonly strict: BoundedValueSet;
  private readonly observed: BoundedValueSet;

  constructor(options: OutboundCredentialRegistryOptions = {}) {
    const entries = options.maxEntries ?? 4096;
    const bytes = options.maxBytes ?? 1 << 20;
    const valueBytes = options.maxValueBytes ?? 16_384;
    this.strict = new BoundedValueSet(entries, bytes, valueBytes);
    this.observed = new BoundedValueSet(entries, bytes, valueBytes);
  }

  /** Record the components of every value in headers that are about to be sent. */
  remember(headers: HeadersInit | undefined, configured?: Record<string, string>): CredentialMask {
    const secrets = new Set<string>();
    const configuredNames = new Set(Object.keys(configured ?? {}).map(name => name.toLowerCase()));
    (headers instanceof Headers ? headers : new Headers(headers)).forEach((value, name) => {
      const strict = isCredentialName(name) || configuredNames.has(name);
      if (!strict && CORRELATION_HEADER_NAME.test(name)) return;
      const tier = strict ? this.strict : this.observed;
      for (const part of credentialComponents(value)) {
        tier.add(part);
        if (strict) secrets.add(part);
      }
    });
    return literalMask(secrets);
  }

  /** True when value repeats a recorded credential (strict at any length, best effort at 8+). */
  matches(value: string): boolean {
    return this.strict.matches(value, 1) || this.observed.matches(value, CREDENTIAL_SUBSTRING_MIN_LENGTH);
  }

  /** False once a credential-named value was dropped; callers must then fail closed. */
  complete(): boolean {
    return this.strict.complete;
  }
}

export type CredentialMask = ((text: string) => string) & { redirectBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> };

/** One literal match pass, longest first. Replacement bytes are never scanned again. */
function literalPattern(secrets: string[]): RegExp {
  return new RegExp(secrets.sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
}
const unchanged: CredentialMask = Object.assign((text: string) => text, { redirectBody: (body: ReadableStream<Uint8Array>) => body });
function literalMask(values: Set<string>): CredentialMask {
  if (!values.size) return unchanged;
  const pattern = literalPattern([...values]);
  return Object.assign((text: string) => text.replace(pattern, REDACTED_SECRET), {
    redirectBody(body: ReadableStream<Uint8Array>) {
      // Latin-1 is a one-to-one byte view, including invalid UTF-8. Retain at most a key's
      // length across chunks; never buffer a redirect until EOF or split a match at a cut.
      const literals = [...values].map(secret => Buffer.from(secret).toString("latin1"));
      const bytes = literalPattern(literals);
      const overlap = literals[0]!.length - 1;
      let pending = "";
      return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const input = pending + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("latin1");
          let end = Math.max(0, input.length - overlap);
          let cursor = 0;
          let out = "";
          bytes.lastIndex = 0;
          for (let m; (m = bytes.exec(input)) && m.index < end;) {
            out += input.slice(cursor, m.index) + REDACTED_SECRET;
            cursor = bytes.lastIndex;
            end = Math.max(end, cursor);
          }
          out += input.slice(cursor, end);
          if (out) controller.enqueue(Buffer.from(out, "latin1"));
          pending = input.slice(end);
        },
        flush(controller) { if (pending) controller.enqueue(Buffer.from(pending.replace(bytes, REDACTED_SECRET), "latin1")); },
      }));
    },
  });
}

export function createOutboundCredentialMask(headers?: HeadersInit): CredentialMask {
  const secrets = new Set<string>();
  if (headers) new Headers(headers).forEach((value, name) => {
    if (isCredentialName(name)) for (const part of credentialComponents(value)) secrets.add(part);
  });
  return literalMask(secrets);
}

export const physicalCredentialMasks = new WeakMap<Response, CredentialMask>();
/** A nested executor or HTTP fallback has the more specific physical identity. */
export function attachCredentialMask(response: Response, mask: CredentialMask): Response {
  if (!physicalCredentialMasks.has(response)) physicalCredentialMasks.set(response, mask);
  return response;
}
/** Rebuilt wrappers keep the physical identity of the body they relay. */
export function carryCredentialMask(source: Response, target: Response): Response {
  const mask = physicalCredentialMasks.get(source);
  return mask ? attachCredentialMask(target, mask) : target;
}
/** A published head whose body may be swapped later masks every physical body it can relay. */
export function combineCredentialMasks(masks: () => readonly CredentialMask[]): CredentialMask {
  return Object.assign((text: string) => masks().reduce((masked, mask) => mask(masked), text), {
    redirectBody: (body: ReadableStream<Uint8Array>) => masks().reduce((relayed, mask) => mask.redirectBody(relayed), body),
  });
}
export function responseCredentialMask(response: Response, fallbackHeaders?: HeadersInit): CredentialMask {
  return physicalCredentialMasks.get(response) ?? createOutboundCredentialMask(fallbackHeaders);
}

let active = new OutboundCredentialRegistry();

/** The registry fed by the HTTP executor boundary and the Codex WebSocket dial. */
export function outboundCredentials(): OutboundCredentialRegistry {
  return active;
}

/** Swap the active registry for sequential in-file tests; returns the restore function. */
export function setOutboundCredentialRegistryForTests(registry: OutboundCredentialRegistry): () => void {
  const previous = active;
  active = registry;
  return () => { active = previous; };
}
