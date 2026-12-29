// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { MessagingChannel, MessagingConnectionRuntimeStatus, PartnerMemoryEditor, GetPartnerGlanceResponseSchema, ListPartnerHomeTargetsResponseSchema, ListPartnerRoutinesResponseSchema,
  PartnerGlancePhase, PartnerGlanceRowSchema, PartnerGlanceChannelSchema, PartnerRoutineSchema, RevisionSchema, TaskInboxPolicy, ReadPartnerChannelResponseSchema,
  PartnerTaskOutputReadiness, PartnerTaskOutputSchema, PartnerTaskOutputSourceKind, SnapshotSchema, type PartnerAutonomyApi, type PartnerHomeApi,
  type PartnerRoutineApi, type PartnerTaskOutput, type Snapshot } from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobilePartnerGlancePreferences } from "./mobile-partner-glance-preferences";
import { MobilePartnerGlanceSheet } from "./MobilePartnerGlanceSheet";

const native = vi.hoisted(() => ({ state: "active", listeners: new Set<(value: string) => void>(), alert: vi.fn(), dismiss: undefined as (() => void) | undefined }));
vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({ children, accessibilityLabel, accessibilityRole, disabled, onPress, onLongPress }: {
    children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string; disabled?: boolean; onPress?: () => void; onLongPress?: () => void;
  }) => React.createElement(tag, { "aria-label": accessibilityLabel, role: accessibilityRole, disabled, onClick: onPress, onContextMenu: onLongPress }, children);
  return { Alert: { alert: native.alert }, Platform: { OS: "ios" }, AppState: { get currentState() { return native.state; },
    addEventListener: (_event: string, callback: (value: string) => void) => { native.listeners.add(callback); return { remove: () => native.listeners.delete(callback) }; } },
    Modal: ({ visible, children, onDismiss }: { visible: boolean; children?: ReactNode; onDismiss?: () => void }) => { native.dismiss = onDismiss; return visible ? React.createElement("div", {}, children) : null; },
    TextInput: ({ value, onChangeText, accessibilityLabel }: { value: string; onChangeText: (text: string) => void; accessibilityLabel: string }) =>
      React.createElement("input", { "aria-label": accessibilityLabel, value, onChange: (event: { target: { value: string } }) => onChangeText(event.target.value) }),
    Text: element("span"), View: element("div"), ScrollView: element("div"), Pressable: element("button"),
    StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
    Switch: ({ value, onValueChange, accessibilityLabel, disabled }: { value: boolean; onValueChange: (value: boolean) => void; accessibilityLabel: string; disabled: boolean }) =>
      React.createElement("input", { type: "checkbox", checked: value, disabled, "aria-label": accessibilityLabel, onChange: () => onValueChange(!value) }) };
});
vi.mock("react-native-safe-area-context", async () => { const React = await import("react"); return { SafeAreaView: ({ children }: { children?: ReactNode }) => React.createElement("div", {}, children) }; });
let root: Root | undefined;
beforeEach(() => { native.state = "active"; native.alert.mockReset(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; native.listeners.clear(); native.dismiss = undefined; document.body.replaceChildren(); vi.unstubAllGlobals(); });
async function fixture(homeApi?: PartnerHomeApi, initialOutputs: readonly PartnerTaskOutput[] = [],
  page = create(GetPartnerGlanceResponseSchema, { rows: [{ sessionId: "task-1", title: "Original review", targetId: "original", generation: 7n, online: true }] }),
  snapshot?: Snapshot, routines?: PartnerAutonomyApi["routines"], memoryFactory?: () => PartnerMemoryEditor, onManageMemory?: () => void,
  preferences = new MobilePartnerGlancePreferences(), saved = true) {
  const api: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "original-owner", routines, glance: vi.fn(async () => page), outputs: vi.fn(async () => [...initialOutputs]) };
  const close = vi.fn(), openTask = vi.fn(), homeSettings = vi.fn(), host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const render = async (visible = true, source = api) => { await act(async () => { root!.render(<MobilePartnerGlanceSheet api={source} homeApi={homeApi} preferences={preferences} preferenceOwner={saved ? source.ownerKey : undefined} partnerId="partner" name="Ada" visible={visible} snapshot={snapshot}
    colors={{ background: "#fff", surface: "#fff", ink: "#111", muted: "#666", border: "#ddd", accent: "#f90", negative: "#b00", brandBackground: "#ffe" }} locale="en"
    workspaceOwner={{ partnerId: "partner", profileVersion: 2n, sessionId: "home", sessionGeneration: 3n, targetId: "original" }}
    memoryFactory={memoryFactory} onManageMemory={onManageMemory} onClose={close} onOpenTask={openTask} onHomeSettings={homeSettings} />); }); };
  await render(); return { api, close, openTask, render, homeSettings };
}
function button(label: string): HTMLButtonElement { const value = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(item => item.textContent === label || item.getAttribute("aria-label") === label); expect(value).toBeDefined(); return value!; }
function observed(sessionId: string, phase: PartnerGlancePhase, online = true) {
  return create(PartnerGlanceRowSchema, { sessionId, generation: 7n, targetId: "original", title: "Observed " + sessionId,
    online, phase, phaseSince: timestampFromMs(1) });
}
async function expand(...titles: string[]) {
  for (const title of titles) await act(async () => button("Expand " + title).click());
}
function section(title: string) {
  const heading = Array.from(document.querySelectorAll('[role="header"]')).find(el => el.textContent === title);
  expect(heading).toBeDefined();
  const toggle = heading!.closest("button");
  return Array.from((toggle ?? heading!).parentElement!.querySelectorAll("button")).filter(item => item !== toggle).map(item => item.textContent);
}
describe("native Partner glance", () => {
  it("opens a hidden channel at its own connection and drops late text on suspension without selecting a public session", async () => {
    const channel = (id: string, key: string, at: number) => ({
      ...observed(id, PartnerGlancePhase.UNSPECIFIED), readOnly: true, creatorPartnerId: "partner", channel: create(PartnerGlanceChannelSchema, {
        connectionKey: key, bindingKey: "binding-" + id, displayName: "IM " + key, activityAt: timestampFromMs(at),
        sessionRevision: { value: 17n }, pinned: id === "pinned" }) });
    const page = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value: 4n }, rows: [
      channel("older", "one", 1), channel("other", "two", 2), channel("newest", "one", 3), channel("pinned", "one", 4)] });
    const f = await fixture(undefined, [], page);
    await expand("Active tasks", "Channel tasks");
    expect(section("Channel tasks")).toEqual(["Observed newest", "Observed older", "Observed other"]);
    expect(section("IM one")).toEqual(["Observed newest", "Observed older"]);
    await act(async () => button("All channel tasks").click());
    expect(section("IM one")).toEqual(["Observed pinned", "Observed newest", "Observed older"]);
    expect(document.body.textContent?.match(/Observed pinned/gu)).toHaveLength(1);
    await act(async () => button("Back to tasks").click());
    const read = vi.mocked(f.api.readChannel);
    read.mockResolvedValueOnce(create(ReadPartnerChannelResponseSchema, { messages: [{ cursor: 9n, text: "Public reply", assistant: true }] }));
    await act(async () => button("Observed pinned").click());
    expect(document.body.textContent).toContain("Public reply");
    vi.mocked(f.api.pinChannel).mockResolvedValueOnce(undefined);
    await act(async () => button("Unpin").click());
    expect(f.api.pinChannel).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "pinned", bindingKey: "binding-pinned" }), 17n, false, expect.anything());
    let finish!: () => void;
    read.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return create(ReadPartnerChannelResponseSchema, { messages: [{ cursor: 2n, text: "Late text" }] });
    });
    await act(async () => button("Observed newest").click());
    const signal = read.mock.calls.at(-1)![1];
    await act(async () => { native.state = "background"; for (const listener of native.listeners) listener("background"); finish(); });
    expect(signal.aborted).toBe(true);
    expect(document.body.textContent).not.toContain("Late text");
    expect(f.close).not.toHaveBeenCalled();
    expect(f.openTask).not.toHaveBeenCalled();
  });
  const reportInput = {
    sourceId: "report", sessionId: "report-source", title: "Report", execution: 1n, sourceRevision: { value: 3n },
    sourceKind: PartnerTaskOutputSourceKind.DELEGATION, sessionGeneration: 7n, completedAt: timestampFromMs(1000),
    readiness: PartnerTaskOutputReadiness.READY, runIds: ["run-1"], files: [{ path: "out/result.pdf" }]
  };
  const report = create(PartnerTaskOutputSchema, reportInput);
  it("keeps glance sections folded by default and isolates the original owner across a late first read", async () => {
    let finish!: (value: string) => void;
    const getItem = vi.fn(async () => new Promise<string>(resolve => { finish = resolve; }));
    const setItem = vi.fn(async () => undefined);
    const preferences = new MobilePartnerGlancePreferences({ getItem, setItem });
    const f = await fixture(undefined, [report], undefined, undefined, undefined, undefined, undefined, preferences);
    expect(document.body.textContent).not.toContain("result.pdf");
    await expand("Outputs");
    expect(section("Outputs")).toEqual(["result.pdf · Report"]);
    await act(async () => finish("collapsed"));
    expect(section("Outputs")).toEqual(["result.pdf · Report"]);
    expect(setItem).toHaveBeenCalledExactlyOnceWith("joko.mobile.partner-glance.v1:original-owner:outputs", "expanded");
    await f.render(false);
    await f.render(true);
    expect(section("Outputs")).toEqual(["result.pdf · Report"]);
    const next = { ...f.api, ownerKey: "replacement-owner" };
    await f.render(true, next);
    expect(document.body.textContent).not.toContain("result.pdf");
    await act(async () => finish("collapsed"));
    expect(document.body.textContent).not.toContain("result.pdf");
    await f.render();
    expect(section("Outputs")).toEqual(["result.pdf · Report"]);
    expect(getItem).toHaveBeenCalledTimes(2);
  });

  it("serializes rapid preference writes, reports only the last failure and restores a cold owner", async () => {
    const saved = new Map<string, string>();
    let resume!: () => void;
    const storage = { getItem: vi.fn(async (key: string) => saved.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => { saved.set(key, value); }) };
    storage.setItem.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { resume = resolve; });
      throw new Error("storage busy");
    });
    const preferences = new MobilePartnerGlancePreferences(storage);
    const section = preferences.section("saved", "channels");
    void section.set(true);
    const closing = section.set(false);
    await Promise.resolve();
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    resume();
    await closing;
    expect(section.snapshot()).toEqual({ expanded: false });
    expect(saved.get("joko.mobile.partner-glance.v1:saved:channels")).toBe("collapsed");
    storage.setItem.mockRejectedValueOnce(new Error("storage full"));
    await section.set(true);
    expect(section.snapshot()).toEqual({ expanded: true, failure: "write" });
    await section.set(true);
    const cold = new MobilePartnerGlancePreferences(storage);
    await cold.section("saved", "channels").hydrate();
    expect(cold.section("saved", "channels").snapshot()).toEqual({ expanded: true });
    expect(cold.section("saved", "outputs").snapshot().expanded).toBe(false);
    expect(cold.section("other", "channels").snapshot().expanded).toBe(false);
  });

  it("keeps an unsaved glance choice local and ignores the retired owner", async () => {
    const driver = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => undefined) };
    const f = await fixture(undefined, [report], undefined, undefined, undefined, undefined, undefined,
      new MobilePartnerGlancePreferences(driver), false);
    await expand("Outputs");
    expect(section("Outputs")).toEqual(["result.pdf · Report"]);
    await f.render(true, { ...f.api, ownerKey: "new" });
    expect(document.body.textContent).not.toContain("result.pdf");
    expect(driver.getItem).not.toHaveBeenCalled();
    expect(driver.setItem).not.toHaveBeenCalled();
  });

  it("allows another read after storage recovers without overwriting the original choice", async () => {
    const driver = { getItem: vi.fn(async () => "expanded"), setItem: vi.fn(async () => undefined) };
    driver.getItem.mockRejectedValueOnce(new Error("storage busy"));
    const section = new MobilePartnerGlancePreferences(driver).section("saved", "snoozed");
    await section.hydrate();
    expect(section.snapshot()).toEqual({ expanded: false, failure: "read" });
    await section.hydrate();
    expect(section.snapshot()).toEqual({ expanded: true });
    expect(driver.setItem).not.toHaveBeenCalled();
  });

  it("retires an outstanding output open when its section collapses", async () => {
    const f = await fixture(undefined, [report]);
    await expand("Outputs");
    let release!: () => void;
    vi.mocked(f.api.outputs).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return [report];
    });
    await act(async () => button("result.pdf · Report").click());
    const request = vi.mocked(f.api.outputs).mock.calls.at(-1)![1];
    await act(async () => { button("Collapse Outputs").click(); release(); });
    expect(request.aborted).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.openTask).not.toHaveBeenCalled();
  });

  it("counts only the latest thirty completed deliverables and previews the first three", async () => {
    const older = create(PartnerTaskOutputSchema, { ...reportInput, sourceId: "older", completedAt: timestampFromMs(900),
      files: Array.from({ length: 32 }, (_, id) => ({ path: "batch/" + id + ".XLSX" })) });
    const newest = create(PartnerTaskOutputSchema, { ...reportInput, sourceId: "newest", completedAt: timestampFromMs(1001),
      files: ["Previews/a.pdf", "work\\.tmp\\b.png", "work/script.js", "preview.html", "index.xhtml", "site/report.HTML"].map(path => ({ path })) });
    const unverified = create(PartnerTaskOutputSchema, { ...reportInput, sourceId: "legacy", completedAt: undefined, files: [{ path: "unverified.pdf" }] });
    await fixture(undefined, [older, unverified, report, newest]);
    await expand("Outputs");
    expect(section("Outputs")).toEqual(["report.HTML · Report", "result.pdf · Report", "0.XLSX · Report", "Show more (30)"]);
    await act(async () => button("Show more (30)").click());
    expect(section("Outputs")).toHaveLength(31);
    expect(section("Outputs").slice(-2)).toEqual(["27.XLSX · Report", "Show less (30)"]);
  });
  it.each([{ sessionGeneration: 8n }, { completedAt: undefined }, { readiness: PartnerTaskOutputReadiness.PENDING },
    { sourceRevision: { value: 5n } }, { runIds: ["other"] }, { parentSessionId: "other" }])(
    "keeps the sheet open if the original output changes on recheck (%#)", async change => {
      const f = await fixture(undefined, [report]);
      await expand("Outputs");
      vi.mocked(f.api.outputs).mockResolvedValue([create(PartnerTaskOutputSchema, { ...reportInput, ...change })]);
      await act(async () => button("result.pdf · Report").click());
      expect(f.close).not.toHaveBeenCalled();
      expect(document.body.textContent).toContain("could not refresh");
    });
  it.each(["close and reopen", "open a task", "open another output"])("retires output verification on %s", async change => {
    const other = create(PartnerTaskOutputSchema, { ...reportInput, sourceId: "next", sessionId: "next-source", title: "Next" });
    const f = await fixture(undefined, [report, other]);
    await expand("Outputs");
    let release!: () => void;
    vi.mocked(f.api.outputs).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return [report, other];
    });
    await act(async () => button("result.pdf · Report").click());
    const request = vi.mocked(f.api.outputs).mock.calls.at(-1)![1];
    if (change === "close and reopen") {
      await f.render(false);
      await f.render(true);
    } else {
      await act(async () => button(change === "open a task" ? "Original review" : "result.pdf · Next").click());
    }
    await act(async () => release());
    expect(f.close).toHaveBeenCalledTimes(change === "close and reopen" ? 0 : 1);
    expect(request.aborted).toBe(true);
    await f.render(false);
    await act(async () => native.dismiss?.());
    if (change === "close and reopen") expect(f.openTask).not.toHaveBeenCalled();
    else expect(f.openTask).toHaveBeenCalledExactlyOnceWith(change === "open a task" ? "task-1" : "next-source");
  });
  it("does not deliver an earlier selection on a later native dismissal", async () => {
    const f = await fixture(undefined, [report]);
    await expand("Outputs");
    await act(async () => button("result.pdf · Report").click());
    await f.render(false);
    await f.render(true);
    await f.render(false);
    await act(async () => native.dismiss?.());
    expect(f.openTask).not.toHaveBeenCalled();
  });
  it("shows a verified home file as read-only and hides its text as soon as verification restarts", async () => {
    const owner = { partnerId: "partner", canonicalSessionId: "home", homeTargetId: "original", revision: 3n, readOnly: false, memoryEnabled: true };
    const proof = { ...owner, readOnly: true };
    const entry = { id: "native-memory:" + "1".repeat(64), nativeFile: true, kind: "project" as const,
      title: "Native memo", preview: "Project memo", updatedAt: 1_000, revision: 1n };
    const save = vi.fn(), remove = vi.fn();
    let replaced!: () => void;
    const read = vi.fn().mockResolvedValueOnce({ owner: proof, entry: { ...entry, owner: proof, body: "Verified home file contents" } })
      .mockImplementationOnce(() => new Promise(resolve => { replaced = () => resolve({ owner: proof }); }));
    const factory = () => new PartnerMemoryEditor({ ownerKey: "original-owner", read, save, remove,
      list: async () => ({ owner, truncated: false, groups: [{ kind: entry.kind, count: 1, entries: [entry] }] }),
      preferences: vi.fn(), savePreferences: vi.fn() }, owner);
    await fixture(undefined, [], create(GetPartnerGlanceResponseSchema, { partnerId: "partner", workspace: {
      owner: { partnerId: "partner", profileVersion: 2n, sessionId: "home", sessionGeneration: 3n, targetId: "original" }
    } }), undefined, undefined, factory);
    await act(async () => button("Saved memories").click());
    await act(async () => button("Native memo").click());
    expect(read).toHaveBeenCalledExactlyOnceWith(entry.id, expect.any(AbortSignal));
    expect(document.body.textContent).toContain("Verified home file contents");
    expect(document.body.textContent).toContain("It is read-only here.");
    expect(Array.from(document.querySelectorAll("button"), node => node.textContent)).not.toContain("Edit");
    await act(async () => button("Refresh").click());
    expect(document.body.textContent).not.toContain("Verified home file contents");
    await act(async () => replaced());
    expect(document.body.textContent).not.toContain("Verified home file contents");
    expect(save).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("scopes channels and memory reads to the foreground Home and opens settings after dismissal", async () => {
    const owner = { partnerId: "partner", canonicalSessionId: "home", homeTargetId: "original", revision: 3n, readOnly: false, memoryEnabled: true };
    const entry = { id: "original", kind: "project" as const, title: "Project memo", preview: "A note", updatedAt: 1_000, revision: 2n };
    const list = vi.fn(async () => ({ owner, truncated: false, groups: [{ kind: entry.kind, count: 1, entries: [entry] }] }));
    const read = vi.fn(async (_id: string, _signal: AbortSignal) => ({ owner, entry: { ...entry, owner, body: "Original memo text" } }));
    const manage = vi.fn(), factory = vi.fn(() => new PartnerMemoryEditor({ ownerKey: "original-owner", list, read,
      save: vi.fn(), remove: vi.fn(), preferences: vi.fn(), savePreferences: vi.fn() }, owner));
    const f = await fixture(undefined, [], create(GetPartnerGlanceResponseSchema, { partnerId: "partner", workspace: {
      owner: { partnerId: "partner", profileVersion: 2n, sessionId: "home", sessionGeneration: 3n, targetId: "original" },
      channels: [{ channel: MessagingChannel.TELEGRAM, displayName: "Support", runtimeStatus: MessagingConnectionRuntimeStatus.AUTH_LOSS }]
    } }), undefined, undefined, factory, manage);
    expect(document.body.textContent).toContain("Telegram · Support");
    expect(document.body.textContent).toContain("Authorization required");
    expect(list).not.toHaveBeenCalled();
    await act(async () => button("Saved memories").click());
    expect(list).toHaveBeenCalledOnce();
    await act(async () => button("Project memo").click());
    expect(read.mock.calls[0]?.[0]).toBe("original");
    expect(document.body.textContent).toContain("Original memo text");
    await act(async () => button("Back").click());
    read.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => button("Project memo").click());
    const change = (state: string) => act(async () => { native.state = state; for (const listener of native.listeners) listener(state); });
    await change("background");
    expect(read.mock.calls.at(-1)![1].aborted).toBe(true);
    expect(document.body.textContent).not.toContain("Telegram · Support");
    await change("active");
    expect(document.body.textContent).not.toContain("Original memo text");
    await act(async () => button("Saved memories").click());
    await act(async () => button("Manage memories").click());
    expect(f.close).toHaveBeenCalledOnce();
    expect(manage).not.toHaveBeenCalled();
    await f.render(false);
    await act(async () => native.dismiss?.());
    expect(manage).toHaveBeenCalledOnce();
  });

  it.each(["original", "retired"])("shows projects and routine status only for the %s home", async targetId => {
    await fixture(undefined, [], create(GetPartnerGlanceResponseSchema, { partnerId: "partner", workspace: {
      owner: { partnerId: "partner", profileVersion: 2n, sessionId: "home", sessionGeneration: 3n, targetId },
      channels: [{ channel: MessagingChannel.TELEGRAM, displayName: "Alpha", runtimeStatus: MessagingConnectionRuntimeStatus.CONNECTED }],
      projectNames: ["Project Alpha"], automations: [{ source: { case: "routineId", value: "routine" }, title: "Review Alpha", enabled: false }]
    } }));
    if (targetId === "original") {
      expect(document.body.textContent).toContain("Project Alpha");
      expect(document.body.textContent).toContain("Review Alpha");
      expect(document.body.textContent).toContain("Disabled");
    } else {
      expect(document.body.textContent).not.toContain("Alpha");
      expect(document.body.textContent).toContain("workspace could not refresh");
    }
  });

  it.each(["original", "changed"])("changes just the enabled state of the %s routine", async state => {
    const definition = { name: "Morning review", prompt: "Keep this prompt unchanged", enabled: true,
      triggers: [{ id: "daily", kind: { case: "interval" as const, value: { intervalMs: 60_000n } } }] };
    const task = create(PartnerRoutineSchema, { id: "routine", partnerId: "partner", revision: { value: 8n }, definition });
    const workspace = { owner: { partnerId: "partner", profileVersion: 2n, sessionId: "home", sessionGeneration: 3n, targetId: "original" },
      automations: [{ source: { case: "routineId" as const, value: "routine" }, title: definition.name, enabled: true,
        writableRoutineRevision: { value: 8n } },
      { source: { case: "scheduleId" as const, value: "schedule" }, title: "Existing schedule", enabled: true }] };
    let page = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value: 9n }, workspace });
    const list = vi.fn(async () => create(ListPartnerRoutinesResponseSchema, {
      partnerId: "partner", partnerRevision: { value: 9n }, writable: true,
      routines: [{ ...task, revision: create(RevisionSchema, { value: state === "changed" ? 9n : 8n }) }]
    }));
    const save = vi.fn<PartnerRoutineApi["save"]>(async (_revision, input) => {
      page = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value: 9n }, workspace: {
        ...workspace, automations: [{ ...workspace.automations[0]!, enabled: false, writableRoutineRevision: { value: 9n } }, workspace.automations[1]!]
      } });
      return create(PartnerRoutineSchema, { ...task, revision: create(RevisionSchema, { value: 9n }), definition: input });
    });
    const f = await fixture(undefined, [], page, undefined, () => ({ ownerKey: "original-owner", list, save }));
    vi.mocked(f.api.glance).mockImplementation(async () => page);
    const toggle = () => document.querySelector<HTMLInputElement>('input[aria-label="Morning review"]');
    expect(toggle()?.checked).toBe(true);
    expect(document.querySelector('input[aria-label="Existing schedule"]')).toBeNull();
    await act(async () => toggle()!.click());
    expect(list).toHaveBeenCalledOnce();
    if (state === "changed") {
      expect(save).not.toHaveBeenCalled();
      expect(toggle()?.checked).toBe(true);
      expect(document.body.textContent).toContain("The routine could not be updated");
    } else {
      expect(save).toHaveBeenCalledOnce();
      const [revision, updated, selection, signal] = save.mock.calls[0]!;
      expect(revision).toBe(9n);
      expect(updated).toEqual({ ...task.definition, enabled: false });
      expect(selection).toEqual({ routine: (await list.mock.results[0]!.value).routines[0] });
      expect(signal.aborted).toBe(false);
      expect(toggle()?.checked).toBe(false);
    }
  });

  it("separates silent tasks from unhandled replies and muted projects in the observed workspace", async () => {
    const names = ["handled", "new", "pending", "muted", "explicit", "pinned", "routine", "done", "sleep", "typing"];
    const page = create(GetPartnerGlanceResponseSchema, { rows: names.map(id => observed(id,
      id === "typing" ? PartnerGlancePhase.RUNNING : PartnerGlancePhase.UNSPECIFIED)) });
    const snapshot = create(SnapshotSchema, { targets: [{ targetId: "quiet", projectNotificationsMuted: true }],
      sessions: page.rows.map(({ sessionId, targetId, generation }) => ({
        sessionId, targetId, nativeBinding: { runtimeGeneration: generation }, inboxSnoozeAllowed: true,
        projectId: ["muted", "explicit"].includes(sessionId) ? "quiet" : undefined,
        listOrigin: { partnerRoutine: sessionId === "routine" }, pinned: sessionId === "pinned",
        lastActivityAt: timestampFromMs(1000), lastUserInputAt: timestampFromMs(sessionId === "new" ? 1000 : 500),
        snooze: sessionId === "sleep" ? { setAt: timestampFromMs(1000) } : undefined,
        inboxCompletion: { handledAt: ["new", "pending", "explicit"].includes(sessionId) ? undefined : timestampFromMs(1100),
          keepOpen: true, showCompleted: sessionId === "done", retentionKey: "original" },
        taskActivity: { runId: "current", inboxPolicy: sessionId === "explicit" ? TaskInboxPolicy.NOTIFY : TaskInboxPolicy.SILENT }
      })) });
    await fixture(undefined, [], page, snapshot);
    await expand("Active tasks", "Archived", "Snoozed");
    expect(section("Silent tasks")).toEqual(["Observed handled", "Observed new"]);
    expect(section("Inbox")).toEqual(["Observed pending", "Observed explicit"]);
    expect(section("Recent tasks")).toEqual(["Observed muted", "Observed pinned", "Observed routine"]);
    expect(section("Working")).toEqual(["Observed typing"]);
    expect(section("Archived")).toEqual(["Observed done"]);
    expect(section("Snoozed")).toEqual(["Observed sleep"]);
  });

  it("shows all current tasks and folds snoozed and archived observations separately without fetching more", async () => {
    const six = (prefix: string, phase: PartnerGlancePhase) => Array.from({ length: 6 }, (_, index) =>
      observed(prefix + index, phase, prefix !== "past" || index !== 0));
    const page = create(GetPartnerGlanceResponseSchema, { rows: [
      ...six("past", PartnerGlancePhase.RUNNING), ...six("later", PartnerGlancePhase.WAITING_PERMISSION),
      ...six("live", PartnerGlancePhase.RUNNING), ...six("ask", PartnerGlancePhase.WAITING_ANSWER)
    ] });
    const now = Date.now();
    const snapshot = create(SnapshotSchema, { sessions: page.rows.map(row => ({
      sessionId: row.sessionId, targetId: row.targetId, nativeBinding: { runtimeGeneration: row.generation },
      displayName: "Not the receipt title", inboxSnoozeAllowed: false, archived: row.sessionId.startsWith("past"),
      snooze: row.sessionId.startsWith("later") ? { setAt: timestampFromMs(now),
        until: timestampFromMs(now + (6 - Number(row.sessionId.at(-1))) * 60_000) } : undefined
    })) });
    const f = await fixture(undefined, [], page, snapshot);
    await expand("Active tasks", "Archived", "Snoozed");
    expect(document.body.textContent).not.toContain("Observed live5");
    await act(async () => button("Active tasks · Show more").click());
    expect(section("Inbox")).toEqual(page.rows.slice(18).map(row => row.title));
    expect(section("Working")).toEqual(page.rows.slice(12, 18).map(row => row.title));
    expect(section("Snoozed")).toEqual(["Observed later5", "Observed later4", "Observed later3", "Observed later2", "Observed later1", "Show more"]);
    expect(section("Archived")).not.toContain("Observed past5");
    expect(document.body.textContent).not.toContain("Not the receipt title");
    expect(button("Observed past0").disabled).toBe(true);
    await act(async () => button("Observed past0").click());
    expect(f.close).not.toHaveBeenCalled();
    await act(async () => button("Archived · Show more").click());
    expect(section("Archived")).toContain("Observed past5");
    expect(section("Snoozed")).not.toContain("Observed later0");
    await act(async () => button("Snoozed · Show more").click());
    await act(async () => button("Archived · Show less").click());
    expect(section("Snoozed")).toContain("Observed later0");
    expect(section("Archived")).not.toContain("Observed past5");
    expect(f.api.glance).toHaveBeenCalledOnce();
    expect(f.api.outputs).toHaveBeenCalledOnce();
    await act(async () => button("Observed live5").click());
    expect(f.openTask).not.toHaveBeenCalled();
    await f.render(false);
    await act(async () => native.dismiss?.());
    expect(f.openTask).toHaveBeenCalledExactlyOnceWith("live5");
  });

  it("never borrows status from an unknown, retargeted, replaced or ambiguous task, or from the previous owner", async () => {
    const page = create(GetPartnerGlanceResponseSchema, { rows: ["unknown", "moved", "old", "duplicate", "current"]
      .map(id => observed(id, PartnerGlancePhase.RUNNING)) });
    const snapshot = create(SnapshotSchema, { sessions: ["moved", "old", "duplicate", "duplicate", "current", "not-observed"]
      .map(sessionId => ({ sessionId, targetId: sessionId === "moved" ? "other" : "original", displayName: "Snapshot only",
        nativeBinding: { runtimeGeneration: sessionId === "old" ? 8n : 7n }, archived: true })) });
    const f = await fixture(undefined, [], page, snapshot);
    await expand("Archived");
    expect(section("Recent tasks")).toEqual(page.rows.slice(0, 4).map(row => row.title));
    for (const id of ["moved", "old", "duplicate"]) expect(button("Observed " + id).disabled).toBe(true);
    expect(section("Archived")).toEqual(["Observed current"]);
    expect(document.body.textContent).not.toContain("Snapshot only");
    await act(async () => button("Observed current").click());
    let release!: () => void;
    const next: PartnerAutonomyApi = { readChannel: vi.fn(), pinChannel: vi.fn(), ownerKey: "replacement-owner", outputs: async () => [], glance: async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return create(GetPartnerGlanceResponseSchema, { rows: [observed("replacement", PartnerGlancePhase.RUNNING)] });
    } };
    await f.render(true, next);
    expect(document.body.textContent).not.toContain("Observed");
    await act(async () => release());
    expect(section("Recent tasks")).toEqual(["Observed replacement"]);
    await f.render(false, next);
    await act(async () => native.dismiss?.());
    expect(f.openTask).not.toHaveBeenCalled();
  });

  it.each(["task", "access", "file"])("rejects a replaced %s between closing and native dismissal", async change => {
    const page = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value: 4n },
      rows: [{ sessionId: "task-1", title: "Original review", targetId: "original", generation: 7n, online: true }] });
    const f = await fixture(undefined, [report], page);
    if (change === "file") await expand("Outputs");
    await act(async () => button(change === "file" ? "result.pdf · Report" : "Original review").click());
    expect(f.close).toHaveBeenCalledOnce();
    await f.render(false);
    if (change === "file") {
      vi.mocked(f.api.outputs).mockResolvedValue([create(PartnerTaskOutputSchema, { ...reportInput, runIds: ["replacement"] })]);
    } else if (change === "access") {
      vi.mocked(f.api.glance).mockRejectedValue(new Error("access revoked"));
    } else {
      vi.mocked(f.api.glance).mockResolvedValue(create(GetPartnerGlanceResponseSchema, { ...page,
        rows: [{ ...page.rows[0]!, generation: 8n }] }));
    }
    await act(async () => native.dismiss?.());
    expect(f.openTask).not.toHaveBeenCalled();
    expect(native.alert).toHaveBeenCalledOnce();
  });

  it.each(["reopen", "suspend"])("retires the final navigation check on %s", async change => {
    const f = await fixture();
    await act(async () => button("Original review").click());
    await f.render(false);
    let release!: () => void;
    const task = create(GetPartnerGlanceResponseSchema, { rows: [
      { sessionId: "task-1", title: "Original review", targetId: "original", generation: 7n, online: true }] });
    vi.mocked(f.api.glance).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return task;
    });
    await act(async () => native.dismiss?.());
    expect(f.openTask).not.toHaveBeenCalled();
    const request = vi.mocked(f.api.glance).mock.calls.at(-1)![1];
    if (change === "reopen") await f.render(true);
    else await act(async () => { native.state = "background"; for (const listener of native.listeners) listener(native.state); });
    expect(request.aborted).toBe(true);
    await act(async () => release());
    expect(f.openTask).not.toHaveBeenCalled();
    expect(native.alert).not.toHaveBeenCalled();
  });

  it("checks the original generation again before leaving the sheet", async () => {
    const f = await fixture();
    vi.mocked(f.api.glance).mockResolvedValue(create(GetPartnerGlanceResponseSchema, {
      rows: [{ sessionId: "task-1", targetId: "original", generation: 8n, online: true }]
    }));
    await act(async () => button("Original review").click());
    expect(f.close).not.toHaveBeenCalled();
    expect(f.openTask).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("could not refresh");
  });

  it("rejects a task reread from a replacement Partner revision", async () => {
    const page = create(GetPartnerGlanceResponseSchema, { partnerId: "partner", partnerRevision: { value: 4n },
      rows: [observed("source", PartnerGlancePhase.RUNNING)] });
    const f = await fixture(undefined, [], page);
    vi.mocked(f.api.glance).mockResolvedValue(create(GetPartnerGlanceResponseSchema, { ...page, partnerRevision: create(RevisionSchema, { value: 5n }) }));
    await act(async () => button("Observed source").click());
    expect(f.close).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("could not refresh");
  });

  it("returns a timed follow-up to the original Partner inbox without another read or a new turn", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const page = create(GetPartnerGlanceResponseSchema, { rows: [observed("next", PartnerGlancePhase.UNSPECIFIED)] });
      const snapshot = create(SnapshotSchema, { sessions: [{ sessionId: "next", targetId: "original", nativeBinding: { runtimeGeneration: 7n },
        inboxSnoozeAllowed: true, inboxAutoRunHoldUntil: timestampFromMs(now + 1_000) }] });
      const f = await fixture(undefined, [], page, snapshot);
      await expand("Active tasks");
      await act(async () => { vi.advanceTimersByTime(999); });
      expect(section("Working")).toEqual(["Observed next"]);
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(section("Inbox")).toEqual(["Observed next"]);
      expect(f.api.glance).toHaveBeenCalledOnce();
      expect(f.api.outputs).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("moves an expired snooze back to its observed phase without changing the receipt or refreshing", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const page = create(GetPartnerGlanceResponseSchema, { rows: [observed("later", PartnerGlancePhase.ERRORED)] });
      const snapshot = create(SnapshotSchema, { sessions: [{ sessionId: "later", targetId: "original", nativeBinding: { runtimeGeneration: 7n },
        inboxSnoozeAllowed: false, snooze: { setAt: timestampFromMs(now), until: timestampFromMs(now + 1_000) } }] });
      const f = await fixture(undefined, [], page, snapshot);
      await expand("Snoozed");
      expect(section("Snoozed")).toEqual(["Observed later"]);
      await act(async () => { vi.advanceTimersByTime(1_000); });
      await expand("Active tasks");
      expect(section("Inbox")).toEqual(["Observed later"]);
      expect(document.body.textContent).not.toContain("Snoozed");
      expect(f.api.glance).toHaveBeenCalledOnce();
      expect(f.api.outputs).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it("withdraws failed task, output and computer reads independently and retries the original source", async () => {
    const home = create(ListPartnerHomeTargetsResponseSchema, { home: { deviceId: "desktop", deviceName: "Original computer", available: true } });
    const list = vi.fn<PartnerHomeApi["list"]>().mockResolvedValue(home);
    const homeApi: PartnerHomeApi = { ownerKey: "original-owner", list, inspect: vi.fn(), move: vi.fn(), status: vi.fn(), retry: vi.fn() };
    const f = await fixture(homeApi, [report]);
    await expand("Outputs");
    vi.mocked(f.api.glance).mockRejectedValueOnce(new Error("task access revoked"));
    await act(async () => button("Original review").click());
    expect(document.body.textContent).not.toContain("Original review");
    expect(document.body.textContent).toContain("Original computer");
    expect(document.body.textContent).toContain("result.pdf");
    list.mockRejectedValueOnce(new Error("computer access revoked"));
    vi.mocked(f.api.outputs).mockRejectedValueOnce(new Error("file access revoked"));
    await act(async () => button("Refresh").click());
    expect(document.body.textContent).toContain("Original review");
    expect(document.body.textContent).not.toContain("Original computer");
    expect(document.body.textContent).not.toContain("Change main computer");
    expect(document.body.textContent).not.toContain("result.pdf");
    expect(document.body.textContent).toContain("Computers could not refresh");
    await act(async () => button("Refresh").click());
    expect(document.body.textContent).toContain("Original computer");
    expect(document.body.textContent).toContain("result.pdf");
    vi.mocked(f.api.outputs).mockRejectedValueOnce(new Error("file access revoked"));
    await act(async () => button("result.pdf · Report").click());
    expect(document.body.textContent).not.toContain("result.pdf");
    expect(f.openTask).not.toHaveBeenCalled();
    expect(f.homeSettings).not.toHaveBeenCalled();
  });

  it("shows the actual home computer and opens the original switch sheet only after native dismissal", async () => {
    const homeApi = { ownerKey: "original-owner", list: vi.fn(async () => create(ListPartnerHomeTargetsResponseSchema, {
      home: { deviceId: "desktop", deviceName: "Actual desktop", available: true }, targets: [{ deviceName: "Another computer", available: true }] })) } as unknown as PartnerHomeApi;
    const f = await fixture(homeApi); expect(document.body.textContent).toContain("Actual desktop"); expect(document.body.textContent).toContain("Online"); expect(document.body.textContent).not.toContain("Another computer");
    await act(async () => { button("Change main computer").click(); }); expect(f.close).toHaveBeenCalledOnce(); expect(f.homeSettings).not.toHaveBeenCalled();
    await f.render(false); await act(async () => { native.dismiss?.(); }); expect(f.homeSettings).toHaveBeenCalledOnce();
  });
  it("reads the original tasks again after foregrounding and opens one after dismissal", async () => {
    const f = await fixture();
    const first = vi.mocked(f.api.glance).mock.calls[0]![1];
    const changeState = (value: string) => act(async () => { native.state = value; for (const callback of native.listeners) callback(value); });
    await changeState("background");
    expect(first.aborted).toBe(true);
    await changeState("active");
    expect(f.api.glance).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toMatch(/daily todo|start following up/iu);
    await act(async () => button("Original review").click());
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.openTask).not.toHaveBeenCalled();
    await f.render(false);
    await act(async () => native.dismiss?.());
    expect(f.openTask).toHaveBeenCalledExactlyOnceWith("task-1");
  });

  it("extracts Windows backslash basenames for output files and lists verified secondary computers from home.targets", async () => {
    const homeApi = {
      ownerKey: "original-owner",
      list: vi.fn(async () => create(ListPartnerHomeTargetsResponseSchema, {
        home: { deviceId: "desktop", deviceName: "Main desktop", serviceNode: true, available: true },
        targets: [
          { destination: { location: { case: "serviceNode", value: true } }, deviceName: "Main desktop", available: true },
          { destination: { location: { case: "peer", value: { targetDeviceId: "laptop" } } }, deviceName: "Studio laptop", available: false }
        ]
      }))
    } as unknown as PartnerHomeApi;
    const outputs = [create(PartnerTaskOutputSchema, {
      ...reportInput,
      sourceId: "out-1",
      sessionId: "task-1",
      title: "Build report",
      readiness: PartnerTaskOutputReadiness.READY,
      runIds: ["run-1"],
      files: [{ path: "C:\\workspace\\reports\\summary.pdf" }]
    })];
    await fixture(homeApi, outputs);
    await expand("Outputs");
    expect(document.body.textContent).toContain("Main desktop");
    expect(document.body.textContent).toContain("Studio laptop");
    expect(document.body.textContent).toContain("Offline");
    expect(document.body.textContent).toContain("summary.pdf · Build report");
    expect(document.body.textContent).not.toContain("C:\\workspace\\reports\\summary.pdf · Build report");
  });
});
