import { create } from "@bufbuild/protobuf";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { CapabilitySupport, ExtraDirectoryAccess as Access, ProjectCreationDraftSchema, capabilityNames, parseProjectIcon,
  parseProjectRepository, projectDirectoryLabel, projectInitialsIcon, type GetProjectCreationReviewResponse, type ProjectCreationDraft, type Snapshot } from "@joko/contracts";
import type { MobileClient } from "./mobile-client";
import type { MobileProjectCreationApi, MobileProjectDirectory } from "./mobile-projects";
import { mobileRadius } from "./mobile-surface-style";
import { MobileProjectIcon } from "./MobileProjectIcon";
import { MobileProjectIconEditor } from "./MobileProjectIconEditor";
import { MobileProjectDirectories, MobileProjectDirectoryPicker } from "./MobileProjectDirectories";
import { MobileProjectImports } from "./MobileProjectImports";
import { ProjectButton, projectText, profileStyles as s, type ProjectControls } from "./MobileProjectControls";

type CreationProps = ProjectControls & {
  readonly api: MobileProjectCreationApi | undefined;
  readonly backends: Snapshot["backends"];
  readonly onClose: () => void;
  readonly onCreated: (targetId: string) => void;
};

export function useMobileProjectCreation(client: MobileClient, owner: Snapshot | undefined, controls: ProjectControls,
  onCreated?: (id: string) => void) {
  const [presenting, setPresenting] = useState<string>();
  const api = client.projectCreationApi?.();
  const key = client.partnerNetworkPresentationKey?.();
  useEffect(() => { if (presenting && key !== presenting) setPresenting(undefined); }, [presenting, key]);
  const backends = owner?.backends;
  const open = api && key && backends?.length ? () => {
    if (client.partnerNetworkPresentationKey() === key && client.projectCreationApi()?.ownerKey === api.ownerKey) setPresenting(key);
  } : undefined;
  const close = () => setPresenting(undefined);
  const sheet = presenting && presenting === key && backends
    ? <MobileProjectCreationSheet {...controls} key={key} api={api} backends={backends} onClose={close}
        onCreated={id => {
          if (client.partnerNetworkPresentationKey() !== presenting || !api || client.projectCreationApi()?.ownerKey !== api.ownerKey) return;
          close(); onCreated?.(id);
        }} /> : null;
  return { open, sheet };
}

function supportedModes(backend: Snapshot["backends"][number] | undefined) {
  const ability = backend?.capabilities?.capabilities.find(item => item.name === capabilityNames.workspaceExtraDirs);
  if (!ability || ability.support !== CapabilitySupport.SUPPORTED) return [];
  const options = ability.options?.kind;
  const modes = [Access.READ_ONLY, Access.READ_WRITE] as const;
  return modes.filter(mode => !options || options.case === "workspace" && options.value.extraDirectoryAccess.includes(mode));
}

interface DraftFields {
  backendId: string;
  displayName: string;
  projectIcon: string;
  projectNotificationsMuted: boolean;
  source: "existing" | "new" | "repo";
  path: string;
  pathWasTyped?: boolean;
  exact: boolean;
  repositoryUrl: string;
  shallow: boolean;
  directories: readonly MobileProjectDirectory[];
  replaceImportOperationId: string;
}

type Page = "edit" | "review" | "icon" | "path" | "extra" | "imports" | "discard";

export function MobileProjectCreationSheet({ colors, locale, api, backends, onClose, onCreated }: CreationProps) {
  const t = projectText(locale), ink = { color: colors.ink }, muted = { color: colors.muted };
  const borderColor = colors.border, field = [s.field, ink, { borderColor }];
  const [page, setPage] = useState<Page>(api?.pendingIds.length ? "imports" : "edit");
  const emptyDraft = (): DraftFields => ({ backendId: backends[0]?.backendId ?? "", displayName: "", projectIcon: "",
    projectNotificationsMuted: false, source: "new", path: "", exact: false, repositoryUrl: "", shallow: false, directories: [],
    replaceImportOperationId: "" });
  const [input, setInput] = useState<DraftFields>(emptyDraft);
  const [replacement, setReplacement] = useState<ProjectCreationDraft>();
  const [confirmation, setConfirmation] = useState<{ draft: ProjectCreationDraft; review: GetProjectCreationReviewResponse }>();
  const [submitted, setSubmitted] = useState<string>();
  const [dirty, setDirty] = useState(false), [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const [copy, setCopy] = useState<boolean>();
  const request = useRef<AbortController | undefined>(undefined);
  const backend = backends.find(item => item.backendId === input.backendId);
  const modes = supportedModes(backend);
  const address = input.source === "repo" ? parseProjectRepository(input.repositoryUrl.trim()) : undefined;
  const exact = input.source === "existing" || input.source === "repo" && input.exact;
  const path = input.pathWasTyped ? input.path.trim() : input.path;
  const name = input.displayName.trim() || address?.name || "";
  const disabled = !api || busy;
  const valid = !disabled && !!backend && (input.source !== "repo" || !!address) && (!exact || !!input.path.trim())
    && (!input.projectIcon || parseProjectIcon(input.projectIcon) !== undefined)
    && input.directories.every(item => modes.includes(item.access));
  const change = (patch: Partial<DraftFields>) => {
    setInput(previous => ({ ...previous, ...patch }));
    setDirty(true); setApproved(false); setConfirmation(undefined); setError(false); setCopy(undefined);
  };
  useEffect(() => {
    if (request.current) {
      request.current = undefined; setBusy(false);
      if (page === "review") { setPage("imports"); setInput(emptyDraft()); setDirty(false); }
    } else if (page === "review") setPage("edit");
    setConfirmation(undefined); setApproved(false);
    return () => request.current?.abort();
  }, [api?.ownerKey]);
  const close = () => {
    if (busy) return;
    if (page === "edit" || page === "imports" && !dirty) {
      if (dirty) setPage("discard");
      else onClose();
    } else { setPage("edit"); setError(false); setApproved(false); setConfirmation(undefined); setReplacement(undefined); }
  };
  const retry = (draft: ProjectCreationDraft) => {
    const { backendId, displayName, projectIcon, projectNotificationsMuted, repositoryUrl, shallow, replaceImportOperationId } = draft;
    change({ backendId, displayName, projectIcon, projectNotificationsMuted, source: "repo", exact: !!draft.serverPath,
      path: draft.serverPath || draft.parentPath, pathWasTyped: false, repositoryUrl, shallow, replaceImportOperationId,
      directories: draft.directories.map(({ serverPath, access }) => ({ serverPath,
        access: access === Access.READ_WRITE ? Access.READ_WRITE : Access.READ_ONLY })) });
    setReplacement(undefined); setSubmitted(undefined); setPage("edit");
  };
  const submit = async () => {
    if (!api || !valid || request.current || confirmation && input.directories.length && !approved) return;
    const controller = new AbortController(), { signal } = controller;
    request.current = controller;
    setBusy(true); setError(false);
    try {
      if (!confirmation) {
        const draft = create(ProjectCreationDraftSchema, {
          backendId: input.backendId, displayName: input.displayName.trim(), projectIcon: input.projectIcon,
          projectNotificationsMuted: input.projectNotificationsMuted, serverPath: exact ? path : "",
          parentPath: exact ? "" : path, repositoryUrl: address?.url ?? "", shallow: !!address && input.shallow,
          replaceImportOperationId: address ? input.replaceImportOperationId : "",
          directories: input.directories.map(row => ({ ...row }))
        });
        const review = await api.review(draft, signal);
        if (!signal.aborted) { setConfirmation({ review, draft }); setApproved(false); setPage("review"); }
        return;
      }
      const result = await api.submit(confirmation.draft, confirmation.review, signal);
      if (signal.aborted) return;
      if (result.receipt.state === "created") { onCreated(result.receipt.targetId); return; }
      if (result.receipt.state === "failed" && result.receipt.code === "REVIEW_REQUIRED") {
        setError(true); setPage("edit"); setConfirmation(undefined); setApproved(false); return;
      }
      setInput(emptyDraft()); setDirty(false); setSubmitted(result.operationId); setPage("imports"); setConfirmation(undefined); setApproved(false);
    } catch {
      if (!signal.aborted) {
        setPage(confirmation ? "imports" : "edit"); setError(true); setConfirmation(undefined); setApproved(false);
      }
    } finally { if (!signal.aborted) { request.current = undefined; setBusy(false); } }
  };
  const copyPath = (path: string) => {
    void Clipboard.setStringAsync(path).then(setCopy, () => setCopy(false));
  };
  const pathLabel = exact ? t("Existing directory", "已有目录") : t("Parent directory (optional)", "上级目录（可选）");
  const directorySelect = page === "path" || page === "extra";
  const title = page === "review" ? t("Review project", "核对项目") : page === "imports" ? t("Project imports", "项目导入")
    : page === "icon" ? t("Project icon", "项目图标") : directorySelect ? t("Choose a directory", "选择目录")
    : t("New project", "新建项目");
  const { review, draft } = confirmation ?? {};
  const nameLabel = t("Project name", "项目名称");
  const muteLabel = t("Mute completion notifications", "静音完成通知");
  const shallowLabel = t("Clone latest revision only", "仅克隆最新版本");
  const controls = { colors, locale };
  return <Modal visible transparent animationType="none" statusBarTranslucent onRequestClose={close}>
    <View style={styles.root}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("Close project creation", "关闭新建项目")} style={styles.backdrop} onPress={close} />
      <SafeAreaView accessibilityViewIsModal edges={["bottom", "left", "right"]} style={[styles.sheet, { backgroundColor: colors.surface, borderColor }]}>
        <View style={s.row}>
          <Text accessibilityRole="header" style={[s.heading, s.fill, ink]}>{title}</Text>
          <ProjectButton colors={colors} label={page === "edit" || page === "imports" && !dirty ? t("Close", "关闭") : t("Back", "返回")}
            disabled={busy} onPress={close} />
        </View>
        {!api && <Text style={muted}>{t("Waiting for the paired computer…", "正在等待已配对的电脑…")}</Text>}
        {busy && <ActivityIndicator color={colors.accent} />}
        {error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{page === "imports"
          ? t("Check the original receipt before trying again.", "请核对原回执后再试。")
          : t("Review the project, directory access and connection. If cloning, choose an empty destination.", "请检查项目、目录权限和连接。克隆仓库需要空的目标目录。")}</Text>}
        <ScrollView key={page} automaticallyAdjustKeyboardInsets keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scroll}>
          {page === "discard" ? <>
            <Text style={ink}>{t("Discard this project draft?", "放弃项目草稿吗？")}</Text>
            <ProjectButton colors={colors} label={t("Keep editing", "继续编辑")} onPress={close} />
            <ProjectButton colors={colors} warning label={t("Discard changes", "放弃更改")}
              onPress={() => replacement ? retry(replacement) : onClose()} />
          </> : page === "imports" ? <>
            {api && <MobileProjectImports {...controls} key={api.ownerKey} api={api} submitted={submitted}
              onRetry={next => {
                if (dirty) { setReplacement(next); setPage("discard"); }
                else retry(next);
              }} onCreated={id => dirty ? close() : onCreated(id)} />}
            <ProjectButton colors={colors} label={dirty ? t("Back to draft", "返回草稿") : t("New project", "新建项目")}
              onPress={() => { setError(false); setPage("edit"); }} />
          </> : page === "icon" ? <MobileProjectIconEditor {...controls} name={name} value={input.projectIcon}
            onChange={projectIcon => change({ projectIcon })} onClose={close} />
          : directorySelect ? api?.browse && <MobileProjectDirectoryPicker {...controls} key={api.ownerKey} browse={api.browse} projectRoot={page === "path"}
            blocked={[...input.directories.map(item => item.serverPath), ...(page === "extra" && exact ? [input.path] : [])]}
            onChoose={path => {
              if (page === "path") change({ path, pathWasTyped: false });
              else if (modes[0]) change({ directories: [...input.directories, { serverPath: path, access: modes[0] }] });
              close();
            }} onClose={close} />
          : page === "review" && review && draft ? <>
            <View style={s.row}>
              <MobileProjectIcon colors={colors} size={44} value={draft.projectIcon || projectInitialsIcon(review.displayName)} />
              <Text style={[s.heading, ink, s.fill]}>{review.displayName}</Text>
            </View>
            <Text style={muted}>{backend?.displayName || input.backendId}</Text>
            <Text style={ink}>{review.existingDirectory ? t("Register this directory", "登记此目录") : t("Create this directory", "创建此目录")}</Text>
            {review.serverPath !== review.requestedPath && <Text selectable style={muted}>
              {t("Already in use · ", "已被占用 · ")}{review.requestedPath}</Text>}
            <Text selectable style={ink}>{projectDirectoryLabel(review.serverPath)}</Text>
            {!!review.repositoryUrl && <>
              <Text selectable style={ink}>{review.repositoryUrl}</Text>
              {draft.shallow && <Text style={ink}>{shallowLabel}</Text>}
              <Text style={muted}>{t("The computer will contact this repository using its Git access.", "电脑将使用自身的 Git 权限连接此仓库。")}</Text>
            </>}
            {draft.projectNotificationsMuted && <Text style={ink}>{muteLabel}</Text>}
            <Text style={muted}>{t("The new project starts untrusted. Review it before granting trust.", "新项目初始为未信任状态，请在检查后再授予信任。")}</Text>
            {draft.directories.length > 0 && <>
              <Text style={[s.heading, ink]}>{t("Additional directories", "附加目录")}</Text>
              {draft.directories.map((item, index) => <View style={[s.panel, { borderColor }]} key={item.serverPath}>
                <Text selectable style={ink}>{index + 1}. {item.serverPath}</Text>
                <Text style={ink}>{item.access === Access.READ_WRITE ? t("Read and write", "读写") : t("Read only", "只读")}</Text>
              </View>)}
              <ProjectButton colors={colors} selected={approved} disabled={disabled}
                label={t("Allow the listed directory access", "允许以上目录访问权限")} onPress={() => setApproved(!approved)} />
            </>}
            <ProjectButton colors={colors} primary disabled={!valid || !!draft.directories.length && !approved}
              label={review.repositoryUrl ? t("Clone and create project", "克隆并创建项目") : t("Create project", "创建项目")}
              onPress={() => void submit()} />
          </> : <>
            <View style={s.row}>
              <Text style={[s.heading, s.fill, ink]}>{t("On the paired computer", "在已配对的电脑上")}</Text>
              <ProjectButton colors={colors} label={t("Project imports", "项目导入")} disabled={disabled}
                onPress={() => { setError(false); setSubmitted(undefined); setPage("imports"); }} />
            </View>
            <View style={s.row}>
              {(["new", "existing", "repo"] as const).map(source =>
                <ProjectButton key={source} colors={colors} disabled={disabled} selected={input.source === source}
                  label={source === "new" ? t("New folder", "新建文件夹") : source === "existing" ? t("Existing folder", "已有文件夹")
                    : t("Git repository", "Git 仓库")}
                  onPress={() => { if (input.source !== source) change({ source, path: "", exact: false, replaceImportOperationId: "" }); }} />)}
            </View>
            <Text style={muted}>{t("Backend", "后端")}</Text>
            <View style={s.row}>
              {backends.map(item => <ProjectButton key={item.backendId} colors={colors} disabled={disabled} selected={input.backendId === item.backendId}
                label={item.displayName || item.backendId} onPress={() => change({ backendId: item.backendId })} />)}
            </View>
            {!backend && <Text style={{ color: colors.negative }}>{t("Select an available backend.", "请选择可用的后端。")}</Text>}
            {input.source === "repo" && <>
              <Text style={muted}>{t("Repository URL", "仓库地址")}</Text>
              <TextInput value={input.repositoryUrl} maxLength={4096} accessibilityLabel={t("Repository URL", "仓库地址")} editable={!disabled}
                onChangeText={repositoryUrl => change({ repositoryUrl })} autoCorrect={false} autoCapitalize="none" style={field} />
              {!!input.repositoryUrl && !address && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
                {t("Use a Git repository address without embedded credentials.", "请使用不含凭据的 Git 仓库地址。")}</Text>}
              <ProjectButton colors={colors} label={shallowLabel} disabled={disabled} selected={input.shallow}
                onPress={() => change({ shallow: !input.shallow })} />
              <ProjectButton colors={colors} label={t("Use an existing empty folder", "使用已有空文件夹")}
                disabled={disabled} selected={input.exact} onPress={() => change({ exact: !input.exact, path: "" })} />
            </>}
            <Text style={muted}>{nameLabel}</Text>
            <View style={s.row}>
              <ProjectButton colors={colors} disabled={disabled} label={t("Project icon", "项目图标")} onPress={() => setPage("icon")}>
                <MobileProjectIcon colors={colors} size={32} value={input.projectIcon || projectInitialsIcon(name || "Project")} />
              </ProjectButton>
              <TextInput value={input.displayName} autoCorrect={false} maxLength={80} accessibilityLabel={nameLabel}
                placeholder={address?.name || t("Automatic name", "自动命名")} placeholderTextColor={colors.muted}
                editable={!disabled} onChangeText={displayName => change({ displayName })} style={[...field, s.fill]} />
            </View>
            <Text style={muted}>{pathLabel}</Text>
            <View style={s.row}>
              <TextInput value={input.path} editable={!disabled} autoCorrect={false} autoCapitalize="none" maxLength={4096}
                accessibilityLabel={pathLabel} style={[...field, s.fill]} onChangeText={path => change({ path, pathWasTyped: true })} />
              {api?.browse && <ProjectButton colors={colors} disabled={disabled} label={t("Browse", "浏览")} onPress={() => setPage("path")} />}
            </View>
            <ProjectButton colors={colors} disabled={disabled} label={muteLabel} selected={input.projectNotificationsMuted}
              onPress={() => change({ projectNotificationsMuted: !input.projectNotificationsMuted })} />
            {(modes.length > 0 && api?.browse || input.directories.length > 0) && <MobileProjectDirectories {...controls} modes={modes}
              review={{ directories: [], canAdd: !!modes.length, reviewKey: "", runtimeRefreshPending: false }} rows={input.directories}
              disabled={disabled} onCopy={copyPath} onChange={directories => change({ directories })}
              onBrowse={api?.browse ? () => setPage("extra") : undefined} />}
            {copy !== undefined && <Text style={muted}>{copy ? t("Path copied", "路径已复制") : t("Could not copy the path.", "无法复制路径。")}</Text>}
            <ProjectButton colors={colors} primary disabled={!valid} label={t("Review project", "核对项目")} onPress={() => void submit()} />
          </>}
        </ScrollView>
      </SafeAreaView>
    </View>
  </Modal>;
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: "flex-end" },
  backdrop: { position: "absolute", inset: 0, backgroundColor: "rgba(0,0,0,0.38)" },
  sheet: { borderTopWidth: 1, borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet,
    maxHeight: "90%", padding: 18, gap: 12 },
  scroll: { gap: 14, paddingBottom: 8 }
});
