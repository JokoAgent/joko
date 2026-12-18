import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { create, fromBinary, toBinary, type MessageInitShape } from '@bufbuild/protobuf';
import { ManageProductFeedbackRequestSchema, ManageProductFeedbackResponseSchema, ProductFeedbackAction as Action,
  ProductFeedbackState as State, type ProductFeedbackDraft } from '@joko/contracts';
import { Button, CheckboxControl } from './ui.js';
import './product-feedback.css';

const en = {
  feedback: 'Product feedback', issues: 'My issues', title: 'Title', body: 'Description', diagnostics: 'Include recent diagnostics', taskDiagnostics: 'Include this task’s diagnostics',
  review: 'Review feedback', reviewAgain: 'Review changes', reviewed: 'Review before publishing', back: 'Back to tasks',
  cancel: 'Back to editor', submit: 'Submit to GitHub', signedIn: 'GitHub account', signIn: 'Sign in with GitHub CLI on this computer and review the draft again.',
  open: 'Open issue', empty: 'No feedback saved yet.', draft: 'Draft', submitted: 'Submitted', unknown: 'Outcome unconfirmed',
  rejected: 'GitHub rejected the submission', check: 'Check the original issue', failed: 'Feedback could not be loaded or saved. Try again.',
  public: 'The reviewed title and description will be public on GitHub.', checking: 'Checking…', loading: 'Loading…',
  unavailable: 'Connect to this computer’s managed Joko service to review feedback and see its issues.'
};
const zh: typeof en = {
  feedback: '产品反馈', issues: '我的问题', title: '标题', body: '说明', diagnostics: '附上近期诊断', taskDiagnostics: '附上此任务的诊断',
  review: '预览反馈', reviewAgain: '预览修改', reviewed: '确认发布内容', back: '返回任务',
  cancel: '返回编辑', submit: '提交到 GitHub', signedIn: 'GitHub 账号', signIn: '请在此电脑通过 GitHub CLI 登录，再重新预览草稿。',
  open: '打开问题', empty: '暂无已保存的反馈。', draft: '草稿', submitted: '已提交', unknown: '结果未确认',
  rejected: 'GitHub 拒绝了此次提交', check: '查询原问题', failed: '无法读取或保存反馈，请重试。',
  public: '预览中的标题和说明将公开发布到 GitHub。', checking: '正在查询…', loading: '正在加载…',
  unavailable: '连接此电脑的受管 Joko 服务后可预览反馈并查看我的问题。'
};

type FeedbackBridge = { manage(serverId: string, bytes: Uint8Array): Promise<Uint8Array> };
type Request = MessageInitShape<typeof ManageProductFeedbackRequestSchema>;

export function ProductFeedbackPage({ bridge, serverId, sourceSessionId, locale, onClose, onOpenIssue }: {
  readonly bridge?: FeedbackBridge; readonly serverId?: string; readonly locale: string;
  readonly sourceSessionId?: string;
  readonly onClose: () => void; readonly onOpenIssue: (url: string) => void;
}): JSX.Element {
  const text = locale === 'zh-CN' ? zh : en;
  const [title, setTitle] = useState(''), [body, setBody] = useState(''), [diagnostics, setDiagnostics] = useState(false);
  const [review, setReview] = useState<ProductFeedbackDraft>();
  const [reviewedHere, setReviewedHere] = useState(false);
  const [drafts, setDrafts] = useState<ProductFeedbackDraft[]>([]);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const incarnation = useRef(0), locked = useRef(false);
  const previewRequest = useRef<{ key: string; id: string } | undefined>(undefined);
  const request = useCallback(async (input: Request) => {
    if (!bridge || !serverId) throw new Error('Product feedback is unavailable.');
    const reply = await bridge.manage(serverId, toBinary(ManageProductFeedbackRequestSchema, create(ManageProductFeedbackRequestSchema, input)));
    return fromBinary(ManageProductFeedbackResponseSchema, reply);
  }, [bridge, serverId]);

  useEffect(() => {
    const current = ++incarnation.current;
    if (!bridge || !serverId) { setLoading(false); return; }
    void request({ action: Action.LIST }).then(result => { if (incarnation.current === current) setDrafts(result.drafts); })
      .catch(() => { if (incarnation.current === current) setError(true); })
      .finally(() => { if (incarnation.current === current) setLoading(false); });
    return () => { incarnation.current++; };
  }, [bridge, request, serverId]);

  const updateReview = (record: ProductFeedbackDraft, inWindow: boolean) => {
    setReview(record); setReviewedHere(inWindow); setTitle(record.title); setBody(record.body); setDiagnostics(false);
    setDrafts(previous => [record, ...previous.filter(draft => draft.draftId !== record.draftId)]);
  };
  const perform = async (input: Request, inWindow: boolean) => {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError(false);
    const current = incarnation.current;
    try {
      const { draft } = await request(input);
      if (incarnation.current !== current) return;
      if (!draft) throw new Error('The saved feedback is unavailable.');
      if (input.action === Action.REVIEW) previewRequest.current = undefined;
      updateReview(draft, inWindow);
    } catch { if (incarnation.current === current) setError(true); }
    finally { locked.current = false; if (incarnation.current === current) setBusy(false); }
  };
  const preview = () => {
    const key = JSON.stringify([title, body, diagnostics, sourceSessionId]);
    const pending = previewRequest.current?.key === key ? previewRequest.current : { key, id: crypto.randomUUID() };
    previewRequest.current = pending;
    void perform({ action: Action.REVIEW, draftId: pending.id, title, body, includeDiagnostics: diagnostics, sourceSessionId }, true);
  };
  const submit = () => {
    if (!review) return;
    void perform({ action: Action.SUBMIT, draftId: review.draftId, reviewDigest: review.reviewDigest }, reviewedHere);
  };
  const edited = !!review && (review.title !== title || review.body !== body);
  const needsReview = !review || edited || !reviewedHere;
  const canEdit = !review || review.state === State.DRAFT || review.state === State.REJECTED;
  const status = (state: State) => state === State.SUBMITTED ? text.submitted : state === State.OUTCOME_UNKNOWN ? text.unknown
    : state === State.REJECTED ? text.rejected : text.draft;
  return <section className="product-feedback-page">
    <header className="product-feedback-page__header"><h1>{text.feedback}</h1><Button onClick={onClose}>{text.back}</Button></header>
    {!bridge || !serverId ? <p role="status">{text.unavailable}</p> : <div className="product-feedback-page__columns">
      <section className="settings-card product-feedback-page__card">
        {review && <p role="status">{review.state === State.DRAFT ? (reviewedHere ? text.reviewed : text.draft) : status(review.state)}</p>}
        <label>{text.title}<input value={title} maxLength={256} disabled={busy || !canEdit} onChange={event => setTitle(event.target.value)} /></label>
        <label>{text.body}<textarea value={body} maxLength={64_000} disabled={busy || !canEdit} onChange={event => setBody(event.target.value)} rows={13} /></label>
        {!review && <label className="product-feedback-page__diagnostics"><CheckboxControl checked={diagnostics} onChange={event => setDiagnostics(event.target.checked)} />{sourceSessionId ? text.taskDiagnostics : text.diagnostics}</label>}
        {review && <p>{review.githubLogin ? `${text.signedIn} · ${review.githubLogin}` : text.signIn}</p>}
        {review?.state === State.DRAFT && <p>{text.public}</p>}
        {error && <p role="alert">{text.failed}</p>}
        <div className="product-feedback-page__actions">
          {canEdit && (needsReview || review?.state === State.REJECTED || !review?.githubLogin) &&
            <Button tone="primary" disabled={busy || !title.trim() || !body.trim()} onClick={preview}>{review ? text.reviewAgain : text.review}</Button>}
          {review?.state === State.DRAFT && !needsReview && !!review.githubLogin && <Button tone="primary" disabled={busy} onClick={submit}>{text.submit}</Button>}
          {review?.state === State.OUTCOME_UNKNOWN && <Button disabled={busy} onClick={submit}>{busy ? text.checking : text.check}</Button>}
          {review?.issueUrl && <Button onClick={() => onOpenIssue(review.issueUrl)}>{text.open}</Button>}
          {review && <Button disabled={busy} onClick={() => { setReview(undefined); setReviewedHere(false); previewRequest.current = undefined; }}>{text.cancel}</Button>}
        </div>
      </section>
      <section className="settings-card product-feedback-page__card" aria-label={text.issues}>
        <h2>{text.issues}</h2>
        {loading ? <p role="status">{text.loading}</p> : drafts.length === 0 ? <p>{text.empty}</p> : <ul>
          {drafts.map(item => <li key={item.draftId}><Button disabled={busy} onClick={() => void perform({ action: Action.LIST, draftId: item.draftId }, false)}>{item.title}</Button>
            <span>{status(item.state)}</span></li>)}
        </ul>}
      </section>
    </div>}
  </section>;
}
