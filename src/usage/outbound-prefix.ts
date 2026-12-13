/** Compare only the ordered input of the physical attempt chosen by the outer request finalizer. */
const MAX_ITEMS = 4096;
const MAX_TRANSCRIPTS = 4096;
export type OutboundPrefixResult = { items?: number; verdict: "first" | "match" | "changed" | "shorter" | "truncated" | "uncomparable" };
export interface OutboundPrefixContext { activeAttempt?: { adapter: string }; outboundPrefixTranscript?: string; outboundPrefixSignal?: AbortSignal }
interface Prior { shape: string; items: number; digest: string; truncated: boolean }
interface Fingerprint extends Prior { checkpoints: ReadonlyMap<number, string> }
interface Generation { live: number; confirmed: number; prior?: Prior; possible: Map<number, number> }
interface Receipt { transcript?: string; generation?: Generation; sequence: number; fingerprint?: Fingerprint; released?: boolean; detach?: () => void }
export type OrderedField = "input" | "messages" | "contents" | "request.contents";

/** Use the actual adapter recorded at dispatch, not a field that happens to exist in an envelope. */
export function orderedWireField(adapter: string, url: string): OrderedField | undefined {
  switch (adapter) {
    case "openai-responses": case "azure": case "azure-openai": return "input";
    case "openai-chat": case "anthropic": case "ollama-native": case "workbuddy-ai": case "mimo-free": case "dsh-account": return "messages";
    case "google": {
      const path = url.split(/[?#]/, 1)[0]!;
      if (!/:(?:streamGenerateContent|generateContent)$/.test(path)) return undefined;
      return path.includes("/v1internal:") ? "request.contents" : "contents";
    }
    default: return undefined;
  }
}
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
// The object identity is the transcript generation. Recreating an evicted key cannot revive its old receipts.
const history = new Map<string, Generation>();
const pending = new WeakMap<object, Receipt>();
let sequence = 0;

/** The bridge identity already distinguishes the actual Claude agent, even when a fork shares its parent's cache key. */
export function outboundTranscript(principal: string | undefined, thread: string | undefined, protocol: string, parent?: string): string | undefined {
  return principal && thread ? Bun.SHA256.hash(JSON.stringify([principal, protocol, parent, thread]), "hex") : undefined;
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
function memberStart(text: string, name: string, start = 0): number | undefined {
  let pos = skipSpace(text, start);
  if (text[pos++] !== "{") return undefined;
  for (;;) {
    pos = skipSpace(text, pos);
    if (text[pos] !== '"') return undefined;
    const end = stringEnd(text, pos);
    if (end < 0) return undefined;
    const field = text.slice(pos + 1, end - 1);
    pos = skipSpace(text, end);
    if (text[pos++] !== ":") return undefined;
    pos = skipSpace(text, pos);
    if (field === name) return pos;
    pos = valueEnd(text, pos);
    if (pos < 0) return undefined;
    pos = skipSpace(text, pos);
    if (text[pos++] !== ",") return undefined;
  }
}

/** Feed the already serialized span through one SHA-256 state. Flush only at possible predecessor
 * ends and at the final item, never per object property. No serialized bytes escape this call. */
function fingerprintInput(body: string, field: OrderedField, priorItems: number | undefined, inFlight: ReadonlySet<number> | undefined): Fingerprint | undefined {
  const root = field === "request.contents" ? memberStart(body, "request") : 0;
  const start = root === undefined ? undefined : memberStart(body, field === "request.contents" ? "contents" : field, root);
  if (start === undefined) return undefined;
  let pos = start;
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
    if (items === priorItems || inFlight?.has(items)) {
      state.update(body.slice(from, end));
      from = end;
      checkpoints.set(items, state.copy().digest("hex"));
    }
  }
  const truncated = array && items === MAX_ITEMS && body[pos] !== "]";
  state.update(body.slice(from, end));
  return { shape: `${field}:${array ? "array" : "string"}`, items, digest: state.digest("hex"), checkpoints, truncated };
}

export function captureOutboundPrefix(transcript: string | undefined, body: BodyInit | null | undefined, field: OrderedField | undefined, signal?: AbortSignal | null): Receipt {
  const order = ++sequence;
  if (!transcript || signal?.aborted) return { sequence: order, released: signal?.aborted };
  const generation: Generation = history.get(transcript) ?? { live: 0, confirmed: 0, possible: new Map() };
  generation.live++;
  // Rejection/cancel removes a reservation by send id, so another concurrent send of the same size survives.
  const fingerprint = field && typeof body === "string" ? fingerprintInput(body, field, generation.prior?.items,
    generation.possible.size ? new Set(generation.possible.values()) : undefined) : undefined;
  if (fingerprint && !fingerprint.truncated && fingerprint.items > 0) {
    generation.possible.set(order, fingerprint.items);
    if (generation.possible.size > MAX_ITEMS) generation.possible.delete(generation.possible.keys().next().value!);
  }
  history.delete(transcript);
  history.set(transcript, generation);
  if (history.size > MAX_TRANSCRIPTS) {
    const [expired, retired] = history.entries().next().value!;
    history.delete(expired);
    retired.possible.clear();
    retired.prior = undefined;
  }
  const receipt: Receipt = { transcript, generation, sequence: order, fingerprint };
  if (signal) {
    const cancel = () => releaseOutboundPrefix(receipt);
    signal.addEventListener("abort", cancel, { once: true });
    receipt.detach = () => signal.removeEventListener("abort", cancel);
  }
  return receipt;
}

export function releaseOutboundPrefix(receipt: Receipt): void {
  if (receipt.released) return;
  receipt.released = true;
  const generation = receipt.generation;
  if (generation) {
    generation.possible.delete(receipt.sequence);
    generation.live--;
    if (!generation.live && !generation.confirmed && receipt.transcript && history.get(receipt.transcript) === generation) history.delete(receipt.transcript);
  }
  receipt.detach?.();
  receipt.detach = undefined;
}

export function discardOutboundPrefix(attempt: object): void {
  const previous = pending.get(attempt);
  if (previous) releaseOutboundPrefix(previous);
  pending.delete(attempt);
}

export function bindOutboundPrefix(attempt: object, receipt: Receipt): void {
  const previous = pending.get(attempt);
  if (previous === receipt) return;
  if (receipt.released || (previous && previous.sequence > receipt.sequence)) { releaseOutboundPrefix(receipt); return; }
  discardOutboundPrefix(attempt);
  pending.set(attempt, receipt);
}

export function transferOutboundPrefix(from: object, to: object): void {
  const receipt = pending.get(from);
  if (receipt) { pending.delete(from); bindOutboundPrefix(to, receipt); }
}

/** Only the finalizer's confirmed winner installs a predecessor. */
export function settleOutboundPrefix(attempt: object): OutboundPrefixResult | undefined {
  const sent = pending.get(attempt);
  if (!sent) return undefined;
  const { transcript, generation, fingerprint } = sent;
  const current = !sent.released && transcript && generation && history.get(transcript) === generation && sent.sequence > generation.confirmed;
  if (!current || !generation || !transcript) {
    discardOutboundPrefix(attempt);
    return fingerprint ? { items: fingerprint.items, verdict: "uncomparable" } : { verdict: "uncomparable" };
  }
  const prior = generation.prior;
  generation.confirmed = sent.sequence;
  discardOutboundPrefix(attempt);
  history.delete(transcript); history.set(transcript, generation);
  // Older unresolved sends can no longer win, even if a newer request is still outstanding.
  for (const order of generation.possible.keys()) { if (order > sent.sequence) break; generation.possible.delete(order); }
  if (!fingerprint) { generation.prior = undefined; return { verdict: "uncomparable" }; }
  const { shape, items, digest, truncated } = fingerprint;
  generation.prior = { shape, items, digest, truncated };
  return { items, verdict: compare(fingerprint, prior) };
}

/** One transport invocation can bind only its own admitted send and successful response. */
export class OutboundPrefixExchange {
  private sent?: { attempt: object; receipt: Receipt };
  constructor(private readonly context: OutboundPrefixContext) {}

  dispatched(body: BodyInit | null | undefined, target: string, signal?: AbortSignal | null, wire?: "input"): void {
    const attempt = this.context.activeAttempt;
    if (!attempt || signal?.aborted || this.sent) return;
    const field = wire ?? orderedWireField(attempt.adapter, target);
    this.sent = { attempt, receipt: captureOutboundPrefix(this.context.outboundPrefixTranscript, body, field, this.context.outboundPrefixSignal ?? signal) };
  }

  async response(send: () => Promise<Response>, ownsResponse?: (response: Response) => boolean): Promise<Response> {
    try {
      const response = await send();
      if (this.sent && response.ok && (!ownsResponse || ownsResponse(response))) {
        bindOutboundPrefix(this.sent.attempt, this.sent.receipt);
        this.sent = undefined;
      }
      return response;
    } finally {
      if (this.sent) releaseOutboundPrefix(this.sent.receipt);
      this.sent = undefined;
    }
  }
}
