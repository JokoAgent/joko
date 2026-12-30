import { randomUuid } from "../web-crypto.js";
import { advertisedPermissionModes } from "./backend-control-capabilities.js";
import { Code, ConnectError } from "@connectrpc/connect";
import { ErrorInfoSchema, isPluginAcpBackend, PAIRED_WORKER_SELECTION_CHANGED_CODE } from "@joko/contracts";
import {
  Archive,
  Bot,
  ChevronRight,
  CircleStop,
  GitMerge,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Save,
  Send,
  Target,
  Trash2,
  X
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type JSX } from "react";

import type { AppController } from "../controller.js";
import type {
  BackendView,
  CollaborationGoalTreeView,
  CollaborationGoalView,
  CollaborationPartnerView,
  CollaborationQueueEntryView,
  CollaborationWorkerDraftView,
  CollaborationWorkerView,
  Locale,
  ModelView,
  PairedWorkerActionView,
  PermissionMode,
  SessionView,
  TargetView,
  TimelineItemView
} from "../model.js";
import { isRoutableConversationModel } from "../model-capabilities.js";
import { isModelVisible, modelPreferenceOwnerId, useModelPickerOwnerPreferences } from "../model-picker-preferences.js";
import { readWorkerCreationPrefs, saveWorkerCreationPrefs } from "../worker-creation-prefs.js";
import { Button, CheckboxControl, IconButton, Modal, Pill, Spinner, StatusDot, cx } from "./ui.js";
import { CollaborationExecutionTargets, pairedWorkerPermission, PairedWorkerRow, type WorkerDestination } from "./CollaborationExecutionTargets.js";
import { usePartnerPermissionConfirmation } from "./use-partner-permission-confirmation.js";
import type { Translator } from "./types.js";
import { ModelSpeedControl } from "./ModelSpeedControl.js";
import { SavedModelGroupField, SavedModelGroupSelect, useSavedModelGroups } from "./SavedModelGroupSelect.js";
import { TaskTeamRecovery } from "./TaskTeamRecovery.js";
import { PartnerAvatarProvider } from "./PartnerAvatar.js";
import { WorkerIdentityPicker } from "./WorkerIdentityPicker.js";
import "./collaboration-goal-panel.css";

const POLL_INTERVAL_MS = 2_500;

interface GoalDraft {
  readonly partner?: CollaborationPartnerView;
  readonly title: string;
  readonly objective: string;
  readonly maximumWorkers: string;
}
const EMPTY_GOAL_DRAFT: GoalDraft = { title: "", objective: "", maximumWorkers: "" };

interface WorkerDraft {
  readonly partner?: CollaborationPartnerView;
  readonly label: string;
  readonly role: string;
  readonly assignment: string;
  readonly parentWorkerId: string;
  readonly targetId: string;
  readonly modelKey: string;
  readonly taskModelGroupId?: string;
  readonly effort: string;
  readonly fastMode: boolean | "ultrafast";
  readonly workingDirectory: string;
  readonly createWorktree: boolean;
  readonly sourceRef: string;
  readonly permissionMode?: PermissionMode;
  readonly planMode: boolean;
}

interface WorkerEditDraft {
  readonly workerId: string;
  readonly label: string;
  readonly role: string;
  readonly assignment: string;
}

export function CollaborationGoalPanel({
  controller,
  session,
  timeline,
  models,
  locale,
  ownerKey,
  open,
  readOnly,
  onClose,
  t
}: {
  readonly controller: AppController;
  readonly session: SessionView;
  readonly timeline?: readonly TimelineItemView[];
  readonly models: readonly ModelView[];
  readonly locale: Locale;
  readonly ownerKey: string;
  readonly open: boolean;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly t: Translator;
}): JSX.Element | null {
  const latestControllerRef = useRef(controller);
  latestControllerRef.current = controller;
  const panelRef = useRef<HTMLElement | null>(null);
  const ownerRef = useRef(ownerKey);
  ownerRef.current = ownerKey;
  const selectedGoalIdRef = useRef<string | undefined>(undefined);
  const loadRevisionRef = useRef(0);
  const loadAbortRef = useRef<AbortController | undefined>(undefined);
  const loadInFlightRef = useRef(false);
  const goalSelectionAbortRef = useRef<AbortController | undefined>(undefined);
  const actionAbortRef = useRef<AbortController | undefined>(undefined);
  const [goals, setGoals] = useState<readonly CollaborationGoalView[]>([]);
  const [tree, setTree] = useState<CollaborationGoalTreeView>();
  const [selectedGoalId, setSelectedGoalIdState] = useState<string>();
  const [selectedWorkerId, setSelectedWorkerId] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [pendingAction, setPendingAction] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [actionNotice, setActionNotice] = useState<string>();
  const [goalDraft, setGoalDraft] = useState<GoalDraft>(EMPTY_GOAL_DRAFT);
  const sshLead = session.remoteWorkspace?.kind === "ssh"
    || controller.state.snapshot.targets.find(target => target.id === session.targetId)?.remoteWorkspace?.kind === "ssh";
  const targets = controller.state.snapshot.targets.filter(candidate => candidate.trusted && !candidate.archived
    && (!(sshLead || candidate.remoteWorkspace?.kind === "ssh") || !isPluginAcpBackend(candidate.backendId)));
  const picker = useModelPickerOwnerPreferences(modelPreferenceOwnerId(controller.state.activeProfile?.serverId));
  const workerModels = useMemo(() => models.filter(isRoutableConversationModel), [models]);
  const visibleModel = (model: ModelView) => isModelVisible(picker, model.backendId, model.providerId, model.modelId, model.defaultVisible);
  const recentRolesListId = useId();
  const [recentRoles, setRecentRoles] = useState<readonly string[]>(() => readWorkerCreationPrefs(ownerKey)?.recentRoles ?? []);
  const [workerDraft, setWorkerDraft] = useState<WorkerDraft>(() => initialWorkerDraft(
    session,
    targets,
    controller.state.snapshot.backends,
    workerModels,
    visibleModel,
    ownerKey
  ));
  const [destination, setDestination] = useState<{ scope: string; selected: WorkerDestination | null }>();
  const pairedOperations = useRef(new Map<string, { id: string; goal: CollaborationGoalView; original: PairedWorkerActionView }>());
  const [workerEdit, setWorkerEdit] = useState<WorkerEditDraft>();
  const [workerRuntimeEdit, setWorkerRuntimeEdit] = useState<{
    readonly scope: string; readonly backendId: string; readonly modelKey: string; readonly effort: string; readonly fastMode: boolean | "ultrafast";
    readonly groupId?: string; readonly groupRevision?: bigint;
  }>();
  const [message, setMessage] = useState("");
  const [dispatchEdit, setDispatchEdit] = useState<{ dispatchId: string; message: string }>();
  const [selectedDispatchIds, setSelectedDispatchIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stopConfirmation, setStopConfirmation] = useState<CollaborationGoalView>();

  useEffect(() => {
    pairedOperations.current.clear();
    setGoalDraft(EMPTY_GOAL_DRAFT);
    setMessage("");
    setDestination(undefined);
  }, [ownerKey]);

  selectedGoalIdRef.current = selectedGoalId;

  const adoptTree = (next: CollaborationGoalTreeView): void => {
    setTree(next);
    setGoals((current) => upsertGoal(current, next.goal));
    setSelectedGoalIdState(next.goal.id);
    setSelectedWorkerId((current) => current !== undefined && next.workers.some((worker) => worker.id === current)
      ? current
      : next.workers.find((worker) => worker.sessionId === session.id)?.id
        ?? next.focusedWorkerId ?? next.workers.find((worker) => worker.status !== "archived")?.id);
    setSelectedDispatchIds((current) => new Set([...current].filter((id) => next.queue.some((entry) => entry.dispatch.id === id))));
  };

  const load = async (signal: AbortSignal, foreground: boolean): Promise<void> => {
    const revision = ++loadRevisionRef.current;
    const expectedOwner = ownerRef.current;
    if (foreground) {
      setLoading(true);
      setLoadError(undefined);
    }
    try {
      const nextGoals = await latestControllerRef.current.listCollaborationGoals(session.id, true, signal);
      if (signal.aborted || revision !== loadRevisionRef.current || expectedOwner !== ownerRef.current) return;
      setGoals(nextGoals);
      const preferred = nextGoals.find((goal) => goal.id === selectedGoalIdRef.current)
        ?? nextGoals.find((goal) => goal.status === "active")
        ?? [...nextGoals].sort((left, right) => right.updatedAt - left.updatedAt)[0];
      if (preferred === undefined) {
        setTree(undefined);
        setSelectedGoalIdState(undefined);
        setSelectedWorkerId(undefined);
        return;
      }
      const nextTree = await latestControllerRef.current.getCollaborationGoal(preferred.id, session.id, signal);
      if (signal.aborted || revision !== loadRevisionRef.current || expectedOwner !== ownerRef.current) return;
      adoptTree(nextTree);
    } catch (error) {
      if (!signal.aborted && revision === loadRevisionRef.current && expectedOwner === ownerRef.current) {
        setLoadError(errorMessage(error, t("collaboration.loadFailed")));
      }
    } finally {
      if (revision === loadRevisionRef.current && expectedOwner === ownerRef.current) setLoading(false);
    }
  };

  const triggerLoad = (foreground: boolean): void => {
    const abort = loadAbortRef.current;
    if (abort === undefined || abort.signal.aborted || loadInFlightRef.current
      || actionAbortRef.current !== undefined) return;
    loadInFlightRef.current = true;
    void load(abort.signal, foreground).finally(() => {
      if (loadAbortRef.current === abort) loadInFlightRef.current = false;
    });
  };

  useEffect(() => {
    const retireAction = (): void => {
      const current = actionAbortRef.current;
      actionAbortRef.current = undefined;
      current?.abort();
    };
    loadRevisionRef.current += 1;
    loadAbortRef.current?.abort();
    loadAbortRef.current = undefined;
    loadInFlightRef.current = false;
    goalSelectionAbortRef.current?.abort();
    goalSelectionAbortRef.current = undefined;
    retireAction();
    setGoals([]);
    setTree(undefined);
    setSelectedGoalIdState(undefined);
    setSelectedWorkerId(undefined);
    setSelectedDispatchIds(new Set());
    setLoadError(undefined);
    setActionError(undefined);
    setActionNotice(undefined);
    setPendingAction(undefined);
    setWorkerEdit(undefined);
    setWorkerRuntimeEdit(undefined);
    setDispatchEdit(undefined);
    setStopConfirmation(undefined);
    setRecentRoles(readWorkerCreationPrefs(ownerKey)?.recentRoles ?? []);
    setWorkerDraft(initialWorkerDraft(
      session,
      targets,
      controller.state.snapshot.backends,
      workerModels,
      visibleModel,
      ownerKey
    ));
    if (!open) return;
    const abort = new AbortController();
    loadAbortRef.current = abort;
    const ownerDocument = panelRef.current?.ownerDocument ?? document;
    const ownerWindow = ownerDocument.defaultView ?? window;
    panelRef.current?.focus({ preventScroll: true });
    triggerLoad(true);
    const timer = ownerWindow.setInterval(() => {
      if (ownerDocument.visibilityState === "visible") triggerLoad(false);
    }, POLL_INTERVAL_MS);
    return () => {
      loadRevisionRef.current += 1;
      ownerWindow.clearInterval(timer);
      abort.abort();
      if (loadAbortRef.current === abort) {
        loadAbortRef.current = undefined;
        loadInFlightRef.current = false;
      }
      goalSelectionAbortRef.current?.abort();
      goalSelectionAbortRef.current = undefined;
      retireAction();
    };
  }, [open, ownerKey]);

  const workerViewer = tree !== undefined && tree.goal.leadSessionId !== session.id;
  const collaborationReadOnly = readOnly || workerViewer;
  const [roster, setRoster] = useState<{ owner: string; partners: readonly CollaborationPartnerView[] }>();
  useEffect(() => {
    const load = latestControllerRef.current.listCollaborationPartners;
    if (!load || !open || collaborationReadOnly || session.remoteWorkspace) return;
    const abort = new AbortController();
    void load(session.id, session.generation, abort.signal).then(partners => {
      if (!abort.signal.aborted) setRoster({ owner: ownerKey, partners });
    }).catch(error => {
      if (!abort.signal.aborted) {
        setRoster(undefined);
        if (ConnectError.from(error).code !== Code.Unimplemented) setActionError(errorMessage(error, t("collaboration.loadFailed")));
      }
    });
    return () => abort.abort();
  }, [open, collaborationReadOnly, ownerKey, session.id, session.generation, session.remoteWorkspace]);

  const runMutation = async (key: string, action: (signal: AbortSignal) => Promise<CollaborationGoalTreeView>): Promise<boolean> => {
    if (actionAbortRef.current !== undefined || collaborationReadOnly) return false;
    const expectedOwner = ownerRef.current;
    const expectedGoalId = selectedGoalIdRef.current;
    const abort = new AbortController();
    actionAbortRef.current = abort;
    loadRevisionRef.current += 1;
    setPendingAction(key);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const next = await action(abort.signal);
      if (abort.signal.aborted || expectedOwner !== ownerRef.current
        || expectedGoalId !== selectedGoalIdRef.current) return false;
      adoptTree(next);
      return true;
    } catch (error) {
      if (!abort.signal.aborted && expectedOwner === ownerRef.current) {
        setActionError(errorMessage(error, t("collaboration.actionFailed")));
      }
      return false;
    } finally {
      if (actionAbortRef.current === abort) {
        actionAbortRef.current = undefined;
        if (expectedOwner === ownerRef.current) setPendingAction(undefined);
      }
    }
  };

  const preferred = controller.state.snapshot.settings.collaboration.defaultWorkerPermissionMode;
  const goalActive = tree?.goal.status === "active";
  const executionScope = JSON.stringify([ownerKey, tree?.goal.id, tree?.goal.sessionGeneration.toString()]);
  const remote = destination?.scope === executionScope ? destination.selected : undefined;
  const draftTarget = targets.find((candidate) => candidate.id === workerDraft.targetId);
  const localProject = !sshLead && draftTarget !== undefined && draftTarget.remoteWorkspace === undefined && session.remoteWorkspace === undefined;
  const canSelectGroup = localProject && draftTarget.trusted && controller.state.snapshot.settings?.workerModelGroupsAvailable === true
    && !!controller.providerGroups?.taskModels;
  const groups = useSavedModelGroups(controller, open && goalActive && !collaborationReadOnly && remote === undefined && canSelectGroup);
  const missingGroup = !!workerDraft.taskModelGroupId && !groups?.groups.some(group => group.groupId === workerDraft.taskModelGroupId);
  const approval = usePartnerPermissionConfirmation(JSON.stringify([ownerKey, session.id, session.generation, tree?.goal.id,
    tree?.goal.revision, workerDraft, destination, preferred, groups?.revision], (_key, value) => typeof value === "bigint" ? String(value) : value),
    open && tree?.goal.status === "active" && !collaborationReadOnly && pendingAction === undefined, t);
  if (!open) return null;
  const selectedWorker = tree?.workers.find((worker) => worker.id === selectedWorkerId);
  const orderedWorkers = tree === undefined ? [] : orderWorkers(tree.workers);
  const pairedWorkers = tree?.pairedWorkers ?? [];
  // A refused opening leaves a receipt, but never created a Worker. In-flight
  // releases still occupy capacity on the original execution computer.
  const workerCount = (tree?.workers.length ?? 0) + pairedWorkers.filter(worker => !worker.openingRejected).length;
  const activePaired = pairedWorkers.filter(worker => worker.state !== "released" && worker.state !== "archived").length;
  const selectedQueue = selectedWorker === undefined || tree === undefined ? [] : tree.queue
    .filter((entry) => entry.dispatch.workerId === selectedWorker.id && pendingQueueEntry(entry))
    .sort(compareQueueEntries);
  const mergeable = selectedQueue.filter(canMutateQueueEntry);
  const selectedMergeEntries = mergeable.filter((entry) => selectedDispatchIds.has(entry.dispatch.id));
  const canMerge = tree?.goal.status === "active" && contiguousSelection(mergeable, selectedDispatchIds);
  const goalCanComplete = tree !== undefined && tree.workers.every(workerTerminal)
    && activePaired === 0
    && !tree.queue.some(pendingQueueEntry);
  const runtimeScope = goalActive && !collaborationReadOnly && tree.goal.sessionGeneration === session.generation
    && tree.goal.revision && selectedWorker?.sessionId && selectedWorker.goalId === tree.goal.id
    && selectedWorker.revision && selectedWorker.sessionGeneration && !selectedWorker.runtimeReleased
    && !["archived", "stopping", "stopped", "provisioning", "dispatch_unknown"].includes(selectedWorker.status)
    ? JSON.stringify([executionScope, tree.goal.revision.toString(), selectedWorker.id, selectedWorker.revision.toString(),
      selectedWorker.sessionId, selectedWorker.sessionGeneration.toString(), selectedWorker.route]) : undefined;
  const runPaired = (action: PairedWorkerActionView) => {
    const manage = latestControllerRef.current.managePairedWorker;
    if (!tree || !manage) return Promise.resolve(false);
    const selection = action.kind === "open"
      ? [action.kind, action.device.targetDeviceId, action.device.relationId, action.serverId, action.project.backendId, action.project.targetId,
        action.providerId, action.modelId, action.effort, action.fastMode, action.permissionMode, action.partner?.id, action.partner?.profileVersion, action.label, action.role, action.initialTask]
      : [action.kind, action.worker.id, action.message];
    const fingerprint = JSON.stringify([executionScope, selection], (_key, value) => typeof value === "bigint" ? value.toString() : value);
    const saved = pairedOperations.current.get(fingerprint) ?? { id: randomUuid(), goal: tree.goal, original: action };
    pairedOperations.current.set(fingerprint, saved);
    let rejected = false;
    let notice: string | undefined;
    return runMutation("paired-worker", async signal => {
      try {
        const next = await manage(saved.goal, saved.id, saved.original, signal);
        rejected = action.kind === "open" && next.openingRejected === true;
        if (next.interruptOutcome) {
          notice = action.kind === "stop"
            ? t(`collaboration.stopOutcome.${next.interruptOutcome}`)
            : t(next.interruptOutcome === "notRunning" ? "collaboration.pairedInterruptIdle" : `collaboration.interruptOutcome.${next.interruptOutcome}`);
        }
        return next;
      } catch (error) {
        if (error instanceof ConnectError && error.findDetails(ErrorInfoSchema).some(detail => detail.code === PAIRED_WORKER_SELECTION_CHANGED_CODE)) {
          pairedOperations.current.delete(fingerprint);
        }
        throw error;
      }
    }).then(ok => {
      if (ok) pairedOperations.current.delete(fingerprint);
      if (ok && rejected) setActionError(t("collaboration.pairedOpenRejected"));
      if (ok && notice) setActionNotice(notice);
      return ok && !rejected;
    });
  };
  const hasActiveGoal = goals.some((goal) => goal.status === "active");
  const permissions = workerPermissions(controller.state.snapshot.backends.find(candidate => candidate.id === draftTarget?.backendId));
  const defaultPermission = preferred && permissions.includes(preferred) ? preferred : "ask";
  const localPermission = workerDraft.permissionMode ?? defaultPermission;
  const validPermission = permissions.includes(localPermission);
  const remotePermission = remote && (remote.permissionMode ?? pairedWorkerPermission(remote.project, preferred));
  const draftModels = workerModels.filter((candidate) => candidate.backendId === draftTarget?.backendId);
  const draftModel = modelForKey(draftModels, workerDraft.modelKey);
  const partners = roster?.owner === ownerKey && !collaborationReadOnly ? roster.partners : [];
  const partnerPicker = (label: string, value: CollaborationPartnerView | undefined, change: (partner?: CollaborationPartnerView) => void) =>
    (partners.length > 0 || value) && <label>{label}<select disabled={pendingAction !== undefined} value={value?.id ?? ""}
      onChange={event => change(partners.find(item => item.id === event.currentTarget.value))}>
      <option value="">{t("common.none")}</option>
      {value && !partners.some(item => item.id === value.id) && <option disabled value={value.id}>{value.displayName}</option>}
      {partners.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
    </select></label>;
  const leadPicker = partnerPicker(t("collaboration.leadPartner"), goalDraft.partner, partner => setGoalDraft(current => ({ ...current, partner })));
  const draftWorkspace = controller.state.snapshot.workspaces.find(workspace => workspace.id === draftTarget?.workspaceId);
  const inheritedDirectory = draftTarget?.id === session.targetId
    ? session.localWorkspace?.path ?? session.worktree?.workingPath ?? draftWorkspace?.serverPath
    : draftWorkspace?.serverPath;
  const speedSupported = workerDraft.fastMode === "ultrafast" ? draftModel?.supportsUltrafast === true
    : workerDraft.fastMode === false || draftModel?.supportsFast === true;

  const missingModel = workerDraft.modelKey !== "" && !draftModel;
  const needsSource = !draftModel && !workerDraft.taskModelGroupId && !workerDraft.partner
    && (!!draftTarget && isPluginAcpBackend(draftTarget.backendId)
      || models.some(candidate => candidate.backendId === draftTarget?.backendId) && !draftModels.some(visibleModel));
  const missingEffort = workerDraft.effort !== "" && !draftModel?.efforts.includes(workerDraft.effort);
  const validWorkerDraft = draftTarget !== undefined && validPermission && speedSupported
    && !missingModel && !needsSource && !missingEffort && !missingGroup
    && (!workerDraft.partner || localProject);

  const createGoal = (event: FormEvent): void => {
    event.preventDefault();
    const title = goalDraft.title.trim();
    const objective = goalDraft.objective.trim();
    const maximumWorkers = optionalPositiveInteger(goalDraft.maximumWorkers);
    if (title === "" || objective === "" || maximumWorkers === false) return;
    void runMutation("create-goal", (signal) => latestControllerRef.current.createCollaborationGoal(
      session.id,
      session.generation,
      title,
      objective,
      maximumWorkers,
      signal,
      ...(goalDraft.partner ? [goalDraft.partner] as const : [] as const)
    )).then((succeeded) => { if (succeeded) setGoalDraft(current => current === goalDraft ? EMPTY_GOAL_DRAFT : current); });
  };

  const createWorker = (): void => {
    if (tree === undefined || !goalActive || collaborationReadOnly || pendingAction !== undefined) return;
    const label = workerDraft.label.trim();
    const role = workerDraft.role.trim();
    const assignment = workerDraft.assignment.trim();
    if (label === "" || role === "") return;
    if (remote !== undefined) {
      if (remote && remotePermission) void runPaired({ kind: "open", ...remote, permissionMode: remotePermission, label, role, initialTask: assignment }).then(ok => {
        if (ok) {
          const saved = saveWorkerCreationPrefs(ownerKey, {
            role,
            permissionMode: remote.permissionMode ?? null
          });
          if (saved) setRecentRoles(saved.recentRoles);
          setWorkerDraft(current => current === workerDraft ? { ...current, label: "", role, assignment: "" } : current);
        }
      });
      return;
    }
    if (!validWorkerDraft) return;
    const draft: CollaborationWorkerDraftView = {
      ...(workerDraft.partner && { partner: workerDraft.partner }),
      ...(workerDraft.parentWorkerId === "" ? {} : { parentWorkerId: workerDraft.parentWorkerId }),
      label,
      role,
      assignment,
      targetId: draftTarget.id,
      ...(workerDraft.taskModelGroupId ? { taskModelGroupId: workerDraft.taskModelGroupId } : {}),
      ...(draftModel === undefined ? {} : { providerId: draftModel.providerId, modelId: draftModel.modelId }),
      ...(workerDraft.effort === "" ? {} : { effort: workerDraft.effort }),
      fastMode: workerDraft.fastMode,
      permissionMode: localPermission,
      planMode: workerDraft.planMode,
      ...(!localProject ? {} : { workspace: {
        ...(workerDraft.workingDirectory.trim() ? { workingDirectory: workerDraft.workingDirectory.trim() } : {}),
        createWorktree: workerDraft.createWorktree,
        ...(workerDraft.createWorktree && workerDraft.sourceRef.trim() ? { sourceRef: workerDraft.sourceRef.trim() } : {})
      } })
    };
    void runMutation("create-worker", (signal) => latestControllerRef.current.createCollaborationWorker(tree.goal, draft, signal))
      .then((succeeded) => {
        if (succeeded) {
          const saved = saveWorkerCreationPrefs(ownerKey, {
            role,
            ...(!workerDraft.partner ? {
              modelKey: workerDraft.modelKey,
              modelBackendId: draftTarget.backendId,
              taskModelGroupId: workerDraft.taskModelGroupId ?? null,
              effort: workerDraft.effort,
              fastMode: workerDraft.fastMode
            } : {}),
            permissionMode: workerDraft.permissionMode ?? null,
            planMode: workerDraft.planMode
          });
          if (saved) setRecentRoles(saved.recentRoles);
          setWorkerDraft(current => current === workerDraft
            ? { ...current, label: "", role, assignment: "", parentWorkerId: "" } : current);
        }
      });
  };

  return <section
    ref={element => { panelRef.current = element; approval.rootRef.current = element; }}
    className="collaboration-panel"
    aria-label={t("collaboration.title")}
    tabIndex={-1}
    onKeyDown={(event) => {
      if (!event.nativeEvent.isComposing && event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    }}
  >
    <header className="collaboration-panel__header">
      <div><strong>{t("collaboration.title")}</strong><span>{t("collaboration.subtitle")}</span></div>
      {tree !== undefined && <Pill tone={goalTone(tree.goal.status)}>{t(`collaboration.goalState.${tree.goal.status}`)}</Pill>}
      <IconButton label={t("common.close")} onClick={onClose}><X aria-hidden="true" /></IconButton>
    </header>

    {collaborationReadOnly && <p className="collaboration-panel__notice"><span>{t(workerViewer ? "collaboration.workerReadOnly" : "collaboration.readOnly")}</span></p>}
    {loadError !== undefined && <div className="collaboration-panel__notice is-error" role="alert"><span>{loadError}</span><Button onClick={() => {
      triggerLoad(true);
    }}>{t("common.retry")}</Button></div>}
    {actionError !== undefined && <div className="collaboration-panel__notice is-error" role="alert"><span>{actionError}</span><IconButton label={t("common.dismiss")} onClick={() => setActionError(undefined)}><X aria-hidden="true" /></IconButton></div>}
    {actionNotice !== undefined && <p className="collaboration-panel__notice" role="status">{actionNotice}</p>}
    {!collaborationReadOnly && controller.taskTeams && <TaskTeamRecovery controller={controller} session={session}
      timeline={timeline} t={t} refresh={() => triggerLoad(true)} />}
    {loading && tree === undefined && <div className="collaboration-panel__loading"><Spinner label={t("collaboration.loading")} />{t("collaboration.loading")}</div>}

    {!loading && tree === undefined && loadError === undefined && <form className="collaboration-panel__empty" onSubmit={createGoal}>
      <Bot aria-hidden="true" />
      {leadPicker}
      <div><strong>{t("collaboration.noGoal")}</strong><p>{t("collaboration.noGoalBody")}</p></div>
      <label>{t("collaboration.goalTitle")}<input required maxLength={256} value={goalDraft.title} onChange={(event) => { const value = event.currentTarget.value; setGoalDraft((current) => ({ ...current, title: value })); }} /></label>
      <label className="is-wide">{t("collaboration.goalObjective")}<textarea required maxLength={32_000} rows={3} value={goalDraft.objective} onChange={(event) => { const value = event.currentTarget.value; setGoalDraft((current) => ({ ...current, objective: value })); }} /></label>
      <label>{t("collaboration.maximumWorkers")}<input inputMode="numeric" min={1} max={128} type="number" value={goalDraft.maximumWorkers} onChange={(event) => { const value = event.currentTarget.value; setGoalDraft((current) => ({ ...current, maximumWorkers: value })); }} /><small>{t("collaboration.maximumWorkersHint")}</small></label>
      <Button tone="primary" type="submit" disabled={collaborationReadOnly || pendingAction !== undefined || goalDraft.title.trim() === "" || goalDraft.objective.trim() === ""}><Plus aria-hidden="true" />{t("collaboration.createGoal")}</Button>
    </form>}

    {tree !== undefined && <>
      <div className="collaboration-panel__goal">
        <label>{t("collaboration.goalHistory")}
          <select value={tree.goal.id} onChange={(event) => {
            const goalId = event.currentTarget.value;
            setSelectedGoalIdState(goalId);
            selectedGoalIdRef.current = goalId;
            const revision = ++loadRevisionRef.current;
            const expectedOwner = ownerRef.current;
            goalSelectionAbortRef.current?.abort();
            const abort = new AbortController();
            goalSelectionAbortRef.current = abort;
            setLoading(true);
            setLoadError(undefined);
            void latestControllerRef.current.getCollaborationGoal(goalId, session.id, abort.signal).then((next) => {
              if (!abort.signal.aborted && revision === loadRevisionRef.current && expectedOwner === ownerRef.current) {
                adoptTree(next);
              }
            }).catch((error: unknown) => {
              if (!abort.signal.aborted && revision === loadRevisionRef.current && expectedOwner === ownerRef.current) {
                setLoadError(errorMessage(error, t("collaboration.loadFailed")));
              }
            }).finally(() => {
              if (goalSelectionAbortRef.current === abort) goalSelectionAbortRef.current = undefined;
              if (revision === loadRevisionRef.current && expectedOwner === ownerRef.current) setLoading(false);
            });
          }}>{goals.map((goal) => <option key={goal.id} value={goal.id}>{goal.title} · {t(`collaboration.goalState.${goal.status}`)}</option>)}</select>
        </label>
        <div className="collaboration-panel__goal-copy"><strong>{tree.goal.title}</strong><p>{tree.goal.objective}</p>
          {tree.goal.leadPartner && <small>{t("collaboration.leadPartner")} · {tree.goal.leadPartner.displayName}</small>}
          <small>{t(workerCount === 1 ? "collaboration.goalSummarySingle" : "collaboration.goalSummary", {
            count: workerCount, active: tree.workers.filter(workerOccupiesRuntime).length + activePaired
          })} · {t("collaboration.updatedAt", { time: formatTime(tree.goal.updatedAt, locale) })}</small></div>
        <div className="collaboration-panel__goal-actions">
          {goalActive && <Button disabled={collaborationReadOnly || pendingAction !== undefined || !goalCanComplete} onClick={() => void runMutation("complete-goal", (signal) => latestControllerRef.current.setCollaborationGoalStatus(tree.goal, "completed", signal))}>{t("collaboration.endGoal")}</Button>}
          {goalActive && <Button tone="danger" disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => setStopConfirmation(tree.goal)}><CircleStop aria-hidden="true" />{t("collaboration.stopGoal")}</Button>}
          {!goalActive && tree.goal.status !== "archived" && <Button disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation("archive-goal", (signal) => latestControllerRef.current.setCollaborationGoalStatus(tree.goal, "archived", signal))}><Archive aria-hidden="true" />{t("collaboration.archiveGoal")}</Button>}
        </div>
      </div>

      <div className="collaboration-panel__body">
        <section className="collaboration-panel__workers" aria-label={t("collaboration.workers")}>
          <header><strong>{t("collaboration.workers")}</strong>{tree.focusedWorkerId !== undefined && <Button tone="ghost" disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation("clear-focus", (signal) => latestControllerRef.current.focusCollaborationWorker(tree.goal, undefined, signal))}>{t("collaboration.clearFocus")}</Button>}</header>
          {orderedWorkers.length === 0 && pairedWorkers.length === 0 && <div className="collaboration-panel__worker-empty"><Bot aria-hidden="true" /><strong>{t("collaboration.workerEmpty")}</strong><span>{t("collaboration.workerEmptyBody")}</span></div>}
          <div className="collaboration-panel__worker-list">
            {orderedWorkers.map(({ worker, depth }) => <button
              key={worker.id}
              type="button"
              className={cx("collaboration-worker", selectedWorker?.id === worker.id && "is-selected", worker.focused && "is-focused")}
              style={{ "--worker-depth": Math.min(depth, 4) } as React.CSSProperties}
              onClick={() => { setSelectedWorkerId(worker.id); setWorkerEdit(undefined); setWorkerRuntimeEdit(undefined); setDispatchEdit(undefined); setSelectedDispatchIds(new Set()); }}
            >
              {depth > 0 && <ChevronRight aria-hidden="true" />}
              <StatusDot state={worker.status === "dispatchUnknown" ? "waiting" : worker.status} label={t(`collaboration.workerState.${worker.status}`)} />
              <span><strong>{worker.label}</strong><small>{[worker.role, worker.partner?.displayName].filter(Boolean).join(" · ")}</small></span>
              {worker.focused && <Pill tone="accent">{t("collaboration.focused")}</Pill>}
              {worker.runtimeReleased && <Pill>{t("collaboration.runtimeReleased")}</Pill>}
            </button>)}
          </div>

          {pairedWorkers.map(worker => <PairedWorkerRow key={worker.id} worker={worker} run={runPaired}
            disabled={!goalActive || collaborationReadOnly || pendingAction !== undefined} t={t} />)}
          {goalActive && <details className="collaboration-panel__create-worker">
            <summary><Plus aria-hidden="true" />{t("collaboration.addWorker")}</summary>
            {!collaborationReadOnly && controller.listCollaborationExecutionTargets && <CollaborationExecutionTargets
              key={JSON.stringify([ownerKey, tree.goal.id, tree.goal.sessionGeneration.toString()])}
              goal={tree.goal} load={controller.listCollaborationExecutionTargets} t={t} controller={controller}
              defaultPermissionMode={preferred} savedPermissionMode={readWorkerCreationPrefs(ownerKey)?.permissionMode}
              choose={selected => setDestination(selected === undefined ? undefined : { scope: executionScope, selected })} />}
            <form onSubmit={event => {
              event.preventDefault();
              if (remote === undefined && !validWorkerDraft) return;
              if ((remote === undefined ? localPermission : remotePermission) === "bypassPermissions") approval.request(createWorker);
              else createWorker();
            }}>
              <label>{t("collaboration.workerLabel")}<input required maxLength={64} value={workerDraft.label} onChange={(event) => { const value = event.currentTarget.value; setWorkerDraft((current) => ({ ...current, label: value })); }} /></label>
              <label>{t("collaboration.workerRole")}<input required maxLength={128} list={recentRoles.length > 0 ? recentRolesListId : undefined} value={workerDraft.role} onChange={(event) => { const value = event.currentTarget.value; setWorkerDraft((current) => ({ ...current, role: value })); }} />
                {recentRoles.length > 0 && <datalist id={recentRolesListId}>{recentRoles.map((candidate) => <option key={candidate} value={candidate} />)}</datalist>}
              </label>
              <label className="is-wide">{t("collaboration.workerInitialAssignment")}<textarea maxLength={32_000} rows={3} value={workerDraft.assignment} onChange={(event) => { const value = event.currentTarget.value; setWorkerDraft((current) => ({ ...current, assignment: value })); }} /></label>
              {remote === undefined && <>
              <label>{t("collaboration.workerParent")}<select value={workerDraft.parentWorkerId} onChange={(event) => { const value = event.currentTarget.value; setWorkerDraft((current) => ({ ...current, parentWorkerId: value })); }}><option value="">{t("collaboration.workerParentLead")}</option>{tree.workers.filter((worker) => worker.status !== "archived").map((worker) => <option key={worker.id} value={worker.id}>{worker.label}</option>)}</select></label>
              <label>{t("subagents.target")}<select value={workerDraft.targetId} onChange={(event) => {
                const targetId = event.currentTarget.value;
                const nextTarget = targets.find((candidate) => candidate.id === targetId);
                const nextModel = workerModels.find(candidate => candidate.backendId === nextTarget?.backendId && visibleModel(candidate));
                const modes = workerPermissions(controller.state.snapshot.backends.find(candidate => candidate.id === nextTarget?.backendId));
                setWorkerDraft((current) => ({ ...current, targetId, partner: undefined, taskModelGroupId: undefined, modelKey: nextModel === undefined ? "" : modelKey(nextModel), effort: "", fastMode: false, workingDirectory: "", createWorktree: false, sourceRef: "",
                  permissionMode: current.permissionMode && !modes.includes(current.permissionMode) ? "ask" : current.permissionMode }));
              }}>{!draftTarget && <option value={workerDraft.targetId} disabled>{t("newTask.unavailable")}</option>}{targets.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}</select></label>
              {localProject && <>
                <label className="is-wide">{t("collaboration.workerDirectory")}<input value={workerDraft.workingDirectory} maxLength={32768} placeholder={inheritedDirectory ?? t("collaboration.workerInheritDirectory")} onChange={event => { const value = event.currentTarget.value; setWorkerDraft(current => ({ ...current, workingDirectory: value })); }} /></label>
                <p className="is-wide">{t("collaboration.workerDirectoryRule")}</p>
                <label className="collaboration-panel__choice"><CheckboxControl checked={workerDraft.createWorktree} onChange={event => { const checked = event.currentTarget.checked; setWorkerDraft(current => ({ ...current, createWorktree: checked })); }} />{t("collaboration.workerWorktree")}</label>
                {workerDraft.createWorktree && <label>{t("collaboration.workerSourceRef")}<input value={workerDraft.sourceRef} maxLength={1024} placeholder={t("collaboration.sourceDefault")} onChange={event => { const value = event.currentTarget.value; setWorkerDraft(current => ({ ...current, sourceRef: value })); }} /></label>}
                {workerDraft.createWorktree && draftWorkspace?.dirty && <p className="is-wide" role="status">{t("collaboration.workerDirtySource")}</p>}
              </>}
              {localProject && draftTarget.trusted && <PartnerAvatarProvider controller={controller} ownerKey={ownerKey}>
                <WorkerIdentityPicker partners={partners} selected={workerDraft.partner} disabled={pendingAction !== undefined} t={t}
                  onChange={partner => setWorkerDraft(current => ({ ...current, partner, modelKey: "", taskModelGroupId: undefined, effort: "", fastMode: false }))} />
              </PartnerAvatarProvider>}
              {canSelectGroup && <SavedModelGroupField config={groups} t={t} value={workerDraft.taskModelGroupId} disabled={pendingAction !== undefined}
                onChange={taskModelGroupId => setWorkerDraft(current => ({ ...current, taskModelGroupId, modelKey: "", effort: "", fastMode: false }))} />}
              {!canSelectGroup && workerDraft.taskModelGroupId && <Button disabled={pendingAction !== undefined}
                onClick={() => setWorkerDraft(current => ({ ...current, taskModelGroupId: undefined }))}>{t("modelGroups.exact")}</Button>}
              <label>{t("controls.model")}<select disabled={!!workerDraft.taskModelGroupId} value={workerDraft.modelKey} onChange={(event) => { const value = event.currentTarget.value; setWorkerDraft((current) => ({ ...current, modelKey: value, effort: "", fastMode: false })); }}><option value="">{t("common.none")}</option>
                {missingModel && <option value={workerDraft.modelKey} disabled>{t("modelPicker.modelMissing")}</option>}
                {draftModels.map((candidate) => <option key={modelKey(candidate)} value={modelKey(candidate)}>{candidate.providerName} · {candidate.name}</option>)}</select></label>
              {(missingModel || missingGroup || needsSource) && <p className="is-wide" role="status">{t(missingModel || missingGroup ? "modelPicker.sourceRecoveryDraft"
                : draftModels.length ? "collaboration.chooseWorkerModel" : "modelPicker.noSourcesBody")}</p>}
              <label>{t("controls.effort")}<select value={workerDraft.effort} onChange={(event) => { const value = event.currentTarget.value; setWorkerDraft((current) => ({ ...current, effort: value })); }}><option value="">{t("common.none")}</option>{missingEffort && <option value={workerDraft.effort} disabled>{workerDraft.effort} · {t("newTask.unavailable")}</option>}{draftModel?.efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</select></label>
              <label>{t("controls.permission")}<select value={workerDraft.permissionMode ?? "default"} onChange={(event) => {
                const value = event.currentTarget.value;
                const permissionMode = permissions.find(mode => mode === value);
                if (value === "default" || permissionMode) setWorkerDraft(current => ({ ...current, permissionMode }));
              }}>
                <option value="default">{t("extensions.tasks.followDefault")} · {permissionLabel(defaultPermission, t)}</option>
                {!validPermission && <option disabled value={localPermission}>{permissionLabel(localPermission, t)}</option>}
                {permissions.map(mode => <option key={mode} value={mode}>{permissionLabel(mode, t)}</option>)}
              </select></label>
              <ModelSpeedControl value={workerDraft.fastMode} supportsFast={draftModel?.supportsFast === true} supportsUltrafast={draftModel?.supportsUltrafast === true} disabled={pendingAction !== undefined} className="collaboration-panel__choice" t={t} onChange={fastMode => setWorkerDraft(current => ({ ...current, fastMode }))} />
              <label className="collaboration-panel__choice"><CheckboxControl checked={workerDraft.planMode} onChange={(event) => { const checked = event.currentTarget.checked; setWorkerDraft((current) => ({ ...current, planMode: checked })); }} />{t("controls.plan")}</label>
              </>}
              <Button tone="primary" type="submit" disabled={collaborationReadOnly || pendingAction !== undefined
                || (remote === undefined ? !validWorkerDraft : !remote)}>
                <Plus aria-hidden="true" />{t(remote === undefined ? "collaboration.addWorker" : "collaboration.addPairedWorker")}</Button>
            </form>
          </details>}
        </section>

        <section className="collaboration-panel__detail" aria-live="polite">
          {selectedWorker === undefined ? <div className="collaboration-panel__worker-empty"><Target aria-hidden="true" /><strong>{t("collaboration.workers")}</strong><span>{t("collaboration.workerEmptyBody")}</span></div> : <>
            <header className="collaboration-panel__worker-header">
              <div><strong>{selectedWorker.label}</strong><span>{selectedWorker.role}</span></div>
              <Pill tone={workerTone(selectedWorker.status)}>{t(`collaboration.workerState.${selectedWorker.status}`)}</Pill>
            </header>
            {selectedWorker.softLimitWarning && <p className="collaboration-panel__notice is-warning">{t("collaboration.softLimit")}</p>}
            {selectedWorker.error !== undefined && <p className="collaboration-panel__notice is-error" role="alert">{selectedWorker.error}</p>}
            {workerEdit?.workerId === selectedWorker.id ? <form className="collaboration-panel__worker-edit" onSubmit={(event) => {
              event.preventDefault();
              const edit = workerEdit;
              if (edit.label.trim() === "" || edit.role.trim() === "") return;
              void runMutation(`update-worker:${selectedWorker.id}`, (signal) => latestControllerRef.current.updateCollaborationWorker(tree.goal, selectedWorker, {
                label: edit.label.trim(), role: edit.role.trim(), assignment: edit.assignment.trim()
              }, signal)).then((succeeded) => { if (succeeded) setWorkerEdit(current => current === edit ? undefined : current); });
            }}>
              <label>{t("collaboration.workerLabel")}<input maxLength={64} value={workerEdit.label} onChange={(event) => { const value = event.currentTarget.value; setWorkerEdit((current) => current === undefined ? current : ({ ...current, label: value })); }} /></label>
              <label>{t("collaboration.workerRole")}<input maxLength={128} value={workerEdit.role} onChange={(event) => { const value = event.currentTarget.value; setWorkerEdit((current) => current === undefined ? current : ({ ...current, role: value })); }} /></label>
              <label className="is-wide">{t("collaboration.workerAssignment")}<textarea maxLength={32_000} rows={3} value={workerEdit.assignment} onChange={(event) => { const value = event.currentTarget.value; setWorkerEdit((current) => current === undefined ? current : ({ ...current, assignment: value })); }} /></label>
              <div><Button type="submit" disabled={collaborationReadOnly || pendingAction !== undefined}><Save aria-hidden="true" />{t("common.save")}</Button><Button onClick={() => setWorkerEdit(undefined)}>{t("common.cancel")}</Button></div>
            </form> : <p className="collaboration-panel__assignment">{selectedWorker.assignment}</p>}
            {runtimeScope && workerRuntimeEdit?.scope === runtimeScope && (() => {
              const runtimeBackends = [...new Map(targets.map((candidate) => [candidate.backendId, controller.state.snapshot.backends.find((backend) => backend.id === candidate.backendId)?.name ?? candidate.backendId])).entries()];
              const groupAvailable = controller.state.snapshot.settings.workerModelGroupsAvailable === true && !session.remoteWorkspace
                && targets.some(target => target.id === selectedWorker.route.targetId && !target.remoteWorkspace);
              const backendAvailable = runtimeBackends.some(([id]) => id === workerRuntimeEdit.backendId);
              const runtimeModels = workerModels.filter(candidate => backendAvailable && candidate.backendId === workerRuntimeEdit.backendId);
              const selectedRuntimeModel = runtimeModels.find((candidate) => modelKey(candidate) === workerRuntimeEdit.modelKey);
              const missingRuntimeEffort = workerRuntimeEdit.effort !== "" && !selectedRuntimeModel?.efforts.includes(workerRuntimeEdit.effort);
              const runtimeSpeedSupported = workerRuntimeEdit.fastMode === false
                || (workerRuntimeEdit.fastMode === true && selectedRuntimeModel?.supportsFast === true)
                || (workerRuntimeEdit.fastMode === "ultrafast" && selectedRuntimeModel?.supportsUltrafast === true);
              const group = groupAvailable && workerRuntimeEdit.groupId && workerRuntimeEdit.groupRevision !== undefined
                ? { groupId: workerRuntimeEdit.groupId, expectedRevision: workerRuntimeEdit.groupRevision } : undefined;
              const direct = !workerRuntimeEdit.groupId && selectedRuntimeModel && !missingRuntimeEffort && runtimeSpeedSupported
                ? { backendId: workerRuntimeEdit.backendId, providerId: selectedRuntimeModel.providerId, modelId: selectedRuntimeModel.modelId,
                  ...(workerRuntimeEdit.effort && { effort: workerRuntimeEdit.effort }), fastMode: workerRuntimeEdit.fastMode } : undefined;
              return <form className="collaboration-panel__worker-edit collaboration-panel__worker-runtime-edit" onSubmit={(event) => {
                event.preventDefault();
                if (!group && !direct) return;
                const edit = workerRuntimeEdit;
                const targetSessionId = selectedWorker.sessionId!;
                void runMutation(`worker-runtime:${selectedWorker.id}`, async (signal) => {
                  signal.throwIfAborted();
                  if (!latestControllerRef.current.setRuntimeModel) throw new Error(t("collaboration.actionFailed"));
                  const workerTarget = { goalId: tree.goal.id, leadSessionId: session.id, expectedGoalRevision: { value: tree.goal.revision },
                    workerId: selectedWorker.id, expectedWorkerRevision: { value: selectedWorker.revision }, expectedSessionGeneration: selectedWorker.sessionGeneration! };
                  await latestControllerRef.current.setRuntimeModel(targetSessionId, group
                    ? { workerTarget, taskModelGroup: group } : { workerTarget, ...direct! });
                  return latestControllerRef.current.getCollaborationGoal(tree.goal.id, session.id, signal);
                }).then((succeeded) => {
                  if (succeeded) {
                    setActionNotice(t("collaboration.runtimeUpdated"));
                    setWorkerRuntimeEdit((current) => current === edit ? undefined : current);
                  }
                });
              }}>
                {groupAvailable && <SavedModelGroupSelect controller={controller} t={t} value={workerRuntimeEdit.groupId}
                  disabled={pendingAction !== undefined} onChange={(groupId, groupRevision) => setWorkerRuntimeEdit(current =>
                    current && { ...current, groupId, groupRevision })} />}
                {!groupAvailable && workerRuntimeEdit.groupId && <Button onClick={() => setWorkerRuntimeEdit(current =>
                  current && { ...current, groupId: undefined, groupRevision: undefined })}>{t("modelGroups.exact")}</Button>}
                {!workerRuntimeEdit.groupId && <>
                  <label>{t("collaboration.workerBackend")}<select aria-label={t("collaboration.workerBackend")} value={workerRuntimeEdit.backendId} onChange={(event) => {
                    const nextBackendId = event.currentTarget.value;
                    const visible = workerModels.filter(candidate => candidate.backendId === nextBackendId && visibleModel(candidate));
                    const nextModel = visible.length === 1 ? visible[0] : undefined;
                    setWorkerRuntimeEdit((current) => current === undefined ? current : ({
                      ...current,
                      backendId: nextBackendId,
                      modelKey: nextModel === undefined ? "" : modelKey(nextModel),
                      effort: "",
                      fastMode: false
                    }));
                  }}>{!backendAvailable && <option value={workerRuntimeEdit.backendId} disabled>{t("newTask.unavailable")}</option>}
                    {runtimeBackends.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
                  <label>{t("controls.model")}<select aria-label={t("controls.model")} value={workerRuntimeEdit.modelKey} onChange={(event) => {
                    const nextKey = event.currentTarget.value;
                    setWorkerRuntimeEdit((current) => current === undefined ? current : ({ ...current, modelKey: nextKey, effort: "", fastMode: false }));
                  }}>
                    {!selectedRuntimeModel && <option value={workerRuntimeEdit.modelKey} disabled>{t(workerRuntimeEdit.modelKey ? "modelPicker.modelMissing" : "common.none")}</option>}
                    {runtimeModels.map((candidate) => <option key={modelKey(candidate)} value={modelKey(candidate)}>{candidate.providerName} · {candidate.name}</option>)}</select></label>
                  <label>{t("controls.effort")}<select aria-label={t("controls.effort")} value={workerRuntimeEdit.effort} onChange={(event) => {
                    const nextEffort = event.currentTarget.value;
                    setWorkerRuntimeEdit((current) => current === undefined ? current : ({ ...current, effort: nextEffort }));
                  }}><option value="">{t("common.none")}</option>{missingRuntimeEffort && <option value={workerRuntimeEdit.effort} disabled>{workerRuntimeEdit.effort} · {t("newTask.unavailable")}</option>}{selectedRuntimeModel?.efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}</select></label>
                  <ModelSpeedControl value={workerRuntimeEdit.fastMode} supportsFast={selectedRuntimeModel?.supportsFast === true} supportsUltrafast={selectedRuntimeModel?.supportsUltrafast === true} disabled={pendingAction !== undefined} className="collaboration-panel__choice" t={t} onChange={(fastMode) => setWorkerRuntimeEdit((current) => current === undefined ? current : ({ ...current, fastMode }))} />
                </>}
                <div><Button type="submit" disabled={collaborationReadOnly || pendingAction !== undefined || !group && !direct}><Save aria-hidden="true" />{t("common.save")}</Button><Button onClick={() => setWorkerRuntimeEdit(undefined)}>{t("common.cancel")}</Button></div>
              </form>;
            })()}
            <dl className="collaboration-panel__route">
              <div><dt>{t("subagents.target")}</dt><dd>{targetName(controller.state.snapshot.targets, selectedWorker.route.targetId)}</dd></div>
              {selectedWorker.workspace && <div><dt>{t("collaboration.workerDirectory")}</dt><dd>{selectedWorker.workspace.workingDirectory}</dd></div>}
              {selectedWorker.workspace?.worktreePath && <div><dt>{t("collaboration.workerWorktree")}</dt><dd>{selectedWorker.workspace.worktreePath}</dd></div>}
              {selectedWorker.workspace?.sourceRef && <div><dt>{t("collaboration.workerSourceRef")}</dt><dd>{[selectedWorker.workspace.sourceKind && t(`collaboration.source.${selectedWorker.workspace.sourceKind}`),
                selectedWorker.workspace.sourceRef].filter(Boolean).join(" · ")}</dd></div>}
              <div><dt>{t("settings.provider")}</dt><dd>{selectedWorker.route.providerId ?? t("common.none")}</dd></div>
              <div><dt>{t("controls.model")}</dt><dd>{selectedWorker.route.modelId ?? t("common.none")}</dd></div>
              <div><dt>{t("controls.effort")}</dt><dd>{selectedWorker.route.effort ?? t("common.none")}</dd></div>
              <div><dt>{t("controls.speed")}</dt><dd>{t(selectedWorker.route.fastMode === "ultrafast" ? "controls.ultrafast" : selectedWorker.route.fastMode ? "controls.fast" : "controls.standard")}</dd></div>
              <div><dt>{t("controls.permission")}</dt><dd>{permissionLabel(selectedWorker.route.permissionMode, t)}</dd></div>
              <div><dt>{t("controls.plan")}</dt><dd>{t(selectedWorker.route.planMode ? "common.on" : "common.off")}</dd></div>
              <div><dt>{t("collaboration.generation")}</dt><dd>{selectedWorker.sessionGeneration?.toString() ?? "—"}</dd></div>
            </dl>
            <div className="collaboration-panel__worker-actions">
              {selectedWorker.sessionId !== undefined && <Button onClick={() => latestControllerRef.current.navigate({ kind: "session", sessionId: selectedWorker.sessionId! })}><Play aria-hidden="true" />{t("collaboration.workerTask")}</Button>}
              {goalActive && selectedWorker.status !== "archived" && !selectedWorker.focused && <Button disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation(`focus:${selectedWorker.id}`, (signal) => latestControllerRef.current.focusCollaborationWorker(tree.goal, selectedWorker, signal))}><Target aria-hidden="true" />{t("collaboration.focus")}</Button>}
              {goalActive && selectedWorker.status !== "archived" && <Button disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => setWorkerEdit({ workerId: selectedWorker.id, label: selectedWorker.label, role: selectedWorker.role, assignment: selectedWorker.assignment })}><Pencil aria-hidden="true" />{t("common.edit")}</Button>}
              {runtimeScope && <Button disabled={pendingAction !== undefined} onClick={() => {
                const { backendId, providerId, modelId, effort, fastMode, taskModelGroupId } = selectedWorker.route;
                setWorkerEdit(undefined);
                setWorkerRuntimeEdit({
                  scope: runtimeScope, backendId, groupId: taskModelGroupId,
                  modelKey: providerId && modelId ? modelKey({ providerId, modelId }) : "",
                  effort: effort ?? "", fastMode: fastMode ?? false
                });
              }}>{t("collaboration.changeRuntime")}</Button>}
              {goalActive && selectedWorker.runtimeReleased && selectedWorker.status !== "archived" && <Button disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation(`wake:${selectedWorker.id}`, (signal) => latestControllerRef.current.wakeCollaborationWorker(tree.goal, selectedWorker, signal))}><RotateCcw aria-hidden="true" />{t("collaboration.wake")}</Button>}
              {goalActive && !selectedWorker.runtimeReleased && ["idle", "completed", "failed"].includes(selectedWorker.status) && <Button disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation(`release:${selectedWorker.id}`, (signal) => latestControllerRef.current.releaseCollaborationWorker(tree.goal, selectedWorker, signal))}>{t("collaboration.release")}</Button>}
              {goalActive && !["stopped", "archived"].includes(selectedWorker.status) && <Button tone="danger" disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation(`stop:${selectedWorker.id}`, (signal) => latestControllerRef.current.stopCollaborationWorker(tree.goal, selectedWorker, signal))}><CircleStop aria-hidden="true" />{t("common.stop")}</Button>}
              {selectedWorker.status !== "archived" && (selectedWorker.status === "stopped" || (selectedWorker.runtimeReleased && ["idle", "completed", "failed"].includes(selectedWorker.status))) && <Button disabled={collaborationReadOnly || pendingAction !== undefined} onClick={() => void runMutation(`archive:${selectedWorker.id}`, (signal) => latestControllerRef.current.archiveCollaborationWorker(tree.goal, selectedWorker, signal))}><Archive aria-hidden="true" />{t("collaboration.archiveWorker")}</Button>}
            </div>

            {goalActive && selectedWorker.status !== "archived" && !selectedWorker.runtimeReleased && <form className="collaboration-panel__message" onSubmit={(event) => {
              event.preventDefault();
              const nextMessage = message.trim();
              if (nextMessage === "") return;
              void runMutation(`send:${selectedWorker.id}`, (signal) => latestControllerRef.current.sendCollaborationWorkerMessage(tree.goal, selectedWorker, nextMessage, signal))
                .then((succeeded) => { if (succeeded) setMessage(current => current === message ? "" : current); });
            }}>
              <label>{t("collaboration.message")}<textarea maxLength={32_000} rows={3} placeholder={t("collaboration.messagePlaceholder")} value={message} onChange={(event) => setMessage(event.currentTarget.value)} /></label>
              <div><Button tone="primary" type="submit" disabled={collaborationReadOnly || pendingAction !== undefined || message.trim() === ""}><Send aria-hidden="true" />{t("collaboration.send")}</Button><Button tone="danger" disabled={collaborationReadOnly || pendingAction !== undefined || message.trim() === ""} onClick={() => {
                const nextMessage = message.trim();
                if (nextMessage === "") return;
                let notice: string | undefined;
                void runMutation(`interrupt:${selectedWorker.id}`, async (signal) => {
                  const result = await latestControllerRef.current.interruptCollaborationWorker(tree.goal, selectedWorker, nextMessage, signal);
                  notice = t(`collaboration.interruptOutcome.${result.stopOutcome}`);
                  return result.tree;
                }).then(succeeded => {
                  if (succeeded) {
                    setMessage(current => current === message ? "" : current);
                    setActionNotice(notice);
                  }
                });
              }}><CircleStop aria-hidden="true" />{t("collaboration.interrupt")}</Button></div>
            </form>}

            <section className="collaboration-panel__queue" aria-label={t("collaboration.queue")}>
              <header><strong>{t("collaboration.queue")}</strong><Button disabled={collaborationReadOnly || pendingAction !== undefined || !canMerge} onClick={() => void runMutation(`merge:${selectedWorker.id}`, (signal) => latestControllerRef.current.mergeCollaborationDispatches(tree.goal, selectedWorker, selectedMergeEntries, signal)).then((succeeded) => { if (succeeded) setSelectedDispatchIds(new Set()); })}><GitMerge aria-hidden="true" />{t("collaboration.queueMerge")}</Button></header>
              {selectedQueue.length === 0 && <p>{t("collaboration.queueEmpty")}</p>}
              {selectedQueue.map((entry) => {
                const mutable = goalActive && canMutateQueueEntry(entry);
                const edit = dispatchEdit?.dispatchId === entry.dispatch.id ? dispatchEdit : undefined;
                return <article key={entry.dispatch.id} className="collaboration-queue-item">
                  <CheckboxControl aria-label={t("collaboration.queueSelect")} checked={selectedDispatchIds.has(entry.dispatch.id)} disabled={!mutable || collaborationReadOnly} onChange={(event) => { const checked = event.currentTarget.checked; setSelectedDispatchIds((current) => toggled(current, entry.dispatch.id, checked)); }} />
                  <div className="collaboration-queue-item__content">
                    <header>
                      <time>{formatTime(entry.dispatch.updatedAt, locale)}</time>
                      <Pill tone={entry.dispatch.status === "dispatchUnknown" || entry.queueItem?.state === "dispatchUnknown" ? "warning" : "neutral"}>{queueEntryStateLabel(entry, t)}</Pill>
                    </header>
                    {edit ? <textarea maxLength={32_000} rows={3} value={edit.message} onChange={(event) => {
                      const message = event.currentTarget.value;
                      setDispatchEdit({ dispatchId: edit.dispatchId, message });
                    }} /> : <p>{entry.dispatch.message}</p>}
                  </div>
                  <div>{edit ? <><IconButton label={t("common.save")} disabled={edit.message.trim() === "" || pendingAction !== undefined} onClick={() => {
                    if (entry.queueItem === undefined) return;
                    void runMutation(`edit-dispatch:${entry.dispatch.id}`, (signal) => latestControllerRef.current.editCollaborationDispatch(entry.dispatch, entry.queueItem!, edit.message.trim(), signal))
                      .then((succeeded) => { if (succeeded) setDispatchEdit(current => current === edit ? undefined : current); });
                  }}><Save aria-hidden="true" /></IconButton><IconButton label={t("common.cancel")} onClick={() => setDispatchEdit(undefined)}><X aria-hidden="true" /></IconButton></> : <>
                    <IconButton label={t("collaboration.queueEdit")} disabled={!mutable || collaborationReadOnly || pendingAction !== undefined}
                      onClick={() => setDispatchEdit({ dispatchId: entry.dispatch.id, message: entry.dispatch.message })}><Pencil aria-hidden="true" /></IconButton>
                    <IconButton label={t("collaboration.queueCancel")} disabled={!mutable || collaborationReadOnly || pendingAction !== undefined} onClick={() => {
                      if (entry.queueItem === undefined) return;
                      void runMutation(`cancel-dispatch:${entry.dispatch.id}`, (signal) => latestControllerRef.current.cancelCollaborationDispatch(entry.dispatch, entry.queueItem!, signal));
                    }}><Trash2 aria-hidden="true" /></IconButton>
                  </>}</div>
                </article>;
              })}
              {selectedDispatchIds.size > 0 && !canMerge && <small className="collaboration-panel__merge-hint">{t("collaboration.queueMergeHint")}</small>}
            </section>
          </>}
        </section>
      </div>
    </>}
    {tree !== undefined && !hasActiveGoal && !workerViewer && <form className="collaboration-panel__empty" onSubmit={createGoal}>
      <Bot aria-hidden="true" />
      {leadPicker}
      <div><strong>{t("collaboration.newGoal")}</strong><p>{t("collaboration.noGoalBody")}</p></div>
      <label>{t("collaboration.goalTitle")}<input required maxLength={256} value={goalDraft.title} onChange={(event) => { const value = event.currentTarget.value; setGoalDraft((current) => ({ ...current, title: value })); }} /></label>
      <label className="is-wide">{t("collaboration.goalObjective")}<textarea required maxLength={32_000} rows={3} value={goalDraft.objective} onChange={(event) => { const value = event.currentTarget.value; setGoalDraft((current) => ({ ...current, objective: value })); }} /></label>
      <label>{t("collaboration.maximumWorkers")}<input inputMode="numeric" min={1} max={128} type="number" value={goalDraft.maximumWorkers} onChange={(event) => { const value = event.currentTarget.value; setGoalDraft((current) => ({ ...current, maximumWorkers: value })); }} /><small>{t("collaboration.maximumWorkersHint")}</small></label>
      <Button tone="primary" type="submit" disabled={collaborationReadOnly || pendingAction !== undefined || goalDraft.title.trim() === "" || goalDraft.objective.trim() === ""}><Plus aria-hidden="true" />{t("collaboration.createGoal")}</Button>
    </form>}
    <Modal
      open={stopConfirmation !== undefined}
      title={t("collaboration.stopConfirmTitle")}
      description={t("collaboration.stopConfirmBody", {
        title: stopConfirmation?.title ?? "",
        count: tree?.workers.filter((worker) => worker.status !== "archived").length ?? 0
      })}
      closeLabel={t("common.close")}
      size="small"
      dismissOnBackdrop={pendingAction === undefined}
      onClose={() => { if (pendingAction === undefined) setStopConfirmation(undefined); }}
    >
      <div className="modal__actions">
        <Button disabled={pendingAction !== undefined} onClick={() => setStopConfirmation(undefined)}>{t("common.cancel")}</Button>
        <Button tone="danger" disabled={collaborationReadOnly || pendingAction !== undefined || stopConfirmation === undefined} onClick={() => {
          const goal = stopConfirmation;
          if (goal === undefined) return;
          setStopConfirmation(undefined);
          void runMutation("stop-goal", (signal) => latestControllerRef.current.setCollaborationGoalStatus(goal, "stopped", signal));
        }}><CircleStop aria-hidden="true" />{t("collaboration.stopConfirmAction")}</Button>
      </div>
    </Modal>
    {pendingAction !== undefined && <div className="collaboration-panel__busy" role="status"><Spinner />{t("common.working")}</div>}
    {approval.dialog}
  </section>;
}

function workerPermissions(backend: BackendView | undefined): readonly PermissionMode[] {
  const advertised = advertisedPermissionModes(backend);
  return advertised.length ? advertised : ["ask"];
}

function initialWorkerDraft(
  session: SessionView,
  targets: readonly TargetView[],
  backends: readonly BackendView[],
  models: readonly ModelView[],
  visibleModel: (model: ModelView) => boolean,
  ownerKey: string
): WorkerDraft {
  const saved = readWorkerCreationPrefs(ownerKey);
  const targetId = session.targetId;
  const target = targets.find((candidate) => candidate.id === targetId);
  const backendId = target?.backendId ?? session.backendId;
  const backend = backends.find((candidate) => candidate.id === backendId);
  const availableModels = models.filter(candidate => candidate.backendId === backendId);
  const canUseGroup = Boolean(saved?.taskModelGroupId && target?.trusted && target.remoteWorkspace === undefined && session.remoteWorkspace === undefined);
  const savedKey = !canUseGroup && (!saved?.modelBackendId || saved.modelBackendId === backendId) ? saved?.modelKey : undefined;
  const leadKey = session.model && session.backendId === backendId ? modelKey(session.model) : undefined;
  const leadModel = leadKey ? modelForKey(availableModels, leadKey) : undefined;
  // A restricted plugin default or a withdrawn engine model is still the
  // Lead's selection. Do not silently dispatch a different concrete model.
  const inheritedKey = isPluginAcpBackend(backendId) ? leadKey : undefined;
  const initialModel = leadModel ?? availableModels.find(visibleModel);
  // A remembered selection belongs to its original Provider, even if the
  // catalog is still loading. Reconnect it only when that exact route returns.
  const key = canUseGroup ? "" : savedKey ?? inheritedKey ?? (initialModel ? modelKey(initialModel) : "");
  const chosenModel = modelForKey(availableModels, key);
  const requestedEffort = canUseGroup ? undefined : savedKey ? saved?.effort : leadModel || inheritedKey ? session.effort : undefined;
  const effort = requestedEffort && (isPluginAcpBackend(backendId) || !chosenModel || chosenModel.efforts.includes(requestedEffort)) ? requestedEffort : "";
  const fastMode = resolveSavedFastMode(savedKey ? saved?.fastMode : leadModel ? session.fastMode : false, chosenModel);
  const permissionMode = saved?.permissionMode && (workerPermissions(backend).includes(saved.permissionMode) ? saved.permissionMode : "ask");
  return {
    label: "",
    role: saved?.role ?? "",
    assignment: "",
    parentWorkerId: "",
    targetId,
    ...(canUseGroup && saved?.taskModelGroupId ? { taskModelGroupId: saved.taskModelGroupId } : {}),
    modelKey: key,
    effort,
    fastMode,
    workingDirectory: "",
    createWorktree: false,
    sourceRef: "",
    permissionMode,
    planMode: saved?.planMode ?? session.planMode
  };
}

function resolveSavedFastMode(
  saved: boolean | "ultrafast" | undefined,
  model: ModelView | undefined
): boolean | "ultrafast" {
  if (saved === "ultrafast") return model?.supportsUltrafast === true ? "ultrafast" : false;
  if (saved === true) return model?.supportsFast === true ? true : false;
  return false;
}

function orderWorkers(workers: readonly CollaborationWorkerView[]): readonly { readonly worker: CollaborationWorkerView; readonly depth: number }[] {
  const children = new Map<string | undefined, CollaborationWorkerView[]>();
  for (const worker of workers) {
    const bucket = children.get(worker.parentWorkerId) ?? [];
    bucket.push(worker);
    children.set(worker.parentWorkerId, bucket);
  }
  for (const bucket of children.values()) bucket.sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  const result: { worker: CollaborationWorkerView; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (parentId: string | undefined, depth: number): void => {
    for (const worker of children.get(parentId) ?? []) {
      if (seen.has(worker.id)) continue;
      seen.add(worker.id);
      result.push({ worker, depth });
      visit(worker.id, depth + 1);
    }
  };
  visit(undefined, 0);
  for (const worker of workers) if (!seen.has(worker.id)) result.push({ worker, depth: 0 });
  return result;
}

function upsertGoal(goals: readonly CollaborationGoalView[], goal: CollaborationGoalView): readonly CollaborationGoalView[] {
  return [...goals.filter((candidate) => candidate.id !== goal.id), goal]
    .sort((left, right) => Number(right.status === "active") - Number(left.status === "active") || right.updatedAt - left.updatedAt);
}

function optionalPositiveInteger(value: string): number | undefined | false {
  if (value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}

function modelKey(model: Pick<ModelView, "providerId" | "modelId">): string {
  return `${model.providerId}\u0000${model.modelId}`;
}

function modelForKey(models: readonly ModelView[], key: string): ModelView | undefined {
  return models.find((model) => modelKey(model) === key);
}

function targetName(targets: readonly TargetView[], targetId: string): string {
  return targets.find((target) => target.id === targetId)?.name ?? targetId;
}

function permissionLabel(permission: PermissionMode, t: Translator): string {
  if (permission === "acceptEdits") return t("permission.edits");
  if (permission === "ask") return t("permission.ask");
  if (permission === "auto") return t("permission.auto");
  return t("permission.full");
}

function workerOccupiesRuntime(worker: CollaborationWorkerView): boolean {
  return !worker.runtimeReleased && !["stopped", "archived"].includes(worker.status);
}

function workerTerminal(worker: CollaborationWorkerView): boolean {
  return ["completed", "failed", "stopped", "archived"].includes(worker.status);
}

function goalTone(status: CollaborationGoalView["status"]): "neutral" | "success" | "warning" | "danger" | "accent" {
  if (status === "active") return "accent";
  if (status === "completed") return "success";
  if (status === "failed") return "danger";
  if (status === "stopped") return "warning";
  return "neutral";
}

function workerTone(status: CollaborationWorkerView["status"]): "neutral" | "success" | "warning" | "danger" | "accent" {
  if (status === "running" || status === "queued" || status === "provisioning") return "accent";
  if (status === "idle" || status === "completed") return "success";
  if (status === "failed") return "danger";
  if (status === "stopping" || status === "dispatchUnknown") return "warning";
  return "neutral";
}

function canMutateQueueEntry(entry: CollaborationQueueEntryView): boolean {
  return entry.dispatch.status === "queued" && entry.queueItem?.state === "accepted" && entry.queueItem.editLocked === false;
}

function pendingQueueEntry(entry: CollaborationQueueEntryView): boolean {
  if (entry.dispatch.status === "preparing" || entry.dispatch.status === "dispatchUnknown") return true;
  if (entry.dispatch.status !== "queued" || entry.queueItem === undefined) return false;
  return ["accepted", "dispatching", "acceptedByBackend", "dispatchUnknown"].includes(entry.queueItem.state);
}

function queueEntryStateLabel(entry: CollaborationQueueEntryView, t: Translator): string {
  const state = entry.queueItem?.state;
  if (state === "accepted") return t("collaboration.queueItemState.accepted");
  if (state === "dispatching") return t("collaboration.queueItemState.dispatching");
  if (state === "acceptedByBackend") return t("collaboration.queueItemState.acceptedByBackend");
  if (state === "dispatchUnknown") return t("collaboration.queueItemState.dispatchUnknown");
  return t(`collaboration.queueState.${entry.dispatch.status}`);
}

function compareQueueEntries(left: CollaborationQueueEntryView, right: CollaborationQueueEntryView): number {
  if (left.queueItem !== undefined && right.queueItem !== undefined) return left.queueItem.ordinal - right.queueItem.ordinal;
  return left.dispatch.createdAt - right.dispatch.createdAt || left.dispatch.id.localeCompare(right.dispatch.id);
}

function contiguousSelection(entries: readonly CollaborationQueueEntryView[], selected: ReadonlySet<string>): boolean {
  const indexes = entries.map((entry, index) => selected.has(entry.dispatch.id) ? index : -1).filter((index) => index >= 0);
  return indexes.length >= 2 && indexes.every((index, position) => position === 0 || index === indexes[position - 1]! + 1);
}

function toggled(current: ReadonlySet<string>, value: string, selected: boolean): ReadonlySet<string> {
  const next = new Set(current);
  if (selected) next.add(value); else next.delete(value);
  return next;
}

function formatTime(value: number, locale: Locale): string {
  return new Date(value).toLocaleString(locale === "en-XA" ? "en" : locale, { dateStyle: "medium", timeStyle: "short" });
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() !== "" ? error.message : fallback;
}
