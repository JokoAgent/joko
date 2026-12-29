import { createHash } from "node:crypto";
import {
  redactSecrets,
  catalogModelReferencePricing,
  claudeDefaultWorkingContext,
  isProviderModelAccessDenied,
  isProviderRefusalError,
  type MessageBlock,
  type ProviderModel,
  type PublicError,
  type UsageSnapshot
} from "@joko/core";
import type { ClaudeSdkModelInfo } from "./sdk-runtime.js";
import { claudeModelEstimate } from "./model-estimates.js";

const MAX_DISPLAY_TEXT = 64 * 1024;
const MAX_TOOL_TEXT = 32 * 1024;
const MAX_IDENTIFIER = 512;
export const MAX_NATIVE_CONTENT_BLOCKS = 256;
const MAX_PENDING_STREAM_BLOCKS = 256;
const TRUNCATION_MARKER = "\n[Truncated]";
// Complex syntax waits for the full redactor. Only text before an unambiguous
// delimiter can be published while the next SDK fragment is still unknown.
const PLAIN_TEXT_PREFIX = /^[\p{L}\p{M}\p{N}\p{Zs}\t\r\n.,;!?，。！？、；…]*/u;
const PLAIN_TEXT_BOUNDARY = /[\p{Zs}\t\r\n,;!?，。！？、；…\p{Script=Han}]/u;
const PLAIN_TEXT_BOUNDARIES = new RegExp(PLAIN_TEXT_BOUNDARY, "gu");

export class ProjectionLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectionLimitError";
  }
}

export interface ProjectedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly input: string;
  readonly block: MessageBlock;
}

export interface ProjectedToolResult {
  readonly callId: string;
  readonly output: string;
  readonly readCompleteText?: () => string | undefined;
  readonly isError: boolean;
  readonly block: MessageBlock;
}

export interface ProjectedAssistantContent {
  readonly blocks: readonly MessageBlock[];
  readonly toolCalls: readonly ProjectedToolCall[];
}

export interface ProjectedUserContent {
  readonly toolResults: readonly ProjectedToolResult[];
}

export interface ResultProjection {
  readonly outcome: "completed" | "aborted" | "failed";
  readonly error?: PublicError;
  readonly usage?: UsageSnapshot;
  readonly messageUsage: UsageSnapshot;
  readonly durationMs?: number;
  readonly fallbackText?: string;
}

export class SafeProjection {
  readonly #redactValues: readonly string[];
  readonly #dynamicRedactValues: (() => readonly string[]) | undefined;

  constructor(redactValues: readonly string[], dynamicRedactValues?: () => readonly string[]) {
    this.#redactValues = [...redactValues];
    this.#dynamicRedactValues = dynamicRedactValues;
  }

  text(value: unknown, maximum = MAX_DISPLAY_TEXT): string {
    if (typeof value !== "string") return "";
    return bound(this.#redactText(value), maximum);
  }

  #redactText(value: string): string {
    let projected = redactSecrets(value);
    for (const secret of this.#redactions()) projected = projected.split(secret).join("[REDACTED]");
    return projected;
  }

  canPublishPlainPrefix(value: string): boolean {
    if (redactSecrets(value) !== value) return false;
    for (const secret of this.#redactions()) {
      if (value.includes(secret)) return false;
      const maximumOverlap = Math.min(value.length, secret.length - 1);
      for (let length = 1; length <= maximumOverlap; length += 1) {
        if (value.endsWith(secret.slice(0, length))) return false;
      }
    }
    return true;
  }

  #redactions(): string[] {
    return [...this.#redactValues, ...(this.#dynamicRedactValues?.() ?? [])]
      .filter((value) => value.length > 0)
      .sort((left, right) => right.length - left.length);
  }

  identifier(value: unknown, fallback: string): string {
    const projected = this.text(value, MAX_IDENTIFIER).trim();
    return projected.length === 0 ? fallback : projected;
  }

  json(value: unknown, maximum = MAX_TOOL_TEXT): string {
    try {
      return this.text(JSON.stringify(boundedJsonValue(value)), maximum);
    } catch {
      return "[Input could not be displayed.]";
    }
  }

  assistant(message: unknown): ProjectedAssistantContent {
    const envelope = record(message);
    const nativeMessage = record(envelope?.["message"]);
    const content = Array.isArray(nativeMessage?.["content"]) ? nativeMessage["content"] : [];
    if (content.length > MAX_NATIVE_CONTENT_BLOCKS) {
      throw new ProjectionLimitError("The native assistant message exceeded the content-block limit.");
    }
    const blocks: MessageBlock[] = [];
    const toolCalls: ProjectedToolCall[] = [];

    for (const rawBlock of content) {
      const block = record(rawBlock);
      const type = stringValue(block?.["type"]);
      if (type === "text") {
        const text = this.text(block?.["text"]);
        if (text.length > 0) blocks.push({ kind: "text", text });
        continue;
      }
      if (type === "thinking") {
        const text = this.text(block?.["thinking"]);
        if (text.length > 0) blocks.push({ kind: "thinking", text, redacted: false });
        continue;
      }
      if (type === "redacted_thinking") {
        blocks.push({ kind: "thinking", text: "", redacted: true });
        continue;
      }
      if (type !== "tool_use") continue;
      const callId = this.identifier(block?.["id"], opaqueId("tool", rawBlock));
      const name = this.identifier(block?.["name"], "Tool");
      const input = this.json(block?.["input"] ?? {});
      const projectedBlock: MessageBlock = { kind: "tool_call", callId, name, input };
      blocks.push(projectedBlock);
      toolCalls.push({ callId, name, input, block: projectedBlock });
    }
    return { blocks, toolCalls };
  }

  user(message: unknown, completeTextCapacity?: (nativeCallId: string) => number | undefined): ProjectedUserContent {
    const envelope = record(message);
    const nativeMessage = record(envelope?.["message"]);
    const content = Array.isArray(nativeMessage?.["content"]) ? nativeMessage["content"] : [];
    if (content.length > MAX_NATIVE_CONTENT_BLOCKS) {
      throw new ProjectionLimitError("The native user message exceeded the content-block limit.");
    }
    const toolResults: ProjectedToolResult[] = [];
    for (const rawBlock of content) {
      const block = record(rawBlock);
      if (stringValue(block?.["type"]) !== "tool_result") continue;
      const nativeCallId = stringValue(block?.["tool_use_id"]);
      const callId = this.identifier(nativeCallId, opaqueId("tool-result", rawBlock));
      const value = block?.["content"];
      const output = this.toolResultContent(value);
      const isError = block?.["is_error"] === true;
      const capacity = !isError && nativeCallId !== undefined && output.endsWith(TRUNCATION_MARKER)
        ? completeTextCapacity?.(nativeCallId) : undefined;
      const readCompleteText = capacity === undefined ? undefined : () => this.#completeToolResultText(value, capacity);
      const projectedBlock: MessageBlock = { kind: "tool_result", callId, output, isError };
      toolResults.push({ callId, output, ...(readCompleteText === undefined ? {} : { readCompleteText }), isError, block: projectedBlock });
    }
    return { toolResults };
  }

  result(message: unknown, nativeUsage: UsageSnapshot | undefined, assistantError?: string, assistantErrorText?: string): ResultProjection {
    const value = record(message) ?? {};
    const subtype = stringValue(value["subtype"]);
    const terminalReason = stringValue(value["terminal_reason"]);
    const isError = value["is_error"] === true;
    // Main-loop generation counters remain distinct from inclusive Query accounting.
    const messageUsage = usageFromNative(value["usage"], 0);
    const usage = nativeUsage === undefined ? undefined : withNativeContextWindow(value["modelUsage"], nativeUsage);
    const duration = finite(value["duration_api_ms"]) ?? finite(value["duration_ms"]);
    const durationMs = duration === undefined ? undefined : Math.max(0, duration);
    const aborted = terminalReason === "aborted_streaming"
      || terminalReason === "aborted_tools"
      || terminalReason === "hook_stopped";
    const failed = assistantError !== undefined || isError || subtype !== "success";
    const fallbackText = !failed && subtype === "success" ? this.text(value["result"]) : undefined;
    if (aborted) return { outcome: "aborted", usage, messageUsage, durationMs };
    if (!failed) return { outcome: "completed", usage, messageUsage, durationMs, fallbackText };
    return {
      outcome: "failed",
      error: classifyFailure(subtype, terminalReason, assistantError, value["api_error_status"], collectFailureTexts(value, assistantErrorText)),
      usage,
      messageUsage,
      durationMs
    };
  }

  toolResultContent(value: unknown): string {
    if (typeof value === "string") return this.text(value, MAX_TOOL_TEXT);
    if (!Array.isArray(value)) return this.json(value);
    const fragments: string[] = [];
    for (const rawPart of value.slice(0, MAX_NATIVE_CONTENT_BLOCKS)) {
      const part = record(rawPart);
      if (stringValue(part?.["type"]) === "text") {
        const text = this.text(part?.["text"], MAX_TOOL_TEXT);
        if (text.length > 0) fragments.push(text);
      }
    }
    if (value.length > MAX_NATIVE_CONTENT_BLOCKS) fragments.push("[Truncated]");
    return bound(fragments.join("\n"), MAX_TOOL_TEXT);
  }

  #completeToolResultText(value: unknown, capacity: number): string | undefined {
    if (typeof value !== "string" && (!Array.isArray(value) || value.length > MAX_NATIVE_CONTENT_BLOCKS)) return undefined;
    const parts = typeof value === "string" ? [value] : value.flatMap((rawPart) => {
      const part = record(rawPart);
      return part?.["type"] === "text" && typeof part["text"] === "string" ? [part["text"]] : [];
    });
    const fragments: string[] = [];
    let byteLength = 0;
    for (const part of parts) {
      if (part === "") continue;
      if (Buffer.byteLength(part, "utf8") > capacity) return undefined;
      const text = this.#redactText(part);
      byteLength += Buffer.byteLength(text, "utf8") + (fragments.length === 0 ? 0 : 1);
      if (byteLength > capacity) return undefined;
      fragments.push(text);
    }
    const text = fragments.join("\n");
    return text.length > MAX_TOOL_TEXT ? text : undefined;
  }
}

interface PendingStreamBlock {
  readonly kind: "text" | "thinking";
  value: string;
  published: number;
  truncated: boolean;
}

interface ProjectedStreamDelta {
  readonly kind: PendingStreamBlock["kind"];
  readonly blockId: string;
  readonly contentIndex: number;
  readonly delta: string;
}

export class PartialMessageBuffer {
  #epoch = 0;
  readonly #blocks = new Map<number, PendingStreamBlock>();

  constructor(private readonly turnIdentity: string) {}

  accept(eventEnvelope: unknown, projection: SafeProjection): ProjectedStreamDelta | undefined {
    const envelope = record(eventEnvelope);
    const event = record(envelope?.["event"]);
    const type = stringValue(event?.["type"]);
    if (type === "message_start") {
      this.#epoch += 1;
      this.#blocks.clear();
      return undefined;
    }
    const index = integer(event?.["index"]);
    if (index === undefined || index < 0) return undefined;
    if (type === "content_block_start") {
      const contentBlock = record(event?.["content_block"]);
      const blockType = stringValue(contentBlock?.["type"]);
      if (blockType === "text") {
        this.#setBlock(index, "text", stringValue(contentBlock?.["text"]) ?? "");
        return this.#plainDelta(index, projection);
      } else if (blockType === "thinking") {
        this.#setBlock(index, "thinking", stringValue(contentBlock?.["thinking"]) ?? "");
      }
      return undefined;
    }
    if (type === "content_block_delta") {
      const delta = record(event?.["delta"]);
      const deltaType = stringValue(delta?.["type"]);
      const fragment = deltaType === "text_delta"
        ? stringValue(delta?.["text"])
        : deltaType === "thinking_delta"
          ? stringValue(delta?.["thinking"])
          : undefined;
      if (fragment === undefined) return undefined;
      const kind = deltaType === "text_delta" ? "text" : "thinking";
      const pending = this.#blocks.get(index);
      if (pending === undefined || pending.kind !== kind) {
        this.#setBlock(index, kind, fragment);
      } else {
        appendStreamFragment(pending, fragment);
      }
      return PLAIN_TEXT_BOUNDARY.test(fragment) ? this.#plainDelta(index, projection) : undefined;
    }
    if (type !== "content_block_stop") return undefined;
    const pending = this.#blocks.get(index);
    this.#blocks.delete(index);
    if (pending === undefined) return undefined;
    const projected = projection.text(pending.truncated ? `${pending.value}${TRUNCATION_MARKER}` : pending.value);
    if (!projected.startsWith(pending.value.slice(0, pending.published))) return undefined;
    return this.#delta(index, pending.kind, projected.slice(pending.published));
  }

  interruptedPlainText(projection: SafeProjection): ProjectedStreamDelta[] {
    return [...this.#blocks.keys()].sort((left, right) => left - right).flatMap((index) => {
      const delta = this.#plainDelta(index, projection, true);
      return delta === undefined ? [] : [delta];
    });
  }

  #plainDelta(index: number, projection: SafeProjection, interrupted = false): ProjectedStreamDelta | undefined {
    const pending = this.#blocks.get(index);
    if (pending?.kind !== "text" || pending.truncated) return undefined;
    const tail = pending.value.slice(pending.published);
    let plain = PLAIN_TEXT_PREFIX.exec(tail)?.[0] ?? "";
    // Bearer credentials can start after any amount of whitespace, across
    // fragment boundaries. Keep the marker and all following text together.
    const bearer = /\bBearer(?=\s|$)/iu.exec(plain);
    if (bearer !== null) plain = plain.slice(0, bearer.index);
    let boundary = 0;
    for (const delimiter of plain.matchAll(PLAIN_TEXT_BOUNDARIES)) boundary = delimiter.index + delimiter[0].length;
    if (interrupted && plain === tail && /^(?:[a-z]{1,16}|[0-9]{1,16})\.?$/u.test(plain.slice(boundary))) {
      // The final short plain word or number is useful on interruption. Keep
      // possible unfinished structured credentials and ambiguous tokens private.
      boundary = plain.length;
    }
    const prefix = plain.slice(0, boundary);
    if (prefix.length === 0 || (pending.published === 0 && prefix.trim() === "")
      || !projection.canPublishPlainPrefix(prefix)) return undefined;
    pending.published += prefix.length;
    return this.#delta(index, pending.kind, prefix);
  }

  #delta(index: number, kind: PendingStreamBlock["kind"], delta: string): ProjectedStreamDelta | undefined {
    if (delta.length === 0) return undefined;
    return {
      kind,
      blockId: `claude-block-${this.turnIdentity}-${this.#epoch}-${index}`,
      contentIndex: index,
      delta
    };
  }

  reset(): void {
    this.#blocks.clear();
    this.#epoch += 1;
  }

  #setBlock(index: number, kind: PendingStreamBlock["kind"], initialValue: string): void {
    if (!this.#blocks.has(index) && this.#blocks.size >= MAX_PENDING_STREAM_BLOCKS) {
      throw new ProjectionLimitError("The native stream exceeded the pending content-block limit.");
    }
    const maximum = MAX_DISPLAY_TEXT - TRUNCATION_MARKER.length;
    this.#blocks.set(index, {
      kind,
      value: initialValue.slice(0, maximum),
      published: 0,
      truncated: initialValue.length > maximum
    });
  }
}

export function providerModel(model: ClaudeSdkModelInfo, projection: SafeProjection): ProviderModel {
  const modelId = projection.identifier(model.value, "unknown-model");
  const resolved = model.resolvedModel === undefined ? undefined : projection.identifier(model.resolvedModel, "");
  const resolvedStripped = resolved?.replace(/\[1m\]$/iu, "");
  const modelIdStripped = modelId.replace(/\[1m\]$/iu, "");
  const catalogId = resolvedStripped && /^(?:anthropic\/)?claude-[a-z0-9.-]+$/iu.test(resolvedStripped) ? resolvedStripped : modelIdStripped;
  const estimate = claudeModelEstimate(catalogId.replace(/^anthropic\//iu, ""));
  const pricing = catalogModelReferencePricing(catalogId.startsWith("anthropic/") ? catalogId : `anthropic/${catalogId}`);
  const contextWindow = estimate?.contextWindow ?? 0;
  const defaultWorkingContextTokens = claudeDefaultWorkingContext({ id: catalogId }, contextWindow);
  const declared = model.supportedEffortLevels;
  const thinkingLevels = model.supportsEffort === false ? []
    : declared !== undefined ? [...new Set(declared)]
    : estimate?.thinkingLevels ?? (model.supportsEffort ? ["low", "medium", "high"] : []);
  const defaultEffort = declared === undefined ? estimate?.defaultEffort
    : thinkingLevels.includes("high") ? "high" : thinkingLevels.at(-1);
  return {
    providerId: "claude-code",
    modelId,
    displayName: projection.identifier(model.displayName, "Unknown model"),
    api: "anthropic-messages",
    referenceApi: "anthropic-messages",
    protocolMode: "matching",
    ...(typeof model.description !== "string" ? {} : { description: projection.text(model.description, 16_384) }),
    ...(model.supportsFastMode === undefined ? {} : { declaredSupportsFastMode: model.supportsFastMode }),
    contextWindow,
    ...(defaultWorkingContextTokens === undefined ? {} : { defaultWorkingContextTokens }),
    maxOutputTokens: estimate?.maximumOutputTokens ?? 0,
    ...(estimate?.contextWindow === undefined ? {} : { contextWindowSource: "estimated" as const }),
    ...(estimate?.maximumOutputTokens === undefined ? {} : { maxOutputTokensSource: "estimated" as const }),
    supportsImages: estimate?.supportsImages ?? false,
    ...(estimate?.defaultVisible === undefined ? {} : { defaultVisible: estimate.defaultVisible }),
    supportsFastMode: model.supportsFastMode ?? (estimate?.fastModeMultiplier !== undefined),
    thinkingLevels,
    ...(defaultEffort !== undefined && thinkingLevels.includes(defaultEffort) ? { defaultEffort } : {}),
    cost: estimate?.price ?? {},
    ...(estimate?.price === undefined && pricing === undefined ? {} : {
      pricing: pricing ?? {
        source: "providerReference" as const,
        currencyCode: "USD",
        updatedAt: estimate?.updatedAt,
        cacheReadAvailable: true,
        cacheWriteAvailable: true,
        ...(estimate?.fastModeMultiplier === undefined ? {} : { fastModeMultiplier: estimate.fastModeMultiplier })
      }
    })
  };
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function withNativeContextWindow(value: unknown, observed: UsageSnapshot): UsageSnapshot {
  const models = record(value);
  if (models === undefined) return observed;
  let contextWindow: number | undefined;
  for (const rawUsage of Object.values(models)) {
    const usage = record(rawUsage);
    if (usage === undefined) continue;
    const nativeWindow = finite(usage["contextWindow"]);
    if (nativeWindow !== undefined && nativeWindow >= 0) {
      contextWindow = Math.max(contextWindow ?? 0, nativeWindow);
    }
  }
  return {
    ...observed,
    ...(contextWindow === undefined ? {} : { contextWindow })
  };
}

function usageFromNative(value: unknown, cost: number): UsageSnapshot {
  const usage = record(value) ?? {};
  const inputTokens = nonNegative(usage["input_tokens"]);
  const outputTokens = nonNegative(usage["output_tokens"]);
  const cacheReadTokens = nonNegative(usage["cache_read_input_tokens"]);
  const cacheWriteTokens = nonNegative(usage["cache_creation_input_tokens"]);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    cost
  };
}

const MAX_ERROR_CLASSIFY_CHARS = 32_768;

const CLAUDE_CONTEXT_OVERFLOW_RE =
  /prompt is too long|input is too long for requested model|exceeds the context window|input token count.*exceeds the maximum|maximum (?:context|prompt) length|reduce the length of the messages|context.{0,20}(?:length|window).{0,40}(?:exceed|too)|(?:input|request|message).{0,20}exceeds?.{0,40}context.{0,20}(?:length|window)|exceeds the limit of \d+|exceeds the available context size|greater than the context length|context window exceeds limit|exceeded model token limit|context[_ ]length[_ ]exceeded|\bexceed_context_size_error\b|[{,]\s*"(?:code|type)"\s*:\s*"context_length"/iu;

const CLAUDE_API_ERROR_400_RE = /^\s*API Error:\s*400(?=$|[\s:{])/u;

export function isClaudeModelDenial(text: string | undefined, apiStatus?: unknown): boolean {
  if (!text) return false;
  const diagnostic = text.slice(0, MAX_ERROR_CLASSIFY_CHARS);
  const parsed = /\b(?:API Error:|HTTP(?: status)?[:=]?|status(?:_code)?["']?\s*[:=])\s*["']?(\d{3})\b/iu.exec(diagnostic)?.[1];
  const status = apiStatus ?? (parsed === undefined ? undefined : Number(parsed));
  if (status !== undefined && status !== 400 && status !== 403) return false;
  return !isProviderRefusalError(diagnostic) && isProviderModelAccessDenied(status, diagnostic);
}

export function extractClaudeMessageErrorText(nativeMessage: unknown): string | undefined {
  const message = record(nativeMessage);
  const content = message?.["content"];
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed.length === 0 ? undefined : trimmed.slice(0, MAX_ERROR_CLASSIFY_CHARS);
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  let total = 0;
  for (const rawPart of content.slice(0, 16)) {
    const part = record(rawPart);
    if (part?.["type"] !== "text" || typeof part["text"] !== "string" || part["text"].length === 0) continue;
    const slice = part["text"].slice(0, Math.max(0, MAX_ERROR_CLASSIFY_CHARS - total));
    if (slice.length === 0) break;
    parts.push(slice);
    total += slice.length;
    if (total >= MAX_ERROR_CLASSIFY_CHARS) break;
  }
  const joined = parts.join("\n").trim();
  return joined.length === 0 ? undefined : joined;
}

function collectFailureTexts(value: Record<string, unknown>, assistantErrorText: string | undefined): readonly string[] {
  const texts: string[] = [];
  const push = (candidate: unknown): void => {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim();
    if (trimmed.length === 0) return;
    texts.push(trimmed.slice(0, MAX_ERROR_CLASSIFY_CHARS));
  };
  push(value["result"]);
  if (typeof value["error"] === "string") push(value["error"]);
  else push(record(value["error"])?.["message"]);
  if (Array.isArray(value["errors"])) {
    for (const item of value["errors"].slice(0, 16)) {
      if (typeof item === "string") push(item);
      else push(record(item)?.["message"]);
    }
  }
  push(assistantErrorText);
  return texts;
}

function isClaudeContextOverflowMessage(text: string): boolean {
  if (/\bmax_output_tokens\b/iu.test(text) && !/\b(?:prompt is too long|context_length_exceeded|exceed_context_size_error|available context size)\b/iu.test(text)) {
    return false;
  }
  return CLAUDE_CONTEXT_OVERFLOW_RE.test(text);
}

function classifyFailure(
  subtype: string | undefined,
  terminalReason: string | undefined,
  assistantError: string | undefined,
  apiErrorStatus: unknown,
  errorTexts: readonly string[] = []
): PublicError {
  const category = assistantError ?? terminalReason ?? subtype ?? "unknown";
  if (category === "max_output_tokens" || category === "error_max_output_tokens") {
    return publicFailure("OUTPUT_LIMIT", "Claude Code reached the model output limit. The response may be incomplete.", false, "Continue in a follow-up turn or narrow the requested output.");
  }
  if (category === "prompt_too_long" || errorTexts.some(isClaudeContextOverflowMessage)) {
    return publicFailure("CLAUDE_CODE_CONTEXT_LIMIT", "The request exceeded the model context limit.", false, "Reduce the input or start a fresh native session.");
  }
  const genericCategory = assistantError === undefined || assistantError === "unknown" || assistantError === "api_error";
  if ((genericCategory || category === "invalid_request" || category === "authentication_failed")
    && errorTexts.some(text => isClaudeModelDenial(text, apiErrorStatus))) {
    return publicFailure("CLAUDE_CODE_MODEL_ACCESS_DENIED", "This connection cannot access the selected model.", false,
      "Choose an available model and retry the original input.");
  }
  if (category === "invalid_request" || (apiErrorStatus === 400 && genericCategory) || (genericCategory && errorTexts.some((text) => CLAUDE_API_ERROR_400_RE.test(text)))) {
    return publicFailure("INVALID_REQUEST", "The model service rejected the request as invalid.", false, "Correct the request before retrying.");
  }
  if (category === "authentication_failed" || category === "oauth_org_not_allowed") {
    return publicFailure("CLAUDE_CODE_AUTHENTICATION_FAILED", "Claude Code could not authenticate this request.", false, "Sign in or repair the configured credential source, then retry.");
  }
  if (category === "billing_error" || category === "account_on_hold") {
    return publicFailure("CLAUDE_CODE_BILLING_UNAVAILABLE", "The provider account cannot serve this request.", false, "Resolve the provider account status before retrying.");
  }
  if (category === "rate_limit" || category === "overloaded" || category === "server_error" || category === "api_error") {
    return publicFailure("CLAUDE_CODE_PROVIDER_UNAVAILABLE", "The provider is temporarily unavailable.", true, "Retry later or select another available model.");
  }
  if (category === "model_not_found") {
    return publicFailure("CLAUDE_CODE_MODEL_UNAVAILABLE", "The selected model is unavailable.", false, "Refresh the model catalog and select an available model.");
  }
  if (category === "max_turns" || category === "error_max_turns") {
    return publicFailure("CLAUDE_CODE_TURN_LIMIT", "The native turn limit was reached.", false, "Start a new turn with a narrower request.");
  }
  if (category === "budget_exhausted" || category === "error_max_budget_usd") {
    return publicFailure("CLAUDE_CODE_BUDGET_LIMIT", "The native budget limit was reached.", false, "Adjust the approved budget before retrying.");
  }
  return publicFailure("CLAUDE_CODE_EXECUTION_FAILED", "Claude Code could not complete the turn.", true, "Inspect the native session before retrying.");
}

function publicFailure(code: string, message: string, retryable: boolean, recovery: string): PublicError {
  return { code, message, phase: "turn", retryable, stateMayHaveChanged: false, recovery };
}

function nonNegative(value: unknown): number {
  const projected = finite(value);
  return projected === undefined ? 0 : Math.max(0, projected);
}

function bound(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  const contentMaximum = Math.max(0, maximum - TRUNCATION_MARKER.length);
  return `${value.slice(0, contentMaximum)}${TRUNCATION_MARKER}`;
}

function appendStreamFragment(pending: PendingStreamBlock, fragment: string): void {
  if (pending.truncated) return;
  const maximum = MAX_DISPLAY_TEXT - TRUNCATION_MARKER.length;
  const remaining = maximum - pending.value.length;
  if (fragment.length <= remaining) {
    pending.value += fragment;
    return;
  }
  if (remaining > 0) pending.value += fragment.slice(0, remaining);
  pending.truncated = true;
}

function opaqueId(namespace: string, value: unknown): string {
  const digest = createHash("sha256").update(namespace).update(stableString(value)).digest("hex").slice(0, 24);
  return `${namespace}-${digest}`;
}

function stableString(value: unknown): string {
  try {
    return JSON.stringify(boundedJsonValue(value)) ?? "undefined";
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function boundedJsonValue(
  value: unknown,
  budget: { nodes: number; characters: number } = { nodes: 0, characters: 0 },
  seen: WeakSet<object> = new WeakSet(),
  depth = 0
): unknown {
  budget.nodes += 1;
  if (budget.nodes > 2_048 || budget.characters >= MAX_TOOL_TEXT || depth > 32) return "[Truncated]";
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const remaining = Math.max(0, MAX_TOOL_TEXT - budget.characters);
    const projected = value.slice(0, remaining);
    budget.characters += projected.length;
    return projected.length === value.length ? projected : `${projected}${TRUNCATION_MARKER}`;
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const output: unknown[] = [];
      for (let index = 0; index < value.length && index < MAX_NATIVE_CONTENT_BLOCKS; index += 1) {
        output.push(boundedJsonValue(value[index], budget, seen, depth + 1));
        if (budget.nodes > 2_048 || budget.characters >= MAX_TOOL_TEXT) break;
      }
      if (output.length < value.length) output.push("[Truncated]");
      return output;
    }
    const output: Record<string, unknown> = {};
    let properties = 0;
    for (const key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      if (properties >= MAX_NATIVE_CONTENT_BLOCKS
        || budget.nodes > 2_048 || budget.characters >= MAX_TOOL_TEXT) {
        output["[Truncated]"] = true;
        break;
      }
      properties += 1;
      const projectedKey = key.slice(0, MAX_IDENTIFIER);
      budget.characters += projectedKey.length;
      output[projectedKey] = boundedJsonValue(
        (value as Readonly<Record<string, unknown>>)[key],
        budget,
        seen,
        depth + 1
      );
    }
    return output;
  } finally {
    seen.delete(value);
  }
}
