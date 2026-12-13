/** Compare only the ordered input of the physical attempt chosen by the outer request finalizer. */
const MAX_ITEMS = 4096;
const MAX_TRANSCRIPTS = 4096;
const MAX_PENDING = 4096;
const MAX_WIRE_BYTES = 4 * 1024 * 1024;
const RESERVATION_MS = 30 * 60_000;
export type OutboundPrefixResult = { items?: number; verdict: "first" | "match" | "changed" | "shorter" | "truncated" | "uncomparable" };
export interface OutboundPrefixContext { activeAttempt?: { adapter: string }; outboundPrefixTranscript?: string; outboundPrefixSignal?: AbortSignal }
interface Prior { shape: string; items: number; digest: string; truncated: boolean }
interface Fingerprint extends Prior { checkpoints: ReadonlyMap<number, string> }
interface Generation { retired?: boolean; live: number; confirmed: number; prior?: Prior; possible: Map<number, number> }
interface Receipt { transcript?: string; generation?: Generation; sequence: number; fingerprint?: Fingerprint; released?: boolean; truncated?: boolean; inspectedItems?: number; expires?: number; idleUntil?: number; client?: OutboundPrefixDelivery; onRelease?: () => void; upstreamCompleted?: boolean; detach?: () => void }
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
// Pending sends may replace only pending reservations; they do not touch committed recency.
const active = new Map<string, Generation>();
const leases = new Map<number, Receipt>(); // insertion order is deadline order (monotonic clock, fixed lifetime)
// Admission/physical activity and downstream demand have independent deadlines. Each queue is
// ordered by its own clock; refreshing the inspector must not move an idle client to the back.
const idleClients = new Map<number, Receipt>();
const deliveryByAttempt = new WeakMap<object, OutboundPrefixDelivery>();
const pending = new WeakMap<object, Receipt>();
export type PrefixObservation = (() => void) & { progress?: () => void; veto?: () => void };
/** Pacing can replace the Response while keeping the same underlying physical send. */
export const outboundPrefixResponses = new WeakMap<Response, PrefixObservation>();
const deadline = (now: number) => Math.ceil(now / 1000) * 1000 + RESERVATION_MS;

function expired(receipt: Receipt, now: number): boolean {
  return receipt.expires !== undefined && (now >= receipt.expires
    || (receipt.idleUntil !== undefined && now >= receipt.idleUntil && !receipt.client?.reader?.pending));
}
function noteClientActivity(sent: Receipt, now: number): void {
  const until = deadline(now);
  if (sent.idleUntil === until) return;
  sent.idleUntil = until;
  idleClients.delete(sent.sequence); idleClients.set(sent.sequence, sent);
}
function observation(receipt: Receipt): PrefixObservation {
  return Object.assign(() => { receipt.upstreamCompleted = true; }, { veto: () => releaseOutboundPrefix(receipt), progress: () => {
    if (receipt.released || receipt.expires === undefined) return;
    const now = performance.now();
    if (expired(receipt, now)) { releaseOutboundPrefix(receipt); return; }
    const next = deadline(now);
    if (receipt.expires >= next) return;
    receipt.expires = next; // Refresh at most once per second, only on real body/stream progress.
    leases.delete(receipt.sequence); leases.set(receipt.sequence, receipt);
  } });
}
let expiry: ReturnType<typeof setTimeout> | undefined;
function expire(now: number): void {
  for (const receipt of leases.values()) { if (receipt.expires! > now) break; releaseOutboundPrefix(receipt); }
  for (const receipt of idleClients.values()) {
    if (receipt.idleUntil! > now) break;
    if (receipt.client?.reader?.pending) idleClients.delete(receipt.sequence);
    else releaseOutboundPrefix(receipt);
  }
}
function scheduleExpiry(now: number): void {
  const next = leases.values().next().value;
  if (expiry || !next) return;
  const due = Math.min(next.expires!, idleClients.values().next().value?.idleUntil ?? Infinity);
  expiry = setTimeout(() => { expiry = undefined; const at = performance.now(); expire(at); scheduleExpiry(at); }, Math.max(1, Math.ceil(due - now)));
  expiry.unref();
}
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
function orderedStart(body: string, field: OrderedField): number | undefined {
  const root = field === "request.contents" ? memberStart(body, "request") : 0;
  return root === undefined ? undefined : memberStart(body, field === "request.contents" ? "contents" : field, root);
}
function fingerprintInput(body: string, field: OrderedField, priorItems: number | undefined, inFlight: ReadonlySet<number> | undefined,
  start: number | undefined = orderedStart(body, field)): Fingerprint | undefined {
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
  if (!field || typeof body !== "string") return { sequence: order };
  // UTF-8 uses at least one byte per code unit and at most three. Only the middle band needs counting.
  let start: number | undefined;
  if (body.length > MAX_WIRE_BYTES || (body.length > MAX_WIRE_BYTES / 3 && Buffer.byteLength(body, "utf8") > MAX_WIRE_BYTES)) {
    // A large suffix (tools, instructions) costs nothing to hash. Limit the search for the
    // member too: do not traverse an unbounded prefix when a provider puts other fields first.
    const located = orderedStart(body.slice(0, MAX_WIRE_BYTES), field);
    if (located === undefined) return { sequence: order, truncated: true };
    const window = body.slice(located, located + MAX_WIRE_BYTES + 1);
    const end = valueEnd(window, 0);
    if (end < 1 || end > MAX_WIRE_BYTES) return { sequence: order, truncated: true };
    body = window.slice(0, end);
    if (end > MAX_WIRE_BYTES / 3 && Buffer.byteLength(body) > MAX_WIRE_BYTES) return { sequence: order, truncated: true };
    start = 0;
  }
  const now = performance.now();
  expire(now);
  const generation: Generation = history.get(transcript) ?? active.get(transcript) ?? { live: 0, confirmed: 0, possible: new Map() };
  const fingerprint = fingerprintInput(body, field, generation.prior?.items, generation.possible.size ? new Set(generation.possible.values()) : undefined, start);
  if (!fingerprint || fingerprint.truncated) return { sequence: order, truncated: fingerprint?.truncated, inspectedItems: fingerprint?.items };
  if (leases.size >= MAX_PENDING) releaseOutboundPrefix(leases.values().next().value!);
  generation.live++;
  active.set(transcript, generation);
  generation.possible.set(order, fingerprint.items);
  const receipt: Receipt = { transcript, generation, sequence: order, fingerprint, expires: deadline(now) };
  leases.set(order, receipt); scheduleExpiry(now);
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
  leases.delete(receipt.sequence); idleClients.delete(receipt.sequence); receipt.client = undefined;
  const generation = receipt.generation;
  if (generation) {
    generation.possible.delete(receipt.sequence);
    generation.live--;
    if (!generation.live && receipt.transcript && active.get(receipt.transcript) === generation) active.delete(receipt.transcript);
  }
  receipt.detach?.();
  receipt.detach = undefined;
  receipt.fingerprint = undefined; receipt.generation = undefined; receipt.transcript = undefined;
  receipt.onRelease?.(); receipt.onRelease = undefined;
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
  deliveryByAttempt.get(attempt)?.watch(receipt);
}

export function transferOutboundPrefix(from: object, to: object): void {
  const receipt = pending.get(from);
  if (receipt) { pending.delete(from); bindOutboundPrefix(to, receipt); }
}

/** Freeze the receipt identity before consuming a response; a late terminal must not confirm a retry. */
export function upstreamPrefixTerminal(attempt: object | undefined): PrefixObservation | undefined {
  const receipt = attempt && pending.get(attempt);
  return receipt?.generation ? observation(receipt) : undefined;
}

export function confirmedResponsesJson(payload: unknown): boolean {
  return !!payload && typeof payload === "object" && "status" in payload && payload.status === "completed"
    && "output" in payload && Array.isArray(payload.output) && !("error" in payload && payload.error);
}
export function confirmedResponsesEvent(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || !("type" in payload) || payload.type !== "response.completed") return false;
  if (!("response" in payload)) return true;
  const response = payload.response;
  return !!response && typeof response === "object" && !("error" in response && response.error)
    && (!("status" in response) || response.status === "completed");
}

/** One consumer of rendered bytes. Only the current outer reader can acknowledge client success. */
export interface PrefixBodyReader {
  pending: boolean;
  completed?: boolean;
  begin(): void;
  end(consumed: boolean): void;
  finish(completed: boolean): void;
}

/** The client relay and the origin inspector may finish in either order. Only the prefix verdict waits. */
export class OutboundPrefixDelivery {
  reader?: PrefixBodyReader;
  #receipt?: Receipt;
  private delivered?: boolean;
  private waiting?: (completed: boolean) => void;

  watch(sent: Receipt): void {
    if (!sent.generation || sent.released) return;
    const now = performance.now();
    if (expired(sent, now)) { releaseOutboundPrefix(sent); return; }
    this.#receipt = sent; sent.client = this;
    if (sent.idleUntil === undefined) noteClientActivity(sent, now);
  }

  takeReader(attempt?: object): PrefixBodyReader {
    const owner: PrefixBodyReader = {
      pending: false,
      begin: () => {
        if (this.reader !== owner) return; // A preflight read is not downstream demand.
        const sent = this.#receipt;
        if (sent && !sent.released && expired(sent, performance.now())) releaseOutboundPrefix(sent);
        owner.pending = true;
      },
      end: consumed => {
        owner.pending = false;
        const sent = this.#receipt;
        if (this.reader !== owner || !sent || sent.released) return;
        const now = performance.now();
        // The read was outstanding until this point. Consuming bytes refreshes only client
        // activity; even a real client read cannot extend the physical deadline.
        if (consumed && sent.expires! > now) noteClientActivity(sent, now);
        if (expired(sent, now)) releaseOutboundPrefix(sent);
      },
      finish: completed => {
        if (owner.completed !== undefined) return;
        owner.completed = completed;
        if (!completed || this.reader === owner) this.finish(completed);
      },
    };
    this.reader = owner;
    if (attempt) {
      deliveryByAttempt.set(attempt, this);
      const sent = pending.get(attempt); if (sent) this.watch(sent);
    }
    return owner;
  }

  finish(completed: boolean): void {
    if (this.delivered !== undefined) return;
    this.delivered = completed;
    this.waiting?.(completed);
    this.waiting = undefined;
  }

  settle(sent: Receipt): OutboundPrefixResult | Promise<OutboundPrefixResult> {
    if (this.delivered !== undefined || !sent.generation || !sent.upstreamCompleted) {
      return settleReceipt(sent, this.delivered === true);
    }
    // The winning receipt still belongs to the bounded lease table. Abort, expiry, or eviction
    // releases this wait even if nobody ever reads or cancels the client stream.
    return new Promise(resolve => {
      this.waiting = completed => { sent.onRelease = undefined; resolve(settleReceipt(sent, completed)); };
      sent.onRelease = () => this.finish(false);
    });
  }
}

export function settleOutboundPrefix(attempt: object): OutboundPrefixResult | undefined;
export function settleOutboundPrefix(attempt: object, delivery: OutboundPrefixDelivery | undefined): OutboundPrefixResult | Promise<OutboundPrefixResult> | undefined;
export function settleOutboundPrefix(attempt: object, delivery?: OutboundPrefixDelivery) {
  const sent = pending.get(attempt);
  if (!sent) return undefined;
  pending.delete(attempt); // The finalizer can discard every other send without discarding this winner.
  return delivery ? delivery.settle(sent) : settleReceipt(sent, true);
}

/** Only a comparable, confirmed physical winner installs or refreshes committed history. */
function settleReceipt(sent: Receipt, delivered: boolean): OutboundPrefixResult {
  const { transcript, generation, fingerprint } = sent;
  const valid = delivered && sent.upstreamCompleted && !sent.released && !generation?.retired && sent.expires !== undefined && !expired(sent, performance.now());
  releaseOutboundPrefix(sent);
  if (sent.truncated) return { ...(sent.inspectedItems === undefined ? {} : { items: sent.inspectedItems }), verdict: "truncated" };
  if (!valid || !generation || !transcript || !fingerprint || sent.sequence <= generation.confirmed) {
    return fingerprint ? { items: fingerprint.items, verdict: "uncomparable" } : { verdict: "uncomparable" };
  }
  const prior = generation.prior;
  const { shape, items, digest, truncated } = fingerprint;
  const verdict = compare(fingerprint, prior);
  if (verdict === "uncomparable") return { items, verdict };
  generation.confirmed = sent.sequence;
  generation.prior = { shape, items, digest, truncated };
  history.delete(transcript); history.set(transcript, generation);
  if (history.size > MAX_TRANSCRIPTS) {
    const [key, retired] = history.entries().next().value!;
    history.delete(key); retired.retired = true; retired.prior = undefined;
    for (const order of retired.possible.keys()) { const lease = leases.get(order); if (lease) releaseOutboundPrefix(lease); }
    if (active.get(key) === retired) active.delete(key);
  }
  for (const order of generation.possible.keys()) {
    if (order > sent.sequence) break;
    const lease = leases.get(order); if (lease) releaseOutboundPrefix(lease);
  }
  return { items, verdict };
}

/** One transport invocation can bind only its own admitted send and successful response. */
export class OutboundPrefixExchange {
  private sent?: { attempt: object; receipt: Receipt };
  constructor(private readonly context: OutboundPrefixContext) {}

  dispatched(body: BodyInit | null | undefined, target: string, signal?: AbortSignal | null, wire?: "input"): PrefixObservation | undefined {
    const attempt = this.context.activeAttempt;
    if (!attempt || signal?.aborted || this.sent) return;
    const field = wire ?? orderedWireField(attempt.adapter, target);
    const receipt = captureOutboundPrefix(this.context.outboundPrefixTranscript, body, field, this.context.outboundPrefixSignal ?? signal);
    this.sent = { attempt, receipt };
    return observation(receipt);
  }

  async response(send: () => Promise<Response>, ownsResponse?: (response: Response) => boolean): Promise<Response> {
    try {
      const response = await send();
      if (this.sent && response.ok && (!ownsResponse || ownsResponse(response))) {
        bindOutboundPrefix(this.sent.attempt, this.sent.receipt);
        if (this.sent.receipt.generation && !this.sent.receipt.released) outboundPrefixResponses.set(response, observation(this.sent.receipt));
        this.sent = undefined;
      }
      return response;
    } finally {
      if (this.sent) releaseOutboundPrefix(this.sent.receipt);
      this.sent = undefined;
    }
  }
}
