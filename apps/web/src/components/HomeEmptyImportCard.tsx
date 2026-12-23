import { useEffect, useId, useRef, useState } from "react";
import type { JSX } from "react";
import { Download, X } from "lucide-react";
import type { ExternalSessionImportClient } from "@joko/connection-transport";
import type { ExternalSessionImportCandidate, ExternalSessionImportJob } from "@joko/contracts";
import { Button, IconButton, formatRelativeTime } from "./ui.js";

const RECENT_LIMIT = 3;

export function HomeEmptyImportCard({ ownerId, locale, hasTasks, getClient, onOpenImport }: {
  readonly ownerId: string;
  readonly locale: string;
  readonly hasTasks: boolean;
  readonly getClient: (signal?: AbortSignal) => ExternalSessionImportClient | undefined;
  readonly onOpenImport: (jobId?: string) => void;
}): JSX.Element | null {
  const heading = useId();
  const storageKey = `joko.homeEmptyImport.dismissed.${ownerId}`;
  const [dismissed, setDismissed] = useState(() => {
    try { return window.localStorage.getItem(storageKey) === "1"; }
    catch { return false; }
  });
  const [candidates, setCandidates] = useState<readonly ExternalSessionImportCandidate[]>([]);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState(false);
  const startRequest = useRef<AbortController | undefined>(undefined);
  const zh = locale === "zh-CN";

  function rememberDismissed(): void {
    try { window.localStorage.setItem(storageKey, "1"); } catch { /* Storage may be unavailable. */ }
    setDismissed(true);
  }

  useEffect(() => {
    if (hasTasks) {
      try { window.localStorage.setItem(storageKey, "1"); } catch { /* Storage may be unavailable. */ }
      setDismissed(true);
      return;
    }
    if (dismissed) return;
    const request = new AbortController();
    const client = getClient(request.signal);
    void client?.scan({ force: false }).then(result => {
      if (!request.signal.aborted) setCandidates(result.candidates
        .filter(item => !item.hidden && !item.missingDir && !item.directoryUnconfirmed && !item.unsupportedVersion)
        .sort((left, right) => Number(right.updatedAtMs - left.updatedAtMs)).slice(0, RECENT_LIMIT));
    }).catch(() => undefined);
    return () => request.abort();
  }, [dismissed, getClient, hasTasks, storageKey]);

  useEffect(() => () => startRequest.current?.abort(), []);
  if (hasTasks || dismissed || candidates.length === 0) return null;

  const start = async () => {
    if (startRequest.current) return;
    const request = new AbortController();
    const client = getClient(request.signal);
    if (!client) return;
    startRequest.current = request;
    const keys = candidates.map(candidate => candidate.key);
    setStarting(true);
    setError(false);
    let receipt: ExternalSessionImportJob | undefined;
    try {
      receipt = await client.start(keys);
    } catch {
      if (!request.signal.aborted) {
        const latest = await client.getJob().catch(() => undefined);
        if (latest?.items.length === keys.length && keys.every(key => latest.items.some(item => item.key === key))) receipt = latest;
      }
    } finally {
      startRequest.current = undefined;
      if (!request.signal.aborted) {
        setStarting(false);
        if (receipt) { rememberDismissed(); onOpenImport(receipt.requestId); }
        else setError(true);
      }
    }
  };

  return <section className="home-empty-import" aria-labelledby={heading} data-testid="home-empty-import-card">
    <header>
      <h2 id={heading}>{zh ? "导入已有任务" : "Import existing tasks"}</h2>
      <IconButton label={zh ? "隐藏导入提示" : "Dismiss import suggestion"} disabled={starting} onClick={rememberDismissed}><X aria-hidden="true" /></IconButton>
    </header>
    <ul>{candidates.map(item => <li key={item.key}>
      <strong title={item.title}>{item.title || (zh ? "未命名任务" : "Untitled task")}</strong>
      <span>{item.sourceLabel || item.source}{item.groupName ? ` · ${item.groupName}` : ""}</span>
      {item.updatedAtMs > 0n && item.updatedAtMs <= 8_640_000_000_000_000n && <time dateTime={new Date(Number(item.updatedAtMs)).toISOString()}>
        {formatRelativeTime(Number(item.updatedAtMs), locale)}
      </time>}
    </li>)}</ul>
    {error && <p className="inline-error" role="alert">{zh ? "导入未能启动，请重试。" : "The import could not start. Try again."}</p>}
    <div className="home-empty-import__actions">
      <Button disabled={starting} onClick={() => onOpenImport()}>{zh ? "选择要导入的任务" : "Choose tasks to import"}</Button>
      <Button tone="primary" disabled={starting} onClick={() => void start()}><Download aria-hidden="true" />
        {starting ? (zh ? "正在启动…" : "Starting…") : (zh ? `导入最近 ${candidates.length} 个` : `Import ${candidates.length} recent ${candidates.length === 1 ? "task" : "tasks"}`)}
      </Button>
    </div>
  </section>;
}
