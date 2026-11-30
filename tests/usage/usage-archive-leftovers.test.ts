import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { archiveTotalsName } from "../../src/usage/archive-segments";
import { buildMissingArchiveTotals } from "../../src/usage/archive-query";
import { archiveTotalsBuildFailure, scheduleArchiveTotalsBuild } from "../../src/usage/archive-totals";
import { enforceUsageLedgerSizeLimit, runArchiveExpiry } from "../../src/usage/ledger-retention";
import { usageLedgerRetentionStatus } from "../../src/server/usage-ledger-retention";
import { MIN_USAGE_LEDGER_MAX_BYTES } from "../../src/usage/retention-contract";
import { usageLogPath } from "../../src/usage/log";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";

let home: string;
let previousHome: string | undefined;
const archiveDirectory = (): string => join(home, "usage-archive");

/** 200 rows of about 16 KiB, so the 1 MiB minimum limit cuts most of them. */
function writeLedger(): Buffer {
  mkdirSync(dirname(usageLogPath()), { recursive: true });
  const rows = Array.from({ length: 200 }, (_, index) => JSON.stringify({
    requestId: `req-${index}`, timestamp: Date.UTC(2026, 10, 1, 8, 30) + index * 1_000, provider: "alpha", padding: "x".repeat(16 * 1024),
  }));
  writeFileSync(usageLogPath(), rows.map(row => `${row}\n`).join(""), { mode: 0o600 });
  return readFileSync(usageLogPath());
}

const ledgerIno = (): string => statSync(usageLogPath(), { bigint: true }).ino.toString();
/** The end of the first row ending at or after `offset`. */
const rowEnd = (ledger: Buffer, offset: number): number => ledger.indexOf(0x0a, offset) + 1;

function archived(name: string, bytes: Buffer | string, ageMs: number): string {
  const path = join(archiveDirectory(), name);
  writeFileSync(path, bytes);
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
  return name;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-archive-leftovers-"));
  process.env.OPENCODEX_HOME = home;
  mkdirSync(archiveDirectory());
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

/** Every file under the archive, with its bytes, and every link with its target, so any write or delete shows. */
function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const name = `${prefix}${entry.name}`;
      if (entry.isSymbolicLink()) files.set(name, `link:${readlinkSync(path)}`);
      else if (entry.isDirectory()) { files.set(`${name}/`, "dir"); walk(path, `${name}/`); }
      else files.set(name, readFileSync(path).toString("base64"));
    }
  };
  walk(root, "");
  return files;
}

describe("the legacy usage archive is never written or deleted while its trim is suspended", () => {
  test("a trim over the limit, segment totals builds and the startup pass leave every archive byte and the ledger as they were", async () => {
    const ledger = writeLedger();
    const ino = ledgerIno();
    const head = ledger.subarray(0, rowEnd(ledger, 0));
    const expired = 40 * 24 * 60 * 60_000;
    // An exactly valid-looking unpublished leftover of the live ledger, old enough for every former cleanup rule.
    const segment = archived(`2026-11-01T08-30-00.000Z_${ino}-${head.byteLength}.jsonl`, head, expired);
    archived(archiveTotalsName(segment), "{}", expired);
    archived(`${segment}.ocx.123.4.tmp`, head, expired);
    archived("operator-notes.txt", "keep me", expired);
    mkdirSync(join(archiveDirectory(), "nested"));
    writeFileSync(join(archiveDirectory(), "nested", "child.jsonl"), head);
    const outside = join(home, "outside-target.txt");
    writeFileSync(outside, "target");
    // Windows without symlink privilege cannot create the link; the byte checks below still run.
    try {
      symlinkSync(outside, join(archiveDirectory(), "link.jsonl"));
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    const before = snapshot(archiveDirectory());

    const result = enforceUsageLedgerSizeLimit(MIN_USAGE_LEDGER_MAX_BYTES);
    expect(result).toEqual({ kind: "deferred", currentBytes: ledger.byteLength, reason: "archive-suspended" });
    await expect(scheduleArchiveTotalsBuild(join(archiveDirectory(), segment))).rejects.toThrow();
    expect(archiveTotalsBuildFailure(join(archiveDirectory(), segment))).toEqual({ reason: "publishing-suspended" });
    await buildMissingArchiveTotals(4, home);
    // The expiry pass answers only for a bound store: a legacy directory is never a candidate, however old its files.
    expect(await runArchiveExpiry({ home, nowMs: Date.now() + 400 * 24 * 60 * 60_000 })).toEqual({ kind: "deferred", removed: 0, reason: "catalog-refused" });

    expect(snapshot(archiveDirectory())).toEqual(before);
    expect(readFileSync(outside, "utf8")).toBe("target");
    expect(readFileSync(usageLogPath()).equals(ledger)).toBe(true);
  });

  test("the retention status says enforcement is suspended rather than that the ledger is under its limit", () => {
    const ledger = writeLedger();
    expect(usageLedgerRetentionStatus(MIN_USAGE_LEDGER_MAX_BYTES)).toMatchObject({
      maxBytes: MIN_USAGE_LEDGER_MAX_BYTES, currentBytes: ledger.byteLength, enforcement: "suspended",
    });
  });

  test("an unbound home answers status and both archive routes as before and gains no marker or store directory", async () => {
    const ledger = writeLedger();
    const ino = ledgerIno();
    const head = ledger.subarray(0, rowEnd(ledger, 0));
    const segment = `2026-11-01T08-30-00.000Z_${ino}-${head.byteLength}.jsonl`;
    archived(segment, head, 40 * 24 * 60 * 60_000);
    // What the home must hold afterwards, from bytes captured before anything under test ran.
    const expectedHome = new Map<string, string>([
      ["usage.jsonl", ledger.toString("base64")],
      ["usage-archive/", "dir"],
      [`usage-archive/${segment}`, head.toString("base64")],
    ]);
    const config: OcxConfig = { port: 0, hostname: "127.0.0.1", defaultProvider: "test", providers: {} };
    const window = `since=${encodeURIComponent("2026-10-31T00:00:00.000Z")}&until=${encodeURIComponent("2026-11-03T00:00:00.000Z")}`;
    const get = async (path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
      const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
      const response = await handleManagementAPI(req, new URL(req.url), config, {});
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };

    const answers = async () => ({
      status: usageLedgerRetentionStatus(MIN_USAGE_LEDGER_MAX_BYTES),
      totals: await get(`/api/usage/archive?${window}`),
      rows: await get(`/api/usage/archive/rows?since=${encodeURIComponent("2026-11-01T08:00:00.000Z")}&until=${encodeURIComponent("2026-11-01T12:00:00.000Z")}`),
    });

    const before = await answers();
    // The module is loaded and asked about this home only now, after the first answers were taken.
    const { inspectArchiveBinding } = await import("../../src/usage/archive-catalog");
    expect(inspectArchiveBinding(home)).toEqual({ state: "unbound" });
    const after = await answers();

    expect(Object.keys(before.status).sort()).toEqual(["appendFailures", "currentBytes", "disk", "enforcement", "maxBytes"]);
    expect(before.status).toMatchObject({
      maxBytes: MIN_USAGE_LEDGER_MAX_BYTES, currentBytes: ledger.byteLength, enforcement: "suspended", appendFailures: { count: 0 },
    });
    expect([before.totals.status, before.rows.status]).toEqual([200, 200]);
    expect(Object.keys(before.totals.body).sort()).toEqual([
      "attribution", "byAccount", "byClientAddress", "byClientHost", "byHarness", "byHour", "byModel", "byProvider",
      "byWorkloadLauncher", "byWorkloadSource", "complete", "coverage", "since", "summary", "until",
    ]);
    expect(Object.keys(before.rows.body).sort()).toEqual(["attribution", "coverage", "endedBy", "entries", "incomplete", "since", "truncated", "until"]);
    // Values known without running the routes: the legacy copy of the live ledger's head is ambiguous, so no exact total.
    expect(before.totals.body).toMatchObject({ coverage: { segments: 0, ambiguousSegments: [segment], duplicateSegments: 1 } });
    expect(before.rows.body).toMatchObject({
      since: "2026-11-01T08:00:00.000Z", until: "2026-11-01T12:00:00.000Z", entries: [], incomplete: true,
      coverage: { segments: [], ambiguousSegments: [segment], duplicateSegments: 1 },
    });
    // Whole bodies, values included: loading and inspecting the module changes none of them.
    const stable = (status: typeof before.status) => ({ ...status, disk: { ...status.disk, sampledAt: null } });
    expect(stable(after.status)).toEqual(stable(before.status));
    expect(after.totals).toEqual(before.totals);
    expect(after.rows).toEqual(before.rows);
    expect(existsSync(join(home, "usage-store.json"))).toBe(false);
    expect(existsSync(join(archiveDirectory(), ".opencodex-usage-store"))).toBe(false);
    // Routes may create their own derived state elsewhere in the home; the legacy archive and ledger are the contract here.
    const legacyAfter = new Map([...snapshot(home)].filter(([name]) => name === "usage.jsonl" || name.startsWith("usage-archive")));
    expect(legacyAfter.size).toBe(expectedHome.size);
    for (const [name, content] of expectedHome) {
      expect(name in Object.fromEntries(legacyAfter)).toBe(true);
      if (content !== "dir") expect(legacyAfter.get(name)).toBe(content);
      else expect(legacyAfter.get(name)?.startsWith("dir")).toBe(true);
    }
  });
});
