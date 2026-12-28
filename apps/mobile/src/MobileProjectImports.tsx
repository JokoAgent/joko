import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { ProjectClonePhase as Phase, ProjectImportFailure as Failure, ProjectImportState as State,
  type ProjectCreationDraft, type ProjectImportJob } from "@joko/contracts";
import type { ProjectCreationReceipt } from "@joko/connection-transport";
import type { MobileProjectCreationApi } from "./mobile-projects";
import { ProjectButton, projectText, profileStyles as s, type ProjectControls } from "./MobileProjectControls";

function status(job: ProjectImportJob, t: ReturnType<typeof projectText>) {
  if (job.state === State.CANCELLING) return t("Stopping Git…", "正在停止 Git…");
  if (job.state === State.COMPLETED) return t("Project created", "项目已创建");
  if (job.state === State.FAILED) {
    switch (job.failure) {
      case Failure.CANCELLED: return t("Import stopped", "导入已停止");
      case Failure.AUTH_FAILED: return t("Check Git access on the computer.", "请检查电脑上的 Git 访问权限。");
      case Failure.NOT_FOUND: return t("Repository not found.", "未找到仓库。");
      case Failure.DISK_FULL: return t("Free space on the computer.", "请释放电脑磁盘空间。");
      case Failure.NETWORK_ERROR: return t("Check the computer’s network.", "请检查电脑的网络连接。");
      case Failure.GIT_UNAVAILABLE: return t("Git is unavailable on the computer.", "电脑上的 Git 不可用。");
      case Failure.STALLED_TIMEOUT: return t("Git stopped making progress.", "Git 长时间没有进展。");
      case Failure.TIMEOUT: return t("The import timed out.", "导入超时。");
      case Failure.DIRECTORY_NOT_EMPTY: return t("Choose an empty directory.", "请选择空目录。");
      case Failure.CHANGED: return t("Review the changed path and permissions.", "请重新核对路径和权限。");
      default: return t("Import failed", "导入失败");
    }
  }
  switch (job.progress?.phase) {
    case Phase.ENUMERATING: return t("Enumerating objects", "正在枚举对象");
    case Phase.COUNTING: return t("Counting objects", "正在统计对象");
    case Phase.COMPRESSING: return t("Compressing objects", "正在压缩对象");
    case Phase.RECEIVING: return t("Receiving objects", "正在接收对象");
    case Phase.RESOLVING: return t("Resolving deltas", "正在解析差异");
    case Phase.CHECKOUT: return t("Checking out files", "正在检出文件");
    case Phase.FILTERING: return t("Filtering files", "正在筛选文件");
    default: return t("Connecting to repository", "正在连接仓库");
  }
}

function bytes(value: bigint) {
  const size = Number(value);
  return size >= 1048576 ? (size / 1048576).toFixed(1) + " MiB" : size >= 1024 ? (size / 1024).toFixed(1) + " KiB" : size + " B";
}

type Row = { id: string; job?: ProjectImportJob; receipt?: ProjectCreationReceipt };

export function MobileProjectImports({ api, colors, locale, submitted, onRetry, onCreated }: ProjectControls & {
  readonly api: MobileProjectCreationApi;
  readonly submitted?: string;
  readonly onRetry: (draft: ProjectCreationDraft) => void;
  readonly onCreated: (id: string) => void;
}) {
  const t = projectText(locale), ink = { color: colors.ink }, muted = { color: colors.muted };
  const [rows, setRows] = useState<Row[]>(), [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  const changing = useRef<AbortController | undefined>(undefined);
  const reload = () => setRevision(value => value + 1);
  const ids = useRef(new Set(submitted ? [...api.pendingIds, submitted] : api.pendingIds));
  useEffect(() => () => changing.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const jobs = await api.list(signal);
        if (signal.aborted) return;
        const next: Row[] = jobs.map(job => ({ id: job.operationId, job }));
        for (const id of ids.current) {
          const row = next.find(item => item.id === id);
          if (row?.job?.state === State.CLONING || row?.job?.state === State.CANCELLING) continue;
          const receipt = await api.read(id, signal);
          if (signal.aborted) return;
          if (!row) next.push({ id, receipt });
          else {
            if (row.job?.state === State.COMPLETED && (receipt.state !== "created" || receipt.targetId !== row.job.targetId)) throw new Error();
            if (row.job?.state === State.FAILED && receipt.state !== "failed" && receipt.state !== "cancelled") throw new Error();
            ids.current.delete(id);
          }
        }
        setRows(next);
        setFailed(false);
        if (next.some(({ job, receipt }) => job?.state === State.CLONING || job?.state === State.CANCELLING || receipt?.state === "pending")) {
          timer = setTimeout(() => { void refresh(); }, 1250);
        }
      } catch { if (!signal.aborted) setFailed(true); }
    }
    if (!busy) void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [api.ownerKey, revision, busy]);

  const change = async (id: string, action: "cancel" | "dismiss") => {
    if (changing.current) return;
    const controller = new AbortController();
    changing.current = controller;
    setBusy(true);
    try {
      await api[action](id, controller.signal);
      if (controller.signal.aborted) return;
      if (action === "dismiss") {
        ids.current.delete(id);
        setRows(previous => previous?.filter(item => item.id !== id));
      }
    } catch { if (!controller.signal.aborted) setFailed(true); }
    finally { if (!controller.signal.aborted) { changing.current = undefined; setBusy(false); } }
  };

  return <View style={s.section}>
    {failed && <Text accessibilityRole="alert" style={{ color: colors.negative }}>
      {t("Could not confirm the import. Check its status on the original connection.", "无法确认导入结果，请在原连接上核对状态。")}</Text>}
    {!rows && !failed && <ActivityIndicator color={colors.accent} />}
    {rows?.length === 0 && !failed && <Text style={muted}>{t("No recent imports", "暂无最近导入")}</Text>}
    {rows?.map(({ id, job, receipt }) => {
      const progress = job?.progress, active = job?.state === State.CLONING || job?.state === State.CANCELLING;
      const target = job?.state === State.COMPLETED ? job.targetId : receipt?.state === "created" ? receipt.targetId : undefined;
      const label = job ? status(job, t) : target ? t("Project created", "项目已创建")
        : receipt?.state === "pending" ? t("Creating project…", "正在创建项目…")
        : receipt?.state === "uncertain" ? t("Waiting for the original receipt. Check again before creating another project.", "正在等待原回执，请先核对状态再创建其他项目。")
        : receipt?.state === "cancelled" ? t("Cancelled", "已取消")
        : receipt?.state === "failed" && receipt.code === "EFFECT_OUTCOME_UNKNOWN"
          ? t("Creation was interrupted. Check the directory on the computer.", "创建中断，请在电脑上检查目录。")
          : t("Could not create the project.", "项目创建失败。");
      const details = [progress?.percent === undefined ? "" : progress.percent + "%",
        progress?.done === undefined ? "" : String(progress.done) + (progress.total ? " / " + progress.total : ""),
        progress?.bytes === undefined ? "" : bytes(progress.bytes),
        progress?.bytesPerSecond === undefined ? "" : bytes(progress.bytesPerSecond) + "/s"].filter(Boolean).join(" · ");
      return <View key={id} style={[s.panel, { borderColor: colors.border }]}>
        <Text accessibilityLiveRegion="polite" style={[s.heading, ink]}>{label}</Text>
        {job ? <><Text selectable style={ink}>{job.draft?.repositoryUrl}</Text>
          <Text selectable style={muted}>{job.serverPath}</Text></> : <Text selectable style={muted}>{id}</Text>}
        {active && <View style={s.row}><ActivityIndicator color={colors.accent} />
          {!!details && <Text style={[s.detail, muted]}>{details}</Text>}</View>}
        {job?.state === State.FAILED && <Text style={[s.detail, muted]}>{job.exitUnconfirmed
          ? t("Check that Git stopped on the computer before continuing.", "请在电脑上确认 Git 已停止后再继续。")
          : t("Local files may remain. Clearing this entry keeps those files.", "本地可能留有文件。清除记录会保留这些文件。")}</Text>}
        <View style={s.row}>
          {target && <ProjectButton colors={colors} primary disabled={busy || failed} label={t("Done", "完成")} onPress={() => onCreated(target)} />}
          {job?.state === State.CLONING && <ProjectButton colors={colors} warning disabled={busy}
            label={t("Cancel import", "取消导入")} onPress={() => void change(id, "cancel")} />}
          {job?.state === State.FAILED && !job.exitUnconfirmed && job.draft && <ProjectButton colors={colors} disabled={busy || failed}
            label={t("Review and retry", "核对并重试")} onPress={() => onRetry({ ...job.draft!, replaceImportOperationId: id })} />}
          {job && !active && <ProjectButton colors={colors} disabled={busy || failed}
            label={t("Clear record", "清除记录")} onPress={() => void change(id, "dismiss")} />}
        </View>
      </View>;
    })}
    <ProjectButton colors={colors} label={t("Check status", "核对状态")} disabled={busy} onPress={reload} />
  </View>;
}
