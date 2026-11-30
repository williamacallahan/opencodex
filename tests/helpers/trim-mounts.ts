import type { MountRecord } from "../../src/usage/archive-binding";

export const HOME_MOUNT: MountRecord = { root: "/vol/home", source: "/dev/test", fsType: "ext4" };
export const ARCHIVE_MOUNT: MountRecord = { root: "/vol/archive", source: "/dev/test", fsType: "ext4" };
