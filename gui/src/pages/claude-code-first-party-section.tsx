import ClaudeInterceptStart from "../components/ClaudeInterceptStart";
import { Notice, Switch } from "../ui";
import { useT, type TKey } from "../i18n/shared";
import { selectFirstPartyNotice, type FirstPartyNotice } from "./claude-code-first-party";
import type { ClaudeCodeState } from "./claude-code-types";

const firstPartyNoticeKeys: Record<Exclude<FirstPartyNotice, null>, TKey> = {
  unknown: "claude.firstParty.unknown",
  foreign: "claude.firstParty.foreign",
  local: "claude.firstParty.local",
  residual: "claude.firstParty.residual",
  disabled: "claude.firstParty.disabled",
  routingOff: "claude.firstParty.routingOff",
  stopped: "claude.firstParty.deadProxy",
  broken: "claude.firstParty.brokenProxy",
  notApplied: "claude.firstParty.notApplied",
  shared: "claude.firstParty.shared",
};

/** The first-party switch card plus the intercept starter and every notice that explains its state. */
export function ClaudeCodeFirstPartySection({ apiBase, state, pending, onToggle, onInterceptStarted }: {
  apiBase: string;
  state: ClaudeCodeState;
  pending: boolean;
  onToggle: () => void;
  onInterceptStarted: () => void;
}) {
  const t = useT();
  return (
    <>
      <div className="card claudecode-connection-card">
        <div className="setting-row">
          <div className="setting-label">
            <span className="title" id="claudecode-first-party-label">{t("claude.firstParty.label")}</span>
            <span className="desc">{t("claude.firstParty.desc")}</span>
          </div>
          <Switch
            on={state.cliFirstParty}
            onClick={onToggle}
            disabled={pending}
            label={t("claude.firstParty.aria")}
          />
        </div>
      </div>
      {!state.interceptRunning && <ClaudeInterceptStart apiBase={apiBase} reason={state.interceptReason} port={state.interceptFailurePort} onStarted={onInterceptStarted} />}
      {state.cliFirstParty && (
        <Notice tone="warn">{t("claude.firstParty.risk")}</Notice>
      )}
      {(() => {
        const notice = selectFirstPartyNotice(state);
        const key = notice && firstPartyNoticeKeys[notice];
        return key ? <Notice tone="warn">{t(key)}</Notice> : null;
      })()}
    </>
  );
}

/*
 * The master switch is the last control on the page. It is the same claudeCode.enabled the
 * Claude card on the Connect overview toggles (default on), so turning Claude on there
 * already routes ocx claude through OpenCodex; this row is where you turn it all off. It
 * commits immediately, so it sits outside every section the Save bar owns.
 */
export function ClaudeCodeConnectionRow({ enabled, pending, onToggle }: {
  enabled: boolean;
  pending: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  return (
    <div className="setting-row claudecode-connection-row">
      <div className="setting-label">
        <span className="title" id="claudecode-connection-label">{t("claude.enabledLabel")}</span>
        <span className="desc">{t("claude.subtitle")}</span>
      </div>
      <Switch
        on={enabled}
        onClick={onToggle}
        disabled={pending}
        label={t("claude.toggleAria")}
      />
    </div>
  );
}
