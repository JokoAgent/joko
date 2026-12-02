// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { OperationSchema, OperationState, type ApplyOfflineInboxIntentMutation } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AppController, ControllerState } from "./controller.js";
import { emptySnapshot, type ConnectionProfile, type SessionView } from "./model.js";
import { useOfflineTaskInbox } from "./offline-task-inbox.js";

it.each(["indefinitely", "complete"] as const)("keeps an offline inbox action through another profile and replays its exact operation only on the originating device (%s)", async choice => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: (_key: string, write: () => Promise<void>) => write() } });
  const task = { id: "session", backendId: "backend", targetId: "target", generation: 7n, updatedAt: 100, lastUserInputAt: 90,
    archived: false, inboxSnoozeAllowed: true, attention: { unread: true, updatedAt: 125 } } as SessionView;
  const snapshot = { ...emptySnapshot(), revision: 3n, sessions: [task] };
  const origin: ConnectionProfile = { id: "connection", deviceId: "device", serverId: "server", name: "test", origin: "http://localhost" };
  const report = vi.fn(), refresh = vi.fn(async () => {});
  const transport = vi.fn(async (profile: ConnectionProfile, id: string, intent?: ApplyOfflineInboxIntentMutation) =>
    create(OperationSchema, { operationId: id, connectionId: profile.id, state: OperationState.SUCCEEDED, mutation: intent
      ? { payload: { case: "applyOfflineInboxIntent", value: intent } } : undefined }));
  const root = createRoot(document.createElement("div"));
  let view: ReturnType<typeof useOfflineTaskInbox>;
  function Probe({ controller }: { controller: AppController }) {
    view = useOfflineTaskInbox(controller, report, "Rejected");
    return null;
  }
  async function show(profile: ConnectionProfile, state: ControllerState["connectionState"]) {
    const controller = { state: { activeProfile: profile, connectionGeneration: 1, connectionState: state, snapshot, route: { kind: "taskInbox" } },
      refresh, offlineInboxOperation: transport } as unknown as AppController;
    await act(async () => root.render(<Probe controller={controller} />));
  }
  try {
    await show(origin, "connected");
    await show(origin, "offline");
    expect(view!.offline).toBe(true);
    await act(async () => view!.queue(task, choice));
    const [queued] = view!.entries;
    expect(queued).toMatchObject({ sent: false, activityAt: choice === "complete" ? 125 : 100, userInputAt: 90 });
    if (choice === "complete") expect(view!.project(task).archived).toBe(true);
    else expect(view!.project(task).snooze?.setAt).toBeDefined();
    await show({ ...origin, serverId: "another" }, "connected");
    expect(view!.entries).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
    await show(origin, "connected");
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.slice(0, 3)).toMatchObject([origin, queued!.operationId,
      { sessionId: "session", runtimeGeneration: 7n, choice: { case: choice } }]);
    expect(view!.entries).toEqual([]);
    expect(refresh).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    if (oldLocks) Object.defineProperty(navigator, "locks", oldLocks); else Reflect.deleteProperty(navigator, "locks");
    localStorage.clear(); vi.unstubAllGlobals();
  }
});
