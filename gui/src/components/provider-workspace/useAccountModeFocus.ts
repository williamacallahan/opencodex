import { useEffect, useRef } from "react";

/**
 * Brings the Codex account mode field into view and focuses it when a non-zero token arrives
 * (the Codex Auth mode badge, #8501), then reports the request as handled.
 */
export function useAccountModeFocus(accountModeFocusToken: number, onAccountModeFocused?: () => void) {
  const accountModeFieldRef = useRef<HTMLLabelElement>(null);
  // Starts at 0 so a deep link that mounts this form together with the Settings tab still focuses.
  const handledAccountModeFocusRef = useRef(0);
  useEffect(() => {
    if (!accountModeFocusToken || accountModeFocusToken === handledAccountModeFocusRef.current) return;
    handledAccountModeFocusRef.current = accountModeFocusToken;
    const field = accountModeFieldRef.current;
    if (field) {
      field.scrollIntoView?.({ block: "center" });
      // The trigger is disabled while a save or mode change runs; the field still takes focus.
      const trigger = field.querySelector<HTMLButtonElement>("#pws-codex-account-mode");
      if (trigger && !trigger.disabled) trigger.focus();
      else field.focus();
    }
    onAccountModeFocused?.();
  }, [accountModeFocusToken, onAccountModeFocused]);
  return accountModeFieldRef;
}
