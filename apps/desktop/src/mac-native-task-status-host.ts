import { EN_STRINGS, ZH_STRINGS, type NativeStrings } from "./i18n/native-task-status.js";
import { NativeRemoteTaskTracker, remoteEntryToken, type NativeTaskStatusGroup } from "@joko/contracts";
import type {
  DesktopNativeTaskStatusAction,
  DesktopNativeTaskStatusDecision,
  DesktopNativeTaskStatusDisplay,
  DesktopNativeTaskStatusPhase,
  DesktopNativeTaskStatusSoundEvent,
  DesktopNativeTaskStatusSettings,
  DesktopNativeTaskStatusSnapshot
} from "./channels.js";
import {
  isNewerNativeTaskStatusSnapshot,
  isSilentDesktopNativeTaskStatusSound,
  nativeTaskStatusPermissionDecisionAllowed,
  projectDesktopNativeTaskStatusSurface,
  type NativeStatusRow, type DesktopNativeTaskStatusSurface
} from "./native-task-status.js";
import {
  resolveDesktopNativeTaskStatusLayoutPreference,
  type DesktopNativeTaskStatusLayoutPreference
} from "./native-task-status-layout-settings.js";

const ACTION_SCHEME = "joko-task-status:";
const MAXIMUM_TASK_ROWS_FOR_WINDOW_HEIGHT = 5;
const MINIMUM_TASK_STATUS_WIDTH = 280;
const MAXIMUM_TASK_STATUS_WIDTH = 920;
const TASK_STATUS_SCREEN_EDGE_GUTTER = 12;
const TASK_STATUS_POINTER_POLL_MS = 50;
const TASK_STATUS_WINDOW_RECOVERY_MIN_MS = 250;
const TASK_STATUS_WINDOW_RECOVERY_MAX_MS = 30_000;
const TASK_STATUS_WINDOW_RECOVERY_RESET_MS = 60_000;
const TASK_STATUS_NAVIGATION_ABORT_GRACE_MS = 50;
export const NATIVE_TASK_STATUS_HOVER_INTENT_MS = 500;
export const NATIVE_TASK_STATUS_POINTER_LEAVE_GRACE_MS = 150;
export const NATIVE_TASK_STATUS_HOVER_COOLDOWN_MS = 300;
export const NATIVE_TASK_STATUS_COMPLETION_DWELL_MS = 8_000;
export const NATIVE_TASK_STATUS_ERROR_DWELL_MS = 12_000;
export const NATIVE_TASK_STATUS_SMART_SUPPRESSION_DWELL_MS = 5_000;
export const NATIVE_TASK_STATUS_EXPANDED_MIN_DWELL_MS = 1_000;
export const NATIVE_TASK_STATUS_COMPACT_CURRENT_MIN_DWELL_MS = 1_200;
export const NATIVE_TASK_STATUS_UNREAD_TERMINAL_TTL_MS = 4 * 60 * 60 * 1_000;
export const NATIVE_TASK_STATUS_WINDOW_INTERACTION = Object.freeze({
  resizable: true,
  movable: true,
  minWidth: MINIMUM_TASK_STATUS_WIDTH,
  maxWidth: MAXIMUM_TASK_STATUS_WIDTH,
  minHeight: 46,
  focusable: false,
  acceptFirstMouse: true
});

export interface NativeTaskStatusPoint {
  readonly x: number;
  readonly y: number;
}

export interface NativeTaskStatusWindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type NativeTaskStatusWindowRetirementReason =
  "host-inactive" | "surface-closed" | "display-removed" | "document-load-failed" | "disposed";

export interface NativeTaskStatusWindow {
  readonly isDestroyed: () => boolean;
  readonly setBounds: (bounds: NativeTaskStatusWindowBounds) => void;
  readonly loadDocument: (document: string) => Promise<void>;
  readonly showInactive: () => void;
  readonly destroy: (reason?: NativeTaskStatusWindowRetirementReason) => void;
  readonly onClosed: (listener: () => void) => void;
  readonly onWillNavigate: (listener: (url: string) => void) => void;
  readonly onBoundsChanged: (listener: (bounds: NativeTaskStatusWindowBounds) => void) => void;
  readonly denyNewWindows: () => void;
}

export interface MacNativeTaskStatusHostOptions {
  readonly supported: boolean;
  readonly getDisplays: () => readonly DesktopNativeTaskStatusDisplay[];
  readonly createWindow: (bounds: NativeTaskStatusWindowBounds) => NativeTaskStatusWindow;
  readonly onAction: (action: DesktopNativeTaskStatusAction) => unknown;
  readonly onNewTask: () => void;
  readonly onOpenSettings: () => void;
  readonly onToggleSounds: () => void | Promise<void>;
  readonly playSound: (sound: DesktopNativeTaskStatusSettings["sounds"]["sounds"][DesktopNativeTaskStatusSoundEvent]) => void | Promise<void>;
  readonly getCursorPoint?: () => NativeTaskStatusPoint;
  readonly getVisibleSessionIds?: () => readonly string[];
  readonly getLayoutPreferences?: () => readonly DesktopNativeTaskStatusLayoutPreference[];
  readonly onLayoutPreference?: (preference: DesktopNativeTaskStatusLayoutPreference) => void | Promise<void>;
  readonly now?: () => number;
  readonly setTimer?: (listener: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

export interface MacNativeTaskStatusHost {
  readonly acknowledgeFocus: (sessionId: string, token: string) => void;
  readonly finishCompletion: (sessionId: string, token: string, accepted: boolean) => void;
  readonly focusSession: (sessionId: string, token: string) => void;
  readonly setSettings: (settings: DesktopNativeTaskStatusSettings) => void;
  readonly setApplicationFocused: (focused: boolean) => void;
  readonly publish: (snapshot: DesktopNativeTaskStatusSnapshot) => void;
  readonly publishGroups: (groups: readonly NativeTaskStatusGroup[]) => boolean;
  readonly clearProjection: () => void;
  readonly refreshDisplays: () => void;
  readonly refreshVisibility: () => void;
  readonly surface: () => DesktopNativeTaskStatusSurface | undefined;
  readonly dispose: () => void;
}

interface HostedWindow {
  readonly displayId: number;
  readonly window: NativeTaskStatusWindow;
  display: DesktopNativeTaskStatusDisplay;
  displayIndex: number;
  bounds: NativeTaskStatusWindowBounds;
  renderToken: number;
  loadedManualDocument?: string;
  ready?: boolean;
  loadFailure?: { readonly timer: unknown };
  retiring: boolean;
}

export function createMacNativeTaskStatusHost(options: MacNativeTaskStatusHostOptions): MacNativeTaskStatusHost {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((listener: () => void, delayMs: number): unknown => setTimeout(listener, delayMs));
  const clearTimer = options.clearTimer ?? ((timer: unknown): void => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const cancelLoadFailure = (entry: HostedWindow): void => {
    if (entry.loadFailure === undefined) return;
    clearTimer(entry.loadFailure.timer);
    entry.loadFailure = undefined;
  };
  let settings: DesktopNativeTaskStatusSettings | undefined;
  let snapshot: DesktopNativeTaskStatusSnapshot | undefined;
  const groups = new Map<string, { row: NativeStatusRow; until: number | undefined; alert?: { at: number; mentioned: boolean } }>();
  let lastIncomingSnapshot: DesktopNativeTaskStatusSnapshot | undefined;
  const localDismissedSessions = new Map<string, string>();
  const pendingCompletions = new Map<string, string>();
  let selectedCompletion: { readonly sessionId: string; readonly token: string } | undefined;
  const handoffFocusTokens = new Map<string, { readonly previous: string; readonly current: string }>();
  const remoteTracker = new NativeRemoteTaskTracker();
  let passiveRemoteSessions: ReadonlySet<string> = new Set();
  const handoffPassiveSessions = new Map<string, DesktopNativeTaskStatusPhase>();
  let manualExpandedDisplayId: number | undefined;
  let disposed = false;
  let observedSnapshot = false;
  let terminalTimer: unknown;
  let terminalTimerAt: number | undefined;
  let terminalTimerArmed = false;
  let smartTimer: unknown;
  let smartTimerAt: number | undefined;
  let smartTimerArmed = false;
  let compactCurrentSessionId: string | undefined;
  let compactCurrentUntil: number | undefined;
  let compactTimer: unknown;
  let compactTimerAt: number | undefined;
  let compactTimerArmed = false;
  let recoveryTimer: unknown;
  let recoveryTimerAt: number | undefined;
  let recoveryTimerArmed = false;
  let applicationFocused = false;
  let pointerTimer: unknown;
  let pointerTimerArmed = false;
  let hoveredDisplayId: number | undefined;
  let hoveredSince: number | undefined;
  let pointerLeftSince: number | undefined;
  let hoverCooldownUntil = 0;
  let waitForPointerExit = false;
  let manualExpandedAt: number | undefined;
  let layoutPreferences = Object.freeze([
    ...(options.getLayoutPreferences?.() ?? [])
  ]) as readonly DesktopNativeTaskStatusLayoutPreference[];
  let layoutWriteGeneration = 0;
  const hosted = new Map<number, HostedWindow>();
  const recoveryAtByDisplay = new Map<number, number>();
  const recentWindowFailures = new Map<number, { readonly at: number; readonly count: number }>();
  const soundCooldownUntil = new Map<DesktopNativeTaskStatusSoundEvent, number>();
  const terminalRevealUntil = new Map<string, number>();
  const terminalObservedAt = new Map<string, number>();
  const smartSuppressions = new Map<string, { readonly identity: string; readonly until: number }>();

  const resetProjectionHistory = (): void => {
    pendingCompletions.clear();
    selectedCompletion = undefined;
    remoteTracker.reset();
    passiveRemoteSessions = new Set();
    handoffPassiveSessions.clear();
    localDismissedSessions.clear();
    handoffFocusTokens.clear();
    manualExpandedDisplayId = undefined;
    manualExpandedAt = undefined;
    smartSuppressions.clear();
    compactCurrentSessionId = undefined;
    compactCurrentUntil = undefined;
    terminalRevealUntil.clear();
    terminalObservedAt.clear();
  };

  const playConfiguredSound = (event: DesktopNativeTaskStatusSoundEvent): void => {
    if (settings?.sounds.enabled !== true) return;
    const sound = settings.sounds.sounds[event];
    if (isSilentDesktopNativeTaskStatusSound(sound)) return;
    const at = now();
    if ((soundCooldownUntil.get(event) ?? 0) > at) return;
    soundCooldownUntil.set(event, at + soundCooldown(event));
    void Promise.resolve(options.playSound(sound)).catch(() => undefined);
  };

  const cancelTerminalTimer = (): void => {
    if (!terminalTimerArmed) return;
    clearTimer(terminalTimer);
    terminalTimer = undefined;
    terminalTimerAt = undefined;
    terminalTimerArmed = false;
  };

  const cancelPointerTimer = (): void => {
    if (!pointerTimerArmed) return;
    clearTimer(pointerTimer);
    pointerTimer = undefined;
    pointerTimerArmed = false;
  };

  const cancelSmartTimer = (): void => {
    if (!smartTimerArmed) return;
    clearTimer(smartTimer);
    smartTimer = undefined;
    smartTimerAt = undefined;
    smartTimerArmed = false;
  };

  const cancelCompactTimer = (): void => {
    if (!compactTimerArmed) return;
    clearTimer(compactTimer);
    compactTimer = undefined;
    compactTimerAt = undefined;
    compactTimerArmed = false;
  };

  const cancelRecoveryTimer = (): void => {
    if (!recoveryTimerArmed) return;
    clearTimer(recoveryTimer);
    recoveryTimer = undefined;
    recoveryTimerAt = undefined;
    recoveryTimerArmed = false;
  };

  const syncRecoveryTimer = (): void => {
    const deadline = Math.min(...recoveryAtByDisplay.values());
    if (!Number.isFinite(deadline) || disposed || settings?.enabled !== true) {
      cancelRecoveryTimer();
      return;
    }
    if (recoveryTimerArmed && recoveryTimerAt === deadline) return;
    cancelRecoveryTimer();
    recoveryTimerAt = deadline;
    recoveryTimerArmed = true;
    recoveryTimer = setTimer(() => {
      recoveryTimer = undefined;
      recoveryTimerAt = undefined;
      recoveryTimerArmed = false;
      render();
    }, Math.max(0, deadline - now()));
  };

  const currentSurface = (startDwell = false): {
    readonly surface: DesktopNativeTaskStatusSurface | undefined;
    readonly terminalDeadline?: number;
    readonly smartDeadline?: number;
    readonly compactDeadline?: number;
  } => {
    if (snapshot === undefined) return { surface: undefined };
    const at = now();
    const manualExpanded = manualExpandedDisplayId !== undefined;
    const unexpiredSessions: NativeStatusRow[] = snapshot.sessions.filter((session) => {
      if (pendingCompletions.get(session.sessionId) === remoteEntryToken(session)) return false;
      if (session.remote || !isTerminalPhase(session.phase)) return true;
      const observedAt = terminalObservedAt.get(transientKey(session.sessionId, session.phase));
      return observedAt === undefined || observedAt + NATIVE_TASK_STATUS_UNREAD_TERMINAL_TTL_MS > at;
    });
    for (const { row } of groups.values()) unexpiredSessions.push(row);
    const visibleSessionIds = applicationFocused
      ? new Set(options.getVisibleSessionIds?.() ?? [])
      : new Set<string>();
    const suppressibleSessions = unexpiredSessions.filter((session) =>
      visibleSessionIds.has(session.sessionId) && session.phase === "interaction" && session.permission === undefined
    );
    const suppressibleById = new Map(suppressibleSessions.map((session) => [session.sessionId, session]));
    for (const [sessionId] of smartSuppressions) if (!suppressibleById.has(sessionId)) smartSuppressions.delete(sessionId);
    if (startDwell) {
      for (const session of suppressibleSessions) {
        const identity = smartSuppressionIdentity(snapshot.ownerId, session);
        if (smartSuppressions.get(session.sessionId)?.identity !== identity) {
          smartSuppressions.set(session.sessionId, {
            identity,
            until: at + NATIVE_TASK_STATUS_SMART_SUPPRESSION_DWELL_MS
          });
        }
      }
    }
    let smartDeadline: number | undefined;
    const smartExpiredSessionIds = new Set<string>();
    for (const [sessionId, suppression] of smartSuppressions) {
      if (suppression.until <= at) {
        if (!manualExpanded) smartExpiredSessionIds.add(sessionId);
      } else if (smartDeadline === undefined || suppression.until < smartDeadline) {
        smartDeadline = suppression.until;
      }
    }
    const retainedSessions = unexpiredSessions.filter((session) =>
      !smartExpiredSessionIds.has(session.sessionId)
    );
    const activeSessions = retainedSessions.filter((session) => {
      if (manualExpanded) return true;
      if (!isTerminalPhase(session.phase)) return true;
      const key = transientKey(session.sessionId, session.phase);
      const deadline = session.groupChat ? groups.get(session.sessionId)?.until : terminalRevealUntil.get(key);
      return deadline === undefined || deadline > at;
    });
    const retainedSnapshot = {
      ...snapshot,
      sessions: Object.freeze(retainedSessions)
    };
    const retainedSurface = projectDesktopNativeTaskStatusSurface(retainedSnapshot, { manualExpanded, passiveSessionIds: passiveRemoteSessions });
    const activeSnapshot = {
      ...snapshot,
      sessions: Object.freeze(activeSessions)
    };
    let surface = projectDesktopNativeTaskStatusSurface(activeSnapshot, { manualExpanded, passiveSessionIds: passiveRemoteSessions });
    if (!manualExpanded && surface.policy !== "blocking" &&
      retainedSessions.some((session) => isTerminalPhase(session.phase)) &&
      !activeSessions.some((session) => isTerminalPhase(session.phase))) {
      surface = projectDesktopNativeTaskStatusSurface(retainedSnapshot, { suppressTransient: true, passiveSessionIds: passiveRemoteSessions });
    } else {
      surface = Object.freeze({
        ...surface,
        sessions: retainedSurface.sessions,
        counts: retainedSurface.counts
      });
    }
    if (surface.mode === "closed") {
      surface = Object.freeze({
        ...surface,
        mode: manualExpanded ? "expanded" : "compact",
        policy: manualExpanded ? "manual" : "peek"
      });
    }
    if (!manualExpanded && surface.policy === "blocking" && surface.current !== undefined &&
      suppressibleById.has(surface.current.sessionId) && !smartExpiredSessionIds.has(surface.current.sessionId)) {
      surface = Object.freeze({ ...surface, mode: "compact" });
    } else if (!manualExpanded && surface.policy === "transient" && surface.current !== undefined &&
      visibleSessionIds.has(surface.current.sessionId)) {
      surface = Object.freeze({ ...surface, mode: "compact" });
    }
    let terminalDeadline: number | undefined;
    if (selectedCompletion !== undefined) {
      const choice = selectedCompletion;
      const selected = surface.sessions.find(session => session.sessionId === choice.sessionId
        && isTerminalPhase(session.phase) && remoteEntryToken(session) === choice.token);
      if (selected === undefined) selectedCompletion = undefined;
      else surface = Object.freeze({ ...surface, current: selected });
    }
    if (surface.policy === "transient" && surface.current !== undefined) {
      const key = transientKey(surface.current.sessionId, surface.current.phase);
      const group = groups.get(surface.current.sessionId);
      let revealDeadline = group ? group.until : terminalRevealUntil.get(key);
      if (revealDeadline === undefined && startDwell) {
        revealDeadline = at + (group ? 5_000 : terminalDwell(surface.current.phase));
        if (group) group.until = revealDeadline;
        else terminalRevealUntil.set(key, revealDeadline);
      }
      if (revealDeadline !== undefined && revealDeadline > at) terminalDeadline = revealDeadline;
    }
    for (const session of retainedSessions) {
      if (!isTerminalPhase(session.phase)) continue;
      const observedAt = terminalObservedAt.get(transientKey(session.sessionId, session.phase));
      if (observedAt === undefined) continue;
      const ttlDeadline = observedAt + NATIVE_TASK_STATUS_UNREAD_TERMINAL_TTL_MS;
      if (ttlDeadline > at && (terminalDeadline === undefined || ttlDeadline < terminalDeadline)) {
        terminalDeadline = ttlDeadline;
      }
    }
    let compactDeadline: number | undefined;
    if (!manualExpanded && surface.mode === "compact" && surface.policy === "peek") {
      const candidate = surface.current;
      if (candidate?.phase === "running") {
        const previous = compactCurrentSessionId === undefined
          ? undefined
          : surface.sessions.find((session) => session.sessionId === compactCurrentSessionId && session.phase === "running");
        if (previous !== undefined && previous.sessionId !== candidate.sessionId &&
          compactCurrentUntil !== undefined && compactCurrentUntil > at) {
          surface = Object.freeze({
            ...surface,
            current: previous,
            sessions: Object.freeze([
              previous,
              ...surface.sessions.filter((session) => session.sessionId !== previous.sessionId)
            ])
          });
          compactDeadline = compactCurrentUntil;
        } else if (startDwell && compactCurrentSessionId !== candidate.sessionId) {
          compactCurrentSessionId = candidate.sessionId;
          compactCurrentUntil = at + NATIVE_TASK_STATUS_COMPACT_CURRENT_MIN_DWELL_MS;
        }
      } else if (startDwell) {
        compactCurrentSessionId = candidate?.sessionId;
        compactCurrentUntil = undefined;
      }
    }
    return {
      surface,
      ...(terminalDeadline === undefined ? {} : { terminalDeadline }),
      ...(smartDeadline === undefined ? {} : { smartDeadline }),
      ...(compactDeadline === undefined ? {} : { compactDeadline })
    };
  };

  const syncTerminalTimer = (deadline: number | undefined): void => {
    if (deadline === undefined) {
      cancelTerminalTimer();
      return;
    }
    if (terminalTimerArmed && terminalTimerAt === deadline) return;
    cancelTerminalTimer();
    terminalTimerAt = deadline;
    terminalTimerArmed = true;
    terminalTimer = setTimer(() => {
      terminalTimer = undefined;
      terminalTimerAt = undefined;
      terminalTimerArmed = false;
      render();
    }, Math.max(0, deadline - now()));
  };

  const syncSmartTimer = (deadline: number | undefined): void => {
    if (deadline === undefined) {
      cancelSmartTimer();
      return;
    }
    if (smartTimerArmed && smartTimerAt === deadline) return;
    cancelSmartTimer();
    smartTimerAt = deadline;
    smartTimerArmed = true;
    smartTimer = setTimer(() => {
      smartTimer = undefined;
      smartTimerAt = undefined;
      smartTimerArmed = false;
      render();
    }, Math.max(0, deadline - now()));
  };

  const syncCompactTimer = (deadline: number | undefined): void => {
    if (deadline === undefined) {
      cancelCompactTimer();
      return;
    }
    if (compactTimerArmed && compactTimerAt === deadline) return;
    cancelCompactTimer();
    compactTimerAt = deadline;
    compactTimerArmed = true;
    compactTimer = setTimer(() => {
      compactTimer = undefined;
      compactTimerAt = undefined;
      compactTimerArmed = false;
      render();
    }, Math.max(0, deadline - now()));
  };

  const syncPointerTimer = (): void => {
    if (options.getCursorPoint === undefined || disposed || hosted.size === 0 || settings?.enabled !== true) {
      cancelPointerTimer();
      return;
    }
    if (pointerTimerArmed) return;
    pointerTimerArmed = true;
    pointerTimer = setTimer(() => {
      pointerTimer = undefined;
      pointerTimerArmed = false;
      trackPointer();
    }, TASK_STATUS_POINTER_POLL_MS);
  };

  const trackPointer = (): void => {
    if (disposed || options.getCursorPoint === undefined || hosted.size === 0) {
      cancelPointerTimer();
      return;
    }
    const at = now();
    const point = options.getCursorPoint();
    const hovered = [...hosted.values()].find((entry) => pointInsideBounds(point, entry.bounds));
    const surface = currentSurface().surface;
    const wasPointerInside = hoveredDisplayId !== undefined;
    if (hovered !== undefined) {
      pointerLeftSince = undefined;
      if (waitForPointerExit) {
        hoveredDisplayId = undefined;
        hoveredSince = undefined;
      } else if (manualExpandedDisplayId !== undefined) {
        hoveredDisplayId = hovered.displayId;
        hoveredSince = undefined;
        if (manualExpandedDisplayId !== hovered.displayId) {
          manualExpandedDisplayId = hovered.displayId;
          manualExpandedAt = at;
          render();
          return;
        }
      } else if (surface?.policy === "peek" && at >= hoverCooldownUntil) {
        if (hoveredDisplayId !== hovered.displayId || hoveredSince === undefined) {
          hoveredDisplayId = hovered.displayId;
          hoveredSince = at;
        } else if (at - hoveredSince >= NATIVE_TASK_STATUS_HOVER_INTENT_MS) {
          manualExpandedDisplayId = hovered.displayId;
          manualExpandedAt = at;
          hoveredSince = undefined;
          render();
          return;
        }
      } else {
        hoveredDisplayId = hovered.displayId;
        hoveredSince = undefined;
      }
    } else {
      hoveredDisplayId = undefined;
      hoveredSince = undefined;
      waitForPointerExit = false;
      if (wasPointerInside) hoverCooldownUntil = at + NATIVE_TASK_STATUS_HOVER_COOLDOWN_MS;
      if (manualExpandedDisplayId !== undefined) {
        pointerLeftSince ??= at;
        const collapseAt = Math.max(
          pointerLeftSince + NATIVE_TASK_STATUS_POINTER_LEAVE_GRACE_MS,
          (manualExpandedAt ?? at) + NATIVE_TASK_STATUS_EXPANDED_MIN_DWELL_MS
        );
        if (at >= collapseAt) {
          manualExpandedDisplayId = undefined;
          manualExpandedAt = undefined;
          pointerLeftSince = undefined;
          render();
          return;
        }
      } else {
        pointerLeftSince = undefined;
      }
    }
    syncPointerTimer();
  };

  const destroyWindows = (reason: NativeTaskStatusWindowRetirementReason): void => {
    cancelPointerTimer();
    cancelRecoveryTimer();
    recoveryAtByDisplay.clear();
    recentWindowFailures.clear();
    for (const entry of hosted.values()) {
      cancelLoadFailure(entry);
      entry.retiring = true;
      if (!entry.window.isDestroyed()) entry.window.destroy(reason);
    }
    hosted.clear();
    hoveredDisplayId = undefined;
    hoveredSince = undefined;
    pointerLeftSince = undefined;
    hoverCooldownUntil = 0;
    waitForPointerExit = false;
    manualExpandedAt = undefined;
  };

  const handleNavigation = (displayId: number, rawUrl: string): void => {
    if (disposed || snapshot === undefined || !rawUrl.startsWith(ACTION_SCHEME)) return;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return;
    }
    if (url.protocol !== ACTION_SCHEME) return;
    if (url.hostname === "toggle") {
      const surface = surfaceForDisplay(currentSurface().surface, manualExpandedDisplayId, displayId);
      if (surface === undefined || surface.mode === "closed") return;
      if (surface.policy === "manual") {
        manualExpandedDisplayId = undefined;
        manualExpandedAt = undefined;
        hoverCooldownUntil = now() + NATIVE_TASK_STATUS_HOVER_COOLDOWN_MS;
        waitForPointerExit = true;
      } else {
        manualExpandedDisplayId = displayId;
        manualExpandedAt = now();
      }
      playConfiguredSound("select");
      render();
      return;
    }
    if (url.hostname === "settings") {
      playConfiguredSound("select");
      options.onOpenSettings();
      return;
    }
    if (url.hostname === "new-task") {
      playConfiguredSound("select");
      options.onNewTask();
      return;
    }
    if (url.hostname === "toggle-sounds") {
      playConfiguredSound("select");
      void Promise.resolve(options.onToggleSounds()).catch(() => undefined);
      return;
    }
    const sessionId = url.searchParams.get("sessionId");
    if (sessionId === null) return;
    const group = groups.get(sessionId);
    if (group) {
      if (url.hostname !== "focus" || url.searchParams.get("token") !== remoteEntryToken(group.row)) return;
      manualExpandedDisplayId = undefined;
      manualExpandedAt = undefined;
      hoverCooldownUntil = now() + NATIVE_TASK_STATUS_HOVER_COOLDOWN_MS;
      waitForPointerExit = true;
      group.until = 0;
      render();
      options.onAction({ kind: "focus", sessionId, entryToken: remoteEntryToken(group.row) });
      return;
    }
    const session = snapshot.sessions.find((candidate) => candidate.sessionId === sessionId);
    if (session === undefined) return;
    if (url.hostname === "completion" || url.hostname === "completion-prev" || url.hostname === "completion-next") {
      const token = url.searchParams.get("token");
      if (!isTerminalPhase(session.phase) || token !== remoteEntryToken(session)) return;
      if (url.hostname !== "completion") {
        const entries = currentSurface().surface?.sessions.filter(value => !value.groupChat && isTerminalPhase(value.phase)) ?? [];
        const index = entries.findIndex(value => value.sessionId === sessionId);
        if (index < 0 || entries.length < 2) return;
        const next = entries[(index + (url.hostname === "completion-next" ? 1 : entries.length - 1)) % entries.length]!;
        selectedCompletion = { sessionId: next.sessionId, token: remoteEntryToken(next) }; render(); return;
      }
      const action = url.searchParams.get("action");
      if (action !== "archive" && action !== "markRead" || action === "archive" && session.remote?.companion) return;
      if (pendingCompletions.has(sessionId)) return;
      pendingCompletions.set(sessionId, token);
      selectedCompletion = undefined;
      if (options.onAction({ kind: "completion", action, sessionId, entryToken: token }) === false) pendingCompletions.delete(sessionId);
      render(); return;
    }
    if (url.hostname === "focus") {
      const token = url.searchParams.get("token") ?? undefined;
      if (token !== focusEntryToken(session)) return;
      playConfiguredSound("select");
      options.onAction({ kind: "focus", sessionId, ...(token === undefined ? {} : { entryToken: token }) });
      return;
    }
    if (url.hostname !== "permission" || session.permission === undefined) return;
    const interactionId = url.searchParams.get("interactionId");
    const generation = url.searchParams.get("generation");
    const decision = parseDecision(url.searchParams.get("decision"));
    if (interactionId !== session.permission.interactionId || generation !== session.permission.generation ||
      decision === undefined || !nativeTaskStatusPermissionDecisionAllowed(session, decision)) return;
    playConfiguredSound("select");
    options.onAction({ kind: "permission", sessionId, interactionId, generation, decision });
  };

  const handleWindowBoundsChanged = (
    entry: HostedWindow,
    next: NativeTaskStatusWindowBounds
  ): void => {
    if (disposed || entry.window.isDestroyed() || settings === undefined) return;
    if (sameWindowBounds(entry.bounds, next)) return;
    const surface = surfaceForDisplay(currentSurface().surface, manualExpandedDisplayId, entry.displayId);
    if (surface === undefined) return;
    const horizontalChanged = Math.round(next.x) !== entry.bounds.x || Math.round(next.width) !== entry.bounds.width;
    const normalized = normalizedWindowBounds(entry.display, next, surface, settings.layout);
    entry.bounds = normalized;
    entry.window.setBounds(normalized);
    if (!horizontalChanged) return;
    const existing = resolveDesktopNativeTaskStatusLayoutPreference(
      layoutPreferences,
      entry.display,
      entry.displayIndex
    );
    const preference = layoutPreferenceFromBounds(
      entry.display,
      entry.displayIndex,
      normalized,
      surface.mode,
      settings.layout,
      existing
    );
    const previousPreferences = layoutPreferences;
    layoutPreferences = Object.freeze(existing === undefined
      ? [...layoutPreferences, preference]
      : layoutPreferences.map((candidate) => candidate === existing ? preference : candidate));
    if (options.onLayoutPreference !== undefined) {
      const generation = ++layoutWriteGeneration;
      const restore = (): void => {
        if (disposed || generation !== layoutWriteGeneration) return;
        layoutPreferences = Object.freeze([...(options.getLayoutPreferences?.() ?? previousPreferences)]);
        render();
      };
      try {
        const write = options.onLayoutPreference(preference);
        void Promise.resolve(write).then(() => {
          if (disposed || generation !== layoutWriteGeneration) return;
          layoutPreferences = Object.freeze([...(options.getLayoutPreferences?.() ?? layoutPreferences)]);
          render();
        }).catch(restore);
      } catch {
        restore();
      }
    }
  };

  const render = (): void => {
    if (disposed || !options.supported || settings?.enabled !== true || snapshot === undefined) {
      cancelTerminalTimer();
      cancelSmartTimer();
      cancelCompactTimer();
      destroyWindows("host-inactive");
      return;
    }
    const allDisplays = options.getDisplays();
    const displays = selectedDisplays(allDisplays, settings.display);
    if (manualExpandedDisplayId !== undefined && !displays.some((display) => display.id === manualExpandedDisplayId)) {
      manualExpandedDisplayId = undefined;
      manualExpandedAt = undefined;
    }
    const resolved = currentSurface(true);
    const surface = resolved.surface;
    syncTerminalTimer(resolved.terminalDeadline);
    syncSmartTimer(resolved.smartDeadline);
    syncCompactTimer(resolved.compactDeadline);
    if (surface === undefined || surface.mode === "closed") {
      destroyWindows("surface-closed");
      return;
    }
    const selectedIds = new Set(displays.map((display) => display.id));
    for (const displayId of recoveryAtByDisplay.keys()) {
      if (!selectedIds.has(displayId)) recoveryAtByDisplay.delete(displayId);
    }
    for (const [displayId, entry] of hosted) {
      if (selectedIds.has(displayId)) continue;
      entry.retiring = true;
      if (!entry.window.isDestroyed()) entry.window.destroy("display-removed");
      hosted.delete(displayId);
    }
    for (const display of displays) {
      const recoveryAt = recoveryAtByDisplay.get(display.id);
      if (recoveryAt !== undefined && recoveryAt > now()) continue;
      recoveryAtByDisplay.delete(display.id);
      const displaySurface = surfaceForDisplay(surface, manualExpandedDisplayId, display.id);
      if (displaySurface === undefined) continue;
      const document = renderNativeTaskStatusDocument(displaySurface, settings, snapshot.locale);
      const displayIndex = Math.max(0, allDisplays.findIndex((candidate) => candidate.id === display.id));
      const preference = resolveDesktopNativeTaskStatusLayoutPreference(
        layoutPreferences,
        display,
        displayIndex
      );
      const bounds = windowBounds(display, displaySurface, settings.layout, preference);
      let entry = hosted.get(display.id);
      if (entry === undefined || entry.window.isDestroyed()) {
        const window = options.createWindow(bounds);
        entry = { displayId: display.id, display, displayIndex, window, bounds, renderToken: 0, retiring: false };
        hosted.set(display.id, entry);
        const target = entry;
        window.onWillNavigate((url) => {
          if (hosted.get(display.id) === target && !target.retiring && !window.isDestroyed()) handleNavigation(display.id, url);
        });
        window.onBoundsChanged((next) => handleWindowBoundsChanged(target, next));
        window.denyNewWindows();
        window.onClosed(() => {
          cancelLoadFailure(target);
          if (hosted.get(display.id)?.window !== window) return;
          hosted.delete(display.id);
          if (target.retiring || disposed || settings?.enabled !== true) return;
          const at = now();
          const previous = recentWindowFailures.get(display.id);
          const count = previous !== undefined && at - previous.at < TASK_STATUS_WINDOW_RECOVERY_RESET_MS
            ? Math.min(previous.count + 1, 8) : 1;
          recentWindowFailures.set(display.id, { at, count });
          recoveryAtByDisplay.set(display.id, at + Math.min(
            TASK_STATUS_WINDOW_RECOVERY_MAX_MS,
            TASK_STATUS_WINDOW_RECOVERY_MIN_MS * 2 ** (count - 1)
          ));
          syncRecoveryTimer();
        });
      } else {
        entry.display = display;
        entry.displayIndex = displayIndex;
        entry.bounds = bounds;
        entry.window.setBounds(bounds);
      }
      // Reloading an unchanged manual list resets the user's scroll position.
      // A replacement in flight must invalidate the previous document immediately.
      const manualList = displaySurface.policy === "manual" && displaySurface.sessions.length > 0;
      if (manualList && entry.loadedManualDocument === document) continue;
      entry.loadedManualDocument = undefined;
      cancelLoadFailure(entry);
      entry.renderToken += 1;
      const renderToken = entry.renderToken;
      const target = entry;
      void entry.window.loadDocument(document).then(() => {
        if (disposed || hosted.get(display.id) !== target || target.renderToken !== renderToken ||
          target.window.isDestroyed()) return;
        if (manualList) target.loadedManualDocument = document;
        target.window.showInactive();
        target.ready = true;
      }).catch((error: unknown) => {
        const current = (): boolean => !disposed && hosted.get(display.id) === target &&
          target.renderToken === renderToken && !target.window.isDestroyed();
        if (!current()) return;
        const retire = (): void => { if (current()) target.window.destroy("document-load-failed"); };
        if (error !== null && typeof error === "object" && "code" in error && error.code === "ERR_ABORTED") {
          // Electron can reject a cancelled load before delivering the owned
          // action navigation. A new render must actually take ownership;
          // otherwise this same failed document is still retired within bounds.
          target.loadFailure = { timer: setTimer(() => {
            if (!current()) return;
            target.loadFailure = undefined;
            retire();
          }, TASK_STATUS_NAVIGATION_ABORT_GRACE_MS) };
        } else retire();
      });
    }
    syncPointerTimer();
    syncRecoveryTimer();
  };

  return Object.freeze({
    setSettings: (next: DesktopNativeTaskStatusSettings) => {
      settings = next;
      if (!next.enabled) {
        groups.clear();
        manualExpandedDisplayId = undefined;
        manualExpandedAt = undefined;
      }
      render();
    },
    setApplicationFocused: (focused: boolean) => {
      if (applicationFocused === focused) return;
      applicationFocused = focused;
      render();
    },
    clearProjection: () => {
      groups.clear();
      snapshot = undefined;
      lastIncomingSnapshot = undefined;
      observedSnapshot = false;
      resetProjectionHistory();
      render();
    },
    publishGroups: (next: readonly NativeTaskStatusGroup[]) => {
      if (disposed || !options.supported || !settings?.enabled || !snapshot) return false;
      const available = [...hosted.values()].some(entry => entry.ready && !entry.retiring && !entry.window.isDestroyed());
      const at = now();
      const present = new Set(next.map(item => item.id));
      let changed = false;
      for (const id of groups.keys()) if (!present.has(id)) { groups.delete(id); changed = true; }
      for (const item of next) {
        const previous = groups.get(item.id);
        const row: NativeStatusRow = { sessionId: item.id, phase: "completed", title: item.title, detail: item.detail,
          updatedAt: item.updatedAt, completionIdentity: item.token, activityLines: [], groupChat: item };
        let alert = previous?.alert;
        let until = previous ? previous.until : 0;
        if (available && item.reveal && (!alert || at - alert.at >= 30_000 || item.mentioned && !alert.mentioned)) {
          alert = { at, mentioned: item.mentioned };
          if (until !== undefined && until <= at && hoveredDisplayId === undefined && manualExpandedDisplayId === undefined) until = undefined;
        }
        if (!previous || previous.until !== until || JSON.stringify(previous.row.groupChat) !== JSON.stringify(item)) changed = true;
        groups.set(item.id, { row, until, ...(alert ? { alert } : {}) });
      }
      if (changed) render();
      return available;
    },
    publish: (next: DesktopNativeTaskStatusSnapshot) => {
      if (disposed || !options.supported || !isNewerNativeTaskStatusSnapshot(snapshot, next)) return;
      const previous = lastIncomingSnapshot ?? snapshot;
      const displayedIds = new Set(snapshot?.sessions.map(session => session.sessionId));
      lastIncomingSnapshot = next;
      if (previous?.ownerId !== next.ownerId) { groups.clear(); resetProjectionHistory(); }
      const nextTerminalKeys = new Set(next.sessions
        .filter((session) => isTerminalPhase(session.phase))
        .map((session) => transientKey(session.sessionId, session.phase)));
      for (const key of terminalRevealUntil.keys()) if (!nextTerminalKeys.has(key)) terminalRevealUntil.delete(key);
      for (const key of terminalObservedAt.keys()) if (!nextTerminalKeys.has(key)) terminalObservedAt.delete(key);
      const observedAt = now();
      for (const key of nextTerminalKeys) if (!terminalObservedAt.has(key)) terminalObservedAt.set(key, observedAt);
      const remote = remoteTracker.observe(next.sessions);
      const previousById = new Map(previous?.sessions.map(session => [session.sessionId, session]));
      const present = new Set(next.sessions.map(session => session.sessionId));
      for (const key of handoffPassiveSessions.keys()) if (!present.has(key)) handoffPassiveSessions.delete(key);
      for (const session of next.sessions) {
        const old = previousById.get(session.sessionId);
        if (!session.remote && old?.remote && old.phase === session.phase && old.updatedAt === session.updatedAt) {
          handoffFocusTokens.set(session.sessionId, { previous: remoteEntryToken(old), current: remoteEntryToken(session) });
          if (!displayedIds.has(session.sessionId)) localDismissedSessions.set(session.sessionId, remoteEntryToken(session));
        }
        const handoff = handoffFocusTokens.get(session.sessionId);
        if (handoff?.current !== remoteEntryToken(session)) handoffFocusTokens.delete(session.sessionId);
        if (!session.remote && old?.remote && old.phase === session.phase && passiveRemoteSessions.has(session.sessionId)) handoffPassiveSessions.set(session.sessionId, session.phase);
        if (handoffPassiveSessions.get(session.sessionId) !== session.phase) handoffPassiveSessions.delete(session.sessionId);
      }
      passiveRemoteSessions = new Set([...remote.passive, ...handoffPassiveSessions.keys()]);
      for (const key of localDismissedSessions.keys()) if (!present.has(key)) localDismissedSessions.delete(key);
      for (const key of handoffFocusTokens.keys()) if (!present.has(key)) handoffFocusTokens.delete(key);
      snapshot = { ...next, sessions: next.sessions.filter(session => !remote.dismissed.has(session.sessionId)
        && localDismissedSessions.get(session.sessionId) !== remoteEntryToken(session)) };
      if (observedSnapshot && settings?.enabled === true) {
        const event = highestSoundEvent(previous, next, remote.events.map(event => event.phase));
        if (event !== undefined) playConfiguredSound(event);
      }
      observedSnapshot = true;
      for (const [id, token] of pendingCompletions) {
        const current = next.sessions.find(session => session.sessionId === id);
        if (current === undefined || remoteEntryToken(current) !== token) pendingCompletions.delete(id);
      }
      render();
    },
    finishCompletion: (sessionId: string, token: string, accepted: boolean) => {
      if (pendingCompletions.get(sessionId) !== token) return;
      pendingCompletions.delete(sessionId);
      const current = snapshot?.sessions.find(session => session.sessionId === sessionId);
      if (accepted && current && remoteEntryToken(current) === token && snapshot) {
        if (current.remote) remoteTracker.dismiss(current, token);
        else localDismissedSessions.set(sessionId, token);
        snapshot = { ...snapshot, sessions: snapshot.sessions.filter(session => session.sessionId !== sessionId) };
      }
      render();
    },
    acknowledgeFocus: (sessionId: string, token: string) => {
      const session = snapshot?.sessions.find(value => value.sessionId === sessionId);
      if (!session || !snapshot || !isTerminalPhase(session.phase)) return;
      const currentToken = remoteEntryToken(session), handoff = handoffFocusTokens.get(sessionId);
      if (currentToken !== token && !(handoff?.previous === token && handoff.current === currentToken)) return;
      if (session.remote) { if (!remoteTracker.dismiss(session, token)) return; }
      else localDismissedSessions.set(sessionId, currentToken);
      snapshot = { ...snapshot, sessions: snapshot.sessions.filter(value => value.sessionId !== sessionId) }; render();
    },
    focusSession: (sessionId: string, token: string) => {
      const session = snapshot?.sessions.find(value => value.sessionId === sessionId);
      if (session?.remote && remoteEntryToken(session) === token) options.onAction({ kind: "focus", sessionId, entryToken: token });
    },
    refreshDisplays: render,
    refreshVisibility: render,
    surface: () => currentSurface().surface,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      groups.clear();
      cancelTerminalTimer();
      cancelSmartTimer();
      cancelCompactTimer();
      cancelRecoveryTimer();
      destroyWindows("disposed");
    }
  });
}

function surfaceForDisplay(
  surface: DesktopNativeTaskStatusSurface | undefined,
  expandedDisplayId: number | undefined,
  displayId: number
): DesktopNativeTaskStatusSurface | undefined {
  if (surface === undefined || surface.policy !== "manual" || expandedDisplayId === undefined ||
    expandedDisplayId === displayId) return surface;
  return Object.freeze({ ...surface, mode: "compact", policy: "peek" });
}

export function renderNativeTaskStatusDocument(
  surface: DesktopNativeTaskStatusSurface,
  settings: DesktopNativeTaskStatusSettings,
  locale: "en" | "zh-CN" | "en-XA"
): string {
  const strings = locale === "zh-CN" ? ZH_STRINGS : EN_STRINGS;
  const current = surface.current;
  const rows = surface.policy === "manual" ? surface.sessions : current === undefined ? [] : [current];
  const multipleCompletions = surface.sessions.filter(session => !session.groupChat && isTerminalPhase(session.phase)).length > 1;
  const compactBody = current === undefined
    ? `<div class="compact-row compact-row--idle">
        <span class="phase-mark phase-mark--idle" aria-hidden="true"></span>
        <div class="idle-main"><strong>Joko</strong><span>${escapeHtml(strings.ready)}</span></div>
        ${countBadge(surface.counts, strings)}
        <a class="icon-action" href="${ACTION_SCHEME}//toggle" aria-label="${escapeAttribute(strings.expand)}" title="${escapeAttribute(strings.expand)}">${nativeIcon("chevron-down")}</a>
      </div>`
    : `<div class="compact-row">
        ${phaseMark(current.phase)}
        <a class="task-main" href="${focusUrl(current)}"><strong>${escapeHtml(current.title || strings.untitled)}</strong><span>${escapeHtml(rowLabel(current, strings))}</span></a>
        ${isTerminalPhase(current.phase) && multipleCompletions ? completionNavigation(current, strings) : ""}
        ${countBadge(surface.counts, strings)}
        <a class="icon-action" href="${ACTION_SCHEME}//toggle" aria-label="${escapeAttribute(strings.expand)}" title="${escapeAttribute(strings.expand)}">${nativeIcon("chevron-down")}</a>
      </div>`;
  const soundLabel = settings.sounds.enabled ? strings.mute : strings.unmute;
  const soundIcon = nativeIcon(settings.sounds.enabled ? "volume" : "volume-off");
  const emptyState = surface.sessions.length === 0
    ? `<div class="empty-state"><strong>${escapeHtml(strings.readyForTask)}</strong><p>${escapeHtml(strings.noTasks)}</p><a class="new-task-action" href="${ACTION_SCHEME}//new-task">${escapeHtml(strings.newTask)}</a></div>`
    : "";
  const toggleLabel = surface.policy === "blocking" || surface.policy === "transient"
    ? strings.showAll
    : strings.collapse;
  const toggleIcon = surface.policy === "blocking" || surface.policy === "transient"
    ? nativeIcon("list")
    : nativeIcon("chevron-up");
  const expandedBody = `<div class="expanded-shell">
      <header><div><strong>${escapeHtml(strings.heading)}</strong><span>${escapeHtml(strings.taskCount(surface.counts.total))}</span></div><nav><a href="${ACTION_SCHEME}//toggle-sounds" aria-label="${escapeAttribute(soundLabel)}" title="${escapeAttribute(soundLabel)}">${soundIcon}</a><a href="${ACTION_SCHEME}//settings" aria-label="${escapeAttribute(strings.settings)}" title="${escapeAttribute(strings.settings)}">${nativeIcon("settings")}</a><a href="${ACTION_SCHEME}//toggle" aria-label="${escapeAttribute(toggleLabel)}" title="${escapeAttribute(toggleLabel)}">${toggleIcon}</a></nav></header>
      ${emptyState || `<div class="task-list">${rows.map((session) => renderSessionRow(session, strings, multipleCompletions && surface.policy !== "manual")).join("")}</div>`}
    </div>`;
  const body = surface.mode === "compact" ? compactBody : expandedBody;
  const density = settings.layout === "compact" ? " density-compact" : "";
  return `<!doctype html><html lang="${locale === "zh-CN" ? "zh-CN" : "en"}"><head>
    <meta charset="utf-8"><meta name="color-scheme" content="light dark">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${NATIVE_TASK_STATUS_CSS}</style></head>
    <body><main class="status-surface${density}" role="status" aria-live="polite">${body}</main></body></html>`;
}

type NativeTaskStatusIcon = "chevron-down" | "chevron-up" | "list" | "settings" | "volume" | "volume-off";

const NATIVE_TASK_STATUS_ICON_PATHS: Readonly<Record<NativeTaskStatusIcon, string>> = Object.freeze({
  "chevron-down": `<path d="m6 9 6 6 6-6"/>`,
  "chevron-up": `<path d="m18 15-6-6-6 6"/>`,
  list: `<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>`,
  settings: `<path d="M20 7h-9M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>`,
  volume: `<path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14"/>`,
  "volume-off": `<path d="M11 5 6 9H2v6h4l5 4V5ZM22 9l-6 6M16 9l6 6"/>`
});

function nativeIcon(icon: NativeTaskStatusIcon): string {
  return `<svg class="native-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${NATIVE_TASK_STATUS_ICON_PATHS[icon]}</svg>`;
}

function rowLabel(session: NativeStatusRow, strings: NativeStrings): string {
  return session.groupChat ? session.groupChat.mentioned ? strings.mention : strings.group
    : phaseLabel(session.phase, strings, session.interactionKind, session.inputHandoff);
}

function renderSessionRow(session: DesktopNativeTaskStatusSurface["sessions"][number], strings: NativeStrings, multipleCompletions = false): string {
  const permission = session.permission;
  const actions = permission === undefined ? "" : `<div class="permission-actions">
    ${permission.deny ? actionLink(session, "deny", strings.deny, "danger") : ""}
    ${permission.allow ? actionLink(session, "allow", strings.allow, "secondary") : ""}
    ${permission.allowForSession ? actionLink(session, "allowForSession", strings.allowForSession, "primary") : ""}
  </div>`;
  const activity = session.activityLines.length === 0 ? "" : `<ol class="activity-lines" aria-label="${escapeAttribute(strings.recentActivity)}">${session.activityLines.map((line) =>
    `<li class="activity-line activity-line--${line.kind}"><span aria-hidden="true"></span><p>${escapeHtml(line.text)}</p></li>`).join("")}</ol>`;
  const companion = session.remote?.companion;
  const members = session.groupChat?.members.map(member =>
    `<span class="remote-companion" title="${escapeAttribute(member.name)}" aria-hidden="true">${member.artwork
      ? `<img src="${escapeAttribute(member.artwork)}" alt="">` : escapeHtml(Array.from(member.name)[0]!)}</span>`).join("");
  const identity = companion ? `<span class="remote-companion" style="color:${companion.tint}" aria-hidden="true">${companion.artwork
    ? `<img src="${escapeAttribute(companion.artwork)}" alt="">` : escapeHtml(companion.glyph)}</span>` : members ?? "";
  const focus = focusUrl(session);
  return `<article class="task-row task-row--${session.phase}">
    <div class="task-status">${phaseMark(session.phase)}<span>${escapeHtml(rowLabel(session, strings))}</span></div>
    <a class="task-copy" href="${focus}"><strong>${identity}${escapeHtml(session.title || strings.untitled)}</strong>${session.detail ? `<p>${escapeHtml(session.detail)}</p>` : ""}</a>
    <a class="focus-action" href="${focus}">${escapeHtml(strings.focus)}</a>
    ${activity}
    ${actions}
    ${!session.groupChat && isTerminalPhase(session.phase) ? `<div class="permission-actions">
      ${multipleCompletions ? completionNavigation(session, strings) : ""}
      ${session.remote?.companion ? "" : completionActionLink(session, "archive", strings.archive)}
      ${completionActionLink(session, "markRead", strings.markRead)}
    </div>` : ""}
  </article>`;
}

function completionNavigation(session: DesktopNativeTaskStatusSurface["sessions"][number], strings: NativeStrings): string {
  const parameters = new URLSearchParams({ sessionId: session.sessionId, token: remoteEntryToken(session) });
  return `<a class="icon-action" href="${ACTION_SCHEME}//completion-prev?${parameters}" aria-label="${escapeAttribute(strings.previous)}">‹</a><a class="icon-action" href="${ACTION_SCHEME}//completion-next?${parameters}" aria-label="${escapeAttribute(strings.next)}">›</a>`;
}

function completionActionLink(session: DesktopNativeTaskStatusSurface["sessions"][number], action: "archive" | "markRead", label: string): string {
  const parameters = new URLSearchParams({ sessionId: session.sessionId, token: remoteEntryToken(session), action });
  return `<a class="decision decision--secondary" href="${ACTION_SCHEME}//completion?${parameters}">${escapeHtml(label)}</a>`;
}

function actionLink(
  session: DesktopNativeTaskStatusSurface["sessions"][number],
  decision: DesktopNativeTaskStatusDecision,
  label: string,
  tone: "danger" | "secondary" | "primary"
): string {
  const permission = session.permission;
  if (permission === undefined) return "";
  const parameters = new URLSearchParams({
    sessionId: session.sessionId,
    interactionId: permission.interactionId,
    generation: permission.generation,
    decision
  });
  return `<a class="decision decision--${tone}" href="${ACTION_SCHEME}//permission?${parameters.toString()}">${escapeHtml(label)}</a>`;
}

export function selectedDisplays(
  displays: readonly DesktopNativeTaskStatusDisplay[],
  target: DesktopNativeTaskStatusSettings["display"]
): readonly DesktopNativeTaskStatusDisplay[] {
  if (displays.length === 0) return [];
  if (target.mode === "all") return displays;
  const exact = displays.find((display) => display.id === target.displayId);
  if (exact !== undefined) return [exact];
  if (target.displayName !== undefined) {
    const named = displays.filter((display) => display.name === target.displayName);
    if (named.length === 1) return named;
    if (target.displayBounds !== undefined) {
      const namedAtBounds = named.find((display) => sameDisplayBounds(display.bounds, target.displayBounds!));
      if (namedAtBounds !== undefined) return [namedAtBounds];
    }
  }
  if (target.displayBounds !== undefined) {
    const atBounds = displays.find((display) => sameDisplayBounds(display.bounds, target.displayBounds!));
    if (atBounds !== undefined) return [atBounds];
  }
  if (target.displayIndex !== undefined && displays[target.displayIndex] !== undefined) {
    return [displays[target.displayIndex]!];
  }
  return [displays.find((display) => display.primary) ?? displays[0]!];
}

function sameDisplayBounds(
  left: DesktopNativeTaskStatusDisplay["bounds"],
  right: DesktopNativeTaskStatusDisplay["bounds"]
): boolean {
  return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function windowBounds(
  display: DesktopNativeTaskStatusDisplay,
  surface: DesktopNativeTaskStatusSurface,
  layout: DesktopNativeTaskStatusSettings["layout"],
  preference?: DesktopNativeTaskStatusLayoutPreference
): NativeTaskStatusWindowBounds {
  const defaultWidth = defaultNativeTaskStatusWidth(layout);
  const maximumWidth = Math.max(1, Math.min(MAXIMUM_TASK_STATUS_WIDTH,
    display.bounds.width - TASK_STATUS_SCREEN_EDGE_GUTTER * 2));
  const minimumWidth = Math.min(maximumWidth, surface.mode === "expanded"
    ? defaultWidth
    : MINIMUM_TASK_STATUS_WIDTH);
  const preferredWidth = surface.mode === "expanded"
    ? preference?.expandedWidth
    : preference?.compactWidth;
  const width = clampInteger(preferredWidth ?? defaultWidth, minimumWidth, maximumWidth);
  const centerXRatio = preference?.centerXRatio ?? 0.5;
  const desiredCenterX = display.bounds.x + display.bounds.width * centerXRatio;
  const x = clampInteger(
    Math.round(desiredCenterX - width / 2),
    display.bounds.x + TASK_STATUS_SCREEN_EDGE_GUTTER,
    display.bounds.x + display.bounds.width - TASK_STATUS_SCREEN_EDGE_GUTTER - width
  );
  return Object.freeze({
    x,
    y: display.bounds.y + 6,
    width,
    height: nativeTaskStatusHeight(display, surface, layout)
  });
}

function normalizedWindowBounds(
  display: DesktopNativeTaskStatusDisplay,
  candidate: NativeTaskStatusWindowBounds,
  surface: DesktopNativeTaskStatusSurface,
  layout: DesktopNativeTaskStatusSettings["layout"]
): NativeTaskStatusWindowBounds {
  const defaultWidth = layout === "compact" ? 340 : 420;
  const maximumWidth = Math.max(1, Math.min(MAXIMUM_TASK_STATUS_WIDTH,
    display.bounds.width - TASK_STATUS_SCREEN_EDGE_GUTTER * 2));
  const minimumWidth = Math.min(maximumWidth, surface.mode === "expanded"
    ? defaultWidth
    : MINIMUM_TASK_STATUS_WIDTH);
  const width = clampInteger(candidate.width, minimumWidth, maximumWidth);
  const desiredCenter = Number.isFinite(candidate.x) && Number.isFinite(candidate.width)
    ? candidate.x + candidate.width / 2
    : display.bounds.x + display.bounds.width / 2;
  const x = clampInteger(
    Math.round(desiredCenter - width / 2),
    display.bounds.x + TASK_STATUS_SCREEN_EDGE_GUTTER,
    display.bounds.x + display.bounds.width - TASK_STATUS_SCREEN_EDGE_GUTTER - width
  );
  return Object.freeze({
    x,
    y: display.bounds.y + 6,
    width,
    height: nativeTaskStatusHeight(display, surface, layout)
  });
}

function nativeTaskStatusHeight(
  display: DesktopNativeTaskStatusDisplay,
  surface: DesktopNativeTaskStatusSurface,
  layout: DesktopNativeTaskStatusSettings["layout"]
): number {
  if (surface.mode === "compact") return 46;
  const visibleRows = Math.min(
    surface.policy === "manual"
      ? surface.sessions.length
      : surface.policy === "transient"
        ? surface.sessions.filter((session) => isTerminalPhase(session.phase)).length
        : surface.current === undefined ? 0 : 1,
    MAXIMUM_TASK_ROWS_FOR_WINDOW_HEIGHT
  );
  const desired = visibleRows === 0
    ? layout === "compact" ? 190 : 210
    : 72 + visibleRows * (layout === "compact" ? 118 : 148);
  return Math.max(46, Math.min(display.bounds.height - 24, desired));
}

function layoutPreferenceFromBounds(
  display: DesktopNativeTaskStatusDisplay,
  displayIndex: number,
  bounds: NativeTaskStatusWindowBounds,
  mode: DesktopNativeTaskStatusSurface["mode"],
  layout: DesktopNativeTaskStatusSettings["layout"],
  existing?: DesktopNativeTaskStatusLayoutPreference
): DesktopNativeTaskStatusLayoutPreference {
  const centerXRatio = Math.min(1, Math.max(0,
    (bounds.x + bounds.width / 2 - display.bounds.x) / display.bounds.width
  ));
  return Object.freeze({
    displayId: display.id,
    displayName: display.name,
    displayIndex,
    displayBounds: Object.freeze({ ...display.bounds }),
    centerXRatio,
    compactWidth: mode === "compact"
      ? bounds.width
      : existing?.compactWidth ?? defaultNativeTaskStatusWidth(layout),
    expandedWidth: mode === "expanded"
      ? bounds.width
      : existing?.expandedWidth ?? defaultNativeTaskStatusWidth(layout)
  });
}

function defaultNativeTaskStatusWidth(layout: DesktopNativeTaskStatusSettings["layout"]): number {
  return layout === "compact" ? 340 : 420;
}

function sameWindowBounds(left: NativeTaskStatusWindowBounds, right: NativeTaskStatusWindowBounds): boolean {
  return left.x === Math.round(right.x) && left.y === Math.round(right.y) &&
    left.width === Math.round(right.width) && left.height === Math.round(right.height);
}

function pointInsideBounds(point: NativeTaskStatusPoint, bounds: NativeTaskStatusWindowBounds): boolean {
  return point.x >= bounds.x && point.x <= bounds.x + bounds.width &&
    point.y >= bounds.y && point.y <= bounds.y + bounds.height;
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  const finite = Number.isFinite(value) ? Math.round(value) : minimum;
  return Math.min(maximum, Math.max(minimum, finite));
}

function highestSoundEvent(
  previous: DesktopNativeTaskStatusSnapshot | undefined,
  next: DesktopNativeTaskStatusSnapshot,
  remotePhases: readonly DesktopNativeTaskStatusPhase[] = []
): Exclude<DesktopNativeTaskStatusSoundEvent, "select"> | undefined {
  if (previous === undefined || previous.ownerId !== next.ownerId) return undefined;
  const phases = new Map(previous.sessions.map((session) => [session.sessionId, session.phase]));
  const changed = next.sessions
    .filter((session) => !session.remote && phases.get(session.sessionId) !== session.phase)
    .map((session) => session.phase).concat(remotePhases);
  if (changed.includes("interaction")) return "attention";
  if (changed.includes("error")) return "error";
  if (changed.includes("completed")) return "complete";
  if (changed.includes("running")) return "start";
  return undefined;
}

function soundCooldown(event: DesktopNativeTaskStatusSoundEvent): number {
  if (event === "select") return 200;
  if (event === "start") return 800;
  return 1_500;
}

function parseDecision(value: string | null): DesktopNativeTaskStatusDecision | undefined {
  return value === "allow" || value === "allowForSession" || value === "deny" ? value : undefined;
}

function transientKey(sessionId: string, phase: DesktopNativeTaskStatusPhase): string {
  return `${sessionId}\u0000${phase}`;
}

function smartSuppressionIdentity(
  ownerId: string,
  session: DesktopNativeTaskStatusSnapshot["sessions"][number]
): string {
  return `${ownerId}\u0000${session.sessionId}\u0000${session.inputHandoff ? "input_handoff" : session.interactionKind ?? "interaction"}\u0000${session.updatedAt}`;
}

function terminalDwell(phase: DesktopNativeTaskStatusPhase): number {
  return phase === "error"
    ? NATIVE_TASK_STATUS_ERROR_DWELL_MS
    : NATIVE_TASK_STATUS_COMPLETION_DWELL_MS;
}

function isTerminalPhase(phase: DesktopNativeTaskStatusPhase): boolean {
  return phase === "completed" || phase === "error";
}

function focusEntryToken(session: DesktopNativeTaskStatusSurface["sessions"][number]): string | undefined {
  return session.remote || isTerminalPhase(session.phase) ? remoteEntryToken(session) : undefined;
}

function focusUrl(session: DesktopNativeTaskStatusSurface["sessions"][number]): string {
  const parameters = new URLSearchParams({ sessionId: session.sessionId });
  const token = focusEntryToken(session);
  if (token !== undefined) parameters.set("token", token);
  return `${ACTION_SCHEME}//focus?${parameters}`;
}

function phaseMark(phase: DesktopNativeTaskStatusPhase): string {
  return `<span class="phase-mark phase-mark--${phase}" aria-hidden="true"></span>`;
}

function countBadge(counts: DesktopNativeTaskStatusSurface["counts"], strings: NativeStrings): string {
  const attention = counts.interaction + counts.completed + counts.error;
  const segments = [
    ...(attention > 0 ? [{ count: attention, label: strings.error, kind: "attention" }] : []),
    ...(counts.running > 0 ? [{ count: counts.running, label: strings.running, kind: "running" }] : [])
  ];
  if (segments.length === 0) return "";
  const label = segments.map(segment => `${segment.label}: ${segment.count}`).join("; ");
  return `<span class="count" aria-label="${escapeAttribute(label)}" title="${escapeAttribute(label)}">${segments.map(segment =>
    `<span class="count__${segment.kind}" aria-hidden="true">${segment.count}</span>`
  ).join('<span class="count__separator" aria-hidden="true">·</span>')}</span>`;
}


function phaseLabel(
  phase: DesktopNativeTaskStatusPhase,
  strings: NativeStrings,
  interactionKind?: DesktopNativeTaskStatusSurface["sessions"][number]["interactionKind"],
  inputHandoff?: true
): string {
  if (phase === "running") return strings.running;
  if (phase === "interaction") {
    if (inputHandoff) return strings.inputHandoff;
    if (interactionKind === "permission") return strings.awaitingPermission;
    if (interactionKind === "plan") return strings.awaitingPlan;
    if (interactionKind !== undefined) return strings.awaitingQuestion;
    return strings.interaction;
  }
  if (phase === "completed") return strings.completed;
  return strings.error;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]!);
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}

const NATIVE_TASK_STATUS_CSS = `
  :root { color-scheme:light dark; --radius:4px; --radius-sm:2px; --radius-pip:1px; --surface:#fafafa; --raised:#ffffff; --surface-hover:#e4e4e4; --text:#0d0d0d; --muted:#5f5f5f; --line:rgb(216 216 216 / .9); --line-strong:rgb(189 189 189 / .92); --accent:#ff9800; --accent-edge:#c66e00; --accent-hover:#e68900; --accent-strong:#985100; --accent-soft:#fff1dc; --accent-ink:#17120a; --green:#197451; --amber:#925800; --red:#b33a32; --red-soft:#f9e4e1; --blue:#2f668f; font-family:"Inter Variable",Inter,-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Segoe UI",sans-serif; font-synthesis:none; }
  @media (prefers-color-scheme:dark) { :root { --surface:#151515; --raised:#202020; --surface-hover:#2c2c2c; --text:#f2f2f2; --muted:#b8b8b8; --line:rgb(51 51 51 / .94); --line-strong:rgb(77 77 77 / .96); --accent-edge:#ff9800; --accent-hover:#ffad2e; --accent-strong:#ffb13b; --accent-soft:#35220a; --green:#69c49f; --amber:#f4b84f; --red:#f0847d; --red-soft:#422321; --blue:#79a8d3; } }
  * { box-sizing:border-box; }
  html, body { margin:0; padding:0; width:100%; height:100%; overflow:hidden; background:transparent; color:var(--text); -webkit-font-smoothing:antialiased; }
  a { color:inherit; text-decoration:none; -webkit-app-region:no-drag; }
  a:focus-visible { outline:2px solid var(--accent-edge); outline-offset:2px; }
  ::selection { background:color-mix(in srgb,var(--accent) 28%,transparent); }
  .status-surface { width:100%; height:100%; overflow:hidden; border:1px solid var(--line); border-radius:var(--radius); background:var(--surface); }
  .compact-row { height:100%; display:flex; align-items:center; gap:10px; padding:7px 10px 7px 14px; -webkit-app-region:drag; user-select:none; }
  .idle-main { min-width:0; flex:1; display:flex; align-items:baseline; gap:8px; }
  .idle-main strong { font-size:13px; }
  .idle-main span { color:var(--muted); font-size:11px; }
  .task-main { min-width:0; flex:1; display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:10px; }
  .task-main strong, .task-copy strong { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; font-size:13px; }
  .task-main span, .expanded-shell header span, .task-status { color:var(--muted); font-size:11px; }
  .count { flex-shrink:0; min-width:20px; min-height:20px; display:inline-flex; align-items:center; justify-content:center; gap:4px; padding:0 6px; border-radius:0; background:var(--raised); border:1px solid var(--line); font-size:11px; font-weight:650; font-family:ui-monospace,monospace; font-variant-numeric:tabular-nums; white-space:nowrap; }
  .count__separator { color:var(--muted); }
  .icon-action, .expanded-shell nav a { width:28px; height:28px; display:grid; place-items:center; border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--raised); color:var(--muted); transition:background .15s,border-color .15s,color .15s,transform .15s; }
  @media (any-hover: hover) { .icon-action:hover, .expanded-shell nav a:hover { border-color:var(--line-strong); background:var(--surface-hover); color:var(--text); } }
  .icon-action:active, .expanded-shell nav a:active { transform:translateY(1px); }
  .native-icon { width:15px; height:15px; display:block; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
  .expanded-shell { height:100%; display:flex; flex-direction:column; padding:12px; gap:10px; }
  .expanded-shell header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:0 2px; -webkit-app-region:drag; user-select:none; }
  .expanded-shell header > div { min-width:0; display:flex; align-items:baseline; gap:8px; }
  .expanded-shell header strong { font-size:14px; }
  .expanded-shell nav { display:flex; gap:6px; }
  .task-list { min-height:0; overflow:auto; overscroll-behavior:contain; display:flex; flex-direction:column; gap:7px; }
  .empty-state { min-height:0; flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:7px; border:1px solid var(--line); border-radius:var(--radius); padding:14px; background:var(--raised); text-align:center; }
  .empty-state strong { font-size:13px; }
  .empty-state p { max-width:300px; margin:0; color:var(--muted); font-size:11px; line-height:1.4; }
  .new-task-action { margin-top:2px; border:1px solid var(--accent-edge); border-width:1px 1px 2px 4px; border-radius:var(--radius-sm); padding:7px 12px; background:var(--accent); color:var(--accent-ink); font-size:11px; font-weight:700; transition:background .15s,border-color .15s,transform .15s; }
  @media (any-hover: hover) { .new-task-action:hover { border-color:var(--accent-hover); background:var(--accent-hover); } }
  .new-task-action:active { transform:translateY(1px); }
  .task-row { flex:none; display:grid; grid-template-columns:minmax(0,1fr) auto; gap:7px 10px; padding:10px; border:1px solid var(--line); border-radius:var(--radius); background:var(--raised); }
  .task-status { grid-column:1 / -1; display:flex; align-items:center; gap:7px; }
  .task-copy { min-width:0; display:block; }
  .task-copy p { margin:3px 0 0; color:var(--muted); font-size:11px; line-height:1.35; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; }
  .activity-lines { grid-column:1 / -1; min-width:0; display:grid; gap:4px; margin:0; padding:6px 0 0; border-top:1px solid var(--line); list-style:none; }
  .activity-line { min-width:0; display:grid; grid-template-columns:6px minmax(0,1fr); align-items:center; gap:7px; }
  .activity-line > span { width:5px; height:5px; border-radius:var(--radius-pip); background:var(--muted); }
  .activity-line--user > span { background:var(--accent); }
  .activity-line--assistant > span { background:var(--green); }
  .activity-line--tool > span { background:var(--amber); }
  .activity-line p { min-width:0; overflow:hidden; margin:0; color:var(--muted); font-size:10px; text-overflow:ellipsis; white-space:nowrap; }
  .focus-action { align-self:start; padding:5px 8px; border:1px solid var(--line); border-radius:var(--radius-sm); background:transparent; font-size:11px; transition:background .15s,border-color .15s,transform .15s; }
  @media (any-hover: hover) { .focus-action:hover { border-color:var(--line-strong); background:var(--surface-hover); } }
  .focus-action:active { transform:translateY(1px); }
  .permission-actions { grid-column:1 / -1; display:flex; justify-content:flex-end; gap:6px; padding-top:2px; }
  .decision { padding:6px 9px; border:1px solid var(--line); border-radius:var(--radius-sm); font-size:11px; font-weight:650; transition:background .15s,border-color .15s,transform .15s; }
  @media (any-hover: hover) { .decision:hover { border-color:var(--line-strong); background:var(--surface-hover); } }
  .decision:active { transform:translateY(1px); }
  .decision--primary { border-color:var(--accent-edge); border-width:1px 1px 2px 4px; background:var(--accent); color:var(--accent-ink); }
  @media (any-hover: hover) { .decision--primary:hover { border-color:var(--accent-hover); background:var(--accent-hover); } }
  .decision--secondary { background:var(--raised); }
  .decision--danger { color:var(--red); }
  @media (any-hover: hover) { .decision--danger:hover { background:var(--red-soft); } }
  .phase-mark { width:8px; height:8px; flex:0 0 auto; border-radius:var(--radius-pip); background:var(--muted); }
  .remote-companion { display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; margin-right:6px; vertical-align:middle; border-radius:var(--radius); overflow:hidden; }
  .remote-companion img { width:100%; height:100%; object-fit:cover; }
  .phase-mark--idle { background:var(--green); }
  .phase-mark--running { background:var(--blue); }
  .phase-mark--interaction { background:var(--amber); }
  .phase-mark--completed { background:var(--green); }
  .phase-mark--error { background:var(--red); }
  .density-compact .expanded-shell { padding:9px; gap:7px; }
  .density-compact .task-row { padding:7px 9px; gap:5px 8px; }
  @media (prefers-reduced-motion:reduce) { .icon-action, .expanded-shell nav a, .new-task-action, .focus-action, .decision { transition:none; } }
  @media (prefers-contrast:more) { .status-surface, .task-row, .empty-state, .icon-action, .expanded-shell nav a { border-color:var(--line-strong); } }
`;
