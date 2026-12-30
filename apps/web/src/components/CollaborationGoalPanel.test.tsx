// @vitest-environment jsdom

import { act, type JSX } from "react";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ErrorInfoSchema, PAIRED_WORKER_SELECTION_CHANGED_CODE } from "@joko/contracts";
import { WorkerDispatchReceiptSchema, verifyWorkerDispatch, workerDispatchRows, type WorkerDispatchApi } from "@joko/contracts";
import { WorkerDispatchFooter } from "./WorkerDispatchFooter.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { readWorkerCreationPrefs } from "../worker-creation-prefs.js";
import {
  emptySnapshot,
  type CollaborationExecutionView,
  type CollaborationGoalTreeView,
  type CollaborationGoalView,
  type CollaborationQueueEntryView,
  type CollaborationWorkerView,
  type ModelView,
  type SessionView,
  type TargetView
} from "../model.js";
import { saveWorkerCreationPrefs } from "../worker-creation-prefs.js";
import { newTeamMember, type TeamRecord } from "../new-task-team.js";
import { stageTeamRun } from "../new-task-team-run.js";
import { CollaborationGoalPanel } from "./CollaborationGoalPanel.js";
import type { Translator } from "./types.js";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("CollaborationGoalPanel", () => {
  it.each([
    ["empty", "0 workers · 0 active", true],
    ["rejected", "0 workers · 0 active", false],
    ["revised", "1 worker · 1 active", false],
    ["mixed", "3 workers · 2 active", false]
  ] as const)("summarizes the %s team without counting refused openings as Workers", async (scenario, summary, empty) => {
    const paired = { id: "paired", deviceId: "peer", deviceName: "Computer", label: "Reviewer", role: "review", sessionId: "remote",
      revision: 3n, state: "ready" as const, lastQueueItemId: "original", executionDeviceReachable: true, executionTurnRunning: true };
    const current = tree({
      workers: scenario === "mixed" ? [worker()] : [], queue: [],
      pairedWorkers: [
        ...(scenario === "empty" ? [] : [{ ...paired, id: "refused", state: "released" as const, sessionId: "",
          lastQueueItemId: "", executionTurnRunning: false, openingRejected: true }]),
        ...(scenario === "revised" || scenario === "mixed" ? [paired] : []),
        ...(scenario === "mixed" ? [{ ...paired, id: "past", label: "Previous", sessionId: "past",
          state: "released" as const, executionTurnRunning: false }] : [])
      ]
    });
    await render(<CollaborationGoalPanel controller={controller({ getCollaborationGoal: vi.fn(async () => current) })}
      session={session()} models={[]} locale="en" ownerKey="owner-one" open readOnly={false}
      onClose={() => undefined} t={(key, values) => translate("en", key, values)} />);
    expect(host.textContent).toContain(summary);
    expect(host.textContent?.includes("No workers yet")).toBe(empty);
  });

  it("rechecks an unopened team member without changing a created Worker or sending the Lead input", async () => {
    const snapshot = { ...emptySnapshot(), targets: [target()], sessions: [session()],
      backends: [{ id: "backend-one", name: "Backend", version: "1", health: "healthy" as const, instanceGeneration: 2, capabilities: new Map() }],
      models: [{ backendId: "backend-one", providerId: "source", modelId: "model", providerName: "Provider", name: "Model", available: true,
        supportsImages: false, inputModalities: ["text"] as const, outputModalities: ["text"] as const, supportsFast: false,
        efforts: [], contextWindow: 8192, maximumOutputTokens: 1024, currencyCode: "USD" }] };
    const member = { ...newTeamMember(snapshot, "target-one", "source", "model"), label: "Pending", role: "Editor" };
    const run = stageTeamRun("lead-session", 9n, "target-one", { version: 1, members: [
      { ...member, id: "other", label: "Created" }, member
    ] }, "First");
    const existing = { ...run.members[0]!, workerId: "worker-one", workerRevision: "7", workerGeneration: "3" };
    const record = { ...run, goalStarted: true as const, goalId: "goal-one", members: [existing, { ...run.members[1]!, expectedGoalRevision: "4" }] };
    const save = vi.fn(async (_value: TeamRecord) => {});
    const api = controller({
      taskTeams: { read: async () => record, save, remove: vi.fn(), observe: () => () => {} },
      previewCollaborationWorkerProject: async () => ({ targetId: "target-one", backendId: "backend-one", backendGeneration: 2n,
        targetRevision: 1n, workingDirectory: "/project", defaultPermissionMode: "ask", projectFingerprint: "sha256:" + "1".repeat(64) }),
      readTeamOperation: vi.fn(async () => "missing" as const), send: vi.fn()
    });
    Object.assign(api.state, { snapshot, connectionState: "connected", connectionGeneration: 1,
      activeProfile: { id: "owner", deviceId: "device", serverId: "server", name: "Work", origin: "https://work.example" } });
    await render(panel(api));
    const recovery = required(host.querySelector<HTMLElement>(".new-task-team-recovery"));
    const click = async (label: string) => act(async () => { button(label, recovery).click(); await settle(); });
    expect(recovery.querySelectorAll("li button")).toHaveLength(1);
    await click("Edit pending member");
    expect(button("Save member changes", recovery).disabled).toBe(true);
    await act(async () => changeValue(required(recovery.querySelector<HTMLInputElement>(".new-task-team__fields input")), "Revised"));
    await click("Review member");
    expect(button("Save member changes", recovery).disabled).toBe(false);
    await click("Save member changes");
    expect(api.readTeamOperation).toHaveBeenCalledWith(run.members[1]!.createId, expect.any(AbortSignal));
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ members: [
      existing, expect.objectContaining({ createId: run.members[1]!.createId, form: expect.objectContaining({ label: "Revised" }) })
    ] }));
    expect(api.createCollaborationWorker).not.toHaveBeenCalled();
    expect(api.sendCollaborationWorkerMessage).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
  });

  it("shows confirmed dispatch shortcuts once beneath the last reply and rejects a replaced Worker", async () => {
    const rows = ["Reviewer", "Writer", "Designer", "Developer"].map((label, index) =>
      create(WorkerDispatchReceiptSchema, { leadSessionId: "lead", leadGeneration: 3n, runId: "turn", attemptId: "attempt",
        goalId: "goal", label, workerId: String(index), workerSessionId: "task-" + index }));
    const onOpen = vi.fn(), read = vi.fn(async () => rows);
    const api: WorkerDispatchApi = { ownerKey: "lead", dispatches: read, resolveDispatch: async (row, signal) => {
      await verifyWorkerDispatch(read, row, signal); return { sessionId: row.workerSessionId };
    } };
    const signal = new AbortController().signal;
    const loaded = await workerDispatchRows(api, [["early", "turn", "attempt"], ["last", "turn", "attempt"]], signal);
    expect([...loaded.rows.keys()]).toEqual(["last"]);
    expect((await workerDispatchRows(api, [["last", "turn", "other"]], signal)).rows.size).toBe(0);
    await act(async () => root.render(<WorkerDispatchFooter api={api} rows={loaded.rows.get("last")!} zh={false} onOpen={onOpen} />));
    expect(host.textContent).toContain("Assigned to");
    expect(host.textContent).not.toContain("Developer");
    await act(async () => host.querySelector<HTMLButtonElement>("[aria-expanded=false]")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Developer"]')!.click());
    expect(onOpen).toHaveBeenCalledWith("task-3");
    read.mockResolvedValueOnce([create(WorkerDispatchReceiptSchema, { ...rows[0]!, workerSessionId: "different" })]);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Reviewer"]')!.click());
    expect(host.textContent).toContain("unavailable");
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
  it("retries the same stop on the paired Worker without consuming the next assignment draft", async () => {
    const worker = { id: "worker", deviceId: "peer", deviceName: "Computer", label: "Reviewer", role: "review", sessionId: "remote",
      revision: 3n, state: "ready" as const, lastQueueItemId: "original", executionDeviceReachable: true, executionTurnRunning: true };
    const current = tree({ pairedWorkers: [worker] });
    const idle = tree({ pairedWorkers: [{ ...worker, executionTurnRunning: false, revision: 4n }] });
    const manage = vi.fn<NonNullable<AppController["managePairedWorker"]>>()
      .mockRejectedValueOnce(new ConnectError("Receipt lost", Code.Unavailable))
      .mockResolvedValueOnce({ ...idle, interruptOutcome: "stopped" });
    await render(panel(controller({ getCollaborationGoal: vi.fn(async () => current), managePairedWorker: manage })));
    const row = required(host.querySelector<HTMLElement>('section[aria-label="Reviewer"]'));
    const field = required(row.querySelector("textarea"));
    await act(async () => changeValue(field, "Send separately"));
    const stop = async () => act(async () => { button("collaboration.stopTurn", row).click(); await settle(); });
    await stop();
    await stop();
    expect(manage).toHaveBeenCalledTimes(2);
    expect(manage.mock.calls[1]!.slice(0, 3)).toEqual(manage.mock.calls[0]!.slice(0, 3));
    expect(manage.mock.calls[1]![2]).toEqual({ kind: "stop", worker });
    expect(host.textContent).toContain("collaboration.stopOutcome.stopped");
    expect(row.textContent).not.toContain("collaboration.stopTurn");
    expect(field.value).toBe("Send separately");
  });
  it("replays the same interrupt and revision after a lost receipt and releases a definitively stale request", async () => {
    vi.useFakeTimers();
    const worker = { id: "worker", deviceId: "peer", deviceName: "Computer", label: "Reviewer", role: "review", sessionId: "remote",
      revision: 3n, state: "ready" as const, lastQueueItemId: "original", executionDeviceReachable: true, executionTurnRunning: true };
    let current = tree({ pairedWorkers: [worker] });
    const stale = new ConnectError("Revision changed", Code.Aborted, undefined, [
      { desc: ErrorInfoSchema, value: create(ErrorInfoSchema, { code: PAIRED_WORKER_SELECTION_CHANGED_CODE }) }
    ]);
    const manage = vi.fn<NonNullable<AppController["managePairedWorker"]>>()
      .mockRejectedValueOnce(new ConnectError("Receipt lost", Code.Unavailable))
      .mockImplementationOnce(async () => ({ ...current, interruptOutcome: "stopped" }))
      .mockRejectedValueOnce(stale)
      .mockImplementationOnce(async () => ({ ...current, interruptOutcome: "notRunning" }));
    await render(panel(controller({ getCollaborationGoal: vi.fn(async () => current), managePairedWorker: manage })));
    const row = required(host.querySelector<HTMLElement>('section[aria-label="Reviewer"]'));
    const field = required(row.querySelector("textarea"));
    const clickInterrupt = async () => act(async () => { button("collaboration.interrupt", row).click(); await settle(); });
    const refresh = async (revision: bigint) => {
      current = tree({ pairedWorkers: [{ ...worker, executionTurnRunning: false, lastQueueItemId: "later", revision }] });
      await act(async () => { vi.advanceTimersByTime(2_500); await settle(); });
    };
    await act(async () => changeValue(field, "Replace the original task"));
    await clickInterrupt();
    expect(field.value).toBe("Replace the original task");
    await refresh(7n);
    expect(row.textContent).toContain("session.idle");
    await clickInterrupt();
    expect(manage.mock.calls[1]!.slice(0, 3)).toEqual(manage.mock.calls[0]!.slice(0, 3));
    expect(manage.mock.calls[1]![2]).toMatchObject({ kind: "interrupt", worker: { revision: 3n } });
    expect(field.value).toBe("");
    expect(host.textContent).toContain("collaboration.interruptOutcome.stopped");
    await act(async () => changeValue(field, "Next assignment"));
    await clickInterrupt();
    await refresh(9n);
    await clickInterrupt();
    expect(manage.mock.calls[3]![1]).not.toBe(manage.mock.calls[2]![1]);
    expect(manage.mock.calls[3]![2]).toMatchObject({ worker: { revision: 9n } });
    expect(host.textContent).toContain("collaboration.pairedInterruptIdle");
  });

  it("shows a live turn and an idle turn separately from the last command and the device connection", async () => {
    const worker = { deviceId: "peer", deviceName: "Computer", role: "review", sessionId: "remote", revision: 3n,
      state: "ready" as const, lastQueueItemId: "assignment", executionDeviceReachable: true };
    const current = tree({ pairedWorkers: [
      { ...worker, id: "busy", label: "Busy Worker", executionTurnRunning: true },
      { ...worker, id: "idle", label: "Idle Worker", executionTurnRunning: false },
      { ...worker, id: "offline", label: "Offline Worker", executionDeviceReachable: false }
    ] });
    await render(panel(controller({ getCollaborationGoal: vi.fn(async () => current) })));
    const row = (label: string) => required(host.querySelector<HTMLElement>('section[aria-label="' + label + '"]')).textContent;
    expect(row("Busy Worker")).toContain("session.running");
    expect(row("Idle Worker")).toContain("session.idle");
    expect(row("Offline Worker")).toContain("machine.offline");
    expect(row("Offline Worker")).not.toMatch(/session\.(running|idle)/u);
  });

  it("reads only the selected execution computer and retires a late catalog after a selection change", async () => {
    const devices = ["alpha", "beta"].map(targetDeviceId => ({
      name: targetDeviceId, kind: "service" as const, platform: "linux", capabilities: ["collaboration_workers"] as const,
      route: { targetDeviceId, relationId: "relation-" + targetDeviceId, relationRevision: 4n, targetDeviceRevision: 6n, routeGeneration: 8n }
    }));
    const catalog = (name: string): CollaborationExecutionView => ({ devices: [], catalog: { serverId: name, targets: [{
      targetId: "project", revision: 3n, displayName: name + " project", backendId: "native", backendGeneration: 2n,
      models: [{ providerId: "provider", modelId: "allowed", displayName: name + " model" }]
    }] } });
    let finishAlpha!: (value: CollaborationExecutionView) => void;
    const alpha = new Promise<CollaborationExecutionView>(resolve => { finishAlpha = resolve; });
    const load = vi.fn<NonNullable<AppController["listCollaborationExecutionTargets"]>>()
      .mockResolvedValueOnce({ devices }).mockReturnValueOnce(alpha).mockResolvedValueOnce(catalog("beta"));
    const createWorker = vi.fn<AppController["createCollaborationWorker"]>();
    await render(panel(controller({ listCollaborationExecutionTargets: load, createCollaborationWorker: createWorker })));
    expect(load).not.toHaveBeenCalled();
    await act(async () => { button("collaboration.readExecutionComputers").click(); await settle(); });
    const select = required(host.querySelector<HTMLSelectElement>('section[aria-label="collaboration.executionComputers"] select'));
    for (const device of devices) {
      await act(async () => { select.value = device.route.targetDeviceId; select.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    }
    expect(load.mock.calls.slice(1).map(call => call[1])).toEqual(devices.map(device => device.route));
    expect(load.mock.calls[1]![2]!.aborted).toBe(true);
    await act(async () => { finishAlpha(catalog("alpha")); await settle(); });
    expect(host.textContent).toContain("beta project");
    expect(host.textContent).toContain("beta model");
    expect(host.textContent).not.toContain("alpha project");
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("creates a ready worker when the owner leaves the initial assignment empty", async () => {
    const createCollaborationWorker = vi.fn().mockResolvedValue(tree());
    await render(panel(controller({ createCollaborationWorker })));
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const input = (key: string) => required([...form.querySelectorAll("label")].find(label => label.textContent?.startsWith(key))?.querySelector<HTMLInputElement>("input"));
    await act(async () => {
      changeValue(input("collaboration.workerLabel"), "Reviewer");
      changeValue(input("collaboration.workerRole"), "review");
    });
    expect(required(form.querySelector("textarea")).required).toBe(false);
    await act(async () => { button("collaboration.addWorker", form).click(); await settle(); });
    expect(createCollaborationWorker).toHaveBeenCalledWith(expect.objectContaining({ id: "goal-one" }),
      expect.objectContaining({ label: "Reviewer", role: "review", assignment: "" }), expect.any(AbortSignal));
  });

  it("uses the chosen Partner version and its saved model when the Lead assigns a local Worker", async () => {
    const partner = { id: "partner-editor", displayName: "Editor", profileVersion: 4n, description: "Reviews the original changes", avatar: "mint-crane" };
    const createCollaborationWorker = vi.fn().mockResolvedValue(tree());
    await render(panel(controller({ listCollaborationPartners: vi.fn(async () => [partner]), createCollaborationWorker })));
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const label = (key: string) => required([...form.querySelectorAll("label")].find(item => item.textContent?.startsWith(key)));
    const choices = required(form.querySelector<HTMLFieldSetElement>(".worker-identity-picker"));
    const radios = choices.querySelectorAll<HTMLInputElement>('input[type="radio"]');
    expect(choices.querySelector("legend")?.textContent).toBe("collaboration.workerPartner");
    expect(radios[0]?.checked).toBe(true);
    expect(radios[0]?.closest("label")?.textContent).toBe("collaboration.standardWorker");
    const descriptionId = radios[1]?.getAttribute("aria-describedby");
    expect(document.getElementById(descriptionId ?? "")?.textContent).toBe(partner.description);
    expect(document.getElementById(descriptionId ?? "")?.hidden).toBe(true);
    expect(label("Editor").querySelector(".partner-avatar--mint-crane")).not.toBeNull();
    await act(async () => {
      required(label("Editor").querySelector("input")).click();
      changeValue(required(label("collaboration.workerLabel").querySelector("input")), "Reviewer");
      changeValue(required(label("collaboration.workerRole").querySelector("input")), "review");
    });
    expect(radios[1]?.checked).toBe(true);
    expect(choices.textContent).toContain(partner.description);
    expect(radios[0]?.hasAttribute("aria-describedby")).toBe(false);
    expect(radios[1]?.getAttribute("aria-describedby")).toBe(choices.querySelector("p")?.id);
    expect(radios[1]?.getAttribute("aria-describedby")).toBe(descriptionId);
    await act(async () => { button("collaboration.addWorker", form).click(); await settle(); });
    const draft = createCollaborationWorker.mock.calls[0]?.[1];
    expect(draft).toMatchObject({ label: "Reviewer", partner, targetId: "target-one" });
    expect(draft).not.toHaveProperty("providerId");
    expect(draft).not.toHaveProperty("modelId");
  });

  it("retries the selected computer and project with the original operation and releases the confirmed binding", async () => {
    const device = { name: "Build computer", kind: "service" as const, platform: "linux", capabilities: ["collaboration_workers"] as const,
      route: { targetDeviceId: "build-device", relationId: "paired", relationRevision: 4n, targetDeviceRevision: 6n, routeGeneration: 8n } };
    const project = { targetId: "build-project", revision: 3n, displayName: "Build project", backendId: "native", backendGeneration: 2n,
      permissionModes: ["ask", "auto"] as const, models: [
        { providerId: "native-provider", modelId: "allowed", displayName: "Remote model", efforts: ["low", "high"], supportsFast: true, supportsUltrafast: true },
        { providerId: "native-provider", modelId: "standard", displayName: "Standard model" }] };
    const load = vi.fn<NonNullable<AppController["listCollaborationExecutionTargets"]>>()
      .mockResolvedValueOnce({ devices: [device] })
      .mockResolvedValueOnce({ devices: [], catalog: { serverId: "build-service", supportsWorkerCommands: true, supportsWorkerDirectory: true, targets: [project] } });
    const confirmed = { id: "worker-at-build", deviceId: device.route.targetDeviceId, deviceName: device.name, label: "Build reviewer",
      role: "review", sessionId: "remote-session", revision: 3n, state: "ready" as const, lastQueueItemId: "remote-queue",
      effort: "high", fastMode: "ultrafast" as const, permissionMode: "auto" as const, executionDeviceReachable: false,
      workingDirectory: "/projects/bound-review" };
    const manage = vi.fn<NonNullable<AppController["managePairedWorker"]>>()
      .mockRejectedValueOnce(new Error("Receipt lost"))
      .mockResolvedValueOnce({ ...tree({ pairedWorkers: [{ ...confirmed, state: "released", openingRejected: true }] }), openingRejected: true })
      .mockResolvedValueOnce(tree({ pairedWorkers: [confirmed] }))
      .mockResolvedValueOnce(tree({ pairedWorkers: [{ ...confirmed, state: "released", revision: 4n, executionDeviceReachable: undefined, workingDirectory: undefined }] }));
    const localCreate = vi.fn<AppController["createCollaborationWorker"]>();
    await render(panel(controller({ listCollaborationExecutionTargets: load, managePairedWorker: manage, createCollaborationWorker: localCreate })));
    await act(async () => { button("collaboration.readExecutionComputers").click(); await settle(); });
    const section = required(host.querySelector<HTMLElement>('section[aria-label="collaboration.executionComputers"]'));
    const pick = async (position: number, value: string) => {
      const select = required(section.querySelectorAll("select")[position]);
      await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    };
    await pick(0, device.route.targetDeviceId);
    await pick(1, project.targetId);
    await pick(2, JSON.stringify(["native-provider", "allowed"]));
    await pick(3, "high"); await pick(4, "ultrafast"); await pick(5, "auto");
    await pick(2, JSON.stringify(["native-provider", "standard"]));
    expect(section.querySelectorAll("select")).toHaveLength(4);
    const permission = required(section.querySelectorAll("select")[3]);
    expect(permission.value).toBe("default");
    expect(permission.selectedOptions[0]?.textContent).toContain("permission.ask");
    await pick(3, "auto");
    expect(permission.value).toBe("auto");
    await pick(3, "default");
    expect(permission.value).toBe("default");
    expect(section.querySelector('option[value="bypassPermissions"]')).toBeNull();
    await pick(2, JSON.stringify(["native-provider", "allowed"]));
    await pick(3, "high"); await pick(4, "ultrafast"); await pick(5, "auto");
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const inputs = form.querySelectorAll("input");
    await act(async () => { changeValue(required(inputs[0]), confirmed.label); changeValue(required(inputs[1]), confirmed.role); });
    await act(async () => changeValue(required(section.querySelector("input")), "/projects/build/review"));
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => { button("collaboration.addPairedWorker", form).click(); await settle(); });
      if (attempt === 0) expect(host.textContent).toContain("Receipt lost");
    }
    const original = manage.mock.calls[0]!;
    expect(manage.mock.calls[1]!.slice(0, 3)).toEqual(original.slice(0, 3));
    expect(host.textContent).toContain("collaboration.pairedOpenRejected");
    expect(required(inputs[0]).value).toBe(confirmed.label);
    await act(async () => { button("collaboration.addPairedWorker", form).click(); await settle(); });
    expect(manage.mock.calls[2]![1]).not.toBe(original[1]);
    expect(manage.mock.calls[2]![2]).toEqual(original[2]);
    expect(original[2]).toEqual({ kind: "open", device: device.route, serverId: "build-service", project,
      providerId: "native-provider", modelId: "allowed", effort: "high", fastMode: "ultrafast", permissionMode: "auto",
      label: confirmed.label, role: confirmed.role, initialTask: "", workingDirectory: "/projects/build/review" });
    expect(localCreate).not.toHaveBeenCalled();
    const row = required(host.querySelector<HTMLElement>('section[aria-label="Build reviewer"]'));
    expect(row.textContent).toContain(confirmed.lastQueueItemId);
    expect(row.querySelector("h4")?.textContent).toContain("machine.offline");
    expect(row.textContent).toContain("/projects/bound-review");
    expect(row.textContent).toContain("high · controls.ultrafast · permission.auto");
    await act(async () => { button("collaboration.releaseBinding", row).click(); await settle(); });
    expect(manage.mock.calls[3]![2]).toEqual({ kind: "release", worker: confirmed });
    expect(row.textContent).toContain("collaboration.pairedState.released");
    expect(row.textContent).not.toContain("machine.offline");
    expect(row.textContent).not.toContain("/projects/bound-review");
  });

  it("lets the user select an execution-node Partner for a paired Worker and displays it on the paired row", async () => {
    const device = { name: "Studio", kind: "desktop" as const, platform: "darwin", capabilities: ["files", "process", "native_agents", "collaboration_workers"] as const,
      route: { targetDeviceId: "studio-device", targetDeviceRevision: 2n, relationId: "rel-studio", relationRevision: 3n, routeGeneration: 4n } };
    const project = { targetId: "studio-project", displayName: "App", revision: 5n, backendId: "pi", backendGeneration: 6n,
      models: [{ providerId: "native-provider", modelId: "allowed", displayName: "Remote model" }] };
    const partner = { id: "partner-arch", profileVersion: 2n, displayName: "Architect" };
    const load = vi.fn<NonNullable<AppController["listCollaborationExecutionTargets"]>>()
      .mockResolvedValueOnce({ devices: [device] })
      .mockResolvedValueOnce({ devices: [], catalog: { serverId: "studio-service", supportsWorkerCommands: true, partners: [partner], targets: [project] } });
    const confirmed = { id: "worker-partner", deviceId: device.route.targetDeviceId, deviceName: device.name, label: "Partner reviewer",
      role: "review", partner, sessionId: "remote-partner-session", revision: 2n, state: "ready" as const, lastQueueItemId: "", executionDeviceReachable: true };
    const manage = vi.fn<NonNullable<AppController["managePairedWorker"]>>()
      .mockResolvedValueOnce(tree({ pairedWorkers: [confirmed] }));
    await render(panel(controller({ listCollaborationExecutionTargets: load, managePairedWorker: manage })));
    await act(async () => { button("collaboration.readExecutionComputers").click(); await settle(); });
    const section = required(host.querySelector<HTMLElement>('section[aria-label="collaboration.executionComputers"]'));
    const pick = async (position: number, value: string) => {
      const select = required(section.querySelectorAll("select")[position]);
      await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    };
    await pick(0, device.route.targetDeviceId);
    await pick(1, project.targetId);
    await pick(2, JSON.stringify(["native-provider", "allowed"]));
    const choices = required(section.querySelector<HTMLFieldSetElement>(".worker-identity-picker"));
    const remoteRadio = required(choices.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]);
    const locationId = remoteRadio.getAttribute("aria-describedby");
    expect(document.getElementById(locationId ?? "")?.textContent).toContain("collaboration.workerPartnerLocation");
    await act(async () => { required(choices.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]).click(); await settle(); });
    expect(choices.textContent).toContain("collaboration.workerPartnerLocation");
    expect(host.querySelectorAll(".worker-identity-picker")).toHaveLength(1);
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const inputs = form.querySelectorAll("input");
    await act(async () => { changeValue(required(inputs[0]), confirmed.label); changeValue(required(inputs[1]), confirmed.role); });
    await act(async () => { button("collaboration.addPairedWorker", form).click(); await settle(); });
    expect(manage).toHaveBeenCalledOnce();
    expect(manage.mock.calls[0]![2]).toMatchObject({ kind: "open", partner, label: confirmed.label, role: confirmed.role });
    expect(host.textContent).toContain("Architect");
  });

  it("submits the chosen project directory and source revision while retaining a failed worker draft", async () => {
    const createCollaborationWorker = vi.fn().mockRejectedValueOnce(new Error("Project source unavailable"));
    await render(panel(controller({ createCollaborationWorker })));
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const input = (key: string) => required([...form.querySelectorAll("label")].find(label => label.textContent?.startsWith(key))?.querySelector<HTMLInputElement>("input"));
    const assignment = required(form.querySelector<HTMLTextAreaElement>("textarea"));
    await act(async () => {
      changeValue(input("collaboration.workerLabel"), "Project worker");
      changeValue(input("collaboration.workerRole"), "developer");
      changeValue(assignment, "Implement the selected subproject");
      changeValue(input("collaboration.workerDirectory"), "/workspace/packages/app");
      required([...form.querySelectorAll("label")].find(label => label.textContent?.includes("collaboration.workerWorktree"))?.querySelector<HTMLButtonElement>("[role=checkbox]")).click();
    });
    await act(async () => changeValue(input("collaboration.workerSourceRef"), "feature/source"));
    await act(async () => { button("collaboration.addWorker", form).click(); await settle(); });
    expect(createCollaborationWorker).toHaveBeenCalledWith(expect.objectContaining({ id: "goal-one" }), expect.objectContaining({
      targetId: "target-one", label: "Project worker", workspace: { workingDirectory: "/workspace/packages/app", createWorktree: true, sourceRef: "feature/source" }
    }), expect.any(AbortSignal));
    expect(input("collaboration.workerDirectory").value).toBe("/workspace/packages/app");
    expect(input("collaboration.workerSourceRef").value).toBe("feature/source");
    expect(host.textContent).toContain("Project source unavailable");
  });

  it("uses exact worker and Queue revisions for contiguous merge and interrupt replacement", async () => {
    const current = tree();
    const mergeCollaborationDispatches = vi.fn(async () => current);
    const interruptCollaborationWorker = vi.fn(async () => ({ tree: current, stopOutcome: "unconfirmed" as const }));
    const view = controller({ mergeCollaborationDispatches, interruptCollaborationWorker });
    await render(panel(view));
    expect(host.textContent).toContain("Worker one");
    expect(host.textContent).toContain("First pending instruction");

    const queueChoices = [...host.querySelectorAll<HTMLButtonElement>(".collaboration-queue-item [role='checkbox']")];
    await act(async () => { queueChoices[0]!.click(); queueChoices[1]!.click(); });
    await act(async () => { button("collaboration.queueMerge").click(); await settle(); });
    expect(mergeCollaborationDispatches).toHaveBeenCalledWith(
      expect.objectContaining({ id: "goal-one", revision: 4n }),
      expect.objectContaining({ id: "worker-one", revision: 7n }),
      [
        expect.objectContaining({ dispatch: expect.objectContaining({ id: "dispatch-one", revision: 11n }), queueItem: expect.objectContaining({ revision: 21n }) }),
        expect.objectContaining({ dispatch: expect.objectContaining({ id: "dispatch-two", revision: 12n }), queueItem: expect.objectContaining({ revision: 22n }) })
      ],
      expect.any(AbortSignal)
    );

    const message = required(host.querySelector<HTMLTextAreaElement>(".collaboration-panel__message textarea"));
    await act(async () => changeValue(message, "Replace the active work safely"));
    await act(async () => { button("collaboration.interrupt").click(); await settle(); });
    expect(interruptCollaborationWorker).toHaveBeenCalledWith(
      expect.objectContaining({ id: "goal-one", revision: 4n }),
      expect.objectContaining({ id: "worker-one", revision: 7n, sessionGeneration: 3n }),
      "Replace the active work safely",
      expect.any(AbortSignal)
    );
    expect(host.textContent).toContain("collaboration.interruptOutcome.unconfirmed");
  });

  it("creates a Goal with the mounted lead generation and preserves a failed draft", async () => {
    const createCollaborationGoal = vi.fn()
      .mockRejectedValueOnce(new Error("hard limit"))
      .mockResolvedValueOnce(tree());
    const view = controller({
      listCollaborationGoals: vi.fn(async () => []),
      createCollaborationGoal
    });
    await render(panel(view));
    const inputs = [...host.querySelectorAll<HTMLInputElement>(".collaboration-panel__empty input")];
    const objective = required(host.querySelector<HTMLTextAreaElement>(".collaboration-panel__empty textarea"));
    await act(async () => {
      changeValue(inputs[0]!, "Ship collaboration");
      changeValue(objective, "Verify the complete durable lifecycle");
      changeValue(inputs[1]!, "3");
    });
    await act(async () => { button("collaboration.createGoal").click(); await settle(); });
    expect(createCollaborationGoal).toHaveBeenNthCalledWith(
      1, "lead-session", 9n, "Ship collaboration", "Verify the complete durable lifecycle", 3, expect.any(AbortSignal)
    );
    expect(inputs[0]!.value).toBe("Ship collaboration");
    expect(objective.value).toBe("Verify the complete durable lifecycle");
    expect(host.textContent).toContain("hard limit");

    await act(async () => { button("collaboration.createGoal").click(); await settle(); });
    expect(createCollaborationGoal).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("Worker one");
  });

  it("starts a new Goal after the prior Goal becomes terminal while retaining history", async () => {
    const archived = tree({
      goal: goal({ status: "archived", completedAt: 5_000 }),
      workers: [worker({ status: "archived", focused: false, runtimeReleased: true })],
      queue: [],
      focusedWorkerId: undefined
    });
    const next = tree({ goal: goal({ id: "goal-next", title: "Next Goal" }), workers: [], queue: [], focusedWorkerId: undefined });
    const createCollaborationGoal = vi.fn(async () => next);
    await render(panel(controller({
      listCollaborationGoals: vi.fn(async () => [archived.goal]),
      getCollaborationGoal: vi.fn(async () => archived),
      createCollaborationGoal
    })));

    expect(host.textContent).toContain("collaboration.newGoal");
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__empty"));
    const inputs = [...form.querySelectorAll<HTMLInputElement>("input")];
    const objective = required(form.querySelector<HTMLTextAreaElement>("textarea"));
    await act(async () => {
      changeValue(inputs[0]!, "Next Goal");
      changeValue(objective, "Continue the durable collaboration history.");
    });
    await act(async () => { button("collaboration.createGoal").click(); await settle(); });
    expect(createCollaborationGoal).toHaveBeenCalledWith(
      "lead-session", 9n, "Next Goal", "Continue the durable collaboration history.", undefined,
      expect.any(AbortSignal)
    );
    expect(host.textContent).toContain("Next Goal");
  });

  it("retires a late Goal response when the mounted connection owner changes", async () => {
    let resolveOld!: (value: readonly CollaborationGoalView[]) => void;
    const oldGoals = new Promise<readonly CollaborationGoalView[]>((resolve) => { resolveOld = resolve; });
    const old = controller({ listCollaborationGoals: vi.fn(() => oldGoals) });
    const nextTree = tree({ goal: { ...goal(), id: "goal-next", title: "New owner Goal" }, workers: [] });
    const next = controller({
      listCollaborationGoals: vi.fn(async () => [nextTree.goal]),
      getCollaborationGoal: vi.fn(async () => nextTree)
    });
    await render(panel(old, "owner-old"));
    await render(panel(next, "owner-next"));
    expect(host.textContent).toContain("New owner Goal");
    await act(async () => { resolveOld([goal({ title: "Old owner Goal" })]); await settle(); });
    expect(host.textContent).toContain("New owner Goal");
    expect(host.textContent).not.toContain("Old owner Goal");
  });

  it("reloads on reopen and preserves live drafts while an old action settles", async () => {
    let finishPrevious!: (value: CollaborationGoalTreeView) => void;
    let finishCurrent!: (value: CollaborationGoalTreeView) => void;
    const previous = new Promise<CollaborationGoalTreeView>(resolve => { finishPrevious = resolve; });
    const current = new Promise<CollaborationGoalTreeView>(resolve => { finishCurrent = resolve; });
    const send = vi.fn<AppController["sendCollaborationWorkerMessage"]>()
      .mockReturnValueOnce(previous).mockReturnValueOnce(current);
    const view = controller({ sendCollaborationWorkerMessage: send });
    const form = () => required(host.querySelector<HTMLFormElement>(".collaboration-panel__message"));
    const draft = () => required(form().querySelector("textarea"));
    const sendButton = () => button("collaboration.send", form());

    await render(panel(view));
    await act(async () => changeValue(draft(), "First assignment"));
    await act(async () => sendButton().click());
    expect(send.mock.calls[0]?.[3]?.aborted).toBe(false);

    await render(panel(view, undefined, undefined, undefined, false));
    expect(send.mock.calls[0]?.[3]?.aborted).toBe(true);
    await render(panel(view));
    expect(view.listCollaborationGoals).toHaveBeenCalledTimes(2);
    await act(async () => changeValue(draft(), "Second assignment"));
    await act(async () => sendButton().click());
    expect(send).toHaveBeenCalledTimes(2);
    await act(async () => changeValue(draft(), "New unsent draft"));

    await act(async () => { finishPrevious(tree({ goal: goal({ title: "Retired action" }) })); await settle(); });
    expect(sendButton().disabled).toBe(true);
    expect(host.textContent).not.toContain("Retired action");
    await act(async () => { finishCurrent(tree()); await settle(); });
    expect(draft().value).toBe("New unsent draft");
    expect(sendButton().disabled).toBe(false);

    await render(panel(view, "other-owner"));
    expect(draft().value).toBe("");
  });

  it("uses QueueItem lifecycle authority so completed dispatch history is not shown as pending", async () => {
    const completed = tree({
      workers: [worker({ status: "completed" })],
      queue: [
        {
          ...queueEntry(0),
          queueItem: { ...queueEntry(0).queueItem!, state: "completed" }
        }
      ]
    });
    const setCollaborationGoalStatus = vi.fn(async () => ({
      ...completed,
      goal: { ...completed.goal, status: "completed" as const }
    }));
    const view = controller({
      listCollaborationGoals: vi.fn(async () => [completed.goal]),
      getCollaborationGoal: vi.fn(async () => completed),
      setCollaborationGoalStatus
    });
    await render(panel(view));

    expect(host.textContent).not.toContain("First pending instruction");
    expect(host.textContent).toContain("collaboration.queueEmpty");
    const complete = button("collaboration.endGoal");
    expect(complete.disabled).toBe(false);
    await act(async () => { complete.click(); await settle(); });
    expect(setCollaborationGoalStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: "goal-one" }),
      "completed",
      expect.any(AbortSignal)
    );
  });

  it("moves keyboard focus into the opened panel and closes it with Escape", async () => {
    const onClose = vi.fn();
    await render(panel(controller(), "owner-keyboard", onClose));
    const region = required(host.querySelector<HTMLElement>(".collaboration-panel"));
    expect(document.activeElement).toBe(region);

    await act(async () => region.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true
    })));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("requires explicit confirmation before stopping and archiving the Goal's workers", async () => {
    const setCollaborationGoalStatus = vi.fn(async () => tree({
      goal: goal({ status: "stopped", completedAt: 5_000 })
    }));
    await render(panel(controller({ setCollaborationGoalStatus })));

    await act(async () => button("collaboration.stopGoal").click());
    expect(setCollaborationGoalStatus).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("collaboration.stopConfirmTitle");
    await act(async () => button("common.cancel", document.body).click());
    expect(setCollaborationGoalStatus).not.toHaveBeenCalled();

    await act(async () => button("collaboration.stopGoal").click());
    await act(async () => { button("collaboration.stopConfirmAction", document.body).click(); await settle(); });
    expect(setCollaborationGoalStatus).toHaveBeenCalledWith(
      expect.objectContaining({ id: "goal-one", revision: 4n }),
      "stopped",
      expect.any(AbortSignal)
    );
  });

  it("does not overlap polling and preserves an explicit history selection over a late refresh", async () => {
    vi.useFakeTimers();
    let resolveRefresh!: (value: readonly CollaborationGoalView[]) => void;
    const refresh = new Promise<readonly CollaborationGoalView[]>((resolve) => { resolveRefresh = resolve; });
    const first = tree();
    const second = tree({
      goal: goal({ id: "goal-two", title: "Selected history Goal" }),
      workers: [],
      queue: [],
      focusedWorkerId: undefined
    });
    const listCollaborationGoals = vi.fn()
      .mockResolvedValueOnce([first.goal, second.goal])
      .mockReturnValueOnce(refresh);
    const getCollaborationGoal = vi.fn(async (id: string) => id === second.goal.id ? second : first);
    await render(panel(controller({ listCollaborationGoals, getCollaborationGoal })));

    await act(async () => { vi.advanceTimersByTime(2_500); await settle(); });
    expect(listCollaborationGoals).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(7_500); await settle(); });
    expect(listCollaborationGoals).toHaveBeenCalledTimes(2);

    const history = required(host.querySelector<HTMLSelectElement>(".collaboration-panel__goal select"));
    await act(async () => { changeSelect(history, second.goal.id); await settle(); });
    expect(host.textContent).toContain("Selected history Goal");

    await act(async () => { resolveRefresh([first.goal, second.goal]); await settle(); });
    expect(host.textContent).toContain("Selected history Goal");
    expect(getCollaborationGoal).toHaveBeenCalledTimes(2);
  });

  it("shows a worker task's parent Goal without granting lead mutations or nested Goal creation", async () => {
    const current = tree();
    const createCollaborationGoal = vi.fn(async () => current);
    const stopCollaborationWorker = vi.fn(async () => current);
    const view = controller({ createCollaborationGoal, stopCollaborationWorker });
    await render(panel(view, "owner-worker", () => undefined, session({ id: "worker-session", name: "Worker" })));

    expect(view.listCollaborationGoals).toHaveBeenCalledWith("worker-session", true, expect.any(AbortSignal));
    expect(view.getCollaborationGoal).toHaveBeenCalledWith("goal-one", "worker-session", expect.any(AbortSignal));
    expect(host.textContent).toContain("collaboration.workerReadOnly");
    expect(button("collaboration.stopGoal").disabled).toBe(true);
    expect(button("collaboration.addWorker").disabled).toBe(true);
    expect(button("common.stop").disabled).toBe(true);
    expect(host.textContent).not.toContain("collaboration.createGoal");
    expect(createCollaborationGoal).not.toHaveBeenCalled();
    expect(stopCollaborationWorker).not.toHaveBeenCalled();
  });
  it("starts a Worker in ask mode even when its Lead has full permissions", async () => {
    await render(panel(controller(), "owner-without-prefs", () => undefined, session({ permissionMode: "bypassPermissions" })));
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const label = required([...form.querySelectorAll("label")].find(item => item.textContent?.startsWith("controls.permission")));
    const permission = required(label.querySelector("select"));
    expect(permission.value).toBe("default");
    expect(permission.selectedOptions[0]?.textContent).toContain("permission.ask");
  });

  it("limits implicit Worker selection to visible routable chat and retains an explicit hidden Provider", async () => {
    const view = controller();
    const hidden = workerModel({ providerId: "hidden", defaultVisible: false });
    const choices = [workerModel({ providerId: "paused", routingEnabled: false }),
      workerModel({ providerId: "media", outputModalities: ["image"] }), hidden, workerModel()];
    const mount = (open: boolean, models = choices) => render(panel(view, "owner-visible", undefined, session(), open, models));
    await mount(true);
    const { form, field, model } = await fillWorkerDraft();
    expect([...model.options].map(item => item.value)).toEqual(["", "hidden\u0000same", "visible\u0000same"]);
    expect(model.value).toBe("visible\u0000same");
    await act(async () => { changeSelect(model, "hidden\u0000same"); });
    await act(async () => { changeSelect(field("controls.effort"), "high"); });
    await act(async () => { button("collaboration.addWorker", form).click(); await settle(); });
    expect(view.createCollaborationWorker).toHaveBeenCalledWith(expect.anything(),
      expect.objectContaining({ providerId: "hidden", modelId: "same", effort: "high" }), expect.any(AbortSignal));
    await mount(false);
    await mount(true, [hidden]);
    const reopened = await fillWorkerDraft();
    expect(reopened.model.value).toBe("hidden\u0000same");
    expect(reopened.field("controls.effort").value).toBe("high");
  });

  it("requires a deliberate choice when a Worker has only a hidden source", async () => {
    const view = controller();
    await render(panel(view, "owner-hidden", undefined, session(), true, [workerModel({ defaultVisible: false })]));
    const { form, model } = await fillWorkerDraft();
    expect(model.value).toBe("");
    expect(form.textContent).toContain("collaboration.chooseWorkerModel");
    expect(button("collaboration.addWorker", form).disabled).toBe(true);
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).not.toHaveBeenCalled();
    await act(async () => { changeSelect(model, "visible\u0000same"); });
    expect(button("collaboration.addWorker", form).disabled).toBe(false);
  });

  it.each(["removed", "paused", "effort"] as const)("keeps a Worker draft on the original route through a catalog change (%s)", async mode => {
    const view = controller();
    const chosen = workerModel({ providerId: "plugin" });
    const mount = (models: ModelView[]) => render(panel(view, "owner-catalog", undefined, session(), true, models));
    await mount([chosen, workerModel()]);
    const { form, field, model } = await fillWorkerDraft();
    await act(async () => { changeSelect(field("controls.effort"), "high"); });
    await mount([workerModel(), ...(mode === "removed" ? [] : [mode === "paused" ? { ...chosen, routingEnabled: false } : { ...chosen, efforts: ["low"] }])]);
    expect(model.value).toBe("plugin\u0000same");
    expect(button("collaboration.addWorker", form).disabled).toBe(true);
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).not.toHaveBeenCalled();
    await mount([workerModel(), chosen]);
    expect(button("collaboration.addWorker", form).disabled).toBe(false);
    expect(field("controls.effort").value).toBe("high");
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.objectContaining({ label: "Builder", providerId: "plugin", modelId: "same", effort: "high" }), expect.any(AbortSignal));
  });

  it("does not substitute a remembered Worker source on reopen or when editing the live Worker", async () => {
    const view = controller({ setRuntimeModel: vi.fn() });
    saveWorkerCreationPrefs("owner-restored", { modelKey: "withdrawn\u0000same", role: "Builder" });
    await render(panel(view, "owner-restored", undefined, session(), true, [workerModel()]));
    const { form, model } = await fillWorkerDraft();
    expect(model.value).toBe("withdrawn\u0000same");
    expect(button("collaboration.addWorker", form).disabled).toBe(true);
    await act(async () => { changeSelect(model, "visible\u0000same"); });
    expect(button("collaboration.addWorker", form).disabled).toBe(false);
    await act(async () => { button("collaboration.changeRuntime").click(); });
    const edit = required(host.querySelector<HTMLFormElement>(".collaboration-panel__worker-runtime-edit"));
    expect(required(edit.querySelector<HTMLSelectElement>('[aria-label="controls.model"]')).value).toBe("provider-one\u0000model-one");
    expect(button("common.save", edit).disabled).toBe(true);
    await act(async () => { edit.requestSubmit(); await settle(); });
    expect(view.setRuntimeModel).not.toHaveBeenCalled();
  });

  it.each(["ready", "withdrawn", "disabled"] as const)("checks the saved Worker group on its current service before creating a Worker (%s)", async state => {
    const owner = "group-owner-" + state;
    saveWorkerCreationPrefs(owner, { taskModelGroupId: "review", role: "Builder" });
    const catalog = Promise.withResolvers<{ config: { revision: bigint; groups: { groupId: string; name: string }[] } }>();
    const list = vi.fn(() => catalog.promise);
    const snapshot = { ...emptySnapshot(), targets: [target()],
      settings: { ...emptySnapshot().settings, workerModelGroupsAvailable: state !== "disabled" } };
    const view = controller({ state: { snapshot, activeProfile: { id: owner, serverId: "node" }, connectionGeneration: 1 } as unknown as AppController["state"],
      providerGroups: { taskModels: { list } } as unknown as AppController["providerGroups"] });
    await render(panel(view, owner, undefined, session(), true, [workerModel()]));
    const { form, field, model } = await fillWorkerDraft();
    const submit = button("collaboration.addWorker", form);
    expect(submit.disabled).toBe(true);
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).not.toHaveBeenCalled();
    if (state === "disabled") {
      expect(list).not.toHaveBeenCalled();
      await act(async () => button("modelGroups.exact", form).click());
    } else {
      expect(list).toHaveBeenCalledOnce();
      await act(async () => { catalog.resolve({ config: { revision: 3n,
        groups: [{ groupId: state === "ready" ? "review" : "another", name: "Review" }] } }); await settle(); });
      expect(field("modelGroups.title").value).toBe("review");
      if (state === "withdrawn") {
        expect(submit.disabled).toBe(true);
        await act(async () => { form.requestSubmit(); await settle(); });
        expect(view.createCollaborationWorker).not.toHaveBeenCalled();
        await act(async () => changeSelect(field("modelGroups.title"), ""));
      }
    }
    if (state !== "ready") await act(async () => changeSelect(model, "visible\u0000same"));
    expect(submit.disabled).toBe(false);
    await act(async () => { submit.click(); await settle(); });
    expect(view.createCollaborationWorker).toHaveBeenCalledOnce();
    const draft = vi.mocked(view.createCollaborationWorker).mock.calls[0]![1];
    if (state === "ready") {
      expect(draft.taskModelGroupId).toBe("review");
      expect(draft).not.toHaveProperty("modelId");
    } else {
      expect(draft).toMatchObject({ providerId: "visible", modelId: "same" });
      expect(draft).not.toHaveProperty("taskModelGroupId");
    }
  });

  it("does not import an identically named saved model from another Backend", async () => {
    saveWorkerCreationPrefs("owner-backend", { modelKey: "plugin\u0000same", modelBackendId: "other", effort: "high" });
    await render(panel(controller(), "owner-backend", undefined, session(), true, [
      workerModel({ providerId: "plugin", defaultVisible: false }), workerModel()
    ]));
    const { model, field } = await fillWorkerDraft();
    expect(model.value).toBe("visible\u0000same");
    expect(field("controls.effort").value).toBe("");
  });

  it.each(["default", "withdrawn"] as const)("never substitutes the first model for an inherited ACP %s selection", async modelId => {
    const backendId = "plugin-acp-" + "a".repeat(32);
    const original = workerModel({ backendId, providerId: backendId, modelId, routingEnabled: false });
    const allowed = workerModel({ backendId, providerId: backendId, modelId: "approved" });
    const view = controller({ state: { snapshot: { ...emptySnapshot(), targets: [{ ...target(), backendId }] } } as unknown as AppController["state"] });
    const lead = session({ backendId, model: original, effort: "high" });
    await render(panel(view, "owner-" + modelId, undefined, lead, true, [allowed, original]));
    const { form, model } = await fillWorkerDraft();
    expect(model.value).toBe(backendId + "\u0000" + modelId);
    expect(button("collaboration.addWorker", form).disabled).toBe(true);
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).not.toHaveBeenCalled();
    await act(async () => { changeSelect(model, backendId + "\u0000approved"); });
    await act(async () => { button("collaboration.addWorker", form).click(); await settle(); });
    expect(view.createCollaborationWorker).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      targetId: "target-one", providerId: backendId, modelId: "approved"
    }), expect.any(AbortSignal));
  });

  it("keeps local plugin projects out of an SSH Lead's Worker picker", async () => {
    const remoteWorkspace = { kind: "ssh" as const, hostId: "ssh", hostTargetId: "target-one", workspaceRoot: "/src" };
    const view = controller({ state: { snapshot: { ...emptySnapshot(), targets: [
      { ...target(), remoteWorkspace }, { ...target(), id: "local-plugin", backendId: "plugin-acp-" + "a".repeat(32) }
    ] } } as unknown as AppController["state"] });
    await render(panel(view, "owner-ssh", undefined, session({ remoteWorkspace }), true, [workerModel()]));
    const { form } = await fillWorkerDraft();
    expect(form.querySelector('option[value="local-plugin"]')).toBeNull();
    expect(form.querySelector('option[value="target-one"]')).not.toBeNull();
  });

  it("keeps a withdrawn Lead project out of Worker admission until an explicit trusted replacement", async () => {
    const view = controller({ state: { snapshot: { ...emptySnapshot(), targets: [
      { ...target(), trusted: false }, { ...target(), id: "replacement" }
    ] } } as unknown as AppController["state"] });
    await render(panel(view, "owner-target", undefined, session(), true, [workerModel()]));
    const { form, field } = await fillWorkerDraft();
    expect(button("collaboration.addWorker", form).disabled).toBe(true);
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).not.toHaveBeenCalled();
    await act(async () => { changeSelect(field("subagents.target"), "replacement"); });
    await act(async () => { form.requestSubmit(); await settle(); });
    expect(view.createCollaborationWorker).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.objectContaining({ targetId: "replacement", providerId: "visible", modelId: "same" }), expect.any(AbortSignal));
  });

  it("initializes Worker drafts from Orchestrator defaultWorkerPermissionMode and persists owner creation prefs across reopen", async () => {
    const createCollaborationWorker = vi.fn().mockResolvedValue(tree());
    const snapshot = {
      ...emptySnapshot(),
      targets: [target()],
      backends: [{ id: "backend-one", capabilities: new Map([["permission.modes", { supported: true, options: ["ask", "auto", "bypassPermissions"] }]]) }],
      settings: {
        ...emptySnapshot().settings,
        collaboration: {
          ...emptySnapshot().settings.collaboration,
          defaultWorkerPermissionMode: "auto" as const
        }
      }
    };
    const model = {
      backendId: "backend-one",
      providerId: "provider-one",
      providerName: "Provider",
      modelId: "model-two",
      name: "Model Two",
      available: true,
      supportsImages: false,
      inputModalities: ["text"] as const,
      outputModalities: ["text"] as const,
      efforts: ["low", "high"],
      supportsFast: true,
      supportsUltrafast: false,
      contextWindow: 128_000,
      maximumOutputTokens: 8_192,
      currencyCode: "USD"
    };
    const view = controller({ state: { snapshot } as unknown as AppController["state"], createCollaborationWorker });
    await render(<CollaborationGoalPanel
      controller={view}
      session={session({ permissionMode: "ask" })}
      models={[model]}
      locale="en"
      ownerKey="owner-prefs"
      open={true}
      readOnly={false}
      onClose={() => undefined}
      t={t}
    />);
    const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const labelOf = (key: string) => required([...form.querySelectorAll("label")].find(item => item.textContent?.startsWith(key)));
    const permissionSelect = required(labelOf("controls.permission").querySelector("select"));
    expect(permissionSelect.value).toBe("default");
    expect(permissionSelect.selectedOptions[0]?.textContent).toContain("permission.auto");

    await act(async () => {
      changeValue(required(labelOf("collaboration.workerLabel").querySelector("input")), "Builder");
      changeValue(required(labelOf("collaboration.workerRole").querySelector("input")), "architect");
      changeSelect(required(labelOf("controls.effort").querySelector("select")), "high");
      changeSelect(permissionSelect, "bypassPermissions");
      required([...form.querySelectorAll("label")].find(item => item.textContent?.includes("controls.plan"))?.querySelector<HTMLButtonElement>("[role=checkbox]")).click();
    });
    await act(async () => { button("collaboration.addWorker", form).click(); await settle(); });
    expect(createCollaborationWorker).not.toHaveBeenCalled();
    await act(async () => { button("common.enable", document).click(); await settle(); });
    expect(createCollaborationWorker).toHaveBeenCalledWith(
      expect.objectContaining({ id: "goal-one" }),
      expect.objectContaining({
        label: "Builder",
        role: "architect",
        effort: "high",
        permissionMode: "bypassPermissions",
        planMode: true
      }),
      expect.any(AbortSignal)
    );

    // Close and reopen panel for the same owner: saved prefs should be restored.
    await render(<CollaborationGoalPanel
      controller={view}
      session={session({ permissionMode: "ask" })}
      models={[model]}
      locale="en"
      ownerKey="owner-prefs"
      open={false}
      readOnly={false}
      onClose={() => undefined}
      t={t}
    />);
    await render(<CollaborationGoalPanel
      controller={view}
      session={session({ permissionMode: "ask" })}
      models={[model]}
      locale="en"
      ownerKey="owner-prefs"
      open={true}
      readOnly={false}
      onClose={() => undefined}
      t={t}
    />);
    const reopenedForm = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const reopenedLabel = (key: string) => required([...reopenedForm.querySelectorAll("label")].find(item => item.textContent?.startsWith(key)));
    expect(required(reopenedLabel("collaboration.workerRole").querySelector("input")).value).toBe("architect");
    expect(required(reopenedLabel("controls.effort").querySelector("select")).value).toBe("high");
    const reopenedPermission = required(reopenedLabel("controls.permission").querySelector("select"));
    expect(reopenedPermission.value).toBe("bypassPermissions");
    await act(async () => {
      changeValue(required(reopenedLabel("collaboration.workerLabel").querySelector("input")), "Follower");
      changeSelect(reopenedPermission, "default");
    });
    expect(reopenedPermission.selectedOptions[0]?.textContent).toContain("permission.auto");
    await act(async () => { button("collaboration.addWorker", reopenedForm).click(); await settle(); });
    expect(createCollaborationWorker).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      label: "Follower", role: "architect", permissionMode: "auto"
    }), expect.any(AbortSignal));
    expect(readWorkerCreationPrefs("owner-prefs")?.permissionMode).toBeUndefined();
    expect(readWorkerCreationPrefs("owner-prefs")?.effort).toBe("high");

    // Different ownerKey must stay isolated and fall back to Orchestrator defaultWorkerPermissionMode.
    await render(<CollaborationGoalPanel
      controller={view}
      session={session({ permissionMode: "ask" })}
      models={[model]}
      locale="en"
      ownerKey="other-owner"
      open={true}
      readOnly={false}
      onClose={() => undefined}
      t={t}
    />);
    const otherForm = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
    const otherLabel = (key: string) => required([...otherForm.querySelectorAll("label")].find(item => item.textContent?.startsWith(key)));
    expect(required(otherLabel("collaboration.workerRole").querySelector("input")).value).toBe("");
    const otherPermission = required(otherLabel("controls.permission").querySelector("select"));
    expect(otherPermission.value).toBe("default");
    expect(otherPermission.selectedOptions[0]?.textContent).toContain("permission.auto");
  });
});

function workerModel(overrides: Partial<ModelView> = {}): ModelView {
  return {
    backendId: "backend-one", providerId: "visible", providerName: "Provider", modelId: "same", name: "Chat",
    available: true, supportsImages: false, inputModalities: ["text"], outputModalities: ["text"],
    efforts: ["low", "high"], supportsFast: true, contextWindow: 128_000, maximumOutputTokens: 8192,
    currencyCode: "USD", ...overrides
  };
}

async function fillWorkerDraft() {
  const form = required(host.querySelector<HTMLFormElement>(".collaboration-panel__create-worker form"));
  const label = (key: string) => required([...form.querySelectorAll("label")].find(item => item.textContent?.startsWith(key)));
  const field = (key: string) => required(label(key).querySelector("select"));
  await act(async () => {
    changeValue(required(label("collaboration.workerLabel").querySelector("input")), "Builder");
    changeValue(required(label("collaboration.workerRole").querySelector("input")), "architect");
  });
  return { form, field, model: field("controls.model") };
}

function panel(
  value: AppController,
  ownerKey = "owner-one",
  onClose = () => undefined,
  sessionValue = session(),
  open = true,
  models: readonly ModelView[] = []
): JSX.Element {
  return <CollaborationGoalPanel
    controller={value}
    session={sessionValue}
    models={models}
    locale="en"
    ownerKey={ownerKey}
    open={open}
    readOnly={false}
    onClose={onClose}
    t={t}
  />;
}

async function render(value: JSX.Element): Promise<void> {
  await act(async () => { root.render(value); await settle(); });
}

function controller(overrides: Partial<AppController> = {}): AppController {
  const value = tree();
  const snapshot = { ...emptySnapshot(), targets: [target()] };
  return {
    state: { snapshot },
    listCollaborationGoals: vi.fn(async () => [value.goal]),
    getCollaborationGoal: vi.fn(async () => value),
    createCollaborationGoal: vi.fn(async () => value),
    setCollaborationGoalStatus: vi.fn(async () => value),
    createCollaborationWorker: vi.fn(async () => value),
    updateCollaborationWorker: vi.fn(async () => value),
    focusCollaborationWorker: vi.fn(async () => value),
    wakeCollaborationWorker: vi.fn(async () => value),
    stopCollaborationWorker: vi.fn(async () => value),
    releaseCollaborationWorker: vi.fn(async () => value),
    archiveCollaborationWorker: vi.fn(async () => value),
    sendCollaborationWorkerMessage: vi.fn(async () => value),
    interruptCollaborationWorker: vi.fn(async () => ({ tree: value, stopOutcome: "stopped" })),
    editCollaborationDispatch: vi.fn(async () => value),
    cancelCollaborationDispatch: vi.fn(async () => value),
    mergeCollaborationDispatches: vi.fn(async () => value),
    navigate: vi.fn(),
    ...overrides
  } as unknown as AppController;
}

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "lead-session",
    backendId: "backend-one",
    targetId: "target-one",
    name: "Lead",
    state: "idle",
    pinned: false,
    archived: false,
    generation: 9n,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    updatedAt: 9_000,
    ...overrides
  };
}

function target(): TargetView {
  return {
    id: "target-one",
    revision: 1n,
    backendId: "backend-one",
    name: "Workspace",
    workspaceId: "workspace-one",
    workspaceName: "Workspace",
    trusted: true,
    pinned: false,
    archived: false
  };
}

function goal(overrides: Partial<CollaborationGoalView> = {}): CollaborationGoalView {
  return {
    id: "goal-one",
    revision: 4n,
    leadId: "lead-one",
    leadSessionId: "lead-session",
    backendId: "backend-one",
    targetId: "target-one",
    sessionGeneration: 9n,
    backendInstanceGeneration: 2n,
    title: "Durable collaboration",
    objective: "Exercise every collaboration boundary",
    maximumWorkers: 4,
    status: "active",
    createdAt: 1_000,
    updatedAt: 4_000,
    ...overrides
  };
}

function worker(overrides: Partial<CollaborationWorkerView> = {}): CollaborationWorkerView {
  return {
    id: "worker-one",
    revision: 7n,
    goalId: "goal-one",
    sessionId: "worker-session",
    route: {
      backendId: "backend-one",
      targetId: "target-one",
      providerId: "provider-one",
      modelId: "model-one",
      effort: "high",
      fastMode: false,
      permissionMode: "ask",
      planMode: false
    },
    sessionGeneration: 3n,
    backendInstanceGeneration: 2n,
    label: "Worker one",
    role: "Verifier",
    assignment: "Validate the queue and interrupt lifecycle",
    status: "running",
    focused: true,
    runtimeReleased: false,
    softLimitWarning: false,
    createdAt: 2_000,
    updatedAt: 4_000,
    ...overrides
  };
}

function queueEntry(index: number): CollaborationQueueEntryView {
  const word = ["First", "Second", "Third"][index]!;
  const number = index + 1;
  const message = `${word} pending instruction`;
  return {
    dispatch: {
      id: `dispatch-${["one", "two", "three"][index]}`,
      revision: BigInt(10 + number),
      goalId: "goal-one",
      workerId: "worker-one",
      callerLeadSessionId: "lead-session",
      operationId: `operation-${number}`,
      queueItemId: `queue-${number}`,
      message,
      status: "queued",
      createdAt: 3_000 + index,
      updatedAt: 3_000 + index
    },
    queueItem: {
      id: `queue-${number}`,
      sessionId: "worker-session",
      revision: BigInt(20 + number),
      generation: 3n,
      source: "user",
      mode: "followUp",
      text: message,
      state: "accepted",
      editLocked: false,
      ordinal: index,
      createdAt: 3_000 + index
    }
  };
}

function tree(overrides: Partial<CollaborationGoalTreeView> = {}): CollaborationGoalTreeView {
  return {
    goal: goal(),
    workers: [worker()],
    queue: [queueEntry(0), queueEntry(1), queueEntry(2)],
    focusedWorkerId: "worker-one",
    ...overrides
  };
}

function button(label: string, container: ParentNode = host): HTMLButtonElement {
  const result = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.includes(label));
  if (result === undefined) throw new Error(`Missing ${label} button.`);
  return result;
}

function changeValue(control: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter === undefined) throw new Error("Missing native value setter.");
  setter.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

function changeSelect(control: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("Missing native select value setter.");
  setter.call(control, value);
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected rendered value.");
  return value;
}

const t: Translator = (key) => key;

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
