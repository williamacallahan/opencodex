import { useT } from "../i18n/shared";
import { Notice } from "../ui";
import { readUsageMetadata } from "../usage-summary-resource";

export function UsageIncompleteNotice({ data, retention = true }: { data: unknown; retention?: boolean }) {
  const t = useT();
  const { usageIncomplete, retainedHistory: archived } = readUsageMetadata(data);
  const retainedHistory = retention ? archived : undefined;
  if (!usageIncomplete && !retainedHistory) return null;
  return (
    <>
      {usageIncomplete && <Notice tone="warn">{t("usage.incomplete")}</Notice>}
      {retainedHistory && <Notice tone="warn">{t("usage.retainedHistory", { days: retainedHistory.archiveRetentionDays })}</Notice>}
    </>
  );
}
