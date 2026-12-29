// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { createPartnerAutonomyApi, GetPartnerGlanceResponseSchema, ListPartnerTaskOutputsResponseSchema, PartnerGlancePhase,
  ReadPartnerChannelResponseSchema, SetPartnerChannelPinnedResponseSchema, type PartnerChannelSelection,
  PartnerTaskOutputReadiness, PartnerTaskOutputSourceKind, readPartnerGlance, type PartnerAutonomyApi } from "@joko/contracts";
import type { SessionView } from "../model.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnerAutonomyPanel } from "./PartnerAutonomyPanel.js";

const openOutputFile = vi.hoisted(() => vi.fn());
vi.mock("./PartnerConversation.js", () => ({ usePartnerConversation: () => ({ openOutputFile }) }));

let root: Root | undefined;
beforeEach(() => { openOutputFile.mockClear(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" }); });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe("Partner glance", () => {
  it("groups channel tasks by their connection, reads earlier messages and pins only the inspected hidden task", async () => {
    let pinned = false;
    const channel = (id: string, key: string, at: bigint, phase = PartnerGlancePhase.UNSPECIFIED) => ({
      sessionId: id, title: id, targetId: "target", creatorPartnerId: "partner", generation: 3n, readOnly: true, online: true,
      phase, phaseSince: { seconds: at }, channel: { connectionKey: key, bindingKey: "binding-" + id, displayName: "IM " + key,
        activityAt: { seconds: at }, sessionRevision: { value: 7n }, pinned: pinned && id === "Room" } });
    const getPartnerGlance = vi.fn(async () => create(GetPartnerGlanceResponseSchema,
      { partnerId: "partner", snapshotToken: "page", partnerRevision: { value: 4n }, rows: [
        channel("First", "A", 1n), channel("Other", "B", 2n), channel("Room", "A", 3n), channel("Busy", "A", 4n, PartnerGlancePhase.RUNNING),
        channel("Needs help", "B", 5n, PartnerGlancePhase.ERRORED) ] }));
    const readPartnerChannel = vi.fn(async ({ selection, beforeCursor }: { selection: PartnerChannelSelection; beforeCursor?: bigint }) =>
      create(ReadPartnerChannelResponseSchema, { selection, nextBeforeCursor: beforeCursor ? undefined : 5n,
        messages: [{ cursor: beforeCursor ? 1n : 6n, text: beforeCursor ? "Previous" : "Latest", sentAt: { seconds: 4n } }] }));
    const setPartnerChannelPinned = vi.fn(async ({ selection }: { selection: PartnerChannelSelection }) => {
      pinned = true; return create(SetPartnerChannelPinnedResponseSchema, { selection });
    });
    const api = createPartnerAutonomyApi({ rpc: { getPartnerGlance, listPartnerTaskOutputs: async () => create(ListPartnerTaskOutputsResponseSchema, { partnerId: "partner" }),
      readPartnerChannel, setPartnerChannelPinned }, newOperationId: () => "pin", ownerKey: "owner", assertCurrent: () => {} });
    const host = document.createElement("div"), navigate = vi.fn(); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner" t={key => key} onOpenTask={navigate} />));
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    const group = (name: string) => [...host.querySelectorAll("h3")].find(item => item.textContent === name)!.parentElement!;
    expect([...group("Channel tasks").querySelectorAll("button")].map(item => item.textContent)).toEqual(["Room", "First", "Other"]);
    expect(group("inbox.section.inbox").textContent).toContain("Needs help");
    expect(group("inbox.section.working").textContent).toContain("Busy");
    const click = async (label: string) => act(async () => [...host.querySelectorAll("button")].find(item => item.textContent === label)!.click());
    await click("Room");
    await click("Earlier messages");
    expect(host.textContent).toMatch(/Previous.*Latest/u);
    await click("Pin to inbox");
    expect(setPartnerChannelPinned).toHaveBeenCalledWith(expect.objectContaining({ expectedSessionRevision: { value: 7n }, operationId: "pin", pinned: true,
      selection: expect.objectContaining({ sessionId: "Room", bindingKey: "binding-Room", generation: 3n }) }), expect.anything());
    expect(group("inbox.section.inbox").textContent).toContain("Room");
    expect(group("Channel tasks").textContent).not.toContain("Room");
    await click("All channel tasks");
    expect([...group("Channel tasks").querySelectorAll("button")].map(item => item.textContent))
      .toEqual(["Needs help", "Other", "Busy", "RoomPinned", "First"]);
    expect(host.textContent?.match(/Room/gu)).toHaveLength(1);
    await click("Back to tasks");
    expect(host.textContent).not.toContain("Latest");
    expect(navigate).not.toHaveBeenCalled();
  });
  it("requests completed deliverables, rejects a rebound file and opens only the reverified original", async () => {
    const outputs = (sessionGeneration: bigint) => create(ListPartnerTaskOutputsResponseSchema, { partnerId: "partner", outputs: [{
      sourceId: "id", sourceKind: PartnerTaskOutputSourceKind.SESSION_TASK, sourceRevision: { value: 9n },
      sessionId: "child", execution: 2n, sessionGeneration, completedAt: { seconds: 123n }, runIds: ["run"],
      readiness: PartnerTaskOutputReadiness.READY, files: [{ path: "work/tmp/no.png" }, { path: "docs/team.pdf" }]
    }] });
    const listPartnerTaskOutputs = vi.fn().mockResolvedValueOnce(outputs(7n)).mockResolvedValueOnce(outputs(8n)).mockResolvedValue(outputs(7n));
    const getPartnerGlance = vi.fn(async () => create(GetPartnerGlanceResponseSchema,
      { partnerId: "partner", snapshotToken: "observed", partnerRevision: { value: 4n } }));
    const api = createPartnerAutonomyApi({ rpc: { getPartnerGlance, listPartnerTaskOutputs, readPartnerChannel: vi.fn(), setPartnerChannelPinned: vi.fn() }, newOperationId: vi.fn(), ownerKey: "original", assertCurrent: () => {} });
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner" t={key => key} onOpenTask={vi.fn()} />));
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    expect(listPartnerTaskOutputs).toHaveBeenCalledWith({ partnerId: "partner", forGlance: true }, expect.anything());
    expect(host.textContent).not.toContain("no.png");
    const report = [...host.querySelectorAll("button")].find(button => button.textContent === "team.pdf")!;
    await act(async () => report.click());
    expect(details.open).toBe(true);
    expect(openOutputFile).not.toHaveBeenCalled();
    expect(host.textContent).toContain("could not refresh");
    await act(async () => report.click());
    expect(openOutputFile).toHaveBeenCalledExactlyOnceWith("child", "docs/team.pdf");
    expect(details.open).toBe(false);
  });

  it("drops private outputs on suspension or denial and retries only through the original glance", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const files = create(ListPartnerTaskOutputsResponseSchema, { outputs: [{
      sourceId: "file", sourceKind: PartnerTaskOutputSourceKind.DELEGATION, sourceRevision: { value: 1n },
      sessionId: "child", execution: 1n, sessionGeneration: 7n, completedAt: { seconds: 123n }, runIds: ["run"],
      readiness: PartnerTaskOutputReadiness.READY, files: [{ path: "private.pdf" }]
    }] }).outputs;
    const outputs = vi.fn<PartnerAutonomyApi["outputs"]>().mockResolvedValue(files);
    const glance = vi.fn(async () => create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value: 4n } }));
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original", outputs, glance };
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner" t={key => key} onOpenTask={vi.fn()} />));
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    expect(host.textContent).toContain("private.pdf");
    await act(async () => { hidden.mockReturnValue(true); document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.textContent).not.toContain("private.pdf");
    await act(async () => { hidden.mockReturnValue(false); document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.textContent).toContain("private.pdf");
    outputs.mockRejectedValueOnce(new Error("revoked"));
    const click = (name: string) => act(async () => [...host.querySelectorAll("button")].find(button => button.textContent?.includes(name))!.click());
    await click("private.pdf");
    expect(host.textContent).not.toContain("private.pdf");
    expect(openOutputFile).not.toHaveBeenCalled();
    await click("Refresh");
    expect(host.textContent).toContain("private.pdf");
    expect(outputs).toHaveBeenLastCalledWith("partner", expect.anything());
  });

  it("retires a pending file when a task is selected and rejects a replaced Partner revision", async () => {
    const files = create(ListPartnerTaskOutputsResponseSchema, { outputs: [{
      sourceId: "file", sourceKind: PartnerTaskOutputSourceKind.DELEGATION, sourceRevision: { value: 1n },
      sessionId: "child", execution: 1n, sessionGeneration: 7n, completedAt: { seconds: 123n }, runIds: ["run"],
      readiness: PartnerTaskOutputReadiness.READY, files: [{ path: "test.pdf" }]
    }] }).outputs;
    const page = (value: bigint) => create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value },
      rows: [{ sessionId: "task", title: "Review", targetId: "original", generation: 1n, online: true }] });
    const outputs = vi.fn<PartnerAutonomyApi["outputs"]>().mockResolvedValue(files);
    const glance = vi.fn<PartnerAutonomyApi["glance"]>().mockResolvedValue(page(4n));
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original", outputs, glance };
    const select = vi.fn(), host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner" t={key => key} onOpenTask={select} />));
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    let release!: () => void;
    outputs.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return files; });
    glance.mockResolvedValue(page(5n));
    const click = (name: string) => act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === name)!.click());
    await click("test.pdf");
    const request = outputs.mock.calls.at(-1)![1];
    await click("Review");
    await act(async () => release());
    expect(request.aborted).toBe(true);
    expect(select).not.toHaveBeenCalled();
    expect(openOutputFile).not.toHaveBeenCalled();
    expect(details.open).toBe(true);
    expect(host.querySelector("[role=alert]")).toBeTruthy();
    expect(host.textContent).not.toContain("Review");
  });

  it("reads every task page from one owner and rejects a replaced or overlapping page", async () => {
    const first = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", snapshotToken: "original", nextOffset: 50,
      partnerRevision: { value: 4n }, rows: Array.from({ length: 50 }, (_, index) => ({ sessionId: String(index) })) });
    const last = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", snapshotToken: "original",
      partnerRevision: { value: 4n }, rows: [{ sessionId: "50" }] });
    const glance = vi.fn<PartnerAutonomyApi["glance"]>().mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original", glance, outputs: async () => [] };
    const signal = new AbortController().signal;
    expect((await readPartnerGlance(api, "partner", signal)).rows).toHaveLength(51);
    expect(glance).toHaveBeenLastCalledWith("partner", signal, { token: "original", offset: 50 });
    glance.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...last, snapshotToken: "changed" });
    await expect(readPartnerGlance(api, "partner", signal)).rejects.toThrow("changed");
    glance.mockResolvedValueOnce(first).mockResolvedValueOnce({ ...last, rows: [first.rows[0]!] });
    await expect(readPartnerGlance(api, "partner", signal)).rejects.toThrow("Invalid task observation");
  });

  it("opens the workbench for the original home only and drops its labels after a generation change", async () => {
    const owner = { partnerId: "partner", profileVersion: 2n, sessionId: "home", sessionGeneration: 3n, targetId: "original" };
    const response = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", workspace: { owner, projectNames: ["Project A"],
      automations: [{ source: { case: "routineId", value: "routine" }, title: "Weekly review" }] } });
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original", glance: vi.fn(async () => response), outputs: async () => [] };
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    const workbench = vi.fn();
    const render = (sessionGeneration: bigint) => act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner"
      workspaceOwner={{ ...owner, sessionGeneration }} t={key => key} onOpenTask={vi.fn()} onOpenWorkbench={workbench} />));
    await render(3n);
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    expect(host.textContent).toContain("Project A");
    expect(host.textContent).toContain("Weekly review");
    await render(4n);
    expect(host.textContent).not.toMatch(/Weekly review|Project A|Open workbench/u);
    await render(3n);
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "Open workbench")!.click());
    expect(workbench).toHaveBeenCalledOnce();
    expect(details.open).toBe(false);
  });

  it("loads on open, retries a failed read, and opens the selected original task", async () => {
    const response = create(GetPartnerGlanceResponseSchema, { rows: [{ sessionId: "task-1", targetId: "target", generation: 1n, title: "Review the work", online: true }] });
    const glance = vi.fn<PartnerAutonomyApi["glance"]>().mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValue(response);
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original-node", glance, outputs: vi.fn(async () => []) };
    const select = vi.fn();
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner" t={key => key} onOpenTask={select} />));
    expect(glance).not.toHaveBeenCalled();
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    expect(host.querySelector("[role=alert]")?.textContent).toContain("could not refresh");
    await act(async () => host.querySelector<HTMLButtonElement>("[role=alert] button")!.click());
    const task = [...host.querySelectorAll("button")].find(button => button.textContent === "Review the work")!;
    expect(host.textContent).not.toMatch(/daily todo|start following up/iu);
    await act(async () => task.click());
    expect(select).toHaveBeenCalledExactlyOnceWith("task-1");
    expect(details.open).toBe(false);
  });

  it("keeps handled silent tasks separate and reclassifies the same task after new activity", async () => {
    const page = create(GetPartnerGlanceResponseSchema, { rows: [
      { sessionId: "task", generation: 1n, title: "Check results", targetId: "home", online: true }
    ] });
    const task: SessionView = { id: "task", name: "Original", state: "idle", backendId: "backend", targetId: "home",
      generation: 1n, updatedAt: 200, lastUserInputAt: 100, pinned: false, archived: false, permissionMode: "ask", planMode: false,
      fastMode: false, inboxSnoozeAllowed: true,
      taskActivity: { runId: "latest", completionNotification: "none", inboxPolicy: "silent", completedReplySummary: "" } };
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "home", glance: async () => page, outputs: async () => [] };
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    const render = (handledAt?: number) => act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner" locale="zh-CN"
      snapshot={{ sessions: [{ ...task, inboxCompletion: { handledAt, showCompleted: false, keepOpen: true, retentionKey: "original" } }],
        schedules: [], interactions: [] }} t={key => key} onOpenTask={vi.fn()} />));
    await render(250);
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    const headings = () => [...host.querySelectorAll("section")].filter(section => section.textContent?.includes("Check results"))
      .map(section => section.querySelector("h3")?.textContent);
    expect(headings()).toEqual(["静默任务"]);
    await render();
    expect(headings()).toEqual(["inbox.section.inbox"]);
  });

  it("groups current observations, folds history separately and never opens a replaced task", async () => {
    const six = (prefix: string) => Array.from({ length: 6 }, (_, index) => prefix + index);
    const ids = [...six("live"), ...six("past"), ...six("later"), "waiting", "moved", "old", "duplicate", "worker", "released", "handled"];
    const response = create(GetPartnerGlanceResponseSchema, { rows: ids.map(sessionId => ({
      sessionId, title: sessionId, generation: 7n, targetId: "original", online: true,
      phase: sessionId === "waiting" ? PartnerGlancePhase.WAITING_PERMISSION
        : sessionId === "handled" ? PartnerGlancePhase.UNSPECIFIED : PartnerGlancePhase.RUNNING
    })) });
    const sessions = [...ids, "duplicate"].map((id): SessionView => ({
      id, backendId: "native", targetId: id === "moved" ? "other" : "original", name: "Snapshot only", state: "idle",
      collaborationWorker: id === "worker",
      ...(id === "released" ? { pairedWorkerOrigin: { released: true, deviceName: "Device", leadTitle: "Lead" } } : {}),
      ...(id === "handled" ? { inboxCompletion: { keepOpen: true, handledAt: 1, showCompleted: true, retentionKey: "original" } } : {}),
      pinned: false, archived: id.startsWith("past"), generation: id === "old" ? 9n : 7n,
      fastMode: false, permissionMode: "ask", planMode: false, updatedAt: 1, inboxSnoozeAllowed: false,
      snooze: id.startsWith("later") ? { setAt: Date.now(), until: Date.now() + (6 - Number(id.at(-1))) * 60_000 } : undefined,
      codeHostPullRequests: ["moved", "old", "duplicate"].includes(id) ? [{ key: id, host: "github.com", repositoryOwner: "other",
        repositoryName: "private", number: 1, webUrl: "https://github.com/other/private/pull/1" }] : []
    }));
    const glance = vi.fn<PartnerAutonomyApi["glance"]>().mockResolvedValue(response), select = vi.fn();
    const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original", glance, outputs: async () => [] };
    const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root!.render(<PartnerAutonomyPanel api={api} partnerId="partner"
      snapshot={{ sessions, schedules: [], interactions: [] }} t={key => key} onOpenTask={select} />));
    const details = host.querySelector("details")!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    const buttons = (title: string) => [...host.querySelectorAll("h3")].find(node => node.textContent === title)!.parentElement!.querySelectorAll("button");
    const labels = (title: string) => [...buttons(title)].map(button => button.textContent);
    expect(labels("inbox.section.working")).toEqual(six("live"));
    expect(labels("inbox.section.inbox")).toEqual(["waiting"]);
    expect(labels("inbox.section.snoozed")).toEqual(["later5", "later4", "later3", "later2", "later1", "Show more"]);
    expect(labels("inbox.section.archived")).not.toContain("past5");
    await act(async () => buttons("inbox.section.archived")[5]!.click());
    expect(labels("inbox.section.archived")).toContain("past5");
    expect(labels("inbox.section.archived")).toContain("handled");
    expect(host.textContent).not.toMatch(/worker|released/u);
    expect(labels("inbox.section.snoozed")).not.toContain("later0");
    expect(labels("Recent tasks")).toEqual(["moved", "old", "duplicate"]);
    expect([...buttons("Recent tasks")].every(button => button.disabled)).toBe(true);
    expect(host.textContent).not.toMatch(/Snapshot only|private|Pull requests/u);
    glance.mockResolvedValue(create(GetPartnerGlanceResponseSchema, { rows: [{ sessionId: "live5", targetId: "original", generation: 8n, online: true }] }));
    await act(async () => buttons("inbox.section.working")[5]!.click());
    expect(select).not.toHaveBeenCalled();
    expect(details.open).toBe(true);
    expect(host.querySelector("[role=alert]")).toBeTruthy();
  });
});
