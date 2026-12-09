import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { handleAccountPolicyCommand } from "../../src/cli/account-policy";
import { cmdAutoSwitch, cmdRoutes } from "../../src/cli/account-extended";
import type { AccountDeps } from "../../src/cli/account-api";
import { unifiedPoolSettingsDto } from "../../src/oauth/pool-settings-capability";
import { createTempHome, type TempHome } from "../helpers/temp-home";
let home: TempHome;
let out: ReturnType<typeof spyOn>, err: ReturnType<typeof spyOn>;
beforeEach(() => { home = createTempHome("ocx-cli-anthropic2-"); out = spyOn(console, "log").mockImplementation(() => {}); err = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { out.mockRestore(); err.mockRestore(); home.remove(); });
test("B pool keeps shared kind and sends B writes", async () => {
  const dto = unifiedPoolSettingsDto({ providers: {} }, "anthropic2", "anthropic");
  const calls: Record<string, unknown>[] = [];
  const deps = { baseUrl: "http://127.0.0.1:10100", fetchImpl: (async (_input, init) => {
    if (!init?.body) return Response.json(dto);
    const body = JSON.parse(String(init.body)); calls.push(body); return Response.json({ ...dto, ...body });
  }) as typeof fetch };
  expect(await handleAccountPolicyCommand("pool", ["anthropic2", "--threshold", "22", "--quota-window", "weekly", "--json"], deps)).toBe(0);
  expect(calls).toEqual([{ provider: "anthropic2", autoSwitchThreshold: 22, quotaWindow: "weekly" }]);
});
test("B threshold and route commands use B and reject a mismatched receipt", async () => {
  const calls: { url: string; body?: Record<string, unknown> }[] = []; let echoed = "anthropic2";
  const deps: AccountDeps = { baseUrl: "http://127.0.0.1:10100", loadConfigImpl: () => ({ providers: { anthropic2: { adapter: "anthropic", baseUrl: "https://api.anthropic.com", authMode: "oauth", anthropicOAuthInstance: "anthropic2" } } }),
    fetchImpl: (async (input, init) => { const body = init?.body ? JSON.parse(String(init.body)) : undefined; calls.push({ url: String(input), body }); return Response.json({ provider: echoed, accountId: "same", autoSwitchThresholdOverride: 9, effectiveAutoSwitchThreshold: 9, routes: null }); }) as typeof fetch };
  expect(await cmdAutoSwitch(["anthropic2", "threshold", "9", "--account", "same", "--json"], deps)).toBe(0);
  expect(calls[0]!.body).toEqual({ provider: "anthropic2", accountId: "same", threshold: 9 });
  echoed = "anthropic";
  expect(await cmdAutoSwitch(["anthropic2", "threshold", "9", "--account", "same"], deps)).not.toBe(0);
  expect(await cmdRoutes(["anthropic2", "--json"], deps)).not.toBe(0);
  expect(new URL(calls.at(-1)!.url).searchParams.get("provider")).toBe("anthropic2");
});
