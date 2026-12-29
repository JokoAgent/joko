/** Private service authority for a native execution. This is
 * never accepted from a model, a plugin page, a client contract or native text. */
export interface NativeToolAuthorizationRequest {
  readonly toolName: string;
  readonly input: unknown;
  readonly signal: AbortSignal;
}
export interface NativeToolAuthorizationDecision {
  readonly verdict: "default" | "allow" | "block" | "ask";
  readonly reason?: string;
  readonly unavailable?: boolean;
  readonly authorizationRevision?: string;
}
export interface NativeToolAuthorization {
  /** Native engines with unobservable automatic tools must route this turn
   * through their existing approval protocol rather than bypassing the host. */
  readonly required: boolean;
  readonly capture: () => string | undefined;
  /** Current ordered policy, read only by owner-private execution boundaries.
   * The caller must retain the matching capture/assertCurrent revision fence. */
  readonly snapshot?: () => import("./policy.js").PolicySnapshot;
  /** Current authored Queue/answer projection, excluding native inherited
   * history, service messages, pasted/quoted data and reference bodies. */
  readonly readOwnerUserInstructions?: () => readonly string[];
  /** A service-registered background task retains this exact original dispatch.
   * The caller must separately fence its private native runner occurrence. */
  readonly forBackgroundTask?: (taskId: string) => NativeToolAuthorization;
  readonly assertCurrent: (expectedRevision?: string) => void;
  readonly review: (request: NativeToolAuthorizationRequest) => Promise<NativeToolAuthorizationDecision>;
}

export const CONTACT_TOOL_PROVIDER_ID = "joko_contacts";
export const READ_ONLY_CONTACT_TOOL_NAMES = [
  "contacts_resolve", "contacts_search", "contacts_get", "contacts_list", "contacts_list_groups", "contacts_stats",
  "contacts_find_duplicates", "contacts_get_vcard_import_preview"
] as const;
const READ_ONLY_CONTACT_TOOLS = new Set<string>(READ_ONLY_CONTACT_TOOL_NAMES);

/** Contacts wrapper names alone do not describe the effect of the nested action. */
export function contactsToolEffect(toolName: string, input: unknown): "read" | "write" | "sensitive" | "system" | undefined {
  if (toolName === "list_tools") return "read";
  if (toolName === "call_sensitive_tool") return "sensitive";
  if (toolName !== "call_tool" || input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const name = (input as Record<string, unknown>)["name"];
  if (typeof name !== "string") return undefined;
  if (READ_ONLY_CONTACT_TOOLS.has(name)) return "read";
  if (name === "contacts_import_system" || name === "contacts_export_system") return "system";
  return "write";
}

export const COMPUTER_TOOL_PROVIDER_ID = "joko_computer";
export const READ_ONLY_COMPUTER_TOOL_NAMES = [
  "status",
  "check_permissions",
  "list_apps",
  "list_windows",
  "get_accessibility_tree",
  "get_window_state",
  "get_desktop_state",
  "verify_state",
  "get_agent_cursor_state"
] as const;
const READ_ONLY_COMPUTER_TOOLS = new Set<string>(READ_ONLY_COMPUTER_TOOL_NAMES);

export type ComputerToolApprovalDecision = "auto-approve" | "prompt-each-time";

function parseObjectArg(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Readonly<Record<string, unknown>>;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Readonly<Record<string, unknown>>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function isReadOnlyComputerToolCall(toolName: string, params: unknown): boolean {
  const trimmed = toolName.trim();
  if (trimmed === "list_tools") return true;
  if (trimmed !== "call_tool") return READ_ONLY_COMPUTER_TOOLS.has(trimmed);
  const record = parseObjectArg(params);
  const action = typeof record?.["name"] === "string" ? record["name"].trim() : "";
  return READ_ONLY_COMPUTER_TOOLS.has(action);
}

/**
 * Per-call approval policy for `joko_computer`:
 * - Window-scoped actions and read-only tools return `"auto-approve"` (gated by Computer Automation opt-in).
 * - Whole-display desktop targets (`target`), `replay_trajectory`, and malformed/nested/desktop `run_steps`
 *   always require `"prompt-each-time"`, even under `bypassPermissions` / `auto`.
 */
export function computerToolApprovalPolicy(
  toolName: string,
  params: unknown
): ComputerToolApprovalDecision {
  const trimmedTool = toolName.trim();
  if (trimmedTool === "list_tools") return "auto-approve";
  const record = parseObjectArg(params);
  if (!trimmedTool) {
    if (!record || Object.keys(record).some((key) => key !== "name" && key !== "args")) {
      return "prompt-each-time";
    }
  }
  let action = trimmedTool;
  let args: Readonly<Record<string, unknown>> | undefined = record;
  if (trimmedTool === "call_tool" || !trimmedTool) {
    action = typeof record?.["name"] === "string" ? record["name"].trim() : "";
    args = record?.["args"] === undefined ? {} : parseObjectArg(record["args"]);
    if (!action || !args) return "prompt-each-time";
  } else if (!args) {
    return "prompt-each-time";
  }
  if (action === "replay_trajectory") return "prompt-each-time";
  if (args["target"] !== undefined) return "prompt-each-time";
  if (action === "run_steps") {
    const steps = args["steps"];
    if (!Array.isArray(steps) || steps.length === 0) return "prompt-each-time";
    for (const step of steps) {
      const stepObj = parseObjectArg(step);
      const stepTool = typeof stepObj?.["tool"] === "string" ? stepObj["tool"].trim() : "";
      const stepArgs = stepObj?.["args"] === undefined ? {} : parseObjectArg(stepObj["args"]);
      if (
        !stepObj
        || !stepTool
        || stepTool === "run_steps"
        || stepTool === "replay_trajectory"
        || !stepArgs
        || stepArgs["target"] !== undefined
      ) {
        return "prompt-each-time";
      }
    }
  }
  return "auto-approve";
}

/** A multiplexed helper may require the native parent for specific actions.
 * Match the same trimmed action name used by dispatch. This is a requirement,
 * never proof. Only the original runtime can acknowledge a tool start.
 * Keep this closure-free for the isolated Pi bridge. */
export function requiresNativeRootCall(tool: {
  readonly requiresNativeRoot?: true;
  readonly nativeRootActions?: readonly string[];
  readonly nativeRootRemoteSessionActions?: readonly string[];
}, input: unknown): boolean {
  if (tool.requiresNativeRoot) return true;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  const action = record["name"] ?? (record["category"] === "handoff" ? "send_to_session" : undefined);
  if (typeof action !== "string") return false;
  if (tool.nativeRootActions?.includes(action.trim())) return true;
  if (!tool.nativeRootRemoteSessionActions?.includes(action.trim())) return false;
  let args: unknown = record["args"] ?? input;
  if (typeof args === "string") {
    try { args = JSON.parse(args) as unknown; } catch { return false; }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  // Reading workspace bytes requires the original native call even when
  // both tasks run on this computer. A plain local message reads no files.
  if (action.trim() === "send_to_session" && (args as Record<string, unknown>)["file_paths"] !== undefined) return true;
  if (action.trim() === "send_to_session" || action.trim() === "list_available_models" || action.trim() === "list_projects") {
    for (const key of ["device", "execution_device_id", "provider_device_id", "agent_device_id"]) {
      const location = (args as Record<string, unknown>)[key];
      if (typeof location === "string" && location.trim() && location.trim() !== "local") return true;
    }
  }
  const field = action.trim() === "send_to_session" ? "target_session_id" : "session_id";
  const sessionId = (args as Record<string, unknown>)[field];
  if (typeof sessionId !== "string") return false;
  const split = sessionId.indexOf("::");
  return split > 0 && sessionId.slice(0, split).trim() !== "local";
}
