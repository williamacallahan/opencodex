import { afterEach, beforeEach, expect } from "bun:test";
import { deactivateFencedLedgerAppends } from "../../src/usage/ledger-append";
import { settleLedgerTrim } from "../../src/usage/ledger-retention";
import { publishSegment } from "../helpers/published-segment";
import { TrimHome, trimTest } from "../helpers/trim-home";

const fixture = new TrimHome();
beforeEach(() => fixture.setup());
afterEach(async () => {
  await settleLedgerTrim();
  deactivateFencedLedgerAppends();
  fixture.teardown();
});

const T0 = Date.UTC(2026, 10, 30);

trimTest("a retirement whose permission is withdrawn by the time its transaction holds the write lock records nothing", () => {
  const owner = fixture.ownerCatalog(fixture.bound());
  const raw = publishSegment(fixture, owner, { rows: { known: true, firstMs: T0, lastMs: T0 } });
  const due = owner.nextArchiveExpiry()!.expiresAfterMs + 1;
  const candidate = owner.archiveExpiryCandidate(raw.segmentId)!;

  expect(owner.retireExpiredSegment(candidate, due, () => false)).toBe(false);
  expect(owner.pendingArchiveDeletion()).toBeUndefined();
  expect(owner.nextArchiveExpiry()?.segmentId).toBe(raw.segmentId);

  expect(owner.retireExpiredSegment(candidate, due, () => true)).toBe(true);
  expect(owner.pendingArchiveDeletion()?.raw.segmentId).toBe(raw.segmentId);
});
