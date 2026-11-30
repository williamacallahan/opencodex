import { useT } from "../i18n/shared";
import { Notice } from "../ui";
import { readUsageMetadata } from "../usage-summary-resource";

export function UsageIncompleteNotice({ data }: { data: unknown }) {
  const t = useT();
  const { usageIncomplete, retainedHistory } = readUsageMetadata(data);
  if (!usageIncomplete && !retainedHistory) return null;
  return (
    <>
      {usageIncomplete && <Notice tone="warn">{t("usage.incomplete")}</Notice>}
      {retainedHistory && <Notice tone="warn">{t("usage.retainedHistory", { days: retainedHistory.archiveRetentionDays })}</Notice>}
    </>
  );
}
