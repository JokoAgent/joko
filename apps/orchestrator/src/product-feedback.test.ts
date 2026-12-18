import { randomUUID } from 'node:crypto';
import { createClient, createRouterTransport } from '@connectrpc/connect';
import { HelpService, ProductFeedbackAction as Action, ProductFeedbackState as State } from '@joko/contracts';
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from '@joko/contracts/desktop-bootstrap';
import { OperationalStore } from '@joko/store';
import { expect, it, vi } from 'vitest';
import { ConnectionManager } from './connection-manager.js';
import { createHelpConnectService } from './help-connect-service.js';
import { ProductFeedbackGithub } from './product-feedback-github.js';
import { ProductFeedbackManager } from './product-feedback.js';

it.each(['accepted', 'lost reply', 'rejected', 'changed account'] as const)('binds the reviewed bytes and original issue receipt (%s)', async outcome => {
  const store = new OperationalStore(':memory:');
  const connections = new ConnectionManager(store), desktopKey = 'f'.repeat(43);
  const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
    defaultDeviceName: 'Feedback Desktop', platform: process.platform, appVersion: '0.1.0', desktopHostAuthKey: desktopKey });
  connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
  const credential = { token: 'fixture-github-account', generation: 1 };
  const githubAccount = { id: 126, login: 'feedback-owner' };
  let liveAccount = githubAccount;
  const requests: { url: string; method: string; payload?: { title: string; body: string } }[] = [];
  const url = 'https://github.com/JokoAgent/joko/issues/81';
  let issue: { number: number; html_url: string; body: string; user: { id: number } } | undefined;
  const fetcher: typeof fetch = vi.fn(async (input, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + credential.token);
    expect(init?.redirect).toBe('error');
    const requestUrl = new URL(String(input));
    const method = init?.method ?? 'GET';
    const payload = typeof init?.body === 'string' ? JSON.parse(init.body) as { title: string; body: string } : undefined;
    requests.push({ url: requestUrl.href, method, payload });
    if (requestUrl.pathname === '/user') return Response.json(liveAccount);
    expect(requestUrl.origin + requestUrl.pathname).toBe('https://api.github.com/repos/JokoAgent/joko/issues');
    if (method === 'POST' && payload) {
      if (outcome === 'rejected') return Response.json({ message: 'Rejected' }, { status: 422 });
      issue = { number: 81, html_url: url, body: payload.body, user: { id: githubAccount.id } };
      if (outcome === 'lost reply') throw new Error('The reply was lost after GitHub accepted the original issue.');
      return Response.json(issue, { status: 201 });
    }
    expect(requestUrl.searchParams.get('creator')).toBe(githubAccount.login);
    return Response.json(issue ? [issue] : []);
  });
  const github = new ProductFeedbackGithub({ readCredential: async () => credential, isCurrent: value => value === credential }, fetcher);
  const createManager = () => new ProductFeedbackManager({ store, github, redact: value => value.replaceAll('exact-private-fixture', '[REDACTED]'),
    diagnostics: () => '{"code":"DIAGNOSTIC_FIXTURE","message":"[REDACTED]"}' });
  const clientFor = (manager: ProductFeedbackManager) => createClient(HelpService, createRouterTransport(router =>
    router.service(HelpService, createHelpConnectService(undefined, undefined, connections, manager))));
  const headers = { authorization: `Bearer ${desktop.authKey}`, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${desktopKey}` };
  const original = { windowId: 'original-feedback-window', draftId: randomUUID() };
  try {
    const client = clientFor(createManager());
    const initial = { ...original, action: Action.REVIEW, title: 'Preview trouble', body: 'From /Users/local-person/project. exact-private-fixture', includeDiagnostics: true };
    await expect(client.manageProductFeedback(initial, { headers: { authorization: headers.authorization } })).rejects.toBeDefined();
    const { draft } = await client.manageProductFeedback(initial, { headers });
    expect(draft).toMatchObject({ state: State.DRAFT, githubLogin: githubAccount.login, title: initial.title });
    expect(draft?.body).toContain('[HOME]/project. [REDACTED]');
    expect(draft?.body).toContain('DIAGNOSTIC_FIXTURE');
    expect(draft?.body).not.toContain('local-person');
    expect(requests.map(row => row.method)).toEqual(['GET']);
    const submission = { ...original, action: Action.SUBMIT, reviewDigest: draft!.reviewDigest };
    await expect(client.manageProductFeedback({ ...submission, reviewDigest: 'another-draft' }, { headers })).rejects.toBeDefined();
    await expect(client.manageProductFeedback({ ...submission, windowId: 'wrong-window' }, { headers })).rejects.toBeDefined();
    await expect(client.manageProductFeedback({ ...submission, body: 'unreviewed replacement' }, { headers })).rejects.toBeDefined();
    if (outcome === 'changed account') {
      liveAccount = { id: 512, login: 'another-user' };
      await expect(client.manageProductFeedback(submission, { headers })).rejects.toThrow('GitHub identity changed');
      expect((await client.manageProductFeedback({ ...original, action: Action.LIST }, { headers })).draft).toBeUndefined();
      expect(requests.every(row => row.method === 'GET')).toBe(true);
      return;
    }
    const published = await client.manageProductFeedback(submission, { headers });
    expect(published.draft?.state).toBe(outcome === 'lost reply' ? State.OUTCOME_UNKNOWN : outcome === 'rejected' ? State.REJECTED : State.SUBMITTED);
    expect(requests.filter(row => row.method === 'POST')).toEqual([{
      url: 'https://api.github.com/repos/JokoAgent/joko/issues', method: 'POST', payload: { title: draft!.title, body: draft!.body }
    }]);

    const restarted = clientFor(createManager()), newWindow = 'reopened-feedback-window';
    const reopened = await restarted.manageProductFeedback({ ...submission, windowId: newWindow }, { headers });
    const expectedUrl = outcome === 'rejected' ? '' : url;
    expect(reopened.draft).toMatchObject({ state: outcome === 'rejected' ? State.REJECTED : State.SUBMITTED, issueUrl: expectedUrl, githubLogin: githubAccount.login });
    expect(requests.filter(row => row.method === 'POST')).toHaveLength(1);
    expect((await restarted.manageProductFeedback({ action: Action.LIST, windowId: newWindow }, { headers })).drafts)
      .toMatchObject([{ draftId: original.draftId, title: draft!.title, body: '', reviewDigest: '', issueUrl: expectedUrl }]);
  } finally { store.close(); }
});
