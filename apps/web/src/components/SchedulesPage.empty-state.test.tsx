// @vitest-environment jsdom

import { Suspense, act, cloneElement, use, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { emptySnapshot, type ScheduleView, type SessionView, type TargetView, type TimelineHistoryCursorView } from "../model.js";
import { stageUsageLimitScheduleIntent } from "../usage-limit-recovery.js";
import { SchedulesPage } from "./SchedulesPage.js";
import type { Translator } from "./types.js";

const roots: Root[] = [];

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
});

describe("SchedulesPage empty states", () => {
  it("renders one onboarding state and one create action when the schedule database is empty", async () => {
    const container = await renderSchedules([]);

    expect(container.querySelector(".schedule-master")).toBeNull();
    expect(container.querySelectorAll(".schedule-onboarding-empty")).toHaveLength(1);
    expect(container.textContent).toContain("scheduler.empty");
    expect(container.textContent).not.toContain("scheduler.filterEmpty");
    expect(buttonsWithText(container, "scheduler.new")).toHaveLength(1);
  });

  it("keeps the list-level no-match state without showing onboarding when a filter hides existing schedules", async () => {
    window.localStorage.setItem("joko.scheduler.statusFilter", "active");
    const container = await renderSchedules([pausedSchedule()]);

    expect(container.querySelector(".schedule-master")).not.toBeNull();
    expect(container.querySelector(".schedule-master__empty")?.textContent).toBe("scheduler.filterEmpty");
    expect(container.querySelector(".schedule-onboarding-empty")).toBeNull();
    expect(container.textContent).not.toContain("scheduler.emptyBody");
    expect(buttonsWithText(container, "scheduler.new")).toHaveLength(1);
  });

  it("consumes a usage-reset intent by opening a prefilled one-shot editor", async () => {
    stageUsageLimitScheduleIntent("session-missing", { resetAtMs: Date.now() + 3_600_000 });
    await renderSchedules([]);

    const form = document.querySelector<HTMLFormElement>(".schedule-editor");
    expect(form).not.toBeNull();
    expect(form?.querySelector<HTMLInputElement>('input[value="scheduler.usageLimitRecoveryName"]')).not.toBeNull();
    expect(form?.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("scheduler.usageLimitRecoveryPrompt");
    expect(form?.querySelector<HTMLSelectElement>('select')?.value).not.toBeUndefined();
    expect([...form?.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]') ?? []]
      .some((input) => input.value.length > 0)).toBe(true);
  });

  it("keeps the recovery intent when the first render of Schedules suspends before commit", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    function PendingLayout() { use(gate); return null; }
    stageUsageLimitScheduleIntent("session-missing", { resetAtMs: Date.now() + 3_600_000 });
    await renderSchedules([], [], undefined, undefined, page => (
      <Suspense fallback={<span>Loading route</span>}>{page}<PendingLayout /></Suspense>
    ));
    expect(document.body.textContent).toContain("Loading route");
    expect(document.querySelector(".schedule-editor")).toBeNull();
    await act(async () => release());
    expect(document.querySelector<HTMLTextAreaElement>(".schedule-editor textarea")?.value).toBe("scheduler.usageLimitRecoveryPrompt");
  });

  it("retires a recovery intent whose source connection has changed", async () => {
    stageUsageLimitScheduleIntent("session-missing", { resetAtMs: Date.now() + 3_600_000 }, {
      serverId: "original-node", profileId: "original-profile", connectionGeneration: 1
    });
    await renderSchedules([]);
    expect(document.querySelector(".schedule-editor")).toBeNull();
  });

  it("can save the later repeated recovery time after the first occurrence has passed", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2027-11-07T06:00:00Z"));
    const zoneOptions = Intl.DateTimeFormat().resolvedOptions();
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ ...zoneOptions, timeZone: "America/New_York" });
    const task: SessionView = {
      id: "quota-task", backendId: "backend", targetId: "target", name: "Quota task", state: "idle",
      pinned: false, archived: false, generation: 1n, fastMode: false, permissionMode: "ask", planMode: false, updatedAt: 1
    };
    const target: TargetView = {
      id: "target", backendId: task.backendId, workspaceId: "workspace", workspaceName: "Project", name: "Project",
      revision: 1n, trusted: true, pinned: false, archived: false
    };
    const resetAt = Date.parse("2027-11-07T06:30:00Z");
    const saveSchedule = vi.fn<AppController["saveSchedule"]>(async () => undefined);
    try {
      stageUsageLimitScheduleIntent(task.id, { resetAtMs: resetAt });
      await renderSchedules([], [task], undefined, { targets: [target], saveSchedule });
      const form = document.querySelector<HTMLFormElement>(".schedule-editor")!;
      expect(form.querySelector<HTMLInputElement>('input[type="datetime-local"]')?.value).toBe("2027-11-07T01:31");
      const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submit.disabled).toBe(false);
      await act(async () => submit.click());
      expect(saveSchedule).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({
        kind: "once", onceTriggerAt: resetAt + 60_000, sessionId: task.id
      }));
    } finally {
      zone.mockRestore();
      now.mockRestore();
    }
  });
});

describe("SchedulesPage unread history", () => {
  const historyRow = (id: string): ScheduleView["history"][number] => ({
    id, runId: id, sessionId: "", state: "completed", scheduledAt: 1, triggeredAt: 1, finishedAt: 2, zeroCost: true, costAttribution: "zero"
  });

  it("keeps a loaded older page through an ordinary controller refresh", async () => {
    const listScheduleRunHistory = vi.fn<AppController["listScheduleRunHistory"]>(async (_id, token) => ({
      history: [historyRow(token || "recent")], nextPageToken: token ? undefined : "older", totalSize: 2
    }));
    let refreshPage!: () => void;
    const container = await renderSchedules([pausedSchedule()], [], { listScheduleRunHistory }, undefined, page => {
      refreshPage = () => roots.at(-1)!.render(cloneElement(page, { controller: { ...page.props.controller } }));
      return page;
    });
    await act(async () => { buttonsWithText(container, "scheduler.loadMore")[0]!.click(); });
    expect(container.querySelectorAll(".schedule-history-card")).toHaveLength(2);
    await act(async () => refreshPage());
    expect(container.querySelectorAll(".schedule-history-card")).toHaveLength(2);
    expect(listScheduleRunHistory).toHaveBeenCalledTimes(2);
  });

  it("keeps a late mark-all-read receipt on the original schedule", async () => {
    const first = { ...pausedSchedule(), id: "a", name: "A", unreadRunCount: 1 };
    const second = { ...first, id: "b", name: "B" };
    const listScheduleRunHistory = vi.fn<AppController["listScheduleRunHistory"]>(async id => ({ history: [historyRow(id)], totalSize: 1 }));
    let finish!: (count: number) => void;
    const markScheduleRunsRead = vi.fn(() => new Promise<number>(resolve => { finish = resolve; }));
    const container = await renderSchedules([first, second], [], { listScheduleRunHistory, markScheduleRunsRead, refresh: vi.fn(async () => {}) });
    await act(async () => { buttonsWithText(container, "scheduler.markScheduleRunsRead")[0]!.click(); });
    expect(markScheduleRunsRead).toHaveBeenCalledWith(first.id);
    await act(async () => { container.querySelectorAll<HTMLButtonElement>(".schedule-master__row-main")[1]!.click(); });
    expect(container.querySelector(".schedule-detail__header h2")?.textContent).toBe(second.name);
    await act(async () => finish(1));
    expect(container.querySelector(".schedule-history-card.is-unread")).not.toBeNull();
    expect(container.querySelector(".schedule-history__notice")).toBeNull();
    expect(buttonsWithText(container, "scheduler.markScheduleRunsRead")[0]?.disabled).toBe(false);
  });

  it("loads the bound Automation's successful history when its task is unavailable", async () => {
    const schedule: ScheduleView = {
      ...pausedSchedule(), id: "bound-manual", name: "Retained Automation", enabled: true,
      sessionMode: "bound", sessionId: "deleted-task", executionMode: "agent", script: undefined
    };
    const listScheduleRunHistory = vi.fn<AppController["listScheduleRunHistory"]>(async () => ({
      history: [{ id: "7", runId: "original-run", sessionId: "deleted-task", state: "completed", scheduledAt: 1,
        triggeredAt: 1, finishedAt: 3, zeroCost: true, costAttribution: "zero" }], totalSize: 1
    }));
    const runSchedule = vi.fn<AppController["runSchedule"]>(async () => { throw new Error("Deleted task dispatched"); });
    const container = await renderSchedules([schedule], [], { listScheduleRunHistory, runSchedule });

    expect(listScheduleRunHistory).toHaveBeenCalledExactlyOnceWith(schedule.id, "", 20);
    expect(container.querySelector(".schedule-detail__header h2")?.textContent).toBe(schedule.name);
    const card = container.querySelector(".schedule-history-card");
    expect(card?.textContent).toContain("scheduler.runCompleted");
    expect(card?.textContent).toContain("scheduler.runTaskUnavailable");
    expect(card?.querySelector('[aria-label="scheduler.openRunTask"]')).toBeNull();
    const row = container.querySelector<HTMLButtonElement>(`button[aria-label="scheduler.runNow · ${schedule.name}"]`);
    const detail = buttonsWithText(container, "scheduler.runNow")[0];
    expect(row?.disabled).toBe(true);
    expect(detail?.disabled).toBe(true);
    await act(async () => { row?.click(); detail?.click(); });
    expect(runSchedule).not.toHaveBeenCalled();
  });

  it("acknowledges scheduled task attention using its current receipt before marking history read", async () => {
    const subjectCursor = { sequence: 10n, generation: 1n, opaqueToken: "subject" };
    const errorCursor = { ...subjectCursor, sequence: 13n, opaqueToken: "error-acknowledgement" };
    const completionSubject = { ...subjectCursor, sequence: 14n, opaqueToken: "completion-subject" };
    const completionCursor = { ...subjectCursor, sequence: 17n, opaqueToken: "completion-acknowledgement" };
    const schedule = { ...pausedSchedule(), unreadRunCount: 2 };
    const task: SessionView = {
      id: "scheduled-error", backendId: schedule.backendId, targetId: schedule.targetId, name: "Failed scheduled task",
      state: "idle", pinned: false, archived: false, generation: 1n, fastMode: false, permissionMode: "ask", planMode: false,
      updatedAt: 1, automationOrigin: { kind: "scheduler", scheduleId: schedule.id },
      attention: { kind: "error", unread: true, subjectCursor, attentionCursor: errorCursor, readThroughCursor: subjectCursor, updatedAt: 1 }
    };
    const done: SessionView = { ...task, id: "scheduled-completion", name: "Completed scheduled task",
      attention: { kind: "done", unread: true, subjectCursor: completionSubject, attentionCursor: completionCursor,
        readThroughCursor: completionSubject, updatedAt: 1 } };
    const acknowledgeSessionError = vi.fn(async (_id: string, cursor: TimelineHistoryCursorView) => {
      if (cursor !== errorCursor) throw new Error("Stale error cursor");
    });
    const acknowledgeSessionAttention = vi.fn(async (_id: string, cursor: TimelineHistoryCursorView) => {
      if (cursor !== completionCursor) throw new Error("Stale completion cursor");
    });
    const markAllScheduleRunsRead = vi.fn(async () => 2);
    const refresh = vi.fn(async () => undefined);
    const container = await renderSchedules([schedule], [task, done, { ...task, id: "ordinary-task", automationOrigin: undefined }], {
      acknowledgeSessionError, acknowledgeSessionAttention, markAllScheduleRunsRead, refresh
    });

    await act(async () => { buttonsWithText(container, "scheduler.markAllRunsRead")[0]!.click(); });

    expect(acknowledgeSessionError).toHaveBeenCalledExactlyOnceWith(task.id, errorCursor);
    expect(acknowledgeSessionAttention).toHaveBeenCalledExactlyOnceWith(done.id, completionCursor);
    expect(markAllScheduleRunsRead).toHaveBeenCalledOnce();
    expect(acknowledgeSessionError).toHaveBeenCalledBefore(markAllScheduleRunsRead);
    expect(acknowledgeSessionAttention).toHaveBeenCalledBefore(markAllScheduleRunsRead);
    expect(refresh).toHaveBeenCalledOnce();
    expect(container.querySelector(".schedule-project-notice")?.textContent).toBe("scheduler.markedRunsRead");
  });
});

async function renderSchedules(schedules: readonly ScheduleView[], sessions: readonly SessionView[] = [],
  historyActions?: Partial<Pick<AppController, "acknowledgeSessionError" | "acknowledgeSessionAttention" | "markAllScheduleRunsRead"
    | "refresh" | "listScheduleRunHistory" | "markScheduleRunsRead" | "runSchedule">>,
  editor?: { readonly targets: readonly TargetView[]; readonly saveSchedule: AppController["saveSchedule"] },
  wrap?: (page: ReactElement<ComponentProps<typeof SchedulesPage>>) => ReactNode
): Promise<HTMLDivElement> {
  const targets = editor?.targets ?? [];
  const snapshot = { ...emptySnapshot(), revision: 1n, schedules, sessions, targets };
  const controller = {
    state: {
      snapshot,
      preferences: { ...DEFAULT_UI_PREFERENCES, navigationOpen: true },
      route: { kind: "schedules" }
    },
    navigate: vi.fn(),
    getSchedulerRuntime: vi.fn(() => new Promise<never>(() => undefined)),
    listScheduleRunHistory: vi.fn(async () => ({ history: [], totalSize: 0 })),
    refreshProviderModels: vi.fn(async () => undefined),
    ...historyActions,
    ...(editor === undefined ? {} : { saveSchedule: editor.saveSchedule })
  } as unknown as AppController;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const page = <SchedulesPage
    controller={controller}
    schedules={schedules}
    sessions={sessions}
    targets={targets}
    models={[]}
    backends={[]}
    extraDirectories={[]}
    locale="en"
    t={t}
    runAction={(_key, action) => { void action(); }}
    onOpenNavigation={vi.fn()}
    prepareSessionRemoval={async (sessions) => ({ clean: sessions.length, dirty: 0, unknown: 0 })}
  />;
  await act(async () => root.render(wrap?.(page) ?? page));
  return container;
}

function pausedSchedule(): ScheduleView {
  return {
    id: "paused",
    name: "Paused schedule",
    source: "user",
    backendId: "backend",
    targetId: "target",
    sessionMode: "fresh",
    enabled: false,
    kind: "manual",
    expression: "",
    timezone: "UTC",
    inputText: "",
    executionMode: "script",
    script: { command: "node automation.mjs", capabilities: [] },
    useWorktree: false,
    refreshWorktreeRemote: false,
    permissionMode: "ask",
    planMode: false,
    extraDirectoryIds: [],
    silentWhenIdle: false,
    notifyDesktop: true,
    overlapPolicy: "queue",
    misfirePolicy: "runOnce",
    unreadRunCount: 0,
    history: []
  };
}

const t: Translator = (key) => String(key);

function buttonsWithText(container: ParentNode, text: string): readonly HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>("button")]
    .filter((button) => button.textContent?.trim() === text);
}
