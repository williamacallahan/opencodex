import type { ReactNode } from "react";
import { useT } from "../i18n/shared";
import type { AccountPoolStrategy } from "../account-pool-strategy";
import { quotaActivationWindows } from "../codex-quota-activation";
import type { CodexAccountPoolController } from "../hooks/useCodexAccountPool";
import type { CodexAutoSwitchController } from "../hooks/useCodexAutoSwitch";
import CodexAuthAdvancedSettings from "./CodexAuthAdvancedSettings";
import CodexAutoSwitchSetting from "./CodexAutoSwitchSetting";
import CodexQuotaAutoRefreshSetting from "./CodexQuotaAutoRefreshSetting";
import type { useCodexQuotaAutoRefresh } from "./use-codex-quota-auto-refresh";

/** The collapsible Advanced settings of the Codex account pool: quota refresh and auto-switch. */
export function CodexAccountPoolAdvanced({
  open, onToggle, accounts, loadState, quota, autoSwitch, poolStrategy, onRetryAutoSwitch, children,
}: {
  open: boolean;
  onToggle: () => void;
  accounts: CodexAccountPoolController["accounts"];
  loadState: CodexAccountPoolController["loadState"];
  quota: ReturnType<typeof useCodexQuotaAutoRefresh>;
  autoSwitch: CodexAutoSwitchController;
  poolStrategy: AccountPoolStrategy | null;
  onRetryAutoSwitch: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  return (
      <CodexAuthAdvancedSettings
        t={t}
        open={open}
        onToggle={onToggle}
      >
        <CodexQuotaAutoRefreshSetting
          windows={quotaActivationWindows(accounts, quota.settings ?? {})}
          ready={quota.settings !== null && loadState === "ready"}
          busy={quota.busy}
          loadError={quota.loadError || loadState === "error"}
          feedback={quota.feedback}
          onToggle={enabled => { void quota.toggle(enabled); }}
          onRetry={quota.retry}
        />
        {poolStrategy !== null && (
          <CodexAutoSwitchSetting
            threshold={autoSwitch.threshold}
            draft={autoSwitch.draft}
            strategy={poolStrategy}
            hydrated={autoSwitch.hydrated}
            saving={autoSwitch.saving}
            loadError={autoSwitch.loadError}
            feedback={autoSwitch.feedback}
            onDraftChange={autoSwitch.setDraft}
            onEditingChange={autoSwitch.setEditing}
            onCommit={autoSwitch.commit}
            onCancel={autoSwitch.cancel}
            onToggle={autoSwitch.toggle}
            onRetry={onRetryAutoSwitch}
          />
        )}
        {children}
      </CodexAuthAdvancedSettings>
  );
}
