import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type {
  NormalizedMessage,
  ParseContext,
  ScanContext,
  SourceAdapter,
  SourceListResult,
  SourceSession,
} from '../types.js';
import {
  dirExists,
  envDir,
  fileExists,
  genaiParts,
  hasJokoInjection,
  isJokoToolName,
  isRecord,
  makeTitle,
  str,
  stringifyOutput,
  toMs,
  walkFiles,
  wrapParsedMessages,
} from './common.js';

export interface GeminiLocator {
  file: string;
}

export type GeminiMessage = Record<string, unknown> & { id: string };

interface Folded {
  header: Record<string, unknown> | null;
  meta: Record<string, unknown>;
  messages: GeminiMessage[];
}

async function resolveGeminiRoot(ctx: ScanContext): Promise<string> {
  const configured = envDir('GEMINI_CLI_HOME', ctx.homeDir, ctx.env);
  if (configured) {
    if (
      path.basename(configured) === '.gemini'
      || (await dirExists(path.join(configured, 'tmp')))
      || (await fileExists(path.join(configured, 'projects.json')))
    ) {
      return configured;
    }
    return path.join(configured, '.gemini');
  }
  return path.join(ctx.homeDir, '.gemini');
}

async function projectRoots(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(root, 'projects.json'), 'utf8')) as unknown;
    const projects = isRecord(raw) && isRecord(raw.projects) ? raw.projects : {};
    for (const [projectPath, slug] of Object.entries(projects)) {
      if (typeof slug === 'string') out.set(slug, projectPath);
      out.set(createHash('sha256').update(projectPath).digest('hex'), projectPath);
    }
  } catch {
    // Optional projects.json
  }
  return out;
}

async function cwdOf(slugDir: string, roots: Map<string, string>): Promise<string | null> {
  const slug = path.basename(slugDir);
  if (roots.has(slug)) return roots.get(slug)!;
  try {
    const recorded = (await fsp.readFile(path.join(slugDir, '.project_root'), 'utf8')).replace(/\r?\n$/, '');
    return recorded.trim() ? recorded : null;
  } catch {
    return null;
  }
}

function applyPatch(state: Folded, patch: Record<string, unknown>): void {
  const byId = new Map(state.messages.map((m) => [m.id, m]));
  const patchOne = (p: Record<string, unknown>) => {
    const target = byId.get(str(p.id));
    if (!target) return;
    if ('content' in p) target.content = p.content;
    if ('thoughts' in p) target.thoughts = p.thoughts;
    if (Array.isArray(p.toolCalls)) {
      if (Array.isArray(target.toolCalls)) {
        for (const call of p.toolCalls) {
          if (!isRecord(call)) continue;
          const hit = (target.toolCalls as unknown[]).find((c) => isRecord(c) && c.id === call.id);
          if (isRecord(hit)) Object.assign(hit, call);
          else (target.toolCalls as unknown[]).push(call);
        }
      } else {
        target.toolCalls = p.toolCalls;
      }
    }
  };
  if (str(patch.id)) patchOne(patch);
  if (Array.isArray(patch.updates)) {
    for (const u of patch.updates) {
      if (isRecord(u)) patchOne(u);
    }
  }
  if (Array.isArray(patch.removeIds)) {
    const remove = new Set(patch.removeIds.map(String));
    state.messages = state.messages.filter((m) => !remove.has(m.id));
  }
  if (Array.isArray(patch.orderIds)) {
    const order = patch.orderIds.map(String);
    const listed = new Set(order);
    const ids = new Map(state.messages.map((m) => [m.id, m]));
    state.messages = [
      ...state.messages.filter((m) => !listed.has(m.id)),
      ...order.map((id) => ids.get(id)).filter((m): m is GeminiMessage => !!m),
    ];
  }
}

async function fold(
  file: string,
  opts: { maxBytes?: number; signal?: AbortSignal; onBytes?: (n: number) => void } = {},
): Promise<Folded> {
  const state: Folded = { header: null, meta: {}, messages: [] };
  if (file.endsWith('.json')) {
    const stat = await fsp.stat(file);
    if (stat.size > 64 * 1024 * 1024) throw new Error('Gemini session JSON exceeds 64 MiB cap');
    const raw = JSON.parse(await fsp.readFile(file, 'utf8')) as unknown;
    opts.onBytes?.(stat.size);
    if (!isRecord(raw)) return state;
    state.header = raw;
    state.meta = { summary: raw.summary, lastUpdated: raw.lastUpdated };
    state.messages = (Array.isArray(raw.messages) ? raw.messages : [])
      .filter((m): m is GeminiMessage => isRecord(m) && typeof m.id === 'string');
    return state;
  }
  const index = new Map<string, number>();
  for await (const line of readLines(file, opts)) {
    const obj = parseJsonLine(line);
    if (!obj) continue;
    if (!state.header && typeof obj.sessionId === 'string' && !('type' in obj)) {
      state.header = obj;
      continue;
    }
    if (isRecord(obj.$set)) {
      Object.assign(state.meta, obj.$set);
      if (Array.isArray(obj.$set.messages)) {
        state.messages = obj.$set.messages.filter((m): m is GeminiMessage => isRecord(m) && typeof m.id === 'string');
        index.clear();
        state.messages.forEach((m, i) => index.set(m.id, i));
      }
      continue;
    }
    if (isRecord(obj.$patch)) {
      applyPatch(state, obj.$patch);
      index.clear();
      state.messages.forEach((m, i) => index.set(m.id, i));
      continue;
    }
    if (typeof obj.$rewindTo === 'string') {
      const at = index.get(obj.$rewindTo);
      state.messages = at === undefined ? [] : state.messages.slice(0, at);
      index.clear();
      state.messages.forEach((m, i) => index.set(m.id, i));
      continue;
    }
    if (typeof obj.id !== 'string') continue;
    const at = index.get(obj.id);
    if (at === undefined) {
      index.set(obj.id, state.messages.length);
      state.messages.push(obj as GeminiMessage);
    } else {
      state.messages[at] = obj as GeminiMessage;
    }
  }
  return state;
}

function userText(content: unknown): string {
  if (typeof content === 'string') return content;
  const list = Array.isArray(content) ? content : [content];
  return list
    .map((p) => (isRecord(p) && typeof p.text === 'string' && p.thought !== true ? p.text : typeof p === 'string' ? p : ''))
    .join('');
}

async function scan(ctx: ScanContext): Promise<SourceListResult> {
  const root = await resolveGeminiRoot(ctx);
  const roots = await projectRoots(root);
  const files = await walkFiles(
    path.join(root, 'tmp'),
    (name, full) => /^session-.*\.jsonl?$/.test(name) || (full.includes(`${path.sep}chats${path.sep}`) && name.endsWith('.jsonl')),
    { maxDepth: 4 },
  );
  const jsonl = new Set(files.filter((f) => f.file.endsWith('.jsonl')).map((f) => f.file.slice(0, -1)));
  const sessions: SourceSession[] = [];
  let internalCount = 0;
  let unreadableCount = 0;
  const cwdCache = new Map<string, string | null>();
  for (const f of files) {
    if (f.file.endsWith('.json') && jsonl.has(f.file)) continue;
    const chatsAt = f.file.lastIndexOf(`${path.sep}chats${path.sep}`);
    if (chatsAt < 0) continue;
    const chatsDir = f.file.slice(0, chatsAt + 1 + 'chats'.length);
    if (path.dirname(f.file) !== chatsDir) {
      internalCount += 1;
      continue;
    }
    try {
      const state = await fold(f.file, { maxBytes: 512 * 1024 });
      const header = state.header ?? {};
      if (str(header.kind) === 'subagent') {
        internalCount += 1;
        continue;
      }
      const sessionId = str(header.sessionId) || path.basename(f.file).replace(/\.jsonl?$/, '');
      let title = makeTitle(str(state.meta.summary), '');
      let ranByJoko = false;
      for (const m of state.messages) {
        if (m.type === 'user') {
          const raw = userText(m.content);
          if (!ranByJoko && hasJokoInjection(raw)) ranByJoko = true;
          if (!title) title = makeTitle(raw, '');
        } else if (m.type === 'gemini' && !ranByJoko && Array.isArray(m.toolCalls)) {
          if (m.toolCalls.some((c) => isRecord(c) && isJokoToolName(str(c.name)))) ranByJoko = true;
        }
      }
      if (!title && state.messages.length === 0) continue;
      const slugDir = path.dirname(chatsDir);
      if (!cwdCache.has(slugDir)) cwdCache.set(slugDir, await cwdOf(slugDir, roots));
      sessions.push({
        source: 'gemini',
        sourceSessionId: sessionId,
        title: title || 'Gemini CLI',
        cwd: cwdCache.get(slugDir) ?? null,
        createdAt: toMs(header.startTime) || Math.floor(f.mtimeMs),
        updatedAt: toMs(state.meta.lastUpdated) || toMs(header.lastUpdated) || Math.floor(f.mtimeMs),
        archived: false,
        sizeBytes: f.size,
        estimatedMessages: Math.max(1, state.messages.length),
        locator: JSON.stringify({ file: f.file } satisfies GeminiLocator),
        ...(ranByJoko ? { ranByJoko: true } : {}),
      });
    } catch {
      unreadableCount += 1;
    }
  }
  return { sessions, internalCount, unreadableCount };
}

export function parseGeminiMessage(m: GeminiMessage): NormalizedMessage[] {
  const createdAt = toMs(m.timestamp);
  const key = m.id;
  const type = str(m.type);
  if (type === 'user') return genaiParts('user', m.content, key, createdAt);
  if (type !== 'gemini') return [];
  const out: NormalizedMessage[] = [];
  const thoughts = Array.isArray(m.thoughts) ? m.thoughts : [];
  thoughts.forEach((th, i) => {
    if (!isRecord(th)) return;
    const text = [str(th.subject), str(th.description)].filter(Boolean).join('\n\n');
    if (text) {
      out.push({
        key: `${key}-th${i}`,
        role: 'thinking',
        content: { text, durationMs: 0, isRedacted: false },
        createdAt: toMs(th.timestamp) || createdAt,
      });
    }
  });
  out.push(...genaiParts('assistant', m.content, key, createdAt));
  const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
  calls.forEach((call, i) => {
    if (!isRecord(call)) return;
    const toolUseId = str(call.id) || `${key}-call${i}`;
    const at = toMs(call.timestamp) || createdAt;
    out.push({
      key: `${key}-call${i}`,
      role: 'tool_use',
      content: { toolUseId, toolName: str(call.name) || str(call.displayName) || 'tool', input: call.args ?? null },
      toolUseId,
      createdAt: at,
    });
    let text = '';
    if (Array.isArray(call.result)) {
      text = call.result
        .map((p) =>
          isRecord(p) && isRecord(p.functionResponse)
            ? stringifyOutput(
              isRecord(p.functionResponse.response)
                ? p.functionResponse.response.output ?? p.functionResponse.response
                : p.functionResponse.response,
            )
            : '',
        )
        .filter(Boolean)
        .join('\n');
    }
    if (!text && call.resultDisplay != null) text = stringifyOutput(call.resultDisplay);
    if (text || call.result != null) {
      out.push({ key: `${key}-res${i}`, role: 'tool_result', content: text, toolUseId, createdAt: at });
    }
  });
  return out;
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as GeminiLocator;
  const state = await fold(file, { signal: ctx?.signal, onBytes: ctx?.onBytes });
  for (const m of state.messages) {
    if (ctx?.signal?.aborted) return;
    yield* parseGeminiMessage(m);
  }
}

export const geminiAdapter: SourceAdapter = {
  id: 'gemini',
  label: 'Gemini CLI',
  scan,
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
