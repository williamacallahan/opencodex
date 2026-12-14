import { flushQuotaPersistence, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { quotaFixtureUndrainedReason } from "./quota-fixture-drain";

import { SANDBOX_QUOTA_JOIN_MS } from "./test-sandbox-cleanup";

/**
 * Whether no quota write can still land in the sandbox. A fixture that kept its directories because its
 * quota writer did not settle left the process undrained, and a write still running (or still scheduled)
 * is joined here for a bounded time: removing the root under either would let the write recreate files in
 * a deleted tree or fail inside it. False keeps the root for ownership-checked stale recovery.
 */
export async function quotaPersistenceSettledForSandbox(boundMs = SANDBOX_QUOTA_JOIN_MS): Promise<boolean> {
  if (quotaFixtureUndrainedReason() !== undefined) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      flushQuotaPersistence(boundMs).then(() => settleQuotaPersistenceForTests()).then(() => true, () => false),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), boundMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
