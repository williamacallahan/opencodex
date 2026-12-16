import { ADMISSION, HOST, MODEL, PROVIDER, SAMPLE_INTERVAL_MS, TURN_ID_HEADER, UPSTREAM_KEY, externalMemoryLimit } from "./turn-capacity-workload";

// This entry point is private to the driver's owned subprocess. No argv/env URL is accepted.
if (!process.send || process.argv.length !== 2 || process.env.OPENCODEX_API_AUTH_TOKEN !== ADMISSION) {
  throw new Error("The proxy child can only be started by the turn-capacity driver");
}
const send = process.send.bind(process);
const stopped = new AbortController();
const stop = () => stopped.abort();
const finalSampleRead = Promise.withResolvers<void>();
let parentConnected = true;
process.once("disconnect", () => { parentConnected = false; finalSampleRead.resolve(); stop(); });
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

const announcement = Promise.withResolvers<{ port: number; prefix: string }>();
const announcementTimer = setTimeout(() => announcement.reject(new Error("Missing private upstream announcement")), 5000);
let announced = false;
let sampleNow: ((sampleId: number) => void) | undefined;
process.on("message", (command: unknown) => {
  if (command === "stop") { stop(); return; }
  if (command === "sampled" && stopped.signal.aborted) { finalSampleRead.resolve(); return; }
  if (!announced) {
    clearTimeout(announcementTimer);
    if (typeof command !== "object" || command === null
      || !("port" in command) || typeof command.port !== "number"
      || !Number.isInteger(command.port) || command.port <= 0 || command.port > 65535
      || !("prefix" in command) || typeof command.prefix !== "string"
      || !/^\/fixture-[0-9a-f-]{36}\/v1$/.test(command.prefix)) {
      announcement.reject(new Error("Invalid private upstream announcement"));
      return;
    }
    announced = true;
    announcement.resolve({ port: command.port, prefix: command.prefix });
    return;
  }
  if (sampleNow && typeof command === "number" && Number.isSafeInteger(command) && command > 0) {
    sampleNow(command);
    return;
  }
  process.exitCode = 1;
  stop();
});
const upstream = await announcement.promise;
stopped.signal.throwIfAborted();
const baseUrl = `http://${HOST}:${upstream.port}${upstream.prefix}`;
const { loadConfig, saveConfig } = await import("../src/config");
const { startServer } = await import("../src/server");
const { createReadinessGate } = await import("../src/server/readiness");
const { translatorObservedBufferSnapshot } = await import("../src/lib/translator-budget");
const { getActiveTurnCount } = await import("../src/server/lifecycle");
const { usageLedgerAppendFailureStats } = await import("../src/usage/ledger-append-accounting");
const { inboundBodyBudget } = await import("../src/server/inbound-body-budget");
const { requestPreparationBytes } = await import("../src/server/request-decompress");

saveConfig({
  port: 0,
  hostname: HOST,
  runtimeRole: "standalone",
  defaultProvider: PROVIDER,
  clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
  codexAutoStart: false,
  codexShimAutoRestore: false,
  websockets: false,
  emptyCompletionRetry: false,
  providers: {
    [PROVIDER]: {
      adapter: "openai-responses",
      baseUrl,
      authMode: "key",
      apiKey: UPSTREAM_KEY,
      allowPrivateNetwork: true,
      proxy: null,
      contextWindow: 8_000_000,
      liveModels: false,
      models: [MODEL],
      forwardClientHeaders: [TURN_ID_HEADER],
    },
  },
});
const config = loadConfig();
const fixtureProvider = config.providers[PROVIDER];
if (config.hostname !== HOST || config.defaultProvider !== PROVIDER || Object.keys(config.providers).length !== 1
  || fixtureProvider?.baseUrl !== baseUrl || fixtureProvider.authMode !== "key"
  || fixtureProvider.forwardClientHeaders?.length !== 1 || fixtureProvider.forwardClientHeaders[0] !== TURN_ID_HEADER) {
  throw new Error("OpenCodex did not load the exclusively local fixture configuration");
}

stopped.signal.throwIfAborted();
const readinessGate = createReadinessGate();
const server = startServer(0, { readinessGate });
let sampler: ReturnType<typeof setInterval> | undefined;
try {
  if (!server.port || server.port === upstream.port || server.hostname !== HOST) {
    throw new Error("OpenCodex did not bind a distinct IPv4 loopback listener");
  }
  readinessGate.markReady();
  const sample = (sampleId: number | null) => send({ kind: "sample", sampleId, capturedAt: Date.now(), rssBytes: process.memoryUsage.rss(), cpu: process.cpuUsage(),
    turns: getActiveTurnCount(), observedBytes: translatorObservedBufferSnapshot().currentBytes,
    reservedBytes: inboundBodyBudget.snapshot().reservedBytes, preparationBytes: requestPreparationBytes() });
  sampleNow = sample;
  send({ kind: "ready", port: server.port, externalMemoryLimitBytes: externalMemoryLimit() });
  sampler = setInterval(() => sample(null), SAMPLE_INTERVAL_MS);
  await new Promise<void>(resolve => {
    if (stopped.signal.aborted || !parentConnected) resolve();
    else stopped.signal.addEventListener("abort", () => resolve(), { once: true });
  });
} finally {
  try {
    if (parentConnected) send({ kind: "stopping" });
    await server.stop(true);
    if (parentConnected && sampleNow) {
      sampleNow(0);
      await finalSampleRead.promise;
    }
    // The last ledger write can fail during drain, after the driver's final RSS sample.
    const failures = usageLedgerAppendFailureStats().count;
    if (failures > 0) {
      console.error(`Capacity trial lost ${failures} usage ledger append(s)`);
      process.exitCode = 1;
    }
  } finally {
    clearInterval(sampler);
    sampleNow = undefined;
  }
}
// startServer.stop has drained its listeners, workers, and ledger. Do not leave
// its other process-scoped timers alive in this one-use Bun subprocess.
process.exit(process.exitCode === 1 ? 1 : 0);
