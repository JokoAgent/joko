import { describe, expect, it } from 'vitest';
import type { InputHandoffSnapshot } from '@joko/contracts';
import { isHumanDesktopInputActive } from '../input-ownership.js';
import type { HandoffDriver } from '../driver.js';
import { InputHandoffSession, type HandoffResult } from '../session.js';
import type { NativeActRequest, NativeAxNode } from '../types.js';

const node = (ref: string, role: string, extra: Partial<NativeAxNode> = {}): NativeAxNode => ({
  ref, role, depth: 1, fp: `${role}|${extra.title ?? ''}`, enabled: true, frame: [10, 10, 100, 20], ...extra,
});

/** A sign-in page in a browser whose address can change under the card. */
function loginPage(commandLine = '', passwordError?: string) {
  let url = 'https://login.example.com/signin';
  let form = true;
  const acts: Array<NativeActRequest & { humanActive: boolean }> = [];
  const browser = { pid: 20, app: 'Google Chrome', bundleId: 'com.google.Chrome' };
  const driver: HandoffDriver = {
    permission: async () => 'granted',
    requestPermission: async () => undefined,
    windows: async () => ({
      frontmost: 20,
      apps: [{ ...browser, windows: [{ index: 0, title: 'Sign in', frame: [0, 0, 800, 600], focused: true, minimized: false }] }],
    }),
    snapshot: async () => ({
      ...browser, frontmost: true, window: { index: 0, title: 'Sign in', frame: [0, 0, 800, 600] },
      nodes: [
        node('0', 'AXWebArea', { url, frame: [0, 0, 800, 600] }),
        ...(form
          ? [
              node('0.0', 'AXTextField', { title: 'Email' }),
              node('0.1', 'AXTextField', { title: 'Password', subrole: 'AXSecureTextField', secure: true }),
            ]
          : [node('0.3', 'AXStaticText', { value: 'Choose an account' })]),
        node('0.2', 'AXButton', { title: 'Sign in' }),
      ],
    }),
    commandLine: async () => commandLine,
    act: async (request) => {
      acts.push({ ...request, humanActive: isHumanDesktopInputActive() });
      if (request.kind === 'text' && request.ref === '0.1' && passwordError) return { error: passwordError };
      return { ok: true };
    },
  };
  return { driver, acts, navigate: (next: string, keepForm = true) => { url = next; form = keepForm; } };
}

function start(driver: HandoffDriver, onSecretEntered?: (target: { pid: number; url?: string }) => void) {
  const published: InputHandoffSnapshot[] = [];
  const finished: HandoffResult[] = [];
  let clock = 0;
  const session = new InputHandoffSession({
    requestId: 'req1', purpose: 'Sign in', target: { app: 'Google Chrome' }, timeoutMs: 600_000, hostPid: 1,
    remoteInput: true, driver, publish: (s) => published.push(s), finish: (result) => finished.push(result),
    now: () => clock, sleep: async (ms) => { clock += ms; }, finishingDelayMs: 60_000, settleTimeoutMs: 2000,
    ...(onSecretEntered ? { onSecretEntered } : {}),
  });
  return { session, finished, latest: () => published[published.length - 1]! };
}

function answer(step: InputHandoffSnapshot) {
  const [email, password] = step.controls.filter((c) => c.kind === 'text');
  return {
    expectedRevision: step.revision,
    values: { [email!.id]: 'someone@example.test', [password!.id]: 'synthetic-pass' },
    action: { kind: 'submit' as const },
  };
}

describe('代输入 secrets', () => {
  it('types while holding the desktop, so the agent cannot act in between', async () => {
    const page = loginPage();
    const { session, latest } = start(page.driver);
    await session.start();
    await session.submit(answer(latest()));
    expect(page.acts.length).toBeGreaterThan(0);
    expect(page.acts.every((act) => act.humanActive)).toBe(true);
    expect(isHumanDesktopInputActive()).toBe(false);
  });

  it('fills nothing when the page changed after the owner saw it', async () => {
    const page = loginPage();
    const { session, latest } = start(page.driver);
    await session.start();
    const step = latest();
    page.navigate('https://login.example.net/signin');
    await session.submit(answer(step));
    expect(page.acts.filter((act) => act.kind === 'text')).toEqual([]);
    expect(latest()).toMatchObject({ phase: 'ready', failure: 'origin_changed', source: { origin: 'https://login.example.net' } });
  });

  it.each([
    { when: 'after entering the earlier field', ref: '0.0', stale: false, requestedFields: ['0.0'] },
    { when: 'while refreshing a stale password control', ref: '0.1', stale: true, requestedFields: ['0.0', '0.1'] },
    { when: 'after typing the password and before submitting', ref: '0.1', stale: false, requestedFields: ['0.0', '0.1'] },
  ])('stops at a same-origin page replacement $when', async ({ ref, stale, requestedFields }) => {
    const page = loginPage();
    const act = page.driver.act;
    page.driver.act = async request => {
      const result = await act(request);
      if (request.kind !== 'text' || request.ref !== ref) return result;
      page.navigate('https://login.example.com/another-form');
      return stale ? { error: 'stale' } : result;
    };
    const { session, latest } = start(page.driver);
    await session.start();
    await session.submit(answer(latest()));

    expect(page.acts.map(({ kind, ref }) => [kind, ref])).toEqual(requestedFields.map(field => ['text', field]));
    expect(latest()).toMatchObject({ phase: 'ready', failure: 'origin_changed', source: { origin: 'https://login.example.com' } });
  });

  it.each([true, false])('checks the original field protection on a stale control retry (still protected: %s)', async (stillProtected) => {
    const page = loginPage();
    const snapshot = page.driver.snapshot;
    const act = page.driver.act;
    let replaced = false;
    page.driver.snapshot = async (...args) => {
      const current = await snapshot(...args);
      if ('error' in current) return current;
      return { ...current, nodes: current.nodes.map(node => node.ref === '0.1'
        ? { ...node, subrole: 'AXStandardTextField', ref: replaced ? '0.4' : node.ref, secure: !replaced || stillProtected }
        : node) };
    };
    page.driver.act = async request => {
      const result = await act(request);
      if (request.kind !== 'text' || request.ref !== '0.1' || replaced) return result;
      replaced = true;
      return { error: 'stale' };
    };
    const { session, latest } = start(page.driver);
    await session.start();
    await session.submit(answer(latest()));

    const expected = ['text:0.0', 'text:0.1'];
    if (stillProtected) expected.push('text:0.4', 'press:0.2');
    expect(page.acts.map(({ kind, ref }) => `${kind}:${ref}`)).toEqual(expected);
    if (!stillProtected) expect(latest()).toMatchObject({ phase: 'ready', failure: 'action_failed' });
  });

  it('ends as a changed page, not as nothing to fill, when the new page asks for nothing', async () => {
    const page = loginPage();
    const { session, finished, latest } = start(page.driver);
    await session.start();
    const step = latest();
    page.navigate('https://login.example.net/choose', false);
    await session.submit(answer(step));
    expect(page.acts.filter((act) => act.kind === 'text')).toEqual([]);
    expect(finished[0]).toMatchObject({ status: 'failed', failure: 'origin_changed' });
  });

  it('reports a secret typed into a browser the agent drives', async () => {
    const entered: Array<{ pid: number; url?: string }> = [];
    const page = loginPage('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222');
    const { session, latest } = start(page.driver, (target) => entered.push(target));
    await session.start();
    await session.submit(answer(latest()));
    expect(entered).toEqual([{ pid: 20, url: 'https://login.example.com/signin' }]);

    const ownChrome = loginPage();
    const own: unknown[] = [];
    const second = start(ownChrome.driver, (target) => own.push(target));
    await second.session.start();
    await second.session.submit(answer(second.latest()));
    expect(own).toEqual([]);
  });

  it.each([
    { error: 'focus_lost', typed: true },
    { error: 'verify_failed', typed: true },
    { error: 'focus_failed', typed: false },
  ])('tracks possible secret delivery after $error without submitting the form', async ({ error, typed }) => {
    const entered: Array<{ pid: number; url?: string }> = [];
    const page = loginPage('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222', error);
    const { session, latest } = start(page.driver, (target) => entered.push(target));
    await session.start();
    await session.submit(answer(latest()));

    expect(page.acts.map(act => act.kind)).toEqual(['text', 'text']);
    expect(entered).toEqual(typed ? [{ pid: 20, url: 'https://login.example.com/signin' }] : []);
    expect(latest()).toMatchObject({ phase: 'ready', failure: 'action_failed' });
  });
});
