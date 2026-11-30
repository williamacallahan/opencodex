// The trim worker with the storage probe the tests use, since a worker thread has its own module state and the test machine is not Linux.
// The worker module only registers its message handler when evaluated, so the probe is set before the first command is handled.
import { join } from "node:path";
import { setArchiveStorageProbeForTests } from "../../src/usage/archive-binding";
import "../../src/usage/ledger-retention-worker";
import { ARCHIVE_MOUNT, HOME_MOUNT } from "./trim-mounts";

const archiveDir = join(process.env.OPENCODEX_HOME!, "usage-archive");
setArchiveStorageProbeForTests({ platform: "linux", mountOf: path => (path === archiveDir ? ARCHIVE_MOUNT : HOME_MOUNT) });
