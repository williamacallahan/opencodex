/** Text and class helpers for the provider rail row and the workspace panels that echo its status. */
import type { TFn } from "../i18n/shared";
import {
  binProviderStatus,
  usesUnverifiedVertexCredentials,
  type WorkspaceItem,
  type WorkspaceProvider,
} from "./catalog";
import { isSubscriptionCliProvider } from "./subscription-cli";

export function statusLabel(p: WorkspaceProvider, t: TFn): string {
  const s = binProviderStatus(p);
  if (s === "disabled") return t("prov.disabledBadge");
  if (s === "ready") return t("pws.status.ready");
  if (usesUnverifiedVertexCredentials(p)) return t("pws.vertexUnverified");
  if ("activeNeedsReauth" in p && (p as WorkspaceItem).activeNeedsReauth) {
    return t("pws.status.needsAttention");
  }
  return t("pws.status.needsSetup");
}

export function authModeLabel(item: WorkspaceItem, t: TFn): string {
  if (usesUnverifiedVertexCredentials(item)) return t("pws.vertexHostAuth");
  // Configured with authMode "key" (the registry's authKind), but no key is ever used.
  if (isSubscriptionCliProvider(item)) return t("modal.badge.subscriptionCli");
  switch (item.authMode) {
    case "oauth": return t("modal.badge.oauth");
    case "forward": return t("pws.auth.chatgptPassthrough");
    case "local": return t("modal.badge.local");
    case "key": return t("modal.badge.apiKey");
    default: return item.authMode ?? (item.keyOptional ? t("pws.auth.noKey") : t("modal.badge.apiKey"));
  }
}

export function railStatusCls(item: WorkspaceItem): string {
  const s = binProviderStatus(item);
  if (s === "disabled") return "providers-workspace-rail-status providers-workspace-rail-status--inactive";
  if (s === "ready") return "providers-workspace-rail-status providers-workspace-rail-status--active";
  return "providers-workspace-rail-status providers-workspace-rail-status--warning";
}
