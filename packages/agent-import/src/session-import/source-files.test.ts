import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IMPORT_SOURCE_IDS, buildSessionHandoffContext, collectParsedSessionMessages, defaultClassifyEnv,
  scanImportableSessions, type DetailedImportScanResult, type ImportSourceId,
} from './index.js';

const uuid = '11111111-2222-4333-8444-555555555555';
const timestamp = '2026-03-12T10:00:00.000Z';
const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const blocks = (text: string) => [{ type: 'text', text }];
const exchange = (source: ImportSourceId) => [
  { role: 'user', content: 'Review the ' + source + ' release notes' },
  { role: 'assistant', content: 'Checked the ' + source + ' notes' },
];

async function writeHistory(home: string, source: ImportSourceId, recorded?: string) {
  const cwd = recorded ?? join(home, 'workspace');
  const messages = exchange(source);
  const save = async (relative: string, data: string | Buffer) => {
    const file = join(home, relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
  };
  const id = 'task-' + source;
  const chat = messages.map(({ role, content }) => ({ role, content: blocks(content) }));
  switch (source) {
    case 'claude':
      return save('.claude/projects/workspace/' + uuid + '.jsonl', lines(chat.map(message =>
        ({ type: message.role, message, sessionId: uuid, cwd, timestamp }))));
    case 'codex':
      if (recorded) {
        await mkdir(join(home, '.codex'), { recursive: true });
        const db = new DatabaseSync(join(home, '.codex/state_5.sqlite'));
        try {
          db.exec('CREATE TABLE threads(id, cwd, title, thread_source)');
          db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(uuid, recorded, 'Database title', 'user');
        } finally { db.close(); }
      }
      return save('.codex/sessions/2026/03/12/rollout-2026-03-12T10-00-00-' + uuid + '.jsonl', lines([
        { type: 'session_meta', timestamp, payload: { id: uuid, cwd: recorded ? cwd.trimEnd() : cwd, timestamp, source: 'cli' } },
        ...messages.map(({ role, content }) => ({ type: 'response_item', timestamp, payload: { type: 'message', role,
          content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }] } })),
      ]));
    case 'pi':
      return save('.pi/agent/sessions/fixture.jsonl', lines([{ type: 'session', id, version: 3, cwd },
        ...messages.map((message, index) => ({ type: 'message', id: String(index), parentId: index ? '0' : null, message }))]));
    case 'antigravity':
      return save('.gemini/antigravity-cli/brain/' + id + '/.system_generated/logs/transcript_full.jsonl',
        lines(messages.map(({ role, content }) => ({ type: role === 'user' ? 'USER_INPUT' : 'PLANNER_RESPONSE', content }))));
    case 'opencode': {
      const storage = '.local/share/opencode/storage/';
      await save(storage + 'session/project/' + id + '.json', JSON.stringify({ id, directory: cwd, title: 'Review notes' }));
      for (const [index, { role, content }] of messages.entries()) {
        const mid = 'msg-' + index;
        await save(storage + 'message/' + id + '/' + mid + '.json', JSON.stringify({ id: mid, role, time: { created: 1000 + index } }));
        await save(storage + 'part/' + mid + '/text.json', JSON.stringify({ type: 'text', text: content }));
      }
      return;
    }
    case 'gemini':
      if (recorded) await save('.gemini/tmp/project/.project_root', recorded + '\r\n');
      return save('.gemini/tmp/project/chats/session-fixture.json', JSON.stringify({ sessionId: id, messages: messages.map(
        ({ role, content }, index) => ({ id: String(index), type: role === 'user' ? 'user' : 'gemini', content: [{ text: content }] })) }));
    case 'cursor':
      if (recorded) {
        const directory = join(home, '.config/Cursor/User/globalStorage');
        await mkdir(directory, { recursive: true });
        const db = new DatabaseSync(join(directory, 'state.vscdb'));
        try {
          db.exec('CREATE TABLE cursorDiskKV(key, value)');
          db.prepare('INSERT INTO cursorDiskKV VALUES(?,?)').run('composerData:' + id, JSON.stringify({
            workspacePath: recorded, name: 'Directory identity', conversation: [{ type: 1, text: messages[0]!.content }]
          }));
        } finally { db.close(); }
        return;
      }
      return save('.cursor/projects/workspace/agent-transcripts/' + id + '.jsonl', lines(chat.map(message => ({ role: message.role, message }))));
    case 'copilot':
      return save('.copilot/session-state/' + id + '/events.jsonl',
        lines([...(recorded ? [{ type: 'session.start', data: { context: { cwd } } }] : []),
          ...messages.map(({ role, content }) => ({ type: role + '.message', data: { content } }))]));
    case 'cline':
    case 'roocode':
    case 'kilocode': {
      const extension = { cline: 'saoudrizwan.claude-dev', roocode: 'rooveterinaryinc.roo-cline', kilocode: 'kilocode.kilo-code' }[source];
      if (recorded) await save('.config/Code/User/globalStorage/' + extension + '/tasks/' + id + '/task_metadata.json', JSON.stringify({ cwd }));
      return save('.config/Code/User/globalStorage/' + extension + '/tasks/' + id + '/api_conversation_history.json', JSON.stringify(chat));
    }
    case 'goose':
      return save('.local/share/goose/sessions/' + id + '.jsonl', lines([{ working_dir: cwd }, ...chat]));
    case 'amp':
      return save('.local/share/amp/threads/' + id + '.json', JSON.stringify({ id, messages: chat, ...(recorded && { cwd }) }));
    case 'qwen':
      return save('.qwen/projects/workspace/chats/' + uuid + '.jsonl', lines(messages.map(({ role, content }, index) =>
        ({ type: role, uuid: String(index), parentUuid: index ? '0' : null, cwd, timestamp, message: { parts: [{ text: content }] } }))));
    case 'kimi':
      return save('.kimi-code/sessions/workspace/' + id + '/agents/main/wire.jsonl',
        lines(messages.map(message => ({ type: 'context.append_message', agentId: 'main', message }))));
    case 'factory':
      return save('.factory/sessions/' + id + '.jsonl', lines([{ type: 'session_start', id, cwd },
        ...chat.map(message => ({ type: 'message', message }))]));
    case 'workbuddy':
      return save('.workbuddy/projects/project/' + id + '.jsonl', lines(chat.map(message => ({ type: 'message', ...message, sessionId: id, cwd }))));
    case 'deepseek': {
      const events = chat.map(({ role, content }, seq) => ({ type: role + '/message', seq, data: { content } }));
      return save('.dsh/sessions/' + id + '/session.v4.jsonl.zst', Buffer.concat([
        zstdCompressSync(Buffer.from(lines([{ type: 'session', id, cwd, version: 4 }, events[0]]))),
        zstdCompressSync(Buffer.from(lines([events[1]]))),
      ]));
    }
    case 't3':
    case 'orca': {
      const file = join(home, source === 't3' ? '.t3/userdata/statev2.sqlite' : '.config/orca/agent-session-journal.db');
      await mkdir(dirname(file), { recursive: true });
      const db = new DatabaseSync(file);
      try {
        if (source === 't3') {
          db.exec(`CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,active_provider_thread_id,
              created_at,updated_at,archived_at,deleted_at);
            CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id,thread_id,ordinal,type,updated_at,payload_json);`);
          db.prepare('INSERT INTO orchestration_v2_projection_threads(thread_id,title) VALUES(?,?)').run(id, 'Check notes');
          const add = db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES(?,?,?,?,?,?)');
          messages.forEach(({ role, content }, index) => add.run(String(index), id, index, role + '_message', timestamp, JSON.stringify({ text: content })));
        } else {
          db.exec('CREATE TABLE sessions(id,title,cwd); CREATE TABLE messages(id,session_id,role,content);');
          db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(id, 'Check notes', cwd);
          const add = db.prepare('INSERT INTO messages VALUES(?,?,?,?)');
          messages.forEach(({ role, content }, index) => add.run(String(index), id, role, content));
        }
      } finally { db.close(); }
      return;
    }
    case 'paseo':
      return save('.paseo/agents/' + id + '.json', JSON.stringify({ id, cwd, messages }));
  }
}

async function snapshot(home: string) {
  const files = await readdir(home, { recursive: true, withFileTypes: true });
  return Promise.all(files.filter(item => item.isFile()).map(async item => {
    const path = join(item.parentPath, item.name);
    return [path, createHash('sha256').update(await readFile(path)).digest('hex')].join(':');
  })).then(paths => paths.sort());
}

it('preserves literal POSIX workspace identities from source metadata, through grouping and into import', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'joko-import-path-'));
  try {
    const root = '/repos/literal\\name ';
    const sources: ImportSourceId[] = ['claude', 'codex', 'pi', 'opencode', 'gemini', 'cursor', 'copilot', 'cline', 'roocode',
      'kilocode', 'goose', 'amp', 'qwen', 'factory', 'workbuddy', 'deepseek', 'orca', 'paseo'];
    for (const source of sources) await writeHistory(homeDir, source, root);
    const before = await snapshot(homeDir);
    const scan = await scanImportableSessions({ homeDir, platform: 'linux', env: { HOME: homeDir, USERPROFILE: homeDir },
      classifyEnv: { ...defaultClassifyEnv({ homeDir, platform: 'linux' }), tempRoots: [] } });
    expect(scan.sourceErrors).toEqual([]);
    for (const source of sources) {
      const item = scan.candidates.find(candidate => candidate.source === source);
      if (source === 'codex') expect(item?.title).toBe('Database title');
      expect(item, source).toMatchObject({ cwd: root, groupName: 'literal\\name ', groupPath: root, groupKey: root });
      expect(scan.byKey.get(item!.key)?.session.cwd, source).toBe(root);
    }
    expect(await snapshot(homeDir)).toEqual(before);
  } finally { await rm(homeDir, { recursive: true, force: true, maxRetries: 3 }); }
});

describe('external session files in an isolated profile', () => {
  let homeDir: string, before: string[], scan: DetailedImportScanResult;
  beforeAll(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'joko-import-profile-'));
    await mkdir(join(homeDir, 'workspace'));
    for (const source of IMPORT_SOURCE_IDS) await writeHistory(homeDir, source);
    before = await snapshot(homeDir);
    scan = await scanImportableSessions({ homeDir, platform: 'linux', env: { HOME: homeDir, USERPROFILE: homeDir },
      classifyEnv: { ...defaultClassifyEnv({ homeDir }), tempRoots: [] } });
  });
  afterAll(async () => {
    if (homeDir) await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  });

  it.each(IMPORT_SOURCE_IDS)('discovers and hands off the original %s conversation', async source => {
    const matches = scan.candidates.filter(candidate => candidate.source === source && candidate.hidden === null);
    expect(matches, JSON.stringify(scan.sourceErrors)).toHaveLength(1);
    const candidate = matches[0]!;
    expect(candidate.native).toBe(['claude', 'codex', 'pi'].includes(source));
    const { session } = scan.byKey.get(candidate.key)!;
    const messages = await collectParsedSessionMessages(session);
    expect(messages.map(({ role, content }) => ({ role, content }))).toEqual(exchange(source));
    const context = buildSessionHandoffContext(messages, { sourceLabel: candidate.sourceLabel, title: candidate.title, cwd: candidate.cwd, maxChars: 4000 });
    for (const item of exchange(source)) expect(context).toContain(item.content);
  });

  it('leaves every transcript and database unchanged without creating sidecars', async () => {
    expect(scan.sourceErrors).toEqual([]);
    expect(await snapshot(homeDir)).toEqual(before);
  });
});
