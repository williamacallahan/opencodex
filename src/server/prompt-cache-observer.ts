import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFileAsync } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { registerRetainedStore } from "../lib/app-owned-memory";
import { isTestHomeGuardArmed } from "../lib/test-home-guard";
import { exportPoolSeatReleases, importPoolSeatReleases, setPoolSeatReleaseObserver } from "../lib/pool-seat-release";
import { isRec } from "../claude/inbound-records";
import { didRunOptionalShutdownHooks, registerOptionalAsyncFlushHook, registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { spawnWorker } from "../lib/worker-embed";
import { hasUpstreamRewriters } from "../plugins/upstream-hooks";
import { isCredentialName } from "../lib/outbound-credential-registry";
import { sseFieldValue } from "../lib/sse-decoder";
import { createTranslatorBudget } from "../lib/translator-budget";
import { createSseBlockBuffer, sseDataPayload } from "./sse-payload-rewrite";
import type { NativeMessagesFinishLog } from "./messages-native";
import type { NativeMessagesRequest } from "./messages-native-integrity";
import { credentialDomainFor } from "../protocols/opaque-state";
import { classifyCredential } from "../routing/identity-domains";
import type { OcxProviderConfig, OcxUsage } from "../types";
import { anthropicUsageToOcx, type PassthroughBodyGuard } from "./messages-shared";
import type { NativeOAuthBinding } from "./messages-native-oauth";
import { isClaudeRequestShapeHash } from "./claude-request-shape";
import { PromptCacheContinuity, type ContinuityEstimate, type ContinuityTurn } from "./prompt-cache-continuity";
import { resetPromptCacheBreaks } from "./prompt-cache-breaks";
import type { PromptCacheOutcomeInput } from "./prompt-cache-outcome";
import type { PrefixWalk } from "./prompt-cache-prefix";
import { PromptCacheReuseLedger, type ReuseClassification, type SendObservation } from "./prompt-cache-reuse";
import type { RequestLogContext } from "./request-log";

/** `completed` is the worker generation's shared completion counter, incremented after each reply. */
export interface PrefixWorkerRequest { id: number; chunks: Uint8Array[]; encoding: string | null; completed: SharedArrayBuffer }
export type PrefixWorkerReply = { id: number; prefix: PrefixWalk } | { id: number; failed: true; error: string };
/** Which observation step faulted; logged so a recurring fault names its path. */
type ObservationFault = "worker_error" | "reply_failed" | "handoff_failed" | "bytes_changed" | "deadline";
type ObservationReason = "unsupported_transport" | "count_tokens" | "local_answer" | "combo_parent" | "combo_child"
  | "hidden_account" | "worker_failed" | "request_failed" | "model_mismatch" | "send_unavailable" | "credential_override" | "prefill_unavailable" | "usage_unavailable";
export type NativeCacheReuse = Omit<ReuseClassification, "reuse_reason"> & {
  reuse_reason: ReuseClassification["reuse_reason"] | ObservationReason;
};
interface NativeSendOptions {
  wire: NativeMessagesRequest;
  strict: boolean;
  bodyBytes: number;
  provider: OcxProviderConfig;
  account?: NativeOAuthBinding["snapshot"];
  providerAccountUuid?: string;
  countTokens?: boolean;
  comboChild?: boolean;
  sessionKey?: string | null;
}
interface ObservedSend {
  id: number;
  provider: string;
  model: string;
  ticket?: SendObservation;
  body?: string | Uint8Array;
  wireBytes?: number;
  encoding?: string | null;
  usage?: OcxUsage;
  finalUsage?: OcxUsage | null;
  rawStreamObserved?: true;
  failure?: ObservationReason;
  hashPending?: true;
  finished?: true;
  outcome?: NativeCacheReuse;
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const utf8Encoder = new TextEncoder();
const CONTINUITY_FLUSH_DELAY_MS = 60_000;
const CONTINUITY_MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const POOL_SEAT_RELEASES_MAX_SNAPSHOT_BYTES = 64 * 1024;
let testContinuitySnapshotPath: string | undefined;

export function setContinuityPersistencePathForTests(path: string | undefined): void {
  testContinuitySnapshotPath = path;
}

function continuitySnapshotPath(): string | undefined {
  if (testContinuitySnapshotPath !== undefined) return testContinuitySnapshotPath;
  return isTestHomeGuardArmed() ? undefined : join(getConfigDir(), "prompt-cache-continuity.json");
}

function poolSeatReleaseSnapshotPath(): string | undefined {
  const file = continuitySnapshotPath();
  return file === undefined ? undefined : join(file, "..", "pool-seat-releases.json");
}

const handoffLimits = { binaryChunkBytes: 1048576, stringChunkUnits: 262144, chunkOverheadBytes: 256 };
const WORKER_IDLE_TERMINATE_MS = 60_000;
const WORKER_RECYCLE_MAX_JOBS = 250;
const WORKER_RECYCLE_MAX_BYTES = 512 * 1024 * 1024;
// A worker faults only after deadlineMs without a completion while the main loop stays responsive:
// a check more than maxTimerLagMs late restarts the window, because a stalled main thread (CPU quota,
// GC) is not evidence against the worker. Lag never extends a window past maxNoProgressMs of wall time,
// so a hung worker on a chronically lagging hub still faults. A faulted worker is rebuilt after a doubling backoff.
export const workerRecovery = { deadlineMs: 10000, checkMs: 250, maxTimerLagMs: 250, maxNoProgressMs: 60000, firstBackoffMs: 1000, maxBackoffMs: 300000 };
const faultDetail = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : typeof error).slice(0, 200);

class NativeCacheObserver {
  readonly ledger = new PromptCacheReuseLedger();
  readonly continuity = new PromptCacheContinuity();
  readonly bindings = new WeakMap<RequestLogContext, ObservedSend>();
  readonly pending = new Map<number, ObservedSend>();
  readonly detachShutdown = registerOptionalShutdownHook("prompt-cache-observations", () => stopNativePromptCacheObservations());
  readonly detachContinuityFlush = registerOptionalAsyncFlushHook("prompt-cache-continuity", async () => { await this.flushContinuityAsync(); });
  readonly detachContinuityMemory = registerRetainedStore({
    id: "prompt_cache_continuity",
    category: "caches",
    passiveEvictable: true,
    snapshot: () => this.continuity.memorySnapshot(),
    evictOldest: () => this.continuity.evictOldest(),
  });
  continuityFlushTimer?: ReturnType<typeof setTimeout>;
  continuityDirty = false;
  poolSeatReleasesDirty = false;
  snapshotWriteQueue: Promise<void> = Promise.resolve();
  snapshotEpoch = 0;
  worker?: Worker;
  workerProgress?: { completed: Uint32Array<SharedArrayBuffer>; posted: number };
  deadline?: ReturnType<typeof setTimeout>;
  workerIdleTimer?: ReturnType<typeof setTimeout>;
  workerInFlight = 0;
  workerJobs = 0;
  workerBytes = 0;
  workerRetryAt = 0;
  workerFaults = 0;
  nextId = 0;

  constructor() {
    this.loadContinuity();
    this.loadPoolSeatReleases();
    setPoolSeatReleaseObserver(() => {
      if (!poolSeatReleaseSnapshotPath()) return;
      this.poolSeatReleasesDirty = true;
      this.schedulePersistenceFlush();
    });
  }

  loadContinuity(): void {
    const file = continuitySnapshotPath();
    if (!file) return;
    try {
      if (statSync(file).size > CONTINUITY_MAX_SNAPSHOT_BYTES) return;
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      this.continuity.importSnapshot(parsed);
    } catch {
      // Missing or invalid continuity snapshot starts fresh without blocking startup.
    }
  }

  loadPoolSeatReleases(): void {
    const file = poolSeatReleaseSnapshotPath();
    if (!file) return;
    try {
      if (statSync(file).size > POOL_SEAT_RELEASES_MAX_SNAPSHOT_BYTES) return;
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      importPoolSeatReleases(parsed);
    } catch {
      // Missing or invalid release snapshot starts fresh without blocking startup.
    }
  }

  schedulePersistenceFlush(): void {
    if (this.continuityFlushTimer) return;
    this.continuityFlushTimer = setTimeout(() => {
      this.continuityFlushTimer = undefined;
      void this.flushContinuityAsync();
    }, CONTINUITY_FLUSH_DELAY_MS);
    this.continuityFlushTimer.unref();
  }

  scheduleContinuityFlush(): void {
    if (!continuitySnapshotPath()) return;
    this.continuityDirty = true;
    this.schedulePersistenceFlush();
  }

  writeSnapshotAsync(file: string, payload: unknown): Promise<void> {
    const epoch = this.snapshotEpoch;
    this.snapshotWriteQueue = this.snapshotWriteQueue.then(async () => {
      try {
        if (this.snapshotEpoch !== epoch) return;
        const serialized = JSON.stringify(payload);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await atomicWriteFileAsync(file, serialized, undefined, undefined, {
          shouldCommit: () => this.snapshotEpoch === epoch,
        });
      } catch {
        // Continuity persistence is best-effort telemetry; never fail shutdown or turns on I/O errors.
      }
    });
    return this.snapshotWriteQueue;
  }

  flushContinuityAsync(): Promise<void> {
    if (this.continuityFlushTimer) {
      clearTimeout(this.continuityFlushTimer);
      this.continuityFlushTimer = undefined;
    }
    const writes: Promise<void>[] = [];
    const continuityFile = continuitySnapshotPath();
    if (continuityFile && this.continuityDirty) {
      this.continuityDirty = false;
      writes.push(this.writeSnapshotAsync(continuityFile, this.continuity.exportSnapshot()));
    }
    const releaseFile = poolSeatReleaseSnapshotPath();
    if (releaseFile && this.poolSeatReleasesDirty) {
      this.poolSeatReleasesDirty = false;
      writes.push(this.writeSnapshotAsync(releaseFile, exportPoolSeatReleases()));
    }
    return writes.length === 0 ? Promise.resolve() : Promise.all(writes).then(() => undefined);
  }

  writeSnapshot(file: string, payload: unknown): void {
    this.snapshotEpoch += 1;
    try {
      mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      // Continuity persistence is best-effort telemetry; never fail shutdown or turns on I/O errors.
    }
  }

  flushContinuity(): void {
    if (this.continuityFlushTimer) {
      clearTimeout(this.continuityFlushTimer);
      this.continuityFlushTimer = undefined;
    }
    const continuityFile = continuitySnapshotPath();
    if (continuityFile && this.continuityDirty) {
      this.continuityDirty = false;
      this.writeSnapshot(continuityFile, this.continuity.exportSnapshot());
    }
    const releaseFile = poolSeatReleaseSnapshotPath();
    if (releaseFile && this.poolSeatReleasesDirty) {
      this.poolSeatReleasesDirty = false;
      this.writeSnapshot(releaseFile, exportPoolSeatReleases());
    }
  }

  unknown(reason: ObservationReason | ReuseClassification["reuse_reason"]): NativeCacheReuse {
    return { reuse_expectation: "unknown", reuse_reason: reason, reuse_scope: "process", reuse_epoch: this.ledger.epoch,
      reuse_coverage: "partial", reuse_coverage_reason: "unsupported_shape" };
  }
  release(send: ObservedSend): void {
    if (send.ticket) this.ledger.releaseSend(send.ticket);
    this.pending.delete(send.id);
    send.body = undefined;
    send.hashPending = undefined;
  }
  capture(logCtx: RequestLogContext, options: NativeSendOptions): void {
    const previous = this.bindings.get(logCtx);
    if (previous) this.release(previous);
    const send: ObservedSend = { id: ++this.nextId, provider: logCtx.provider, model: logCtx.model };
    this.bindings.set(logCtx, send);
    if (options.comboChild) { send.failure = "combo_child"; return; }
    const url = new URL(options.wire.url);
    const body = options.wire.body;
    if (options.countTokens || url.pathname.endsWith("/count_tokens")) { send.failure = "count_tokens"; return; }
    if (logCtx.localTerminalReason !== undefined) { send.failure = "local_answer"; return; }
    if (didRunOptionalShutdownHooks() || !credentialDomainFor({ ...options.provider, baseUrl: url.href })?.firstPartyAnthropic
      || (!options.strict && hasUpstreamRewriters()) || "fetch" in options.provider) {
      send.failure = "unsupported_transport";
      return;
    }
    if (Object.keys(options.provider.headers ?? {}).some(isCredentialName)) { send.failure = "credential_override"; return; }
    if (performance.now() < this.workerRetryAt) { send.failure = "worker_failed"; return; }
    const headers = new Headers(options.wire.headers);
    const credential = options.account
      ? `oauth:${options.account.provider}:${options.account.accountId}:${options.providerAccountUuid ?? options.account.generation}`
      : options.provider.apiKey ? `key:${digest(options.provider.apiKey)}` : null;
    const cacheDomain = classifyCredential({ provider: "anthropic", credentialId: credential ?? "" }).cacheDomain;
    const conversationBase = options.sessionKey ?? logCtx.conversationId;
    const agentScope = isClaudeRequestShapeHash(logCtx.claudeRequestShape?.agentId)
      ? logCtx.claudeRequestShape.agentId
      : logCtx.harnessAgentId;
    const conversation = conversationBase && conversationBase.length <= 1024
      ? digest(agentScope ? `${conversationBase}\0${agentScope}` : conversationBase)
      : undefined;
    const sourceBytes = typeof body === "string" ? body.length * 2 : body.byteLength;
    const chunkCount = Math.ceil(typeof body === "string" ? body.length / (handoffLimits.stringChunkUnits - 1) : body.byteLength / handoffLimits.binaryChunkBytes);
    // Reserve the retained source, transferred chunks, worker concatenation, and bounded copy scratch.
    const reservation = sourceBytes + options.bodyBytes * 2 + handoffLimits.binaryChunkBytes + chunkCount * handoffLimits.chunkOverheadBytes;
    const ticket = this.ledger.observeSend({ sendId: `${this.ledger.epoch}:${send.id}`, account: credential, cacheDomain,
      destination: JSON.stringify([url.origin + url.pathname + url.search, headers.get("anthropic-version"), headers.get("anthropic-beta")]),
      model: send.model, bodyBytes: reservation,
      ...(conversation ? { conversation } : {}),
    });
    send.ticket = ticket;
    if (ticket.rejected) return;
    send.body = body;
    send.wireBytes = options.bodyBytes;
    send.encoding = headers.get("content-encoding");
    this.pending.set(send.id, send);
  }
  confirm(send: ObservedSend | undefined, message: unknown): void {
    if (!send?.ticket || send.failure || send.usage || send.body === undefined) return;
    if (isRec(message) && typeof message.model === "string" && message.model !== send.model) {
      send.failure = "model_mismatch";
      this.release(send);
      return;
    }
    if (!this.ledger.confirmPrefill(send.ticket, { type: "message_start", message })) return;
    if (!isRec(message) || !isRec(message.usage)) return;
    send.usage = anthropicUsageToOcx(message.usage);
    send.hashPending = true;
    this.handoff(send).catch(error => this.failWorker("handoff_failed", faultDetail(error)));
  }
  async handoff(send: ObservedSend): Promise<void> {
    // Yield before allocation or worker startup; a resolved Promise would not yield to I/O.
    await Bun.sleep(0);
    if (!this.pending.has(send.id) || send.body === undefined) return;
    const body = send.body;
    let chunks: Uint8Array[];
    let copied = 0;
    if (typeof body === "string") {
      chunks = [];
      for (let offset = 0; offset < body.length;) {
        let end = Math.min(offset + handoffLimits.stringChunkUnits, body.length);
        const last = body.charCodeAt(end - 1);
        if (end < body.length && last >= 0xd800 && last <= 0xdbff) end--;
        const chunk = utf8Encoder.encode(body.slice(offset, end));
        offset = end;
        chunks.push(chunk);
        copied += chunk.byteLength;
        await Bun.sleep(0);
        if (!this.pending.has(send.id)) return;
      }
    } else {
      // Copy binary wire payloads into one contiguous transferable ArrayBuffer so postMessage
      // transfers a single handle instead of N per-chunk buffers while still yielding per slice.
      const combined = new Uint8Array(body.byteLength);
      for (let offset = 0; offset < body.byteLength;) {
        const end = Math.min(offset + handoffLimits.binaryChunkBytes, body.byteLength);
        combined.set(body.subarray(offset, end), offset);
        copied += end - offset;
        offset = end;
        await Bun.sleep(0);
        if (!this.pending.has(send.id)) return;
      }
      chunks = [combined];
    }
    if (copied !== send.wireBytes) { this.failSend(send, "bytes_changed", `copied=${copied} wire=${send.wireBytes}`); return; }
    send.body = undefined;
    if (this.workerIdleTimer) { clearTimeout(this.workerIdleTimer); this.workerIdleTimer = undefined; }
    if (!this.worker) {
      const worker = spawnWorker(new URL("./prompt-cache-observation-worker.ts", import.meta.url).href, "prompt-cache-observation-worker");
      this.worker = worker;
      this.workerProgress = { completed: new Uint32Array(new SharedArrayBuffer(Uint32Array.BYTES_PER_ELEMENT)), posted: 0 };
      this.workerInFlight = 0;
      this.workerJobs = 0;
      this.workerBytes = 0;
      // A terminated worker's late events must not fault its replacement.
      worker.onmessage = (event: MessageEvent<PrefixWorkerReply>) => { if (this.worker === worker) this.accept(event.data); };
      worker.onerror = event => { if (this.worker === worker) this.failWorker("worker_error", String(event.message || event.type).slice(0, 200)); };
    }
    const progress = this.workerProgress!;
    this.workerInFlight += 1;
    // The shared counter is cloned by reference, never transferred.
    this.worker.postMessage({ id: send.id, chunks, encoding: send.encoding ?? null, completed: progress.completed.buffer } satisfies PrefixWorkerRequest,
      chunks.map(chunk => chunk.buffer));
    progress.posted = (progress.posted + 1) >>> 0;
    this.armDeadline();
  }
  stopWorkerClean(): void {
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = undefined;
    if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = undefined;
    this.workerProgress = undefined;
    this.workerInFlight = 0;
    this.workerJobs = 0;
    this.workerBytes = 0;
    this.worker?.terminate();
    this.worker = undefined;
  }
  armWorkerIdle(): void {
    if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = undefined;
    if (!this.worker || this.workerInFlight > 0) return;
    if (this.workerJobs >= WORKER_RECYCLE_MAX_JOBS || this.workerBytes >= WORKER_RECYCLE_MAX_BYTES) {
      this.stopWorkerClean();
      return;
    }
    this.workerIdleTimer = setTimeout(() => {
      this.workerIdleTimer = undefined;
      if (this.workerInFlight === 0) this.stopWorkerClean();
    }, WORKER_IDLE_TERMINATE_MS);
    this.workerIdleTimer.unref();
  }
  // The log tap sees client-facing rewrites. This bounded raw prefill observation cannot
  // use that transformed model identity, and its budget must not consume the relay's budget.
  rawResponse(source: ReadableStream<Uint8Array>, logCtx: RequestLogContext): ReadableStream<Uint8Array> {
    const send = this.bindings.get(logCtx);
    if (!send?.ticket || send.ticket.rejected || send.failure) return source;
    send.rawStreamObserved = true;
    const budget = createTranslatorBudget();
    const decoder = new TextDecoder();
    const frames = createSseBlockBuffer(budget, bytes => {
      if (bytes > 65536) throw new Error("prefill_observation_limit");
    });
    let remaining = 65536;
    let scanning = true;
    const stop = () => { if (!scanning) return; scanning = false; frames.clear(); budget.dispose(); };
    const inspect = (chunk: Uint8Array) => {
      const length = Math.min(remaining, chunk.byteLength);
      remaining -= length;
      frames.append(decoder.decode(chunk.subarray(0, length), { stream: true }));
      let frame;
      while ((frame = frames.next()) !== null) {
        const event = frame.block.split(/\r\n?|\n/).map(line => sseFieldValue(line, "event")).findLast(name => name !== null);
        if (event !== undefined && event !== "message_start") continue;
        const text = sseDataPayload(frame.block);
        if (!text) continue;
        let payload: unknown;
        try { payload = JSON.parse(text); } catch { continue; }
        if (isRec(payload) && payload.type === "message_start") this.confirm(send, payload.message);
        if (send.usage || send.failure) { stop(); return; }
      }
      frames.compact();
      if (remaining === 0) throw new Error("prefill_observation_limit");
    };
    const reader = source.getReader();
    return new ReadableStream<Uint8Array>({
      pull: async controller => {
        let next: Awaited<ReturnType<typeof reader.read>>;
        try { next = await reader.read(); }
        catch (error) { stop(); reader.releaseLock(); throw error; }
        if (next.done) { stop(); reader.releaseLock(); controller.close(); return; }
        controller.enqueue(next.value);
        if (!scanning) return;
        try { inspect(next.value); }
        catch {
          send.failure = "prefill_unavailable";
          this.release(send);
          stop();
        }
      },
      cancel: async reason => {
        stop();
        try { await reader.cancel(reason); } finally { reader.releaseLock(); }
      },
    });
  }
  accept(reply: PrefixWorkerReply): void {
    this.workerInFlight = Math.max(0, this.workerInFlight - 1);
    this.workerJobs += 1;
    const send = this.pending.get(reply.id);
    this.workerBytes += send?.wireBytes ?? 0;
    if (!send?.ticket) { this.armWorkerIdle(); return; }
    send.hashPending = undefined;
    // The worker survives a failed walk; only that turn's reuse becomes unknown.
    if ("failed" in reply) { this.failSend(send, "reply_failed", reply.error); this.armWorkerIdle(); return; }
    this.workerFaults = 0;
    this.ledger.resolvePrefix(send.ticket, reply.prefix);
    if (send.finished) this.release(send);
    this.armDeadline();
    this.armWorkerIdle();
  }
  // Reads the worker's shared completion counter, which advances even while its replies wait
  // behind a stalled main thread. New posts never extend a running window.
  armDeadline(): void {
    const progress = this.workerProgress;
    if (!progress || this.deadline !== undefined) return;
    let seen = Atomics.load(progress.completed, 0);
    if (seen === progress.posted) return;
    let quietSince = performance.now();
    let progressAt = quietSince;
    let dueAt = quietSince + workerRecovery.checkMs;
    const check = () => {
      if (this.workerProgress !== progress) return;
      this.deadline = undefined;
      const now = performance.now();
      const completed = Atomics.load(progress.completed, 0);
      if (completed === progress.posted) return;
      const lag = Math.max(0, now - dueAt);
      if (completed !== seen) progressAt = now;
      if (completed !== seen || lag > workerRecovery.maxTimerLagMs) quietSince = now;
      seen = completed;
      const quietMs = now - quietSince;
      if (quietMs >= workerRecovery.deadlineMs || now - progressAt >= workerRecovery.maxNoProgressMs) {
        this.failWorker("deadline", `posted=${(progress.posted - completed) >>> 0} no_progress_ms=${Math.round(now - progressAt)}`
          + ` responsive_ms=${Math.round(quietMs)} timer_lag_ms=${Math.round(lag)}`);
        return;
      }
      dueAt = now + workerRecovery.checkMs;
      this.deadline = setTimeout(check, workerRecovery.checkMs);
      this.deadline.unref();
    };
    this.deadline = setTimeout(check, workerRecovery.checkMs);
    this.deadline.unref();
  }
  failSend(send: ObservedSend, fault: ObservationFault, detail: string): void {
    send.failure = "worker_failed";
    this.release(send);
    this.armDeadline();
    console.warn(`[prompt-cache] observation fault=${fault} detail=${JSON.stringify(detail)}; this turn's cache reuse is unknown`);
  }
  failWorker(fault: ObservationFault, detail: string): void {
    this.stopWorkerClean();
    let affected = 0;
    for (const send of this.pending.values()) {
      send.failure = "worker_failed";
      this.release(send);
      affected++;
    }
    const backoff = Math.min(workerRecovery.firstBackoffMs * 2 ** this.workerFaults++, workerRecovery.maxBackoffMs);
    this.workerRetryAt = performance.now() + backoff;
    console.warn(`[prompt-cache] observation worker fault=${fault} detail=${JSON.stringify(detail)} affected=${affected}`
      + ` retry_ms=${backoff}; cache reuse is unknown until the worker is rebuilt`);
  }
  finish(logCtx: RequestLogContext | undefined, input: PromptCacheOutcomeInput): { reuse: NativeCacheReuse; physical?: Pick<PromptCacheOutcomeInput, "provider" | "servedModel" | "usage" | "usageStatus" | "wireParsed" | "nativeCacheWire"> } {
    const send = logCtx && this.bindings.get(logCtx);
    const excluded = input.comboParent ? "combo_parent" : input.locallyAnswered ? "local_answer" : !input.succeeded ? "request_failed" : undefined;
    const usage = send?.finalUsage === undefined ? send?.usage : send.finalUsage ?? undefined;
    let reuse = excluded ? this.unknown(excluded) : send?.outcome ?? (send?.failure ? this.unknown(send.failure)
      : send?.ticket ? this.ledger.classify(send.ticket) : this.unknown(logCtx?.nativeCacheProvider !== undefined && logCtx.nativeCacheProvider === logCtx.sentProvider ? "hidden_account" : "unsupported_transport"));
    if (reuse.expected_cached_tokens !== undefined) {
      const cached = usage?.cacheReadInputTokens ?? usage?.cachedInputTokens;
      reuse = typeof cached === "number" && Number.isSafeInteger(cached) && cached >= 0
        ? { ...reuse, lost_cached_tokens: Math.max(0, reuse.expected_cached_tokens - cached) }
        : this.unknown("usage_unavailable");
    }
    if (send) send.outcome = reuse;
    return { reuse, ...(send && (send.usage || send.finalUsage !== undefined) && !excluded ? { physical: { provider: send.provider, servedModel: send.model,
      usage, usageStatus: usage ? "reported" : "unreported", wireParsed: true, nativeCacheWire: true } } : {}) };
  }
  complete(logCtx: RequestLogContext): void {
    const send = this.bindings.get(logCtx);
    if (!send) return;
    send.finished = true;
    // Only an already-confirmed hashing job may outlive the native send's finish.
    if (!send.hashPending) this.release(send);
  }
  close(): void {
    this.snapshotEpoch += 1;
    setPoolSeatReleaseObserver(undefined);
    this.detachShutdown();
    this.detachContinuityFlush();
    this.detachContinuityMemory();
    this.flushContinuity();
    this.stopWorkerClean();
    for (const send of this.pending.values()) this.release(send);
    this.ledger.close();
  }
}
let observer: NativeCacheObserver | undefined;
const observations = () => observer ??= new NativeCacheObserver();

/** Strict commit runs after final integrity checks; mutable plugin paths remain explicitly unknown. */
export function observeNativePromptCacheSend(logCtx: RequestLogContext, options: NativeSendOptions): void {
  observations().capture(logCtx, options);
}
export function observeNativePromptCacheFinish(logCtx: RequestLogContext, finish: NativeMessagesFinishLog): NativeMessagesFinishLog {
  return (status, message, meta) => {
    try { finish(status, message, meta); }
    finally { observer?.complete(logCtx); }
  };
}
export function confirmNativePromptCachePrefill(logCtx: RequestLogContext, message: unknown): void {
  const send = observer?.bindings.get(logCtx);
  if (!send?.rawStreamObserved) observer?.confirm(send, message);
}
export function nativePromptCacheObservation(logCtx: RequestLogContext): PassthroughBodyGuard["onPrefill"] {
  const owner = observer;
  const send = owner?.bindings.get(logCtx);
  if (!owner || !send?.ticket || send.ticket.rejected) return undefined;
  return Object.assign((message: unknown) => {
    if (!send.rawStreamObserved) owner.confirm(send, message);
  }, { usage: (usage: OcxUsage | undefined) => {
    send.finalUsage = usage ? { ...usage } : null;
    if (send.ticket) owner.ledger.reconcileUsage(send.ticket, usage && {
      read: usage.cacheReadInputTokens ?? usage.cachedInputTokens, write: usage.cacheCreationInputTokens,
    });
  } });
}
export function observeNativePromptCacheResponse(source: ReadableStream<Uint8Array>, logCtx: RequestLogContext): ReadableStream<Uint8Array> {
  return observer?.rawResponse(source, logCtx) ?? source;
}
export function nativePromptCacheOutcome(logCtx: RequestLogContext | undefined, input: PromptCacheOutcomeInput) {
  return observations().finish(logCtx, input);
}
/** Continuity records survive hub restarts on disk, while the prefix ledger stays process-local. */
export function estimatePromptCacheContinuity(turn: ContinuityTurn): ContinuityEstimate | undefined {
  const obs = observations();
  const estimate = obs.continuity.observe(turn);
  obs.scheduleContinuityFlush();
  return estimate;
}
export function stopNativePromptCacheObservations(): void {
  resetPromptCacheBreaks();
  observer?.close();
  observer = undefined;
}
