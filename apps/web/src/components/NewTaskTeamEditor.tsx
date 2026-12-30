import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Plus, Users } from "lucide-react";
import type { AppController } from "../controller.js";
import type { BackendView, CollaborationDraftLeadView, CollaborationPartnerView, PermissionMode } from "../model.js";
import {
  inspectTeamMember, newTeamMember, restoreTeamTemplate, selectTeamComputer, snapshotTeamTemplate, teamLead, teamModels, teamPermissionModes, teamScope,
  type NewTaskTeamDraft, type TeamMember, type TeamTemplates
} from "../new-task-team.js";
import { randomUuid } from "../web-crypto.js";
import { CollaborationExecutionTargets, pairedWorkerPermission } from "./CollaborationExecutionTargets.js";
import { ModelSpeedControl } from "./ModelSpeedControl.js";
import { PartnerAvatarProvider } from "./PartnerAvatar.js";
import { WorkerIdentityPicker } from "./WorkerIdentityPicker.js";
import { SavedModelGroupSelect } from "./SavedModelGroupSelect.js";
import { planModeSupported } from "./backend-control-capabilities.js";
import type { Translator } from "./types.js";
import { Button, CheckboxControl } from "./ui.js";
import { usePartnerPermissionConfirmation } from "./use-partner-permission-confirmation.js";
import "./collaboration-goal-panel.css";
import "./new-task-team.css";

interface EditorProps {
  controller: AppController;
  t: Translator;
  team?: NewTaskTeamDraft;
  lead?: CollaborationDraftLeadView;
  dialogueBackendId?: string;
  onDialogue?(targetId: string): void;
  recovery?: { localOnly: boolean; save(member: TeamMember): void; cancel(): void };
  providerId: string;
  modelId: string;
  disabled: boolean;
  onChange(team?: NewTaskTeamDraft): void;
}

const permissionLabels = { ask: "permission.ask", auto: "permission.auto", acceptEdits: "permission.edits", bypassPermissions: "permission.full" } as const;

export function NewTaskTeamEditor({ controller, t, team, onChange, lead, dialogueBackendId, onDialogue, recovery, disabled, providerId, modelId }: EditorProps) {
  const { snapshot, activeProfile, connectionGeneration } = controller.state;
  const zh = controller.state.effectiveLocale === "zh-CN";
  const storage = recovery ? undefined : controller.taskTeams;
  const [active, select] = useState<string>(), [reviewing, setReviewing] = useState(false);
  const [issue, setIssue] = useState<string>(), [templates, setTemplates] = useState<TeamTemplates>();
  const [name, setName] = useState(""), [chosen, choose] = useState("");
  const [confirmation, setConfirmation] = useState<"apply" | "replace" | "remove">();
  const members = team?.members ?? [];
  const member = members.find(item => item.id === active) ?? members[0];
  const [roster, setRoster] = useState<{ key: string; partners: readonly CollaborationPartnerView[] }>();
  const pending = useRef<AbortController | undefined>(undefined);
  const entries = templates?.entries ?? [];
  const template = entries.find(entry => entry.name === chosen);
  const scope = JSON.stringify([String(connectionGeneration), lead?.targetId, String(lead?.expectedTargetRevision), lead?.backendId,
    String(lead?.expectedBackendGeneration), String(snapshot?.settings.collaboration?.revision)]);
  const localTarget = member && !member.computer && teamLead(snapshot, member.targetId);
  const rosterKey = localTarget && JSON.stringify([scope, localTarget.targetId, String(localTarget.expectedTargetRevision),
    localTarget.backendId, String(localTarget.expectedBackendGeneration)]);
  const partners = rosterKey && roster?.key === rosterKey ? roster.partners : [];
  useEffect(() => {
    if (!lead || !rosterKey || !localTarget || !controller.listDraftCollaborationPartners) return;
    const request = new AbortController();
    void controller.listDraftCollaborationPartners(lead, localTarget.targetId, request.signal).then(result => {
      if (!request.signal.aborted) setRoster({ key: rosterKey, partners: result });
    }).catch(() => { if (!request.signal.aborted) setRoster(undefined); });
    return () => request.abort();
  }, [rosterKey]);
  const approval = usePartnerPermissionConfirmation(JSON.stringify([scope, member?.id, member && snapshot && lead && activeProfile
    && teamScope(activeProfile, snapshot, lead, member)]), !disabled && !reviewing && !!lead && !!member
    && controller.state.connectionState === "connected", t);
  const update = (rows: readonly TeamMember[]) => {
    setIssue(undefined); setConfirmation(undefined);
    onChange(rows.length ? { version: 1, members: rows } : undefined);
  };
  useEffect(() => {
    setReviewing(false);
    return () => pending.current?.abort();
  }, [scope, team]);
  useEffect(() => {
    if (recovery || !lead || !team || !team.members.some(row => row.projectMode === "lead" && row.targetId !== lead.targetId)) return;
    update(team.members.map(row => row.projectMode === "lead" && row.targetId !== lead.targetId
      ? { ...row, targetId: lead.targetId, review: undefined } : row));
  }, [lead?.targetId, recovery, team]);
  useEffect(() => {
    if (!storage) return;
    let live = true;
    void storage.read().then(record => {
      if (live) setTemplates(record?.kind === "templates" ? record : undefined);
    }).catch(error => { if (live) setIssue(String(error)); });
    return () => { live = false; };
  }, [storage]);
  if (!snapshot || !activeProfile) return null;
  const confirmed = (item: TeamMember) => !!lead && !!item.review && teamScope(activeProfile, snapshot, lead, item) === item.review.scope;
  const count = members.filter(confirmed).length;
  const patch = (change: Partial<TeamMember>, keepReview = false) => update(members.map(item => item.id === member?.id
    ? { ...item, review: keepReview ? item.review : undefined, ...change } : item));
  const reset = (target: string, projectMode: "lead" | "project" = "project") => {
    const model = teamModels(snapshot, target)[0];
    const next = newTeamMember(snapshot, target, model?.providerId ?? "", model?.modelId ?? "");
    patch({ ...next, projectMode, dialogueBackendId: undefined, computer: undefined, partner: undefined, taskModelGroupId: undefined,
      id: member!.id, label: member!.label,
      role: member!.role, assignment: member!.assignment });
  };
  const modes: readonly PermissionMode[] = member ? teamPermissionModes(snapshot, member.targetId) : [];
  const models = member ? teamModels(snapshot, member.targetId) : [];
  const backend = snapshot.backends.find(b => b.id === snapshot.targets.find(target => target.id === member?.targetId)?.backendId);
  const dialogue = snapshot.backends.find(b => b.id === dialogueBackendId);
  const pendingDialogue = member?.projectMode === "dialogue" && !member.targetId;
  const dialogueBackend = pendingDialogue ? snapshot.backends.find(b => b.id === member.dialogueBackendId) : undefined;
  const prepared = (targetId: string, dialogueBackendId: string) => patch({ targetId, projectMode: "dialogue", dialogueBackendId,
    directory: "", sourceRef: "", createWorktree: false });
  const model = models.find(m => m.providerId === member?.providerId && m.modelId === member?.modelId);
  const selectedPartner = member?.partner;
  const identity = selectedPartner && (partners.find(item => item.id === selectedPartner.id && String(item.profileVersion) === selectedPartner.version)
    ?? { id: selectedPartner.id, profileVersion: BigInt(selectedPartner.version), displayName: selectedPartner.name });
  const preferred = snapshot.settings.collaboration.defaultWorkerPermissionMode;
  const effective = preferred && modes.includes(preferred) ? preferred : "ask";
  const locked = disabled || reviewing;
  async function review() {
    if (!member || !lead) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setReviewing(true); setIssue(undefined);
    try {
      const current = member.followDefault ? { ...member, permissionMode: effective } : member;
      const result = await inspectTeamMember(controller, lead.targetId, current, request.signal);
      if (!request.signal.aborted) patch({ ...current, review: result.review });
    } catch (error) {
      if (!request.signal.aborted) {
        patch({ review: undefined });
        setIssue(error instanceof Error ? error.message : String(error));
      }
    } finally { if (!request.signal.aborted) setReviewing(false); }
  }
  async function write(next: TeamTemplates["entries"]) {
    if (!storage || locked) return;
    const value: TeamTemplates = { kind: "templates", revision: (templates?.revision ?? 0) + 1, entries: next };
    try {
      await storage.save(value);
      setTemplates(value); setName(""); choose(""); setIssue(undefined); setConfirmation(undefined);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
  }
  const cleanName = name.trim();
  const collision = entries.some(entry => entry.name === cleanName);
  const save = () => {
    if (!team || !cleanName || count !== members.length) return;
    if (collision && confirmation !== "replace") { setConfirmation("replace"); return; }
    // A favorite preserves configuration only. Assignments and review results belong to a single task.
    const copy = snapshotTeamTemplate(team);
    void write([...entries.filter(entry => entry.name !== cleanName), { name: cleanName, team: copy }]);
  };
  const apply = () => {
    if (!template) return;
    if (members.length && confirmation !== "apply") { setConfirmation("apply"); return; }
    const next = restoreTeamTemplate(template.team, lead?.targetId ?? "");
    update(next); select(next[0]?.id);
  };
  const fieldKey = (provider: string, model: string) => JSON.stringify([provider, model]);
  return <details className="new-task-team" open={recovery && true} ref={element => { approval.rootRef.current = element; }}>
    <summary><Users aria-hidden="true" />{recovery ? zh ? "重新复核成员" : "Review pending member" : zh ? "组建团队" : "Build a team"}
      {members.length > 0 && <span>{count} / {members.length} {zh ? "已复核" : "reviewed"}</span>}<ChevronDown aria-hidden="true" /></summary>
    <fieldset disabled={locked}>
      {issue && <p role="alert">{issue}</p>}
      {recovery ? <p>{zh ? "保存修改后，仍需核对回执并继续。已收到的任务不会重复派发。" :
        "After saving, check receipts to continue. Confirmed assignments will stay as delivered."}</p> : <>
      <p>{zh ? "先复核成员。主任务收到首条消息后，系统才会逐个派发初始任务。" :
        "Review the members before sending. Initial assignments start in order after the Lead accepts your first message."}</p>
      <div className="new-task-team__bar">
        <Button disabled={!lead || members.length >= snapshot.settings.collaboration.workerHardLimit} onClick={() => {
          if (!lead) return;
          const next = { ...newTeamMember(snapshot, lead.targetId, providerId, modelId), projectMode: "lead" as const };
          update([...members, next]); select(next.id);
        }}><Plus aria-hidden="true" />{t("collaboration.addWorker")}</Button>
        {members.map((item, index) => <Button key={item.id} aria-pressed={member?.id === item.id} onClick={() => { select(item.id); setIssue(undefined); }}>
          {confirmed(item) && <Check aria-hidden="true" />}{item.label || (zh ? "成员 " : "Member ") + (index + 1)}
        </Button>)}
      </div>
      </>}
      {!lead && (dialogue && onDialogue ? <TeamDialogue key={scope + dialogue.id} controller={controller} t={t}
        backend={dialogue} onPrepared={onDialogue} disabled={locked} /> :
        <p role="alert">{zh ? "请选择可信的本机项目或移除团队。" : "Choose a trusted local project or remove the team."}</p>)}
      {member && <div className="new-task-team__fields" key={member.id}>
        <label>{t("collaboration.workerLabel")}<input maxLength={64} value={member.label} onChange={event => patch({ label: event.target.value }, true)} /></label>
        <label>{t("collaboration.workerRole")}<input maxLength={128} value={member.role} onChange={event => patch({ role: event.target.value }, true)} /></label>
        <label className="wide">{t("collaboration.workerInitialAssignment")}<textarea rows={2} maxLength={32_000}
          value={member.assignment} onChange={event => patch({ assignment: event.target.value }, true)} /></label>
        {lead && !recovery?.localOnly && controller.listCollaborationExecutionTargets && <CollaborationExecutionTargets key={scope}
          goal={lead} controller={controller} t={t} load={controller.listCollaborationExecutionTargets}
          defaultPermissionMode={preferred} choose={destination => {
            if (destination) patch(selectTeamComputer(member, { ...destination,
              permissionMode: destination.permissionMode ?? pairedWorkerPermission(destination.project, preferred) }));
            else if (destination === undefined) reset(lead.targetId, "lead");
            else patch({ computer: undefined, partner: undefined, projectMode: "project", dialogueBackendId: undefined,
              targetId: "", providerId: "", modelId: "" });
          }} />}
        {member.computer ? <p className="wide">{member.computer.device.targetDeviceId} · {member.computer.projectName} · {member.modelId} · {t(permissionLabels[member.permissionMode])}
          {lead && <Button tone="ghost" onClick={() => reset(lead.targetId, "lead")}>{t("collaboration.useLocalComputer")}</Button>}</p> : member.targetId ? <>
          <label>{t("subagents.target")}<select value={member.targetId} onChange={e => reset(e.target.value)}>
            {!teamLead(snapshot, member.targetId) && <option value={member.targetId} disabled>{t("newTask.unavailable")}</option>}
            {snapshot.targets.filter(target => teamLead(snapshot, target.id)).map(target => <option key={target.id} value={target.id}>{target.name}</option>)}
          </select></label>
          {!recovery && lead?.targetId === member.targetId && !member.directory && <label className="choice">
            <CheckboxControl checked={member.projectMode === "lead"} onChange={event => patch({
              projectMode: event.target.checked ? "lead" : "project", dialogueBackendId: undefined
            })} />{zh ? "跟随主任务项目" : "Follow Lead project"}
          </label>}
          {backend && lead && !recovery && controller.prepareTeamDialogue && <TeamDialogue key={scope + member.id + member.targetId} controller={controller}
            t={t} backend={backend} disabled={locked} onPrepared={targetId => prepared(targetId, backend.id)} />}
          <PartnerAvatarProvider controller={controller} ownerKey={rosterKey || undefined}>
            <WorkerIdentityPicker partners={partners} selected={identity} t={t} onChange={choice => {
              const model = models.find(item => item.providerId === providerId && item.modelId === modelId);
              patch({ partner: choice && { id: choice.id, version: String(choice.profileVersion), name: choice.displayName },
                providerId: choice ? "" : model?.providerId ?? "", modelId: choice ? "" : model?.modelId ?? "",
                taskModelGroupId: undefined, effort: "", fastMode: false });
            }} />
          </PartnerAvatarProvider>
          <label>{t("controls.model")}<select disabled={!!member.taskModelGroupId} value={model ? fieldKey(model.providerId, model.modelId) : member.modelId ? "missing" : ""}
            onChange={event => {
              if (!event.target.value && identity) {
                patch({ providerId: "", modelId: "", effort: "", fastMode: false });
                return;
              }
              const next = models.find(item => fieldKey(item.providerId, item.modelId) === event.target.value);
              if (next) patch({ providerId: next.providerId, modelId: next.modelId, effort: "", fastMode: false });
            }}>
            {!model && member.modelId && <option value="missing" disabled>{t("newTask.unavailable")}</option>}
            {identity ? <option value="">{zh ? "使用伙伴的模型" : "Use Partner model"}</option>
              : !model && !member.modelId && <option value="" disabled>{t("collaboration.chooseWorkerModel")}</option>}
            {models.map(item => <option key={fieldKey(item.providerId, item.modelId)} value={fieldKey(item.providerId, item.modelId)}>{item.providerName} · {item.name}</option>)}
          </select></label>
          {snapshot.settings.workerModelGroupsAvailable && <SavedModelGroupSelect controller={controller} t={t} value={member.taskModelGroupId}
            onChange={taskModelGroupId => patch({ taskModelGroupId, providerId: "", modelId: "", effort: "", fastMode: false })} />}
          <label>{t("controls.permission")}<select value={member.followDefault ? "default" : member.permissionMode}
            onChange={e => patch({ followDefault: e.target.value === "default", permissionMode: e.target.value === "default" ? effective : e.target.value as PermissionMode })}>
            <option value="default">{zh ? "跟随默认" : "Use default"} · {t(permissionLabels[effective])}</option>
            {!member.followDefault && !modes.includes(member.permissionMode) && <option disabled value={member.permissionMode}>{t("newTask.unavailable")}</option>}
            {modes.map(mode => <option key={mode} value={mode}>{t(permissionLabels[mode])}</option>)}
          </select></label>
          <label>{t("controls.effort")}<select value={member.effort} onChange={event => patch({ effort: event.target.value })}>
            <option value="">{t("common.none")}</option>
            {model?.efforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
          </select></label>
          <ModelSpeedControl className={!model?.supportsUltrafast && member.fastMode !== "ultrafast" ? "choice" : undefined}
            value={member.fastMode} t={t} supportsFast={!!model?.supportsFast} supportsUltrafast={!!model?.supportsUltrafast}
            onChange={fastMode => patch({ fastMode })} />
          {planModeSupported(backend) && <label className="choice"><CheckboxControl checked={member.planMode} onChange={event => patch({ planMode: event.target.checked })} />{t("controls.plan")}</label>}
          <label className="wide">{t("collaboration.workerDirectory")}<input maxLength={32_768} value={member.directory}
            placeholder={t("collaboration.workerInheritDirectory")} onChange={e => patch({ directory: e.target.value,
              projectMode: "project", dialogueBackendId: undefined })} /></label>
          <label className="choice"><CheckboxControl checked={member.createWorktree} onChange={e => patch({ createWorktree: e.target.checked,
            ...(member.projectMode === "dialogue" && { projectMode: "project" as const, dialogueBackendId: undefined }) })} />{t("collaboration.workerWorktree")}</label>
          {member.createWorktree && <label>{t("collaboration.workerSourceRef")}<input maxLength={1024} placeholder={t("collaboration.sourceDefault")} value={member.sourceRef}
            onChange={e => patch({ sourceRef: e.target.value })} /></label>}
        </> : lead && <>
          {pendingDialogue && <p className="wide">{zh ? "这个模板成员需要新建并信任空白对话工作区。" :
            "Create and trust a new empty dialogue workspace for this template member."}</p>}
          {pendingDialogue && !recovery && (dialogueBackend && dialogueBackend.health !== "unavailable"
            && dialogueBackend.instanceGeneration !== undefined && controller.prepareTeamDialogue
            ? <TeamDialogue key={scope + member.id} controller={controller} t={t} backend={dialogueBackend} disabled={locked}
                onPrepared={targetId => prepared(targetId, dialogueBackend.id)} />
            : <p role="alert">{t("newTask.unavailable")}</p>)}
          <Button onClick={() => reset(lead.targetId, "lead")}>{t("collaboration.useLocalComputer")}</Button>
        </>}
        <div className="new-task-team__bar wide">
          <Button tone="primary" disabled={!lead || !member.targetId || !member.label.trim() || !member.role.trim()} onClick={() => {
            if ((member.followDefault ? effective : member.permissionMode) === "bypassPermissions") approval.request(() => void review());
            else void review();
          }}>
            {reviewing ? t("common.loading") : zh ? "复核成员" : "Review member"}
          </Button>
          {recovery ? <>
            <Button disabled={!confirmed(member) || !member.label.trim() || !member.role.trim()} onClick={() => recovery.save(member)}>
              {zh ? "保存成员修改" : "Save member changes"}
            </Button>
            <Button tone="ghost" onClick={recovery.cancel}>{t("common.cancel")}</Button>
          </> : <Button tone="ghost" onClick={() => { update(members.filter(item => item !== member)); select(undefined); }}>
            {zh ? "移除成员" : "Remove member"}
          </Button>}
        </div>
        <p className="wide" role="status">{confirmed(member) ? [member.review!.directory,
          member.review!.sourceKind && t(`collaboration.source.${member.review!.sourceKind}`), member.review!.sourceRef,
          member.review!.commit?.slice(0, 12),
          t(permissionLabels[member.permissionMode])].filter(Boolean).join(" · ") : zh ? "等待复核" : "Review required"}</p>
      </div>}
      {!recovery && <><div className="new-task-team__bar">
        <input aria-label={zh ? "模板名称" : "Template name"} placeholder={zh ? "模板名称" : "Template name"}
          maxLength={64} value={name} onChange={e => { setName(e.target.value); setConfirmation(undefined); }} />
        <Button disabled={!cleanName || !team || count !== members.length} onClick={save}>
          {confirmation === "replace" ? (zh ? "确认覆盖" : "Confirm replacement") : zh ? "保存团队模板" : "Save team template"}
        </Button>
        {entries.length > 0 && <>
          <select aria-label={zh ? "团队模板" : "Team templates"} value={chosen}
            onChange={e => { choose(e.target.value); setName(e.target.value); setConfirmation(undefined); }}>
            <option value="">{zh ? "选择模板" : "Select template"}</option>
            {entries.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}
          </select>
          <Button disabled={!template} onClick={apply}>{confirmation === "apply" ? (zh ? "替换当前团队" : "Replace current team") : zh ? "套用" : "Apply"}</Button>
          <Button disabled={!template || !cleanName || collision} onClick={() => void write(entries.map(item => item === template ? { ...item, name: cleanName } : item))}>
            {zh ? "重命名" : "Rename"}
          </Button>
          <Button disabled={!template} tone="ghost" onClick={() => {
            if (confirmation === "remove") void write(entries.filter(item => item !== template)); else setConfirmation("remove");
          }}>{confirmation === "remove" ? (zh ? "确认删除" : "Confirm deletion") : zh ? "删除模板" : "Delete template"}</Button>
        </>}
      </div>
      <p>{zh ? "模板只保存成员配置。初始任务仅保留在本次草稿。" : "Templates save member settings. Initial assignments stay in this draft."}</p>
      </>}
    </fieldset>
    {approval.dialog}
  </details>;
}

function TeamDialogue({ controller, t, backend, disabled, onPrepared }: {
  controller: AppController;
  t: Translator;
  backend: BackendView;
  disabled: boolean;
  onPrepared(targetId: string): void;
}) {
  const { activeProfile, connectionState, connectionGeneration, snapshot, effectiveLocale } = controller.state;
  const zh = effectiveLocale === "zh-CN";
  const [confirm, setConfirm] = useState(false), [issue, setIssue] = useState<string>(), [busy, setBusy] = useState(false);
  const active = useRef<AbortController | undefined>(undefined), operation = useRef<string | undefined>(undefined);
  const ready = !disabled && connectionState === "connected" && !controller.state.sessionAccess && controller.state.taskSource?.kind !== "joined";
  useEffect(() => {
    setConfirm(false); setIssue(undefined); setBusy(false); operation.current = undefined;
    return () => { active.current?.abort(); active.current = undefined; };
  }, [ready, activeProfile?.id, activeProfile?.deviceId, activeProfile?.serverId, connectionGeneration, snapshot.generation, backend.id, backend.instanceGeneration]);
  const latest = useRef(onPrepared);
  latest.current = onPrepared;
  if (!controller.prepareTeamDialogue || backend.instanceGeneration === undefined || backend.health === "unavailable") return null;
  const prepare = async () => {
    if (!ready || !confirm || active.current || backend.instanceGeneration === undefined || !controller.prepareTeamDialogue) return;
    const request = active.current = new AbortController();
    operation.current ??= randomUuid();
    setBusy(true); setIssue(undefined);
    try {
      const targetId = await controller.prepareTeamDialogue(backend.id, backend.instanceGeneration,
        zh ? "团队对话" : "Team dialogue", operation.current, request.signal);
      if (!request.signal.aborted) latest.current(targetId);
    } catch (error) {
      if (!request.signal.aborted) setIssue(error instanceof Error ? error.message : String(error));
    } finally { if (active.current === request) { active.current = undefined; setBusy(false); } }
  };
  return <div className="new-task-team__bar wide">
    {confirm ? <>
      <p>{zh ? `在 ${activeProfile?.name} 上为 ${backend.name} 创建独立的空白对话工作区。工作区会保留在项目列表中。`
        : `Create an empty dialogue workspace for ${backend.name} on ${activeProfile?.name}. It will remain in Projects.`} {t("projects.trustWarning")}</p>
      {issue && <span role="alert">{issue}</span>}
      <Button disabled={!ready || busy} onClick={() => void prepare()}>{busy ? t("common.loading") :
        zh ? "创建并信任对话工作区" : "Create and trust dialogue workspace"}</Button>
      <Button tone="ghost" disabled={busy} onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
    </> : <Button disabled={!ready} onClick={() => setConfirm(true)}>{zh ? "使用空白对话" : "Use an empty dialogue"}</Button>}
  </div>;
}
