import { Host } from "@expo/ui";
import { BottomSheet, Button, Form, Group, Picker, ProgressView, Section, Text, TextField, useNativeState } from "@expo/ui/swift-ui";
import { mobileModelSpeedChoices } from "./MobileModelSpeedControl";
import { accessibilityLabel, buttonBorderShape, buttonStyle, disabled, font, foregroundStyle, frame, lineLimit, onLongPressGesture, pickerStyle, presentationDragIndicator, tag } from "@expo/ui/swift-ui/modifiers";
import { mobileAccentInk, mobileRadius } from "./mobile-surface-style";
import { CollaborationWorkerStatus, type CollaborationWorker, type PairedWorker } from "@joko/contracts";
import { useState } from "react";
import { mobilePairedActions } from "./mobile-paired-workers";
import type { MobileCollaborationNativeSheetProps } from "./MobileCollaborationNativeSheet";
import { mobileWorkerFormValid, mobileCollaborationCapacity, mobileWorkerStatus, mobilePairedActionLabel, mobilePairedStatus, useWorkerRuntimeSelection, workerPermissionChoices } from "./MobileCollaborationView";
import { mobileWorkerRoles, mobileWorkerRuntimeScope, type MobileWorkerForm } from "./mobile-collaboration";
import { mobileCollaborationCopy } from "./mobile-collaboration-messages";
import { mobileMessage } from "./mobile-messages";

export function MobileCollaborationNativeSheet(props: MobileCollaborationNativeSheetProps) {
  return <Host colorScheme={props.dark === undefined ? undefined : props.dark ? "dark" : "light"} seedColor={props.colors.accent}
    pointerEvents="none" style={{ position: "absolute" }}>
    <BottomSheet isPresented={props.visible} onIsPresentedChange={value => { if (!value && !props.busy) props.onClose(); }}>
      <Group modifiers={[presentationDragIndicator("visible")]}><Content {...props} /></Group>
    </BottomSheet>
  </Host>;
}
function Content(props: MobileCollaborationNativeSheetProps) {
  const copy = mobileCollaborationCopy(props.locale), block = props.disabled || props.busy;
  const [editing, setEditing] = useState<string>();
  const action = (label: string, onPress: () => void, extra = false) => <Button key={label} label={label} onPress={onPress}
    modifiers={[buttonStyle("plain"), disabled(block || extra), frame({ minHeight: 44 })]} />;
  if (props.confirmation) return <Form><Section title={props.confirmation.title}>
    <Text>{props.confirmation.body}</Text>{action(copy.confirm, props.confirmation.confirm)}{action(copy.cancel, props.onCancel)}
  </Section></Form>;
  const view = props.view, capacity = view && mobileCollaborationCapacity(view, props.locale);
  return <Form>
    <Section title={copy.title}><Button label={copy.close} systemImage="xmark" onPress={props.onClose} modifiers={[disabled(props.busy)]} />
      {props.loading && <><ProgressView /><Text>{copy.loading}</Text></>}
      {props.error && <Text modifiers={[foregroundStyle(props.colors.negative), accessibilityLabel(props.error)]}>{props.error}</Text>}
    </Section>
    {!props.loading && view?.role === "worker" && <Section>
      <Text modifiers={[foregroundStyle(props.colors.muted)]}>{copy.readOnly}</Text>
      {view.self && <Text>{view.self.label} · {mobileWorkerStatus(view.self, props.locale)}</Text>}
      {action(copy.lead, props.onLead)}
      {view.self && view.self.status !== CollaborationWorkerStatus.ARCHIVED && action(copy.archive, () => props.onArchive(view.self!))}
    </Section>}
    {!props.loading && view?.role === "lead" && !props.showForm && (() => {
      const activeLocal = view.tree?.workers.filter(value => value.status !== CollaborationWorkerStatus.ARCHIVED) ?? [];
      const archivedLocal = view.tree?.workers.filter(value => value.status === CollaborationWorkerStatus.ARCHIVED) ?? [];
      const activePaired = view.tree?.pairedWorkers.filter(worker => worker.state !== "archived") ?? [];
      const archivedPaired = view.tree?.pairedWorkers.filter(worker => worker.state === "archived") ?? [];
      return <>
        <Section title={copy.workers}>
          {capacity && <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(props.colors.muted)]}>{capacity}</Text>}
          {activeLocal.map(worker => <Group key={worker.workerId}>
            <Button onPress={() => props.onOpen(worker)} modifiers={[buttonStyle("plain"), disabled(block || !worker.sessionId),
              frame({ minHeight: 52 }), onLongPressGesture(() => { if (!block) props.onArchive(worker); })]}>
              <Text>{worker.label} · {worker.role}</Text><Text modifiers={[foregroundStyle(props.colors.muted)]}>{mobileWorkerStatus(worker, props.locale)}</Text>
            </Button>
            {!!worker.error?.message && <Text modifiers={[foregroundStyle(props.colors.negative)]}>{worker.error.message}</Text>}
            {props.onWorkerRuntime && props.targets.some(target => !target.placement) && (() => {
              const scope = mobileWorkerRuntimeScope(view, worker);
              if (!scope) return null;
              return editing === scope
                ? <NativeWorkerRuntime key={scope} {...props} worker={worker} close={() => setEditing(undefined)} />
                : action(`${copy.changeRuntime} · ${worker.label}`, () => setEditing(scope));
            })()}
            {action(`${copy.archive} · ${worker.label}`, () => props.onArchive(worker))}
          </Group>)}
          {activePaired.map(worker => <NativePairedWorker key={worker.workerId} worker={worker} {...props} />)}
        </Section>
        {(archivedLocal.length > 0 || archivedPaired.length > 0) && <Section title={copy.archived}>
          {archivedLocal.map(worker => <Button key={worker.workerId} onPress={() => props.onOpen(worker)} modifiers={[buttonStyle("plain"), disabled(block || !worker.sessionId), frame({ minHeight: 52 })]}>
            <Text>{worker.label} · {worker.role}</Text><Text modifiers={[foregroundStyle(props.colors.muted)]}>{mobileWorkerStatus(worker, props.locale)}</Text>
          </Button>)}
          {archivedPaired.map(worker => <NativePairedWorker key={worker.workerId} worker={worker} {...props} />)}
        </Section>}
        <Section>{action(copy.create, props.onCreate, !props.targets.length && !props.devices?.length)}{action(copy.end, props.onEnd)}</Section>
      </>;
    })()}
    {!props.loading && props.showForm && <>
      {(!!props.devices?.length || !!props.selectedDevice) && <Section title={copy.executionComputer}>
        <Picker label={copy.executionComputer} selection={props.selectedDevice ?? ""} onSelectionChange={id => props.onDevice?.(id)} modifiers={[pickerStyle("menu"), disabled(block)]}>
          <Text modifiers={[tag("")]}>{copy.leadComputer}</Text>{props.devices?.map(device => <Text key={device.route!.targetDeviceId} modifiers={[tag(device.route!.targetDeviceId)]}>{device.displayName || device.route!.targetDeviceId}</Text>)}
        </Picker></Section>}
      {props.form ? <WorkerForm {...props} form={props.form} /> : <Section><Text>{copy.unavailable}</Text></Section>}
    </>}
    {!props.configure && <Section>{action(copy.refresh, props.onRefresh, props.loading)}</Section>}
  </Form>;
}
function NativeWorkerRuntime(props: MobileCollaborationNativeSheetProps & { worker: CollaborationWorker; close(): void }) {
  const { worker, locale, close } = props, copy = mobileCollaborationCopy(locale), block = props.disabled || props.busy;
  const { targets, target, model, effortId, fastMode, catalog, groupId, selection, selectTarget, selectModel,
    setEffortId, setFastMode, selectGroup } = useWorkerRuntimeSelection(worker, props.targets);
  const speeds = mobileModelSpeedChoices(locale, model?.supportsFastMode === true, model?.supportsUltrafastMode).filter(choice => choice.enabled);
  const menu = [pickerStyle("menu"), disabled(block)];
  return <Group>
    {(!!groupId || !!catalog?.groups.length) && <Picker label={mobileMessage(locale, "models.group")} selection={groupId ?? ""}
      onSelectionChange={id => selectGroup(id && catalog ? { groupId: id, revision: catalog.revision } : undefined)} modifiers={menu}>
      <Text modifiers={[tag("")]}>{mobileMessage(locale, "models.exact")}</Text>
      {groupId && !catalog?.groups.some(item => item.id === groupId) && <Text modifiers={[tag(groupId)]}>{groupId}</Text>}
      {catalog?.groups.map(item => <Text key={item.id} modifiers={[tag(item.id)]}>{item.name}</Text>)}
    </Picker>}
    {!groupId && <>
      <Picker label={copy.target} selection={target?.id ?? ""} onSelectionChange={selectTarget} modifiers={menu}>
        {!target && <Text modifiers={[tag("")]}>{copy.unavailable}</Text>}
        {targets.map(item => <Text key={item.id} modifiers={[tag(item.id)]}>{item.backendName} · {item.name}</Text>)}
      </Picker>
      {target && <Picker label={copy.model} selection={model?.key ?? ""} onSelectionChange={selectModel} modifiers={menu}>
        {!model && <Text modifiers={[tag("")]}>{copy.unavailable}</Text>}
        {target.models.map(item => <Text key={item.key} modifiers={[tag(item.key)]}>{item.providerName} · {item.displayName}</Text>)}
      </Picker>}
      {target?.canSetEffort && model && model.efforts.length > 0 && <Picker label={copy.effort} selection={effortId} onSelectionChange={setEffortId} modifiers={menu}>
        <Text modifiers={[tag("")]}>{copy.defaultModel}</Text>
        {effortId && !model.efforts.some(item => item.id === effortId) && <Text modifiers={[tag(effortId)]}>{copy.unavailable}</Text>}
        {model.efforts.map(item => <Text key={item.id} modifiers={[tag(item.id)]}>{item.label || item.id}</Text>)}
      </Picker>}
      {target?.canSetFastMode && model && model.canSetFastMode !== false && speeds.length > 1 &&
        <Picker label={locale === "zh-CN" ? "速度" : "Speed"} selection={String(fastMode)} modifiers={menu}
          onSelectionChange={id => { const speed = speeds.find(choice => String(choice.value) === id); if (speed) setFastMode(speed.value); }}>
          {speeds.map(choice => <Text key={String(choice.value)} modifiers={[tag(String(choice.value))]}>{choice.label}</Text>)}
        </Picker>}
    </>}
    <Button label={copy.saveRuntime} modifiers={[disabled(block || !selection)]} onPress={() => {
      if (!block && selection) { close(); props.onWorkerRuntime?.(worker, selection); }
    }} />
    <Button label={copy.cancel} modifiers={[disabled(block)]} onPress={close} />
  </Group>;
}

function NativePairedWorker(props: MobileCollaborationNativeSheetProps & { readonly worker: PairedWorker }) {
  const { worker, locale } = props, [message, setMessage] = useState(""), [sent, setSent] = useState(0), copy = mobileCollaborationCopy(locale);
  const actions = props.onPaired ? mobilePairedActions(worker) : [], blocked = props.busy || props.disabled;
  return <Group><Text>{worker.label} · {worker.role}</Text><Text modifiers={[foregroundStyle(props.colors.muted)]}>{mobilePairedStatus(worker, locale)}</Text>
    <Text>{worker.project?.modelId}{worker.project?.partner?.displayName ? ` · ${worker.project.partner.displayName}` : ""}{worker.openedProfile?.workingDirectory ? ` · ${worker.openedProfile.workingDirectory}` : ""}</Text>
    {actions.includes("send") && <NativeField key={sent} label={`${copy.pairedSend} · ${worker.label}`} value={message} disabled={blocked} multiline onChange={setMessage} />}
    {actions.map(kind => <Button key={kind} label={mobilePairedActionLabel(kind, locale)} modifiers={[disabled(blocked || (kind === "send" || kind === "interrupt") && !message.trim())]}
      onPress={() => { void props.onPaired?.(worker, kind === "send" || kind === "interrupt" ? { kind, message } : { kind }).then(applied => {
        if (applied && (kind === "send" || kind === "interrupt")) { setMessage(current => current === message ? "" : current); setSent(value => value + 1); }
      }); }} />)}
  </Group>;
}
function WorkerForm(props: MobileCollaborationNativeSheetProps & { readonly form: MobileWorkerForm }) {
  const { form, locale } = props, copy = mobileCollaborationCopy(locale), block = props.busy || props.disabled;
  const target = props.targets.find(value => value.id === form.targetId), model = target?.models.find(value => value.providerId === form.model?.providerId && value.modelId === form.model?.modelId);
  const permissions = workerPermissionChoices(props, target);
  const patch = (value: Partial<MobileWorkerForm>) => props.onForm({ ...form, ...value });
  const preset = mobileWorkerRoles.includes(form.role as typeof mobileWorkerRoles[number]);
  const speeds = mobileModelSpeedChoices(locale, model?.supportsFastMode === true, model?.supportsUltrafastMode).filter(choice => choice.enabled);
  return <>
    <Section title={copy.role}><Picker label={copy.role} selection={preset ? form.role : "custom"} onSelectionChange={value => patch({ role: value === "custom" ? "" : value })}
      modifiers={[pickerStyle("menu"), disabled(block)]}>
      {mobileWorkerRoles.map(value => <Text key={value} modifiers={[tag(value)]}>{copy[value]}</Text>)}<Text modifiers={[tag("custom")]}>{copy.custom}</Text>
    </Picker>{!preset && <NativeField key="custom" label={copy.custom} value={form.role} disabled={block} onChange={role => patch({ role: role.slice(0, 32) })} />}</Section>
    <Section title={copy.target}><Picker label={copy.target} selection={props.pendingTargetId ?? form.targetId} onSelectionChange={props.onTarget} modifiers={[pickerStyle("menu"), disabled(block)]}>
      {!target && <Text modifiers={[tag(form.targetId)]}>{form.targetId}</Text>}
      {props.targets.map(value => <Text key={value.id} modifiers={[tag(value.id)]}>{value.backendName} · {value.name}</Text>)}
    </Picker></Section>
    {props.pendingTargetId ? <Section><ProgressView /><Text>{copy.loading}</Text></Section> : <>
    {target?.placement?.supportsWorkingDirectory && <Section title={copy.workingDirectory}><NativeField key={target.placement.deviceId + form.targetId}
      label={copy.workingDirectory} value={form.workingDirectory ?? ""} disabled={block} maxLength={4096} onChange={workingDirectory => patch({ workingDirectory })} /></Section>}
    {!!target?.partners?.length && <Section title={copy.partner}><Picker label={copy.partner} selection={form.partner?.partnerId ?? ""} onSelectionChange={value => {
      const selected = target.partners?.find(partner => partner.partnerId === value);
      patch({ partner: selected });
    }} modifiers={[pickerStyle("menu"), disabled(block)]}>
      <Text modifiers={[tag("")]}>{copy.noPartner}</Text>
      {target.partners.map(partner => <Text key={partner.partnerId} modifiers={[tag(partner.partnerId)]}>{partner.displayName}</Text>)}
    </Picker></Section>}
    <Section title={copy.model}>
    {!form.placement && (!!form.taskModelGroupId || !!props.modelGroups?.groups.length) &&
      <Picker label={mobileMessage(locale, "models.group")} selection={form.taskModelGroupId ?? ""} onSelectionChange={value =>
        patch({ taskModelGroupId: value || undefined, model: undefined })} modifiers={[pickerStyle("menu"), disabled(block)]}>
        <Text modifiers={[tag("")]}>{mobileMessage(locale, "models.exact")}</Text>
        {form.taskModelGroupId && !props.modelGroups?.groups.some(group => group.id === form.taskModelGroupId) &&
          <Text modifiers={[tag(form.taskModelGroupId)]}>{form.taskModelGroupId}</Text>}
        {props.modelGroups?.groups.map(group => <Text key={group.id} modifiers={[tag(group.id)]}>{group.name}</Text>)}
      </Picker>}
    {!form.taskModelGroupId && <Picker label={copy.model} selection={model?.key ?? (form.model ? "retained" : "default")} onSelectionChange={value => {
      const route = target?.models.find(item => item.key === value); patch({ model: route ? { providerId: route.providerId, modelId: route.modelId, fastMode: false } : undefined });
    }} modifiers={[pickerStyle("menu"), disabled(block)]}>
      {!target?.placement && <Text modifiers={[tag("default")]}>{copy.defaultModel}</Text>}
      {form.model && !model && <Text modifiers={[tag("retained")]}>{form.model.providerId} · {form.model.modelId}</Text>}
      {target?.models.map(value => <Text key={value.key} modifiers={[tag(value.key)]}>{value.providerName} · {value.displayName}</Text>)}
    </Picker>}
    {model && target?.canSetEffort && model.efforts.length > 0 && <Picker label={copy.effort} selection={form.model?.effortId ?? "default"} onSelectionChange={value => patch({ model: { ...form.model!, effortId: value === "default" ? undefined : value } })}
      modifiers={[pickerStyle("menu"), disabled(block)]}>
      <Text modifiers={[tag("default")]}>{copy.defaultModel}</Text>{model.efforts.map(value => <Text key={value.id} modifiers={[tag(value.id)]}>{value.label || value.id}</Text>)}
    </Picker>}
    {form.model && target?.canSetFastMode && model?.canSetFastMode !== false && speeds.length > 1 &&
      <Picker label={locale === "zh-CN" ? "速度" : "Speed"} selection={String(form.model.fastMode)} onSelectionChange={value => {
        const selected = speeds.find(choice => String(choice.value) === value);
        if (selected) patch({ model: { ...form.model!, fastMode: selected.value } });
      }} modifiers={[pickerStyle("menu"), disabled(block)]}>
        {speeds.map(choice => <Text key={String(choice.value)} modifiers={[tag(String(choice.value))]}>{choice.label}</Text>)}
      </Picker>}
    </Section>
    <Section title={copy.permission}><Picker label={copy.permission} selection={permissions.id}
      onSelectionChange={value => permissions.options.find(option => option.id === value)?.select()} modifiers={[pickerStyle("menu"), disabled(block)]}>
      {permissions.options.map(option => <Text key={option.id} modifiers={[tag(option.id)]}>{option.label}</Text>)}
    </Picker></Section>
    </>}
    <Section title={copy.initialTask}><NativeField label={copy.initialTask} value={form.initialTask} disabled={block}
      onChange={initialTask => patch({ initialTask: initialTask.slice(0, 32_000) })} multiline />
      <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(props.colors.muted)]}>{copy.taskHint}</Text>
    </Section>
    <Section><Button label={props.configure ? copy.confirm : props.view?.role === "lead" ? copy.create : copy.enable} onPress={props.onSubmit}
      modifiers={[buttonStyle("borderedProminent"), buttonBorderShape("roundedRectangle", mobileRadius.control),
        foregroundStyle(mobileAccentInk), disabled(block || !!props.pendingTargetId || !mobileWorkerFormValid(form, props.targets, props.modelGroups)), frame({ minHeight: 44 })]} />
      {props.view?.role === "lead" && <Button label={copy.cancel} onPress={props.onCancel} modifiers={[disabled(block)]} />}
    </Section>
  </>;
}
function NativeField(props: { readonly label: string; readonly value: string; readonly disabled: boolean; readonly multiline?: boolean; readonly maxLength?: number; readonly onChange: (value: string) => void }) {
  const value = useNativeState(props.value);
  return <TextField text={value} onTextChange={text => {
    const next = text.slice(0, props.maxLength ?? (props.multiline ? 32_000 : 32)); if (next !== text) value.set(next); props.onChange(next);
  }} placeholder={props.label} axis={props.multiline ? "vertical" : "horizontal"}
    modifiers={[accessibilityLabel(props.label), disabled(props.disabled), ...(props.multiline ? [lineLimit({ min: 3, max: 6 })] : [])]} />;
}
