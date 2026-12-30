import { CollaborationGoalStatus, CollaborationInterruptStopOutcome, CollaborationWorkerStatus, PermissionMode, type CollaborationWorker } from "@joko/contracts";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { MobileModelSpeedControl } from "./MobileModelSpeedControl";
import { MobileTaskModelGroupPicker } from "./MobileTaskModelGroupPicker";
import type { MobileTaskModelGroupCatalog, MobileTaskModelGroupChoice } from "./mobile-task-model-groups";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import { mobileWorkerPermissionMode, mobileWorkerRoles, mobileWorkerRuntimeScope, normalizeMobileWorkerForm, type MobileCollaborationView, type MobileWorkerForm, type MobileWorkerRuntimeSelection, type MobileWorkerTarget } from "./mobile-collaboration";
import { mobileCollaborationCopy } from "./mobile-collaboration-messages";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileModelSupportsSpeed, mobilePermissionModeLabel } from "./mobile-runtime-controls";
import { useEffect, useState } from "react";
import { mobilePairedActions, sameWorkerPlacement, type MobilePairedAction } from "./mobile-paired-workers";
import type { DevicePeerDescriptor, PairedWorker } from "@joko/contracts";
import { mobileRadius } from "./mobile-surface-style";

export interface MobileCollaborationViewProps {
  readonly modelGroups?: MobileTaskModelGroupCatalog;
  readonly devices?: readonly DevicePeerDescriptor[];
  readonly selectedDevice?: string;
  readonly pendingTargetId?: string;
  readonly onDevice?: (id: string) => void;
  readonly onPaired?: (worker: PairedWorker, action: MobilePairedAction) => Promise<boolean>;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly view?: MobileCollaborationView;
  readonly targets: readonly MobileWorkerTarget[];
  readonly form?: MobileWorkerForm;
  readonly showForm: boolean;
  readonly configure: boolean;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly error?: string;
  readonly confirmation?: { readonly title: string; readonly body: string; readonly confirm: () => void };
  readonly onForm: (form: MobileWorkerForm) => void;
  readonly onTarget: (id: string) => void;
  readonly onSubmit: () => void;
  readonly onCreate: () => void;
  readonly onArchive: (worker: CollaborationWorker) => void;
  readonly onWorkerRuntime?: (worker: CollaborationWorker, selection: MobileWorkerRuntimeSelection) => void;
  readonly onOpen: (worker: CollaborationWorker) => void;
  readonly onLead: () => void;
  readonly onEnd: () => void;
  readonly onCancel: () => void;
  readonly onRefresh: () => void;
}
export function mobileWorkerStatus(worker: CollaborationWorker, locale: MobileSupportedLocale): string {
  const copy = mobileCollaborationCopy(locale);
  if (worker.runtimeReleased && worker.status === CollaborationWorkerStatus.COMPLETED) return copy.idle;
  const statuses: Partial<Record<CollaborationWorkerStatus, string>> = { [CollaborationWorkerStatus.PROVISIONING]: copy.provisioning, [CollaborationWorkerStatus.IDLE]: worker.assignment ? copy.idle : copy.waiting,
    [CollaborationWorkerStatus.QUEUED]: copy.queued, [CollaborationWorkerStatus.RUNNING]: copy.running, [CollaborationWorkerStatus.COMPLETED]: copy.completed,
    [CollaborationWorkerStatus.FAILED]: copy.failed, [CollaborationWorkerStatus.STOPPING]: copy.stopping, [CollaborationWorkerStatus.STOPPED]: copy.stopped,
    [CollaborationWorkerStatus.DISPATCH_UNKNOWN]: copy.unknown, [CollaborationWorkerStatus.ARCHIVED]: copy.archived };
  return statuses[worker.status] ?? copy.unknown;
}
export function mobileWorkerFormValid(form: MobileWorkerForm | undefined, targets: readonly MobileWorkerTarget[],
  modelGroups: MobileTaskModelGroupCatalog | undefined): boolean {
  if (!form) return false;
  try { normalizeMobileWorkerForm(form); } catch { return false; }
  const target = targets.find(value => value.id === form.targetId), route = target?.models.find(value => value.providerId === form.model?.providerId && value.modelId === form.model?.modelId);
  const defaultSelection = form.model && target?.defaultModel && form.model.providerId === target.defaultModel.providerId && form.model.modelId === target.defaultModel.modelId
    && form.model.effortId === target.defaultModel.effortId && form.model.fastMode === target.defaultModel.fastMode;
  return !!target && sameWorkerPlacement(form.placement, target.placement) && (!form.workingDirectory || target.placement?.supportsWorkingDirectory === true)
    && (!form.partner || !!target.partners?.some(partner => partner.partnerId === form.partner!.partnerId && partner.profileVersion === form.partner!.profileVersion))
    && (!form.taskModelGroupId || !!target.modelGroups && !!modelGroups?.groups.some(group => group.id === form.taskModelGroupId))
    && target.permissionModes.includes(form.permissionMode) && (!form.model || defaultSelection || !!route
    && (!form.model.effortId || target.canSetEffort && route.efforts.some(value => value.id === form.model!.effortId))
    && (!form.model.fastMode || target.canSetFastMode && route.canSetFastMode !== false && mobileModelSupportsSpeed(route, form.model.fastMode)));
}
export function mobileCollaborationCapacity(view: MobileCollaborationView, locale: MobileSupportedLocale): string | undefined {
  if (!view.settings) return undefined;
  const active = (view.tree?.workers.filter(value => !value.runtimeReleased && value.status !== CollaborationWorkerStatus.ARCHIVED).length ?? 0)
    + (view.tree?.pairedWorkers.filter(value => value.state !== "archived" && value.state !== "released").length ?? 0);
  const copy = mobileCollaborationCopy(locale);
  const capacity = view.settings.workerIdleReleaseMinutes === 0 ? copy.capacityWithoutIdleRelease : copy.capacity;
  return capacity.replace("{count}", String(active)).replace("{soft}", String(view.settings.workerSoftLimit))
    .replace("{hard}", String(view.settings.workerHardLimit)).replace("{minutes}", String(view.settings.workerIdleReleaseMinutes));
}
export function mobilePairedStatus(worker: PairedWorker, locale: MobileSupportedLocale): string {
  const copy = mobileCollaborationCopy(locale);
  const states: Record<string, string> = { ready: copy.active, opening: copy.provisioning, released: copy.released, archived: copy.archived };
  const state = worker.openingRejected ? copy.failed : states[worker.state] ?? copy.unknown;
  const presence = worker.executionDeviceReachable === undefined ? "" : ` · ${worker.executionDeviceReachable ? copy.online : copy.offline}`;
  const turn = worker.executionDeviceReachable && worker.executionTurnRunning !== undefined ? ` · ${worker.executionTurnRunning ? copy.running : copy.idle}` : "";
  const outcomes: Partial<Record<CollaborationInterruptStopOutcome, string>> = { [CollaborationInterruptStopOutcome.STOPPED]: copy.stoppedTurn,
    [CollaborationInterruptStopOutcome.NOT_RUNNING]: copy.noTurn, [CollaborationInterruptStopOutcome.REQUESTED]: copy.stopRequested, [CollaborationInterruptStopOutcome.UNCONFIRMED]: copy.stopUnconfirmed };
  const stopped = worker.lastInterrupt && outcomes[worker.lastInterrupt.stopOutcome];
  return `${worker.deviceName || worker.deviceId} · ${state}${presence}${turn}${stopped ? ` · ${stopped}` : ""}`;
}
export function mobilePairedActionLabel(kind: MobilePairedAction["kind"], locale: MobileSupportedLocale): string {
  const copy = mobileCollaborationCopy(locale);
  return { send: copy.pairedSend, interrupt: copy.interruptWorker, stop: copy.stopWorker, retry: copy.retryWorker, release: copy.releaseWorker, archive: copy.archive }[kind];
}
export function MobileCollaborationViewContent(props: MobileCollaborationViewProps) {
  const { colors, locale, view, form } = props, copy = mobileCollaborationCopy(locale), disabled = props.busy || props.disabled;
  const [runtimeWorkerScope, setRuntimeWorkerScope] = useState<string>();
  const button = (label: string, onPress: () => void, extra = false) => <Pressable key={label} accessibilityRole="button" accessibilityLabel={label}
    disabled={disabled || extra} onPress={onPress} style={[styles.button, { borderColor: colors.border }, (disabled || extra) && styles.disabled]}>
    <Text style={{ color: colors.ink }}>{label}</Text></Pressable>;
  if (props.confirmation) return <View style={styles.stack}><Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{props.confirmation.title}</Text>
    <Text style={{ color: colors.ink }}>{props.confirmation.body}</Text>{button(copy.confirm, props.confirmation.confirm)}{button(copy.cancel, props.onCancel)}</View>;
  return <View style={styles.stack}>
    {props.loading && <Text style={{ color: colors.muted }}>{copy.loading}</Text>}
    {props.error && <Text accessibilityRole="alert" style={{ color: colors.negative }}>{props.error}</Text>}
    {!props.loading && view?.role === "worker" && <>
      <Text style={{ color: colors.muted }}>{copy.readOnly}</Text>
      {view.self && <Text style={{ color: colors.ink }}>{view.self.label} · {mobileWorkerStatus(view.self, locale)}</Text>}
      {button(copy.lead, props.onLead)}
      {view.self && view.self.status !== CollaborationWorkerStatus.ARCHIVED && button(copy.archive, () => props.onArchive(view.self!))}
    </>}
    {!props.loading && view?.role === "lead" && !props.showForm && (() => {
      const activeLocal = view.tree?.workers.filter(worker => worker.status !== CollaborationWorkerStatus.ARCHIVED) ?? [];
      const archivedLocal = view.tree?.workers.filter(worker => worker.status === CollaborationWorkerStatus.ARCHIVED) ?? [];
      const activePaired = view.tree?.pairedWorkers.filter(worker => worker.state !== "archived") ?? [];
      const archivedPaired = view.tree?.pairedWorkers.filter(worker => worker.state === "archived") ?? [];
      return <>
        <Text style={[styles.title, { color: colors.ink }]}>{copy.workers}</Text>
        {mobileCollaborationCapacity(view, locale) && <Text style={{ color: colors.muted }}>{mobileCollaborationCapacity(view, locale)}</Text>}
        {activeLocal.map(worker => {
          const scope = mobileWorkerRuntimeScope(view, worker);
          return <View key={worker.workerId}>
            <Pressable accessibilityRole="button" accessibilityLabel={`${worker.label} · ${mobileWorkerStatus(worker, locale)}`}
              accessibilityHint={copy.archive} disabled={disabled || !worker.sessionId}
              onPress={() => props.onOpen(worker)} onLongPress={() => props.onArchive(worker)} style={[styles.worker, { borderColor: colors.border }]}>
              <Text style={{ color: colors.ink }}>{worker.label} · {worker.role}</Text><Text style={{ color: colors.muted }}>{mobileWorkerStatus(worker, locale)}</Text>
              {!!worker.error?.message && <Text style={{ color: colors.negative }}>{worker.error.message}</Text>}
            </Pressable>
            {props.onWorkerRuntime && scope && props.targets.some(target => !target.placement) && (
              runtimeWorkerScope === scope
                ? <WorkerRuntimeEditor key={scope} worker={worker} targets={props.targets} colors={colors} locale={locale} disabled={disabled} onSave={(selection) => { setRuntimeWorkerScope(undefined); props.onWorkerRuntime!(worker, selection); }} onCancel={() => setRuntimeWorkerScope(undefined)} />
                : button(`${copy.changeRuntime} · ${worker.label}`, () => setRuntimeWorkerScope(scope))
            )}
            {button(`${copy.archive} · ${worker.label}`, () => props.onArchive(worker))}
          </View>;
        })}
        {activePaired.map(worker => <PairedWorkerRow key={worker.workerId} worker={worker} {...props} />)}
        {(archivedLocal.length > 0 || archivedPaired.length > 0) && <>
          <Text style={[styles.label, { color: colors.muted }]}>{copy.archived}</Text>
          {archivedLocal.map(worker => <View key={worker.workerId}>
            <Pressable accessibilityRole="button" accessibilityLabel={`${worker.label} · ${mobileWorkerStatus(worker, locale)}`}
              disabled={disabled || !worker.sessionId}
              onPress={() => props.onOpen(worker)} style={[styles.worker, { borderColor: colors.border, opacity: 0.8 }]}>
              <Text style={{ color: colors.ink }}>{worker.label} · {worker.role}</Text><Text style={{ color: colors.muted }}>{mobileWorkerStatus(worker, locale)}</Text>
            </Pressable>
          </View>)}
          {archivedPaired.map(worker => <PairedWorkerRow key={worker.workerId} worker={worker} {...props} />)}
        </>}
        {view.tree?.goal?.status === CollaborationGoalStatus.ACTIVE && <>{button(copy.create, props.onCreate, !props.targets.length && !props.devices?.length)}{button(copy.end, props.onEnd)}</>}
      </>;
    })()}
    {!props.loading && props.showForm && <>
      {(!!props.devices?.length || !!props.selectedDevice) && <View style={styles.stack}><Text style={[styles.label, { color: colors.ink }]}>{copy.executionComputer}</Text>
        {[{ id: "", name: copy.leadComputer }, ...(props.devices ?? []).map(device => ({ id: device.route!.targetDeviceId, name: device.displayName || device.route!.targetDeviceId }))].map(device =>
          <Pressable key={device.id} accessibilityRole="button" accessibilityLabel={device.name} accessibilityState={{ selected: device.id === (props.selectedDevice ?? "") }} disabled={disabled}
            style={styles.button} onPress={() => props.onDevice?.(device.id)}><Text style={{ color: colors.ink }}>{device.name}</Text></Pressable>)}</View>}
      {form ? <WorkerForm {...props} form={form} /> : <Text style={{ color: colors.muted }}>{copy.unavailable}</Text>}
    </>}
    {!props.configure && button(copy.refresh, props.onRefresh, props.loading)}
  </View>;
}
function PairedWorkerRow({ worker, colors, locale, busy, disabled, onPaired }: MobileCollaborationViewProps & { readonly worker: PairedWorker }) {
  const [message, setMessage] = useState(""), copy = mobileCollaborationCopy(locale);
  const actions = onPaired ? mobilePairedActions(worker) : [];
  return <View style={[styles.worker, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{worker.label} · {worker.role}</Text>
    <Text style={{ color: colors.muted }}>{mobilePairedStatus(worker, locale)}</Text>
    <Text style={{ color: colors.muted }}>{worker.project?.modelId}{worker.project?.partner?.displayName ? ` · ${worker.project.partner.displayName}` : ""}{worker.openedProfile?.workingDirectory ? ` · ${worker.openedProfile.workingDirectory}` : ""}</Text>
    {actions.includes("send") && <TextInput accessibilityLabel={`${copy.pairedSend} · ${worker.label}`} value={message} editable={!disabled && !busy} multiline maxLength={32_000}
      onChangeText={setMessage} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />}
    {actions.map(kind => <Pressable key={kind} accessibilityRole="button" accessibilityLabel={mobilePairedActionLabel(kind, locale)} disabled={disabled || busy || (kind === "send" || kind === "interrupt") && !message.trim()}
      onPress={() => { void onPaired?.(worker, kind === "send" || kind === "interrupt" ? { kind, message } : { kind }).then(applied => {
        if (applied && (kind === "send" || kind === "interrupt")) setMessage(current => current === message ? "" : current);
      }); }} style={styles.button}>
      <Text style={{ color: colors.ink }}>{mobilePairedActionLabel(kind, locale)}</Text></Pressable>)}
  </View>;
}
export function workerPermissionChoices(props: MobileCollaborationViewProps & { readonly form: MobileWorkerForm }, target?: MobileWorkerTarget) {
  const { form, locale, onForm } = props;
  const preferred = target ? mobileWorkerPermissionMode(target, props.view?.settings) : PermissionMode.ASK;
  const follow = `${locale === "zh-CN" ? "跟随默认" : "Follow default"} · ${mobilePermissionModeLabel(preferred, locale)}`;
  return {
    id: form.followDefault ? "default" : String(form.permissionMode),
    label: form.followDefault ? follow : mobilePermissionModeLabel(form.permissionMode, locale),
    options: [
      { id: "default", label: follow, select: () => onForm({ ...form, followDefault: true, permissionMode: preferred }) },
      ...(target?.permissionModes ?? []).map(permissionMode => ({
        id: String(permissionMode), label: mobilePermissionModeLabel(permissionMode, locale),
        select: () => onForm({ ...form, followDefault: undefined, permissionMode })
      }))
    ]
  };
}

function WorkerForm(props: MobileCollaborationViewProps & { readonly form: MobileWorkerForm }) {
  const { form, targets, colors, locale } = props, copy = mobileCollaborationCopy(locale), [picker, setPicker] = useState<string>();
  const disabled = props.busy || props.disabled, target = targets.find(value => value.id === (props.pendingTargetId ?? form.targetId));
  const model = target?.models.find(value => value.providerId === form.model?.providerId && value.modelId === form.model?.modelId);
  const permissions = workerPermissionChoices(props, target);
  const canSubmit = !disabled && !props.pendingTargetId && mobileWorkerFormValid(form, targets, props.modelGroups);
  const patch = (value: Partial<MobileWorkerForm>) => props.onForm({ ...form, ...value });
  const choices = (id: string, label: string, options: readonly { readonly id: string; readonly label: string; readonly select: () => void }[]) => <View style={styles.stack}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={() => setPicker(picker === id ? undefined : id)} style={styles.button}>
      <Text style={{ color: colors.ink }}>{label} ▾</Text></Pressable>
    {picker === id && options.map(value => <Pressable key={value.id} accessibilityRole="button" accessibilityLabel={value.label} disabled={disabled}
      onPress={() => { value.select(); setPicker(undefined); }} style={styles.button}><Text style={{ color: colors.ink }}>{value.label}</Text></Pressable>)}
  </View>;
  return <View style={styles.stack}>
    {target?.placement?.supportsWorkingDirectory && <><Text style={[styles.label, { color: colors.ink }]}>{copy.workingDirectory}</Text>
      <TextInput accessibilityLabel={copy.workingDirectory} value={form.workingDirectory ?? ""} editable={!disabled} maxLength={4096}
        onChangeText={workingDirectory => patch({ workingDirectory })} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} /></>}
    <Text style={[styles.label, { color: colors.ink }]}>{copy.role}</Text>
    {choices("role", mobileWorkerRoles.includes(form.role as typeof mobileWorkerRoles[number]) ? copy[form.role as typeof mobileWorkerRoles[number]] : copy.custom,
      [...mobileWorkerRoles.map(role => ({ id: role, label: copy[role], select: () => patch({ role }) })), { id: "custom", label: copy.custom, select: () => patch({ role: "" }) }])}
    {!mobileWorkerRoles.includes(form.role as typeof mobileWorkerRoles[number]) && <TextInput accessibilityLabel={copy.custom} value={form.role} maxLength={32} editable={!disabled}
      onChangeText={role => patch({ role })} style={[styles.input, { color: colors.ink, borderColor: colors.border }]} />}
    <Text style={[styles.label, { color: colors.ink }]}>{copy.target}</Text>
    {choices("target", target ? `${target.backendName} · ${target.name}` : form.targetId, targets.map(value => ({ id: value.id, label: `${value.backendName} · ${value.name}`, select: () => props.onTarget(value.id) })))}
    {props.pendingTargetId ? <Text style={{ color: colors.muted }}>{copy.loading}</Text> : <>
    {!!target?.partners?.length && <>
      <Text style={[styles.label, { color: colors.ink }]}>{copy.partner}</Text>
      {choices("partner", form.partner ? form.partner.displayName : copy.noPartner, [
        { id: "none", label: copy.noPartner, select: () => patch({ partner: undefined }) },
        ...target.partners.map(partner => ({ id: partner.partnerId, label: partner.displayName, select: () => patch({ partner }) })),
      ])}
    </>}
    <Text style={[styles.label, { color: colors.ink }]}>{copy.model}</Text>
    {!form.placement && <MobileTaskModelGroupPicker catalog={props.modelGroups} value={form.taskModelGroupId} locale={locale}
      disabled={disabled} colors={colors} onSelect={choice => patch({ taskModelGroupId: choice?.groupId, model: undefined })} />}
    {!form.taskModelGroupId && choices("model", model ? `${model.providerName} · ${model.displayName}` : form.model?.modelId || copy.defaultModel,
      [...(target?.placement ? [] : [{ id: "default", label: copy.defaultModel, select: () => patch({ model: undefined }) }]), ...(target?.models ?? []).map(value => ({ id: value.key, label: `${value.providerName} · ${value.displayName}`,
        select: () => patch({ model: { providerId: value.providerId, modelId: value.modelId, fastMode: false } }) }))])}
    {model && target?.canSetEffort && model.efforts.length > 0 && choices("effort", `${copy.effort} · ${form.model?.effortId || copy.defaultModel}`,
      [{ id: "default", label: copy.defaultModel, select: () => patch({ model: { ...form.model!, effortId: undefined } }) }, ...model.efforts.map(value => ({ id: value.id, label: value.label || value.id,
        select: () => patch({ model: { ...form.model!, effortId: value.id } }) }))])}
    {model && target?.canSetFastMode && model.canSetFastMode !== false && (model.supportsFastMode || model.supportsUltrafastMode) &&
      <MobileModelSpeedControl value={form.model!.fastMode} supportsFast={model.supportsFastMode} supportsUltrafast={model.supportsUltrafastMode}
        disabled={disabled} colors={colors} locale={locale} onChange={fastMode => patch({ model: { ...form.model!, fastMode } })} />}
    <Text style={[styles.label, { color: colors.ink }]}>{copy.permission}</Text>
    {choices("permission", permissions.label, permissions.options)}
    </>}
    <Text style={[styles.label, { color: colors.ink }]}>{copy.initialTask}</Text><TextInput accessibilityLabel={copy.initialTask} value={form.initialTask} multiline maxLength={32_000}
      editable={!disabled} onChangeText={initialTask => patch({ initialTask })} style={[styles.input, styles.taskInput, { color: colors.ink, borderColor: colors.border }]} />
    <Text style={{ color: colors.muted }}>{copy.taskHint}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel={props.configure ? copy.confirm : props.view?.role === "lead" ? copy.create : copy.enable}
      disabled={!canSubmit} onPress={props.onSubmit} style={[styles.button, { backgroundColor: colors.brandBackground }, !canSubmit && styles.disabled]}>
      <Text style={{ color: colors.ink }}>{props.configure ? copy.confirm : props.view?.role === "lead" ? copy.create : copy.enable}</Text></Pressable>
    {props.view?.role === "lead" && <Pressable accessibilityRole="button" accessibilityLabel={copy.cancel} disabled={disabled} onPress={props.onCancel} style={styles.button}><Text style={{ color: colors.ink }}>{copy.cancel}</Text></Pressable>}
  </View>;
}

export function useWorkerRuntimeSelection(worker: CollaborationWorker, available: readonly MobileWorkerTarget[]) {
  const targets = available.filter(candidate => !candidate.placement);
  const original = targets.find(candidate => candidate.id === worker.route?.targetId);
  const initial = original?.backendId === worker.route?.backendId ? original
    : targets.find(candidate => candidate.backendId === worker.route?.backendId);
  const [source, setSource] = useState(() => initial && { id: initial.id, backendId: initial.backendId });
  const [modelKey, setModelKey] = useState(() => initial?.models.find(candidate =>
    candidate.providerId === worker.route?.providerId && candidate.modelId === worker.route?.modelId)?.key);
  const [effortId, setEffortId] = useState(worker.route?.effort ?? "");
  const [fastMode, setFastMode] = useState<boolean | "ultrafast">(worker.route?.ultrafastMode ? "ultrafast" : worker.route?.fastMode === true);
  const target = targets.find(candidate => candidate.id === source?.id && candidate.backendId === source.backendId);
  const model = target?.models.find(candidate => candidate.key === modelKey);
  const selectModel = (key?: string) => { setModelKey(key); setEffortId(""); setFastMode(false); };
  const selectTarget = (id: string) => {
    const next = targets.find(candidate => candidate.id === id);
    setSource(next && { id, backendId: next.backendId });
    selectModel(next?.models.length === 1 ? next.models[0]?.key : undefined);
  };

  const transport = original?.modelGroups;
  const [loaded, setLoaded] = useState<{ owner: string; catalog: MobileTaskModelGroupCatalog }>();
  const [groupId, setGroupId] = useState(worker.route?.taskModelGroupId);
  const [choice, setChoice] = useState<MobileTaskModelGroupChoice>();
  useEffect(() => {
    if (!transport) return;
    const controller = new AbortController();
    void transport.list(controller.signal).then(catalog => {
      if (!controller.signal.aborted && catalog) setLoaded({ owner: transport.ownerKey, catalog });
    }).catch(() => { if (!controller.signal.aborted) setLoaded(undefined); });
    return () => controller.abort();
  }, [transport?.ownerKey]);
  const catalog = loaded && loaded.owner === transport?.ownerKey ? loaded.catalog : undefined;
  const selectGroup = (value?: MobileTaskModelGroupChoice) => { setGroupId(value?.groupId); setChoice(value); };
  let selection: MobileWorkerRuntimeSelection | undefined;
  if (groupId) {
    if (choice && catalog?.revision === choice.revision && catalog.groups.some(item => item.id === groupId)) {
      selection = { taskModelGroup: choice };
    }
  } else if (target && model && (!effortId || target.canSetEffort && model.efforts.some(item => item.id === effortId))
    && (!fastMode || target.canSetFastMode && model.canSetFastMode !== false && mobileModelSupportsSpeed(model, fastMode))) {
    selection = { backendId: target.backendId, providerId: model.providerId, modelId: model.modelId,
      ...(effortId && { effortId }), fastMode };
  }
  return { targets, target, model, effortId, fastMode, catalog, groupId, selection,
    selectTarget, selectModel, setEffortId, setFastMode, selectGroup };
}

function WorkerRuntimeEditor({ worker, targets, colors, locale, disabled, onSave, onCancel }: {
  readonly worker: CollaborationWorker;
  readonly targets: readonly MobileWorkerTarget[];
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly disabled: boolean;
  readonly onSave: (selection: MobileWorkerRuntimeSelection) => void;
  readonly onCancel: () => void;
}) {
  const copy = mobileCollaborationCopy(locale);
  const { target, model, effortId, fastMode, catalog, groupId, selection, selectTarget, selectModel,
    setEffortId, setFastMode, selectGroup, targets: local } = useWorkerRuntimeSelection(worker, targets);
  const [picker, setPicker] = useState<string>();
  const choices = (id: string, label: string, options: readonly { readonly id: string; readonly label: string; readonly select: () => void }[]) => <View style={styles.stack}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={() => setPicker(picker === id ? undefined : id)} style={[styles.button, { borderColor: colors.border }]}>
      <Text style={{ color: colors.ink }}>{label} ▾</Text></Pressable>
    {picker === id && options.map((value) => <Pressable key={value.id} accessibilityRole="button" accessibilityLabel={value.label} disabled={disabled}
      onPress={() => { value.select(); setPicker(undefined); }} style={[styles.button, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{value.label}</Text></Pressable>)}
  </View>;
  return <View style={[styles.worker, { borderColor: colors.border }]}>
    <Text style={[styles.label, { color: colors.ink }]}>{copy.changeRuntime}</Text>
    <MobileTaskModelGroupPicker catalog={catalog} value={groupId} onSelect={selectGroup} colors={colors} locale={locale} disabled={disabled} />
    {!groupId && <>
      {choices("rt-target", target ? `${target.backendName} · ${target.name}` : copy.target, local.map(candidate => ({
        id: candidate.id, label: `${candidate.backendName} · ${candidate.name}`, select: () => selectTarget(candidate.id)
      })))}
      {target && choices("rt-model", model ? `${model.providerName} · ${model.displayName}` : copy.model, target.models.map(candidate => ({
        id: candidate.key, label: `${candidate.providerName} · ${candidate.displayName}`, select: () => selectModel(candidate.key)
      })))}
      {model && target?.canSetEffort && model.efforts.length > 0 && choices("rt-effort", `${copy.effort} · ${effortId || copy.defaultModel}`, [
        { id: "default", label: copy.defaultModel, select: () => setEffortId("") },
        ...model.efforts.map(effort => ({ id: effort.id, label: effort.label || effort.id, select: () => setEffortId(effort.id) }))
      ])}
      {model && target?.canSetFastMode && model.canSetFastMode !== false && <MobileModelSpeedControl value={fastMode} supportsFast={model.supportsFastMode === true} supportsUltrafast={model.supportsUltrafastMode === true} disabled={disabled} locale={locale} colors={colors} onChange={setFastMode} />}
    </>}
    <Pressable accessibilityRole="button" accessibilityLabel={copy.saveRuntime} disabled={disabled || !selection}
      onPress={() => { if (selection) onSave(selection); }}
      style={[styles.button, { borderColor: colors.border }, (disabled || !selection) && styles.disabled]}><Text style={{ color: colors.ink }}>{copy.saveRuntime}</Text></Pressable>
    <Pressable accessibilityRole="button" accessibilityLabel={copy.cancel} disabled={disabled} onPress={onCancel} style={[styles.button, { borderColor: colors.border }]}><Text style={{ color: colors.ink }}>{copy.cancel}</Text></Pressable>
  </View>;
}
const styles = StyleSheet.create({ stack: { gap: 12 }, row: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" },
  title: { fontSize: 18, fontWeight: "600" }, label: { fontSize: 14, fontWeight: "600" }, button: { minHeight: 44, padding: 12, justifyContent: "center", borderRadius: mobileRadius.control },
  input: { minHeight: 44, padding: 12, borderWidth: 1, borderRadius: mobileRadius.control, fontSize: 16 }, taskInput: { minHeight: 96, textAlignVertical: "top" }, worker: { minHeight: 64, padding: 12, gap: 4, borderWidth: 1, borderRadius: mobileRadius.panel }, disabled: { opacity: 0.45 } });
