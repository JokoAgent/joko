import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import {
  JokoError,
  NATIVE_PROMPT_IMAGE_MEDIA_TYPES,
  nativePromptAudioSuffix,
  redactCodexMemoryToolEvent,
  redactSecrets,
  validInputMentionRanges,
  type AdapterContext,
  type ArtifactMentionResolver,
  type BlobRef,
  type EventPayload,
  type InteractionDecision,
  type InteractionPayload,
  type ManagedProviderOperationLease,
  type PromptInput,
  type UsageSnapshot
} from "@joko/core";
import { hasAudioWebmTracks, WEBM_PREFIX_LIMIT } from "./local-audio.js";
import { prepareWorkspaceDirectoryReference } from "@joko/runtime-governance";
import { adapterError, isCodexRequestBudgetRejection, nativeTurnErrorTag, publicNativeTurnError } from "./errors.js";
import {
  commandApprovalAvailability,
  isJsonObject,
  numberValue,
  objectValue,
  optionalString,
  parseThreadItem,
  parseTurn,
  ProtocolShapeError,
  stringValue,
  type JsonObject,
  type JsonValue,
  type NativeThreadItem,
  type NativeUserInput,
  type RpcId,
  type ScalarCommandApprovalDecision
} from "./protocol.js";
import { CODEX_FILE_CHANGE_FALLBACK, projectCodexFileApproval, projectCodexFileChanges } from "./file-change.js";
import { codexTokenCounts, codexTokenKeys, finiteToken } from "./token-usage.js";

export interface ResolvedBlob {
  readonly data: Uint8Array;
  readonly mimeType?: string;
}

export interface ResolvedCodexSkill {
  readonly name: string;
  readonly path: string;
  readonly defaultPrompt?: string;
  readonly assertCurrent: () => void;
  readonly assertFilesCurrent: (signal: AbortSignal) => Promise<void>;
}

export interface CodexInputResolvers {
  readonly readBlob?: (blob: BlobRef) => Promise<ResolvedBlob>;
  readonly resolveFile?: (blob: BlobRef, context: AdapterContext, format?: "audio") => Promise<string>;
  readonly resolveArtifactMention?: ArtifactMentionResolver;
  readonly resolveSkillMention?: (mention: Extract<PromptInput["mentions"][number], { readonly kind: "resource" }>, context: AdapterContext) => Promise<ResolvedCodexSkill>;
  readonly resolveLeadingSkill?: (name: string) => Promise<ResolvedCodexSkill | undefined>;
  readonly maximumBlobBytes?: number;
  readonly maximumAggregateBlobBytes?: number;
  readonly maximumFileBytes?: number;
  readonly maximumPromptTextBytes?: number;
  readonly maximumInputItems?: number;
}

const DEFAULT_MAXIMUM_BLOB_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAXIMUM_AGGREGATE_BLOB_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAXIMUM_FILE_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAXIMUM_PROMPT_TEXT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAXIMUM_INPUT_ITEMS = 256;
const MAXIMUM_INTERACTION_QUESTIONS = 3;
const MAXIMUM_INTERACTION_OPTIONS = 10;
const MAXIMUM_INTERACTION_ID_CHARS = 256;
const MAXIMUM_INTERACTION_TEXT_CHARS = 1_000;
const MAXIMUM_INTERACTION_ANSWER_CHARS = 2_000;
const MAXIMUM_PERMISSION_SUMMARY_CHARS = 4_000;
const MAXIMUM_TRACKED_TOOL_ITEMS = 2_048;
const MAXIMUM_PLAN_INPUT_BYTES = 256 * 1024;
export const CODEX_SAMPLING_INTERRUPTED_PREFIX = "codex_sampling_interrupted:";

export interface TranslatorState {
  threadId?: string;
  activeTurnId?: string;
  activePlan?: { readonly turnId: string; readonly input: string };
  nativeReconnect?: { readonly turnId: string; readonly attempt: number; readonly maxAttempts: number };
  usage?: { readonly snapshot: UsageSnapshot; readonly threadId?: string; readonly turnId?: string };
  observedFastMode?: boolean | "ultrafast";
  readonly itemNames: Map<string, string>;
  readonly itemInputs: Map<string, string>;
  readonly samplingItems: Map<string, string>;
  readonly terminalTurnIds: Set<string>;
}

export function createTranslatorState(threadId?: string): TranslatorState {
  return {
    ...(threadId === undefined ? {} : { threadId }),
    itemNames: new Map(),
    itemInputs: new Map(),
    samplingItems: new Map(),
    terminalTurnIds: new Set()
  };
}

export interface PreparedCodexPrompt {
  readonly input: readonly NativeUserInput[];
  readonly assertCurrent: () => void;
  readonly assertFilesCurrent: (signal: AbortSignal) => Promise<void>;
}

export async function translatePromptInput(
  input: PromptInput,
  context: AdapterContext,
  resolvers: CodexInputResolvers,
  supportsLocalAudio = false
): Promise<PreparedCodexPrompt> {
  for (const mention of input.mentions) {
    if (mention.kind === "workspace_file" && mention.lineRange === undefined) continue;
    if (mention.kind === "workspace_directory" && mention.lineRange === undefined && context.target.trusted
      && context.target.remoteWorkspace === undefined && context.hostedExecution === undefined
      && context.runtimePolicy !== "review_read_only") continue;
    if (mention.kind === "resource" && resolvers.resolveSkillMention !== undefined
      && context.assertResourceMentionCurrent !== undefined) continue;
    if (mention.kind === "artifact") {
      if (resolvers.resolveArtifactMention === undefined) throw unsupportedMention();
      if (mention.reference.length === 0 || mention.reference.length > 1_024
        || /[\u0000-\u001f\u007f]/u.test(mention.reference) || mention.lineRange !== undefined) {
        throw adapterError({
          code: "CODEX_ARTIFACT_REFERENCE_INVALID",
          message: "An Artifact mention requires a bounded canonical identity.",
          phase: "dispatch",
          recovery: "Choose the Artifact again from its source task's current catalog."
        });
      }
      continue;
    }
    throw unsupportedMention();
  }
  const result: NativeUserInput[] = [];
  const maximumPromptTextBytes = positiveBound(
    resolvers.maximumPromptTextBytes,
    DEFAULT_MAXIMUM_PROMPT_TEXT_BYTES,
    "prompt text"
  );
  const maximumInputItems = positiveBound(
    resolvers.maximumInputItems,
    DEFAULT_MAXIMUM_INPUT_ITEMS,
    "input item"
  );
  const inputItemCount = (input.text.length === 0 ? 0 : 1)
    + input.images.length
    + input.files.length
    + input.mentions.length;
  if (inputItemCount > maximumInputItems) {
    throw adapterError({
      code: "CODEX_INPUT_ITEM_LIMIT",
      message: "The Codex prompt contains too many input items.",
      phase: "dispatch",
      recovery: "Reduce the number of attachments and mentions before retrying."
    });
  }
  if (input.mentionRanges !== undefined && !validInputMentionRanges(input.text, input.mentions, input.mentionRanges, input.pastedTextRanges)) {
    throw adapterError({ code: "CODEX_MENTION_RANGE_INVALID", message: "The selected input occurrence is no longer valid.",
      phase: "dispatch", recovery: "Select the input again in the current draft." });
  }
  const leadingCommand = /^(\s*)(\/[^\s/]+)(?=\s|$)/u.exec(input.text);
  const leadingRange = leadingCommand === null ? undefined : input.mentionRanges?.find(range =>
    range.start === leadingCommand[1]!.length && range.end === leadingCommand[1]!.length + leadingCommand[2]!.length
    && input.mentions[range.mentionIndex]?.kind === "resource");
  let promptText = input.text;
  const textParts: string[] = [];
  if (Buffer.byteLength(input.text, "utf8") > maximumPromptTextBytes) {
    throw adapterError({
      code: "CODEX_PROMPT_TOO_LARGE",
      message: "The Codex prompt text exceeds the configured input limit.",
      phase: "dispatch",
      recovery: "Shorten the prompt or attach bounded workspace files instead."
    });
  }
  const maximumBlobBytes = positiveBound(
    resolvers.maximumBlobBytes,
    DEFAULT_MAXIMUM_BLOB_BYTES,
    "image blob"
  );
  const maximumAggregateBlobBytes = positiveBound(
    resolvers.maximumAggregateBlobBytes,
    DEFAULT_MAXIMUM_AGGREGATE_BLOB_BYTES,
    "aggregate image blob"
  );
  let aggregateBlobBytes = 0;
  const maximumFileBytes = Math.min(
    positiveBound(resolvers.maximumFileBytes, DEFAULT_MAXIMUM_FILE_BYTES, "file blob"),
    positiveBound(context.artifactCapacityBytes, DEFAULT_MAXIMUM_FILE_BYTES, "Artifact capacity")
  );
  const mentionAuthorities: Array<() => void> = [];
  const fileProofs: Array<(signal: AbortSignal) => Promise<void>> = [];
  const appendSkill = (resolved: ResolvedCodexSkill, assertCurrent: () => void): void => {
    if (resolved.name.trim().length === 0 || resolved.name.length > 256 || /[\u0000-\u001f\u007f]/u.test(resolved.name)
      || !isAbsolute(resolved.path) || resolved.path.length > 4_096 || /[\u0000-\u001f\u007f]/u.test(resolved.path)) {
      throw unsupportedMention();
    }
    assertCurrent();
    mentionAuthorities.push(assertCurrent);
    fileProofs.push(resolved.assertFilesCurrent);
    result.push({ type: "skill", name: resolved.name, path: resolved.path });
  };
  const leadingSkill = resolvers.resolveLeadingSkill && leadingCommand && input.disposition === "prompt"
    && input.images.length === 0 && input.files.length === 0 && input.mentions.length === 0
    && (input.pastedTextRanges?.length ?? 0) === 0
    ? await resolvers.resolveLeadingSkill(leadingCommand[2]!.slice(1)) : undefined;
  if (leadingSkill && leadingCommand) {
    appendSkill(leadingSkill, leadingSkill.assertCurrent);
    promptText = input.text.slice(leadingCommand[0].length).trim() || leadingSkill.defaultPrompt?.trim() || "";
  }
  for (const image of input.images) {
    if (!Number.isSafeInteger(image.blob.byteLength) || image.blob.byteLength < 0) {
      throw adapterError({
        code: "CODEX_IMAGE_REFERENCE_INVALID",
        message: "An image attachment has an invalid immutable size reference.",
        phase: "dispatch",
        recovery: "Recreate the image attachment from immutable artifact storage."
      });
    }
    aggregateBlobBytes += image.blob.byteLength;
    if (image.blob.byteLength > maximumBlobBytes || aggregateBlobBytes > maximumAggregateBlobBytes) {
      throw adapterError({
        code: "CODEX_IMAGE_TOO_LARGE",
        message: "The image attachments exceed the configured Codex input limit.",
        phase: "dispatch",
        recovery: "Resize the image and retry the prompt."
      });
    }
    if (resolvers.readBlob === undefined) {
      throw adapterError({
        code: "CODEX_IMAGE_RESOLVER_MISSING",
        message: "Image input is unavailable because no immutable blob reader is configured.",
        phase: "dispatch",
        recovery: "Configure the artifact blob reader before sending images."
      });
    }
    const resolved = await resolvers.readBlob(image.blob).catch(() => {
      throw adapterError({
        code: "CODEX_IMAGE_UNAVAILABLE",
        message: "An image attachment could not be loaded from artifact storage.",
        phase: "dispatch",
        retryable: true,
        recovery: "Restore the immutable image artifact and retry."
      });
    });
    if (resolved.data.byteLength > maximumBlobBytes
      || resolved.data.byteLength > maximumAggregateBlobBytes) {
      throw adapterError({
        code: "CODEX_IMAGE_TOO_LARGE",
        message: "The resolved image data exceeds the configured Codex input limit.",
        phase: "dispatch",
        recovery: "Restore a bounded immutable image artifact before retrying."
      });
    }
    const digest = createHash("sha256").update(resolved.data).digest("hex");
    if (resolved.data.byteLength !== image.blob.byteLength || digest.toLowerCase() !== image.blob.sha256.toLowerCase()) {
      throw adapterError({
        code: "CODEX_IMAGE_INTEGRITY_FAILED",
        message: "An image attachment no longer matches its immutable artifact reference.",
        phase: "dispatch",
        recovery: "Restore the original image artifact before retrying."
      });
    }
    const mimeType = resolved.mimeType ?? image.blob.mimeType;
    if (!NATIVE_PROMPT_IMAGE_MEDIA_TYPES.includes(mimeType.toLowerCase())) {
      throw adapterError({
        code: "CODEX_IMAGE_TYPE_UNSUPPORTED",
        message: "The selected image format is not supported by this Codex adapter.",
        phase: "dispatch",
        recovery: "Use PNG, JPEG, WebP, or GIF."
      });
    }
    if (mimeType.toLowerCase() === "image/gif" && context.target.remoteWorkspace === undefined
      && context.hostedExecution === undefined && context.runtimePolicy !== "review_read_only" && resolvers.resolveFile !== undefined) {
      // The native image preparation retains the first frame. Keep the
      // original GIF available as an ordinary attachment in the same turn.
      const path = await resolveManagedFile(image.blob, context, resolvers);
      await verifyFileContent(path, image.blob, context.signal);
      fileProofs.push(signal => verifyFileContent(path, image.blob, signal));
      textParts.push(`Attached file: ${JSON.stringify({ name: image.blob.fileName ?? basename(path), path })}`);
    }
    result.push({
      type: "image",
      url: `data:${mimeType};base64,${Buffer.from(resolved.data).toString("base64")}`
    });
  }
  for (const file of input.files) {
    validateFileBlob(file.blob, maximumFileBytes, "CODEX_FILE_REFERENCE_INVALID");
    const candidate = supportsLocalAudio && context.target.remoteWorkspace === undefined && context.hostedExecution === undefined
      && context.runtimePolicy !== "review_read_only"
      ? nativePromptAudioSuffix({ ...file.blob, fileName: file.workspacePath ?? file.blob.fileName })
      : undefined;
    const resolvePath = () => file.workspacePath === undefined
      ? resolveManagedFile(file.blob, context, resolvers, candidate === undefined ? undefined : "audio")
      : resolveWorkspacePath(context.target.workspaceRoot, file.workspacePath);
    const path = await resolvePath();
    const audio = candidate !== undefined && nativePromptAudioSuffix({ ...file.blob, fileName: path }) === candidate;
    const header = audio && candidate === ".webm" && !file.blob.mimeType.trim().toLowerCase().startsWith("audio/")
      ? Buffer.alloc(Math.min(WEBM_PREFIX_LIMIT, file.blob.byteLength)) : undefined;
    await verifyFileContent(path, file.blob, context.signal, header);
    if (audio && (header === undefined || hasAudioWebmTracks(header, file.blob.byteLength))) {
      fileProofs.push(async signal => {
        if (await resolvePath() !== path) throw fileIntegrityError();
        await verifyFileContent(path, file.blob, signal);
      });
      result.push({ type: "localAudio", path });
      continue;
    }
    textParts.push(`Attached file: ${JSON.stringify({
      name: file.blob.fileName ?? basename(path),
      path
    })}`);
  }
  for (const [mentionIndex, mention] of input.mentions.entries()) {
    if (mention.kind === "workspace_file") {
      const path = await resolveWorkspacePath(context.target.workspaceRoot, mention.reference);
      textParts.push(`Workspace file reference: ${JSON.stringify({ name: mention.label, path })}`);
      continue;
    }
    if (mention.kind === "workspace_directory") {
      const unavailable = () => adapterError({ code: "CODEX_WORKSPACE_DIRECTORY_UNAVAILABLE",
        message: "The selected workspace directory is unavailable or changed while input was prepared.",
        phase: "dispatch", retryable: true, recovery: "Choose the directory again from the current Workspace." });
      const directory = await prepareWorkspaceDirectoryReference(context.target.workspaceRoot, mention.reference).catch(() => { throw unavailable(); });
      mentionAuthorities.push(() => {
        try { directory.assertCurrent(); }
        catch { throw unavailable(); }
      });
      textParts.push(`Workspace directory reference: ${JSON.stringify({ name: mention.label, path: directory.path })}`);
      continue;
    }
    if (mention.kind === "resource") {
      context.assertResourceMentionCurrent!(mention);
      const resolved = await resolvers.resolveSkillMention!(mention, context);
      appendSkill(resolved, () => {
        context.assertResourceMentionCurrent!(mention);
        resolved.assertCurrent();
      });
      if (leadingRange?.mentionIndex === mentionIndex) {
        promptText = input.text.slice(leadingRange.end).trim() || resolved.defaultPrompt?.trim() || "";
      }
      continue;
    }
    if (mention.kind !== "artifact") throw unsupportedMention();
    const resolved = await resolvers.resolveArtifactMention!(
      mention.reference,
      mention.sourceSessionId,
      context,
      context.signal
    ).catch(() => {
      context.signal.throwIfAborted();
      throw adapterError({
        code: "CODEX_ARTIFACT_UNAVAILABLE",
        message: "The referenced Artifact is unavailable in its source task.",
        phase: "dispatch",
        retryable: true,
        recovery: "Refresh the source task's Artifact catalog and explicitly retry."
      });
    });
    if (resolved.blob.id !== mention.reference) {
      throw adapterError({
        code: "CODEX_ARTIFACT_REFERENCE_INVALID",
        message: "The resolved Artifact does not match its canonical identity.",
        phase: "dispatch",
        recovery: "Choose the Artifact again from its source task's current catalog."
      });
    }
    validateFileBlob(resolved.blob, maximumFileBytes, "CODEX_ARTIFACT_REFERENCE_INVALID");
    const path = await validateRegularFile(resolved.path);
    await verifyFileContent(path, resolved.blob, context.signal);
    const assertArtifactCurrent = (): void => {
      try { resolved.assertCurrent(); }
      catch {
        context.signal.throwIfAborted();
        throw adapterError({
          code: "CODEX_ARTIFACT_UNAVAILABLE",
          message: "The referenced Artifact changed in its source task while input was prepared.",
          phase: "dispatch",
          recovery: "Refresh the source task's Artifact catalog and explicitly retry."
        });
      }
    };
    assertArtifactCurrent();
    mentionAuthorities.push(assertArtifactCurrent);
    textParts.push(`Artifact reference: ${JSON.stringify({ name: mention.label, path })}`);
  }
  const combinedText = [...(promptText.length > 0 ? [promptText] : []), ...textParts].join("\n\n");
  if (Buffer.byteLength(combinedText, "utf8") > maximumPromptTextBytes) {
    throw adapterError({
      code: "CODEX_PROMPT_TOO_LARGE",
      message: "The Codex prompt text exceeds the configured input limit.",
      phase: "dispatch",
      recovery: "Shorten the prompt or attach bounded workspace files instead."
    });
  }
  // Approved Skills use their exact native Skill input; file references remain text.
  if (combinedText.length > 0) {
    const textInput = { type: "text" as const, text: combinedText, text_elements: [] };
    if (leadingSkill) result.push(textInput);
    else result.unshift(textInput);
  }
  if (result.length === 0) {
    throw adapterError({
      code: "CODEX_PROMPT_EMPTY",
      message: "The Codex prompt contains no supported input.",
      phase: "dispatch",
      recovery: "Add text or a supported attachment."
    });
  }
  const assertCurrent = (): void => {
    context.signal.throwIfAborted();
    for (const assertMentionCurrent of mentionAuthorities) assertMentionCurrent();
  };
  assertCurrent();
  return { input: result, assertCurrent, assertFilesCurrent: async (signal) => {
    signal.throwIfAborted();
    assertCurrent();
    for (const proof of fileProofs) { await proof(signal); signal.throwIfAborted(); assertCurrent(); }
  } };
}

function unsupportedMention(): Error {
  return adapterError({
    code: "CODEX_MENTION_KIND_UNSUPPORTED",
    message: "The selected mention is not available for this native input.",
    phase: "dispatch",
    recovery: "Choose an input advertised by this Backend's current catalog."
  });
}

type ManagedResponsesEvidence = Pick<ManagedProviderOperationLease, "hasUpstreamServerError" | "hasUpstreamStreamInterruption" | "hasUpstreamQuotaExceeded" | "requestBudgetId">;

function observedResponseFailure(
  state: TranslatorState, threadId: unknown, turnId: unknown, evidence: ManagedResponsesEvidence, error: unknown
): "server_error" | "eof" | "quota" | "budget" | undefined {
  if (typeof threadId !== "string" || threadId !== state.threadId
    || typeof turnId !== "string" || turnId !== state.activeTurnId) return undefined;
  if (evidence.hasUpstreamServerError?.(threadId, turnId)) return "server_error";
  if (evidence.hasUpstreamQuotaExceeded?.(threadId, turnId)) return "quota";
  if (isCodexRequestBudgetRejection(error, evidence.requestBudgetId?.(threadId, turnId))) return "budget";
  return evidence.hasUpstreamStreamInterruption?.(threadId, turnId) ? "eof" : undefined;
}

export class CodexEventTranslator {
  translate(method: string, params: JsonValue, state: TranslatorState,
    options: ManagedResponsesEvidence & { readonly observeNativeReconnect?: boolean } = {}): readonly EventPayload[] {
    switch (method) {
      case "turn/started": {
        const record = objectValue(params, "turn started");
        const turn = parseTurn(record["turn"]);
        if (state.terminalTurnIds.has(turn.id)) return [];
        if (state.activeTurnId !== undefined && state.activeTurnId !== turn.id) return [];
        if (state.threadId === undefined && typeof record["threadId"] === "string") state.threadId = record["threadId"];
        state.activeTurnId = turn.id;
        return [];
      }
      case "turn/completed": {
        const record = objectValue(params, "turn completed");
        const turn = parseTurn(record["turn"]);
        if (state.activePlan?.turnId === turn.id && record["threadId"] !== state.threadId) return [];
        if (state.terminalTurnIds.has(turn.id)) return [];
        if (state.activeTurnId !== undefined && state.activeTurnId !== turn.id) {
          rememberTerminal(state.terminalTurnIds, turn.id);
          return [];
        }
        const failure = turn.status === "failed" ? publicNativeTurnError(turn.error,
          observedResponseFailure(state, record["threadId"], turn.id, options, turn.error)) : undefined;
        const sampling = options.observeNativeReconnect && turn.status !== "completed"
          && record["threadId"] === state.threadId && samplingStreamFailure(turn.error, failure?.code)
          ? failSamplingItems(state, turn.id) : [];
        if (record["threadId"] === state.threadId) clearSamplingItems(state, turn.id);
        if (state.activeTurnId === turn.id) state.activeTurnId = undefined;
        rememberTerminal(state.terminalTurnIds, turn.id);
        const reconnect = record["threadId"] === state.threadId
          ? finishCodexReconnect(state, turn.id, turn.status === "failed" ? "exhausted" : turn.status === "interrupted" ? "aborted" : "succeeded")
          : [];
        const plan = state.activePlan?.turnId === turn.id ? state.activePlan : undefined;
        if (plan !== undefined) state.activePlan = undefined;
        if (failure !== undefined) {
          return [
            ...sampling,
            ...reconnect,
            { type: "error", error: failure, terminal: true },
            { type: "done", outcome: "failed" }
          ];
        }
        return [
          ...sampling,
          ...reconnect,
          ...(plan === undefined || turn.status !== "completed" ? [] : [{
            type: "tool_result" as const, callId: `plan:${turn.id}`, name: "update_plan", output: "", isError: false
          }]),
          { type: "done", outcome: turn.status === "interrupted" ? "aborted" : "completed" }
        ];
      }
      case "turn/plan/updated":
        return planUpdatedEvents(params, state);
      case "item/agentMessage/delta": {
        const event = deltaEvent("text_delta", params);
        if (options.observeNativeReconnect && event.delta && isJsonObject(params)
          && params["threadId"] === state.threadId && typeof params["turnId"] === "string" && params["turnId"] === state.activeTurnId
          && event.blockId.length > 0 && event.blockId.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(event.blockId)) {
          rememberItemName(state.samplingItems, event.blockId, params["turnId"]);
        }
        return event.delta ? [...finishCodexReconnectForOutput(state, params), event] : [event];
      }
      case "item/plan/delta":
        return [deltaEvent("text_delta", params, "plan")];
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const event = deltaEvent("thinking_delta", params);
        return event.delta ? [...finishCodexReconnectForOutput(state, params), event] : [event];
      }
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const record = objectValue(params, "tool output delta");
        const itemId = stringValue(record["itemId"], "tool item id");
        return [{
          type: "tool_update",
          callId: itemId,
          name: state.itemNames.get(itemId) ?? "tool",
          outputMode: "append",
          output: safeText(typeof record["delta"] === "string" ? record["delta"] : "", 64 * 1024)
        }];
      }
      case "item/commandExecution/terminalInteraction": {
        const record = objectValue(params, "terminal interaction");
        const itemId = stringValue(record["itemId"], "terminal item id");
        return [{
          type: "tool_update",
          callId: itemId,
          name: state.itemNames.get(itemId) ?? "command",
          outputMode: "append",
          output: "[interactive terminal input delivered]"
        }];
      }
      case "item/mcpToolCall/progress": {
        const record = objectValue(params, "MCP progress");
        const itemId = stringValue(record["itemId"], "MCP item id");
        return [redactCodexMemoryToolEvent({
          type: "tool_update",
          callId: itemId,
          name: state.itemNames.get(itemId) ?? "mcp_tool",
          outputMode: "replace",
          output: safeText(typeof record["message"] === "string" ? record["message"] : "", 8_192)
        })];
      }
      case "item/started": {
        const events = this.#itemStarted(params, state);
        return state.nativeReconnect && events.some(event => event.type === "tool_start")
          ? [...finishCodexReconnectForOutput(state, params), ...events] : events;
      }
      case "item/updated": {
        const events = this.#itemUpdated(params, state);
        return state.nativeReconnect && events.some(event => event.type === "tool_start")
          ? [...finishCodexReconnectForOutput(state, params), ...events] : events;
      }
      case "item/completed": {
        const events = this.#itemCompleted(params, state);
        return state.nativeReconnect && events.some(event => event.type === "message_complete" && event.role === "assistant" || event.type === "tool_result")
          ? [...finishCodexReconnectForOutput(state, params), ...events] : events;
      }
      case "thread/tokenUsage/updated": {
        const record = objectValue(params, "token usage");
        const usage = usageFromNotification(record, state.observedFastMode);
        const previous = state.usage?.threadId === record["threadId"] ? state.usage?.snapshot : undefined;
        if (previous !== undefined ? codexTokenKeys.every(key => usage[key] <= previous[key])
          : codexTokenKeys.every(key => (usage.lastRequestTokens ?? usage)[key] === 0)) return [];
        state.usage = {
          snapshot: usage,
          threadId: typeof record["threadId"] === "string" ? record["threadId"] : undefined,
          turnId: typeof record["turnId"] === "string" ? record["turnId"] : undefined
        };
        return [{ type: "usage", usage }];
      }
      case "thread/name/updated":
        return [{ type: "session_changed" }];
      case "error": {
        const record = objectValue(params, "Codex error");
        const error = publicNativeTurnError(record["error"], record["willRetry"] === false || record["willRetry"] === undefined
          ? observedResponseFailure(state, record["threadId"], record["turnId"], options, record["error"]) : undefined);
        if (options.observeNativeReconnect && record["willRetry"] === true && error.code === "NETWORK_ERROR") {
          const progress = codexReconnectProgress(record["error"]);
          if (progress !== undefined) {
            if (!state.activeTurnId || !state.threadId || record["turnId"] !== state.activeTurnId || record["threadId"] !== state.threadId) return [];
            const previous = state.nativeReconnect;
            if (previous?.turnId === state.activeTurnId && previous.maxAttempts === progress.maxAttempts
              && previous.attempt >= progress.attempt) return [];
            state.nativeReconnect = { turnId: state.activeTurnId, ...progress };
            return [...failSamplingItems(state, state.activeTurnId), { type: "retry", state: "waiting", ...progress, error: codexReconnectNotice }];
          }
        }
        const sampling = options.observeNativeReconnect && state.activeTurnId !== undefined && state.threadId !== undefined
          && record["threadId"] === state.threadId && record["turnId"] === state.activeTurnId
          && samplingStreamFailure(record["error"], error.code)
          ? failSamplingItems(state, state.activeTurnId) : [];
        return [...sampling, {
          type: "error",
          error,
          terminal: false
        }];
      }
      case "warning":
      case "configWarning":
      case "deprecationNotice":
        return [{ type: "status", key: "backend_warning", text: "Codex reported a runtime warning." }];
      default:
        return [];
    }
  }

  #itemStarted(params: JsonValue, state: TranslatorState): readonly EventPayload[] {
    const item = itemFromNotification(params);
    if (item.type === "contextCompaction") {
      return [{
        type: "compaction",
        reason: "native",
        compactionId: item.id,
        state: "started"
      }];
    }
    if (item.type === "sleep") {
      return this.#sleepProgress(item, state);
    }
    const tool = toolIdentity(item);
    if (tool === undefined) return [];
    rememberItemName(state.itemNames, item.id, tool.name);
    const started: EventPayload = {
      type: "tool_start",
      callId: item.id,
      name: tool.name,
      input: tool.input
    };
    return [item.type === "mcpToolCall" ? redactCodexMemoryToolEvent(started) : started];
  }

  #itemUpdated(params: JsonValue, state: TranslatorState): readonly EventPayload[] {
    const item = itemFromNotification(params);
    if (item.type === "sleep") {
      return this.#sleepProgress(item, state);
    }
    return [];
  }

  #sleepProgress(item: NativeThreadItem, state: TranslatorState): readonly EventPayload[] {
    const identity = toolIdentity(item)!;
    if (!state.itemNames.has(item.id)) {
      rememberItemName(state.itemNames, item.id, identity.name);
      rememberItemName(state.itemInputs, item.id, identity.input);
      return [{
        type: "tool_start",
        callId: item.id,
        name: identity.name,
        input: identity.input
      }];
    }
    if (identity.input !== "Wait" && state.itemInputs.get(item.id) !== identity.input) {
      rememberItemName(state.itemInputs, item.id, identity.input);
      return [{
        type: "tool_update",
        callId: item.id,
        name: identity.name,
        output: "",
        outputMode: "replace",
        input: identity.input
      }];
    }
    return [];
  }

  #itemCompleted(params: JsonValue, state: TranslatorState): readonly EventPayload[] {
    const item = itemFromNotification(params);
    switch (item.type) {
      case "agentMessage": {
        const record = objectValue(params, "completed item");
        if (record["threadId"] === state.threadId && state.samplingItems.get(item.id) === record["turnId"]) state.samplingItems.delete(item.id);
        const text = typeof item["text"] === "string" ? safeText(item["text"], 1024 * 1024) : "";
        const observed = state.usage;
        const snapshot = observed?.threadId !== undefined && observed.turnId !== undefined
          && observed.threadId === record["threadId"] && observed.turnId === record["turnId"] ? observed.snapshot : undefined;
        return [{
          type: "message_complete",
          role: "assistant",
          blocks: [{ kind: "text", text }],
          nativeHistory: { identity: { entryId: item.id } },
          ...(snapshot === undefined ? {} : { usage: messageUsage(snapshot) })
        }];
      }
      case "commandExecution": {
        const output = typeof item["aggregatedOutput"] === "string" ? safeText(item["aggregatedOutput"], 256 * 1024) : "";
        const status = typeof item["status"] === "string" ? item["status"] : "failed";
        return [toolResult(item, state, output, status !== "completed")];
      }
      case "fileChange": {
        const projected = projectCodexFileChanges(item["changes"], safeText);
        const identity = toolIdentity(item)!;
        const started = state.itemNames.has(item.id);
        if (!started) rememberItemName(state.itemNames, item.id, identity.name);
        const output = projected?.summary
          ?? CODEX_FILE_CHANGE_FALLBACK;
        const result = toolResult(item, state, output, item["status"] === "failed" || item["status"] === "declined");
        return started ? [result] : [{
          type: "tool_start",
          callId: item.id,
          name: identity.name,
          input: identity.input
        }, result];
      }
      case "mcpToolCall": {
        const output = mcpToolCallErrorMessage(item) ?? safeMcpResult(item["result"]) ?? "";
        return [redactCodexMemoryToolEvent(toolResult(item, state, output, mcpToolCallFailed(item)))];
      }
      case "dynamicToolCall": {
        const output = item["contentItems"] === undefined ? "" : safeJson(item["contentItems"], 256 * 1024);
        return [toolResult(item, state, output, item["success"] !== true)];
      }
      case "collabAgentToolCall":
        return [toolResult(item, state, safeText(String(item["status"] ?? "completed"), 256), item["status"] === "failed")];
      case "sleep": {
        const identity = toolIdentity(item)!;
        const started = state.itemNames.has(item.id);
        const previousInput = state.itemInputs.get(item.id);
        state.itemInputs.delete(item.id);
        const duration = identity.input === "Wait" ? previousInput : identity.input;
        const summary = duration === undefined || duration === "Wait" ? "Wait completed." : duration;
        if (!started) {
          rememberItemName(state.itemNames, item.id, identity.name);
          return [
            {
              type: "tool_start",
              callId: item.id,
              name: identity.name,
              input: identity.input
            },
            toolResult(item, state, summary, false)
          ];
        }
        const update = identity.input !== "Wait" && identity.input !== previousInput
          ? [{
              type: "tool_update" as const,
              callId: item.id,
              name: identity.name,
              output: "",
              outputMode: "replace" as const,
              input: identity.input
            }]
          : [];
        return [...update, toolResult(item, state, summary, false)];
      }
      case "contextCompaction":
        return [{
          type: "compaction",
          reason: "native",
          compactionId: item.id,
          state: "completed"
        }];
      default:
        return [];
    }
  }
}

function samplingStreamFailure(error: unknown, code: string | undefined): boolean {
  const tag = nativeTurnErrorTag(error);
  return tag === "responseStreamDisconnected" || tag === "responseTooManyFailedAttempts"
    || code === "UPSTREAM_SERVER_ERROR" || code === "UPSTREAM_STREAM_INTERRUPTED";
}

function failSamplingItems(state: TranslatorState, turnId: string): readonly EventPayload[] {
  const events: EventPayload[] = [];
  for (const [itemId, ownerTurnId] of state.samplingItems) {
    if (ownerTurnId !== turnId) continue;
    state.samplingItems.delete(itemId);
    events.push({ type: "status", key: `${CODEX_SAMPLING_INTERRUPTED_PREFIX}${itemId}` });
  }
  return events;
}

function clearSamplingItems(state: TranslatorState, turnId: string): void {
  for (const [itemId, ownerTurnId] of state.samplingItems) {
    if (ownerTurnId === turnId) state.samplingItems.delete(itemId);
  }
}

function codexReconnectProgress(error: JsonValue | undefined): { attempt: number; maxAttempts: number } | undefined {
  if (!isJsonObject(error) || typeof error["message"] !== "string") return undefined;
  const info = error["codexErrorInfo"];
  if (!isJsonObject(info) || !isJsonObject(info["responseStreamDisconnected"])) return undefined;
  // The fixed app-server uses this prefix for its bounded, native reconnect sequence.
  const match = /^Reconnecting(?:\.{3}|…)\s*(\d{1,10})\s*\/\s*(\d{1,10})(?=\s|\(|$)/iu.exec(error["message"].slice(0, 80));
  if (!match) return undefined;
  const attempt = Number(match[1]), maxAttempts = Number(match[2]);
  return attempt > 0 && maxAttempts >= attempt && maxAttempts <= 0xffffffff ? { attempt, maxAttempts } : undefined;
}

function finishCodexReconnectForOutput(state: TranslatorState, params: JsonValue): readonly EventPayload[] {
  return isJsonObject(params) && params["threadId"] === state.threadId && typeof params["turnId"] === "string"
    ? finishCodexReconnect(state, params["turnId"], "succeeded") : [];
}

function finishCodexReconnect(state: TranslatorState, turnId: string,
  result: "succeeded" | "aborted" | "exhausted"): readonly EventPayload[] {
  const reconnect = state.nativeReconnect;
  if (reconnect?.turnId !== turnId) return [];
  state.nativeReconnect = undefined;
  return [{ type: "retry", state: result, attempt: reconnect.attempt, maxAttempts: reconnect.maxAttempts, error: codexReconnectNotice }];
}

const codexReconnectNotice = {
  code: "CODEX_NATIVE_RECONNECT", message: "Codex is reconnecting to the model service.", phase: "stream",
  retryable: true, stateMayHaveChanged: false, recovery: "Wait for the current Codex turn to reconnect."
};

export interface InteractionRequest {
  readonly payload: InteractionPayload;
  readonly toResponse: (decision: InteractionDecision) => JsonValue;
}

export function interactionFromServerRequest(
  requestId: RpcId,
  method: string,
  params: JsonValue,
  cachedFileApproval?: string
): InteractionRequest | undefined {
  const record = objectValue(params, "interaction request");
  const interactionId = interactionIdentity(requestId, method, record);
  if (method === "item/commandExecution/requestApproval") {
    // The stable network approval presentation has different target semantics.
    // Until that target can be projected exactly, leave it to the host's safe
    // native denial instead of presenting a generic command approval.
    if (record["networkApprovalContext"] !== undefined && record["networkApprovalContext"] !== null) return undefined;
    const available = commandApprovalAvailability(record["availableDecisions"], record);
    if (available.malformed) return undefined;
    const choices = commandApprovalChoices(available.decisions);
    if (choices.length === 0) return undefined;
    const command = typeof record["command"] === "string" ? safeText(record["command"], 4_096) : "Command execution";
    const cwd = record["cwd"];
    const directory = typeof cwd === "string" && cwd.trim() !== "" && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(cwd)
      ? `Working directory\n${safeText(cwd, 1_024)}` : undefined;
    const reason = typeof record["reason"] === "string" ? safeText(record["reason"], 1_024) : undefined;
    return {
      payload: {
        id: interactionId,
        kind: "permission",
        title: "Approve command execution",
        toolName: "command",
        summary: [command, directory, reason].filter(Boolean).join("\n\n"),
        risk: "high",
        choices
      },
      toResponse: (decision) => ({ decision: commandApprovalDecision(decision, available.decisions) })
    };
  }
  if (method === "item/fileChange/requestApproval") {
    const reason = typeof record["reason"] === "string" ? safeText(record["reason"], 2_048) : "Apply the proposed workspace change.";
    const files = record["changes"] === undefined || record["changes"] === null
      ? cachedFileApproval : projectCodexFileApproval(record["changes"], safeText);
    const root = typeof record["grantRoot"] === "string" ? safeText(record["grantRoot"], 1_024) : "";
    return {
      payload: {
        id: interactionId,
        kind: "permission",
        title: "Approve file changes",
        toolName: "file_change",
        summary: [files, root === "" ? undefined : `Requested write directory\n${root}`, reason].filter(Boolean).join("\n\n"),
        risk: "high",
        choices: ["allow_once", "deny_once"]
      },
      toResponse: (decision) => ({ decision: approvalDecision(decision) })
    };
  }
  if (method === "item/permissions/requestApproval") {
    const requested = record["permissions"];
    if (!isJsonObject(requested)) return undefined;
    const summary = permissionSummary(requested, record);
    if (summary === undefined) return undefined;
    const permissions = structuredClone(requested);
    return {
      payload: {
        id: interactionId,
        kind: "permission",
        title: "Approve additional permissions",
        toolName: "permissions",
        summary,
        risk: "high",
        choices: ["allow_once", "deny_once"]
      },
      toResponse: (decision) => {
        const selected = selectedDecision(decision);
        return selected === "allow_once"
          ? { permissions, scope: "turn" }
          : { permissions: {}, scope: "turn" };
      }
    };
  }
  if (method === "item/tool/requestUserInput") {
    const questions = Array.isArray(record["questions"]) ? record["questions"] : [];
    // Secret answers must never cross the durable Interaction boundary. Returning
    // no Interaction delegates to the host's native empty-answer response.
    if (questions.some((value) => isJsonObject(value) && (
      value["isSecret"] === true
      || (value["isSecret"] !== undefined && typeof value["isSecret"] !== "boolean")
      || (value["isOther"] !== undefined && typeof value["isOther"] !== "boolean")
    ))) return undefined;
    const projected = projectInteractionQuestions(questions);
    if (projected === undefined || projected.length === 0) return undefined;
    const fields = projected.map((question) => question.field);
    return {
      payload: {
        id: interactionId,
        kind: "question",
        title: "Codex needs input",
        prompt: "Answer the requested fields to continue the turn.",
        fields
      },
      toResponse: (decision) => {
        const answers = Object.create(null) as JsonObject;
        for (const question of projected) {
          if (decision.kind === "cancelled" && decision.questionDenial) {
            answers[question.nativeId] = { answers: [decision.questionDenial] };
            continue;
          }
          const value = decision.kind === "question" ? decision.answers[question.field.id] : undefined;
          const answer = normalizeInteractionAnswer(question, value);
          answers[question.nativeId] = { answers: answer === undefined ? [] : [answer] };
        }
        return { answers };
      }
    };
  }
  return undefined;
}

function deltaEvent(
  type: "text_delta" | "thinking_delta",
  params: JsonValue,
  prefix = ""
): Extract<EventPayload, { readonly type: "text_delta" | "thinking_delta" }> {
  const record = objectValue(params, "content delta");
  const itemId = stringValue(record["itemId"], "delta item id");
  return {
    type,
    blockId: prefix.length === 0 ? itemId : `${prefix}:${itemId}`,
    delta: safeText(typeof record["delta"] === "string" ? record["delta"] : "", 64 * 1024),
    ...(numberValue(record["contentIndex"]) === undefined ? {} : { contentIndex: numberValue(record["contentIndex"]) })
  };
}

function itemFromNotification(params: JsonValue): NativeThreadItem {
  return parseThreadItem(objectValue(params, "item notification")["item"]);
}

export function mcpToolCallFailed(item: NativeThreadItem, status = item["status"]): boolean {
  return status === "failed" || status === "declined" || status === "interrupted"
    || (item["error"] !== null && item["error"] !== undefined);
}

export function mcpToolCallErrorMessage(item: NativeThreadItem): string | undefined {
  const error = item["error"];
  return isJsonObject(error) && typeof error["message"] === "string"
    ? safeText(error["message"], 256 * 1024)
    : undefined;
}

export function safeMcpResult(value: JsonValue | undefined): string | undefined {
  if (!isJsonObject(value)) return value === undefined || value === null ? undefined : safeStructuredOutput(value);
  const parts: string[] = [];
  if (Array.isArray(value["content"])) parts.push(safeStructuredOutput(value["content"]));
  if (value["structuredContent"] !== undefined && value["structuredContent"] !== null) {
    parts.push(safeJson(value["structuredContent"], 256 * 1024));
  }
  const output = parts.filter((part) => part.length > 0).join("\n");
  return output.length === 0 ? undefined : safeText(output, 256 * 1024);
}

export function safeStructuredOutput(value: JsonValue | undefined): string {
  if (typeof value === "string") return safeText(value, 256 * 1024);
  if (Array.isArray(value)) {
    const parts = value.flatMap((part) => {
      if (typeof part === "string") return [safeText(part, 256 * 1024)];
      if (!isJsonObject(part)) return [];
      if (typeof part["text"] === "string") return [safeText(part["text"], 256 * 1024)];
      const type = typeof part["type"] === "string" ? part["type"] : "structured";
      if (/image/i.test(type)) return ["[image output]"];
      if (/audio/i.test(type)) return ["[audio output]"];
      return [safeJson(part, 32 * 1024)];
    });
    return safeText(parts.join("\n") || "[structured output unavailable]", 256 * 1024);
  }
  return value === undefined ? "" : safeJson(value, 256 * 1024);
}

const wrappedProviders = new Set([
  "joko_session_helper", "joko_collaboration", "joko_computer", "joko_contacts", "joko_android", "joko_browser"
]);
const hostedWrappers = new Set([...wrappedProviders].map(id =>
  "joko_source_" + createHash("sha256").update(id).digest("hex").slice(0, 24)));

/** Display only. The original invocation, server, arguments and permission checks stay on the native call. */
export function displayMcpCall(item: JsonObject): JsonObject {
  const server = item["server"];
  if (item["tool"] !== "call_tool" || typeof server !== "string" || server.length > 64) return item;
  const local = /^joko_([a-z_]+)_[a-f0-9]{12}$/u.exec(server)?.[1];
  if (!(local && wrappedProviders.has(local)) && !hostedWrappers.has(server)) return item;
  const input = item["arguments"];
  if (!isJsonObject(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "name") || !Object.hasOwn(input, "args")) return item;
  const name = input["name"];
  if (typeof name !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/u.test(name)
    || name === "call_tool" || name === "list_tools" || name.startsWith("ghost_start_") || !isJsonObject(input["args"])) return item;
  return { tool: name, arguments: input["args"] };
}

export function toolIdentity(item: NativeThreadItem): { readonly name: string; readonly input: string } | undefined {
  switch (item.type) {
    case "commandExecution":
      return { name: "command", input: safeText(typeof item["command"] === "string" ? item["command"] : "Command execution", 8_192) };
    case "fileChange": {
      const projected = projectCodexFileChanges(item["changes"], safeText);
      return {
        name: "file_change",
        input: projected?.input ?? CODEX_FILE_CHANGE_FALLBACK
      };
    }
    case "mcpToolCall": {
      const server = typeof item["server"] === "string" ? safeIdentifier(safeText(item["server"], 128)) : "mcp";
      const call = displayMcpCall(item);
      const tool = typeof call["tool"] === "string" ? safeIdentifier(safeText(call["tool"], 128)) : "tool";
      return { name: `${server}/${tool}`, input: safeJson(call["arguments"] ?? null, 16 * 1024) };
    }
    case "dynamicToolCall": {
      const namespace = typeof item["namespace"] === "string" ? `${safeIdentifier(safeText(item["namespace"], 128))}/` : "";
      const tool = typeof item["tool"] === "string" ? safeIdentifier(safeText(item["tool"], 128)) : "tool";
      return { name: `${namespace}${tool}`, input: safeJson(item["arguments"] ?? null, 16 * 1024) };
    }
    case "collabAgentToolCall":
      return { name: "collaboration", input: safeText(typeof item["prompt"] === "string" ? item["prompt"] : "Agent collaboration", 8_192) };
    case "sleep":
      return { name: "sleep", input: sleepDuration(item)?.text ?? "Wait" };
    default:
      return undefined;
  }
}

/** The native display item carries the requested duration, not elapsed wall time. */
export function sleepDuration(item: JsonObject): { readonly durationMs: number; readonly text: string } | undefined {
  const durationMs = item["durationMs"] ?? item["duration_ms"];
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs > 0 && durationMs < 1_000) return { durationMs, text: `${Math.round(durationMs)}ms` };
  const total = Math.round(durationMs / 1_000);
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (hours === 0 && (seconds > 0 || minutes === 0)) parts.push(`${seconds}s`);
  return { durationMs, text: parts.join(" ") };
}

function toolResult(item: NativeThreadItem, state: TranslatorState, output: string, isError: boolean): EventPayload {
  const name = state.itemNames.get(item.id) ?? toolIdentity(item)?.name ?? "tool";
  state.itemNames.delete(item.id);
  state.itemInputs.delete(item.id);
  return {
    type: "tool_result",
    callId: item.id,
    name,
    output: safeText(output, 256 * 1024),
    isError
  };
}

function messageUsage({ lastRequestTokens: _receipt, ...usage }: UsageSnapshot): UsageSnapshot {
  return usage;
}

function usageFromNotification(record: JsonObject, observedFastMode: boolean | "ultrafast" | undefined): UsageSnapshot {
  const tokenUsage = objectValue(record["tokenUsage"], "thread token usage");
  const last = objectValue(tokenUsage["last"], "last token usage");
  const total = objectValue(tokenUsage["total"], "total token usage");
  const request = codexTokenCounts(last);
  const complete = last["inputTokens"] === request.inputTokens + request.cacheReadTokens + request.cacheWriteTokens
    && last["outputTokens"] === request.outputTokens
    && (last["cachedInputTokens"] === undefined || last["cachedInputTokens"] === request.cacheReadTokens)
    && (last["cacheWriteInputTokens"] === undefined || last["cacheWriteInputTokens"] === request.cacheWriteTokens)
    && request.totalTokens === last["inputTokens"] + request.outputTokens;
  return {
    ...codexTokenCounts(total),
    ...(complete ? { lastRequestTokens: request } : {}),
    contextTokens: finiteToken(last["totalTokens"]),
    ...(finiteToken(tokenUsage["modelContextWindow"]) === 0 ? {} : { contextWindow: finiteToken(tokenUsage["modelContextWindow"]) }),
    pricingContext: {
      inputTokens: finiteToken(last["inputTokens"]),
      ...(observedFastMode === undefined ? {} : { fastMode: observedFastMode })
    },
    cost: 0
  };
}

type InteractionQuestionField = Extract<InteractionPayload, { readonly kind: "question" }>["fields"][number];

interface ProjectedInteractionQuestion {
  readonly nativeId: string;
  readonly field: InteractionQuestionField;
  readonly optionByChoiceId?: ReadonlyMap<string, string>;
  readonly allowsOther: boolean;
}

function projectInteractionQuestions(values: readonly JsonValue[]): readonly ProjectedInteractionQuestion[] | undefined {
  if (values.length === 0 || values.length > MAXIMUM_INTERACTION_QUESTIONS) return undefined;
  const nativeIds = new Set<string>();
  const durableIds = new Set<string>();
  const projected: ProjectedInteractionQuestion[] = [];
  for (const [questionIndex, value] of values.entries()) {
    if (!isJsonObject(value)) return undefined;
    const nativeId = value["id"];
    const question = value["question"];
    if (typeof nativeId !== "string"
      || nativeId.length === 0
      || nativeId.length > MAXIMUM_INTERACTION_ID_CHARS
      || /[\u0000-\u001f\u007f]/.test(nativeId)
      || nativeIds.has(nativeId)
      || typeof question !== "string"
      || question.trim().length === 0) return undefined;
    nativeIds.add(nativeId);
    const fieldId = durableInteractionId(nativeId, "field", questionIndex, durableIds);
    durableIds.add(fieldId);
    if (value["header"] !== undefined && typeof value["header"] !== "string") return undefined;
    const description = typeof value["header"] === "string" && value["header"].trim().length > 0
      ? safeText(value["header"], 256)
      : undefined;
    const rawOptions = value["options"];
    if (rawOptions !== undefined && rawOptions !== null && !Array.isArray(rawOptions)) return undefined;
    if (Array.isArray(rawOptions) && rawOptions.length > MAXIMUM_INTERACTION_OPTIONS) return undefined;
    const optionByChoiceId = new Map<string, string>();
    const choices: { readonly id: string; readonly label: string; readonly description?: string }[] = [];
    if (Array.isArray(rawOptions)) {
      const nativeLabels = new Set<string>();
      const choiceIds = new Set<string>();
      for (const [optionIndex, option] of rawOptions.entries()) {
        if (!isJsonObject(option)
          || typeof option["label"] !== "string"
          || option["label"].trim().length === 0
          || option["label"].length > MAXIMUM_INTERACTION_ANSWER_CHARS
          || (option["description"] !== undefined && typeof option["description"] !== "string")) return undefined;
        const nativeLabel = option["label"];
        if (nativeLabels.has(nativeLabel)) continue;
        nativeLabels.add(nativeLabel);
        const choiceId = durableInteractionId(nativeLabel, `choice-${questionIndex + 1}`, optionIndex, choiceIds);
        choiceIds.add(choiceId);
        optionByChoiceId.set(choiceId, nativeLabel);
        choices.push({
          id: choiceId,
          label: safeText(nativeLabel, 256),
          ...(typeof option["description"] === "string" && option["description"].length > 0
            ? { description: safeText(option["description"], MAXIMUM_INTERACTION_TEXT_CHARS) }
            : {})
        });
      }
    }
    const base = {
      id: fieldId,
      label: safeText(question, MAXIMUM_INTERACTION_TEXT_CHARS),
      ...(description === undefined ? {} : { description }),
      required: true
    };
    projected.push(choices.length === 0
      ? {
          nativeId,
          field: { ...base, kind: "text", multiline: false },
          allowsOther: false
        }
      : {
          nativeId,
          field: { ...base, kind: "single", choices, allowOther: value["isOther"] === true },
          optionByChoiceId,
          allowsOther: value["isOther"] === true
        });
  }
  return projected;
}

function durableInteractionId(
  value: string,
  prefix: string,
  index: number,
  occupied: ReadonlySet<string>
): string {
  const redacted = redactDiagnosticText(value);
  const directlySafe = redacted === value
    && value.length <= 128
    && /^[A-Za-z0-9._:@/-]+$/.test(value)
    && !occupied.has(value);
  if (directlySafe) return value;
  const digest = createHash("sha256").update(`${prefix}\0${index}\0${value}`).digest("hex").slice(0, 24);
  return `${prefix}-${index + 1}-${digest}`;
}

function normalizeInteractionAnswer(
  question: ProjectedInteractionQuestion,
  value: Extract<InteractionDecision, { readonly kind: "question" }>["answers"][string] | undefined
): string | undefined {
  if (value === undefined) return undefined;
  if (question.optionByChoiceId === undefined) {
    if (value.kind === "text") return boundedAnswer(value.value);
    if (value.kind === "boolean") return boundedAnswer(String(value.value));
    return undefined;
  }
  if (value.kind !== "single") return undefined;
  if (value.selection.kind === "choice") {
    return question.optionByChoiceId.get(value.selection.choiceId);
  }
  return question.allowsOther ? boundedAnswer(value.selection.text) : undefined;
}

function boundedAnswer(value: string): string | undefined {
  const normalized = redactDiagnosticText(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (normalized.length === 0) return undefined;
  return normalized.slice(0, MAXIMUM_INTERACTION_ANSWER_CHARS);
}

function commandApprovalChoices(
  decisions: readonly ScalarCommandApprovalDecision[]
): readonly string[] {
  const choices: string[] = [];
  if (decisions.includes("accept")) choices.push("allow_once");
  if (decisions.includes("decline") || decisions.includes("cancel")) choices.push("deny_once");
  return choices;
}

function commandApprovalDecision(
  decision: InteractionDecision,
  available: readonly ScalarCommandApprovalDecision[]
): ScalarCommandApprovalDecision {
  const selected = selectedDecision(decision);
  const candidate = selected === "allow_once"
    ? "accept"
    : selected === "deny_once"
      ? available.includes("decline") ? "decline" : "cancel"
      : decision.kind === "cancelled"
        ? "cancel"
        : "decline";
  if (available.includes(candidate)) return candidate;
  if (available.includes("decline")) return "decline";
  if (available.includes("cancel")) return "cancel";
  throw new ProtocolShapeError("no fail-closed command decision is available");
}

function approvalDecision(decision: InteractionDecision): "accept" | "acceptForSession" | "decline" | "cancel" {
  const selected = selectedDecision(decision);
  if (selected === "allow_once") return "accept";
  return decision.kind === "cancelled" ? "cancel" : "decline";
}

function selectedDecision(decision: InteractionDecision): string | undefined {
  if (decision.kind === "selected") return decision.value;
  if (decision.kind === "confirmed") return decision.confirmed ? "allow_once" : "deny_once";
  return undefined;
}

function interactionIdentity(requestId: RpcId, method: string, params: JsonObject): string {
  const threadId = typeof params["threadId"] === "string" ? params["threadId"] : "thread";
  const turnId = typeof params["turnId"] === "string" ? params["turnId"] : "turn";
  const itemId = typeof params["approvalId"] === "string"
    ? params["approvalId"]
    : typeof params["itemId"] === "string"
      ? params["itemId"]
      : String(requestId);
  const digest = createHash("sha256").update(`${threadId}\0${turnId}\0${method}\0${itemId}`).digest("hex").slice(0, 32);
  return `codex-interaction-${digest}`;
}

function permissionSummary(requested: JsonObject, record: JsonObject): string | undefined {
  if (Object.keys(requested).some(key => key !== "network" && key !== "fileSystem")) return undefined;
  const parts: string[] = [];
  let length = 0;
  const append = (part: string): boolean => {
    length += (parts.length === 0 ? 0 : 2) + part.length;
    if (length > MAXIMUM_PERMISSION_SUMMARY_CHARS) return false;
    parts.push(part);
    return true;
  };

  const network = requested["network"];
  if (network != null) {
    if (!isJsonObject(network) || Object.keys(network).some(key => key !== "enabled")) return undefined;
    const enabled = network["enabled"];
    if (enabled != null && (typeof enabled !== "boolean" || !append(`Requested network access\n${enabled ? "Enabled" : "Disabled"}`))) {
      return undefined;
    }
  }

  const fileSystem = requested["fileSystem"];
  if (fileSystem != null) {
    if (!isJsonObject(fileSystem) || Object.keys(fileSystem).some(key => !["entries", "read", "write", "globScanMaxDepth"].includes(key))) {
      return undefined;
    }
    const entries = fileSystem["entries"];
    if (entries != null) {
      // The native protocol adopts entries before consulting legacy roots.
      if (!Array.isArray(entries)) return undefined;
      for (const entry of entries) {
        if (!isJsonObject(entry)) return undefined;
        const access = entry["access"];
        if (access !== "read" && access !== "write" && access !== "deny") return undefined;
        const target = permissionTarget(entry["path"]);
        const label = access === "read" ? "Read" : access === "write" ? "Write" : "Deny access to";
        if (target === undefined || !append(`${label} ${target}`)) return undefined;
      }
    } else {
      for (const access of ["read", "write"] as const) {
        const paths = fileSystem[access];
        if (paths == null) continue;
        if (!Array.isArray(paths)) return undefined;
        for (const path of paths) {
          const target = permissionText(path);
          if (target === undefined || !append(`${access === "read" ? "Read" : "Write"} ${target}`)) return undefined;
        }
      }
    }
    const depth = fileSystem["globScanMaxDepth"];
    if (depth != null && (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 1
      || !append(`Maximum glob scan depth ${depth}`))) return undefined;
  }
  if (parts.length === 0 || !append("Scope\nThis turn")) return undefined;

  for (const [key, label] of [["cwd", "Working directory"], ["environmentId", "Execution environment"]] as const) {
    const value = record[key];
    if (value == null) continue;
    const detail = permissionText(value);
    if (detail === undefined || !append(`${label}\n${detail}`)) return undefined;
  }
  const reason = record["reason"];
  if (typeof reason === "string" && reason.trim() !== "") {
    const label = "Reason\n";
    const available = MAXIMUM_PERMISSION_SUMMARY_CHARS - length - 2 - label.length;
    if (available > "\n[truncated]".length) {
      const detail = safeText(reason, Math.min(1_024, available - "\n[truncated]".length));
      if (detail !== "") append(label + detail);
    }
  }
  return parts.join("\n\n");
}

function permissionText(value: JsonValue | undefined): string | undefined {
  if (typeof value !== "string" || value.trim() === "" || value.length > MAXIMUM_PERMISSION_SUMMARY_CHARS
    || /[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069]/u.test(value)) return undefined;
  return safeText(value, MAXIMUM_PERMISSION_SUMMARY_CHARS);
}

function permissionTarget(path: JsonValue | undefined): string | undefined {
  if (!isJsonObject(path)) return undefined;
  switch (path["type"]) {
    case "path":
      return permissionText(path["path"]);
    case "glob_pattern": {
      const pattern = permissionText(path["pattern"]);
      return pattern === undefined ? undefined : `paths matching ${pattern}`;
    }
    case "special": {
      const value = path["value"];
      if (!isJsonObject(value)) return undefined;
      switch (value["kind"]) {
        case "root": return "the file system root";
        case "minimal": return "the native minimal file system scope";
        case "tmpdir": return "the runtime temporary directory";
        case "slash_tmp": return "/tmp";
        case "current_working_directory":
        case "project_roots": {
          const subpath = value["subpath"];
          if (subpath == null) return "the project roots";
          const detail = permissionText(subpath);
          return detail === undefined ? undefined : `${detail} under the project roots`;
        }
        default: return undefined;
      }
    }
    default: return undefined;
  }
}

async function resolveManagedFile(blob: BlobRef, context: AdapterContext, resolvers: CodexInputResolvers, format?: "audio"): Promise<string> {
  if (resolvers.resolveFile === undefined) {
    throw adapterError({
      code: "CODEX_FILE_RESOLVER_MISSING",
      message: "A file attachment has no workspace path or managed resolver.",
      phase: "dispatch",
      recovery: "Restore the file in the workspace or configure the managed file resolver."
    });
  }
  const path = await (format ? resolvers.resolveFile(blob, context, format) : resolvers.resolveFile(blob, context)).catch(() => {
    throw adapterError({
      code: "CODEX_FILE_UNAVAILABLE",
      message: "A file attachment could not be resolved.",
      phase: "dispatch",
      retryable: true,
      recovery: "Restore the immutable file artifact and retry."
    });
  });
  return validateRegularFile(path);
}

async function resolveWorkspacePath(workspaceRoot: string, value: string): Promise<string> {
  if (isAbsolute(value)) {
    throw adapterError({
      code: "CODEX_WORKSPACE_PATH_DENIED",
      message: "Workspace attachments must use a relative path.",
      phase: "dispatch",
      recovery: "Choose a file from the active Target workspace."
    });
  }
  const root = await realpath(workspaceRoot).catch(() => {
    throw adapterError({
      code: "CODEX_WORKSPACE_UNAVAILABLE",
      message: "The active Target workspace is unavailable.",
      phase: "dispatch",
      retryable: true,
      recovery: "Restore the Target workspace and retry."
    });
  });
  const path = await validateRegularFile(resolve(root, value));
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw adapterError({
      code: "CODEX_WORKSPACE_PATH_DENIED",
      message: "A workspace attachment resolves outside the active Target.",
      phase: "dispatch",
      recovery: "Choose a regular file contained by the active Target workspace."
    });
  }
  return path;
}

async function validateRegularFile(path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw adapterError({
      code: "CODEX_FILE_UNSAFE",
      message: "A local attachment path must be absolute.",
      phase: "dispatch",
      recovery: "Choose a regular local file exposed by the current task."
    });
  }
  const original = await lstat(path).catch(() => {
    throw adapterError({
      code: "CODEX_FILE_UNAVAILABLE",
      message: "A local attachment is unavailable.",
      phase: "dispatch",
      retryable: true,
      recovery: "Restore the local attachment and retry."
    });
  });
  if (!original.isFile() || original.isSymbolicLink()) {
    throw adapterError({
      code: "CODEX_FILE_UNSAFE",
      message: "A local attachment is not a regular non-symlink file.",
      phase: "dispatch",
      recovery: "Choose a regular file."
    });
  }
  const canonical = await realpath(path).catch(() => {
    throw adapterError({
      code: "CODEX_FILE_UNAVAILABLE",
      message: "A local attachment is unavailable.",
      phase: "dispatch",
      retryable: true,
      recovery: "Restore the local attachment and retry."
    });
  });
  const info = await lstat(canonical).catch(() => undefined);
  if (info?.isFile() !== true || info.isSymbolicLink()
    || info.dev !== original.dev || info.ino !== original.ino) {
    throw adapterError({
      code: "CODEX_FILE_UNSAFE",
      message: "A local attachment is not a regular file.",
      phase: "dispatch",
      recovery: "Choose a regular file."
    });
  }
  return canonical;
}

function validateFileBlob(blob: BlobRef, maximumBytes: number, code: string): void {
  if (blob.id.length === 0 || blob.id.length > 1_024
    || !Number.isSafeInteger(blob.byteLength) || blob.byteLength < 0 || blob.byteLength > maximumBytes
    || !/^[a-f0-9]{64}$/iu.test(blob.sha256)) {
    throw adapterError({
      code,
      message: "A file has an invalid or oversized immutable Artifact reference.",
      phase: "dispatch",
      recovery: "Choose a bounded canonical Artifact and retry."
    });
  }
}

async function verifyFileContent(path: string, blob: BlobRef, signal: AbortSignal, prefix?: Buffer): Promise<void> {
  const handle = await open(path, "r").catch(() => {
    throw adapterError({
      code: "CODEX_FILE_UNAVAILABLE",
      message: "A referenced file could not be opened for verification.",
      phase: "dispatch",
      retryable: true,
      recovery: "Restore the immutable Artifact and retry."
    });
  });
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size !== blob.byteLength) throw fileIntegrityError();
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      if (prefix && total < prefix.length) buffer.copy(prefix, total, 0, bytesRead);
      total += bytesRead;
      if (total > blob.byteLength) throw fileIntegrityError();
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    const current = await lstat(path);
    if (total !== blob.byteLength || hash.digest("hex") !== blob.sha256.toLowerCase()
      || current.isSymbolicLink() || !current.isFile()
      || ![after, current].every((info) => info.dev === before.dev && info.ino === before.ino
        && info.size === before.size && info.mtimeMs === before.mtimeMs && info.ctimeMs === before.ctimeMs)) {
      throw fileIntegrityError();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof JokoError) throw error;
    throw fileIntegrityError();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function fileIntegrityError(): Error {
  return adapterError({
    code: "CODEX_FILE_INTEGRITY_FAILED",
    message: "A referenced file no longer matches its immutable Artifact reference.",
    phase: "dispatch",
    recovery: "Restore the original canonical Artifact and retry."
  });
}

function planUpdatedEvents(params: JsonValue, state: TranslatorState): readonly EventPayload[] {
  if (!isJsonObject(params) || typeof params["threadId"] !== "string" || params["threadId"] !== state.threadId
    || typeof params["turnId"] !== "string" || params["turnId"] !== state.activeTurnId
    || state.terminalTurnIds.has(params["turnId"]) || !Array.isArray(params["plan"])) return [];
  if (params["explanation"] !== undefined && params["explanation"] !== null
    && typeof params["explanation"] !== "string") return [];
  const plan: JsonObject[] = [];
  for (const entry of params["plan"]) {
    if (!isJsonObject(entry) || typeof entry["step"] !== "string") return [];
    const status = entry["status"] === "pending" ? "pending"
      : entry["status"] === "inProgress" ? "in_progress"
        : entry["status"] === "completed" ? "completed" : undefined;
    if (status === undefined) return [];
    plan.push({ step: safeText(entry["step"], MAXIMUM_PLAN_INPUT_BYTES), status });
  }
  const serialized = JSON.stringify({
    ...(typeof params["explanation"] === "string"
      ? { explanation: safeText(params["explanation"], MAXIMUM_PLAN_INPUT_BYTES) } : {}),
    plan
  });
  const bytes = Buffer.from(serialized, "utf8");
  // Oversize snapshots remain bounded raw input rather than a misleading partial plan.
  const input = bytes.length <= MAXIMUM_PLAN_INPUT_BYTES ? serialized
    : `${bytes.subarray(0, MAXIMUM_PLAN_INPUT_BYTES - 32).toString("utf8")}\n[truncated]`;
  const previous = state.activePlan?.turnId === params["turnId"] ? state.activePlan : undefined;
  if (previous?.input === input) return [];
  state.activePlan = { turnId: params["turnId"], input };
  const callId = `plan:${params["turnId"]}`;
  return previous === undefined
    ? [{ type: "tool_start", callId, name: "update_plan", input }]
    : [{ type: "tool_update", callId, name: "update_plan", input, output: "", outputMode: "replace" }];
}

export function safeText(value: string, limit: number): string {
  const normalized = redactDiagnosticText(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit)}\n[truncated]`;
}

function redactDiagnosticText(value: string): string {
  let redacted = redactSecrets(value);
  redacted = redacted.replace(
    /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----[\s\S]*?(?:-----END (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----|$)/g,
    "[REDACTED PRIVATE KEY]"
  );
  redacted = redacted.replace(
    /\b(?:(?:pk|rk)-[A-Za-z0-9][A-Za-z0-9._-]{6,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|LTAI[A-Za-z0-9]{16,}|A(?:KIA|SIA)[A-Z0-9]{16}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/g,
    "[REDACTED]"
  );
  redacted = redacted.replace(
    /(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^@\s/]+@/g,
    "$1[REDACTED]@"
  );
  redacted = redacted.replace(
    /((?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/gi,
    "$1[REDACTED]"
  );
  redacted = redacted.replace(
    /((?:["']?)(?:x-api-key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|id[-_ ]?token|client[-_ ]?secret|secret|password|passwd|token)(?:["']?)\s*(?:=|:)\s*)(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    "$1[REDACTED]"
  );
  redacted = redacted.replace(
    /((?:["']?)[A-Za-z0-9_.-]*(?:api[-_]?key|access[-_]?key|secret|password|passwd|token|credential|private[-_]?key)[A-Za-z0-9_.-]*(?:["']?)\s*(?:=|:)\s*)(?!\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
    "$1[REDACTED]"
  );
  return redacted;
}

function positiveBound(value: number | undefined, fallback: number, label: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1) {
    throw new TypeError(`Codex ${label} bound must be a positive integer.`);
  }
  return selected;
}

export function safeJson(value: JsonValue, limit: number): string {
  try {
    return safeText(JSON.stringify(value), limit);
  } catch {
    return "[unavailable structured output]";
  }
}

export function safePath(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return safeText(parts.slice(-4).join("/"), 1_024);
}

export function safeIdentifier(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128) || "tool";
}

function rememberTerminal(values: Set<string>, turnId: string): void {
  values.add(turnId);
  while (values.size > 128) {
    const oldest = values.values().next().value as string | undefined;
    if (oldest === undefined) break;
    values.delete(oldest);
  }
}

function rememberItemName(values: Map<string, string>, itemId: string, name: string): void {
  values.delete(itemId);
  while (values.size >= MAXIMUM_TRACKED_TOOL_ITEMS) {
    const oldest = values.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    values.delete(oldest);
  }
  values.set(itemId, name);
}
