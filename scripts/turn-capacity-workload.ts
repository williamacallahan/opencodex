import { setTimeout as delay } from "node:timers/promises";

export const HOST = "127.0.0.1";
export const PROVIDER = "capacity-fixture";
export const MODEL = "fixture-model";
export const ADMISSION = "capacity-synthetic-admission";
export const UPSTREAM_KEY = "capacity-synthetic-upstream";
export const TURN_ID_HEADER = "x-client-request-id";
export const MAX_EXTERNAL_MEMORY_BYTES = 4 * 1024 ** 3;
export const SAMPLE_INTERVAL_MS = 250;

export type MemorySample = {
  elapsedMs: number; receivedMs: number; sampleId: number | null; proxyRssBytes: number; proxyCpuUserUs: number; proxyCpuSystemUs: number;
  driverAndFixtureRssBytes: number; turns: number; observedBytes: number; reservedBytes: number; preparationBytes: number;
};

export function coverage(samples: MemorySample[], start: number, end: number) {
  let previous = start;
  let maxGapMs = 0;
  let inWindowSamples = 0;
  for (const sample of samples) {
    if (sample.sampleId !== null || sample.elapsedMs < start || sample.elapsedMs >= end) continue;
    maxGapMs = Math.max(maxGapMs, sample.elapsedMs - previous);
    previous = sample.elapsedMs;
    inWindowSamples++;
  }
  maxGapMs = Math.max(maxGapMs, end - previous);
  return { inWindowSamples, maxGapMs, covered: inWindowSamples > 0 && maxGapMs <= 4 * SAMPLE_INTERVAL_MS };
}

export function externalMemoryLimit(): number | null {
  const bytes = process.platform === "linux" ? process.constrainedMemory() : 0;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}
export const MAX_IN_FLIGHT = 2048;
export const LOAD_MS = 60_000;
export const TURN_TIMEOUT_MS = 55_000;
export const SMOKE_TURN_TIMEOUT_MS = 10_000;

export const trialRates = { "10x": 826, "20x": 1652, "25x": 2065, "100x": 8258 } as const;
export type Mode = "smoke" | "pilot" | keyof typeof trialRates;
export function isMode(mode: string | undefined): mode is Mode {
  return mode === "smoke" || mode === "pilot" || (mode !== undefined && Object.hasOwn(trialRates, mode));
}
export function nominalRpm(mode: Exclude<Mode, "smoke">): number {
  return trialRates[mode === "pilot" ? "10x" : mode];
}
export const PILOT_MS = 8000;
export type Pattern = "steady" | "burst";
export type PayloadShape = "calibration" | "full-size";
export type Route = "messages" | "responses" | "count";
type Encoding = "identity" | "gzip" | "zstd";

// Scenario durations model occupancy, not just the delay to response headers.
const STREAMS = {
  quick: { firstMs: 400, doneMs: 2400, deltas: 8 },
  normal: { firstMs: 3300, doneMs: 6500, deltas: 16 },
  slow: { firstMs: 5500, doneMs: 10800, deltas: 24 },
  tail: { firstMs: 11600, doneMs: 42000, deltas: 60 },
  cancel: { firstMs: 550, doneMs: 15000, deltas: 2 },
  http429: { firstMs: 0, doneMs: 0, deltas: 0 },
  streamError: { firstMs: 500, doneMs: 1800, deltas: 2 },
} as const;
export type Behavior = keyof typeof STREAMS;
export type Scenario = { route: Route; behavior: Behavior; size: number; encoding: Encoding; slowUpload: boolean };
type Arrival = { offsetMs: number; scenario: Scenario };

const smokeCases: readonly Scenario[] = [
  { route: "messages", behavior: "quick", size: 1, encoding: "gzip", slowUpload: false },
  { route: "responses", behavior: "quick", size: 1, encoding: "zstd", slowUpload: false },
  { route: "count", behavior: "quick", size: 0, encoding: "identity", slowUpload: false },
  { route: "messages", behavior: "tail", size: 4, encoding: "gzip", slowUpload: true },
  { route: "responses", behavior: "cancel", size: 0, encoding: "zstd", slowUpload: false },
  { route: "responses", behavior: "http429", size: 0, encoding: "identity", slowUpload: false },
  { route: "messages", behavior: "streamError", size: 1, encoding: "gzip", slowUpload: false },
];
export const preflight = smokeCases.slice(0, 2);

export function arrivals(mode: Mode, pattern: Pattern): Arrival[] {
  if (mode === "smoke") return smokeCases.map((scenario, index) => ({ offsetMs: index < 3 ? index * 80 : 300, scenario }));
  const rpm = nominalRpm(mode);
  const offered = mode === "pilot" ? Math.floor(PILOT_MS * rpm / LOAD_MS) : rpm;
  let seed = 0x172b3e91;
  const draw = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  return Array.from({ length: offered }, (_, index) => {
    const routeDraw = draw();
    const durationDraw = draw();
    const sizeDraw = draw();
    const encodingDraw = draw();
    const uploadDraw = draw();
    // Ledger: 6,271 Messages (6,253 timed plus 18 untimed) and 2,326 control among 9,909.
    let route: Route = routeDraw < 6271 / 9909 ? "messages" : routeDraw < 8597 / 9909 ? "count" : "responses";
    let behavior: Behavior = durationDraw < 0.22 ? "quick" : durationDraw < 0.61 ? "normal" : durationDraw < 0.89 ? "slow" : "tail";
    if (index % 997 === 11) { behavior = "cancel"; route = "responses"; }
    if (index % 1999 === 23) { behavior = "http429"; route = "responses"; }
    if (index % 1999 === 47) { behavior = "streamError"; route = "messages"; }
    const size = sizeDraw < 0.27 ? 0 : route === "count" || sizeDraw < 0.76 ? 1 : sizeDraw < 0.97 ? 2 : 3;
    const encoding = encodingDraw < 0.03 ? "identity" : route === "responses" ? "zstd" : "gzip";
    const offsetMs = index * LOAD_MS / rpm;
    return {
      // Compress four seconds into one arrival instant without changing offered volume.
      offsetMs: pattern === "burst" && offsetMs >= 30000 && offsetMs < 34000 ? 30000 : offsetMs,
      scenario: { route, behavior, size, encoding, slowUpload: uploadDraw < 0.055 },
    };
  });
}

export const PATHS = {
  messages: "/v1/messages",
  responses: "/v1/responses",
  count: "/v1/messages/count_tokens",
} as const satisfies { [Endpoint in Route]: string };

const encoder = new TextEncoder();
const vocabulary = "function return select export retries stream worker delayed state document request graph browser client update handler result queue current active buffered event payload response await reference input default record patch console schema token async history chunk buffer errors verification terminal complete latency window budget journal admission route config text key value member checks completion timer sample process token task".split(" ");

function historyText(targetBytes: number): string {
  let state = 20830198;
  let bytes = 0;
  const lines: string[] = [];
  while (bytes < targetBytes) {
    const words: string[] = [];
    for (let index = 0; index < 40; index++) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      // Mixed log-like prose and varying synthetic identifiers, not runs of a single char.
      const word = index % 7 === 0 ? state.toString(36) : vocabulary[(state >>> 16) % vocabulary.length];
      words.push(word);
      bytes += word.length + 1;
    }
    lines.push(words.join(" "));
  }
  return lines.join("\n");
}

export type Payload = { bytes: Uint8Array<ArrayBuffer>; decodedBytes: number };

export function preparePayloads(scenarios: readonly Scenario[], shape: PayloadShape): (scenario: Scenario) => Payload {
  const mib = 1024 * 1024;
  const small = [2048, 32 * 1024, 128 * 1024, 384 * 1024, 4.25 * mib];
  const full = [2048, 1.5 * mib, 6.5 * mib, 8 * mib];
  const history = new Map<number, string>();
  const prepared = new Map<string, Payload>();
  const key = ({ route, behavior, size, encoding }: Scenario) => `${route}/${route === "count" ? "control" : behavior}/${size}/${encoding}`;
  for (const scenario of scenarios) {
    const { route, behavior, size, encoding } = scenario;
    const cacheKey = key(scenario);
    if (prepared.has(cacheKey)) continue;
    const bytesOfHistory = (shape === "full-size" && route !== "count" ? full : small)[size];
    let log = history.get(bytesOfHistory);
    if (log === undefined) {
      log = historyText(bytesOfHistory);
      history.set(bytesOfHistory, log);
    }
    const pivot = Math.floor(log.length / 3);
    const model = `${PROVIDER}/${MODEL}`;
    const userMarker = `capacity-case:${route === "count" ? "control" : behavior}; summarize the fixture update.`;
    const instruction = "Review the synthetic change log and report its possible effects. Do not invoke tools.";
    const turns = [
      { role: "user", content: userMarker + "\n" + log.slice(0, pivot) },
      { role: "assistant", content: "I will check the request flow and the results." },
      { role: "user", content: log.slice(pivot) + "\nReport the outcome." },
    ];
    const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };
    const tool = { name: "read_fixture", description: "Read a synthetic change log" };
    const payload = route === "responses"
      ? { model, instructions: instruction, input: turns, stream: true, tools: [{ type: "function", ...tool, parameters: schema }] }
      : { model, system: instruction, messages: turns, max_tokens: 2048, stream: route !== "count", tools: [{ ...tool, input_schema: schema }] };
    const plain = encoder.encode(JSON.stringify(payload));
    const bytes = encoding === "gzip" ? Bun.gzipSync(plain) : encoding === "zstd" ? Bun.zstdCompressSync(plain) : plain;
    prepared.set(cacheKey, { bytes: Uint8Array.from(bytes), decodedBytes: plain.byteLength });
  }
  return scenario => {
    const payload = prepared.get(key(scenario));
    if (!payload) throw new Error("Payload was not prepared before the measurement window");
    return payload;
  };
}

async function fixtureBehavior(request: Request): Promise<Behavior | undefined> {
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let prefix = "";
  let marker: string | undefined;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      // Once the marker is known, drain without retaining or decoding the synthetic history.
      if (marker !== undefined) continue;
      const next = prefix + decoder.decode(chunk.value, { stream: true });
      marker = /capacity-case:([a-zA-Z0-9]+);/.exec(next)?.[1];
      prefix = next.slice(-96);
    }
    return marker && Object.hasOwn(STREAMS, marker) ? marker as Behavior : undefined;
  } finally {
    reader.releaseLock();
  }
}

export const TURN_ID_PREFIX = "capacity-turn-";
export const ANSWER_DELTA = "The synthetic request finished this step without external inference. ";
export const UPSTREAM_STREAM_ERROR = { type: "server_error", code: "server_is_overloaded", message: "Synthetic provider overload" } as const;

export function field(object: unknown, name: string): unknown {
  return typeof object === "object" && object !== null && Object.hasOwn(object, name) ? Reflect.get(object, name) : undefined;
}

// This fixture emits one text block. A success must be consumable by a Messages client,
// even if every answer byte and the upstream receipt would match without the block boundaries.
export function messageSequence() {
  let next = "message_start";
  return (type: unknown, index: unknown, block: unknown, delta: unknown) => {
    if (type === "ping") return next !== "finished";
    if (type === "error") return next === "content_block_delta" || next === "content_block_stop" || next === "message_delta";
    if (type === "content_block_stop" && next === "content_block_stop" && index === 0) next = "message_delta";
    else if (type === "content_block_delta" && (next === type || next === "content_block_stop") && index === 0
      && field(delta, "type") === "text_delta" && typeof field(delta, "text") === "string") next = "content_block_stop";
    else if (type !== next) return false;
    else if (type === "message_start") next = "content_block_start";
    else if (type === "content_block_start" && index === 0 && field(block, "type") === "text" && field(block, "text") === "") next = "content_block_delta";
    else if (type === "message_delta" && field(delta, "stop_reason") === "end_turn") next = "message_stop";
    else if (type === "message_stop") next = "finished";
    else return false;
    return true;
  };
}

export function fixtureResponseId(turnId: string): string {
  return `resp_fixture_${turnId}`;
}

export function firstAnswerDelta(turnId: string): string {
  return `Fixture answer: ${turnId}. `;
}

export function expectedAnswer(behavior: Behavior, firstDelta: string): string {
  return firstDelta + ANSWER_DELTA.repeat(Math.max(0, STREAMS[behavior].deltas - 1));
}

const frame = (event: string, fields: object) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`);

type FixtureOutcome = "finished" | "cancelled" | "injectedStreamErrors" | "exceptions";
type Receipt = {
  behavior: Behavior; state: "waiting" | "received" | "refused" | "http429" | FixtureOutcome; duplicated?: true;
  firstEnqueuedAt?: number; terminalEnqueuedAt?: number;
};

export function startFakeUpstream(smoke: boolean, maxTurns: number) {
  const counters = { requests: 0, refused: 0, active: 0, peak: 0, finished: 0, cancelled: 0,
    injectedStreamErrors: 0, exceptions: 0, duplicateIds: 0, unregisteredIds: 0 };
  const receipts = new Map<string, Receipt>();
  const sends: Partial<{ [ScenarioBehavior in Behavior]: number }> = {};
  const pending = new Set<AbortController>();
  const prefix = `/fixture-${crypto.randomUUID()}/v1`;
  const scale = smoke ? 0.02 : 1;
  const server = Bun.serve({
    port: 0,
    hostname: HOST,
    maxRequestBodySize: 12 * 1024 * 1024,
    idleTimeout: 0,
    error() {
      counters.exceptions++;
      return Response.json({ error: { message: "Local streaming fixture exception" } }, { status: 500 });
    },
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== `${prefix}/responses`
        || request.headers.get("authorization") !== `Bearer ${UPSTREAM_KEY}`) {
        counters.refused++;
        return new Response(null, { status: 404 });
      }
      const turnId = request.headers.get(TURN_ID_HEADER);
      const receipt = turnId ? receipts.get(turnId) : undefined;
      if (!turnId || !receipt) {
        counters.unregisteredIds++;
        return new Response(null, { status: 400 });
      }
      if (receipt.state !== "waiting") {
        receipt.duplicated = true;
        counters.duplicateIds++;
        return new Response(null, { status: 409 });
      }
      receipt.state = "received";
      const ordinal = ++counters.requests;
      let behavior: Behavior | undefined;
      try {
        behavior = await fixtureBehavior(request);
      } catch (error) {
        if (!request.signal.aborted) {
          receipt.state = "exceptions";
          throw error; // The fixture error handler records this once.
        }
      }
      if (request.signal.aborted) {
        receipt.state = "cancelled";
        counters.cancelled++;
        return new Response(null, { status: 499 });
      }
      if (!behavior || behavior !== receipt.behavior) {
        receipt.state = "refused";
        counters.refused++;
        return Response.json({ error: { message: "Unrecognized local fixture request" } }, { status: 400 });
      }
      sends[behavior] = (sends[behavior] ?? 0) + 1;
      const spec = STREAMS[behavior];
      if (behavior === "http429") {
        receipt.state = "http429";
        return Response.json({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Synthetic upstream rate limit" } }, { status: 429, headers: { "retry-after": "1" } });
      }
      const firstDelta = firstAnswerDelta(turnId);
      const id = fixtureResponseId(turnId);
      const itemId = `msg_fixture_${ordinal}`;
      const started = performance.now();
      const lifetime = new AbortController();
      pending.add(lifetime);
      counters.active++;
      counters.peak = Math.max(counters.peak, counters.active);
      const finish = (outcome: FixtureOutcome) => {
        if (!pending.delete(lifetime)) return;
        receipt.state = outcome;
        lifetime.abort();
        request.signal.removeEventListener("abort", onAbort);
        counters[outcome]++;
        counters.active--;
      };
      const onAbort = () => finish("cancelled");
      request.signal.addEventListener("abort", onAbort, { once: true });
      let sequence = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const position = sequence++;
          try {
            if (position === 0) {
              controller.enqueue(frame("response.created", { response: { id, model: MODEL, status: "in_progress", output: [] } }));
              return;
            }
            const due = position <= spec.deltas
              ? spec.firstMs + (spec.doneMs - spec.firstMs) * (position - 1) / spec.deltas
              : spec.doneMs;
            const remaining = started + due * (behavior === "cancel" ? 1 : scale) - performance.now();
            if (remaining > 0) await delay(remaining, undefined, { signal: lifetime.signal });
            if (lifetime.signal.aborted) return;
            if (position <= spec.deltas) {
              controller.enqueue(frame("response.output_text.delta", { output_index: 0, content_index: 0, item_id: itemId, delta: position === 1 ? firstDelta : ANSWER_DELTA }));
              if (position === 1) receipt.firstEnqueuedAt = performance.now();
            } else if (behavior === "streamError") {
              controller.enqueue(frame("response.failed", { response: { id, status: "failed", output: [], error: UPSTREAM_STREAM_ERROR } }));
              controller.close();
              finish("injectedStreamErrors");
            } else {
              const text = expectedAnswer(behavior, firstDelta);
              const output = [{ id: itemId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }];
              controller.enqueue(frame("response.completed", { response: { id, model: MODEL, status: "completed", output, usage: { input_tokens: 90, output_tokens: spec.deltas * 12, total_tokens: 90 + spec.deltas * 12 } } }));
              receipt.terminalEnqueuedAt = performance.now();
              controller.close();
              finish("finished");
            }
          } catch (error) {
            if (lifetime.signal.aborted) return;
            finish("exceptions");
            controller.error(error);
          }
        },
        cancel: onAbort,
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    port: server.port,
    prefix,
    get active() { return counters.active; },
    expectTurn(turnId: string, behavior: Behavior) {
      if (receipts.has(turnId) || receipts.size >= maxTurns) throw new Error("Invalid local fixture turn registration");
      receipts.set(turnId, { behavior, state: "waiting" });
    },
    snapshot: () => ({ ...counters, sends: { ...sends } }),
    matchedCompletion(turnId: string) {
      const receipt = receipts.get(turnId);
      if (receipt?.state !== "finished" || receipt.duplicated || receipt.firstEnqueuedAt === undefined || receipt.terminalEnqueuedAt === undefined) return;
      const spec = STREAMS[receipt.behavior];
      return { firstEnqueuedAt: receipt.firstEnqueuedAt, terminalEnqueuedAt: receipt.terminalEnqueuedAt,
        plannedFirstMs: spec.firstMs * scale, plannedTerminalMs: spec.doneMs * scale };
    },
    correlation() {
      let missing = 0;
      let wrongOutcome = 0;
      let receivedOnceWithExpectedOutcome = 0;
      for (const { behavior, state, duplicated } of receipts.values()) {
        const outcome = behavior === "cancel" ? "cancelled" : behavior === "streamError" ? "injectedStreamErrors"
          : behavior === "http429" ? "http429" : "finished";
        if (state === "waiting") missing++;
        else if (state !== outcome) wrongOutcome++;
        else if (!duplicated) receivedOnceWithExpectedOutcome++;
      }
      return { registered: receipts.size, receivedOnceWithExpectedOutcome,
        missing, wrongOutcome, duplicateIds: counters.duplicateIds, unregisteredIds: counters.unregisteredIds };
    },
    async stop() {
      for (const lifetime of pending) lifetime.abort();
      await server.stop(true);
    },
  };
}
