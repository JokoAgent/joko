// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { TaskShareRuntimeControlSchema } from "@joko/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppController, ControllerState } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type BackendView, type SessionView } from "../model.js";
import { plainTextToComposerDocument } from "../composer-quote-document.js";
import type { ObjectiveDialogHandoffRequest } from "./ObjectiveIndicator.js";
import { SessionPane } from "./SessionPane.js";

const harness = vi.hoisted(() => ({
  composer: undefined as Record<string, unknown> | undefined,
  indicator: undefined as Record<string, unknown> | undefined
}));

vi.mock("./Composer.js", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    Composer: (props: Record<string, unknown>) => {
      harness.composer = props;
      const applied = useRef<string | undefined>(undefined);
      useEffect(() => {
        const handoff = props.objectiveDialogHandoff as ObjectiveDialogHandoffRequest | undefined;
        const open = props.onOpenObjective as ((onSaved: () => void, request: ObjectiveDialogHandoffRequest) => void) | undefined;
        if (handoff !== undefined && applied.current !== handoff.id) {
          applied.current = handoff.id;
          open?.(() => undefined, handoff);
        }
      }, [props.objectiveDialogHandoff, props.onOpenObjective]);
      return <>{props.controls as ReactNode}<textarea data-composer-editor="true" /></>;
    }
  };
});

vi.mock("./ObjectiveIndicator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ObjectiveIndicator.js")>();
  return {
    ...actual,
    ObjectiveIndicator: (props: Record<string, unknown>) => {
      harness.indicator = props;
      return null;
    }
  };
});

vi.mock("./Timeline.js", () => ({ Timeline: () => null }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.composer = undefined;
  harness.indicator = undefined;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps the original model only for a failed model switch on the current owner task", async () => {
  const effective = { backendId: session.backendId, providerId: "current", modelId: "wide", fastMode: false };
  let control = create(TaskShareRuntimeControlSchema, { generation: 7n, effective, pendingGeneration: 7n,
    pending: { ...effective, modelId: "small" }, failedModelSwitchToken: "original-switch" });
  const withdrawFailedModelSwitch = vi.fn(async () => { control = create(TaskShareRuntimeControlSchema, { generation: 8n, effective }); });
  const controller = Object.assign(objectiveController(), { getSessionRuntimeControl: vi.fn(async () => control), withdrawFailedModelSwitch });
  const button = () => [...host.querySelectorAll("button")].find(node => node.textContent === "Keep current model");
  const renderTask = (task: SessionView) => render(controller, task, objectiveHandoff(), vi.fn());
  await renderTask(session);
  expect(host.textContent).toContain("Couldn’t check context usage");
  expect(host.textContent).not.toContain("Applies to the next input");
  expect(button()).toBeDefined();
  await renderTask({ ...session, archived: true });
  expect(button()).toBeUndefined();
  await renderTask(session);
  await act(async () => button()!.click());
  expect(withdrawFailedModelSwitch).toHaveBeenCalledExactlyOnceWith(session.id, 7n, "original-switch");
  expect(button()).toBeUndefined();
  expect(host.textContent).not.toContain("Couldn’t check context usage");
});

it("locks the permission selector and shortcut until local app ownership is released", async () => {
  const setPermission = vi.fn(async () => undefined);
  const controller = Object.assign(objectiveController(), { setPermission });
  const handoff = objectiveHandoff(), handled = vi.fn();
  const cycle = async () => act(async () => {
    host.querySelector("textarea[data-composer-editor]")!.dispatchEvent(new KeyboardEvent("keydown", {
      code: "Tab", key: "Tab", shiftKey: true, bubbles: true, cancelable: true
    }));
  });
  for (const [policy, label] of [["native", "Local app permissions"], ["client-only", "Local app tools only"]] as const) {
    await render(controller, { ...session, localAppToolPolicy: policy }, handoff, handled);
    expect(host.querySelector(`[data-local-app-tool-policy="${policy}"]`)?.textContent).toBe(label);
    expect(host.querySelector(".permission-selector__trigger")).toBeNull();
    await cycle();
    expect(setPermission).not.toHaveBeenCalled();
  }
  await render(controller, session, handoff, handled);
  expect(host.querySelector("[data-local-app-tool-policy]")).toBeNull();
  expect(host.querySelector(".permission-selector__trigger")).not.toBeNull();
  await cycle();
  expect(setPermission).toHaveBeenCalledExactlyOnceWith(session.id, "auto");
});

it("retires the local handoff request when Objective write access disappears", async () => {
  const handled = vi.fn();
  const controller = objectiveController();
  const handoff = objectiveHandoff();

  await render(controller, session, handoff, handled);
  await vi.waitFor(() => expect((harness.indicator?.dialogRequest as { readonly id?: string } | undefined)?.id).toBe(handoff.id));
  expect(handled).not.toHaveBeenCalled();

  const archived = { ...session, archived: true };
  await render(controller, archived, handoff, handled);
  await vi.waitFor(() => expect(handled).toHaveBeenCalledWith(handoff.id));
  expect(harness.indicator?.dialogRequest).toBeUndefined();
});

it("identifies the originating Lead and keeps the original Worker out of nested collaboration after release", async () => {
  const controller = objectiveController(), handoff = objectiveHandoff(), handled = vi.fn();
  const origin = { deviceName: "Design computer", leadTitle: "Review the model", released: false };
  await render(controller, { ...session, pairedWorkerOrigin: origin }, handoff, handled);
  const note = () => host.querySelector<HTMLElement>(".session-heading [role=note]");
  const goal = () => host.querySelector(`button[aria-label="${translate("en", "collaboration.open")}"]`);
  expect(note()?.textContent).toContain("Design computer");
  expect(note()?.title).toContain("Review the model");
  expect(goal()).toBeNull();
  await render(controller, { ...session, pairedWorkerOrigin: { deviceName: "Desk $&", leadTitle: "Lead $1", released: false } }, handoff, handled);
  expect(note()?.textContent).toContain("Worker for Desk $&");
  expect(note()?.title).toContain("Lead $1");
  await render(controller, { ...session, pairedWorkerOrigin: { ...origin, released: true } }, handoff, handled);
  expect(note()?.textContent).toContain("Collaboration ended");
  expect(harness.composer?.["readOnly"]).toBe(true);
  expect(goal()).toBeNull();
  await render(controller, { ...session, pairedWorkerOrigin: { released: false, leadTitle: "", deviceName: "" } }, handoff, handled);
  expect(note()?.textContent).toContain("another computer");
  await render(controller, session, handoff, handled);
  expect(note()).toBeNull();
  expect(harness.composer?.["readOnly"]).toBe(false);
  expect(goal()).not.toBeNull();
});

const session: SessionView = {
  id: "task-one",
  backendId: "backend-one",
  targetId: "target-one",
  name: "Task one",
  state: "idle",
  pinned: false,
  archived: false,
  generation: 9n,
  fastMode: false,
  permissionMode: "ask",
  planMode: false,
  updatedAt: 1
};

const backend: BackendView = {
  id: session.backendId,
  name: "Backend",
  version: "1",
  health: "healthy",
  authenticationState: "notRequired",
  capabilities: new Map([
    ["input.text", { name: "input.text", supported: true, options: [] }],
    ["permission.change", { name: "permission.change", supported: true, options: [] }],
    ["permission.modes", { name: "permission.modes", supported: true, options: ["ask", "auto"] }]
  ])
};

function objectiveHandoff(): ObjectiveDialogHandoffRequest {
  return {
    id: "home-objective",
    serverId: "server-one",
    profileId: "profile-one",
    origin: "https://localhost",
    connectionGeneration: 3,
    sessionId: session.id,
    sessionGeneration: session.generation,
    expectedDraft: {
      text: "/goal",
      editorDocument: plainTextToComposerDocument("/goal"),
      attachments: [],
      mentions: [],
      deliveryMode: "prompt"
    }
  };
}

function objectiveController(): AppController {
  const snapshot = { ...emptySnapshot(), sessions: [session], backends: [backend] };
  const state: ControllerState = {
    ready: true,
    connectionState: "connected",
    connectionGeneration: 3,
    profiles: [],
    machineCaches: [],
    machinePresenceByProfile: {},
    activeProfile: { id: "profile-one", serverId: "server-one", deviceId: "device-one", name: "Local", origin: "https://localhost" },
    discoveredNodes: [],
    discoveryState: "idle",
    managedOrchestratorStatus: undefined,
    automaticConnectionAvailable: false,
    snapshot,
    route: { kind: "session", sessionId: session.id },
    preferences: DEFAULT_UI_PREFERENCES,
    systemLocale: "en",
    effectiveLocale: "en",
    extensionNotifications: []
  };
  return {
    state,
    listPartners: vi.fn(async () => ({ partners: [] })),
    getPortableReplacementCleanup: vi.fn(async () => undefined),
    exportSession: vi.fn(async () => new Blob()),
    getArtifactUrl: vi.fn(async () => "blob:artifact"),
    releaseArtifactUrl: vi.fn(),
    downloadArtifact: vi.fn(async () => undefined)
  } as unknown as AppController;
}

async function render(
  controller: AppController,
  currentSession: SessionView,
  handoff: ObjectiveDialogHandoffRequest,
  onHandled: (requestId: string) => void
): Promise<void> {
  await act(async () => root.render(<SessionPane
    controller={controller}
    session={currentSession}
    backend={backend}
    models={[]}
    timeline={[]}
    timelineHasEarlier={false}
    timelineHistoryLoading={false}
    onLoadEarlierTimeline={async () => undefined}
    extensionWidgets={[]}
    extensionStatuses={[]}
    queue={[]}
    extraDirectories={[]}
    resources={[]}
    commandRefreshSignal={[]}
    remainingInteractions={0}
    navigationOpen={false}
    inspectorOpen={false}
    objectiveDialogHandoff={handoff}
    onObjectiveDialogHandoffHandled={onHandled}
    t={(key, values) => translate("en", key, values)}
    runAction={(_key, action) => { void action(); }}
    onOpenNavigation={() => undefined}
    onOpenInspector={() => undefined}
    onRename={() => undefined}
    onArchive={() => undefined}
    onDelete={() => undefined}
  />));
}
