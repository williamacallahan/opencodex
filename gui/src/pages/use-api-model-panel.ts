import { useMemo, useState } from "react";
import { useI18n } from "../i18n/shared";
import { formatProviderDisplayName } from "../provider-icons";
import {
  externalModelId,
  type ExternalModelRow,
  type GatewayInboundProtocol,
} from "../api-access-models";
import type { ApiEndpointInfo, ModelTestResult, ModelTests } from "./api-keys-utils";

/** Model catalog filtering, copy feedback, labels, and the per-protocol request tests. */
export function useApiModelPanel({ models, endpoints, newKey }: {
  models: ExternalModelRow[];
  endpoints: ApiEndpointInfo;
  newKey: string | null;
}) {
  const { t } = useI18n();
  const [modelQuery, setModelQuery] = useState("");
  const [copiedModelId, setCopiedModelId] = useState<string | null>(null);
  const [modelTests, setModelTests] = useState<ModelTests>({});

  const filteredModels = useMemo(() => {
    const query = modelQuery.trim().toLowerCase();
    if (!query) return models;
    return models.filter(model => {
      const id = externalModelId(model).toLowerCase();
      return id.includes(query)
        || model.displayName.toLowerCase().includes(query)
        || model.provider.toLowerCase().includes(query);
    });
  }, [modelQuery, models]);

  const copyModelId = async (modelId: string) => {
    try {
      await navigator.clipboard.writeText(modelId);
      setCopiedModelId(modelId);
      window.setTimeout(() => setCopiedModelId(current => (current === modelId ? null : current)), 2000);
    } catch {
      /* clipboard unavailable */
    }
  };

  const sourceLabel = (model: ExternalModelRow): string => {
    if (model.native) return t("api.sourceNative");
    if (model.provider === "combo") return t("api.sourceCombo");
    if (model.custom) return t("api.sourceCustom");
    return formatProviderDisplayName(model.provider, t);
  };

  const protocolLabel = (protocol: GatewayInboundProtocol): string => {
    if (protocol === "responses") return t("api.protocolResponses");
    if (protocol === "messages") return t("api.protocolMessages");
    return t("api.protocolChatCompletions");
  };

  /** Each protocol speaks its own wire; a chat body sent to Responses proves
   *  nothing about Responses. */
  const modelTestRequest = (protocol: GatewayInboundProtocol, modelId: string): { url: string; body: unknown } => {
    if (protocol === "responses") {
      return { url: endpoints.responses, body: { model: modelId, input: "ping", max_output_tokens: 1, stream: false } };
    }
    if (protocol === "messages") {
      return { url: endpoints.messages, body: { model: modelId, max_tokens: 1, messages: [{ role: "user", content: "ping" }] } };
    }
    return { url: endpoints.chatCompletions, body: { model: modelId, messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false } };
  };

  const setModelTest = (modelId: string, protocol: GatewayInboundProtocol, result: ModelTestResult) =>
    setModelTests(current => ({ ...current, [modelId]: { ...current[modelId], [protocol]: result } }));

  const testModel = async (model: ExternalModelRow, protocol: GatewayInboundProtocol) => {
    // Without a key the request would ride the loopback bypass and pass whether
    // or not the key works — which is the one thing this button should prove.
    if (!newKey) return;
    const modelId = externalModelId(model);
    const request = modelTestRequest(protocol, modelId);
    setModelTest(modelId, protocol, { state: "testing" });
    try {
      const res = await fetch(request.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // The one header every data-plane endpoint accepts, so a pass here
          // means something on a remote bind too.
          "x-opencodex-api-key": newKey,
        },
        body: JSON.stringify(request.body),
      });
      if (!res.ok) {
        const detail = await res.text();
        setModelTest(modelId, protocol, { state: "error", detail: detail.slice(0, 160) || String(res.status) });
        return;
      }
      setModelTest(modelId, protocol, { state: "ok" });
    } catch (error) {
      setModelTest(modelId, protocol, {
        state: "error",
        detail: error instanceof Error ? error.message : t("api.testFailed"),
      });
    }
  };

  return {
    modelQuery, setModelQuery, copiedModelId, modelTests, filteredModels,
    copyModelId, testModel, sourceLabel, protocolLabel,
  };
}
