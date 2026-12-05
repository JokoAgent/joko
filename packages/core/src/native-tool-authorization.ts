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
