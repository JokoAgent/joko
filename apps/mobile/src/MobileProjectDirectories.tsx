import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, TextInput, View } from "react-native";
import { ExtraDirectoryAccess, projectDirectoryLabel } from "@joko/contracts";
import { ProjectButton, projectText, profileStyles as s, type ProjectControls } from "./MobileProjectControls";
import { projectPathKey, type MobileProjectApi, type MobileProjectDirectory, type MobileProjectReview } from "./mobile-projects";

export function MobileProjectDirectoryPicker({ colors, locale, browse, blocked, onChoose, onClose, hostId, projectRoot }: ProjectControls & {
  readonly projectRoot?: boolean;
  readonly hostId?: string | undefined;
  readonly browse: NonNullable<MobileProjectApi["browse"]>;
  readonly blocked: readonly string[];
  readonly onChoose: (path: string) => void;
  readonly onClose: () => void;
}) {
  const t = projectText(locale), ink = { color: colors.ink }, muted = { color: colors.muted };
  const [path, setPath] = useState(""), [page, setPage] = useState<Awaited<ReturnType<typeof browse>>>();
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined);
  const show = async (input: string) => {
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setBusy(true); setError(false); setPage(undefined); setPath(input);
    try {
      const result = await browse(input, request.signal);
      if (!request.signal.aborted) { setPath(result.path); setPage(result); }
    } catch { if (!request.signal.aborted) setError(true); }
    finally { if (!request.signal.aborted) setBusy(false); }
  };
  useEffect(() => { void show(""); return () => controller.current?.abort(); }, []);
  const duplicate = page && blocked.some(value => projectPathKey(value) === projectPathKey(page.path));
  const padded = !!page && !projectRoot && page.path.trim() !== page.path;
  const requested = path === page?.path ? path : path.trim();
  return <View style={s.section}>
    <Text style={[s.heading, ink]}>{hostId ? "SSH · " + hostId : t("On the paired computer", "已配对电脑上的目录")}</Text>
    <TextInput value={path} editable={!busy} maxLength={4096} autoCorrect={false} autoCapitalize="none"
      accessibilityLabel={hostId ? t("SSH path", "SSH 路径") : t("Computer path", "电脑路径")} onChangeText={value => { setPath(value); setError(false); }}
      onSubmitEditing={() => void show(requested)} style={[s.field, ink, { borderColor: colors.border }]} />
    <View style={s.row}>
      <ProjectButton colors={colors} label={t("Cancel", "取消")} onPress={onClose} />
      <ProjectButton colors={colors} label={t("Go", "前往")} disabled={busy} onPress={() => void show(requested)} />
      {page && page.path !== page.parentPath && <ProjectButton colors={colors} label={t("Up one level", "上一级")} onPress={() => void show(page.parentPath)} />}
    </View>
    {busy && <ActivityIndicator color={colors.accent} />}
    {error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{t("Cannot read this directory. Check its path and permissions.", "无法读取目录，请检查路径和权限。")}</Text>}
    {page && path === page.path && <>
      <Text selectable style={ink}>{projectDirectoryLabel(page.path)}</Text>
      {padded && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
        {t("Additional directory paths cannot have leading or trailing spaces.", "附加目录的路径首尾不能有空格。")}
      </Text>}
      <ProjectButton primary colors={colors} label={duplicate ? t("Already selected", "该目录已选") : t("Choose this directory", "选择此目录")}
        disabled={!!duplicate || padded} onPress={() => onChoose(page.path)} />
      {page.truncated && <Text style={muted}>{t("Only part of this directory is shown. Enter a path to go directly.", "仅展示部分目录，可直接输入路径。")}</Text>}
      {!page.directories.length && !page.truncated && <Text style={muted}>{t("No subdirectories", "没有子目录")}</Text>}
      {page.directories.map(child => <ProjectButton key={child.path} colors={colors} label={projectDirectoryLabel(child.name)} onPress={() => void show(child.path)} />)}
    </>}
  </View>;
}

export function MobileProjectDirectories({ colors, locale, review, rows, onChange, onBrowse, onCopy, disabled, modes }: ProjectControls & {
  readonly modes?: readonly MobileProjectDirectory["access"][];
  readonly review: MobileProjectReview;
  readonly rows: readonly MobileProjectDirectory[];
  readonly onChange: (rows: readonly MobileProjectDirectory[]) => void;
  readonly onBrowse?: () => void;
  readonly onCopy: (value: string) => void;
  readonly disabled: boolean;
}) {
  const t = projectText(locale), muted = { color: colors.muted };
  const move = (index: number, offset: number) => {
    const next = [...rows];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    onChange(next);
  };
  const removed = review.directories.filter(row => !rows.some(item => item.serverPath === row.serverPath));
  return <View style={s.section}>
    <Text style={[s.heading, { color: colors.ink }]}>{t("Additional directories", "附加目录")} · {rows.length}/10</Text>
    <Text style={[s.detail, muted]}>{modes ? t("Choose what tasks in this project can do in each directory.", "请为项目内的任务选择各目录的访问权限。")
      : t("Tasks in this project can use these directories. New directories allow reading and writing.",
      "项目内的任务可使用这些目录。新添加的目录会授权读写。")}</Text>
    {rows.map(({ serverPath, access }, index) => <View key={serverPath} style={[s.panel, { borderColor: colors.border }]}>
      <Text selectable style={{ color: colors.ink }}>{serverPath}</Text>
      {modes ? <View style={s.row}>
        {modes.map(mode => <ProjectButton key={mode} colors={colors} disabled={disabled} selected={access === mode}
          label={mode === ExtraDirectoryAccess.READ_ONLY ? t("Read only", "只读") : t("Read and write", "读写")}
          onPress={() => onChange(rows.map((item, i) => i === index ? { ...item, access: mode } : item))} />)}
        {!modes.includes(access) && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
          {t("Select supported access or remove this directory.", "请选择支持的权限或移除此目录。")}</Text>}
      </View> : <Text style={[s.detail, muted]}>{access === ExtraDirectoryAccess.READ_ONLY ? t("Read only", "只读") : t("Read and write", "读写")}</Text>}
      <View style={s.row}>
        <ProjectButton colors={colors} label={t("Copy path", "复制路径")} disabled={disabled} onPress={() => onCopy(serverPath)} />
        {index > 0 && <ProjectButton colors={colors} label={t("Move up", "上移")} disabled={disabled} onPress={() => move(index, -1)} />}
        {index + 1 < rows.length && <ProjectButton colors={colors} label={t("Move down", "下移")} disabled={disabled} onPress={() => move(index, 1)} />}
        <ProjectButton warning colors={colors} label={t("Remove", "移除")} disabled={disabled} onPress={() => onChange(rows.filter(entry => entry.serverPath !== serverPath))} />
      </View>
    </View>)}
    {removed.map(row => <ProjectButton key={row.serverPath} colors={colors} label={t("Restore ", "恢复 ") + row.serverPath}
      disabled={disabled || rows.length >= 10} onPress={() => onChange([...rows, row])} />)}
    {review.canAdd && onBrowse && <ProjectButton colors={colors} label={t("Add directory", "添加目录")}
      disabled={disabled || rows.length >= 10} onPress={onBrowse} />}
  </View>;
}
