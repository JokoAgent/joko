import type { EventPayload, MessageBlock, ToolResultContentPart } from "@joko/core";
import type { PersistedEvent } from "@joko/store";

export type SessionContextBreakdownCategoryKey = "user" | "assistant" | "tools" | "media" | "unattributed";

export interface SessionContextBreakdownCategory {
  readonly key: SessionContextBreakdownCategoryKey;
  readonly estimatedTokens: number;
  readonly share: number;
  readonly itemCount: number;
}

export interface SessionContextBreakdownTopItem {
  readonly eventId: string;
  readonly category: Exclude<SessionContextBreakdownCategoryKey, "unattributed">;
  readonly role: string;
  readonly label: string;
  readonly preview: string;
  readonly estimatedTokens: number;
  readonly share: number;
  readonly createdAt: number;
  readonly mediaCount?: number;
  readonly truncated?: boolean;
}

export interface SessionContextBreakdown {
  readonly sessionId: string;
  readonly accountFingerprint: string;
  readonly reportedContextTokens: number;
  readonly reportedContextWindow: number;
  readonly estimatedVisibleTokens: number;
  readonly totalBasisTokens: number;
  readonly messageCount: number;
  readonly categories: readonly SessionContextBreakdownCategory[];
  readonly topItems: readonly SessionContextBreakdownTopItem[];
  readonly hasTruncatedToolResults: boolean;
  readonly hasContextRebuild: boolean;
  readonly computedAt: number;
}

export interface ComputeSessionContextBreakdownInput {
  readonly sessionId: string;
  readonly accountFingerprint: string;
  readonly reportedContextTokens: number;
  readonly reportedContextWindow: number;
  readonly events: readonly PersistedEvent[];
  readonly topLimit?: number;
  readonly now?: number;
}

const CJK_REGEX = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;
const DATA_IMAGE_REGEX = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;
const TRUNCATION_MARKER_REGEX = /\[\s*(?:output\s+)?truncated\b|truncated to fit\b|\.\.\.\s*\(truncated/i;

export const TOKENS_PER_IMAGE = 1600;
export const TOKENS_PER_FILE_BASELINE = 500;
export const MAX_FILE_ESTIMATED_TOKENS = 20_000;

export function estimateTextTokens(text: string): number {
  if (!text || typeof text !== "string") return 0;
  const cjkMatches = text.match(CJK_REGEX);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  const cjkTokens = Math.ceil(cjkCount / 1.5);
  const otherTokens = Math.ceil(otherCount / 4);
  const total = cjkTokens + otherTokens;
  return Number.isFinite(total) && total > 0 ? total : 0;
}

export function cleanSingleLinePreview(text: string, maxChars = 72): string {
  if (!text || typeof text !== "string") return "";
  const noDataUris = text.replace(DATA_IMAGE_REGEX, "[Image]");
  const collapsed = noDataUris.replace(/\s+/g, " ").trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

export function formatToolLabel(toolName: string): string {
  if (!toolName || typeof toolName !== "string") return "Tool";
  const trimmed = toolName.trim();
  if (!trimmed) return "Tool";
  const lower = trimmed.toLowerCase();
  if (lower === "bash") return "Bash";
  if (lower === "read" || lower === "read_file") return "Read";
  if (lower === "edit" || lower === "edit_file") return "Edit";
  if (lower === "write" || lower === "write_file") return "Write";
  if (lower === "glob") return "Glob";
  if (lower === "grep") return "Grep";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function estimateArtifactTokens(sizeBytes: number | undefined): number {
  if (typeof sizeBytes === "number" && Number.isFinite(sizeBytes) && sizeBytes > 0) {
    return Math.min(MAX_FILE_ESTIMATED_TOKENS, Math.max(TOKENS_PER_FILE_BASELINE, Math.ceil(sizeBytes / 4)));
  }
  return TOKENS_PER_FILE_BASELINE;
}

function isHiddenContinuation(payload: Extract<EventPayload, { readonly type: "message_complete" }>): boolean {
  return payload.automaticContinuation !== undefined
    || payload.objectiveContinuation !== undefined
    || payload.inputHandoffContinuation !== undefined
    || payload.backgroundCommandContinuation === true;
}

function extractInlineImages(text: string): { readonly sanitized: string; readonly count: number } {
  if (!text) return { sanitized: "", count: 0 };
  const matches = text.match(DATA_IMAGE_REGEX);
  const count = matches ? matches.length : 0;
  return { sanitized: count > 0 ? text.replace(DATA_IMAGE_REGEX, " ") : text, count };
}

function summarizeMediaLabel(imageCount: number, fileCount: number): string {
  if (imageCount > 0 && fileCount > 0) {
    return `[${imageCount} image${imageCount > 1 ? "s" : ""}, ${fileCount} file${fileCount > 1 ? "s" : ""}]`;
  }
  if (imageCount > 0) {
    return `[${imageCount} image${imageCount > 1 ? "s" : ""}]`;
  }
  if (fileCount > 0) {
    return `[${fileCount} file${fileCount > 1 ? "s" : ""}]`;
  }
  return "";
}

function extractPartsMetrics(parts: readonly ToolResultContentPart[] | undefined): {
  readonly text: string;
  readonly imageCount: number;
  readonly fileCount: number;
  readonly fileTokens: number;
} {
  if (!parts || parts.length === 0) {
    return { text: "", imageCount: 0, fileCount: 0, fileTokens: 0 };
  }
  const textParts: string[] = [];
  let imageCount = 0;
  let fileCount = 0;
  let fileTokens = 0;
  for (const part of parts) {
    if (part.kind === "text") {
      if (part.text) textParts.push(part.text);
    } else if (part.kind === "image") {
      imageCount += 1;
    } else if (part.kind === "artifact") {
      fileCount += 1;
      fileTokens += estimateArtifactTokens(part.blob.byteLength);
    }
  }
  return { text: textParts.join("\n"), imageCount, fileCount, fileTokens };
}

function isToolResultTruncated(output: string, aborted: boolean | undefined): boolean {
  if (aborted === true) return true;
  if (output && TRUNCATION_MARKER_REGEX.test(output)) return true;
  return false;
}

interface CandidateTopItem {
  readonly eventId: string;
  readonly category: Exclude<SessionContextBreakdownCategoryKey, "unattributed">;
  readonly role: string;
  readonly label: string;
  readonly preview: string;
  readonly estimatedTokens: number;
  readonly createdAt: number;
  readonly mediaCount?: number;
  readonly truncated?: boolean;
}

export function computeSessionContextBreakdown(input: ComputeSessionContextBreakdownInput): SessionContextBreakdown {
  const { sessionId, accountFingerprint, events } = input;
  const reportedContextTokens = Number.isFinite(input.reportedContextTokens) && input.reportedContextTokens > 0
    ? Math.floor(input.reportedContextTokens)
    : 0;
  const reportedContextWindow = Number.isFinite(input.reportedContextWindow) && input.reportedContextWindow > 0
    ? Math.floor(input.reportedContextWindow)
    : 0;

  let lastBoundaryIndex = -1;
  let hasContextRebuild = false;
  let handoffTokens = 0;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const payload = events[i]!.payload;
    if (payload.type === "context_cleared" || payload.type === "session_reset") {
      lastBoundaryIndex = i;
      hasContextRebuild = false;
      handoffTokens = 0;
      break;
    }
    if (payload.type === "history_pruned" && payload.activeContextReset) {
      lastBoundaryIndex = i;
      hasContextRebuild = false;
      handoffTokens = 0;
      break;
    }
    if (payload.type === "context_rebuild") {
      lastBoundaryIndex = i;
      hasContextRebuild = true;
      handoffTokens = estimateTextTokens(payload.handoff);
      break;
    }
    if (payload.type === "compaction" && payload.state === "completed") {
      lastBoundaryIndex = i;
      hasContextRebuild = true;
      if (typeof payload.tokensAfter === "number" && Number.isFinite(payload.tokensAfter) && payload.tokensAfter > 0) {
        handoffTokens = Math.floor(payload.tokensAfter);
      } else if (payload.summary) {
        handoffTokens = estimateTextTokens(payload.summary);
      }
      break;
    }
    if (payload.type === "runtime_handoff" && payload.resumed !== true) {
      lastBoundaryIndex = i;
      hasContextRebuild = true;
      const reportedHandoff = payload.metrics?.handoffTokens;
      if (typeof reportedHandoff === "number" && Number.isFinite(reportedHandoff) && reportedHandoff > 0) {
        handoffTokens = Math.floor(reportedHandoff);
      }
      break;
    }
  }

  const activeEvents = lastBoundaryIndex >= 0 ? events.slice(lastBoundaryIndex + 1) : events;

  const toolUseByCallId = new Map<string, { readonly name: string; readonly eventId: string }>();
  const standaloneToolStartCallIds = new Set<string>();
  const standaloneToolResultCallIds = new Set<string>();

  for (const event of activeEvents) {
    const payload = event.payload;
    if (payload.type === "tool_start") {
      if (payload.callId) {
        standaloneToolStartCallIds.add(payload.callId);
        toolUseByCallId.set(payload.callId, { name: payload.name, eventId: event.id });
      }
    } else if (payload.type === "tool_result") {
      if (payload.callId) standaloneToolResultCallIds.add(payload.callId);
    } else if (payload.type === "message_complete") {
      for (const block of payload.blocks) {
        if (block.kind === "tool_call" && block.callId && !toolUseByCallId.has(block.callId)) {
          toolUseByCallId.set(block.callId, { name: block.name, eventId: event.id });
        }
      }
    }
  }

  let userTokens = 0;
  let assistantTokens = 0;
  let toolsTokens = 0;
  let mediaTokens = 0;

  let userItemCount = 0;
  let assistantItemCount = 0;
  let toolsItemCount = 0;
  let mediaItemCount = 0;

  let visibleMessageCount = 0;
  let hasTruncatedToolResults = false;
  const topCandidates: CandidateTopItem[] = [];

  for (const event of activeEvents) {
    const payload = event.payload;
    const createdAt = Number.isFinite(event.emittedAt) ? event.emittedAt : 0;

    if (payload.type === "message_complete") {
      if (isHiddenContinuation(payload)) continue;
      visibleMessageCount += 1;

      if (payload.role === "user") {
        const textParts: string[] = [];
        let imageCount = 0;
        let fileCount = 0;
        let fileTokens = 0;

        for (const block of payload.blocks) {
          if (block.kind === "text") {
            if (block.text) textParts.push(block.text);
          } else if (block.kind === "image") {
            imageCount += 1;
          } else if (block.kind === "artifact") {
            fileCount += 1;
            fileTokens += estimateArtifactTokens(block.blob.byteLength);
          }
        }
        if (textParts.length === 0 && payload.acceptedInput?.text) {
          textParts.push(payload.acceptedInput.text);
        }
        if (imageCount === 0 && fileCount === 0 && payload.acceptedInput !== undefined) {
          imageCount += payload.acceptedInput.images.length;
          for (const file of payload.acceptedInput.files) {
            fileCount += 1;
            fileTokens += estimateArtifactTokens(file.blob.byteLength);
          }
        }

        const rawText = textParts.join("\n");
        const inline = extractInlineImages(rawText);
        const totalImages = imageCount + inline.count;
        const thisTextTokens = estimateTextTokens(inline.sanitized);
        const thisMediaTokens = totalImages * TOKENS_PER_IMAGE + fileTokens;
        const thisMediaCount = totalImages + fileCount;

        userTokens += thisTextTokens;
        mediaTokens += thisMediaTokens;
        if (thisTextTokens > 0) userItemCount += 1;
        if (thisMediaCount > 0) mediaItemCount += thisMediaCount;

        const totalMsgTokens = thisTextTokens + thisMediaTokens;
        if (event.id && totalMsgTokens > 0) {
          const preview = cleanSingleLinePreview(rawText) || summarizeMediaLabel(totalImages, fileCount);
          const isMediaPrimary = thisMediaTokens >= thisTextTokens && thisMediaTokens > 0;
          topCandidates.push({
            eventId: event.id,
            category: isMediaPrimary ? "media" : "user",
            role: "user",
            label: "User",
            preview,
            estimatedTokens: totalMsgTokens,
            createdAt,
            ...(thisMediaCount > 0 ? { mediaCount: thisMediaCount } : {})
          });
        }
      } else {
        const textParts: string[] = [];
        const thinkingParts: string[] = [];
        let imageCount = 0;
        let fileCount = 0;
        let fileTokens = 0;
        const embeddedToolCalls: Extract<MessageBlock, { readonly kind: "tool_call" }>[] = [];
        const embeddedToolResults: Extract<MessageBlock, { readonly kind: "tool_result" }>[] = [];

        for (const block of payload.blocks) {
          if (block.kind === "text") {
            if (block.text) textParts.push(block.text);
          } else if (block.kind === "thinking") {
            if (block.text) thinkingParts.push(block.text);
          } else if (block.kind === "image") {
            imageCount += 1;
          } else if (block.kind === "artifact") {
            fileCount += 1;
            fileTokens += estimateArtifactTokens(block.blob.byteLength);
          } else if (block.kind === "tool_call") {
            if (!block.callId || !standaloneToolStartCallIds.has(block.callId)) {
              embeddedToolCalls.push(block);
            }
          } else if (block.kind === "tool_result") {
            if (!block.callId || !standaloneToolResultCallIds.has(block.callId)) {
              embeddedToolResults.push(block);
            }
          }
        }

        const rawAssistantText = [...textParts, ...thinkingParts].join("\n");
        const inline = extractInlineImages(rawAssistantText);
        const totalImages = imageCount + inline.count;
        const thisTextTokens = estimateTextTokens(inline.sanitized);
        const thisMediaTokens = totalImages * TOKENS_PER_IMAGE + fileTokens;
        const thisMediaCount = totalImages + fileCount;

        assistantTokens += thisTextTokens;
        mediaTokens += thisMediaTokens;
        if (thisTextTokens > 0) assistantItemCount += 1;
        if (thisMediaCount > 0) mediaItemCount += thisMediaCount;

        const totalAssistantTokens = thisTextTokens + thisMediaTokens;
        if (event.id && totalAssistantTokens > 0) {
          const thinkingOnly = textParts.length === 0 && thinkingParts.length > 0;
          const preview = cleanSingleLinePreview(textParts.join("\n") || thinkingParts.join("\n"))
            || summarizeMediaLabel(totalImages, fileCount);
          const isMediaPrimary = thisMediaTokens >= thisTextTokens && thisMediaTokens > 0;
          topCandidates.push({
            eventId: event.id,
            category: isMediaPrimary ? "media" : "assistant",
            role: thinkingOnly ? "thinking" : "assistant",
            label: thinkingOnly ? "Thinking" : "Assistant",
            preview,
            estimatedTokens: totalAssistantTokens,
            createdAt,
            ...(thisMediaCount > 0 ? { mediaCount: thisMediaCount } : {})
          });
        }

        for (const call of embeddedToolCalls) {
          const toolText = call.name ? `${call.name} ${call.input}` : call.input;
          const thisToolTokens = estimateTextTokens(toolText);
          toolsTokens += thisToolTokens;
          if (thisToolTokens > 0) toolsItemCount += 1;
          if (event.id && thisToolTokens > 0) {
            const label = formatToolLabel(call.name);
            topCandidates.push({
              eventId: event.id,
              category: "tools",
              role: "tool_use",
              label,
              preview: cleanSingleLinePreview(call.input) || `Call ${label}`,
              estimatedTokens: thisToolTokens,
              createdAt
            });
          }
        }

        for (const result of embeddedToolResults) {
          const truncated = isToolResultTruncated(result.output, undefined);
          if (truncated) hasTruncatedToolResults = true;
          const resultInline = extractInlineImages(result.output);
          const thisToolTokens = estimateTextTokens(resultInline.sanitized);
          const thisResultMediaTokens = resultInline.count * TOKENS_PER_IMAGE;
          toolsTokens += thisToolTokens;
          mediaTokens += thisResultMediaTokens;
          if (thisToolTokens > 0) toolsItemCount += 1;
          if (resultInline.count > 0) mediaItemCount += resultInline.count;
          const totalResultTokens = thisToolTokens + thisResultMediaTokens;
          if (event.id && totalResultTokens > 0) {
            const paired = result.callId ? toolUseByCallId.get(result.callId) : undefined;
            const label = paired?.name ? formatToolLabel(paired.name) : "Tool Result";
            const isMediaPrimary = thisResultMediaTokens >= thisToolTokens && thisResultMediaTokens > 0;
            topCandidates.push({
              eventId: paired?.eventId ?? event.id,
              category: isMediaPrimary ? "media" : "tools",
              role: "tool_result",
              label,
              preview: cleanSingleLinePreview(result.output) || `${label} result`,
              estimatedTokens: totalResultTokens,
              createdAt,
              ...(resultInline.count > 0 ? { mediaCount: resultInline.count } : {}),
              ...(truncated ? { truncated: true } : {})
            });
          }
        }
      }
    } else if (payload.type === "tool_start") {
      visibleMessageCount += 1;
      const toolText = payload.name ? `${payload.name} ${payload.input}` : payload.input;
      const thisToolTokens = estimateTextTokens(toolText);
      toolsTokens += thisToolTokens;
      if (thisToolTokens > 0) toolsItemCount += 1;
      if (event.id && thisToolTokens > 0) {
        const label = formatToolLabel(payload.name);
        topCandidates.push({
          eventId: event.id,
          category: "tools",
          role: "tool_use",
          label,
          preview: cleanSingleLinePreview(payload.input) || `Call ${label}`,
          estimatedTokens: thisToolTokens,
          createdAt
        });
      }
    } else if (payload.type === "tool_result") {
      visibleMessageCount += 1;
      const truncated = isToolResultTruncated(payload.output, payload.aborted);
      if (truncated) hasTruncatedToolResults = true;

      const partMetrics = extractPartsMetrics(payload.parts);
      const combinedText = payload.output && partMetrics.text
        ? `${payload.output}\n${partMetrics.text}`
        : payload.output || partMetrics.text;
      const inline = extractInlineImages(combinedText);
      const artifactFileCount = payload.artifact ? 1 : 0;
      const artifactTokens = payload.artifact ? estimateArtifactTokens(payload.artifact.byteLength) : 0;
      const totalImages = partMetrics.imageCount + inline.count;
      const totalFiles = partMetrics.fileCount + artifactFileCount;
      const thisMediaCount = totalImages + totalFiles;
      const thisToolTokens = estimateTextTokens(inline.sanitized);
      const thisMediaTokens = totalImages * TOKENS_PER_IMAGE + partMetrics.fileTokens + artifactTokens;

      toolsTokens += thisToolTokens;
      mediaTokens += thisMediaTokens;
      if (thisToolTokens > 0) toolsItemCount += 1;
      if (thisMediaCount > 0) mediaItemCount += thisMediaCount;

      const totalMsgTokens = thisToolTokens + thisMediaTokens;
      const paired = payload.callId ? toolUseByCallId.get(payload.callId) : undefined;
      const jumpEventId = paired?.eventId ?? event.id;
      const label = paired?.name
        ? formatToolLabel(paired.name)
        : payload.name
          ? formatToolLabel(payload.name)
          : "Tool Result";

      if (jumpEventId && totalMsgTokens > 0) {
        const preview = cleanSingleLinePreview(combinedText)
          || summarizeMediaLabel(totalImages, totalFiles)
          || `${label} result`;
        const isMediaPrimary = thisMediaTokens >= thisToolTokens && thisMediaTokens > 0;
        topCandidates.push({
          eventId: jumpEventId,
          category: isMediaPrimary ? "media" : "tools",
          role: "tool_result",
          label,
          preview,
          estimatedTokens: totalMsgTokens,
          createdAt,
          ...(thisMediaCount > 0 ? { mediaCount: thisMediaCount } : {}),
          ...(truncated ? { truncated: true } : {})
        });
      }
    }
  }

  const estimatedVisibleTokens = userTokens + assistantTokens + toolsTokens + mediaTokens;
  const runtimeDelta = reportedContextTokens > 0
    ? Math.max(0, reportedContextTokens - estimatedVisibleTokens)
    : 0;
  const unattributedTokens = Math.max(handoffTokens, runtimeDelta);
  const totalBasisTokens = reportedContextTokens > 0
    ? Math.max(reportedContextTokens, estimatedVisibleTokens + unattributedTokens)
    : estimatedVisibleTokens + unattributedTokens;

  const shareOf = (tokens: number): number =>
    totalBasisTokens > 0 ? Math.min(1, tokens / totalBasisTokens) : 0;

  const categories: SessionContextBreakdownCategory[] = [
    { key: "user", estimatedTokens: userTokens, share: shareOf(userTokens), itemCount: userItemCount },
    { key: "assistant", estimatedTokens: assistantTokens, share: shareOf(assistantTokens), itemCount: assistantItemCount },
    { key: "tools", estimatedTokens: toolsTokens, share: shareOf(toolsTokens), itemCount: toolsItemCount },
    { key: "media", estimatedTokens: mediaTokens, share: shareOf(mediaTokens), itemCount: mediaItemCount },
    { key: "unattributed", estimatedTokens: unattributedTokens, share: shareOf(unattributedTokens), itemCount: unattributedTokens > 0 ? 1 : 0 }
  ];

  topCandidates.sort((a, b) => {
    if (b.estimatedTokens !== a.estimatedTokens) return b.estimatedTokens - a.estimatedTokens;
    return b.createdAt - a.createdAt;
  });

  const topLimit = typeof input.topLimit === "number" && input.topLimit > 0 ? Math.floor(input.topLimit) : 5;
  const topItems: SessionContextBreakdownTopItem[] = topCandidates.slice(0, topLimit).map((item) => ({
    eventId: item.eventId,
    category: item.category,
    role: item.role,
    label: item.label,
    preview: item.preview,
    estimatedTokens: item.estimatedTokens,
    share: shareOf(item.estimatedTokens),
    createdAt: item.createdAt,
    ...(item.mediaCount !== undefined && item.mediaCount > 0 ? { mediaCount: item.mediaCount } : {}),
    ...(item.truncated ? { truncated: true } : {})
  }));

  return {
    sessionId,
    accountFingerprint,
    reportedContextTokens,
    reportedContextWindow,
    estimatedVisibleTokens,
    totalBasisTokens,
    messageCount: visibleMessageCount,
    categories,
    topItems,
    hasTruncatedToolResults,
    hasContextRebuild,
    computedAt: input.now ?? Date.now()
  };
}
