import { createHash } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { redactSecrets } from "@joko/core";
import { decodeCursorToken, fromProtoEventCursor, toProtoEventCursor } from "./proto-mapper.js";
import type { TaskSharingHomeRemote } from "./task-sharing-home.js";

const pageSize = 20;
const active = new Set([contract.RunState.DISPATCHING, contract.RunState.RUNNING, contract.RunState.WAITING, contract.RunState.RETRYING]);
const invalid = () => new ConnectError("The shared task response does not match the saved membership.", Code.DataLoss);
const invalidCursor = () => new ConnectError("Read the latest shared task progress before continuing.", Code.InvalidArgument);

function progressEvent(event: contract.Event) {
  const part = event.payload?.kind;
  let role: string, value = "";
  switch (part?.case) {
    case "messageCompleted":
      if (part.value.partnerPrivateOrigin) return [];
      if (part.value.role === contract.MessageRole.USER) role = "user";
      else if (part.value.role === contract.MessageRole.ASSISTANT) role = "assistant";
      else return [];
      value = part.value.blocks.map(block => block.content.case === "text" ? block.content.value : "").join("").trim();
      if (!value) return [];
      break;
    case "toolCallStarted":
      role = "tool_use"; value = part.value.toolCall?.toolId ?? ""; break;
    case "toolCallCompleted":
      role = "tool_result"; break;
    case "terminalError":
    case "recoverableError":
      role = "error"; value = part.value.error?.message ?? ""; break;
    case "interactionChanged": {
      const interaction = part.value.interaction;
      if (interaction?.state !== contract.InteractionState.PENDING) return [];
      const request = interaction.request;
      if (request.case === "question") { role = "ask_user"; value = request.value.prompt; }
      else if (request.case === "planReview") { role = "plan_review"; value = request.value.markdown; }
      else return [];
      break;
    }
    default: return [];
  }
  const chars = Array.from(redactSecrets(value));
  const truncated = chars.length > 2000;
  const text = truncated ? chars.slice(0, 999).join("") + "…" + chars.slice(-1000).join("") : chars.join("");
  return [{ role, ...(text ? { text } : {}), ...(truncated ? { truncated } : {}),
    ...(event.occurredAt ? { createdAt: new Date(timestampMs(event.occurredAt)).toISOString() } : {}) }];
}

export async function readSharedTaskProgress(
  remote: TaskSharingHomeRemote, scope: contract.TaskShareScope,
  options: { signal: AbortSignal; headers: { authorization: string } },
  assertCurrent: () => void, before?: string
) {
  const prefix = createHash("sha256").update(toBinary(contract.TaskShareScopeSchema, scope)).digest("base64url") + ".";
  let beforeCursor: contract.EventCursor | undefined;
  if (before) {
    try {
      if (!before.startsWith(prefix)) throw invalidCursor();
      const { sequence, generation } = decodeCursorToken(before.slice(prefix.length));
      beforeCursor = toProtoEventCursor(sequence, generation, Date.now());
    } catch { throw invalidCursor(); }
  }
  assertCurrent();
  const { state } = await remote.guest.getSharedTaskSnapshot({ scope }, options);
  assertCurrent();
  if (!state?.share || !state.member || !state.snapshot || state.share.status !== "active" || state.member.status !== "active") throw invalid();
  contract.assertTaskShareScope(scope, state.share, state.member.memberId, state.member.memberGeneration);
  const { sessions, runs, generation } = state.snapshot;
  if (sessions.length !== 1 || sessions[0]?.sessionId !== scope.sessionId || runs.some(run => run.sessionId !== scope.sessionId)) throw invalid();
  if (beforeCursor && beforeCursor.generation !== generation) throw invalidCursor();
  const request = create(contract.ListSessionTimelineRequestSchema, { sessionId: scope.sessionId, limit: pageSize, beforeCursor });
  const result = await remote.guest.invokeSharedTask({ scope, method: contract.TaskShareMethod.LIST_SESSION_TIMELINE,
    requestBytes: toBinary(contract.ListSessionTimelineRequestSchema, request) }, options);
  assertCurrent();
  const page = fromBinary(contract.ListSessionTimelineResponseSchema, result.responseBytes);
  if (page.events.length > pageSize) throw invalid();
  let last = 0n;
  for (const event of page.events) {
    const current = fromProtoEventCursor(event.cursor);
    if (event.identity?.sessionId !== scope.sessionId || current.generation !== generation || current.sequence <= last
      || beforeCursor && current.sequence >= beforeCursor.sequence) throw invalid();
    last = current.sequence;
  }
  let nextBefore: string | null = null;
  if (page.nextBeforeCursor) {
    const next = fromProtoEventCursor(page.nextBeforeCursor);
    if (next.generation !== generation || next.sequence <= 0n || beforeCursor && next.sequence >= beforeCursor.sequence
      || page.events[0]?.cursor && next.sequence > page.events[0].cursor.sequence) throw invalid();
    nextBefore = prefix + page.nextBeforeCursor.opaqueToken;
  }
  return {
    title: redactSecrets(state.share.title), inTurn: runs.some(run => active.has(run.state)),
    observedAt: new Date().toISOString(), events: page.events.flatMap(progressEvent), nextBefore
  };
}
