import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { COARSE_FILE_REVISION_SETTLE_MS, FILE_REVISION_SETTLE_MS, FileRevisionMemo, statTimeMs, type FileRevision } from "../../src/lib/file-identity";
import {
  getCodexAccountCredential,
  readCodexAccountRecord,
  saveCodexAccountCredential,
} from "../../src/codex/account-store";
import { readCatalog } from "../../src/codex/catalog/parsing";
import { readCurrentCodexCatalog, readCurrentCodexModelsCache } from "../../src/codex/catalog/bundled";
import { getMainAccountCredentialStatus } from "../../src/codex/main-account";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const previousHome = process.env.OPENCODEX_HOME;
let home = "";
let accountsPath = "";

const credential = (accessToken: string) => ({
  accessToken,
  refreshToken: "refresh-token-a",
  expiresAt: Date.now() + 3_600_000,
  chatgptAccountId: "acct-memo",
});

/** Long enough that a read is served from the remembered revision, so a stale answer would show. */
const settle = () => Bun.sleep(FILE_REVISION_SETTLE_MS + 30);

beforeEach(() => {
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  home = mkdtempSync(join(tmpdir(), "ocx-codex-accounts-memo-"));
  accountsPath = join(home, "codex-accounts.json");
  process.env.OPENCODEX_HOME = home;
});

afterEach(async () => {
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("Codex account store reads follow the file's revision", () => {
  test("a rewrite by another process is read on the next load", async () => {
    saveCodexAccountCredential("pool-a", credential("access-one"));
    await settle();
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-one");

    const rewritten = readFileSync(accountsPath, "utf-8").replace("access-one", "access-two-longer");
    writeFileSync(accountsPath, rewritten, { mode: 0o600 });
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-two-longer");
  });

  test("a same-size rewrite right after a load is not served stale", async () => {
    saveCodexAccountCredential("pool-a", credential("access-1"));
    await settle();
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-1");

    writeFileSync(accountsPath, readFileSync(accountsPath, "utf-8").replace("access-1", "access-2"), { mode: 0o600 });
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-2");
    writeFileSync(accountsPath, readFileSync(accountsPath, "utf-8").replace("access-2", "access-3"), { mode: 0o600 });
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-3");
  });

  test("a save in this process is read back at once", async () => {
    saveCodexAccountCredential("pool-a", credential("access-one"));
    await settle();
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-one");

    saveCodexAccountCredential("pool-a", credential("access-two"));
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-two");
    expect(readCodexAccountRecord("pool-a")?.generation).toBe(2);
  });

  test("a file that turns unreadable is not answered from the earlier load", async () => {
    saveCodexAccountCredential("pool-a", credential("access-one"));
    await settle();
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-one");

    writeFileSync(accountsPath, "{ not json", { mode: 0o600 });
    expect(getCodexAccountCredential("pool-a")).toBeNull();
  });

  test("editing a record a reader was handed does not change what the next reader gets", async () => {
    saveCodexAccountCredential("pool-a", credential("access-one"));
    await settle();
    const handed = readCodexAccountRecord("pool-a")!;
    try {
      (handed as { generation: number }).generation = 99;
      (handed.credential as { accessToken: string }).accessToken = "edited";
    } catch {
      // A shared record refuses the edit; either way the next reader must see the stored values.
    }
    await settle();
    expect(readCodexAccountRecord("pool-a")?.generation).toBe(1);
    expect(getCodexAccountCredential("pool-a")?.accessToken).toBe("access-one");
  });
});

describe("shared catalog reads follow the file's revision", () => {
  const catalogBody = (slug: string) => JSON.stringify({ models: [{ slug, context_window: 1000 }] });

  test("a shared read sees a rewrite, refuses edits, and leaves an unshared read free to edit its own copy", async () => {
    const path = join(home, "catalog.json");
    writeFileSync(path, catalogBody("model-a"));
    await settle();
    const shared = readCatalog(path, { shared: true })!;
    expect(shared.models?.[0]?.slug).toBe("model-a");
    expect(() => { (shared.models![0] as { slug: string }).slug = "edited"; }).toThrow(TypeError);

    const own = readCatalog(path)!;
    (own.models![0] as { slug: string }).slug = "mine";
    own.models!.push({ slug: "added" });
    await settle();
    expect(readCatalog(path, { shared: true })?.models?.map(entry => entry.slug)).toEqual(["model-a"]);

    writeFileSync(path, catalogBody("model-b-longer"));
    expect(readCatalog(path, { shared: true })?.models?.[0]?.slug).toBe("model-b-longer");
  });

  test("a catalog that turns unreadable or disappears is not answered from the earlier parse", async () => {
    const path = join(home, "catalog.json");
    writeFileSync(path, catalogBody("model-a"));
    await settle();
    expect(readCatalog(path, { shared: true })?.models?.[0]?.slug).toBe("model-a");

    writeFileSync(path, "{ not json");
    expect(readCatalog(path, { shared: true })).toBeNull();
    unlinkSync(path);
    expect(readCatalog(path, { shared: true })).toBeNull();
  });
});

describe("the native main login is read from the file's revision", () => {
  const previousCodexHome = process.env.CODEX_HOME;
  const authBody = (refreshToken: string | null) => JSON.stringify({
    tokens: { access_token: "not-a-jwt", ...(refreshToken ? { refresh_token: refreshToken } : {}), account_id: "acct-main" },
  });

  afterEach(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  });

  test("a rewritten or removed auth.json changes the reported credential status at once", async () => {
    process.env.CODEX_HOME = home;
    const authPath = join(home, "auth.json");
    writeFileSync(authPath, authBody("refresh-one"), { mode: 0o600 });
    await settle();
    expect(getMainAccountCredentialStatus().hasRefreshGrant).toBe(true);
    await settle();
    expect(getMainAccountCredentialStatus().hasRefreshGrant).toBe(true);

    writeFileSync(authPath, authBody(null), { mode: 0o600 });
    expect(getMainAccountCredentialStatus().hasRefreshGrant).toBe(false);

    writeFileSync(authPath, authBody("refresh-two"), { mode: 0o600 });
    await settle();
    expect(getMainAccountCredentialStatus().hasRefreshGrant).toBe(true);
    unlinkSync(authPath);
    expect(getMainAccountCredentialStatus().hasRefreshGrant).toBe(false);
  });
});

describe("the revision memo keeps only a settled revision", () => {
  test("a value read while the file was still fresh is not served after the settle window", async () => {
    const path = join(home, "fresh.json");
    const memo = new FileRevisionMemo<string>({ privateFile: false });
    writeFileSync(path, "one");
    const readFrom = memo.revisionOf(path);
    memo.remember(path, "one", readFrom);
    await settle();
    expect(memo.recall(path)).toBeUndefined();

    const settledFrom = memo.revisionOf(path);
    memo.remember(path, "one", settledFrom);
    expect(memo.recall(path)).toBe("one");
  });

  test.skipIf(process.platform === "win32")("a private file with special mode bits is not served from memory", async () => {
    const path = join(home, "private.json");
    const memo = new FileRevisionMemo<string>({ privateFile: true });
    writeFileSync(path, "one", { mode: 0o600 });
    await settle();
    memo.remember(path, "one", memo.revisionOf(path));
    expect(memo.recall(path)).toBe("one");

    chmodSync(path, 0o2600);
    memo.remember(path, "one", memo.revisionOf(path));
    expect(memo.recall(path)).toBeUndefined();
  });
});

describe("a revision is kept only if it had settled when the read started", () => {
  test("a read that starts inside the settle window and ends outside it keeps nothing", async () => {
    const path = join(home, "slow-read.json");
    const memo = new FileRevisionMemo<string>({ privateFile: false });
    writeFileSync(path, "A");
    const readFrom = memo.revisionOf(path);
    // The bytes were read here; a same-length rewrite inside the timestamp granularity may follow,
    // and the reader is delayed past the window before it reports.
    await settle();
    memo.remember(path, "A", readFrom);
    expect(memo.recall(path)).toBeUndefined();
    writeFileSync(path, "B");
    expect(memo.recall(path)).toBeUndefined();
  });

  test("whole-second timestamps need the coarse window to have passed at the read start", () => {
    const path = join(home, "coarse-read.json");
    writeFileSync(path, "A");
    const lastChangeMs = (() => {
      const { mtimeNs, ctimeNs } = statSync(path, { bigint: true });
      return statTimeMs(mtimeNs > ctimeNs ? mtimeNs : ctimeNs);
    })();
    const wholeSecond = (clock: () => number) => new class extends FileRevisionMemo<string> {
      override revisionOf(target: string) {
        const revision = super.revisionOf(target);
        return revision && { ...revision, mtimeNs: revision.mtimeNs - (revision.mtimeNs % 1_000_000_000n), ctimeNs: revision.ctimeNs - (revision.ctimeNs % 1_000_000_000n) };
      }
    }({ privateFile: false, now: clock });
    // Read started one second after a whole-second write: inside the 2 s window, so not kept,
    // and a later clock at report time changes nothing.
    let now = lastChangeMs + 1_000;
    const early = wholeSecond(() => now);
    const startedEarly = early.revisionOf(path);
    now = lastChangeMs + 10 * COARSE_FILE_REVISION_SETTLE_MS;
    early.remember(path, "A", startedEarly);
    expect(early.recall(path)).toBeUndefined();
    // Read started after the window: kept.
    const late = wholeSecond(() => now);
    late.remember(path, "A", late.revisionOf(path));
    expect(late.recall(path)).toBe("A");
  });
});

describe("a revision with whole-second timestamps settles slower", () => {
  // Real filesystems with fine ctime cannot be made to report a whole-second ctime, and a real ctime
  // is always the moment of the last utimes call, so the stat is given a whole-second ctime: the
  // mtime's second when the file was last changed then, or the current second when it was just touched.
  class WholeSecondMemo extends FileRevisionMemo<string> {
    constructor(private readonly ctimeFollowsMtime: boolean) {
      super({ privateFile: false });
    }

    override revisionOf(path: string): (FileRevision & { mode: bigint; takenAtMs: number }) | null {
      const revision = super.revisionOf(path);
      if (!revision) return null;
      const source = this.ctimeFollowsMtime ? revision.mtimeNs : revision.ctimeNs;
      return { ...revision, ctimeNs: source - (source % 1_000_000_000n) };
    }
  }

  function keptAfter(ageMs: number, ctimeFollowsMtime = true): string | undefined {
    const path = join(home, "coarse.json");
    writeFileSync(path, "{}");
    // Whole seconds, at least `ageMs` old.
    const mtimeSeconds = Math.floor((Date.now() - ageMs) / 1000);
    utimesSync(path, mtimeSeconds, mtimeSeconds);
    const memo = new WholeSecondMemo(ctimeFollowsMtime);
    memo.remember(path, "parsed", memo.revisionOf(path));
    return memo.recall(path);
  }

  test("a value is not kept while a same-size rewrite could still share its revision", () => {
    // Between 1 and 2 seconds old: long past the fine-grained window, inside the coarse one.
    expect(keptAfter(1_000)).toBeUndefined();
  });

  test("a value is kept once the file is older than the coarse bound", () => {
    expect(keptAfter(3_000)).toBe("parsed");
  });

  test("an old mtime with a status change this second is not kept", () => {
    expect(keptAfter(10_000, false)).toBeUndefined();
  });

  test("a fine-grained revision is kept after the short window", async () => {
    const path = join(home, "fine.json");
    writeFileSync(path, "{}");
    const mtimeMs = Date.now() - 1_000;
    utimesSync(path, mtimeMs / 1000 + 0.123, mtimeMs / 1000 + 0.123);
    // The utimes call just moved the real ctime, which the short window also counts from.
    await settle();
    const memo = new FileRevisionMemo<string>({ privateFile: false });
    memo.remember(path, "parsed", memo.revisionOf(path));
    expect(memo.recall(path)).toBe("parsed");
  });
});

describe("a revision whose mtime is old but whose ctime is recent", () => {
  test("is not kept by the fine-grained rule", () => {
    const path = join(home, "restored.json");
    writeFileSync(path, "{}");
    // Setting the mtime back moves the real ctime to now, as restoring a file's timestamps does.
    const mtimeSeconds = (Date.now() - 60_000) / 1000 + 0.123;
    utimesSync(path, mtimeSeconds, mtimeSeconds);
    const memo = new FileRevisionMemo<string>({ privateFile: false });
    memo.remember(path, "parsed", memo.revisionOf(path));
    expect(memo.recall(path)).toBeUndefined();
  });
});

describe("native catalog readers for a request share one parse per file revision", () => {
  const previousCodexHome = process.env.CODEX_HOME;
  const catalogBody = (slug: string) => JSON.stringify({ models: [{ slug, context_window: 1000 }] });

  afterEach(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  });

  for (const [label, fileName, read] of [
    ["models cache", "models_cache.json", readCurrentCodexModelsCache],
    ["catalog", "opencodex-catalog.json", readCurrentCodexCatalog],
  ] as const) {
    test(`the ${label} reader is shared and frozen on request, free to edit otherwise, and follows a rewrite`, async () => {
      process.env.CODEX_HOME = home;
      const path = join(home, fileName);
      writeFileSync(path, catalogBody("model-a"));
      await settle();
      const shared = read({ shared: true })!;
      expect(shared.models?.[0]?.slug).toBe("model-a");
      expect(() => { (shared.models![0] as { slug: string }).slug = "edited"; }).toThrow(TypeError);
      expect(read({ shared: true })).toBe(shared);

      const own = read()!;
      (own.models![0] as { slug: string }).slug = "mine";
      own.models!.push({ slug: "added" });
      expect(own).not.toBe(shared);
      expect(read({ shared: true })?.models?.map(entry => entry.slug)).toEqual(["model-a"]);
      expect(read()?.models?.map(entry => entry.slug)).toEqual(["model-a"]);

      writeFileSync(path, catalogBody("model-b-longer"));
      expect(read({ shared: true })?.models?.[0]?.slug).toBe("model-b-longer");
      writeFileSync(path, "{ not json");
      expect(read({ shared: true })).toBeNull();
      unlinkSync(path);
      expect(read({ shared: true })).toBeNull();
    });
  }
});
