import { useRef, useState } from "react";
import { targetFetch } from "../../api";
import { useT } from "../../i18n/shared";
import { useRenderTargetCapture } from "../../use-render-target-capture";

const COCKPIT_IMPORT_MAX_BYTES = 256 * 1024;

type CockpitImportResult = {
  importedCount: number;
  updatedCount: number;
  failedCount: number;
  unsupportedCount: number;
};

const COCKPIT_RESULT_KEYS = new Set([
  "totalCount", "importedCount", "updatedCount", "failedCount", "unsupportedCount", "results",
]);
const COCKPIT_RESULT_STATUSES = new Set(["imported", "updated", "failed", "unsupported"]);
const COCKPIT_STATUS_CODES: Record<string, ReadonlySet<string>> = {
  imported: new Set(["imported"]),
  updated: new Set(["updated"]),
  failed: new Set([
    "invalid_record",
    "credential_rejected",
    "identity_mismatch",
    "missing_project",
    "login_kept",
    "persist_failed",
  ]),
  unsupported: new Set(["unsupported_provider", "unsupported_format"]),
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function safeCockpitImportResult(value: unknown): CockpitImportResult | null {
  if (!isPlainObject(value) || Object.keys(value).some(key => !COCKPIT_RESULT_KEYS.has(key))) return null;
  const { totalCount, importedCount, updatedCount, failedCount, unsupportedCount, results } = value;
  if (
    !isSafeCount(totalCount)
    || !isSafeCount(importedCount)
    || !isSafeCount(updatedCount)
    || !isSafeCount(failedCount)
    || !isSafeCount(unsupportedCount)
    || !Array.isArray(results)
    || results.length !== totalCount
    || importedCount + updatedCount + failedCount + unsupportedCount !== totalCount
  ) return null;

  const observed = { imported: 0, updated: 0, failed: 0, unsupported: 0 };
  for (const [index, result] of results.entries()) {
    if (!isPlainObject(result) || Object.keys(result).some(key => !["index", "status", "code"].includes(key))) return null;
    const status = String(result.status);
    const code = String(result.code);
    if (result.index !== index || !COCKPIT_RESULT_STATUSES.has(status)) return null;
    const allowedCodes = COCKPIT_STATUS_CODES[status];
    if (!allowedCodes?.has(code)) return null;
    observed[status as keyof typeof observed] += 1;
  }
  if (
    observed.imported !== importedCount
    || observed.updated !== updatedCount
    || observed.failed !== failedCount
    || observed.unsupported !== unsupportedCount
  ) return null;
  return { importedCount, updatedCount, failedCount, unsupportedCount };
}

/** Antigravity-only: imports accounts from a Cockpit Tools export file. */
export default function CockpitImportControl({ apiBase, targetKey, providerName, onRetryAccounts }: {
  apiBase: string;
  targetKey?: string;
  providerName: string;
  onRetryAccounts?: (provider: string) => void | Promise<void>;
}) {
  const t = useT();
  // This control's render owns the target for its own import action.
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const [importBusy, setImportBusy] = useState(false);
  const [importStatus, setImportStatus] = useState<"idle" | "invalid" | "failed" | "complete">("idle");
  const [importResult, setImportResult] = useState<CockpitImportResult | null>(null);
  const importFileRef = useRef<HTMLInputElement>(null);

  const importCockpitFile = async (file: File | undefined) => {
    if (!file || importBusy) return;
    setImportBusy(true);
    setImportStatus("idle");
    setImportResult(null);
    const capture = renderCapture;
    try {
      if (!file.name.toLowerCase().endsWith(".json") || file.size > COCKPIT_IMPORT_MAX_BYTES) {
        setImportStatus("invalid");
        return;
      }
      let document: unknown;
      try {
        document = JSON.parse(await file.text()) as unknown;
      } catch {
        setImportStatus("invalid");
        return;
      }
      const response = await targetFetch(capture, `${apiBase}/api/oauth/accounts/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", format: "cockpit-tools", document }),
      });
      if (!response.ok) {
        setImportStatus("failed");
        return;
      }
      const result = safeCockpitImportResult(await response.json().catch(() => null));
      if (!result) {
        setImportStatus("failed");
        return;
      }
      setImportResult(result);
      setImportStatus("complete");
      // The validated import is complete independently of the best-effort list refresh.
      // The account-pool owner reports refresh failure through accountLoadState, which
      // remains visible beside this completed import result.
      try {
        await onRetryAccounts?.(providerName);
      } catch {
        /* Preserve the completed import state; accountLoadState owns refresh errors. */
      }
    } catch {
      setImportStatus("failed");
    } finally {
      if (importFileRef.current) importFileRef.current.value = "";
      setImportBusy(false);
    }
  };

  return (
    <div className="pwi-auth-add-key">
      <div>
        <div id="cockpit-import-description" className="pwi-auth-row-secondary">
          {t("pws.cockpitImportDescription")}
        </div>
        <label className="sr-only" htmlFor="cockpit-import-file">{t("pws.cockpitImportFileLabel")}</label>
        <input
          ref={importFileRef}
          id="cockpit-import-file"
          type="file"
          accept="application/json,.json"
          className="sr-only"
          aria-describedby="cockpit-import-description cockpit-import-status"
          disabled={importBusy}
          onChange={event => { void importCockpitFile(event.currentTarget.files?.[0]); }}
        />
      </div>
      <button type="button" className="btn btn-ghost btn-sm" disabled={importBusy}
        onClick={() => importFileRef.current?.click()}>
        {importBusy ? t("pws.cockpitImporting") : t("pws.cockpitImportChooseFile")}
      </button>
      <div id="cockpit-import-status" role="status" aria-live="polite">
        {importStatus === "invalid" && t("pws.cockpitImportInvalid")}
        {importStatus === "failed" && t("pws.cockpitImportFailed")}
        {importStatus === "complete" && importResult && t("pws.cockpitImportComplete", {
          imported: importResult.importedCount,
          updated: importResult.updatedCount,
          failed: importResult.failedCount,
          unsupported: importResult.unsupportedCount,
        })}
      </div>
    </div>
  );
}
