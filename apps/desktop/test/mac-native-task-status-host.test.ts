import { describe, expect, it, vi } from "vitest";
import { remoteEntryToken } from "@joko/contracts";

import type { DesktopNativeTaskStatusAction } from "../src/channels.js";
import {
  createMacNativeTaskStatusHost,
  NATIVE_TASK_STATUS_COMPACT_CURRENT_MIN_DWELL_MS,
  NATIVE_TASK_STATUS_COMPLETION_DWELL_MS,
  NATIVE_TASK_STATUS_ERROR_DWELL_MS,
  NATIVE_TASK_STATUS_EXPANDED_MIN_DWELL_MS,
  NATIVE_TASK_STATUS_HOVER_INTENT_MS,
  NATIVE_TASK_STATUS_POINTER_LEAVE_GRACE_MS,
  NATIVE_TASK_STATUS_SMART_SUPPRESSION_DWELL_MS,
  NATIVE_TASK_STATUS_UNREAD_TERMINAL_TTL_MS,
  NATIVE_TASK_STATUS_WINDOW_INTERACTION,
  renderNativeTaskStatusDocument,
  selectedDisplays,
  type NativeTaskStatusWindow,
  type NativeTaskStatusWindowBounds
} from "../src/mac-native-task-status-host.js";
import {
  parseDesktopNativeTaskStatusSnapshot as parseNativeTaskStatusSnapshot,
  projectDesktopNativeTaskStatusSurface
} from "../src/native-task-status.js";

const SOUND_SETTINGS = {
  enabled: true,
  sounds: {
    start: { type: "builtin" as const, id: "startup-chime" as const },
    attention: { type: "builtin" as const, id: "secret-chime" as const },
    complete: { type: "builtin" as const, id: "gem-collect" as const },
    error: { type: "builtin" as const, id: "error-buzz" as const },
    select: { type: "builtin" as const, id: "none" as const }
  }
};

function parseDesktopNativeTaskStatusSnapshot(value: Record<string, unknown>) {
  return parseNativeTaskStatusSnapshot(value);
}

class FakeWindow implements NativeTaskStatusWindow {
  destroyed = false;
  bounds: NativeTaskStatusWindowBounds;
  documents: string[] = [];
  shown = 0;
  navigate?: (url: string) => void;
  closed?: () => void;
  boundsChanged?: (bounds: NativeTaskStatusWindowBounds) => void;

  constructor(bounds: NativeTaskStatusWindowBounds) { this.bounds = bounds; }
  isDestroyed = (): boolean => this.destroyed;
  setBounds = (bounds: NativeTaskStatusWindowBounds): void => { this.bounds = bounds; };
  loadDocument = async (document: string): Promise<void> => { this.documents.push(document); };
  showInactive = (): void => { this.shown += 1; };
  destroy = (): void => { this.destroyed = true; this.closed?.(); };
  onClosed = (listener: () => void): void => { this.closed = listener; };
  onWillNavigate = (listener: (url: string) => void): void => { this.navigate = listener; };
  onBoundsChanged = (listener: (bounds: NativeTaskStatusWindowBounds) => void): void => {
    this.boundsChanged = listener;
  };
  denyNewWindows = (): void => undefined;

  changeBounds(bounds: NativeTaskStatusWindowBounds): void {
    this.bounds = bounds;
    this.boundsChanged?.(bounds);
  }
}

class FakeClock {
  #at = 1_000;
  #sequence = 0;
  readonly #timers = new Map<number, { readonly at: number; readonly listener: () => void }>();

  now = (): number => this.#at;
  setTimer = (listener: () => void, delayMs: number): unknown => {
    const id = ++this.#sequence;
    this.#timers.set(id, { at: this.#at + delayMs, listener });
    return id;
  };
  clearTimer = (timer: unknown): void => {
    if (typeof timer === "number") this.#timers.delete(timer);
  };
  pending = (): number => this.#timers.size;
  advance(milliseconds: number): void {
    const target = this.#at + milliseconds;
    while (true) {
      const next = [...this.#timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (next === undefined) break;
      const [id, timer] = next;
      this.#timers.delete(id);
      this.#at = timer.at;
      timer.listener();
    }
    this.#at = target;
  }
}

describe("macOS native task-status host", () => {
  it("shows passive group activity, throttles reveals and opens only the original group entry", async () => {
    const clock = new FakeClock(), windows: FakeWindow[] = [], onAction = vi.fn(), sound = vi.fn();
    const host = createMacNativeTaskStatusHost({ supported: true, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } }],
      createWindow: bounds => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction, onNewTask: vi.fn(), onOpenSettings: vi.fn(), onToggleSounds: vi.fn(), playSound: sound });
    const settings = { enabled: true, display: { mode: "all" as const }, layout: "normal" as const, sounds: SOUND_SETTINGS };
    const group = { id: "chat-group:" + "1".repeat(64), token: "2".repeat(64), title: "Team <A>", detail: "Thread · Alice: <Read me>",
      members: [{ name: "Alice", artwork: "data:image/jpeg;base64,/9j/" }], mentioned: false, updatedAt: 123, reveal: false };
    const publish = (revision: string) => host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "main", revision, locale: "en", sessions: [] }));
    host.setSettings(settings);
    expect(host.publishGroups([group])).toBe(false);
    publish("1"); await Promise.resolve();
    expect(host.publishGroups([group])).toBe(true);
    expect(host.surface()).toMatchObject({ mode: "compact", sessions: [{ title: "Team <A>" }] });
    const window = windows[0]!, document = () => window.documents.at(-1)!;
    const reveal = { ...group, reveal: true };
    expect(host.publishGroups([reveal])).toBe(true);
    expect(host.surface()).toMatchObject({ policy: "transient", current: { sessionId: group.id } });
    expect(document()).toContain("Team &lt;A&gt;");
    expect(document()).toContain("Thread · Alice: &lt;Read me&gt;");
    expect(document()).toContain("data:image/jpeg;base64,/9j/");
    expect(document()).not.toContain("joko-task-status://completion");
    const focus = () => document().match(/href="(joko-task-status:\/\/focus[^"]+)"/u)![1]!;
    const original = focus();
    window.navigate!(original.replace("//focus", "//completion") + "&action=archive");
    expect(onAction).not.toHaveBeenCalled();
    clock.advance(4_000); publish("2"); host.publishGroups([reveal]); clock.advance(1_000);
    expect(host.surface()?.mode).toBe("compact");
    clock.advance(24_999); host.publishGroups([reveal]);
    expect(host.surface()?.mode).toBe("compact");
    const mention = { ...reveal, mentioned: true, token: "3".repeat(64) };
    host.publishGroups([mention]);
    expect(document()).toContain("Mentioned you");
    expect(host.surface()?.policy).toBe("transient");
    window.navigate!(original);
    expect(onAction).not.toHaveBeenCalled();
    const current = focus();
    window.navigate!(current);
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ kind: "focus", sessionId: group.id, entryToken: remoteEntryToken(host.surface()!.current!) });
    expect(host.surface()?.mode).toBe("compact");
    clock.advance(5_000); host.publishGroups([mention]);
    expect(host.surface()?.mode).toBe("compact");
    clock.advance(25_000); host.publishGroups([mention]);
    expect(host.surface()?.policy).toBe("transient");
    host.publishGroups([]); window.navigate!(current);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(host.surface()?.sessions).toHaveLength(0);
    expect(sound).not.toHaveBeenCalled();
    host.publishGroups([group]); host.clearProjection(); publish("3");
    expect(host.surface()?.sessions).toHaveLength(0);
    host.setSettings({ ...settings, enabled: false });
    expect(host.publishGroups([mention])).toBe(false);
    host.dispose();
  });

  it("retires an in-flight native window load immediately when the projection is cleared", async () => {
    const windows: FakeWindow[] = [];
    const newTask = vi.fn();
    let finish!: () => void;
    const host = createMacNativeTaskStatusHost({ supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } }],
      createWindow: bounds => {
        const window = new FakeWindow(bounds);
        if (windows.length === 0) window.loadDocument = () => new Promise(resolve => { finish = resolve; });
        windows.push(window);
        return window;
      },
      onAction: () => undefined, onNewTask: newTask, onOpenSettings: () => undefined,
      onToggleSounds: () => undefined, playSound: () => undefined });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const snapshot = (revision: string) => parseDesktopNativeTaskStatusSnapshot({ ownerId: "renderer", revision, locale: "en",
      sessions: [{ sessionId: "one", title: "Task", detail: "", phase: "running", activityLines: [], updatedAt: 1 }] });
    host.publish(snapshot("1"));
    host.clearProjection();
    expect(windows[0]!.destroyed).toBe(true);
    expect(host.surface()).toBeUndefined();
    finish();
    await Promise.resolve();
    expect(windows[0]!.shown).toBe(0);
    windows[0]!.navigate!("joko-task-status://new-task");
    expect(newTask).not.toHaveBeenCalled();
    host.publish(snapshot("2"));
    expect(windows).toHaveLength(2);
    expect(host.surface()?.sessions).toHaveLength(1);
    windows[0]!.navigate!("joko-task-status://new-task");
    expect(newTask).not.toHaveBeenCalled();
    host.dispose();
  });

  it("switches completed cards and restores an optimistic archive until its original entry is confirmed", () => {
    const windows: FakeWindow[] = [], actions: DesktopNativeTaskStatusAction[] = [];
    const host = createMacNativeTaskStatusHost({ supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } }],
      createWindow: bounds => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: action => actions.push(action), onNewTask: () => undefined, onOpenSettings: () => undefined,
      onToggleSounds: () => undefined, playSound: () => undefined });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const entries = ["one", "two"].map(sessionId => ({ sessionId, title: sessionId, detail: "", phase: "running", activityLines: [], updatedAt: 1 }));
    const publish = (revision: number, sessions: readonly Record<string, unknown>[]) => host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "renderer", revision: String(revision), locale: "en", sessions }));
    publish(1, entries); publish(2, entries.map(entry => ({ ...entry, phase: "completed", updatedAt: 2 })));
    const first = host.surface()!.current!, token = remoteEntryToken(first);
    const url = (command: string, session = first, entryToken = remoteEntryToken(session)) =>
      `joko-task-status://${command}?${new URLSearchParams({ sessionId: session.sessionId, token: entryToken, action: "archive" })}`;
    windows[0]!.navigate!(url("completion-next"));
    expect(host.surface()!.current!.sessionId).not.toBe(first.sessionId);
    windows[0]!.navigate!(url("completion"));
    expect(actions).toEqual([{ kind: "completion", action: "archive", sessionId: first.sessionId, entryToken: token }]);
    expect(host.surface()!.sessions.some(entry => entry.sessionId === first.sessionId)).toBe(false);
    host.finishCompletion(first.sessionId, token, false);
    expect(host.surface()!.sessions.some(entry => entry.sessionId === first.sessionId)).toBe(true);
    windows[0]!.navigate!(url("completion")); host.finishCompletion(first.sessionId, "stale", true);
    expect(host.surface()!.sessions.some(entry => entry.sessionId === first.sessionId)).toBe(false);
    host.finishCompletion(first.sessionId, token, true);
    publish(3, entries.map(entry => ({ ...entry, phase: "completed", updatedAt: 2 })));
    expect(host.surface()!.sessions.some(entry => entry.sessionId === first.sessionId)).toBe(false);
    host.dispose();
  });

  it("opens only the completion represented by the rendered native link", () => {
    const clock = new FakeClock();
    const windows: FakeWindow[] = [], actions: DesktopNativeTaskStatusAction[] = [];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } }],
      createWindow: bounds => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: action => actions.push(action), onNewTask: () => undefined, onOpenSettings: () => undefined,
      onToggleSounds: () => undefined, playSound: () => undefined,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const task = { sessionId: "task", title: "Task", detail: "", activityLines: [], updatedAt: 2 };
    const first = { ...task, phase: "completed" as const, completionIdentity: "41" };
    const second = { ...first, completionIdentity: "42" };
    const publish = (revision: string, entry: Record<string, unknown>) =>
      host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "renderer", revision, locale: "en", sessions: [entry] }));
    const focusLinks = () => [...windows[0]!.documents.at(-1)!.matchAll(/href="(joko-task-status:\/\/focus\?[^"]+)"/gu)]
      .map(match => match[1]!);

    publish("1", { ...task, phase: "running" });
    const [running] = focusLinks();
    expect(running).toBe("joko-task-status://focus?sessionId=task");
    windows[0]!.navigate!(running!);
    expect(actions.splice(0)).toEqual([{ kind: "focus", sessionId: "task" }]);

    publish("2", first);
    expect(host.surface()?.mode).toBe("expanded");
    const expanded = focusLinks();
    expect(expanded).toHaveLength(2);
    clock.advance(NATIVE_TASK_STATUS_COMPLETION_DWELL_MS);
    expect(host.surface()?.mode).toBe("compact");
    const compact = focusLinks();
    expect(compact).toHaveLength(1);
    expect([...expanded, ...compact].map(link => new URL(link).searchParams.get("token")))
      .toEqual(Array(3).fill(remoteEntryToken(first)));

    publish("3", second);
    for (const oldLink of [running!, ...expanded, ...compact]) windows[0]!.navigate!(oldLink);
    expect(actions).toEqual([]);
    host.acknowledgeFocus("task", remoteEntryToken(first));
    expect(host.surface()?.sessions).toMatchObject([{ sessionId: "task", completionIdentity: "42" }]);
    windows[0]!.navigate!(focusLinks()[0]!);
    expect(actions).toEqual([{ kind: "focus", sessionId: "task", entryToken: remoteEntryToken(second) }]);
    host.acknowledgeFocus("task", remoteEntryToken(second));
    expect(host.surface()?.sessions).toEqual([]);
    host.dispose();
  });

  it("keeps first remote attention passive, alerts on a real transition and clears only an unchanged committed entry", () => {
    const sounds = vi.fn(), actions: DesktopNativeTaskStatusAction[] = [];
    const host = createMacNativeTaskStatusHost({ supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } }],
      createWindow: bounds => new FakeWindow(bounds), onAction: action => actions.push(action), onNewTask: () => undefined,
      onOpenSettings: () => undefined, onToggleSounds: () => undefined, playSound: sounds });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const remote = { sourceId: "node/epoch", runId: "run", silent: false, completionNotification: "none" as const };
    const entry = { sessionId: "remote", title: "Task", detail: "", phase: "interaction" as const, activityLines: [], updatedAt: 1, remote };
    const publish = (revision: number, sessions: readonly Record<string, unknown>[]) => host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "renderer", revision: String(revision), locale: "en", sessions }));
    publish(1, [entry]); expect(host.surface()?.mode).toBe("compact"); expect(sounds).not.toHaveBeenCalled();
    publish(2, [{ ...entry, phase: "running" }]); publish(3, [{ ...entry, phase: "error" }, { ...entry, sessionId: "other", phase: "error" }]);
    expect(host.surface()?.mode).toBe("expanded"); expect(sounds).toHaveBeenCalledOnce();
    const error = { ...entry, phase: "error" as const }; const token = remoteEntryToken(error);
    host.focusSession(error.sessionId, token); expect(actions).toEqual([{ kind: "focus", sessionId: "remote", entryToken: token }]);
    host.acknowledgeFocus("remote", "old"); expect(host.surface()?.sessions).toHaveLength(2);
    host.acknowledgeFocus("remote", token); expect(host.surface()?.sessions.map(session => session.sessionId)).toEqual(["other"]);
    publish(4, [{ ...error, updatedAt: 2 }, { ...entry, sessionId: "other", phase: "error" }]);
    expect(host.surface()?.sessions.map(session => session.sessionId)).toEqual(["other"]); expect(sounds).toHaveBeenCalledOnce();
    const { remote: _remote, ...local } = error;
    // The same task can become the primary connection while its route commits.
    // Preserve both prior reads and the token of a click still being committed.
    const { remote: _otherRemote, ...localOther } = { ...entry, sessionId: "other", phase: "error" };
    publish(5, [{ ...local, updatedAt: 2 }, localOther]);
    expect(host.surface()?.sessions.map(session => session.sessionId)).toEqual(["other"]);
    host.acknowledgeFocus("other", remoteEntryToken({ ...error, sessionId: "other" }));
    expect(host.surface()?.sessions).toHaveLength(0); host.dispose();
  });
  it("defines the ambient window as pointer-interactive but nonactivating", () => {
    expect(NATIVE_TASK_STATUS_WINDOW_INTERACTION).toMatchObject({
      resizable: true,
      movable: true,
      focusable: false,
      acceptFirstMouse: true
    });
  });

  it("renders selected displays and relays only snapshot-authorized, generation-fenced permission actions", () => {
    const windows: FakeWindow[] = [];
    const actions: DesktopNativeTaskStatusAction[] = [];
    let settingsOpens = 0;
    let newTasks = 0;
    let soundToggles = 0;
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [
        { id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } },
        { id: 2, name: "Second", primary: false, bounds: { x: 1600, y: 0, width: 1200, height: 800 } }
      ],
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: (action) => actions.push(action),
      onNewTask: () => { newTasks += 1; },
      onOpenSettings: () => { settingsOpens += 1; },
      onToggleSounds: () => { soundToggles += 1; },
      playSound: () => undefined
    });
    host.setSettings({
      enabled: true,
      display: { mode: "display", displayId: 2 },
      layout: "normal",
      sounds: SOUND_SETTINGS
    });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "3", locale: "en", sessions: [{
        sessionId: "task", title: "Permission", detail: "Review this command", phase: "interaction", interactionKind: "permission", activityLines: [{ id: "line", kind: "tool", text: "Run command" }], updatedAt: 2,
        permission: { interactionId: "request", generation: "8", allow: true, allowForSession: false, deny: true }
      }]
    }));
    expect(windows).toHaveLength(1);
    expect(windows[0]?.bounds.x).toBeGreaterThanOrEqual(1600);
    windows[0]?.navigate?.("joko-task-status://permission?sessionId=task&interactionId=request&generation=7&decision=allow");
    windows[0]?.navigate?.("joko-task-status://permission?sessionId=task&interactionId=request&generation=8&decision=allowForSession");
    expect(actions).toEqual([]);
    windows[0]?.navigate?.("joko-task-status://permission?sessionId=task&interactionId=request&generation=8&decision=allow");
    expect(actions).toEqual([{ kind: "permission", sessionId: "task", interactionId: "request", generation: "8", decision: "allow" }]);
    windows[0]?.navigate?.("joko-task-status://focus?sessionId=task");
    expect(actions.at(-1)).toEqual({ kind: "focus", sessionId: "task" });
    windows[0]?.navigate?.("joko-task-status://settings");
    expect(settingsOpens).toBe(1);
    windows[0]?.navigate?.("joko-task-status://new-task");
    windows[0]?.navigate?.("joko-task-status://toggle-sounds");
    expect(newTasks).toBe(1);
    expect(soundToggles).toBe(1);
  });

  it("creates no window on unsupported systems and escapes all task text in the Joko-owned document", () => {
    let creates = 0;
    const host = createMacNativeTaskStatusHost({
      supported: false,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1000, height: 800 } }],
      createWindow: (bounds) => { creates += 1; return new FakeWindow(bounds); },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const snapshot = parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [{
        sessionId: "task", title: "<script>alert(1)</script>", detail: "<img src=x>", phase: "interaction", activityLines: [{ id: "line", kind: "assistant", text: "<b>unsafe</b>" }], updatedAt: 1
      }]
    });
    host.publish(snapshot);
    expect(creates).toBe(0);
    const html = renderNativeTaskStatusDocument(projectDesktopNativeTaskStatusSurface(snapshot), {
      enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS
    }, "en");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("&lt;b&gt;unsafe&lt;/b&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("Content-Security-Policy");
  });

  it("shows disjoint attention and running counts without clipping multi-digit badges", () => {
    const sessions = Array.from({ length: 25 }, (_, index) => ({
      sessionId: `task-${index}`, title: `Task ${index}`, detail: "", activityLines: [], updatedAt: index,
      phase: index < 12 ? "running" : index < 23 ? "interaction" : index === 23 ? "completed" : "error"
    }));
    const render = (items: typeof sessions, locale: "en" | "zh-CN" = "en") => renderNativeTaskStatusDocument({
      ...projectDesktopNativeTaskStatusSurface(parseDesktopNativeTaskStatusSnapshot({
        ownerId: "owner", revision: "1", locale, sessions: items
      })), mode: "compact"
    }, { enabled: true, display: { mode: "all" }, layout: "compact", sounds: SOUND_SETTINGS }, locale);
    const both = render(sessions);
    expect(both).toContain('aria-label="Needs attention: 13; Running: 12"');
    expect(both).toContain('class="count__attention" aria-hidden="true">13</span>');
    expect(both).toContain('class="count__running" aria-hidden="true">12</span>');
    expect(both).toContain("flex-shrink:0");
    expect(both).toContain("white-space:nowrap");
    const running = render(sessions.slice(0, 1));
    expect(running).toContain('aria-label="Running: 1"');
    expect(running).not.toContain('class="count__attention"');
    const attention = render(sessions.slice(12), "zh-CN");
    expect(attention).toContain('aria-label="需要关注: 13"');
    expect(attention).not.toContain('class="count__running"');
    expect(render([])).not.toContain('class="count"');
  });

  it("labels the private input wait separately and opens its original task without approve controls", () => {
    const snapshot = parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "1", locale: "zh-CN", sessions: [{
      sessionId: "private-task", title: "Original task", detail: "需要你代为输入，请打开原任务继续。", phase: "interaction", inputHandoff: true, activityLines: [], updatedAt: 1
    }] });
    const html = renderNativeTaskStatusDocument(projectDesktopNativeTaskStatusSurface(snapshot), {
      enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS
    }, "zh-CN");
    expect(html).toContain("需要你代为输入"); expect(html).toContain("joko-task-status://focus?sessionId=private-task");
    expect(html).not.toContain('href="joko-task-status://permission'); expect(html).not.toContain('class="permission-actions"');
  });

  it("restores an unexpectedly closed ambient window with bounded retry and stops after opt-out", () => {
    const clock = new FakeClock();
    const windows: FakeWindow[] = [];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    const enabled = { enabled: true, display: { mode: "all" as const }, layout: "normal" as const, sounds: SOUND_SETTINGS };
    host.setSettings(enabled);
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "1", locale: "en", sessions: [] }));
    expect(windows).toHaveLength(1);
    windows[0]?.destroy();
    clock.advance(249);
    expect(windows).toHaveLength(1);
    clock.advance(1);
    expect(windows).toHaveLength(2);
    windows[1]?.destroy();
    clock.advance(499);
    expect(windows).toHaveLength(2);
    clock.advance(1);
    expect(windows).toHaveLength(3);
    host.setSettings({ ...enabled, enabled: false });
    expect(windows[2]?.destroyed).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it.each(["navigation", "unchanged", "dispose"] as const)("settles a current aborted load through its exact owner: %s", async outcome => {
    const clock = new FakeClock();
    const windows: FakeWindow[] = [];
    let rejectCurrent!: (error: Error) => void;
    const current = new Promise<void>((_resolve, reject) => { rejectCurrent = reject; });
    let loads = 0;
    const host = createMacNativeTaskStatusHost({
      supported: true,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: bounds => {
        const window = new FakeWindow(bounds);
        window.loadDocument = async () => { if (++loads === 2) await current; };
        windows.push(window);
        return window;
      },
      onAction: () => undefined, onNewTask: () => undefined, onOpenSettings: () => undefined,
      onToggleSounds: () => undefined, playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "1", locale: "en", sessions: [] }));
    await new Promise<void>(resolve => setImmediate(resolve));
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "2", locale: "en", sessions: [] }));
    rejectCurrent(Object.assign(new Error("native navigation aborted"), { code: "ERR_ABORTED" }));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(windows[0]!.destroyed).toBe(false);
    if (outcome === "navigation") windows[0]!.navigate?.("joko-task-status://toggle");
    if (outcome === "dispose") host.dispose();
    clock.advance(100);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(windows[0]!.destroyed).toBe(outcome !== "navigation");
    if (outcome === "navigation") expect(windows[0]!.bounds.height).toBeGreaterThan(46);
    host.dispose();
    expect(clock.pending()).toBe(0);
  });

  it("does not retire the current window for an earlier document load failure", async () => {
    const windows: FakeWindow[] = [];
    let rejectEarlier!: (error: Error) => void;
    const earlier = new Promise<void>((_resolve, reject) => { rejectEarlier = reject; });
    let loads = 0;
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => {
        const window = new FakeWindow(bounds);
        window.loadDocument = async () => { if (++loads === 1) await earlier; };
        windows.push(window);
        return window;
      },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "1", locale: "en", sessions: [] }));
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "2", locale: "en", sessions: [] }));
    rejectEarlier(new Error("older document failed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(loads).toBe(2);
    expect(windows).toHaveLength(1);
    expect(windows[0]?.destroyed).toBe(false);
    host.dispose();
  });

  it("labels each supported interaction kind with the matching waiting state", () => {
    const snapshot = parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner",
      revision: "4",
      locale: "en",
      sessions: [{
        sessionId: "plan",
        title: "Review plan",
        detail: "",
        phase: "interaction",
        interactionKind: "plan",
        activityLines: [],
        updatedAt: 4
      }]
    });
    const html = renderNativeTaskStatusDocument(projectDesktopNativeTaskStatusSurface(snapshot), {
      enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS
    }, "en");
    expect(html).toContain("Awaiting plan review");
  });

  it("remaps a persisted display identity when operating-system ids change", () => {
    const displays = [
      { id: 11, name: "Built-in", primary: true, bounds: { x: 0, y: 0, width: 1512, height: 982 } },
      { id: 19, name: "Studio", primary: false, bounds: { x: 1512, y: 0, width: 1920, height: 1080 } }
    ];
    expect(selectedDisplays(displays, {
      mode: "display",
      displayId: 2,
      displayName: "Studio",
      displayIndex: 1,
      displayBounds: { x: 1512, y: 0, width: 1920, height: 1080 }
    })).toEqual([displays[1]]);
    expect(selectedDisplays(displays, {
      mode: "display",
      displayId: 2,
      displayName: "Missing",
      displayIndex: 0
    })).toEqual([displays[0]]);
  });

  it("plays the configured transition and validated selection sounds", () => {
    const windows: FakeWindow[] = [];
    const played: unknown[] = [];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: (sound) => { played.push(sound); }
    });
    host.setSettings({
      enabled: true,
      display: { mode: "all" },
      layout: "normal",
      sounds: { ...SOUND_SETTINGS, sounds: { ...SOUND_SETTINGS.sounds, select: { type: "builtin", id: "item-found" } } }
    });
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "1", locale: "en", sessions: [] }));
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "2", locale: "en",
      sessions: [{ sessionId: "task", title: "Task", detail: "", phase: "running", activityLines: [], updatedAt: 2 }]
    }));
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "3", locale: "en",
      sessions: [{ sessionId: "task", title: "Task", detail: "", phase: "interaction", activityLines: [], updatedAt: 3 }]
    }));
    windows[0]?.navigate?.("joko-task-status://focus?sessionId=task");
    expect(played).toEqual([
      { type: "builtin", id: "startup-chime" },
      { type: "builtin", id: "secret-chime" },
      { type: "builtin", id: "item-found" }
    ]);
  });

  it("reconciles windows immediately when the display topology changes", () => {
    const windows: FakeWindow[] = [];
    let displays = [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => displays,
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en",
      sessions: [{ sessionId: "task", title: "Task", detail: "", phase: "running", activityLines: [], updatedAt: 1 }]
    }));
    expect(windows).toHaveLength(1);
    displays = [
      displays[0]!,
      { id: 2, name: "Second", primary: false, bounds: { x: 1200, y: 0, width: 1000, height: 700 } }
    ];
    host.refreshDisplays();
    expect(windows).toHaveLength(2);
    displays = [displays[1]!];
    host.refreshDisplays();
    expect(windows[0]?.destroyed).toBe(true);
    expect(windows[1]?.destroyed).toBe(false);
  });

  it("keeps an idle surface available and exposes the real new-task action", () => {
    const windows: FakeWindow[] = [];
    let newTasks = 0;
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => { newTasks += 1; },
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: []
    }));

    expect(windows).toHaveLength(1);
    expect(host.surface()).toMatchObject({ mode: "compact", policy: "peek", sessions: [] });
    windows[0]?.navigate?.("joko-task-status://toggle");
    expect(host.surface()).toMatchObject({ mode: "expanded", policy: "manual", sessions: [] });
    const document = windows[0]?.documents.at(-1);
    expect(document).toContain("Ready for a new task");
    expect(document).toContain("joko-task-status://new-task");
    windows[0]?.navigate?.("joko-task-status://new-task");
    expect(newTasks).toBe(1);
  });

  it("keeps the expanded scroll document through visibility and identical task updates until a row changes", async () => {
    const windows: FakeWindow[] = [], actions: DesktopNativeTaskStatusAction[] = [];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: bounds => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: action => actions.push(action), onNewTask: () => undefined, onOpenSettings: () => undefined,
      onToggleSounds: () => undefined, playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const sessions = Array.from({ length: 30 }, (_, index) => ({
      sessionId: `task-${index}`, title: `Task ${index}`, detail: "", phase: "running",
      activityLines: [], updatedAt: 30 - index
    }));
    const publish = (revision: string, rows = sessions) =>
      host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision, locale: "en", sessions: rows }));
    publish("1", []);
    const window = windows[0]!;
    window.navigate!("joko-task-status://toggle");
    publish("2");
    await new Promise<void>(resolve => setImmediate(resolve));
    const loaded = window.documents.length;
    const last = window.documents.at(-1)!.split("<article").at(-1)!;
    const focus = last.match(/class="focus-action" href="([^"]+)"/u)?.[1];
    expect(focus).toBe("joko-task-status://focus?sessionId=task-29");
    host.refreshVisibility();
    host.setApplicationFocused(true);
    publish("3");
    expect(window.documents).toHaveLength(loaded);
    window.navigate!(focus!);
    expect(actions).toEqual([{ kind: "focus", sessionId: "task-29" }]);
    publish("4", sessions.slice(0, -1));
    expect(window.documents).toHaveLength(loaded + 1);
    expect(window.documents.at(-1)).not.toContain(focus!);
    window.navigate!(focus!);
    expect(actions).toHaveLength(1);
    publish("5");
    expect(window.documents).toHaveLength(loaded + 2);
    expect(window.documents.at(-1)).toContain(focus!);
    host.dispose();
  });

  it.each([1, 5, 6, 500])("renders all %i tasks and dispatches only current actions from the last row", (count) => {
    const windows: FakeWindow[] = [], actions: DesktopNativeTaskStatusAction[] = [];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [
        { id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } },
        { id: 2, name: "Small", primary: false, bounds: { x: 1200, y: 0, width: 340, height: 420 } }
      ],
      createWindow: bounds => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: action => actions.push(action), onNewTask: () => undefined, onOpenSettings: () => undefined,
      onToggleSounds: () => undefined, playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    const tasks = Array.from({ length: count }, (_, index) => ({
      sessionId: `task-${index}`, title: `Task ${index}`, detail: "", phase: "interaction", interactionKind: "permission",
      activityLines: [], updatedAt: count - index,
      permission: { interactionId: `permission-${index}`, generation: "8", allow: true, allowForSession: false, deny: true }
    }));
    const publish = (revision: string, sessions: typeof tasks) =>
      host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision, locale: "en", sessions }));
    publish("1", tasks);
    const [primary, small] = windows;
    expect(small?.documents.at(-1)?.match(/<article class="task-row\b/gu)).toHaveLength(1);
    small?.navigate?.("joko-task-status://toggle");
    const document = small?.documents.at(-1) ?? "";
    expect(document.match(/<article class="task-row\b/gu)).toHaveLength(count);
    expect(primary?.documents.at(-1)).toContain('class="compact-row"');
    expect(small?.bounds).toMatchObject({ width: 316, height: Math.min(396, 72 + count * 148) });

    const last = tasks.at(-1)!;
    const row = document.split("<article").at(-1)!;
    const focus = row.match(/class="focus-action" href="([^"]+)"/u)?.[1];
    const permission = row.match(/href="([^"]+decision=allow)"/u)?.[1];
    expect(focus).toBeDefined(); expect(permission).toBeDefined();
    small?.navigate?.(focus!);
    small?.navigate?.(permission!);
    expect(actions).toEqual([
      { kind: "focus", sessionId: last.sessionId },
      { kind: "permission", sessionId: last.sessionId, interactionId: last.permission.interactionId, generation: "8", decision: "allow" }
    ]);
    publish("2", tasks.map(task => task === last ? { ...task, permission: { ...task.permission, generation: "9" } } : task));
    expect(small?.documents.at(-1)).toContain(`interactionId=${last.permission.interactionId}&generation=9`);
    small?.navigate?.(permission!);
    expect(actions).toHaveLength(2);
    host.dispose();
  });

  it("uses hover intent and leave grace for deliberate ambient expansion", () => {
    const clock = new FakeClock();
    const windows: FakeWindow[] = [];
    let pointer = { x: -1, y: -1 };
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      getCursorPoint: () => pointer,
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: []
    }));
    pointer = { x: windows[0]!.bounds.x + 10, y: windows[0]!.bounds.y + 10 };
    clock.advance(NATIVE_TASK_STATUS_HOVER_INTENT_MS + 70);
    expect(host.surface()).toMatchObject({ mode: "expanded", policy: "manual" });

    pointer = { x: -1, y: -1 };
    clock.advance(NATIVE_TASK_STATUS_POINTER_LEAVE_GRACE_MS);
    expect(host.surface()).toMatchObject({ mode: "expanded", policy: "manual" });
    clock.advance(NATIVE_TASK_STATUS_EXPANDED_MIN_DWELL_MS);
    expect(host.surface()).toMatchObject({ mode: "compact", policy: "peek" });
    host.dispose();
    expect(clock.pending()).toBe(0);
  });

  it("expands only the hovered task-status window when all displays are enabled", () => {
    const clock = new FakeClock();
    const windows: FakeWindow[] = [];
    let pointer = { x: -1, y: -1 };
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [
        { id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1400, height: 900 } },
        { id: 2, name: "Studio", primary: false, bounds: { x: 1400, y: 0, width: 1200, height: 800 } }
      ],
      getCursorPoint: () => pointer,
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [{
        sessionId: "task", title: "Task", detail: "", phase: "running", activityLines: [], updatedAt: 1
      }]
    }));
    expect(windows.map((window) => window.bounds.height)).toEqual([46, 46]);

    pointer = { x: windows[1]!.bounds.x + 10, y: windows[1]!.bounds.y + 10 };
    clock.advance(NATIVE_TASK_STATUS_HOVER_INTENT_MS + 70);
    expect(windows.map((window) => window.bounds.height)).toEqual([46, 220]);
    expect(windows[0]?.documents.at(-1)).toContain('class="compact-row');
    expect(windows[1]?.documents.at(-1)).toContain('class="expanded-shell');

    pointer = { x: windows[0]!.bounds.x + 10, y: windows[0]!.bounds.y + 10 };
    clock.advance(50);
    expect(windows.map((window) => window.bounds.height)).toEqual([220, 46]);
    host.dispose();
  });

  it("restores and updates per-display horizontal placement and width", () => {
    const windows: FakeWindow[] = [];
    const saved: unknown[] = [];
    const display = { id: 11, name: "Studio", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } };
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [display],
      getLayoutPreferences: () => [{
        displayId: 2,
        displayName: "Studio",
        displayIndex: 0,
        displayBounds: display.bounds,
        centerXRatio: 0.25,
        compactWidth: 500,
        expandedWidth: 700
      }],
      onLayoutPreference: (preference) => { saved.push(preference); },
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [{
        sessionId: "task", title: "Task", detail: "", phase: "running", activityLines: [], updatedAt: 1
      }]
    }));
    expect(windows[0]?.bounds).toMatchObject({ x: 150, width: 500, y: 6, height: 46 });

    windows[0]?.changeBounds({ x: 300, y: 200, width: 600, height: 200 });
    expect(windows[0]?.bounds).toMatchObject({ x: 300, width: 600, y: 6, height: 46 });
    expect(saved).toEqual([expect.objectContaining({
      displayId: 11,
      displayName: "Studio",
      displayIndex: 0,
      centerXRatio: 0.375,
      compactWidth: 600,
      expandedWidth: 700
    })]);

    windows[0]?.navigate?.("joko-task-status://toggle");
    expect(windows[0]?.bounds).toMatchObject({ width: 700, height: 220 });
    windows[0]?.changeBounds({ x: 250, y: 200, width: 750, height: 300 });
    expect(saved.at(-1)).toEqual(expect.objectContaining({
      compactWidth: 600,
      expandedWidth: 750
    }));
  });

  it("restores the committed window placement when a layout write fails", async () => {
    const windows: FakeWindow[] = [];
    let writes = 0;
    const display = { id: 11, name: "Studio", primary: true, bounds: { x: 0, y: 0, width: 1600, height: 900 } };
    const committed = {
      displayId: 11,
      displayName: "Studio",
      displayIndex: 0,
      displayBounds: display.bounds,
      centerXRatio: 0.5,
      compactWidth: 420,
      expandedWidth: 620
    };
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [display],
      getLayoutPreferences: () => [committed],
      onLayoutPreference: async () => { writes += 1; throw new Error("disk unavailable"); },
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: []
    }));
    expect(windows[0]?.bounds).toMatchObject({ x: 590, width: 420 });
    windows[0]?.changeBounds({ x: 300, y: 200, width: 600, height: 200 });
    expect(windows[0]?.bounds).toMatchObject({ x: 300, width: 600 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(writes).toBe(1);
    expect(windows[0]?.bounds).toMatchObject({ x: 590, width: 420 });
    host.dispose();
  });

  it("reveals errors for twelve seconds and completions for eight while retaining unread terminal tasks", () => {
    const clock = new FakeClock();
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => new FakeWindow(bounds),
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({ ownerId: "owner", revision: "1", locale: "en", sessions: [] }));
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "2", locale: "en", sessions: [
        { sessionId: "error", title: "Error", detail: "", phase: "error", activityLines: [], updatedAt: 3 },
        { sessionId: "complete", title: "Complete", detail: "", phase: "completed", activityLines: [], updatedAt: 4 },
        { sessionId: "running", title: "Running", detail: "", phase: "running", activityLines: [], updatedAt: 2 }
      ]
    }));

    expect(host.surface()).toMatchObject({ policy: "transient", current: { sessionId: "error" } });
    expect(clock.pending()).toBe(1);
    clock.advance(NATIVE_TASK_STATUS_ERROR_DWELL_MS - 1);
    expect(host.surface()?.current?.sessionId).toBe("error");
    clock.advance(1);
    expect(host.surface()).toMatchObject({ policy: "transient", current: { sessionId: "complete" } });
    expect(clock.pending()).toBe(1);
    clock.advance(NATIVE_TASK_STATUS_COMPLETION_DWELL_MS);
    expect(host.surface()).toMatchObject({
      mode: "compact",
      policy: "peek",
      current: { sessionId: "error" },
      counts: { total: 3 }
    });
    expect(host.surface()?.sessions.map((session) => session.sessionId)).toEqual(["error", "complete", "running"]);
    expect(clock.pending()).toBe(1);
  });

  it("smart-suppresses every visible split interaction after five seconds and restores tasks on navigation", () => {
    const clock = new FakeClock();
    let visibleSessionIds: readonly string[] = ["ask", "plan"];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => new FakeWindow(bounds),
      getVisibleSessionIds: () => visibleSessionIds,
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.setApplicationFocused(true);
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [{
        sessionId: "ask", title: "Question", detail: "Choose an answer", phase: "interaction",
        interactionKind: "question", activityLines: [], updatedAt: 1
      }, {
        sessionId: "plan", title: "Plan", detail: "Review the plan", phase: "interaction",
        interactionKind: "plan", activityLines: [], updatedAt: 2
      }]
    }));

    expect(host.surface()).toMatchObject({ mode: "compact", policy: "blocking", counts: { total: 2 } });
    clock.advance(NATIVE_TASK_STATUS_SMART_SUPPRESSION_DWELL_MS - 1);
    expect(host.surface()?.counts.total).toBe(2);
    clock.advance(1);
    expect(host.surface()).toMatchObject({ mode: "compact", policy: "peek", counts: { total: 0 } });

    visibleSessionIds = ["plan"];
    host.refreshVisibility();
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "2", locale: "en", sessions: [{
        sessionId: "ask", title: "Question", detail: "Choose an answer", phase: "interaction",
        interactionKind: "question", activityLines: [], updatedAt: 1
      }, {
        sessionId: "plan", title: "Plan", detail: "Review the plan", phase: "interaction",
        interactionKind: "plan", activityLines: [], updatedAt: 2
      }]
    }));
    expect(host.surface()).toMatchObject({ mode: "expanded", policy: "blocking", counts: { total: 1 } });

    visibleSessionIds = ["ask"];
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "3", locale: "en", sessions: [{
        sessionId: "ask", title: "Permission", detail: "Review command", phase: "interaction",
        interactionKind: "permission", activityLines: [], updatedAt: 2,
        permission: { interactionId: "permission", generation: "1", allow: true, allowForSession: true, deny: true }
      }]
    }));
    expect(host.surface()).toMatchObject({ mode: "expanded", policy: "blocking", counts: { total: 1 } });
  });

  it("keeps the compact running task stable for the minimum dwell before switching", () => {
    const clock = new FakeClock();
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => new FakeWindow(bounds),
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [
        { sessionId: "first", title: "First", detail: "", phase: "running", activityLines: [], updatedAt: 1 }
      ]
    }));
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "2", locale: "en", sessions: [
        { sessionId: "first", title: "First", detail: "", phase: "running", activityLines: [], updatedAt: 1 },
        { sessionId: "second", title: "Second", detail: "", phase: "running", activityLines: [], updatedAt: 2 }
      ]
    }));

    expect(host.surface()?.current?.sessionId).toBe("first");
    clock.advance(NATIVE_TASK_STATUS_COMPACT_CURRENT_MIN_DWELL_MS - 1);
    expect(host.surface()?.current?.sessionId).toBe("first");
    clock.advance(1);
    expect(host.surface()?.current?.sessionId).toBe("second");
  });

  it("prunes terminal entries from the ambient list after the four-hour unread TTL", () => {
    const clock = new FakeClock();
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => new FakeWindow(bounds),
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [
        { sessionId: "error", title: "Error", detail: "", phase: "error", activityLines: [], updatedAt: 1 }
      ]
    }));
    clock.advance(NATIVE_TASK_STATUS_UNREAD_TERMINAL_TTL_MS - 1);
    expect(host.surface()?.counts.total).toBe(1);
    clock.advance(1);
    expect(host.surface()).toMatchObject({ mode: "compact", policy: "peek", counts: { total: 0 } });
  });

  it("lets a blocking interaction preempt terminal rotation and clears the resumed timer on dispose", () => {
    const clock = new FakeClock();
    const windows: FakeWindow[] = [];
    const host = createMacNativeTaskStatusHost({
      supported: true,
      getDisplays: () => [{ id: 1, name: "Primary", primary: true, bounds: { x: 0, y: 0, width: 1200, height: 800 } }],
      createWindow: (bounds) => { const window = new FakeWindow(bounds); windows.push(window); return window; },
      onAction: () => undefined,
      onNewTask: () => undefined,
      onOpenSettings: () => undefined,
      onToggleSounds: () => undefined,
      playSound: () => undefined,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer
    });
    host.setSettings({ enabled: true, display: { mode: "all" }, layout: "normal", sounds: SOUND_SETTINGS });
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "1", locale: "en", sessions: [
        { sessionId: "first", title: "First", detail: "", phase: "error", activityLines: [], updatedAt: 3 },
        { sessionId: "second", title: "Second", detail: "", phase: "completed", activityLines: [], updatedAt: 2 }
      ]
    }));
    clock.advance(1_000);
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "2", locale: "en", sessions: [
        { sessionId: "blocked", title: "Blocked", detail: "", phase: "interaction", interactionKind: "permission", activityLines: [], updatedAt: 4 },
        { sessionId: "first", title: "First", detail: "", phase: "error", activityLines: [], updatedAt: 3 },
        { sessionId: "second", title: "Second", detail: "", phase: "completed", activityLines: [], updatedAt: 2 }
      ]
    }));
    expect(host.surface()).toMatchObject({ policy: "blocking", current: { sessionId: "blocked" } });
    expect(clock.pending()).toBe(1);

    clock.advance(NATIVE_TASK_STATUS_ERROR_DWELL_MS);
    host.publish(parseDesktopNativeTaskStatusSnapshot({
      ownerId: "owner", revision: "3", locale: "en", sessions: [
        { sessionId: "first", title: "First", detail: "", phase: "error", activityLines: [], updatedAt: 3 },
        { sessionId: "second", title: "Second", detail: "", phase: "completed", activityLines: [], updatedAt: 2 }
      ]
    }));
    expect(host.surface()).toMatchObject({ policy: "transient", current: { sessionId: "second" } });
    expect(clock.pending()).toBe(1);

    host.dispose();
    expect(clock.pending()).toBe(0);
    expect(windows.every((window) => window.destroyed)).toBe(true);
  });
});
