import { spawnSync } from "node:child_process";
import { codexCliPackedFilename } from "../../src/codex/cli-update-artifacts";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createNpmConfigIsolation, isolatedNpmTarget } from "../../src/codex/cli-update-plan";
import { shellQuote } from "../../src/service/definition";
import { fixtureArtifact, fixtureArtifactSet } from "./codex-cli-apply-artifact";
import type { CodexCliApplyResult } from "../../src/codex/cli-update-apply";
import { helperPath } from "./repo-root";

/** Admission waits must also observe an early refusal/rejection. Otherwise a
 * diagnostic failure before install/fetch entry becomes a misleading timeout.
 */
export async function waitForApplyAdmission(admitted: Promise<void>, running: Promise<CodexCliApplyResult>): Promise<void> {
  const first = await Promise.race([
    admitted.then(() => ({ kind: "admitted" as const })),
    running.then(result => ({ kind: "early" as const, result }), error => ({ kind: "rejected" as const, code: error?.code ?? error?.name ?? "unknown" })),
  ]);
  if (first.kind === "early") throw new Error(`apply ended before admission: outcome=${first.result.outcome} reason=${first.result.reason} installerExitCode=${first.result.installerExitCode}`);
  if (first.kind === "rejected") throw new Error(`apply rejected before admission: ${first.code}`);
}

/**
 * The Node binary itself, never a wrapper: the first `node` on PATH can be a shell shim
 * (a profile-free `#!/bin/sh` launcher), which cannot serve as a `#!` interpreter and
 * whose directory also shadows `npm`. Ask that `node` for its own executable path.
 */
export function fixtureNodeToolchain(): { node: string; npm: string } {
  const found = Bun.which("node");
  if (!found) throw new Error("fixture node executable unavailable");
  const probe = spawnSync(found, ["-p", "process.execPath"], { encoding: "utf8" });
  const node = probe.status === 0 ? probe.stdout.trim() : "";
  if (!node || !existsSync(node)) throw new Error("fixture node executable unresolved");
  // The distribution's own JS entry: a version manager (mise) replaces `bin/npm` with a bash wrapper that `node <npm>` cannot run.
  const entry = join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const sibling = join(dirname(node), "npm");
  const npm = existsSync(entry) ? entry : existsSync(sibling) ? sibling : Bun.which("npm");
  if (!npm) throw new Error("fixture npm unavailable");
  return { node, npm };
}

/** All npm config/cache/prefix/temp effects belong to root; no network or scripts. */
export function privateNpm(root: string, args: string[]) {
  // Each command starts with a new empty cache, not the previous pack/install's.
  const work = mkdtempSync(join(root, "npm-work-"));
  const isolation = createNpmConfigIsolation(work);
  const target = isolatedNpmTarget([...args, "--ignore-scripts", "--no-audit", "--no-fund", "--offline", "--omit=optional"], isolation);
  if (!target) throw new Error("real npm unavailable");
  // npm creates additional directories inside the verified prefix. Limit the
  // umask to the child; other files can share this Bun test process.
  const [bin, ...npmArgs] = process.platform === "win32"
    ? [target.bin, ...target.args] as const
    : ["/bin/sh", "-c", 'umask 022 && exec "$@"', "fixture-npm", target.bin, ...target.args] as const;
  const result = spawnSync(bin, npmArgs, { ...target.options, encoding: "utf8", timeout: 60_000,
    env: { ...isolation.env, HOME: root, TMPDIR: root } });
  if (result.error || result.status !== 0) throw new Error(`private npm failed: ${result.status} ${result.error?.message ?? ""}\n${result.stderr}`);
  return result;
}
export const FIXTURE_NPM_ENTRY = "npm.cjs";

/** Start the synthetic npm process with a private mode before Node initializes its compile cache. */
export function writeFixtureNpmWrapper(fakeBin: string, node: string, realNpm: string,
  metadata: Record<string, unknown>, packs: Record<string, string>, trace: string): void {
  const script = join(fakeBin, FIXTURE_NPM_ENTRY);
  const wrapper = [
    'const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");',
    `const metadata = ${JSON.stringify(metadata)}, packs = ${JSON.stringify(packs)};`,
    'const args = process.argv.slice(2);',
    'if (args[0] === "view") { if (!metadata[args[1]]) process.exit(81); console.log(JSON.stringify(metadata[args[1]])); process.exit(0); }',
    'if (args[0] === "pack") { const source = packs[args[1]]; if (!source) process.exit(82); const dir = args[args.indexOf("--pack-destination") + 1]; const name = path.basename(source); fs.copyFileSync(source, path.join(dir, name)); console.log(JSON.stringify({[metadata[args[1]].name]:{filename:name}})); process.exit(0); }',
    `if (args[0] !== "install") process.exit(83); fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(args) + "\\n");`,
    `const installed = cp.spawnSync(${JSON.stringify(node)}, [${JSON.stringify(realNpm)}, ...args], {env:process.env, stdio:"inherit"}); process.exit(installed.status ?? 84);`,
  ].join("\n") + "\n";
  writeFileSync(script, wrapper, { mode: 0o600 });
  const command = join(fakeBin, "npm");
  writeFileSync(command, `#!/bin/sh\numask 022\nexec ${shellQuote(node)} ${shellQuote(script)} "$@"\n`);
  chmodSync(command, 0o755);
}
export type FixturePackCache = Map<string, { filename: string; bytes: Buffer }>;

/** Tiny synthetic packages are packed by real npm; metadata and pack bytes are
 * substituted by an owned npm wrapper, while install delegates to real npm.
 * This exercises published Node -> Bun CLI -> resolver/provenance -> plan/apply.
 */
export function createCodexCliApplyFixture(root: string, platform: NodeJS.Platform = process.platform, arch = process.arch, targetNativeSource?: string, packCache?: FixturePackCache) {
  root = realpathSync.native(root);
  const prefix = join(root, "prefix"), home = join(root, "home"), temporaryRoot = join(root, "tmp"), fakeBin = join(root, "bin");
  for (const dir of [prefix, home, temporaryRoot, fakeBin]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const versions = ["1.0.0", "1.1.0"].map(version => {
    const fixture = fixtureArtifactSet(platform, arch, version);
    if (version === "1.1.0" && targetNativeSource !== undefined) {
      fixture.backingFiles[Object.keys(fixture.backingFiles).find(path => path.endsWith("/bin/codex"))!] = targetNativeSource;
    }
    // An auxiliary native member makes partial readback independently observable.
    fixture.backingFiles["vendor/auxiliary.txt"] = `synthetic auxiliary ${version}\n`;
    const mainSource = join(root, `main-${version}`), backingSource = join(root, `backing-${version}`);
    for (const [source, files] of [[mainSource, fixture.mainFiles], [backingSource, fixture.backingFiles]] as const) {
      for (const [name, bytes] of Object.entries(files)) {
        mkdirSync(dirname(join(source, name)), { recursive: true });
        writeFileSync(join(source, name), bytes);
        if (name !== "package.json") chmodSync(join(source, name), 0o755);
      }
    }
    const pack = (source: string, files: Record<string, string>) => {
      const key = JSON.stringify(files);
      const cached = packCache?.get(key);
      const filename = cached?.filename ?? codexCliPackedFilename(privateNpm(root, ["pack", source, "--json", "--pack-destination", source]).stdout);
      if (!filename) throw new Error("fixture pack report unverified");
      const path = join(source, filename);
      if (cached) writeFileSync(path, cached.bytes);
      const bytes = readFileSync(path);
      if (packCache && !cached) packCache.set(key, { filename, bytes: Buffer.from(bytes) });
      return { path, bytes };
    };
    const main = pack(mainSource, fixture.mainFiles), backing = pack(backingSource, fixture.backingFiles);
    const artifacts = { ...fixture.artifacts, main: fixtureArtifact(main.bytes, version),
      backing: fixtureArtifact(backing.bytes, fixture.artifacts.backing.version, fixture.artifacts.backing.installName) };
    return { artifacts, main, backing, mainManifest: fixture.mainManifest };
  });
  const old = versions[0]!, target = versions[1]!;
  const installArgs = (v: typeof old) => ["install", "-g", "--prefix", prefix, "--package-lock=false",
    `${v.artifacts.main.installName}@file:${v.main.path}`, `${v.artifacts.backing.installName}@file:${v.backing.path}`];
  privateNpm(root, installArgs(old));
  const trace = join(root, "install-trace.jsonl");
  writeFileSync(trace, "");
  const { node, npm } = fixtureNodeToolchain();
  const realNpm = realpathSync.native(npm);
  const metadata = Object.fromEntries([old, target].flatMap(v => [
    ["@openai/codex@" + v.artifacts.main.version, { ...v.mainManifest, dist: { integrity: v.artifacts.main.integrity, tarball: v.artifacts.main.tarball } }],
    ["@openai/codex@" + v.artifacts.backing.version, { name: v.artifacts.backing.name, version: v.artifacts.backing.version,
      dist: { integrity: v.artifacts.backing.integrity, tarball: v.artifacts.backing.tarball } }],
  ]));
  metadata["@openai/codex@latest"] = metadata["@openai/codex@1.1.0"];
  const packs = Object.fromEntries([old, target].flatMap(v => [
    ["@openai/codex@" + v.artifacts.main.version, v.main.path], ["@openai/codex@" + v.artifacts.backing.version, v.backing.path],
  ]));
  if (process.platform !== "win32") {
    writeFixtureNpmWrapper(fakeBin, node, realNpm, metadata, packs, trace);
    // A private cwd makes this preload local to the published-launcher fixtures.
    writeFileSync(join(root, "bunfig.toml"), `preload = [${JSON.stringify(helperPath("codex-cli-process-scan-preload.ts"))}]\n`);
    writeFileSync(join(root, "process-scan-state.json"), JSON.stringify({ scans: ["empty", "empty", "empty"] }));
  }
  const launcher = process.platform === "win32" ? join(prefix, "codex.cmd") : join(prefix, "bin", "codex");
  const env = { ...process.env, HOME: home, TMPDIR: temporaryRoot, OPENCODEX_HOME: join(home, "ocx"),
    PATH: [fakeBin, join(prefix, "bin"), dirname(node), process.env.PATH ?? ""].join(process.platform === "win32" ? ";" : ":"),
    CODEX_CLI_PATH: launcher, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath };
  return { root, prefix, home, temporaryRoot, launcher, env, trace, old, target, privateNpm: (args: string[]) => privateNpm(root, args) };
}
