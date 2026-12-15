import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";

import { redactSecrets } from "@joko/core";
import type { OperationalStore } from "@joko/store";

import type { McpCallResult } from "./mcp-router.js";
import type { ScheduleScriptCapabilityContext } from "./schedule-script-runner.js";

export const jiraMethods = [
  {
    method: "jira.get",
    capability: "jira.read" as const,
    params: "{issue_key,fields?,out_file?}",
    description: "Read one Jira issue through the workspace-authorized Jira plugin. out_file writes JSON to a workspace-relative path."
  },
  {
    method: "jira.search_jql",
    capability: "jira.read" as const,
    params: "{jql,fields?,max_results?,next_page_token?,out_file?}",
    description: "Search Jira issues by JQL through the workspace-authorized Jira plugin (max_results 1..100)."
  },
  {
    method: "jira.add_comment",
    capability: "jira.comment" as const,
    params: "{issue_key,body_text|body_adf}",
    description: "Add one comment to a Jira issue through the workspace-authorized Jira plugin."
  }
] as const;

export type ScheduleScriptJiraMethod = typeof jiraMethods[number]["method"];

export interface ScheduleScriptJiraServerCandidate {
  readonly extensionId: string;
  readonly serverId: string;
  readonly generation: number;
  readonly tools: readonly string[];
}

export interface ScheduleScriptJiraPorts {
  readonly store: Pick<OperationalStore, "getTarget">;
  readonly listCandidates: (targetId: string) => readonly ScheduleScriptJiraServerCandidate[];
  readonly callTool: (input: {
    readonly serverId: string;
    readonly toolName: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly expectedGeneration: number;
    readonly signal: AbortSignal;
  }) => Promise<McpCallResult>;
}

const MAX_OUT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_ADF_BYTES = 256 * 1024;
const DIRECT_TOOL_BY_METHOD: Readonly<Record<ScheduleScriptJiraMethod, string>> = {
  "jira.get": "jira_get",
  "jira.search_jql": "jira_search_jql",
  "jira.add_comment": "jira_add_comment"
};

function capabilityError(code: string, message: string): Error {
  return Object.assign(new Error(redactSecrets(message).slice(0, 2_048)), { code });
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(params: Readonly<Record<string, unknown>>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      throw capabilityError("INVALID_ARGS", `Unsupported parameter: ${key}`);
    }
  }
}

function requiredString(value: unknown, field: string, maxLength: number, allowWhitespace = false): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maxLength ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw capabilityError("INVALID_ARGS", `${field} must be a non-empty string up to ${maxLength} characters.`);
  }
  if (!allowWhitespace && /\s/u.test(value)) {
    throw capabilityError("INVALID_ARGS", `${field} must not contain whitespace.`);
  }
  if (redactSecrets(value) !== value) {
    throw capabilityError("INVALID_ARGS", `${field} cannot contain credential material.`);
  }
  return value;
}

function optionalFields(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) {
    throw capabilityError("INVALID_ARGS", "fields must be an array of at most 100 strings.");
  }
  const fields: string[] = [];
  for (const item of value) {
    fields.push(requiredString(item, "fields[]", 128, false));
  }
  return fields;
}

export function validateWorkspaceRelativeOutFile(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 512 ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw capabilityError("INVALID_ARGS", "out_file must be a valid workspace-relative file path.");
  }
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/u.test(value) || value.endsWith("/") || value.endsWith("\\")) {
    throw capabilityError("INVALID_ARGS", "out_file must be a relative file path inside the workspace.");
  }
  const segments = value.split(/[\\/]/u);
  if (segments.length === 0 || segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    throw capabilityError("INVALID_ARGS", "out_file must not contain empty, current, or parent directory segments.");
  }
  return segments.join("/");
}

function writeWorkspaceOutFile(workspaceRoot: string, relPath: string, payload: unknown, assertCurrent: () => void): number {
  const rootStat = lstatSync(workspaceRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw capabilityError("UNTRUSTED_TARGET", "Schedule workspace root is unavailable.");
  }
  const rootReal = realpathSync(workspaceRoot);
  const segments = relPath.split("/");
  const fileName = segments.pop()!;
  let current = rootReal;
  for (const seg of segments) {
    const next = path.join(current, seg);
    let stat;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        mkdirSync(next);
        stat = lstatSync(next);
      } else {
        throw capabilityError("IO_ERROR", "Unable to prepare out_file directory.");
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw capabilityError("INVALID_ARGS", "out_file cannot traverse symlinks or non-directories.");
    }
    current = next;
  }
  const parentReal = realpathSync(current);
  const relParent = path.relative(rootReal, parentReal);
  if (relParent.startsWith("..") || path.isAbsolute(relParent)) {
    throw capabilityError("INVALID_ARGS", "out_file resolved outside the Schedule workspace.");
  }
  const destination = path.join(parentReal, fileName);
  try {
    const existing = lstatSync(destination);
    if (existing.isSymbolicLink() || existing.isDirectory()) {
      throw capabilityError("INVALID_ARGS", "out_file cannot overwrite a symlink or directory.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if ((error as { code?: string }).code === "INVALID_ARGS") throw error;
      throw capabilityError("IO_ERROR", "Unable to inspect out_file destination.");
    }
  }
  const encoded = Buffer.from(JSON.stringify(payload, null, 2), "utf8");
  if (encoded.byteLength > MAX_OUT_FILE_BYTES) {
    throw capabilityError("RESULT_TOO_LARGE", "Jira response exceeds out_file size limit.");
  }
  assertCurrent();
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(destination, flags, 0o600);
  try {
    writeFileSync(fd, encoded);
  } finally {
    closeSync(fd);
  }
  return encoded.byteLength;
}

function isTextContent(item: unknown): item is { readonly type: "text"; readonly text: string } {
  return isPlainRecord(item) && item["type"] === "text" && typeof item["text"] === "string";
}

function extractMcpPayload(result: McpCallResult): unknown {
  if (result.isError) {
    const message = result.content
      .filter(isTextContent)
      .map((item) => item.text)
      .join("\n")
      .trim();
    throw capabilityError("PLUGIN_ERROR", message || "Authorized Jira plugin reported an error.");
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  const textItems = result.content.filter(isTextContent);
  if (textItems.length === 1 && result.content.length === 1) {
    try {
      return JSON.parse(textItems[0]!.text);
    } catch {
      return { text: textItems[0]!.text };
    }
  }
  return { content: result.content };
}

/** Authorized workspace-scoped Jira plugin adapter for Scheduler scripts. */
export class ScheduleScriptJira {
  constructor(private readonly ports: ScheduleScriptJiraPorts) {}

  isAvailable(targetId: string, capability: "jira.read" | "jira.comment"): boolean {
    const method: ScheduleScriptJiraMethod = capability === "jira.comment" ? "jira.add_comment" : "jira.get";
    return this.#matchingCandidates(targetId, method).length === 1;
  }

  async invoke(
    method: ScheduleScriptJiraMethod,
    params: Readonly<Record<string, unknown>>,
    context: ScheduleScriptCapabilityContext
  ): Promise<unknown> {
    context.signal.throwIfAborted();
    context.assertCurrent();
    const target = this.ports.store.getTarget(context.schedule.targetId).descriptor;
    if (!target.trusted || target.remoteWorkspace) {
      throw capabilityError("UNTRUSTED_TARGET", "Schedule workspace is not trusted.");
    }
    const parsed = this.#parseArgs(method, params);
    const selected = this.#selectCandidate(target.id, method);
    const toolName = selected.tools.includes("jira_issues") ? "jira_issues" : DIRECT_TOOL_BY_METHOD[method];
    const toolArgs = toolName === "jira_issues"
      ? { action: parsed.action, ...parsed.args }
      : parsed.args;
    let raw: McpCallResult;
    try {
      raw = await this.ports.callTool({
        serverId: selected.serverId,
        toolName,
        arguments: toolArgs,
        expectedGeneration: selected.generation,
        signal: context.signal
      });
    } catch (error) {
      context.assertCurrent();
      const message = error instanceof Error ? error.message : "Jira plugin call failed.";
      throw capabilityError("PLUGIN_ERROR", message);
    }
    context.signal.throwIfAborted();
    context.assertCurrent();
    const stillAuthorized = this.#matchingCandidates(target.id, method).some(
      (candidate) =>
        candidate.extensionId === selected.extensionId &&
        candidate.serverId === selected.serverId &&
        candidate.generation === selected.generation
    );
    if (!stillAuthorized) {
      throw capabilityError("CAPABILITY_DENIED", "The authorized Jira plugin changed or was disabled during execution.");
    }
    const payload = extractMcpPayload(raw);
    if (parsed.outFile !== undefined) {
      const bytes = writeWorkspaceOutFile(target.workspaceRoot, parsed.outFile, payload, context.assertCurrent);
      return { out_file: parsed.outFile, bytes, ok: true };
    }
    return payload;
  }

  #matchingCandidates(targetId: string, method: ScheduleScriptJiraMethod): readonly ScheduleScriptJiraServerCandidate[] {
    const directTool = DIRECT_TOOL_BY_METHOD[method];
    return this.ports
      .listCandidates(targetId)
      .filter((candidate) => candidate.tools.includes("jira_issues") || candidate.tools.includes(directTool));
  }

  #selectCandidate(targetId: string, method: ScheduleScriptJiraMethod): ScheduleScriptJiraServerCandidate {
    const matches = this.#matchingCandidates(targetId, method);
    if (matches.length === 0) {
      throw capabilityError("PLUGIN_UNAVAILABLE", "No authorized Jira plugin is enabled for this Schedule workspace.");
    }
    if (matches.length > 1) {
      throw capabilityError("PLUGIN_AMBIGUOUS", "Multiple Jira plugins are enabled for this Schedule workspace.");
    }
    return matches[0]!;
  }

  #parseArgs(
    method: ScheduleScriptJiraMethod,
    params: Readonly<Record<string, unknown>>
  ): { readonly action: "get" | "search_jql" | "add_comment"; readonly args: Readonly<Record<string, unknown>>; readonly outFile?: string } {
    if (method === "jira.get") {
      assertAllowedKeys(params, ["issue_key", "fields", "out_file"]);
      const issueKey = requiredString(params["issue_key"], "issue_key", 128, false);
      const fields = optionalFields(params["fields"]);
      const outFile = validateWorkspaceRelativeOutFile(params["out_file"]);
      return {
        action: "get",
        args: { issue_key: issueKey, ...(fields ? { fields } : {}) },
        ...(outFile ? { outFile } : {})
      };
    }
    if (method === "jira.search_jql") {
      assertAllowedKeys(params, ["jql", "fields", "max_results", "next_page_token", "out_file"]);
      const jql = requiredString(params["jql"], "jql", 8_192, true);
      const fields = optionalFields(params["fields"]);
      const maxResults = params["max_results"];
      if (maxResults !== undefined && (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > 100)) {
        throw capabilityError("INVALID_ARGS", "max_results must be an integer between 1 and 100.");
      }
      const nextPageToken = params["next_page_token"] === undefined
        ? undefined
        : requiredString(params["next_page_token"], "next_page_token", 2_048, false);
      const outFile = validateWorkspaceRelativeOutFile(params["out_file"]);
      return {
        action: "search_jql",
        args: {
          jql,
          ...(fields ? { fields } : {}),
          ...(maxResults === undefined ? {} : { max_results: maxResults }),
          ...(nextPageToken === undefined ? {} : { next_page_token: nextPageToken })
        },
        ...(outFile ? { outFile } : {})
      };
    }
    assertAllowedKeys(params, ["issue_key", "body_text", "body_adf"]);
    const issueKey = requiredString(params["issue_key"], "issue_key", 128, false);
    const hasBodyText = params["body_text"] !== undefined;
    const hasBodyAdf = params["body_adf"] !== undefined;
    if (hasBodyText === hasBodyAdf) {
      throw capabilityError("INVALID_ARGS", "Provide exactly one of body_text or body_adf.");
    }
    if (hasBodyAdf) {
      const bodyAdf = params["body_adf"];
      if (!isPlainRecord(bodyAdf)) {
        throw capabilityError("INVALID_ARGS", "body_adf must be an ADF document object.");
      }
      const serialized = JSON.stringify(bodyAdf);
      if (Buffer.byteLength(serialized, "utf8") > MAX_ADF_BYTES) {
        throw capabilityError("INVALID_ARGS", "body_adf exceeds maximum size.");
      }
      if (redactSecrets(serialized) !== serialized) {
        throw capabilityError("INVALID_ARGS", "body_adf cannot contain credential material.");
      }
      return { action: "add_comment", args: { issue_key: issueKey, body_adf: bodyAdf } };
    }
    const bodyText = requiredString(params["body_text"], "body_text", 65_536, true);
    return { action: "add_comment", args: { issue_key: issueKey, body_text: bodyText } };
  }
}
