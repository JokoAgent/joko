import { useEffect, useRef, useState } from "react";
import type { MobileTaskModelGroupCatalog } from "./mobile-task-model-groups";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { PermissionMode, type CollaborationWorker, type DevicePeerDescriptor } from "@joko/contracts";
import { equals } from "@bufbuild/protobuf";
import { DevicePeerRouteIdentitySchema } from "@joko/contracts";
import { assertExecutionSelection, placementRoute, type MobileWorkerDiscovery } from "./mobile-paired-workers";
import { MobileCollaborationViewContent, mobileWorkerFormValid, type MobileCollaborationViewProps } from "./MobileCollaborationView";
import { MobileCollaborationNativeSheet } from "./MobileCollaborationNativeSheet";
import { mobileWorkerPermissionMode, normalizeMobileWorkerForm, type MobileCollaborationApi, type MobileCollaborationView, type MobileWorkerForm, type MobileWorkerTarget } from "./mobile-collaboration";
import { mobileCollaborationCopy } from "./mobile-collaboration-messages";
import type { MobileWorkerStorage } from "./mobile-worker-storage";
import type { MobileInteractionSheetColors } from "./MobileInteractionSheet";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import { mobileRadius } from "./mobile-surface-style";

export function MobileCollaborationSheet(props: {
  readonly visible: boolean;
  readonly api?: MobileCollaborationApi;
  readonly storage?: MobileWorkerStorage;
  readonly configure?: { readonly ownerKey: string; readonly profileId: string; readonly targets: readonly MobileWorkerTarget[];
    readonly initialTargetId: string; readonly initial?: MobileWorkerForm; readonly execution?: MobileWorkerDiscovery; readonly submit: (form: MobileWorkerForm) => Promise<void> };
  readonly disabled: boolean;
  readonly colors: MobileInteractionSheetColors;
  readonly locale: MobileSupportedLocale;
  readonly dark?: boolean;
  readonly onClose: () => void;
  readonly onCheck?: () => Promise<void>;
}) {
  const owner = props.api?.ownerKey ?? props.configure?.ownerKey, copy = mobileCollaborationCopy(props.locale);
  const [view, setView] = useState<MobileCollaborationView>(), [draft, setForm] = useState<MobileWorkerForm>();
  const [devices, setDevices] = useState<readonly DevicePeerDescriptor[]>([]);
  const [execution, setExecution] = useState<{ device: string; targets: readonly MobileWorkerTarget[]; leadForm?: MobileWorkerForm }>();
  const [pendingTargetId, setPendingTargetId] = useState<string>();
  const routing = useRef(0);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const [showForm, setShowForm] = useState(false);
  const [confirmation, setConfirmation] = useState<MobileCollaborationViewProps["confirmation"] | "fullAccess">();
  const [refresh, setRefresh] = useState(0), flight = useRef(false), readEpoch = useRef(0), context = useRef({ owner, props }); context.current = { owner, props };
  const request = useRef<AbortController | undefined>(undefined), mounted = useRef(true);
  const keyboard = useMobileKeyboardState();
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort(); }; }, []);
  useEffect(() => {
    const controller = new AbortController(); request.current = controller; readEpoch.current += 1; let readActive = true;
    setView(undefined); setForm(undefined); setLoading(true); setBusy(false); setError(undefined); setConfirmation(undefined); flight.current = false;
    routing.current += 1; setPendingTargetId(undefined); setDevices([]); setExecution(undefined);
    if (!props.visible || !owner) return () => controller.abort();
    const current = () => mounted.current && !controller.signal.aborted && context.current.owner === owner && context.current.props.visible;
    void (async () => {
      const api = context.current.props.api, configure = context.current.props.configure;
      const loaded = api ? await api.load(controller.signal) : undefined;
      const restored = api ? await api.restore(controller.signal) : configure?.initial;
      const targets = api?.targets ?? configure?.targets ?? [], initialTargetId = api?.initialTargetId ?? configure?.initialTargetId ?? "";
      const profileId = api?.profileId ?? configure?.profileId;
      const target = targets.find(value => value.id === initialTargetId) ?? targets[0];
      const initial = restored ?? (profileId ? await context.current.props.storage?.defaults(profileId, targets, initialTargetId, loaded?.settings) : undefined)
        ?? (target ? defaultForm(target, loaded?.settings) : undefined);
      const discovery = configure?.execution ?? (loaded && loaded.role !== "worker" && api?.devices && api.projects ? {
        devices: (signal: AbortSignal) => api.devices!(loaded, signal), projects: (device: ReturnType<typeof placementRoute>, signal: AbortSignal) => api.projects!(loaded, device, signal)
      } : undefined);
      if (discovery) {
        const available = await discovery.devices(controller.signal).catch(() => []); if (!current()) return;
        setDevices(available);
        if (restored?.placement) {
          const route = placementRoute(restored.placement);
          const matching = available.find(device => device.route && equals(DevicePeerRouteIdentitySchema, device.route, route));
          const projects = matching ? await discovery.projects(route, controller.signal).catch(() => []) : [];
          if (!current()) return;
          setExecution({ device: route.targetDeviceId, targets: projects });
        }
      }
      if (!current()) return;
      setView(loaded); setForm(initial); setShowForm(!!configure || loaded?.role === "ordinary" || restored !== undefined && loaded?.role === "lead"); setLoading(false);
    })().catch(failure => { if (current()) { setError(errorText(failure, props.locale)); setLoading(false); } }).finally(() => { readActive = false; });
    const timer = props.api ? setInterval(() => {
      if (flight.current || readActive || !current()) return;
      readActive = true; const originalReadEpoch = readEpoch.current;
      void context.current.props.api?.load(controller.signal).then(value => { if (value && current() && originalReadEpoch === readEpoch.current) setView(value); })
        .catch(failure => { if (current() && originalReadEpoch === readEpoch.current) setError(errorText(failure, props.locale)); }).finally(() => { readActive = false; });
    }, 5_000) : undefined;
    return () => { controller.abort(); if (timer) clearInterval(timer); };
  }, [owner, props.visible, refresh]);
  const act = async (effect: (api: MobileCollaborationApi | undefined, signal: AbortSignal) => Promise<MobileCollaborationView | void>, close = false): Promise<boolean> => {
    const original = owner, signal = request.current?.signal;
    if (!original || !signal || signal.aborted || !props.visible || flight.current || props.disabled || loading) return false;
    const current = () => mounted.current && !signal.aborted && context.current.owner === original && context.current.props.visible;
    flight.current = true; readEpoch.current += 1; setBusy(true); setError(undefined); setConfirmation(undefined);
    try {
      const result = await effect(context.current.props.api, signal);
      if (!current()) return false;
      if (result) { setView(result); setShowForm(false); }
      if (close) context.current.props.onClose();
      return true;
    } catch (failure) {
      if (current()) { setError(errorText(failure, props.locale));
        // Partial enable can have a confirmed Goal even if creating its first worker failed.
        try { const fresh = await context.current.props.api?.load(signal); if (fresh && current()) { setView(fresh); if (fresh.role === "worker") setShowForm(false); } } catch { /* Keep the displayed form and error. */ }
      }
      return false;
    } finally { if (current()) { flight.current = false; setBusy(false); } }
  };
  const targets = execution?.targets ?? props.api?.targets ?? props.configure?.targets ?? [];
  const selected = targets.find(target => target.id === draft?.targetId);
  const form = draft?.followDefault && selected
    ? { ...draft, permissionMode: mobileWorkerPermissionMode(selected, view?.settings) } : draft;
  const groupTransport = props.visible && form && !form.placement ? targets.find(target => target.id === form.targetId)?.modelGroups : undefined;
  const [catalog, setCatalog] = useState<{ key: string; value?: MobileTaskModelGroupCatalog }>();
  const groupKey = groupTransport?.ownerKey;
  const modelGroups = catalog && catalog.key === groupKey ? catalog.value : undefined;
  useEffect(() => {
    setCatalog(undefined);
    if (!groupTransport) return;
    const request = new AbortController();
    void groupTransport.list(request.signal).then(value => {
      if (!request.signal.aborted) setCatalog({ key: groupTransport.ownerKey, value });
    }).catch(() => { if (!request.signal.aborted) setCatalog(undefined); });
    return () => request.abort();
  }, [groupKey]);
  // Only the route, model and permissions belong to the incoming selection.
  const replaceTarget = (selection: MobileWorkerForm) => setForm(draft => draft
    ? { ...selection, role: draft.role, initialTask: draft.initialTask } : selection);
  const startSelection = (signal: AbortSignal, pendingId?: string) => {
    const token = ++routing.current;
    setPendingTargetId(pendingId); setError(undefined); setConfirmation(undefined);
    return () => token === routing.current && mounted.current && context.current.owner === owner
      && context.current.props.visible && !signal.aborted;
  };
  const onDevice = async (id: string): Promise<void> => {
    const api = props.api, configure = props.configure, signal = request.current?.signal;
    const projectsFor = configure?.execution?.projects ?? (view && api?.projects ? (device: ReturnType<typeof placementRoute>, active: AbortSignal) => api.projects!(view, device, active) : undefined);
    if (!projectsFor || !signal || props.disabled || busy || signal.aborted) return;
    if (!id) {
      if (!execution) return;
      startSelection(signal);
      setExecution(undefined);
      if (execution.leadForm) replaceTarget(execution.leadForm);
      else {
        const local = api ?? configure!;
        const target = local.targets.find(item => item.id === local.initialTargetId) ?? local.targets[0];
        if (target) replaceTarget(defaultForm(target, view?.settings));
      }
      return;
    }
    const device = devices.find(item => item.route?.targetDeviceId === id);
    if (!device?.route) return;
    const leadForm = execution ? execution.leadForm : form;
    const current = startSelection(signal);
    setExecution({ device: id, targets: [], leadForm });
    try { const projects = await projectsFor(device.route, signal);
      if (current()) {
        setExecution({ device: id, targets: projects, leadForm });
        if (projects[0]) replaceTarget(defaultForm(projects[0], view?.settings));
      }
    } catch (failure) { if (current()) setError(errorText(failure, props.locale)); }
  };
  const fullAccess = form?.permissionMode === PermissionMode.BYPASS_PERMISSIONS && selected?.permissionModes.includes(form.permissionMode);
  useEffect(() => {
    if (confirmation === "fullAccess" && !fullAccess) setConfirmation(undefined);
  }, [confirmation, fullAccess]);
  const submit = (): void => {
    if (pendingTargetId || !mobileWorkerFormValid(form, targets, modelGroups) || props.disabled || busy || loading) return;
    if (confirmation === "fullAccess" && !fullAccess) return;
    if (fullAccess && confirmation !== "fullAccess") { setConfirmation("fullAccess"); return; }
    const exact = normalizeMobileWorkerForm(form!);
    void act(async (api, signal) => {
      if (props.configure) {
        if (exact.placement) {
          if (!props.configure.execution) throw new Error(copy.unavailable);
          assertExecutionSelection(exact, await props.configure.execution.projects(placementRoute(exact.placement), signal));
        } else await props.storage?.remember(props.configure.profileId, targets.find(value => value.id === exact.targetId)!, exact);
        signal.throwIfAborted(); await props.configure.submit(exact); return; }
      if (!api || !view) throw new Error(copy.error);
      return view.role === "lead" ? api.create(view, exact, signal) : api.enable(exact, signal);
    }, props.configure !== undefined);
  };
  const archive = (worker: CollaborationWorker): void => {
    if (!view || props.disabled || busy || loading) return;
    const shown = view;
    setConfirmation({ title: copy.archive, body: copy.archiveBody.replace("{name}", () => worker.label), confirm: () => void act(async (api, signal) => {
      if (!api) throw new Error(copy.error); const result = await api.archive(shown, worker, signal);
      if (result.role === "worker") await api.openLead(result, signal); return result;
    }, shown.role === "worker") });
  };
  const onTarget = (id: string): void => {
    const target = targets.find(value => value.id === id);
    const signal = request.current?.signal;
    if (!target || !form || props.disabled || busy || !signal || signal.aborted) return;
    const profileId = props.api?.profileId ?? props.configure?.profileId;
    if (!profileId || !props.storage || target.placement) {
      startSelection(signal); replaceTarget(defaultForm(target, view?.settings)); return;
    }
    // Keep the last complete route until this project's saved choices are ready.
    const current = startSelection(signal, id);
    void props.storage.defaults(profileId, [target], id, view?.settings).then(value => {
      if (current()) replaceTarget(value ?? defaultForm(target, view?.settings));
    }).catch(failure => { if (current()) setError(errorText(failure, props.locale)); })
      .finally(() => { if (current()) setPendingTargetId(undefined); });
  };
  const content: MobileCollaborationViewProps = { colors: props.colors, locale: props.locale, view, targets, form,
    modelGroups, pendingTargetId,
    devices, selectedDevice: execution?.device, onDevice: id => { void onDevice(id); },
    onPaired: props.api?.controlPaired && (async (worker, action) => {
      if (!view || props.disabled || busy) return false;
      const execute = () => act((api, signal) => api!.controlPaired!(view, worker, action, signal));
      if (action.kind === "archive" || action.kind === "release") {
        setConfirmation({ title: action.kind === "archive" ? copy.archive : copy.releaseWorker,
          body: (action.kind === "archive" ? copy.archiveBody : copy.releaseBody).replace("{name}", () => worker.label), confirm: () => { void execute(); } });
        return false;
      }
      return execute();
    }),
    showForm, configure: !!props.configure, loading, busy, disabled: props.disabled || props.api?.writable === false || error !== undefined && view === undefined && !props.configure,
    error, confirmation: confirmation === "fullAccess" ? { title: copy.full, body: copy.fullBody, confirm: submit } : confirmation,
    onForm: setForm, onTarget, onSubmit: submit, onCreate: () => setShowForm(true), onArchive: archive,
    onOpen: worker => { if (view) void act((api, signal) => api!.openWorker(view, worker, signal), true); },
    ...(props.api?.setWorkerRuntime ? { onWorkerRuntime: (worker, selection) => { if (view && !props.disabled && !busy) void act((api, signal) => api!.setWorkerRuntime!(view, worker, selection, signal)); } } : {}),
    onLead: () => { if (view) void act((api, signal) => api!.openLead(view, signal), true); },
    onEnd: () => { if (view && !props.disabled && !busy) setConfirmation({ title: copy.end, body: copy.endBody, confirm: () => void act((api, signal) => api!.end(view, signal)) }); },
    onCancel: () => { if (!busy) { setConfirmation(undefined); if (!confirmation) setShowForm(false); } },
    onRefresh: () => { if (!busy && !flight.current) void props.onCheck?.().then(() => setRefresh(value => value + 1)).catch(failure => setError(errorText(failure, props.locale)));
      if (!props.onCheck && !busy) setRefresh(value => value + 1); } };
  const close = () => { if (!busy) props.onClose(); };
  if (Platform.OS === "ios") return <MobileCollaborationNativeSheet key={`${owner}-${props.visible}-${loading}`} {...content} visible={props.visible} dark={props.dark} onClose={close} />;
  return <Modal visible={props.visible} transparent animationType="slide" onRequestClose={close}><MobileKeyboardAvoidingView style={styles.root} keyboard={keyboard}>
    <Pressable accessibilityRole="button" accessibilityLabel={copy.close} disabled={busy} onPress={close} style={styles.backdrop} />
    <SafeAreaView accessibilityViewIsModal edges={["bottom", "left", "right"]} style={[styles.sheet, { backgroundColor: props.colors.surface, borderColor: props.colors.border }]}>
      <View style={styles.header}><Text accessibilityRole="header" style={[styles.title, { color: props.colors.ink }]}>{copy.title}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={copy.close} disabled={busy} onPress={close} style={styles.close}><Text style={{ color: props.colors.ink }}>×</Text></Pressable></View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}><MobileCollaborationViewContent {...content} /></ScrollView>
    </SafeAreaView></MobileKeyboardAvoidingView></Modal>;
}
function defaultForm(target: MobileWorkerTarget, settings?: MobileCollaborationView["settings"]): MobileWorkerForm {
  const permissionMode = mobileWorkerPermissionMode(target, settings);
  if (target.placement) {
    const model = target.models[0]!;
    return { placement: target.placement, role: "developer", targetId: target.id, permissionMode, followDefault: true, initialTask: "",
      model: { providerId: model.providerId, modelId: model.modelId, fastMode: false } };
  }
  return { role: "developer", targetId: target.id, initialTask: "", permissionMode, followDefault: true,
    ...(target.defaultModel ? { model: target.defaultModel } : {}) };
}
function errorText(value: unknown, locale: MobileSupportedLocale): string { return value instanceof Error ? value.message : mobileCollaborationCopy(locale).error; }
const styles = StyleSheet.create({ root: { flex: 1, justifyContent: "flex-end" }, backdrop: { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, backgroundColor: "rgba(0,0,0,0.3)" },
  sheet: { maxHeight: "92%", borderTopWidth: 1, borderTopLeftRadius: mobileRadius.sheet, borderTopRightRadius: mobileRadius.sheet }, header: { flexDirection: "row", alignItems: "center", paddingLeft: 18 },
  title: { fontSize: 20, fontWeight: "600", flex: 1 }, close: { minHeight: 52, minWidth: 52, alignItems: "center", justifyContent: "center" }, content: { padding: 18 } });
