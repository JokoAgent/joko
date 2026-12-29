import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { ExtraDirectoryAccess, projectDirectoryLabel, projectInitialsIcon } from "@joko/contracts";
import { mobileRadius } from "./mobile-surface-style";
import { projectPathKey, type MobileProjectApi, type MobileProjectDirectory, type MobileProjectReview } from "./mobile-projects";
import { MobileProjectArtwork, MobileProjectIcon, useMobileProjectArtwork } from "./MobileProjectIcon";
import { MobileProjectIconEditor } from "./MobileProjectIconEditor";
import { MobileProjectDirectories, MobileProjectDirectoryPicker } from "./MobileProjectDirectories";
import { ProjectButton, projectText, profileStyles as s, type ProjectControls } from "./MobileProjectControls";

interface SettingsProps extends ProjectControls {
  readonly api: MobileProjectApi | undefined;
  readonly onClose: () => void;
  readonly onRefresh: (pending: boolean) => Promise<void>;
}

export function MobileProjectSettingsButton({ colors, locale, api, onOpen, disabled }: ProjectControls & {
  readonly api: MobileProjectApi; readonly onOpen: (id: string) => void; readonly disabled?: boolean;
}) {
  const name = api.target.displayName;
  return <Pressable accessibilityRole="button" disabled={disabled} accessibilityState={{ disabled }}
    accessibilityLabel={projectText(locale)("Project settings for " + name, name + " 的项目设置")}
    onPress={() => onOpen(api.target.targetId)} style={styles.edit}>
    <MobileProjectArtwork api={api} colors={colors} />
  </Pressable>;
}

export function MobileProjectSettingsSheet(props: SettingsProps) {
  const [generation, setGeneration] = useState(0);
  return <ProjectForm {...props} key={generation} reset={() => setGeneration(value => value + 1)} />;
}

function ProjectForm({ api, colors, locale, onClose, onRefresh, reset }: SettingsProps & { readonly reset: () => void }) {
  const t = projectText(locale), ink = { color: colors.ink }, muted = { color: colors.muted };
  const [original, setOriginal] = useState(api?.target);
  const [name, setName] = useState(original?.displayName ?? "");
  const [icon, setIcon] = useState(original?.projectIcon ?? "");
  const [silenced, setSilenced] = useState(!!original?.projectNotificationsMuted);
  const [review, setReview] = useState<MobileProjectReview>(), [rows, setRows] = useState<readonly MobileProjectDirectory[]>([]);
  const [phase, setPhase] = useState<"profile" | "icon" | "directory" | "discard" | "confirm">("profile");
  const [reviewFailed, setReviewFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<"error" | "pending" | "refresh" | "changed">();
  const [busy, setBusy] = useState(false), [copy, setCopy] = useState<"done" | "failed">();
  const [reload, setReload] = useState(false);
  const latest = useRef(api); latest.current = api;
  const lifetime = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!original && api) {
      setOriginal(api.target); setName(api.target.displayName); setIcon(api.target.projectIcon || "");
      setSilenced(!!api.target.projectNotificationsMuted);
    }
  }, [original, api]);
  const changed = !!api && original?.version?.revision?.value !== api.target.version?.revision?.value;
  const owner = !changed && api?.review ? api.ownerKey : undefined;
  const local = useMobileProjectArtwork(changed ? undefined : api);
  useEffect(() => {
    const read = latest.current?.review;
    if (!owner || !read || review) return;
    const controller = new AbortController();
    setReviewFailed(false);
    void read(controller.signal).then(result => {
      if (!controller.signal.aborted) { setReview(result); setRows(result.directories); }
    }).catch(() => { if (!controller.signal.aborted) setReviewFailed(true); });
    return () => controller.abort();
  }, [owner, review, attempt]);

  const pending = !!api?.pending || outcome === "pending";
  const stale = changed || outcome === "changed" || outcome === "refresh";
  const disabled = !api || busy || pending || stale;
  const valid = !!name.trim() && name.trim().length <= 80 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(name.trim());
  const directoriesChanged = !!review && (review.directories.length !== rows.length || rows.some((item, index) =>
    item.serverPath !== review.directories[index]?.serverPath || item.access !== review.directories[index]?.access));
  const resendReview = review?.runtimeRefreshPending === true && !directoriesChanged;
  const dirty = name.trim() !== original?.displayName || icon !== (original?.projectIcon || "")
    || silenced !== !!original?.projectNotificationsMuted || directoriesChanged;
  const includeReview = directoriesChanged || resendReview;
  const canSave = !disabled && valid && (dirty || resendReview) && (!includeReview || rows.length <= 10);
  const running = useRef(false);
  const execute = async (action: (signal: AbortSignal) => Promise<void>) => {
    const signal = lifetime.current?.signal;
    if (running.current || !signal || signal.aborted || !api) return;
    running.current = true; setBusy(true);
    try { await action(signal); }
    catch { if (!signal.aborted) setOutcome("error"); }
    finally { running.current = false; if (!signal.aborted) setBusy(false); }
  };
  const save = () => {
    if (!api || !original || !canSave) return;
    void execute(async signal => {
      setOutcome(undefined);
      const result = await api.save({
        ...(name.trim() !== original.displayName && { displayName: name.trim() }),
        ...(icon !== (original.projectIcon || "") && { projectIcon: icon }),
        ...(silenced !== !!original.projectNotificationsMuted && { projectNotificationsMuted: silenced }),
        ...(review && includeReview && { directoryChange: { review, next: rows } })
      }, signal);
      if (signal.aborted) return;
      if (result === "saved") { onClose(); return; }
      setPhase("profile"); setOutcome(result);
    });
  };
  const refresh = () => {
    void execute(async signal => {
      await onRefresh(pending);
      if (!signal.aborted) reset();
    });
  };
  const confirmExit = (refreshing: boolean) => {
    if (busy) return;
    if (dirty && !pending && outcome !== "refresh") { setReload(refreshing); setPhase("discard"); }
    else if (refreshing) refresh();
    else onClose();
  };
  const close = () => {
    if (busy) return;
    if (phase !== "profile") setPhase("profile");
    else confirmExit(false);
  };
  const copyPath = (path: string) => {
    if (disabled) return;
    const signal = lifetime.current?.signal;
    void Clipboard.setStringAsync(path).then(ok => { if (!signal?.aborted) setCopy(ok ? "done" : "failed"); },
      () => { if (!signal?.aborted) setCopy("failed"); });
  };
  const ssh = api?.target.location?.kind.case === "sshHost" ? api.target.location.kind.value : undefined;
  const directory = ssh?.workspaceRootDisplay ?? api?.workspace.serverPathDisplay ?? "";
  const warning = pending ? t("Waiting for the original save receipt. Check its status before editing again.", "正在等待原保存回执，请先核对状态。")
    : outcome === "refresh" ? t("Saved. The running task still needs to refresh its directory access.", "项目已保存，运行中的任务仍需刷新目录权限。")
    : stale ? t("This project changed. Reload before saving.", "项目已变更，请重新载入后再保存。")
    : outcome === "error" ? t("Could not save or refresh the project. Check the connection and permissions.", "无法保存或刷新项目，请检查连接和权限。")
    : !api ? t("Waiting for the paired computer…", "正在等待已配对的电脑…") : undefined;
  return <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={close}>
    <View style={styles.root}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("Close settings", "关闭设置")} style={styles.backdrop} onPress={close} />
      <SafeAreaView accessibilityViewIsModal edges={["bottom", "left", "right"]}
        style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={[s.heading, s.fill, ink]}>{phase === "icon" ? t("Project icon", "项目图标")
            : phase === "directory" ? t("Add directory", "添加目录") : t("Project settings", "项目设置")}</Text>
          <ProjectButton colors={colors} label={t("Close", "关闭")} disabled={busy} onPress={close} />
        </View>
        {!!warning && <View style={s.section}>
          <Text accessibilityLiveRegion="polite" style={ink}>{warning}</Text>
          {(pending || stale) && <ProjectButton colors={colors} label={pending ? t("Check status", "核对状态") : t("Reload", "重新载入")}
            disabled={busy || !api} onPress={() => confirmExit(true)} />}
        </View>}
        <ScrollView key={phase} keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets contentContainerStyle={styles.scroll}>
          {phase === "discard" ? <>
            <Text style={ink}>{t("Discard unsaved project changes?", "放弃尚未保存的项目更改吗？")}</Text>
            <ProjectButton colors={colors} label={t("Keep editing", "继续编辑")} onPress={close} />
            <ProjectButton colors={colors} warning label={t("Discard changes", "放弃更改")} disabled={busy} onPress={reload ? refresh : onClose} />
          </> : phase === "icon" ? <MobileProjectIconEditor colors={colors} locale={locale} api={disabled ? undefined : api}
            value={icon} local={local} name={name} onChange={setIcon} onClose={close} />
          : phase === "directory" ? api?.browse && !disabled && <MobileProjectDirectoryPicker key={api.ownerKey}
            colors={colors} locale={locale} browse={(path, signal) => api.browse!(path, signal, review)}
            hostId={ssh?.hostId} blocked={[directory, ...rows.map(row => row.serverPath)]}
            onChoose={path => {
              const previous = review?.directories.find(row => projectPathKey(row.serverPath) === projectPathKey(path));
              setRows([...rows, previous ?? { serverPath: path, access: ExtraDirectoryAccess.READ_WRITE }]); close();
            }} onClose={close} />
          : phase === "confirm" ? <>
            <Text style={[s.heading, ink]}>{t("Review directory access", "确认目录授权")}</Text>
            {ssh && <Text style={muted}>SSH · {ssh.hostId} · {directory}</Text>}
            <Text style={ink}>{t("These will be the additional directories for ", "以下将是项目的全部附加目录 · ")}{name.trim()}</Text>
            {!rows.length && <Text style={{ color: colors.negative }}>{t("Remove all additional directories", "移除全部附加目录")}</Text>}
            {rows.map(row => <Text key={row.serverPath} selectable style={ink}>{row.serverPath} · {row.access === ExtraDirectoryAccess.READ_ONLY
              ? t("Read only", "只读") : t("Read and write", "读写")}</Text>)}
            {review?.directories.filter(row => !rows.some(next => next.serverPath === row.serverPath)).map(row =>
              <Text key={row.serverPath} style={{ color: colors.negative }}>{t("Remove ", "移除 ")}{row.serverPath}</Text>)}
            <ProjectButton colors={colors} label={t("Back to editing", "返回编辑")} disabled={busy} onPress={close} />
            <ProjectButton primary colors={colors} label={t("Confirm and save", "确认并保存")} disabled={!canSave} onPress={save} />
          </> : <>
            <View style={s.row}>
              <MobileProjectIcon colors={colors} size={44} value={icon || (local?.kind === "local" ? local.image : projectInitialsIcon(name))} />
              <ProjectButton colors={colors} label={t("Edit icon", "编辑图标")} onPress={() => setPhase("icon")} disabled={disabled} />
            </View>
            <Text style={[s.heading, ink]}>{t("Project name", "项目名称")}</Text>
            <TextInput value={name} onChangeText={setName} maxLength={80} editable={!disabled} accessibilityLabel={t("Project name", "项目名称")}
              autoCorrect={false} style={[s.field, ink, { borderColor: colors.border }]} />
            {!valid && <Text style={{ color: colors.negative }}>{t("Enter a name of up to 80 characters.", "请输入不超过 80 个字符的名称。")}</Text>}
            {!!directory && <View style={s.row}>
              <Text selectable style={[s.detail, s.fill, muted]}>{ssh && "SSH · " + ssh.hostId + " · "}{projectDirectoryLabel(directory)}</Text>
              <ProjectButton colors={colors} label={t("Copy path", "复制路径")} disabled={disabled} onPress={() => copyPath(directory)} />
            </View>}
            {copy && <Text accessibilityLiveRegion="polite" style={muted}>{copy === "done" ? t("Path copied", "路径已复制") : t("Could not copy path", "无法复制路径")}</Text>}
            <Pressable accessibilityRole="switch" accessibilityState={{ checked: silenced, disabled }}
              accessibilityLabel={t("Mute completion notifications", "静音完成通知")} disabled={disabled}
              onPress={() => setSilenced(!silenced)} style={[s.panel, { borderColor: colors.border }]}>
              <View style={s.row}>
                <Text style={[s.heading, ink, s.fill]}>{t("Mute completion notifications", "静音完成通知")}</Text>
                <Text style={ink}>{silenced ? t("On", "开启") : t("Off", "关闭")}</Text>
              </View>
              <Text style={[s.detail, muted]}>{t("Requests for input and errors still notify you.", "需要输入和出错时仍会通知你。")}</Text>
            </Pressable>
            {review ? <>
              {resendReview && <Text style={ink}>{t("The running task needs a directory refresh. Review and save to retry.", "运行中的任务需要刷新目录权限，请确认并保存以重试。")}</Text>}
              <MobileProjectDirectories colors={colors} locale={locale} review={review} rows={rows} onChange={setRows} onCopy={copyPath}
                disabled={disabled} onBrowse={api?.browse && (() => setPhase("directory"))} />
            </> : owner && (reviewFailed ? <ProjectButton colors={colors} label={t("Retry loading directories", "重试读取目录")}
              disabled={disabled} onPress={() => setAttempt(count => count + 1)} /> : <ActivityIndicator color={colors.accent} />)}
          </>}
        </ScrollView>
        {phase === "profile" && <ProjectButton primary colors={colors} disabled={!canSave}
          label={includeReview ? t("Review changes", "核对更改") : t("Save", "保存")}
          onPress={includeReview ? () => setPhase("confirm") : save} />}
        {busy && <ActivityIndicator color={colors.accent} />}
      </SafeAreaView>
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: "flex-end" },
  backdrop: { position: "absolute", inset: 0, backgroundColor: "rgba(0,0,0,0.38)" },
  sheet: { borderTopWidth: 1, borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet,
    maxHeight: "90%", padding: 18, gap: 12 },
  scroll: { gap: 14, paddingBottom: 8 },
  edit: { width: 44, height: 44, alignItems: "center", justifyContent: "center" }
});
