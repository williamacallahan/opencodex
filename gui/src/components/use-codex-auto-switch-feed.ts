import { useEffect } from "react";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import type { CodexAutoSwitchController } from "../hooks/useCodexAutoSwitch";

/**
 * Feeds the pool controller's /active reads into the auto-switch threshold controller.
 * The controller owns loading and polling; this only forwards its observations.
 */
export function useCodexAutoSwitchFeed(
  controller: Pick<CodexAccountPoolController, "subscribeLoadObserver" | "readLastThreshold">,
  autoSwitch: Pick<CodexAutoSwitchController, "beginServerRead" | "acceptServerRead" | "rejectServerRead" | "hydrateServerValue">,
) {
  const { subscribeLoadObserver, readLastThreshold } = controller;
  const { beginServerRead, acceptServerRead, rejectServerRead, hydrateServerValue } = autoSwitch;

  // Depend on the stable subscribe callback, not the controller object: the hook
  // returns a fresh object every render, which would resubscribe on every render.
  useEffect(() => subscribeLoadObserver({
    beginActiveRead: beginServerRead,
    acceptActiveRead: acceptServerRead,
    rejectActiveRead: rejectServerRead,
  }), [subscribeLoadObserver, beginServerRead, acceptServerRead, rejectServerRead]);

  // Seed from a value an earlier load already fetched. Tabs mount and unmount their
  // panels, so a panel appearing after that load would otherwise show "Loading" until
  // the next poll. Hydration applies only while uninitialized, so it cannot disturb a
  // draft or a pending save.
  useEffect(() => {
    const cached = readLastThreshold();
    if (cached !== undefined) hydrateServerValue(cached);
  }, [readLastThreshold, hydrateServerValue]);
}
