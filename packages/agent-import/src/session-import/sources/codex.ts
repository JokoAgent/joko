import fs from 'node:fs';
import path from 'node:path';

import { isZstdPath, parseJsonLine, readFirstLine, readLines } from '../lineReader.js';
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
  envDir,
  firstNonEmpty,
  firstDirectory,
  hasJokoInjection,
  imageFromUrlOrPath,
  isInjectedContextText,
  isJokoManagedRoot,
  isJokoToolName,
  isRecord,
  makeTitle,
  num,
  parseMaybeJson,
  str,
  stringifyOutput,
  stripCompleteIdeOpenedFileBlocks,
  stripJokoInjection,
  stripSystemReminders,
  toMs,
  walkFiles,
  withSqliteSnapshot,
  wrapParsedMessages,
} from './common.js';

const INTERNAL_THREAD_SOURCES = new Set(['guardian_review', 'subagent', 'agent_created_thread', 'exec', 'codex_exec']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROLLOUT_NAME = new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_(${UUID}))?\\.jsonl(?:\\.zst)?$`, 'i');
const MAX_CODEX_TITLE_CHARS = 512;

export interface CodexLocator {
  home: string;
  dbPath: string | null;
  file: string;
  threadId: string;
  model: string;
  tokensUsed: number;
}

interface CodexSessionIndexEntry {
  title: string;
  customTitle: string | null;
  updatedAt: number | null;
}

interface NormalizedCodexThread {
  threadId: string;
  sourceHome: string;
  sourceDbPath: string | null;
  rolloutPath: string;
  title: string;
  cwd: string;
  workspaceKind: 'project' | 'dialogue';
  model: string;
  tokensUsed: number;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
}

function capCodexTitle(title: string): string {
  const cleaned = title.replace(/\s+/g, ' ').trim();
  return (cleaned || 'Codex Session').slice(0, MAX_CODEX_TITLE_CHARS);
}

function finalizeCodexCitationText(raw: string): string {
  return raw.replace(/\ue200[\s\S]*?\ue201/g, '');
}

export function isInternalCodexThread(row: Record<string, unknown>): boolean {
  const threadSource = str(row.thread_source).trim().toLowerCase();
  if (INTERNAL_THREAD_SOURCES.has(threadSource)) return true;
  if (threadSource && threadSource !== 'user') return true;
  const checkValue = (val: unknown): boolean => {
    if (val == null) return false;
    if (typeof val === 'string') {
      const t = val.trim();
      if (!t) return false;
      const low = t.toLowerCase();
      if (INTERNAL_THREAD_SOURCES.has(low)) return true;
      if (low.startsWith('{') || low.startsWith('[')) {
        try {
          return checkValue(JSON.parse(t));
        } catch {
          return /"?(subagent|guardian|codex_exec|agent_created_thread)"?/.test(low) || /(^|[\s"])exec("|\s|$)/.test(low);
        }
      }
      return /"?(subagent|guardian|codex_exec|agent_created_thread)"?/.test(low) || /(^|[\s"])exec("|\s|$)/.test(low);
    }
    if (Array.isArray(val)) return val.some(checkValue);
    if (isRecord(val)) {
      return Object.entries(val).some(([k, v]) => INTERNAL_THREAD_SOURCES.has(k.toLowerCase()) || checkValue(v));
    }
    return false;
  };
  return checkValue(row.source) || checkValue(row.originator);
}

export function codexRolloutIdentity(file: string): { threadId: string; rolloutId: string } | null {
  const m = path.basename(file).match(ROLLOUT_NAME);
  return m ? { threadId: m[1]!.toLowerCase(), rolloutId: (m[2] ?? m[1])!.toLowerCase() } : null;
}

export function discoverExternalCodexHomes(ctx: ScanContext): string[] {
  const env = ctx.env ?? process.env;
  const platform = ctx.platform ?? process.platform;
  const candidates = new Set<string>();
  const add = (p: string | null | undefined) => {
    if (p && p.trim()) candidates.add(path.resolve(p));
  };
  add(envDir('CODEX_HOME', ctx.homeDir, env));
  add(path.join(ctx.homeDir, '.codex'));
  if (platform === 'darwin') {
    const appSupport = path.join(ctx.homeDir, 'Library', 'Application Support', 'Codex');
    add(path.join(appSupport, 'codex-home'));
    add(appSupport);
  } else if (platform === 'win32') {
    const appData = envDir('APPDATA', ctx.homeDir, env) ?? path.join(ctx.homeDir, 'AppData', 'Roaming');
    add(path.join(appData, 'Codex', 'codex-home'));
    add(path.join(appData, 'Codex'));
  } else {
    const cfg = envDir('XDG_CONFIG_HOME', ctx.homeDir, env) ?? path.join(ctx.homeDir, '.config');
    add(path.join(cfg, 'codex'));
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    if (isJokoManagedRoot(candidate, ctx)) continue;
    let real: string;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (isJokoManagedRoot(real, ctx)) continue;
    const key = platform === 'win32' || platform === 'darwin' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    if (!hasCodexArtifacts(real)) continue;
    seen.add(key);
    out.push(real);
  }
  return out;
}

function findLatestStateDb(home: string): string | null {
  try {
    const entries = fs.readdirSync(home, { withFileTypes: true });
    const matches = entries
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const m = entry.name.match(/^state_(\d+)\.sqlite$/i);
        return m ? { n: Number(m[1]), file: path.join(home, entry.name) } : null;
      })
      .filter((x): x is { n: number; file: string } => !!x)
      .sort((a, b) => b.n - a.n);
    return matches[0]?.file ?? null;
  } catch {
    return null;
  }
}

function hasCodexArtifacts(home: string): boolean {
  if (findLatestStateDb(home)) return true;
  if (fs.existsSync(path.join(home, 'session_index.jsonl'))) return true;
  if (fs.existsSync(path.join(home, 'sessions'))) return true;
  if (fs.existsSync(path.join(home, 'archived_sessions'))) return true;
  return false;
}

function readProjectlessThreadIds(home: string): Set<string> {
  const statePath = path.join(home, '.codex-global-state.json');
  try {
    if (!fs.existsSync(statePath)) return new Set();
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as unknown;
    if (!isRecord(raw)) return new Set();
    const ids = raw['projectless-thread-ids'];
    if (!Array.isArray(ids)) return new Set();
    return new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.toLowerCase()));
  } catch {
    return new Set();
  }
}

function readSessionIndex(home: string): Map<string, CodexSessionIndexEntry> {
  const indexPath = path.join(home, 'session_index.jsonl');
  const out = new Map<string, CodexSessionIndexEntry>();
  try {
    const lines = fs.readFileSync(indexPath, 'utf-8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(obj)) continue;
      const id = str(obj.id).trim().toLowerCase();
      if (!id) continue;
      const customTitle = firstNonEmpty(obj.thread_name, obj.title);
      out.set(id, {
        title: customTitle || 'Codex Session',
        customTitle: customTitle || null,
        updatedAt: toMs(obj.updated_at) || null,
      });
    }
  } catch {
    // Missing or unreadable index is optional.
  }
  return out;
}

function normalizeThreadRow(
  home: string,
  dbPath: string | null,
  row: Record<string, unknown>,
  projectlessIds: ReadonlySet<string>,
  index: ReadonlyMap<string, CodexSessionIndexEntry>,
): NormalizedCodexThread | null {
  const threadId = str(row.id).trim();
  if (!threadId) return null;
  const lowerId = threadId.toLowerCase();
  const indexEntry = index.get(lowerId);
  const archived = num(row.archived) === 1 || row.archived === true;
  const baseUpdated = toMs(row.updated_at_ms) || toMs(row.updated_at) || Date.now();
  const archivedAt = toMs(row.archived_at);
  const rowUpdated = archived && archivedAt ? Math.max(baseUpdated, archivedAt) : baseUpdated;
  const updatedAt = indexEntry?.updatedAt ? Math.max(rowUpdated, indexEntry.updatedAt) : rowUpdated;
  const createdAt = toMs(row.created_at_ms) || toMs(row.created_at) || updatedAt;
  const cwd = firstDirectory(row.cwd);
  const rolloutPath = str(row.rollout_path).trim();
  const firstLine = str(row.first_user_message).split(/\r?\n/)[0] ?? '';
  const title = firstNonEmpty(
    indexEntry?.customTitle ?? '',
    row.title,
    row.preview,
    firstLine,
    'Codex Session',
  );
  return {
    threadId,
    sourceHome: home,
    sourceDbPath: dbPath,
    rolloutPath,
    title,
    cwd,
    workspaceKind: projectlessIds.has(lowerId) ? 'dialogue' : 'project',
    model: str(row.model),
    tokensUsed: num(row.tokens_used),
    createdAt: Math.min(createdAt, updatedAt),
    updatedAt,
    archived,
  };
}

async function collectRollouts(home: string): Promise<Array<{ file: string; mtimeMs: number; size: number }>> {
  const match = (name: string) => ROLLOUT_NAME.test(name);
  const [live, archived] = await Promise.all([
    walkFiles(path.join(home, 'sessions'), match),
    walkFiles(path.join(home, 'archived_sessions'), match),
  ]);
  return [...live, ...archived];
}

function resolveRolloutFile(
  recorded: string,
  threadId: string,
  byThread: Map<string, Array<{ file: string; mtimeMs: number; size: number }>>,
): { file: string; size: number; mtimeMs: number } | null {
  const candidates = byThread.get(threadId.toLowerCase()) ?? [];
  for (const p of [recorded, recorded ? `${recorded}.zst` : '']) {
    if (!p) continue;
    const hit = candidates.find((c) => path.resolve(c.file) === path.resolve(p));
    if (hit && hit.size > 0) return hit;
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.size > 0) return { file: p, size: st.size, mtimeMs: st.mtimeMs };
    } catch {
      // Fall back to discovered rollouts.
    }
  }
  const best = candidates.filter((c) => c.size > 0).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  return best ?? null;
}

async function readThreadRows(dbPath: string): Promise<Array<Record<string, unknown>>> {
  const rows = await withSqliteSnapshot(dbPath, (db) => {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='threads'").get();
    if (!exists) return [] as Array<Record<string, unknown>>;
    return db.prepare('SELECT * FROM threads').all() as Array<Record<string, unknown>>;
  }).catch(() => null);
  return rows ?? [];
}

export function parseCodexRolloutLine(obj: Record<string, unknown>, key: string, threadId: string): NormalizedMessage[] {
  if (obj.type !== 'response_item' || !isRecord(obj.payload)) return [];
  const p = obj.payload;
  const createdAt = toMs(obj.timestamp) || Date.now();
  const agentMeta = { sdkSessionId: threadId };
  const type = str(p.type);
  if (type === 'message') {
    const role = p.role === 'user' ? 'user' : p.role === 'assistant' ? 'assistant' : null;
    if (!role) return [];
    const raw = blocksText(p.content);
    const text = (role === 'user'
      ? stripSystemReminders(stripJokoInjection(stripCompleteIdeOpenedFileBlocks(raw)))
      : finalizeCodexCitationText(raw)).trim();
    if (role === 'user' && isInjectedContextText(text)) return [];
    const images: NormalizedImage[] = role === 'user' && Array.isArray(p.content)
      ? p.content.flatMap((b) => {
        if (!isRecord(b) || (b.type !== 'input_image' && b.type !== 'image' && b.type !== 'local_image')) return [];
        const rawUrl = firstNonEmpty(b.image_url, b.url, b.path, b.file_path);
        const img = rawUrl ? imageFromUrlOrPath(rawUrl, str(b.mime_type || b.mimeType)) : null;
        return img ? [img] : [];
      })
      : [];
    if (!text && images.length === 0) return [];
    return [{ key, role, content: text, ...(images.length ? { images } : {}), agentMeta, createdAt }];
  }
  if (type === 'function_call' || type === 'custom_tool_call' || type === 'local_shell_call' || type === 'web_search_call') {
    const toolUseId = firstNonEmpty(p.call_id, p.id) || `${key}-call`;
    const toolName = type === 'local_shell_call' ? 'shell' : type === 'web_search_call' ? 'web_search' : str(p.name) || 'tool';
    const input = type === 'function_call'
      ? parseMaybeJson(p.arguments)
      : type === 'custom_tool_call'
        ? parseMaybeJson(p.input)
        : (p.action ?? null);
    return [{ key: `${key}-t`, role: 'tool_use', content: { toolUseId, toolName, input }, toolUseId, agentMeta, createdAt }];
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    const toolUseId = str(p.call_id);
    if (!toolUseId) return [];
    return [{ key: `${key}-r`, role: 'tool_result', content: stringifyOutput(p.output), toolUseId, agentMeta, createdAt }];
  }
  if (type === 'reasoning') {
    const summary = Array.isArray(p.summary)
      ? p.summary.map((s) => (isRecord(s) ? str(s.text) : '')).filter(Boolean).join('\n\n')
      : '';
    if (!summary.trim()) return [];
    return [{
      key: `${key}-k`,
      role: 'thinking',
      content: { text: summary, durationMs: 0, isRedacted: false },
      agentMeta,
      createdAt,
    }];
  }
  return [];
}

async function summaryFromRollout(file: string, mtimeMs: number): Promise<{
  threadId: string;
  cwd: string;
  createdAt: number;
  title: string;
  internal: boolean;
  conversation: boolean;
  joko: boolean;
} | null> {
  let threadId = '';
  let cwd = '';
  let createdAt = 0;
  let title = '';
  let internal = false;
  let conversation = false;
  let joko = false;
  let n = 0;
  for await (const line of readLines(file, { maxBytes: 512 * 1024 })) {
    n += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const payload = isRecord(obj.payload) ? obj.payload : {};
    if (obj.type === 'session_meta') {
      threadId = threadId || str(payload.id);
      cwd = cwd || str(payload.cwd);
      createdAt = createdAt || toMs(payload.timestamp) || toMs(obj.timestamp);
      if (payload.history_mode === 'paginated' && isRecord(payload.history_base)) conversation = true;
      if (isInternalCodexThread({
        thread_source: payload.thread_source,
        source: payload.source,
        originator: payload.originator,
      })) {
        internal = true;
      }
    } else if (obj.type === 'response_item') {
      if (parseCodexRolloutLine(obj, String(n), threadId).length > 0) conversation = true;
      if (payload.type === 'message' && payload.role === 'user') {
        const raw = blocksText(payload.content);
        if (hasJokoInjection(raw)) joko = true;
        const text = stripJokoInjection(raw).trim();
        if (!title && text && !isInjectedContextText(text)) title = makeTitle(text, '');
      } else if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && isJokoToolName(str(payload.name))) {
        joko = true;
      }
    }
    if ((threadId && title && conversation && (joko || n >= 40)) || n > 400) break;
  }
  if (!threadId) return null;
  return { threadId: threadId.toLowerCase(), cwd, createdAt: createdAt || mtimeMs, title, internal, conversation, joko };
}

async function scan(ctx: ScanContext): Promise<SourceListResult> {
  const sessions = new Map<string, SourceSession>();
  let internalCount = 0;
  let unreadableCount = 0;
  const internalIds = new Set<string>();

  for (const home of discoverExternalCodexHomes(ctx)) {
    const projectless = readProjectlessThreadIds(home);
    const index = readSessionIndex(home);
    const files = await collectRollouts(home);
    const byThread = new Map<string, Array<{ file: string; mtimeMs: number; size: number }>>();
    for (const f of files) {
      const id = codexRolloutIdentity(f.file)?.threadId;
      if (!id) continue;
      const list = byThread.get(id) ?? [];
      list.push(f);
      byThread.set(id, list);
    }

    const seen = new Set<string>();
    const dbPath = findLatestStateDb(home);
    const rows = dbPath ? await readThreadRows(dbPath) : [];

    const add = (thread: NormalizedCodexThread, file: { file: string; size: number; mtimeMs: number }, ranByJoko = false) => {
      const id = thread.threadId.toLowerCase();
      const existing = sessions.get(id);
      if (existing && existing.updatedAt >= thread.updatedAt) return;
      const locator: CodexLocator = {
        home,
        dbPath: thread.sourceDbPath,
        file: file.file,
        threadId: thread.threadId,
        model: thread.model,
        tokensUsed: thread.tokensUsed,
      };
      sessions.set(id, {
        source: 'codex',
        sourceSessionId: id,
        title: capCodexTitle(thread.title),
        cwd: thread.cwd || null,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        archived: thread.archived,
        sizeBytes: file.size,
        estimatedMessages: Math.max(1, Math.ceil(file.size / 2048)),
        locator: JSON.stringify(locator),
        nativeTranscript: { profileRoot: home, path: file.file, size: file.size, modifiedAt: file.mtimeMs },
        dialogue: thread.workspaceKind === 'dialogue' || !thread.cwd,
        ...(ranByJoko ? { ranByJoko: true } : {}),
      });
    };

    for (const row of rows) {
      const id = str(row.id).trim().toLowerCase();
      if (!id) continue;
      seen.add(id);
      if (isInternalCodexThread(row)) {
        if (!internalIds.has(id)) { internalIds.add(id); internalCount += 1; }
        continue;
      }
      const thread = normalizeThreadRow(home, dbPath, row, projectless, index);
      if (!thread) continue;
      const file = resolveRolloutFile(thread.rolloutPath, id, byThread);
      if (!file) {
        unreadableCount += 1;
        continue;
      }
      const rowCwd = str(row.cwd);
      const needsConversationCheck = !str(row.first_user_message).trim() && !str(row.title).trim();
      const rollout = !rowCwd.trim() || !str(row.thread_source).trim() || needsConversationCheck
        ? await summaryFromRollout(file.file, Date.now()).catch(() => null)
        : null;
      const summary = rollout?.threadId === id ? rollout : null;
      if (summary?.internal) {
        if (!internalIds.has(id)) { internalIds.add(id); internalCount += 1; }
        continue;
      }
      if (needsConversationCheck && summary && !summary.conversation) continue;
      const cwd = firstDirectory(rowCwd, summary?.cwd);
      const firstMessage = str(row.first_user_message);
      const ranByJoko = Boolean(summary?.joko) || hasJokoInjection(firstMessage) || hasJokoInjection(str(row.title));
      const baseTitle = ranByJoko
        ? makeTitle(
          firstNonEmpty(
            thread.title.startsWith('[UI language]') ? '' : stripJokoInjection(thread.title),
            stripJokoInjection(firstMessage),
          ),
          'Codex Session',
        )
        : (thread.title === 'Codex Session' && summary?.title ? summary.title : thread.title);
      add({ ...thread, cwd, title: baseTitle }, file, ranByJoko);
    }

    for (const [id, list] of byThread) {
      if (seen.has(id)) continue;
      const newest = [...list].filter((f) => f.size > 0).sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
      if (!newest) continue;
      const summary = await summaryFromRollout(newest.file, newest.mtimeMs).catch(() => null);
      if (!summary) { unreadableCount += 1; continue; }
      if (summary.internal) {
        if (!internalIds.has(id)) { internalIds.add(id); internalCount += 1; }
        continue;
      }
      if (!summary.conversation) continue;
      const indexEntry = index.get(id);
      add(
        {
          threadId: summary.threadId,
          sourceHome: home,
          sourceDbPath: null,
          rolloutPath: newest.file,
          title: firstNonEmpty(indexEntry?.customTitle, summary.title, 'Codex Session'),
          cwd: summary.cwd,
          workspaceKind: projectless.has(summary.threadId) ? 'dialogue' : 'project',
          model: '',
          tokensUsed: 0,
          createdAt: Math.floor(summary.createdAt),
          updatedAt: Math.floor(Math.max(newest.mtimeMs, indexEntry?.updatedAt ?? 0)),
          archived: newest.file.includes(`${path.sep}archived_sessions${path.sep}`),
        },
        newest,
        summary.joko,
      );
    }
  }
  return { sessions: [...sessions.values()], internalCount, unreadableCount };
}

interface HistoryBase {
  rolloutId: string;
  endByteOffset: number;
}

function historyBaseOf(firstLine: string | null): HistoryBase | null {
  const obj = firstLine ? parseJsonLine(firstLine) : null;
  if (!obj || obj.type !== 'session_meta' || !isRecord(obj.payload)) return null;
  if (obj.payload.history_mode !== 'paginated' || !isRecord(obj.payload.history_base)) return null;
  const base = obj.payload.history_base;
  const id = str(base.thread_id).toLowerCase();
  const end = typeof base.end_byte_offset === 'number' ? base.end_byte_offset : 0;
  if (!new RegExp(`^${UUID}$`, 'i').test(id) || !Number.isSafeInteger(end) || end <= 0) return null;
  return { rolloutId: id, endByteOffset: end };
}

async function findAncestor(home: string, rolloutId: string): Promise<string | null> {
  const files = await collectRollouts(home);
  const hits = files.filter((f) => codexRolloutIdentity(f.file)?.rolloutId === rolloutId && f.size > 0);
  hits.sort((a, b) => Number(isZstdPath(a.file)) - Number(isZstdPath(b.file)));
  return hits[0]?.file ?? null;
}

async function ancestorChain(home: string, file: string): Promise<Array<{ file: string; maxBytes: number }>> {
  const chain: Array<{ file: string; maxBytes: number }> = [];
  const seen = new Set<string>();
  let base = historyBaseOf(await readFirstLine(file));
  while (base) {
    if (seen.has(base.rolloutId) || chain.length >= 64) throw new Error('Cyclic Codex history ancestry');
    seen.add(base.rolloutId);
    const ancestor = await findAncestor(home, base.rolloutId);
    if (!ancestor) throw new Error('Missing Codex history ancestor');
    chain.unshift({ file: ancestor, maxBytes: base.endByteOffset });
    base = historyBaseOf(await readFirstLine(ancestor));
  }
  return chain;
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as CodexLocator;
  const chain = await ancestorChain(loc.home, loc.file);
  for (const [depth, part] of chain.entries()) {
    let lineNo = 0;
    for await (const line of readLines(part.file, { maxBytes: part.maxBytes, signal: ctx?.signal, onBytes: ctx?.onBytes })) {
      lineNo += 1;
      const obj = parseJsonLine(line);
      if (obj) yield* parseCodexRolloutLine(obj, `a${depth}-${lineNo}`, loc.threadId);
    }
  }
  let lineNo = 0;
  for await (const line of readLines(loc.file, { signal: ctx?.signal, onBytes: ctx?.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (obj) yield* parseCodexRolloutLine(obj, String(lineNo), loc.threadId);
  }
}

export const codexAdapter: SourceAdapter = {
  id: 'codex',
  label: 'Codex',
  native: 'codex',
  scan,
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
