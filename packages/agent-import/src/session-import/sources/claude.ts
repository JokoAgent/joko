import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type {
  NormalizedImage,
  NormalizedMessage,
  ParseContext,
  ScanContext,
  SourceAdapter,
  SourceListResult,
  SourceSession,
} from '../types.js';
import {
  capToolResultText,
  envDir,
  firstNonEmpty,
  hasJokoInjection,
  hasJokoToolCall,
  imageFromUrlOrPath,
  isJokoManagedRoot,
  isRecord,
  makeTitle,
  num,
  str,
  stripCompleteIdeOpenedFileBlocks,
  stripJokoInjection,
  stripSystemReminders,
  toMs,
  walkFiles,
  wrapParsedMessages,
} from './common.js';

const HEAD_MAX_BYTES = 384 * 1024;
const HEAD_MAX_LINES = 400;
const SESSION_ID = /^[0-9a-fA-F-]{20,}$/;
const INTERNAL_CLAUDE_ENTRYPOINTS = new Set(['sdk-cli', 'sdk-py']);
const INTERNAL_CLAUDE_SESSION_KINDS = new Set(['daemon', 'daemon-worker']);

export interface ClaudeLocator {
  file: string;
}

export function resolveClaudeProjectsRoot(ctx: Pick<ScanContext, 'homeDir' | 'env'>): string {
  const configDir = envDir('CLAUDE_CONFIG_DIR', ctx.homeDir, ctx.env) ?? path.join(ctx.homeDir, '.claude');
  return path.join(configDir, 'projects');
}

function sessionIdFromFile(file: string): string {
  return path.basename(file, '.jsonl');
}

function isSyntheticUserText(content: string): boolean {
  const t = content.trimStart();
  return t.startsWith('<local-command-caveat>')
    || t.startsWith('<command-name>')
    || t.startsWith('<local-command-stdout>')
    || t.startsWith('<local-command-stderr>')
    || t.startsWith('<task-notification>');
}

function rawUserText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (isRecord(b) && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string' ? b.text : ''))
    .join('\n\n');
}

export function claudeUserText(content: unknown): string {
  if (typeof content === 'string') {
    const text = stripSystemReminders(stripJokoInjection(stripCompleteIdeOpenedFileBlocks(content)));
    return isSyntheticUserText(text) ? '' : text;
  }
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type === 'tool_result') continue;
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
      parts.push(stripCompleteIdeOpenedFileBlocks(block.text));
    }
  }
  const joined = stripSystemReminders(stripJokoInjection(parts.join('\n\n')));
  return isSyntheticUserText(joined) ? '' : joined;
}

function isInternalReviewText(text: string): boolean {
  const tag = text.trimStart().match(/^<channel\b[^>]*>/i)?.[0];
  if (!tag) return false;
  for (const m of tag.matchAll(/\bsource\s*=\s*(["'])([^"']+)\1/gi)) {
    const source = m[2]?.trim().toLowerCase();
    if (source === 'review-session-channel' || source === 'local-review') return true;
  }
  return false;
}

function xmlTag(content: string, tag: string): string {
  const m = content.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m?.[1]?.trim() ?? '';
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return capToolResultText(content);
  if (!Array.isArray(content)) return '';
  return capToolResultText(
    content
      .filter((b) => isRecord(b) && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string')
      .map((b) => (b as { text: string }).text)
      .join('\n'),
  );
}

function toolResults(content: unknown): Array<{ toolUseId: string; text: string }> {
  if (typeof content === 'string') {
    const t = content.trim();
    if (!t.startsWith('<task-notification>')) return [];
    const id = xmlTag(t, 'tool-use-id');
    return id ? [{ toolUseId: id, text: capToolResultText(xmlTag(t, 'result') || xmlTag(t, 'summary') || t) }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: Array<{ toolUseId: string; text: string }> = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_result') continue;
    const id = str(block.tool_use_id);
    const text = toolResultText(block.content);
    if (id && text) out.push({ toolUseId: id, text });
  }
  return out;
}

function userImages(content: unknown): NormalizedImage[] {
  if (!Array.isArray(content)) return [];
  const out: NormalizedImage[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'image') continue;
    const source = isRecord(block.source) ? block.source : block;
    const mimeType = firstNonEmpty(source.media_type, source.mime_type, source.mediaType, source.mimeType);
    if (str(source.type) === 'base64' || (typeof source.data === 'string' && source.data)) {
      const base64Data = str(source.data);
      if (mimeType && base64Data) out.push({ mimeType, base64Data });
      continue;
    }
    const uri = firstNonEmpty(source.path, source.file_path, source.url, source.uri);
    const img = uri ? imageFromUrlOrPath(uri, mimeType) : null;
    if (img) out.push(img);
  }
  return out;
}

function recordMeta(obj: Record<string, unknown>, fallbackSessionId: string): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const isAssistant = str(obj.type) === 'assistant';
  const sourceToolAssistantUuid = str(obj.sourceToolAssistantUUID);
  const transcriptParentUuid = firstNonEmpty(
    obj.parentUuid,
    obj.parent_uuid,
    obj.logicalParentUuid,
    obj.logical_parent_uuid,
    !isAssistant ? sourceToolAssistantUuid : '',
  );
  const parentUuid = firstNonEmpty(
    obj.parent_tool_use_id,
    obj.parentToolUseId,
    obj.parentToolUseID,
    isAssistant ? sourceToolAssistantUuid : '',
  );
  const uuid = str(obj.uuid);
  if (uuid) meta.uuid = uuid;
  if (transcriptParentUuid) meta.transcriptParentUuid = transcriptParentUuid;
  if (parentUuid) meta.parentUuid = parentUuid;
  meta.sdkSessionId = firstNonEmpty(obj.sessionId, obj.session_id, fallbackSessionId);
  return meta;
}

function assistantMeta(obj: Record<string, unknown>, fallbackSessionId: string): Record<string, unknown> {
  const meta = recordMeta(obj, fallbackSessionId);
  const message = isRecord(obj.message) ? obj.message : {};
  const model = str(message.model);
  if (model) meta.model = model;
  const stopReason = firstNonEmpty(message.stop_reason, message.stopReason);
  if (stopReason) meta.stopReason = stopReason;
  const requestId = str(message.id);
  if (requestId) meta.requestId = requestId;
  if (isRecord(message.usage)) {
    const u = message.usage;
    meta.usage = {
      inputTokens: num(u.input_tokens) || undefined,
      outputTokens: num(u.output_tokens) || undefined,
      cacheReadInputTokens: num(u.cache_read_input_tokens) || undefined,
      cacheCreationInputTokens: num(u.cache_creation_input_tokens) || undefined,
    };
  }
  return meta;
}

function isInternalUserRecord(obj: Record<string, unknown>): boolean {
  return obj.type === 'user' && (obj.isMeta === true || obj.isCompactSummary === true);
}

export function parseClaudeLine(obj: Record<string, unknown>, lineNo: number, sdkSessionId: string): NormalizedMessage[] {
  if (obj.isSidechain === true || isInternalUserRecord(obj)) return [];
  const type = str(obj.type);
  if ((type !== 'user' && type !== 'assistant') || !isRecord(obj.message)) return [];
  const createdAt = toMs(obj.timestamp) || Date.now();
  const content = obj.message.content;
  const out: NormalizedMessage[] = [];
  let part = 0;
  if (type === 'user') {
    const meta = recordMeta(obj, sdkSessionId);
    for (const r of toolResults(content)) {
      out.push({ key: `${lineNo}-${part++}`, role: 'tool_result', content: r.text, toolUseId: r.toolUseId, agentMeta: meta, createdAt });
    }
    const text = claudeUserText(content).trim();
    const images = userImages(content);
    if (text || images.length) {
      out.push({
        key: `${lineNo}-${part++}`,
        role: 'user',
        content: text,
        ...(images.length ? { images } : {}),
        agentMeta: meta,
        createdAt,
      });
    }
    return out;
  }
  if (!Array.isArray(content)) return [];
  const meta = assistantMeta(obj, sdkSessionId);
  for (const block of content) {
    if (!isRecord(block)) continue;
    const bt = str(block.type);
    if (bt === 'text' && typeof block.text === 'string' && block.text) {
      out.push({ key: `${lineNo}-${part++}`, role: 'assistant', content: block.text, agentMeta: meta, createdAt });
    } else if (bt === 'tool_use') {
      const toolUseId = str(block.id);
      out.push({
        key: `${lineNo}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName: str(block.name), input: block.input ?? null },
        toolUseId: toolUseId || null,
        agentMeta: meta,
        createdAt,
      });
    } else if (bt === 'thinking' && typeof block.thinking === 'string') {
      out.push({
        key: `${lineNo}-${part++}`,
        role: 'thinking',
        content: { text: block.thinking, durationMs: 0, isRedacted: false },
        agentMeta: meta,
        createdAt,
      });
    } else if (bt === 'redacted_thinking') {
      out.push({
        key: `${lineNo}-${part++}`,
        role: 'thinking',
        content: { text: '', durationMs: 0, isRedacted: true },
        agentMeta: meta,
        createdAt,
      });
    }
  }
  return out;
}

async function headSummary(file: string): Promise<{
  title: string;
  cwd: string;
  internal: boolean;
  ok: boolean;
  joko: boolean;
  firstAt: number;
  messageCount: number;
}> {
  let firstText = '';
  let summaryTitle = '';
  let aiTitle = '';
  let customTitle = '';
  let cwd = '';
  let saw = false;
  let joko = false;
  let firstAt = 0;
  let messageCount = 0;
  let lines = 0;
  for await (const line of readLines(file, { maxBytes: HEAD_MAX_BYTES })) {
    lines += 1;
    if (lines > HEAD_MAX_LINES && (firstText || aiTitle || customTitle || summaryTitle)) break;
    const obj = parseJsonLine(line);
    if (!obj || obj.isSidechain === true) continue;
    const entrypoint = str(obj.entrypoint);
    const sessionKind = str(obj.sessionKind);
    if (INTERNAL_CLAUDE_ENTRYPOINTS.has(entrypoint) || INTERNAL_CLAUDE_SESSION_KINDS.has(sessionKind)) {
      return { title: '', cwd, internal: true, ok: true, joko, firstAt, messageCount };
    }
    const lineCwd = str(obj.cwd);
    if (lineCwd) cwd = lineCwd;
    const ts = toMs(obj.timestamp);
    if (ts) firstAt = firstAt ? Math.min(firstAt, ts) : ts;
    const type = str(obj.type);
    if (type === 'custom-title') { customTitle = str(obj.customTitle) || customTitle; continue; }
    if (type === 'ai-title') { aiTitle = str(obj.aiTitle) || aiTitle; continue; }
    if (type === 'summary') { summaryTitle = str(obj.summary) || summaryTitle; continue; }
    if (type === 'last-prompt') {
      if (!joko && hasJokoInjection(str(obj.lastPrompt))) joko = true;
      continue;
    }
    if (type !== 'user' && type !== 'assistant') continue;
    const parsed = parseClaudeLine(obj, lines, '');
    if (parsed.length > 0) {
      saw = true;
      messageCount += parsed.length;
    }
    if (type === 'user' && !joko && isRecord(obj.message) && hasJokoInjection(rawUserText(obj.message.content))) joko = true;
    if (type === 'assistant' && !joko && isRecord(obj.message) && hasJokoToolCall(obj.message.content)) joko = true;
    if (type === 'user' && !firstText && isRecord(obj.message) && !isInternalUserRecord(obj)) {
      const text = claudeUserText(obj.message.content).trim();
      if (text && isInternalReviewText(text)) return { title: '', cwd, internal: true, ok: true, joko, firstAt, messageCount };
      firstText = makeTitle(text, '');
    }
  }
  const title = makeTitle(customTitle, '') || makeTitle(aiTitle, '') || makeTitle(summaryTitle, '') || firstText;
  return { title, cwd, internal: false, ok: saw, joko, firstAt, messageCount };
}

async function sidecarSize(file: string): Promise<number> {
  const dir = path.join(path.dirname(file), sessionIdFromFile(file));
  const files = await walkFiles(dir, () => true, { maxDepth: 3 });
  return files.reduce((a, f) => a + f.size, 0);
}

async function scan(ctx: ScanContext): Promise<SourceListResult> {
  const root = resolveClaudeProjectsRoot(ctx);
  if (isJokoManagedRoot(root, ctx)) return { sessions: [], internalCount: 0, unreadableCount: 0 };
  const files = await walkFiles(root, (name) => name.endsWith('.jsonl'), {
    maxDepth: 1,
    skipDir: (name) => name === 'subagents' || name === 'tool-results',
  });
  const sessions: SourceSession[] = [];
  let internalCount = 0;
  let unreadableCount = 0;
  for (const f of files) {
    const id = sessionIdFromFile(f.file);
    if (!SESSION_ID.test(id) || f.size === 0) continue;
    const head = await headSummary(f.file).catch(() => null);
    if (!head) { unreadableCount += 1; continue; }
    if (head.internal) { internalCount += 1; continue; }
    if (!head.ok) continue;
    const birth = (await fsp.stat(f.file).catch(() => null))?.birthtimeMs ?? f.mtimeMs;
    sessions.push({
      source: 'claude',
      sourceSessionId: id,
      title: head.title || 'Claude Code',
      cwd: head.cwd || null,
      createdAt: Math.floor(Math.min(head.firstAt || birth, f.mtimeMs)),
      updatedAt: Math.floor(f.mtimeMs),
      archived: false,
      sizeBytes: f.size + (await sidecarSize(f.file)),
      estimatedMessages: Math.max(head.messageCount, Math.ceil(f.size / 2048)),
      locator: JSON.stringify({ file: f.file } satisfies ClaudeLocator),
      nativeTranscript: { profileRoot: root, path: f.file, size: f.size, modifiedAt: f.mtimeMs },
      ...(head.joko ? { ranByJoko: true } : {}),
    });
  }
  return { sessions, internalCount, unreadableCount };
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as ClaudeLocator;
  let lineNo = 0;
  for await (const line of readLines(file, { signal: ctx?.signal, onBytes: ctx?.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    if (ctx?.nativeSessionId && str(obj.sessionId) === session.sourceSessionId) {
      obj.sessionId = ctx.nativeSessionId;
    }
    yield* parseClaudeLine(obj, lineNo, ctx?.nativeSessionId ?? session.sourceSessionId);
  }
}

export const claudeAdapter: SourceAdapter = {
  id: 'claude',
  label: 'Claude Code',
  native: 'claude',
  scan,
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
