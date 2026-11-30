import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readUsageLedgerRowsAtOffsets,
  UsageLedgerRebuildRequiredError,
  type UsageLedgerExactSpan,
} from "../../src/usage/ledger-scanner";
import { currentUsageLogRevision, usageLogIdentityKey, usageLogPath } from "../../src/usage/log";

let testDir = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-ledger-spans-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

function rowText(requestId: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    requestId, timestamp: 100, provider: "p", model: "m", status: 200, durationMs: 1, usageStatus: "unreported", ...extra,
  });
}

/** Writes the rows and returns each one's exact offset and LF-inclusive span. */
function writeLedger(lines: string[]): { offsets: number[]; spans: UsageLedgerExactSpan[]; size: number } {
  const offsets: number[] = [];
  const spans: UsageLedgerExactSpan[] = [];
  const chunks: Buffer[] = [];
  let position = 0;
  for (const line of lines) {
    const bytes = Buffer.from(`${line}\n`, "utf-8");
    const parsed = JSON.parse(line) as { requestId: string; timestamp: number };
    offsets.push(position);
    spans.push({ length: bytes.byteLength, requestId: parsed.requestId, timestamp: parsed.timestamp });
    chunks.push(bytes);
    position += bytes.byteLength;
  }
  writeFileSync(usageLogPath(), Buffer.concat(chunks));
  return { offsets, spans, size: position };
}

function identityKey(): string {
  return usageLogIdentityKey(currentUsageLogRevision());
}

describe("exact-span ledger hydration", () => {
  test("returns each row in span order, including multi-byte text and a 1 MiB row", async () => {
    const big = "x".repeat(1024 * 1024 - 400);
    const { offsets, spans, size } = writeLedger([
      rowText("a", { note: "héllo 日本語 🚀" }), rowText("b"), rowText("c", { pad: big }), rowText("d"),
    ]);
    const read = await readUsageLedgerRowsAtOffsets({
      offsets,
      spans,
      expectedIdentityKey: identityKey(),
      expectedProcessedThroughBytes: size,
    });
    expect(read.unreadableOffsets).toEqual([]);
    expect(read.entries.map(entry => entry.requestId)).toEqual(["a", "b", "c", "d"]);
  });

  test("a CRLF row keeps its CR inside the span and still decodes", async () => {
    const first = `${rowText("crlf")}\r`;
    const { offsets, spans, size } = writeLedger([first, rowText("after")]);
    expect(spans[0]!.length).toBe(Buffer.byteLength(first) + 1);
    const read = await readUsageLedgerRowsAtOffsets({
      offsets, spans, expectedIdentityKey: identityKey(), expectedProcessedThroughBytes: size,
    });
    expect(read.entries.map(entry => entry.requestId)).toEqual(["crlf", "after"]);
  });

  test("decodes invalid UTF-8 the way ingest does instead of failing the page", async () => {
    const head = Buffer.from(`${rowText("legacy", { note: "ZZZ" })}\n`, "utf-8");
    const bytes = Buffer.from(head);
    bytes[bytes.indexOf("ZZZ")] = 0xff;
    writeFileSync(usageLogPath(), bytes);
    const read = await readUsageLedgerRowsAtOffsets({
      offsets: [0],
      spans: [{ length: bytes.byteLength, requestId: "legacy", timestamp: 100 }],
      expectedIdentityKey: identityKey(),
      expectedProcessedThroughBytes: bytes.byteLength,
    });
    expect(read.entries.map(entry => entry.requestId)).toEqual(["legacy"]);
  });

  test("a verified row that normalization rejects is reported apart from a moved ledger", async () => {
    const { offsets, spans, size } = writeLedger([rowText("ok"), JSON.stringify({ requestId: "bad", timestamp: 100, provider: 7 })]);
    const read = await readUsageLedgerRowsAtOffsets({
      offsets, spans, expectedIdentityKey: identityKey(), expectedProcessedThroughBytes: size,
    });
    expect(read.entries.map(entry => entry.requestId)).toEqual(["ok"]);
    expect(read.unnormalizedOffsets).toEqual([offsets[1]!]);
    expect(read.unreadableOffsets).toEqual([]);
  });

  test("a wrong request id, wrong timestamp, short or over-long span is unreadable", async () => {
    const { offsets, spans, size } = writeLedger([rowText("a"), rowText("b"), rowText("c"), rowText("d"), rowText("e")]);
    const read = await readUsageLedgerRowsAtOffsets({
      offsets,
      spans: [
        { ...spans[0]!, requestId: "other" },
        { ...spans[1]!, timestamp: 101 },
        { ...spans[2]!, length: spans[2]!.length - 1 },
        { ...spans[3]!, length: spans[3]!.length + 1 },
        spans[4]!,
      ],
      expectedIdentityKey: identityKey(),
      expectedProcessedThroughBytes: size,
    });
    expect(read.entries.map(entry => entry.requestId)).toEqual(["e"]);
    expect(read.unreadableOffsets).toEqual(offsets.slice(0, 4));
  });

  test("a span that ends past the indexed boundary rejects the whole read", async () => {
    const { offsets, spans, size } = writeLedger([rowText("a"), rowText("b")]);
    await expect(readUsageLedgerRowsAtOffsets({
      offsets, spans, expectedIdentityKey: identityKey(), expectedProcessedThroughBytes: size - 1,
    })).rejects.toMatchObject({ code: "usage_ledger_rebuild_required", reason: "content_changed" });
  });

  test("a replaced, shrunk or removed ledger rejects instead of returning old rows", async () => {
    const { offsets, spans, size } = writeLedger([rowText("a"), rowText("b")]);
    const options = {
      offsets, spans, expectedIdentityKey: identityKey(), expectedProcessedThroughBytes: size,
    };

    appendFileSync(usageLogPath(), `${rowText("appended")}\n`);
    expect((await readUsageLedgerRowsAtOffsets(options)).entries.map(entry => entry.requestId)).toEqual(["a", "b"]);

    truncateSync(usageLogPath(), size - 5);
    await expect(readUsageLedgerRowsAtOffsets(options)).rejects.toMatchObject({ reason: "shrink" });

    writeLedger([rowText("a"), rowText("b")]);
    renameSync(usageLogPath(), join(testDir, "old.jsonl"));
    writeFileSync(usageLogPath(), readFileSync(join(testDir, "old.jsonl")));
    await expect(readUsageLedgerRowsAtOffsets(options)).rejects.toBeInstanceOf(UsageLedgerRebuildRequiredError);

    rmSync(usageLogPath());
    await expect(readUsageLedgerRowsAtOffsets(options)).rejects.toMatchObject({ reason: "identity_mismatch" });
  });
});
