import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type {
  ImportSourceId,
  NormalizedMessage,
  ParseContext,
  ScanContext,
  SourceAdapter,
  SourceListResult,
  SourceSession,
} from '../types.js';
import {
  anthropicBlocks,
  dirExists,
  editorGlobalStorageDirs,
  fileExists,
  firstNonEmpty,
  firstDirectory,
  isRecord,
  makeTitle,
  str,
  toMs,
  wrapParsedMessages,
} from './common.js';

export interface ClineLocator {
  historyFile: string;
}

interface ClineVariant {
  id: Extract<ImportSourceId, 'cline' | 'roocode' | 'kilocode'>;
  label: string;
  extensionIds: readonly string[];
  extraTaskRoots?: (homeDir: string) => string[];
}

const EDITOR_PRODUCTS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium'] as const;

interface HistoryMeta {
  title: string;
  cwd: string | null;
  ts: number;
}

async function readTaskHistoryIndex(extDir: string): Promise<Map<string, HistoryMeta>> {
  const out = new Map<string, HistoryMeta>();
  const raw = await fsp.readFile(path.join(extDir, 'state', 'taskHistory.json'), 'utf8').catch(() => '');
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return out;
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const id = str(item.id).trim();
      if (!id) continue;
      out.set(id, {
        title: firstNonEmpty(item.task, item.title),
        cwd: firstDirectory(item.cwdOnTaskInitialization, item.workspace, item.cwd) || null,
        ts: toMs(item.ts ?? item.updatedAt),
      });
    }
  } catch {
    // Ignore malformed taskHistory.json
  }
  return out;
}

async function readTaskMetadata(taskDir: string): Promise<{ cwd: string | null; title: string }> {
  const raw = await fsp.readFile(path.join(taskDir, 'task_metadata.json'), 'utf8').catch(() => '');
  if (!raw) return { cwd: null, title: '' };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return { cwd: null, title: '' };
    const title = firstNonEmpty(parsed.task, parsed.title);
    const direct = firstDirectory(parsed.cwd, parsed.workspace, parsed.workspacePath);
    if (direct) return { cwd: direct, title };
    const files = Array.isArray(parsed.files_in_context) ? parsed.files_in_context : [];
    for (const f of files) {
      if (isRecord(f) && typeof f.path === 'string' && path.isAbsolute(f.path)) {
        return { cwd: path.dirname(f.path), title };
      }
    }
    return { cwd: null, title };
  } catch {
    return { cwd: null, title: '' };
  }
}

function unwrapTaskTag(text: string): string {
  const m = text.match(/<task>\s*([\s\S]*?)\s*<\/task>/i);
  return m?.[1]?.trim() || text;
}

function isSyntheticNudge(text: string): boolean {
  return text.trimStart().startsWith('[ERROR] You did not provide a tool');
}

export function makeClineAdapter(variant: ClineVariant): SourceAdapter {
  async function scan(ctx: ScanContext): Promise<SourceListResult> {
    const sessions: SourceSession[] = [];
    const seen = new Set<string>();
    let unreadableCount = 0;

    const extRoots: Array<{ tasksDir: string; stateRoot: string }> = [];
    for (const gs of editorGlobalStorageDirs(ctx.homeDir, EDITOR_PRODUCTS, ctx.env, ctx.platform)) {
      for (const extId of variant.extensionIds) {
        const extDir = path.join(gs, extId);
        extRoots.push({ tasksDir: path.join(extDir, 'tasks'), stateRoot: extDir });
      }
    }
    for (const tasksDir of variant.extraTaskRoots?.(ctx.homeDir) ?? []) {
      extRoots.push({ tasksDir, stateRoot: path.dirname(tasksDir) });
    }

    for (const { tasksDir, stateRoot } of extRoots) {
      if (!(await dirExists(tasksDir))) continue;
      const historyIndex = await readTaskHistoryIndex(stateRoot);
      const entries = await fsp.readdir(tasksDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const taskId = entry.name;
        if (seen.has(taskId)) continue;
        const taskDir = path.join(tasksDir, taskId);
        const historyFile = path.join(taskDir, 'api_conversation_history.json');
        const stat = await fsp.stat(historyFile).catch(() => null);
        if (!stat?.isFile() || stat.size === 0 || stat.size > 64 * 1024 * 1024) continue;
        try {
          const raw = await fsp.readFile(historyFile, 'utf8');
          const arr = JSON.parse(raw) as unknown;
          if (!Array.isArray(arr) || arr.length === 0) continue;
          const idxMeta = historyIndex.get(taskId);
          const taskMeta = await readTaskMetadata(taskDir);
          let title = makeTitle(unwrapTaskTag(firstNonEmpty(idxMeta?.title, taskMeta.title)), '');
          if (!title) {
            for (const msg of arr) {
              if (!isRecord(msg) || msg.role !== 'user') continue;
              const normalized = anthropicBlocks('user', msg.content, 'h', 0);
              const first = normalized.find(
                (m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim() && !isSyntheticNudge(m.content),
              );
              if (first) {
                title = makeTitle(unwrapTaskTag(first.content as string), '');
                if (title) break;
              }
            }
          }
          if (!title) continue;
          const cwd = idxMeta?.cwd || taskMeta.cwd;
          const createdAt = toMs(taskId) || idxMeta?.ts || Math.floor(stat.mtimeMs);
          seen.add(taskId);
          sessions.push({
            source: variant.id,
            sourceSessionId: taskId,
            title,
            cwd,
            createdAt: Math.min(createdAt, Math.floor(stat.mtimeMs)),
            updatedAt: Math.max(idxMeta?.ts ?? 0, Math.floor(stat.mtimeMs)),
            archived: false,
            sizeBytes: stat.size,
            estimatedMessages: arr.length,
            locator: JSON.stringify({ historyFile } satisfies ClineLocator),
            dialogue: !cwd,
          });
        } catch {
          unreadableCount += 1;
        }
      }
    }
    return { sessions, internalCount: 0, unreadableCount };
  }

  async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
    const { historyFile } = JSON.parse(session.locator) as ClineLocator;
    if (!(await fileExists(historyFile))) return;
    const stat = await fsp.stat(historyFile);
    if (stat.size > 64 * 1024 * 1024) return;
    const raw = await fsp.readFile(historyFile, 'utf8');
    ctx?.onBytes?.(Buffer.byteLength(raw));
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return;
    let clock = session.createdAt;
    for (let i = 0; i < arr.length; i++) {
      if (ctx?.signal?.aborted) return;
      const msg = arr[i];
      if (!isRecord(msg)) continue;
      const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const ts = toMs(msg.ts ?? msg.timestamp) || clock;
      clock = Math.max(clock, ts);
      for (const normalized of anthropicBlocks(role, msg.content, String(i), clock)) {
        if (normalized.role === 'user' && typeof normalized.content === 'string') {
          if (isSyntheticNudge(normalized.content)) continue;
          const text = unwrapTaskTag(normalized.content);
          if (!text.trim() && !normalized.images?.length) continue;
          yield { ...normalized, content: text };
        } else {
          yield normalized;
        }
      }
    }
  }

  return {
    id: variant.id,
    label: variant.label,
    scan,
    parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
  };
}

export const clineAdapter: SourceAdapter = makeClineAdapter({
  id: 'cline',
  label: 'Cline',
  extensionIds: ['saoudrizwan.claude-dev'],
  extraTaskRoots: (homeDir) => [path.join(homeDir, '.cline', 'data', 'tasks')],
});

export const roocodeAdapter: SourceAdapter = makeClineAdapter({
  id: 'roocode',
  label: 'Roo Code',
  extensionIds: ['rooveterinaryinc.roo-cline'],
});

export const kilocodeAdapter: SourceAdapter = makeClineAdapter({
  id: 'kilocode',
  label: 'Kilo Code',
  extensionIds: ['kilocode.kilo-code'],
});
