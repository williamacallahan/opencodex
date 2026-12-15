import { setTimeout as delay } from "node:timers/promises";

export const HOST = "127.0.0.1";
export const PROVIDER = "capacity-fixture";
export const MODEL = "fixture-model";
export const ADMISSION = "capacity-synthetic-admission";
export const UPSTREAM_KEY = "capacity-synthetic-upstream";
export const MAX_IN_FLIGHT = 2048;
export const LOAD_MS = 60_000;
export const TURN_TIMEOUT_MS = 55_000;
export const SMOKE_TURN_TIMEOUT_MS = 10_000;

export type Mode = "smoke" | "pilot" | "10x" | "100x";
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
export const preflight = smokeCases[0];

export function arrivals(mode: Mode, pattern: Pattern): Arrival[] {
  if (mode === "smoke") return smokeCases.map((scenario, index) => ({ offsetMs: index < 3 ? index * 80 : 300, scenario }));
  const rpm = mode === "100x" ? 8258 : 826;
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

export const ANSWER_PREFIX = "Fixture answer: ";
export const ANSWER_DELTA = "The synthetic request finished this step without external inference. ";

export function expectedTextLength(behavior: Behavior): number {
  return ANSWER_PREFIX.length + (STREAMS[behavior].deltas - 1) * ANSWER_DELTA.length;
}

const frame = (event: string, fields: object) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...fields })}\n\n`);

export function startFakeUpstream(smoke: boolean) {
  const counters = { requests: 0, refused: 0, active: 0, peak: 0, finished: 0, cancelled: 0, failed: 0 };
  const sends: Partial<{ [ScenarioBehavior in Behavior]: number }> = {};
  const pending = new Set<AbortController>();
  const prefix = `/fixture-${crypto.randomUUID()}/v1`;
  const scale = smoke ? 0.02 : 1;
  const server = Bun.serve({
    port: 0,
    hostname: HOST,
    maxRequestBodySize: 12 * 1024 * 1024,
    idleTimeout: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== `${prefix}/responses`
        || request.headers.get("authorization") !== `Bearer ${UPSTREAM_KEY}`) {
        counters.refused++;
        return new Response(null, { status: 404 });
      }
      const behavior = await fixtureBehavior(request);
      if (!behavior) {
        counters.refused++;
        return Response.json({ error: { message: "Unrecognized local fixture request" } }, { status: 400 });
      }
      const ordinal = ++counters.requests;
      sends[behavior] = (sends[behavior] ?? 0) + 1;
      const spec = STREAMS[behavior];
      if (behavior === "http429") return Response.json({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Synthetic upstream rate limit" } }, { status: 429, headers: { "retry-after": "1" } });
      const id = `resp_fixture_${ordinal}`;
      const itemId = `msg_fixture_${ordinal}`;
      const started = performance.now();
      const lifetime = new AbortController();
      pending.add(lifetime);
      counters.active++;
      counters.peak = Math.max(counters.peak, counters.active);
      const finish = (outcome: "finished" | "cancelled" | "failed") => {
        if (!pending.delete(lifetime)) return;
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
              controller.enqueue(frame("response.output_text.delta", { output_index: 0, content_index: 0, item_id: itemId, delta: position === 1 ? ANSWER_PREFIX : ANSWER_DELTA }));
            } else if (behavior === "streamError") {
              controller.enqueue(frame("response.failed", { response: { id, status: "failed", output: [], error: { code: "server_error", message: "Synthetic stream failure" } } }));
              controller.close();
              finish("failed");
            } else {
              const text = ANSWER_PREFIX + ANSWER_DELTA.repeat(spec.deltas - 1);
              const output = [{ id: itemId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }];
              controller.enqueue(frame("response.completed", { response: { id, model: MODEL, status: "completed", output, usage: { input_tokens: 90, output_tokens: spec.deltas * 12, total_tokens: 90 + spec.deltas * 12 } } }));
              controller.close();
              finish("finished");
            }
          } catch (error) {
            if (lifetime.signal.aborted) return;
            finish("failed");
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
    snapshot: () => ({ ...counters, sends: { ...sends } }),
    async stop() {
      for (const lifetime of pending) lifetime.abort();
      await server.stop(true);
    },
  };
}
