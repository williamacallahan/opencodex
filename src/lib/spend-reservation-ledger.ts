/**
 * Durable token spend reservation, above the send-count workflow guard (#4546).
 *
 * The count cap treats a 1k-token send and a 150k-token send as the same unit, and the
 * in-memory ledger forgets everything on restart: an exhausted root came back with a fresh
 * allowance after every relaunch, and a second process never saw the first one's spend at
 * all. This ledger reserves TOKENS before dispatch and rebuilds its state from a journal
 * under the opencodex home directory, so an exhausted scope is still exhausted after a
 * restart.
 *
 * A reservation is always the request's whole input plus its ENFORCEABLE output ceiling --
 * the caller's max_output_tokens, or the model's documented cap when the caller sent none.
 * Never an optimistic estimate, and never shrunk by a cache-hit expectation: a prefix that
 * misses is billed in full, so the safety figure reserves as if it misses. Cache
 * expectations may inform efficiency reporting; they do not move this number.
 *
 * Admission requires, at every scope that applies at once -- root workflow, authenticated
 * identity, and account pool:
 *
 *   settled spend + in-flight reservations + unresolved spend + this reservation <= limit
 *
 * Unresolved spend is the conservative residue of a send whose usage frame was lost: the
 * tokens may have been billed, so the reservation is moved to unresolved rather than
 * released. Minting a new root id mints no new budget because the identity and pool scopes
 * still hold the spend.
 *
 * SUPPORTED TOPOLOGY: one live writer owns one OPENCODEX_HOME journal. Every server and
 * direct shared-ledger caller must hold the state-directory SQLite lease before replay,
 * append or compaction. Independent homes remain independent; multi-host shared storage
 * still needs a distributed transaction boundary and is outside this local lease.
 *
 * Five properties this file owes its callers. Each one was absent in the first draft, and a
 * budget that can be bypassed is worse than no budget because it looks like protection:
 *
 * 1. IDENTITY OF A SEND. A send id is either KNOWN -- and then reserving it again is refused
 *    rather than waved through booking nothing -- or FULLY forgotten, and then it books a
 *    fresh reservation. There is no third state where the ledger recognises an id and
 *    charges nothing for it, which is what let one id authorise unlimited physical sends.
 * 2. DURABILITY BEFORE ADMISSION. Under a configured limit the reserve record must be on
 *    disk before the request is admitted. Failing open on a disk-full or permission error
 *    forgets the request across a restart, which is the exact case durability exists for.
 *    Observe-only mode still admits, and says so through `durable: false`.
 * 3. REPLAY VALIDATES. Every journal record is checked field by field before it moves a
 *    counter. A corrupt record in the MIDDLE of the file would silently undercount, so it
 *    fails accounting closed instead; only an unparseable FINAL line -- a torn tail write --
 *    is dropped quietly.
 * 4. BOUNDED RETENTION. Cleanup runs automatically, writes durable tombstones so replay
 *    cannot resurrect what it removed, and compacts the journal to a checkpoint. When
 *    nothing can be evicted safely, admission is refused rather than made room for by
 *    forgetting an exhausted scope -- forgetting one is the laundering this layer prevents.
 * 5. NOTHING IDENTIFYING ON DISK. Root ids come from a client header and identity ids are
 *    credential ids, so the journal stores salted aliases only, under owner-only permissions
 *    that are re-applied to an EXISTING file rather than trusted from its creation.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
// Definition-site import, not the ../config barrel -- same reasoning as
// src/quota/reset-seen-store.ts: the barrel pulls ~154 modules into a hot path.
import { getConfigDir } from "../config/paths";
// Type-only, so it is erased before this module has a runtime import graph at all. The
// config SHAPE is what this file needs; the config loader is what the note above keeps out.
import type { OcxSpendConfig, OcxSpendScopeConfig } from "../types/config";
import { resolvePoolAliases } from "./spend-pool-continuity";
import { hashSpendAlias, validatePoolAliasOwners } from "./spend-pool-alias-validation";
import { assertNotRealHomeUnderTest } from "./test-home-guard";
import { recordStorageWrite } from "./runtime-telemetry-store";
import { registerOptionalAsyncFlushHook } from "./optional-shutdown-hooks";
import {
  assertSafeLedgerFile,
  hardenLedgerFile,
  inspectSafeLedgerFile,
  ledgerEntryExists,
  setSpendJournalFaultForTests,
  SpendJournalFileWriter,
  SpendLedgerFileRefusedError,
  type SpendJournalFaultStep,
  type SpendLedgerFileRefusal,
  type SpendLedgerFileRole,
} from "./spend-journal-io";
import {
  canEnqueueSpendJournalOp,
  flushSpendJournalWorker,
  hasActiveSpendJournalWorker,
  hasPendingSpendJournalWorkerOps,
  quiesceSpendJournalWorker,
  runSpendJournalWorkerRequest,
  SPEND_JOURNAL_MAX_QUEUED_BYTES,
} from "./spend-journal-worker-client";
import { assertSpendLedgerOwnerHeld, assertStorageOwned, bindSpendLedgerOwnerHome, mintSpendLedgerStorage, onSpendLedgerOwnerReleased, resetSpendLedgerOwnerBindingForTest, SpendLedgerOwnerError, spendLedgerOwnerSnapshot, spendLedgerStoragePath, type SpendLedgerStorage } from "./spend-ledger-owner";

export {
  setSpendJournalFaultForTests,
  SpendLedgerFileRefusedError,
  type SpendJournalFaultStep,
  type SpendLedgerFileRefusal,
  type SpendLedgerFileRole,
};

// The singleton belongs to the state directory it was built for. Releasing ownership hands that
// directory to whoever comes next, so the in-memory copy goes with it and the next construction
// replays the journal.
const openJournalClosers = new Set<() => void>();
function closeAllOpenSpendJournals(): void {
  for (const close of openJournalClosers) {
    try { close(); } catch { /* best effort */ }
  }
}
onSpendLedgerOwnerReleased(() => {
  disposeAllObserveBatches();
  closeAllOpenSpendJournals();
  sharedLedger = undefined;
});

export const SPEND_LEDGER_JOURNAL_FILENAME = "spend-ledger.jsonl";
/**
 * Per-install alias salt, beside the journal. Losing it is exactly as bad as losing the
 * journal -- both reset accounting, both live in the same 0700 directory -- so it is not a
 * new weakness, and keeping it out of the journal stops a copied or attached journal from
 * being reversible by dictionary attack on guessable pool and identity ids.
 */
export const SPEND_LEDGER_SALT_FILENAME = "spend-ledger.salt";

export type SpendScope = "root" | "identity" | "pool";

export interface SpendScopeLimit {
  /**
   * Approved token ceiling for the scope. Undefined means OBSERVE ONLY: spend is still
   * accounted and reported, but nothing is refused. That is the unconfigured default --
   * an install that never opted in keeps the count caps and is not newly refused.
   */
  readonly maxTokens?: number;
}

export interface SpendReservationPolicy {
  /** Exact historical salted pool alias -> canonical provider. Malformed input fails closed. */
  readonly poolAliases?: unknown;
  readonly canonicalProviderIds?: readonly string[];
  readonly root: SpendScopeLimit;
  readonly identity: SpendScopeLimit;
  readonly pool: SpendScopeLimit;
  /**
   * How long a dormant scope's accounting is retained. A scope may be dropped only when it
   * is BOTH inactive (no open reservation) AND not exhausted inside this window; dropping
   * an exhausted scope would hand it a fresh allowance on next use.
   */
  readonly retentionMs: number;
  /**
   * Hard ceiling on tracked scopes. Retention alone bounds nothing: a caller minting a fresh
   * root id per request fills the map long before the window elapses. At the ceiling the
   * ledger evicts the oldest scope that is safe to forget -- idle, under its limit, past
   * retention -- and if there is none it REFUSES the new scope. Refusing is the only answer
   * left: the alternative is evicting an exhausted scope, which hands it a fresh allowance.
   */
  readonly maxTrackedScopes?: number;
  /** Hard ceiling on remembered send ids, with the same evict-or-refuse rule. */
  readonly maxTrackedSends?: number;
  /**
   * Journal records after which the file is compacted into a single checkpoint. Without
   * this the file grows forever even while the in-memory maps stay bounded, and replay
   * resurrects every entry cleanup removed.
   */
  readonly compactAfterRecords?: number;
}

const DEFAULT_MAX_TRACKED_SCOPES = 4_096;
const DEFAULT_MAX_TRACKED_SENDS = 16_384;
const DEFAULT_COMPACT_AFTER_RECORDS = 8_192;

/**
 * Unconfigured default: every limit undefined, so token accounting runs in observe-only
 * mode and the count caps remain the only enforcement. Real numbers belong behind
 * explicit operator configuration.
 */
export const DEFAULT_SPEND_RESERVATION_POLICY: SpendReservationPolicy = {
  root: {},
  identity: {},
  pool: {},
  retentionMs: 7 * 24 * 60 * 60_000,
};

export interface SpendScopes {
  readonly rootId?: string;
  readonly identityId?: string;
  readonly poolId?: string;
}

export interface SpendUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Immutable numeric ceilings captured by one request; totals and capacity remain shared. */
export type SpendAdmissionPolicy = Readonly<Pick<SpendReservationPolicy, "root" | "identity" | "pool">>;

export interface SpendReservationRequest {
  readonly admissionPolicy?: SpendAdmissionPolicy;
  /** Stable id of the physical send. Settlement is idempotent on this key. */
  readonly sendId: string;
  readonly scopes: SpendScopes;
  readonly inputTokens: number;
  /** Enforceable output ceiling -- max_output_tokens or the model's documented cap. */
  readonly outputCeilingTokens: number;
  readonly at?: number;
  /**
   * This send has ALREADY left for upstream and is being recorded rather than admitted.
   *
   * Some transports report their physical sends after the fact -- the passthrough ladder
   * reports through `onSendsConsumed`, and an adapter's inner retries are counted when they
   * finish. For those, a ceiling cannot refuse anything: the tokens are spent. Refusing to
   * BOOK them is the worse answer, and it is not hypothetical -- it is a fixpoint. The send
   * that would cross the ceiling gets dropped from the total, the total stays just under the
   * limit forever, the scope never reads as exhausted, and the ceiling never fires again for
   * any request. So a recorded send skips the limit check and takes the scope over its
   * ceiling, which is what makes the NEXT request refusable.
   *
   * It skips the durability refusal for the same reason: a journal that could not be written
   * is a reason to report degradation, never a reason to forget spend that really happened.
   * Identity, capacity and journal-integrity denials still apply -- those say the ledger
   * cannot account for the send at all, which no flag here can change.
   */
  readonly alreadySent?: boolean;
  /** When true alongside `alreadySent`, journal `reserve` and `dispatch` in one atomic batch write. */
  readonly dispatchImmediately?: boolean;
}

/**
 * Why a reservation was refused. Every member refuses a DISPATCH: none of them is an
 * "already fine, carry on" answer, because that is precisely how a duplicate send id used
 * to buy an unlimited number of physical sends while the scope totals never moved.
 */
export type SpendDenial =
  | { readonly reason: "pool-history-unresolved" }
  | {
      readonly reason: "spend-limit-exceeded";
      readonly scope: SpendScope;
      readonly scopeId: string;
      readonly limit: number;
      readonly projected: number;
      /** Pool checks include all unbound positive history until an operator verifies its owner. */
      readonly includesUnboundPoolHistory?: boolean;
    }
  /** This send id is already known -- open, settled, lost or abandoned. */
  | { readonly reason: "duplicate-send-id"; readonly sendId: string }
  /** The reserve record could not be written, and a configured limit needs it to survive. */
  | { readonly reason: "reserve-not-durable"; readonly sendId: string }
  /** Replay rejected records mid-file, so no scope total can be proven complete. */
  | { readonly reason: "journal-corrupt"; readonly corruptRecords: number }
  /** Tracking is full and nothing may be forgotten safely. */
  | { readonly reason: "tracking-capacity-exhausted"; readonly scope?: SpendScope };

export type SpendReservationDecision =
  | {
      readonly reserved: true;
      readonly sendId: string;
      readonly tokens: number;
      /**
       * False only in observe-only mode, where the reservation was admitted although its
       * journal record did not reach disk. A restart will not remember this spend; the flag
       * is how a caller learns that instead of discovering it after the fact.
       */
      readonly durable: boolean;
    }
  | { readonly reserved: false; readonly denial: SpendDenial };

interface ScopeState {
  settled: number;
  reserved: number;
  unresolved: number;
  lastSeenAt: number;
}

/**
 * `open` means admitted but not yet handed to a transport: it may still be abandoned for
 * free. `dispatched` means bytes left for upstream, so from there a missing usage frame is
 * unresolved SPEND rather than a release -- it may have been billed. Only a dispatched send
 * can become `lost`; only an undispatched one can become `abandoned`.
 */
type ReservationStatus = "open" | "dispatched" | "settled" | "lost" | "abandoned";

interface ScopeRef {
  readonly scope: SpendScope;
  readonly alias: string;
}

interface Reservation {
  readonly targets: readonly ScopeRef[];
  readonly tokens: number;
  status: ReservationStatus;
  readonly at: number;
  /** When the status last changed; drives eviction of resolved entries. */
  resolvedAt: number;
}

/**
 * Journal shape. Every id on disk is a salted alias, never a root header value, credential
 * id or pool name. `forget` and `drop` are the tombstones that make bounded cleanup
 * durable -- without them replay rebuilds exactly what cleanup removed -- and `checkpoint`
 * is a whole-state snapshot that lets the file be compacted instead of growing forever.
 */
type JournalRecord =
  | { v: 1; kind: "reserve"; send: string; targets: ScopeRef[]; tokens: number; at: number }
  | { v: 1; kind: "dispatch"; send: string; at: number }
  | { v: 1; kind: "settle"; send: string; tokens: number; at: number }
  | { v: 1; kind: "lost"; send: string; at: number }
  | { v: 1; kind: "abandon"; send: string; at: number }
  | { v: 1; kind: "forget"; send: string; at: number }
  | { v: 1; kind: "drop"; scope: SpendScope; alias: string; at: number }
  | {
      v: 1;
      kind: "checkpoint";
      at: number;
      scopes: { scope: SpendScope; alias: string; settled: number; unresolved: number; seenAt: number }[];
      sends: { send: string; status: ReservationStatus; targets: ScopeRef[]; tokens: number; at: number; resolvedAt: number }[];
    };

const isCountable = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const isAlias = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;

const isScopeName = (value: unknown): value is SpendScope =>
  value === "root" || value === "identity" || value === "pool";

const isStatus = (value: unknown): value is ReservationStatus =>
  value === "open" || value === "dispatched" || value === "settled"
  || value === "lost" || value === "abandoned";

const parseTargets = (value: unknown): ScopeRef[] | undefined => {
  if (!Array.isArray(value) || value.length > 3) return undefined;
  const targets: ScopeRef[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { scope, alias } = entry as { scope?: unknown; alias?: unknown };
    if (!isScopeName(scope) || !isAlias(alias)) return undefined;
    targets.push({ scope, alias });
  }
  return targets;
};

/**
 * Validate one journal line into a record, or reject it.
 *
 * Exported because this is the boundary where a hostile or damaged file meets the accounting:
 * `JSON.parse(line) as JournalRecord` type-asserts a lie, and a bare `null` line or a
 * `{"v":1,"kind":"reserve"}` with no fields crashed the rebuild rather than being rejected.
 * Every field is checked, including that numbers are finite and non-negative.
 */
export function parseSpendJournalRecord(line: string): JournalRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.v !== 1) return undefined;
  if (!isCountable(record.at)) return undefined;
  const at = record.at;
  switch (record.kind) {
    case "reserve": {
      const targets = parseTargets(record.targets);
      if (!isAlias(record.send) || targets === undefined || !isCountable(record.tokens)) return undefined;
      return { v: 1, kind: "reserve", send: record.send, targets, tokens: record.tokens, at };
    }
    case "settle":
      if (!isAlias(record.send) || !isCountable(record.tokens)) return undefined;
      return { v: 1, kind: "settle", send: record.send, tokens: record.tokens, at };
    case "dispatch":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "dispatch", send: record.send, at };
    case "lost":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "lost", send: record.send, at };
    case "abandon":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "abandon", send: record.send, at };
    case "forget":
      if (!isAlias(record.send)) return undefined;
      return { v: 1, kind: "forget", send: record.send, at };
    case "drop":
      if (!isScopeName(record.scope) || !isAlias(record.alias)) return undefined;
      return { v: 1, kind: "drop", scope: record.scope, alias: record.alias, at };
    case "checkpoint": {
      if (!Array.isArray(record.scopes) || !Array.isArray(record.sends)) return undefined;
      const scopes: { scope: SpendScope; alias: string; settled: number; unresolved: number; seenAt: number }[] = [];
      for (const entry of record.scopes) {
        if (typeof entry !== "object" || entry === null) return undefined;
        const e = entry as Record<string, unknown>;
        if (!isScopeName(e.scope) || !isAlias(e.alias)) return undefined;
        if (!isCountable(e.settled) || !isCountable(e.unresolved) || !isCountable(e.seenAt)) return undefined;
        scopes.push({ scope: e.scope, alias: e.alias, settled: e.settled, unresolved: e.unresolved, seenAt: e.seenAt });
      }
      const sends: { send: string; status: ReservationStatus; targets: ScopeRef[]; tokens: number; at: number; resolvedAt: number }[] = [];
      for (const entry of record.sends) {
        if (typeof entry !== "object" || entry === null) return undefined;
        const e = entry as Record<string, unknown>;
        const targets = parseTargets(e.targets);
        if (!isAlias(e.send) || !isStatus(e.status) || targets === undefined) return undefined;
        if (!isCountable(e.tokens) || !isCountable(e.at) || !isCountable(e.resolvedAt)) return undefined;
        sends.push({ send: e.send, status: e.status, targets, tokens: e.tokens, at: e.at, resolvedAt: e.resolvedAt });
      }
      return { v: 1, kind: "checkpoint", at, scopes, sends };
    }
    default:
      return undefined;
  }
}

/**
 * Append-mostly persistence. `read` returns raw lines so replay can tell a torn TAIL write
 * from corruption earlier in the file; only the former is safe to drop quietly. `append`
 * THROWS when the record did not reach storage -- that signal is what lets admission refuse
 * rather than admit a request a restart would forget. `rewrite` is optional: a store that
 * cannot replace its contents atomically simply never compacts.
 */
export interface SpendJournal {
  read(): string[];
  append(line: string): void;
  appendMany?(lines: readonly string[]): void;
  rewrite?(lines: string[]): void;
}

/**
 * The production journal. Its location comes from the owned state directory and every touch
 * proves that ownership, so there is no entrypoint here that writes a caller-chosen path.
 */
export function createOwnedFileSpendJournal(storage: SpendLedgerStorage): SpendJournal {
  assertStorageOwned(storage);
  const path = spendLedgerStoragePath(storage);
  const writer = new SpendJournalFileWriter(path);
  const closeAppendFd = (): void => {
    openJournalClosers.delete(closeAppendFd);
    writer.close();
  };
  return {
    read(): string[] {
      assertStorageOwned(storage);
      return writer.read();
    },
    append(line: string): void {
      const startedAt = performance.now();
      let failed = true;
      try {
        assertStorageOwned(storage);
        writer.appendLines([line]);
        openJournalClosers.add(closeAppendFd);
        failed = false;
      } finally {
        recordStorageWrite("spend_journal", performance.now() - startedAt, failed);
      }
    },
    appendMany(lines: readonly string[]): void {
      if (lines.length === 0) return;
      const startedAt = performance.now();
      let failed = true;
      try {
        assertStorageOwned(storage);
        writer.appendLines(lines);
        openJournalClosers.add(closeAppendFd);
        failed = false;
      } finally {
        recordStorageWrite("spend_journal", performance.now() - startedAt, failed);
      }
    },
    rewrite(lines: string[]): void {
      const startedAt = performance.now();
      let failed = true;
      try {
        assertStorageOwned(storage);
        openJournalClosers.delete(closeAppendFd);
        writer.rewrite(lines);
        failed = false;
      } finally {
        recordStorageWrite("spend_journal", performance.now() - startedAt, failed);
      }
    },
  };
}

/**
 * Load the per-install alias salt, minting it on first use.
 *
 * The salt must be STABLE across restarts or replay cannot match a live request to its own
 * recorded spend, which would hand every scope a fresh allowance -- so it is a file, not a
 * per-process value.
 */
export function loadOrCreateSpendLedgerSalt(storage: SpendLedgerStorage): string {
  assertStorageOwned(storage);
  const path = spendLedgerStoragePath(storage);
  if (ledgerEntryExists(path)) {
    assertSafeLedgerFile(path, "salt");
    hardenLedgerFile(path, { force: true });
    const existing = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{32,}$/.test(existing)) return existing;
    throw new SpendLedgerFileRefusedError("salt", "invalid-salt");
  }
  const dir = dirname(path);
  assertStorageOwned(storage);
  assertNotRealHomeUnderTest(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const salt = randomBytes(32).toString("hex");
  writeFileSync(path, salt + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  assertSafeLedgerFile(path, "salt");
  hardenLedgerFile(path, { force: true });
  return salt;
}

export interface ScopeSpendSnapshot {
  readonly settled: number;
  readonly reserved: number;
  readonly unresolved: number;
  readonly exhausted: boolean;
}

/** In-memory proof of one booked send; never journaled or exposed in request logs. */
export interface SpendReservationProof {
  readonly ledger: SpendReservationLedger;
  readonly sendId: string;
}

export interface SpendSeed { readonly sendId: string }
export type SpendSeedDecision = { reserved: true; seed: SpendSeed } | { reserved: false; denial: SpendDenial };

/** Non-enumerable marker present only on unmodified ledgers from `createSpendReservationLedger`. */
export const BATCHABLE_SPEND_LEDGER = Symbol("opencodex.batchableSpendLedger");

export interface SpendReservationLedger {
  /** Tracker owners isolate cleanup barriers; omitted owners retain the installation barrier. */
  reserveSeed(request: SpendReservationRequest, owner?: object): SpendSeedDecision;
  reserveReportedFromSeed(seed: SpendSeed, request: { sendId: string; inputTokens: number; outputCeilingTokens: number }): boolean;
  forgetResolved(sendIds: readonly string[], owner?: object): boolean;
  /** Resolve live sends and forget them in one journal write when no pending debt blocks forgetting. */
  resolveAndForget?(
    resolutions: readonly { sendId: string; outcome: "settled" | "lost" | "abandoned"; usage?: SpendUsage }[],
    extraForgetSendIds?: readonly string[],
    owner?: object,
  ): boolean;
  finishSeed(seed: SpendSeed, owner?: object): boolean;
  registerReporter(owner?: object): { close(): void };
  /** Retry completed tracker cleanup on later admission or maintenance after storage recovers. */
  deferCleanup(owner: object, cleanup: () => boolean): void;
  waitForReporterDrain(): Promise<void>;
  reserve(request: SpendReservationRequest): SpendReservationDecision;
  /** Pre-dispatch guard, including transports which report their sends after dispatch. */
  checkPoolContinuity(): SpendDenial | undefined;
  /** Whether any positive pool balance is still unbound and therefore charged to each candidate pool. */
  hasUnboundPositivePoolHistory(): boolean;
  /**
   * The send left for upstream. Until this is called the reservation may be abandoned for
   * free; after it, a missing usage frame becomes unresolved spend. Returns false when the
   * send is unknown or no longer open.
   */
  markDispatched(sendId: string): boolean;
  /**
   * The send never happened -- local validation, routing, or a refusal before any byte left
   * this process. The reservation is RELEASED and books nothing, because inventing debt the
   * account never incurred is its own way of breaking the budget. Refused once the send is
   * dispatched: from there only settle or markLost is honest.
   */
  abandon(sendId: string): boolean;
  /**
   * Settle with real usage. Returns false when the send is unknown or already resolved --
   * double settlement is as wrong as none, so a repeat call changes nothing.
   * Seeded terminal debt applies immediately; failed writes queue before durable forgetting.
   */
  settle(sendId: string, usage: SpendUsage): boolean;
  /**
   * Usage never arrived. The reservation moves to unresolved spend -- it may have been
   * billed -- rather than being released. Idempotent on the same key as settle.
   */
  markLost(sendId: string): boolean;
  snapshot(scope: SpendScope, scopeId: string): ScopeSpendSnapshot | undefined;
  /** Exclude only a proven current dispatch's still-open reservation in this scope. */
  exhausted(scope: SpendScope, scopeId: string, excludingSendId?: string, admissionPolicy?: SpendAdmissionPolicy): boolean;
  /**
   * Drop dormant scopes per the retention rule in SpendReservationPolicy. Cleanup also runs
   * automatically on every reservation, so nothing depends on a caller remembering this.
   */
  prune(now?: number): void;
  /** Whether this send id is already known, and therefore refused. */
  knows(sendId: string): boolean;
  /**
   * Replace the live policy.
   *
   * Every figure already accounted survives: raising, lowering or clearing a ceiling changes
   * what is REFUSED from here on and never what was spent. Rebuilding the ledger instead
   * would replay the journal into a second set of maps while the first still holds this
   * process's open reservations, and the two would then disagree about what is in flight.
   */
  reconfigure(next: SpendReservationPolicy): void;
  /**
   * The policy in force. A live read, not a copy: a caller that formats a refusal has to name
   * the ceiling this ledger would enforce on the NEXT request, not the one it was built with.
   */
  readonly policy: SpendReservationPolicy;
  /** Journal writes that failed; a nonzero count means durability is degraded. */
  readonly persistFailures: number;
  /**
   * Records replay rejected in the MIDDLE of the journal. Nonzero means no scope total can
   * be proven complete, so configured limits refuse rather than undercount.
   */
  readonly corruptRecords: number;
  /** True when durability is degraded in either direction: failed writes or a corrupt file. */
  readonly degraded: boolean;
}

const scopeKey = (scope: SpendScope, alias: string): string => scope + "\0" + alias;

const sanitizeTokens = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

const OBSERVE_BATCH_DELAY_MS = 1_000;
const OBSERVE_BATCH_MAX_LINES = 64;
const OBSERVE_BATCH_MAX_BYTES = 32 * 1024;
const observeBatchFlushers = new Set<(allowCompaction?: boolean) => void>();
const observeBatchDisposers = new Set<() => void>();
const flushAllObserveBatches = (): void => { for (const flush of [...observeBatchFlushers]) flush(false); };
const disposeAllObserveBatches = (): void => { for (const dispose of [...observeBatchDisposers]) dispose(); };

export function createSpendReservationLedger(options: {
  readonly journal?: SpendJournal;
  readonly policy?: SpendReservationPolicy;
  readonly now?: () => number;
  /**
   * Per-install alias salt. Production passes the file-backed value from
   * `loadOrCreateSpendLedgerSalt`; an empty default is for in-memory journals, which have
   * no file anyone could correlate.
   */
  readonly salt?: string;
  /**
   * Shared production ledgers prove their exact ownership before reading or changing
   * accounting. Identity, not just the directory name: a handle kept across a release and a
   * reacquire describes a journal another writer may have changed in between.
   */
  readonly assertOwnedAccounting?: () => void;
  /**
   * Optional path and enable predicate for routing observe-only journal appends and compaction
   * through `spend-journal-worker`. Enforced ceilings always write synchronously before admission.
   */
  readonly asyncWorkerPath?: string;
  readonly asyncWorkerEnabled?: () => boolean;
} = {}): SpendReservationLedger {
  // Mutable because the ceilings are operator configuration, and configuration is reloadable.
  // The three bounds below are read through functions for the same reason: a value captured
  // at construction would answer for the policy this ledger was BUILT with, and an operator
  // who raised a bound would keep the old one until the process restarted.
  let policy = options.policy ?? DEFAULT_SPEND_RESERVATION_POLICY;
  const journal = options.journal;
  const now = options.now ?? (() => Date.now());
  const salt = options.salt ?? "";
  const assertOwnedAccounting = options.assertOwnedAccounting;
  const asyncWorkerPath = options.asyncWorkerPath;
  const asyncWorkerEnabled = options.asyncWorkerEnabled;
  let inFlightWorkerOps = 0;
  let compactionInFlight = false;
  let compactionEpoch = 0;
  let pendingCompactionAt: number | null = null;
  let workerQuiescing = false;
  let workerQuiesceEpoch = 0;
  let pendingObserveLines: string[] = [];
  let pendingObserveBytes = 0;
  let observeBatchTimer: ReturnType<typeof setTimeout> | undefined;
  let workerQuiesceRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearObserveBatchTimer = (): void => { if (observeBatchTimer !== undefined) { clearTimeout(observeBatchTimer); observeBatchTimer = undefined; } };
  const clearWorkerQuiesceRetry = (): void => { if (workerQuiesceRetryTimer !== undefined) { clearTimeout(workerQuiesceRetryTimer); workerQuiesceRetryTimer = undefined; } };
  const useAsyncWorker = (enforced = spendCeilingsConfigured(policy)): boolean =>
    asyncWorkerPath !== undefined && (asyncWorkerEnabled?.() ?? false) && !enforced && !workerQuiescing;
  const maxTrackedScopes = (): number => policy.maxTrackedScopes ?? DEFAULT_MAX_TRACKED_SCOPES;
  const maxTrackedSends = (): number => policy.maxTrackedSends ?? DEFAULT_MAX_TRACKED_SENDS;
  const compactAfterRecords = (): number => policy.compactAfterRecords ?? DEFAULT_COMPACT_AFTER_RECORDS;
  const scopes = new Map<string, ScopeState>();
  const poolScopes = new Map<string, ScopeState>();
  const setScopeEntry = (scope: SpendScope, alias: string, state: ScopeState): void => {
    scopes.set(scopeKey(scope, alias), state);
    if (scope === "pool") poolScopes.set(alias, state);
  };
  const deleteScopeEntry = (scope: SpendScope, alias: string, key = scopeKey(scope, alias)): void => {
    scopes.delete(key);
    if (scope === "pool") poolScopes.delete(alias);
  };
  const reservations = new Map<string, Reservation>();
  const liveReservations = new Map<string, Reservation>();
  // Insertion-ordered index of non-live sends so ordinary retention eviction is O(evicted)
  // rather than scanning up to 16,384 reservations on every request.
  const resolvedSends = new Map<string, number>();
  let lastResolvedAt = -Infinity;
  let resolvedOrderMonotonic = true;
  const SCOPE_SWEEP_INTERVAL_MS = 10_000;
  let lastScopeSweepAt = -Infinity;
  let nextScopeExpiryAt = -Infinity;
  const recordResolvedSend = (send: string, resolvedAt: number): void => {
    if (resolvedAt < lastResolvedAt) resolvedOrderMonotonic = false;
    lastResolvedAt = resolvedAt;
    resolvedSends.delete(send);
    resolvedSends.set(send, resolvedAt);
  };
  // Object identity is the capability: a copied sendId or another ledger's seed is not proof.
  type SeedState = { targets: readonly ScopeRef[]; sends: Set<string>; abandoned: boolean; owner?: object };
  const seeds = new Map<SpendSeed, SeedState>();
  const seedBySend = new Map<string, SeedState>();
  const pinnedKeys = new Map<string, number>();
  const seedForSend = (send: string) => seedBySend.get(send);
  const pinnedScope = (key: string): boolean => pinnedKeys.has(key);
  const pendingRecords: JournalRecord[] = [];
  // Bounded by live ordinary reservations; never persisted as new metadata.
  const nondurableReserves = new Map<string, JournalRecord>();
  const retainedOrdinary = new Set<string>();
  let reporters = 0;
  const ownerReporters = new WeakMap<object, number>();
  const activeReporters = (owner?: object): number => owner === undefined ? reporters : ownerReporters.get(owner) ?? 0;
  const drainWaiters = new Set<() => void>();
  const deferredCleanups = new Map<object, () => boolean>();
  let retryingCleanup = false;
  const retryCleanup = (): void => {
    if (retryingCleanup) return;
    retryingCleanup = true;
    try {
      for (const [owner, cleanup] of deferredCleanups) if (cleanup()) deferredCleanups.delete(owner);
    } finally { retryingCleanup = false; }
  };
  let poolContinuity = resolvePoolAliases(policy.poolAliases, salt, policy.canonicalProviderIds);
  let persistFailures = 0;
  let corruptRecords = 0;
  let recordsOnDisk = 0;

  /**
   * Salted alias for one identifier. The raw value -- a client-supplied root header, a
   * credential id, a pool name -- never leaves this function, so nothing identifying is
   * written to disk or held in a map key.
   */
  const aliasFor = (kind: SpendScope | "send", id: string): string => hashSpendAlias(salt, kind, id);
  const poolAliasFor = (provider: string): string => aliasFor("pool", provider);

  const scopeState = (scope: SpendScope, alias: string): ScopeState => {
    const key = scopeKey(scope, alias);
    let state = scopes.get(key);
    if (!state) {
      state = { settled: 0, reserved: 0, unresolved: 0, lastSeenAt: 0 };
      setScopeEntry(scope, alias, state);
    }
    return state;
  };

  const historicalPools = (): Set<string> => new Set([...poolScopes].filter(([, state]) =>
    state.settled + state.reserved + state.unresolved > 0,
  ).map(([alias]) => alias));
  const hasUnboundPositivePoolHistory = (): boolean => [...historicalPools()].some(alias => !poolContinuity.known(alias));
  const poolState = (alias: string): { totals: ScopeState; includesUnboundHistory: boolean } | undefined => {
    const group = poolContinuity.resolve(alias);
    let total: ScopeState | undefined;
    let includesUnboundHistory = false;
    for (const [member, state] of poolScopes) {
      const unbound = !poolContinuity.known(member);
      if (unbound) {
        // Configured provider buckets bind at read time. Only unmapped historical labels
        // absent from that roster remain unbound and overlay every candidate provider.
        if (state.settled + state.reserved + state.unresolved === 0) continue;
        includesUnboundHistory = true;
      } else if (poolContinuity.resolve(member) !== group) {
        continue;
      }
      total ??= { settled: 0, reserved: 0, unresolved: 0, lastSeenAt: 0 };
      total.settled += state.settled;
      total.reserved += state.reserved;
      total.unresolved += state.unresolved;
      total.lastSeenAt = Math.max(total.lastSeenAt, state.lastSeenAt);
    }
    return total ? { totals: total, includesUnboundHistory } : undefined;
  };
  const stateFor = (scope: SpendScope, alias: string): ScopeState | undefined =>
    scope === "pool" ? poolState(alias)?.totals : scopes.get(scopeKey(scope, alias));

  const limitFor = (scope: SpendScope): number | undefined => policy[scope].maxTokens;

  const isExhausted = (scope: SpendScope, state: ScopeState): boolean => {
    const limit = limitFor(scope);
    return limit !== undefined && state.settled + state.reserved + state.unresolved >= limit;
  };

  /** The scopes a request touches, as aliases. Creates no state: a refusal must leave none. */
  const refsFor = (targets: SpendScopes): ScopeRef[] => {
    const refs: ScopeRef[] = [];
    if (targets.rootId !== undefined) refs.push({ scope: "root", alias: aliasFor("root", targets.rootId) });
    if (targets.identityId !== undefined) refs.push({ scope: "identity", alias: aliasFor("identity", targets.identityId) });
    if (targets.poolId !== undefined) refs.push({ scope: "pool", alias: poolAliasFor(targets.poolId) });
    return refs;
  };

  /**
   * Returns whether the record reached storage (or was queued on the observe-only worker).
   * With no journal there is nothing to fail, and the caller's durability question is vacuously satisfied.
   */
  const recordAsyncAppendFailure = (count: number, postedAt: number, epochAtPost: number): void => {
    inFlightWorkerOps = Math.max(0, inFlightWorkerOps - 1);
    pendingCompactionAt = null;
    recordStorageWrite("spend_journal", performance.now() - postedAt, true);
    persistFailures += 1;
    // Never append failed observe-only records at the tail of pendingRecords (which would reorder
    // them behind newer settles or checkpoints); surface degradation via persistFailures only.
    if (!compactionInFlight && compactionEpoch === epochAtPost) {
      recordsOnDisk = Math.max(0, recordsOnDisk - count);
    }
  };

  const dispatchAsyncCompaction = (at: number): void => {
    if (
      !journal
      || !journal.rewrite
      || !useAsyncWorker()
      || workerQuiescing
      || compactionInFlight
      || pendingRecords.length > 0
      || pendingObserveLines.length > 0
      || inFlightWorkerOps > 0
      || recordsOnDisk < compactAfterRecords()
    ) {
      return;
    }
    const line = JSON.stringify(checkpointRecord(at));
    const bytes = Buffer.byteLength(line, "utf8") + 1;
    if (!canEnqueueSpendJournalOp(bytes)) {
      persistFailures += 1;
      return;
    }
    const postedAt = performance.now();
    compactionInFlight = true;
    void runSpendJournalWorkerRequest({ op: "rewrite", path: asyncWorkerPath!, lines: [line] }, bytes).then(
      reply => {
        compactionInFlight = false;
        recordStorageWrite("spend_journal", performance.now() - postedAt, !reply.ok);
        if (reply.ok) {
          compactionEpoch += 1;
          recordsOnDisk = 1;
        } else {
          persistFailures += 1;
        }
      },
      () => {
        compactionInFlight = false;
        recordStorageWrite("spend_journal", performance.now() - postedAt, true);
        persistFailures += 1;
      },
    );
  };

  const flushObserveBatch = (allowCompaction = true): boolean => {
    clearObserveBatchTimer();
    if (!allowCompaction) pendingCompactionAt = null;
    if (pendingObserveLines.length === 0) return true;
    const lines = pendingObserveLines, bytes = pendingObserveBytes;
    pendingObserveLines = []; pendingObserveBytes = 0;
    if (asyncWorkerPath === undefined) return true;
    if (!canEnqueueSpendJournalOp(bytes)) {
      pendingCompactionAt = null;
      persistFailures += 1;
      recordsOnDisk = Math.max(0, recordsOnDisk - lines.length);
      recordStorageWrite("spend_journal", 0, true);
      return false;
    }
    const postedAt = performance.now(), epochAtPost = compactionEpoch;
    inFlightWorkerOps += 1;
    void runSpendJournalWorkerRequest({ op: "appendLines", path: asyncWorkerPath, lines }, bytes).then(
      reply => {
        if (!reply.ok) { recordAsyncAppendFailure(lines.length, postedAt, epochAtPost); return; }
        inFlightWorkerOps = Math.max(0, inFlightWorkerOps - 1);
        recordStorageWrite("spend_journal", performance.now() - postedAt, false);
        if (allowCompaction && inFlightWorkerOps === 0 && pendingObserveLines.length === 0 && pendingCompactionAt !== null) {
          const compactAt = pendingCompactionAt;
          pendingCompactionAt = null;
          dispatchAsyncCompaction(compactAt);
        }
      },
      () => { recordAsyncAppendFailure(lines.length, postedAt, epochAtPost); },
    );
    return true;
  };
  const disposeObserveBatch = (): void => {
    clearObserveBatchTimer();
    clearWorkerQuiesceRetry();
    pendingCompactionAt = null;
    pendingObserveLines = [];
    pendingObserveBytes = 0;
    observeBatchFlushers.delete(flushObserveBatch);
    observeBatchDisposers.delete(disposeObserveBatch);
  };
  if (asyncWorkerPath !== undefined) {
    observeBatchFlushers.add(flushObserveBatch);
    observeBatchDisposers.add(disposeObserveBatch);
  }

  const postAsyncAppend = (records: readonly JournalRecord[]): boolean => {
    const lines = records.map(record => JSON.stringify(record));
    const bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line, "utf8") + 1, 0);
    if (pendingObserveBytes + bytes > SPEND_JOURNAL_MAX_QUEUED_BYTES || !canEnqueueSpendJournalOp(pendingObserveBytes + bytes)) {
      persistFailures += 1;
      return false;
    }
    for (const line of lines) pendingObserveLines.push(line);
    pendingObserveBytes += bytes;
    recordsOnDisk += records.length;
    if (pendingObserveLines.length >= OBSERVE_BATCH_MAX_LINES || pendingObserveBytes >= OBSERVE_BATCH_MAX_BYTES) return flushObserveBatch();
    if (observeBatchTimer === undefined) {
      observeBatchTimer = setTimeout(() => { observeBatchTimer = undefined; flushObserveBatch(); }, OBSERVE_BATCH_DELAY_MS);
      observeBatchTimer.unref?.();
    }
    return true;
  };

  const append = (record: JournalRecord, enforced = spendCeilingsConfigured(policy)): boolean => {
    if (!journal) return true;
    const useWorker = useAsyncWorker(enforced);
    if (!useWorker && pendingObserveLines.length > 0) flushObserveBatch();
    if (enforced && (workerQuiescing || (asyncWorkerPath !== undefined && hasPendingSpendJournalWorkerOps(asyncWorkerPath)))) {
      return false;
    }
    if (!useWorker && asyncWorkerPath !== undefined && hasPendingSpendJournalWorkerOps(asyncWorkerPath)) return false;
    if (useWorker) return postAsyncAppend([record]);
    try {
      journal.append(JSON.stringify(record));
      recordsOnDisk += 1;
      return true;
    } catch (error) {
      if (error instanceof SpendLedgerOwnerError) throw error;
      // In-memory state still bounds this process; the counter is how a caller learns the
      // restart guarantee degraded instead of discovering it after the fact.
      persistFailures += 1;
      return false;
    }
  };

  const appendRecords = (records: readonly JournalRecord[], enforced = spendCeilingsConfigured(policy)): boolean => {
    if (records.length === 0) return true;
    if (records.length === 1) return append(records[0]!, enforced);
    if (!journal) return true;
    const useWorker = useAsyncWorker(enforced);
    if (!useWorker && pendingObserveLines.length > 0) flushObserveBatch();
    if (enforced && (workerQuiescing || (asyncWorkerPath !== undefined && hasPendingSpendJournalWorkerOps(asyncWorkerPath)))) {
      return false;
    }
    if (!useWorker && asyncWorkerPath !== undefined && hasPendingSpendJournalWorkerOps(asyncWorkerPath)) return false;
    if (useWorker) return postAsyncAppend(records);
    if (journal.appendMany) {
      try {
        journal.appendMany(records.map(record => JSON.stringify(record)));
        recordsOnDisk += records.length;
        return true;
      } catch (error) {
        if (error instanceof SpendLedgerOwnerError) throw error;
        persistFailures += 1;
        return false;
      }
    }
    for (const record of records) {
      if (!append(record, enforced)) return false;
    }
    return true;
  };

  // Already-sent debt owns its record before I/O, including an owner error that propagates.
  const appendReported = (record: JournalRecord): void => {
    pendingRecords.push(record);
    if (pendingRecords.length === 1 && append(record)) pendingRecords.shift();
  };

  const flushPending = (enforced = spendCeilingsConfigured(policy)): boolean => {
    if (workerQuiescing) return false;
    if (enforced && asyncWorkerPath !== undefined && hasPendingSpendJournalWorkerOps(asyncWorkerPath)) return false;
    if (pendingRecords.length === 0) return true;
    if (useAsyncWorker(enforced)) return false;
    if (journal?.appendMany && pendingRecords.length > 1) {
      if (appendRecords(pendingRecords, enforced)) {
        pendingRecords.length = 0;
        return true;
      }
      return false;
    }
    while (pendingRecords.length > 0) {
      if (!append(pendingRecords[0]!, enforced)) return false;
      pendingRecords.shift();
    }
    return true;
  };

  const repairReservePrefix = (send: string, reservation: Reservation): void => {
    const reserve = nondurableReserves.get(send);
    if (!reserve) return;
    pendingRecords.push(reserve);
    if (reservation.status === "dispatched") pendingRecords.push({ v: 1, kind: "dispatch", send, at: reservation.resolvedAt });
    nondurableReserves.delete(send);
    retainedOrdinary.add(send);
  };

  const applyReserve = (send: string, targets: readonly ScopeRef[], tokens: number, at: number): void => {
    if (reservations.has(send)) return;
    const entry: Reservation = { targets, tokens, status: "open", at, resolvedAt: at };
    reservations.set(send, entry);
    liveReservations.set(send, entry);
    for (const ref of targets) {
      const state = scopeState(ref.scope, ref.alias);
      state.reserved += tokens;
      state.lastSeenAt = Math.max(state.lastSeenAt, at);
    }
  };

  const isLive = (status: ReservationStatus): boolean => status === "open" || status === "dispatched";

  /**
   * Resolve a live reservation. `settled` books the real figure, `lost` keeps the whole
   * reservation as unresolved spend because it may have been billed, and `abandoned`
   * releases it because no byte ever left this process.
   */
  const applyResolve = (send: string, outcome: "settled" | "lost" | "abandoned", tokens: number, at: number): void => {
    const reservation = reservations.get(send);
    if (!reservation || !isLive(reservation.status)) return;
    liveReservations.delete(send);
    nondurableReserves.delete(send);
    retainedOrdinary.delete(send);
    reservation.status = outcome;
    reservation.resolvedAt = at;
    recordResolvedSend(send, at);
    for (const ref of reservation.targets) {
      const state = scopeState(ref.scope, ref.alias);
      state.reserved = Math.max(0, state.reserved - reservation.tokens);
      if (outcome === "lost") state.unresolved += reservation.tokens;
      else if (outcome === "settled") state.settled += tokens;
      state.lastSeenAt = Math.max(state.lastSeenAt, at);
      if (state.reserved === 0) {
        nextScopeExpiryAt = Math.min(nextScopeExpiryAt, state.lastSeenAt + policy.retentionMs);
      }
    }
  };

  const applyDispatch = (send: string, at: number): void => {
    const reservation = reservations.get(send);
    if (!reservation || reservation.status !== "open") return;
    reservation.status = "dispatched";
    reservation.resolvedAt = at;
  };

  /** Tombstone replay: the entry is gone, so a later reuse of the id books a fresh charge. */
  const applyForget = (send: string): void => {
    const reservation = reservations.get(send);
    if (!reservation || isLive(reservation.status)) return;
    reservations.delete(send);
    resolvedSends.delete(send);
    nondurableReserves.delete(send);
    retainedOrdinary.delete(send);
  };

  const applyDrop = (scope: SpendScope, alias: string): void => {
    const key = scopeKey(scope, alias);
    const state = scopes.get(key);
    if (!state || state.reserved > 0) return;
    deleteScopeEntry(scope, alias, key);
  };

  const applyCheckpoint = (record: Extract<JournalRecord, { kind: "checkpoint" }>): void => {
    scopes.clear();
    poolScopes.clear();
    reservations.clear();
    liveReservations.clear();
    resolvedSends.clear();
    lastResolvedAt = -Infinity;
    resolvedOrderMonotonic = true;
    lastScopeSweepAt = -Infinity;
    nextScopeExpiryAt = -Infinity;
    for (const entry of record.scopes) {
      setScopeEntry(entry.scope, entry.alias, {
        settled: entry.settled,
        reserved: 0,
        unresolved: entry.unresolved,
        lastSeenAt: entry.seenAt,
      });
    }
    for (const entry of record.sends) {
      // `reserved` is rebuilt from the live entries rather than trusted from the snapshot,
      // so the two can never disagree about the same tokens.
      if (isLive(entry.status)) {
        applyReserve(entry.send, entry.targets, entry.tokens, entry.at);
        if (entry.status === "dispatched") applyDispatch(entry.send, entry.resolvedAt);
        continue;
      }
      reservations.set(entry.send, {
        targets: entry.targets,
        tokens: entry.tokens,
        status: entry.status,
        at: entry.at,
        resolvedAt: entry.resolvedAt,
      });
      recordResolvedSend(entry.send, entry.resolvedAt);
    }
  };

  // Rebuild from the journal before serving: an exhausted scope must still be exhausted
  // after a restart, which is the whole reason this store exists.
  if (journal) {
    const lines = journal.read();
    recordsOnDisk = lines.length;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] as string;
      const record = parseSpendJournalRecord(line);
      if (!record) {
        // A malformed final JSON line can be an incomplete tail write. Rejected records
        // elsewhere cannot be skipped: later complete writes may have authorized spend.
        // Only malformed JSON can be a torn tail. A complete unknown/invalid final
        // record is evidence of an unsupported format, not permission to forget accounting.
        let completeJson = false;
        try { JSON.parse(line); completeJson = true; } catch { /* torn tail */ }
        if (completeJson || index < lines.length - 1) corruptRecords += 1;
        continue;
      }
      switch (record.kind) {
        case "reserve": applyReserve(record.send, record.targets, sanitizeTokens(record.tokens), record.at); break;
        case "dispatch": applyDispatch(record.send, record.at); break;
        case "settle": applyResolve(record.send, "settled", sanitizeTokens(record.tokens), record.at); break;
        case "lost": applyResolve(record.send, "lost", 0, record.at); break;
        case "abandon": applyResolve(record.send, "abandoned", 0, record.at); break;
        case "forget": applyForget(record.send); break;
        case "drop": applyDrop(record.scope, record.alias); break;
        case "checkpoint": applyCheckpoint(record); break;
      }
    }
    // A reservation that survived replay has no owner left. The process that made it is gone,
    // so nothing in this one can ever settle it, and leaving it live means the send stays
    // pending forever against a scope that can never resolve it. Deleting the entry is not the
    // alternative either: that would hand the same send id a second reservation.
    //
    // Both live states resolve to UNRESOLVED, including an undispatched one. The tempting
    // distinction -- open never reached the wire, so give its tokens back -- assumes the
    // journal is complete up to the crash, and the torn-tail handling above says it is not: a
    // send can dispatch and die before its dispatch record lands. Abandoning that reservation
    // returns tokens for a send that may have been billed, and worse, it RESETS a ceiling that
    // had already fired. An exhausted scope staying exhausted across a restart is the whole
    // reason this store is on disk.
    const reconciledAt = now();
    const enforcedReplay = spendCeilingsConfigured(policy);
    for (const [send, reservation] of reservations) {
      if (isLive(reservation.status)) {
        const record: JournalRecord = { v: 1, kind: "lost", send, at: reconciledAt };
        const durable = append(record);
        applyResolve(send, "lost", 0, reconciledAt);
        if (!durable && enforcedReplay) pendingRecords.push(record);
      }
      // No live producer or capability survives restart. Preserve totals, reclaim only IDs.
      if (enforcedReplay && flushPending() && append({ v: 1, kind: "forget", send, at: reconciledAt })) applyForget(send);
    }
  }

  /**
   * Bounded cleanup. It runs before every admission, so nothing depends on a caller
   * remembering `prune()` -- the first draft exported one and no production path called it.
   * Every removal writes a tombstone: without one, replay rebuilds precisely what cleanup
   * removed and the file keeps growing while the maps look bounded.
   *
   * `force` is the at-capacity pass. It ignores the retention window but never the safety
   * rule: an ACTIVE or EXHAUSTED scope is not a candidate at any pressure, because dropping
   * one hands it a fresh allowance under the same id. When that leaves nothing to remove,
   * the caller refuses admission rather than making room by forgetting a spent scope.
   */
  const evictScopes = (at: number, force: boolean): number => {
    const cutoff = at - policy.retentionMs;
    const activeKeys = new Set<string>();
    for (const reservation of liveReservations.values()) {
      for (const ref of reservation.targets) activeKeys.add(scopeKey(ref.scope, ref.alias));
    }
    const idle = (key: string, state: ScopeState): boolean => state.reserved === 0
      && !activeKeys.has(key) && !pinnedScope(key);
    let removed = 0;
    // Unknown original buckets expire at their own cutoff, even when the overlay is exhausted.
    // This pass precedes group selection so a removed overlay cannot keep unrelated groups alive.
    for (const [alias, state] of poolScopes) {
      const key = scopeKey("pool", alias);
      if (poolContinuity.known(alias) || !idle(key, state) || state.lastSeenAt >= cutoff) continue;
      if (!flushPending() || !append({ v: 1, kind: "drop", scope: "pool", alias, at })) continue;
      deleteScopeEntry("pool", alias, key);
      removed += 1;
    }
    // Aggregate once per pass; resolving each candidate by scanning every scope is quadratic.
    const pinnedPoolGroups = new Set<string>();
    for (const key of activeKeys) if (key.startsWith("pool\0")) pinnedPoolGroups.add(poolContinuity.resolve(key.slice(5)));
    for (const seed of seeds.values()) for (const ref of seed.targets) if (ref.scope === "pool") {
      pinnedPoolGroups.add(poolContinuity.resolve(ref.alias));
    }
    const groups = new Map<string, ScopeState>();
    const overlay: ScopeState = { settled: 0, reserved: 0, unresolved: 0, lastSeenAt: 0 };
    for (const [alias, state] of poolScopes) {
      const known = poolContinuity.known(alias);
      let total = overlay;
      if (known) {
        const group = poolContinuity.resolve(alias);
        total = groups.get(group) ?? { settled: 0, reserved: 0, unresolved: 0, lastSeenAt: 0 };
        groups.set(group, total);
      }
      total.settled += state.settled;
      total.reserved += state.reserved;
      total.unresolved += state.unresolved;
      total.lastSeenAt = Math.max(total.lastSeenAt, state.lastSeenAt);
    }
    const candidates: { key: string; scope: SpendScope; alias: string; seenAt: number }[] = [];
    let earliestRemainingExpiry = Number.POSITIVE_INFINITY;
    for (const [key, state] of scopes) {
      if (!idle(key, state)) continue;
      const separator = key.indexOf("\0");
      const scope = key.slice(0, separator) as SpendScope;
      const alias = key.slice(separator + 1);
      const unbound = scope === "pool" && !poolContinuity.known(alias);
      // Pressure cannot shorten retention for unknown history, including zero-token keys.
      if (unbound && state.settled + state.reserved + state.unresolved > 0) {
        earliestRemainingExpiry = Math.min(earliestRemainingExpiry, state.lastSeenAt + policy.retentionMs);
        continue;
      }
      const group = scope === "pool" ? groups.get(poolContinuity.resolve(alias)) : undefined;
      const effective = scope === "pool" && !unbound ? {
        settled: (group?.settled ?? 0) + overlay.settled,
        reserved: (group?.reserved ?? 0) + overlay.reserved,
        unresolved: (group?.unresolved ?? 0) + overlay.unresolved,
        lastSeenAt: group?.lastSeenAt ?? state.lastSeenAt,
      } : state;
      if (effective.reserved > 0 || (scope === "pool" && pinnedPoolGroups.has(poolContinuity.resolve(alias)))
        || isExhausted(scope, effective)) continue;
      if (!force && effective.lastSeenAt >= cutoff) {
        earliestRemainingExpiry = Math.min(earliestRemainingExpiry, effective.lastSeenAt + policy.retentionMs);
        continue;
      }
      candidates.push({ key, scope, alias, seenAt: state.lastSeenAt });
    }
    if (force) {
      candidates.sort((a, b) => a.seenAt - b.seenAt);
      candidates.length = Math.min(candidates.length, 1);
    }
    for (const candidate of candidates) {
      if (!flushPending() || !append({ v: 1, kind: "drop", scope: candidate.scope, alias: candidate.alias, at })) continue;
      deleteScopeEntry(candidate.scope, candidate.alias, candidate.key);
      removed += 1;
    }
    if (!force) {
      lastScopeSweepAt = at;
      nextScopeExpiryAt = earliestRemainingExpiry;
    }
    return removed;
  };

  /**
   * Forget resolved send ids. A forgotten id is forgotten COMPLETELY: reusing it later books
   * a fresh reservation against every scope, which is conservative. The state this must never
   * produce is the middle one -- an id the ledger recognises but charges nothing for.
   */
  const evictSends = (at: number, force: boolean): number => {
    if (resolvedSends.size === 0) return 0;
    const cutoff = at - policy.retentionMs;
    const candidates: { send: string; resolvedAt: number }[] = [];
    if (force) {
      if (resolvedOrderMonotonic) {
        for (const [send, resolvedAt] of resolvedSends) {
          if (seedForSend(send)) continue;
          candidates.push({ send, resolvedAt });
          break;
        }
      } else {
        let oldest: { send: string; resolvedAt: number } | undefined;
        for (const [send, resolvedAt] of resolvedSends) {
          if (seedForSend(send)) continue;
          if (!oldest || resolvedAt < oldest.resolvedAt) {
            oldest = { send, resolvedAt };
          }
        }
        if (oldest) candidates.push(oldest);
      }
    } else if (resolvedOrderMonotonic) {
      for (const [send, resolvedAt] of resolvedSends) {
        if (resolvedAt >= cutoff) break;
        if (seedForSend(send)) continue;
        candidates.push({ send, resolvedAt });
      }
    } else {
      for (const [send, resolvedAt] of resolvedSends) {
        if (seedForSend(send)) continue;
        if (resolvedAt >= cutoff) continue;
        candidates.push({ send, resolvedAt });
      }
    }
    let removed = 0;
    for (const candidate of candidates) {
      if (!flushPending() || !append({ v: 1, kind: "forget", send: candidate.send, at })) continue;
      reservations.delete(candidate.send);
      resolvedSends.delete(candidate.send);
      nondurableReserves.delete(candidate.send);
      retainedOrdinary.delete(candidate.send);
      removed += 1;
    }
    return removed;
  };

  /**
   * Replace the journal with a single checkpoint once it has grown past its record budget.
   * Bounded maps are not enough on their own: the file behind them is what replay reads, and
   * an uncompacted file grows forever on unique root and send ids.
   */
  const checkpointRecord = (at: number): Extract<JournalRecord, { kind: "checkpoint" }> => ({
      v: 1,
      kind: "checkpoint",
      at,
      scopes: [...scopes].map(([key, state]) => {
        const separator = key.indexOf("\0");
        return {
          scope: key.slice(0, separator) as SpendScope,
          alias: key.slice(separator + 1),
          settled: state.settled,
          unresolved: state.unresolved,
          seenAt: state.lastSeenAt,
        };
      }),
      sends: [...reservations].map(([send, reservation]) => ({
        send,
        status: reservation.status,
        targets: [...reservation.targets],
        tokens: reservation.tokens,
        at: reservation.at,
        resolvedAt: reservation.resolvedAt,
      })),
  });

  const compact = (at: number): void => {
    const rewrite = journal?.rewrite;
    // Restore shipped compaction semantics; corruption refusal persists until clean replay.
    if (!journal || !rewrite || workerQuiescing || compactionInFlight || pendingRecords.length > 0 || recordsOnDisk < compactAfterRecords()) return;
    if (useAsyncWorker()) {
      // Wait for queued and in-flight observe-only appends to settle without defeating the batch timer.
      if (pendingObserveLines.length > 0 || inFlightWorkerOps > 0) {
        pendingCompactionAt = at;
        return;
      }
      pendingCompactionAt = null;
      dispatchAsyncCompaction(at);
      return;
    }
    if (pendingObserveLines.length > 0 && !flushObserveBatch(false)) return;
    if (recordsOnDisk < compactAfterRecords()) return;
    try {
      rewrite.call(journal, [JSON.stringify(checkpointRecord(at))]);
      compactionEpoch += 1;
      recordsOnDisk = 1;
    } catch (error) {
      if (error instanceof SpendLedgerOwnerError) throw error;
      // Compaction is maintenance, not accounting: a failed rewrite leaves the previous
      // journal intact and every figure in it still replayable.
      persistFailures += 1;
    }
  };

  const preparePoolContinuity = (requestedProvider?: string): SpendDenial | undefined => {
    const providers = [...(policy.canonicalProviderIds ?? []), ...(requestedProvider === undefined ? [] : [requestedProvider])];
    if (!poolContinuity.valid || validatePoolAliasOwners(policy.poolAliases, salt, providers)) {
      return { reason: "pool-history-unresolved" };
    }
    return undefined;
  };

  /** The denial when tracking cannot fit this request, or undefined when it can. */
  const makeRoom = (refs: readonly ScopeRef[], at: number): SpendDenial | undefined => {
    evictSends(at, false);
    if (
      lastScopeSweepAt === -Infinity
      || at < lastScopeSweepAt
      || at >= nextScopeExpiryAt
      || at - lastScopeSweepAt >= SCOPE_SWEEP_INTERVAL_MS
      || scopes.size >= maxTrackedScopes()
    ) {
      evictScopes(at, false);
    }
    while (reservations.size >= maxTrackedSends()) {
      if (evictSends(at, true) === 0) return { reason: "tracking-capacity-exhausted" };
    }
    const freshCount = (): number => refs.filter(ref => !scopes.has(scopeKey(ref.scope, ref.alias))).length;
    while (scopes.size + freshCount() > maxTrackedScopes()) {
      if (evictScopes(at, true) === 0) {
        return { reason: "tracking-capacity-exhausted", scope: refs[0]?.scope };
      }
    }
    return undefined;
  };

  const ledger: SpendReservationLedger = {
    reserveSeed(request, owner): SpendSeedDecision {
      assertOwnedAccounting?.();
      // Initial anchors never borrow already-sent capacity or bypass token/durability checks.
      const decision = ledger.reserve({ ...request, alreadySent: false });
      if (!decision.reserved) return decision;
      const seed: SpendSeed = Object.freeze({ sendId: request.sendId });
      const send = aliasFor("send", seed.sendId);
      const state: SeedState = { targets: reservations.get(send)!.targets, sends: new Set([send]), abandoned: false, owner };
      seeds.set(seed, state);
      seedBySend.set(send, state);
      for (const ref of state.targets) {
        const key = scopeKey(ref.scope, ref.alias);
        pinnedKeys.set(key, (pinnedKeys.get(key) ?? 0) + 1);
      }
      return { reserved: true, seed };
    },
    reserveReportedFromSeed(seed, request): boolean {
      assertOwnedAccounting?.();
      const owned = seeds.get(seed);
      const send = aliasFor("send", request.sendId);
      if (!owned || owned.abandoned || owned.targets.some(ref => !scopes.has(scopeKey(ref.scope, ref.alias)))) return false;
      const tokens = sanitizeTokens(request.inputTokens) + sanitizeTokens(request.outputCeilingTokens);
      const existing = reservations.get(send);
      if (existing || seedBySend.has(send)) {
        return seedBySend.get(send) === owned && existing !== undefined && isLive(existing.status) && existing.tokens === tokens;
      }
      const at = now();
      const record: JournalRecord = { v: 1, kind: "reserve", send, targets: [...owned.targets], tokens, at };
      // Enrollment is stable before an owner error can escape the journal write.
      applyReserve(send, owned.targets, tokens, at);
      owned.sends.add(send);
      seedBySend.set(send, owned);
      appendReported(record);
      compact(at);
      return true;
    },
    forgetResolved(sendIds, owner): boolean {
      assertOwnedAccounting?.();
      if (activeReporters(owner) > 0) return false;
      const sends = [...new Set(sendIds.map(id => aliasFor("send", id)))];
      if (sends.some(send => { const seed = seedForSend(send); return seed && seed.owner !== owner; }) || !flushPending()) return false;
      if (sends.some(send => { const entry = reservations.get(send); return entry && isLive(entry.status); })) return false;
      const liveToForget = sends.filter(send => reservations.has(send));
      if (liveToForget.length === 0) return true;
      const at = now();
      if (journal?.appendMany && liveToForget.length > 1) {
        if (!appendRecords(liveToForget.map(send => ({ v: 1 as const, kind: "forget" as const, send, at })))) return false;
        for (const send of liveToForget) applyForget(send);
        return true;
      }
      for (const send of liveToForget) {
        if (!append({ v: 1, kind: "forget", send, at })) return false;
        applyForget(send);
      }
      return true;
    },
    resolveAndForget(resolutions, extraForgetSendIds = [], owner): boolean {
      assertOwnedAccounting?.();
      const at = now();
      const canBatchForget = activeReporters(owner) === 0;
      const batchRecords: JournalRecord[] = [];
      const toApply: Array<{ send: string; outcome: "settled" | "lost" | "abandoned"; tokens: number; record: JournalRecord; seeded?: SeedState }> = [];
      const seenApply = new Set<string>();
      const forgetCandidates = new Set<string>();
      for (const item of resolutions) {
        const send = aliasFor("send", item.sendId);
        forgetCandidates.add(send);
        if (seenApply.has(send)) continue;
        const reservation = reservations.get(send);
        if (!reservation || !isLive(reservation.status)) continue;
        if (item.outcome === "abandoned") {
          if (reservation.status !== "open") continue;
          const seeded = seedForSend(send);
          if (seeded && !flushPending()) continue;
          seenApply.add(send);
          toApply.push({ send, outcome: "abandoned", tokens: 0, record: { v: 1, kind: "abandon", send, at }, seeded });
          continue;
        }
        repairReservePrefix(send, reservation);
        const tokens = item.outcome === "settled"
          ? sanitizeTokens(item.usage?.inputTokens ?? 0) + sanitizeTokens(item.usage?.outputTokens ?? 0)
          : 0;
        const record: JournalRecord = item.outcome === "settled"
          ? { v: 1, kind: "settle", send, tokens, at }
          : { v: 1, kind: "lost", send, at };
        seenApply.add(send);
        toApply.push({ send, outcome: item.outcome, tokens, record });
      }
      for (const extra of extraForgetSendIds) forgetCandidates.add(aliasFor("send", extra));
      const allForgettable = canBatchForget
        && [...forgetCandidates].every(send => {
          const seed = seedForSend(send);
          if (seed && seed.owner !== owner) return false;
          const entry = reservations.get(send);
          if (!entry) return true;
          return !isLive(entry.status) || seenApply.has(send);
        });
      const forgetList = allForgettable
        ? [...forgetCandidates].filter(send => reservations.has(send))
        : [];
      if (pendingRecords.length === 0 && journal?.appendMany && toApply.length + forgetList.length > 1) {
        for (const item of toApply) batchRecords.push(item.record);
        for (const send of forgetList) batchRecords.push({ v: 1, kind: "forget", send, at });
        if (appendRecords(batchRecords)) {
          for (const item of toApply) {
            applyResolve(item.send, item.outcome, item.tokens, at);
            if (item.seeded) item.seeded.abandoned = true;
          }
          for (const send of forgetList) applyForget(send);
          return allForgettable;
        }
        // Preserve exact ordering semantics on write failure: resolve locally and queue records.
        for (const item of toApply) {
          if (item.seeded) continue;
          pendingRecords.push(item.record);
          applyResolve(item.send, item.outcome, item.tokens, at);
        }
        return false;
      }
      for (const item of toApply) {
        if (item.seeded) {
          if (!flushPending() || !append(item.record)) continue;
          applyResolve(item.send, item.outcome, item.tokens, at);
          item.seeded.abandoned = true;
          continue;
        }
        if (pendingRecords.length > 0 || !append(item.record)) pendingRecords.push(item.record);
        applyResolve(item.send, item.outcome, item.tokens, at);
      }
      if (!canBatchForget) return false;
      const allIds = [...resolutions.map(r => r.sendId), ...extraForgetSendIds];
      return ledger.forgetResolved(allIds, owner);
    },
    finishSeed(seed, owner): boolean {
      assertOwnedAccounting?.();
      const owned = seeds.get(seed);
      if (!owned || owned.owner !== owner || !flushPending()) return false;
      if (owned.abandoned) {
        // A never-sent provisional anchor cannot have delayed physical reports. Rebinding
        // during another live producer is safe only for this explicitly abandoned capability.
        const send = aliasFor("send", seed.sendId);
        if (reservations.has(send)) {
          if (!append({ v: 1, kind: "forget", send, at: now() })) return false;
          applyForget(send);
        }
      } else if (activeReporters(owner) > 0) return false;
      if ([...owned.sends].some(send => reservations.has(send))) return false;
      seeds.delete(seed);
      for (const send of owned.sends) seedBySend.delete(send);
      for (const ref of owned.targets) {
        const key = scopeKey(ref.scope, ref.alias);
        const count = pinnedKeys.get(key)! - 1;
        if (count === 0) pinnedKeys.delete(key); else pinnedKeys.set(key, count);
      }
      return true;
    },
    registerReporter(owner) {
      assertOwnedAccounting?.();
      reporters += 1;
      if (owner) ownerReporters.set(owner, activeReporters(owner) + 1);
      let closed = false;
      return { close() {
        if (closed) return;
        closed = true;
        reporters -= 1;
        if (owner) {
          const remaining = activeReporters(owner) - 1;
          if (remaining === 0) ownerReporters.delete(owner); else ownerReporters.set(owner, remaining);
        }
        try { assertOwnedAccounting?.(); retryCleanup(); }
        finally {
          if (reporters === 0) { for (const resolve of drainWaiters) resolve(); drainWaiters.clear(); }
        }
      } };
    },
    deferCleanup(owner, cleanup) {
      assertOwnedAccounting?.();
      deferredCleanups.set(owner, cleanup);
    },
    waitForReporterDrain() {
      assertOwnedAccounting?.();
      return reporters === 0 ? Promise.resolve() : new Promise<void>(resolve => { drainWaiters.add(resolve); });
    },
    // Every figure this ledger reports describes a journal it must still own. Reporting one
    // after ownership ended is the same error as writing then, with a quieter symptom.
    get persistFailures() { assertOwnedAccounting?.(); return persistFailures; },
    get corruptRecords() { assertOwnedAccounting?.(); return corruptRecords; },
    get degraded() { assertOwnedAccounting?.(); return persistFailures > 0 || corruptRecords > 0; },
    get policy() { assertOwnedAccounting?.(); return policy; },

    checkPoolContinuity(): SpendDenial | undefined {
      assertOwnedAccounting?.();
      if (policy.pool.maxTokens === undefined) return undefined;
      if (corruptRecords > 0) return { reason: "journal-corrupt", corruptRecords };
      return preparePoolContinuity();
    },

    hasUnboundPositivePoolHistory(): boolean {
      assertOwnedAccounting?.();
      return hasUnboundPositivePoolHistory();
    },

    reserve(request: SpendReservationRequest): SpendReservationDecision {
      assertOwnedAccounting?.();
      retryCleanup();
      const tokens = sanitizeTokens(request.inputTokens) + sanitizeTokens(request.outputCeilingTokens);
      const at = request.at ?? now();
      const send = aliasFor("send", request.sendId);
      const refs = refsFor(request.scopes);
      const admissionLimit = (scope: SpendScope) => (request.admissionPolicy ?? policy)[scope].maxTokens;
      const enforced = refs.some((ref) => admissionLimit(ref.scope) !== undefined);
      const pendingDurable = flushPending(enforced); // Observe-only admissions also retry ordinary repair debt.

      // A send id this ledger already knows is REFUSED. Returning success while booking
      // nothing -- the old behaviour -- let one id authorise an unlimited number of physical
      // sends with the scope totals never moving.
      if (reservations.has(send) || seedBySend.has(send)) {
        return { reserved: false, denial: { reason: "duplicate-send-id", sendId: request.sendId } };
      }
      // Replay could not prove these totals are complete, so a configured ceiling cannot be
      // enforced on them. Observe-only accounting continues and reports the degradation.
      if (enforced && corruptRecords > 0) {
        return { reserved: false, denial: { reason: "journal-corrupt", corruptRecords } };
      }
      if (enforced && request.alreadySent !== true && !pendingDurable) {
        return { reserved: false, denial: { reason: "reserve-not-durable", sendId: request.sendId } };
      }
      const continuityDenial = preparePoolContinuity(request.scopes.poolId);
      if (continuityDenial && enforced && request.alreadySent !== true) {
        return { reserved: false, denial: continuityDenial };
      }
      const capacity = makeRoom(refs, at);
      if (capacity) return { reserved: false, denial: capacity };

      // Check every scope before mutating any: a refusal must not leave a partial
      // reservation booked on the scopes that would have passed. Reading state without
      // creating it matters here -- a denied request must not leave a tracked scope behind.
      for (const ref of refs) {
        // A recorded send has no limit to fail: it already happened, and the point of booking
        // it is to let the total go OVER the ceiling so the next request can be refused.
        const limit = request.alreadySent === true ? undefined : admissionLimit(ref.scope);
        if (limit === undefined) continue;
        const poolView = ref.scope === "pool" ? poolState(ref.alias) : undefined;
        const state = ref.scope === "pool" ? poolView?.totals : scopes.get(scopeKey(ref.scope, ref.alias));
        const projected = (state ? state.settled + state.reserved + state.unresolved : 0) + tokens;
        if (projected > limit) {
          const scopeId = ref.scope === "root"
            ? request.scopes.rootId
            : ref.scope === "identity" ? request.scopes.identityId : request.scopes.poolId;
          return {
            reserved: false,
            denial: {
              reason: "spend-limit-exceeded", scope: ref.scope, scopeId: scopeId ?? "", limit, projected,
              ...(poolView?.includesUnboundHistory ? { includesUnboundPoolHistory: true } : {}),
            },
          };
        }
      }

      // Durability BEFORE admission. The record goes to disk first, and under a configured
      // limit a failed write refuses the request rather than admitting one that a restart
      // would forget -- which is exactly the disk-full and permission case durability is for.
      const record: JournalRecord = { v: 1, kind: "reserve", send, targets: refs, tokens, at };
      const dispatchNow = request.alreadySent === true && request.dispatchImmediately === true;
      const dispatchRecord: JournalRecord | undefined = dispatchNow ? { v: 1, kind: "dispatch", send, at } : undefined;
      const durable = dispatchRecord
        ? (pendingRecords.length === 0 && (journal?.appendMany ? appendRecords([record, dispatchRecord], enforced) : append(record, enforced)))
        : append(record, enforced);
      if (!durable && enforced && request.alreadySent !== true) {
        return { reserved: false, denial: { reason: "reserve-not-durable", sendId: request.sendId } };
      }
      applyReserve(send, refs, tokens, at);
      if (dispatchRecord) {
        applyDispatch(send, at);
        if (!durable) {
          retainedOrdinary.add(send);
          pendingRecords.push(record, dispatchRecord);
        } else if (!journal?.appendMany && !append(dispatchRecord)) {
          retainedOrdinary.add(send);
          pendingRecords.push(dispatchRecord);
        }
      } else if (!durable) {
        nondurableReserves.set(send, record);
      }
      compact(at);
      return { reserved: true, sendId: request.sendId, tokens, durable };
    },

    markDispatched(sendId: string): boolean {
      assertOwnedAccounting?.();
      const send = aliasFor("send", sendId);
      const reservation = reservations.get(send);
      if (reservation?.status === "dispatched" && seedForSend(send)) return true;
      if (!reservation || reservation.status !== "open") return false;
      repairReservePrefix(send, reservation);
      const at = now();
      applyDispatch(send, at);
      const record: JournalRecord = { v: 1, kind: "dispatch", send, at };
      const retained = seedForSend(send) || retainedOrdinary.has(send);
      if (retained) appendReported(record);
      else append(record);
      return true;
    },

    abandon(sendId: string): boolean {
      assertOwnedAccounting?.();
      const send = aliasFor("send", sendId);
      const reservation = reservations.get(send);
      // Only an UNDISPATCHED reservation may be released for free. Once bytes have left for
      // upstream the tokens may already be billed, so the caller owes settle or markLost.
      if (!reservation || reservation.status !== "open") return false;
      const at = now();
      const record: JournalRecord = { v: 1, kind: "abandon", send, at };
      const seeded = seedForSend(send);
      if (seeded && (!flushPending() || !append(record))) return false;
      applyResolve(send, "abandoned", 0, at);
      if (seeded) seeded.abandoned = true;
      else if (pendingRecords.length > 0 || !append(record)) pendingRecords.push(record);
      return true;
    },

    settle(sendId: string, usage: SpendUsage): boolean {
      assertOwnedAccounting?.();
      const send = aliasFor("send", sendId);
      const reservation = reservations.get(send);
      if (!reservation || !isLive(reservation.status)) return false;
      repairReservePrefix(send, reservation);
      const tokens = sanitizeTokens(usage.inputTokens) + sanitizeTokens(usage.outputTokens);
      const at = now();
      const record: JournalRecord = { v: 1, kind: "settle", send, tokens, at };
      // Terminal usage cannot be refused and a subsequent forgetResolved must never land ahead of
      // an unpersisted resolve record. Preserve ordered retryable debt in pendingRecords.
      if (pendingRecords.length > 0 || !append(record)) pendingRecords.push(record);
      applyResolve(send, "settled", tokens, at);
      return true;
    },

    markLost(sendId: string): boolean {
      assertOwnedAccounting?.();
      const send = aliasFor("send", sendId);
      const reservation = reservations.get(send);
      if (!reservation || !isLive(reservation.status)) return false;
      repairReservePrefix(send, reservation);
      const at = now();
      const record: JournalRecord = { v: 1, kind: "lost", send, at };
      if (pendingRecords.length > 0 || !append(record)) pendingRecords.push(record);
      applyResolve(send, "lost", 0, at);
      return true;
    },

    knows(sendId: string): boolean {
      assertOwnedAccounting?.();
      const send = aliasFor("send", sendId);
      return reservations.has(send) || seedBySend.has(send);
    },

    snapshot(scope: SpendScope, scopeId: string): ScopeSpendSnapshot | undefined {
      // Reading accounting from a handle whose ownership has ended is as wrong as writing it:
      // the figures describe a journal this process no longer owns.
      assertOwnedAccounting?.();
      const alias = scope === "pool" ? poolAliasFor(scopeId) : aliasFor(scope, scopeId);
      const state = stateFor(scope, alias);
      if (!state) return undefined;
      return {
        settled: state.settled,
        reserved: state.reserved,
        unresolved: state.unresolved,
        exhausted: isExhausted(scope, state),
      };
    },

    exhausted(scope: SpendScope, scopeId: string, excludingSendId?: string, admissionPolicy?: SpendAdmissionPolicy): boolean {
      assertOwnedAccounting?.();
      const alias = scope === "pool" ? poolAliasFor(scopeId) : aliasFor(scope, scopeId);
      const state = stateFor(scope, alias);
      if (!state) return false;
      const own = excludingSendId === undefined ? undefined : reservations.get(aliasFor("send", excludingSendId));
      const matches = own?.status === "open" && own.targets.some(target => target.scope === scope
        && (scope === "pool" ? (!poolContinuity.known(target.alias) || poolContinuity.resolve(target.alias) === poolContinuity.resolve(alias)) : target.alias === alias));
      const totals = matches ? { ...state, reserved: Math.max(0, state.reserved - own.tokens) } : state;
      const limit = (admissionPolicy ?? policy)[scope].maxTokens;
      return limit !== undefined && totals.settled + totals.reserved + totals.unresolved >= limit;
    },

    prune(at: number = now()): void {
      assertOwnedAccounting?.();
      flushPending();
      retryCleanup();
      // Removal requires BOTH inactive and not exhausted inside the window. An
      // exhausted-but-idle scope that was dropped would be recreated fresh under the
      // same id -- the exact laundering the ceiling exists to stop.
      evictSends(at, false);
      evictScopes(at, false);
    },

    reconfigure(next: SpendReservationPolicy): void {
      assertOwnedAccounting?.();
      const wasEnforced = spendCeilingsConfigured(policy);
      const nextEnforced = spendCeilingsConfigured(next);
      if (nextEnforced) pendingCompactionAt = null;
      if (
        !wasEnforced
        && nextEnforced
        && asyncWorkerPath !== undefined
        && (pendingObserveLines.length > 0 || inFlightWorkerOps > 0 || compactionInFlight || hasActiveSpendJournalWorker())
      ) {
        flushObserveBatch(false);
        // Quiesce any observe-only worker writes before synchronous enforced writes touch the file.
        clearWorkerQuiesceRetry();
        workerQuiescing = true;
        const epoch = ++workerQuiesceEpoch;
        const attemptQuiesce = (remainingAttempts: number): void => {
          void quiesceSpendJournalWorker(asyncWorkerPath, 2_000).then(quiesced => {
            if (workerQuiesceEpoch !== epoch) return;
            if (quiesced || !hasActiveSpendJournalWorker()) {
              clearWorkerQuiesceRetry();
              workerQuiescing = false;
              retryCleanup();
              return;
            }
            if (remainingAttempts <= 1) {
              // Fail closed while an active worker may still touch the file.
              clearWorkerQuiesceRetry();
              console.warn("[spend-ledger] observe-only worker did not quiesce; keeping enforced writes paused until it exits");
              return;
            }
            workerQuiesceRetryTimer = setTimeout(() => {
              workerQuiesceRetryTimer = undefined;
              if (workerQuiesceEpoch !== epoch) return;
              attemptQuiesce(remainingAttempts - 1);
            }, 250);
            workerQuiesceRetryTimer.unref?.();
          });
        };
        attemptQuiesce(10);
      }
      policy = next;
      poolContinuity = resolvePoolAliases(policy.poolAliases, salt, policy.canonicalProviderIds);
      lastScopeSweepAt = -Infinity;
      nextScopeExpiryAt = -Infinity;
      if (!workerQuiescing) retryCleanup();
    },
  };
  Object.defineProperty(ledger, BATCHABLE_SPEND_LEDGER, { value: true });
  return ledger;
}

let sharedSpendJournalAsyncWorkerEnabled = false;

/** Enable or disable the off-serving-thread worker for observe-only spend-journal writes. */
export function setSharedSpendJournalAsyncWorkerEnabled(enabled: boolean): void {
  if (!enabled) flushAllObserveBatches();
  sharedSpendJournalAsyncWorkerEnabled = enabled;
}

/** Flush queued observe-only spend-journal worker writes and close its file handle. */
export function flushSharedSpendJournal(timeoutMs = 5_000): Promise<void> {
  flushAllObserveBatches();
  return flushSpendJournalWorker(timeoutMs);
}
registerOptionalAsyncFlushHook("spend-journal-worker", () => flushSharedSpendJournal(5_000));

/** Drain only an already-constructed ledger; shutdown must not open an unused journal. */
export function waitForSharedSpendReporterDrain(): Promise<void> {
  return sharedLedger?.waitForReporterDrain() ?? Promise.resolve();
}

/** Does no I/O for installations without a pool ceiling. */
export function sharedPoolContinuityDenial(): SpendDenial | undefined {
  return sharedPolicy.pool.maxTokens === undefined ? undefined : sharedSpendLedger().checkPoolContinuity();
}

let sharedLedger: SpendReservationLedger | undefined;
/**
 * The operator policy in effect. Held beside the ledger rather than inside it because the
 * ledger is built lazily: a configured ceiling has to be remembered from startup until the
 * first request that actually reserves, and an install that configures nothing must still
 * open no journal.
 */
let sharedPolicy: SpendReservationPolicy = DEFAULT_SPEND_RESERVATION_POLICY;

/** Whether any scope carries a ceiling -- that is, whether anything at all can be refused. */
export function spendCeilingsConfigured(policy: SpendReservationPolicy = sharedPolicy): boolean {
  return policy.root.maxTokens !== undefined
    || policy.identity.maxTokens !== undefined
    || policy.pool.maxTokens !== undefined;
}

/** The policy the process-wide ledger enforces right now. */
export function sharedSpendPolicy(): SpendReservationPolicy {
  return sharedPolicy;
}

const spendScopeLimitFromConfig = (scope: OcxSpendScopeConfig | undefined): SpendScopeLimit =>
  scope?.maxTokens !== undefined && Number.isFinite(scope.maxTokens) && scope.maxTokens > 0
    ? { maxTokens: Math.trunc(scope.maxTokens) }
    : {};

/**
 * The ledger policy an operator's `spend` section asks for.
 *
 * An absent section, an empty one, and one whose every ceiling is absent all produce the
 * unconfigured default: observe-only accounting that refuses nothing. That equivalence is the
 * load-bearing part. This ledger is on and journaling by default, so shipping a default
 * ceiling would start refusing real traffic on the first upgrade that ran this code, against
 * a number nobody chose. There is deliberately no default figure here at all.
 */
export function spendPolicyFromConfig(spend: OcxSpendConfig | undefined, poolAliases?: unknown, canonicalProviderIds?: readonly string[]): SpendReservationPolicy {
  const retentionDays = spend?.retentionDays;
  return {
    ...(poolAliases !== undefined ? { poolAliases } : {}),
    ...(canonicalProviderIds !== undefined ? { canonicalProviderIds } : {}),
    root: spendScopeLimitFromConfig(spend?.root),
    identity: spendScopeLimitFromConfig(spend?.identity),
    pool: spendScopeLimitFromConfig(spend?.pool),
    retentionMs: retentionDays !== undefined && Number.isFinite(retentionDays) && retentionDays > 0
      ? Math.trunc(retentionDays) * 24 * 60 * 60_000
      : DEFAULT_SPEND_RESERVATION_POLICY.retentionMs,
  };
}

/**
 * Apply an operator policy to the process-wide ledger.
 *
 * Startup calls this with the loaded config, and a reload may call it again: the ledger keeps
 * every figure it has already accounted, so changing a ceiling changes what is refused from
 * here on and never what was spent. It does not CREATE the ledger -- an install that
 * configures no ceiling must not open a journal merely because the server started.
 */
export function configureSharedSpendLedger(policy: SpendReservationPolicy): void {
  // Recording a policy value touches no journal, so it needs no ownership. Changing a ledger
  // that already exists does, because that ledger is a live view of an owned directory.
  if (sharedLedger) {
    assertSpendLedgerOwnerHeld();
    bindSpendLedgerOwnerHome();
  }
  sharedPolicy = policy;
  sharedLedger?.reconfigure(policy);
}

/**
 * Process-wide ledger backed by the journal under OPENCODEX_HOME. Created lazily so
 * importing the module -- or running a request path that never reserves -- touches no
 * disk. One directory at a time, not one directory for the life of the process: the singleton
 * is discarded when its ownership ends, so a later directory replays its own journal rather
 * than inheriting figures from the previous one.
 */
export function sharedSpendLedger(): SpendReservationLedger {
  assertSpendLedgerOwnerHeld();
  bindSpendLedgerOwnerHome();
  if (!sharedLedger) {
    // Minted by the owner module from the directory it actually owns, and carrying the exact
    // ownership they were minted under. Nothing here chooses a path or supplies its own guard.
    const journalStorage = mintSpendLedgerStorage(SPEND_LEDGER_JOURNAL_FILENAME);
    const saltStorage = mintSpendLedgerStorage(SPEND_LEDGER_SALT_FILENAME);
    const assertOwnedAccounting = (): void => {
      assertStorageOwned(journalStorage);
    };
    sharedLedger = createSpendReservationLedger({
      journal: createOwnedFileSpendJournal(journalStorage),
      salt: loadOrCreateSpendLedgerSalt(saltStorage),
      policy: sharedPolicy,
      assertOwnedAccounting,
      asyncWorkerPath: spendLedgerStoragePath(journalStorage),
      asyncWorkerEnabled: () => sharedSpendJournalAsyncWorkerEnabled,
    });
  }
  return sharedLedger;
}

const MAX_DIAGNOSTIC_ERROR_COUNT = 1_000_000;

/** Scalar-only and side-effect-free: reading diagnostics never constructs or replays. */
export function spendLedgerDiagnosticsSnapshot(): {
  readonly ownership: "held" | "unheld";
  readonly initialized: boolean;
  readonly configured: boolean;
  readonly degraded: boolean;
  readonly persistFailures: number;
  readonly corruptRecords: number;
} {
  const ledger = sharedLedger;
  const bounded = (value: number): number => Math.min(MAX_DIAGNOSTIC_ERROR_COUNT, Math.max(0, value));
  return {
    ...spendLedgerOwnerSnapshot(),
    initialized: ledger !== undefined,
    configured: spendCeilingsConfigured(sharedPolicy),
    degraded: ledger?.degraded ?? false,
    persistFailures: bounded(ledger?.persistFailures ?? 0),
    corruptRecords: bounded(ledger?.corruptRecords ?? 0),
  };
}

/**
 * Test seam for discarding the singleton outright.
 *
 * Production discards it too, but only with the ownership it belongs to, which is what
 * `onSpendLedgerOwnerReleased` does. Neither path resets a spent budget: the journal is the
 * durable record and the next construction replays it.
 */
export function resetSharedSpendLedgerForTest(): void {
  disposeAllObserveBatches();
  closeAllOpenSpendJournals();
  sharedLedger = undefined;
  sharedPolicy = DEFAULT_SPEND_RESERVATION_POLICY;
  resetSpendLedgerOwnerBindingForTest();
}
