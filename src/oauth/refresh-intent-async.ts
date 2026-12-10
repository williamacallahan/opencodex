import { atomicWriteFileAsync, ConfigMutationLockError, withConfigMutationLockAsync } from "../config";
import {
  clearOAuthRefreshIntent,
  clearOAuthRefreshIntentIfMatch,
  clearOAuthRefreshIntentIfMatchUnlocked,
  clearOAuthRefreshIntentUnlocked,
  getAuthRefreshIntentPath,
  newOAuthRefreshIntent,
  OAuthRefreshIntentChangedError,
  planOAuthRefreshIntentCleanupPending,
  staleOwnerOAuthRefreshIntent,
  vacantOAuthRefreshIntentPath,
  type OAuthRefreshIntent,
  type OAuthRefreshIntentCleanupPending,
  type OAuthRefreshIntentMutationHooks,
} from "./store";

/*
 * Serving-path forms of the refresh-intent writers in `store.ts`. A live token refresh awaits the
 * durable write instead of blocking the event loop on fsync; the checks are the same shared steps
 * the synchronous writers run, under the async config mutation lock.
 */

const durable = { durable: true } as const;

export async function writeOAuthRefreshIntentAsync(
  provider: string,
  accountId: string,
  generation: string,
  createdAt = Date.now(),
  flightId?: string,
): Promise<OAuthRefreshIntent> {
  const intent = newOAuthRefreshIntent(provider, accountId, generation, createdAt, flightId);
  return await withConfigMutationLockAsync(async () => {
    await atomicWriteFileAsync(vacantOAuthRefreshIntentPath(provider, accountId), `${JSON.stringify(intent)}\n`, undefined, undefined, durable);
    return intent;
  });
}

export async function markOAuthRefreshIntentCleanupPendingAsync(
  provider: string,
  accountId: string,
  expected: OAuthRefreshIntent,
  cleanupPending: OAuthRefreshIntentCleanupPending,
  hooks: OAuthRefreshIntentMutationHooks = {},
): Promise<OAuthRefreshIntent | undefined> {
  return await withConfigMutationLockAsync(async () => {
    const plan = planOAuthRefreshIntentCleanupPending(provider, accountId, expected, cleanupPending);
    if (!plan) return undefined;
    try {
      await atomicWriteFileAsync(plan.path, `${JSON.stringify(plan.marked)}\n`, undefined, undefined, {
        ...durable,
        renameHooks: {
          validateBeforeRename: targetPath => {
            hooks.beforeMarkCommit?.();
            plan.validateBeforeRename(targetPath);
          },
        },
      });
    } catch (error) {
      if (error instanceof OAuthRefreshIntentChangedError) return undefined;
      throw error;
    }
    return plan.marked;
  }, undefined, 250);
}

export async function markOAuthRefreshIntentStaleOwnerAsync(
  provider: string,
  accountId: string,
  generation: string,
  flightId: string,
): Promise<boolean> {
  return await withConfigMutationLockAsync(async () => {
    const marked = staleOwnerOAuthRefreshIntent(provider, accountId, generation, flightId);
    if (!marked) return false;
    await atomicWriteFileAsync(getAuthRefreshIntentPath(provider, accountId), `${JSON.stringify(marked)}\n`, undefined, undefined, durable);
    return true;
  });
}

export async function clearOAuthRefreshIntentIfMatchAsync(
  provider: string,
  accountId: string,
  expected: OAuthRefreshIntent,
  hooks: OAuthRefreshIntentMutationHooks = {},
): Promise<boolean> {
  try {
    return clearOAuthRefreshIntentIfMatch(provider, accountId, expected, hooks);
  } catch (error) {
    if (!(error instanceof ConfigMutationLockError)) throw error;
    return await withConfigMutationLockAsync(() => clearOAuthRefreshIntentIfMatchUnlocked(provider, accountId, expected, hooks));
  }
}

export async function clearOAuthRefreshIntentAsync(
  provider: string,
  accountId: string,
  generation: string,
): Promise<boolean> {
  try {
    return clearOAuthRefreshIntent(provider, accountId, generation);
  } catch (error) {
    if (!(error instanceof ConfigMutationLockError)) throw error;
    return await withConfigMutationLockAsync(() => clearOAuthRefreshIntentUnlocked(provider, accountId, generation));
  }
}
