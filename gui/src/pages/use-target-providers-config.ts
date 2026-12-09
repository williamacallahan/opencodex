import { useCallback, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ProvidersConfig } from "./providers-shared";

/** Provider config bound to the target that answered it; a late reply from a previous target is dropped. */
export function useTargetProvidersConfig(target: object, seededConfig: ProvidersConfig | null): {
  config: ProvidersConfig | null;
  setConfig: Dispatch<SetStateAction<ProvidersConfig | null>>;
} {
  // Config belongs to the target that answered it. A late response from the previous
  // target is ignored, and the first paint after a switch never renders the old server's
  // providers under the new server's save callbacks.
  const [configSnapshot, setConfigSnapshot] = useState<{ target: object; config: ProvidersConfig | null }>(
    () => ({ target, config: seededConfig }),
  );
  const config = configSnapshot.target === target ? configSnapshot.config : seededConfig;
  const currentTargetRef = useRef(target);
  useLayoutEffect(() => { currentTargetRef.current = target; }, [target]);
  const setConfig = useCallback<Dispatch<SetStateAction<ProvidersConfig | null>>>((next) => {
    if (currentTargetRef.current !== target) return;
    setConfigSnapshot(current => {
      const base = current.target === target ? current.config : seededConfig;
      return { target, config: typeof next === "function" ? next(base) : next };
    });
  }, [seededConfig, target]);
  return { config, setConfig };
}
