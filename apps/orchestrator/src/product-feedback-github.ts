import type { GhCliCredentialLease, GhCliTokenSource } from '@joko/code-host';

const REPOSITORY = 'JokoAgent/joko';
const ISSUE_API = 'https://api.github.com/repos/' + REPOSITORY + '/issues';
const ISSUE_URL = 'https://github.com/' + REPOSITORY + '/issues/';

export interface ProductFeedbackAccount {
  readonly id: number;
  readonly login: string;
  readonly credential: GhCliCredentialLease;
}
export type ProductFeedbackPublication = { readonly kind: 'published'; readonly issueUrl: string }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'unknown' };

function detail(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function receipt(value: unknown, account: ProductFeedbackAccount, marker: string): string | undefined {
  const issue = detail(value), author = detail(issue?.user);
  if (!issue || issue.pull_request !== undefined || author?.id !== account.id || typeof issue.number !== 'number'
    || !Number.isSafeInteger(issue.number) || issue.number < 1 || typeof issue.body !== 'string' || !issue.body.trimEnd().endsWith(marker)) return;
  const expected = ISSUE_URL + issue.number;
  return typeof issue.html_url === 'string' && issue.html_url.toLowerCase() === expected.toLowerCase() ? expected : undefined;
}

export class ProductFeedbackGithub {
  constructor(private readonly credentials: Pick<GhCliTokenSource, 'readCredential' | 'isCurrent'>,
    private readonly fetch: typeof globalThis.fetch) {}

  async account(signal: AbortSignal): Promise<ProductFeedbackAccount | undefined> {
    const credential = await this.credentials.readCredential();
    signal.throwIfAborted();
    if (!credential || !this.credentials.isCurrent(credential)) return;
    const response = await this.request('https://api.github.com/user', credential, signal);
    if (!response.ok) return;
    const account = detail(await response.json());
    signal.throwIfAborted();
    if (!this.credentials.isCurrent(credential) || typeof account?.id !== 'number' || !Number.isSafeInteger(account.id) || account.id < 1
      || typeof account.login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/iu.test(account.login)) return;
    return { id: account.id, login: account.login, credential };
  }

  async publish(account: ProductFeedbackAccount, title: string, body: string, marker: string, signal: AbortSignal): Promise<ProductFeedbackPublication> {
    signal.throwIfAborted();
    if (!this.credentials.isCurrent(account.credential)) return { kind: 'rejected' };
    const response = await this.request(ISSUE_API, account.credential, signal, { title, body });
    if ([400, 401, 403, 404, 410, 422, 429].includes(response.status)) return { kind: 'rejected' };
    if (response.status !== 201) return { kind: 'unknown' };
    const issueUrl = receipt(await response.json(), account, marker);
    return issueUrl ? { kind: 'published', issueUrl } : { kind: 'unknown' };
  }

  async recover(account: ProductFeedbackAccount, marker: string, since: number, signal: AbortSignal): Promise<string | undefined> {
    for (let page = 1; page <= 3; page++) {
      signal.throwIfAborted();
      if (!this.credentials.isCurrent(account.credential)) return;
      const url = new URL(ISSUE_API);
      url.search = new URLSearchParams({ creator: account.login, state: 'all', since: new Date(since).toISOString(), per_page: '50', page: String(page) }).toString();
      const response = await this.request(url.href, account.credential, signal);
      if (!response.ok) return;
      const results: unknown = await response.json();
      if (!Array.isArray(results)) return;
      for (const result of results) {
        const found = receipt(result, account, marker);
        if (found) return found;
      }
      if (results.length < 50) return;
    }
  }

  private request(url: string, credential: GhCliCredentialLease, signal: AbortSignal, issue?: { title: string; body: string }): Promise<Response> {
    return this.fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'error', credentials: 'omit',
      headers: { authorization: 'Bearer ' + credential.token, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
        'user-agent': 'Joko', ...(issue ? { 'content-type': 'application/json' } : {}) },
      ...(issue ? { method: 'POST', body: JSON.stringify(issue) } : {}) });
  }
}
