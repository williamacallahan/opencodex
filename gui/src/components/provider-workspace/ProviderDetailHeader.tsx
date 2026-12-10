import { useMemo } from "react";
import { useT } from "../../i18n/shared";
import { IconChevron, IconTrash } from "../../icons";
import { formatProviderDisplayName } from "../../provider-icons";
import { isFreeProvider, type WorkspaceItem } from "../../provider-workspace/catalog";
import { isLocalProvider } from "../../provider-workspace/kind";
import { Switch } from "../../ui";
import { NativeHarnessBadge, ProviderIcon } from "./ProviderRail";

/** Back link, provider identity and the default / remove / enable controls above the detail tabs. */
export default function ProviderDetailHeader({ item, isDefault, onBack, onSetDefault, onRemoveProvider, onSetDisabled, onSetAutoRollover }: {
  item: WorkspaceItem;
  isDefault?: boolean;
  onBack: () => void;
  onSetDefault?: (name: string) => void;
  onRemoveProvider?: (name: string) => void;
  onSetDisabled?: (name: string, disabled: boolean) => void;
  onSetAutoRollover?: (name: string, autoRollover: boolean) => void;
}) {
  const t = useT();
  const isDisabled = item.disabled === true;
  const autoRollover = item.autoRollover !== false;
  const free = useMemo(() => isFreeProvider(item), [item]);
  const local = useMemo(() => isLocalProvider(item), [item]);
  const displayName = formatProviderDisplayName(item.name, t);
  return (
    <>
      <div className="pws-detail-head">
        <button type="button" className="pws-detail-back-link" onClick={onBack}>
          <IconChevron className="pws-detail-back-chevron" aria-hidden="true" />
          {t("pws.allProviders")}
        </button>
      </div>
      <div className="pws-detail-head-main">
        <ProviderIcon name={item.name} adapter={item.adapter} baseUrl={item.baseUrl} cls="pws-detail-icon" />
        <div className="pws-detail-title-wrap">
          <h2 className="pws-detail-title">
            {displayName}
            {displayName !== item.name && <code className="pws-detail-id">{item.name}</code>}
            {local && <span className="pwi-rail-badge pwi-rail-badge--local">{t("modal.badge.local")}</span>}
            {!local && free && <span className="pwi-rail-badge pwi-rail-badge--free">{t("modal.badge.free")}</span>}
            <NativeHarnessBadge harness={item.nativeHarness} t={t} />
          </h2>
        </div>
        <div className="pws-detail-actions">
          {!isDefault && !isDisabled && onSetDefault && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onSetDefault(item.name)}>
              {t("prov.setDefault")}
            </button>
          )}
          {onRemoveProvider && (
            <button
              type="button"
              className="btn btn-ghost btn-sm btn-icon-only"
              onClick={() => onRemoveProvider(item.name)}
              aria-label={t("pws.removeConfirmTitle")}
              title={t("pws.removeConfirmTitle")}
            >
              <IconTrash style={{ width: 15, height: 15 }} aria-hidden="true" />
            </button>
          )}
          {onSetAutoRollover && (
            <div className="pws-detail-toggle" title={t("pws.autoRolloverHint")}>
              <span className="pws-detail-toggle-label">{t("pws.autoRolloverLabel")}</span>
              <Switch
                on={autoRollover}
                onClick={() => onSetAutoRollover(item.name, !autoRollover)}
                label={t("pws.autoRolloverLabel")}
              />
            </div>
          )}
          {onSetDisabled && (
            <div className="pws-detail-toggle">
              <span className="pws-detail-toggle-label">{t("pws.enabledLabel")}</span>
              <Switch
                on={!isDisabled}
                onClick={() => onSetDisabled(item.name, !isDisabled)}
                disabled={isDefault}
                label={t("pws.enabledLabel")}
              />
            </div>
          )}
        </div>
      </div>
    </>
  );
}
