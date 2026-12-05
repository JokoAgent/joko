import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { BackgroundTaskOutputSchema, BackgroundTaskOutputState, type BackgroundTaskOutput } from "@joko/contracts";
import type { SessionHost } from "./session-host.js";

/** The native owner supplies the registered output source. Neither ordinary
 * clients nor task guests can submit a filesystem location. */
export async function readTaskBackgroundOutput(host: SessionHost, sessionId: string, backgroundTaskId: string,
  maximumBytes = 16_384, assertCurrent: () => void = () => undefined, signal?: AbortSignal,
  visible?: () => boolean): Promise<BackgroundTaskOutput> {
  if (!sessionId || !backgroundTaskId || sessionId.length > 512 || backgroundTaskId.length > 512
    || /[\u0000-\u001f\u007f]/u.test(sessionId + backgroundTaskId)
    || !Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 262_144) {
    throw new ConnectError("The background output request is invalid.", Code.InvalidArgument);
  }
  assertCurrent(); signal?.throwIfAborted();
  const unavailable = () => create(BackgroundTaskOutputSchema, { sessionId, backgroundTaskId,
    state: BackgroundTaskOutputState.UNAVAILABLE, capturedAtMs: BigInt(Date.now()) });
  if (visible && !visible()) return unavailable();
  const result = await host.getBackgroundTaskOutput(sessionId, backgroundTaskId, maximumBytes, { signal, assertCurrent });
  assertCurrent(); signal?.throwIfAborted();
  if (visible && !visible()) return unavailable();
  if (result.status === "available" && Buffer.byteLength(result.text, "utf8") > maximumBytes + 3
    || !Number.isSafeInteger(result.totalBytes) || result.totalBytes < 0
    || !Number.isSafeInteger(result.capturedAtMs) || result.capturedAtMs < 0
    || result.modifiedAtMs !== undefined && (!Number.isSafeInteger(result.modifiedAtMs) || result.modifiedAtMs < 0)
    || result.workflow !== undefined && Buffer.byteLength(JSON.stringify(result.workflow), "utf8") > maximumBytes) {
    throw new ConnectError("The native background output observation is invalid.", Code.FailedPrecondition);
  }
  return create(BackgroundTaskOutputSchema, { sessionId, backgroundTaskId,
    state: result.status === "available" ? BackgroundTaskOutputState.AVAILABLE
      : result.status === "unavailable" ? BackgroundTaskOutputState.UNAVAILABLE : BackgroundTaskOutputState.FAILED,
    text: result.status === "available" ? result.text : "", totalBytes: BigInt(result.totalBytes),
    ...(result.status !== "available" || result.workflow === undefined ? {} : { workflow: {
      ...result.workflow,
      agentCount: result.workflow.agentCount === undefined ? undefined : BigInt(result.workflow.agentCount),
      totalTokens: result.workflow.totalTokens === undefined ? undefined : BigInt(result.workflow.totalTokens),
      totalToolCalls: result.workflow.totalToolCalls === undefined ? undefined : BigInt(result.workflow.totalToolCalls),
      durationMs: result.workflow.durationMs === undefined ? undefined : BigInt(result.workflow.durationMs),
      phases: result.workflow.phases.map(phase => ({ ...phase })),
      agents: result.workflow.agents.map(agent => ({ ...agent,
        durationMs: agent.durationMs === undefined ? undefined : BigInt(agent.durationMs) })), logs: [...result.workflow.logs]
    } }),
    truncated: result.status === "available" && result.truncated, capturedAtMs: BigInt(result.capturedAtMs),
    ...(result.modifiedAtMs === undefined ? {} : { modifiedAtMs: BigInt(result.modifiedAtMs) }) });
}
