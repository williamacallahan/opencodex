import { windowsInstallerConfig, windowsInstallerVersion } from "../../desktop/scripts/windows-installer-config";
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as ed25519Sign } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { bundlesByTarget, collectReleaseAssets } from "../../desktop/scripts/collect-release-assets";
import {
  runBuildLocal,
  summarizeAttempts,
  type ArtifactEntry,
  type BuildLocalDeps,
} from "../../desktop/scripts/build-local";
import { buildUpdaterManifest, platformFiles, writeUpdaterManifest } from "../../desktop/scripts/updater-manifest";
import { standaloneArchiveName, standaloneTargets } from "../../scripts/standalone-targets";
import {
  expectedReleaseAssets,
  parseMinisignPublicKey,
  releaseMatrixTargets,
  verifyChecksums,
  verifyReleaseAssets,
  verifyUpdaterSignature,
} from "../../desktop/scripts/verify-release-assets";
import { repoPath } from "../helpers/repo-root";

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "opencodex-release-"));
}

describe("desktop release scripts", () => {
  test("MSI uses numeric core while public SemVer metadata remains external", () => {
    for (const version of ["2.61.0", "2.61.0-preview.20260922", "2.61.0-preview.20260922.1+build.7"]) {
      expect(windowsInstallerVersion(version)).toBe("2.61.0");
      expect(windowsInstallerConfig(version)).toEqual({ bundle: { windows: { wix: { version: "2.61.0" } } } });
    }
    expect(windowsInstallerVersion("255.255.65535")).toBe("255.255.65535");
    for (const version of ["256.1.0", "1.256.0", "1.1.65536", "2.01.0", "2.1.0-01", "v2.1.0", "2.1", "2.1.0;evil", "999999999999999999.0.0"]) {
      expect(() => windowsInstallerVersion(version)).toThrow();
    }
  });

  test("renames macOS DMG and updater archive and copies signatures", () => {
    const root = temporaryDirectory();
    try {
      const bundleRoot = join(
        root,
        "desktop",
        "src-tauri",
        "target",
        "aarch64-apple-darwin",
        "release",
        "bundle",
      );
      const dmg = join(bundleRoot, "dmg");
      const macos = join(bundleRoot, "macos");
      mkdirSync(dmg, { recursive: true });
      mkdirSync(macos, { recursive: true });
      writeFileSync(join(dmg, "OpenCodex_2.61.0_aarch64.dmg"), "dmg");
      writeFileSync(join(macos, "OpenCodex.app.tar.gz"), "archive");
      writeFileSync(join(macos, "OpenCodex.app.tar.gz.sig"), "archive-signature");

      const out = join(root, "release");
      const files = collectReleaseAssets({
        version: "2.61.0",
        target: "aarch64-apple-darwin",
        out,
        repoRoot: root,
      });

      // The paths come back from `join`, so on Windows they are separated by backslashes and a
      // "/" split returns the whole path. Asking the platform for the last segment keeps this
      // assertion about the asset names it is written to check.
      expect(files.map(path => basename(path))).toEqual([
        "OpenCodex-2.61.0-macos.dmg",
        "OpenCodex-2.61.0-macos.dmg.sha256",
        "OpenCodex-2.61.0-macos.app.tar.gz",
        "OpenCodex-2.61.0-macos.app.tar.gz.sig",
        "OpenCodex-2.61.0-macos.app.tar.gz.sha256",
      ]);
      expect(readFileSync(join(out, "OpenCodex-2.61.0-macos.app.tar.gz.sha256"), "utf8")).toMatch(
        /^[0-9a-f]{64}  OpenCodex-2\.61\.0-macos\.app\.tar\.gz\n$/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("renames desktop bundles and writes checksums", () => {
    const root = temporaryDirectory();
    try {
      const bundle = join(
        root,
        "desktop",
        "src-tauri",
        "target",
        "x86_64-pc-windows-msvc",
        "release",
        "bundle",
        "msi",
      );
      mkdirSync(bundle, { recursive: true });
      writeFileSync(join(bundle, "OpenCodex_2.61.0_x64_en-US.msi"), "bundle");
      writeFileSync(join(bundle, "OpenCodex_2.61.0_x64_en-US.msi.sig"), "signed");

      const out = join(root, "release");
      const files = collectReleaseAssets({
        version: "2.61.0",
        target: "x86_64-pc-windows-msvc",
        out,
        repoRoot: root,
      });

      expect(files.map(path => basename(path))).toEqual([
        "OpenCodex-2.61.0-windows-x64.msi",
        "OpenCodex-2.61.0-windows-x64.msi.sig",
        "OpenCodex-2.61.0-windows-x64.msi.sha256",
      ]);
      expect(readFileSync(join(out, "OpenCodex-2.61.0-windows-x64.msi.sha256"), "utf8")).toMatch(
        /^[0-9a-f]{64}  OpenCodex-2\.61\.0-windows-x64\.msi\n$/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("collects Linux formats from an explicitly staged isolated bundle root", () => {
    const root = temporaryDirectory();
    try {
      const bundleRoot = join(root, "isolated-linux-bundles");
      mkdirSync(join(bundleRoot, "appimage"), { recursive: true });
      mkdirSync(join(bundleRoot, "deb"), { recursive: true });
      writeFileSync(join(bundleRoot, "appimage", "OpenCodex.AppImage"), "appimage");
      writeFileSync(join(bundleRoot, "deb", "OpenCodex.deb"), "deb");

      const files = collectReleaseAssets({
        version: "2.61.0",
        target: "x86_64-unknown-linux-gnu",
        out: join(root, "release"),
        repoRoot: root,
        bundleRoot,
      });

      expect(files.map(path => basename(path))).toEqual([
        "OpenCodex-2.61.0-linux-x86_64.AppImage",
        "OpenCodex-2.61.0-linux-x86_64.AppImage.sha256",
        "OpenCodex-2.61.0-linux-amd64.deb",
        "OpenCodex-2.61.0-linux-amd64.deb.sha256",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the Linux sidecar verifier takes the staged AppImage directory and keeps the local default", () => {
    const verifier = readFileSync(repoPath("desktop", "scripts", "verify-linux-sidecar.sh"), "utf8");
    expect(verifier).toContain('bundle="${1:-$root/desktop/src-tauri/target/x86_64-unknown-linux-gnu/release/bundle/appimage}"');
    expect(verifier).toContain("usr/lib/OpenCodex/keyring/keyring.linux-x64-gnu.node");
    expect(verifier).toContain("__keyring-load-check");
    const wrapper = readFileSync(repoPath("desktop", "scripts", "appimage-patchelf.py"), "utf8");
    expect(wrapper).toContain('os.environ.get("CARGO_TARGET_DIR"');
    expect(wrapper).toContain("APPDIR_SIDECAR_TAIL");
    expect(wrapper).not.toContain('desktop/src-tauri/target" / triple');
  });

  test("rejects ambiguous bundle matches", () => {
    const root = temporaryDirectory();
    try {
      const bundleRoot = join(
        root,
        "desktop",
        "src-tauri",
        "target",
        "aarch64-apple-darwin",
        "release",
        "bundle",
      );
      const dmg = join(bundleRoot, "dmg");
      const macos = join(bundleRoot, "macos");
      mkdirSync(dmg, { recursive: true });
      mkdirSync(macos, { recursive: true });
      writeFileSync(join(dmg, "OpenCodex_2.61.0_aarch64.dmg"), "dmg");
      writeFileSync(join(dmg, "OpenCodex_2.61.0_universal.dmg"), "dmg");
      writeFileSync(join(macos, "OpenCodex.app.tar.gz"), "archive");

      expect(() =>
        collectReleaseAssets({
          version: "2.61.0",
          target: "aarch64-apple-darwin",
          out: join(root, "release"),
          repoRoot: root,
        }),
      ).toThrow(/Multiple dmg bundles found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("generates signed updater platforms and skips missing signatures", () => {
    const root = temporaryDirectory();
    try {
      writeFileSync(join(root, "OpenCodex-2.61.0-macos.app.tar.gz.sig"), "mac-signature\n");
      writeFileSync(join(root, "OpenCodex-2.61.0-windows-x64.msi.sig"), "win-signature\n");
      writeFileSync(join(root, "OpenCodex-2.61.0-linux-x86_64.AppImage.sig"), "appimage-signature\n");
      const warnings: string[] = [];
      const manifest = buildUpdaterManifest({
        version: "2.61.0",
        dir: root,
        repo: "lidge-jun/opencodex",
        out: join(root, "latest.json"),
        warn: message => warnings.push(message),
      });

      expect(manifest.platforms).toEqual({
        "darwin-aarch64": {
          signature: "mac-signature",
          url: "https://github.com/lidge-jun/opencodex/releases/download/v2.61.0/OpenCodex-2.61.0-macos.app.tar.gz",
        },
        "darwin-x86_64": {
          signature: "mac-signature",
          url: "https://github.com/lidge-jun/opencodex/releases/download/v2.61.0/OpenCodex-2.61.0-macos.app.tar.gz",
        },
        "windows-x86_64": {
          signature: "win-signature",
          url: "https://github.com/lidge-jun/opencodex/releases/download/v2.61.0/OpenCodex-2.61.0-windows-x64.msi",
        },
        // The AppImage keeps the plugin's default Linux key so already-released AppImage
        // installs keep resolving their updates; deb installs select the explicit key.
        "linux-x86_64": {
          signature: "appimage-signature",
          url: "https://github.com/lidge-jun/opencodex/releases/download/v2.61.0/OpenCodex-2.61.0-linux-x86_64.AppImage",
        },
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("linux-x86_64-deb");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not write a manifest when no signed updater platforms remain", () => {
    const root = temporaryDirectory();
    try {
      const out = join(root, "latest.json");
      expect(() =>
        writeUpdaterManifest({
          version: "2.61.0",
          dir: root,
          repo: "lidge-jun/opencodex",
          out,
        }),
      ).toThrow("No signed updater platforms");
      expect(existsSync(out)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("requires every updater platform signature when requested", () => {
    const root = temporaryDirectory();
    try {
      writeFileSync(join(root, "OpenCodex-2.61.0-macos.app.tar.gz.sig"), "mac-signature\n");
      writeFileSync(join(root, "OpenCodex-2.61.0-windows-x64.msi.sig"), "win-signature\n");
      writeFileSync(join(root, "OpenCodex-2.61.0-linux-x86_64.AppImage.sig"), "appimage-signature\n");

      expect(() =>
        buildUpdaterManifest({
          version: "2.61.0",
          dir: root,
          repo: "lidge-jun/opencodex",
          out: join(root, "latest.json"),
          requireAll: true,
        }),
      ).toThrow("Missing signed updater platforms: linux-x86_64-deb");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * The widget extension is the one piece of the macOS app that the Tauri bundler copies but
 * never signs: `copy_custom_files_to_bundle` places `macOS.files` into the bundle and does not
 * add them to `sign_paths`, so whatever signature `build-widget.sh` leaves is the signature
 * that ships. That signature was ad-hoc, because the release step that builds the widget
 * carried no signing environment at all while the very next step did. macOS does not register
 * an extension signed that way, so the app would have installed with no widget and nothing in
 * the build would have said so.
 */
describe("local bundle builds", () => {
  type Script = Record<string, number | null>;
  const depsFor = (
    scripted: Script,
    opts: { platform?: string; initialArtifacts?: ArtifactEntry[]; argv?: string[] } = {},
  ) => {
    const calls: string[][] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const artifacts = (opts.initialArtifacts ?? []).map(entry => ({ ...entry }));
    const deps: BuildLocalDeps = {
      spawn: args => {
        calls.push(args);
        const format = args[args.indexOf("--bundles") + 1]!;
        const verbose = args.includes("--verbose");
        const key = verbose ? `${format}#v` : format;
        const status = Object.hasOwn(scripted, key) ? scripted[key]! : 0;
        // A successful non-verbose build refreshes the artifact, like the real bundler.
        if (status === 0 && !verbose) {
          const existing = artifacts.find(entry => entry.path.includes(format));
          if (existing) existing.mtimeMs += 1;
          else artifacts.push({ path: `/out/OpenCodex-test_${format}`, mtimeMs: 200 });
        }
        return { status };
      },
      log: line => { logs.push(line); },
      error: line => { errors.push(line); },
      listArtifacts: () => artifacts.map(entry => ({ ...entry })),
      argv: opts.argv ?? [],
      platform: opts.platform ?? "linux",
    };
    return { calls, logs, errors, deps };
  };

  test("a failing format does not destroy the formats that build", () => {
    // Observed on a real GNOME desktop (120_install_verification.md): one shared
    // invocation died on the AppImage and the deb was never attempted.
    const { calls, logs, deps } = depsFor({ appimage: 1, deb: 0 });
    expect(runBuildLocal(deps)).toBe(1);
    const formats = calls.map(args => args[args.indexOf("--bundles") + 1]);
    expect(formats).toContain("appimage");
    expect(formats).toContain("deb");
    expect(logs.some(line => line.includes("appimage: FAILED"))).toBe(true);
    expect(logs.some(line => line.includes("deb: ok"))).toBe(true);
    expect(logs.some(line => line.includes("/out/OpenCodex-test_deb"))).toBe(true);
    expect(logs.some(line => line.includes("updater artifacts skipped"))).toBe(false);
  });

  test("a failing format is retried verbosely so the bundler's own stderr surfaces", () => {
    const { calls, errors, deps } = depsFor({ appimage: 1, deb: 0 });
    runBuildLocal(deps);
    expect(errors.some(line => line.includes("rerunning with --verbose"))).toBe(true);
    const verboseCalls = calls.filter(args => args.includes("--verbose"));
    expect(verboseCalls).toHaveLength(1);
    expect(verboseCalls[0]?.slice(0, 3)).toEqual(["tauri", "--verbose", "build"]);
    expect(verboseCalls[0]).toContain("appimage");
    expect(verboseCalls.some(args => args.includes("deb"))).toBe(false);
  });

  test("a verbose retry that succeeds does not change the recorded failure", () => {
    const { logs, deps } = depsFor({ appimage: 1, "appimage#v": 0, deb: 0 });
    expect(runBuildLocal(deps)).toBe(1);
    expect(logs.some(line => line.includes("appimage: FAILED"))).toBe(true);
  });

  test("stale bundle output is not reported as this run's artifact", () => {
    const { logs, deps } = depsFor(
      { appimage: 1, deb: 0 },
      { initialArtifacts: [{ path: "/out/OpenCodex-test_appimage", mtimeMs: 100 }] },
    );
    runBuildLocal(deps);
    expect(logs.some(line => line.includes("/out/OpenCodex-test_appimage"))).toBe(false);
    expect(logs.some(line => line.includes("/out/OpenCodex-test_deb"))).toBe(true);
  });

  test("a spawn that never started counts as a failure", () => {
    const { logs, deps } = depsFor({ appimage: null, deb: 0 });
    expect(runBuildLocal(deps)).toBe(1);
    expect(logs.some(line => line.includes("appimage: FAILED"))).toBe(true);
  });

  test("a spawn error reports the launch failure", () => {
    const errors: string[] = [];
    const deps = depsFor({ deb: 0 }).deps;
    const originalSpawn = deps.spawn;
    deps.error = line => { errors.push(line); };
    deps.spawn = args => (args.includes("appimage") ? { status: null, error: new Error("spawn bunx ENOENT") } : originalSpawn(args));
    expect(runBuildLocal(deps)).toBe(1);
    expect(errors.some(line => line.includes("could not start tauri"))).toBe(true);
  });

  test("the invocation shape is one tauri build per format, extra argv forwarded everywhere", () => {
    const { calls, deps } = depsFor({ appimage: 1, deb: 0 }, { argv: ["--target", "x86_64-unknown-linux-gnu"] });
    runBuildLocal(deps);
    expect(calls[0]?.slice(0, 5)).toEqual(["tauri", "build", "--ci", "--bundles", "appimage"]);
    expect(calls[1]?.slice(0, 5)).toEqual(["tauri", "--verbose", "build", "--ci", "--bundles"]);
    for (const call of calls) {
      expect(call.slice(-2)).toEqual(["--target", "x86_64-unknown-linux-gnu"]);
    }
  });

  test("a fully successful build exits zero and keeps the updater note", () => {
    const { logs, deps } = depsFor({});
    expect(runBuildLocal(deps)).toBe(0);
    expect(logs.some(line => line.includes("updater artifacts skipped"))).toBe(true);
  });

  test("macOS hosts build app and dmg", () => {
    const { calls, deps } = depsFor({}, { platform: "darwin" });
    expect(runBuildLocal(deps)).toBe(0);
    const formats = calls.map(args => args[args.indexOf("--bundles") + 1]);
    expect(formats).toEqual(["app", "dmg"]);
    for (const args of calls) {
      const config = JSON.parse(args[args.indexOf("--config") + 1]!);
      expect(config.bundle.macOS.signingIdentity).toBe("-");
      expect(config.bundle.createUpdaterArtifacts).toBe(false);
    }
  });

  test("local signing is macOS-only and retains the release signing configuration", () => {
    const { calls, deps } = depsFor({}, { platform: "win32" });
    expect(runBuildLocal(deps)).toBe(0);
    expect(JSON.parse(calls[0]![calls[0]!.indexOf("--config") + 1]!).bundle.macOS).toBeUndefined();
    const config = JSON.parse(readFileSync(repoPath("desktop/src-tauri/tauri.conf.json"), "utf8"));
    expect(config.bundle.createUpdaterArtifacts).toBe(true);
    expect(config.bundle.macOS.signingIdentity).toBeUndefined();
    const entitlements = readFileSync(repoPath("desktop/src-tauri", config.bundle.macOS.entitlements), "utf8");
    expect([...entitlements.matchAll(/<key>([^<]+)<\/key>/g)].map(match => match[1]))
      .toEqual(["com.apple.security.cs.allow-jit"]);
    expect(entitlements).toMatch(/<key>com\.apple\.security\.cs\.allow-jit<\/key>\s*<true\s*\/>/);
  });

  test("summarizeAttempts decides the exit code from the per-format outcomes", () => {
    expect(summarizeAttempts([{ format: "appimage", status: 0 }, { format: "deb", status: 0 }]).exitCode).toBe(0);
    expect(summarizeAttempts([{ format: "appimage", status: 1 }, { format: "deb", status: 0 }]).exitCode).toBe(1);
    expect(summarizeAttempts([{ format: "appimage", status: 1 }, { format: "deb", status: 1 }]).lines[0]).toContain("FAILED");
  });
});

describe("the desktop build toolchain carries the bundle-type marker", () => {
  // updater.rs selects the deb updater target from tauri_utils::platform::bundle_type(),
  // which reads a marker the tauri-bundler patches into the binary at packaging time.
  // Bundlers before 2.5.0 (tauri-cli < 2.7.0) never patch: every packaged artifact then
  // reports "unknown" and a deb install would resolve the AppImage payload it cannot
  // apply. Verified statically at tag tauri-cli-v2.11.1: crates/tauri-bundler/src/
  // bundle.rs maps Deb and AppImage to their marker values, patches per package type,
  // signs after patching, and restores the unpatched binary between formats.
  const minimumCliWithBundlePatch = { major: 2, minor: 7 };

  test("the pinned Tauri CLI is new enough to patch the bundle type into each Linux artifact", () => {
    const manifest = JSON.parse(readFileSync(repoPath("desktop", "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
    };
    const version = manifest.devDependencies?.["@tauri-apps/cli"];
    expect(version).toBeDefined();
    const [major, minor] = version!.split(".").map(Number);
    expect(
      major! > minimumCliWithBundlePatch.major
        || (major === minimumCliWithBundlePatch.major && minor! >= minimumCliWithBundlePatch.minor),
    ).toBe(true);
  });

  test("the release workflow gives AppImage and deb independent Cargo targets", () => {
    const workflow = Bun.YAML.parse(
      readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8"),
    ) as {
      jobs?: Record<string, {
        steps?: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string> }>;
      }>;
    };
    const steps = workflow.jobs?.["package-desktop"]?.steps ?? [];
    const appImage = steps.find(step => step.name === "Build Linux AppImage bundle");
    const deb = steps.find(step => step.name === "Build Linux deb bundle");
    expect(appImage?.env?.CARGO_TARGET_DIR).toContain("opencodex-appimage-target");
    expect(deb?.env?.CARGO_TARGET_DIR).toContain("opencodex-deb-target");
    expect(appImage?.env?.CARGO_TARGET_DIR).not.toBe(deb?.env?.CARGO_TARGET_DIR);
    expect(appImage?.run).toContain("--bundles appimage");
    expect(deb?.run).toContain("--bundles deb");

    const stage = steps.find(step => step.name === "Stage isolated Linux release bundles");
    expect(stage?.run).toContain("$APPIMAGE_TARGET/$DESKTOP_TARGET/release/bundle/appimage/.");
    expect(stage?.run).toContain("$DEB_TARGET/$DESKTOP_TARGET/release/bundle/deb/.");
    expect(stage?.run).toContain('chmod -R a-w "$bundle_root"');
    const collect = steps.find(step => step.run?.includes("collect-release-assets.ts"));
    expect(collect?.run).toContain('--bundle-root "$DESKTOP_BUNDLE_ROOT"');
  });
});

describe("widget extension signing", () => {
  const script = readFileSync(repoPath("desktop", "scripts", "build-widget.sh"), "utf8");
  const workflow = Bun.YAML.parse(
    readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8"),
  ) as {
    jobs?: Record<string, {
      env?: Record<string, string>;
      steps?: Array<{ name?: string; if?: string; run?: string; env?: Record<string, string>; with?: Record<string, string> }>;
    }>;
  };
  const steps = workflow.jobs?.["package-desktop"]?.steps ?? [];
  const indexOfStep = (name: string) => steps.findIndex(step => step.name === name);
  // Located by what a step does, not by what it is called. The first version of this file keyed
  // on step names, and #5339 renamed the certificate import while this branch was open: the
  // rename survived the merge, the assertion did not, and `dev` went red on a test whose subject
  // was still correct.
  const indexOfStepRunning = (fragment: string) =>
    steps.findIndex(step => typeof step.run === "string" && step.run.includes(fragment));

  test("release prepares both Mac architectures and wires only the MSI metadata override", () => {
    const rust = steps.find(step => step.name === "Setup Rust");
    expect(rust?.with?.targets).toContain("aarch64-apple-darwin,x86_64-apple-darwin");
    expect(rust?.with?.targets).toContain("runner.os == 'macOS'");
    const sidecars = steps.find(step => step.name === "Prepare macOS sidecars");
    expect(sidecars?.run).toContain("lipo -create desktop/src-tauri/binaries/ocx-aarch64-apple-darwin");
    expect(sidecars?.run).toContain("-output desktop/src-tauri/binaries/ocx-universal-apple-darwin");
    expect(sidecars?.run).toContain("lipo desktop/src-tauri/binaries/ocx-universal-apple-darwin -verify_arch arm64 x86_64");
    const prepare = steps.find(step => step.name === "Prepare Windows installer version");
    expect(prepare?.if).toBe("runner.os == 'Windows'");
    expect(prepare?.env?.RELEASE_VERSION).toBe("${{ needs.validate-dispatch.outputs.version }}");
    expect(prepare?.run).toContain('windows-installer-config.ts "$RELEASE_VERSION" "$RUNNER_TEMP/opencodex-msi.json"');
    const build = steps.find(step => step.name === "Build desktop bundles");
    expect(build?.run).toContain("--config");
    expect(build?.run).toContain("format('{0}/opencodex-msi.json', runner.temp)");
    expect(build?.run).toContain("runner.os == 'Windows'");
    expect(indexOfStep("Prepare Windows installer version")).toBeLessThan(indexOfStep("Build desktop bundles"));
  });

  test("Linux verifies the packaged CLI before collecting release assets", () => {
    const preserve = steps.find(step => step.name === "Preserve the compiled Linux sidecar");
    const verify = steps.find(step => step.name === "Verify the packaged Linux sidecar");
    expect(preserve?.if).toBe("runner.os == 'Linux'");
    expect(preserve?.run).toContain("PATCHELF=$GITHUB_WORKSPACE/desktop/scripts/appimage-patchelf.py");
    expect(verify?.if).toBe("runner.os == 'Linux'");
    // The Linux AppImage is built in its own Cargo target and staged read-only; the verifier runs
    // after that staging, against the staged copy, and before any asset is collected.
    expect(verify?.run).toBe('bash desktop/scripts/verify-linux-sidecar.sh "$DESKTOP_BUNDLE_ROOT/appimage"');
    expect(indexOfStep(preserve!.name!)).toBeLessThan(indexOfStep("Build Linux AppImage bundle"));
    expect(indexOfStep(verify!.name!)).toBeGreaterThan(indexOfStep("Build Linux AppImage bundle"));
    expect(indexOfStep(verify!.name!)).toBeGreaterThan(indexOfStep("Stage isolated Linux release bundles"));
    expect(indexOfStep(verify!.name!)).toBeLessThan(indexOfStep("Rename release assets"));
    expect(steps.find(step => step.name === "Build desktop bundles")?.if).toBe("runner.os != 'Linux'");
  });

  test("the release build hands the widget a signing identity and forbids an ad-hoc fallback", () => {
    const build = steps.find(step => step.name === "Build WidgetKit extension");
    expect(build).toBeDefined();
    expect(build?.env?.MACOS_SIGN_IDENTITY).toContain("APPLE_SIGNING_IDENTITY");
    expect(build?.env?.WIDGET_SIGN_REQUIRED).toContain("DESKTOP_SIGNING_CONFIGURED");
    expect(workflow.jobs?.["package-desktop"]?.env?.DESKTOP_SIGNING_CONFIGURED)
      .toContain("APPLE_CERTIFICATE");
  });

  test("the packaged keyring addons are Developer ID signed before the bundler copies them", () => {
    // Notarization refused 2.73.0-preview.20260930: Resources/keyring/*.node were ad-hoc or
    // unsigned and had no secure timestamp, and Tauri does not sign files under Resources.
    const sign = steps.find(step => step.name === "Sign the packaged keyring addons");
    expect(sign?.if).toBe("runner.os == 'macOS'");
    expect(sign?.env?.MACOS_SIGN_IDENTITY).toContain("APPLE_SIGNING_IDENTITY");
    expect(sign?.run).toContain("desktop/src-tauri/resources/keyring/*.darwin-*.node");
    expect(sign?.run).toContain('codesign --force --timestamp --options runtime --sign "$MACOS_SIGN_IDENTITY"');
    expect(sign?.run).toContain('grep -q "TeamIdentifier=$APPLE_TEAM_ID" <<<"$description"');
    expect(sign?.run).toContain('grep -q "Timestamp=" <<<"$description"');
    // A real release never falls back to unsigned addons; only a dry run may.
    expect(sign?.run).toContain("A real release must sign the packaged keyring addons.");
    expect(indexOfStepRunning("security create-keychain")).toBeLessThan(indexOfStep(sign!.name!));
    expect(indexOfStep("Prepare macOS sidecars")).toBeLessThan(indexOfStep(sign!.name!));
    expect(indexOfStep(sign!.name!)).toBeLessThan(indexOfStep("Build desktop bundles"));
  });

  test("the certificate is importable before the widget is signed and is removed afterwards", () => {
    // codesign resolves an identity through the keychain search list, and Tauri does not build
    // its own keychain until the bundling step, which is after this one.
    const importStep = indexOfStepRunning("security create-keychain");
    const buildStep = indexOfStep("Build WidgetKit extension");
    expect(importStep).toBeGreaterThanOrEqual(0);
    expect(buildStep).toBeGreaterThan(importStep);

    const cleanup = steps[indexOfStepRunning("security delete-keychain")];
    expect(cleanup?.if).toContain("always()");
    // The decoded p12 must not outlive the import, including when a later command fails.
    expect(steps[importStep]?.run).toContain("trap ");
    expect(steps[importStep]?.run).toContain("$certificate");
  });

  test("the script selects binaries by Mach-O magic bytes rather than by name", () => {
    // A suffix filter is what let an unsigned helper through on a sibling project: neither
    // `spawn-helper` nor `macos-trash` has an extension to match, and the submission came back
    // rejected with the containing bundle looking correctly signed.
    expect(script).toContain('file -b "$candidate"');
    expect(script).toContain('*"Mach-O"*');
    expect(script).not.toMatch(/-name\s+['"]\*\.(dylib|node|so)['"]/);
  });

  test("every signature carries the hardened runtime and the build proves it afterwards", () => {
    // Notarization rejects any Mach-O in the bundle without it, and the widget's was omitted.
    expect(script).toContain("--options runtime");
    expect(script).toContain("codesign --verify --deep --strict");
    expect(script).toContain('*"flags="*"runtime"*)');
    // Captured, not piped: under `pipefail` a matcher that exits on its first hit kills codesign
    // with SIGPIPE, and the assertion then fails on the signatures it was written to accept.
    expect(script).toContain('signature_display="$(codesign --display');
  });

  test("a run holding Developer ID material refuses to fall back to an ad-hoc widget", () => {
    expect(script).toContain('elif [[ "${WIDGET_SIGN_REQUIRED:-0}" == "1" ]]; then');
    expect(script).toContain("refusing to ad-hoc sign a release widget");
    // The refusal is resolved before the Swift build so a misconfigured release fails fast.
    expect(script.indexOf("refusing to ad-hoc sign a release widget"))
      .toBeLessThan(script.indexOf("swift build"));
  });
});

describe("widget extension build", () => {
  function setupWidgetFixture(root: string): {
    scriptPath: string;
    binDir: string;
    callsLog: string;
    appexDir: string;
    tmpRoot: string;
  } {
    const binDir = join(root, "bin");
    const appDir = join(root, "app");
    const tauriDir = join(root, "desktop", "src-tauri");
    const scriptsDir = join(root, "desktop", "scripts");
    const tmpRoot = join(root, "tmp");
    const callsLog = join(root, "calls.log");

    mkdirSync(binDir, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    mkdirSync(tauriDir, { recursive: true });
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(tmpRoot, { recursive: true });

    const scriptPath = join(scriptsDir, "build-widget.sh");
    copyFileSync(repoPath("desktop", "scripts", "build-widget.sh"), scriptPath);
    copyFileSync(repoPath("app", "Widget-Info.plist"), join(appDir, "Widget-Info.plist"));
    copyFileSync(repoPath("app", "Widget.entitlements"), join(appDir, "Widget.entitlements"));
    writeFileSync(
      join(tauriDir, "tauri.conf.json"),
      JSON.stringify({ version: "2.100.0-preview.1", identifier: "com.opencodex.desktop" }, null, 2),
    );
    writeFileSync(callsLog, "");

    writeFileSync(
      join(binDir, "uname"),
      [
        "#!/usr/bin/env bash",
        'case "${1:-}" in',
        '  -s) echo "Darwin" ;;',
        '  -m) echo "${TEST_HOST_ARCH:-arm64}" ;;',
        '  *) echo "Darwin" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    writeFileSync(
      join(binDir, "swift"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'subcmd="${1:-}"',
        'shift || true',
        'scratch="" cache="" manifest="" config="" arch="" show_bin=0',
        'while [[ $# -gt 0 ]]; do',
        '  case "$1" in',
        '    --scratch-path) scratch="$2"; shift 2 ;;',
        '    --cache-path) cache="$2"; shift 2 ;;',
        '    --manifest-cache) manifest="$2"; shift 2 ;;',
        '    -c) config="$2"; shift 2 ;;',
        '    --arch) arch="$2"; shift 2 ;;',
        '    --show-bin-path) show_bin=1; shift ;;',
        '    --package-path|--product) shift 2 ;;',
        '    *) shift ;;',
        "  esac",
        "done",
        'if [[ "$subcmd" != "build" ]]; then exit 1; fi',
        'if [[ "$show_bin" == "1" ]]; then',
        '  printf "show-bin-path|%s|%s\\n" "$arch" "$scratch" >> "$TEST_CALLS_LOG"',
        '  if [[ -n "${TEST_CUSTOM_BIN_DIR:-}" ]]; then',
        '    printf "%s/%s\\n" "$TEST_CUSTOM_BIN_DIR" "$arch"',
        "  else",
        '    printf "%s/%s-apple-macosx/%s\\n" "$scratch" "$arch" "$config"',
        "  fi",
        "  exit 0",
        "fi",
        'printf "build|%s|%s|%s|%s|%s\\n" "$arch" "$scratch" "$cache" "$manifest" "$config" >> "$TEST_CALLS_LOG"',
        'if [[ -n "${TEST_CONCURRENCY_DIR:-}" ]]; then',
        '  touch "$TEST_CONCURRENCY_DIR/$arch.started"',
        '  other="x86_64"',
        '  [[ "$arch" == "x86_64" ]] && other="arm64"',
        "  tries=0",
        '  while [[ ! -f "$TEST_CONCURRENCY_DIR/$other.started" ]]; do',
        '    tries=$((tries + 1))',
        '    if [[ "$tries" -gt 150 ]]; then',
        '      echo "concurrent sibling $other did not start" >&2',
        "      exit 1",
        "    fi",
        "    sleep 0.02",
        "  done",
        "fi",
        'if [[ "${TEST_FAIL_ARCH:-}" == "$arch" ]]; then',
        '  echo "simulated $arch compiler error" >&2',
        "  exit 2",
        "fi",
        'if [[ -n "${TEST_SLOW_ARCH:-}" && "${TEST_SLOW_ARCH}" == "$arch" ]]; then',
        "  sleep 0.2",
        "fi",
        'if [[ -n "${TEST_CUSTOM_BIN_DIR:-}" ]]; then',
        '  bin_dir="$TEST_CUSTOM_BIN_DIR/$arch"',
        "else",
        '  bin_dir="$scratch/${arch}-apple-macosx/$config"',
        "fi",
        'mkdir -p "$bin_dir"',
        'printf "#!/bin/sh\\necho %s\\n" "$arch" > "$bin_dir/OpenCodexWidget"',
        'chmod +x "$bin_dir/OpenCodexWidget"',
        'if [[ -n "${TEST_CONCURRENCY_DIR:-}" ]]; then',
        '  touch "$TEST_CONCURRENCY_DIR/$arch.finished"',
        "fi",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    writeFileSync(
      join(binDir, "lipo"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'printf "lipo|%s\\n" "$*" >> "$TEST_CALLS_LOG"',
        'out=""',
        'while [[ $# -gt 0 ]]; do',
        '  if [[ "$1" == "-output" ]]; then out="$2"; shift 2; else shift; fi',
        "done",
        'printf "#!/bin/sh\\necho universal\\n" > "$out"',
        'chmod +x "$out"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    writeFileSync(
      join(binDir, "file"),
      [
        "#!/usr/bin/env bash",
        'echo "Mach-O 64-bit executable"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    writeFileSync(
      join(binDir, "plutil"),
      [
        "#!/usr/bin/env bash",
        'printf "plutil|%s\\n" "$*" >> "$TEST_CALLS_LOG"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    writeFileSync(
      join(binDir, "codesign"),
      [
        "#!/usr/bin/env bash",
        'case "$*" in',
        '  *"--display --verbose=4"*)',
        '    echo "flags=0x10000(runtime)"',
        "    ;;",
        '  *"--verify"*)',
        '    printf "codesign-verify|%s\\n" "$*" >> "$TEST_CALLS_LOG"',
        "    ;;",
        "  *)",
        '    printf "codesign-sign|%s\\n" "$*" >> "$TEST_CALLS_LOG"',
        "    ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    return {
      scriptPath,
      binDir,
      callsLog,
      appexDir: join(tauriDir, "widget", "OpenCodexWidget.appex"),
      tmpRoot,
    };
  }

  test.skipIf(process.platform === "win32")(
    "builds universal slices concurrently into persistent per-arch caches without extra --show-bin-path calls",
    () => {
      const root = temporaryDirectory();
      try {
        const fixture = setupWidgetFixture(root);
        const concurrencyDir = join(root, "concurrency");
        mkdirSync(concurrencyDir, { recursive: true });

        const env = {
          ...process.env,
          PATH: `${fixture.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          TMPDIR: `${fixture.tmpRoot}/`,
          TEST_CALLS_LOG: fixture.callsLog,
          TEST_CONCURRENCY_DIR: concurrencyDir,
        };

        const first = Bun.spawnSync(["bash", fixture.scriptPath], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
        expect(first.exitCode, first.stderr.toString()).toBe(0);
        expect(first.stdout.toString().trim()).toBe(fixture.appexDir);
        expect(existsSync(join(fixture.appexDir, "Contents", "MacOS", "OpenCodexWidget"))).toBe(true);

        const calls = readFileSync(fixture.callsLog, "utf8").trim().split("\n");
        expect(calls.some(line => line.startsWith("show-bin-path|"))).toBe(false);
        expect(calls).toContain(
          `build|arm64|${join(root, "app/.build/widget-cache/release/arm64")}|${join(root, "app/.build/widget-cache/release/arm64/cache")}|local|release`,
        );
        expect(calls).toContain(
          `build|x86_64|${join(root, "app/.build/widget-cache/release/x86_64")}|${join(root, "app/.build/widget-cache/release/x86_64/cache")}|local|release`,
        );
        expect(calls.some(line => line.startsWith("lipo|-create "))).toBe(true);
        expect(calls.some(line => line.includes("-replace CFBundleShortVersionString -string 2.100.0"))).toBe(true);
        expect(calls.some(line => line.includes("-replace CFBundleVersion -string 2.100.0"))).toBe(true);
        expect(calls.some(line => line.startsWith("codesign-verify|"))).toBe(true);

        // Persistent cache stays intact across runs so incremental builds remain warm.
        const sentinel = join(root, "app/.build/widget-cache/release/arm64/sentinel");
        writeFileSync(sentinel, "warm");
        const second = Bun.spawnSync(["bash", fixture.scriptPath], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
        expect(second.exitCode, second.stderr.toString()).toBe(0);
        expect(readFileSync(sentinel, "utf8")).toBe("warm");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "falls back to --show-bin-path when needed and supports single-arch debug builds",
    () => {
      const root = temporaryDirectory();
      try {
        const fixture = setupWidgetFixture(root);
        const customBinDir = join(root, "custom-bins");
        const result = Bun.spawnSync(["bash", fixture.scriptPath], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${fixture.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            TMPDIR: fixture.tmpRoot,
            UNIVERSAL: "0",
            CONFIGURATION: "debug",
            MACOS_SIGN_IDENTITY: "Developer ID Application: Example (TEAM123)",
            TEST_CALLS_LOG: fixture.callsLog,
            TEST_CUSTOM_BIN_DIR: customBinDir,
          },
          stdout: "pipe",
          stderr: "pipe",
        });

        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const calls = readFileSync(fixture.callsLog, "utf8").trim().split("\n");
        expect(calls).toContain(
          `build|arm64|${join(root, "app/.build/widget-cache/debug/arm64")}|${join(root, "app/.build/widget-cache/debug/arm64/cache")}|local|debug`,
        );
        expect(calls).toContain(`show-bin-path|arm64|${join(root, "app/.build/widget-cache/debug/arm64")}`);
        expect(calls.some(line => line.startsWith("lipo|"))).toBe(false);
        expect(calls.some(line => line.includes("Developer ID Application: Example (TEAM123)"))).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "waits for sibling arch completion on failure and leaves existing bundle untouched",
    () => {
      const root = temporaryDirectory();
      try {
        const fixture = setupWidgetFixture(root);
        const concurrencyDir = join(root, "concurrency");
        mkdirSync(concurrencyDir, { recursive: true });
        mkdirSync(fixture.appexDir, { recursive: true });
        const existingSentinel = join(fixture.appexDir, "previous-bundle.txt");
        writeFileSync(existingSentinel, "intact");

        const result = Bun.spawnSync(["bash", fixture.scriptPath], {
          cwd: root,
          env: {
            ...process.env,
            PATH: `${fixture.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            TMPDIR: fixture.tmpRoot,
            TEST_CALLS_LOG: fixture.callsLog,
            TEST_CONCURRENCY_DIR: concurrencyDir,
            TEST_FAIL_ARCH: "x86_64",
            TEST_SLOW_ARCH: "arm64",
          },
          stdout: "pipe",
          stderr: "pipe",
        });

        expect(result.exitCode).not.toBe(0);
        const stderr = result.stderr.toString();
        expect(stderr).toContain("x86_64 Swift build failed");
        expect(stderr).toContain("simulated x86_64 compiler error");
        expect(existsSync(join(concurrencyDir, "arm64.finished"))).toBe(true);
        expect(readFileSync(existingSentinel, "utf8")).toBe("intact");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "rejects invalid CONFIGURATION and unsigned release configuration before invoking swift",
    () => {
      const root = temporaryDirectory();
      try {
        const fixture = setupWidgetFixture(root);
        const baseEnv = {
          ...process.env,
          PATH: `${fixture.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          TMPDIR: fixture.tmpRoot,
          TEST_CALLS_LOG: fixture.callsLog,
        };

        const badConfig = Bun.spawnSync(["bash", fixture.scriptPath], {
          cwd: root,
          env: { ...baseEnv, CONFIGURATION: "../escape" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(badConfig.exitCode).not.toBe(0);
        expect(badConfig.stderr.toString()).toContain("CONFIGURATION must be debug or release");

        const missingIdentity = Bun.spawnSync(["bash", fixture.scriptPath], {
          cwd: root,
          env: { ...baseEnv, WIDGET_SIGN_REQUIRED: "1", MACOS_SIGN_IDENTITY: "" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(missingIdentity.exitCode).not.toBe(0);
        expect(missingIdentity.stderr.toString()).toContain("refusing to ad-hoc sign a release widget");
        expect(readFileSync(fixture.callsLog, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

/**
 * The pre-publication verifier is the authority the verify-release job runs before
 * anything may publish. Its expected set is derived from the real release matrices
 * and the producer tables, its signatures are real Ed25519 fixtures in minisign
 * shape, and the receipt it writes is the one attach-release requires.
 */
describe("release asset verification", () => {
  const VERSION = "2.61.0";

  function writeAsset(dir: string, name: string, payload: Buffer): void {
    const digest = createHash("sha256").update(payload).digest("hex");
    writeFileSync(join(dir, name), payload);
    writeFileSync(join(dir, `${name}.sha256`), `${digest}  ${name}\n`);
  }

  function makeMinisignKeypair(keyIdHex: string): {
    pubkeyText: string;
    keyId: Buffer;
    signPayload: (payload: Buffer, rawBytes?: boolean) => string;
  } {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32);
    const keyId = Buffer.from(keyIdHex, "hex");
    const pubkeyText = `untrusted comment: test public key\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`;
    const signPayload = (payload: Buffer, rawBytes = false): string => {
      const signed = rawBytes ? payload : createHash("blake2b512").update(payload).digest();
      const signature = ed25519Sign(null, signed, privateKey);
      const trusted = "timestamp:1\tfile:original-before-collection.msi";
      const packet = Buffer.concat([Buffer.from("ED"), keyId, signature]).toString("base64");
      const global = ed25519Sign(null, Buffer.concat([signature, Buffer.from(trusted)]), privateKey).toString("base64");
      return Buffer.from(`untrusted comment: test signature\n${packet}\ntrusted comment: ${trusted}\n${global}\n`).toString("base64");
    };
    return { pubkeyText, keyId, signPayload };
  }

  test("accepts the upstream minisign 0.7.3 prehashed vector in Tauri encoding", () => {
    const fixture = JSON.parse(readFileSync(repoPath("tests/fixtures/minisign/prehashed-vector.json"), "utf8")) as {
      payload: string; publicKeyBase64: string; signatureBox: string;
    };
    const dir = temporaryDirectory();
    try {
      const asset = join(dir, "renamed-release.bin");
      const key = parseMinisignPublicKey(`untrusted comment: upstream key\n${fixture.publicKeyBase64}\n`);
      writeFileSync(asset, fixture.payload);
      writeFileSync(`${asset}.sig`, Buffer.from(fixture.signatureBox).toString("base64"));
      expect(() => verifyUpdaterSignature(asset, key)).not.toThrow();
      writeFileSync(asset, "tampered");
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Signature verification failed/);
      writeFileSync(asset, fixture.payload);
      writeFileSync(`${asset}.sig`, Buffer.from(fixture.signatureBox.replace("file:test", "file:changed")).toString("base64"));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Comment signature verification failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("derives the expected set from the real release matrices and producer tables", () => {
    const workflow = readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8");
    const { standaloneTargets: workflowStandalone, desktopTargets } = releaseMatrixTargets(workflow);
    // The workflow matrix and the builder's shared target set must agree exactly.
    expect([...workflowStandalone].sort()).toEqual([...standaloneTargets].sort());
    expect(desktopTargets).toHaveLength(3);

    const expected = expectedReleaseAssets({
      version: VERSION,
      desktopTargets,
      requireSignatures: true,
    });
    for (const name of [
      `ocx-${VERSION}-bun-windows-x64.zip`,
      `ocx-${VERSION}-bun-linux-x64.tar.gz`,
      `ocx-${VERSION}-bun-darwin-arm64.tar.gz.sha256`,
      `OpenCodex-${VERSION}-macos.dmg`,
      `OpenCodex-${VERSION}-macos.app.tar.gz.sig`,
      `OpenCodex-${VERSION}-windows-x64.msi`,
      `OpenCodex-${VERSION}-linux-x86_64.AppImage`,
      `OpenCodex-${VERSION}-linux-amd64.deb`,
    ]) {
      expect(expected).toContain(name);
    }
    // Signature presence follows the updater table exactly: a bundle is signed
    // precisely when platformFiles names it as an updater target, so a new updater
    // target changes this contract by itself rather than needing a hand edit here.
    const updaterSuffixes = new Set(Object.values(platformFiles));
    for (const bundle of desktopTargets.flatMap(target => bundlesByTarget[target]!)) {
      expect(expected).toContain(`OpenCodex-${VERSION}-${bundle.name}`);
      expect(expected.includes(`OpenCodex-${VERSION}-${bundle.name}.sig`))
        .toBe(updaterSuffixes.has(bundle.name));
    }
    expect(expected.some(name => name.includes("/"))).toBe(false);
  });

  test("verifies every recorded checksum and refuses a directory-prefixed record", () => {
    const dir = temporaryDirectory();
    try {
      writeAsset(dir, "ocx-1.0.0-bun-linux-x64.tar.gz", Buffer.from("payload"));
      expect(verifyChecksums(dir)).toBe(1);

      const digest = createHash("sha256").update(Buffer.from("payload")).digest("hex");
      writeFileSync(join(dir, "bad.sha256"), `${digest}  ocx-1.0.0-bun-linux-x64.tar.gz\n`);
      expect(() => verifyChecksums(dir)).toThrow(/must record its own payload/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifies Windows binary checksum records without weakening payload binding", () => {
    const dir = temporaryDirectory();
    const name = "ocx-1.0.0-bun-windows-x64.zip";
    const asset = join(dir, name);
    const checksum = `${asset}.sha256`;
    // Standard sha256sum binary marker observed in release run 35728908862.
    const digest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    try {
      writeFileSync(asset, "");
      for (const newline of ["\n", "\r\n"]) {
        writeFileSync(checksum, `${digest} *${name}${newline}`);
        expect(verifyChecksums(dir)).toBe(1);
      }
      writeFileSync(checksum, `${digest} *different.zip\n`);
      expect(() => verifyChecksums(dir)).toThrow(/must record its own payload/);
      for (const record of [`${digest} ?${name}\n`, `${digest}*${name}\n`, `${digest} *${name}\nextra\n`]) {
        writeFileSync(checksum, record);
        expect(() => verifyChecksums(dir)).toThrow(/Malformed checksum record/);
      }
      writeFileSync(checksum, `${digest} *${name}\n`);
      writeFileSync(asset, "changed");
      expect(() => verifyChecksums(dir)).toThrow(/Checksum mismatch/);
      rmSync(asset);
      expect(() => verifyChecksums(dir)).toThrow(/which is missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects a tampered payload and a missing payload", () => {
    const dir = temporaryDirectory();
    try {
      writeAsset(dir, "ocx-1.0.0-bun-linux-x64.tar.gz", Buffer.from("payload"));
      writeFileSync(join(dir, "ocx-1.0.0-bun-linux-x64.tar.gz"), Buffer.from("tampered"));
      expect(() => verifyChecksums(dir)).toThrow(/Checksum mismatch/);

      rmSync(join(dir, "ocx-1.0.0-bun-linux-x64.tar.gz"));
      expect(() => verifyChecksums(dir)).toThrow(/which is missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verifies updater signatures against the pinned key and refuses lookalikes", () => {
    const dir = temporaryDirectory();
    try {
      const { pubkeyText, signPayload } = makeMinisignKeypair("0123456789abcdef");
      const key = parseMinisignPublicKey(pubkeyText);
      const payload = Buffer.from("signed payload bytes");
      const asset = join(dir, "OpenCodex-1.0.0-macos.app.tar.gz");
      writeFileSync(asset, payload);
      writeFileSync(`${asset}.sig`, signPayload(payload));
      expect(() => verifyUpdaterSignature(asset, key)).not.toThrow();

      writeFileSync(asset, Buffer.from("tampered payload"));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Signature verification failed/);
      writeFileSync(asset, payload);

      const other = makeMinisignKeypair("fedcba9876543210");
      writeFileSync(`${asset}.sig`, other.signPayload(payload));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/not the pinned updater key/);

      const valid = signPayload(payload);
      writeFileSync(`${asset}.sig`, signPayload(payload, true));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Signature verification failed/);
      const lines = Buffer.from(valid, "base64").toString("utf8").trimEnd().split("\n");
      const encode = (box: string[]) => Buffer.from(`${box.join("\n")}\n`).toString("base64");
      const packet = Buffer.from(lines[1]!, "base64");
      packet[10] = packet[10]! ^ 1;
      writeFileSync(`${asset}.sig`, encode([lines[0]!, packet.toString("base64"), lines[2]!, lines[3]!]));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Signature verification failed/);
      packet[10] = packet[10]! ^ 1;
      packet.write("Ed", 0);
      writeFileSync(`${asset}.sig`, encode([lines[0]!, packet.toString("base64"), lines[2]!, lines[3]!]));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Unsupported signature algorithm/);

      writeFileSync(`${asset}.sig`, encode([lines[0]!, lines[1]!, "trusted comment: changed", lines[3]!]));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Comment signature verification failed/);
      writeFileSync(`${asset}.sig`, encode([lines[0]!, lines[1]!, lines[2]!, Buffer.alloc(64).toString("base64")]));
      expect(() => verifyUpdaterSignature(asset, key)).toThrow(/Comment signature verification failed/);
      const sameIdOtherKey = parseMinisignPublicKey(makeMinisignKeypair("0123456789abcdef").pubkeyText);
      writeFileSync(`${asset}.sig`, valid);
      expect(() => verifyUpdaterSignature(asset, sameIdOtherKey)).toThrow(/Signature verification failed/);

      for (const malformed of [valid + "!", encode(lines.slice(0, 3)), encode([...lines, "extra"]),
        encode([lines[0]!, Buffer.alloc(73).toString("base64"), lines[2]!, lines[3]!]),
        encode([lines[0]!, lines[1]!, lines[2]!, Buffer.alloc(65).toString("base64")]),
        Buffer.from([0xff]).toString("base64"),
        Buffer.from(`\uFEFF${lines.join("\n")}`).toString("base64"),
        lines.slice(0, 2).join("\n")]) {
        writeFileSync(`${asset}.sig`, malformed);
        expect(() => verifyUpdaterSignature(asset, key)).toThrow();
      }
      writeFileSync(`${asset}.sig`, encode(["untrusted comment: changed", ...lines.slice(1)]));
      expect(() => verifyUpdaterSignature(asset, key)).not.toThrow();
      writeFileSync(`${asset}.sig`, Buffer.from(`${lines.join("\r\n")}\r\n`).toString("base64"));
      expect(() => verifyUpdaterSignature(asset, key)).not.toThrow();
      writeFileSync(`${asset}.sig`, ` \n${valid}\n`);
      expect(() => verifyUpdaterSignature(asset, key)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runs the full pre-publication verification and writes the receipt", () => {
    const root = temporaryDirectory();
    try {
      const { pubkeyText, signPayload } = makeMinisignKeypair("0123456789abcdef");
      // The verifier reads the matrices and the pinned key from the repo root, so the
      // scratch root gets the real workflow and a conf carrying the fixture key.
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(
        join(root, ".github", "workflows", "release.yml"),
        readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8"),
      );
      mkdirSync(join(root, "desktop", "src-tauri"), { recursive: true });
      writeFileSync(
        join(root, "desktop", "src-tauri", "tauri.conf.json"),
        JSON.stringify({ plugins: { updater: { pubkey: Buffer.from(pubkeyText, "utf8").toString("base64") } } }),
      );

      const dir = join(root, "dist", "release");
      mkdirSync(dir, { recursive: true });
      // The fixture derives from the producer tables — the standalone target module,
      // the bundle table, and the updater platform table — assembled independently
      // of the function under test. Building it with expectedReleaseAssets would
      // hide an omission in the expected set; hand-writing it would go stale the
      // next time a target is added (which is exactly the union failure this test
      // once carried: the deb became an updater target and this oracle missed its
      // signature).
      const desktopTargets = releaseMatrixTargets(
        readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8"),
      ).desktopTargets;
      const produced = [
        ...standaloneTargets.map(target => standaloneArchiveName(VERSION, target)),
        ...desktopTargets.flatMap(target =>
          bundlesByTarget[target]!.map(bundle => `OpenCodex-${VERSION}-${bundle.name}`)),
      ];
      const updaterSuffixes = new Set(Object.values(platformFiles));
      const signed = new Set(
        produced.filter(name => updaterSuffixes.has(name.slice(`OpenCodex-${VERSION}-`.length))),
      );
      for (const name of produced) {
        writeAsset(dir, name, Buffer.from(`payload:${name}`));
        if (signed.has(name)) {
          writeFileSync(join(dir, `${name}.sig`), signPayload(readFileSync(join(dir, name))));
        }
      }

      // The derivation is checked against the oracle, not trusted: the expected set
      // must be exactly the produced payloads plus their companions.
      const expected = expectedReleaseAssets({
        version: VERSION,
        desktopTargets,
        requireSignatures: true,
      });
      const oracle = produced.flatMap(name =>
        signed.has(name) ? [name, `${name}.sha256`, `${name}.sig`] : [name, `${name}.sha256`]);
      expect([...expected].sort()).toEqual([...oracle].sort());

      const receiptPath = join(root, "verification", "receipt.json");
      const manifestPath = join(dir, "latest.json");
      const receipt = verifyReleaseAssets({
        version: VERSION,
        dir,
        repo: "lidge-jun/opencodex",
        sha: "0123456789abcdef0123456789abcdef01234567",
        repoRoot: root,
        manifestOut: manifestPath,
        receiptOut: receiptPath,
        requireSignatures: true,
      });

      expect(receipt.expectedFiles).toBe(expected.length);
      expect(receipt.checksumsVerified)
        .toBe(produced.length);
      expect(receipt.signaturesVerified).toBe(signed.size);
      // Same rule as the signed set: the platform list is the updater table's keys,
      // not a copy of them.
      expect(receipt.manifestPlatforms).toEqual(Object.keys(platformFiles).sort());
      expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toEqual(receipt);

      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        platforms: Record<string, { url: string }>;
      };
      expect(manifest.platforms["linux-x86_64"]!.url)
        .toBe(`https://github.com/lidge-jun/opencodex/releases/download/v${VERSION}/OpenCodex-${VERSION}-linux-x86_64.AppImage`);

      // Anything beyond the expected set is refused rather than published.
      writeFileSync(join(dir, "stray.txt"), "stray");
      expect(() => verifyReleaseAssets({
        version: VERSION,
        dir,
        repo: "lidge-jun/opencodex",
        sha: "0123456789abcdef0123456789abcdef01234567",
        repoRoot: root,
        manifestOut: manifestPath,
        requireSignatures: true,
      })).toThrow(/Unexpected files/);
      rmSync(join(dir, "stray.txt"));

      rmSync(join(dir, `OpenCodex-${VERSION}-windows-x64.msi`));
      expect(() => verifyReleaseAssets({
        version: VERSION,
        dir,
        repo: "lidge-jun/opencodex",
        sha: "0123456789abcdef0123456789abcdef01234567",
        repoRoot: root,
        requireSignatures: true,
      })).toThrow(/Missing expected release assets/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
