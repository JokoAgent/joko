import { rmdir, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionCatalogDescriptor } from '../../../extension-catalog.js';
import { AskpassHost, askpassHelperScript, askpassTemporaryRoot } from '../host.js';
import { githubAskpassRecovery } from '../github-recovery.js';

describe('askpass socket location', () => {
  it('keeps short roots and bounds long and multibyte roots by socket bytes', () => {
    expect(askpassTemporaryRoot('/tmp/owned')).toBe('/tmp/owned');
    expect(askpassTemporaryRoot(`/tmp/${'a'.repeat(81)}`)).not.toBe('/tmp');
    expect(askpassTemporaryRoot(`/tmp/${'a'.repeat(82)}`)).toBe('/tmp');
    expect(askpassTemporaryRoot(`/tmp/${'界'.repeat(30)}`)).toBe('/tmp');
  });

  let host: AskpassHost | undefined;
  afterEach(async () => { await host?.close(); host = undefined; });
  it.skipIf(process.platform === 'win32')('starts a private socket with a long temporary root and removes it on close', async () => {
    host = new AskpassHost({ tmpRoot: `/tmp/${'long-runtime-root-'.repeat(8)}`,
      startTerminalPrompt: () => ({ ok: false }), isDisabledForSession: async () => false });
    await host.prepare();
    const socket = host.socketPath!, helper = host.helperPath!;
    expect(Buffer.byteLength(socket)).toBeLessThan(104);
    expect((await stat(socket)).isSocket()).toBe(true);
    expect((await stat(socket)).mode & 0o777).toBe(0o600);
    expect((await stat(helper)).mode & 0o777).toBe(0o700);
    await host.close();
    await expect(stat(socket)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('restores the helper path held by an existing shell after a temporary-directory sweep', async () => {
    host = new AskpassHost({ startTerminalPrompt: () => ({ ok: false }), isDisabledForSession: async () => false, baseEnv: {} });
    await host.prepare();
    const socket = host.socketPath!, helper = host.helperPath!, original = host.envFor('session-one');
    await host.prepare();
    await unlink(helper);
    await unlink(socket);
    await rmdir(dirname(socket));
    await host.prepare();
    expect(host.envFor('session-one')).toEqual(original);
    expect(host.socketPath).toBe(socket);
    expect((await stat(socket)).isSocket()).toBe(true);
    expect((await stat(helper)).mode & 0o777).toBe(0o700);
  });
});

it('offers only a connected GitHub OAuth plugin visible to the original task', () => {
  const entry: ExtensionCatalogDescriptor = { id: 'github-connector', revision: 1n, installed: true, enabled: true, source: 'local',
    installState: 'installed', name: 'GitHub', description: '', sidebarSupported: false, sidebarVisible: false,
    tools: [], permissions: [], commands: [], useSupported: false,
    owner: { kind: 'resource', resourceId: 'original-github-resource', discoveredRevision: 'installed', resourceVersion: 1n },
    runtime: { extensionEntry: 'fixture', html: 'index.html', tools: [{ name: 'read_pull_request', description: '', inputSchema: {}, readOnly: true }] },
    setup: { state: 'ready', revision: 1n, fields: [] } };
  const account = { id: 'configured-account', createdAt: 1, isDefault: true, status: 'connected' as 'connected' | 'expired',
    clientChanged: false, scopeStale: false, missingScopes: [] };
  const slot = { key: 'github', label: 'GitHub', clientConfigured: true, clientCustomized: false, scopes: [],
    authorizeOrigin: 'https://github.com', tokenOrigin: 'https://github.com', accounts: [account] };
  const hasBridgeToolsForSession = vi.fn(() => true);
  const check = () => githubAskpassRecovery({ catalog: { snapshot: () => ({ revision: 1n, entries: [entry], recoveredFromCorruption: false }) },
    accounts: { get: extensionId => ({ extensionId, revision: 1n, slots: [slot] }) }, router: { hasBridgeToolsForSession },
    sessionId: 'original-task', targetId: 'original-project' });
  expect(check()).toContain('["github-connector"]');
  expect(hasBridgeToolsForSession).toHaveBeenCalledWith('github-connector-runtime', 'original-task', 'original-project');
  hasBridgeToolsForSession.mockReturnValueOnce(false);
  expect(check()).toBeUndefined();
  account.status = 'expired';
  expect(check()).toBeUndefined();
  account.status = 'connected';
  slot.tokenOrigin = 'https://another.example';
  expect(check()).toBeUndefined();
  const script = askpassHelperScript('/tmp/joko-ih-x/s', true);
  expect(script).toContain('JOKO_INPUT_HANDOFF_PREFER_TERMINAL');
  expect(script).toContain('printf "%s\\n" "$recovery" >&2; exit 1');
  expect(script).toContain('http://joko/askpass');
});
