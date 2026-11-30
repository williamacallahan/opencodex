import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dirname } from "node:path";
import { createTempHome, type TempHome } from "../helpers/temp-home";

// Install the fs wrappers before importing either publisher or rename helper.
const native = { ...fs };
const nativePromises = { ...fsPromises };
const descriptors = new Map<number, string>();
let target = "";
let failure: "temp" | "directory" | null = null;
let events: string[] = [];
function recordFsync(path: string) {
  const stage = path.startsWith(target + ".ocx.") ? "temp" : path === dirname(target) ? "directory" : null;
  if (stage) events.push("fsync:" + stage);
  if (stage && failure === stage) throw new Error("fixture fsync failure");
}
mock.module("node:fs", () => ({
  ...native,
  openSync: (...args: Parameters<typeof fs.openSync>) => {
    const descriptor = native.openSync(...args);
    descriptors.set(descriptor, String(args[0])); return descriptor;
  },
  closeSync: (descriptor: number) => { descriptors.delete(descriptor); native.closeSync(descriptor); },
  fsyncSync: (descriptor: number) => {
    recordFsync(descriptors.get(descriptor) ?? "");
    native.fsyncSync(descriptor);
  },
  renameSync: (source: fs.PathLike, destination: fs.PathLike) => {
    if (String(destination) === target) events.push("rename");
    native.renameSync(source, destination);
  },
}));
mock.module("node:fs/promises", () => ({
  ...nativePromises,
  open: async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await nativePromises.open(...args);
    const openedPath = String(args[0]);
    const originalSync = handle.sync.bind(handle);
    handle.sync = async () => {
      recordFsync(openedPath);
      return await originalSync();
    };
    return handle;
  },
  rename: async (source: fs.PathLike, destination: fs.PathLike) => {
    if (String(destination) === target) events.push("rename");
    await nativePromises.rename(source, destination);
  },
}));
const { atomicWriteFileNoFollowStreamed } = await import("../../src/config/atomic-write");
const { getCredential, saveCredential } = await import("../../src/oauth/store");
let home: TempHome;
beforeEach(() => {
  home = createTempHome("ocx-nofollow-streamed-");
  target = home.path("dashboard-sessions.json"); failure = null; events = [];
  native.writeFileSync(target, "previous");
});
afterEach(() => { failure = null; home.remove(); });
afterAll(() => { mock.restore(); });
function publish() {
  atomicWriteFileNoFollowStreamed(target, descriptor => native.writeFileSync(descriptor, "replacement"));
}

test("content fsync precedes publication, followed by best-effort directory fsync", () => {
  publish();
  expect(native.readFileSync(target, "utf8")).toBe("replacement");
  expect(events).toEqual(process.platform === "win32" ? ["fsync:temp", "rename"] : ["fsync:temp", "rename", "fsync:directory"]);
});

test("temp fsync failure prevents rename and removes the unpublished temporary file", () => {
  failure = "temp";
  expect(publish).toThrow("fixture fsync failure");
  expect(events).toEqual(["fsync:temp"]);
  expect(native.readFileSync(target, "utf8")).toBe("previous");
  expect(native.readdirSync(home.root).filter(name => name.includes(".ocx.") && name.endsWith(".tmp"))).toEqual([]);
});

test.skipIf(process.platform === "win32")("directory fsync failure still reports a successful publication", () => {
  failure = "directory"; publish();
  expect(events).toEqual(["fsync:temp", "rename", "fsync:directory"]);
  expect(native.readFileSync(target, "utf8")).toBe("replacement");
});

test.skipIf(process.platform === "win32")("a symlinked final entry is replaced without following its target", () => {
  const other = home.path("other.json"); native.writeFileSync(other, "untouched");
  native.unlinkSync(target); native.symlinkSync(other, target);
  publish();
  expect(native.lstatSync(target).isSymbolicLink()).toBe(false);
  expect(native.readFileSync(target, "utf8")).toBe("replacement");
  expect(native.readFileSync(other, "utf8")).toBe("untouched");
});

test("OAuth account saves flush credential bytes before publication", async () => {
  target = home.path("auth.json");
  await saveCredential("cursor", { access: "old", refresh: "old", expires: 1 });
  events = [];
  await saveCredential("cursor", { access: "new", refresh: "new", expires: 2 });
  expect(getCredential("cursor")?.access).toBe("new");
  expect(events).toEqual(process.platform === "win32" ? ["fsync:temp", "rename"] : ["fsync:temp", "rename", "fsync:directory"]);
});

test("a failed OAuth content flush leaves the prior account credentials intact", async () => {
  target = home.path("auth.json");
  await saveCredential("cursor", { access: "old", refresh: "old", expires: 1 });
  events = []; failure = "temp";
  await expect(saveCredential("cursor", { access: "new", refresh: "new", expires: 2 })).rejects.toThrow("fixture fsync failure");
  expect(events).toEqual(["fsync:temp"]);
  expect(getCredential("cursor")?.access).toBe("old");
});
