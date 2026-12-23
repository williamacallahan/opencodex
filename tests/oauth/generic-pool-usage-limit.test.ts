import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oauthAccountLogLabel } from "../../src/codex/account-label";
import { clearGenericFailoverHealth, genericPoolUsageLimit, rotateGenericOAuthAccountOn429 } from "../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { cooledGenericOAuthAccountLabel } from "../../src/server/responses/combo-account-labels";
import { handleResponses } from "../../src/server/responses/core";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
let home: string;
let ids: string[];
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ocx-generic-usage-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
  clearGenericFailoverHealth();
  for (const n of [1, 2]) {
    await saveCredential("xai", { access: `access-${n}`, refresh: `refresh-${n}`, expires: Date.now() + 3_600_000, accountId: `uuid-${n}` } as never, { addAccount: true });
  }
  ids = getAccountSet("xai")!.accounts.map(account => account.id);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  clearGenericFailoverHealth();
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  removeTreeWithRetry(home);
});

const DAY = 86_400_000;
const config = { defaultProvider: "xai", providers: { xai: {
  adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "oauth", models: ["grok-4"],
} } } as unknown as OcxConfig;

describe("an OAuth pool's usage limit", () => {
  const now = Date.now();
  const late = now + 3 * DAY;
  const refuse = (index: number, retryAfter: string | null, resetsAt?: number) => rotateGenericOAuthAccountOn429(
    config, "xai", ids[index]!, retryAfter, now, "grok-4", true, resetsAt === undefined ? undefined : { resetsAt });
  const verdict = (at = now) => genericPoolUsageLimit("xai", "grok-4", { resetsAt: late }, at);

  test("stays retryable while a sibling is free or only rate limited", () => {
    refuse(0, null, late);
    expect(verdict()).toBeUndefined();
    refuse(1, "20");
    expect(verdict()).toBeUndefined();
  });

  test("is dated by the first account to return, from a stated hold or from what the refusal said", () => {
    refuse(0, null, late);
    refuse(1, "43200");
    expect(verdict()).toEqual({ resetsAt: now + DAY / 2 });
    refuse(1, "20", now + DAY);
    expect(verdict()).toEqual({ resetsAt: now + DAY });
    // The mark dies with its cooldown.
    expect(verdict(now + 61_000)).toBeUndefined();
  });

  test("an account the combo records after its budget ran out keeps what it was refused for", () => {
    refuse(0, "20", late);
    cooledGenericOAuthAccountLabel(config, "xai", "grok-4", oauthAccountLogLabel(ids[1]!, "xai"), "20", { resetsAt: now + DAY });
    expect(verdict()).toEqual({ resetsAt: now + DAY });
  });

  test("the native Responses lane records each refused account's stated reset", async () => {
    for (const n of [1, 2]) {
      await saveCredential("meta-muse", { access: `muse-${n}`, refresh: `muse-refresh-${n}`, expires: Date.now() + 3_600_000, accountId: `muse-${n}` } as never, { addAccount: true });
    }
    const muse = { defaultProvider: "meta-muse", providers: { "meta-muse": {
      adapter: "openai-responses", baseUrl: "https://api.meta.ai/v1", authMode: "oauth", models: ["muse-spark-1.1"],
    } } } as unknown as OcxConfig;
    const [first, second] = [Math.floor((Date.now() + DAY) / 1000) * 1000, Math.floor((Date.now() + 3 * DAY) / 1000) * 1000];
    let sends = 0;
    globalThis.fetch = (async () => Response.json(
      { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "spent", resets_at: (sends++ === 0 ? first : second) / 1000 } },
      { status: 429, headers: { "retry-after": "300" } })) as unknown as typeof fetch;
    await (await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "meta-muse/muse-spark-1.1", stream: false, input: "hi" }),
    }), muse, { model: "", provider: "" } as RequestLogContext)).text();
    expect(sends).toBe(2);
    expect(genericPoolUsageLimit("meta-muse", "muse-spark-1.1", { resetsAt: second }, Date.now())).toEqual({ resetsAt: first });
  });
});
