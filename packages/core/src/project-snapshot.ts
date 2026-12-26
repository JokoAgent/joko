import type { AdapterContext } from "./adapter.js";

const reads = ["snapshot_list", "snapshot_read", "snapshot_search", "snapshot_log", "snapshot_show", "snapshot_branches"] as const;
export type SnapshotReadOperation = typeof reads[number];

export type ProjectSnapshotRequest =
  | { readonly kind: "checkout"; readonly callId: string; readonly confirmation?: "task" | "external_read" }
  | { readonly kind: "document"; readonly callId: string; readonly args: Readonly<Record<string, unknown>> }
  | { readonly kind: "query"; readonly callId: string; readonly operation: SnapshotReadOperation;
      readonly args: Readonly<Record<string, unknown>> };

/** A provisional launch has only a pin. Only the exact dispatched user turn
 * gets a callback. Neither is serialized with the native session binding. */
export interface ProjectSnapshotAccess {
  readonly commit: string;
  readonly invoke?: (request: ProjectSnapshotRequest, signal: AbortSignal) => Promise<string>;
}

export function projectSnapshotInstructions(context: AdapterContext): string | undefined {
  const snapshot = context.projectSnapshot;
  if (!snapshot) return undefined;
  if (context.runtimePolicy !== "review_read_only" || context.persistentReadOnly || context.hostedExecution
    || context.target.remoteWorkspace || context.extraDirectories?.length
    || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(snapshot.commit)) {
    throw new Error("A project snapshot requires an isolated local runtime and a pinned Git commit");
  }
  return "The project is pinned to Git commit " + snapshot.commit + ". Files have not been checked out. "
    + "Use joko_project_query to inspect this commit. Do not read the filesystem or parent directories. "
    + "If the request needs edits, a build or tests, call joko_request_worktree and end this turn immediately. "
    + "Joko will continue the same request after preparing an isolated checkout. Do not report completion yet.";
}

export const snapshotQueryName = "joko_project_query";
export const snapshotCheckoutName = "joko_request_worktree";

export function projectSnapshotTools(): {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    additionalProperties: false;
    required: string[];
    properties: Record<string, { type: "string"; enum?: string[]; maxLength?: number }>;
  };
}[] {
  return [
    {
      name: snapshotQueryName,
      description: "Inspect the pinned commit. Encode a JSON object in arguments_json. "
        + "snapshot_list accepts an optional path. snapshot_read requires a relative file path in path. "
        + "snapshot_search takes a literal query and optional path. snapshot_log lists history, snapshot_show lists changes "
        + "against the first parent and snapshot_branches lists containing local branches. Only these last three take "
        + "an optional sha (full lowercase hash of the pin or an ancestor). Use limit and offset to page through results. "
        + "snapshot_document requests explicit approval to attach a document to this task without checking out files. "
        + "Pass format (docx, md or txt), content (plain text or Markdown without links, images or HTML) and optional title. "
        + "The attachment appears in the conversation. Refer to it by file name.",
      inputSchema: {
        type: "object", additionalProperties: false, required: ["operation", "arguments_json"],
        properties: { operation: { type: "string", enum: [...reads, "snapshot_document"] }, arguments_json: { type: "string", maxLength: 16_384 } }
      }
    },
    {
      name: snapshotCheckoutName,
      description: "Request an isolated checkout at the pinned commit for editing, builds or tests. End this turn immediately.",
      inputSchema: { type: "object", additionalProperties: false, properties: {}, required: [] }
    }
  ];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function decode(name: unknown, callId: unknown, input: unknown, confirmCheckout: boolean): ProjectSnapshotRequest | undefined {
  if (typeof callId !== "string" || !callId.trim() || callId.length > 512 || /[\u0000-\u001f\u007f]/u.test(callId)
    || !record(input)) return undefined;
  const keys = Object.keys(input);
  if (name === snapshotCheckoutName) {
    if (!confirmCheckout) return keys.length ? undefined : { kind: "checkout", callId };
    if (!keys.length) return { kind: "checkout", callId, confirmation: "task" };
    const purpose = input["purpose"];
    if (keys.length !== 1 || keys[0] !== "purpose" || purpose !== "task" && purpose !== "external_read") return undefined;
    return { kind: "checkout", callId, confirmation: purpose };
  }
  if (name !== snapshotQueryName || keys.length !== 2 || !keys.includes("operation") || !keys.includes("arguments_json")) return undefined;
  const operation = reads.find(item => item === input["operation"]);
  const text = input["arguments_json"];
  if (typeof text !== "string" || text.length > 16_384) return undefined;
  const args: unknown = JSON.parse(text);
  if (!record(args)) return undefined;
  if (input["operation"] === "snapshot_document") return { kind: "document", callId, args };
  if (operation) return { kind: "query", callId, operation, args };
  return undefined;
}

/** All backends use the same closed request format. Do not surface local
 * paths, transport errors or policy internals to the model on rejection. */
export async function invokeProjectSnapshotTool(
  context: AdapterContext, name: unknown, callId: unknown, input: unknown, cancellation?: AbortSignal, confirmCheckout = false
): Promise<string | undefined> {
  try {
    if (!context.projectSnapshot?.invoke || !projectSnapshotInstructions(context)) return undefined;
    const signal = cancellation ? AbortSignal.any([context.signal, cancellation]) : context.signal;
    if (signal.aborted) return undefined;
    const request = decode(name, callId, input, confirmCheckout);
    if (!request) return undefined;
    const result = await context.projectSnapshot.invoke(request, signal);
    return !signal.aborted && typeof result === "string" ? result : undefined;
  } catch {
    return undefined;
  }
}
