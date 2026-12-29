import path from 'node:path';
import { withProjectDecoder } from '../directory-probe.js';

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
  cleanUserText,
  editorGlobalStorageDirs,
  fileExists,
  fileUriToPath,
  firstNonEmpty,
  firstDirectory,
  imageFromUrlOrPath,
  isRecord,
  makeTitle,
  parseMaybeJson,
  sqlText,
  str,
  stringifyOutput,
  toMs,
  walkFiles,
  withCachedSqliteSnapshot,
  wrapParsedMessages,
} from './common.js';

export type CursorLocator =
  | { kind?: 'jsonl'; file: string; mtimeMs: number }
  | { kind: 'vscdb'; dbPath: string; composerId: string };

function cursorRoot(homeDir: string): string {
  return path.join(homeDir, '.cursor', 'projects');
}

function cursorStateDbPaths(ctx: ScanContext): string[] {
  return editorGlobalStorageDirs(ctx.homeDir, ['Cursor'], ctx.env, ctx.platform).map((d) => path.join(d, 'state.vscdb'));
}

export function unwrapCursorUserText(raw: string): { text: string; at: number } {
  const at = toMs(raw.match(/<timestamp>([\s\S]*?)<\/timestamp>/)?.[1]?.trim() ?? '');
  const query = raw.match(/<user_query>([\s\S]*?)<\/user_query>/)?.[1];
  const text = (query ?? raw.replace(/<timestamp>[\s\S]*?<\/timestamp>/, '')).trim();
  return { text, at };
}

function projectOf(file: string): string {
  const parts = file.split(path.sep);
  const i = parts.lastIndexOf('agent-transcripts');
  return i > 0 ? parts[i - 1]! : '';
}

function composerWorkspaceCwd(doc: Record<string, unknown>): string | null {
  const listFields = [doc.workspaceUris, doc.attachedFoldersNew, doc.contextFolders];
  for (const field of listFields) {
    if (!Array.isArray(field)) continue;
    for (const item of field) {
      const uri = typeof item === 'string' ? item : isRecord(item) ? firstDirectory(item.uri, item.path, item.fsPath) : '';
      const resolved = uri ? fileUriToPath(uri) : null;
      if (resolved) return resolved;
    }
  }
  const direct = firstDirectory(doc.workspacePath, doc.cwd);
  return direct ? (fileUriToPath(direct) ?? direct) : null;
}

function extractBubbleImages(bubble: Record<string, unknown>): NormalizedImage[] {
  const rawList = Array.isArray(bubble.images)
    ? bubble.images
    : Array.isArray(bubble.attachments)
      ? bubble.attachments
      : [];
  const out: NormalizedImage[] = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const img = imageFromUrlOrPath(item);
      if (img) out.push(img);
    } else if (isRecord(item)) {
      const uri = firstNonEmpty(item.uri, item.path, item.fsPath, item.url);
      const img = uri ? imageFromUrlOrPath(uri, firstNonEmpty(item.mimeType, item.mime_type)) : null;
      if (img) out.push(img);
    }
  }
  return out;
}

export function extractCursorBubbleMessages(bubble: Record<string, unknown>, key: string, fallbackAt: number): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  const createdAt = toMs(bubble.createdAt ?? bubble.timestamp) || fallbackAt;
  const typeNum = Number(bubble.type ?? 0);
  const role: 'user' | 'assistant' | null = typeNum === 1 ? 'user' : typeNum === 2 ? 'assistant' : null;
  if (!role) return out;
  let part = 0;

  if (role === 'assistant') {
    const thinkingObj = isRecord(bubble.thinking) ? bubble.thinking : null;
    const thinkingText = firstNonEmpty(thinkingObj?.text, typeof bubble.thinking === 'string' ? bubble.thinking : '');
    if (thinkingText) {
      out.push({
        key: `${key}-${part++}`,
        role: 'thinking',
        content: { text: thinkingText, durationMs: 0, isRedacted: false },
        createdAt,
      });
    }
  }

  const rawText = firstNonEmpty(bubble.text, bubble.rawText);
  const images = role === 'user' ? extractBubbleImages(bubble) : [];
  const text = rawText ? (role === 'user' ? cleanUserText(unwrapCursorUserText(rawText).text).trim() : rawText.trim()) : '';
  if (text || images.length) {
    out.push({
      key: `${key}-${part++}`,
      role,
      content: text,
      ...(images.length ? { images } : {}),
      createdAt,
    });
  }

  if (role === 'assistant' && isRecord(bubble.toolFormerData)) {
    const tf = bubble.toolFormerData;
    const toolName = firstNonEmpty(tf.name, tf.toolName);
    if (toolName) {
      const toolUseId = firstNonEmpty(tf.toolCallId, tf.id) || `${key}-tool`;
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName, input: parseMaybeJson(tf.params ?? tf.rawArgs ?? tf.input) },
        toolUseId,
        createdAt,
      });
      const resultText = stringifyOutput(tf.result ?? tf.output);
      if (resultText) {
        out.push({ key: `${key}-${part++}`, role: 'tool_result', content: resultText, toolUseId, createdAt });
      }
    }
  }
  return out;
}

async function scan(ctx: ScanContext, decode: (project: string) => Promise<string | null>): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  const files = await walkFiles(
    cursorRoot(ctx.homeDir),
    (name, full) => name.endsWith('.jsonl') && full.includes(`${path.sep}agent-transcripts${path.sep}`),
    { maxDepth: 5 },
  );
  const cwdCache = new Map<string, string | null>();
  let internalCount = 0;
  let unreadableCount = 0;

  for (const f of files) {
    if (f.file.includes(`${path.sep}subagents${path.sep}`)) {
      internalCount += 1;
      continue;
    }
    if (f.size === 0) continue;
    const id = path.basename(f.file, '.jsonl');
    const project = projectOf(f.file);
    if (!cwdCache.has(project)) {
      cwdCache.set(project, project === 'empty-window' ? null : await decode(project));
    }
    let title = '';
    let firstAt = 0;
    for await (const line of readLines(f.file, { maxBytes: 256 * 1024 })) {
      const obj = parseJsonLine(line);
      if (obj?.role !== 'user' || !isRecord(obj.message) || !Array.isArray(obj.message.content)) continue;
      const raw = obj.message.content.map((b) => (isRecord(b) ? str(b.text) : '')).join('\n');
      const { text, at } = unwrapCursorUserText(raw);
      title = makeTitle(text, '');
      if (title) {
        firstAt = at;
        break;
      }
    }
    if (!title) continue;
    byId.set(id, {
      source: 'cursor',
      sourceSessionId: id,
      title,
      cwd: cwdCache.get(project) ?? null,
      createdAt: firstAt || Math.floor(f.mtimeMs),
      updatedAt: Math.floor(f.mtimeMs),
      archived: false,
      sizeBytes: f.size,
      estimatedMessages: Math.max(1, Math.ceil(f.size / 1024)),
      locator: JSON.stringify({ kind: 'jsonl', file: f.file, mtimeMs: f.mtimeMs } satisfies CursorLocator),
      dialogue: project === 'empty-window',
    });
  }

  for (const dbPath of cursorStateDbPaths(ctx)) {
    if (!(await fileExists(dbPath))) continue;
    try {
      await withCachedSqliteSnapshot(dbPath, (db) => {
        const hasKv = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'").get();
        if (!hasKv) return;
        const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all() as Array<{
          key: string;
          value: unknown;
        }>;
        const bubbleStmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
        for (const row of rows) {
          const composerId = str(row.key).slice('composerData:'.length).trim();
          const rawStr = sqlText(row.value);
          if (!composerId || !rawStr) continue;
          let doc: unknown;
          try {
            doc = JSON.parse(rawStr);
          } catch {
            continue;
          }
          if (!isRecord(doc)) continue;

          const headers = Array.isArray(doc.fullConversationHeadersOnly) ? doc.fullConversationHeadersOnly : [];
          const inlineConv = Array.isArray(doc.conversation) ? doc.conversation : [];
          if (headers.length === 0 && inlineConv.length === 0) continue;

          let title = makeTitle(firstNonEmpty(doc.name, doc.title), '');
          if (!title && headers.length > 0) {
            for (const h of headers.slice(0, 6)) {
              if (!isRecord(h) || Number(h.type) !== 1 || !str(h.bubbleId)) continue;
              const bRow = bubbleStmt.get(`bubbleId:${composerId}:${str(h.bubbleId)}`) as { value?: unknown } | undefined;
              const bRaw = sqlText(bRow?.value);
              if (!bRaw) continue;
              try {
                const b = JSON.parse(bRaw) as unknown;
                if (isRecord(b)) {
                  title = makeTitle(unwrapCursorUserText(firstNonEmpty(b.text, b.rawText)).text, '');
                  if (title) break;
                }
              } catch {
                // Continue looking for first user bubble
              }
            }
          }
          if (!title && inlineConv.length > 0) {
            const firstUser = inlineConv.find((b) => isRecord(b) && Number(b.type) === 1);
            if (isRecord(firstUser)) {
              title = makeTitle(unwrapCursorUserText(firstNonEmpty(firstUser.text, firstUser.rawText)).text, '');
            }
          }
          if (!title) continue;

          const cliPrev = byId.get(composerId);
          const cwd = composerWorkspaceCwd(doc) ?? cliPrev?.cwd ?? null;
          const createdAt = toMs(doc.createdAt) || cliPrev?.createdAt || Date.now();
          const updatedAt = Math.max(toMs(doc.lastUpdatedAt ?? doc.updatedAt), cliPrev?.updatedAt ?? 0, createdAt);
          const estimatedSize = Math.max(rawStr.length, headers.length * 1024, cliPrev?.sizeBytes ?? 0);

          byId.set(composerId, {
            source: 'cursor',
            sourceSessionId: composerId,
            title,
            cwd,
            createdAt,
            updatedAt,
            archived: doc.isArchived === true,
            sizeBytes: estimatedSize,
            estimatedMessages: Math.max(1, headers.length || inlineConv.length),
            locator: JSON.stringify({ kind: 'vscdb', dbPath, composerId } satisfies CursorLocator),
            dialogue: !cwd && (cliPrev ? cliPrev.dialogue === true : true),
          });
        }
      });
    } catch {
      unreadableCount += 1;
    }
  }

  return { sessions: [...byId.values()], internalCount, unreadableCount };
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as CursorLocator;
  if (loc.kind === 'vscdb') {
    const bubbles = await withCachedSqliteSnapshot(loc.dbPath, (db) => {
      const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${loc.composerId}`) as
        | { value?: unknown }
        | undefined;
      const docRaw = sqlText(row?.value);
      if (!docRaw) return [];
      const doc = JSON.parse(docRaw) as unknown;
      if (!isRecord(doc)) return [];
      const out: Array<{ id: string; raw: string; bubble: Record<string, unknown> }> = [];
      const headers = Array.isArray(doc.fullConversationHeadersOnly) ? doc.fullConversationHeadersOnly : [];
      if (headers.length > 0) {
        const stmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
        for (const h of headers) {
          if (!isRecord(h) || !str(h.bubbleId)) continue;
          const bId = str(h.bubbleId);
          const bRow = stmt.get(`bubbleId:${loc.composerId}:${bId}`) as { value?: unknown } | undefined;
          const raw = sqlText(bRow?.value);
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (isRecord(parsed)) out.push({ id: bId, raw, bubble: parsed });
          } catch {
            // Skip unreadable bubble
          }
        }
      } else if (Array.isArray(doc.conversation)) {
        doc.conversation.forEach((entry, idx) => {
          if (isRecord(entry)) out.push({ id: str(entry.bubbleId) || String(idx), raw: JSON.stringify(entry), bubble: entry });
        });
      }
      return out;
    });
    if (!bubbles) return;
    let bytes = 0;
    let clock = session.createdAt;
    for (const item of bubbles) {
      if (ctx?.signal?.aborted) return;
      bytes += item.raw.length;
      ctx?.onBytes?.(bytes);
      for (const m of extractCursorBubbleMessages(item.bubble, item.id, clock)) {
        clock = Math.max(clock, m.createdAt);
        yield m;
      }
    }
    return;
  }

  let clock = session.createdAt;
  let lineNo = 0;
  let toolSeq = 0;
  for await (const line of readLines(loc.file, { signal: ctx?.signal, onBytes: ctx?.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj || !isRecord(obj.message) || !Array.isArray(obj.message.content)) continue;
    const role = obj.role === 'user' ? 'user' : obj.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    let part = 0;
    for (const block of obj.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        if (role === 'user') {
          const { text, at } = unwrapCursorUserText(block.text);
          if (at) clock = Math.max(clock, at);
          const cleaned = cleanUserText(text).trim();
          if (cleaned) yield { key: `${lineNo}-${part++}`, role: 'user', content: cleaned, createdAt: clock };
        } else if (block.text.trim()) {
          yield { key: `${lineNo}-${part++}`, role: 'assistant', content: block.text, createdAt: clock };
        }
      } else if ((block.type === 'thinking' || block.type === 'reasoning') && role === 'assistant') {
        const text = firstNonEmpty(block.thinking, block.text);
        if (text) {
          yield {
            key: `${lineNo}-${part++}`,
            role: 'thinking',
            content: { text, durationMs: 0, isRedacted: false },
            createdAt: clock,
          };
        }
      } else if (block.type === 'tool_use' && role === 'assistant') {
        const toolUseId = str(block.id) || `cursor-${lineNo}-${toolSeq++}`;
        yield {
          key: `${lineNo}-${part++}`,
          role: 'tool_use',
          content: { toolUseId, toolName: str(block.name) || 'tool', input: block.input ?? null },
          toolUseId,
          createdAt: clock,
        };
      } else if (block.type === 'tool_result') {
        const toolUseId = firstNonEmpty(block.tool_use_id, block.toolUseId, block.id);
        const text = stringifyOutput(block.content ?? block.output);
        if (toolUseId && text) {
          yield { key: `${lineNo}-${part++}`, role: 'tool_result', content: text, toolUseId, createdAt: clock };
        }
      }
    }
  }
}

export const cursorAdapter: SourceAdapter = {
  id: 'cursor',
  label: 'Cursor',
  scan: withProjectDecoder(scan),
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
