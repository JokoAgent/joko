import { posix, win32 } from "node:path";
import {
  classifyToolCall, evaluateOrderedPolicyRules, policyObservationForToolCall, workspaceSubtreePolicyObservations,
  type NativeToolAuthorizationDecision, type NativeToolAuthorizationRequest, type PolicyObservation,
  type PolicyRuleDecision, type PolicySnapshot, type ToolCall
} from "@joko/core";
import { realPathOrAncestor } from "./hosted-agent-workspace.js";
import { isShareCredentialPath } from "./hosted-agent-credentials.js";
import { quoteExecServerArgv } from "./hosted-agent-codex-mapping.js";

const ALIASES: Readonly<Record<string, string>> = {
  Read: "read", read_file: "read", Glob: "find", Grep: "grep", LS: "ls", Write: "write", Edit: "edit", MultiEdit: "edit",
  NotebookEdit: "edit", Bash: "bash", command: "bash", shell_command: "bash", exec_command: "bash"
};

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function callsFor(request: NativeToolAuthorizationRequest, root: string): readonly ToolCall[] {
  const input = record(request.input), name = ALIASES[request.toolName] ?? request.toolName;
  if (request.toolName === "file_change" && Array.isArray(input.changes)) {
    const calls = input.changes.flatMap(change => {
      const item = record(change), kind = record(item.kind);
      return [item.path, kind.move_path].filter((path): path is string => typeof path === "string" && path.trim() !== "")
        .map(path => ({ name: "write", args: { path } }));
    });
    return calls.length > 0 ? calls : [{ name: "write", args: { path: root } }];
  }
  if (request.toolName === "apply_patch") {
    const patch = typeof request.input === "string" ? request.input : input.input ?? input.patch;
    if (typeof patch === "string") {
      const normalized = patch.replace(/\r\n?/gu, "\n");
      const calls = [...normalized.matchAll(/^\*\*\* (?:Add File: |Delete File: |Update File: |Move to: )(.+)$/gmu)]
        .map(match => match[1]!)
        .filter(path => path.trim().length > 0)
        .map(path => ({ name: "write", args: { path } }));
      return calls.length > 0 ? calls : [{ name: "write", args: { path: root } }];
    }
    return [{ name: "write", args: { path: root } }];
  }
  const path = input.path ?? input.file_path ?? input.filePath ?? input.notebook_path ?? input.directory;
  const command = input.command ?? input.cmd;
  return [{ name, args: { ...input,
    ...(["read", "write", "edit", "ls", "find", "grep"].includes(name) ? { path: typeof path === "string" ? path : root } : {}),
    ...(name === "bash" ? { command: Array.isArray(command) ? quoteExecServerArgv(command) : command } : {}) } }];
}

/** Shared service policy for native automatic tools and native approvals.
 * It does not replace either engine's ordinary permission or Plan controls. */
export function reviewNativeToolPolicy(snapshot: PolicySnapshot, request: NativeToolAuthorizationRequest, options: {
  readonly pathStyle?: "posix" | "win32";
  readonly remote?: boolean;
  readonly extraReadOnlyRoots?: readonly string[];
} = {}): NativeToolAuthorizationDecision {
  request.signal.throwIfAborted();
  const paths = options.pathStyle === "win32" ? win32 : options.pathStyle === "posix" ? posix : process.platform === "win32" ? win32 : posix;
  const context = { workspaceRoot: snapshot.workspaceRoot, extraReadOnlyRoots: options.extraReadOnlyRoots ?? [],
    ...(options.pathStyle ? { pathStyle: options.pathStyle } : {}) };
  const fileChange = request.toolName === "file_change" || request.toolName === "apply_patch";
  const matches: PolicyRuleDecision[] = [];
  let allDestinationsGranted = true;
  for (const call of callsFor(request, snapshot.workspaceRoot)) {
    const candidates: ToolCall[] = [call];
    const rawPath = call.args.path;
    if (typeof rawPath === "string") {
      // Structured POSIX paths are literal. A patch parser or Win32 may also
      // normalize padding, so require any explicit grant to cover both names.
      const names = new Set([rawPath]);
      if (fileChange && (request.toolName === "apply_patch" || paths === win32)) names.add(rawPath.trim());
      if (!options.remote) {
        for (const name of [...names]) names.add(realPathOrAncestor(paths.resolve(snapshot.workspaceRoot, name)));
      }
      names.delete(rawPath);
      for (const path of names) candidates.push({ ...call, args: { ...call.args, path } });
    }
    for (const candidate of candidates) {
      const observations: PolicyObservation[] = [];
      const observation = policyObservationForToolCall(candidate, context, classifyToolCall(candidate, context));
      const network = ["WebFetch", "WebSearch", "web_search"].includes(candidate.name);
      const current: PolicyObservation = network ? { ...observation, subjectKind: "network" } : observation;
      if (network) observations.push(observation);
      observations.push(current);
      if (request.toolName !== candidate.name) observations.push({ ...current, toolName: request.toolName });
      // A recursive search rooted above a denied subtree can disclose its
      // files without ever issuing a separate Read call for those files.
      if ((["find", "grep", "ls"].includes(candidate.name) || ["read", "write", "edit"].includes(candidate.name) && candidate.args.recursive === true) && typeof candidate.args.path === "string") {
        const subjectKind = ["write", "edit"].includes(candidate.name) ? "file_write" : "file_read";
        for (const covered of workspaceSubtreePolicyObservations(snapshot, observation, candidate.args.path, subjectKind, options.pathStyle)) {
          observations.push(covered);
          if (request.toolName !== candidate.name) observations.push({ ...covered, toolName: request.toolName });
        }
      }
      // A matching source cannot authorize an unrelated move destination,
      // another entry in the batch, or a different canonical target.
      const start = matches.length;
      for (const observation of observations) {
        const decision = evaluateOrderedPolicyRules(snapshot, observation);
        if (decision) matches.push(decision);
      }
      if (fileChange && matches.length === start) allDestinationsGranted = false;
    }
  }
  const selected = matches.find(match => match.action === "deny") ?? matches.find(match => match.action === "ask")
    ?? (allDestinationsGranted ? matches[0] : undefined);
  return selected === undefined ? { verdict: "default" }
    : { verdict: selected.action === "deny" ? "block" : selected.action, reason: `Ordered policy rule '${selected.ruleId}' requires ${selected.action}.` };
}

const READ_ONLY_PROJECT_TOOLS = new Set(["read", "ls", "find", "grep"]);

function isInsideProjectRoot(paths: typeof posix | typeof win32, root: string, candidate: string): boolean {
  const rel = paths.relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel));
}

/** Fail-closed tool fence for read-only group project guests: allows only
 * non-sensitive read-only workspace inspection inside the configured project root. */
export function reviewReadOnlyProjectTool(workspaceRoot: string, request: NativeToolAuthorizationRequest, options: {
  readonly pathStyle?: "posix" | "win32";
} = {}): NativeToolAuthorizationDecision {
  request.signal.throwIfAborted();
  if (request.toolName.startsWith("mcp__")) {
    return { verdict: "block", reason: "Read-only project access does not allow MCP tools." };
  }
  const paths = options.pathStyle === "win32" ? win32 : options.pathStyle === "posix" ? posix : process.platform === "win32" ? win32 : posix;
  const canonicalRoot = realPathOrAncestor(paths.resolve(workspaceRoot));
  const calls = callsFor(request, canonicalRoot);
  if (calls.length === 0) {
    return { verdict: "block", reason: "Read-only project access allows only read-only workspace inspection tools." };
  }
  for (const call of calls) {
    if (!READ_ONLY_PROJECT_TOOLS.has(call.name)) {
      return { verdict: "block", reason: "Read-only project access allows only read-only workspace inspection tools." };
    }
    const rawPath = typeof call.args.path === "string" && call.args.path !== "" ? call.args.path : canonicalRoot;
    const resolved = paths.resolve(canonicalRoot, rawPath);
    const canonical = realPathOrAncestor(resolved);
    if (!isInsideProjectRoot(paths, canonicalRoot, resolved) || !isInsideProjectRoot(paths, canonicalRoot, canonical)) {
      return { verdict: "block", reason: "Read-only project access restricts inspection to the configured project directory." };
    }
    if (isShareCredentialPath(resolved) || isShareCredentialPath(canonical)) {
      return { verdict: "block", reason: "Read-only project access cannot inspect credential files." };
    }
  }
  return { verdict: "default" };
}
