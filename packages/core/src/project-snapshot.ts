import type { AdapterContext } from "./adapter.js";
import { projectFeishuReads, projectGithubReads } from "./project-extension-reads.js";

const reads = ["snapshot_list", "snapshot_read", "snapshot_search", "snapshot_log", "snapshot_show", "snapshot_branches"] as const;
export type SnapshotReadOperation = typeof reads[number];
const businessReads = [
  "browser_status", "browser_read", "memory_search", "memory_read", "contacts_find",
  "contacts_get", "contacts_list", "contacts_stats", "contacts_find_duplicates",
  ...projectGithubReads, ...projectFeishuReads, ...projectFeishuReads.map(name => `xd_${name}` as const)
] as const;
export type ProjectBusinessOperation = typeof businessReads[number];

const documentationHosts = ["docs.github.com", "developer.mozilla.org", "docs.python.org", "react.dev", "nodejs.org", "git-scm.com"];
export function projectDocumentationUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._/-]*$/u.test(value)) return false;
  const parsed = URL.parse(value);
  return parsed?.href === value && documentationHosts.includes(parsed.hostname);
}

export type ProjectSnapshotRequest =
  | { readonly kind: "checkout"; readonly callId: string; readonly confirmation?: "task" | "external_read" }
  | { readonly kind: "document"; readonly callId: string; readonly args: Readonly<Record<string, unknown>> }
  | { readonly kind: "business"; readonly callId: string; readonly operation: ProjectBusinessOperation;
      readonly args: Readonly<Record<string, unknown>> }
  | { readonly kind: "query"; readonly callId: string; readonly operation: SnapshotReadOperation;
      readonly args: Readonly<Record<string, unknown>> };

/** A provisional launch has only a pin. Only the exact dispatched user turn
 * gets a callback. Neither is serialized with the native session binding. */
export interface ProjectSnapshotAccess {
  readonly commit: string;
  readonly invoke?: (request: ProjectSnapshotRequest, signal: AbortSignal) => Promise<string>;
}

const snapshotActions = "edits, builds, local tests or desktop actions explicitly requested by the user";
export function projectCheckoutHint(confirmCheckout: boolean): string {
  const task = "This read-only snapshot cannot operate desktop apps and has limited plugin and web tools. "
    + "Try the approved project queries first for plugin and web reads. ";
  const how = confirmCheckout
    ? "Request user confirmation with joko_request_worktree and {} or purpose task for " + snapshotActions + ". "
      + "Use purpose external_read only for an explicitly requested external read that approved queries cannot perform. "
      + "A blocked command alone does not qualify. Never use task to get around plugin or web restrictions. "
    : "Call joko_request_worktree with {} for " + snapshotActions
      + ", or if the request needs local commands, scripts, plugins or MCP servers. Never retry an empty remote result via checkout. ";
  return task + how + "A file change or commit is optional. Checkout grants no permission to run commands, access the network, "
    + "invoke plugins or control desktop apps. Respect refusals and keep all tool and OS permissions in force.";
}

export function projectSnapshotInstructions(context: AdapterContext, confirmCheckout = false): string | undefined {
  const snapshot = context.projectSnapshot;
  if (!snapshot) return undefined;
  if (context.runtimePolicy !== "review_read_only" || context.persistentReadOnly || context.hostedExecution
    || context.target.remoteWorkspace || context.extraDirectories?.length
    || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(snapshot.commit)) {
    throw new Error("A project snapshot requires an isolated local runtime and a pinned Git commit");
  }
  return "The project is pinned to Git commit " + snapshot.commit + ". Files have not been checked out. "
    + "Use joko_project_query with snapshot_list, snapshot_read and snapshot_search at this commit. "
    + "For local history, changed files and containing branches use snapshot_log, snapshot_show and snapshot_branches. "
    + "Only those history operations accept sha, the full lowercase hash of this commit or an ancestor. "
    + "Do not read the filesystem or parent directories. " + projectCheckoutHint(confirmCheckout)
    + " End this turn immediately after a successful checkout request, without a reply. "
    + "Joko will continue the same request after preparing an isolated checkout. Do not report completion yet.";
}

export const snapshotQueryName = "joko_project_query";
export const snapshotCheckoutName = "joko_request_worktree";

export function projectSnapshotTools(confirmCheckout = false): {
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
        + "The attachment appears in the conversation. Refer to it by file name. "
        + "When enabled, browser_status uses {}, browser_read takes url, optional offset and maxChars. Only HTTPS documentation "
        + "pages on docs.github.com, developer.mozilla.org, docs.python.org, react.dev, nodejs.org and git-scm.com without query or fragment. "
        + "memory_search uses query and optional limit, memory_read uses entry_id. Set scope to project or user. "
        + "contacts_find takes query, contacts_get takes id, contacts_list accepts group_id, status and kind. "
        + "contacts_stats uses {}, contacts_find_duplicates accepts limit. "
        + "With an enabled GitHub plugin, github_info uses {}, github_list_tools accepts query or category. "
        + "Use owner and repo, pr_number, issue_number, org or query as appropriate. "
        + "Feishu and Lark plugins support im_read_messages(container_id), im_search_messages(query), "
        + "docx_read(document_id), docx_read_outline(url_or_document_id), docx_search_blocks(url_or_document_id,keyword), "
        + "wiki_list_spaces(query?), wiki_read(node_id), wiki_list_children(space_id,node_id), sheet_list_sheets(spreadsheet), "
        + "sheet_read_range(spreadsheet,sheet?,range in A1 notation), bitable_list_tables(app_token) and "
        + "bitable_list_fields or bitable_list_records(app_token,table_id). Only use xd_ operations for a legacy plugin. "
        + "No file downloads, outbound messages or changes.",
      inputSchema: {
        type: "object", additionalProperties: false, required: ["operation", "arguments_json"],
        properties: { operation: { type: "string", enum: [...reads, "snapshot_document", ...businessReads] },
          arguments_json: { type: "string", maxLength: 16_384 } }
      }
    },
    {
      name: snapshotCheckoutName,
      description: "Request an isolated checkout at the pinned commit for the same task. " + projectCheckoutHint(confirmCheckout)
        + " End this turn immediately after success.",
      inputSchema: { type: "object", additionalProperties: false, required: [],
        properties: confirmCheckout ? { purpose: { type: "string", enum: ["task", "external_read"] } } : {} }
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
  const business = businessReads.find(item => item === input["operation"]);
  if (business) return { kind: "business", callId, operation: business, args };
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
