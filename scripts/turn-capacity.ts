import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { decodeServerSentEvents } from "../src/lib/sse-decoder";
import { createTranslatorBudget } from "../src/lib/translator-budget";
import { startClient } from "./turn-capacity-http";
import {
  ADMISSION, ANSWER_DELTA, LOAD_MS, MAX_EXTERNAL_MEMORY_BYTES, MAX_IN_FLIGHT, PILOT_MS, SMOKE_TURN_TIMEOUT_MS,
  TURN_ID_PREFIX, TURN_TIMEOUT_MS, arrivals, expectedAnswer, externalMemoryLimit, firstAnswerDelta, fixtureResponseId,
  coverage, field, isMode, messageSequence, nominalRpm, preflight, preparePayloads, SAMPLE_INTERVAL_MS, startFakeUpstream, trialRates, type MemorySample,
  type Behavior, type Mode, type Pattern, type Payload, type PayloadShape, type Scenario,
} from "./turn-capacity-workload";

const usage = `Usage: bun --no-env-file --no-install scripts/turn-capacity.ts smoke|pilot|${Object.keys(trialRates).join("|")} [steady|burst] [calibration|full-size]
Run only in a disposable environment with no network except loopback and no real home/config mounted.
smoke: seven short contract cases, including one >4 MiB decoded request.
pilot: 110 arrivals over eight seconds at the 10x pace, unscaled streams.
Arrivals per minute: ${Object.entries(trialRates).map(([mode, rpm]) => `${mode}: ${rpm}`).join(", ")}.
burst moves arrivals from seconds 30–34 to second 30.
Calibration payloads are the default; full-size approximates the observed compressed Messages sizes.
Full-rate and full-size trials require an externally enforced Linux memory limit of at most 4 GiB.
The sampled RSS early-stop threshold is not memory containment.
No external target, provider, trace, credential, or configuration inputs are accepted.`;

type ResultName = "success" | "expected429" | "expectedStreamError" | "expectedCancellation"
  | "unexpectedHttp" | "unexpectedStream" | "transport" | "timeout" | "interrupted";
type Client = ReturnType<typeof startClient>;
type Fixture = ReturnType<typeof startFakeUpstream>;
type Result = { started: number; outcome: ResultName; status: number | null; socketMs: number | null; headersMs: number | null; firstUsefulMs: number | null; terminalMs: number };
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

async function driveTurn(client: Client, turnId: string, scenario: Scenario, payload: Payload, stop: AbortSignal, smoke: boolean): Promise<Result> {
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
  const finish = (outcome: ResultName): Result => ({ started, outcome, status, socketMs, headersMs, firstUsefulMs, terminalMs: terminalEventMs ?? performance.now() - started });
  try {
    const response = await client.send(turnId, scenario, payload, signal, smoke ? 35 : 1150, () => { socketMs = performance.now() - started; });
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
    const firstDelta = firstAnswerDelta(turnId);
    const expectedText = expectedAnswer(behavior, firstDelta);
    let complete = 0;
    let failures = 0;
    let expectedFixtureErrors = 0;
    const acceptsMessage = route === "messages" ? messageSequence() : undefined;
    let validText = true;
    translatorBudget = createTranslatorBudget();
    for await (const event of decodeServerSentEvents(response.body, { signal, translatorBudget })) {
      if (event.data === "[DONE]") continue;
      const parsed: unknown = JSON.parse(event.data);
      const eventType = field(parsed, "type") ?? event.event;
      if (event.event && event.event !== eventType) validText = false;
      const delta = field(parsed, "delta");
      const text = route === "responses" && eventType === "response.output_text.delta" ? delta
        : route === "messages" && eventType === "content_block_delta" && field(delta, "type") === "text_delta" ? field(delta, "text") : undefined;
      if (typeof text === "string" && text.length > 0) {
        if (complete || failures) validText = false;
        const expected = textLength === 0 ? firstDelta : ANSWER_DELTA;
        if (text !== expected) validText = false;
        if (firstUsefulMs === null && text === firstDelta) firstUsefulMs = performance.now() - started;
        textLength += text.length;
        if (behavior === "cancel" && validText && firstUsefulMs !== null) {
          cancelled.abort();
          return finish("expectedCancellation");
        }
      }
      if (acceptsMessage && !acceptsMessage(eventType, field(parsed, "index"), field(parsed, "content_block"), delta)) validText = false;
      if (route === "responses" && eventType === "response.completed") {
        const snapshot = field(parsed, "response");
        const output = field(snapshot, "output");
        const content = Array.isArray(output) && output.length === 1 ? field(output[0], "content") : undefined;
        const answer = Array.isArray(content) && content.length === 1 ? field(content[0], "text") : undefined;
        if (field(snapshot, "id") !== fixtureResponseId(turnId) || answer !== expectedText) validText = false;
      }
      if ((route === "messages" && eventType === "message_stop")
        || (route === "responses" && eventType === "response.completed" && field(field(parsed, "response"), "status") === "completed")) {
        complete++;
        terminalEventMs ??= performance.now() - started;
      }
      if (eventType === "error" || eventType === "response.failed" || eventType === "response.incomplete") {
        failures++;
        const error = field(parsed, "error");
        if (event.event === "error" && eventType === "error" && field(error, "type") === "overloaded_error"
          && field(error, "message") === "The provider is temporarily unavailable; retry later."
          && field(error, "code") === undefined) expectedFixtureErrors++;
        terminalEventMs ??= performance.now() - started;
      }
    }
    if (stop.aborted || deadline.aborted) return finish(stop.aborted ? "interrupted" : "timeout");
    const fullText = validText && firstUsefulMs !== null && textLength === expectedText.length;
    if (behavior === "streamError" && fullText && failures === 1 && expectedFixtureErrors === 1 && complete === 0) return finish("expectedStreamError");
    if (behavior !== "streamError" && behavior !== "cancel" && behavior !== "http429"
      && fullText && complete === 1 && failures === 0) return finish("success");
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
  matchedStreams: number; matchedControls: number; firstUsefulExcess: number[]; terminalExcess: number[];
  firstTransfer: number[]; terminalTransfer: number[];
};
const bucket = (): Bucket => ({
  scheduled: 0, started: 0, wireBytesOfferedToFetch: 0, decodedBytesOfferedToFetch: 0,
  outcomes: {}, headers: [], firstUsefulFromOffer: [], firstUsefulFromSend: [], terminalFromOffer: [],
  matchedStreams: 0, matchedControls: 0, firstUsefulExcess: [], terminalExcess: [], firstTransfer: [], terminalTransfer: [],
});
function count<Label extends string>(counts: Partial<{ [Key in Label]: number }>, label: Label): void {
  counts[label] = (counts[label] ?? 0) + 1;
}
function summarize({ headers, firstUsefulFromOffer, firstUsefulFromSend, terminalFromOffer, firstUsefulExcess, terminalExcess, firstTransfer, terminalTransfer, ...counts }: Bucket) {
  return { ...counts, headersMsFromSend: distribution(headers), firstUsefulMsFromOffer: distribution(firstUsefulFromOffer),
    firstUsefulMsFromSend: distribution(firstUsefulFromSend), successTerminalMsFromOffer: distribution(terminalFromOffer),
    fixtureToClientFirstMs: distribution(firstTransfer), fixtureToClientTerminalMs: distribution(terminalTransfer),
    matchedStreamFirstUsefulExcessMsFromOffer: distribution(firstUsefulExcess), matchedStreamTerminalExcessMsFromOffer: distribution(terminalExcess) };
}

async function driveSchedule(client: Client, fixture: Fixture, mode: Mode, signal: AbortSignal, plan: ReturnType<typeof arrivals>, payloadFor: ReturnType<typeof preparePayloads>) {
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
  for (const [index, { offsetMs, scenario }] of plan.entries()) {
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
    const turnId = `${TURN_ID_PREFIX}${index + preflight.length}`;
    if (scenario.route !== "count") {
      fixture.expectTurn(turnId, scenario.behavior);
      count(startedUpstream, scenario.behavior);
    }
    for (const stats of buckets) {
      stats.started++;
      stats.wireBytesOfferedToFetch += payload.bytes.byteLength;
      stats.decodedBytesOfferedToFetch += payload.decodedBytes;
    }
    const turn = driveTurn(client, turnId, scenario, payload, signal, smoke).then(result => {
      if (result.socketMs !== null) socketWait.push(result.socketMs);
      if (!expectedOutcomes.has(result.outcome)) losses++;
      count(statuses, String(result.status ?? "noHeaders"));
      const receipt = result.outcome === "success" && scenario.route !== "count" ? fixture.matchedCompletion(turnId) : undefined;
      const fromOffer = result.started - due;
      for (const stats of buckets) {
        count(stats.outcomes, result.outcome);
        if (result.headersMs !== null) stats.headers.push(result.headersMs);
        if (result.firstUsefulMs !== null) {
          stats.firstUsefulFromOffer.push(late + result.firstUsefulMs);
          stats.firstUsefulFromSend.push(result.firstUsefulMs);
        }
        if (result.outcome === "success") {
          stats.terminalFromOffer.push(late + result.terminalMs);
          if (scenario.route === "count") stats.matchedControls++;
          else if (result.firstUsefulMs !== null && receipt && result.started + result.firstUsefulMs >= receipt.firstEnqueuedAt
            && result.started + result.terminalMs >= receipt.terminalEnqueuedAt) {
            stats.matchedStreams++;
            stats.firstUsefulExcess.push(fromOffer + result.firstUsefulMs - receipt.plannedFirstMs);
            stats.terminalExcess.push(fromOffer + result.terminalMs - receipt.plannedTerminalMs);
            stats.firstTransfer.push(result.started + result.firstUsefulMs - receipt.firstEnqueuedAt);
            stats.terminalTransfer.push(result.started + result.terminalMs - receipt.terminalEnqueuedAt);
          }
        }
      }
    }).finally(() => { active.delete(turn); });
    active.add(turn);
    activePeak = Math.max(activePeak, active.size);
  }
  const elapsedOfferingMs = performance.now() - start;
  await Promise.all(active);
  const elapsedWithDrainMs = performance.now() - start;
  return { totals: summarize(total), classes: Object.fromEntries([...classes].map(([name, stats]) => [name, summarize(stats)])),
    elapsedOfferingMs, startedPerSecond: elapsedOfferingMs > 0 ? total.started * 1000 / elapsedOfferingMs : null,
    matchedStreamingCompletionsPerSecondWithDrain: elapsedWithDrainMs > 0 ? total.matchedStreams * 1000 / elapsedWithDrainMs : null,
    offeredUpstream, startedUpstream, offeredUploadMix: uploads, losses, statuses, activePeak, maxLagMs, maxInFlight: MAX_IN_FLIGHT,
    launchDecisionLagMs: distribution(lag), clientSocketReadyMsFromLaunch: distribution(socketWait),
    elapsedWithDrainMs: Math.round(elapsedWithDrainMs) };
}

async function main(mode: Mode, pattern: Pattern, shape: PayloadShape) {
  const smoke = mode === "smoke";
  const capacityTrial = mode !== "smoke" && mode !== "pilot";
  const requiresLimit = capacityTrial || shape === "full-size";
  const memoryLimit = externalMemoryLimit();
  if (requiresLimit && (memoryLimit === null || memoryLimit > MAX_EXTERNAL_MEMORY_BYTES)) {
    throw new Error("An externally enforced Linux memory limit of at most 4 GiB is required for full-rate and full-size trials");
  }
  const plan = arrivals(mode, pattern);
  const payloadFor = preparePayloads([...preflight, ...plan.map(arrival => arrival.scenario)], shape);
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
  const clock = Date.now();
  const ready = Promise.withResolvers<{ port: number; memoryLimit: number | null }>();
  let proxyReaped = true;
  try {
    const ocxHome = join(scratch, "opencodex");
    const scratchTmp = join(scratch, "tmp");
    await mkdir(ocxHome);
    await mkdir(scratchTmp);
    abort.signal.throwIfAborted();
    const fake = startFakeUpstream(smoke, plan.length + preflight.length);
    try {
      let proxyEnteredShutdown = false;
      let ipcOpen = true;
      let sampleSequence = 0;
      let pendingSample: { id: number; resolve(sample: MemorySample): void } | undefined;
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
        timeout: smoke ? 50000 : 168000, killSignal: "SIGKILL",
        onDisconnect() { ipcOpen = false; },
        ipc(message: unknown) {
          const kind = field(message, "kind");
          if (kind === "stopping") proxyEnteredShutdown = true;
          const port = field(message, "port");
          const childLimit = field(message, "externalMemoryLimitBytes");
          if (kind === "ready" && typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 && port !== fake.port
            && (childLimit === null || typeof childLimit === "number")) ready.resolve({ port, memoryLimit: childLimit });
          if (kind !== "sample") return;
          const rss = field(message, "rssBytes");
          const cpu = field(message, "cpu");
          const user = field(cpu, "user");
          const system = field(cpu, "system");
          const turns = field(message, "turns");
          const observedBytes = field(message, "observedBytes");
          const reservedBytes = field(message, "reservedBytes");
          const preparationBytes = field(message, "preparationBytes");
          const sampleId = field(message, "sampleId");
          const capturedAt = field(message, "capturedAt");
          const receivedAt = Date.now();
          if (typeof capturedAt !== "number" || !Number.isSafeInteger(capturedAt) || capturedAt > receivedAt || receivedAt - capturedAt > SAMPLE_INTERVAL_MS) {
            abort.abort("Stale proxy memory measurement");
            return;
          }
          if (typeof rss !== "number" || typeof user !== "number" || typeof system !== "number"
            || typeof turns !== "number" || typeof observedBytes !== "number" || typeof reservedBytes !== "number"
            || typeof preparationBytes !== "number" || (sampleId !== null && typeof sampleId !== "number")) {
            abort.abort("Incomplete proxy measurement");
            return;
          }
          // Request a soft stop before more work is offered; the external memory limit contains the processes.
          const driverAndFixtureRssBytes = process.memoryUsage.rss();
          if (rss + driverAndFixtureRssBytes >= 3 * 1024 ** 3) abort.abort("Aggregate reached the 3 GiB RSS early-stop threshold");
          const sample = { elapsedMs: capturedAt - clock, receivedMs: receivedAt - clock, sampleId, proxyRssBytes: rss, turns, observedBytes, reservedBytes,
            proxyCpuUserUs: user, proxyCpuSystemUs: system, driverAndFixtureRssBytes, preparationBytes };
          memory.push(sample);
          if (sampleId === 0 && proxyEnteredShutdown) proxy.send("sampled");
          if (pendingSample && pendingSample.id === sampleId) pendingSample.resolve(sample);
        },
      });
      proxyReaped = false;
      let normalStop = false;
      const exited = proxy.exited.then(code => {
        proxyReaped = true;
        if (!normalStop) abort.abort(`owned OpenCodex exited early (${code})`);
        return code;
      });
      async function requestSample(due: number): Promise<MemorySample | null> {
        const remaining = due - performance.now();
        if (!ipcOpen || proxyReaped || remaining <= 0) return null;
        const receipt = Promise.withResolvers<MemorySample>();
        pendingSample = { id: ++sampleSequence, resolve: receipt.resolve };
        try {
          proxy.send(sampleSequence);
          return await Promise.race([receipt.promise, exited.then(() => null), delay(remaining, null, { ref: false })]);
        } catch {
          abort.abort("Could not request a fresh sample from the OpenCodex child");
          return null;
        } finally {
          pendingSample = undefined;
        }
      }
      let client: Client | undefined;
      let summary: { valid: boolean; report: object } | undefined;
      try {
        proxy.send({ port: fake.port, prefix: fake.prefix });
        const startup = AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]);
        const proxyReady = await Promise.race([ready.promise, new Promise<never>((_, reject) => {
          const rejectStartup = () => reject(new Error(`OpenCodex readiness not observed: ${String(startup.reason)}`));
          if (startup.aborted) rejectStartup();
          else startup.addEventListener("abort", rejectStartup, { once: true });
        })]);
        if (requiresLimit && proxyReady.memoryLimit !== memoryLimit) throw new Error("OpenCodex child did not report the driver's external memory limit");
        const idleBaseline = await requestSample(performance.now() + 3000);
        if (!idleBaseline || idleBaseline.turns !== 0 || idleBaseline.reservedBytes !== 0 || idleBaseline.preparationBytes !== 0) {
          throw new Error("Could not establish the idle OpenCodex baseline before preflight");
        }
        client = startClient(proxyReady.port);
        // Both wires must deliver their own turn ID before the measurement window opens.
        for (const [index, scenario] of preflight.entries()) {
          const turnId = `${TURN_ID_PREFIX}${index}`;
          fake.expectTurn(turnId, scenario.behavior);
          const proof = await driveTurn(client, turnId, scenario, payloadFor(scenario), startup, smoke);
          const upstream = fake.snapshot();
          if (proof.outcome !== "success" || upstream.requests !== index + 1 || upstream.finished !== index + 1 || upstream.active !== 0
            || upstream.refused || upstream.exceptions || upstream.unregisteredIds || upstream.duplicateIds) {
            throw new Error(`Local proxy ${scenario.route} preflight did not complete one correlated stream: ${JSON.stringify({ proof, upstream })}`);
          }
        }
        const baseline = fake.snapshot();
        const windowStartMs = Date.now() - clock;
        const results = await driveSchedule(client, fake, mode, abort.signal, plan, payloadFor);
        const drainedAtMs = Date.now() - clock;
        // A reply bearing this IPC request's ID is taken after client drain, not just received after it.
        const settleDeadline = performance.now() + 5000;
        let postDrainSample: MemorySample | null = null;
        let returnedToBaseline = false;
        while (performance.now() < settleDeadline) {
          const sample = await requestSample(settleDeadline);
          if (!sample) break;
          postDrainSample = sample;
          returnedToBaseline = sample.turns === idleBaseline.turns && sample.reservedBytes === idleBaseline.reservedBytes
            && sample.preparationBytes === 0 && sample.observedBytes === idleBaseline.observedBytes && fake.active === 0;
          if (returnedToBaseline) break;
          await delay(Math.max(0, Math.min(250, settleDeadline - performance.now())));
        }
        const observed = fake.snapshot();
        const receivedByBehavior = Object.fromEntries(Object.entries(observed.sends).map(([behavior, received]) => [behavior, received - (baseline.sends[behavior as Behavior] ?? 0)]));
        const correlation = fake.correlation();
        const sentAsPlanned = correlation.registered === correlation.receivedOnceWithExpectedOutcome
          && correlation.missing === 0 && correlation.wrongOutcome === 0
          && correlation.duplicateIds === 0 && correlation.unregisteredIds === 0;
        const cancelledAtUpstream = observed.cancelled - baseline.cancelled;
        const failedAtUpstream = observed.injectedStreamErrors - baseline.injectedStreamErrors;
        const { covered, inWindowSamples, maxGapMs } = coverage(memory, windowStartMs, drainedAtMs);
        const memoryCovered = covered && postDrainSample !== null;
        const valid = memoryCovered && returnedToBaseline && results.losses === 0 && sentAsPlanned
          && results.totals.matchedStreams + results.totals.matchedControls === (results.totals.outcomes.success ?? 0)
          && observed.refused === 0 && observed.exceptions === 0 && observed.active === 0
          && cancelledAtUpstream === (results.totals.outcomes.expectedCancellation ?? 0)
          && failedAtUpstream === (results.totals.outcomes.expectedStreamError ?? 0);
        summary = { valid, report: { mode, pattern, payloadShape: shape, offeredMessagesBytes, synthetic: true, capacityTrial,
          nominalRpm: mode === "smoke" ? null : nominalRpm(mode),
          nominalWindowMs: mode === "pilot" ? PILOT_MS : smoke ? null : LOAD_MS, ...results,
          upstream: { receivedByBehavior, sentAsPlanned, cancelledAtUpstream, failedAtUpstream, correlation, preflightTurns: preflight.length,
            fixtureExceptions: observed.exceptions, refused: observed.refused, peakActive: observed.peak, remainingActive: observed.active },
          memory: { windowStartMs, drainedAtMs, memoryCovered, inWindowSamples, maxGapMs, returnedToBaseline, idleBaseline, postDrainSample,
            externalMemoryLimitBytes: memoryLimit, childExternalMemoryLimitBytes: proxyReady.memoryLimit,
            get aggregatePeakRssBytes() { return Math.max(...memory.map(sample => sample.proxyRssBytes + sample.driverAndFixtureRssBytes)); },
            get proxyPeakRssBytes() { return Math.max(...memory.map(sample => sample.proxyRssBytes)); }, samples: memory } } };
      } finally {
        client?.stop();
        normalStop = true;
        let stopIpcSent = false;
        if (!proxyReaped && ipcOpen) {
          try {
            proxy.send("stop");
            stopIpcSent = true;
          } catch {
            abort.abort("Could not send the OpenCodex stop command over IPC");
          }
        }
        const graceful = await Promise.race([exited, delay(9000, null, { ref: false })]);
        if (graceful === null && !proxyReaped) {
          proxy.kill("SIGKILL");
          await Promise.race([exited, delay(3000, null, { ref: false })]);
        }
        const proxyStoppedCleanly = stopIpcSent && graceful === 0 && proxyEnteredShutdown;
        const finalSample = memory.find(sample => sample.sampleId === 0);
        const valid = summary?.valid && proxyStoppedCleanly && !abort.signal.aborted && finalSample?.preparationBytes === 0
          && finalSample.turns === 0 && finalSample.reservedBytes === 0 && finalSample.observedBytes === 0;
        if (!valid) process.exitCode = 1;
        if (summary) console.log(JSON.stringify({ ...summary.report, valid, interruption: abort.signal.reason ?? null,
          stopIpcSent, proxyEnteredShutdown, proxyStoppedCleanly, proxyExitCode: proxy.exitCode, proxyReaped }));
        if (graceful === null) throw new Error("Owned OpenCodex exceeded its shutdown deadline");
        if (!proxyStoppedCleanly) throw new Error(`Owned OpenCodex shutdown failed (exit ${graceful}, acknowledged: ${proxyEnteredShutdown})`);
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
else if (isMode(mode)
  && (pattern === "steady" || pattern === "burst") && (shape === "calibration" || shape === "full-size") && extra.length === 0
  && (mode !== "smoke" || Bun.argv.length === 3) && (mode !== "pilot" || pattern === "steady")) {
  await main(mode, mode === "smoke" ? "burst" : pattern, shape);
} else {
  console.error(usage);
  process.exitCode = 2;
}
