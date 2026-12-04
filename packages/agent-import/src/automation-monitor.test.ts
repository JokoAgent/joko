import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { assertImportedAutomationReady, prepareImportedAutomation, type ImportedAutomationRuntime } from './automationRuntime.js';
import { approvedImportedMonitorAddress, importedMonitorHash, importedMonitorUrl } from './automation-monitor.js';
import { createImportedEnvironmentStore, emptyImportedEnvironment } from './environment.js';
import { approveImportedMonitor, type ImportVerificationDeps } from './verification.js';

const source = { kind: 'hermes' as const, agentId: 'original', name: 'Source', root: 'source', workspace: 'workspace', configFile: 'config' };

it('requires a receipt for a previously disabled monitor before allocating its execution directory', async () => {
  const contents = new Map<string, string>();
  const environment = createImportedEnvironmentStore({
    read: async key => contents.get(key) ?? null,
    write: async (key, value) => { contents.set(key, value); },
    remove: async key => { contents.delete(key); }
  });
  const state = emptyImportedEnvironment(source);
  const url = importedMonitorUrl('https://example.test/monitor')!;
  state.automations['routine'] = { kind: 'hermes', original: { enabled: false, monitor_url: url.href }, sourceRoot: 'source',
    sourceWorkspace: 'workspace', sourceId: 'original-routine', handover: 'ready', issues: [], deliveries: [], completed: 0 };
  const owner = () => {};
  await environment.write('partner', state, owner);
  const createExecutionDirectory = vi.fn(async () => { throw new Error('The routine must be fenced before allocating a directory.'); });
  const runtime = { environment, appendMessage: async () => {}, createExecutionDirectory } satisfies ImportedAutomationRuntime & { createExecutionDirectory: typeof createExecutionDirectory };
  await expect(assertImportedAutomationReady('partner', 'routine', owner, runtime)).rejects.toMatchObject({ code: 'AUTOMATION_READ_NOT_VERIFIED' });
  await expect(prepareImportedAutomation({ id: 'routine', partnerId: 'partner', prompt: 'Check the monitor.' }, 'run',
    new AbortController().signal, owner, runtime)).rejects.toMatchObject({ code: 'AUTOMATION_READ_NOT_VERIFIED' });
  expect(createExecutionDirectory).not.toHaveBeenCalled();
});

it('keeps the approved monitor address on the exact tested URL', async () => {
  const requested: string[] = [];
  const server = createServer((request, response) => { requested.push(request.url ?? ''); response.end('healthy'); });
  await new Promise<void>(listen => server.listen(0, '127.0.0.1', listen));
  try {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture address.');
    const url = importedMonitorUrl(`http://127.0.0.1:${address.port}/health`)!;
    const owner = () => {};
    const authorize: ImportVerificationDeps['authorize'] = async (_session, action, assert, run) => {
      assert();
      expect(action).toMatchObject({ kind: 'http', connection: 'monitor', arguments: { method: 'GET' } });
      return run(new AbortController().signal, assert);
    };
    const approval = await approveImportedMonitor(url, emptyImportedEnvironment(source), 'session', owner, authorize);
    expect(approval).toEqual({ urlHash: importedMonitorHash(url), address: '127.0.0.1' });
    expect(approvedImportedMonitorAddress(url, approval)).toBe(approval.address);
    expect(approvedImportedMonitorAddress(new URL('/other', url), approval)).toBeUndefined();
    expect(requested).toEqual(['/health']);
  } finally { await new Promise<void>(closed => server.close(() => closed())); }
});
