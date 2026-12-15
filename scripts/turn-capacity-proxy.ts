import { ADMISSION, HOST, MODEL, PROVIDER, UPSTREAM_KEY } from "./turn-capacity-workload";

// This entry point is private to the driver's owned subprocess. No argv/env URL is accepted.
if (!process.send || process.argv.length !== 2 || process.env.OPENCODEX_API_AUTH_TOKEN !== ADMISSION) {
  throw new Error("The proxy child can only be started by the turn-capacity driver");
}
const send = process.send.bind(process);
const stopped = new AbortController();
const stop = () => stopped.abort();
let parentConnected = true;
process.once("disconnect", () => { parentConnected = false; stop(); });
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

const upstream = await new Promise<{ port: number; prefix: string }>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Missing private upstream announcement")), 5000);
  process.once("message", (announcement: unknown) => {
    clearTimeout(timer);
    if (typeof announcement !== "object" || announcement === null
      || !("port" in announcement) || typeof announcement.port !== "number"
      || !Number.isInteger(announcement.port) || announcement.port <= 0 || announcement.port > 65535
      || !("prefix" in announcement) || typeof announcement.prefix !== "string"
      || !/^\/fixture-[0-9a-f-]{36}\/v1$/.test(announcement.prefix)) {
      reject(new Error("Invalid private upstream announcement"));
      return;
    }
    resolve({ port: announcement.port, prefix: announcement.prefix });
  });
});
stopped.signal.throwIfAborted();
const baseUrl = `http://${HOST}:${upstream.port}${upstream.prefix}`;
const { loadConfig, saveConfig } = await import("../src/config");
const { startServer } = await import("../src/server");
const { createReadinessGate } = await import("../src/server/readiness");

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
    },
  },
});
const config = loadConfig();
if (config.hostname !== HOST || config.defaultProvider !== PROVIDER || Object.keys(config.providers).length !== 1
  || config.providers[PROVIDER]?.baseUrl !== baseUrl || config.providers[PROVIDER]?.authMode !== "key") {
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
  const { translatorObservedBufferSnapshot } = await import("../src/lib/translator-budget");
  const { getActiveTurnCount } = await import("../src/server/lifecycle");
  const { inboundBodyBudget } = await import("../src/server/inbound-body-budget");
  const sample = () => send({ kind: "sample", rssBytes: process.memoryUsage.rss(), cpu: process.cpuUsage(),
    turns: getActiveTurnCount(), observedBytes: translatorObservedBufferSnapshot().currentBytes,
    reservedBytes: inboundBodyBudget.snapshot().reservedBytes });
  send({ kind: "ready", port: server.port });
  sample();
  sampler = setInterval(sample, 1000);
  await new Promise<void>(resolve => {
    if (stopped.signal.aborted || !parentConnected) resolve();
    else {
      process.once("message", (command: unknown) => {
        if (command !== "stop") process.exitCode = 1;
        stop();
      });
      stopped.signal.addEventListener("abort", () => resolve(), { once: true });
    }
  });
} finally {
  clearInterval(sampler);
  if (parentConnected) send({ kind: "stopping" });
  await server.stop(true);
}
// startServer.stop has drained its listeners, workers, and ledger. Do not leave
// its other process-scoped timers alive in this one-use Bun subprocess.
process.exit(process.exitCode === 1 ? 1 : 0);
