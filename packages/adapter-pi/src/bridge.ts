import { join } from "node:path";
import { PROJECT_SNAPSHOT_REGISTRATION } from "./project-snapshot-bridge.js";
import { COMPUTER_TOOL_PROVIDER_ID, CONTACT_TOOL_PROVIDER_ID, DESKTOP_INPUT_DENIAL, isDesktopInputCommand, READ_ONLY_COMPUTER_TOOL_NAMES, READ_ONLY_CONTACT_TOOL_NAMES, requiresNativeRootCall } from "@joko/core";
import { managedRuntimeFactorySource } from "./managed-runtime-factory-source.js";
import { fitPiToolRequest, PI_ON_DEMAND_COLLABORATION, PI_ON_DEMAND_SERVERS, PI_REQUEST_WINDOW_STATUS } from "./tool-request-window.js";
import {
  MAXIMUM_POLICY_DECISION_ENVELOPE_CHARACTERS,
  MAXIMUM_POLICY_DECISION_REPLY_CHARACTERS,
  POLICY_DECISION_REQUEST_PREFIX
} from "./policy-decision-bridge.js";
import { provisionManagedAutoReviewRuntime } from "./auto-review-runtime.js";
import { provisionManagedModelCatalogRuntime } from "./model-catalog-runtime.js";
import { provisionHostedExecutorRuntime } from "./hosted-executor-runtime.js";
import { MAXIMUM_PI_HOSTED_CONFIGURATION_BYTES } from "./hosted-executor.js";
import { atomicWriteFile } from "./config.js";
import { createPiShellPolicy, MANAGED_SHELL_POLICY_RUNTIME_SOURCE } from "./managed-shell-policy.js";
import {
  MAXIMUM_PI_RUNTIME_TOOL_CATALOG_BYTES,
  PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES
} from "./runtime-tool-catalog.js";

const BRIDGE_FILE_NAME = "joko-managed-bridge.ts";
export const PI_TRANSIENT_PROMPT_FILE = "transient-prompt.json";

const managedShellPolicy = createPiShellPolicy();
export const DEFAULT_MANAGED_BASH_TIMEOUT_SECONDS = managedShellPolicy.defaultTimeoutSeconds;
export const MAXIMUM_MANAGED_BASH_TIMEOUT_SECONDS = managedShellPolicy.maximumTimeoutSeconds;
export const MAXIMUM_MANAGED_MCP_BRIDGE_RESPONSE_BYTES = 2 * 1024 * 1024;

export function normalizeManagedBashTimeout(value: unknown): number {
  return managedShellPolicy.timeout(value);
}

export async function provisionManagedBridge(agentHome: string): Promise<string> {
  const path = join(agentHome, "managed", BRIDGE_FILE_NAME);
  await provisionManagedAutoReviewRuntime(agentHome);
  await provisionManagedModelCatalogRuntime(agentHome);
  await provisionHostedExecutorRuntime(agentHome);
  await atomicWriteFile(join(agentHome, "managed", "joko-managed-shell-policy.mjs"), MANAGED_SHELL_POLICY_RUNTIME_SOURCE);
  await atomicWriteFile(path, MANAGED_BRIDGE_SOURCE);
  return path;
}

/**
 * Loaded explicitly after `--no-extensions`. It deliberately ignores project
 * settings/extensions and reads only generation-scoped files provisioned by
 * Orchestrator. Secrets are never written into this source.
 */
export const MANAGED_BRIDGE_SOURCE = String.raw`
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createBashTool, createPowerShellTool, createLocalBashOperations, getPackageDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, type ImageContent, type UserMessage } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { createPiAutoReviewer } from "./joko-managed-auto-review.mjs";
import { createPiDeviceAccounts, createPiModelCatalogAdditions } from "./joko-managed-model-catalog.mjs";
import { createPiHostedExecutor } from "./joko-managed-hosted-executor.mjs";
import { createPiShellPolicy } from "./joko-managed-shell-policy.mjs";

${managedRuntimeFactorySource("requiresNativeRootCall", requiresNativeRootCall, [
  ["fitPiToolRequest", fitPiToolRequest], ["isDesktopInputCommand", isDesktopInputCommand]
])}

type ApprovedRoot = { path: string; access: "read_only" | "read_write" };
type Control = { generation: number; policyGeneration: number; permissionMode: "ask" | "auto" | "bypassPermissions"; planMode: boolean; fastMode: boolean; fastModeRoute?: { providerId: string; modelId: string }; approvedRoots: ApprovedRoot[]; runtimePolicy: "standard" | "review_read_only"; writtenAt: string };
type PolicySubjectKind = "file_read" | "file_write" | "command" | "network" | "mcp" | "browser" | "resource" | "extra_directory";
type PolicyRisk = "read_only" | "low" | "medium" | "high" | "critical";
type PolicyObservation = { subjectKind: PolicySubjectKind; risk: PolicyRisk; workspaceRelativePath?: string; toolProviderId?: string; toolName?: string };
type PolicyDecisionReply = { decision: "allow" | "deny" | "ask" | "default" | "stale" | "delegated_allow"; ownerUserInstructions: readonly string[] };
type McpTool = { serverId: string; name: string; activateOnGrant?: true; runtimeName?: string; policySubject?: PolicySubjectKind; description: string; inputSchema: Record<string, unknown>; outputSchema?: Record<string, unknown>; requiresPermission: boolean; requiresNativeRoot?: true; nativeRootActions?: readonly string[]; nativeRootRemoteSessionActions?: readonly string[] };
type McpDescriptor = { endpoint: string; generation: number; sessionId: string; targetId: string; tools: McpTool[] };
type McpBridgeErrorCode = "resource_exhausted" | "artifact_unavailable" | "invalid_result";
type NativeBinding = { opaqueRef: string; nativeSessionId?: string; generation: number };
type ResetDescriptor = { version: 1; operationId: string; sessionId: string; targetId: string; source: NativeBinding; replacementGeneration: number };
type ResetReceipt = { version: 1; operationId: string; sessionId: string; targetId: string; source: NativeBinding; replacement: NativeBinding };
const MAX_MCP_BRIDGE_RESPONSE_BYTES = ${MAXIMUM_MANAGED_MCP_BRIDGE_RESPONSE_BYTES};
const RUNTIME_TOOL_CATALOG_STATUS_KEY = "joko-runtime-tool-catalog/v1";
const MAX_RUNTIME_TOOL_CATALOG_BYTES = ${MAXIMUM_PI_RUNTIME_TOOL_CATALOG_BYTES};
const RUNTIME_TOOL_CATALOG_CHUNK_BYTES = ${PI_RUNTIME_TOOL_CATALOG_CHUNK_BYTES};
const COMMAND_GATE_REQUEST_PREFIX = "joko:command-gate/v1/";
const PARTNER_LEARNING_REQUEST_PREFIX = "joko:tool-turn/v1/";
const NATIVE_ROOT_REQUEST_PREFIX = "joko:native-root-call/v1/";
const PARTNER_LEARNING_REPLY_STATUS_KEY = "joko-reply-identity/v1";
const COMPACTION_IDENTITY_STATUS_KEY = "joko-compaction-identity/v1";
const POLICY_DECISION_REQUEST_PREFIX = ${JSON.stringify(POLICY_DECISION_REQUEST_PREFIX)};
const MAX_POLICY_DECISION_ENVELOPE_CHARACTERS = ${MAXIMUM_POLICY_DECISION_ENVELOPE_CHARACTERS};
const MAX_POLICY_DECISION_REPLY_CHARACTERS = ${MAXIMUM_POLICY_DECISION_REPLY_CHARACTERS};
const CONTACT_PROVIDER = ${JSON.stringify(CONTACT_TOOL_PROVIDER_ID)};
const READ_ONLY_CONTACT_TOOLS = new Set<string>(${JSON.stringify(READ_ONLY_CONTACT_TOOL_NAMES)});
const COMPUTER_PROVIDER = ${JSON.stringify(COMPUTER_TOOL_PROVIDER_ID)};
const READ_ONLY_COMPUTER_TOOLS = new Set<string>(${JSON.stringify(READ_ONLY_COMPUTER_TOOL_NAMES)});

const controlPath = process.env.JOKO_PI_CONTROL_FILE;
const transientPromptPath = controlPath && resolve(dirname(controlPath), ${JSON.stringify(PI_TRANSIENT_PROMPT_FILE)});
const mcpDescriptorPath = process.env.JOKO_PI_MCP_DESCRIPTOR_FILE;
const workspaceRoot = process.env.JOKO_PI_WORKSPACE_ROOT ? realpathSync(process.env.JOKO_PI_WORKSPACE_ROOT) : process.cwd();
const runtimeGeneration = Number(process.env.JOKO_PI_GENERATION);
const mcpToken = process.env.JOKO_PI_MCP_TOKEN;
const resetReceiptRoot = process.env.JOKO_PI_RESET_RECEIPT_ROOT;
const productSessionId = process.env.JOKO_PI_PRODUCT_SESSION_ID;
const targetId = process.env.JOKO_PI_TARGET_ID;
const hostedExecutionPath = process.env.JOKO_PI_HOSTED_EXECUTION_FILE;
const hostedExecutor = (() => {
  if (hostedExecutionPath === undefined) return undefined;
  if (!isAbsolute(hostedExecutionPath)) throw new Error("Hosted execution configuration is unavailable");
  const info = lstatSync(hostedExecutionPath);
  if (!info.isFile() || info.isSymbolicLink() || info.size > ${MAXIMUM_PI_HOSTED_CONFIGURATION_BYTES} || realpathSync(hostedExecutionPath) !== hostedExecutionPath) {
    throw new Error("Hosted execution configuration is unsafe");
  }
  return createPiHostedExecutor(piSdk, JSON.parse(readFileSync(hostedExecutionPath, "utf8")));
})();
let secretEnvironmentNames: string[] = [];
try {
  const parsed = JSON.parse(process.env.JOKO_PI_SECRET_ENV_NAMES ?? "[]");
  if (Array.isArray(parsed)) secretEnvironmentNames = parsed.filter((value): value is string => typeof value === "string");
} catch {}
delete process.env.JOKO_PI_MCP_TOKEN;
delete process.env.JOKO_PI_SECRET_ENV_NAMES;
const { timeout: bashTimeout, sanitizeEnvironment } = createPiShellPolicy(secretEnvironmentNames);

async function commandGateRequest(ctx: any, action: "acquire" | "release", toolCallId: string): Promise<void> {
  if (!ctx.hasUI) throw new Error("Orchestrator command capacity control is unavailable");
  const title = COMMAND_GATE_REQUEST_PREFIX + action + "/" + Buffer.from(toolCallId, "utf8").toString("base64url");
  const response = await ctx.ui.input(title, "");
  if (response !== (action === "acquire" ? "admitted" : "released")) {
    throw new Error(action === "acquire"
      ? "Command execution was cancelled before capacity became available"
      : "Command capacity release was not acknowledged");
  }
}

function readControl(): Control {
  if (!controlPath) throw new Error("Joko control file is unavailable");
  const value = JSON.parse(readFileSync(controlPath, "utf8")) as Control;
  if (value.generation !== runtimeGeneration) throw new Error("Joko runtime generation fence mismatch");
  if (!Number.isSafeInteger(value.policyGeneration) || value.policyGeneration < 0) throw new Error("Invalid policy generation");
  if (!['ask', 'auto', 'bypassPermissions'].includes(value.permissionMode)) throw new Error("Invalid permission control state");
  if (typeof value.planMode !== "boolean" || typeof value.fastMode !== "boolean") throw new Error("Invalid execution mode control state");
  if (!['standard', 'review_read_only'].includes(value.runtimePolicy)) throw new Error("Invalid immutable runtime policy");
  if (!Array.isArray(value.approvedRoots) || value.approvedRoots.some((root) =>
    !root || typeof root.path !== "string" || !isAbsolute(root.path) ||
    !["read_only", "read_write"].includes(root.access))) {
    throw new Error("Invalid approved-root control state");
  }
  return value;
}

function fastModeForModel(control: Control, model: { provider?: string; id?: string } | undefined, child: boolean): boolean {
  if (!control.fastMode) return false;
  const route = control.fastModeRoute;
  if (route === undefined) return !child;
  return model !== undefined && route !== null && typeof route.providerId === "string" && typeof route.modelId === "string"
    && route.providerId === model.provider && route.modelId === model.id;
}

function transientPromptImage(image: { path: string; mimeType: string; byteLength: number; sha256: string }): ImageContent {
  const maximumBytes = Number(process.env.JOKO_PI_ARTIFACT_CAPACITY_BYTES);
  if (!isAbsolute(image.path) || !/^image\/(png|jpeg|webp|gif)$/i.test(image.mimeType)
    || !Number.isSafeInteger(maximumBytes) || !Number.isSafeInteger(image.byteLength)
    || image.byteLength <= 0 || image.byteLength > maximumBytes) throw new Error("Invalid temporary input image");
  const expected = lstatSync(image.path);
  if (!expected.isFile() || expected.size !== image.byteLength || realpathSync(image.path) !== image.path) {
    throw new Error("Temporary input image changed");
  }
  const handle = openSync(image.path, "r");
  try {
    const current = fstatSync(handle);
    if (!current.isFile() || current.dev !== expected.dev || current.ino !== expected.ino || current.size !== expected.size) {
      throw new Error("Temporary input image changed");
    }
    const bytes = readFileSync(handle);
    if (bytes.length !== image.byteLength || createHash("sha256").update(bytes).digest("hex") !== image.sha256) {
      throw new Error("Temporary input image changed");
    }
    return { type: "image", data: bytes.toString("base64"), mimeType: image.mimeType };
  } finally {
    closeSync(handle);
  }
}

function takeTransientPrompt(prompt: string): { prompt: string; blocks: Exclude<UserMessage["content"], string> } | undefined {
  if (!transientPromptPath) return;
  let raw: string;
  try {
    const info = lstatSync(transientPromptPath);
    if (!info.isFile() || info.size > 256 * 1024) return;
    raw = readFileSync(transientPromptPath, "utf8");
    unlinkSync(transientPromptPath);
  } catch {
    return;
  }
  try {
    const source = JSON.parse(raw);
    if (source.promptHash !== createHash("sha256").update(prompt).digest("hex")
      || typeof source.text !== "string" || !Array.isArray(source.images)) return;
    const blocks: Exclude<UserMessage["content"], string> = [];
    if (source.text !== "") blocks.push({ type: "text", text: source.text });
    for (const image of source.images) {
      try { blocks.push(transientPromptImage(image)); }
      catch { blocks.push({ type: "text", text: "[Unavailable group image]" }); }
    }
    return { prompt, blocks };
  } catch {
    return;
  }
}

function userPromptText(message: UserMessage): string | undefined {
  if (typeof message.content === "string") return message.content;
  const first = message.content[0];
  return first?.type === "text" ? first.text : undefined;
}

function assertPolicyUnchanged(expected: Control): Control {
  const current = readControl();
  if (current.policyGeneration !== expected.policyGeneration) {
    throw new Error("Joko policy changed while the interaction was pending");
  }
  return current;
}

function advancePolicy(control: Control): Control {
  return { ...control, policyGeneration: control.policyGeneration + 1, writtenAt: new Date().toISOString() };
}

function writeControl(control: Control): void {
  if (!controlPath) throw new Error("Joko control file is unavailable");
  const temporary = controlPath + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify({ ...control, writtenAt: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, controlPath);
}

function validNativeBinding(value: unknown): value is NativeBinding {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.opaqueRef === "string" && candidate.opaqueRef.length > 0
    && (candidate.nativeSessionId === undefined || (typeof candidate.nativeSessionId === "string" && candidate.nativeSessionId.length > 0))
    && Number.isSafeInteger(candidate.generation) && Number(candidate.generation) >= 0;
}

function resetDescriptor(value: string): ResetDescriptor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid context reset descriptor");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid context reset descriptor");
  const descriptor = parsed as Record<string, unknown>;
  if (descriptor.version !== 1
      || typeof descriptor.operationId !== "string" || descriptor.operationId.length < 1 || descriptor.operationId.length > 1024
      || descriptor.operationId.includes("\0") || /[\r\n]/u.test(descriptor.operationId)
      || typeof descriptor.sessionId !== "string" || descriptor.sessionId.length < 1
      || typeof descriptor.targetId !== "string" || descriptor.targetId.length < 1
      || !validNativeBinding(descriptor.source)
      || !Number.isSafeInteger(descriptor.replacementGeneration)
      || Number(descriptor.replacementGeneration) <= descriptor.source.generation) {
    throw new Error("Invalid context reset descriptor");
  }
  return descriptor as unknown as ResetDescriptor;
}

function resetReceiptPath(operationId: string): { root: string; path: string } {
  if (!resetReceiptRoot || !isAbsolute(resetReceiptRoot)) throw new Error("Context reset receipt storage is unavailable");
  const root = realpathSync(resetReceiptRoot);
  if (resolve(root) !== resolve(resetReceiptRoot)) throw new Error("Context reset receipt storage is unsafe");
  return { root, path: join(root, createHash("sha256").update(operationId).digest("hex") + ".json") };
}

function sameBinding(left: NativeBinding, right: NativeBinding): boolean {
  return resolve(left.opaqueRef) === resolve(right.opaqueRef)
    && left.nativeSessionId === right.nativeSessionId
    && left.generation === right.generation;
}

function writeResetReceipt(descriptor: ResetDescriptor, sessionManager: any): void {
  if (descriptor.sessionId !== productSessionId || descriptor.targetId !== targetId || descriptor.source.generation !== runtimeGeneration) {
    throw new Error("Context reset descriptor fence mismatch");
  }
  const sessionFile = sessionManager?.getSessionFile?.();
  const sessionId = sessionManager?.getSessionId?.();
  if (typeof sessionFile !== "string" || !isAbsolute(sessionFile) || typeof sessionId !== "string" || sessionId.length < 1) {
    throw new Error("Native context reset identity is unavailable");
  }
  const receipt: ResetReceipt = {
    version: 1,
    operationId: descriptor.operationId,
    sessionId: descriptor.sessionId,
    targetId: descriptor.targetId,
    source: descriptor.source,
    replacement: {
      opaqueRef: resolve(sessionFile),
      nativeSessionId: sessionId,
      generation: descriptor.replacementGeneration,
    },
  };
  const location = resetReceiptPath(descriptor.operationId);
  try {
    const info = lstatSync(location.path);
    if (!info.isFile() || info.isSymbolicLink() || realpathSync(location.path) !== location.path) {
      throw new Error("Context reset receipt is unsafe");
    }
    const existing = JSON.parse(readFileSync(location.path, "utf8")) as ResetReceipt;
    if (JSON.stringify(existing) !== JSON.stringify(receipt)) throw new Error("Context reset receipt conflicts with this operation");
    return;
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  const temporary = location.path + "." + process.pid + ".tmp";
  try { unlinkSync(temporary); } catch (error: any) { if (error?.code !== "ENOENT") throw error; }
  const descriptorBytes = JSON.stringify(receipt) + "\n";
  const file = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(file, descriptorBytes, "utf8");
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, location.path);
  try {
    const directory = openSync(location.root, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } catch {}
}

type PlanReviewResponse = { decision: "execute" | "stay" | "refine"; feedback: string };

function planReviewResponse(value: string | undefined): PlanReviewResponse | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || !["execute", "stay", "refine"].includes(String(parsed.decision))) return undefined;
    return {
      decision: parsed.decision as PlanReviewResponse["decision"],
      feedback: typeof parsed.feedback === "string" ? parsed.feedback : "",
    };
  } catch {
    return undefined;
  }
}

type QuestionResponseAnswer =
  | { kind: "text"; value: string }
  | { kind: "single"; selection: { kind: "choice"; choiceId: string } | { kind: "other"; text: string } }
  | { kind: "multiple"; choiceIds: string[]; otherText?: string }
  | { kind: "boolean"; value: boolean };

function questionResponse(value: string | undefined): Record<string, QuestionResponseAnswer> | string | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const envelope = parsed as Record<string, unknown>;
    if (Object.keys(envelope).length !== 1) return undefined;
    if (typeof envelope.questionDenial === "string" && envelope.questionDenial.trim()) return envelope.questionDenial;
    if (!Object.prototype.hasOwnProperty.call(envelope, "answers")
      || !envelope.answers || typeof envelope.answers !== "object" || Array.isArray(envelope.answers)) return undefined;
    const answers: Record<string, QuestionResponseAnswer> = {};
    for (const [key, answer] of Object.entries(envelope.answers as Record<string, unknown>)) {
      if (!key.trim()) return undefined;
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined;
      const record = answer as Record<string, unknown>;
      const keys = Object.keys(record);
      if (record.kind === "text" && keys.length === 2 && keys.includes("kind") && keys.includes("value") && typeof record.value === "string") {
        answers[key] = { kind: "text", value: record.value };
      } else if (record.kind === "boolean" && keys.length === 2 && keys.includes("kind") && keys.includes("value") && typeof record.value === "boolean") {
        answers[key] = { kind: "boolean", value: record.value };
      } else if (record.kind === "single" && keys.length === 2 && keys.includes("kind") && keys.includes("selection")
        && record.selection && typeof record.selection === "object" && !Array.isArray(record.selection)) {
        const selection = record.selection as Record<string, unknown>;
        const selectionKeys = Object.keys(selection);
        if (selection.kind === "choice" && selectionKeys.length === 2 && selectionKeys.includes("kind") && selectionKeys.includes("choiceId") && typeof selection.choiceId === "string") {
          answers[key] = { kind: "single", selection: { kind: "choice", choiceId: selection.choiceId } };
        } else if (selection.kind === "other" && selectionKeys.length === 2 && selectionKeys.includes("kind") && selectionKeys.includes("text") && typeof selection.text === "string") {
          answers[key] = { kind: "single", selection: { kind: "other", text: selection.text } };
        } else return undefined;
      } else if (record.kind === "multiple" && keys.every((candidate) => ["kind", "choiceIds", "otherText"].includes(candidate))
        && keys.includes("kind") && keys.includes("choiceIds") && Array.isArray(record.choiceIds)
        && record.choiceIds.every((item) => typeof item === "string")
        && (record.otherText === undefined || typeof record.otherText === "string")) {
        answers[key] = {
          kind: "multiple",
          choiceIds: [...record.choiceIds] as string[],
          ...(record.otherText === undefined ? {} : { otherText: record.otherText })
        };
      } else return undefined;
    }
    return answers;
  } catch {
    return undefined;
  }
}

function freezeToolInput(value: unknown, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== "object" || seen.has(value as object)) return;
  seen.add(value as object);
  for (const child of Object.values(value as Record<string, unknown>)) freezeToolInput(child, seen);
  Object.freeze(value);
}

type ToolRisk = "safe_read" | "workspace_write" | "safe_command" | "ambiguous" | "dangerous";
const credentialPath = /(?:^|[\\/])(?:\.ssh|\.aws|\.azure|\.config[\\/]gcloud|\.npmrc|\.pypirc|\.netrc|\.env(?:\.[^\\/]*)?|auth\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^\\/]*)?|[^\\/]*\.(?:pem|key|p12|pfx)|[^\\/]*(?:credential|secret|token|keychain)[^\\/]*)(?:[\\/]|$)/i;
const dangerousCommand = /\b(?:rm\s+-rf|rmdir\s+\/s|del\s+\/f|format|diskpart|shutdown|reboot|reg\s+(?:delete|add)|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|curl\b.*\|\s*(?:sh|bash)|powershell\b.*-enc)\b/i;
const shellMeta = /(?:\|\||&&|[|;<>\x60]|\$\(|\r|\n)/;

function toolPath(input: unknown, fallback?: string): string | undefined {
  const record = input && typeof input === "object" ? input as Record<string, unknown> : {};
  for (const key of ["path", "file_path", "filePath", "directory"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return fallback;
}

function isContained(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return suffix === "" || (suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix));
}

function authorizedPathAccess(rawPath: string, allowMissing: boolean, control: Control): "read_only" | "read_write" | undefined {
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath);
  const roots: ApprovedRoot[] = [
    { path: workspaceRoot, access: "read_write" },
    ...control.approvedRoots.map((root) => ({ path: resolve(root.path), access: root.access })),
  ];
  roots.sort((left, right) => right.path.length - left.path.length);
  const selected = roots.find((root) => isContained(root.path, candidate));
  if (!selected) return undefined;
  try {
    if (lstatSync(selected.path).isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  const suffix = relative(selected.path, candidate);
  let segmentProbe = selected.path;
  for (const segment of suffix.split(sep).filter(Boolean)) {
    segmentProbe = resolve(segmentProbe, segment);
    try {
      if (lstatSync(segmentProbe).isSymbolicLink()) return undefined;
    } catch {
      if (!allowMissing) return undefined;
      break;
    }
  }
  let probe = candidate;
  for (;;) {
    try {
      const info = lstatSync(probe);
      if (info.isSymbolicLink()) return undefined;
      const canonical = realpathSync(probe);
      if (!isContained(selected.path, canonical)) return undefined;
      if (probe === candidate && !info.isFile() && !info.isDirectory()) return undefined;
      return probe === candidate || allowMissing ? selected.access : undefined;
    } catch {
      if (!allowMissing || probe === selected.path) return undefined;
      const parent = dirname(probe);
      if (parent === probe || !isContained(selected.path, parent)) return undefined;
      probe = parent;
    }
  }
}

/** Resolve through the nearest existing ancestor so a missing child below a
 * symlink is reviewed against the symlink's canonical destination. */
function resolveReviewPath(rawPath: string, cwd: string): string | undefined {
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);
  let probe = candidate;
  const missing: string[] = [];
  for (;;) {
    try {
      const canonical = realpathSync(probe);
      return resolve(canonical, ...missing.reverse());
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return undefined;
      missing.push(probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      probe = parent;
    }
  }
}

function managedTool(name: string): McpTool | undefined {
  return mcp?.tools.find(tool => tool.runtimeName === name || name === "mcp__" + tool.serverId + "__" + tool.name);
}
function contactsHostApproval(tool: McpTool | undefined, input: unknown): boolean {
  if (tool?.serverId !== CONTACT_PROVIDER || tool.name === "list_tools") return false;
  const action = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>)["name"] : undefined;
  return tool.name !== "call_tool" || typeof action !== "string" || !READ_ONLY_CONTACT_TOOLS.has(action);
}
function computerHostApproval(tool: McpTool | undefined): boolean {
  return tool?.serverId === COMPUTER_PROVIDER && tool.name === "call_tool";
}
function computerDangerousCall(tool: McpTool | undefined, input: unknown): boolean {
  if (!computerHostApproval(tool)) return false;
  if (!input || typeof input !== "object" || Array.isArray(input)) return true;
  const rec = input as Record<string, unknown>;
  const action = typeof rec["name"] === "string" ? rec["name"].trim() : "";
  const args = rec["args"];
  if (!action || args === null || typeof args !== "object" || Array.isArray(args)) return true;
  const argObj = args as Record<string, unknown>;
  if (action === "replay_trajectory" || argObj["target"] !== undefined) return true;
  if (action === "run_steps") {
    const steps = argObj["steps"];
    if (!Array.isArray(steps) || steps.length === 0) return true;
    for (const step of steps) {
      if (!step || typeof step !== "object" || Array.isArray(step)) return true;
      const st = step as Record<string, unknown>;
      const stTool = typeof st["tool"] === "string" ? st["tool"].trim() : "";
      const stArgs = st["args"];
      if (!stTool || stTool === "run_steps" || stTool === "replay_trajectory") return true;
      if (stArgs !== undefined && (!stArgs || typeof stArgs !== "object" || Array.isArray(stArgs) || (stArgs as Record<string, unknown>)["target"] !== undefined)) return true;
    }
  }
  return false;
}

function classifyTool(name: string, input: unknown, control: Control): ToolRisk {
  if (name === "ask_user_question" || name === "joko_load_tool") return "safe_read";
  const descriptor = managedTool(name);
  if (descriptor || name.startsWith("mcp__")) {
    if (contactsHostApproval(descriptor, input)) return descriptor?.name === "call_sensitive_tool" ? "dangerous" : "ambiguous";
    if (computerHostApproval(descriptor)) {
      if (computerDangerousCall(descriptor, input)) return "dangerous";
      const action = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>)["name"] : undefined;
      return typeof action === "string" && READ_ONLY_COMPUTER_TOOLS.has(action) ? "safe_read" : "ambiguous";
    }
    if (descriptor?.serverId === COMPUTER_PROVIDER && descriptor.name === "list_tools") return "safe_read";
    return descriptor?.requiresPermission === false ? "safe_read" : "ambiguous";
  }
  if (name === "read" || name === "grep" || name === "find" || name === "ls") {
    const path = toolPath(input, ".");
    if (!path) return "ambiguous";
    if (credentialPath.test(path)) return "dangerous";
    return authorizedPathAccess(path, false, control) ? "safe_read" : "dangerous";
  }
  if (name === "write" || name === "edit") {
    const path = toolPath(input);
    if (!path) return "ambiguous";
    if (credentialPath.test(path)) return "dangerous";
    return authorizedPathAccess(path, true, control) === "read_write" ? "workspace_write" : "dangerous";
  }
  if (name === "bash" || name === "powershell") {
    const record = input && typeof input === "object" ? input as Record<string, unknown> : {};
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (!command) return "ambiguous";
    if (dangerousCommand.test(command) || credentialPath.test(command)) return "dangerous";
    if (shellMeta.test(command)) return "ambiguous";
    const normalized = command.toLowerCase();
    const args = command.split(/\s+/u);
    const safeGitInspection = args[0] === "git" && (args[1] === "diff" || args[1] === "show")
      && args.includes("--no-ext-diff") && args.includes("--no-textconv")
      && args.slice(2).every(arg => ["--no-ext-diff", "--no-textconv", "--stat"].includes(arg));
    if (["pwd", "ls", "dir", "git status", "git log"].includes(normalized) || safeGitInspection) {
      return "safe_command";
    }
  }
  return "ambiguous";
}

function policyRisk(risk: ToolRisk): PolicyRisk {
  if (risk === "safe_read") return "read_only";
  if (risk === "safe_command") return "low";
  if (risk === "workspace_write") return "medium";
  if (risk === "dangerous") return "critical";
  return "high";
}

function policyObservation(name: string, input: unknown, risk: ToolRisk): PolicyObservation {
  const direct = mcp?.tools.find((tool) => tool.runtimeName === name);
  const bridged = direct ?? mcp?.tools.find((tool) => name === "mcp__" + tool.serverId + "__" + tool.name);
  if (bridged) return {
    subjectKind: bridged.policySubject ?? "mcp",
    risk: policyRisk(risk),
    toolProviderId: bridged.serverId,
    toolName: bridged.name,
  };
  if (name === "read" || name === "grep" || name === "find" || name === "ls" || name === "write" || name === "edit") {
    const rawPath = toolPath(input, name === "read" || name === "grep" || name === "find" || name === "ls" ? "." : undefined);
    const canonical = rawPath ? resolveReviewPath(rawPath, workspaceRoot) : undefined;
    const inWorkspace = canonical !== undefined && isContained(workspaceRoot, canonical);
    const workspaceRelativePath = inWorkspace ? relative(workspaceRoot, canonical).split(sep).join("/") : undefined;
    return {
      subjectKind: inWorkspace
        ? (name === "write" || name === "edit" ? "file_write" : "file_read")
        : "extra_directory",
      risk: policyRisk(risk),
      ...(workspaceRelativePath ? { workspaceRelativePath } : {}),
      toolName: name,
    };
  }
  if (name === "bash" || name === "powershell") return { subjectKind: "command", risk: policyRisk(risk), toolName: name };
  return { subjectKind: "resource", risk: policyRisk(risk), toolName: name };
}

async function orderedPolicyDecision(
  ctx: any,
  control: Control,
  observation: PolicyObservation,
  toolCall: { toolName: string; input: unknown },
): Promise<PolicyDecisionReply | "too_large"> {
  const stale: PolicyDecisionReply = { decision: "stale", ownerUserInstructions: [] };
  if (!ctx.hasUI) return stale;
  const encoded = Buffer.from(JSON.stringify({
    format: 1,
    policyGeneration: control.policyGeneration,
    toolCall,
    ...observation,
  }), "utf8").toString("base64url");
  if (encoded.length > MAX_POLICY_DECISION_ENVELOPE_CHARACTERS) return "too_large";
  const response = await ctx.ui.input(POLICY_DECISION_REQUEST_PREFIX + encoded, "");
  const decisions = ["allow", "deny", "ask", "default", "stale", "delegated_allow"];
  if (decisions.includes(response)) return { decision: response, ownerUserInstructions: [] };
  if (typeof response !== "string" || response.length > MAX_POLICY_DECISION_REPLY_CHARACTERS) return stale;
  try {
    const value = JSON.parse(response);
    if (!value || Object.keys(value).sort().join(",") !== "decision,ownerUserInstructions" || !decisions.includes(value.decision)
      || !Array.isArray(value.ownerUserInstructions) || value.ownerUserInstructions.length > 64
      || value.ownerUserInstructions.some((text: unknown) => typeof text !== "string")
      || value.ownerUserInstructions.reduce((size: number, text: string) => size + text.length, 0) > 16_000) return stale;
    return value;
  } catch { return stale; }
}

function ownerReviewContext(ctx: any, ownerUserInstructions: readonly string[]): any {
  // Native IDs only detect a changed branch. Native message contents, including
  // a fork's inherited transcript, never author the approval evidence.
  const boundary = (): string | undefined => {
    try {
      const branch = ctx.sessionManager?.getBranch();
      if (!Array.isArray(branch)) return undefined;
      const ids: string[] = [];
      for (const entry of branch) if (entry?.type === "message" && entry.message?.role === "user") {
        if (typeof entry.id !== "string" || !entry.id) return undefined;
        ids.push(entry.id);
      }
      return JSON.stringify(ids);
    } catch { return undefined; }
  };
  const original = boundary();
  return { cwd: ctx.cwd, model: ctx.model, modelRegistry: ctx.modelRegistry, signal: ctx.signal,
    sessionManager: { getBranch: () => original !== undefined && boundary() === original
      ? ownerUserInstructions.map(content => ({ type: "message", message: { role: "user", content } })) : [] } };
}

function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const candidate = message as { role?: string; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) return "";
  return candidate.content
    .filter((block): block is { type: "text"; text: string } => !!block && typeof block === "object" && (block as any).type === "text" && typeof (block as any).text === "string")
    .map((block) => block.text)
    .join("\n");
}

function learnedCachePayload(payload: unknown, model: { api?: string; provider?: string; id?: string; baseUrl?: string } | undefined): unknown {
  if (model?.api !== "openai-completions" || !model.provider || !model.id || !model.baseUrl
    || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  try {
    const home = process.env.PI_CODING_AGENT_DIR;
    if (!home || !isAbsolute(home)) return payload;
    const path = resolve(home, "request-option-compatibility.json");
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024 || relative(path, realpathSync(path)) !== "") return payload;
    const url = new URL(model.baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return payload;
    url.hash = "";
    const routeKey = createHash("sha256").update(JSON.stringify(["pi-cache-v1", model.api, url.href])).digest("hex");
    const key = JSON.stringify([model.provider, model.id, routeKey]);
    const rules = JSON.parse(readFileSync(path, "utf8"));
    if (rules?.version !== 1 || !rules.routes || rules.routes[key]?.supportsLongCacheRetention !== false) return payload;
    const next = { ...payload } as Record<string, unknown>;
    delete next.prompt_cache_key;
    delete next.prompt_cache_retention;
    return next;
  } catch { return payload; }
}

function completeChatToolHistory(payload: unknown, model: { api?: string } | undefined): unknown {
  if (model?.api !== "openai-completions" || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return payload;
  const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
  let changed = false;
  let resultOccurrences = new Map<unknown, { keep: boolean[]; next: number }>();
  const messages: unknown[] = [];
  for (const rawMessage of record.messages) {
    const message = rawMessage && typeof rawMessage === "object" && !Array.isArray(rawMessage)
      ? rawMessage as Record<string, unknown>
      : undefined;
    if (message?.role === "assistant") {
      resultOccurrences = new Map();
      if (Array.isArray(message.tool_calls)) {
        const removedIds = new Set<unknown>();
        const kept = message.tool_calls.filter((rawCall) => {
          const call = rawCall && typeof rawCall === "object" && !Array.isArray(rawCall)
            ? rawCall as Record<string, unknown>
            : undefined;
          if (call?.type !== "function") return true;
          const fn = call.function && typeof call.function === "object" && !Array.isArray(call.function)
            ? call.function as Record<string, unknown>
            : undefined;
          if (nonempty(call.id) && nonempty(fn?.name)) return true;
          removedIds.add(call.id);
          return false;
        });
        if (kept.length !== message.tool_calls.length) {
          for (const rawCall of message.tool_calls) {
            const call = rawCall && typeof rawCall === "object" && !Array.isArray(rawCall)
              ? rawCall as Record<string, unknown>
              : undefined;
            if (!removedIds.has(call?.id)) continue;
            let occurrences = resultOccurrences.get(call?.id);
            if (!occurrences) {
              occurrences = { keep: [], next: 0 };
              resultOccurrences.set(call?.id, occurrences);
            }
            const fn = call?.function && typeof call.function === "object" && !Array.isArray(call.function)
              ? call.function as Record<string, unknown>
              : undefined;
            occurrences.keep.push(call?.type !== "function" || (nonempty(call.id) && nonempty(fn?.name)));
          }
          changed = true;
          const next = { ...message };
          if (kept.length > 0) next.tool_calls = kept;
          else {
            delete next.tool_calls;
            if (next.content == null || next.content === ""
              || (Array.isArray(next.content) && next.content.length === 0)) continue;
          }
          messages.push(next);
          continue;
        }
      }
    } else if (message?.role === "tool") {
      const occurrences = resultOccurrences.get(message.tool_call_id);
      if (!nonempty(message.tool_call_id)
        || (occurrences !== undefined && occurrences.keep[occurrences.next++] !== true)) {
        changed = true;
        continue;
      }
    } else {
      resultOccurrences = new Map();
    }
    messages.push(rawMessage);
  }
  return changed ? { ...record, messages } : payload;
}

type ChatToolHistoryModel = { api?: string; compat?: Readonly<Record<string, unknown>> };

function boundedChatToolIds(payload: unknown, model: ChatToolHistoryModel | undefined): unknown {
  // Some Chat endpoints use opaque IDs to carry tool thought signatures.
  if (model?.api !== "openai-completions" || model.compat?.maxToolCallIdLength !== 64
    || !payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.messages)) return payload;
  const ids = new Set<string>();
  for (const rawMessage of record.messages) {
    if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) continue;
    const message = rawMessage as Record<string, unknown>;
    if (typeof message.tool_call_id === "string") ids.add(message.tool_call_id);
    if (Array.isArray(message.tool_calls)) {
      for (const rawCall of message.tool_calls) {
        if (rawCall && typeof rawCall === "object" && !Array.isArray(rawCall) && typeof (rawCall as Record<string, unknown>).id === "string") {
          ids.add((rawCall as Record<string, unknown>).id as string);
        }
      }
    }
  }
  const mapped = new Map<string, string>();
  const reserved = new Set([...ids].filter((id) => id.length <= 64));
  for (const id of ids) {
    if (id.length <= 64) continue;
    let salt = 0;
    let candidate: string;
    do {
      candidate = "call_" + createHash("sha256").update(salt ? id + ":" + String(salt) : id).digest("hex").slice(0, 48);
      salt += 1;
    } while (reserved.has(candidate));
    reserved.add(candidate);
    mapped.set(id, candidate);
  }
  if (mapped.size === 0) return payload;
  return {
    ...record,
    messages: record.messages.map((rawMessage) => {
      if (!rawMessage || typeof rawMessage !== "object" || Array.isArray(rawMessage)) return rawMessage;
      const message = rawMessage as Record<string, unknown>;
      let next = message;
      if (typeof message.tool_call_id === "string" && mapped.has(message.tool_call_id)) {
        next = { ...next, tool_call_id: mapped.get(message.tool_call_id) };
      }
      if (Array.isArray(message.tool_calls) && message.tool_calls.some((call) => call && typeof call === "object" && mapped.has((call as Record<string, unknown>).id as string))) {
        next = {
          ...next,
          tool_calls: message.tool_calls.map((call) => {
            if (!call || typeof call !== "object" || Array.isArray(call)) return call;
            const callRecord = call as Record<string, unknown>;
            return typeof callRecord.id === "string" && mapped.has(callRecord.id)
              ? { ...callRecord, id: mapped.get(callRecord.id) }
              : call;
          })
        };
      }
      return next;
    })
  };
}

function sanitizeChatToolHistory(payload: unknown, model: ChatToolHistoryModel | undefined): unknown {
  return boundedChatToolIds(completeChatToolHistory(payload, model), model);
}

function readMcpDescriptor(): McpDescriptor | undefined {
  if (!mcpDescriptorPath || !mcpToken) return undefined;
  const descriptor = JSON.parse(readFileSync(mcpDescriptorPath, "utf8")) as McpDescriptor;
  if (descriptor.generation !== runtimeGeneration || typeof descriptor.sessionId !== "string" || !descriptor.sessionId ||
    typeof descriptor.targetId !== "string" || !descriptor.targetId || !Array.isArray(descriptor.tools)) {
    throw new Error("Joko MCP descriptor generation fence mismatch");
  }
  if (descriptor.tools.some((tool) => !tool || typeof tool.serverId !== "string" || typeof tool.name !== "string" ||
    (tool.runtimeName !== undefined && typeof tool.runtimeName !== "string") ||
    (tool.activateOnGrant !== undefined && (tool.activateOnGrant !== true || tool.runtimeName !== undefined || tool.policySubject !== "mcp")) ||
    (tool.policySubject !== undefined && !["file_read", "file_write", "command", "network", "mcp", "browser", "resource", "extra_directory"].includes(tool.policySubject)) ||
    typeof tool.description !== "string" || !tool.inputSchema || typeof tool.inputSchema !== "object" ||
    Array.isArray(tool.inputSchema) || (tool.outputSchema !== undefined &&
      (!tool.outputSchema || typeof tool.outputSchema !== "object" || Array.isArray(tool.outputSchema) || tool.outputSchema.type !== "object")) ||
    typeof tool.requiresPermission !== "boolean")) {
    throw new Error("Joko MCP descriptor contains an invalid tool");
  }
  return descriptor;
}

// Read once for the process generation. The descriptor is provisioned by the
// host and generation-fenced; tool arguments can never downgrade this policy.
const mcp = readMcpDescriptor();
const autoReviewer = createPiAutoReviewer({
  platform: process.platform,
  resolvePath: resolveReviewPath,
});

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_MCP_BRIDGE_RESPONSE_BYTES) {
    throw new Error("MCP bridge response exceeded its bounded wire envelope");
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > MAX_MCP_BRIDGE_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("MCP bridge response exceeded its bounded wire envelope");
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function mcpBusinessFailure(content: unknown, details: unknown): string {
  const envelope = details as { jokoMcpBridge?: { truncated?: boolean } } | null | undefined;
  // Pi keeps only the thrown message. A partial preview must not be saved as the complete error.
  if (envelope?.jokoMcpBridge?.truncated === true || !Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string" && part.text.trim() !== "")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function resolvePublishedOptionHelper(): string {
  const runtimeRoot = resolve(getPackageDir());
  if (typeof process.versions.bun === "string" && dirname(process.execPath) === runtimeRoot) {
    // The standalone launch stages this published helper beside the executable.
    // Bun's compiled package resolver does not see the runtime's extra packages.
    return pathToFileURL(resolve(runtimeRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "api", "simple-options.js")).href;
  }
  const runtimePackage = resolve(runtimeRoot, "package.json");
  const nativeRequire = createRequire(runtimePackage);
  const { createJiti } = nativeRequire("jiti");
  return createJiti(runtimePackage).esmResolve("@earendil-works/pi-ai/api/simple-options");
}

export default async function jokoManagedBridge(pi: ExtensionAPI): Promise<void> {
${PROJECT_SNAPSHOT_REGISTRATION}
  const { buildBaseOptions } = await import(resolvePublishedOptionHelper());
  const modelCatalog = createPiModelCatalogAdditions({ buildBaseOptions, clampThinkingLevel });
  const nativeModels = await ModelRuntime.create({
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
    credentials: { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} }
  });
  for (const provider of nativeModels.getProviders()) {
    const extended = modelCatalog.extendProvider(provider, (model) =>
      fastModeForModel(readControl(), model, Number(process.env.JOKO_PI_SUBAGENT_DEPTH) > 0));
    if (extended !== provider) pi.registerProvider(extended);
  }
  const nativeAuthProviderIds: unknown = JSON.parse(process.env.JOKO_PI_NATIVE_AUTH_PROVIDER_IDS ?? "[]");
  const accounts = createPiDeviceAccounts(openAICompletionsApi());
  const deviceModels = JSON.parse(process.env.JOKO_PI_DEVICE_MODELS_PATH
    ? readFileSync(process.env.JOKO_PI_DEVICE_MODELS_PATH, "utf8") : process.env.JOKO_PI_DEVICE_MODELS ?? "{}");
  for (const route of accounts.routes) {
    const models = deviceModels[route.id];
    if (!Array.isArray(models) || !models.length || nativeModels.getProvider(route.id)) continue;
    const base = route.provider && nativeModels.getProvider(route.provider);
    const account = accounts.provider(route.id, base && modelCatalog.extendProvider(base), { modelIds: models.map(row => row.modelId), models });
    if (account) pi.registerProvider(account);
  }
  if (Array.isArray(nativeAuthProviderIds) && nativeAuthProviderIds.includes(modelCatalog.legacyAzureResponsesId)
    && nativeModels.getProvider(modelCatalog.legacyAzureResponsesId) === undefined) {
    const legacy = modelCatalog.legacyAzureResponsesProvider(nativeModels.getProvider("azure"));
    if (legacy !== undefined) pi.registerProvider(legacy);
  }
  // This hook runs on the final Provider-specific payload for every ordinary
  // prompt, steer, follow-up, retry, and queued turn. Orchestrator validates model
  // eligibility before toggling the generation-fenced control value.
  let finalImageRequest: string | undefined;
  let reportedImageRequest = false;
  pi.on("before_provider_request", (event, ctx) => {
    finalImageRequest = undefined;
    hostedExecutor?.assertModel(ctx.model?.provider, ctx.model?.id);
    const fastMode = fastModeForModel(readControl(), ctx.model, Number(process.env.JOKO_PI_SUBAGENT_DEPTH) > 0);
    const prepared = learnedCachePayload(modelCatalog.prepareProviderPayload(ctx.model, event.payload, fastMode) ?? event.payload, ctx.model);
    const request = sanitizeChatToolHistory(prepared, ctx.model);
    if (request == null) return;
    const fitted = fitPiToolRequest(request, ctx.model?.contextWindow, (tokens, window) => {
      finalImageRequest = "images:" + tokens + ":" + window;
    });
    if (fitted !== null) return fitted;
    try {
      ctx.ui.setStatus(${JSON.stringify(PI_REQUEST_WINDOW_STATUS)}, "overflow");
    } finally {
      ctx.abort();
    }
  });

  // Pi may retry or continue after a tool call. Use only a successful last
  // request, and withdraw a previous estimate if a continuation replaced it.
  pi.on("agent_before_settle", (event, ctx) => {
    const status = event.outcome === "completed" ? finalImageRequest : undefined;
    if (status || reportedImageRequest) ctx.ui.setStatus(${JSON.stringify(PI_REQUEST_WINDOW_STATUS)}, status);
    reportedImageRequest = status !== undefined;
  });

  // Override model and direct-user bash execution so provider/MCP credentials
  // inherited by Pi are removed at the process spawn boundary.
  const bashTool = hostedExecutor ? hostedExecutor.createTools("catalog").bash : createBashTool(process.cwd(), {
    exposeSessionEnvironment: false,
    spawnHook: ({ command, cwd, env }) => ({ command, cwd, env: sanitizeEnvironment(env) }),
  });
  const commandPolicies = new Map<string, Control>();
  const takeCommandPolicy = (id: string): Control => {
    const policy = commandPolicies.get(id);
    commandPolicies.delete(id);
    if (policy === undefined) throw new Error("Command has no current execution policy approval");
    assertPolicyUnchanged(policy);
    return policy;
  };
  pi.registerTool({
    ...bashTool,
    execute: async (id, params, signal, onUpdate, ctx) => {
      const policy = hostedExecutor ? undefined : takeCommandPolicy(String(id));
      if (policy !== undefined) await commandGateRequest(ctx, "acquire", String(id));
      try {
        if (policy !== undefined) assertPolicyUnchanged(policy);
        const current = hostedExecutor?.createTools(String(id), signal).bash ?? bashTool;
        return await current.execute(
          id,
          { ...params, timeout: bashTimeout((params as { timeout?: unknown }).timeout) },
          signal,
          onUpdate,
          ctx,
        );
      } finally {
        if (policy !== undefined) await commandGateRequest(ctx, "release", String(id)).catch(() => undefined);
      }
    },
  });
  if (process.platform === "win32" && !hostedExecutor) {
    const powershellTool = createPowerShellTool(process.cwd(), {
      exposeSessionEnvironment: false,
      spawnHook: ({ command, cwd, env }) => ({ command, cwd, env: sanitizeEnvironment(env) }),
    });
    pi.registerTool({
      ...powershellTool,
      execute: async (id, params, signal, onUpdate, ctx) => {
        const timeout = bashTimeout((params as { timeout?: unknown }).timeout);
        const policy = takeCommandPolicy(String(id));
        await commandGateRequest(ctx, "acquire", String(id));
        try {
          assertPolicyUnchanged(policy);
          return await powershellTool.execute(id, { ...params, timeout }, signal, onUpdate, ctx);
        } finally {
          await commandGateRequest(ctx, "release", String(id)).catch(() => undefined);
        }
      },
    });
  }
  const hostedToolNames = new Set(["read", "write", "edit", "ls", "find", "grep", "bash"]);
  if (hostedExecutor) {
    const templates = hostedExecutor.createTools("catalog");
    for (const name of ["read", "write", "edit", "ls", "find", "grep"] as const) {
      const template = templates[name];
      pi.registerTool({ ...template, execute: async (id, params, signal, onUpdate, ctx) => {
        const tool: any = hostedExecutor.createTools(String(id), signal)[name];
        return tool.execute(id, params, signal, onUpdate, ctx);
      } });
    }
  }
  const questionOption = Type.Object({
    label: Type.String({ minLength: 1, maxLength: 512 }),
    description: Type.Optional(Type.String({ maxLength: 2048 })),
  });
  const questionItem = Type.Object({
    question: Type.String({ minLength: 1, maxLength: 4096 }),
    header: Type.Optional(Type.String({ maxLength: 512 })),
    options: Type.Optional(Type.Array(questionOption, { maxItems: 16 })),
    multiSelect: Type.Optional(Type.Boolean()),
  });
  pi.registerTool({
    name: "ask_user_question",
    label: "Ask user question",
    description: "Ask the user one or more typed questions and allow each step to be answered or skipped.",
    parameters: Type.Object({
      questions: Type.Array(questionItem, { minItems: 1, maxItems: 8 }),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        return { content: [{ type: "text", text: "User interaction is unavailable." }], details: { cancelled: true } };
      }
      const fields = params.questions.map((question, questionIndex) => {
        const fieldId = "q" + String(questionIndex + 1);
        const options = Array.isArray(question.options) ? question.options : [];
        const base = {
          id: fieldId,
          label: question.header && question.header.trim() ? question.header.trim() : "Question " + String(questionIndex + 1),
          description: question.question,
          // AskUserQuestion always offers Skip for each step. Keep
          // that native host behavior explicit in the typed descriptor rather
          // than teaching shared UI to recognize a Pi/backend identifier.
          required: false,
        };
        if (options.length === 0) return { ...base, kind: "text", multiline: true };
        const choices = options.map((option, optionIndex) => ({
          id: fieldId + "-option-" + String(optionIndex + 1),
          label: option.label,
          description: option.description,
        }));
        return { ...base, kind: question.multiSelect ? "multiple" : "single", choices, allowOther: true };
      });
      const descriptor = {
        title: params.questions.length === 1 ? "Pi needs your input" : "Pi has " + String(params.questions.length) + " questions",
        prompt: "Answer the questions below to continue the current turn.",
        fields,
      };
      const policy = readControl();
      const raw = await ctx.ui.editor(
        "joko:question\n" + Buffer.from(JSON.stringify(descriptor), "utf8").toString("base64url"),
        "",
      );
      try {
        assertPolicyUnchanged(policy);
      } catch {
        return {
          content: [{ type: "text", text: "The answer was discarded because execution policy changed while the question was pending." }],
          details: { cancelled: true, stalePolicy: true },
        };
      }
      const answers = questionResponse(raw);
      if (typeof answers === "string") {
        return { content: [{ type: "text", text: answers }], details: { cancelled: true, denied: true } };
      }
      if (!answers) {
        return { content: [{ type: "text", text: "The user cancelled the question." }], details: { cancelled: true } };
      }
      const readable: Record<string, string | boolean | string[]> = {};
      params.questions.forEach((question, questionIndex) => {
        const fieldId = "q" + String(questionIndex + 1);
        const keyBase = question.header && question.header.trim() ? question.header.trim() : question.question;
        const key = Object.prototype.hasOwnProperty.call(readable, keyBase) ? keyBase + " #" + String(questionIndex + 1) : keyBase;
        const answer = answers[fieldId];
        const options = Array.isArray(question.options) ? question.options : [];
        const optionLabels = new Map(options.map((option, optionIndex) => [fieldId + "-option-" + String(optionIndex + 1), option.label]));
        if (answer?.kind === "text") readable[key] = answer.value;
        else if (answer?.kind === "boolean") readable[key] = answer.value;
        else if (answer?.kind === "single") {
          readable[key] = answer.selection.kind === "choice"
            ? optionLabels.get(answer.selection.choiceId) ?? answer.selection.choiceId
            : answer.selection.text;
        } else if (answer?.kind === "multiple") {
          readable[key] = [
            ...answer.choiceIds.map((choiceId) => optionLabels.get(choiceId) ?? choiceId),
            ...(answer.otherText === undefined ? [] : [answer.otherText])
          ];
        }
      });
      return {
        content: [{ type: "text", text: "User answers:\n" + JSON.stringify(readable, null, 2) }],
        details: { cancelled: false, answers: readable },
      };
    },
  });
  pi.on("user_bash", () => {
    const local = hostedExecutor ? hostedExecutor.createTools("user-" + randomUUID(), undefined, "user_shell").bashOperations : createLocalBashOperations();
    return {
      operations: {
        exec(command, cwd, options) {
          if (readControl().runtimePolicy === "review_read_only") throw new Error("Reviewer runtime forbids shell execution");
          return local.exec(command, cwd, {
            ...options,
            timeout: bashTimeout(options.timeout),
            env: sanitizeEnvironment(options.env ?? process.env),
          });
        },
      },
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    try {
      // This bridge is loaded last. Freeze the final argument graph before any
      // async review so an earlier handler retaining a reference cannot mutate
      // the actual execution input during the permission window.
      freezeToolInput(event.input);
    } catch {
      return { block: true, reason: "Tool arguments could not be frozen at the final policy boundary" };
    }
    if ((event.toolName === "bash" || event.toolName === "powershell")
      && typeof event.input?.command === "string" && isDesktopInputCommand(event.input.command)) {
      return { block: true, reason: ${JSON.stringify(DESKTOP_INPUT_DENIAL)} };
    }
    let control: Control;
    try {
      control = readControl();
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : "Joko control state unavailable" };
    }
    if (snapshotNames.size) {
      return control.runtimePolicy === "review_read_only" && snapshotNames.has(event.toolName)
        ? undefined : { block: true, reason: "Only pinned project tools are available before checkout" };
    }
    if (hostedExecutor) {
      if (event.toolName === "powershell") return { block: true, reason: "PowerShell is unavailable through the task executor" };
      const readOnly = ["read", "ls", "find", "grep"].includes(event.toolName);
      if (control.runtimePolicy === "review_read_only" && !readOnly) {
        return { block: true, reason: "The current execution mode permits only workspace reads" };
      }
      if (hostedToolNames.has(event.toolName)) {
        // The authenticated source executor authorizes every actual operation,
        // with the original task's roots, policy and interaction authority.
        // Classifying against this computer's shadow files would grant the
        // wrong authority and may inspect the provider owner's private files.
        return;
      }
      if (hostedExecutor.trust === "guest") {
        const allowed = new Set(["ask_user_question", "joko_load_tool", "subagent", "subagent_status",
          ...(mcp?.tools.map(tool => tool.runtimeName ?? "mcp__" + tool.serverId + "__" + tool.name) ?? [])]);
        if (!allowed.has(event.toolName)) return { block: true, reason: "Shared Agent tool is outside the task executor allowlist" };
      }
    }
    const risk = classifyTool(event.toolName, event.input, control);
    if (control.runtimePolicy === "review_read_only") {
      const readTool = event.toolName === "read" || event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls";
      return readTool && risk === "safe_read"
        ? undefined
        : { block: true, reason: "Reviewer runtime permits only canonical bounded read, grep, find, and ls operations" };
    }
    const localReview = autoReviewer.classify({ event, control, workspaceRoot, ctx });
    if (control.planMode && (localReview.tier !== "green" || (risk !== "safe_read" && risk !== "safe_command"))) {
      return { block: true, reason: "Plan mode blocked a tool outside the read-only allowlist" };
    }
    const reviewInput = (event.toolName === "write" || event.toolName === "edit") ? { path: toolPath(event.input) } : event.input;
    const ordered = await orderedPolicyDecision(ctx, control, policyObservation(event.toolName, event.input, risk), { toolName: event.toolName, input: reviewInput });
    if (ordered === "too_large") return { block: true, reason: "The tool request is too large to review. Split it into smaller operations." };
    const orderedDecision = ordered.decision;
    try {
      assertPolicyUnchanged(control);
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : "Joko policy changed while ordered rules were evaluated" };
    }
    const allow = (): void => {
      if (!hostedExecutor && (event.toolName === "bash" || event.toolName === "powershell")) {
        commandPolicies.set(event.toolCallId, control);
      }
    };
    if (orderedDecision === "stale") return { block: true, reason: "Ordered policy evaluation was unavailable or stale" };
    if (orderedDecision === "deny") return { block: true, reason: "The current owner policy or delegated task authority denied this tool call" };
    // The host binds Contacts write consent to the same active input and rechecks it at the effect boundary.
    if (contactsHostApproval(managedTool(event.toolName), event.input)) return allow();
    if (computerHostApproval(managedTool(event.toolName))) return allow();
    if (orderedDecision === "allow" || orderedDecision === "delegated_allow") return allow();
    // Full Access is the user's explicit acceptance of execution with the Pi
    // process account. Immutable reviewer and Plan Mode boundaries above still
    // dominate it, but ordinary risk classification must not silently turn
    // Full Access back into Ask.
    if (orderedDecision !== "ask" && control.permissionMode === "bypassPermissions") return allow();
    if (orderedDecision !== "ask" && control.permissionMode === "ask" && localReview.tier === "green" && risk === "safe_read") return allow();

    let decision: { verdict: "allow" | "block" | "ask"; reason: string; safeAlternative?: string };
    if (orderedDecision !== "ask" && control.permissionMode === "auto") {
      decision = await autoReviewer.review({
        ctx: ownerReviewContext(ctx, ordered.ownerUserInstructions),
        event,
        control,
        workspaceRoot,
        readControl,
        notifyUnavailable: (message: string) => {
          if (ctx.hasUI) ctx.ui.notify(message, "warning");
        },
      });
      if (decision.verdict === "allow") return allow();
      if (decision.verdict === "block") {
        const alternative = decision.safeAlternative ? " Safe alternative: " + decision.safeAlternative : "";
        return { block: true, reason: "Auto-review blocked this tool call: " + decision.reason + alternative };
      }
    } else {
      decision = { verdict: "ask", reason: orderedDecision === "ask" ? "An ordered owner policy rule requires confirmation." : localReview.reason };
    }

    if (!ctx.hasUI) return { block: true, reason: "This tool call requires explicit user confirmation, but the Joko interaction bridge is unavailable" };
    const confirmed = await ctx.ui.confirm(
      "joko:permission:" + event.toolName,
      decision.reason + "\n\nBounded arguments:\n" + localReview.evidence,
    );
    try {
      assertPolicyUnchanged(control);
    } catch (error) {
      return { block: true, reason: error instanceof Error ? error.message : "Joko policy changed while permission was pending" };
    }
    if (!confirmed) return { block: true, reason: "The user declined this tool call" };
    return allow();
  });

  let pendingTransientPrompt: ReturnType<typeof takeTransientPrompt>;
  let activeTransientPrompt: (NonNullable<typeof pendingTransientPrompt> & { timestamp: number }) | undefined;
  pi.on("before_agent_start", async (event, ctx) => {
    const control = readControl();
    const systemPrompt = hostedExecutor ? event.systemPrompt + "\n\n" + hostedExecutor.environmentNote : undefined;
    if (control.runtimePolicy === "review_read_only") return systemPrompt === undefined ? undefined : { systemPrompt };
    pendingTransientPrompt = takeTransientPrompt(event.prompt);
    ctx.ui.setStatus("joko-plan", control.planMode ? "plan" : undefined);
    if (!control.planMode) return systemPrompt === undefined ? undefined : { systemPrompt };
    return {
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      message: {
        customType: "joko-plan-mode",
        display: false,
        content: "[JOKO PLAN MODE ACTIVE]\nExplore with read-only tools, ask clarifying questions, and produce a concrete numbered implementation plan. Do not modify files or external state until the user approves the plan.",
      },
    };
  });

  // Pi supplies a deep copy to context handlers. The original user message
  // remains the input to native history, recovery and durable fingerprinting.
  pi.on("message_start", ({ message }) => {
    if (message.role !== "user") return;
    const pending = pendingTransientPrompt;
    activeTransientPrompt = pending !== undefined && pending.prompt === userPromptText(message)
      ? { ...pending, timestamp: message.timestamp }
      : undefined;
    pendingTransientPrompt = undefined;
  });
  pi.on("context", ({ messages }) => {
    const transient = activeTransientPrompt;
    if (transient === undefined) return;
    const user = messages.findLast((message): message is UserMessage => message.role === "user");
    if (user?.timestamp !== transient.timestamp || userPromptText(user) !== transient.prompt) return;
    const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
    user.content = [...content, ...transient.blocks];
    return { messages };
  });
  pi.on("agent_settled", () => {
    finalImageRequest = undefined;
    reportedImageRequest = false;
    pendingTransientPrompt = undefined;
    activeTransientPrompt = undefined;
  });

  pi.on("agent_end", async (event, ctx) => {
    commandPolicies.clear();
    const control = readControl();
    if (!control.planMode || !ctx.hasUI || event.willRetry) return;
    const plan = [...event.messages].reverse().map(messageText).find(Boolean);
    if (!plan) return;
    const rawChoice = await ctx.ui.select("joko:plan-review\n" + plan, ["Execute plan", "Stay in plan mode", "Refine plan"]);
    let current: Control;
    try {
      current = assertPolicyUnchanged(control);
    } catch {
      ctx.ui.notify("The plan response was discarded because execution policy changed.", "warning");
      return;
    }
    const choice = planReviewResponse(rawChoice);
    if (choice?.decision === "execute") {
      writeControl(advancePolicy({ ...current, planMode: false }));
      ctx.ui.setStatus("joko-plan", undefined);
      const executionMessage = choice.feedback.trim()
        ? "The user approved the plan with this guidance:\n" + choice.feedback.trim() + "\n\nExecute it now, preserving the agreed order and safety constraints."
        : "The user approved the plan. Execute it now, preserving the agreed order and safety constraints.";
      pi.sendUserMessage(executionMessage, {
        deliverAs: "followUp",
        triggerTurn: true,
      });
    } else if (choice?.decision === "refine") {
      const refinement = choice.feedback.trim();
      if (refinement) pi.sendUserMessage(refinement, { deliverAs: "followUp", triggerTurn: true });
      else ctx.ui.notify("Add feedback before asking Pi to refine the plan.", "warning");
    }
  });

  pi.registerCommand("plan", {
    description: "Toggle Joko plan mode",
    handler: async (args, ctx) => {
      const control = readControl();
      if (control.runtimePolicy === "review_read_only") throw new Error("Reviewer runtime policy is immutable and cannot enter plan mode");
      const requested = args.trim().toLowerCase();
      const enabled = requested === "on" ? true : requested === "off" ? false : !control.planMode;
      writeControl(advancePolicy({ ...control, planMode: enabled }));
      ctx.ui.setStatus("joko-plan", enabled ? "plan" : undefined);
      ctx.ui.notify(enabled ? "Plan mode enabled" : "Plan mode disabled", "info");
    },
  });

  pi.registerCommand("joko-navigate-tree", {
    description: "Navigate the native Pi entry tree through the Joko host",
    handler: async (args, ctx) => {
      const payload = JSON.parse(Buffer.from(args.trim(), "base64url").toString("utf8")) as {
        entryId?: string;
        summarize?: boolean;
        customInstructions?: unknown;
      };
      if (!payload.entryId) throw new Error("Missing native entry id");
      const customInstructions = typeof payload.customInstructions === "string"
        ? payload.customInstructions.trim().slice(0, 4_000)
        : undefined;
      const result = await ctx.navigateTree(payload.entryId, {
        summarize: payload.summarize ?? false,
        ...(payload.summarize === true && customInstructions ? { customInstructions } : {})
      });
      if (result.cancelled) throw new Error("Native tree navigation was cancelled");
      if (result.editorText !== undefined) ctx.ui.setEditorText(result.editorText);
      ctx.ui.notify("joko:navigate-complete:" + payload.entryId, "info");
    },
  });

  pi.registerCommand("joko-rebuild-context", {
    description: "Replace native context at a Joko recovery boundary",
    handler: async (args, ctx) => {
      const encoded = args.trim();
      if (!encoded || encoded.length > 4_096 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
        throw new Error("Invalid context rebuild descriptor");
      }
      const descriptorBytes = Buffer.from(encoded, "base64url");
      if (descriptorBytes.toString("base64url") !== encoded) throw new Error("Invalid context rebuild descriptor");
      const descriptor = JSON.parse(descriptorBytes.toString("utf8")) as {
        format?: unknown;
        fileName?: unknown;
        byteLength?: unknown;
        sha256?: unknown;
        reason?: unknown;
        captureSetup?: boolean;
      };
      const artifactCapacityBytes = Number(process.env.JOKO_PI_ARTIFACT_CAPACITY_BYTES);
      if (!Number.isSafeInteger(artifactCapacityBytes) || artifactCapacityBytes < 1) {
        throw new Error("Context rebuild Artifact capacity is unavailable");
      }
      if (
        descriptor.format !== 1 ||
        typeof descriptor.fileName !== "string" ||
        !/^joko-context-rebuild-[a-f0-9-]{36}\.txt$/.test(descriptor.fileName) ||
        !Number.isSafeInteger(descriptor.byteLength) ||
        (descriptor.byteLength as number) < 1 ||
        (descriptor.byteLength as number) > artifactCapacityBytes ||
        typeof descriptor.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(descriptor.sha256)
      ) {
        throw new Error("Invalid context rebuild Artifact descriptor");
      }
      const artifactRootValue = process.env.TEMP;
      if (!artifactRootValue) throw new Error("Context rebuild Artifact root is unavailable");
      const artifactRoot = realpathSync(artifactRootValue);
      if (descriptor.captureSetup === true && (!isAbsolute(artifactRootValue) || resolve(artifactRootValue) !== resolve(artifactRoot))) {
        throw new Error("Unsafe context rebuild receipt directory");
      }
      const candidate = resolve(artifactRoot, descriptor.fileName);
      const linkInfo = lstatSync(candidate);
      const canonical = realpathSync(candidate);
      if (!isContained(artifactRoot, canonical) || linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        throw new Error("Invalid context rebuild Artifact source");
      }
      let handoffBytes: Buffer;
      try {
        handoffBytes = readFileSync(canonical);
      } finally {
        try { unlinkSync(candidate); } catch {}
      }
      if (
        handoffBytes.byteLength !== descriptor.byteLength ||
        createHash("sha256").update(handoffBytes).digest("hex") !== descriptor.sha256
      ) {
        throw new Error("Context rebuild Artifact integrity check failed");
      }
      const handoff = handoffBytes.toString("utf8");
      if (!Buffer.from(handoff, "utf8").equals(handoffBytes) || !handoff.trim()) {
        throw new Error("Invalid context rebuild handoff");
      }
      const reason = descriptor.reason === "context_overflow" || descriptor.reason === "prompt_timeout" || descriptor.reason === "message_rewind"
        ? descriptor.reason
        : "message_deletion";
      let setupReceipt: string | undefined;
      const result = await ctx.newSession({
        setup: async (sessionManager) => {
          sessionManager.appendCustomMessageEntry(
            "joko-context-rebuild-handoff",
            handoff,
            false,
            { reason },
          );
          // Pi 1.5.2 keeps setup-only Sessions in memory. Capture the native
          // records, but leave the live manager's first exclusive write alone.
          if (descriptor.captureSetup === true) {
            setupReceipt = JSON.stringify({
              fileName: descriptor.fileName,
              sessionFile: sessionManager.getSessionFile(),
              header: sessionManager.getHeader(),
              entries: sessionManager.getEntries(),
            });
          }
        },
      });
      if (result.cancelled) throw new Error("Native context rebuild was cancelled");
      if (descriptor.captureSetup === true) {
        if (!setupReceipt || realpathSync(artifactRootValue) !== artifactRoot) throw new Error("Missing context rebuild setup");
        writeFileSync(candidate + ".setup", setupReceipt, { flag: "wx", mode: 0o600 });
      }
    },
  });

  pi.registerCommand("joko-reset-context", {
    description: "Replace native context with an empty Pi session through the Joko host",
    handler: async (args, ctx) => {
      // Deliberately omit setup/parentSession. The clear command must create a truly
      // empty JSONL rather than smuggling prior transcript content into context.
      const encoded = args.trim();
      const descriptor = encoded === "" ? undefined : resetDescriptor(encoded);
      const current = (ctx as any).sessionManager;
      if (descriptor !== undefined && current !== undefined) {
        const currentFile = current.getSessionFile?.();
        const currentId = current.getSessionId?.();
        if (typeof currentFile !== "string"
            || resolve(currentFile) !== resolve(descriptor.source.opaqueRef)
            || currentId !== descriptor.source.nativeSessionId) {
          throw new Error("Context reset source identity changed");
        }
      }
      const result = await ctx.newSession(descriptor === undefined ? undefined : {
        setup: async (sessionManager) => writeResetReceipt(descriptor, sessionManager),
      });
      if (result.cancelled) throw new Error("Native context reset was cancelled");
    },
  });

  if (mcp) {
    // Keep the native registry and the original execution/approval handlers.
    // The full workbench schemas alone can exhaust a small model's window.
    // Pi projects hidden declarations out of both the prompt and the wire.
    const catalog = new Set<string>();
    const grouped = new Set(${JSON.stringify(PI_ON_DEMAND_SERVERS)});
    for (const descriptor of mcp.tools) {
      const toolName = descriptor.runtimeName ?? "mcp__" + descriptor.serverId + "__" + descriptor.name;
      if (toolName === "joko_load_tool") throw new Error("Reserved tool name");
      if (grouped.has(descriptor.serverId) || (descriptor.serverId === "joko_collaboration" &&
        ${JSON.stringify(PI_ON_DEMAND_COLLABORATION)}.includes(descriptor.name))) {
        catalog.add(toolName);
      }
      pi.registerTool({
        name: toolName,
        label: descriptor.name,
        description: descriptor.description,
        parameters: descriptor.inputSchema as any,
        async execute(_id, params, signal, _onUpdate, ctx) {
          if (typeof _id !== "string" || _id.length < 1 || _id.length > 1024 || _id.includes("\0") || /[\r\n]/u.test(_id)) {
            throw new Error("MCP bridge tool-call identity is invalid");
          }
          if (!ctx.hasUI) throw new Error("The original tool turn bridge is unavailable");
          const captureRequest = Buffer.from(JSON.stringify({ requestId: _id, serverId: descriptor.serverId, toolName: descriptor.name }), "utf8").toString("base64url");
          const rootRequired = requiresNativeRootCall(descriptor, params);
          const nativeRootProof = rootRequired ? await ctx.ui.input(NATIVE_ROOT_REQUEST_PREFIX + captureRequest, "") : undefined;
          if (rootRequired && (typeof nativeRootProof !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(nativeRootProof))) throw new Error("Ask the parent agent to request owner input.");
          const partnerLearningProof = await ctx.ui.input(PARTNER_LEARNING_REQUEST_PREFIX + captureRequest, "");
          if (partnerLearningProof !== "untracked" && (typeof partnerLearningProof !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(partnerLearningProof))) {
            throw new Error("The original tool turn was not acknowledged");
          }
          signal?.throwIfAborted();
          const response = await fetch(mcp.endpoint, {
            method: "POST",
            redirect: "error",
            headers: {
              "authorization": "Bearer " + mcpToken,
              "content-type": "application/json",
              "x-joko-pi-generation": String(runtimeGeneration),
            },
            body: JSON.stringify({
              requestId: _id,
              serverId: descriptor.serverId,
              toolName: descriptor.name,
              arguments: params,
              generation: runtimeGeneration,
              sessionId: mcp.sessionId,
              targetId: mcp.targetId,
              ...(partnerLearningProof === "untracked" ? {} : { partnerLearningProof }),
              ...(nativeRootProof === undefined ? {} : { nativeRootProof }),
            }),
            signal,
          });
          if (!response.ok) throw new Error("MCP bridge request failed with status " + response.status);
          const body = await readBoundedJson(response) as { content?: unknown; details?: unknown; isError?: boolean; error?: string; errorCode?: McpBridgeErrorCode } | null;
          signal?.throwIfAborted();
          if (!body || typeof body !== "object") throw new Error("MCP bridge returned an invalid JSON body");
          if (body.isError) {
            const code = body.errorCode;
            const message = body.error || (code ? "" : mcpBusinessFailure(body.content, body.details)) || "MCP tool failed";
            const failure = new Error((code ? "[" + code + "] " : "") + message) as Error & { code?: McpBridgeErrorCode; details?: unknown };
            if (code) failure.code = code;
            if (body.details !== undefined) failure.details = body.details;
            throw failure;
          }
          const content = Array.isArray(body.content)
            ? body.content
            : [{ type: "text", text: typeof body.content === "string" ? body.content : JSON.stringify(body.content ?? null) }];
          return { content, details: body.details };
        },
      });
    }
    if (catalog.size) {
      let selected: string | undefined;
      const description = "Load one workbench tool's full parameter schema for the next request. Then call it by its exact name. Loading a new tool replaces the previous selection.";
      pi.registerTool({
        name: "joko_load_tool",
        label: "Load workbench tool",
        description,
        parameters: Type.Object({ name: Type.String({ description: "Exact name from the available tools." }) }, { additionalProperties: false }),
        prepareLoadout({ declared }) {
          const names = declared.map(tool => tool.name).filter(name => catalog.has(name));
          if (!names.length) return { hiddenDeclarations: ["joko_load_tool"] };
          return {
            descriptions: { joko_load_tool: description + " Available tools: " + names.join(", ") },
            hiddenDeclarations: names.filter(name => name !== selected),
          };
        },
        async execute(_id, { name }, signal) {
          signal?.throwIfAborted();
          const active = pi.getActiveTools();
          if (!catalog.has(name) || !active.includes(name)) throw new Error("That workbench tool is unavailable.");
          selected = name;
          pi.setActiveTools(active);
          return { content: [{ type: "text", text: "Loaded " + name + ". Use its declared parameters." }], details: { name } };
        },
      });
      pi.on("agent_end", event => {
        if (selected === undefined || event.willRetry) return;
        selected = undefined;
        pi.setActiveTools(pi.getActiveTools());
      });
    }
  }

  let compactionParent: { entryId: string | null; reason: string } | undefined;
  pi.on("session_before_compact", (event, ctx) => {
    // Pi omits a truncated attempt before preparing its automatic retry.
    // A small retention budget can leave only the original prompt to
    // summarize. Do not spend another request rewriting that sole input.
    if (ctx.mode === "rpc" && event.reason === "overflow" && event.willRetry) {
      const visible = event.branchEntries.filter(entry => entry.type === "message" && entry.message.role !== "system");
      const last = visible.at(-1);
      const { messagesToSummarize, turnPrefixMessages, previousSummary } = event.preparation;
      if (visible.length === 2 && visible[0]?.type === "message" && visible[0].message.role === "user"
        && last?.type === "message" && last.message.role === "assistant" && last.message.stopReason === "length"
        && !previousSummary && !messagesToSummarize.length && turnPrefixMessages.length === 1
        && turnPrefixMessages[0]?.role === "user") {
        compactionParent = undefined;
        return { cancel: true };
      }
    }
    compactionParent = ctx.mode === "rpc"
      ? { entryId: ctx.sessionManager.getLeafId(), reason: event.reason } : undefined;
  });
  pi.on("session_compact_failed", () => { compactionParent = undefined; });
  pi.on("session_compact", (event, ctx) => {
    finalImageRequest = undefined;
    const before = compactionParent;
    compactionParent = undefined;
    if (ctx.mode !== "rpc" || before === undefined || event.reason !== before.reason) return;
    // The published runtime appends and synchronously persists the compaction
    // before this hook. Read its current leaf rather than matching summary
    // text: repeated summaries can make event.compactionEntry refer to an
    // earlier entry in the published runtime.
    const entry = ctx.sessionManager.getLeafEntry();
    if (entry?.type !== "compaction" || ctx.sessionManager.getLeafId() !== entry.id || entry.parentId !== before.entryId) return;
    ctx.ui.setStatus(COMPACTION_IDENTITY_STATUS_KEY, JSON.stringify({
      entryId: entry.id, parentEntryId: entry.parentId, reason: event.reason
    }));
  });

  pi.on("turn_end", (event, ctx) => {
    if (ctx.mode !== "rpc" || event.message.role !== "assistant") return;
    // The published runtime has appended this exact message object before
    // turn_end. Object identity selects its persisted entry without searching
    // for the latest reply or comparing a user's/model's message body.
    const entries = ctx.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message === event.message);
    if (entries.length === 1) ctx.ui.setStatus(PARTNER_LEARNING_REPLY_STATUS_KEY, JSON.stringify({ entryId: entries[0]!.id }));
  });

  // Pi exposes the authoritative tool registry to extensions but not through
  // its RPC command union. Publish bounded records through an RPC-supported
  // fire-and-forget status envelope. The Adapter consumes this reserved key
  // internally; it never becomes a user-visible status or durable event.
  pi.on("session_start", (_event, ctx) => {
    if (snapshotNames.size) pi.setActiveTools([...snapshotNames]);
    else restoreCheckoutTools(ctx);
    // Pi restores previously removed tools as inactive. Only an explicit
    // change in this task's managed grant can add those names again.
    if (!snapshotNames.size && !hostedExecutor && mcp && readControl().runtimePolicy === "standard") {
      const active = new Set(pi.getActiveTools());
      const size = active.size;
      for (const tool of mcp.tools) {
        if (tool.activateOnGrant) active.add("mcp__" + tool.serverId + "__" + tool.name);
      }
      if (active.size !== size) pi.setActiveTools([...active]);
    }
    if (hostedExecutor?.trust === "guest") {
      const allowed = new Set([...hostedToolNames, "ask_user_question", "joko_load_tool", "subagent", "subagent_status",
        ...(mcp?.tools.map(tool => tool.runtimeName ?? "mcp__" + tool.serverId + "__" + tool.name) ?? [])]);
      pi.setActiveTools(pi.getActiveTools().filter(name => allowed.has(name)));
    }
    if (ctx.mode !== "rpc") return;
    try {
      const tools = pi.getAllTools().map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        promptGuidelines: tool.promptGuidelines,
        sourceInfo: tool.sourceInfo,
      }));
      const catalogText = JSON.stringify({
        format: 1,
        complete: true,
        activeToolNames: pi.getActiveTools(),
        tools,
      });
      const byteLength = Buffer.byteLength(catalogText, "utf8");
      if (byteLength > MAX_RUNTIME_TOOL_CATALOG_BYTES) {
        ctx.ui.setStatus(RUNTIME_TOOL_CATALOG_STATUS_KEY, JSON.stringify({
          format: 1,
          complete: false,
          reason: "catalog_too_large",
        }));
        return;
      }
      const catalogBytes = Buffer.from(catalogText, "utf8");
      const sha256 = createHash("sha256").update(catalogBytes).digest("hex");
      const catalogId = sha256;
      const count = Math.ceil(catalogBytes.byteLength / RUNTIME_TOOL_CATALOG_CHUNK_BYTES);
      for (let index = 0; index < count; index += 1) {
        const payload = catalogBytes
          .subarray(index * RUNTIME_TOOL_CATALOG_CHUNK_BYTES, (index + 1) * RUNTIME_TOOL_CATALOG_CHUNK_BYTES)
          .toString("base64url");
        ctx.ui.setStatus(RUNTIME_TOOL_CATALOG_STATUS_KEY, JSON.stringify({
          format: 1,
          catalogId,
          index,
          count,
          byteLength: catalogBytes.byteLength,
          sha256,
          payload,
        }));
      }
    } catch {
      ctx.ui.setStatus(RUNTIME_TOOL_CATALOG_STATUS_KEY, JSON.stringify({
        format: 1,
        complete: false,
        reason: "capture_failed",
      }));
    }
  });
}
`;
