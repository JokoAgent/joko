import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import type { CheckoutChoice, CheckoutReceipt, CheckoutReview, ProjectCheckout } from "@joko/connection-transport";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobileTargetWorktreeSource } from "./network";
import { mobileRadius } from "./mobile-surface-style";

export function MobileProjectCheckout({ api, sources, colors, locale, disabled, onUpdated, onBusy, onIsolate }: {
  readonly api: ProjectCheckout;
  readonly sources: readonly MobileTargetWorktreeSource[];
  readonly colors: Pick<MobilePartnersColors, "border" | "surface" | "ink" | "muted" | "negative">;
  readonly locale: MobileSupportedLocale;
  readonly disabled: boolean;
  readonly onUpdated: (signal: AbortSignal) => Promise<void>;
  readonly onBusy: (busy: boolean) => void;
  readonly onIsolate: (ref: string) => void;
}) {
  const zh = locale === "zh-CN";
  const [query, setQuery] = useState(""), [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<CheckoutReview>();
  const [prompt, setPrompt] = useState<CheckoutReview>();
  const [receipt, setReceipt] = useState<CheckoutReceipt>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const lifetime = useRef<AbortController | undefined>(undefined), flight = useRef(false);
  const callbacks = useRef({ onUpdated, onBusy }); callbacks.current = { onUpdated, onBusy };
  const waiting = !!receipt && receipt.state !== "complete";
  const explanation = (code: string) => {
    switch (code) {
      case "BUSY": return zh ? "此项目有任务正在运行。" : "A task is running in this project.";
      case "GIT_OPERATION": return zh ? "请先完成当前 Git 操作并解决冲突。" : "Finish the current Git operation and resolve conflicts first.";
      case "OCCUPIED": return zh ? "此分支已在其他工作树中打开。" : "Another worktree is using this branch.";
      case "IGNORED_COLLISION": return zh ? "切换会覆盖 Git 忽略的文件。" : "Switching would overwrite ignored files.";
      case "MISSING": return zh ? "找不到所选分支或当前提交。" : "The branch or current commit is unavailable.";
      case "MASKED": return zh ? "请先检查 Git 索引中隐藏的修改。" : "Check the changes hidden by Git index flags first.";
      case "DIRTY_TREE": return zh ? "请先处理当前分支上的本地更改。" : "Resolve the current local changes first.";
      case "FETCH_FAILED": return zh ? "无法刷新所选远端分支，请检查远端是否可用。" : "Could not fetch the selected branch. Check the remote.";
      case "DIVERGED": return zh ? "同名本地分支与远端不一致，请先检查同步状态。" : "The local and remote refs differ. Check the branch sync status first.";
      case "CHECKOUT_CONFLICT": return zh ? "无法安全地携带更改，请检查冲突或暂存。" : "The changes overlap. Check conflicts or stash the edits.";
      default: return zh ? "项目或分支已变化，请刷新后再试。" : "Check the project and refresh the branch before trying again.";
    }
  };
  const run = async (action: (signal: AbortSignal) => Promise<void>, editing = false) => {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || flight.current || editing && (disabled || waiting)) return;
    flight.current = true;
    setBusy(true); setError("");
    if (editing) callbacks.current.onBusy(true);
    try { await action(signal); }
    catch {
      if (!signal.aborted) {
        setPrompt(undefined);
        setError(explanation("CHANGED"));
      }
    } finally {
      if (!signal.aborted) {
        flight.current = false;
        setBusy(false);
        if (editing) callbacks.current.onBusy(false);
      }
    }
  };
  const refresh = () => run(async signal => {
    setPrompt(undefined);
    const saved = await api.resume(signal);
    if (signal.aborted) return;
    setReceipt(saved); setCurrent(undefined);
    const latest = await api.review("", signal);
    if (signal.aborted) return;
    setCurrent(latest);
    if (saved?.state === "complete" && !saved.ok) setError(explanation(saved.conflictCode));
    if (saved?.state === "complete" && saved.ok && saved.review.revision === latest.revision) await callbacks.current.onUpdated(signal);
  });
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    flight.current = false;
    void refresh();
    return () => { controller.abort(); callbacks.current.onBusy(false); };
  }, [api.ownerKey]);
  useEffect(() => {
    if (!busy && receipt?.state === "pending") {
      const timer = setTimeout(() => { void refresh(); }, 2000);
      return () => clearTimeout(timer);
    }
  }, [busy, receipt]);

  const perform = async (review: CheckoutReview, choice: CheckoutChoice, signal: AbortSignal) => {
    const result = await api.apply(review, choice, signal);
    if (signal.aborted) return;
    setReceipt(result); setPrompt(undefined);
    if (result.state !== "complete") { setCurrent(undefined); return; }
    setCurrent(result.review);
    if (!result.ok) setError(explanation(result.conflictCode));
    if (result.ok || result.undoApplied) {
      setQuery(""); setOpen(false);
      await callbacks.current.onUpdated(signal);
    }
  };
  const pick = (source: MobileTargetWorktreeSource) => void run(async signal => {
    const review = await api.review(source.ref, signal);
    if (signal.aborted) return;
    if (review.blocked || review.status.dirtyFiles) setPrompt(review);
    else await perform(review, { kind: "clean" }, signal);
  }, true);
  const action = (label: string, press: () => void, unavailable = false) => {
    const locked = disabled || busy || unavailable;
    return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: locked }}
      onPress={press} disabled={locked} style={[styles.choice, { backgroundColor: colors.surface, borderColor: colors.border },
        locked && styles.disabled]}><Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  };
  const filtered = sources.filter(row => [row.ref, row.displayName, row.commit].some(field =>
    field.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())));
  const branch = current?.status.branch || current?.status.headCommit;
  const name = current?.status.branch || current?.status.headCommit.slice(0, 10);
  const search = zh ? "查找项目分支" : "Find a project branch";
  const active = receipt?.state === "complete" && receipt.ok && current?.revision === receipt.review.revision ? receipt : undefined;
  return <View style={styles.section} testID="newTask.projectCheckout">
    {action((zh ? "切换项目分支" : "Switch project branch") + (name ? " · " + name : ""),
      () => { setOpen(!open); setQuery(""); setPrompt(undefined); }, waiting)}
    {busy && <Text style={{ color: colors.muted }}>{zh ? "正在检查项目…" : "Checking project…"}</Text>}
    {waiting && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
      {zh ? "切换结果尚未确认，请查询原操作。" : "Branch change unconfirmed. Check the original operation."}</Text>}
    {!!error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{error}</Text>}
    {(open || waiting || !!error) && action(zh ? "刷新项目分支" : "Refresh project branch", () => void refresh())}
    {receipt?.state === "unknown" && current && <View style={styles.section}>
      <Text style={{ color: colors.ink }}>{current.status.branch || "HEAD"} · {current.status.headCommit.slice(0, 10)}</Text>
      {current.files.map(file => <Text style={{ color: colors.ink }} key={file.path}>{file.status} {file.path}</Text>)}
      {!!current.blocked && <Text style={{ color: colors.negative }}>{explanation(current.blocked)}</Text>}
      {action(zh ? "我已核对项目现状" : "I have checked the project", () => void run(async signal => {
        await api.acknowledgeUnknown(receipt.operationId, current, signal);
        if (!signal.aborted) {
          setReceipt(undefined); setOpen(false);
          await callbacks.current.onUpdated(signal);
        }
      }), !!current.blocked)}
    </View>}
    {active && <Text accessibilityLiveRegion="polite" style={{ color: colors.ink }}>
      {active.undoApplied ? (zh ? "已撤销切换" : "Switch undone") : active.previousBranch
        ? (zh ? "已切换到 " : "Switched to ") + name : (zh ? "已恢复暂存的更改" : "Stashed changes restored")}
      {active.fetchedCommits > 0 ? (zh ? " · 已获取提交 " : " · Commits fetched ") + active.fetchedCommits : ""}
      {active.stashCommit ? (zh ? " · 更改已暂存" : " · Changes stashed") : ""}
    </Text>}
    {!!active?.previousBranch && active.previousBranch !== branch && action(zh ? "撤销切换" : "Undo switch",
      () => void run(signal => perform(active.review, { kind: "undo", operationId: active.operationId }, signal), true))}
    {current?.stashes.filter(item => item.branch === branch).map(item =>
      <View key={item.commit}>{action((zh ? "恢复暂存的更改" : "Restore stashed changes") + " · " + item.commit.slice(0, 10),
        () => void run(signal => perform(current, { kind: "restore", stash: item.commit }, signal), true),
        waiting || !!current.blocked || !!current.status.dirtyFiles)}</View>)}
    {open && !prompt && !waiting && <>
      <TextInput accessibilityLabel={search} placeholder={search} placeholderTextColor={colors.muted} autoCapitalize="none"
        autoCorrect={false} value={query} editable={!busy && !disabled} onChangeText={setQuery}
        style={[styles.choice, { color: colors.ink, backgroundColor: colors.surface, borderColor: colors.border }]} />
      {filtered.length === 0 && <Text style={{ color: colors.muted }}>{zh ? "未找到匹配分支" : "No matching branches"}</Text>}
      {filtered.map(row => <View key={row.ref}>{action(row.displayName, () => pick(row), !row.remote && row.ref === "refs/heads/" + branch)}
        <Text style={{ color: colors.muted }}>{row.remote ? (zh ? "远端 · " : "Remote · ") : ""}{row.commit.slice(0, 10)}</Text>
      </View>)}
    </>}
    {prompt && <View style={styles.section}>
      <Text accessibilityRole="header" style={{ color: colors.ink }}>
        {prompt.status.branch || "HEAD"} → {prompt.destination || prompt.sourceRef}</Text>
      {!!prompt.blocked && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{explanation(prompt.blocked)}</Text>}
      {prompt.ignoredCollisions.map(path => <Text key={path} style={{ color: colors.ink }}>{path}</Text>)}
      {!!prompt.files.length && <Text style={{ color: colors.muted }}>{zh ? "本地更改" : "Local changes"} · {prompt.files.length}</Text>}
      {prompt.files.map(file => <Text key={file.path} style={{ color: colors.ink }}>{file.status} {file.path}
        {file.added !== undefined ? " +" + file.added + " −" + file.removed : ""}</Text>)}
      {prompt.status.sessions.map(session => <Text key={session.sessionId} style={{ color: colors.muted }}>
        {session.title} · {session.running ? (zh ? "运行中" : "Running") : (zh ? "将使用新分支" : "Will use the new branch")}</Text>)}
      {!prompt.blocked && <>
        {!prompt.carryAllowed && <Text style={{ color: colors.negative }}>{explanation("CHECKOUT_CONFLICT")}</Text>}
        {action(zh ? "携带更改并切换" : "Carry changes and switch",
          () => void run(signal => perform(prompt, { kind: "carry" }, signal), true), !prompt.carryAllowed)}
        {action(zh ? "暂存并切换" : "Stash and switch",
          () => void run(signal => perform(prompt, { kind: "stash" }, signal), true))}
      </>}
      {action(zh ? "在独立工作树中打开" : "Use an isolated Worktree", () => onIsolate(prompt.sourceRef),
        prompt.blocked === "MISSING")}
      {action(zh ? "取消" : "Cancel", () => setPrompt(undefined))}
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  section: { gap: 8 },
  choice: { minHeight: 44, borderWidth: 1, borderRadius: mobileRadius.control, padding: 12, justifyContent: "center" },
  disabled: { opacity: 0.45 }
});
