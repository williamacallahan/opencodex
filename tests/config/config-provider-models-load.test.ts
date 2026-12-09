import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, getDefaultConfig, loadConfig, readConfigDiagnostics } from "../../src/config";
import { providerManagementConfigError } from "../../src/server/auth-cors";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-provider-models-"));
  process.env.OPENCODEX_HOME = home;
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function writeHandwrittenProvider(models: unknown): void {
  writeFileSync(getConfigPath(), JSON.stringify({
    ...getDefaultConfig(),
    defaultProvider: "handmade",
    providers: {
      handmade: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", defaultModel: "alpha", models },
    },
  }), "utf8");
}

// The dashboard Providers page renders every `models` entry as text, so an `{ "id": ... }` entry
// from a hand-written config threw a React error and blanked the page.
test("load keeps the model id strings of a hand-written list and drops object entries with a warning", () => {
  writeHandwrittenProvider([{ id: "alpha" }, "beta", { id: "gamma", name: "Gamma" }, "  ", null]);

  const loaded = loadConfig();

  expect(loaded.providers.handmade?.models).toEqual(["beta"]);
  expect(warn.mock.calls.map(call => String(call[0]))).toEqual([
    expect.stringContaining('providers."handmade".models[0] is object, not a model id string'),
    expect.stringContaining('providers."handmade".models[2] is object, not a model id string'),
    expect.stringContaining('providers."handmade".models[3] is string, not a model id string'),
    expect.stringContaining('providers."handmade".models[4] is null, not a model id string'),
  ]);
  // Every request re-reads the config; the same warning must not repeat.
  loadConfig();
  expect(warn).toHaveBeenCalledTimes(4);
});

test("load ignores a models value that is not a list and keeps the provider", () => {
  writeHandwrittenProvider({ alpha: true });

  const loaded = loadConfig();

  expect(loaded.providers.handmade).toMatchObject({ baseUrl: "https://example.invalid/v1", defaultModel: "alpha" });
  expect(loaded.providers.handmade).not.toHaveProperty("models");
  expect(warn.mock.calls.map(call => String(call[0]))).toEqual([
    expect.stringContaining('providers."handmade".models (object) must be an array of model id strings'),
  ]);
});

test("a valid string list loads without a warning, and diagnostics sanitize the same entries", () => {
  writeHandwrittenProvider(["alpha", "beta"]);
  expect(loadConfig().providers.handmade?.models).toEqual(["alpha", "beta"]);
  expect(warn).not.toHaveBeenCalled();

  writeHandwrittenProvider([{ id: "alpha" }, "beta"]);
  const diagnostics = readConfigDiagnostics();
  expect(diagnostics.config.providers.handmade?.models).toEqual(["beta"]);
});

test("the management write boundary rejects object entries with a clear message", () => {
  const provider = { adapter: "openai-chat", baseUrl: "https://example.invalid/v1" };
  expect(providerManagementConfigError("handmade", { ...provider, models: [{ id: "alpha" }] }))
    .toBe("models must be an array of non-empty model id strings");
  expect(providerManagementConfigError("handmade", { ...provider, models: ["alpha"] })).toBeNull();
});
