/** Compare only the ordered input of the physical attempt chosen by the outer request finalizer. */
const MAX_ITEMS = 4096;
const MAX_TRANSCRIPTS = 4096;
export type OutboundPrefixResult = { items?: number; verdict: "first" | "match" | "changed" | "shorter" | "truncated" | "uncomparable" };
export interface OutboundPrefixContext { activeAttempt?: object; outboundPrefixTranscript?: string }
interface Prior { shape: string; items: number; digest: string; truncated: boolean }
interface Fingerprint extends Prior { checkpoints: ReadonlyMap<number, string> }
interface Receipt { transcript?: string; sequence: number; fingerprint?: Fingerprint }
function compare(sent: Fingerprint, prior?: Prior): OutboundPrefixResult["verdict"] {
  if (sent.truncated || prior?.truncated) return "truncated";
  if (!prior) return "first";
  if (sent.shape !== prior.shape) return "changed";
  if (sent.items < prior.items) return "shorter";
  if (prior.items === 0) return "match";
  const prefix = sent.items === prior.items ? sent.digest : sent.checkpoints.get(prior.items);
  if (prefix === undefined) return "uncomparable"; // Predecessor was not tracked across an eviction.
  return prefix === prior.digest ? "match" : "changed";
}
// Only sizes, not histories: any earlier in-flight send can still become the immediate predecessor.
// At most MAX_ITEMS distinct nonzero checkpoints per transcript; the newest winner releases them all.
const unsettled = new Map<string, { latest: number; counts: Uint8Array }>();
const history = new Map<string, { sequence: number; prior?: Prior }>();
const pending = new WeakMap<object, Receipt>();
let sequence = 0;

/** The bridge identity already distinguishes the actual Claude agent, even when a fork shares its parent's cache key. */
export function outboundTranscript(principal: string | undefined, thread: string | undefined, protocol: string): string | undefined {
  return principal && thread ? Bun.SHA256.hash(JSON.stringify([principal, protocol, thread]), "hex") : undefined;
}

// Called on serialized JSON, not on untrusted inbound JSON. Jump over strings natively: a tool result
// can be megabytes, and quotes, brackets and nested fields inside it are not item boundaries.
function stringEnd(text: string, start: number): number {
  for (let i = start + 1; ; ) {
    const quote = text.indexOf('"', i);
    if (quote < 0) return -1;
    let back = quote;
    while (text.charCodeAt(back - 1) === 92) back--;
    if ((quote - back) % 2 === 0) return quote + 1;
    i = quote + 1;
  }
}
function skipSpace(text: string, pos: number): number {
  while (text.charCodeAt(pos) <= 32) pos++;
  return pos;
}
function valueEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      i = stringEnd(text, i) - 1;
      if (i < 0) return -1;
      if (depth === 0) return i + 1;
    } else if (c === 91 || c === 123) depth++;
    else if (c === 93 || c === 125) {
      if (depth === 0) return i;
      if (--depth === 0) return i + 1;
    } else if (!depth && (c === 44 || c <= 32)) return i;
  }
  return -1;
}
function inputStart(text: string, afterComma?: number): { pos: number; field: string } | undefined {
  let pos = afterComma ?? skipSpace(text, 0);
  if (afterComma === undefined && text[pos++] !== "{") return undefined;
  for (;;) {
    pos = skipSpace(text, pos);
    if (text[pos] !== '"') return undefined;
    const end = stringEnd(text, pos);
    if (end < 0) return undefined;
    const field = text.slice(pos + 1, end - 1);
    pos = skipSpace(text, end);
    if (text[pos++] !== ":") return undefined;
    pos = skipSpace(text, pos);
    if (field === "input" || field === "messages") return { pos, field };
    pos = valueEnd(text, pos);
    if (pos < 0) return undefined;
    pos = skipSpace(text, pos);
    if (text[pos++] !== ",") return undefined;
  }
}

/** Feed the already serialized span through one SHA-256 state. Flush only at possible predecessor
 * ends and at the final item, never per object property. No serialized bytes escape this call. */
function fingerprintInput(body: string, priorItems?: number, inFlight?: Uint8Array): Fingerprint | undefined {
  const input = inputStart(body);
  if (!input) return undefined;
  let { pos } = input;
  const array = body[pos] === "[";
  if (!array && body[pos] !== '"') return undefined;
  if (array) pos = skipSpace(body, pos + 1);
  const state = new Bun.CryptoHasher("sha256");
  const checkpoints = new Map<number, string>();
  let items = 0, from = pos, end = pos;
  while (!array || body[pos] !== "]") {
    if (items === MAX_ITEMS) break;
    end = valueEnd(body, pos);
    if (end <= pos) return undefined;
    items++;
    if (!array) break;
    pos = skipSpace(body, end);
    if (body[pos] === "]") break;
    if (body[pos++] !== ",") return undefined;
    pos = skipSpace(body, pos);
    const bit = items - 1;
    if (items === priorItems || ((inFlight?.[bit >>> 3] ?? 0) & (1 << (bit & 7))) !== 0) {
      state.update(body.slice(from, end));
      from = end;
      checkpoints.set(items, state.copy().digest("hex"));
    }
  }
  const truncated = array && items === MAX_ITEMS && body[pos] !== "]";
  // Never let a second top-level ordered field silently choose the wrong protocol's evidence.
  const tail = skipSpace(body, array ? pos + 1 : end);
  if (!truncated && body[tail] === "," && inputStart(body, tail + 1)) return undefined;
  state.update(body.slice(from, end));
  return { shape: `${input.field}:${array ? "array" : "string"}`, items, digest: state.digest("hex"), checkpoints, truncated };
}

export function captureOutboundPrefix(transcript: string | undefined, body: BodyInit | null | undefined): Receipt {
  const order = ++sequence;
  if (!transcript) return { sequence: order };
  const existing = unsettled.get(transcript);
  const fingerprint = typeof body === "string" ? fingerprintInput(body, history.get(transcript)?.prior?.items, existing?.counts) : undefined;
  const outstanding = existing ?? { latest: order, counts: new Uint8Array(Math.ceil(MAX_ITEMS / 8)) };
  if (fingerprint && !fingerprint.truncated && fingerprint.items > 0) {
    const bit = fingerprint.items - 1;
    outstanding.counts[bit >>> 3] |= 1 << (bit & 7);
  }
  outstanding.latest = order;
  unsettled.delete(transcript);
  unsettled.set(transcript, outstanding);
  if (unsettled.size > MAX_TRANSCRIPTS) unsettled.delete(unsettled.keys().next().value!);
  return { transcript, sequence: order, fingerprint };
}

export function bindOutboundPrefix(attempt: object, receipt: Receipt): void {
  pending.set(attempt, receipt);
}

export function transferOutboundPrefix(from: object, to: object): void {
  const receipt = pending.get(from);
  if (receipt !== undefined) { pending.set(to, receipt); pending.delete(from); }
}

/** Consuming only the winner prevents retries, combo parents, and repeated finalization from advancing history. */
export function settleOutboundPrefix(attempt: object): OutboundPrefixResult | undefined {
  const sent = pending.get(attempt);
  pending.delete(attempt);
  if (sent === undefined) return undefined;
  const { transcript, sequence, fingerprint } = sent;
  if (!transcript) return { verdict: "uncomparable" };
  if (unsettled.get(transcript)?.latest === sequence) unsettled.delete(transcript);
  const previous = history.get(transcript);
  if (previous && previous.sequence > sequence) return { items: fingerprint?.items, verdict: "uncomparable" };
  let result: OutboundPrefixResult = { verdict: "uncomparable" };
  let next: Prior | undefined;
  if (fingerprint) {
    const { shape, items, digest, truncated } = fingerprint;
    next = { shape, items, digest, truncated };
    result = { items, verdict: compare(fingerprint, previous?.prior) };
  }
  history.delete(transcript);
  history.set(transcript, { sequence, prior: next }); // An unreadable successful send breaks consecutiveness.
  if (history.size > MAX_TRANSCRIPTS) history.delete(history.keys().next().value!);
  return result;
}
