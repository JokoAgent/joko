import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { AlertTriangle, Check, CheckCircle2, Clock, FolderOpen, RefreshCw, XCircle } from "lucide-react";
import { projectDirectoryLabel, type ExternalSessionImportCandidate, type ExternalSessionImportJob, type ScanExternalSessionsResponse } from "@joko/contracts";
import { followExternalSessionImport, type ExternalSessionImportClient } from "@joko/connection-transport";
import { Button, CheckboxControl, SegmentedControl } from "./ui.js";

const CONFIRM_COUNT = 50;
const CONFIRM_BYTES = 1024 * 1024 * 1024;
const MAX_IMPORT_KEYS = 500;
const COLLAPSE_READY_ABOVE = 8;
const DAY_MS = 86_400_000;
type DateRange = "all" | "7d" | "30d";

interface Copy {
  readonly title: string;
  readonly description: string;
  readonly scan: string;
  readonly scanning: string;
  readonly showHidden: string;
  readonly searchPlaceholder: string;
  readonly allSources: string;
  readonly updated: string;
  readonly anyTime: string;
  readonly last7Days: string;
  readonly last30Days: string;
  readonly selectRecent: string;
  readonly selectionLimit: string;
  readonly jobUnavailable: string;
  readonly dialogue: string;
  readonly missingDir: string;
  readonly unconfirmed: string;
  readonly selectConfirmed: string;
  readonly verifyFolder: string;
  readonly unsupported: string;
  readonly archived: string;
  readonly empty: string;
  readonly noMatch: string;
  readonly selectAll: (count: number) => string;
  readonly selectedSummary: (count: number, size: string) => string;
  readonly confirmLarge: (count: number, size: string) => string;
  readonly importButton: (count: number) => string;
  readonly confirmImport: string;
  readonly cancelImport: string;
  readonly retry: string;
  readonly readyRows: (count: number) => string;
  readonly stopFailed: string;
  readonly copying: string;
  readonly verifying: string;
  readonly done: string;
  readonly running: (done: number, total: number) => string;
  readonly finished: (ready: number, action: number, failed: number) => string;
  readonly openTask: string;
  readonly relocatePlaceholder: string;
  readonly relocateButton: string;
  readonly trustNewProject: string;
  readonly trustWarning: string;
  readonly relocated: string;
  readonly hiddenNote: (imported: number, joko: number, temp: number) => string;
  readonly statusQueued: string;
  readonly statusRunning: (messages: number) => string;
  readonly statusReady: (mode: string, harness: string) => string;
  readonly statusAction: string;
  readonly statusFailed: (issue: string) => string;
  readonly statusCancelled: string;
}

function externalImportCopy(locale: string): Copy {
  if (locale === "zh-CN") {
    return {
      title: "从其他 AI 编程工具导入",
      description: "扫描本机 21 款外部编码工具的历史任务并批量导入 Joko。仅复制历史，绝不修改原记录。",
      scan: "扫描外部历史",
      scanning: "正在扫描…",
      showHidden: "显示 Joko / 临时目录记录",
      searchPlaceholder: "按标题、项目或路径筛选",
      allSources: "全部来源",
      updated: "更新时间",
      anyTime: "不限时间",
      last7Days: "近 7 天",
      last30Days: "近 30 天",
      selectRecent: "选中近 7 天的任务",
      selectionLimit: `每批最多可导入 ${MAX_IMPORT_KEYS} 个任务。`,
      jobUnavailable: "找不到此导入批次。",
      dialogue: "对话",
      missingDir: "原目录缺失",
      unconfirmed: "原目录未确认",
      selectConfirmed: "仅选择目录已确认的任务",
      verifyFolder: "无法确认原目录，请重新扫描或指定本机目录",
      unsupported: "暂不支持此格式",
      archived: "已归档",
      empty: "未在本机发现可导入的外部工具历史任务。",
      noMatch: "当前筛选条件下没有匹配项。",
      selectAll: count => `全选当前列表 (${count})`,
      selectedSummary: (count, size) => `已选 ${count} 个任务 · ${size}`,
      confirmLarge: (count, size) => `将批量导入 ${count} 个任务（约 ${size}），确认继续？`,
      importButton: count => count > 0 ? `导入选中 (${count})` : "导入选中",
      confirmImport: "确认批量导入",
      cancelImport: "停止导入",
      retry: "重试",
      readyRows: count => `已就绪的任务 (${count})`,
      stopFailed: "无法确认导入已停止。请检查进度或重试。",
      copying: "正在复制原生会话",
      verifying: "正在验证会话",
      done: "完成并重新扫描",
      running: (done, total) => `正在后台导入：${done} / ${total}`,
      finished: (ready, action, failed) => `导入结束：${ready} 个就绪 · ${action} 个需重定位目录 · ${failed} 个失败`,
      openTask: "打开任务",
      relocatePlaceholder: "输入本机已存在的绝对目录路径",
      relocateButton: "重定位目录",
      trustNewProject: "信任这个新项目",
      trustWarning: "仅当你了解此目录的内容并允许在其中运行工具时勾选。已有项目请在项目设置中管理信任。",
      relocated: "目录已重新绑定并就绪。",
      hiddenNote: (imported, joko, temp) => `默认已隐藏：已导入 ${imported} · Joko 运行 ${joko} · 临时目录 ${temp}`,
      statusQueued: "排队中",
      statusRunning: n => n > 0 ? `正在写入消息 (${n})` : "正在读取",
      statusReady: (mode, harness) => mode === "native" ? `原生续做 · ${harness}` : `上下文交接 · ${harness}`,
      statusAction: "原项目目录不存在，请指定新目录",
      statusFailed: issue => `导入失败 (${issue || "read-failed"})`,
      statusCancelled: "已取消"
    };
  }
  return {
    title: "Import from other AI coding tools",
    description: "Scan local histories across 21 external coding agents and import batches into Joko without modifying source files.",
    scan: "Scan external tools",
    scanning: "Scanning…",
    showHidden: "Show Joko / temp sessions",
    searchPlaceholder: "Filter by title, project, or path",
    allSources: "All sources",
    updated: "Updated",
    anyTime: "Any time",
    last7Days: "Last 7 days",
    last30Days: "Last 30 days",
    selectRecent: "Select tasks from the last 7 days",
    selectionLimit: `Select up to ${MAX_IMPORT_KEYS} tasks per batch.`,
    jobUnavailable: "This import batch is no longer available.",
    dialogue: "Dialogue",
    missingDir: "Folder missing",
    unconfirmed: "Folder not verified",
    selectConfirmed: "Select tasks with verified folders",
    verifyFolder: "Could not verify the original folder. Rescan or choose a local folder.",
    unsupported: "Unsupported format",
    archived: "Archived",
    empty: "No importable external coding agent sessions were found on this machine.",
    noMatch: "No sessions match the current filters.",
    selectAll: count => `Select all visible (${count})`,
    selectedSummary: (count, size) => `${count} selected · ${size}`,
    confirmLarge: (count, size) => `Import ${count} sessions (~${size}) in one batch?`,
    importButton: count => count > 0 ? `Import selected (${count})` : "Import selected",
    confirmImport: "Confirm batch import",
    cancelImport: "Stop import",
    retry: "Retry",
    readyRows: count => `Ready tasks (${count})`,
    stopFailed: "Could not confirm the import stopped. Check progress or try again.",
    copying: "Copying native history",
    verifying: "Verifying history",
    done: "Done & rescan",
    running: (done, total) => `Importing in background: ${done} / ${total}`,
    finished: (ready, action, failed) => `Import finished: ${ready} ready · ${action} need folder · ${failed} failed`,
    openTask: "Open task",
    relocatePlaceholder: "Enter an existing local directory path",
    relocateButton: "Relocate folder",
    trustNewProject: "Trust this new project",
    trustWarning: "Only approve a folder you trust to run tools in. Manage trust for existing projects in Projects.",
    relocated: "Folder updated and task is ready.",
    hiddenNote: (imported, joko, temp) => `Hidden by default: ${imported} imported · ${joko} Joko-run · ${temp} temp`,
    statusQueued: "Queued",
    statusRunning: n => n > 0 ? `Writing messages (${n})` : "Reading transcript",
    statusReady: (mode, harness) => mode === "native" ? `Native resume · ${harness}` : `Handoff · ${harness}`,
    statusAction: "Original folder is missing — choose a local folder to continue",
    statusFailed: issue => `Failed (${issue || "read-failed"})`,
    statusCancelled: "Cancelled"
  };
}

function formatBytes(bytes: number): string {
  if (bytes >= CONFIRM_BYTES) return `${(bytes / CONFIRM_BYTES).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

export interface ExternalSessionImportPanelProps {
  readonly getClient: (signal?: AbortSignal) => ExternalSessionImportClient | undefined;
  readonly projectDirectory?: string;
  readonly initialJobId?: string;
  readonly dismissalScope?: string;
  readonly locale: string;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onRefreshSessions?: () => Promise<void> | void;
}

export function ExternalSessionImportPanel({
  getClient,
  projectDirectory,
  initialJobId,
  dismissalScope,
  locale,
  onOpenSession,
  onRefreshSessions
}: ExternalSessionImportPanelProps): JSX.Element {
  const copy = useMemo(() => externalImportCopy(locale), [locale]);
  const [scan, setScan] = useState<ScanExternalSessionsResponse>();
  const [job, setJob] = useState<ExternalSessionImportJob>();
  const [scanning, setScanning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [includeHidden, setIncludeHidden] = useState(false);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [dateRange, setDateRange] = useState<DateRange>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [relocateInputs, setRelocateInputs] = useState<Readonly<Record<string, string>>>({});
  const [relocatingId, setRelocatingId] = useState<string>();
  const [approval, setApproval] = useState<{ jobId: string; sessionId: string; path: string }>();
  const approvesFolder = (sessionId: string) => !!approval && approval.jobId === job?.requestId
    && approval.sessionId === sessionId && approval.path === relocateInputs[sessionId];
  const alive = useRef(true);
  const scanRequest = useRef<AbortController | undefined>(undefined);
  const startingFlight = useRef(false);
  const requestedJob = useRef(initialJobId);
  const [readyOpen, setReadyOpen] = useState(false);
  const dismissalKey = dismissalScope && "joko.sessionImport.dismissedJob." + dismissalScope;
  const dismissed = useRef<string | undefined>(undefined);

  const replaceRequestedJob = (next: string | undefined) => {
    const previous = requestedJob.current;
    requestedJob.current = next;
    if (!previous || !window.location.hash.startsWith("#/settings/import?")) return;
    const params = new URLSearchParams(window.location.hash.slice("#/settings/import?".length));
    if (params.getAll("job").length !== 1 || params.get("job") !== previous) return;
    if (next) params.set("job", next);
    else params.delete("job");
    const hash = "#/settings/import" + (params.size ? "?" + params.toString() : "");
    window.history.replaceState(window.history.state, "", hash);
  };

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; scanRequest.current?.abort(); };
  }, []);

  const restore = (latest: ExternalSessionImportJob) => setJob(current => {
    if (!current) return latest;
    if (current.requestId !== latest.requestId) return latest.startedAtMs > current.startedAtMs ? latest : current;
    // The live stream may already have published progress or a terminal frame.
    return latest.status === "running" ? current : latest;
  });

  const runScan = useCallback(async (force: boolean) => {
    if (startingFlight.current) return;
    scanRequest.current?.abort();
    const request = new AbortController();
    const client = getClient(request.signal);
    if (!client) return;
    scanRequest.current = request;
    const isCurrent = () => alive.current && !request.signal.aborted && scanRequest.current === request;
    const scope = projectDirectory === undefined ? {} : { projectDir: projectDirectory };
    setScanning(true);
    setError(undefined);
    try {
      const requestId = requestedJob.current;
      const latest = requestId === "" ? undefined : await client.getJob(requestId).catch(() => undefined);
      if (!isCurrent()) return;
      let ignored = dismissed.current;
      try { if (dismissalKey && !ignored) ignored = localStorage.getItem(dismissalKey) ?? undefined; }
      catch { /* The in-memory dismissal remains valid. */ }
      const requested = latest && (requestId === undefined ? latest.requestId !== ignored : latest.requestId === requestId);
      if (latest && requested && projectDirectory === undefined) {
        restore(latest);
        if (latest.status !== "running") void onRefreshSessions?.();
        return;
      }
      if (requestId !== undefined && !requested) setNotice(copy.jobUnavailable);
      const result = await client.scan({ ...scope, includeHidden, force });
      if (!isCurrent()) return;
      if (latest && requested && (requestId !== undefined || latest.status === "running")) {
        const scoped = includeHidden ? result : await client.scan({ ...scope, includeHidden: true });
        if (!isCurrent()) return;
        const keys = new Set(scoped.candidates.map(item => item.key));
        if (latest.items.length && latest.items.every(item => keys.has(item.key))) restore(latest);
      }
      setScan(result);
      const validKeys = new Set(result.candidates.map(c => c.key));
      setSelected(prev => new Set([...prev].filter(k => validKeys.has(k))));
      setConfirming(false);
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrent()) setScanning(false);
    }
  }, [copy.jobUnavailable, dismissalKey, getClient, includeHidden, onRefreshSessions, projectDirectory]);

  useEffect(() => {
    void runScan(false);
  }, [runScan]);

  const cancelCurrent = useRef<(() => Promise<void>) | undefined>(undefined);
  const [stopFailed, setStopFailed] = useState(false);
  useEffect(() => {
    if (!job || job.status !== "running") return;
    const abort = new AbortController();
    const client = getClient(abort.signal);
    if (!client) return;
    setStopFailed(false);
    cancelCurrent.current = followExternalSessionImport(client, job.requestId, abort.signal, next => {
      setJob(current => current?.requestId === next.requestId && current.status === "running" ? next : current);
      if (next.status !== "running") {
        setStopFailed(false);
        void onRefreshSessions?.();
      }
    }, () => setStopFailed(true));
    return () => {
      cancelCurrent.current = undefined;
      abort.abort();
    };
  }, [job?.requestId, job?.status, getClient, onRefreshSessions]);

  const visibleCandidates = useMemo(() => {
    const kw = query.trim().toLowerCase();
    const scannedAt = Number(scan?.scannedAtMs) || Date.now();
    const after = dateRange === "all" ? undefined : scannedAt - (dateRange === "7d" ? 7 : 30) * DAY_MS;
    return (scan?.candidates ?? []).filter(c => {
      if (sourceFilter !== "all" && c.source !== sourceFilter) return false;
      if (after !== undefined && (c.updatedAtMs <= 0n || Number(c.updatedAtMs) < after)) return false;
      if (kw && !c.title.toLowerCase().includes(kw) && !c.groupName.toLowerCase().includes(kw)
        && !(c.cwd ?? "").toLowerCase().includes(kw)) return false;
      return true;
    });
  }, [scan, sourceFilter, query, dateRange]);

  const groups = useMemo(() => {
    const map = new Map<string, ExternalSessionImportCandidate[]>();
    for (const c of visibleCandidates) {
      const list = map.get(c.groupKey) ?? [];
      list.push(c);
      map.set(c.groupKey, list);
    }
    return [...map.entries()].sort(([, a], [, b]) => Number(a[0]?.dialogue) - Number(b[0]?.dialogue));
  }, [visibleCandidates]);

  const selectableVisible = useMemo(() => visibleCandidates.filter(c => !c.unsupportedVersion), [visibleCandidates]);
  const confirmedVisible = selectableVisible.filter(c => !c.directoryUnconfirmed && !c.missingDir);
  const recentVisible = selectableVisible.filter(candidate => candidate.updatedAtMs > 0n
    && Number(candidate.updatedAtMs) >= (Number(scan?.scannedAtMs) || Date.now()) - 7 * DAY_MS);
  const byKey = useMemo(() => new Map((scan?.candidates ?? []).map(c => [c.key, c] as const)), [scan]);
  const picked = useMemo(() => [...selected].map(k => byKey.get(k)).filter((c): c is ExternalSessionImportCandidate => c !== undefined), [selected, byKey]);
  const pickedBytes = useMemo(() => picked.reduce((sum, c) => sum + Number(c.sizeBytes), 0), [picked]);
  const allVisibleSelected = selectableVisible.length > 0 && selectableVisible.every(c => selected.has(c.key));

  const toggleKey = (key: string) => {
    setConfirming(false);
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setConfirming(false);
    setSelected(prev => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const c of selectableVisible) next.delete(c.key);
      } else {
        for (const c of selectableVisible) next.add(c.key);
      }
      return next;
    });
  };

  const startBatch = async (retryKey?: string) => {
    const client = getClient();
    const keys = retryKey === undefined ? picked.map(c => c.key) : [retryKey];
    if (!client || startingFlight.current || scanning || relocatingId || keys.length === 0 || keys.length > MAX_IMPORT_KEYS) return;
    if (!retryKey && !confirming && (picked.length > CONFIRM_COUNT || pickedBytes > CONFIRM_BYTES)) {
      setConfirming(true);
      return;
    }
    startingFlight.current = true;
    setStarting(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const nextJob = await client.start(keys);
      if (!alive.current) return;
      replaceRequestedJob(nextJob.requestId);
      setReadyOpen(false);
      setJob(nextJob);
      setSelected(new Set());
      setConfirming(false);
      if (nextJob.status !== "running") void onRefreshSessions?.();
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      startingFlight.current = false;
      if (alive.current) setStarting(false);
    }
  };

  const closeJob = () => {
    if (!job || startingFlight.current || relocatingId) return;
    dismissed.current = job.requestId;
    try { if (dismissalKey) localStorage.setItem(dismissalKey, job.requestId); }
    catch { /* Closing the result does not depend on storage. */ }
    replaceRequestedJob(undefined);
    setJob(undefined);
    setNotice(undefined);
    setReadyOpen(false);
    setRelocateInputs({});
    setApproval(undefined);
    void runScan(true);
  };

  const handleRelocate = async (sessionId: string) => {
    const dir = relocateInputs[sessionId] ?? "";
    const client = getClient();
    if (!client || !dir.trim() || !job || relocatingId) return;
    setRelocatingId(sessionId);
    setError(undefined);
    setNotice(undefined);
    try {
      // Resolve an ambiguous response from the original batch without resending the grant.
      let failed: unknown;
      try { await client.relocate(sessionId, dir, approvesFolder(sessionId)); }
      catch (error) { failed = error; }
      if (!alive.current) return;
      const refreshed = await client.getJob(job.requestId).catch(() => undefined);
      if (!alive.current) return;
      if (refreshed?.requestId !== job.requestId || refreshed.status === "running"
        || !refreshed.items.some(item => item.sessionId === sessionId && item.status === "ready")) {
        throw failed ?? new Error(copy.jobUnavailable);
      }
      setJob(current => current?.requestId === job.requestId ? refreshed : current);
      setNotice(failed ? undefined : copy.relocated);
      setApproval(undefined);
      void onRefreshSessions?.();
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive.current) setRelocatingId(undefined);
    }
  };

  const countStatus = (status: string) => job?.items.filter(i => i.status === status).length ?? 0;
  const completedCount = job ? job.items.length - countStatus("queued") - countStatus("running") : 0;
  const order: Record<string, number> = { action: 0, failed: 1, cancelled: 2, ready: 3 };
  const collapseReady = job?.status !== "running" && countStatus("ready") > COLLAPSE_READY_ABOVE;
  const results = !job || job.status === "running" ? job?.items : job.items
    .filter(item => item.status !== "ready" || !collapseReady || readyOpen)
    .sort((a, b) => (order[a.status] ?? 4) - (order[b.status] ?? 4));

  return (
    <section className="task-import-surface" data-testid="external-session-import-panel" style={{ marginTop: 16 }}>
      <header className="task-import-header" style={{ padding: "12px 14px", borderBottom: "1px solid var(--line)" }}>
        <div>
          <h3 style={{ margin: 0, fontSize: "var(--text-14)", fontWeight: 600 }}>{copy.title}</h3>
          <p style={{ margin: "4px 0 0", color: "var(--text-soft)", fontSize: "var(--text-12)" }}>{copy.description}</p>
        </div>
        <div className="task-import-header__actions">
          <Button disabled={scanning || starting || !!job} onClick={() => void runScan(true)}>
            <RefreshCw className={scanning ? "is-spinning" : undefined} aria-hidden="true" />
            {scanning ? copy.scanning : copy.scan}
          </Button>
        </div>
      </header>

      {error && <div role="alert" style={{ padding: "8px 14px", color: "var(--red)", fontSize: "var(--text-12)" }}>{error}</div>}
      {notice && <div role="status" style={{ padding: "8px 14px", color: "var(--accent)", fontSize: "var(--text-12)" }}>{notice}</div>}

      {job ? (
        <div style={{ padding: 14, display: "grid", gap: 10 }} data-testid="external-import-job">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong style={{ fontSize: "var(--text-13)" }}>
              {job.status === "running"
                ? copy.running(completedCount, job.items.length)
                : copy.finished(countStatus("ready"), countStatus("action"), countStatus("failed"))}
            </strong>
            {job.status === "running" ? (
              <Button onClick={() => void cancelCurrent.current?.()}>{copy.cancelImport}</Button>
            ) : (
              <Button tone="primary" disabled={starting || !!relocatingId} onClick={closeJob}>{copy.done}</Button>
            )}
          </div>
          {job.status === "running" && stopFailed && <p className="inline-error" role="alert">{copy.stopFailed}</p>}
          {job.status === "running" && <div className="background-task-progress" role="progressbar"
            aria-label={copy.running(completedCount, job.items.length)} aria-valuemin={0} aria-valuemax={job.items.length} aria-valuenow={completedCount}>
            <span style={{ width: `${100 * completedCount / Math.max(1, job.items.length)}%` }} />
          </div>}
          {collapseReady && <Button aria-expanded={readyOpen} onClick={() => setReadyOpen(value => !value)}>
            {copy.readyRows(countStatus("ready"))}
          </Button>}
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
            {results?.map(item => (
              <li key={item.key} data-testid={`external-import-item-${item.key}`} style={{
                padding: "8px 10px",
                border: "1px solid var(--line)",
                borderRadius: "var(--radius-sm)",
                display: "grid",
                gap: 6
              }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    {item.status === "ready" ? <CheckCircle2 size={14} aria-hidden="true" />
                      : item.status === "action" ? <AlertTriangle size={14} aria-hidden="true" />
                        : item.status === "failed" ? <XCircle size={14} aria-hidden="true" />
                          : <Clock size={14} aria-hidden="true" />}
                    <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.title}</span>
                    <small style={{ color: "var(--text-faint)" }}>{item.source}</small>
                  </div>
                  {job.status !== "running" && item.status === "ready" && item.sessionId && (
                    <Button onClick={() => onOpenSession(item.sessionId!)}>{copy.openTask}</Button>
                  )}
                  {job.status !== "running" && item.status === "failed" && item.issue !== "unsupported-version" && item.issue !== "empty" && (
                    <Button disabled={starting || scanning || !!relocatingId} onClick={() => void startBatch(item.key)}>{copy.retry}</Button>
                  )}
                </div>
                <small style={{ color: "var(--text-soft)" }}>
                  {item.status === "queued" ? copy.statusQueued
                    : item.status === "running" ? (item.step === "copy" ? copy.copying : item.step === "verify" ? copy.verifying : copy.statusRunning(item.messagesWritten))
                      : item.status === "ready" ? copy.statusReady(item.mode ?? "handoff", item.harnessLabel || item.harness || "Joko")
                        : item.status === "action" ? (item.issue === "directory-unconfirmed" ? copy.verifyFolder : copy.statusAction)
                          : item.status === "cancelled" ? copy.statusCancelled
                            : copy.statusFailed(item.issue ?? "read-failed")}
                </small>
                {job.status !== "running" && item.status === "action" && item.sessionId && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    <input
                      type="text"
                      className="task-import-search"
                      aria-label={copy.relocatePlaceholder}
                      placeholder={copy.relocatePlaceholder}
                      value={relocateInputs[item.sessionId] ?? ""}
                      disabled={!!relocatingId}
                      onChange={e => {
                        const path = e.currentTarget.value;
                        setApproval(undefined);
                        setRelocateInputs(prev => ({ ...prev, [item.sessionId!]: path }));
                      }}
                    />
                    <Button
                      disabled={starting || !!relocatingId || !(relocateInputs[item.sessionId] ?? "").trim()}
                      onClick={() => void handleRelocate(item.sessionId!)}
                    >
                      <FolderOpen size={14} aria-hidden="true" />
                      {copy.relocateButton}
                    </Button>
                    {relocateInputs[item.sessionId] && relocateInputs[item.sessionId]!.trim() !== relocateInputs[item.sessionId] &&
                      <bdi dir="ltr">{projectDirectoryLabel(relocateInputs[item.sessionId]!)}</bdi>}
                    <label style={{ flexBasis: "100%", display: "flex", alignItems: "center", gap: 6 }}>
                      <CheckboxControl aria-label={copy.trustNewProject} checked={approvesFolder(item.sessionId)}
                        disabled={!!relocatingId || !relocateInputs[item.sessionId]?.trim()}
                        onChange={e => setApproval(e.target.checked ? { jobId: job.requestId, sessionId: item.sessionId!,
                          path: relocateInputs[item.sessionId!]! } : undefined)} />
                      <span>{copy.trustNewProject}</span>
                    </label>
                    <small>{copy.trustWarning}</small>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div style={{ padding: 14, display: "grid", gap: 10 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <input
              type="search"
              className="task-import-search"
              aria-label={copy.searchPlaceholder}
              placeholder={copy.searchPlaceholder}
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "var(--text-12)" }}>
              <CheckboxControl checked={includeHidden} disabled={starting} onChange={() => setIncludeHidden(v => !v)} />
              <span>{copy.showHidden}</span>
            </label>
            <SegmentedControl label={copy.updated} value={dateRange} onChange={setDateRange} options={[
              { value: "all", label: copy.anyTime }, { value: "7d", label: copy.last7Days }, { value: "30d", label: copy.last30Days }
            ]} />
          </div>

          {scan && scan.sources.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              <Button tone={sourceFilter === "all" ? "primary" : undefined} onClick={() => setSourceFilter("all")}>
                {copy.allSources} ({scan.candidates.length})
              </Button>
              {scan.sources.map(src => (
                <Button key={src.id} tone={sourceFilter === src.id ? "primary" : undefined} onClick={() => setSourceFilter(src.id)}>
                  {src.label} ({src.count})
                </Button>
              ))}
            </div>
          )}

          {projectDirectory === undefined && scan?.hiddenCounts && (scan.hiddenCounts.imported > 0 || scan.hiddenCounts.joko > 0 || scan.hiddenCounts.temp > 0) && (
            <small style={{ color: "var(--text-faint)" }}>
              {copy.hiddenNote(scan.hiddenCounts.imported, scan.hiddenCounts.joko, scan.hiddenCounts.temp)}
            </small>
          )}

          {!scan ? (
            <p style={{ margin: 0, color: "var(--text-soft)", fontSize: "var(--text-12)" }}>{copy.scanning}</p>
          ) : scan.candidates.length === 0 ? (
            <p style={{ margin: 0, color: "var(--text-soft)", fontSize: "var(--text-12)" }}>{copy.empty}</p>
          ) : visibleCandidates.length === 0 ? (
            <p style={{ margin: 0, color: "var(--text-soft)", fontSize: "var(--text-12)" }}>{copy.noMatch}</p>
          ) : (
            <>
              <label className="task-import-select-all">
                <CheckboxControl
                  checked={allVisibleSelected}
                  disabled={selectableVisible.length === 0 || starting || scanning}
                  onChange={toggleAllVisible}
                />
                <span>{copy.selectAll(selectableVisible.length)}</span>
              </label>
              {recentVisible.length > 0 && <Button disabled={starting || scanning} onClick={() => {
                setSelected(new Set(recentVisible.map(candidate => candidate.key)));
                setConfirming(false);
              }}>{copy.selectRecent}</Button>}
              {confirmedVisible.length > 0 && confirmedVisible.length < selectableVisible.length && (
                <Button disabled={starting || scanning} onClick={() => {
                  setSelected(new Set(confirmedVisible.map(candidate => candidate.key)));
                  setConfirming(false);
                }}>{copy.selectConfirmed}</Button>
              )}

              {groups.map(([groupKey, items]) => (
                <div key={groupKey} style={{ display: "grid", gap: 6 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "var(--text-12)", color: "var(--text-soft)" }}>
                    <strong>{items[0]?.dialogue ? copy.dialogue : projectDirectoryLabel(items[0]?.groupName ?? "")}</strong>
                    <span>{items.length}</span>
                  </div>
                  <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 }}>
                    {items.map(c => {
                      const disabled = Boolean(c.unsupportedVersion);
                      return (
                        <li key={c.key} style={{
                          padding: "6px 10px",
                          border: "1px solid var(--line)",
                          borderRadius: "var(--radius-sm)",
                          display: "flex",
                          alignItems: "center",
                          gap: 8
                        }}>
                          <CheckboxControl
                            checked={!disabled && selected.has(c.key)}
                            disabled={disabled || starting || scanning}
                            onChange={() => toggleKey(c.key)}
                            aria-label={c.title}
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.title}</div>
                            <small style={{ color: "var(--text-faint)" }}>
                              {c.sourceLabel} · {formatBytes(Number(c.sizeBytes))}
                              {c.directoryUnconfirmed ? ` · ${copy.unconfirmed}` : c.missingDir ? ` · ${copy.missingDir}` : ""}
                              {c.archived ? ` · ${copy.archived}` : ""}
                              {c.unsupportedVersion ? ` · ${copy.unsupported}` : ""}
                            </small>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}

            </>
          )}
          {scan && scan.candidates.length > 0 && <footer style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, paddingTop: 8, borderTop: "1px solid var(--line)" }}>
            <small style={{ color: "var(--text-soft)" }}>
              {picked.length > MAX_IMPORT_KEYS ? copy.selectionLimit
                : confirming ? copy.confirmLarge(picked.length, formatBytes(pickedBytes))
                  : picked.length > 0 ? copy.selectedSummary(picked.length, formatBytes(pickedBytes)) : ""}
            </small>
            <Button tone="primary" disabled={picked.length === 0 || picked.length > MAX_IMPORT_KEYS || starting || scanning} onClick={() => void startBatch()}>
              <Check aria-hidden="true" />
              {confirming ? copy.confirmImport : copy.importButton(picked.length)}
            </Button>
          </footer>}
        </div>
      )}
    </section>
  );
}
