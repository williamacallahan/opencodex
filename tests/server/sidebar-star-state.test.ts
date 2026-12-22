import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { escapeDbusAddressValue, ghEnvironment } from "../../src/github/gh-environment";
import {
  spawnGh,
  getStarStatus,
  invalidateStarStatusCache,
  probeStarState,
  resolveTrustedGhExecutable,
  starRepository,
  STAR_REPO,
  type GhResult,
  type StarDeps,
} from "../../src/github/star-state";

describe("trusted gh resolution", () => {
  test("does not search a caller-controlled POSIX PATH", () => {
    const visited: string[] = [];
    const resolved = resolveTrustedGhExecutable("linux", { PATH: "/workspace/untrusted:/tmp/bin" }, candidate => {
      visited.push(candidate);
      return candidate === "/usr/bin/gh";
    });

    expect(resolved).toBe("/usr/bin/gh");
    expect(visited).not.toContain("/workspace/untrusted/gh");
    expect(visited).not.toContain("/tmp/bin/gh");
  });

  test("ignores canonical-shaped hostile Windows environment roots", () => {
    const visited: string[] = [];
    const resolved = resolveTrustedGhExecutable("win32", {
      PATH: "D:\\workspace\\bin",
      ProgramFiles: "D:\\Program Files",
      ProgramW6432: "D:\\Program Files",
      "ProgramFiles(x86)": "D:\\Program Files (x86)",
      USERPROFILE: "D:\\Users\\operator",
      LOCALAPPDATA: "D:\\Users\\operator\\AppData\\Local",
    }, candidate => {
      visited.push(candidate);
      return candidate.startsWith("D:\\");
    });

    expect(resolved).toBeNull();
    expect(visited).toEqual([
      "C:\\Program Files\\GitHub CLI\\gh.exe",
      "C:\\Program Files (x86)\\GitHub CLI\\gh.exe",
    ]);

    expect(resolveTrustedGhExecutable("win32", {}, candidate =>
      candidate === "C:\\Program Files (x86)\\GitHub CLI\\gh.exe",
    )).toBe("C:\\Program Files (x86)\\GitHub CLI\\gh.exe");
  });
});

type GhCall = { args: string[]; timeoutMs: number };

const GH_HOSTNAME = "github.com";

/**
 * Fake `gh` runner. `script` maps a command shape to its result so a test can say
 * "api answered 404" without spawning a process.
 */
function ghDeps(
  script: (args: string[]) => GhResult | null,
  clock: { now: number } = { now: 1_000 },
): StarDeps & { calls: GhCall[] } {
  const calls: GhCall[] = [];
  return {
    calls,
    async runGh(args, timeoutMs) {
      calls.push({ args, timeoutMs });
      const result = script(args);
      if (!result) return null;
      return result;
    },
    nowMs: () => clock.now,
  };
}

afterEach(() => {
  invalidateStarStatusCache();
});

describe("probeStarState", () => {
  test("reports unauthenticated on a single gh api call when gh exits 4 locally or answers 401", async () => {
    const loggedOut = ghDeps(() => ({ status: 4, stdout: "" }));
    expect(await probeStarState(loggedOut)).toBe("unauthenticated");
    expect(loggedOut.calls).toHaveLength(1);
    expect(loggedOut.calls[0].args).toEqual(["api", "-i", "--hostname", GH_HOSTNAME, `/user/starred/${STAR_REPO}`]);

    const unauthorized = ghDeps(() => ({ status: 1, stdout: "HTTP/2.0 401 Unauthorized\r\n\r\n" }));
    expect(await probeStarState(unauthorized)).toBe("unauthenticated");
    expect(unauthorized.calls).toHaveLength(1);
  });

  test("reports unauthenticated when gh is not installed at all", async () => {
    const deps = ghDeps(() => null);
    expect(await probeStarState(deps)).toBe("unauthenticated");
  });

  test("maps 204/0 to starred and 404/non-zero to not-starred", async () => {
    const starred = ghDeps(() => ({ status: 0, stdout: 'HTTP/2.0 204 No Content\r\nETag: "abc"\r\n\r\n' }));
    expect(await probeStarState(starred)).toBe("starred");
    expect(starred.calls[0].args).toEqual(["api", "-i", "--hostname", GH_HOSTNAME, `/user/starred/${STAR_REPO}`]);

    const notStarred = ghDeps(() => ({ status: 1, stdout: "HTTP/2.0 404 Not Found\r\n\r\n" }));
    expect(await probeStarState(notStarred)).toBe("not-starred");
  });

  test("pins every gh call to github.com so a GHES login cannot answer for us", async () => {
    // `gh` honours GH_HOST and enterprise logins; an unpinned call could read or star a
    // same-named repository on the wrong host.
    const deps = ghDeps(() => ({ status: 0 }));
    await probeStarState(deps);
    for (const call of deps.calls) {
      expect(call.args).toContain("--hostname");
      expect(call.args[call.args.indexOf("--hostname") + 1]).toBe(GH_HOSTNAME);
    }
  });
});

describe("getStarStatus caching", () => {
  test("serves a second read from cache instead of spawning gh again", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    expect((await getStarStatus(deps)).state).toBe("starred");
    const afterFirst = deps.calls.length;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(afterFirst);
  });

  test("coalesces concurrent cold reads into one gh probe", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    const [a, b, c] = await Promise.all([getStarStatus(deps), getStarStatus(deps), getStarStatus(deps)]);
    expect([a.state, b.state, c.state]).toEqual(["starred", "starred", "starred"]);
    // Single `gh api -i` probe, once — not three times and no `gh auth status` round trip.
    expect(deps.calls).toHaveLength(1);
  });

  test("re-probes once the TTL has elapsed for not-starred and keeps starred cached longer", async () => {
    const clock = { now: 1_000 };
    const notStarredDeps = ghDeps(() => ({ status: 1, stdout: "HTTP/2.0 404 Not Found\r\n\r\n" }), clock);
    expect((await getStarStatus(notStarredDeps)).state).toBe("not-starred");
    const afterNotStarred = notStarredDeps.calls.length;
    clock.now += 11 * 60_000;
    expect((await getStarStatus(notStarredDeps)).state).toBe("not-starred");
    expect(notStarredDeps.calls.length).toBeGreaterThan(afterNotStarred);

    invalidateStarStatusCache();
    const starredDeps = ghDeps(() => ({ status: 0, stdout: 'HTTP/2.0 204 No Content\r\nETag: "star-1"\r\n\r\n' }), clock);
    expect((await getStarStatus(starredDeps)).state).toBe("starred");
    clock.now += 30 * 60_000;
    expect((await getStarStatus(starredDeps)).state).toBe("starred");
    expect(starredDeps.calls).toHaveLength(1);
    clock.now += 31 * 60_000;
    expect((await getStarStatus(starredDeps)).state).toBe("starred");
    expect(starredDeps.calls).toHaveLength(2);
  });

  test("sends If-None-Match after TTL expiry and refreshes TTL on HTTP 304", async () => {
    const clock = { now: 1_000 };
    let callIndex = 0;
    const deps = ghDeps(() => {
      callIndex += 1;
      if (callIndex === 1) {
        return { status: 0, stdout: 'HTTP/2.0 204 No Content\r\nETag: W/"tag-v1"\r\n\r\n' };
      }
      return { status: 0, stdout: 'HTTP/2.0 304 Not Modified\r\nETag: W/"tag-v2"\r\n\r\n' };
    }, clock);

    expect((await getStarStatus(deps)).state).toBe("starred");
    clock.now += 61 * 60_000;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls[1].args).toEqual([
      "api", "-i", "--hostname", GH_HOSTNAME, "-H", 'If-None-Match: W/"tag-v1"', `/user/starred/${STAR_REPO}`,
    ]);

    // 304 refreshed the TTL, so a read 10 minutes later is still cached.
    clock.now += 10 * 60_000;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(2);

    // Next expiry sends updated ETag W/"tag-v2".
    clock.now += 51 * 60_000;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls[2].args).toContain('If-None-Match: W/"tag-v2"');
  });

  test("backs off on HTTP 403/429 using Retry-After or rate-limit headers and preserves known state", async () => {
    const clock = { now: 100_000 };
    let phase = 0;
    const deps = ghDeps(() => {
      phase += 1;
      if (phase === 1) {
        return { status: 0, stdout: 'HTTP/2.0 204 No Content\r\nETag: "t1"\r\n\r\n' };
      }
      if (phase === 2) {
        return {
          status: 1,
          stdout: "HTTP/2.0 429 Too Many Requests\r\nRetry-After: 180\r\nX-RateLimit-Remaining: 0\r\n\r\n",
        };
      }
      return { status: 0, stdout: 'HTTP/2.0 304 Not Modified\r\nETag: "t1"\r\n\r\n' };
    }, clock);

    expect((await getStarStatus(deps)).state).toBe("starred");
    clock.now += 61 * 60_000;
    // Rate limited on refresh: preserves known "starred" state instead of flipping to unauthenticated.
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(2);

    // Within 180s Retry-After window: skips spawning `gh`.
    clock.now += 120_000;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(2);

    // Past Retry-After window: resumes normal conditional probe.
    clock.now += 61_000;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(3);
  });

  test("a forbidden refresh fails without replacing the prior observation and retries immediately", async () => {
    const clock = { now: 100_000 };
    let phase = 0;
    const deps = ghDeps(() => {
      phase += 1;
      if (phase === 1) return { status: 0, stdout: 'HTTP/2.0 204 No Content\r\nETag: "star-1"\r\n\r\n' };
      if (phase === 2) return { status: 1, stdout: "HTTP/2.0 403 Forbidden\r\nX-RateLimit-Reset: 4600\r\n\r\n" };
      return { status: 0, stdout: "HTTP/2.0 304 Not Modified\r\n\r\n" };
    }, clock);
    expect((await getStarStatus(deps)).state).toBe("starred");
    clock.now += 61 * 60_000;
    await expect(getStarStatus(deps)).rejects.toThrow("GitHub star status read was forbidden");
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls[2].args).toContain('If-None-Match: "star-1"');
  });

  test("exposes the repo slug and URL the sidebar links to", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    const status = await getStarStatus(deps);
    expect(status.repo).toBe(STAR_REPO);
    expect(status.url).toBe(`https://github.com/${STAR_REPO}`);
  });
});

describe("starRepository", () => {
  test("a read in flight during a successful star cannot overwrite the starred result", async () => {
    // Regression: the probe committed its snapshot unconditionally, so a GET that started
    // before the POST landed afterwards and wrote back the pre-star "not-starred".
    let releaseRead: (() => void) | null = null;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let sawStarWrite = false;
    const calls: string[][] = [];
    const deps: StarDeps = {
      async runGh(args) {
        calls.push(args);
        if (args.includes("PUT")) { sawStarWrite = true; return { status: 0 }; }
        // The star READ blocks until the test releases it, and reports the pre-star truth.
        if (!sawStarWrite) await readGate;
        return { status: 1 };
      },
      nowMs: () => 1_000,
    };

    const pendingRead = getStarStatus(deps);
    const write = await starRepository(deps);
    expect(write.ok).toBe(true);

    releaseRead?.();
    await pendingRead;

    expect((await getStarStatus(deps)).state).toBe("starred");
  });

  test("PUTs the star and caches the result so the next read needs no probe", async () => {
    const deps = ghDeps(() => ({ status: 0 }));
    const result = await starRepository(deps);
    expect(result.ok).toBe(true);
    expect(result.status.state).toBe("starred");
    expect(deps.calls.at(-1)?.args).toEqual([
      "api", "-i", "--hostname", GH_HOSTNAME, "-X", "PUT", `/user/starred/${STAR_REPO}`,
    ]);

    const callsAfterWrite = deps.calls.length;
    expect((await getStarStatus(deps)).state).toBe("starred");
    expect(deps.calls).toHaveLength(callsAfterWrite);
  });

  test("reports unauthenticated on single call when gh exits 4 or answers 401", async () => {
    const deps = ghDeps(() => ({ status: 4, stdout: "" }));
    const result = await starRepository(deps);
    expect(result.ok).toBe(false);
    expect(result.status.state).toBe("unauthenticated");
    expect(result.code).toBe("gh_unavailable");
    expect(deps.calls).toHaveLength(1);
  });

  test("reports a fixed code on failure and never forwards gh output", async () => {
    const deps = ghDeps(() => ({ status: 1 }));
    const result = await starRepository(deps);
    expect(result.ok).toBe(false);
    expect(result.status.state).toBe("not-starred");
    expect(result.code).toBe("gh_failed");
    // `gh` stderr names the authenticated account; the result must carry no free text.
    expect(Object.keys(result)).not.toContain("error");

    const callsAfterWrite = deps.calls.length;
    await getStarStatus(deps);
    expect(deps.calls.length).toBeGreaterThan(callsAfterWrite);
  });

  test("preserves cached state on a non-rate-limit 403 failed write", async () => {
    const authDeps = ghDeps((args) =>
      args.includes("PUT")
        ? { status: 1, stdout: "HTTP/2.0 403 Forbidden\r\n\r\n" }
        : { status: 4, stdout: "" },
    );
    invalidateStarStatusCache();
    expect((await getStarStatus(authDeps)).state).toBe("unauthenticated");
    const failedWrite = await starRepository(authDeps);
    expect(failedWrite.ok).toBe(false);
    expect(failedWrite.status.state).toBe("unauthenticated");
  });
});

test("gh environment disables autolaunch only for headless Linux", () => {
  const missing = () => false, present = () => true;
  expect(ghEnvironment({}, "linux", missing).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  expect(ghEnvironment({ DBUS_SESSION_BUS_ADDRESS: "autolaunch:" }, "linux", missing).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/run/user/1" }, "linux", present, 1).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1/bus");
  const customBus = (path: string) => path === "/tmp/rt/bus";
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt" }, "linux", customBus, 1000).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/tmp/rt/bus");
  const oddBus = (path: string) => path === "/tmp/rt,private;x=1/bus";
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt,private;x=1" }, "linux", oddBus, 1000).DBUS_SESSION_BUS_ADDRESS)
    .toBe("unix:path=/tmp/rt%2Cprivate%3Bx%3D1/bus");
  expect(escapeDbusAddressValue("/run/user/1000/bus")).toBe("/run/user/1000/bus");
  expect(escapeDbusAddressValue("/tmp/ä b")).toBe("/tmp/%C3%A4%20b");
  expect(ghEnvironment({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus" }, "linux", missing).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/bus");
  expect(ghEnvironment({}, "darwin", missing).DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  const defaultBus = (path: string) => path === "/run/user/1000/bus";
  expect(ghEnvironment({}, "linux", defaultBus, 1000).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/empty" }, "linux", defaultBus, 1000).DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
  expect(ghEnvironment({}, "linux", defaultBus, 1001).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  expect(ghEnvironment({}, "linux", missing, undefined).DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  const bothBuses = (path: string) => path === "/run/user/1000/bus" || path === "/tmp/rt/bus";
  expect(ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt" }, "linux", bothBuses, 1000).DBUS_SESSION_BUS_ADDRESS)
    .toBe("unix:path=/run/user/1000/bus");
  const session = (text: string) => (path: string) => {
    if (path !== "/run/user/1000/dbus-session") throw new Error("ENOENT");
    return text;
  };
  const recorded = (text: string, exists = missing) =>
    ghEnvironment({ XDG_RUNTIME_DIR: "/tmp/rt" }, "linux", exists, 1000, session(text)).DBUS_SESSION_BUS_ADDRESS;
  const abstractBus = "unix:abstract=/tmp/dbus-E1c73yNqrG,guid=0a1b";
  expect(recorded(`DBUS_SESSION_BUS_ADDRESS=${abstractBus}\n`)).toBe(abstractBus);
  expect(recorded(`DBUS_SESSION_BUS_ADDRESS=${abstractBus}\n`, bothBuses)).toBe("unix:path=/run/user/1000/bus");
  expect(recorded(`DBUS_SESSION_BUS_ADDRESS=${abstractBus}\n`, customBus)).toBe(abstractBus);
  for (const invalid of ["", "DBUS_SESSION_BUS_ADDRESS=\n", "DBUS_SESSION_BUS_ADDRESS=autolaunch:x\n", `OTHER=${abstractBus}\n`]) {
    expect(recorded(invalid)).toBe("disabled:");
  }
});

test("dashboard gh spawn receives its scoped environment", async () => {
  const saved = process.env.DBUS_SESSION_BUS_ADDRESS;
  const savedRuntime = process.env.XDG_RUNTIME_DIR;
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  delete process.env.XDG_RUNTIME_DIR;
  let received: NodeJS.ProcessEnv | undefined;
  const spy = spyOn(Bun, "spawn").mockImplementation(((_args: unknown, options: { env: NodeJS.ProcessEnv }) => {
    received = options.env;
    return { exited: Promise.resolve(1), kill() {} };
  }) as typeof Bun.spawn);
  try {
    expect(await spawnGh(["auth", "status"], 1000, () => "/usr/bin/gh")).toEqual({ status: 1, stdout: "" });
    expect(received?.DBUS_SESSION_BUS_ADDRESS).toBe(ghEnvironment().DBUS_SESSION_BUS_ADDRESS);
    expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  } finally {
    spy.mockRestore();
    if (saved === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS; else process.env.DBUS_SESSION_BUS_ADDRESS = saved;
    if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedRuntime;
  }
});
