import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parseJsonLine, readFirstLine, readLines } from '../lineReader.js';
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
  blocksText,
  cleanUserText,
  envDir,
  expandSessionHome,
  firstNonEmpty,
  hasJokoInjection,
  hasJokoToolCall,
  imageFromUrlOrPath,
  isInjectedContextText,
  isJokoManagedRoot,
  isRecord,
  makeTitle,
  str,
  toMs,
  walkFiles,
  wrapParsedMessages,
} from './common.js';

export interface PiLocator {
  file: string;
}

function piSessionRoots(ctx: ScanContext): string[] {
  const env = ctx.env ?? process.env;
  const roots = new Set<string>();
  const explicit = envDir('PI_CODING_AGENT_SESSION_DIR', ctx.homeDir, env, ctx.platform);
  if (explicit) roots.add(explicit);
  const agentDir = path.join(ctx.homeDir, '.pi', 'agent');
  roots.add(path.join(agentDir, 'sessions'));
  try {
    const settings = JSON.parse(readFileSync(path.join(agentDir, 'settings.json'), 'utf-8')) as unknown;
    if (isRecord(settings) && typeof settings.sessionDir === 'string' && settings.sessionDir) {
      roots.add(path.resolve(agentDir, expandSessionHome(settings.sessionDir, ctx.homeDir, ctx.platform)));
    }
  } catch {
    // Optional settings.json
  }
  return [...roots].filter((root) => !isJokoManagedRoot(root, ctx));
}

export interface PiEntry {
  id: string;
  parentId: string | null;
  type: string;
  raw: Record<string, unknown>;
}

export async function readPiActiveBranch(file: string, ctx?: ParseContext): Promise<{ header: Record<string, unknown> | null; path: PiEntry[] }> {
  const entries = new Map<string, PiEntry>();
  let header: Record<string, unknown> | null = null;
  let leaf: string | null = null;
  for await (const line of readLines(file, { signal: ctx?.signal, onBytes: ctx?.onBytes })) {
    const obj = parseJsonLine(line);
    if (!obj) continue;
    if (obj.type === 'session') {
      header = obj;
      continue;
    }
    const id = str(obj.id);
    if (!id) continue;
    const entry: PiEntry = { id, parentId: str(obj.parentId) || null, type: str(obj.type), raw: obj };
    entries.set(id, entry);
    if (entry.type === 'message' || entry.type === 'compaction' || entry.type === 'branch_summary') {
      leaf = id;
    }
  }
  const out: PiEntry[] = [];
  const seen = new Set<string>();
  for (let cur = leaf; cur && !seen.has(cur); cur = entries.get(cur)?.parentId ?? null) {
    seen.add(cur);
    const e = entries.get(cur);
    if (!e) break;
    out.push(e);
  }
  return { header, path: out.reverse() };
}

function piImages(content: unknown): NormalizedImage[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => {
    if (!isRecord(b) || b.type !== 'image') return [];
    if (typeof b.data === 'string' && typeof b.mimeType === 'string' && b.data) {
      return [{ mimeType: b.mimeType, base64Data: b.data }];
    }
    const uri = firstNonEmpty(b.path, b.filePath, b.url, b.uri);
    const img = uri ? imageFromUrlOrPath(uri, str(b.mimeType)) : null;
    return img ? [img] : [];
  });
}

function piText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => isRecord(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => (b as { text: string }).text)
    .join('\n\n');
}

function visibleUserText(raw: string): string {
  const text = cleanUserText(raw).trim();
  // A standalone Markdown heading followed by prose can be the user's
  // actual prompt. Host context uses a path suffix or an XML envelope.
  if (/^# AGENTS\.md instructions[ \t]*\r?\n\s*[^\s<]/u.test(text)) return text;
  return isInjectedContextText(text) ? '' : text;
}

export function parsePiEntry(entry: PiEntry, sdkSessionId: string): NormalizedMessage[] {
  if (entry.type !== 'message' || !isRecord(entry.raw.message)) return [];
  const m = entry.raw.message;
  const createdAt = toMs(entry.raw.timestamp) || toMs(m.timestamp) || Date.now();
  const base = { uuid: entry.id, sdkSessionId };
  if (m.role === 'user') {
    const text = visibleUserText(piText(m.content));
    const images = piImages(m.content);
    if (!text && !images.length) return [];
    return [{ key: `${entry.id}-user`, role: 'user', content: text, ...(images.length ? { images } : {}), agentMeta: base, createdAt }];
  }
  if (m.role === 'assistant') {
    const meta = { ...base, ...(typeof m.model === 'string' ? { model: m.model } : {}) };
    const blocks = Array.isArray(m.content)
      ? m.content
      : typeof m.content === 'string' && m.content
        ? [{ type: 'text', text: m.content }]
        : [];
    const out: NormalizedMessage[] = [];
    blocks.forEach((raw, i) => {
      if (!isRecord(raw)) return;
      if (raw.type === 'text' && typeof raw.text === 'string' && raw.text) {
        out.push({ key: `${entry.id}-text-${i}`, role: 'assistant', content: raw.text, agentMeta: meta, createdAt: createdAt + i });
      } else if (raw.type === 'thinking' && typeof raw.thinking === 'string') {
        out.push({
          key: `${entry.id}-thinking-${i}`,
          role: 'thinking',
          content: { text: raw.thinking, durationMs: 0, isRedacted: raw.redacted === true },
          agentMeta: meta,
          createdAt: createdAt + i,
        });
      } else if (raw.type === 'toolCall' && typeof raw.id === 'string') {
        out.push({
          key: `${entry.id}-tool-${i}`,
          role: 'tool_use',
          content: { toolUseId: raw.id, toolName: str(raw.name) || 'tool', input: raw.arguments ?? null },
          toolUseId: raw.id,
          agentMeta: meta,
          createdAt: createdAt + i,
        });
      }
    });
    return out;
  }
  if (m.role === 'toolResult' && typeof m.toolCallId === 'string') {
    return [{ key: `${entry.id}-result`, role: 'tool_result', content: blocksText(m.content), toolUseId: m.toolCallId, agentMeta: base, createdAt }];
  }
  return [];
}

async function scan(ctx: ScanContext): Promise<SourceListResult> {
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let unreadableCount = 0;

  for (const root of piSessionRoots(ctx)) {
    for (const f of await walkFiles(root, (name) => name.endsWith('.jsonl'), { maxDepth: 2 })) {
      if (f.size === 0) continue;
      const header = parseJsonLine((await readFirstLine(f.file)) ?? '');
      if (!header || header.type !== 'session' || !str(header.id)) {
        unreadableCount += 1;
        continue;
      }
      const id = str(header.id);
      if (seen.has(id)) continue;
      seen.add(id);

      let title = '';
      let ranByJoko = false;
      let msgCount = 0;
      for await (const line of readLines(f.file, { maxBytes: 256 * 1024 })) {
        const obj = parseJsonLine(line);
        if (obj?.type === 'session_info' && str(obj.name)) {
          title = str(obj.name);
        } else if (obj?.type === 'message' && isRecord(obj.message)) {
          msgCount += 1;
          if (obj.message.role === 'user') {
            const raw = piText(obj.message.content);
            if (!ranByJoko && hasJokoInjection(raw)) ranByJoko = true;
            if (!title && visibleUserText(raw)) title = makeTitle(raw.trim(), '');
          } else if (obj.message.role === 'assistant' && !ranByJoko && hasJokoToolCall(obj.message.content)) {
            ranByJoko = true;
          }
        }
        if (title && ranByJoko) break;
      }
      const version = Number(header.version ?? 1);
      sessions.push({
        source: 'pi',
        sourceSessionId: id,
        title: title || 'Pi',
        cwd: str(header.cwd) || null,
        createdAt: toMs(header.timestamp) || Math.floor(f.mtimeMs),
        updatedAt: Math.floor(f.mtimeMs),
        archived: false,
        sizeBytes: f.size,
        estimatedMessages: Math.max(msgCount, 1),
        locator: JSON.stringify({ file: f.file } satisfies PiLocator),
        nativeTranscript: { profileRoot: root, path: f.file, size: f.size, modifiedAt: f.mtimeMs },
        ...(version > 3 ? { unsupportedVersion: `v${version}` } : {}),
        ...(ranByJoko ? { ranByJoko: true } : {}),
      });
    }
  }
  return { sessions, internalCount: 0, unreadableCount };
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as PiLocator;
  const branch = await readPiActiveBranch(file, ctx);
  for (const entry of branch.path) {
    yield* parsePiEntry(entry, session.sourceSessionId);
  }
}

export const piAdapter: SourceAdapter = {
  id: 'pi',
  label: 'Pi',
  native: 'pi',
  scan,
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
