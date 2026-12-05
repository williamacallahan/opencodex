import { describe, test } from "bun:test";

/**
 * Whether this host can hold an archive store at all. The archive is Linux-only by production contract
 * (`archive-binding.ts` requires Linux, a qualified filesystem and a directory sync), file-flock has no Windows
 * backend, and a cutover renames over files a reader holds open, which Windows refuses with EPERM. The fixture
 * below fakes a Linux mount on the host's real filesystem; on a host that cannot hold the store that would be
 * a lie, so it refuses instead and the suites that need it run only where the capability exists. The native
 * refusal contract (`an unsupported platform, an unqualified filesystem, a missing archive and a stale ticket
 * write nothing`) uses no fixture and runs everywhere.
 */
export const archiveHostCapable = process.platform !== "win32";
export class ArchiveHostUnsupportedError extends Error {
  constructor() {
    super(`the usage archive store is not supported on ${process.platform}; its success-path suites run on POSIX hosts only`);
    this.name = "ArchiveHostUnsupportedError";
  }
}
export const trimDescribe = describe.skipIf(!archiveHostCapable);
export const trimTest = test.skipIf(!archiveHostCapable);
