import { spyOn } from "bun:test";
import { isAbsolute, relative, sep } from "node:path";
import * as acl from "../../src/lib/windows-owner-acl";

// These fixtures already fake the ACL writer: a real read cannot verify its synthetic write.
// Decline only single-directory probes in this private tree. Keep actual file, mixed-policy,
// and out-of-tree checks, and let the caller exercise its ordinary hardening path.
export function stubFixtureDirectoryAcl(root: string): () => void {
  const fixtureDirectory = (entries: readonly acl.WindowsPrivateEntry[]) => {
    if (entries.length !== 1 || !entries[0]!.directory) return false;
    const child = relative(root, entries[0]!.path);
    return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
  };
  const read = acl.verifyWindowsPrivateEntries;
  const readAsync = acl.verifyWindowsPrivateEntriesAsync;
  const sync = spyOn(acl, "verifyWindowsPrivateEntries").mockImplementation((entries, ms) =>
    fixtureDirectory(entries) ? false : read(entries, ms));
  const asyncRead = spyOn(acl, "verifyWindowsPrivateEntriesAsync").mockImplementation((entries, ms) =>
    fixtureDirectory(entries) ? Promise.resolve(false) : readAsync(entries, ms));
  return () => { sync.mockRestore(); asyncRead.mockRestore(); };
}
