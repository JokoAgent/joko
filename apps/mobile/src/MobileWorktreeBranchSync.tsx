import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import { mobileRadius } from "./mobile-surface-style";
import type { MobileBranchObservation, MobileBranchSync } from "./mobile-worktree-branch";

const reasons: Record<string, readonly [string, string]> = {
  "no-remote": ["This branch has no upstream.", "此分支没有上游。"],
  "missing-remote": ["The upstream branch could not be found.", "找不到上游分支。"],
  "not-local": ["This local branch is unavailable.", "本地分支不可用。"],
  "multiple-checkouts": ["This branch is checked out in multiple directories.", "此分支已在多个目录中检出。"],
  diverged: ["The branches have diverged. Resolve the differences before syncing.", "分支已分叉，请先处理差异。"],
  conflict: ["Resolve the conflicting files before syncing.", "请先解决文件冲突。"],
  changed: ["The branch changed. Refresh its status.", "分支已更改，请刷新状态。"]
};

export function MobileWorktreeBranchSync({ api, disabled, colors, locale, onUpdated }: {
  readonly api: MobileBranchSync;
  readonly disabled: boolean;
  readonly colors: Pick<MobilePartnersColors, "border" | "surface" | "ink" | "negative" | "muted">;
  readonly locale: MobileSupportedLocale;
  readonly onUpdated: (signal: AbortSignal) => Promise<void>;
}) {
  const zh = locale === "zh-CN";
  const [observation, setObservation] = useState<MobileBranchObservation>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const original = useRef<AbortController | undefined>(undefined);
  const updating = useRef(false);
  const updated = useRef(onUpdated); updated.current = onUpdated;
  const status = observation?.status;
  const run = async (signal: AbortSignal, sync = false) => {
    if (signal.aborted || updating.current || sync && (disabled || busy || !status || status.blocked || error)) return;
    updating.current = true;
    setBusy(true); setError(false);
    try {
      let next = sync && status ? await api.sync(status, signal) : await api.read(signal);
      while (next.pending && !signal.aborted) {
        setObservation(next);
        await new Promise<void>(resolve => {
          const end = () => { clearTimeout(timer); signal.removeEventListener("abort", end); resolve(); };
          const timer = setTimeout(end, 2_000);
          signal.addEventListener("abort", end, { once: true });
          if (signal.aborted) end();
        });
        if (signal.aborted) return;
        next = await api.read(signal);
      }
      if (signal.aborted) return;
      setObservation(previous => {
        // A stale local tracking ref does not disprove a missing upstream.
        const missing = previous?.status;
        if (next.updated === undefined && next.status && !next.status.blocked && missing?.blocked === "missing-remote"
          && missing.remote === next.status.remote && missing.remoteBranch === next.status.remoteBranch) {
          return { ...next, status: { ...next.status, blocked: "missing-remote" } };
        }
        return next;
      });
      if (next.updated) await updated.current(signal);
    } catch { if (!signal.aborted) setError(true); }
    finally { if (!signal.aborted) { updating.current = false; setBusy(false); } }
  };
  useEffect(() => {
    const lifetime = new AbortController();
    original.current = lifetime;
    updating.current = false;
    setObservation(undefined);
    void run(lifetime.signal);
    return () => lifetime.abort();
  }, [api.ownerKey]);
  const action = (label: string, sync: boolean) => {
    const locked = disabled || busy || sync && (!status || !!status.blocked || error || !!observation?.unknown);
    return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: locked }} disabled={locked}
      style={[styles.button, { borderColor: colors.border, backgroundColor: colors.surface }, locked && styles.disabled]}
      onPress={() => { if (!locked && original.current) void run(original.current.signal, sync); }}>
      <Text style={{ color: colors.ink }}>{label}</Text>
    </Pressable>;
  };
  const reason = status?.blocked && reasons[status.blocked]?.[zh ? 1 : 0];
  const problem = observation?.unknown ? (zh ? "上次同步结果未确认。刷新只查询原操作。" : "Sync is unconfirmed. Refresh to check the original operation.")
    : error || observation?.failed ? (zh ? "无法确认分支状态，请刷新后再试。" : "Could not confirm branch status. Refresh before trying again.") : reason;
  return <View style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.border }]} testID="newTask.branchSync">
    {status && <>
      <Text style={[styles.mono, { color: colors.ink }]}>{status.branch}
        {!status.remoteOnly && status.remote && status.remoteBranch ? ` → ${status.remote}/${status.remoteBranch}` : ""}</Text>
      <Text style={{ color: colors.muted }}>{zh ? `领先 ${status.ahead} · 落后 ${status.behind} · 改动文件 ${status.dirtyFiles}`
        : `Ahead ${status.ahead} · Behind ${status.behind} · Changed files ${status.dirtyFiles}`}</Text>
    </>}
    {problem && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{problem}</Text>}
    {status?.conflictFiles.slice(0, 6).map(path => <Text style={[styles.mono, { color: colors.ink }]} key={path}>{path}</Text>)}
    {!busy && !problem && observation?.updated !== undefined && <Text accessibilityLiveRegion="polite" style={{ color: colors.ink }}>
      {observation.updated ? (zh ? `已同步 ${observation.updated} 个提交` : `Commits synced · ${observation.updated}`)
        : status?.ahead ? (zh ? "保留本地领先的提交" : "Local commits kept") : (zh ? "分支已是最新" : "Branch is up to date")}
    </Text>}
    <View style={styles.row}>
      {action(busy ? (zh ? "正在检查分支…" : "Checking branch…") : (zh ? "刷新状态" : "Refresh status"), false)}
      {action(status?.remoteOnly ? (zh ? "获取远端分支" : "Fetch remote branch") : (zh ? "同步分支" : "Sync branch"), true)}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  panel: { padding: 12, gap: 8, borderWidth: 1, borderRadius: mobileRadius.control },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  button: { minHeight: 44, padding: 10, borderWidth: 1, borderRadius: mobileRadius.control, justifyContent: "center" },
  mono: { fontFamily: "monospace", fontSize: 13, lineHeight: 20 },
  disabled: { opacity: 0.45 }
});
