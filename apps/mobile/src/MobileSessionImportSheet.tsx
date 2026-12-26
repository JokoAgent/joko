import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import type { ExternalSessionImportCandidate, ExternalSessionImportJob, ScanExternalSessionsResponse } from "@joko/contracts";
import { followExternalSessionImport, type ExternalSessionImportClient } from "@joko/connection-transport";
import type { MobileSettingsColors } from "./MobileSettingsScreen";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";

const CONFIRM_COUNT = 50;
const CONFIRM_BYTES = 1024 * 1024 * 1024;
const MAX_KEYS = 400;

export const MOBILE_IMPORT_SOURCE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["pi", "Pi"],
  ["antigravity", "Antigravity"],
  ["opencode", "OpenCode"],
  ["gemini", "Gemini CLI"],
  ["cursor", "Cursor"],
  ["copilot", "GitHub Copilot"],
  ["cline", "Cline"],
  ["roocode", "Roo Code"],
  ["kilocode", "Kilo Code"],
  ["goose", "Goose"],
  ["amp", "Amp"],
  ["qwen", "Qwen Code"],
  ["kimi", "Kimi Code"],
  ["factory", "Factory"],
  ["workbuddy", "WorkBuddy"],
  ["deepseek", "DeepSeek Harness"],
  ["t3", "T3 Code"],
  ["orca", "Orca"],
  ["paseo", "Paseo"]
];

export interface MobileExternalSessionImportApi {
  readonly ownerKey: string;
  /** Lifetime of the original authenticated connection, shared by refreshed API wrappers. */
  readonly scanScope?: AbortSignal;
  readonly deviceName: string;
  readonly client: ExternalSessionImportClient;
  /** Opening may replace the paired stream. Its new lifetime proves that the selection is still current. */
  openResult(requestId: string, key: string, sessionId: string, signal: AbortSignal): Promise<AbortSignal | void>;
}

interface CachedImportScan {
  readonly ownerKey: string;
  readonly scan: ScanExternalSessionsResponse;
  readonly savedAt: number;
}

// Metadata only. Selections, confirmations, job receipts and clients never outlive the sheet.
const sessionScans = new WeakMap<AbortSignal, Map<string, CachedImportScan>>();
const scanRetentionMs = 5 * 60_000;

function cachedImportScan(api: MobileExternalSessionImportApi, locale: string) {
  const scope = api.scanScope;
  if (!scope || scope.aborted) return;
  const entries = sessionScans.get(scope);
  const key = JSON.stringify([api.ownerKey, locale]);
  const entry = entries?.get(key);
  if (!entries || !entry) return;
  entries.delete(key);
  const age = Date.now() - entry.savedAt;
  if (age < 0 || age > scanRetentionMs) return;
  entries.set(key, entry);
  return entry.scan;
}

function rememberImportScan(api: MobileExternalSessionImportApi, locale: string, scan: ScanExternalSessionsResponse) {
  const scope = api.scanScope;
  if (!scope || scope.aborted) return;
  let entries = sessionScans.get(scope);
  if (!entries) {
    entries = new Map();
    sessionScans.set(scope, entries);
    scope.addEventListener("abort", () => sessionScans.delete(scope), { once: true });
  }
  const key = JSON.stringify([api.ownerKey, locale]);
  entries.delete(key);
  entries.set(key, { ownerKey: api.ownerKey, scan, savedAt: Date.now() });
  if (entries.size > 16) entries.delete(entries.keys().next().value!);
}

function forgetImportScans(api: MobileExternalSessionImportApi) {
  const entries = api.scanScope && sessionScans.get(api.scanScope);
  if (!entries) return;
  for (const [key, entry] of entries) if (entry.ownerKey === api.ownerKey) entries.delete(key);
}

export interface MobileSessionImportSheetProps {
  readonly api: MobileExternalSessionImportApi;
  readonly colors: MobileSettingsColors;
  readonly locale: string;
  readonly online: boolean;
  readonly onBack: () => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onRefresh?: () => Promise<void> | void;
}

function copyFor(locale: string) {
  if (locale === "zh-CN") {
    return {
      title: "从其他 AI 工具导入",
      back: "返回",
      rescan: "重新扫描",
      scanning: "正在扫描电脑上的 21 款编码工具…",
      loadFailed: "无法读取此电脑上的外部历史记录。",
      openFailed: "暂时无法打开已导入的任务，请重试。",
      offline: (device: string) => `${device} 当前离线。`,
      found: (count: number, device: string) => `在 ${device} 上发现 ${count} 个可导入任务`,
      search: "按标题或项目筛选",
      allSources: "全部",
      dialogue: "对话",
      folderMissing: "原目录缺失",
      unconfirmed: "原目录未确认",
      verifyFolder: "无法确认原目录，请在电脑设置页重新指定目录",
      unsupported: "暂不支持此格式",
      archived: "已归档",
      emptyTitle: "未发现可导入的历史任务",
      emptyBody: "支持从以下 21 款外部编码工具复制历史到 Joko（绝不改动原记录）：",
      noMatch: "没有匹配的任务。",
      fullBatch: "每批最多可导入 400 个任务。取消选择一项后可换选其他任务。",
      selected: (count: number, size: string) => `已选 ${count} 项 · ${size}`,
      confirmBody: (count: number, size: string) => `将批量导入 ${count} 个任务（约 ${size}），请再次点击确认。`,
      importCount: (count: number) => `导入 (${count})`,
      confirmImport: (count: number) => `确认导入 (${count})`,
      importLabel: "导入",
      stop: "停止导入",
      stopFailed: "无法确认导入已停止。请检查进度或重试。",
      copying: "正在复制原生会话",
      verifying: "正在验证会话",
      done: "完成",
      background: "导入正在这台电脑后台执行。",
      progressTitle: (count: number) => `正在导入 ${count} 个任务`,
      resultTitle: (count: number) => `已导入 ${count} 个任务`,
      queued: "排队中",
      writing: (n: number) => n > 0 ? `已写入 ${n} 条消息` : "正在读取",
      readyNative: (h: string) => `原生续做 · ${h}`,
      readyHandoff: (h: string) => `交接续做 · ${h}`,
      actionMissingDir: "原目录不存在，请在电脑设置页重定位目录",
      failed: (issue: string) => `失败 (${issue || "read-failed"})`,
      cancelled: "已取消"
    };
  }
  return {
    title: "Import from other AI tools",
    back: "Back",
    rescan: "Rescan",
    scanning: "Scanning 21 external coding tools on this computer…",
    loadFailed: "Could not load external session history from this computer.",
    openFailed: "Could not open the imported task. Try again.",
    offline: (device: string) => `${device} is currently offline.`,
    found: (count: number, device: string) => `Found ${count} importable tasks on ${device}`,
    search: "Filter by title or project",
    allSources: "All",
    dialogue: "Dialogue",
    folderMissing: "Folder missing",
    unconfirmed: "Folder not verified",
    verifyFolder: "Could not verify the original folder. Choose a folder in desktop settings.",
    unsupported: "Unsupported format",
    archived: "Archived",
    emptyTitle: "No importable tasks found",
    emptyBody: "Joko can import read-only copies from 21 external coding agents without modifying source files:",
    noMatch: "No tasks match the current filter.",
    fullBatch: "You can import up to 400 tasks at once. Deselect a task to choose another.",
    selected: (count: number, size: string) => `${count} selected · ${size}`,
    confirmBody: (count: number, size: string) => `Import ${count} tasks (~${size}) in one batch? Tap again to confirm.`,
    importCount: (count: number) => `Import (${count})`,
    confirmImport: (count: number) => `Confirm import (${count})`,
    importLabel: "Import",
    stop: "Stop import",
    stopFailed: "Could not confirm the import stopped. Check progress or try again.",
    copying: "Copying native history",
    verifying: "Verifying history",
    done: "Done",
    background: "Import continues in the background on this computer.",
    progressTitle: (count: number) => `Importing ${count} tasks`,
    resultTitle: (count: number) => `Imported ${count} tasks`,
    queued: "Queued",
    writing: (n: number) => n > 0 ? `${n} messages written` : "Reading transcript",
    readyNative: (h: string) => `Native resume · ${h}`,
    readyHandoff: (h: string) => `Handoff · ${h}`,
    actionMissingDir: "Original folder is missing — relocate folder on desktop",
    failed: (issue: string) => `Failed (${issue || "read-failed"})`,
    cancelled: "Cancelled"
  };
}

function formatSize(bytes: number): string {
  if (bytes >= CONFIRM_BYTES) return `${(bytes / CONFIRM_BYTES).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

const ImportCandidateRow = memo(function ImportCandidateRow({
  candidate: c, checked, disabled, separated, duplicate, copy, colors, onToggle
}: {
  candidate: ExternalSessionImportCandidate;
  checked: boolean;
  disabled: boolean;
  separated: boolean;
  duplicate: boolean;
  copy: ReturnType<typeof copyFor>;
  colors: MobileSettingsColors;
  onToggle: (key: string) => void;
}) {
  const status = c.unsupportedVersion ? copy.unsupported : c.archived ? copy.archived : "";
  const detail = duplicate ? [c.sourceLabel !== c.title && c.sourceLabel, status].filter(Boolean).join(", ") : "";
  return (
    <Pressable
      testID={`mobile-session-import-row-${c.key}`}
      accessibilityRole="checkbox"
      accessibilityLabel={c.title}
      accessibilityValue={detail ? { text: detail } : undefined}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={() => onToggle(c.key)}
      style={[styles.row, separated && { borderTopWidth: 1, borderTopColor: colors.border }]}
    >
      <View style={[styles.check, {
        borderColor: checked ? colors.accent : colors.border,
        backgroundColor: checked ? colors.accent : "transparent"
      }]}>
        {checked && <Text style={{ color: mobileAccentInk, fontSize: 11, fontWeight: "700" }}>✓</Text>}
      </View>
      <View style={styles.fill}>
        <Text numberOfLines={1} style={[styles.rowTitle, { color: disabled ? colors.muted : colors.ink }]}>{c.title}</Text>
        <Text style={[styles.caption, { color: colors.muted }]}>
          {c.sourceLabel} · {formatSize(Number(c.sizeBytes))}
          {status ? ` · ${status}` : ""}
        </Text>
      </View>
    </Pressable>
  );
});

export function MobileSessionImportSheet({
  api,
  colors,
  locale,
  online,
  onBack,
  onOpenSession,
  onRefresh
}: MobileSessionImportSheetProps) {
  const copy = useMemo(() => copyFor(locale), [locale]);
  const [scan, setScan] = useState<ScanExternalSessionsResponse | undefined>(() => online ? cachedImportScan(api, locale) : undefined);
  const [job, setJob] = useState<ExternalSessionImportJob>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [openingKey, setOpeningKey] = useState<string>();
  const [openingFailed, setOpeningFailed] = useState(false);
  const alive = useRef(true);
  const scanning = useRef<AbortController | null>(null);
  const opening = useRef<AbortController | null>(null);
  const starting = useRef(false);
  // Only an opaque ID may cross a refresh. Read the actual receipt through the replacement connection.
  const activeJob = useRef<{ ownerKey: string; requestId: string } | undefined>(undefined);
  // Settings keys this sheet by connection and generation, but creates new
  // client wrappers on refresh. Keep the current scan and watch for that owner.
  const handles = useRef({ api, onRefresh, locale });
  handles.current = { api, onRefresh, locale };

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; scanning.current?.abort(); opening.current?.abort(); };
  }, []);

  const load = useCallback(async (force: boolean) => {
    // Replacement connections must be able to read the exact batch even if
    // an aborted request on the old connection has not settled yet.
    if (starting.current || (opening.current && !opening.current.signal.aborted)) return;
    scanning.current?.abort();
    const abort = new AbortController();
    scanning.current = abort;
    const { api: owner, locale: language } = handles.current;
    const client = owner.client;
    if (force || activeJob.current?.ownerKey !== owner.ownerKey) activeJob.current = undefined;
    const requestId = activeJob.current?.requestId;
    if (force) forgetImportScans(owner);
    setConfirming(false);
    setError(false);
    setOpeningFailed(false);
    setLoading(true);
    try {
      const latest = await client.getJob(requestId, abort.signal).catch(() => undefined);
      if (abort.signal.aborted || owner.scanScope?.aborted || owner.ownerKey !== handles.current.api.ownerKey
        || owner.scanScope !== handles.current.api.scanScope) return;
      if (requestId && latest?.requestId !== requestId) {
        setError(true);
        setJob(undefined);
        return;
      }
      if (latest && (requestId || latest.status === "running")) {
        forgetImportScans(owner);
        activeJob.current = { ownerKey: owner.ownerKey, requestId: latest.requestId };
        setScan(undefined);
        setJob(latest);
        return;
      }
      const next = await client.scan({ force }, abort.signal);
      if (abort.signal.aborted || owner.scanScope?.aborted || owner.ownerKey !== handles.current.api.ownerKey
        || owner.scanScope !== handles.current.api.scanScope) return;
      rememberImportScan(owner, language, next);
      setJob(undefined);
      setScan(next);
      const keys = new Set(next.candidates.filter(c => !c.unsupportedVersion).map(c => c.key));
      setSelected(prev => new Set([...prev].filter(k => keys.has(k))));
    } catch {
      if (!abort.signal.aborted) {
        forgetImportScans(owner);
        setScan(undefined);
        setSelected(new Set());
        setError(true);
      }
    } finally {
      if (scanning.current === abort) scanning.current = null;
      if (!abort.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const scope = api.scanScope;
    const retire = () => {
      scanning.current?.abort();
      opening.current?.abort();
      setScan(undefined);
      setJob(undefined);
      setSelected(new Set());
      setConfirming(false);
      setOpeningKey(undefined);
    };
    if (scope?.aborted) { retire(); return; }
    scope?.addEventListener("abort", retire, { once: true });
    void load(false);
    return () => {
      scope?.removeEventListener("abort", retire);
      scanning.current?.abort();
    };
  }, [load, api.ownerKey, api.scanScope]);

  const cancelCurrent = useRef<(() => Promise<void>) | undefined>(undefined);
  const [stopFailed, setStopFailed] = useState(false);
  useEffect(() => {
    if (!job || job.status !== "running") return;
    const abort = new AbortController();
    const scope = api.scanScope;
    if (scope?.aborted) return;
    const client = handles.current.api.client;
    const retire = () => abort.abort();
    scope?.addEventListener("abort", retire, { once: true });
    setStopFailed(false);
    cancelCurrent.current = followExternalSessionImport(client, job.requestId, abort.signal, next => {
      setJob(next);
      if (next.status !== "running") {
        setStopFailed(false);
        void handles.current.onRefresh?.();
      }
    }, () => setStopFailed(true));
    return () => {
      cancelCurrent.current = undefined;
      abort.abort();
      scope?.removeEventListener("abort", retire);
    };
  }, [job?.requestId, job?.status, api.ownerKey, api.scanScope]);

  const visibleItems = useMemo(() => {
    const kw = query.trim().toLowerCase();
    return (scan?.candidates ?? []).filter(c => {
      if (sourceFilter !== "all" && c.source !== sourceFilter) return false;
      if (kw && !c.title.toLowerCase().includes(kw) && !c.groupName.toLowerCase().includes(kw)
        && !(c.cwd ?? "").toLowerCase().includes(kw)) return false;
      return true;
    });
  }, [scan, sourceFilter, query]);

  const groups = useMemo(() => {
    const map = new Map<string, ExternalSessionImportCandidate[]>();
    for (const c of visibleItems) {
      const list = map.get(c.groupKey) ?? [];
      list.push(c);
      map.set(c.groupKey, list);
    }
    return [...map.entries()].sort(([, a], [, b]) => Number(a[0]?.dialogue) - Number(b[0]?.dialogue));
  }, [visibleItems]);

  const byKey = useMemo(() => new Map((scan?.candidates ?? []).map(c => [c.key, c] as const)), [scan]);
  const duplicateTitles = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const { title } of byKey.values()) {
      if (seen.has(title)) duplicates.add(title);
      else seen.add(title);
    }
    return duplicates;
  }, [byKey]);
  const picked = useMemo(() => [...selected].map(k => byKey.get(k)).filter((c): c is ExternalSessionImportCandidate => c !== undefined), [selected, byKey]);
  const pickedBytes = useMemo(() => picked.reduce((acc, c) => acc + Number(c.sizeBytes), 0), [picked]);

  const toggle = useCallback((key: string) => {
    setConfirming(false);
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else if (next.size < MAX_KEYS) next.add(key);
      return next;
    });
  }, []);

  const start = async () => {
    if (starting.current || scanning.current || loading || busy || !online || api.scanScope?.aborted || picked.length === 0) return;
    if (!confirming && (picked.length > CONFIRM_COUNT || pickedBytes > CONFIRM_BYTES)) {
      setConfirming(true);
      return;
    }
    starting.current = true;
    setBusy(true);
    setError(false);
    const current = () => alive.current && !api.scanScope?.aborted && api.ownerKey === handles.current.api.ownerKey
      && api.scanScope === handles.current.api.scanScope;
    try {
      forgetImportScans(api);
      const nextJob = await api.client.start(picked.map(c => c.key));
      if (!current()) return;
      activeJob.current = { ownerKey: api.ownerKey, requestId: nextJob.requestId };
      setJob(nextJob);
      setSelected(new Set());
      setConfirming(false);
      if (nextJob.status !== "running") void handles.current.onRefresh?.();
    } catch {
      if (current()) setError(true);
    } finally {
      starting.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const running = job?.status === "running";
  const canScan = online && !api.scanScope?.aborted && !loading && !running && !busy && openingKey === undefined;
  const open = async (requestId: string, key: string, sessionId: string) => {
    if ((opening.current && !opening.current.signal.aborted) || !online || api.scanScope?.aborted || !onOpenSession) return;
    const request = new AbortController();
    opening.current = request;
    setOpeningKey(key);
    setOpeningFailed(false);
    try {
      const selection = await api.openResult(requestId, key, sessionId, request.signal);
      const current = handles.current.api;
      // A successful selection retires its own old stream. Only its new,
      // live scope may survive a change of connection in this sheet.
      if (!alive.current || opening.current !== request || current.ownerKey !== api.ownerKey
        || (selection ?? request.signal).aborted
        || (current.scanScope !== api.scanScope && current.scanScope !== selection)) return;
      onOpenSession(sessionId);
      onBack();
    } catch {
      if (alive.current && !request.signal.aborted) setOpeningFailed(true);
    } finally {
      if (opening.current === request) {
        opening.current = null;
        if (alive.current) setOpeningKey(undefined);
      }
    }
  };
  const canStart = online && !loading && !busy && picked.length > 0;
  const countStatus = (s: string) => job?.items.filter(i => i.status === s).length ?? 0;
  const completedCount = job ? job.items.length - countStatus("queued") - countStatus("running") : 0;
  const order: Record<string, number> = { action: 0, failed: 1, cancelled: 2, ready: 3 };
  const results = !job || running ? job?.items : [...job.items].sort((a, b) => (order[a.status] ?? 4) - (order[b.status] ?? 4));
  const accentText = mobileAccentInk;

  return (
    <View testID="mobile-session-import-sheet" style={[styles.root, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { borderBottomColor: colors.border, backgroundColor: colors.surface }]}>
        <Pressable accessibilityRole="button" onPress={onBack} style={[styles.button, { borderColor: colors.border }]}>
          <Text style={[styles.buttonText, { color: colors.ink }]}>{copy.back}</Text>
        </Pressable>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]} numberOfLines={1}>{copy.title}</Text>
        <Pressable testID="mobile-session-import-rescan" accessibilityRole="button" disabled={!canScan} onPress={() => void load(true)}
          style={[styles.button, { borderColor: colors.border, opacity: canScan ? 1 : 0.5 }]}>
          <Text style={[styles.buttonText, { color: colors.ink }]}>{copy.rescan}</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {(!online || error) && (
          <Text testID={!online ? "mobile-session-import-offline" : undefined} accessibilityRole="alert"
            style={[styles.note, { color: colors.negative }]}>
            {!online ? copy.offline(api.deviceName) : copy.loadFailed}
          </Text>
        )}

        {job ? (
          <View style={styles.section} testID="mobile-session-import-job">
            <Text style={[styles.heading, { color: colors.ink }]}>
              {running ? copy.progressTitle(job.items.length) : copy.resultTitle(countStatus("ready") + countStatus("action"))}
            </Text>
            {running && <Text style={[styles.note, { color: colors.muted }]}>{completedCount} / {job.items.length} · {copy.background}</Text>}
            {running && stopFailed && <Text accessibilityRole="alert" style={[styles.note, { color: colors.negative }]}>{copy.stopFailed}</Text>}
            {openingFailed && <Text accessibilityRole="alert" style={[styles.note, { color: colors.negative }]}>{copy.openFailed}</Text>}
            <View style={[styles.box, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              {results?.map((item, idx) => {
                const openable = !running && item.status === "ready" && Boolean(item.sessionId) && onOpenSession !== undefined;
                const disabled = !openable || !online || openingKey !== undefined;
                const statusText = item.status === "queued" ? copy.queued
                  : item.status === "running" ? (item.step === "copy" ? copy.copying : item.step === "verify" ? copy.verifying : copy.writing(item.messagesWritten))
                    : item.status === "ready" ? (item.mode === "native" ? copy.readyNative(item.harnessLabel || item.harness || "Joko") : copy.readyHandoff(item.harnessLabel || item.harness || "Joko"))
                      : item.status === "action" ? (item.issue === "directory-unconfirmed" ? copy.verifyFolder : copy.actionMissingDir)
                        : item.status === "cancelled" ? copy.cancelled
                          : copy.failed(item.issue ?? "read-failed");
                return (
                  <Pressable
                    key={item.key}
                    testID={`mobile-session-import-result-${item.key}`}
                    accessibilityRole={openable ? "button" : undefined}
                    accessibilityLabel={openable ? `${item.title}, ${item.source} · ${statusText}` : undefined}
                    disabled={disabled}
                    accessibilityState={{ busy: openingKey === item.key, disabled }}
                    onPress={() => { if (openable && item.sessionId) void open(job.requestId, item.key, item.sessionId); }}
                    style={[styles.row, openable && disabled && { opacity: 0.6 },
                      idx > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}
                  >
                    <View style={styles.fill}>
                      <Text numberOfLines={1} style={[styles.rowTitle, { color: colors.ink }]}>{item.title}</Text>
                      <Text style={[styles.caption, { color: item.status === "failed" ? colors.negative : colors.muted }]}>
                        {item.source} · {statusText}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : loading && !scan ? (
          <Text style={[styles.note, { color: colors.muted }]}>{copy.scanning}</Text>
        ) : !scan || scan.candidates.length === 0 ? (
          <View style={styles.section}>
            <Text style={[styles.heading, { color: colors.ink }]}>{copy.emptyTitle}</Text>
            <Text style={[styles.note, { color: colors.muted }]}>{copy.emptyBody}</Text>
            <View style={styles.chipWrap}>
              {MOBILE_IMPORT_SOURCE_LABELS.map(([id, label]) => (
                <View key={id} style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.surface }]}>
                  <Text style={[styles.caption, { color: colors.muted }]}>{label}</Text>
                </View>
              ))}
            </View>
          </View>
        ) : (
          <View style={styles.section}>
            <Text style={[styles.note, { color: colors.muted }]}>{copy.found(scan.candidates.length, api.deviceName)}</Text>
            <TextInput
              testID="mobile-session-import-search"
              accessibilityLabel={copy.search}
              placeholder={copy.search}
              placeholderTextColor={colors.muted}
              value={query}
              onChangeText={setQuery}
              style={[styles.input, { color: colors.ink, backgroundColor: colors.surface, borderColor: colors.border }]}
            />
            {scan.sources.length > 0 && (
              <View style={styles.chipWrap}>
                <Pressable accessibilityRole="button" onPress={() => setSourceFilter("all")}
                  style={[styles.chip, { borderColor: sourceFilter === "all" ? colors.accent : colors.border, backgroundColor: sourceFilter === "all" ? colors.brandBackground : colors.surface }]}>
                  <Text style={[styles.caption, { color: colors.ink }]}>{copy.allSources} ({scan.candidates.length})</Text>
                </Pressable>
                {scan.sources.map(src => (
                  <Pressable key={src.id} accessibilityRole="button" onPress={() => setSourceFilter(src.id)}
                    style={[styles.chip, { borderColor: sourceFilter === src.id ? colors.accent : colors.border, backgroundColor: sourceFilter === src.id ? colors.brandBackground : colors.surface }]}>
                    <Text style={[styles.caption, { color: colors.ink }]}>{src.label} ({src.count})</Text>
                  </Pressable>
                ))}
              </View>
            )}
            {groups.length === 0 ? (
              <Text style={[styles.note, { color: colors.muted }]}>{copy.noMatch}</Text>
            ) : groups.map(([groupKey, items]) => (
              <View key={groupKey} style={styles.group}>
                <View style={styles.groupHead}>
                  <Text numberOfLines={1} style={[styles.groupTitle, styles.fill, { color: colors.muted }]}>
                    {items[0]?.dialogue ? copy.dialogue : items[0]?.groupName}
                  </Text>
                  {items.some(c => c.directoryUnconfirmed) && <Text style={[styles.caption, { color: colors.accent }]}>{copy.unconfirmed}</Text>}
                  {items.some(c => c.missingDir) && <Text style={[styles.caption, { color: colors.accent }]}>{copy.folderMissing}</Text>}
                  <Text style={[styles.caption, { color: colors.muted }]}>{items.length}</Text>
                </View>
                <View style={[styles.box, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                  {items.map((c, idx) => {
                    const checked = selected.has(c.key);
                    const disabled = busy || loading || Boolean(c.unsupportedVersion) || (!checked && picked.length >= MAX_KEYS);
                    return (
                      <ImportCandidateRow key={c.key} candidate={c} checked={checked} disabled={disabled}
                        separated={idx > 0} duplicate={duplicateTitles.has(c.title)} copy={copy} colors={colors} onToggle={toggle} />
                    );
                  })}
                </View>
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      {(job || (scan && scan.candidates.length > 0)) && (
        <View style={[styles.footer, { borderTopColor: colors.border, backgroundColor: colors.surface }]}>
          {job ? (
            <Pressable
              testID={running ? "mobile-session-import-stop" : "mobile-session-import-done"}
              accessibilityRole="button"
              disabled={running && !online || openingKey !== undefined}
              onPress={() => { if (running) void cancelCurrent.current?.(); else { setJob(undefined); void load(true); } }}
              style={[styles.primaryButton, { backgroundColor: running ? colors.surface : colors.accent, borderColor: running ? colors.border : colors.accent }]}
            >
              <Text style={[styles.primaryButtonText, { color: running ? colors.ink : accentText }]}>
                {running ? copy.stop : copy.done}
              </Text>
            </Pressable>
          ) : (
            <>
              {picked.length >= MAX_KEYS && <Text style={[styles.caption, { color: colors.muted }]}>{copy.fullBatch}</Text>}
              {(confirming || picked.length > 0) && (
                <Text style={[styles.caption, { color: confirming ? colors.accent : colors.muted }]}>
                  {confirming ? copy.confirmBody(picked.length, formatSize(pickedBytes)) : copy.selected(picked.length, formatSize(pickedBytes))}
                </Text>
              )}
              <Pressable
                testID="mobile-session-import-start"
                accessibilityRole="button"
                disabled={!canStart}
                onPress={() => void start()}
                style={[styles.primaryButton, {
                  backgroundColor: colors.accent,
                  borderColor: colors.accent,
                  opacity: canStart ? 1 : 0.5
                }]}
              >
                <Text style={[styles.primaryButtonText, { color: accentText }]}>
                  {confirming ? copy.confirmImport(picked.length) : picked.length > 0 ? copy.importCount(picked.length) : copy.importLabel}
                </Text>
              </Pressable>
            </>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1 },
  title: { flex: 1, fontSize: 16, fontWeight: "700" },
  button: { paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderRadius: mobileRadius.control },
  buttonText: { fontSize: 13, fontWeight: "600" },
  body: { padding: 14, gap: 12 },
  section: { gap: 10 },
  heading: { fontSize: 15, fontWeight: "700" },
  note: { fontSize: 13 },
  caption: { fontSize: 12 },
  input: { borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14 },
  chipWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: { borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 8, paddingVertical: 5 },
  group: { gap: 6 },
  groupHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  groupTitle: { fontSize: 12, fontWeight: "700", textTransform: "uppercase" },
  box: { borderWidth: 1, borderRadius: mobileRadius.panel, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 10 },
  rowTitle: { fontSize: 14, fontWeight: "600" },
  check: { width: 20, height: 20, borderWidth: 1.5, borderRadius: mobileRadius.control, alignItems: "center", justifyContent: "center" },
  fill: { flex: 1, minWidth: 0 },
  footer: { padding: 14, gap: 8, borderTopWidth: 1 },
  primaryButton: { paddingVertical: 12, borderWidth: 1, borderRadius: mobileRadius.control, alignItems: "center" },
  primaryButtonText: { fontSize: 14, fontWeight: "700" }
});
