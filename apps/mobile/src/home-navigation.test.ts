import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { clone, create } from "@bufbuild/protobuf";
import { InteractionState, PartnerGlanceRowSchema, ScheduleRunOutcome, SessionAttentionKind } from "@joko/contracts";
import { NativeSessionBindingSchema, ScheduleSchema, ScheduleState, SessionDerivationKind, SessionDerivationOriginSchema, SessionPairedWorkerOriginSchema, SessionSchema, SessionSnoozeSchema, SessionState, SnapshotSchema, TargetState, WorkspaceKind } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import type { MobileWindowGeometry } from "./mobile-window-geometry";
import {
  DEFAULT_MOBILE_HOME_DISPLAY, mobilePartnerTasks, type MobileHomeContentFilters,
  FULL_SWIPE_PERCENT,
  WIDE_SESSION_NAV_MIN_WIDTH,
  buildMobileHomeSections,
  mobileTaskInboxWakeAt,
  buildMobileHomeNavigationLayout,
  buildWideSessionNavLayout,
  createSwipeRowRegistry,
  matchesMobileHomeSearchName,
  previewMobileHomeProject,
  resolveSwipeRelease,
  shouldClaimHorizontalSwipe,
  shouldCloseDrawer
} from "./home-navigation";

const snapshot = create(SnapshotSchema, {
  generation: 1n,
  targets: [
    { targetId: "project", workspaceId: "project-workspace", backendId: "backend", displayName: "Joko source", state: TargetState.ACTIVE },
    { targetId: "dialogue", workspaceId: "dialogue-workspace", backendId: "backend", displayName: "General", state: TargetState.ACTIVE }
  ],
  workspaces: [
    { workspaceId: "project-workspace", targetId: "project", displayName: "Joko", kind: WorkspaceKind.USER_PROJECT },
    { workspaceId: "dialogue-workspace", targetId: "dialogue", displayName: "Dialogue", kind: WorkspaceKind.MANAGED_DIALOGUE }
  ],
  sessions: [
    { sessionId: "pinned", backendId: "backend", targetId: "project", projectId: "project", displayName: "Pinned task", state: SessionState.IDLE,
      pinned: true, lastActivityAt: { seconds: 20n } },
    { sessionId: "project-new", backendId: "backend", targetId: "project", projectId: "project", displayName: "Implementation", state: SessionState.IDLE,
      lastActivityAt: { seconds: 15n } },
    { sessionId: "dialogue", backendId: "backend", targetId: "dialogue", projectId: "dialogue", displayName: "Notes", state: SessionState.IDLE,
      lastActivityAt: { seconds: 10n } },
    { sessionId: "archived", backendId: "backend", targetId: "project", projectId: "project", displayName: "Old work", state: SessionState.ARCHIVED,
      archived: true, lastActivityAt: { seconds: 30n } },
    { sessionId: "same-b", backendId: "backend", targetId: "project", projectId: "project", displayName: "Same B", state: SessionState.IDLE,
      lastActivityAt: { seconds: 5n } },
    { sessionId: "same-a", backendId: "backend", targetId: "project", projectId: "project", displayName: "Same A", state: SessionState.IDLE,
      lastActivityAt: { seconds: 5n } }
  ]
});

const labels = { dialogue: "Dialogue", project: "Project", pinned: "Pinned" } as const;

describe("mobile Home presentation", () => {
  it("filters hidden Partner channels on their declared source, project, time, Backend and original creator", () => {
    const channel = create(PartnerGlanceRowSchema, { sessionId: "room", targetId: "guest", creatorPartnerId: "ada", online: true,
      readOnly: true, generation: 1n, channel: { pinned: true, installationId: "original", activityAt: timestampFromMs(100),
        backendId: "pi", bindingKey: "binding", connectionKey: "connection", displayName: "chat", sessionRevision: { value: 1n } } });
    const data = create(SnapshotSchema);
    const visible = (filter: Partial<MobileHomeContentFilters>) => mobilePartnerTasks([channel], data, 90_000_000,
      { ...DEFAULT_MOBILE_HOME_DISPLAY, ...filter }, "device").sidebar;
    expect(visible({ backendId: "pi", hideScheduledTasks: true, lastActivity: "3d", projectFilter: ["dialogue"],
      creators: [{ profileScope: "device", partnerId: "ada" }], taskSource: [{ profileScope: "device", installationId: "original" }] })).toEqual([channel]);
    expect(visible({ hideMessagingTasks: true })).toEqual([]);
    expect(visible({ taskSource: "ordinary" })).toEqual([]);
    expect(visible({ taskSource: [{ profileScope: "other", installationId: "original" }] })).toEqual([]);
    expect(visible({ lastActivity: "1d" })).toEqual([]);
    expect(visible({ creators: "none" })).toEqual([]);
    expect(visible({ backendId: "other" })).toEqual([]);
    expect(visible({ projectFilter: ["project:other"] })).toEqual([]);
    data.sessions.push(create(SessionSchema, { sessionId: "room" }));
    expect(visible({})).toEqual([]);
  });
  it("keeps actionable children in owner and offline content filters and drops acknowledged receipts", () => {
    const child = (sessionId: string, state = SessionState.IDLE) => create(SessionSchema, {
      sessionId, state, backendId: "pi", displayName: sessionId, targetId: "dialogue", listOrigin: { createdByTask: true }
    });
    const data = create(SnapshotSchema, {
      sessions: [child("hidden"), child("waiting", SessionState.WAITING), child("error", SessionState.ERROR),
        child("running", SessionState.RUNNING), child("pending"), child("failed"), child("read"), child("attention"),
        child("group"), child("partner"), child("routine"), child("im")],
      interactions: [{ state: InteractionState.PENDING, sessionId: "pending" }, { sessionId: "hidden" }],
      schedules: [{ recentRuns: [
        { sessionId: "failed", finishedAt: timestampFromMs(1000), outcome: ScheduleRunOutcome.FAILED },
        { sessionId: "read", finishedAt: timestampFromMs(1000), outcome: ScheduleRunOutcome.FAILED, readAt: timestampFromMs(1001) }
      ] }]
    });
    Object.assign(data.sessions[7]!, { attention: { unread: true, kind: SessionAttentionKind.ERROR } });
    data.sessions[8]!.listOrigin!.groupAssistant = true;
    data.sessions[9]!.listOrigin!.partnerId = "riley";
    data.sessions[10]!.listOrigin!.partnerRoutine = true;
    data.sessions[11]!.messagingOrigin = true;
    const ids = (filters: Partial<MobileHomeContentFilters>) => buildMobileHomeSections({ snapshot: data, statusFilter: "active",
      labels, query: "", display: { ...DEFAULT_MOBILE_HOME_DISPLAY, ...filters } })
      .flatMap(section => section.items.map(item => item.session.sessionId)).sort();
    expect(ids({ hideTaskCreated: true })).toEqual(["attention", "error", "failed", "pending", "waiting"]);
    data.interactions = [];
    data.schedules[0]!.recentRuns[0]!.readAt = timestampFromMs(1002);
    data.sessions[7]!.attention!.unread = false;
    expect(ids({ hideTaskCreated: true })).toEqual(["error", "waiting"]);
    expect(ids({ creators: "none", hideScheduledTasks: true, hideMessagingTasks: true })).toEqual(
      ["attention", "error", "failed", "hidden", "pending", "read", "running", "waiting"]);
  });

  it("binds creators and plugin instances to the pairing for ordinary, search, inbox and expanded partner tasks", () => {
    const source = { installationId: "plugin-1", profileScope: "pair-a" };
    const selection = { ...DEFAULT_MOBILE_HOME_DISPLAY, backendId: ["pi", "codex"], taskSource: [source],
      creators: [{ profileScope: "pair-a", partnerId: "lee" }, { profileScope: "pair-b", partnerId: "other" }] };
    const data = create(SnapshotSchema, {
      backends: [{ backendId: "pi" }, { backendId: "codex" }, { backendId: "claude" }],
      sessions: ["a", "b", "c", "d", "e", "f"].map((id, index) => ({
        sessionId: id, displayName: "Report " + id, state: SessionState.WAITING, targetId: "workspace",
        nativeBinding: { runtimeGeneration: 7n }, backendId: ["pi", "codex", "claude", "pi", "pi", "pi"][index]!,
        listOrigin: { partnerId: index === 4 ? "other" : "lee" },
        ...(index === 5 ? {} : { taskSource: { extensionId: "extension", installationId: index === 3 ? "plugin-2" : "plugin-1" } })
      }))
    });
    const inboxLabels = { inbox: "Inbox", working: "Working", snoozed: "Later", archived: "Archived" };
    for (const extra of [{ query: "" }, { query: "", inboxLabels }, { query: "Report" }]) {
      const ids = (profileScope: string, filters: MobileHomeContentFilters = selection) => {
        const display = { ...DEFAULT_MOBILE_HOME_DISPLAY, ...filters };
        return buildMobileHomeSections({ snapshot: data, statusFilter: "active", labels, profileScope,
          display, searchDisplay: display, ...extra }).flatMap(section => section.items.map(item => item.session.sessionId)).sort();
      };
      expect(ids("pair-a")).toEqual(["a", "b"]);
      expect(ids("pair-b")).toEqual([]);
      expect(ids("pair-b", { ...selection, taskSource: "plugins" })).toEqual(["e"]);
      expect(ids("pair-a", { ...selection, taskSource: "ordinary" })).toEqual(["f"]);
    }
    const rows = data.sessions.map(item => create(PartnerGlanceRowSchema, {
      sessionId: item.sessionId, targetId: item.targetId, generation: 7n, online: true
    }));
    expect(mobilePartnerTasks(rows, data, 5000, selection, "pair-a").sidebar.map(row => row.sessionId).sort()).toEqual(["a", "b"]);
    expect(mobilePartnerTasks(rows, data, 5000, selection, "pair-b").sidebar).toEqual([]);
    rows[0]!.generation = 6n;
    expect(mobilePartnerTasks(rows, data, 5000, selection, "pair-a").sidebar.map(row => row.sessionId)).toEqual(["b"]);
  });

  it("drops Worker observations and applies the original inbox receipts and timed follow-up to Partner tasks", () => {
    const ids = ["local", "remote", "released", "handled", "reopened", "next", "pending"];
    const data = create(SnapshotSchema, {
      sessions: ids.map(sessionId => ({
        sessionId, targetId: "workspace", nativeBinding: { runtimeGeneration: 7n }, state: SessionState.IDLE,
        collaborationWorker: sessionId === "local",
        ...(sessionId === "remote" || sessionId === "released" ? { pairedWorkerOrigin: { released: sessionId === "released" } } : {}),
        ...(sessionId === "handled" || sessionId === "reopened" ? { inboxSnoozeAllowed: false,
          inboxCompletion: { keepOpen: true, retentionKey: sessionId, showCompleted: sessionId === "handled",
            ...(sessionId === "handled" ? { handledAt: timestampFromMs(1_000) } : {}) } }
          : { inboxAutoRunHoldUntil: timestampFromMs(sessionId === "next" ? 90_000 : 60_000) })
      })),
      interactions: [{ state: InteractionState.PENDING, sessionId: "pending" }]
    });
    const rows = ids.map(sessionId => create(PartnerGlanceRowSchema, { sessionId, targetId: "workspace", generation: 7n, online: true }));
    const current = mobilePartnerTasks(rows, data, 59_999);
    const grouped = (items: typeof current.grouped.inbox) => items.map(item => item.row.sessionId);
    expect(grouped(current.grouped.recent)).toEqual([]);
    expect(grouped(current.grouped.archived)).toEqual(["handled"]);
    expect(grouped(current.grouped.inbox)).toEqual(["reopened", "pending"]);
    expect(grouped(current.grouped.working)).toEqual(["next"]);
    expect(current.sidebar.map(row => row.sessionId)).toEqual(["pending", "next", "reopened"]);
    expect(current.matched.size).toBe(4);
    expect(current.nextWake).toBe(60_000);
    expect(mobilePartnerTasks(rows, data, 60_000).nextWake).toBe(90_000);
    expect(grouped(mobilePartnerTasks(rows, data, 90_000).grouped.inbox)).toEqual(["reopened", "next", "pending"]);
  });

  it("shows a Lead with a running Worker in Working and keeps its own Session idle", () => {
    const options = { snapshot, statusFilter: "active" as const, query: "", labels,
      inboxLabels: { inbox: "Inbox", working: "Working", snoozed: "Snoozed", archived: "Archived" } };
    const working = buildMobileHomeSections({ ...options, activeCollaborationLeadSessionIds: new Set(["project-new", "archived"]) });
    expect(working.find(section => section.key === "working")?.items).toMatchObject([
      { session: { sessionId: "project-new", state: SessionState.IDLE }, workerRunning: true }
    ]);
    expect(working.find(section => section.key === "archived")?.items[0]?.workerRunning).toBeUndefined();
    expect(buildMobileHomeSections(options).find(section => section.key === "working")?.items ?? []).toEqual([]);

    const prioritized = buildMobileHomeSections({
      snapshot,
      statusFilter: "active",
      query: "",
      labels,
      display: { ...DEFAULT_MOBILE_HOME_DISPLAY, sortBy: "priority" },
      activeCollaborationLeadSessionIds: new Set(["same-a"])
    });
    const projectIds = prioritized.find(section => section.key === "project:project")?.items.map(item => item.session.sessionId);
    expect(projectIds?.[0]).toBe("same-a");
    const extraIdle = Array.from({ length: 6 }, (_, index) => ({
      session: create(SessionSchema, {
        sessionId: `idle-${index}`,
        backendId: "backend",
        targetId: "project",
        state: SessionState.IDLE,
        lastActivityAt: { seconds: 1n }
      }),
      navigationName: "Joko source",
      groupKind: "project" as const,
      groupKey: "project:project",
      groupTitle: "Joko source"
    }));
    const workerLead = {
      ...extraIdle[0]!,
      session: create(SessionSchema, {
        sessionId: "worker-lead",
        backendId: "backend",
        targetId: "project",
        state: SessionState.IDLE,
        lastActivityAt: { seconds: 1n }
      }),
      workerRunning: true as const
    };
    const preview = previewMobileHomeProject([...extraIdle, workerLead], new Set(), 1_000_000_000);
    expect(preview.some(item => item.session.sessionId === "worker-lead")).toBe(true);
  });

  it("rechecks the timed follow-up after the earlier snooze deadline and keeps waiting tasks actionable", () => {
    const next = create(SessionSchema, { ...snapshot.sessions[0]!, sessionId: "next", state: SessionState.IDLE, archived: false,
      pinned: false, inboxSnoozeAllowed: true, inboxAutoRunHoldUntil: timestampFromMs(90_000),
      snooze: create(SessionSnoozeSchema, { setAt: timestampFromMs(1_000), until: timestampFromMs(60_000) }) });
    const section = (now: number) => buildMobileHomeSections({ snapshot: create(SnapshotSchema, { ...snapshot, sessions: [next] }),
      statusFilter: "all", query: "", labels, now, inboxLabels: { inbox: "Inbox", working: "Working", snoozed: "Later", archived: "Archived" } })
      .find(row => row.items.length)?.key;
    expect(mobileTaskInboxWakeAt(next, 59_999)).toBe(60_000);
    expect(section(59_999)).toBe("snoozed");
    expect(mobileTaskInboxWakeAt(next, 60_000)).toBe(90_000);
    expect(section(89_999)).toBe("working");
    expect(section(90_000)).toBe("inbox");
    next.state = SessionState.WAITING;
    expect(section(60_000)).toBe("inbox");
  });

  it("retires the original error on its deadline without consuming it or hiding a pending request", () => {
    const data = create(SnapshotSchema, { sessions: [{ sessionId: "task", displayName: "Task", state: SessionState.IDLE,
      backendId: "backend", targetId: "dialogue", pinned: true, inboxSnoozeAllowed: true, lastActivityAt: timestampFromMs(1000),
      attention: { kind: SessionAttentionKind.ERROR, unread: true, updatedAt: timestampFromMs(1900), errorExpiresAt: timestampFromMs(2000) } }] });
    const task = data.sessions[0]!;
    const group = (now: number) => buildMobileHomeSections({ snapshot: data, statusFilter: "all", labels, query: "", now,
      inboxLabels: { inbox: "Inbox", working: "Working", snoozed: "Later", archived: "Archived" } }).map(item => item.key);
    expect(group(1999)).toEqual(["inbox"]);
    expect(group(2000)).toEqual([]);
    expect(mobileTaskInboxWakeAt(task, 1999)).toBe(2000);
    expect(mobileTaskInboxWakeAt(task, 2000)).toBe(Infinity);
    expect(task.attention?.unread).toBe(true);
    data.interactions = create(SnapshotSchema, { interactions: [{ state: InteractionState.PENDING, sessionId: "task" }] }).interactions;
    expect(group(2000)).toEqual(["inbox"]);
    data.interactions = [];
    task.attention!.kind = SessionAttentionKind.DONE;
    task.attention!.errorExpiresAt = undefined;
    expect(group(2001)).toEqual(["inbox"]);
  });

  it("keeps schedule notices distinct from the original acknowledgement time and retires only matching failures", () => {
    const data = create(SnapshotSchema, { sessions: [{ sessionId: "task", displayName: "Task", state: SessionState.IDLE,
      backendId: "backend", targetId: "dialogue", nativeBinding: { runtimeGeneration: 1n },
      inboxSnoozeAllowed: true, lastActivityAt: timestampFromMs(900) }],
      schedules: [{ scheduleId: "schedule", state: ScheduleState.ENABLED, sessionId: "task", recentRuns: [
        { triggerId: "9", sessionId: "task", triggeredAt: timestampFromMs(950), finishedAt: timestampFromMs(1000),
          outcome: ScheduleRunOutcome.FAILED, preRun: { decision: "block", status: "failed", checkSource: "pr-status" } },
        { triggerId: "10", triggeredAt: timestampFromMs(950), finishedAt: timestampFromMs(1100), outcome: ScheduleRunOutcome.SKIPPED,
          preRun: { status: "skipped", decision: "skip", checkSucceeded: true, exitCode: 2 } }
      ] }] });
    const group = () => buildMobileHomeSections({ snapshot: data, statusFilter: "all", labels, query: "", now: 1500,
      inboxLabels: { inbox: "Inbox", working: "Working", snoozed: "Later", archived: "Archived" } })
      .map(section => [section.key, section.items[0]?.unreadRunAt]);
    const [failure, probe] = data.schedules[0]!.recentRuns;
    expect(group()).toEqual([["inbox", 1000]]);
    probe!.preRun!.checkSource = "pr-status";
    probe!.preRun!.exitCode = undefined;
    expect(group()).toEqual([["working", 1000]]);
    probe!.preRun!.stdoutTruncated = true;
    expect(group()).toEqual([["inbox", 1000]]);
    probe!.outcome = ScheduleRunOutcome.SUCCEEDED;
    probe!.readAt = timestampFromMs(1200);
    expect(group()).toEqual([["working", 1000]]);
    data.schedules[0]!.recentRuns.pop();
    failure!.outcome = ScheduleRunOutcome.ABORTED;
    expect(group()).toEqual([["working", 1000]]);
    data.sessions[0]!.state = SessionState.RUNNING;
    failure!.outcome = ScheduleRunOutcome.INTERRUPTED;
    expect(group()).toEqual([["inbox", 1000]]);
    failure!.failureDismissedAt = timestampFromMs(1300);
    expect(group()).toEqual([["working", 1000]]);
    failure!.readAt = timestampFromMs(1400);
    expect(group()).toEqual([["working", undefined]]);
    data.sessions[0]!.state = SessionState.IDLE;
    const row = create(PartnerGlanceRowSchema, { sessionId: "task", targetId: "dialogue", generation: 1n, online: true });
    const glance = () => mobilePartnerTasks([row], data, 1500).grouped.inbox;
    expect(glance()).toEqual([]);
    failure!.outcome = ScheduleRunOutcome.SUCCEEDED;
    failure!.readAt = undefined;
    failure!.failureDismissedAt = undefined;
    expect(glance()).toMatchObject([{ unread: true }]);
    failure!.outcome = ScheduleRunOutcome.INTERRUPTED;
    expect(glance()).toMatchObject([{ unread: false }]);
  });

  it("places snoozes before activity and keeps a subscribed task working after its result has been read", () => {
    const indefinite = create(SessionSnoozeSchema, { setAt: { seconds: 1n } });
    const sessions = snapshot.sessions.map(session => {
      if (session.sessionId === "dialogue") return { ...session, state: SessionState.WAITING, snooze: indefinite };
      if (session.sessionId === "project-new") return { ...session, snooze: create(SessionSnoozeSchema, { setAt: { seconds: 1n }, until: { seconds: 90n } }) };
      if (session.sessionId === "archived") return { ...session, snooze: indefinite };
      if (session.sessionId === "same-a") return { ...session, inboxSnoozeAllowed: false };
      return session;
    });
    const input = create(SnapshotSchema, { ...snapshot, sessions,
      schedules: [create(ScheduleSchema, { scheduleId: "schedule", state: ScheduleState.ENABLED, sessionId: "same-b" })] });
    const options = { snapshot: input, statusFilter: "active" as const, query: "", labels,
      inboxLabels: { inbox: "Inbox", working: "Working", snoozed: "Snoozed", archived: "Archived" } };
    const groups = (now: number) => buildMobileHomeSections({ ...options, now })
      .map(section => [section.key, section.items.map(item => item.session.sessionId)]);
    expect(groups(89_999)).toEqual([
      ["working", ["same-b"]], ["snoozed", ["project-new", "dialogue"]], ["archived", ["archived"]]
    ]);
    expect(groups(90_000)).toEqual([
      ["inbox", ["project-new"]], ["working", ["same-b"]], ["snoozed", ["dialogue"]], ["archived", ["archived"]]
    ]);
  });

  it("leaves Side Chats in the authoritative snapshot while excluding them from every ordinary navigation filter", () => {
    const input = create(SnapshotSchema, { ...snapshot, sessions: [...snapshot.sessions, {
      ...snapshot.sessions[0]!, sessionId: "aside", displayName: "Aside", pinned: true,
      derivationOrigin: create(SessionDerivationOriginSchema, { kind: SessionDerivationKind.FORK, sideChat: true, sourceSessionId: "pinned" })
    }] });
    for (const statusFilter of ["active", "archived", "all"] as const) {
      expect(buildMobileHomeSections({ snapshot: input, statusFilter, query: "aside", messageSessionIds: new Set(["aside"]), labels })
        .flatMap(section => section.items.map(item => item.session.sessionId))).not.toContain("aside");
    }
    expect(input.sessions.find(session => session.sessionId === "aside")?.hidden).toBe(false);
  });

  it("shows released paired Worker history by title or body only in all-status search", () => {
    const input = create(SnapshotSchema, { ...snapshot, sessions: [true, false].map(released => ({
      ...snapshot.sessions[1]!, sessionId: released ? "released" : "active", displayName: "Review worker",
      collaborationWorker: true, archived: false, pairedWorkerOrigin: create(SessionPairedWorkerOriginSchema, { released })
    })) });
    for (const statusFilter of ["active", "archived", "all"] as const) {
      const ids = (query: string) => buildMobileHomeSections({ snapshot: input, statusFilter, query, labels,
        ...(query === "body" && { messageSessionIds: new Set(["released", "active"]) }) })
        .flatMap(section => section.items.map(item => item.session.sessionId));
      expect(ids(" ")).toEqual([]);
      expect(ids("review")).toEqual(statusFilter === "all" ? ["released"] : []);
      expect(ids("body")).toEqual(statusFilter === "all" ? ["released"] : []);
    }
  });

  it("keeps an archived collaboration Worker searchable only as history outside ordinary navigation and the inbox", () => {
    const input = create(SnapshotSchema, {
      ...snapshot,
      sessions: [
        ...snapshot.sessions,
        {
          ...snapshot.sessions[1]!,
          sessionId: "worker-active",
          displayName: "Active Worker",
          archived: false,
          collaborationWorker: true
        },
        {
          ...snapshot.sessions[3]!,
          sessionId: "worker-archived",
          displayName: "Archived Worker",
          archived: true,
          collaborationWorker: true
        }
      ]
    });
    const activeIds = buildMobileHomeSections({ snapshot: input, statusFilter: "active", query: "", labels })
      .flatMap(section => section.items.map(item => item.session.sessionId));
    expect(activeIds).not.toContain("worker-active");
    expect(activeIds).not.toContain("worker-archived");

    const archivedIds = buildMobileHomeSections({ snapshot: input, statusFilter: "archived", query: "", labels })
      .flatMap(section => section.items.map(item => item.session.sessionId));
    expect(archivedIds).not.toContain("worker-archived");
    expect(archivedIds).not.toContain("worker-active");
    const inboxLabels = { inbox: "Inbox", working: "Working", snoozed: "Later", archived: "Archived" };
    for (const extra of [{}, { inboxLabels }]) {
      const ids = buildMobileHomeSections({ snapshot: input, statusFilter: "all", query: "  ", labels, ...extra })
        .flatMap(section => section.items.map(item => item.session.sessionId));
      expect(ids).not.toContain("worker-archived");
      expect(ids).not.toContain("worker-active");
    }

    const searchAllIds = buildMobileHomeSections({ snapshot: input, statusFilter: "all", query: "worker", labels })
      .flatMap(section => section.items.map(item => item.session.sessionId));
    expect(searchAllIds).toEqual(["worker-archived"]);
  });
  it("keeps pinned tasks separate and groups active Dialogue and project tasks in stable recent order", () => {
    const sections = buildMobileHomeSections({ snapshot, statusFilter: "active", query: "", labels });
    expect(sections.map((section) => [section.key, section.items.map((item) => item.session.sessionId)])).toEqual([
      ["pinned", ["pinned"]],
      ["project:project", ["project-new", "same-a", "same-b"]],
      ["dialogue", ["dialogue"]]
    ]);
  });

  it("omits only the same unpinned task displayed under a Partner and keeps search and project entry points", () => {
    const input = clone(SnapshotSchema, snapshot);
    for (const session of input.sessions) session.nativeBinding = create(NativeSessionBindingSchema, { runtimeGeneration: 3n });
    const nestedPartnerTasks = [{ sessionId: "project-new", targetId: "project", generation: 3n },
      { sessionId: "pinned", targetId: "project", generation: 3n }, { sessionId: "dialogue", targetId: "dialogue", generation: 2n }];
    const options = { snapshot: input, statusFilter: "active" as const, query: "", labels, nestedPartnerTasks };
    const ids = (changes: Partial<typeof options & { projectId: string }> = {}) => buildMobileHomeSections({ ...options, ...changes })
      .flatMap(section => section.items.map(item => item.session.sessionId));
    expect(ids()).not.toContain("project-new");
    expect(ids()).toEqual(expect.arrayContaining(["pinned", "dialogue"]));
    expect(ids({ query: "Implementation" })).toEqual(["project-new"]);
    expect(ids({ projectId: "project" })).toContain("project-new");
    expect(ids({ nestedPartnerTasks: [] })).toContain("project-new");
  });

  it("filters active, archived and all without hiding current message-search matches", () => {
    expect(buildMobileHomeSections({ snapshot, statusFilter: "archived", query: "", messageSessionIds: new Set(), labels })
      .flatMap((section) => section.items.map((item) => item.session.sessionId))).toEqual(["archived"]);
    expect(buildMobileHomeSections({ snapshot, statusFilter: "all", query: "old", messageSessionIds: new Set(), labels })
      .flatMap((section) => section.items.map((item) => item.session.sessionId))).toEqual(["archived"]);
    expect(buildMobileHomeSections({ snapshot, statusFilter: "active", query: "message text", messageSessionIds: new Set(["dialogue", "missing"]), labels })
      .flatMap((section) => section.items.map((item) => item.session.sessionId))).toEqual(["dialogue"]);
  });

  it("matches task and navigation names locally", () => {
    expect(buildMobileHomeSections({ snapshot, statusFilter: "active", query: "joko SOURCE", labels })
      .flatMap((section) => section.items.map((item) => item.session.sessionId))).toEqual([
      "pinned", "project-new", "same-a", "same-b"
    ]);
  });

  it("honors explicit phrase and conjunction syntax on task titles without false-matching project names", () => {
    const explicitSnapshot = create(SnapshotSchema, {
      ...snapshot,
      sessions: [
        create(SessionSchema, { sessionId: "phrase", backendId: "backend", targetId: "project", projectId: "project", displayName: "Fix Login Error in C++", state: SessionState.IDLE, lastActivityAt: { seconds: 10n } }),
        create(SessionSchema, { sessionId: "split", backendId: "backend", targetId: "project", projectId: "project", displayName: "Login retry error after cache clear", state: SessionState.IDLE, lastActivityAt: { seconds: 20n } }),
        create(SessionSchema, { sessionId: "zh-phrase", backendId: "backend", targetId: "project", projectId: "project", displayName: "排查 登录 失败 缓存", state: SessionState.IDLE, lastActivityAt: { seconds: 15n } }),
        create(SessionSchema, { sessionId: "zh-split", backendId: "backend", targetId: "project", projectId: "project", displayName: "排查 登录 超时 失败", state: SessionState.IDLE, lastActivityAt: { seconds: 25n } }),
        create(SessionSchema, { sessionId: "body-only", backendId: "backend", targetId: "project", projectId: "project", displayName: "Unrelated task", state: SessionState.IDLE, lastActivityAt: { seconds: 30n } })
      ]
    });
    const ids = (query: string, messageSessionIds?: ReadonlySet<string>) =>
      buildMobileHomeSections({ snapshot: explicitSnapshot, statusFilter: "active", query, messageSessionIds, labels })
        .flatMap((section) => section.items.map((item) => item.session.sessionId));

    expect(ids('"login error"')).toEqual(["phrase"]);
    expect(ids("\u201c登录 失败\u201d")).toEqual(["zh-phrase"]);
    expect(ids("login + cache")).toEqual(["split"]);
    expect(ids("C++")).toEqual(["phrase"]);
    expect(ids('""', new Set(["body-only"]))).toEqual([]);
    expect(ids("+", new Set(["body-only"]))).toEqual([]);
    expect(ids("\u201c\u201d", new Set(["body-only"]))).toEqual([]);

    // Project target displayName is "Joko source" — ordinary query matches project name, explicit query does not.
    expect(ids("Joko source")).toEqual(["body-only", "zh-split", "split", "zh-phrase", "phrase"]);
    expect(ids('"Joko source"')).toEqual([]);
    expect(ids("Joko + source")).toEqual([]);
    expect(ids('"Joko source"', new Set(["body-only"]))).toEqual(["body-only"]);

    // Explicit OR phrase ranking ranks higher-score title matches ahead of single-term and body-only matches.
    expect(ids('"login" "cache"', new Set(["body-only"]))).toEqual(["split", "phrase", "body-only"]);

    const bodyItem = buildMobileHomeSections({
      snapshot: explicitSnapshot,
      statusFilter: "active",
      query: '"Joko source"',
      messageSessionIds: new Set(["body-only"]),
      labels
    })[0]!.items[0]!;
    expect(matchesMobileHomeSearchName(bodyItem, '"Joko source"')).toBe(false);
    expect(matchesMobileHomeSearchName(bodyItem, "Joko source")).toBe(true);
  });

  it("projects caller-owned localized fallback section labels", () => {
    const localized = buildMobileHomeSections({
      snapshot,
      statusFilter: "active",
      query: "",
      labels: { dialogue: "对话", project: "项目", pinned: "已置顶" }
    });
    expect(localized.find((section) => section.key === "pinned")?.title).toBe("已置顶");
    expect(localized.find((section) => section.key === "dialogue")?.title).toBe("对话");
  });
});

describe("mobile navigation and swipe contracts", () => {
  it("uses the ordinary 600dp window gate and clamps the task drawer", () => {
    expect(WIDE_SESSION_NAV_MIN_WIDTH).toBe(600);
    expect(buildWideSessionNavLayout({ windowWidth: 599 })).toEqual({ enabled: false, drawerWidth: 0 });
    expect(buildWideSessionNavLayout({ windowWidth: 600 })).toEqual({ enabled: true, drawerWidth: 300 });
    expect(buildWideSessionNavLayout({ windowWidth: 800 })).toEqual({ enabled: true, drawerWidth: 320 });
    expect(buildWideSessionNavLayout({ windowWidth: 1_366 })).toEqual({ enabled: true, drawerWidth: 360 });
    expect(buildWideSessionNavLayout({ windowWidth: 744 }).enabled).toBe(true);
  });

  it("keeps only one swipe row open and lets scrolling close it without triggering an action", () => {
    const registry = createSwipeRowRegistry();
    const closeA = vi.fn();
    const closeB = vi.fn();
    registry.onRowOpen("a", closeA);
    registry.onRowOpen("b", closeB);
    expect(closeA).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(true);
    expect(closeB).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(false);
    registry.onRowClose("a");
  });

  it("measures full swipes at 55 percent of the row within the phone and tablet limits", () => {
    expect(FULL_SWIPE_PERCENT).toBe(55);
    expect(resolveSwipeRelease(219, 400)).toBe("reveal-pin");
    expect(resolveSwipeRelease(220, 400)).toBe("mark-read");
    expect(resolveSwipeRelease(-219, 400)).toBe("reveal-options");
    expect(resolveSwipeRelease(-220, 400)).toBe("archive");
    expect(resolveSwipeRelease(20, 400)).toBe("close");
    expect(resolveSwipeRelease(-159, 260)).toBe("reveal-options");
    expect(resolveSwipeRelease(160, 260)).toBe("mark-read");
    expect(resolveSwipeRelease(247, 1024)).toBe("reveal-pin");
    expect(resolveSwipeRelease(-248, 1024)).toBe("archive");
    for (const width of [0, -1, NaN, Infinity]) expect(resolveSwipeRelease(-300, width)).toBe("close");
  });

  it("claims only intentional horizontal gestures and closes drawers on a left release", () => {
    expect(shouldClaimHorizontalSwipe(12, 3)).toBe(true);
    expect(shouldClaimHorizontalSwipe(5, 1)).toBe(false);
    expect(shouldClaimHorizontalSwipe(12, 12)).toBe(false);
    expect(shouldCloseDrawer(-80, 0, 320)).toBe(true);
    expect(shouldCloseDrawer(-10, -0.7, 320)).toBe(true);
    expect(shouldCloseDrawer(-20, -0.2, 320)).toBe(false);
  });
});

describe("ordinary mobile navigation geometry", () => {
  it("offers quick switching at 600dp while narrow windows retain all detail space", () => {
    expect(buildMobileHomeNavigationLayout({ windowWidth: 599, windowHeight: 800 }))
      .toEqual({ mode: "narrow", drawerWidth: 0, sidebarWidth: 0, sidebarGap: 0, detailWidth: 599 });
    expect(buildMobileHomeNavigationLayout({ windowWidth: 600, windowHeight: 800 }))
      .toEqual({ mode: "drawer", drawerWidth: 300, sidebarWidth: 0, sidebarGap: 0, detailWidth: 600 });
  });

  it("keeps the whole navigation column only when both safe dimensions meet the regular thresholds", () => {
    expect(buildMobileHomeNavigationLayout({ windowWidth: 800, windowHeight: 520,
      safeInsets: { left: 20, right: 20, top: 24, bottom: 16 } }))
      .toEqual({ mode: "persistent", drawerWidth: 0, sidebarWidth: 258, sidebarGap: 0, detailWidth: 502 });
    expect(buildMobileHomeNavigationLayout({ windowWidth: 800, windowHeight: 519,
      safeInsets: { left: 20, right: 20, top: 24, bottom: 16 } }).mode).toBe("drawer");
    expect(buildMobileHomeNavigationLayout({ windowWidth: 800, windowHeight: 520,
      safeInsets: { left: 21, right: 20, top: 24, bottom: 16 } }).mode).toBe("drawer");
  });

  it("returns from persistent to quick or narrow layouts on ordinary resizing and restoration", () => {
    const landscape = { windowWidth: 1_000, windowHeight: 700 };
    expect(buildMobileHomeNavigationLayout(landscape))
      .toEqual({ mode: "persistent", drawerWidth: 0, sidebarWidth: 320, sidebarGap: 0, detailWidth: 680 });
    expect(buildMobileHomeNavigationLayout({ windowWidth: 700, windowHeight: 1_000 }))
      .toEqual({ mode: "drawer", drawerWidth: 300, sidebarWidth: 0, sidebarGap: 0, detailWidth: 700 });
    expect(buildMobileHomeNavigationLayout({ windowWidth: 390, windowHeight: 844 }).mode).toBe("narrow");
    expect(buildMobileHomeNavigationLayout(landscape).mode).toBe("persistent");
  });

  it("does not reserve negative or unmeasured space", () => {
    expect(buildMobileHomeNavigationLayout({ windowWidth: Number.NaN, windowHeight: Number.POSITIVE_INFINITY }))
      .toEqual({ mode: "narrow", drawerWidth: 0, sidebarWidth: 0, sidebarGap: 0, detailWidth: 0 });
    expect(buildMobileHomeNavigationLayout({ windowWidth: 600, windowHeight: 600,
      safeInsets: { left: 800, right: -10, top: Number.NaN } }))
      .toEqual({ mode: "drawer", drawerWidth: 300, sidebarWidth: 0, sidebarGap: 0, detailWidth: 0 });
  });
});

describe("system division navigation", () => {
  const geometry: MobileWindowGeometry = { width: 700, height: 844, insets: { top: 24, left: 10, right: 10, bottom: 20 },
    regularWidth: false, regularHeight: true, barEdge: "left", reservedRegionsSupported: true,
    regions: [{ kind: "division", x: 250, y: 24, width: 20, height: 800 }] };
  it("uses the measured navigation and detail panes even below the ordinary wide gate", () => {
    expect(buildMobileHomeNavigationLayout({ windowWidth: 700, windowHeight: 844, windowGeometry: geometry }))
      .toEqual({ mode: "persistent", drawerWidth: 0, sidebarWidth: 240, sidebarGap: 20, detailWidth: 420 });
  });
  it.each([
    ["navigation too small", { ...geometry, regions: [{ kind: "division", x: 249, y: 24, width: 20, height: 800 }] }],
    ["detail too small", { ...geometry, regions: [{ kind: "division", x: 351, y: 24, width: 20, height: 800 }] }],
    ["horizontal division", { ...geometry, width: 1000, regularWidth: true, regions: [{ kind: "division", x: 10, y: 420, width: 980, height: 20 }] }],
    ["compact width class", { ...geometry, width: 1000, regions: [] }]
  ] as const)("keeps the drawer for %s without inventing a persistent pane", (_name, windowGeometry) => {
    expect(buildMobileHomeNavigationLayout({ windowWidth: windowGeometry.width, windowHeight: windowGeometry.height, windowGeometry }))
      .toMatchObject({ mode: "drawer", sidebarWidth: 0, sidebarGap: 0 });
  });
  it("ignores a partial division and recovers the ordinary layout when the native observation retires", () => {
    const windowGeometry = { ...geometry, width: 1000, regularWidth: true,
      regions: [{ kind: "division" as const, x: 250, y: 24, width: 20, height: 100 }] };
    expect(buildMobileHomeNavigationLayout({ windowWidth: 1000, windowHeight: 844, windowGeometry }))
      .toMatchObject({ mode: "persistent", sidebarWidth: 320, sidebarGap: 0, detailWidth: 660 });
    expect(buildMobileHomeNavigationLayout({ windowWidth: 700, windowHeight: 844 }))
      .toMatchObject({ mode: "drawer", sidebarWidth: 0, sidebarGap: 0, detailWidth: 700 });
  });
});
