import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type {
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
  envDir,
  fileExists,
  fileUriToPath,
  firstNonEmpty,
  firstDirectory,
  isRecord,
  makeTitle,
  toMs,
  walkFiles,
  wrapParsedMessages,
} from './common.js';

export interface AmpLocator {
  file: string;
}

const EDITOR_PRODUCTS = ['Code', 'Code - Insiders', 'Cursor', 'VSCodium'] as const;

function ampThreadDirs(ctx: ScanContext): string[] {
  const dirs = new Set<string>();
  const env = envDir('AMP_DATA_DIR', ctx.homeDir, ctx.env);
  if (env) dirs.add(path.join(env, 'threads'));
  const xdg = envDir('XDG_DATA_HOME', ctx.homeDir, ctx.env) ?? path.join(ctx.homeDir, '.local', 'share');
  dirs.add(path.join(xdg, 'amp', 'threads'));
  for (const gs of editorGlobalStorageDirs(ctx.homeDir, EDITOR_PRODUCTS, ctx.env, ctx.platform)) {
    dirs.add(path.join(gs, 'sourcegraph.amp', 'threads3'));
    dirs.add(path.join(gs, 'sourcegraph.amp', 'threads'));
  }
  return [...dirs];
}

function ampCwdOf(doc: Record<string, unknown>): string | null {
  const direct = firstDirectory(doc.cwd, doc.workingDirectory, doc.workspacePath);
  if (direct) return fileUriToPath(direct) ?? direct;
  const envObj = isRecord(doc.env) ? doc.env : {};
  const initial = isRecord(envObj.initial) ? envObj.initial : envObj;
  const trees = Array.isArray(initial.trees) ? initial.trees : [];
  for (const tree of trees) {
    if (!isRecord(tree)) continue;
    const uri = firstDirectory(tree.uri, tree.path);
    const resolved = uri ? fileUriToPath(uri) : null;
    if (resolved) return resolved;
  }
  return null;
}

async function scan(ctx: ScanContext): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  let unreadableCount = 0;

  for (const dir of ampThreadDirs(ctx)) {
    if (!(await dirExists(dir))) continue;
    const files = await walkFiles(dir, (name) => name.endsWith('.json') && name !== 'secrets.json', { maxDepth: 2 });
    for (const f of files) {
      if (f.size === 0 || f.size > 32 * 1024 * 1024) continue;
      try {
        const raw = await fsp.readFile(f.file, 'utf8');
        const doc = JSON.parse(raw) as unknown;
        if (!isRecord(doc)) continue;
        const messages = Array.isArray(doc.messages) ? doc.messages : [];
        if (messages.length === 0) continue;
        const id = firstNonEmpty(doc.id, path.basename(f.file, '.json')).replace(/\s+/g, '_');
        if (!id) continue;
        let title = makeTitle(firstNonEmpty(doc.title, doc.name), '');
        if (!title) {
          for (const msg of messages) {
            if (!isRecord(msg) || msg.role !== 'user') continue;
            const norm = anthropicBlocks('user', msg.content, 'h', 0);
            const first = norm.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
            if (first) {
              title = makeTitle(first.content as string, '');
              if (title) break;
            }
          }
        }
        if (!title) continue;
        const cwd = ampCwdOf(doc);
        const createdAt = toMs(doc.created ?? doc.createdAt) || Math.floor(f.mtimeMs);
        const updatedAt = Math.max(toMs(doc.updatedAt ?? doc.updated), Math.floor(f.mtimeMs));
        const prev = byId.get(id);
        if (prev && prev.updatedAt >= updatedAt) continue;
        byId.set(id, {
          source: 'amp',
          sourceSessionId: id,
          title,
          cwd,
          createdAt: Math.min(createdAt, updatedAt),
          updatedAt,
          archived: doc.archived === true,
          sizeBytes: f.size,
          estimatedMessages: messages.length,
          locator: JSON.stringify({ file: f.file } satisfies AmpLocator),
          dialogue: !cwd,
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }
  return { sessions: [...byId.values()], internalCount: 0, unreadableCount };
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as AmpLocator;
  if (!(await fileExists(file))) return;
  const stat = await fsp.stat(file);
  if (stat.size > 32 * 1024 * 1024) return;
  const raw = await fsp.readFile(file, 'utf8');
  ctx?.onBytes?.(Buffer.byteLength(raw));
  const doc = JSON.parse(raw) as unknown;
  if (!isRecord(doc) || !Array.isArray(doc.messages)) return;
  let clock = session.createdAt;
  for (let i = 0; i < doc.messages.length; i++) {
    if (ctx?.signal?.aborted) return;
    const msg = doc.messages[i];
    if (!isRecord(msg)) continue;
    const role = msg.role === 'user' ? 'user' : msg.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    const ts = toMs(msg.timestamp ?? msg.createdAt ?? msg.created) || clock;
    clock = Math.max(clock, ts);
    for (const m of anthropicBlocks(role, msg.content, String(i), clock)) yield m;
  }
}

export const ampAdapter: SourceAdapter = {
  id: 'amp',
  label: 'Amp',
  scan,
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
