import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DISPATCH_LABEL_LIMIT, dispatchLabel, replyAccessBlockKind, replyAccessCopy, workerDispatchCopy, workerDispatchRows,
  type ReplyAccessBlockKind, type WorkerDispatchApi, type WorkerDispatchMessage, type WorkerDispatchReceipt,
  type WorkerDispatchReplyAccessApi } from "@joko/contracts";
import type { TimelineItemView } from "../model.js";
import "./worker-dispatches.css";

interface ReplyAccessPrompt {
  readonly deviceId: string;
  readonly delivered: boolean;
  readonly initialBlock: ReplyAccessBlockKind;
}

export function useWorkerDispatches(api: WorkerDispatchApi | undefined, items: readonly TimelineItemView[],
  finalIds: ReadonlySet<string>, active: boolean) {
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof workerDispatchRows>>>();
  const owner = api?.ownerKey;
  const query = JSON.stringify(items.flatMap(item => item.kind === "assistant" && finalIds.has(item.id)
    && item.dispatchAttemptId && item.runId && item.text?.trim() ? [[item.id, item.runId, item.dispatchAttemptId]] : []));
  const current = useRef(api); current.current = api;
  useEffect(() => {
    const source = current.current;
    if (!source || query === "[]") { setLoaded(undefined); return; }
    const abort = new AbortController();
    void workerDispatchRows(source, JSON.parse(query) as WorkerDispatchMessage[], abort.signal).then(result => {
      if (!abort.signal.aborted) setLoaded(result);
    }).catch(() => { if (!abort.signal.aborted) setLoaded(undefined); });
    return () => abort.abort();
  }, [owner, query, active]);
  return owner && loaded?.owner === owner ? loaded : undefined;
}

function ReplyAccessNotice({ prompt, access, deviceName, zh, granted, onPendingChange, onGranted }: {
  readonly prompt: ReplyAccessPrompt;
  readonly access: WorkerDispatchReplyAccessApi;
  readonly deviceName?: string;
  readonly zh: boolean;
  readonly granted: boolean;
  readonly onPendingChange: (deviceId: string, active: boolean) => void;
  readonly onGranted: (deviceId: string) => void;
}) {
  const copy = replyAccessCopy(zh);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const live = access.currentBlock(prompt.deviceId);
  const block: ReplyAccessBlockKind | null = granted
    ? null
    : pending
      ? (live ?? prompt.initialBlock)
      : live === undefined
        ? prompt.initialBlock
        : live;
  if (!block && !granted) return null;
  const grant = async () => {
    if (!block || pending || !access.canRecover) return;
    setPending(true);
    onPendingChange(prompt.deviceId, true);
    setError(false);
    try {
      if (block === "remote-control") await access.allowRemoteControl();
      else await access.restoreController(prompt.deviceId);
      onGranted(prompt.deviceId);
    } catch {
      setError(true);
    } finally {
      setPending(false);
      onPendingChange(prompt.deviceId, false);
    }
  };
  const message = block === "remote-control"
    ? (prompt.delivered ? copy.offSent : copy.offNotSent)
    : block === "controller-revoked"
      ? (prompt.delivered ? copy.revokedSent : copy.revokedNotSent)
      : (prompt.delivered ? copy.grantedSent : copy.grantedNotSent);
  return <div className="worker-dispatches__reply-access" data-testid="reply-access-notice" data-block={block ?? "granted"}>
    <span role="status" className="worker-dispatches__reply-access-text">
      {deviceName ? <strong>{deviceName}: </strong> : null}
      {message}
    </span>
    {block && access.canRecover && (
      <button type="button" className="worker-dispatches__reply-access-cta" disabled={pending} onClick={() => { void grant(); }}>
        {block === "remote-control" ? copy.allow : copy.restore}
      </button>
    )}
    {error && <span role="alert" className="worker-dispatches__reply-access-error">{copy.failed}</span>}
  </div>;
}

function ReplyAccessNotices({ rows, access, zh }: {
  readonly rows: readonly WorkerDispatchReceipt[];
  readonly access?: WorkerDispatchReplyAccessApi;
  readonly zh: boolean;
}) {
  const [grantedPrompts, setGrantedPrompts] = useState<Readonly<Record<string, ReplyAccessPrompt>>>({});
  const [pendingPrompts, setPendingPrompts] = useState<Readonly<Record<string, ReplyAccessPrompt>>>({});
  if (!access) return null;
  const byDevice = new Map<string, ReplyAccessPrompt>();
  for (const row of rows) {
    if (!row.deviceId) continue;
    const live = access.currentBlock(row.deviceId);
    const receiptBlock = replyAccessBlockKind(row.replyAccessBlock);
    const effective = live === undefined ? receiptBlock : live;
    const remembered = grantedPrompts[row.deviceId] ?? pendingPrompts[row.deviceId];
    if (!effective && !remembered) continue;
    const existing = byDevice.get(row.deviceId);
    const delivered = row.delivered;
    if (!existing || (!delivered && existing.delivered)) {
      byDevice.set(row.deviceId, {
        deviceId: row.deviceId,
        delivered,
        initialBlock: effective ?? remembered!.initialBlock,
      });
    }
  }
  const prompts = [...byDevice.values()];
  if (prompts.length === 0) return null;
  const globalRemoteControlOff = prompts.some(prompt => {
    const live = access.currentBlock(prompt.deviceId);
    return !grantedPrompts[prompt.deviceId]
      && (live === undefined ? prompt.initialBlock : (pendingPrompts[prompt.deviceId] ? (live ?? prompt.initialBlock) : live)) === "remote-control";
  });
  const visible = globalRemoteControlOff
    ? [prompts.find(prompt => !prompt.delivered) ?? prompts[0]!]
    : prompts;
  return <>
    {visible.map(prompt => (
      <ReplyAccessNotice
        key={prompt.deviceId}
        prompt={prompt}
        access={access}
        zh={zh}
        granted={Boolean(grantedPrompts[prompt.deviceId])}
        onPendingChange={(deviceId, active) => setPendingPrompts(previous => {
          if (active) return { ...previous, [deviceId]: prompt };
          if (!(deviceId in previous)) return previous;
          const next = { ...previous };
          delete next[deviceId];
          return next;
        })}
        onGranted={deviceId => setGrantedPrompts(previous => ({ ...previous, [deviceId]: prompt }))}
        deviceName={!globalRemoteControlOff && visible.length > 1
          ? (access.deviceName(prompt.deviceId) ?? prompt.deviceId.slice(0, 8))
          : undefined}
      />
    ))}
  </>;
}

export function WorkerDispatchFooter({ api, rows, zh, onOpen }: { api: WorkerDispatchApi; rows: readonly WorkerDispatchReceipt[];
  zh: boolean; onOpen: (sessionId: string) => void }) {
  const [expanded, setExpanded] = useState(false), [detail, setDetail] = useState<string>();
  const request = useRef<AbortController | undefined>(undefined);
  useLayoutEffect(() => () => request.current?.abort(), [api.ownerKey, rows]);
  const copy = workerDispatchCopy(zh);
  const open = async (receipt: WorkerDispatchReceipt) => {
    request.current?.abort();
    const abort = new AbortController(); request.current = abort; setDetail(undefined);
    try {
      const target = await api.resolveDispatch(receipt, abort.signal);
      if (abort.signal.aborted) return;
      if ("sessionId" in target) {
        if (!receipt.deviceId && target.sessionId === receipt.workerSessionId) onOpen(target.sessionId);
      } else if (receipt.deviceId && target.reachable && target.jump
        && target.jump.sessionId === receipt.workerSessionId && api.openPaired) {
        try {
          await api.openPaired(target.jump, abort.signal);
        } catch {
          if (!abort.signal.aborted) {
            setDetail([receipt.label, target.role, target.deviceName, target.reachable ? copy.online : copy.offline].join(" · "));
          }
        }
      } else setDetail([receipt.label, target.role, target.deviceName, target.reachable ? copy.online : copy.offline].join(" · "));
    } catch { if (!abort.signal.aborted) setDetail(copy.failed); }
  };
  return <div className="worker-dispatches">
    <span>{copy.assigned}</span>
    {(expanded ? rows : rows.slice(0, DISPATCH_LABEL_LIMIT)).map(row => <button key={row.workerId} type="button" dir="auto"
      title={row.label} aria-label={row.label} onClick={() => void open(row)}>{dispatchLabel(row.label)}</button>)}
    {rows.length > DISPATCH_LABEL_LIMIT && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? copy.less : copy.more + " (" + rows.length + ")"}</button>}
    {detail && <span role="status">{detail}</span>}
    <ReplyAccessNotices rows={rows} access={api.replyAccess} zh={zh} />
  </div>;
}
