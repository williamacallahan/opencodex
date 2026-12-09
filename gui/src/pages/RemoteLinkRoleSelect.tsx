import { useRef, type KeyboardEvent, type ReactElement } from "react";
import { useT, type TKey } from "../i18n/shared";
import type { RemoteLinkStatusWire } from "../remote-link-api";
import { Button } from "@/components/ui-v2/button";
import { Banner } from "../components/v2-startup/primitives";
import { LinkSwitchRow, RoleCard } from "../components/v2-startup/remote-link-parts";
import type { RemoteLinkRole } from "./remote-link-model";

/** Home or Child: the first step of turning remote linking on. */
export default function RemoteLinkRoleSelect({
  role,
  childSelectable,
  standaloneRuntime,
  status,
  joinDeniedKey,
  continueDisabled,
  onRoleChange,
  onTurnOff,
  onOpenSheet,
}: {
  role: RemoteLinkRole;
  childSelectable: boolean;
  standaloneRuntime: boolean;
  status: RemoteLinkStatusWire | null;
  joinDeniedKey: TKey;
  continueDisabled: boolean;
  onRoleChange: (role: RemoteLinkRole) => void;
  onTurnOff: () => void;
  onOpenSheet: () => void;
}): ReactElement {
  const t = useT();
  const roleRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const moveRole = (index: number, key: string) => {
    const next = key === "Home" ? 0 : key === "End" ? 1 : key === "ArrowRight" || key === "ArrowDown" ? (index + 1) % 2 : key === "ArrowLeft" || key === "ArrowUp" ? (index + 1) % 2 : index;
    if (next === 1 && !childSelectable) return;
    if (next === index) return;
    roleRefs.current[next]?.focus();
    onRoleChange(next === 0 ? "home" : "child");
  };
  const onRoleKey = (event: KeyboardEvent<HTMLButtonElement>, index: number, enabled: boolean) => {
    if (enabled && ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) { event.preventDefault(); moveRole(index, event.key); }
  };
  return (
    <section className="remote-link-panel flex min-w-0 flex-col rounded-[12px] bg-surface p-1 ring-1 ring-line" aria-label={t("link.role.title")}>
      <LinkSwitchRow on onToggle={onTurnOff} hint={t("link.role.title")} />
      <div className="flex min-w-0 flex-col gap-4 rounded-[8px] bg-bg p-4 ring-1 ring-line">
        <p className="m-0 max-w-[72ch] text-[13px] leading-5 text-fg-muted">{t("link.role.hint")}</p>
        <div className="grid gap-3 sm:grid-cols-2" role="radiogroup" aria-label={t("link.role.title")}>
          <RoleCard role="home" buttonRef={element => { roleRefs.current[0] = element; }} tabIndex={role === "home" ? 0 : -1} checked={role === "home"}
            onSelect={() => onRoleChange("home")} onKeyDown={event => onRoleKey(event, 0, true)} />
          <RoleCard role="child" buttonRef={element => { roleRefs.current[1] = element; }} tabIndex={childSelectable && role === "child" ? 0 : -1} checked={role === "child"} disabled={!childSelectable}
            onSelect={() => { if (childSelectable) { onRoleChange("child"); onOpenSheet(); } }} onKeyDown={event => onRoleKey(event, 1, childSelectable)} />
        </div>
        {!standaloneRuntime && <Banner tone="warn">{t("remoteLink.childDisabled")}</Banner>}
        {standaloneRuntime && status !== null && !status.joinAvailable && <Banner tone="warn">{t(joinDeniedKey)}</Banner>}
      </div>
      <div className="flex justify-end px-3 py-2.5">
        <Button variant="primary" data-action="continue" disabled={continueDisabled} onClick={onOpenSheet}>
          {role === "child" ? t("remoteLink.findHome.action") : t("link.continue")}
        </Button>
      </div>
    </section>
  );
}
