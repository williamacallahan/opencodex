// Child-only seam: `bun --preload` this before the CLI entry so `ocx status` and `ocx service`
// see a Linux host with a systemd user manager, wherever the suite runs.
import { presentLinuxServiceManager } from "./linux-service-manager-present";

presentLinuxServiceManager();
