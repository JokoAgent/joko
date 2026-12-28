import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { PermissionMode, encodeModelSpeed, decodeModelSpeed, type ExtensionTaskPreferences, type ExtensionTaskRoute } from "@joko/contracts";
import { MobileInteractionSheet } from "./MobileInteractionSheet";
import { MobileModelSpeedControl } from "./MobileModelSpeedControl";
import { mobileExtensionTaskTarget, type MobileExtension, type MobileExtensionTaskWriteRetry, type MobileExtensionTransport } from "./mobile-extensions";
import type { MobilePartnersColors } from "./MobilePartnersScreen";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileRadius } from "./mobile-surface-style";

const key = (route: ExtensionTaskRoute) => route.selectionKey ?? JSON.stringify([route.backendId, route.providerId, route.modelId]);
export function MobileExtensionTaskPreferences({ extension, transport, colors, locale, disabled }: {
  readonly extension: MobileExtension; readonly transport: MobileExtensionTransport; readonly colors: MobilePartnersColors;
  readonly locale: MobileSupportedLocale; readonly disabled: boolean;
}) {
  const [state, setState] = useState<ExtensionTaskPreferences>(), [model, setModel] = useState<ExtensionTaskRoute>();
  const [permission, setPermission] = useState(PermissionMode.ASK), [workerPermission, setWorkerPermission] = useState<PermissionMode>(), [expanded, setExpanded] = useState(false), [error, setError] = useState(false), [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<MobileExtensionTaskWriteRetry>();
  const [approvalVisible, setApprovalVisible] = useState(false);
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const canReadPreferences = transport.getTaskPreferences !== undefined;
  const lifetime = useMemo(() => ({ abort: new AbortController(), busy: false }), [transport.ownerKey, extension.extensionId, extension.revision]);
  const [loadedFor, setLoadedFor] = useState<typeof lifetime>();
  const [limitDraft, setLimitDraft] = useState<{ revision: bigint; value: string }>();
  useEffect(() => { setBusy(false); setError(false); setLimitDraft(undefined); }, [lifetime]);
  useEffect(() => { if (lifetime.abort.signal.aborted) lifetime.abort = new AbortController(); return () => lifetime.abort.abort(); }, [lifetime]);
  useEffect(() => {
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, lifetime.abort.signal]);
    void transportRef.current.getTaskPreferences?.(extension, signal).then(value => { if (!signal.aborted) {
      setLoadedFor(lifetime); setState(value); setModel(value.model); setPermission(value.permissionMode);
      setWorkerPermission(value.workerPermissionMode === PermissionMode.AUTO || value.workerPermissionMode === PermissionMode.BYPASS_PERMISSIONS ? value.workerPermissionMode : undefined);
    } }).catch(() => { if (!signal.aborted) setState(undefined); });
    return () => abort.abort();
  }, [canReadPreferences, extension.extensionId, extension.revision, lifetime]);
  const targetsApproved = extension.permissions.some(item => item.permissionId === "runtime-targets" && item.granted);
  useEffect(() => {
    if (!targetsApproved || !state || busy || disabled || !transport.reviewImPermission || !canReadPreferences) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        if (lifetime.busy) return;
        const next = await transportRef.current.getTaskPreferences?.(extension, abort.signal);
        if (!abort.signal.aborted && !lifetime.busy && next?.extensionId === extension.extensionId)
          setState(current => current && current.revision?.value === next.revision?.value
            && current.imPermissionReview?.reviewId !== next.imPermissionReview?.reviewId
            ? { ...current, imPermissionReview: next.imPermissionReview } : current);
      } catch { /* The original review remains fenced by its host connection. */ }
      finally { if (!abort.signal.aborted) timer = setTimeout(() => { void poll(); }, 5000); }
    };
    timer = setTimeout(() => { void poll(); }, 5000);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [busy, disabled, extension.extensionId, canReadPreferences, lifetime, state, targetsApproved, transport.reviewImPermission]);
  const review = targetsApproved && state?.imPermissionReview?.extensionRevision?.value === extension.revision && transport.reviewImPermission
    ? state?.imPermissionReview : undefined;
  const im = state?.im?.extensionRevision?.value === extension.revision && transport.setImBinding ? state?.im : undefined;
  const concurrency = state?.concurrency?.extensionRevision?.value === extension.revision
    && state.concurrency.revision && transport.setInferenceConcurrency ? state.concurrency : undefined;
  if (!state || loadedFor !== lifetime || !state.showPreferences && !concurrency && !state.writeRequests.length && !im?.partners.length && !review || state.extensionId !== extension.extensionId) return null;
  const zh = locale === "zh-CN", selected = state.models.find(value => value.route && model && key(value.route) === key(model));
  const approval = retry?.interaction();
  const label = (en: string, cn: string) => zh ? cn : en;
  const modeLabel = (value: PermissionMode) => value === PermissionMode.BYPASS_PERMISSIONS ? label("Full access", "完全访问")
    : value === PermissionMode.AUTO ? label("Automatic approval", "自动审批") : value === PermissionMode.ACCEPT_EDITS
      ? label("Accept file edits", "允许文件编辑") : label("Ask before changes", "修改前询问");
  const decide = (allow: boolean) => {
    const signal = lifetime.abort.signal;
    if (!review || signal.aborted || disabled || lifetime.busy || !transport.reviewImPermission) return;
    lifetime.busy = true; setBusy(true); setError(false);
    void transport.reviewImPermission(extension, state, allow, signal).then(next => {
      if (!signal.aborted && next.extensionId === extension.extensionId)
        setState(current => current && { ...current, imPermissionReview: next.imPermissionReview });
    }).catch(() => { if (!signal.aborted) setError(true); }).finally(() => { lifetime.busy = false; if (!signal.aborted) setBusy(false); });
  };
  const action = (title: string, press: () => void, active = false, keyId = title) => <Pressable key={keyId} accessibilityLabel={title} accessibilityRole="button" accessibilityState={{ disabled: disabled || busy, selected: active }} disabled={disabled || busy}
    onPress={press} style={[styles.action, { borderColor: colors.border, backgroundColor: colors.surface }]}><Text style={{ color: colors.ink }}>{active ? "✓ " : ""}{title}</Text></Pressable>;
  const effectiveWorkerPermission = permission === PermissionMode.BYPASS_PERMISSIONS
    ? (workerPermission === PermissionMode.AUTO || workerPermission === PermissionMode.BYPASS_PERMISSIONS ? workerPermission : undefined)
    : permission === PermissionMode.AUTO
      ? (workerPermission === PermissionMode.AUTO ? PermissionMode.AUTO : undefined)
      : undefined;
  const selectPermission = (next: PermissionMode) => {
    setPermission(next);
    if (next !== PermissionMode.AUTO && next !== PermissionMode.BYPASS_PERMISSIONS) setWorkerPermission(undefined);
    else if (next === PermissionMode.AUTO && workerPermission === PermissionMode.BYPASS_PERMISSIONS) setWorkerPermission(PermissionMode.AUTO);
  };
  const limit = concurrency?.revision && limitDraft?.revision === concurrency.revision.value
    ? limitDraft.value : concurrency?.limit?.toString() ?? "";
  const saveLimit = () => {
    const signal = lifetime.abort.signal;
    if (!concurrency || signal.aborted || disabled || lifetime.busy || !transport.setInferenceConcurrency) return;
    if (limit && (!/^[1-9][0-9]*$/u.test(limit) || !Number.isSafeInteger(Number(limit)))) { setError(true); return; }
    lifetime.busy = true; setBusy(true); setError(false);
    void transport.setInferenceConcurrency(extension, state, limit ? BigInt(limit) : undefined, signal).then(value => {
      if (signal.aborted) return;
      setLimitDraft(undefined); setState(current => current && { ...current, concurrency: value });
    }).catch(() => { if (!signal.aborted) setError(true); }).finally(() => { lifetime.busy = false; if (!signal.aborted) setBusy(false); });
  };
  const submitPreferences = () => {
    if (lifetime.busy || !transport.setTaskPreferences) return;
    lifetime.busy = true; setBusy(true); setError(false);
    const save = effectiveWorkerPermission === undefined
      ? transport.setTaskPreferences(extension, state, model, permission, lifetime.abort.signal)
      : transport.setTaskPreferences(extension, state, model, permission, lifetime.abort.signal, effectiveWorkerPermission);
    void save.then(value => { if (!lifetime.abort.signal.aborted) setState(value); })
      .catch(() => { if (!lifetime.abort.signal.aborted) setError(true); }).finally(() => { lifetime.busy = false; if (!lifetime.abort.signal.aborted) setBusy(false); });
  };
  const changeBinding = (partnerId?: string, enabled = false, candidateId?: string) => {
    const signal = lifetime.abort.signal;
    if (signal.aborted || disabled || lifetime.busy || !transport.setImBinding || !transport.getTaskPreferences) return;
    lifetime.busy = true; setBusy(true); setError(false);
    const pending = partnerId === undefined ? transport.getTaskPreferences(extension, signal)
      : transport.setImBinding(extension, state, partnerId, enabled, signal, candidateId);
    void pending.then(next => {
      if (!signal.aborted && next.extensionId === extension.extensionId) setState(current => current && { ...current, im: next.im });
    }).catch(() => { if (!signal.aborted) setError(true); }).finally(() => { lifetime.busy = false; if (!signal.aborted) setBusy(false); });
  };
  const needsFullAccessConfirmation = (permission === PermissionMode.BYPASS_PERMISSIONS && state.permissionMode !== PermissionMode.BYPASS_PERMISSIONS)
    || (effectiveWorkerPermission === PermissionMode.BYPASS_PERMISSIONS && state.workerPermissionMode !== PermissionMode.BYPASS_PERMISSIONS);
  return <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]} testID="extensions.task-preferences">
    {review && action(label("Review messaging project access", "审核消息项目权限"), () => {
      Alert.alert([extension.name, review.projectLabel, review.conversationLabel].join(" · "), [
        modeLabel(review.projectPermission) + " → " + modeLabel(review.requestedPermission),
        label("This plugin requests more access for one task in this project. The conversation label comes from the plugin.", "插件请求提高此项目中一个任务的权限。会话名称由插件提供。"),
        review.group && label("Other people in the group could trigger actions with this access.", "群内其他成员可能使用这个权限触发操作。"),
        review.requestedPermission === PermissionMode.BYPASS_PERMISSIONS && label("Commands, file changes, and tools will run without per-action confirmation.", "命令、文件修改与工具将在不逐项确认的情况下执行。")
      ].filter(Boolean).join("\n\n"), [
        { text: label("Cancel", "取消"), style: "cancel" },
        { text: label("Deny request", "拒绝请求"), onPress: () => decide(false) },
        { text: label("Allow for one task", "仅允许一个任务"), style: "destructive", onPress: () => decide(true) }
      ]);
    })}
    {concurrency?.revision && <>
      <Text style={[styles.title, { color: colors.ink }]}>{label("Concurrent AI requests", "AI 请求并发上限")}</Text>
      <Text style={{ color: colors.muted }}>{label("Enter a positive whole number. Leave blank for the default. The computer’s resource limits still apply.",
        "填写正整数，留空恢复默认。仍受电脑资源上限约束。")}</Text>
      <TextInput accessibilityLabel={label("Concurrent AI requests", "AI 请求并发上限")} value={limit} keyboardType="number-pad"
        editable={!busy && !disabled} maxLength={16} onChangeText={value => setLimitDraft({ revision: concurrency.revision!.value, value })}
        style={[styles.action, { borderColor: colors.border, color: colors.ink }]} />
      {action(label("Save limit", "保存上限"), saveLimit)}
    </>}
    {state.showPreferences && <><Text style={[styles.title, { color: colors.ink }]}>{label("Model & tasks", "模型与任务")}</Text>
    {action(model ? selected ? [selected.name, model.modelGroup ? label("Model group", "模型组") : model.providerId, selected.sourceName].filter(Boolean).join(" · ")
      : [label("Unavailable", "不可用"), model.modelGroup ?? model.modelId, model.agentDeviceId].filter(Boolean).join(" · ")
      : label("Follow default", "跟随默认"), () => setExpanded(value => !value))}
    {expanded && <ScrollView style={styles.choices} nestedScrollEnabled>
      {action(label("Follow default", "跟随默认"), () => { setModel(undefined); setExpanded(false); }, !model)}
      {state.models.map(value => value.route && action(value.route.modelGroup
        ? [label("Model group", "模型组"), value.name, value.sourceName].filter(Boolean).join(" · ")
        : [value.name, value.sourceName ?? value.route.backendId, value.route.providerId].join(" · "), () => { setModel(value.route); setExpanded(false); }, !!model && key(model) === key(value.route)))}
    </ScrollView>}
    {model && !model.modelGroup && selected && <><Text style={{ color: colors.muted }}>{label("Reasoning effort", "思考强度")}</Text><View style={styles.row}>{selected?.efforts.map(effort => action(effort, () => setModel({ ...model, effort }), model.effort === effort))}</View>
      <MobileModelSpeedControl value={decodeModelSpeed(model)} supportsFast={selected?.supportsFastMode === true} supportsUltrafast={selected?.supportsUltrafastMode}
        disabled={disabled || busy} colors={colors} locale={locale} onChange={speed => setModel({ ...model, ...encodeModelSpeed(speed) })} /></>}
    {state.targetId !== undefined && mobileExtensionTaskTarget(state, model) === undefined && <Text style={{ color: colors.muted }}>
      {label("Saving this model will use the plugin’s private directory for new tasks.", "保存此模型后，新任务将使用插件的私有目录。")}</Text>}
    {state.tasksAvailable && <><Text style={{ color: colors.muted }}>{label("Task permissions", "任务权限")}</Text><View style={styles.row}>
      {action(label("Ask before changes", "修改前询问"), () => selectPermission(PermissionMode.ASK), permission === PermissionMode.ASK, "task-ask")}
      {action(label("Accept file edits", "允许文件编辑"), () => selectPermission(PermissionMode.ACCEPT_EDITS), permission === PermissionMode.ACCEPT_EDITS, "task-edits")}
      {action(label("Automatic approval", "自动审批"), () => selectPermission(PermissionMode.AUTO), permission === PermissionMode.AUTO, "task-auto")}
      {action(label("Full access", "完全访问"), () => selectPermission(PermissionMode.BYPASS_PERMISSIONS), permission === PermissionMode.BYPASS_PERMISSIONS, "task-full")}</View>
      {(permission === PermissionMode.AUTO || permission === PermissionMode.BYPASS_PERMISSIONS) && <><Text style={{ color: colors.muted }}>{label("Team worker permissions", "团队 Worker 权限")}</Text><View style={styles.row}>
        {action(label("Follow task permissions", "跟随任务权限"), () => setWorkerPermission(undefined), effectiveWorkerPermission === undefined, "worker-follow")}
        {action(label("Automatic approval", "自动审批"), () => setWorkerPermission(PermissionMode.AUTO), effectiveWorkerPermission === PermissionMode.AUTO, "worker-auto")}
        {permission === PermissionMode.BYPASS_PERMISSIONS && action(label("Full access", "完全访问"), () => setWorkerPermission(PermissionMode.BYPASS_PERMISSIONS), effectiveWorkerPermission === PermissionMode.BYPASS_PERMISSIONS, "worker-full")}</View></>}</>}
    {action(label("Save", "保存"), () => {
      if (needsFullAccessConfirmation) {
        Alert.alert(label("Full access", "完全访问"),
          label("This is not an OS sandbox. Commands, file changes, and tools will run without per-action confirmation.", "这不是 OS 沙箱。命令、文件修改与工具将在不逐项确认的情况下执行。"),
          [{ text: label("Cancel", "取消"), style: "cancel" }, { text: label("Enable Full access", "启用完全访问"), style: "destructive", onPress: submitPreferences }]);
        return;
      }
      submitPreferences();
    })}</>}
    {!!im?.partners.length && <>
      <Text style={[styles.title, { color: colors.ink }]}>{label("Messaging channels", "消息通道")}</Text>
      <Text style={{ color: colors.muted }}>{label("Separate chats run in the background. Unpaired chats use an isolated directory and ask before taking action.",
        "独立会话会在后台运行，未配对的会话使用隔离目录，执行操作前逐次询问。")}</Text>
      {action(label("Refresh", "刷新"), () => changeBinding())}
      {im.partners.map(partner => <View key={partner.partnerId}>
        <Text style={{ color: colors.ink }}>{partner.displayName}</Text>
        {partner.bound && <Text style={{ color: colors.muted }}>{[partner.ownerLabel, partner.status, partner.statusDetail].filter(Boolean).join(" · ")}</Text>}
        <View style={styles.row}>
          {action(partner.bound ? label("Disconnect", "断开连接") : label("Connect channels", "连接消息通道"), () => changeBinding(partner.partnerId, !partner.bound))}
          {partner.ownerPaired && action(label("Remove pairing", "解除配对"), () => changeBinding(partner.partnerId, true))}
          {im.candidates.map(candidate => action(label("Pair direct chat", "配对私聊") + " · " + candidate.label, () => {
            Alert.alert([extension.name, partner.displayName, candidate.label].join(" · "),
              label("Only pair your own direct chat. This plugin can send messages to the Partner’s private conversation on your behalf and read replies to its messages. Changing the pairing disconnects previous channels.",
                "只配对你自己的私聊。此插件将能以你的身份向伙伴主会话发送消息，并读取这些消息的回复。更改配对会断开之前的通道。"),
              [{ text: label("Cancel", "取消"), style: "cancel" }, { text: label("Pair direct chat", "配对私聊"), style: "destructive",
                onPress: () => changeBinding(partner.partnerId, true, candidate.candidateId) }]);
          }, false, candidate.candidateId))}
        </View>
      </View>)}
    </>}
    {state.writeRequests.map(request => action(`${label("Retry permission", "重试权限请求")} · ${request.title}`, () => {
      if (lifetime.busy || !transport.retryTaskWriteAccess) return; lifetime.busy = true; setBusy(true); setError(false);
      const pending = transport.retryTaskWriteAccess(extension, request.taskId, lifetime.abort.signal);
      setRetry(pending);
      setApprovalVisible(true);
      void pending.result.then(({ preferences, granted }) => {
        if (lifetime.abort.signal.aborted) return;
        setState(preferences);
        if (granted) setPermission(current => current === state.permissionMode ? preferences.permissionMode : current);
        else setError(true);
      }).catch(() => { if (!lifetime.abort.signal.aborted) setError(true); }).finally(() => {
        lifetime.busy = false;
        if (!lifetime.abort.signal.aborted) { setRetry(undefined); setBusy(false); }
      });
    }))}
    {approval !== undefined && retry !== undefined && <>
      {!approvalVisible && <Pressable accessibilityRole="button" onPress={() => setApprovalVisible(true)} style={[styles.action, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <Text style={{ color: colors.ink }}>{label("Review permission request", "查看权限请求")}</Text>
      </Pressable>}
      <MobileInteractionSheet visible={approvalVisible} profileId={transport.ownerKey} interactions={[approval]} busy={false}
        colors={colors} locale={locale} onSelect={() => undefined} onMinimize={() => setApprovalVisible(false)}
        onResolve={retry.resolve} onDismiss={retry.dismiss} onError={() => setError(true)} />
    </>}
    {error && <Text accessibilityRole="alert" style={{ color: colors.ink }}>{label("Could not save. Refresh and try again.", "保存失败，请刷新后重试。")}</Text>}
  </View>;
}
const styles = StyleSheet.create({ card: { padding: 16, gap: 12, borderWidth: 1, borderRadius: mobileRadius.panel }, title: { fontSize: 18, fontWeight: "600" },
  action: { borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 12, paddingVertical: 12, minHeight: 44 }, row: { flexDirection: "row", flexWrap: "wrap", gap: 8 }, choices: { maxHeight: 280 } });
