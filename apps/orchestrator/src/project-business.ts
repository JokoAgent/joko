import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CONTACT_TOOL_PROVIDER_ID, MAKER_MEMORY_PROVIDER_ID, evaluateOrderedPolicyRules, policyRiskForToolRisk,
  projectDocumentationUrl, redactSecrets, type ProjectSnapshotRequest } from "@joko/core";
import { StoreError } from "@joko/store";
import { BROWSER_BRIDGE_PROVIDER_ID } from "./browser-tool-bridge.js";
import { policySnapshotFor } from "./policy-settings.js";
import { persistedLocale } from "./service-locale.js";
import type { ProjectTurnAuthority } from "./session-project-checkout.js";
import type { NativeBridgeToolAdmission } from "./mcp-router.js";
import { projectExtensionQuery, type ProjectExtensionQuery } from "./project-extension-query.js";

type BusinessRead = Extract<ProjectSnapshotRequest, { kind: "business" }>;
export interface ProjectReadCall {
  readonly serverId: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly extension?: {
    readonly query: ProjectExtensionQuery;
    readonly packageName: string;
    readonly catalog?: Readonly<Record<string, unknown>>;
    readonly assertCurrent: () => void;
  };
}

export interface ProjectReadAdmission {
  readonly required: boolean;
  readonly confirm: (guard: () => void) => Promise<void>;
}

export interface ProjectReadInvocation {
  readonly sessionId: string;
  readonly targetId: string;
  readonly generation: number;
  readonly attemptId: string;
  readonly callId: string;
  readonly call: ProjectReadCall;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly includeToolPolicy: (id: string) => boolean;
  readonly authorize: (approval: ProjectReadAdmission) => Promise<NativeBridgeToolAdmission>;
  readonly confirm: (guard: () => void) => Promise<void>;
}

const browserRead = z.strictObject({
  url: z.string().max(2048),
  offset: z.int().min(0).max(1_000_000).optional(),
  maxChars: z.int().min(1).max(12_000).optional()
});
const id = z.string().trim().min(1).max(512);
const keyword = z.string().trim().min(1).max(256);
const scope = z.enum(["user", "project"]).default("project");
const limit = z.int().min(1).max(50).optional();
const offset = z.int().min(0).max(50_000).optional();
const status = z.enum(["confirmed", "pending"]).optional();
const kind = z.enum(["person", "organization"]).optional();
const noArgs = z.strictObject({});

/** The model supplies neither an MCP server nor a nested tool name. Parse
 * every supported read into the exact argument vocabulary of its owner. */
export function projectReadCall({ operation, args }: BusinessRead): ProjectReadCall | undefined {
  const contacts = (name: string, input: Readonly<Record<string, unknown>>) =>
    ({ serverId: CONTACT_TOOL_PROVIDER_ID, toolName: "call_tool", args: { name, args: input } });
  switch (operation) {
    case "browser_status":
      noArgs.parse(args);
      return { serverId: BROWSER_BRIDGE_PROVIDER_ID, toolName: "call_tool", args: { name: "browser", args: { action: "status" } } };
    case "browser_read": {
      const read = browserRead.parse(args);
      if (!projectDocumentationUrl(read.url)) return;
      return { serverId: BROWSER_BRIDGE_PROVIDER_ID, toolName: "call_tool",
        args: { name: "browser", args: { action: "read", ...read, maxChars: read.maxChars ?? 12_000 } } };
    }
    case "memory_search":
      return { serverId: MAKER_MEMORY_PROVIDER_ID, toolName: operation, args: z.strictObject({ query: keyword, limit, scope }).parse(args) };
    case "memory_read": {
      const input = z.strictObject({ entry_id: id.optional(), filename: id.optional(), scope }).parse(args);
      if (!!input.entry_id === !!input.filename) throw new StoreError("Supply one memory entry ID.");
      return { serverId: MAKER_MEMORY_PROVIDER_ID, toolName: operation,
        args: { entry_id: input.entry_id ?? input.filename, scope: input.scope, force: true } };
    }
    case "contacts_find":
      return contacts("contacts_search", z.strictObject({ query: keyword, kind, status, limit, offset }).parse(args));
    case "contacts_list": {
      const input = z.strictObject({ kind, status, limit: z.int().min(1).max(200).optional(), offset,
        group: id.optional(), group_id: id.optional() }).parse(args);
      if (input.group && input.group_id) throw new StoreError("Supply one contact group ID.");
      const { group, ...rest } = input;
      return contacts(operation, group ? { ...rest, group_id: group } : rest);
    }
    case "contacts_get":
      return contacts(operation, z.strictObject({ id }).parse(args));
    case "contacts_stats":
      return contacts(operation, noArgs.parse(args));
    case "contacts_find_duplicates":
      return contacts(operation, z.strictObject({ limit: z.int().min(1).max(100).optional() }).parse(args));
  }
}

export async function readProjectBusiness(
  owner: ProjectTurnAuthority, request: BusinessRead, signal: AbortSignal, assertTurn: () => void
): Promise<string> {
  const { store, session, item, connectionId, attemptId } = owner;
  const { id: sessionId, targetId, binding } = session.descriptor;
  const target = store.getTarget(targetId).descriptor;
  const zh = persistedLocale(store) === "zh-CN";
  const plugin = projectExtensionQuery(request.operation, request.args);
  const call = plugin ? owner.business?.resolveProjectExtension(plugin, sessionId, targetId) : projectReadCall(request);
  if (!call && request.operation === "browser_read") {
    return JSON.stringify({ error: zh ? "此项目快照不支持读取该网址，未发送请求。"
      : "This URL is unavailable before checkout. No website request was sent." });
  }
  if (!call || !owner.business) throw new StoreError("This project query is unavailable.");
  const policy = policySnapshotFor(store, target);
  const risk = policyRiskForToolRisk("safe_read");
  const rules = [evaluateOrderedPolicyRules(policy, { subjectKind: "mcp", risk, toolProviderId: call.serverId, toolName: request.operation })];
  if (call.serverId === BROWSER_BRIDGE_PROVIDER_ID) {
    for (const toolName of [call.toolName, request.operation, "browser"]) {
      rules.push(evaluateOrderedPolicyRules(policy, { subjectKind: "browser", risk, toolProviderId: call.serverId, toolName }));
    }
  }
  const assertCurrent = () => {
    assertTurn();
    call.extension?.assertCurrent();
    if (rules.some(rule => rule?.action === "deny") || policySnapshotFor(store, target).generation !== policy.generation
      || store.findWorktreeActivation(sessionId) || store.hasAdmittedTaskGuestInput(sessionId)) {
      throw new StoreError("The original project query authority changed.");
    }
  };
  const verify = async () => {
    assertCurrent();
    await owner.worktrees.verifyReservation(session, { assertCurrent, signal });
    assertCurrent();
  };
  await verify();
  const result = await owner.business.readForProject({
    call, sessionId, targetId, generation: binding.generation, attemptId, callId: request.callId, signal,
    includeToolPolicy: owner.includeToolPolicy, assertCurrent,
    authorize: approval => owner.business!.authorize(call, signal, {
      ...approval, required: approval.required || rules.some(rule => rule?.action === "ask")
    }),
    confirm: async guard => {
      const approved = await owner.confirm({
        id: randomUUID(), queueId: item.id, connectionId, generation: binding.generation, tool: request.operation,
        title: zh ? "允许此任务在检出前查询？" : "Allow this task to read before checkout?",
        summary: (call.extension ? call.extension.packageName + " · " : "") + call.serverId + "\n"
          + redactSecrets(JSON.stringify(call.args)), assertCurrent: guard
      }, signal);
      guard();
      if (!approved) throw new StoreError("The original device did not approve this read.");
      await verify();
      guard();
    }
  });
  await verify();
  return result.deliver();
}
