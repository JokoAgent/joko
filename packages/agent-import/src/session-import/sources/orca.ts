import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type {
  NormalizedMessage,
  ParseContext,
  ScanContext,
  SourceAdapter,
  SourceListResult,
  SourceSession,
} from '../types.js';
import {
  cleanUserText,
  dirExists,
  envDir,
  fileExists,
  firstNonEmpty,
  firstDirectory,
  hasJokoInjection,
  isJokoToolName,
  isRecord,
  makeTitle,
  parseMaybeJson,
  sqlText,
  str,
  stringifyOutput,
  toMs,
  withSqliteSnapshot,
  wrapParsedMessages,
} from './common.js';

export interface OrcaLocator {
  dbPath: string;
  sessionTable: string;
  messageTable: string;
  sessionIdCol: string;
  msgSessionFk: string;
  sessionId: string;
}

function orcaDataDirs(ctx: ScanContext): string[] {
  const dirs = new Set<string>();
  const env = envDir('ORCA_DATA_DIR', ctx.homeDir, ctx.env);
  if (env) dirs.add(env);
  const platform = ctx.platform ?? process.platform;
  if (platform === 'darwin') {
    dirs.add(path.join(ctx.homeDir, 'Library', 'Application Support', 'orca'));
    dirs.add(path.join(ctx.homeDir, 'Library', 'Application Support', 'Orca'));
  } else if (platform === 'win32') {
    const appData = envDir('APPDATA', ctx.homeDir, ctx.env) ?? path.join(ctx.homeDir, 'AppData', 'Roaming');
    dirs.add(path.join(appData, 'orca'));
    dirs.add(path.join(appData, 'Orca'));
  } else {
    const cfg = envDir('XDG_CONFIG_HOME', ctx.homeDir, ctx.env) ?? path.join(ctx.homeDir, '.config');
    dirs.add(path.join(cfg, 'orca'));
  }
  return [...dirs];
}

const DB_REL_PATHS = [
  'agent-session-journal.db',
  'agent-session-domain.db',
  path.join('ai-vault', 'session-search.sqlite'),
];

function mapUnderlyingKey(provider: string, nativeId: string): string | undefined {
  const id = nativeId.trim();
  if (!id) return undefined;
  const p = provider.trim().toLowerCase();
  if (p.includes('claude')) return `claude:${id}`;
  if (p.includes('codex')) return `codex:${id.toLowerCase()}`;
  if (p === 'pi') return `pi:${id}`;
  if (p.includes('opencode')) return `opencode:${id}`;
  return undefined;
}

interface DiscoveredTables {
  sessionTable: string;
  sessionCols: Set<string>;
  sessionIdCol: string;
  messageTable: string;
  messageCols: Set<string>;
  msgSessionFk: string;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all() as Array<{ name: string }>).map((c) => c.name));
}

function discoverOrcaSchema(db: DatabaseSync): DiscoveredTables | null {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
  const sessionCandidates = ['sessions', 'agent_sessions', 'chat_sessions', 'threads'];
  const messageCandidates = ['messages', 'session_messages', 'agent_messages', 'events', 'journal_entries', 'turn_items'];
  const sessionTable = sessionCandidates.find((t) => tables.includes(t));
  const messageTable = messageCandidates.find((t) => tables.includes(t));
  if (!sessionTable || !messageTable) return null;
  const sessionCols = tableColumns(db, sessionTable);
  const messageCols = tableColumns(db, messageTable);
  const sessionIdCol = ['id', 'session_id', 'thread_id'].find((c) => sessionCols.has(c));
  const msgSessionFk = ['session_id', 'thread_id', 'agent_session_id'].find((c) => messageCols.has(c));
  if (!sessionIdCol || !msgSessionFk) return null;
  return { sessionTable, sessionCols, sessionIdCol, messageTable, messageCols, msgSessionFk };
}

function pickCol(cols: Set<string>, names: string[]): string | null {
  return names.find((n) => cols.has(n)) ?? null;
}

function rowPayload(row: Record<string, unknown>): unknown {
  const raw = row.content ?? row.payload ?? row.payload_json ?? row.body ?? row.text;
  return raw instanceof Uint8Array ? sqlText(raw) : raw;
}

export function parseOrcaRow(row: Record<string, unknown>, seq: number): NormalizedMessage[] {
  const roleRaw = firstNonEmpty(row.role, row.sender, row.type, row.kind).toLowerCase();
  const createdAt = toMs(row.created_at ?? row.timestamp ?? row.updated_at);
  const id = firstNonEmpty(row.id, row.event_id, row.message_id) || `orca-${seq}`;
  const rawPayload = rowPayload(row);
  const parsed = parseMaybeJson(rawPayload);

  if (roleRaw === 'tool_use' || roleRaw === 'tool_call') {
    const obj = isRecord(parsed) ? parsed : {};
    const toolUseId = firstNonEmpty(obj.id, obj.toolUseId, obj.tool_call_id, row.tool_use_id) || id;
    return [{
      key: `${id}-tu`,
      role: 'tool_use',
      content: {
        toolUseId,
        toolName: firstNonEmpty(obj.name, obj.toolName, row.tool_name) || 'tool',
        input: obj.input ?? obj.arguments ?? null,
      },
      toolUseId,
      createdAt,
    }];
  }
  if (roleRaw === 'tool_result' || roleRaw === 'tool_output') {
    const obj = isRecord(parsed) ? parsed : {};
    const toolUseId = firstNonEmpty(obj.tool_use_id, obj.toolUseId, row.tool_use_id);
    const text = stringifyOutput(obj.output ?? obj.content ?? parsed);
    return toolUseId && text ? [{ key: `${id}-tr`, role: 'tool_result', content: text, toolUseId, createdAt }] : [];
  }
  if (roleRaw === 'thinking' || roleRaw === 'reasoning') {
    const text = stringifyOutput(parsed).trim();
    return text
      ? [{ key: `${id}-th`, role: 'thinking', content: { text, durationMs: 0, isRedacted: false }, createdAt }]
      : [];
  }
  const role = roleRaw.includes('user') || roleRaw === 'human'
    ? 'user'
    : roleRaw.includes('assistant') || roleRaw.includes('model') || roleRaw === 'agent'
      ? 'assistant'
      : null;
  if (!role) return [];
  const rawText = isRecord(parsed)
    ? firstNonEmpty(parsed.text, parsed.content, parsed.message) || stringifyOutput(parsed)
    : stringifyOutput(parsed);
  const text = role === 'user' ? cleanUserText(rawText).trim() : rawText.trim();
  return text ? [{ key: `${id}-${role[0]}`, role, content: text, createdAt }] : [];
}

async function scan(ctx: ScanContext): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  let unreadableCount = 0;

  for (const dir of orcaDataDirs(ctx)) {
    if (!(await dirExists(dir))) continue;
    for (const rel of DB_REL_PATHS) {
      const dbPath = path.join(dir, rel);
      if (!(await fileExists(dbPath))) continue;
      try {
        await withSqliteSnapshot(dbPath, (db) => {
          const schema = discoverOrcaSchema(db);
          if (!schema) return;
          const { sessionTable, sessionCols, sessionIdCol, messageTable, msgSessionFk } = schema;
          const rows = db.prepare(`SELECT * FROM ${quoteIdent(sessionTable)}`).all() as Array<Record<string, unknown>>;
          const msgCountStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(msgSessionFk)} = ?`);
          const firstMsgStmt = db.prepare(`SELECT * FROM ${quoteIdent(messageTable)} WHERE ${quoteIdent(msgSessionFk)} = ? ORDER BY rowid ASC LIMIT 12`);

          const titleCol = pickCol(sessionCols, ['title', 'name', 'summary']);
          const cwdCol = pickCol(sessionCols, ['working_dir', 'worktree_path', 'cwd', 'workspace_path', 'repo_path']);
          const providerCol = pickCol(sessionCols, ['provider', 'agent', 'agent_kind', 'harness', 'cli']);
          const nativeIdCol = pickCol(sessionCols, ['native_session_id', 'provider_session_id', 'cli_session_id', 'external_session_id', 'sdk_session_id']);
          const createdCol = pickCol(sessionCols, ['created_at', 'started_at']);
          const updatedCol = pickCol(sessionCols, ['updated_at', 'last_activity_at', 'modified_at']);
          const archivedCol = pickCol(sessionCols, ['archived', 'archived_at', 'is_archived']);

          for (const row of rows) {
            const rawId = str(row[sessionIdCol]).trim();
            if (!rawId) continue;
            const cnt = Number((msgCountStmt.get(rawId) as { cnt?: number | bigint } | undefined)?.cnt ?? 0);
            if (cnt === 0) continue;

            const safeId = rawId.replace(/\s+/g, '_');
            const sampleRows = firstMsgStmt.all(rawId) as Array<Record<string, unknown>>;
            let firstUser = '';
            let ranByJoko = false;
            let estimatedBytes = 0;
            sampleRows.forEach((m, idx) => {
              const rawText = stringifyOutput(rowPayload(m));
              estimatedBytes += rawText.length;
              if (!ranByJoko && hasJokoInjection(rawText)) ranByJoko = true;
              const parsed = parseOrcaRow(m, idx);
              for (const msg of parsed) {
                if (msg.role === 'tool_use' && isRecord(msg.content) && isJokoToolName(str(msg.content.toolName))) {
                  ranByJoko = true;
                }
                if (!firstUser && msg.role === 'user' && typeof msg.content === 'string') {
                  firstUser = makeTitle(msg.content, '');
                }
              }
            });

            const title = makeTitle(titleCol ? str(row[titleCol]) : '', '') || firstUser || 'Orca';
            const cwd = cwdCol ? firstDirectory(row[cwdCol]) || null : null;
            const updatedAt = toMs(updatedCol ? row[updatedCol] : 0) || toMs(createdCol ? row[createdCol] : 0) || Date.now();
            const createdAt = toMs(createdCol ? row[createdCol] : 0) || updatedAt;
            const underlyingNativeKey = providerCol && nativeIdCol
              ? mapUnderlyingKey(str(row[providerCol]), str(row[nativeIdCol]))
              : undefined;
            const prev = byId.get(safeId);
            if (prev && prev.updatedAt >= updatedAt) continue;

            byId.set(safeId, {
              source: 'orca',
              sourceSessionId: safeId,
              title,
              cwd,
              createdAt: Math.min(createdAt, updatedAt),
              updatedAt,
              archived: archivedCol ? Boolean(row[archivedCol]) : false,
              sizeBytes: Math.max(1024, Math.floor((estimatedBytes / Math.max(1, sampleRows.length)) * cnt)),
              estimatedMessages: cnt,
              locator: JSON.stringify({
                dbPath,
                sessionTable,
                messageTable,
                sessionIdCol,
                msgSessionFk,
                sessionId: rawId,
              } satisfies OrcaLocator),
              dialogue: !cwd,
              ...(ranByJoko ? { ranByJoko: true } : {}),
              ...(underlyingNativeKey ? { underlyingNativeKey } : {}),
            });
          }
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }

  return { sessions: [...byId.values()], internalCount: 0, unreadableCount };
}

async function* parseRaw(session: SourceSession, ctx?: ParseContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as OrcaLocator;
  const rows = await withSqliteSnapshot(loc.dbPath, (db) => {
    const schema = discoverOrcaSchema(db);
    if (!schema || schema.messageTable !== loc.messageTable || !schema.messageCols.has(loc.msgSessionFk)) return [];
    return db.prepare(`SELECT * FROM ${quoteIdent(loc.messageTable)} WHERE ${quoteIdent(loc.msgSessionFk)} = ? ORDER BY rowid ASC`).all(
      loc.sessionId,
    ) as Array<Record<string, unknown>>;
  });
  if (!rows) return;
  let bytes = 0;
  for (let i = 0; i < rows.length; i++) {
    if (ctx?.signal?.aborted) return;
    const row = rows[i]!;
    bytes += stringifyOutput(rowPayload(row)).length;
    ctx?.onBytes?.(bytes);
    for (const msg of parseOrcaRow(row, i)) yield msg;
  }
}

export const orcaAdapter: SourceAdapter = {
  id: 'orca',
  label: 'Orca',
  scan,
  parse: (session, ctx) => wrapParsedMessages(parseRaw(session, ctx), ctx),
};
