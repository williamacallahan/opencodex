import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { inspectArchiveBinding } from "../../src/usage/archive-catalog";
import { closeArchiveCatalogViews, readArchiveCatalogView, ArchiveCatalogViewError } from "../../src/usage/archive-catalog-read";
import { publishSegment } from "../helpers/published-segment";
import { TrimHome, trimDescribe } from "../helpers/trim-home";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(() => { closeArchiveCatalogViews(); fixture.teardown(); });

trimDescribe("the serving thread's catalog reader asks SQLite, not a raw descriptor, whether the catalog is a rollback-journal database", () => {
  test("a reader refreshes after a cut and answers the listing", () => {
    const owner = fixture.ownerCatalog(fixture.bound());
    expect(readArchiveCatalogView(fixture.home)?.segments).toHaveLength(0);
    const segment = publishSegment(fixture, owner, {});
    expect(readArchiveCatalogView(fixture.home)?.segments.map(entry => entry.segmentId)).toEqual([segment.segmentId]);
  });

  test("a catalog converted to write-ahead logging is refused as invalid, and the reader creates no -wal or -shm", () => {
    fixture.bound();
    fixture.closeCatalogs();
    const db = new Database(fixture.catalogPath);
    db.exec("PRAGMA journal_mode = WAL");
    db.close();
    const before = readdirSync(fixture.storeDir).sort();
    expect(inspectArchiveBinding(fixture.home, "reader")).toMatchObject({ state: "refused", reason: "binding-invalid" });
    expect(() => readArchiveCatalogView(fixture.home)).toThrow(ArchiveCatalogViewError);
    expect(readdirSync(fixture.storeDir).sort().filter(name => /-(wal|shm)$/.test(name))).toEqual(before.filter(name => /-(wal|shm)$/.test(name)));
  });
});
