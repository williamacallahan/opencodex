import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodeServerSentEvents } from "../src/lib/sse-decoder";
import { createTranslatorBudget } from "../src/lib/translator-budget";
import { startClient } from "./turn-capacity-http";
import {
  ADMISSION, ANSWER_DELTA, ANSWER_PREFIX, LOAD_MS, MAX_IN_FLIGHT, PILOT_MS, SMOKE_TURN_TIMEOUT_MS,
  TURN_TIMEOUT_MS, arrivals, expectedTextLength, preflight, preparePayloads, startFakeUpstream,
  type Behavior, type Mode, type Pattern, type Payload, type PayloadShape, type Scenario,
} from "./turn-capacity-workload";

const usage = `Usage: bun --no-env-file --no-install scripts/turn-capacity.ts smoke|pilot|10x|100x [steady|burst] [calibration|full-size]
Run only in a disposable environment with no network except loopback and no real home/config mounted.
smoke: seven short contract cases, including one >4 MiB decoded request.
pilot: 110 arrivals over eight seconds at the 10x pace, unscaled streams.
10x: 826 arrivals in one minute. 100x: 8258 arrivals in one minute. burst moves arrivals from seconds 30–34 to second 30.
Calibration payloads are the default; full-size approximates the observed compressed Messages sizes.
No external target, provider, trace, credential, or configuration inputs are accepted.`;

function field(object: unknown, name: string): unknown {
  return typeof object === "object" && object !== null && Object.hasOwn(object, name) ? Reflect.get(object, name) : undefined;
}

type ResultName = "success" | "expected429" | "expectedStreamError" | "expectedCancellation"
  | "unexpectedHttp" | "unexpectedStream" | "transport" | "timeout" | "interrupted";
type Client = ReturnType<typeof startClient>;
type Result = { outcome: ResultName; status: number | null; socketMs: number | null; headersMs: number | null; firstUsefulMs: number | null; terminalMs: number };
const expectedOutcomes = new Set<ResultName>(["success", "expected429", "expectedStreamError", "expectedCancellation"]);

async function readSmallJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > 16 * 1024) {
        await reader.cancel("fixture JSON response exceeds 16 KiB");
        return undefined;
      }
      text += decoder.decode(next.value, { stream: true });
    }
    if (!(response.headers.get("content-type") ?? "").includes("application/json")) return undefined;
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

async function driveTurn(client: Client, scenario: Scenario, payload: Payload, stop: AbortSignal, smoke: boolean): Promise<Result> {
  const started = performance.now();
  const cancelled = new AbortController();
  const deadline = AbortSignal.timeout(smoke ? SMOKE_TURN_TIMEOUT_MS : TURN_TIMEOUT_MS);
  const signal = AbortSignal.any([stop, cancelled.signal, deadline]);
  const { route, behavior } = scenario;
  let status: number | null = null;
  let socketMs: number | null = null;
  let headersMs: number | null = null;
  let firstUsefulMs: number | null = null;
  let terminalEventMs: number | null = null;
  let translatorBudget: ReturnType<typeof createTranslatorBudget> | undefined;
  const finish = (outcome: ResultName): Result => ({ outcome, status, socketMs, headersMs, firstUsefulMs, terminalMs: terminalEventMs ?? performance.now() - started });
  try {
    const response = await client.send(scenario, payload, signal, smoke ? 35 : 1150, () => { socketMs = performance.now() - started; });
    status = response.status;
    headersMs = performance.now() - started;
    if (status !== 200 || route === "count") {
      const json = await readSmallJson(response);
      const inputTokens = field(json, "input_tokens");
      if (route === "count" && status === 200 && typeof inputTokens === "number" && inputTokens > 0) {
        return finish("success");
      }
      const error = field(json, "error");
      if (behavior === "http429" && status === 429
        && (field(error, "code") === "rate_limit_exceeded" || field(error, "type") === "rate_limit_error")) return finish("expected429");
      return finish("unexpectedHttp");
    }
    if (!response.body || !(response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      await response.body?.cancel();
      return finish("unexpectedHttp");
    }

    let textLength = 0;
    let complete = 0;
    let failures = 0;
    let endTurn = false;
    let validText = true;
    translatorBudget = createTranslatorBudget();
    for await (const event of decodeServerSentEvents(response.body, { signal, translatorBudget })) {
      if (event.data === "[DONE]") continue;
      const parsed: unknown = JSON.parse(event.data);
      const eventType = field(parsed, "type") ?? event.event;
      const delta = field(parsed, "delta");
      const text = route === "responses" && eventType === "response.output_text.delta" ? delta
        : route === "messages" && eventType === "content_block_delta" && field(delta, "type") === "text_delta" ? field(delta, "text") : undefined;
      if (typeof text === "string" && text.length > 0) {
        if (complete || failures) validText = false;
        const expected = textLength === 0 ? ANSWER_PREFIX : ANSWER_DELTA;
        if (text !== expected) validText = false;
        if (firstUsefulMs === null && text === ANSWER_PREFIX) firstUsefulMs = performance.now() - started;
        textLength += text.length;
        if (behavior === "cancel" && validText && firstUsefulMs !== null) {
          cancelled.abort();
          return finish("expectedCancellation");
        }
      }
      if (eventType === "message_delta" && field(delta, "stop_reason") === "end_turn") endTurn = true;
      if ((route === "messages" && eventType === "message_stop" && endTurn)
        || (route === "responses" && eventType === "response.completed" && field(field(parsed, "response"), "status") === "completed")) {
        complete++;
        terminalEventMs ??= performance.now() - started;
      }
      if (eventType === "error" || eventType === "response.failed" || eventType === "response.incomplete") {
        failures++;
        terminalEventMs ??= performance.now() - started;
      }
    }
    if (stop.aborted || deadline.aborted) return finish(stop.aborted ? "interrupted" : "timeout");
    if (behavior === "streamError" && validText && firstUsefulMs !== null && failures === 1 && complete === 0) return finish("expectedStreamError");
    if (behavior !== "streamError" && behavior !== "cancel" && behavior !== "http429" && validText
      && firstUsefulMs !== null && textLength === expectedTextLength(behavior) && complete === 1 && failures === 0) return finish("success");
    return finish("unexpectedStream");
  } catch (error) {
    if (stop.aborted || deadline.aborted) return finish(stop.aborted ? "interrupted" : "timeout");
    return finish(error instanceof SyntaxError || status === 200 ? "unexpectedStream" : "transport");
  } finally {
    translatorBudget?.dispose();
  }
}

function distribution(samples: number[]) {
  samples.sort((left, right) => left - right);
  const at = (quantile: number) => samples.length ? Math.round(samples[Math.ceil(quantile * samples.length) - 1] * 10) / 10 : null;
  return { n: samples.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

type Bucket = {
  scheduled: number; started: number; wireBytesOfferedToFetch: number; decodedBytesOfferedToFetch: number;
  outcomes: Partial<{ [Outcome in ResultName | "lateBeforeSend" | "clientCapacity" | "interruptedBeforeSend"]: number }>;
  headers: number[]; firstUsefulFromOffer: number[]; firstUsefulFromSend: number[]; terminalFromOffer: number[];
};
const bucket = (): Bucket => ({
  scheduled: 0, started: 0, wireBytesOfferedToFetch: 0, decodedBytesOfferedToFetch: 0,
  outcomes: {}, headers: [], firstUsefulFromOffer: [], firstUsefulFromSend: [], terminalFromOffer: [],
});
function count<Label extends string>(counts: Partial<{ [Key in Label]: number }>, label: Label): void {
  counts[label] = (counts[label] ?? 0) + 1;
}
function summarize({ headers, firstUsefulFromOffer, firstUsefulFromSend, terminalFromOffer, ...counts }: Bucket) {
  return { ...counts, headersMsFromSend: distribution(headers), firstUsefulMsFromOffer: distribution(firstUsefulFromOffer),
    firstUsefulMsFromSend: distribution(firstUsefulFromSend), successTerminalMsFromOffer: distribution(terminalFromOffer) };
}

async function driveSchedule(client: Client, mode: Mode, signal: AbortSignal, plan: ReturnType<typeof arrivals>, payloadFor: ReturnType<typeof preparePayloads>) {
  const smoke = mode === "smoke";
  const total = bucket();
  const classes = new Map<string, Bucket>();
  const active = new Set<Promise<void>>();
  const lag: number[] = [];
  const socketWait: number[] = [];
  const statuses: Partial<{ [status: string]: number }> = {};
  const offeredUpstream: Partial<{ [Kind in Behavior]: number }> = {};
  const startedUpstream: Partial<{ [Kind in Behavior]: number }> = {};
  const uploads: Partial<{ [Shape in "identity" | "gzip" | "zstd" | "paced"]: number }> = {};
  const maxLagMs = 500;
  let losses = 0;
  let activePeak = 0;
  const start = performance.now();
  for (const { offsetMs, scenario } of plan) {
    const due = start + offsetMs;
    const kind = scenario.route === "count" ? "count" : `${scenario.route}/${scenario.behavior}`;
    const classified = classes.get(kind) ?? bucket();
    classes.set(kind, classified);
    const buckets = [total, classified];
    for (const stats of buckets) stats.scheduled++;
    if (scenario.route !== "count") count(offeredUpstream, scenario.behavior);
    count(uploads, scenario.encoding);
    if (scenario.slowUpload) count(uploads, "paced");
    let remaining: number;
    while (!signal.aborted && (remaining = due - performance.now()) > 0) await delay(Math.ceil(remaining));
    const late = Math.max(0, performance.now() - due);
    if (!signal.aborted) lag.push(late);
    const loss = signal.aborted ? "interruptedBeforeSend" : late > maxLagMs ? "lateBeforeSend"
      : active.size >= MAX_IN_FLIGHT ? "clientCapacity" : undefined;
    if (loss) {
      losses++;
      for (const stats of buckets) count(stats.outcomes, loss);
      continue;
    }
    const payload = payloadFor(scenario);
    if (scenario.route !== "count") count(startedUpstream, scenario.behavior);
    for (const stats of buckets) {
      stats.started++;
      stats.wireBytesOfferedToFetch += payload.bytes.byteLength;
      stats.decodedBytesOfferedToFetch += payload.decodedBytes;
    }
    const turn = driveTurn(client, scenario, payload, signal, smoke).then(result => {
      if (result.socketMs !== null) socketWait.push(result.socketMs);
      if (!expectedOutcomes.has(result.outcome)) losses++;
      count(statuses, String(result.status ?? "noHeaders"));
      for (const stats of buckets) {
        count(stats.outcomes, result.outcome);
        if (result.headersMs !== null) stats.headers.push(result.headersMs);
        if (result.firstUsefulMs !== null) {
          stats.firstUsefulFromOffer.push(late + result.firstUsefulMs);
          stats.firstUsefulFromSend.push(result.firstUsefulMs);
        }
        if (result.outcome === "success") stats.terminalFromOffer.push(late + result.terminalMs);
      }
    }).finally(() => { active.delete(turn); });
    active.add(turn);
    activePeak = Math.max(activePeak, active.size);
  }
  await Promise.all(active);
  return { totals: summarize(total), classes: Object.fromEntries([...classes].map(([name, stats]) => [name, summarize(stats)])),
    offeredUpstream, startedUpstream, offeredUploadMix: uploads, losses, statuses, activePeak, maxLagMs, maxInFlight: MAX_IN_FLIGHT,
    launchDecisionLagMs: distribution(lag), clientSocketReadyMsFromLaunch: distribution(socketWait),
    elapsedWithDrainMs: Math.round(performance.now() - start) };
}

type MemorySample = {
  elapsedMs: number; proxyRssBytes: number; proxyCpuUserUs: number; proxyCpuSystemUs: number;
  driverAndFixtureRssBytes: number; turns: number; observedBytes: number; reservedBytes: number;
};

async function main(mode: Mode, pattern: Pattern, shape: PayloadShape) {
  const smoke = mode === "smoke";
  const plan = arrivals(mode, pattern);
  const payloadFor = preparePayloads([preflight, ...plan.map(arrival => arrival.scenario)], shape);
  const messages = plan.filter(arrival => arrival.scenario.route === "messages");
  const offeredMessagesBytes = {
    wire: distribution(messages.map(({ scenario }) => payloadFor(scenario).bytes.byteLength)),
    decoded: distribution(messages.map(({ scenario }) => payloadFor(scenario).decodedBytes)),
  };
  const scratch = await mkdtemp(join(tmpdir(), "ocx-capacity-"));
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort("capacity run deadline"), smoke ? 30000 : 145000);
  const interrupt = () => abort.abort("signal received");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const memory: MemorySample[] = [];
  const clock = performance.now();
  const ready = Promise.withResolvers<number>();
  let proxyReaped = true;
  try {
    const ocxHome = join(scratch, "opencodex");
    const scratchTmp = join(scratch, "tmp");
    await mkdir(ocxHome);
    await mkdir(scratchTmp);
    abort.signal.throwIfAborted();
    const fake = startFakeUpstream(smoke);
    try {
      let proxyEnteredShutdown = false;
      const proxy = Bun.spawn([process.execPath, "--no-env-file", "--no-install", join(import.meta.dir, "turn-capacity-proxy.ts")], {
        cwd: scratch,
        env: {
          HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
          XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch, XDG_DATA_HOME: scratch, XDG_STATE_HOME: scratch, XDG_RUNTIME_DIR: scratch,
          TMPDIR: scratchTmp, TMP: scratchTmp, TEMP: scratchTmp,
          OPENCODEX_HOME: ocxHome,
          CODEX_HOME: join(scratch, "codex"), CODEX_SQLITE_HOME: join(scratch, "codex"),
          CLAUDE_CONFIG_DIR: join(scratch, "claude"), GROK_HOME: join(scratch, "grok"),
          OCX_OWNER_REGISTRY_DIR: join(scratch, "owners"),
          OPENCODEX_API_AUTH_TOKEN: ADMISSION, OPENCODEX_ADMIN_AUTH_TOKEN: "capacity-synthetic-management",
          OCX_DISABLE_UPDATE_CHECK: "1",
        },
        stdin: "ignore", stdout: 2, stderr: "inherit",
        timeout: smoke ? 43000 : 160000, killSignal: "SIGKILL",
        ipc(message: unknown) {
          const kind = field(message, "kind");
          if (kind === "stopping") proxyEnteredShutdown = true;
          const port = field(message, "port");
          if (kind === "ready" && typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 && port !== fake.port) ready.resolve(port);
          if (kind !== "sample") return;
          const rss = field(message, "rssBytes");
          const cpu = field(message, "cpu");
          const user = field(cpu, "user");
          const system = field(cpu, "system");
          const turns = field(message, "turns");
          const observedBytes = field(message, "observedBytes");
          const reservedBytes = field(message, "reservedBytes");
          if (typeof rss !== "number" || typeof user !== "number" || typeof system !== "number"
            || typeof turns !== "number" || typeof observedBytes !== "number" || typeof reservedBytes !== "number") {
            abort.abort("Incomplete proxy measurement");
            return;
          }
          // Leave room for the driver and in-flight allocations inside the 4 GiB fixture.
          if (rss >= 3 * 1024 ** 3) abort.abort("Proxy reached the 3 GiB trial safety limit");
          memory.push({ elapsedMs: Math.round(performance.now() - clock), proxyRssBytes: rss, turns, observedBytes, reservedBytes,
            proxyCpuUserUs: user, proxyCpuSystemUs: system, driverAndFixtureRssBytes: process.memoryUsage.rss() });
        },
      });
      proxyReaped = false;
      let normalStop = false;
      const exited = proxy.exited.then(code => {
        proxyReaped = true;
        if (!normalStop) abort.abort(`owned OpenCodex exited early (${code})`);
        return code;
      });
      let client: Client | undefined;
      let summary: { valid: boolean; report: object } | undefined;
      try {
        proxy.send({ port: fake.port, prefix: fake.prefix });
        const startup = AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]);
        const port = await Promise.race([ready.promise, new Promise<never>((_, reject) => {
          const rejectStartup = () => reject(new Error(`OpenCodex readiness not observed: ${String(startup.reason)}`));
          if (startup.aborted) rejectStartup();
          else startup.addEventListener("abort", rejectStartup, { once: true });
        })]);
        client = startClient(port);
        // Prove the first request went to this instance, not just that a socket answers on loopback.
        const before = fake.snapshot();
        const proof = await driveTurn(client, preflight, payloadFor(preflight), startup, smoke);
        const baseline = fake.snapshot();
        if (proof.outcome !== "success" || baseline.requests !== before.requests + 1 || baseline.finished !== before.finished + 1 || baseline.active !== 0) {
          throw new Error(`Local proxy preflight did not complete one translated stream via its own fixture: ${JSON.stringify({ proof, upstream: baseline })}`);
        }
        const windowStartMs = Math.round(performance.now() - clock);
        const results = await driveSchedule(client, mode, abort.signal, plan, payloadFor);
        const drainedAtMs = Math.round(performance.now() - clock);
        // Let upstream cancellation and the last memory sample become visible before judging the run.
        if (!abort.signal.aborted) await delay(1500);
        const observed = fake.snapshot();
        const receivedByBehavior = Object.fromEntries(Object.entries(observed.sends).map(([behavior, received]) => [behavior, received - (baseline.sends[behavior as Behavior] ?? 0)]));
        const sentAsPlanned = Object.entries({ ...receivedByBehavior, ...results.startedUpstream }).every(([behavior]) =>
          (receivedByBehavior[behavior] ?? 0) === (results.startedUpstream[behavior as Behavior] ?? 0));
        const cancelledAtUpstream = observed.cancelled - baseline.cancelled;
        const failedAtUpstream = observed.failed - baseline.failed;
        const memoryCovered = memory.some(sample => sample.elapsedMs <= windowStartMs)
          && memory.some(sample => sample.elapsedMs >= drainedAtMs);
        const valid = !abort.signal.aborted && memoryCovered && results.losses === 0 && sentAsPlanned && observed.refused === 0 && observed.active === 0
          && cancelledAtUpstream === (results.totals.outcomes.expectedCancellation ?? 0)
          && failedAtUpstream === (results.totals.outcomes.expectedStreamError ?? 0);
        summary = { valid, report: { mode, pattern, payloadShape: shape, offeredMessagesBytes, synthetic: true, capacityTrial: mode === "10x" || mode === "100x",
          interruption: abort.signal.reason ?? null,
          nominalRpm: mode === "smoke" ? null : mode === "100x" ? 8258 : 826,
          nominalWindowMs: mode === "pilot" ? PILOT_MS : smoke ? null : LOAD_MS, ...results,
          upstream: { receivedByBehavior, sentAsPlanned, cancelledAtUpstream, failedAtUpstream,
            refused: observed.refused, peakActive: observed.peak, remainingActive: observed.active },
          memory: { windowStartMs, drainedAtMs, memoryCovered,
            proxyPeakRssBytes: memory.length ? Math.max(...memory.map(sample => sample.proxyRssBytes)) : null, samples: memory } } };
        if (!valid) process.exitCode = 1;
      } finally {
        client?.stop();
        normalStop = true;
        if (!proxyReaped) proxy.kill("SIGTERM");
        const graceful = await Promise.race([exited, delay(9000, null, { ref: false })]);
        if (graceful === null) {
          proxy.kill("SIGKILL");
          await Promise.race([exited, delay(3000, null, { ref: false })]);
        }
        const proxyStoppedCleanly = graceful === 0 && proxyEnteredShutdown;
        if (summary) console.log(JSON.stringify({ ...summary.report, valid: summary.valid && proxyStoppedCleanly,
          proxyEnteredShutdown, proxyStoppedCleanly, proxyReaped }));
        if (!proxyStoppedCleanly) throw new Error("Owned OpenCodex did not stop cleanly within its cleanup deadline");
      }
    } finally {
      await fake.stop();
    }
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    if (proxyReaped) await rm(scratch, { force: true, recursive: true });
    else throw new Error("Owned OpenCodex not reaped; retained the disposable state rather than unlinking a live writer's files");
  }
}

const [mode, pattern = "steady", shape = "calibration", ...extra] = Bun.argv.slice(2);
if (mode === "--help" && Bun.argv.length === 3) console.log(usage);
else if ((mode === "smoke" || mode === "pilot" || mode === "10x" || mode === "100x")
  && (pattern === "steady" || pattern === "burst") && (shape === "calibration" || shape === "full-size") && extra.length === 0
  && (mode !== "smoke" || Bun.argv.length === 3) && (mode !== "pilot" || pattern === "steady")) {
  await main(mode, mode === "smoke" ? "burst" : pattern, shape);
} else {
  console.error(usage);
  process.exitCode = 2;
}
