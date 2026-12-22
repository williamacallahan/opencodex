import { randomUUID } from "node:crypto";
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import { atomicWriteFileAsync, atomicWriteFileStreamed } from "../config/atomic-write";
import {
  isCredentialPublicationFenceHeld,
  withCredentialPublicationFence,
  withCredentialPublicationFenceAsync,
} from "./publication-fence";
import { configuredOsStoreAccounts } from "./references";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { acquireCredentialObservationLease, credentialObservationLeaseAlive, sweepDeadCredentialObservationLeases } from "./observation-lease";
import {
  holderPidMayBeAlive, observeRecordedHolder, selfHolderIdentity, UNPROVABLE_OWNER_SCOPE, type ProcessHolderIo,
} from "../lib/process-holder.mjs";

/**
 * Durable coordination for the local-credential attestation in `ocx status --json`.
 *
 * `local-credentials.json` holds a random epoch, a sequence, pending publication tickets,
 * the private OS keychain accounts an instrumented writer touched, and the runtime observer's
 * coverage vector of file identities. It never holds a credential value or a hash of one. Every
 * instrumented credential write advances the sequence, so `lc1:<epoch>:<sequence>` changes even
 * when the final count is unchanged.
 */
/** `startTime`/`ownerScope`: the writer's identity (src/lib/process-holder.mjs); absent in older tickets. */
type Ticket = { id: string; pid: number; startTime?: string; ownerScope?: object };
type Coverage = { owner: string; pid: number; vector: string };
export type CredentialGeneration = {
  version: 1;
  epoch: string;
  sequence: number;
  pending: Ticket[];
  keyAccounts: string[];
  /**
   * Accounts a read proved absent after a deletion. A config reference to one of them is not
   * registered again; only a new keychain write or deletion attempt for that account clears it.
   */
  absentAccounts: string[];
  coverage: Coverage | null;
};
const MAX_ACCOUNTS = 8192;
function accountList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_ACCOUNTS && new Set(value).size === value.length
    && value.every(k => typeof k === "string" && k.length > 0 && k.length <= 1024);
}
type ObserverRegistration = {
  sync: () => void;
  async: () => void | Promise<void>;
  inline?: {
    owner: string;
    observe: (accounts: readonly string[]) => string;
    isActive?: () => boolean;
    onObserved?: () => void;
    runAsync?: <T>(work: () => Promise<T>) => Promise<T>;
  };
};
const observers = new Map<string, ObserverRegistration>();
const metadataRevision = new Map<string, number>();
function bumpMetadataRevision(home: string): void {
  metadataRevision.set(home, (metadataRevision.get(home) ?? 0) + 1);
}
class StaleCredentialMetadataError extends Error {
  constructor() { super("Local credential metadata changed concurrently"); }
}
const decoder = new TextDecoder("utf-8", { fatal: true });
const uuid = /^[0-9a-f-]{36}$/;
const pathFor = (home: string) => join(home, "local-credentials.json");

export function observationAlive(state: CredentialGeneration, home = getConfigDir()): boolean {
  return !!state.coverage && credentialObservationLeaseAlive(home, state.coverage.owner);
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}
function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if (missing(error)) return false; throw error; }
}
export function processAlive(pid: number): boolean {
  return holderPidMayBeAlive(pid);
}

/**
 * Whether a pending ticket's writer may still run. A ticket that records its writer's identity is gone only
 * on positive evidence, so a PID reused by another process no longer blocks the next runtime start; an
 * older ticket, or one from a writer that could not prove its PID space, keeps the ESRCH rule: holding such
 * a ticket after a crash would refuse every later runtime start.
 */
export function ticketWriterMayLive(ticket: Ticket, io?: ProcessHolderIo): boolean {
  // A PID no process can hold names nothing to wait for, but a ticket carrying one is not ours to drop:
  // it was never written by this code, so it keeps the start refused as before.
  if (ticket.pid > 0x7fffffff) return true;
  const unprovable = ticket.ownerScope !== undefined
    && (ticket.ownerScope as { unprovable?: unknown }).unprovable === UNPROVABLE_OWNER_SCOPE.unprovable;
  if (ticket.ownerScope === undefined || unprovable) return holderPidMayBeAlive(ticket.pid, io);
  return observeRecordedHolder(ticket, io) !== "gone";
}
export function readCredentialGeneration(home = getConfigDir()): CredentialGeneration | undefined {
  try {
    const path = pathFor(home);
    if (!lstatSync(path).isFile()) return undefined;
    const value: unknown = JSON.parse(decoder.decode(readBoundedRegularFileSync(path, 1024 * 1024)));
    if (!value || typeof value !== "object") return undefined;
    const s = value as CredentialGeneration;
    if (s.version !== 1 || typeof s.epoch !== "string" || !uuid.test(s.epoch)
      || !Number.isSafeInteger(s.sequence) || s.sequence < 0
      || !Array.isArray(s.pending) || s.pending.length > 1024
      || !s.pending.every(t => t && typeof t.id === "string" && uuid.test(t.id)
        && Number.isSafeInteger(t.pid) && t.pid > 0
        && (t.startTime === undefined || (typeof t.startTime === "string" && t.startTime.length > 0 && t.startTime.length <= 80))
        && (t.ownerScope === undefined || (typeof t.ownerScope === "object" && t.ownerScope !== null && !Array.isArray(t.ownerScope))))
      || new Set(s.pending.map(t => t.id)).size !== s.pending.length
      || !accountList(s.keyAccounts)) return undefined;
    if (s.absentAccounts === undefined) s.absentAccounts = [];
    else if (!accountList(s.absentAccounts)) return undefined;
    if (s.coverage !== null && (!s.coverage || typeof s.coverage.owner !== "string"
      || !uuid.test(s.coverage.owner) || !Number.isSafeInteger(s.coverage.pid)
      || s.coverage.pid <= 0 || typeof s.coverage.vector !== "string"
      || s.coverage.vector.length > 512 * 1024)) return undefined;
    return s;
  } catch { return undefined; }
}
function empty(): CredentialGeneration {
  return { version: 1, epoch: randomUUID(), sequence: 0, pending: [], keyAccounts: [], absentAccounts: [], coverage: null };
}
/** Missing metadata starts a fresh epoch; unreadable metadata is never guessed over. */
function loadForWrite(home: string): CredentialGeneration {
  const state = readCredentialGeneration(home);
  if (state) return state;
  if (!exists(pathFor(home))) return empty();
  throw new Error("Local credential coordination metadata is unreadable; explicit recovery required");
}
function save(home: string, state: CredentialGeneration): void {
  bumpMetadataRevision(home);
  atomicWriteFileStreamed(pathFor(home), fd => writeFileSync(fd, JSON.stringify(state) + "\n"));
}
async function saveAsync(home: string, state: CredentialGeneration, isActive?: () => boolean): Promise<void> {
  const capturedRev = metadataRevision.get(home) ?? 0;
  const isFresh = () => (metadataRevision.get(home) ?? 0) === capturedRev && (!isActive || isActive());
  const assertFresh = () => { if (!isFresh()) throw new StaleCredentialMetadataError(); };
  assertFresh();
  let committed = true;
  await atomicWriteFileAsync(pathFor(home), JSON.stringify(state) + "\n", undefined, undefined, {
    durable: true,
    atomicSyncRename: true,
    shouldCommit: () => {
      committed = isFresh();
      return committed;
    },
    renameHooks: { validateBeforeRename: assertFresh },
  });
  if (!committed) throw new StaleCredentialMetadataError();
  bumpMetadataRevision(home);
}
function advance(state: CredentialGeneration): void {
  if (state.sequence >= Number.MAX_SAFE_INTEGER) { state.epoch = randomUUID(); state.sequence = 0; }
  else state.sequence += 1;
}
/**
 * Registration. Accounts a write may hold (a keychain write or deletion attempt) always register
 * and lose any absent marker; accounts a config merely references register unless a read already
 * proved them absent, so a stale reference cannot bring a deleted secret back into the count.
 */
function register(state: CredentialGeneration, held: readonly string[], references: readonly string[]): void {
  if ([...held, ...references].some(a => !a || a.length > 1024)) throw new Error("Invalid private key account");
  const absent = new Set(state.absentAccounts.filter(a => !held.includes(a)));
  state.absentAccounts = [...absent];
  state.keyAccounts = [...new Set([...state.keyAccounts, ...held, ...references.filter(a => !absent.has(a))])];
  if (state.keyAccounts.length > MAX_ACCOUNTS) throw new Error("Too many private key accounts");
}
/** Retain every OS-store account config.json references now; only a verified absence drops one. */
function seedConfiguredAccounts(home: string, state: CredentialGeneration): void {
  register(state, [], configuredOsStoreAccounts(home));
}
export function generationToken(state: CredentialGeneration): string {
  return `lc1:${state.epoch}:${state.sequence}`;
}
/**
 * Inside the publication fence, before any credential bytes change: persist a ticket that advances
 * the generation. Once coordination metadata exists every publication needs one, because a write
 * whose ticket was lost could end where it began (add then remove) and leave an earlier token
 * attestable; so any failure here, including unreadable or unwritable metadata, aborts the
 * publication before it writes. Without metadata no observer has ever attested, so a file write
 * needs no ticket; a keychain write still creates the metadata to record its account first.
 */
function prepareBeginTicket(home: string, accounts: readonly string[], references: readonly string[]): { ticket: Ticket; state: CredentialGeneration } | null {
  if (accounts.length === 0 && references.length === 0 && !exists(pathFor(home))) return null;
  const state = loadForWrite(home);
  if (state.pending.length >= 1024) throw new Error("Too many pending credential publications");
  const ticket: Ticket = { id: randomUUID(), pid: process.pid, ...selfHolderIdentity() };
  state.pending.push(ticket);
  register(state, accounts, references);
  advance(state);
  return { ticket, state };
}
function begin(home: string, accounts: readonly string[], references: readonly string[]): Ticket | null {
  const prepared = prepareBeginTicket(home, accounts, references);
  if (!prepared) return null;
  save(home, prepared.state);
  return prepared.ticket;
}
async function beginAsync(home: string, accounts: readonly string[], references: readonly string[]): Promise<Ticket | null> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const prepared = prepareBeginTicket(home, accounts, references);
    if (!prepared) return null;
    try {
      await saveAsync(home, prepared.state);
      return prepared.ticket;
    } catch (error) {
      if (!(error instanceof StaleCredentialMetadataError) || attempt === 7) throw error;
    }
  }
  throw new Error("Credential begin exceeded concurrency retries");
}

function prepareFinishState(
  home: string,
  ticket: Ticket,
  removed: readonly string[],
  inline?: ObserverRegistration["inline"],
): { state: CredentialGeneration; observedInline: boolean } | null {
  const state = loadForWrite(home);
  if (!state.pending.some(t => t.id === ticket.id && t.pid === ticket.pid)) return null;
  state.pending = state.pending.filter(t => t.id !== ticket.id);
  state.keyAccounts = state.keyAccounts.filter(k => !removed.includes(k));
  state.absentAccounts = [...new Set([...state.absentAccounts, ...removed])].slice(-MAX_ACCOUNTS);
  advance(state);
  let observedInline = false;
  if (inline && state.coverage?.owner === inline.owner && (!inline.isActive || inline.isActive())) {
    try {
      seedConfiguredAccounts(home, state);
      state.coverage.vector = inline.observe(state.keyAccounts);
      observedInline = true;
    } catch {
      // Fall back to separate observer reconcile below so retry policy stays intact.
    }
  }
  return { state, observedInline };
}

/** Inside the fence. Never throws: a ticket that cannot be closed keeps withholding attestation. */
function finish(home: string, ticket: Ticket | null, removed: readonly string[]): void {
  const observer = observers.get(home);
  let observedInline = false;
  if (ticket) {
    try {
      const prepared = prepareFinishState(home, ticket, removed, observer?.inline);
      if (prepared) {
        save(home, prepared.state);
        observedInline = prepared.observedInline;
        if (observedInline) observer?.inline?.onObserved?.();
      }
    } catch { /* the pending ticket keeps the field omitted until a runtime restart clears it */ }
  }
  if (!observedInline) observer?.sync();
}
async function finishAsync(home: string, ticket: Ticket | null, removed: readonly string[]): Promise<void> {
  const observer = observers.get(home);
  let observedInline = false;
  if (ticket) {
    const runFinish = async (allowInline: boolean): Promise<void> => {
      const inline = allowInline ? observer?.inline : undefined;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const prepared = prepareFinishState(home, ticket, removed, inline);
        if (!prepared) break;
        try {
          await saveAsync(home, prepared.state, prepared.observedInline ? inline?.isActive : undefined);
          observedInline = prepared.observedInline;
          if (observedInline) inline?.onObserved?.();
          break;
        } catch (error) {
          if (!(error instanceof StaleCredentialMetadataError) || attempt === 7) throw error;
        }
      }
    };
    try {
      if (observer?.inline?.runAsync && (!observer.inline.isActive || observer.inline.isActive())) {
        await observer.inline.runAsync(() => runFinish(true));
      } else {
        await runFinish(false);
      }
    } catch { /* the pending ticket keeps the field omitted until a runtime restart clears it */ }
  }
  if (!observedInline) await observer?.async();
}

export interface CredentialPublication {
  /** Keychain accounts this write may create or hold; they count until verified absent. */
  accounts?: readonly string[];
  /** Accounts the config references around this write; registered unless verified absent. */
  references?: readonly string[];
  /** After the write settles: accounts now verified absent, dropped from the registry. */
  absent?: (completed: boolean) => readonly string[];
}

/** Every instrumented credential write runs here, inside the publication fence (fails if it cannot be taken). */
export function publishCredentialSync<T>(write: () => T, publication: CredentialPublication = {}): T {
  const home = getConfigDir();
  return withCredentialPublicationFence(home, () => {
    const ticket = begin(home, publication.accounts ?? [], publication.references ?? []);
    let completed = false;
    try {
      const result = write();
      if (result instanceof Promise) throw new Error("Synchronous credential publication returned a Promise");
      completed = true;
      return result;
    } finally {
      let removed: readonly string[] = [];
      try { removed = publication.absent?.(completed) ?? []; } catch { /* unverified stays counted */ }
      finish(home, ticket, removed);
    }
  });
}
export async function publishCredentialAsync<T>(write: () => Promise<T>, publication: CredentialPublication = {}): Promise<T> {
  const home = getConfigDir();
  return await withCredentialPublicationFenceAsync(home, async () => {
    const ticket = await beginAsync(home, publication.accounts ?? [], publication.references ?? []);
    let completed = false;
    try {
      const result = await write();
      completed = true;
      return result;
    } finally {
      let removed: readonly string[] = [];
      try { removed = publication.absent?.(completed) ?? []; } catch { /* unverified stays counted */ }
      await finishAsync(home, ticket, removed);
    }
  });
}

/**
 * Runtime start: refuse while another observer lives or a live writer holds a ticket, clear the
 * tickets of dead writers, start a new epoch and take the observer's OS lease.
 */
export function claimCredentialObservation(home: string, scan: (accounts: readonly string[]) => string): { owner: string; close(): void } {
  return withCredentialPublicationFence(home, () => {
    const state = loadForWrite(home);
    if (observationAlive(state, home)) throw new Error("Credential observer already running");
    if (state.pending.some(t => ticketWriterMayLive(t))) throw new Error("Credential publication still running");
    state.pending = [];
    state.epoch = randomUUID();
    state.sequence = 0;
    seedConfiguredAccounts(home, state);
    const owner = randomUUID();
    const lease = acquireCredentialObservationLease(home, owner);
    sweepDeadCredentialObservationLeases(home, owner);
    try {
      state.coverage = { owner, pid: process.pid, vector: scan(state.keyAccounts) };
      save(home, state);
      return { owner, close: () => lease.close() };
    } catch (error) { lease.close(); throw error; }
  });
}
/**
 * Advance on every observed coverage-relevant event and rescan; a failed scan leaves an empty
 * vector, which never attests. It never waits for the fence: the runtime observer retries
 * asynchronously instead. "Coverage-relevant" is the watcher's classification in inventory.ts:
 * every event on a target name, credential-write residue, or ancestor structural change --
 * but not an ancestor directory's last-write tick from ordinary child churn, which reports no
 * credential change and would re-arm the observer's own save forever.
 */
function prepareObservationState(
  home: string,
  owner: string,
  scan: ((accounts: readonly string[]) => string) | null,
): CredentialGeneration | null {
  const state = loadForWrite(home);
  if (state.coverage?.owner !== owner) return null;
  advance(state);
  if (scan === null) state.coverage = null;
  else {
    try {
      seedConfiguredAccounts(home, state);
      state.coverage.vector = scan(state.keyAccounts);
    }
    catch { state.coverage.vector = ""; }
  }
  return state;
}

export function updateCredentialObservation(home: string, owner: string, scan: ((accounts: readonly string[]) => string) | null): void {
  withCredentialPublicationFence(home, () => {
    const state = prepareObservationState(home, owner, scan);
    if (state) save(home, state);
  }, 0);
}

export async function updateCredentialObservationAsync(
  home: string,
  owner: string,
  scan: ((accounts: readonly string[]) => string) | null,
  options: { fromPublication?: boolean; isActive?: () => boolean } = {},
): Promise<void> {
  if (!options.fromPublication && isCredentialPublicationFenceHeld(home)) {
    throw Object.assign(new Error("Credential publication in flight"), { code: "SQLITE_BUSY" });
  }
  await withCredentialPublicationFenceAsync(home, async () => {
    if (options.isActive && !options.isActive()) return;
    const state = prepareObservationState(home, owner, scan);
    if (!state) return;
    try {
      await saveAsync(home, state, options.isActive);
    } catch (error) {
      if (error instanceof StaleCredentialMetadataError) {
        if (options.isActive && !options.isActive()) return;
        throw Object.assign(new Error("Credential observation raced synchronous write"), { code: "SQLITE_BUSY", cause: error });
      }
      throw error;
    }
  }, 0);
}

export function registerCredentialObserver(
  home: string,
  reconcile: () => void,
  reconcileAsync: () => void | Promise<void> = reconcile,
  inline?: ObserverRegistration["inline"],
): () => void {
  if (observers.has(home)) throw new Error("Credential observer already registered");
  observers.set(home, { sync: reconcile, async: reconcileAsync, ...(inline ? { inline } : {}) });
  return () => { if (observers.get(home)?.sync === reconcile) observers.delete(home); };
}
