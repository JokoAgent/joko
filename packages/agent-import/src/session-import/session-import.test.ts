import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IMPORT_SOURCE_IDS,
  SOURCE_ADAPTERS,
  buildSessionHandoffContext,
  collapseWorktreeDirForGrouping,
  collectParsedSessionMessages,
  defaultClassifyEnv,
  displayPath,
  mergeScannedSessions,
  normalizeWorkingDirForStorage,
  readLines,
  readZstdFrames,
  repairImportedSessionTitle,
  scanImportableSessions,
  type ScanImportableSessionsOptions,
  withSqliteSnapshot,
} from './index.js';

import { parseOpenCodeMessage } from './sources/opencode.js';
import { expandSessionHome } from './sources/common.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
});

async function makeTempDir(prefix = 'joko-session-import-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function syntheticScan() {
  let reads = 0;
  const homeDir = '/synthetic';
  const options: ScanImportableSessionsOptions = {
    homeDir, now: 100,
    classifyEnv: { homeDir, appDataDir: null, jokoPaths: { dataDirectories: [] }, tempRoots: [], platform: 'linux',
      exists: () => true, readFile: () => null },
    adapters: [{
      id: 'claude', label: 'Synthetic',
      async scan() {
        reads++;
        const sessions = ['A', 'B', 'C', 'D'].map(sourceSessionId => ({
          source: 'claude' as const, sourceSessionId, title: 'Synthetic ' + sourceSessionId, cwd: '/synthetic/project',
          createdAt: 1, updatedAt: 2, archived: false, sizeBytes: 1, locator: `fixture:${reads}:${sourceSessionId}`,
        }));
        return { sessions, internalCount: 0, unreadableCount: 0 };
      },
      parse() { throw new Error('Scanning must not parse a transcript.'); },
    }],
  };
  return { options, reads: () => reads };
}

describe('session-import 21-harness catalog, safety limits, and deduplication', () => {
  it('resolves Pi session roots literally on the original platform and keeps real Markdown prompts', async () => {
    const homeDir = join(await makeTempDir(), 'user$&$1');
    const agent = join(homeDir, '.pi', 'agent');
    const root = join(homeDir, 'custom');
    await mkdir(agent, { recursive: true });
    await mkdir(root);
    for (const platform of ['win32', 'linux'] as const) {
      expect(expandSessionHome('~', homeDir, platform)).toBe(homeDir);
      expect(expandSessionHome('~other', homeDir, platform)).toBe('~other');
      expect(expandSessionHome('~/custom', homeDir, platform)).toBe(homeDir + '/custom');
      expect(expandSessionHome('~\\custom', homeDir, platform))
        .toBe(platform === 'win32' ? homeDir + '\\custom' : '~\\custom');
    }
    await writeFile(join(agent, 'settings.json'), JSON.stringify({ sessionDir: process.platform === 'win32' ? '~\\custom' : '~/custom' }));
    const heading = '# AGENTS.md instructions';
    const prompt = heading + '  \r\n\n  Review the packaging notes.';
    const rows = [heading, heading + ' for /work\nprivate instructions', heading + '\n  <INSTRUCTIONS>private</INSTRUCTIONS>', prompt];
    await writeFile(join(root, 'task.jsonl'), [
      { type: 'session', id: 'markdown', cwd: homeDir, version: 3 },
      ...rows.map((content, index) => ({ type: 'message', id: String(index + 1), parentId: index ? String(index) : null,
        message: { role: 'user', content } }))
    ].map(row => JSON.stringify(row)).join('\n'));
    const scan = await scanImportableSessions({
      homeDir, env: {}, adapters: SOURCE_ADAPTERS.filter(adapter => adapter.id === 'pi'),
      classifyEnv: { ...defaultClassifyEnv({ homeDir }), tempRoots: [] }
    });
    const { candidate, session } = scan.byKey.get('pi:markdown')!;
    expect(candidate.title).toBe(heading + ' Review the packaging notes.');
    const messages = await collectParsedSessionMessages(session);
    expect(messages.map(message => message.content)).toEqual([prompt]);
    const handoff = buildSessionHandoffContext(messages, { sourceLabel: 'Pi', title: candidate.title });
    expect(handoff).toContain('Review the packaging notes.');
    expect(handoff).not.toContain('private');
  });

  it('keeps Pi host context out of the title, visible history and handoff without losing images or assistant output', async () => {
    const homeDir = await makeTempDir();
    const root = join(homeDir, '.pi', 'agent', 'sessions');
    await mkdir(root, { recursive: true });
    const image = { type: 'image', data: 'AA==', mimeType: 'image/png' };
    const message = (id: string, parentId: string | null, content: unknown, role = 'user') =>
      ({ type: 'message', id, parentId, message: { role, content } });
    await writeFile(join(root, 'task.jsonl'), [
      { type: 'session', id: 'pi-active', cwd: homeDir, version: 3 },
      message('a', null, '<environment_context>private working directory</environment_context>'),
      message('b', 'a', '# AGENTS.md instructions for the current project'),
      message('c', 'b', [{ type: 'text', text: '<heartbeat>private time</heartbeat>' }, image]),
      message('d', 'c', '<system-reminder>internal policy</system-reminder>\n<user_query>Review the image</user_query>'),
      message('e', 'd', '<system>literal reply</system>', 'assistant'),
      message('f', 'e', 'Explain <heartbeat> in this example.'),
    ].map(row => JSON.stringify(row)).join('\n'));
    const scan = await scanImportableSessions({
      homeDir, env: {}, adapters: SOURCE_ADAPTERS.filter(adapter => adapter.id === 'pi'),
      classifyEnv: { ...defaultClassifyEnv({ homeDir }), tempRoots: [] },
    });
    const { candidate, session } = scan.byKey.get('pi:pi-active')!;
    const messages = await collectParsedSessionMessages(session);
    expect(messages.map(m => [m.role, m.content])).toEqual([
      ['user', ''], ['user', 'Review the image'], ['assistant', '<system>literal reply</system>'],
      ['user', 'Explain <heartbeat> in this example.'],
    ]);
    expect(messages[0]).toMatchObject({ images: [{ base64Data: 'AA==', mimeType: 'image/png' }], agentMeta: { uuid: 'c' } });
    expect(candidate.title).toBe('Review the image');
    const handoff = buildSessionHandoffContext(messages, { sourceLabel: 'Pi', title: candidate.title });
    expect(handoff).toContain('Review the image');
    expect(handoff).not.toMatch(/private time|private working directory|AGENTS\.md|internal policy/);
  });

  it.each([true, false])('imports only explicit local OpenCode image URLs and decodes once (windows=%s)', windows => {
    const file = windows ? 'E:\\app docs\\sample #42 %20.png' : '/app docs/sample #42 %20.png';
    const local = pathToFileURL(file, { windows }).href;
    const invalid = [file, 'https://example.test/a.png', 'file://nas/share/a.png', 'file:////nas/share/a.png',
      local + '?v=3', local + '#fragment', local + '%00', local + '%ZZ', local + '%2Fother.png'];
    const part = { type: 'file', mime: 'image/png' };
    const result = parseOpenCodeMessage({
      id: 'm', role: 'user', data: {}, createdAt: 1,
      parts: [{ type: 'text', text: 'Review' },
        { ...part, url: local }, { ...part, url: local.replace('file:///', 'file://localhost/') },
        { ...part, url: 'data:image/png;base64,AA==' }, ...invalid.map(url => ({ ...part, url })),
        { ...part, filePath: file }, { ...part, path: file }, { type: 'file', url: local },
        { ...part, mime: 'application/octet-stream', url: local }]
    }, { windows });
    expect(result).toHaveLength(1);
    expect(result[0]?.content).toBe('Review');
    expect(result[0]?.images).toEqual([
      { mimeType: 'image/png', filePath: file }, { mimeType: 'image/png', filePath: file },
      { mimeType: 'image/png', base64Data: 'AA==' }
    ]);
  });

  it('registers all 21 supported external coding agent harnesses in canonical order', () => {
    expect(IMPORT_SOURCE_IDS).toHaveLength(21);
    expect(SOURCE_ADAPTERS.map((a) => a.id)).toEqual([...IMPORT_SOURCE_IDS]);
  });

  it('chooses a single readable fallback for a missing native task and does not expose a hidden original through a wrapper', async () => {
    const base = { cwd: '/project', createdAt: 1, updatedAt: 2, archived: false, sizeBytes: 40, locator: 'fixture' };
    const wrappers = [
      { ...base, source: 'paseo' as const, sourceSessionId: 'p', title: 'Index', underlyingNativeKey: 'pi:one', unsupportedVersion: 'metadata-only' },
      { ...base, source: 'orca' as const, sourceSessionId: 'o', title: 'Old', underlyingNativeKey: 'pi:one', unsupportedVersion: 'v8' },
      { ...base, source: 't3' as const, sourceSessionId: 't', title: 'Complete', underlyingNativeKey: 'pi:one' },
      { ...base, source: 'orca' as const, sourceSessionId: 'o2', title: 'Duplicate', underlyingNativeKey: 'pi:one' },
    ];
    const classifyEnv = syntheticScan().options.classifyEnv!;
    const fallback = mergeScannedSessions({ classifyEnv, rawSessions: wrappers });
    expect([...fallback.byKey.keys()]).toEqual(['t3:t']);
    const scan = await scanImportableSessions({
      homeDir: classifyEnv.homeDir, classifyEnv,
      adapters: wrappers.slice(2).map(wrapper => ({
        id: wrapper.source, label: wrapper.title,
        async scan() {
          if (wrapper.source === 't3') await new Promise(resolve => setImmediate(resolve));
          return { sessions: [wrapper], internalCount: 0, unreadableCount: 0 };
        },
        parse() { throw new Error('Scan is metadata only.'); },
      })),
    });
    expect([...scan.byKey.keys()]).toEqual(['t3:t']);
    const original = { ...base, source: 'pi' as const, sourceSessionId: 'one', title: 'Pi', ranByJoko: true };
    const hidden = mergeScannedSessions({ classifyEnv, rawSessions: [...wrappers, original] });
    expect(hidden.candidates).toHaveLength(0);
    expect(hidden.byKey.size).toBe(0);
    const optIn = mergeScannedSessions({ classifyEnv, rawSessions: [...wrappers, original], includePreviouslyRun: true });
    expect(optIn.candidates).toMatchObject([{ key: 'pi:one', hidden: 'joko' }]);
    expect(optIn.hiddenCounts.joko).toBe(1);
    for (const ordered of [wrappers, [...wrappers].reverse()]) {
      const imported = mergeScannedSessions({ classifyEnv, rawSessions: ordered, importedKeys: new Set(['orca:o2']) });
      expect(imported.byKey.size).toBe(0);
      expect(imported.hiddenCounts.imported).toBe(1);
    }
  });

  it('applies the exact imported and deleted identities even when their counts are unchanged', async () => {
    const { options } = syntheticScan();
    const scan = (imported: string, deleted: string, force = false) => scanImportableSessions({
      ...options, force, importedKeys: new Set(['claude:' + imported]), nativeDeletedKeys: new Set(['claude:' + deleted]),
    });
    for (const [result, keys] of [
      [await scan('A', 'C', true), ['claude:B', 'claude:D']],
      [await scan('B', 'C'), ['claude:A', 'claude:D']],
      [await scan('B', 'D'), ['claude:A', 'claude:C']],
      [await scan('A', 'C'), ['claude:B', 'claude:D']],
    ] as const) {
      expect(result.candidates.map(item => item.key)).toEqual(keys);
      expect([...result.byKey.keys()]).toEqual(keys);
      expect(result.hiddenCounts).toMatchObject({ imported: 1, joko: 1 });
    }
  });

  it('rejects a pre-cancelled scan without reading an adapter or returning an earlier result', async () => {
    const { options, reads } = syntheticScan();
    await scanImportableSessions({ ...options, force: true });
    const reason = new Error('Cancelled before discovery');
    await expect(scanImportableSessions({ ...options, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(reads()).toBe(1);
  });

  it('reads fresh private locators and candidate data on every scan without manual invalidation', async () => {
    const { options, reads } = syntheticScan();
    const first = await scanImportableSessions(options);
    first.candidates[0]!.title = 'Changed by the first reader';
    const second = await scanImportableSessions(options);
    expect(reads()).toBe(2);
    expect(first.byKey.get('claude:A')?.session.locator).toBe('fixture:1:A');
    expect(second.byKey.get('claude:A')?.session.locator).toBe('fixture:2:A');
    expect(second.candidates[0]!.title).toBe('Synthetic A');
    expect(second.byKey).not.toBe(first.byKey);
  });

  it('bounds long JSONL lines in readLinesBounded and streams concatenated Zstandard frames in readZstdFrames', async () => {
    const dir = await makeTempDir();
    const jsonlPath = join(dir, 'sample.jsonl');
    await writeFile(jsonlPath, '{"id":1}\n{"id":2,"blob":"' + 'x'.repeat(2048) + '"}\n{"id":3}\n', 'utf8');

    const lines: string[] = [];
    for await (const line of readLines(jsonlPath, { maxLineBytes: 512 })) {
      lines.push(line);
    }
    expect(lines).toEqual(['{"id":1}', '{"id":3}']);

    // Multi-frame zstd stream (2 concatenated zstd frames)
    const frame1 = zstdCompressSync(Buffer.from('{"type":"turn","n":1}\n', 'utf8'));
    const frame2 = zstdCompressSync(Buffer.from('{"type":"turn","n":2}\n', 'utf8'));
    const zstPath = join(dir, 'multi.jsonl.zst');
    await writeFile(zstPath, Buffer.concat([frame1, frame2]));

    const chunks: Buffer[] = [];
    for await (const chunk of readZstdFrames(zstPath)) {
      chunks.push(Buffer.from(chunk));
    }
    const decoded = Buffer.concat(chunks).toString('utf8');
    expect(decoded).toBe('{"type":"turn","n":1}\n{"type":"turn","n":2}\n');
  });

  it('opens external SQLite databases strictly via read-only ephemeral snapshots without mutating source files', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dir = await makeTempDir();
    const dbPath = join(dir, 'external.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT); INSERT INTO items VALUES ('1', 'Hello');");
    db.close();

    const result = await withSqliteSnapshot(dbPath, (roDb) => {
      const rows = roDb.prepare('SELECT id, title FROM items').all() as Array<{ id: string; title: string }>;
      expect(() => roDb.exec('DELETE FROM items')).toThrow();
      return rows;
    });
    expect(result).toEqual([{ id: '1', title: 'Hello' }]);
  });

  it('deduplicates wrapper sessions (T3/Orca/Paseo) against underlying native keys and upgrades generic native titles', () => {
    const env = defaultClassifyEnv({
      homeDir: '/Users/dev',
      appDataDir: '/Users/dev/Library/Application Support',
      jokoPaths: { dataDirectories: ['/Users/dev/.joko'] },
      platform: 'darwin',
    });
    env.exists = (p) => p === '/Users/dev/projects/app';

    const merged = mergeScannedSessions({
      classifyEnv: env,
      importedKeys: new Set(['codex:already-imported']),
      nativeDeletedKeys: new Set(['pi:deleted-in-joko']),
      rawSessions: [
        {
          source: 'claude',
          sourceSessionId: 'uuid-1',
          title: 'Claude Code',
          cwd: '/Users/dev/projects/app',
          createdAt: 100,
          updatedAt: 200,
          archived: false,
          sizeBytes: 1200,
          locator: '/tmp/claude-1.jsonl',
        },
        {
          source: 't3',
          sourceSessionId: 't3-thread-1',
          title: 'Implement OAuth PKCE flow',
          cwd: '/Users/dev/projects/app',
          createdAt: 100,
          updatedAt: 210,
          archived: false,
          sizeBytes: 800,
          locator: '/tmp/t3.sqlite',
          underlyingNativeKey: 'claude:uuid-1',
        },
        {
          source: 'orca',
          sourceSessionId: 'orca-wrapped-imported',
          title: 'Wrapped imported codex',
          cwd: '/Users/dev/projects/app',
          createdAt: 100,
          updatedAt: 150,
          archived: false,
          sizeBytes: 500,
          locator: '/tmp/orca.db',
          underlyingNativeKey: 'codex:already-imported',
        },
        {
          source: 'paseo',
          sourceSessionId: 'paseo-deleted',
          title: 'Deleted Pi wrapper',
          cwd: '/Users/dev/projects/app',
          createdAt: 100,
          updatedAt: 150,
          archived: false,
          sizeBytes: 400,
          locator: '/tmp/paseo.json',
          underlyingNativeKey: 'pi:deleted-in-joko',
        },
        {
          source: 'claude',
          sourceSessionId: 'joko-internal',
          title: 'Joko owned',
          cwd: '/Users/dev/.joko/workspaces/w1',
          createdAt: 100,
          updatedAt: 180,
          archived: false,
          sizeBytes: 300,
          locator: '/tmp/joko.jsonl',
        },
      ],
    });

    const visible = merged.candidates.filter((c) => c.hidden === null);
    expect(visible).toHaveLength(1);
    expect(visible[0]?.key).toBe('claude:uuid-1');
    // Generic "Claude Code" title upgraded from T3 wrapper!
    expect(visible[0]?.title).toBe('Implement OAuth PKCE flow');
    expect(merged.hiddenCounts.imported).toBe(1);
    expect(merged.hiddenCounts.joko).toBe(2);
  });

  it.each(['isMeta', 'isCompactSummary'])('keeps Claude %s rows out of discovery, titles, timeline and handoff', async flag => {
    const home = await makeTempDir();
    const dir = join(home, '.claude', 'projects', 'example');
    await mkdir(dir, { recursive: true });
    const id = '11111111-2222-4333-8444-555555555555';
    const only = '22222222-2222-4333-8444-555555555555';
    const internal = (sessionId: string) => JSON.stringify({
      type: 'user', sessionId, cwd: home, [flag]: true, message: { role: 'user', content: [
        { type: 'text', text: 'Internal continuation' },
        { type: 'tool_result', tool_use_id: 'context', content: 'Private tool response' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } },
      ] },
    });
    const prompt = JSON.stringify({ type: 'user', sessionId: id, cwd: home, [flag]: false,
      message: { role: 'user', content: 'Check the annotation' } });
    await writeFile(join(dir, only + '.jsonl'), internal(only) + '\n');
    await writeFile(join(dir, id + '.jsonl'), [internal(id), prompt, internal(id)].join('\n') + '\n');
    const scan = await scanImportableSessions({ homeDir: home, env: {},
      adapters: SOURCE_ADAPTERS.filter(adapter => adapter.id === 'claude') });
    expect(scan.candidates).toMatchObject([{ sourceSessionId: id, title: 'Check the annotation' }]);
    const messages = await collectParsedSessionMessages(scan.byKey.get('claude:' + id)!.session);
    expect(messages).toMatchObject([{ role: 'user', content: 'Check the annotation' }]);
    expect(messages[0]?.images).toBeUndefined();
    const handoff = buildSessionHandoffContext(messages, { sourceLabel: 'Claude Code', title: scan.candidates[0]!.title, cwd: home });
    expect(handoff).toContain('Check the annotation');
    expect(handoff).not.toContain('Internal continuation');
    expect(handoff).not.toContain('Private tool response');
  });

  it('scans and parses Claude Code JSONL transcripts while skipping Joko-injected sessions, repairs poisoned titles, and builds bounded handoff context', async () => {
    const home = await makeTempDir();
    const projectDir = join(home, 'workspace-alpha');
    await mkdir(projectDir, { recursive: true });
    const claudeSlugDir = join(home, '.claude', 'projects', 'workspace-alpha');
    await mkdir(claudeSlugDir, { recursive: true });

    const externalSessionPath = join(claudeSlugDir, '11111111-2222-4333-8444-555555555555.jsonl');
    await writeFile(
      externalSessionPath,
      [
        JSON.stringify({
          type: 'user',
          sessionId: '11111111-2222-4333-8444-555555555555',
          cwd: projectDir,
          timestamp: '2026-05-01T10:00:00.000Z',
          message: { role: 'user', content: 'Refactor token refresh retry logic' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: '11111111-2222-4333-8444-555555555555',
          cwd: projectDir,
          timestamp: '2026-05-01T10:00:05.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Updated exponential backoff with jitter.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const jokoInjectedPath = join(claudeSlugDir, '22222222-3333-4444-8555-666666666666.jsonl');
    await writeFile(
      jokoInjectedPath,
      JSON.stringify({
        type: 'user',
        sessionId: '22222222-3333-4444-8555-666666666666',
        cwd: projectDir,
        timestamp: '2026-05-01T11:00:00.000Z',
        message: { role: 'user', content: '<joko-skills>internal</joko-skills>\nRun task' },
      }) + '\n',
      'utf8',
    );

    const scan = await scanImportableSessions({
      homeDir: home,
      env: { HOME: home, USERPROFILE: home },
      classifyEnv: {
        ...defaultClassifyEnv({ homeDir: home }),
        tempRoots: [],
      },
      force: true,
    });

    const claudeCandidates = scan.candidates.filter((c) => c.source === 'claude' && c.hidden === null);
    expect(claudeCandidates).toHaveLength(1);
    expect(claudeCandidates[0]?.title).toContain('Refactor token refresh retry logic');
    expect(scan.hiddenCounts.joko).toBeGreaterThanOrEqual(1);

    const record = scan.byKey.get(claudeCandidates[0]!.key)!;
    const messages = await collectParsedSessionMessages(record.session);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);

    const repaired = repairImportedSessionTitle('<system-reminder>ignore</system-reminder>', messages);
    expect(repaired).toBe('Refactor token refresh retry logic');

    const handoff = buildSessionHandoffContext(messages, {
      sourceLabel: 'Claude Code',
      title: repaired,
      cwd: projectDir,
      maxChars: 4000,
    });
    expect(handoff).toContain('[Session handoff · internal context]');
    expect(handoff).toContain('Refactor token refresh retry logic');
    expect(handoff).toContain('Updated exponential backoff with jitter.');
  });

  it('preserves literal backslashes in POSIX working directories during grouping and display', () => {
    expect(normalizeWorkingDirForStorage('/srv/alpha /')).toBe('/srv/alpha ');
    expect(normalizeWorkingDirForStorage('/srv/alpha ')).toBe('/srv/alpha ');
    expect(normalizeWorkingDirForStorage('   ')).toBeNull();
    expect(normalizeWorkingDirForStorage('C:\\work\\repo\\')).toBe('C:/work/repo');
    expect(displayPath('/home/user/\\qa-backslash ', '/home/user')).toBe('~/\\qa-backslash ');
    expect(collapseWorktreeDirForGrouping('/home/user/\\qa-backslash')).toBe('/home/user/\\qa-backslash');
    expect(displayPath('/home/user/\\qa-backslash', '/home/user')).toBe('~/\\qa-backslash');
    expect(collapseWorktreeDirForGrouping('C:\\work\\repo\\.worktrees\\feat')).toBe('C:/work/repo');
  });
});
