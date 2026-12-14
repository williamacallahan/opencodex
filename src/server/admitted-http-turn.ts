import { normalizeMessagesProxyRefusal } from "../lib/messages-error-body";
import { InvalidProviderEgressError } from "../lib/provider-egress";
import { formatErrorResponse } from "../bridge";

export function providerEgressRefusalResponse(error: unknown): Response | undefined {
  return error instanceof InvalidProviderEgressError
    ? formatErrorResponse(502, "upstream_error", "Provider egress configuration prevents this request")
    : undefined;
}
import { withCors, type RequestPolicyView } from "./auth-cors";
import { runAdmittedBodyWork } from "./inbound-body-admission";
import { tryAdmitTurn, type ActiveTurnLease } from "./lifecycle";
import { addFinalRequestLog, hasFinalRequestLog } from "./request-log";
import { sessionLaneIdFromRequest } from "./request-log-conversation";
import { admitHttpWorkflowTurn, workflowDecisionRefusalResponse, type WorkflowRefusalLog } from "./workflow-refusal";
import { thrownRestartCutAnswer, type RestartCutEnvelope } from "./restart-cut-answer";
import { ServerShutdownError } from "../lib/abort";

export interface AdmittedHttpTurnOptions {
  /** Hybrid Messages determines its conversation lane only after reading the model. */
  deferSessionLane?: boolean;
  mapRefusal?: (response: Response) => Response;
  /** The error envelope the matched route speaks, for a forced restart that escapes it. Default OpenAI-shaped. */
  envelope?: RestartCutEnvelope;
  onAdmissionError?: (error: unknown) => Response;
}

export function createAdmittedHttpTurn(
  configuredLimit: () => number | undefined,
  serverBusyResponse: (req: Request, resource: string, policy: RequestPolicyView) => Response,
) {
  return async function runAdmittedHttpTurn(
    req: Request,
    policy: RequestPolicyView,
    work: (lease: ActiveTurnLease) => Promise<Response>,
    refusalLog?: WorkflowRefusalLog,
    options?: AdmittedHttpTurnOptions,
  ): Promise<Response> {
    const map = (response: Response) => options?.mapRefusal ? options.mapRefusal(response) : response;
    const lease = tryAdmitTurn(options?.deferSessionLane ? undefined : sessionLaneIdFromRequest(req.headers), req.signal, refusalLog?.logCtx);
    if (!lease) {
      if (refusalLog?.logCtx.requestMetricsRecorder) {
        refusalLog.logCtx.requestMetricsRecorder.recordFinalRequest({
          protocol: refusalLog.logCtx.metricsProtocol ?? refusalLog.logCtx.inboundProtocol,
          status: 503,
          durationMs: Math.max(0, Date.now() - refusalLog.start),
          failureCause: "local-refusal",
        });
      }
      const response = serverBusyResponse(req, "active turns", policy);
      return options?.mapRefusal ? withCors(map(response), req, policy) : response;
    }
    let workflow: ReturnType<typeof admitHttpWorkflowTurn>;
    try { workflow = admitHttpWorkflowTurn(req.headers); }
    catch (error) { lease.release(); throw error; }
    if (workflow && !workflow.admitted) {
      lease.release();
      return withCors(await normalizeMessagesProxyRefusal(req, map(workflowDecisionRefusalResponse(workflow, undefined, refusalLog))), req, policy);
    }
    if (workflow?.admitted) lease.attach(workflow.lease);
    try {
      const response = await runAdmittedBodyWork(req, policy, configuredLimit(), () => work(lease), refusalLog,
        options?.mapRefusal, options?.onAdmissionError ? error => {
          if (!req.signal.aborted || error !== req.signal.reason) throw error;
          lease.release();
          if (refusalLog) {
            addFinalRequestLog(refusalLog.requestId, refusalLog.start, refusalLog.logCtx, 499, { closeReason: "client_cancel" });
            refusalLog.onLogged?.();
          }
          return withCors(map(options.onAdmissionError!(error)), req, policy);
        } : undefined);
      if (!lease.isTransferred()) lease.release();
      return response;
    } catch (error) {
      lease.release();
      // The backstop for any route: a forced restart that surfaces as a thrown value is the turn's receipt
      // answer in the route's envelope, never an unhandled 500. Unrelated errors fall through unchanged.
      const restartCut = thrownRestartCutAnswer({ error, receipt: lease.dispatchReceipt, callerSignal: req.signal,
        envelope: options?.envelope ?? "openai" });
      if (restartCut) {
        // This wrapper owns the row for a restart that escaped; a route that already wrote one keeps it.
        if (refusalLog && !hasFinalRequestLog(refusalLog.logCtx, refusalLog.requestId)) {
          addFinalRequestLog(refusalLog.requestId, refusalLog.start, refusalLog.logCtx, restartCut.status);
          refusalLog.onLogged?.();
        }
        return withCors(map(restartCut), req, policy);
      }
      // A shutdown the caller's own disconnect outran has no answer to give, but its row is still owed.
      if (error instanceof ServerShutdownError && refusalLog && !hasFinalRequestLog(refusalLog.logCtx, refusalLog.requestId)) {
        addFinalRequestLog(refusalLog.requestId, refusalLog.start, refusalLog.logCtx, req.signal.aborted ? 499 : 502,
          { closeReason: req.signal.aborted ? "client_cancel" : "non_stream" });
        refusalLog.onLogged?.();
      }
      const response = providerEgressRefusalResponse(error);
      if (!response) throw error;
      if (refusalLog) {
        addFinalRequestLog(refusalLog.requestId, refusalLog.start, refusalLog.logCtx, response.status);
        refusalLog.onLogged?.();
      }
      return withCors(map(response), req, policy);
    }
  };
}
