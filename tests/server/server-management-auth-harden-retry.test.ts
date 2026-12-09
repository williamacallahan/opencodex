// Moved from server-management-auth.test.ts, which sits at the file-size cap.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import {
  hardenSecretDir,
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setPlatformForTests,
} from "../../src/lib/windows-secret-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";
import { initializeManagementAuthState } from "../../src/server/management-auth";
import { remoteConfig } from "../helpers/management-auth-fixture";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";

const previousHome = process.env.OPENCODEX_HOME;
const previousCodexHome = process.env.CODEX_HOME;
const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
let testHome = "";

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-management-harden-retry-"));
  process.env.OPENCODEX_HOME = testHome;
  process.env.CODEX_HOME = testHome;
  setAsyncIcaclsRunnerForTests(async () => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
});

afterEach(async () => {
  const root = testHome;
  testHome = "";
  await drainAndRemoveFixtureRoots({
    roots: root ? [{ path: root }] : [],
    restoreEnvironment: () => {
      setIcaclsRunnerForTests(null);
      setAsyncIcaclsRunnerForTests(null);
      setPlatformForTests(null);
      setSyntheticWindowsPrincipalForTests(null);
      resetHardenedStateForTests();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
    },
  });
});

// The case is the icacls timeout and retry, so the synthetic principal keeps a real Windows runner's live SID
// lookup out of it: hosted Windows CI failed it with EACLIDENTITY before any icacls call (run 48249130487).
test("required management harden retries after a soft loadConfig directory timeout", async () => {
  delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  saveConfig(remoteConfig());
  const adminToken = `ocx_admin_${"f".repeat(43)}`;
  writeFileSync(join(testHome, "admin-api-token"), `${adminToken}\n`, { mode: 0o600 });
  setPlatformForTests("win32");
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");

  let softPhase = true;
  let requiredPhaseCalls = 0;
  setIcaclsRunnerForTests(args => {
    const target = args[0] ?? "";
    if (target.endsWith("admin-api-token")) {
      return { success: true, exitCode: 0, timedOut: false, stdout: "" };
    }
    if (softPhase) {
      return { success: false, exitCode: null, timedOut: true, stdout: "" };
    }
    requiredPhaseCalls += 1;
    return { success: true, exitCode: 0, timedOut: false, stdout: "" };
  });
  resetHardenedStateForTests();

  const soft = hardenSecretDir(testHome, { required: false });
  expect(soft.ok).toBe(false);
  expect(soft.diagnostics).toMatch(/timed out|budget exhausted|previous attempt/i);

  softPhase = false;
  const state = initializeManagementAuthState(remoteConfig());
  expect(state.available).toBe(true);
  if (!state.available) return;
  expect(state.source).toBe("file");
  expect(requiredPhaseCalls).toBeGreaterThan(0);
});
