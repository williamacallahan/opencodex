import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_OWNER_FILE,
  CONFIG_OWNERSHIP_LOCK,
  CONFIG_UNINSTALL_MANIFEST,
  historyOnlyListing,
  recordOwnedConfigPath,
  removeOwnedConfigState,
} from "../../src/lib/config-ownership";
import { ELEVATED_UNINSTALL_REFUSAL, elevatedRemovalRefusal, setUninstallElevationProbeForTests } from "../../src/lib/config-ownership-removal";
import { writePristineCatalogBackup } from "../../src/codex/catalog/parsing";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function manifestPaths(dir: string): string[] {
  return (JSON.parse(readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8")) as { paths: string[] }).paths;
}

describe("owned config uninstall", () => {
  // These removal fixtures exercise the owning user's unelevated path. Elevated Windows
  // junction refusal is covered separately in config-ownership-removal.test.ts.
  beforeEach(() => { if (process.platform === "win32") setUninstallElevationProbeForTests(() => false); });
  afterEach(() => { if (process.platform === "win32") setUninstallElevationProbeForTests(null); });

  (process.platform === "win32" ? test.skip : test)("refuses elevated removal when the root permits shared writes (POSIX modes required)", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-mode-"));
    const dir = join(parent, "config");
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      writeFileSync(join(dir, "config.json"), "owned");
      chmodSync(dir, 0o777);
      const manifestBefore = readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8");
      const elevation = spyOn(process, "geteuid").mockReturnValue(0);
      try {
        expect(removeOwnedConfigState(dir).status).toBe("refused");
        expect(existsSync(join(dir, "config.json"))).toBe(true);
        // Refused before the tombstone: the manifest is byte-for-byte what it was.
        expect(readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8")).toBe(manifestBefore);
      } finally { elevation.mockRestore(); }
    } finally { chmodSync(dir, 0o700); removeTreeWithRetry(parent); }
  });
  function checkNestedParent(kind: "dir" | "junction"): void {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-nested-"));
    const dir = join(parent, "config");
    const other = join(parent, "other");
    const nested = join(dir, "nested");
    const recorded = join(nested, "owned.txt");
    mkdirSync(dir);
    mkdirSync(other);
    try {
      expect(recordOwnedConfigPath(dir, recorded)).toBe(true);
      writeFileSync(join(other, "owned.txt"), "keep");
      symlinkSync(other, nested, kind);
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toContain(recorded);
      expect(readFileSync(join(other, "owned.txt"), "utf8")).toBe("keep");
      expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(true);
    } finally {
      removeTreeWithRetry(parent);
    }
  }

  (process.platform === "win32" ? test.skip : test)("reports an unresolved nested owned path (directory links require POSIX)", () => {
    checkNestedParent("dir");
  });

  (process.platform === "win32" ? test : test.skip)("reports an unresolved nested owned path (junctions require Windows)", () => {
    checkNestedParent("junction");
  });

  (process.platform === "win32" ? test.skip : test)("removes owned state through an aliased ancestor of the root (directory links require POSIX)", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-root-alias-"));
    const real = join(parent, "real");
    const dir = join(real, "config");
    const alias = join(parent, "alias");
    mkdirSync(real);
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      expect(recordOwnedConfigPath(dir, join(dir, "nested", "owned.txt"))).toBe(true);
      writeFileSync(join(dir, "config.json"), "owned");
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "nested", "owned.txt"), "owned");
      symlinkSync(real, alias, "dir");
      const result = removeOwnedConfigState(join(alias, "config"));
      // The unrecorded nested directory stays; both recorded files go.
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toEqual([join(alias, "config", "nested")]);
      expect(existsSync(join(dir, "config.json"))).toBe(false);
      expect(existsSync(join(dir, "nested", "owned.txt"))).toBe(false);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("removes a recorded nested file", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-nested-file-"));
    const dir = join(parent, "config");
    const path = join(dir, "nested", "owned.txt");
    try {
      expect(recordOwnedConfigPath(dir, path)).toBe(true);
      mkdirSync(join(dir, "nested"));
      writeFileSync(path, "owned");
      expect(removeOwnedConfigState(dir).status).toBe("partial");
      expect(existsSync(path)).toBe(false);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("first owned write creates a missing config root and its metadata", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-first-owned-path-"));
    const dir = join(parent, "config");

    try {
      expect(recordOwnedConfigPath(dir, join(dir, "usage.jsonl"))).toBe(true);
      expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(true);
      expect(existsSync(join(dir, CONFIG_UNINSTALL_MANIFEST))).toBe(true);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("refuses a legacy config directory without ownership metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-uninstall-legacy-"));
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, '{"keep":true}\n');

    try {
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("refused");
      expect(result.reason).toContain("ownership");
      expect(readFileSync(configPath, "utf8")).toBe('{"keep":true}\n');
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("removes manifest-owned state and the empty config directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-uninstall-owned-"));
    const configPath = join(dir, "config.json");

    try {
      expect(recordOwnedConfigPath(dir, configPath)).toBe(true);
      writeFileSync(configPath, '{"owned":true}\n');

      expect(removeOwnedConfigState(dir)).toEqual({
        status: "removed",
        residualPaths: [],
      });
      expect(existsSync(dir)).toBe(false);
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("preserves unowned files and reports a partial uninstall", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-uninstall-shared-"));
    const ownedPath = join(dir, "config.json");
    const foreignPath = join(dir, "personal.txt");

    try {
      expect(recordOwnedConfigPath(dir, ownedPath)).toBe(true);
      writeFileSync(ownedPath, '{"owned":true}\n');
      writeFileSync(foreignPath, "keep me\n");

      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toEqual([foreignPath]);
      expect(existsSync(ownedPath)).toBe(false);
      expect(readFileSync(foreignPath, "utf8")).toBe("keep me\n");
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("recursively removes a manifest-owned state directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-uninstall-tree-"));
    const artifacts = join(dir, "artifacts");

    try {
      expect(recordOwnedConfigPath(dir, artifacts)).toBe(true);
      mkdirSync(join(artifacts, "nested"), { recursive: true });
      writeFileSync(join(artifacts, "nested", "image.bin"), "owned");

      expect(removeOwnedConfigState(dir)).toEqual({
        status: "removed",
        residualPaths: [],
      });
      expect(existsSync(dir)).toBe(false);
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("unlinks an owned directory link without traversing its external target", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-link-"));
    const dir = join(parent, "config");
    const external = join(parent, "external");
    const linkedArtifacts = join(dir, "artifacts");
    mkdirSync(dir);
    mkdirSync(external);
    writeFileSync(join(external, "keep.bin"), "external");

    try {
      expect(recordOwnedConfigPath(dir, linkedArtifacts)).toBe(true);
      symlinkSync(external, linkedArtifacts, process.platform === "win32" ? "junction" : "dir");

      expect(removeOwnedConfigState(dir).status).toBe("removed");
      expect(readFileSync(join(external, "keep.bin"), "utf8")).toBe("external");
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("rejects a manifest path that escapes the config directory", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-traversal-"));
    const dir = join(parent, "config");
    const ownedPath = join(dir, "config.json");
    const external = join(parent, "keep.txt");
    mkdirSync(dir);
    writeFileSync(external, "external");

    try {
      expect(recordOwnedConfigPath(dir, ownedPath)).toBe(true);
      writeFileSync(ownedPath, "{}\n");
      const manifestPath = join(dir, CONFIG_UNINSTALL_MANIFEST);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { paths: string[] };
      manifest.paths = ["../keep.txt"];
      writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);

      expect(removeOwnedConfigState(dir).status).toBe("refused");
      expect(readFileSync(external, "utf8")).toBe("external");
      expect(readFileSync(ownedPath, "utf8")).toBe("{}\n");
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("rejects linked ownership metadata without deleting owned state", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-linked-metadata-"));
    const dir = join(parent, "config");
    const external = join(parent, "external");
    const ownedPath = join(dir, "config.json");
    mkdirSync(dir);
    mkdirSync(external);

    try {
      expect(recordOwnedConfigPath(dir, ownedPath)).toBe(true);
      writeFileSync(ownedPath, "{}\n");
      rmSync(join(dir, CONFIG_UNINSTALL_MANIFEST));
      symlinkSync(
        external,
        join(dir, CONFIG_UNINSTALL_MANIFEST),
        process.platform === "win32" ? "junction" : "dir",
      );

      expect(removeOwnedConfigState(dir).status).toBe("refused");
      expect(readFileSync(ownedPath, "utf8")).toBe("{}\n");
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("a fresh config save creates ownership metadata and records config.json", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-first-write-"));
    const dir = join(parent, "config");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;

    try {
      saveConfig(getDefaultConfig());
      expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(true);
      const manifest = JSON.parse(
        readFileSync(join(dir, CONFIG_UNINSTALL_MANIFEST), "utf8"),
      ) as { paths: string[] };
      expect(manifest.paths).toContain("config.json");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  test("an existing nonempty config directory is not retroactively claimed", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-legacy-write-"));
    const dir = join(parent, "config");
    const foreignPath = join(dir, "personal.txt");
    mkdirSync(dir);
    writeFileSync(foreignPath, "keep me\n");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;

    try {
      saveConfig(getDefaultConfig());
      expect(existsSync(join(dir, CONFIG_OWNER_FILE))).toBe(false);
      expect(removeOwnedConfigState(dir).status).toBe("refused");
      expect(readFileSync(foreignPath, "utf8")).toBe("keep me\n");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  test("uninstall removes recorded admin tokens and per-home catalog backups", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-self-written-"));
    const dir = join(parent, "config");

    try {
      // Establish ownership the way production does: the first owned write into an empty dir.
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      writeFileSync(join(dir, "config.json"), "{}\n");
      writeFileSync(join(dir, "admin-api-token"), "token\n");
      const backupPath = join(dir, "catalog-backup-0123456789abcdef.json");
      expect(recordOwnedConfigPath(dir, backupPath)).toBe(true);
      writeFileSync(backupPath, "{}\n");

      const result = removeOwnedConfigState(dir);
      expect(result).toMatchObject({ status: "removed" });
      expect(existsSync(dir)).toBe(false);
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("an unrecorded matching catalog backup name is never removed", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-lookalike-"));
    const dir = join(parent, "config");

    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      const foreign = join(dir, "catalog-backup-0123456789abcdef.json");
      mkdirSync(foreign);
      const nested = join(foreign, "mine.txt");
      writeFileSync(nested, "mine\n");

      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(readFileSync(nested, "utf8")).toBe("mine\n");
    } finally {
      removeTreeWithRetry(parent);
    }
  });

  test("writePristineCatalogBackup records a backup it writes itself", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-write-"));
    const dir = join(parent, "config");
    const catalogPath = join(parent, "models.json");
    const backupPath = join(dir, "catalog-backup-0123456789abcdef.json");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;

    try {
      mkdirSync(dir, { recursive: true });
      // Ownership is claimed by the first owned write into an empty dir, as in production.
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      writeFileSync(catalogPath, '{"models":[]}\n');

      writePristineCatalogBackup(backupPath, catalogPath, { models: [] });

      expect(readFileSync(backupPath, "utf8")).toBe('{"models":[]}\n');
      expect(manifestPaths(dir)).toContain("catalog-backup-0123456789abcdef.json");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  for (const existing of ['{"models":[{"slug":"user-owned"}]}\n', '{"models":[]}\n']) {
    test(`writePristineCatalogBackup does not adopt an existing regular backup: ${existing.trim()}`, () => {
      const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-existing-"));
      const dir = join(parent, "config");
      const catalogPath = join(parent, "models.json");
      const name = "catalog-backup-0123456789abcdef.json";
      const backupPath = join(dir, name);
      const previous = process.env.OPENCODEX_HOME;
      process.env.OPENCODEX_HOME = dir;
      try {
        expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
        writeFileSync(catalogPath, '{"models":[]}\n');
        writeFileSync(backupPath, existing);
        const before = manifestPaths(dir);
        writePristineCatalogBackup(backupPath, catalogPath, { models: [] });
        expect(manifestPaths(dir)).toEqual(before);
        expect(manifestPaths(dir)).not.toContain(name);
        const result = removeOwnedConfigState(dir);
        expect(result.status).toBe("partial");
        expect(result.residualPaths).toEqual([backupPath]);
        expect(readFileSync(backupPath, "utf8")).toBe(existing);
      } finally {
        if (previous === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previous;
        removeTreeWithRetry(parent);
      }
    });
  }

  test("serialized pristine fallback records only the newly written backup", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-fallback-"));
    const dir = join(parent, "config");
    const backupPath = join(dir, "catalog-backup-0123456789abcdef.json");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      writePristineCatalogBackup(backupPath, join(parent, "missing.json"), { models: [] });
      expect(JSON.parse(readFileSync(backupPath, "utf8"))).toEqual({ models: [] });
      expect(manifestPaths(dir)).toContain("catalog-backup-0123456789abcdef.json");
      expect(removeOwnedConfigState(dir).status).toBe("removed");
      expect(existsSync(backupPath)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  test("a routed-only catalog creates neither a backup nor an ownership entry", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-routed-"));
    const dir = join(parent, "config");
    const name = "catalog-backup-0123456789abcdef.json";
    const backupPath = join(dir, name);
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      const before = manifestPaths(dir);
      writePristineCatalogBackup(backupPath, join(parent, "missing.json"), { models: [{ slug: "provider/model" }] });
      expect(existsSync(backupPath)).toBe(false);
      expect(manifestPaths(dir)).toEqual(before);
      expect(manifestPaths(dir)).not.toContain(name);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  test("failed pristine copying does not register an unwritten backup", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-failure-"));
    const dir = join(parent, "config");
    const catalogPath = join(parent, "models.json");
    const backupPath = join(dir, "missing", "catalog-backup-0123456789abcdef.json");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      writeFileSync(catalogPath, '{"models":[]}\n');
      const before = manifestPaths(dir);
      expect(() => writePristineCatalogBackup(backupPath, catalogPath, { models: [] })).toThrow();
      expect(existsSync(backupPath)).toBe(false);
      expect(manifestPaths(dir)).toEqual(before);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  test("preserving an already recorded pristine backup keeps its original ownership", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-owned-"));
    const dir = join(parent, "config");
    const catalogPath = join(parent, "models.json");
    const backupPath = join(dir, "catalog-backup-0123456789abcdef.json");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      writeFileSync(catalogPath, '{"models":[]}\n');
      writePristineCatalogBackup(backupPath, catalogPath, { models: [] });
      const before = manifestPaths(dir);
      writePristineCatalogBackup(backupPath, catalogPath, { models: [{ slug: "other" }] });
      expect(manifestPaths(dir)).toEqual(before);
      expect(readFileSync(backupPath, "utf8")).toBe('{"models":[]}\n');
      expect(removeOwnedConfigState(dir).status).toBe("removed");
      expect(existsSync(backupPath)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });

  test("an existing matching backup directory stays unclaimed after the writer visits it", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-uninstall-pristine-directory-"));
    const dir = join(parent, "config");
    const backupPath = join(dir, "catalog-backup-0123456789abcdef.json");
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, join(dir, "config.json"))).toBe(true);
      mkdirSync(backupPath);
      const nested = join(backupPath, "mine.txt");
      writeFileSync(nested, "keep me\n");
      const before = manifestPaths(dir);
      writePristineCatalogBackup(backupPath, join(parent, "missing.json"), { models: [] });
      expect(manifestPaths(dir)).toEqual(before);
      expect(removeOwnedConfigState(dir).residualPaths).toEqual([backupPath]);
      expect(readFileSync(nested, "utf8")).toBe("keep me\n");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
      removeTreeWithRetry(parent);
    }
  });
});

describe("uninstall and usage history", () => {
  beforeEach(() => { if (process.platform === "win32") setUninstallElevationProbeForTests(() => false); });
  afterEach(() => { if (process.platform === "win32") setUninstallElevationProbeForTests(null); });

  function historyHome(): { parent: string; dir: string; history: string[]; other: string } {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-history-"));
    const dir = join(parent, "config");
    const history = [join(dir, "usage.jsonl"), join(dir, "usage-archive"), join(dir, "usage-archive", "segment.jsonl")];
    const other = join(dir, "other-state.json");
    // Ownership is claimed by the first record, which needs a home that holds nothing yet.
    for (const path of [...history, other]) expect(recordOwnedConfigPath(dir, path)).toBe(true);
    mkdirSync(join(dir, "usage-archive"), { recursive: true });
    writeFileSync(history[0]!, "{\"row\":1}\n");
    writeFileSync(history[2]!, "{\"row\":0}\n");
    writeFileSync(other, "owned");
    return { parent, dir, history, other };
  }
  const identityOf = (path: string) => { const entry = statSync(path); return `${entry.dev}:${entry.ino}`; };

  (process.platform === "win32" ? test.skip : test)("old manifest naming archive parent and child preserves history and still removes unrelated owned state", () => {
    const { parent, dir, history, other } = historyHome();
    try {
      const marker = join(dir, "usage-store.json");
      writeFileSync(marker, "{\"state\":\"bound\"}");
      const before = [...history, marker].map(path => ({ path, id: identityOf(path), bytes: statSync(path).isFile() ? readFileSync(path, "utf8") : null }));
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toEqual(expect.arrayContaining([history[0]!, history[1]!, marker]));
      expect(existsSync(other)).toBe(false);
      for (const entry of before) {
        expect(identityOf(entry.path)).toBe(entry.id);
        if (entry.bytes !== null) expect(readFileSync(entry.path, "utf8")).toBe(entry.bytes);
      }
    } finally { removeTreeWithRetry(parent); }
  });

  (process.platform === "win32" ? test.skip : test)("uninstall preserves a marked store with expiry in progress", () => {
    const { parent, dir, history, other } = historyHome();
    try {
      const store = join(history[1]!, ".opencodex-usage-store");
      const id = "11111111-2222-4333-8444-555555555555";
      // A retired segment whose deletion is recorded in the catalog, with both objects and a hot journal still on disk.
      const children = ["catalog.sqlite", "catalog.sqlite-journal", `segment-${id}.jsonl`, `totals-${id}.json`].map(name => join(store, name));
      mkdirSync(store);
      for (const path of [store, ...children]) expect(recordOwnedConfigPath(dir, path)).toBe(true);
      for (const path of children) writeFileSync(path, `bytes of ${path.slice(store.length)}`);
      const marker = join(dir, "usage-store.json");
      writeFileSync(marker, "{\"state\":\"bound\"}");
      const kept = [...history, marker, ...children].map(path => ({ path, id: identityOf(path), bytes: statSync(path).isFile() ? readFileSync(path, "utf8") : null }));
      for (let run = 0; run < 2; run++) {
        const result = removeOwnedConfigState(dir);
        expect(result.status).toBe("partial");
        expect(result.residualPaths).toEqual(expect.arrayContaining([history[0]!, history[1]!, marker]));
        expect(existsSync(other)).toBe(false);
        for (const entry of kept) {
          expect(identityOf(entry.path)).toBe(entry.id);
          if (entry.bytes !== null) expect(readFileSync(entry.path, "utf8")).toBe(entry.bytes);
        }
      }
    } finally { removeTreeWithRetry(parent); }
  });

  (process.platform === "win32" ? test.skip : test)("corrupt binding and repeat uninstall preserve all history and report residuals", () => {
    const { parent, dir, history } = historyHome();
    try {
      const marker = join(dir, "usage-store.json");
      writeFileSync(marker, "\u0000garbage");
      writeFileSync(join(dir, "usage-store.json.abc.tmp"), "temp");
      writeFileSync(join(dir, "usage.jsonl.replay"), "pending");
      for (let run = 0; run < 2; run++) {
        const result = removeOwnedConfigState(dir);
        expect(result.status).toBe("partial");
        expect(result.residualPaths).toEqual(expect.arrayContaining([history[0]!, history[1]!, marker, join(dir, "usage.jsonl.replay")]));
        expect(readFileSync(history[0]!, "utf8")).toBe("{\"row\":1}\n");
        expect(readFileSync(history[2]!, "utf8")).toBe("{\"row\":0}\n");
        expect(readFileSync(marker, "utf8")).toBe("\u0000garbage");
        expect(readFileSync(join(dir, "usage-store.json.abc.tmp"), "utf8")).toBe("temp");
      }
    } finally { removeTreeWithRetry(parent); }
  });

  test("Uninstall preserves history before the first bind", () => {
    // An older manifest naming the ledger and archive, and a home that never had a binding marker.
    const { parent, dir, history, other } = historyHome();
    try {
      expect(existsSync(join(dir, "usage-store.json"))).toBe(false);
      const first = removeOwnedConfigState(dir);
      expect(first.status).toBe("partial");
      expect(first.residualPaths).toEqual(expect.arrayContaining([history[0]!, history[1]!]));
      expect(readFileSync(history[0]!, "utf8")).toBe("{\"row\":1}\n");
      expect(readFileSync(history[2]!, "utf8")).toBe("{\"row\":0}\n");
      expect(existsSync(other)).toBe(false);
      expect(removeOwnedConfigState(dir)).toEqual(first);
      expect(readFileSync(history[0]!, "utf8")).toBe("{\"row\":1}\n");
    } finally { removeTreeWithRetry(parent); }
  });

  (process.platform === "win32" ? test.skip : test)("a preserved path that is a link is neither followed nor removed (directory links require POSIX)", () => {
    const { parent, dir, history } = historyHome();
    try {
      const target = join(parent, "elsewhere");
      mkdirSync(target);
      writeFileSync(join(target, "segment.jsonl"), "outside");
      rmSync(join(dir, "usage-archive"), { recursive: true });
      symlinkSync(target, join(dir, "usage-archive"), "dir");
      writeFileSync(join(dir, "usage-store.json"), "{}");
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toContain(history[1]!);
      expect(readFileSync(join(target, "segment.jsonl"), "utf8")).toBe("outside");
      expect(readFileSync(join(dir, "usage-archive", "segment.jsonl"), "utf8")).toBe("outside");
    } finally { removeTreeWithRetry(parent); }
  });

  const noPlatformWindows = process.platform === "win32" ? test.skip : test;

  noPlatformWindows("replay and ledger-temp files recorded in the manifest survive on a marked home", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-history-"));
    const dir = join(parent, "config");
    try {
      const names = ["usage-replay-0001", "usage.jsonl.trim-pending"].map(name => join(dir, name));
      for (const path of names) expect(recordOwnedConfigPath(dir, path)).toBe(true);
      for (const path of names) writeFileSync(path, `bytes of ${path.length}`);
      writeFileSync(join(dir, "usage-store.json"), "{}");
      const before = names.map(path => ({ path, id: identityOf(path), text: readFileSync(path, "utf8") }));
      expect(removeOwnedConfigState(dir).status).toBe("partial");
      for (const entry of before) {
        expect(identityOf(entry.path)).toBe(entry.id);
        expect(readFileSync(entry.path, "utf8")).toBe(entry.text);
      }
    } finally { removeTreeWithRetry(parent); }
  });

  noPlatformWindows("a repeat uninstall leaves the config mutation lock database in place and keeps history", () => {
    const { parent, dir, history } = historyHome();
    try {
      writeFileSync(join(dir, "usage-store.json"), "{}");
      expect(removeOwnedConfigState(dir).status).toBe("partial");
      const kept = [history[0]!, join(dir, "usage-store.json")];
      const ids = kept.map(path => identityOf(path));
      const locks = ["config-mutation.sqlite", "config-mutation.sqlite-journal"].map(name => join(dir, name));
      for (const path of locks) writeFileSync(path, "");
      const lockIds = locks.map(path => identityOf(path));
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toEqual(expect.arrayContaining(kept));
      expect(locks.map(path => identityOf(path))).toEqual(lockIds);
      expect(kept.map(path => identityOf(path))).toEqual(ids);
      expect(readFileSync(history[0]!, "utf8")).toBe("{\"row\":1}\n");
    } finally { removeTreeWithRetry(parent); }
  });

  noPlatformWindows("a leftover uninstall lock file is tolerated beside history and is not removed", () => {
    const { parent, dir, history } = historyHome();
    try {
      writeFileSync(join(dir, "usage-store.json"), "{}");
      expect(removeOwnedConfigState(dir).status).toBe("partial");
      const lock = join(dir, CONFIG_OWNERSHIP_LOCK);
      writeFileSync(lock, "");
      const lockId = identityOf(lock);
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(result.residualPaths).toContain(history[0]!);
      expect(identityOf(lock)).toBe(lockId);
      expect(readFileSync(history[0]!, "utf8")).toBe("{\"row\":1}\n");
    } finally { removeTreeWithRetry(parent); }
  });

  test("the history-only listing rule needs at least one history entry and tolerates only this program's lock residue beside it", () => {
    expect(historyOnlyListing(["USAGE-STORE.JSON", "usage.jsonl", "config-mutation.sqlite"])).toEqual(["USAGE-STORE.JSON", "usage.jsonl"]);
    expect(historyOnlyListing(["usage.jsonl"])).toEqual(["usage.jsonl"]);
    expect(historyOnlyListing(["USAGE-STORE.JSON", CONFIG_OWNERSHIP_LOCK])).toEqual(["USAGE-STORE.JSON"]);
    expect(historyOnlyListing([CONFIG_OWNERSHIP_LOCK])).toBeNull();
    expect(historyOnlyListing(["usage-store.json", "usage.jsonl", "foreign.txt"])).toBeNull();
  });

  noPlatformWindows("an elevated check refuses a link that passes through a protected history entry, without reading it", () => {
    const parent = mkdtempSync(join(realpathSync(tmpdir()), "ocx-config-history-elevated-"));
    const dir = join(parent, "config");
    setUninstallElevationProbeForTests(() => true);
    try {
      mkdirSync(join(dir, "usage-archive"), { recursive: true });
      writeFileSync(join(dir, "usage-archive", "segment.jsonl"), "kept");
      writeFileSync(join(dir, "other-state.json"), "owned");
      symlinkSync("usage-archive/../other-state.json", join(dir, "alias"));
      const archiveId = identityOf(join(dir, "usage-archive"));
      // Bound or not, history is never read, so a link through it is refused.
      expect(elevatedRemovalRefusal(dir)).toBe(ELEVATED_UNINSTALL_REFUSAL);
      writeFileSync(join(dir, "usage-store.json"), "{}");
      expect(elevatedRemovalRefusal(dir)).toBe(ELEVATED_UNINSTALL_REFUSAL);
      expect(identityOf(join(dir, "usage-archive"))).toBe(archiveId);
      expect(readFileSync(join(dir, "usage-archive", "segment.jsonl"), "utf8")).toBe("kept");
    } finally { setUninstallElevationProbeForTests(null); removeTreeWithRetry(parent); }
  });

  noPlatformWindows("a metadata-free home with a foreign file besides history is refused and nothing is removed", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-history-"));
    const dir = join(parent, "config");
    mkdirSync(dir);
    try {
      for (const name of ["usage.jsonl", "usage-store.json", "config-mutation.sqlite", "foreign.txt"]) writeFileSync(join(dir, name), "x");
      const result = removeOwnedConfigState(dir);
      expect(result).toEqual({ status: "refused", reason: "config ownership metadata is missing or invalid", residualPaths: [dir] });
      for (const name of ["usage.jsonl", "usage-store.json", "config-mutation.sqlite", "foreign.txt"]) expect(existsSync(join(dir, name))).toBe(true);
    } finally { removeTreeWithRetry(parent); }
  });

  noPlatformWindows("a metadata-free home holding only a ledger reports it as preserved history", () => {
    const parent = mkdtempSync(join(tmpdir(), "ocx-config-history-"));
    const dir = join(parent, "config");
    mkdirSync(dir);
    try {
      writeFileSync(join(dir, "usage.jsonl"), "x");
      expect(removeOwnedConfigState(dir)).toMatchObject({ status: "partial", residualPaths: [join(dir, "usage.jsonl")] });
      expect(readFileSync(join(dir, "usage.jsonl"), "utf8")).toBe("x");
    } finally { removeTreeWithRetry(parent); }
  });

  noPlatformWindows("an elevated check does not walk preserved history, so a link leaving the home does not block uninstall", () => {
    const parent = mkdtempSync(join(realpathSync(tmpdir()), "ocx-config-history-elevated-"));
    const dir = join(parent, "config");
    const outside = join(parent, "elsewhere");
    mkdirSync(outside);
    setUninstallElevationProbeForTests(() => true);
    try {
      const other = join(dir, "other-state.json");
      expect(recordOwnedConfigPath(dir, join(dir, "usage-archive"))).toBe(true);
      expect(recordOwnedConfigPath(dir, other)).toBe(true);
      writeFileSync(other, "owned");
      writeFileSync(join(outside, "segment.jsonl"), "outside");
      symlinkSync(outside, join(dir, "usage-archive"), "dir");
      // Preserved history is pruned by name whether or not a marker exists.
      expect(elevatedRemovalRefusal(dir)).toBeNull();
      writeFileSync(join(dir, "usage-store.json"), "{}");
      expect(elevatedRemovalRefusal(dir)).toBeNull();
      const result = removeOwnedConfigState(dir);
      expect(result.status).toBe("partial");
      expect(existsSync(other)).toBe(false);
      expect(readFileSync(join(outside, "segment.jsonl"), "utf8")).toBe("outside");
    } finally { setUninstallElevationProbeForTests(null); removeTreeWithRetry(parent); }
  });
});
