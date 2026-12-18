// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { ManageProductFeedbackRequestSchema, ManageProductFeedbackResponseSchema, ProductFeedbackAction as Action,
  ProductFeedbackState as State, type ManageProductFeedbackRequest } from '@joko/contracts';
import { expect, it, vi } from 'vitest';
import { ProductFeedbackPage } from './ProductFeedbackPage.js';

it('requires a current review and explicit confirmation, then opens the original recovered issue', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  const requests: ManageProductFeedbackRequest[] = [];
  const url = 'https://github.com/JokoAgent/joko/issues/81';
  const onOpenIssue = vi.fn();
  let review = { draftId: '', title: '', body: '', reviewDigest: '', githubLogin: 'feedback-owner', state: State.DRAFT, issueUrl: '' };
  const bridge = { manage: async (server: string, binary: Uint8Array) => {
    expect(server).toBe('managed-local');
    const request = fromBinary(ManageProductFeedbackRequestSchema, binary);
    requests.push(request);
    if (request.action === Action.LIST) return toBinary(ManageProductFeedbackResponseSchema, create(ManageProductFeedbackResponseSchema));
    if (request.action === Action.REVIEW) {
      review = { ...review, draftId: request.draftId, title: request.title, body: request.body.replace('private-token', '[REDACTED]'),
        reviewDigest: `verified-${request.draftId}`, state: State.DRAFT };
    } else {
      expect(request).toMatchObject({ draftId: review.draftId, reviewDigest: review.reviewDigest, title: '', body: '', includeDiagnostics: false });
      review = review.state === State.DRAFT ? { ...review, state: State.OUTCOME_UNKNOWN } : { ...review, state: State.SUBMITTED, issueUrl: url };
    }
    return toBinary(ManageProductFeedbackResponseSchema, create(ManageProductFeedbackResponseSchema, { draft: review }));
  } };
  const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label);
  const click = async (label: string) => {
    expect(button(label)).toBeDefined();
    await act(async () => button(label)?.click());
  };
  const change = async (tag: 'input' | 'textarea', value: string) => {
    const element = container.querySelector(tag)!;
    const prototype = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  try {
    await act(async () => root.render(<ProductFeedbackPage bridge={bridge} serverId="managed-local" locale="en"
      onClose={vi.fn()} onOpenIssue={onOpenIssue} />));
    await change('input', 'Reporting the original issue');
    await change('textarea', 'Context with private-token');
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);
    await act(async () => checkbox.click());
    expect(button('Submit to GitHub')).toBeUndefined();
    await click('Review feedback');
    expect(requests.at(-1)).toMatchObject({ action: Action.REVIEW, includeDiagnostics: true });
    expect(container.querySelector('textarea')?.value).toBe('Context with [REDACTED]');
    expect(container.textContent).toContain('feedback-owner');

    await click('Back to editor');
    expect(button('Submit to GitHub')).toBeUndefined();
    expect(requests.filter(request => request.action === Action.SUBMIT)).toHaveLength(0);
    await click('Review feedback');
    await change('textarea', 'Corrected description');
    expect(button('Submit to GitHub')).toBeUndefined();
    await click('Review changes');
    const newest = requests.at(-1);
    expect(newest).toMatchObject({ action: Action.REVIEW, body: 'Corrected description', includeDiagnostics: false });
    expect(requests.filter(request => request.action === Action.SUBMIT)).toHaveLength(0);

    await click('Submit to GitHub');
    expect(container.textContent).toContain('Outcome unconfirmed');
    expect(button('Submit to GitHub')).toBeUndefined();
    await click('Check the original issue');
    expect(requests.at(-1)?.draftId).toBe(newest?.draftId);
    await click('Open issue');
    expect(onOpenIssue).toHaveBeenCalledExactlyOnceWith(url);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousEnvironment;
  }
});
