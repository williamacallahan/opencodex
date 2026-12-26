/** Compare only the ordered input of the physical attempt chosen by the outer request finalizer. */
import { confirmedResponsesEvent } from "../responses/completion";

const MAX_ITEMS = 4096;
const MAX_TRANSCRIPTS = 4096;
const MAX_PENDING = 4096;
const MAX_WIRE_BYTES = 4 * 1024 * 1024;
const RESERVATION_MS = 30 * 60_000;
type PrefixMatch = "match" | "changed" | "shorter" | "uncomparable";
export type OutboundPrefixResult = {
  items?: number; verdict: PrefixMatch | "first" | "truncated"; inbound?: PrefixMatch;
  inboundChange?: string; inboundNonMarkerChange?: string; outboundChange?: string;
  predecessorRequestId?: string;
  codexLbSendId?: string;
};
export interface OutboundPrefixContext { activeAttempt?: { adapter: string }; outboundPrefixTranscript?: string; outboundPrefixSignal?: AbortSignal; inboundPrefix?: InboundPrefix }
interface InputDigest { items: number; digest: string; fields?: symbol }
export interface InboundPrefix { transcript: string; prior?: InputDigest; current?: InputDigest; checkpoint?: string }
interface Prior extends InputDigest { shape: string; truncated: boolean; inbound?: InputDigest }
interface Fingerprint extends Prior { checkpoints: ReadonlyMap<number, string> }
interface Generation { retired?: boolean; live: number; confirmed: number; prior?: Prior & { requestId?: string }; possible: Map<number, number> }
interface Receipt { transcript?: string; generation?: Generation; sequence: number; fingerprint?: Fingerprint; released?: boolean; truncated?: boolean; inspectedItems?: number; expires?: number; idleBucket?: number; client?: OutboundPrefixDelivery; onRelease?: () => void; upstreamCompleted?: boolean; detach?: () => void; bridgeSendNonce?: string; codexLbSendId?: string }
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
function compareInput(sent: InputDigest, prior: InputDigest, checkpoint: string | undefined): PrefixMatch {
  if (sent.items < prior.items) return "shorter";
  if (prior.items === 0) return "match";
  const prefix = sent.items === prior.items ? sent.digest : checkpoint;
  return prefix === undefined ? "uncomparable" : prefix === prior.digest ? "match" : "changed";
}
function compare(sent: Fingerprint, prior?: Prior): OutboundPrefixResult["verdict"] {
  if (sent.truncated || prior?.truncated) return "truncated";
  if (!prior) return "first";
  if (sent.shape !== prior.shape) return "changed";
  return compareInput(sent, prior, sent.checkpoints.get(prior.items));
}
// The object identity is the transcript generation. Recreating an evicted key cannot revive its old receipts.
const history = new Map<string, Generation>();
// Pending sends may replace only pending reservations; they do not touch committed recency.
const active = new Map<string, Generation>();
const leases = new Map<number, Receipt>(); // insertion order is deadline order (monotonic clock, fixed lifetime)
const deliveryByAttempt = new WeakMap<object, OutboundPrefixDelivery>();
const pending = new WeakMap<object, Receipt>();
export type PrefixObservation = ((terminal?: unknown, eventName?: string) => void) & { progress?: () => void; veto?: () => void };
/** Pacing can replace the Response while keeping the same underlying physical send. */
export const outboundPrefixResponses = new WeakMap<Response, PrefixObservation>();
const deadline = (now: number) => Math.ceil(now / 1000) * 1000 + RESERVATION_MS;

function expired(receipt: Receipt, now: number): boolean {
  return receipt.expires !== undefined && (now >= receipt.expires || receipt.client?.idle(now) === true);
}
function observation(receipt: Receipt): PrefixObservation {
  return Object.assign((terminal?: unknown, eventName?: string) => {
    receipt.upstreamCompleted = true;
    const nonce = receipt.bridgeSendNonce;
    if (!nonce || !confirmedResponsesEvent(terminal) || (eventName && eventName !== "response.completed")) return;
    receipt.bridgeSendNonce = undefined;
    if (typeof terminal !== "object" || terminal === null || !("codex_lb_send_receipt" in terminal)) return;
    const marker = terminal.codex_lb_send_receipt;
    if (typeof marker === "string" && marker.length === 65 && marker.startsWith(`${nonce}.`)) {
      const sendId = marker.slice(33);
      if (/^[a-f0-9]{32}$/.test(sendId)) receipt.codexLbSendId = sendId;
    }
  }, { veto: () => releaseOutboundPrefix(receipt), progress: () => {
    if (receipt.released || receipt.expires === undefined) return;
    const now = performance.now();
    if (expired(receipt, now)) { releaseOutboundPrefix(receipt); return; }
    const next = deadline(now);
    if (receipt.expires >= next) return;
    receipt.expires = next; // Refresh at most once per second, only on real body/stream progress.
    leases.delete(receipt.sequence); leases.set(receipt.sequence, receipt);
  } });
}
// A continuation can inherit a deadline earlier than the last insertion. Index by deadline,
// not insertion order. At most MAX_PENDING members; empty seconds hold nothing.
const idleBuckets = new Map<number, Set<Receipt>>();
let nextIdle = Infinity;
function unindexIdle(sent: Receipt): void {
  if (sent.idleBucket === undefined) return;
  const bucket = idleBuckets.get(sent.idleBucket);
  if (bucket?.delete(sent) && !bucket.size) idleBuckets.delete(sent.idleBucket);
  sent.idleBucket = undefined;
  if (!idleBuckets.size) nextIdle = Infinity;
}
function indexIdle(sent: Receipt, due: number, now: number): void {
  if (sent.idleBucket === due || sent.released || due <= now) return;
  unindexIdle(sent);
  const bucket = idleBuckets.get(due) ?? new Set<Receipt>();
  bucket.add(sent); idleBuckets.set(due, bucket); sent.idleBucket = due;
  if (due < nextIdle) { nextIdle = due; scheduleExpiry(now); }
}
let expiry: ReturnType<typeof setTimeout> | undefined, armedUntil = Infinity;
function expire(now: number): void {
  for (const receipt of leases.values()) { if (receipt.expires! > now) break; releaseOutboundPrefix(receipt); }
  if (now < nextIdle) return;
  nextIdle = Infinity;
  for (const [due, bucket] of idleBuckets) {
    if (due > now) { nextIdle = Math.min(nextIdle, due); continue; }
    idleBuckets.delete(due);
    for (const sent of bucket) {
      sent.idleBucket = undefined;
      if (expired(sent, now)) releaseOutboundPrefix(sent); // An outstanding read rearms on progress.
    }
  }
}
function scheduleExpiry(now: number): void {
  const next = leases.values().next().value;
  if (!next) return;
  const due = Math.min(next.expires!, nextIdle);
  if (expiry && armedUntil <= due) return;
  clearTimeout(expiry); armedUntil = due;
  expiry = setTimeout(() => { expiry = undefined; const at = performance.now(); expire(at); scheduleExpiry(at); }, Math.max(1, Math.ceil(due - now)));
  expiry.unref();
}
let sequence = 0;

/** The bridge identity already distinguishes the actual Claude agent, even when a fork shares its parent's cache key. */
export function outboundTranscript(principal: string | undefined, thread: string | undefined, protocol: string, parent?: string): string | undefined {
  return principal && thread ? Bun.SHA256.hash(JSON.stringify([principal, protocol, parent, thread]), "hex") : undefined;
}

/** Record one inbound checkpoint, against the committed physical predecessor at ingress. */
export function captureInboundPrefix(transcript: string, fingerprint: (priorItems: number | undefined, limits: { items: number; bytes: number }) => Pick<InboundPrefix, "current" | "checkpoint">): InboundPrefix {
  const prior = history.get(transcript)?.prior?.inbound;
  return { transcript, prior, ...fingerprint(prior?.items, { items: MAX_ITEMS, bytes: MAX_WIRE_BYTES }) };
}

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

const PROTOCOL_FIELDS = new Set([
  "arguments", "cache_control", "call_id", "content", "data", "encrypted_content", "id", "image_url", "input",
  "is_error", "media_type", "name", "output", "refusal", "role", "signature", "source", "status", "summary", "text",
  "thinking", "tool_use_id", "type",
]);
const MAX_FIELDS = 2048;
const MAX_SNAPSHOTS = 128;
const snapshots = new Map<symbol, string[]>();

/** Capture diagnostic fields from individual, already byte-bounded JSON items. Unknown names and
 * nested payloads contribute to the digest, but never become field paths. */
export class PrefixFieldCapture {
  #rows: string[] = [];
  #remaining = MAX_FIELDS;
  #row: string[] = [];

  get full(): boolean { return this.#remaining <= 0; }

  #field(path: string, tag: string): void {
    this.#remaining--;
    this.#row.push(`${path}=${tag}`);
  }

  #opaque(path: string, text: string, start: number, end: number): void {
    this.#field(path, Bun.SHA256.hash(text.slice(start, end), "hex").slice(0, 24));
  }

  #object(text: string, start: number, end: number, parent: string): boolean {
    let pos = skipSpace(text, start + 1);
    while (text[pos] !== "}") {
      if (this.full || text[pos] !== '"') return false;
      const keyEnd = stringEnd(text, pos);
      if (keyEnd < 0) return false;
      const key = text.slice(pos + 1, keyEnd - 1);
      const colon = skipSpace(text, keyEnd);
      if (text[colon] !== ":") return false;
      const at = skipSpace(text, colon + 1);
      const after = valueEnd(text, at);
      if (after <= at || after >= end) return false;
      const path = parent + (PROTOCOL_FIELDS.has(key) ? key : "other");
      if (!parent && (key === "content" || key === "summary") && text[at] === "[") {
        // An array boundary distinguishes an empty list from an absent field or scalar.
        this.#field(path, "[");
        let block = skipSpace(text, at + 1);
        for (let index = 0; text[block] !== "]"; index++) {
          if (this.full) return false;
          const next = valueEnd(text, block);
          if (next <= block || next >= after) return false;
          const blockPath = `${path}[${index}]`;
          if (text[block] === "{") {
            this.#field(blockPath, "{");
            if (!this.#object(text, block, next, `${blockPath}.`)) return false;
          } else this.#opaque(blockPath, text, block, next);
          block = skipSpace(text, next);
          if (text[block] === "]") break;
          if (text[block] !== ",") return false;
          block = skipSpace(text, block + 1);
        }
      } else this.#opaque(path, text, pos, after);
      pos = skipSpace(text, after);
      if (text[pos] === "}") break;
      if (text[pos] !== ",") return false;
      pos = skipSpace(text, pos + 1);
    }
    return pos === end - 1;
  }

  add(text: string, start: number, end: number): void {
    if (this.full) return;
    this.#row = [];
    if (text[start] === "{") {
      this.#field("item", "{");
      if (!this.#object(text, start, end, "")) { this.#remaining = 0; return; }
    } else this.#opaque("item", text, start, end);
    // One string per complete item keeps the capture compact and lets equal rows skip field parsing.
    this.#rows.push(this.#row.join("\n"));
  }

  retain(): symbol | undefined {
    if (!this.#rows.length) return undefined;
    if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
    const ref = Symbol();
    snapshots.set(ref, this.#rows);
    return ref;
  }
}

const pathOf = (tag: string): string => tag.slice(0, tag.indexOf("="));
const isNotCacheMarker = (tag: string): boolean => !/(^|\.)cache_control=/.test(tag);

/** `none` requires both captures to cover the entire established prefix. */
function firstPrefixField(before: symbol | undefined, after: symbol | undefined, items: number,
  ignoreCacheMarkers = false): string | undefined {
  const prior = before && snapshots.get(before), sent = after && snapshots.get(after);
  if (!prior || !sent) return undefined;
  const count = Math.min(prior.length, sent.length, items);
  for (let index = 0; index < count; index++) {
    if (prior[index] === sent[index]) continue;
    const previous = prior[index]!.split("\n"), current = sent[index]!.split("\n");
    const left = ignoreCacheMarkers ? previous.filter(isNotCacheMarker) : previous;
    const right = ignoreCacheMarkers ? current.filter(isNotCacheMarker) : current;
    for (let field = 0; field < Math.max(left.length, right.length); field++) {
      const a = left[field], b = right[field];
      if (a === b) continue;
      const oldPath = a && pathOf(a), newPath = b && pathOf(b);
      const path = !oldPath ? newPath : !newPath || oldPath === newPath ? oldPath
        : !right.some(tag => tag.startsWith(`${oldPath}=`)) ? oldPath
        : !left.some(tag => tag.startsWith(`${newPath}=`)) ? newPath : "field_order";
      return `${index}.${path}`;
    }
  }
  return count === items ? "none" : undefined;
}

/** Feed the already serialized span through one SHA-256 state. Flush only at possible predecessor
 * ends and at the final item, never per object property. No serialized bytes escape this call. */
function orderedStart(body: string, field: OrderedField): number | undefined {
  const root = field === "request.contents" ? memberStart(body, "request") : 0;
  return root === undefined ? undefined : memberStart(body, field === "request.contents" ? "contents" : field, root);
}
function fingerprintInput(body: string, field: OrderedField, priorItems: number | undefined, inFlight: ReadonlySet<number> | undefined,
  start: number | undefined, fieldCapture?: PrefixFieldCapture): Fingerprint | undefined {
  start ??= orderedStart(body, field);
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
    fieldCapture?.add(body, pos, end);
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
  return { shape: `${field}:${array ? "array" : "string"}`, items, digest: state.digest("hex"), checkpoints, truncated,
    fields: truncated ? undefined : fieldCapture?.retain() };
}

export function captureOutboundPrefix(transcript: string | undefined, body: BodyInit | null | undefined, field: OrderedField | undefined,
  signal?: AbortSignal | null, inbound?: InboundPrefix): Receipt {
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
  const fieldCapture = field === "input" && inbound?.transcript === transcript ? new PrefixFieldCapture() : undefined;
  const fingerprint = fingerprintInput(body, field, generation.prior?.items,
    generation.possible.size ? new Set(generation.possible.values()) : undefined, start, fieldCapture);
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
  leases.delete(receipt.sequence); unindexIdle(receipt); receipt.client = undefined;
  const generation = receipt.generation;
  if (generation) {
    generation.possible.delete(receipt.sequence);
    generation.live--;
    if (!generation.live && receipt.transcript && active.get(receipt.transcript) === generation) active.delete(receipt.transcript);
  }
  receipt.detach?.();
  receipt.detach = undefined;
  receipt.fingerprint = undefined; receipt.generation = undefined; receipt.transcript = undefined;
  receipt.bridgeSendNonce = undefined; receipt.codexLbSendId = undefined;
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

  #idleUntil?: number;
  #encoding?: EncodedPrefixBody;

  idle(now: number): boolean {
    return this.#idleUntil !== undefined && now >= this.#idleUntil && !this.reader?.pending;
  }

  // Dispatch starts the physical clock. Only the final transport, when it exposes its body,
  // starts the client clock. Moving a receipt or choosing another physical leg resets neither.
  publish(): void {
    const now = performance.now();
    this.#idleUntil ??= deadline(now);
    this.syncIdle(now);
  }

  private syncIdle(now: number): void {
    const sent = this.#receipt;
    if (!sent || sent.released) return;
    if (expired(sent, now)) releaseOutboundPrefix(sent);
    else if (this.#idleUntil !== undefined) indexIdle(sent, this.#idleUntil, now);
  }

  watch(sent: Receipt): void {
    if (!sent.generation || sent.released) return;
    this.#receipt = sent; sent.client = this;
    this.syncIdle(performance.now());
  }

  takeReader(attempt?: object): PrefixBodyReader {
    const owner: PrefixBodyReader = {
      pending: false,
      begin: () => {
        if (this.reader !== owner || this.#idleUntil === undefined) return;
        const now = performance.now();
        if (this.idle(now)) this.finish(false); // Also fences the interval between physical sends.
        if (this.#receipt && expired(this.#receipt, now)) releaseOutboundPrefix(this.#receipt);
        owner.pending = true;
      },
      end: consumed => {
        owner.pending = false;
        if (this.reader !== owner || this.#idleUntil === undefined) return;
        const now = performance.now();
        if (consumed) this.#idleUntil = deadline(now);
        this.syncIdle(now);
      },
      finish: completed => {
        if (owner.completed !== undefined) return;
        owner.completed = completed;
        if (!completed || (this.reader === owner && this.#idleUntil !== undefined)) this.finish(completed);
      },
    };
    this.reader = owner;
    if (attempt) {
      deliveryByAttempt.set(attempt, this);
      const sent = pending.get(attempt); if (sent) this.watch(sent);
    }
    return owner;
  }

  encode(materialized: boolean, attempt?: object): EncodedPrefixBody {
    return this.#encoding = new EncodedPrefixBody(this.takeReader(attempt), materialized);
  }

  publishEncoding(ok: boolean): EncodedPrefixBody | undefined {
    if (!ok) this.finish(false);
    else if (this.#encoding) this.publish();
    return this.#encoding;
  }

  finish(completed: boolean): void {
    if (this.delivered !== undefined) return;
    this.delivered = completed;
    this.waiting?.(completed);
    this.waiting = undefined;
  }

  get rejected(): boolean { return this.delivered === false; }

  settle(sent: Receipt, inbound?: InboundPrefix, requestId?: string): OutboundPrefixResult | Promise<OutboundPrefixResult> {
    if (this.delivered !== undefined || !sent.generation || !sent.upstreamCompleted) {
      return settleReceipt(sent, this.delivered === true, inbound, requestId);
    }
    // Abort, expiry, or eviction releases the winning receipt even without a client read.
    this.watch(sent);
    if (sent.released) return settleReceipt(sent, false);
    return new Promise(resolve => {
      this.waiting = completed => { sent.onRelease = undefined; resolve(settleReceipt(sent, completed, inbound, requestId)); };
      sent.onRelease = () => this.finish(false);
    });
  }
}

/** The encoder identifies the successful final frame; the outer response reader acknowledges it.
 * A prebuilt body can instead identify the last byte of its validated output. No frame is reparsed. */
export class EncodedPrefixBody {
  static forStream(context: OutboundPrefixContext & { outboundPrefixDelivery?: OutboundPrefixDelivery }, materialized: boolean) {
    if (!context.outboundPrefixTranscript) return undefined;
    const delivery = context.outboundPrefixDelivery ??= new OutboundPrefixDelivery();
    return delivery.encode(materialized, context.activeAttempt);
  }
  readonly terminal = new WeakSet<Uint8Array>();
  #remaining?: number;

  // The Blob both supplies the final response bytes and gives their exact UTF-8 length. A
  // reader that takes the last byte and cancels instead of asking for EOF still took the terminal.
  body(text: string): Blob {
    const body = new Blob([text]);
    this.#remaining = body.size;
    return body;
  }

  tookTerminal(chunk: Uint8Array): boolean {
    if (this.#remaining === undefined) return this.terminal.has(chunk);
    this.#remaining -= chunk.byteLength;
    return chunk.byteLength > 0 && this.#remaining === 0;
  }

  completeAtEof(): boolean { return this.materialized && (this.#remaining ?? 0) === 0; }
  constructor(readonly reader: PrefixBodyReader, readonly materialized: boolean) {}
}

export function settleOutboundPrefix(attempt: object): OutboundPrefixResult | undefined;
export function settleOutboundPrefix(attempt: object, delivery: OutboundPrefixDelivery | undefined, inbound?: InboundPrefix, requestId?: string): OutboundPrefixResult | Promise<OutboundPrefixResult> | undefined;
export function settleOutboundPrefix(attempt: object, delivery?: OutboundPrefixDelivery, inbound?: InboundPrefix, requestId?: string) {
  const sent = pending.get(attempt);
  if (!sent) return undefined;
  pending.delete(attempt); // The finalizer can discard every other send without discarding this winner.
  return delivery ? delivery.settle(sent, inbound, requestId) : settleReceipt(sent, true, inbound, requestId);
}

/** Only a comparable, confirmed physical winner installs or refreshes committed history. */
function settleReceipt(sent: Receipt, delivered: boolean, inbound?: InboundPrefix, requestId?: string): OutboundPrefixResult {
  const { transcript, generation, fingerprint, codexLbSendId } = sent;
  const valid = delivered && sent.upstreamCompleted && !sent.released && !generation?.retired && sent.expires !== undefined && !expired(sent, performance.now());
  releaseOutboundPrefix(sent);
  if (sent.truncated) return { ...(sent.inspectedItems === undefined ? {} : { items: sent.inspectedItems }), verdict: "truncated" };
  if (!valid || !generation || !transcript || !fingerprint || sent.sequence <= generation.confirmed) {
    return fingerprint ? { items: fingerprint.items, verdict: "uncomparable" } : { verdict: "uncomparable" };
  }
  const prior = generation.prior;
  const { shape, items, digest, truncated, fields } = fingerprint;
  const verdict = compare(fingerprint, prior);
  const bridgeSend = codexLbSendId === undefined ? {} : { codexLbSendId };
  if (verdict === "uncomparable") return { items, verdict, ...bridgeSend };
  const source = inbound?.transcript === transcript ? inbound.current : undefined;
  const inboundVerdict = verdict === "changed" && inbound
    ? source && inbound.prior && inbound.prior === prior?.inbound
      ? compareInput(source, inbound.prior, inbound.checkpoint) : "uncomparable"
    : undefined;
  const matchedSource = inboundVerdict === "changed" ? inbound?.prior : undefined;
  const inboundChange = matchedSource ? firstPrefixField(matchedSource.fields, source?.fields, matchedSource.items) : undefined;
  const inboundNonMarkerChange = matchedSource && inboundChange?.endsWith(".cache_control")
    ? firstPrefixField(matchedSource.fields, source?.fields, matchedSource.items, true) : undefined;
  const outboundChange = verdict === "changed" && prior?.shape === shape
    ? firstPrefixField(prior.fields, fields, prior.items) : undefined;
  if (prior?.fields) snapshots.delete(prior.fields);
  if (prior?.inbound?.fields) snapshots.delete(prior.inbound.fields);
  generation.confirmed = sent.sequence;
  generation.prior = { shape, items, digest, truncated, inbound: source, fields, requestId };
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
  return { items, verdict, ...(inboundVerdict === undefined ? {} : { inbound: inboundVerdict }),
    ...(inboundChange && inboundChange !== "none" ? { inboundChange } : {}),
    ...(inboundNonMarkerChange ? { inboundNonMarkerChange } : {}),
    ...(outboundChange && outboundChange !== "none" ? { outboundChange } : {}),
    ...(prior?.requestId === undefined ? {} : { predecessorRequestId: prior.requestId }), ...bridgeSend };
}

/** One transport invocation can bind only its own admitted send and successful response. */
export class OutboundPrefixExchange {
  private sent?: { attempt: object; receipt: Receipt };
  constructor(private readonly context: OutboundPrefixContext, private readonly bridgeSendNonce?: string) {}

  dispatched(body: BodyInit | null | undefined, target: string, signal?: AbortSignal | null, wire?: "input"): PrefixObservation | undefined {
    const attempt = this.context.activeAttempt;
    if (!attempt || signal?.aborted || this.sent) return;
    const field = wire ?? orderedWireField(attempt.adapter, target);
    const receipt = captureOutboundPrefix(this.context.outboundPrefixTranscript, body, field,
      this.context.outboundPrefixSignal ?? signal, this.context.inboundPrefix);
    if (receipt.generation) receipt.bridgeSendNonce = this.bridgeSendNonce;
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
