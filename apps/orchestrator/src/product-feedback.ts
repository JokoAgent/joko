import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { ProductFeedbackState as State, type ProductFeedbackDraft } from '@joko/contracts';
import { redactSecrets } from '@joko/core';
import type { ConnectionRecord, OperationalStore } from '@joko/store';
import { redactDiagnosticText } from './diagnostics-bundle.js';
import type { ProductFeedbackGithub } from './product-feedback-github.js';

const DRAFT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const MAX_BODY = 58_000;
const MAX_DRAFTS = 512;
const marker = (id: string) => `<!-- joko-feedback:${id} -->`;
type Draft = Omit<ProductFeedbackDraft, '$typeName' | '$unknown'>;
interface SavedReview {
  readonly format: 1;
  readonly sourceDigest: string;
  readonly windowId: string;
  readonly accountId?: number;
  readonly sourceSessionId?: string;
  readonly attemptedAt?: number;
  readonly draft: Draft;
}
interface Owner { readonly connection: ConnectionRecord; readonly windowId: string; readonly signal: AbortSignal; assertCurrent(): void }

function digest(data: unknown): string { return createHash('sha256').update(JSON.stringify(data)).digest('hex'); }
function draftId(value: string): string {
  if (!DRAFT_ID.test(value)) throw new ConnectError('The feedback draft identity is invalid.', Code.InvalidArgument);
  return value.toLowerCase();
}

/** Durable review and publication receipt. The transport receives only the saved, reviewed text. */
export class ProductFeedbackManager {
  readonly #submissions = new Map<string, Promise<Draft>>();

  constructor(private readonly options: {
    readonly store: OperationalStore;
    readonly github?: Pick<ProductFeedbackGithub, 'account' | 'publish' | 'recover'>;
    readonly redact: (text: string) => string;
    readonly diagnostics: (sourceSessionId?: string) => string;
    readonly now?: () => number;
  }) {}

  async review(owner: Owner, id: string, title: string, body: string, includeDiagnostics: boolean, sourceSessionId?: string): Promise<Draft> {
    id = draftId(id);
    if (!title.trim() || title.length > 256 || !body.trim() || body.length > (includeDiagnostics ? MAX_BODY : 64_000)
      || /[\0\r\n]/u.test(title) || body.includes('\0')) {
      throw new ConnectError('A feedback title and description are required within the displayed limits.', Code.InvalidArgument);
    }
    owner.assertCurrent();
    this.#assertLocalTask(sourceSessionId);
    const sourceDigest = digest([title, body, includeDiagnostics, sourceSessionId]);
    const stored = this.#find(owner, id);
    if (stored) return this.#replayReview(stored, owner, sourceDigest);
    const account = await this.options.github?.account(owner.signal).catch(() => undefined);
    owner.assertCurrent();
    const clean = (text: string) => redactDiagnosticText(redactSecrets(this.options.redact(text)));
    const description = clean(body).replace(/\r\n?/gu, '\n').replace(/<!-- joko-feedback:[^>]*-->/giu, '').trim();
    const diagnostics = includeDiagnostics ? `\n\n## Diagnostics\n\n\`\`\`json\n${this.options.diagnostics(sourceSessionId)}\n\`\`\`` : '';
    const reviewedBody = `${description}${diagnostics}\n\n${marker(id)}`;
    const reviewedTitle = clean(title).trim();
    if (!reviewedTitle || reviewedTitle.length > 256 || !description || reviewedBody.length > 64_000) {
      throw new ConnectError('The reviewed feedback exceeds the allowed size.', Code.InvalidArgument);
    }
    const { store } = this.options;
    return store.transaction(() => {
      owner.assertCurrent();
      const current = this.#find(owner, id);
      if (current) return this.#replayReview(current, owner, sourceDigest);
      if (this.#entries(owner).length >= MAX_DRAFTS) throw new ConnectError('Feedback draft storage reached its limit.', Code.ResourceExhausted);
      const accountId = account?.id;
      const reviewDigest = digest([id, owner.connection.deviceId, owner.windowId, accountId, reviewedTitle, reviewedBody]);
      const draft: Draft = { draftId: id, title: reviewedTitle, body: reviewedBody, reviewDigest, state: State.DRAFT,
        githubLogin: account?.login ?? '', issueUrl: '' };
      this.#assertLocalTask(sourceSessionId);
      this.#save(owner, { format: 1, sourceDigest, windowId: owner.windowId, accountId, sourceSessionId, draft });
      return draft;
    });
  }

  async submit(owner: Owner, id: string, reviewDigest: string): Promise<Draft> {
    id = draftId(id);
    owner.assertCurrent();
    const reviewed = this.#find(owner, id);
    if (!reviewed || reviewed.draft.state === State.DRAFT && reviewed.windowId !== owner.windowId
      || reviewed.draft.reviewDigest !== reviewDigest || reviewed.accountId === undefined) {
      throw new ConnectError('Review the exact feedback and GitHub identity in this window before submitting.', Code.FailedPrecondition);
    }
    if (reviewed.draft.state === State.SUBMITTED || reviewed.draft.state === State.REJECTED) return reviewed.draft;
    const key = `${owner.connection.deviceId}:${id}`;
    let flight = this.#submissions.get(key);
    if (!flight) {
      flight = this.#publish(owner, reviewed).finally(() => this.#submissions.delete(key));
      this.#submissions.set(key, flight);
    }
    const result = await flight;
    owner.assertCurrent();
    return result;
  }

  async list(owner: Owner, id?: string): Promise<{ draft?: Draft; drafts?: Draft[] }> {
    owner.assertCurrent();
    const account = await this.options.github?.account(owner.signal).catch(() => undefined);
    owner.assertCurrent();
    const visible = (record: SavedReview) => !account || record.accountId === undefined || record.accountId === account.id;
    if (id) {
      const record = this.#find(owner, draftId(id));
      return { draft: record && visible(record) ? record.draft : undefined };
    }
    return { drafts: this.#entries(owner).filter(record => visible(record)).slice(0, 100).map(record => ({ ...record.draft, body: '', reviewDigest: '' })) };
  }

  async #publish(owner: Owner, review: SavedReview): Promise<Draft> {
    const { github, store } = this.options;
    if (!github) throw new ConnectError('The local GitHub account is unavailable.', Code.Unavailable);
    const { connection } = owner;
    const { draft } = review;
    const account = await github.account(owner.signal);
    owner.assertCurrent();
    if (!account || account.id !== review.accountId || account.login !== draft.githubLogin) {
      throw new ConnectError('The GitHub identity changed. Review the feedback again.', Code.FailedPrecondition);
    }
    if (review.attemptedAt !== undefined) {
      const issueUrl = await github.recover(account, marker(draft.draftId), review.attemptedAt - 60_000, owner.signal).catch(() => undefined);
      owner.assertCurrent();
      if (!issueUrl) return draft;
      const recovered = { ...draft, state: State.SUBMITTED, issueUrl };
      this.#save(owner, { ...review, draft: recovered });
      return recovered;
    }

    const attempt: SavedReview = { ...review, attemptedAt: this.options.now?.() ?? Date.now(), draft: { ...draft, state: State.OUTCOME_UNKNOWN } };
    const operationId = 'product-feedback:' + draft.draftId;
    const claim = store.claimAuthorizedDeferredEffectOperation<Draft>(connection.id, connection.authKeyDigest,
      { id: operationId, kind: 'submit_product_feedback', body: { draftId: draft.draftId, reviewDigest: draft.reviewDigest } }, () => {
        owner.assertCurrent();
        this.#assertLocalTask(review.sourceSessionId);
        this.#save(owner, attempt);
      });
    if (!claim.claimed) return claim.value ?? attempt.draft;
    const result = await github.publish(account, draft.title, draft.body, marker(draft.draftId), owner.signal).catch(() => ({ kind: 'unknown' } as const));
    if (result.kind === 'unknown') return attempt.draft;
    const published = { ...draft, state: result.kind === 'published' ? State.SUBMITTED : State.REJECTED,
      issueUrl: result.kind === 'published' ? result.issueUrl : '' };
    return store.completeAuthorizedDeferredEffectOperation(connection.id, connection.authKeyDigest, operationId, claim.operation.bodyHash, () => {
      this.#save(owner, { ...attempt, draft: published });
      return published;
    }).value;
  }

  #replayReview(stored: SavedReview, owner: Owner, sourceDigest: string): Draft {
    if (stored.sourceDigest !== sourceDigest || stored.windowId !== owner.windowId) {
      throw new ConnectError('Review changed feedback in a new draft.', Code.AlreadyExists);
    }
    return stored.draft;
  }

  #scope(owner: Owner): string { return 'product-feedback:' + owner.connection.deviceId; }
  #assertLocalTask(id?: string): void {
    if (!id) return;
    const task = this.options.store.findSession(id)?.descriptor;
    if (!task || task.remoteWorkspace || task.archived) {
      throw new ConnectError('The original local task is unavailable.', Code.FailedPrecondition);
    }
  }
  #find(owner: Owner, id: string): SavedReview | undefined {
    return this.options.store.findSetting<SavedReview>('service', this.#scope(owner), id)?.value;
  }
  #entries(owner: Owner): SavedReview[] {
    return this.options.store.listSettingsByKeyPrefix('service', this.#scope(owner), '')
      .sort((left, right) => right.updatedAt - left.updatedAt).map(row => row.value as SavedReview);
  }
  #save(owner: Owner, record: SavedReview): void {
    this.options.store.setSetting('service', this.#scope(owner), record.draft.draftId, record);
  }
}
