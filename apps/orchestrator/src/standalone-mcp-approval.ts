import { createInterface } from "node:readline";
import { toJson } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type { StandaloneTaskConnection } from "./standalone-task-connection.js";

type Choice = "allow" | "deny";
export type StandaloneMcpPrompt = (request: string, choices: readonly Choice[], signal: AbortSignal) => Promise<Choice | undefined>;

/** Leave stdout available for the machine-readable receipt. Piped stdin is read only after explicit --interactive. */
export const terminalMcpPrompt: StandaloneMcpPrompt = async (request, choices, signal) => {
  const lines = createInterface({ input: process.stdin, signal });
  try {
    process.stderr.write("MCP permission request\n" + request + "\nType " + choices.join(" or ") + " for this call: ");
    for await (const line of lines) {
      const answer = line.trim();
      if (choices.some(choice => choice === answer)) return answer as Choice;
      process.stderr.write("Type " + choices.join(" or ") + " for this call: ");
    }
    signal.throwIfAborted();
  } finally { lines.close(); }
};

export async function resolveStandaloneMcpPermission(connection: StandaloneTaskConnection,
  scope: { sessionId: string; backendId: string; targetId: string }, run: contract.Run,
  tools: ReadonlyMap<string, { serverId: string; toolName: string }>, prompt: StandaloneMcpPrompt | undefined, signal: AbortSignal,
  redact: (text: string) => string) {
  if (!run.activeAttemptId || run.sessionId !== scope.sessionId) return;
  const { interactions } = await createClient(contract.InteractionService, connection.transport).listInteractions({ sessionId: scope.sessionId,
    runId: run.runId, kind: contract.InteractionKind.PERMISSION, state: contract.InteractionState.PENDING }, { ...connection.options, signal });
  let owned = false;
  for (const item of interactions) {
    if (item.sessionId !== scope.sessionId || item.targetId !== scope.targetId || item.backendId !== scope.backendId || item.runId !== run.runId
      || item.attemptId !== run.activeAttemptId || !item.generation || item.state !== contract.InteractionState.PENDING || item.request.case !== "permission") continue;
    owned = true;
    const request = item.request.value, subject = request.subject?.kind;
    if (request.activeMode !== contract.PermissionMode.ASK || (subject?.case !== "mcp" && subject?.case !== "customTool")) continue;
    const name = subject.case === "mcp" ? "mcp__" + subject.value.serverId + "__" + subject.value.toolName : subject.value.toolId;
    const tool = tools.get(name);
    if (!tool || subject.case === "mcp" && (tool.serverId !== subject.value.serverId || tool.toolName !== subject.value.toolName)) continue;
    const choices: Choice[] = [];
    if (request.allowedDecisions.includes(contract.PermissionDecisionKind.ALLOW_ONCE)) choices.push("allow");
    if (request.allowedDecisions.includes(contract.PermissionDecisionKind.DENY_ONCE)) choices.push("deny");
    if (!choices.length || !prompt) return false;
    const display = redact(JSON.stringify({ ...tool, sessionId: scope.sessionId, runId: run.runId, attemptId: item.attemptId,
      title: request.title, details: request.explanation, arguments: subject.value.arguments.map(value => toJson(contract.DisplayArgumentSchema, value)) }, null, 2));
    const answer = await prompt(display, choices, signal);
    if (!answer || !choices.includes(answer)) return false;
    const resolved = await connection.submit({ payload: { case: "resolveInteraction", value: { interactionId: item.interactionId, interactionGeneration: item.generation,
      resolution: { decision: { case: "permission", value: { decision: answer === "allow" ? contract.PermissionDecisionKind.ALLOW_ONCE : contract.PermissionDecisionKind.DENY_ONCE } } } } } }, signal);
    return resolved?.case === "interaction" && resolved.value.interactionId === item.interactionId && resolved.value.state === contract.InteractionState.RESOLVED;
  }
  return owned ? false : undefined;
}
