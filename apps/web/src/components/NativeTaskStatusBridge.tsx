import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { NativeRemoteTaskTracker, remoteEntryToken } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { resolveNativeTaskStatusPermissionAction } from "../native-task-status-bridge.js";
import { composeNativeTaskStatusProjection, nativeTaskArchivedCompletions, nativeTaskStatusRouteKey, nativeTaskStatusProfileKey, type NativeTaskStatusRoute } from "../native-task-status-projection.js";
import { selectedMachineProfileIds } from "../machine-federation.js";
import { executeNativeTaskStatusCompletion, type NativeArchiveDecision } from "../native-task-status-completion.js";
import type { WorktreeRemovalPreflightSummary } from "../worktree-removal-preflight.js";
import type { SessionView } from "../model.js";
import { ArchiveSessionDialog } from "./SessionDialogs.js";
import { translate } from "../i18n.js";
import { useTaskSnoozeClock } from "../use-task-snooze-clock.js";

export function NativeTaskStatusBridge({ controller, ownsProjection, visibleSessionIds }: {
  readonly controller: AppController; readonly ownsProjection: boolean; readonly visibleSessionIds: readonly string[];
}): JSX.Element | null {
  const controllerRef = useRef(controller); controllerRef.current = controller;
  const desktop = typeof window === "undefined" ? undefined : window.jokoDesktop;
  const supported = desktop?.capabilities.includes("native.taskStatus") === true;
  const owner = useRef(`renderer:${crypto.randomUUID()}`);
  const revision = useRef(0n);
  const archiveRetirements = useRef<{ readonly key: string; readonly completions: ReadonlyMap<string, string> } | undefined>(undefined);
  const state = controller.state;
  const errorClock = useTaskSnoozeClock(ownsProjection && supported ? [
    ...state.snapshot.sessions, ...(state.nativeTaskStatusLiveSources ?? []).flatMap(source => source.snapshot.sessions)
  ].filter(task => task.attention?.errorExpiresAt !== undefined) : []);
  const projection = useMemo(() => {
    const profile = state.connectionState === "connected" ? state.activeProfile : undefined;
    if (profile && ownsProjection && supported) {
      const key = JSON.stringify([nativeTaskStatusProfileKey(profile), state.snapshot.generation.toString()]);
      const previous = archiveRetirements.current;
      archiveRetirements.current = { key, completions: nativeTaskArchivedCompletions(state.snapshot.sessions,
        previous?.key === key ? previous.completions : undefined) };
    }
    return composeNativeTaskStatusProjection({
      ownerId: owner.current, revision: ++revision.current, locale: state.effectiveLocale,
      ...(profile ? { primary: { profile, snapshot: state.snapshot, connectionGeneration: state.connectionGeneration,
        archivedCompletions: ownsProjection && supported ? archiveRetirements.current?.completions : undefined } } : {}),
      remotes: (state.nativeTaskStatusLiveSources ?? []).filter(source => state.profiles.some(candidate => candidate.id === source.profile.id
        && candidate.serverId === source.profile.serverId && candidate.origin === source.profile.origin && candidate.deviceId === source.profile.deviceId)),
      selectedProfileIds: new Set(selectedMachineProfileIds(state.preferences.machineSelection, state.profiles))
    });
  }, [ownsProjection, supported, state.connectionState, state.connectionGeneration, state.activeProfile, state.effectiveLocale,
    state.snapshot, state.nativeTaskStatusLiveSources, state.preferences.machineSelection, state.profiles, errorClock]);
  const projectionRef = useRef(projection); projectionRef.current = projection;
  const notificationTracker = useRef(new NativeRemoteTaskTracker());
  const pendingNotifications = useRef(new Map<string, string>());
  const [nativeEnabled, setNativeEnabled] = useState<boolean>();
  const focusRevision = useRef(0);
  const pendingFocus = useRef<{ readonly sessionId: string; readonly token: string; readonly route: NativeTaskStatusRoute; readonly initialRoute: string } | undefined>(undefined);
  const [focusReceiptRevision, setFocusReceiptRevision] = useState(0);
  const [projectionRequest, setProjectionRequest] = useState(0);
  const completionEpoch = useRef(0);
  const refreshAfterResume = useRef<{ readonly snapshot: typeof state.snapshot; pending: boolean } | undefined>(undefined);
  const [archivePrompt, setArchivePrompt] = useState<{ readonly session: SessionView;
    readonly summary: WorktreeRemovalPreflightSummary; readonly isCurrent: () => boolean;
    readonly resolve: (decision: NativeArchiveDecision) => void }>();
  const archivePromptRef = useRef(archivePrompt); archivePromptRef.current = archivePrompt;
  useEffect(() => {
    const prompt = archivePromptRef.current;
    if (prompt && !prompt.isCurrent()) { prompt.resolve("cancel"); setArchivePrompt(undefined); }
  }, [projection]);
  useEffect(() => () => { archivePromptRef.current?.resolve("cancel"); }, []);
  useEffect(() => {
    if (ownsProjection && supported) return;
    archivePromptRef.current?.resolve("cancel"); archivePromptRef.current = undefined; setArchivePrompt(undefined);
  }, [ownsProjection, supported]);
  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || !desktop) return;
    const route = state.route;
    if (route.kind === "session" && route.sessionId === pending.route.sessionId
      && (route.profileId ?? state.activeProfile?.id) === pending.route.profileId
      && (!pending.route.partnerId || route.partnerId === pending.route.partnerId)) {
      pendingFocus.current = undefined;
      void desktop.nativeTaskStatus.acknowledgeFocus?.(pending.sessionId, pending.token).catch(() => undefined);
    } else if (JSON.stringify(route) !== pending.initialRoute) pendingFocus.current = undefined;
  }, [state.route, state.activeProfile, focusReceiptRevision, desktop]);
  useEffect(() => {
    if (!supported || !desktop || !ownsProjection) return;
    let current = true;
    void desktop.nativeTaskStatus.getSettings().then(settings => { if (current) setNativeEnabled(settings.enabled); }).catch(() => undefined);
    const unsubscribe = desktop.nativeTaskStatus.onSettingsChanged(settings => setNativeEnabled(settings.enabled));
    return () => { current = false; unsubscribe(); };
  }, [desktop, supported, ownsProjection]);

  useEffect(() => {
    if (!supported || !desktop) return;
    const unsubscribe = desktop.nativeTaskStatus.onProjectionRequested?.(refresh => {
      pendingFocus.current = undefined;
      focusRevision.current++;
      completionEpoch.current++;
      archivePromptRef.current?.resolve("cancel");
      archivePromptRef.current = undefined;
      setArchivePrompt(undefined);
      setProjectionRequest(value => value + 1);
      const current = controllerRef.current;
      if (!refresh || !ownsProjection || current.state.connectionState !== "connected") return;
      const request = { snapshot: current.state.snapshot, pending: true };
      refreshAfterResume.current = request;
      void current.refresh().then(() => {
        if (refreshAfterResume.current !== request) return;
        refreshAfterResume.current = undefined;
        setProjectionRequest(value => value + 1);
      }, () => { request.pending = false; });
    });
    return () => { refreshAfterResume.current = undefined; unsubscribe?.(); };
  }, [desktop, ownsProjection, supported]);

  useEffect(() => {
    if (!supported || !desktop) return;
    const profile = state.connectionState === "connected" ? state.activeProfile : undefined;
    const keys = profile ? visibleSessionIds.flatMap(sessionId => {
      if (state.partnerWindowOwner && (state.partnerWindowOwner.kind !== "private" || state.route.kind !== "session"
        || state.route.partnerId !== state.partnerWindowOwner.conversationId || state.route.sessionId !== sessionId)) return [];
      const session = state.snapshot.sessions.find(value => value.id === sessionId && !value.hidden && !value.archived);
      return session ? [nativeTaskStatusRouteKey({ profileId: profile.id, serverId: profile.serverId, sessionId,
        profileKey: nativeTaskStatusProfileKey(profile), connectionGeneration: state.connectionGeneration,
        generation: session.generation, sourceGeneration: state.snapshot.generation })] : [];
    }) : [];
    void desktop.nativeTaskStatus.setVisibleSessions(keys).catch(() => undefined);
  }, [desktop, supported, projectionRequest, visibleSessionIds, state.activeProfile, state.snapshot.sessions, state.snapshot.generation,
    state.connectionGeneration, state.connectionState, state.partnerWindowOwner, state.route]);
  useEffect(() => () => { if (supported && desktop) void desktop.nativeTaskStatus.setVisibleSessions([]).catch(() => undefined); }, [desktop, supported]);

  useEffect(() => {
    if (!ownsProjection || !supported || !desktop) return;
    const resume = refreshAfterResume.current;
    if (resume?.pending || resume?.snapshot === state.snapshot) return;
    refreshAfterResume.current = undefined;
    void desktop.nativeTaskStatus.publish(projection.snapshot).catch(() => undefined);
    const observed = notificationTracker.current.observe(projection.snapshot.sessions);
    for (const event of observed.events) {
      const entry = projection.snapshot.sessions.find(session => session.sessionId === event.sessionId);
      if (entry) pendingNotifications.current.set(event.sessionId, remoteEntryToken(entry));
    }
    if (nativeEnabled === true || !state.preferences.sessionNotificationsEnabled || document.hasFocus()
      || !desktop.capabilities.includes("notifications.session")) { pendingNotifications.current.clear(); return; }
    if (nativeEnabled === undefined) return;
    const pending = [...pendingNotifications.current]; pendingNotifications.current.clear();
    for (const [sessionId, token] of pending) {
      const entry = projection.snapshot.sessions.find(session => session.sessionId === sessionId);
      const route = projection.routes.get(sessionId);
      if (entry && remoteEntryToken(entry) !== token) continue;
      if (!entry || !route) continue;
      const source = state.nativeTaskStatusLiveSources?.find(value => value.profile.id === route.profileId && value.epoch === route.epoch);
      if (!source) continue;
      const body = entry.phase === "completed" ? entry.detail || (state.effectiveLocale === "zh-CN" ? "任务已完成。" : "Task completed.")
        : entry.phase === "interaction" ? (state.effectiveLocale === "zh-CN" ? "任务需要你的回复。" : "Task needs your reply.")
          : (state.effectiveLocale === "zh-CN" ? "任务遇到问题。" : "Task needs attention.");
      void desktop.notify({ title: `${entry.title} · ${source.profile.name}`, body,
        navigation: { kind: "nativeTask", sessionId: entry.sessionId, entryToken: remoteEntryToken(entry) } }).catch(() => undefined);
    }
  }, [desktop, supported, ownsProjection, projection, projectionRequest, nativeEnabled, state.snapshot, state.preferences.sessionNotificationsEnabled]);

  useEffect(() => {
    if (!ownsProjection || !supported || !desktop) return;
    const settling = new Set<string>();
    const currentRoute = (route: NativeTaskStatusRoute): boolean => {
      const current = controllerRef.current.state;
      const profile = current.profiles.find(value => value.id === route.profileId && value.serverId === route.serverId);
      if (!profile) return false;
      if (route.profileKey !== nativeTaskStatusProfileKey(profile)
        || route.epoch === undefined && route.connectionGeneration !== current.connectionGeneration) return false;
      const source = route.epoch === undefined
        ? current.activeProfile?.id === route.profileId && current.connectionState === "connected" ? current.snapshot : undefined
        : current.nativeTaskStatusLiveSources?.find(value => value.profile.id === route.profileId && value.profile.serverId === route.serverId && value.epoch === route.epoch)?.snapshot;
      return source?.generation === route.sourceGeneration && source.sessions.some(session => session.id === route.sessionId && session.generation === route.generation && !session.hidden && !session.archived);
    };
    let listening = true;
    const unsubscribe = desktop.nativeTaskStatus.onAction(action => {
      if (action.kind === "focus") { focusRevision.current++; pendingFocus.current = undefined; }
      const published = projectionRef.current;
      const route = published.routes.get(action.sessionId);
      if (action.kind === "completion") {
        const settle = (accepted: boolean) => desktop.nativeTaskStatus.finishCompletion?.(action.sessionId, action.entryToken, accepted).catch(() => undefined);
        const entry = published.snapshot.sessions.find(value => value.sessionId === action.sessionId);
        if (!route || !currentRoute(route) || !entry || !["completed", "error"].includes(entry.phase)
          || remoteEntryToken(entry) !== action.entryToken || settling.has(action.sessionId)) { void settle(false); return; }
        const source = controllerRef.current.nativeTaskStatusCompletionSource?.(route);
        if (!source) { void settle(false); return; }
        settling.add(action.sessionId);
        const request = completionEpoch.current;
        const isCurrent = () => {
          const current = projectionRef.current.snapshot.sessions.find(value => value.sessionId === action.sessionId);
          return listening && request === completionEpoch.current && source.isCurrent()
            && current !== undefined && remoteEntryToken(current) === action.entryToken;
        };
        void executeNativeTaskStatusCompletion({ ...source, isCurrent }, action.action, (session, summary) => new Promise<NativeArchiveDecision>(resolve => {
          archivePromptRef.current?.resolve("cancel");
          const prompt = { session, summary, isCurrent, resolve };
          archivePromptRef.current = prompt; setArchivePrompt(prompt);
        })).then(settle, () => settle(false)).finally(() => settling.delete(action.sessionId));
        return;
      }
      if (!route || !currentRoute(route)) return;
      if (action.kind === "focus") {
        if (route.epoch !== undefined && !action.entryToken) return;
        const entry = published.snapshot.sessions.find(session => session.sessionId === action.sessionId);
        if (action.entryToken && (!entry || action.entryToken !== remoteEntryToken(entry))) return;
        const request = focusRevision.current, navigation = controllerRef.current.state.navigationRevision;
        const pending = action.entryToken ? { sessionId: action.sessionId, token: action.entryToken, route, initialRoute: JSON.stringify(controllerRef.current.state.route) } : undefined;
        void (async () => {
          if (await desktop.nativeTaskStatus.focusTask(action.sessionId, route.partnerId, action.entryToken)) return;
          const current = projectionRef.current.snapshot.sessions.find(value => value.sessionId === action.sessionId);
          if (!listening || request !== focusRevision.current || navigation !== controllerRef.current.state.navigationRevision
            || !currentRoute(route) || !current || action.entryToken && action.entryToken !== remoteEntryToken(current)) return;
          pendingFocus.current = pending;
          if (route.epoch === undefined) controllerRef.current.navigate({ kind: "session", sessionId: route.sessionId });
          else await controllerRef.current.openMachineSession(route.profileId, route.sessionId, { ...(route.partnerId ? { partnerId: route.partnerId } : {}) });
          if (pendingFocus.current === pending) setFocusReceiptRevision(value => value + 1);
        })().catch(() => { if (pendingFocus.current === pending) pendingFocus.current = undefined; });
        return;
      }
      if (route.epoch !== undefined) return;
      const key = `${action.sessionId}\u0000${action.interactionId}\u0000${action.generation}`;
      if (settling.has(key)) return; settling.add(key);
      void resolveNativeTaskStatusPermissionAction(controllerRef.current, { ...action, sessionId: route.sessionId })
        .catch(() => false).finally(() => settling.delete(key));
    });
    return () => { listening = false; unsubscribe(); };
  }, [desktop, ownsProjection, supported]);

  useEffect(() => () => {
    if (!ownsProjection || !supported || !desktop) return;
    void desktop.nativeTaskStatus.publish({ ownerId: "renderer-unmounted", revision: "0", locale: controllerRef.current.state.effectiveLocale, sessions: [] }).catch(() => undefined);
  }, [desktop, ownsProjection, supported]);
  const decide = (decision: NativeArchiveDecision) => {
    if (!archivePrompt || archivePromptRef.current !== archivePrompt) return;
    archivePrompt.resolve(decision !== "cancel" && archivePrompt.isCurrent() ? decision : "cancel");
    archivePromptRef.current = undefined;
    setArchivePrompt(undefined);
  };
  return archivePrompt === undefined ? null : <ArchiveSessionDialog sessions={[archivePrompt.session]} preflight={archivePrompt.summary}
    t={(key, values) => translate(state.effectiveLocale, key, values)}
    onClose={() => decide("cancel")} onRetry={() => decide("retry")} onArchive={() => decide("archive")} />;
}
