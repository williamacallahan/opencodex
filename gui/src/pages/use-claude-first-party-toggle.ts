import { useRef, useState } from "react";
import { useT } from "../i18n/shared";
import { readJsonOrThrow } from "../fetch-json";
import { interceptReasonKey } from "./claude-code-first-party";
import { bumpWriteEpoch, type LiveFields } from "./claude-code-live";
import type { ClaudeCodeState } from "./claude-code-types";

/** The first-party switch: an immediate PUT, serialized so rapid clicks cannot become several writes. */
export function useClaudeFirstPartyToggle({ apiBase, cacheKey, state, setOk, setStatus, applyLive, refresh }: {
  apiBase: string;
  cacheKey: string;
  state: ClaudeCodeState | null;
  setOk: (ok: boolean) => void;
  setStatus: (message: string) => void;
  applyLive: (fields: LiveFields) => void;
  refresh: () => void;
}) {
  const t = useT();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);

  const toggleFirstParty = async () => {
    if (!state || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setStatus("");
    const requested = !state.cliFirstParty;
    try {
      const response = await fetch(`${apiBase}/api/claude-code`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cliFirstParty: requested }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { code?: string; port?: number; bound?: number; configured?: number } | null;
        const refusalKeys = {
          intercept_disabled: "claude.firstParty.refusal.interceptDisabled",
          intercept_unavailable: "claude.firstParty.refusal.interceptUnavailable",
          foreign_env: "claude.firstParty.refusal.foreignEnv",
          ca_unavailable: "claude.firstParty.refusal.caUnavailable",
          unreadable: "claude.firstParty.refusal.unreadable",
          write_failed: "claude.firstParty.refusal.writeFailed",
        } as const;
        const key = payload?.code && payload.code in refusalKeys
          ? refusalKeys[payload.code as keyof typeof refusalKeys]
          : "claude.saveFailed";
        throw new Error(payload?.code && ["disabled", "client_role", "ephemeral_port", "port_in_use", "port_mismatch", "stopped", "failed"].includes(payload.code)
          ? t(interceptReasonKey(payload.code), { port: payload.port ?? "", bound: payload.bound ?? "", configured: payload.configured ?? "" }) : t(key));
      }
      await readJsonOrThrow(response, t("claude.saveFailed"));
      bumpWriteEpoch(cacheKey);
      // The PUT is the commit: show it now. The refresh only updates derived diagnostics
      // (applied state, notices), and its failure must not leave the switch showing the old value.
      applyLive({ cliFirstParty: requested });
      refresh();
    } catch (error) {
      setOk(false);
      setStatus(error instanceof Error && error.message ? error.message : t("claude.networkError"));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  return { pending, toggle: toggleFirstParty };
}
