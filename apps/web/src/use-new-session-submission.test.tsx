// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController, AppRoute } from "./controller.js";
import type { ComposerDraft, ObjectiveView, ExtensionCatalogEntryView, RuntimeCommandView } from "./model.js";
import { emptySnapshot } from "./model.js";
import type { DelayedNewSessionDraft } from "./new-session-flow.js";
import { useNewSessionSubmission } from "./use-new-session-submission.js";
import { inspectTeamMember, newTeamMember, type TeamRecord, type TeamRun } from "./new-task-team.js";
import { continueTaskTeam } from "./new-task-team-run.js";

let root: Root | undefined;
beforeAll(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { if (root !== undefined) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); });
const draft: DelayedNewSessionDraft = { selection: { kind: "target", targetId: "target" }, expectedTargetRevision: 1n, name: "Task", nativeStart: { kind: "fresh" }, providerId: "provider", modelId: "model", fastMode: false, permissionMode: "ask", planMode: false };
const input: ComposerDraft = { text: "Final dictated text", attachments: [], mentions: [], deliveryMode: "prompt" };
const describe = (error: unknown) => (error as Error).message;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function api() {
  return {
    state: { route: { kind: "newSession" }, connectionState: "connected", connectionGeneration: 2,
      activeProfile: { id: "profile", serverId: "server" }, navigationRevision: 0,
      snapshot: { ...emptySnapshot(), targets: [{ id: "target", workspaceId: "workspace", backendId: "backend", name: "Project",
        workspaceName: "Project", revision: 1n, trusted: true, pinned: false, archived: false }],
        workspaces: [{ id: "workspace", targetId: "target", name: "Project", kind: "userProject", serverPath: "/srv/project",
          trusted: true, dirty: false, entries: [] }] } },
    createSession: vi.fn(async () => ({ sessionId: "created", generation: 4n })),
    createTarget: vi.fn(async () => "dialogue-target"),
    refresh: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    listCommands: vi.fn(async () => []),
    getObjective: vi.fn(async () => undefined),
    setObjective: vi.fn(async (sessionId: string, generation: bigint, text: string) => objectiveView(sessionId, generation, text)),
    clearObjective: vi.fn(async () => undefined),
    startSkillLearning: vi.fn(async () => ({
      id: "skill_learning_0123456789abcdef0123456789abcdef", revision: 1n, state: "distilling",
      sourceKind: "session", backendId: "backend", targetId: "target", sourceSessionId: "created",
      distillationSessionId: "distilled", summary: "Learning", createdAt: 1, updatedAt: 1, expiresAt: 2
    })),
    restoreFirstInputDraft: vi.fn(async () => undefined),
    clearNewSessionDraft: vi.fn(async () => undefined),
    recordRecentProject: vi.fn(async () => []),
    navigate: vi.fn()
  } as unknown as AppController;
}

async function mount(controller: AppController, onFirstInputAccepted?: Parameters<typeof useNewSessionSubmission>[4]) {
  let submit!: ReturnType<typeof useNewSessionSubmission>;
  let error: string | undefined;
  let busy: string | undefined;
  function Probe({ value }: { value: AppController }) {
    const [message, setMessage] = useState<string>();
    const [action, setAction] = useState<string>();
    error = message;
    busy = action;
    submit = useNewSessionSubmission(value, setMessage, setAction, describe, onFirstInputAccepted);
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = async (value: AppController) => act(async () => root!.render(<Probe value={value} />));
  await render(controller);
  return { render, submit: (...args: Parameters<typeof submit>) => submit(...args), error: () => error, busy: () => busy };
}

it.each(["sent", "rejected", "retired", "new generation", "authored", "missing"] as const)(
  "records a direct first plugin command from the accepted runtime only (%s)", async mode => {
    const source = api(), seen = deferred<readonly RuntimeCommandView[]>();
    const resource = { discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: 5n, sessionGeneration: 4n };
    const installed = { id: "installed", revision: 3n, enabled: true, installed: true, pendingRecommendation: true, addedAt: 100, owner: { kind: "resource",
      resourceId: "bundle", resourceRevision: 5n, discoveredRevision: resource.discoveredRevision } } as ExtensionCatalogEntryView;
    const original = { ...source, recordExtensionSuggestionUse: vi.fn(async () => undefined), listCommands: vi.fn(() => seen.promise),
      state: { ...source.state, snapshot: { ...source.state.snapshot, extensions: [installed] } } };
    const probe = await mount(original);
    const owner = { ownerDocument: document, signal: new AbortController().signal, isCurrent: () => true,
      ...(mode === "authored" && { beforeFirstInput: vi.fn(async () => undefined) }) };
    if (mode === "rejected") vi.mocked(original.send).mockRejectedValueOnce(new Error("not accepted"));
    const submitted = { ...input, text: "/inspect details" };
    await act(async () => {
      const result = probe.submit(draft, submitted, owner);
      if (mode === "rejected") await expect(result).rejects.toThrow("not accepted");
      else await result;
    });
    expect(original.send).toHaveBeenCalledExactlyOnceWith("created", submitted, { expectedGeneration: 4n });
    expect(original.recordExtensionSuggestionUse).not.toHaveBeenCalled();
    if (mode === "rejected" || mode === "authored") {
      expect(original.listCommands).not.toHaveBeenCalled();
      return;
    }
    expect(original.listCommands).toHaveBeenCalledExactlyOnceWith("created");
    if (mode === "retired") await probe.render({ ...original, state: { ...original.state, connectionGeneration: 3 } });
    seen.resolve(mode === "missing" ? [] : [{ id: "c", sessionId: "created", inputMode: "text", name: "inspect",
      description: "", source: "extension", loaded: true, resourceId: "bundle",
      extensionResource: { ...resource, sessionGeneration: mode === "new generation" ? 5n : 4n } }]);
    await seen.promise;
    if (mode === "sent") expect(original.recordExtensionSuggestionUse).toHaveBeenCalledExactlyOnceWith(installed.id, 3n, 100);
    else expect(original.recordExtensionSuggestionUse).not.toHaveBeenCalled();
  });

it.each(["ok", "stale", "rejected", "lost"])("checks team drafts before Lead creation, then releases each initial assignment after acceptance (%s)", async mode => {
  const original = api(), steps: string[] = [];
  const snapshot = original.state.snapshot!;
  Object.assign(snapshot, {
    backends: [{ id: "backend", health: "healthy", instanceGeneration: 1, capabilities: new Map() }],
    models: [{ backendId: "backend", providerId: "provider", modelId: "model", available: true, outputModalities: ["text"], efforts: [] }]
  });
  let stored: TeamRun | undefined;
  const goal = { id: "goal", leadSessionId: "created", sessionGeneration: 4n, targetId: "target", status: "active", revision: 1n };
  const workers: { id: string; sessionId: string; revision: bigint; sessionGeneration: bigint; status: string }[] = [];
  const queue: { dispatch: { operationId: string; workerId: string; message: string; queueItemId: string; status: string } }[] = [];
  const tree = () => ({ goal: { ...goal }, workers: [...workers], queue: [...queue] });
  let fingerprint = "first", lose = mode === "lost";
  Object.assign(original, {
    taskTeams: {
      save: async (run: TeamRecord) => {
        if (run.kind !== "run") throw new Error("Missing progress.");
        expect(run.revision).toBe((stored?.revision ?? 0) + 1);
        stored = structuredClone(run);
      },
      remove: async () => { stored = undefined; }
    },
    previewCollaborationWorkerProject: async () => ({ targetId: "target", targetRevision: 1n, backendId: "backend",
      backendGeneration: 1n, workingDirectory: "/project", defaultPermissionMode: "ask", projectFingerprint: fingerprint }),
    createCollaborationGoal: async () => { steps.push("goal"); return tree(); },
    getCollaborationGoal: async () => tree(),
    createCollaborationWorker: async (_goal: unknown, form: { label: string; assignment: string }, _signal: unknown, id: string) => {
      expect(form.assignment).toBe("");
      expect(stored?.members.some(row => row.createId === id && !!row.expectedGoalRevision)).toBe(true);
      steps.push("create-" + form.label);
      workers.push({ id, sessionId: "session-" + id, revision: 5n, sessionGeneration: 2n, status: "idle" });
      goal.revision++;
      return { ...tree(), admittedWorkerId: id };
    },
    send: vi.fn(async () => { steps.push("lead"); if (mode === "rejected") throw new Error("lead rejected"); }),
    readTeamOperation: async (id: string) => {
      steps.push("check-original");
      expect(queue.some(item => item.dispatch.operationId === id)).toBe(true);
      return "confirmed";
    },
    sendCollaborationWorkerMessage: async (_goal: unknown, worker: { id: string }, message: string, _signal: unknown, id: string) => {
      expect(stored?.accepted).toBe(true);
      expect(stored?.members.some(row => row.assignmentId === id && row.assignmentStarted)).toBe(true);
      expect(queue.some(item => item.dispatch.operationId === id)).toBe(false);
      steps.push("assign-" + message);
      queue.push({ dispatch: { operationId: id, workerId: worker.id, message, queueItemId: "queue-" + id, status: "queued" } });
      if (lose) { lose = false; throw new Error("lost receipt"); }
      return tree();
    }
  });
  const signal = new AbortController().signal;
  const members = await Promise.all(["A", "B"].map(async label => {
    const form = { ...newTeamMember(snapshot, "target", "provider", "model"), label, role: "review", assignment: label };
    return { ...form, review: (await inspectTeamMember(original, "target", form, signal)).review };
  }));
  if (mode === "stale") fingerprint = "changed";
  const mounted = await mount(original);
  const submit = () => mounted.submit(draft, input, { ownerDocument: document, signal, isCurrent: () => true, team: { version: 1, members } });
  if (mode === "ok") await act(async () => submit());
  else await act(async () => { await expect(submit()).rejects.toThrow(); });
  if (mode === "stale") {
    expect(original.createSession).not.toHaveBeenCalled();
    expect(original.clearNewSessionDraft).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
    return;
  }
  const before = ["goal", "create-A", "create-B", "lead"];
  if (mode === "rejected") {
    expect(steps).toEqual(before);
    expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", input);
    expect(stored?.accepted).toBeUndefined();
    return;
  }
  if (mode === "lost") {
    expect(steps).toEqual([...before, "assign-A"]);
    await continueTaskTeam(() => original, stored!, signal);
  }
  expect(steps).toEqual([...before, "assign-A", ...(mode === "lost" ? ["check-original"] : []), "assign-B"]);
  expect(stored).toBeUndefined();
  expect(original.restoreFirstInputDraft).not.toHaveBeenCalled();
  expect(original.send).toHaveBeenCalledOnce();
  expect(queue).toHaveLength(2);
});

it("sends the screenshot input to a new task while retaining the originating draft", async () => {
  const original = api();
  const probe = await mount(original);
  const png = new File(["captured image"], "capture.png", { type: "image/png" });
  const screenshot: ComposerDraft = { ...input, text: "Translate the text in the screenshot into German.",
    attachments: [{ id: "screenshot", kind: "image", file: png }] };

  await act(async () => probe.submit(draft, screenshot, { ownerDocument: document, signal: new AbortController().signal,
    isCurrent: () => true, preserveSourceDraft: true, firstInputDisposition: { kind: "send" } }));

  expect(original.createSession).toHaveBeenCalledOnce();
  expect(original.send).toHaveBeenCalledExactlyOnceWith("created", screenshot, { expectedGeneration: 4n });
  expect(original.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "created" });
  expect(original.clearNewSessionDraft).not.toHaveBeenCalled();
});

it("forwards an exact bare /goal dialog handoff after revealing and installing the created task draft", async () => {
  const original = api();
  const shellAccepted = vi.fn();
  const ownerAccepted = vi.fn();
  const probe = await mount(original, shellAccepted);
  const invocation: ComposerDraft = {
    ...input,
    text: "/goal",
    attachments: [{ id: "goal-context", kind: "file", file: { name: "goal.txt" } as File }]
  };

  await act(async () => { await probe.submit(draft, invocation, {
    ownerDocument: document,
    signal: new AbortController().signal,
    isCurrent: () => true,
    firstInputDisposition: { kind: "objective", source: "slash", requestId: "home-goal-dialog", action: "open" },
    onFirstInputAccepted: ownerAccepted
  }); });

  expect(original.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "created" });
  expect(original.clearNewSessionDraft).toHaveBeenCalledOnce();
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", invocation);
  expect(original.send).not.toHaveBeenCalled();
  const acceptance = shellAccepted.mock.calls[0]![0];
  expect(acceptance).toMatchObject({
    kind: "objectiveDialog", requestId: "home-goal-dialog", sessionId: "created", sessionGeneration: 4n
  });
  expect(acceptance.kind === "objectiveDialog" && acceptance.expectedDraft).toBe(invocation);
  expect(shellAccepted).toHaveBeenCalledWith(acceptance, {
    serverId: "server", profileId: "profile", connectionGeneration: 2
  });
  expect(ownerAccepted).toHaveBeenCalledWith(acceptance);
});

it("keeps Home visible and restores the complete created-task draft once when explicit Objective set fails", async () => {
  const original = api();
  const failure = new Error("Objective service unavailable");
  vi.mocked(original.setObjective).mockRejectedValue(failure);
  const shellAccepted = vi.fn();
  const probe = await mount(original, shellAccepted);
  const recovery: ComposerDraft = { ...input, text: "/goal Keep the final dialog text" };
  let result: unknown;

  await act(async () => {
    result = await probe.submit(draft, recovery, {
      ownerDocument: document,
      signal: new AbortController().signal,
      isCurrent: () => true,
      firstInputDisposition: {
        kind: "objective", source: "dialog", requestId: "home-goal-set", action: "set",
        text: "Keep the final dialog text", limits: { maximumTurns: 50 }
      }
    }).catch((error: unknown) => error);
  });

  expect(result).toBe(failure);
  expect(original.listCommands).not.toHaveBeenCalled();
  expect(original.navigate).not.toHaveBeenCalled();
  expect(original.clearNewSessionDraft).not.toHaveBeenCalled();
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", recovery);
  expect(shellAccepted).not.toHaveBeenCalled();
  expect(probe.error()).toBe("Objective service unavailable");
});

it("retires a pending Objective before dispatch when the exact connection owner changes", async () => {
  const original = api();
  const creation = deferred<{ sessionId: string; generation: bigint }>();
  vi.mocked(original.createSession).mockReturnValue(creation.promise);
  const shellAccepted = vi.fn();
  const probe = await mount(original, shellAccepted);
  let pending!: Promise<unknown>;
  await act(async () => {
    pending = probe.submit(draft, { ...input, text: "/goal Keep working" }, {
      ownerDocument: document,
      signal: new AbortController().signal,
      isCurrent: () => true,
      firstInputDisposition: {
        kind: "objective", source: "slash", requestId: "retired-goal", action: "set",
        text: "Keep working", limits: { noProgressTurnLimit: 3 }
      }
    }).catch((error: unknown) => error);
  });
  await probe.render({
    ...original,
    state: {
      ...original.state,
      activeProfile: { ...original.state.activeProfile!, id: "replacement-profile" },
      connectionGeneration: 3
    }
  });
  let result: unknown;
  await act(async () => { creation.resolve({ sessionId: "retired-created", generation: 9n }); result = await pending; });

  expect(result).toMatchObject({ name: "AbortError" });
  expect(original.listCommands).not.toHaveBeenCalled();
  expect(original.setObjective).not.toHaveBeenCalled();
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith(
    "retired-created", expect.objectContaining({ text: "/goal Keep working" })
  );
  expect(original.navigate).not.toHaveBeenCalled();
  expect(shellAccepted).not.toHaveBeenCalled();
});

it("waits for the new task route in a detached window before staging its first input", async () => {
  const previous = location.href;
  history.replaceState(null, "", "/?sessionWindow=1&bootSession=earlier#/tasks/new");
  try {
    const original = api(), probe = await mount(original);
    let settle!: () => void, pending!: Promise<void>;
    vi.mocked(original.navigate).mockImplementation((route, options) => {
      expect(route).toEqual({ kind: "session", sessionId: "created" });
      settle = options!.onSettled!;
    });
    await act(async () => { pending = probe.submit(draft, input, { ownerDocument: document, signal: new AbortController().signal, isCurrent: () => true }); });
    expect(original.send).not.toHaveBeenCalled();
    await act(async () => { settle(); await pending; });
    expect(original.send).toHaveBeenCalledExactlyOnceWith("created", input, { expectedGeneration: 4n });
    expect(original.restoreFirstInputDraft).not.toHaveBeenCalled();
  } finally { history.replaceState(null, "", previous); }
});

it.each(["draft", "route", "pagehide"] as const)("keeps accepted creation on its original API while retiring %s presentation", async (cause) => {
  const original = api();
  const creation = deferred<{ sessionId: string; generation: bigint }>();
  vi.mocked(original.createSession).mockReturnValue(creation.promise);
  const probe = await mount(original);
  let current = true;
  const lifetime = new AbortController();
  let pending!: Promise<void>;
  await act(async () => { pending = probe.submit(draft, input, { ownerDocument: document, signal: lifetime.signal, isCurrent: () => current }); });
  if (cause === "draft") await act(async () => { current = false; lifetime.abort(); });
  if (cause === "route") {
    await probe.render({ ...original, state: { ...original.state, route: { kind: "settings" } } });
    await probe.render(original);
  }
  if (cause === "pagehide") await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(probe.busy()).toBeUndefined();
  await act(async () => { creation.resolve({ sessionId: "created", generation: 4n }); await pending; });
  expect(original.send).toHaveBeenCalledExactlyOnceWith("created", input, { expectedGeneration: 4n });
  expect(original.recordRecentProject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: "target", workspaceId: "workspace", serverPath: "/srv/project" }));
  expect(original.clearNewSessionDraft).not.toHaveBeenCalled();
  expect(original.navigate).not.toHaveBeenCalled();
  expect(probe.error()).toBeUndefined();
  expect(probe.busy()).toBeUndefined();
});

it("shows a send failure on the task it revealed, but a later route never adopts the old result", async () => {
  const original = api();
  const send = deferred<void>();
  vi.mocked(original.send).mockReturnValue(send.promise);
  const probe = await mount(original);
  let current = true;
  const lifetime = new AbortController();
  let pending!: Promise<void>;
  let failure!: Promise<unknown>;
  await act(async () => {
    pending = probe.submit(draft, input, { ownerDocument: document, signal: lifetime.signal, isCurrent: () => current });
    failure = pending.catch((error: unknown) => error);
  });
  expect(original.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "created" });
  current = false;
  await act(async () => lifetime.abort());
  const createdRoute: AppRoute = { kind: "session", sessionId: "created", profileId: "profile" };
  await probe.render({ ...original, state: { ...original.state, route: createdRoute, navigationRevision: 1 } });
  await act(async () => { send.reject(new Error("Upload failed")); await failure; });
  expect(probe.error()).toBe("Upload failed");
  expect(original.clearNewSessionDraft).toHaveBeenCalledTimes(1);
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", input);
  expect(original.recordRecentProject).toHaveBeenCalledOnce();
  expect(probe.busy()).toBeUndefined();
});

it("does not borrow a replacement connection or overwrite its newer creation state", async () => {
  const original = api();
  const oldCreation = deferred<{ sessionId: string; generation: bigint }>();
  vi.mocked(original.createSession).mockReturnValue(oldCreation.promise);
  vi.mocked(original.send).mockRejectedValue(new Error("Original connection closed"));
  const probe = await mount(original);
  const owner = { ownerDocument: document, signal: new AbortController().signal, isCurrent: () => true };
  let oldFailure!: Promise<unknown>;
  await act(async () => { oldFailure = probe.submit(draft, input, owner).catch((error: unknown) => error); });
  const replacement = api();
  const newCreation = deferred<{ sessionId: string; generation: bigint }>();
  vi.mocked(replacement.createSession).mockReturnValue(newCreation.promise);
  await probe.render(replacement);
  let next!: Promise<void>;
  await act(async () => { next = probe.submit(draft, input, owner); });
  const newBusy = probe.busy();
  await act(async () => { oldCreation.resolve({ sessionId: "old", generation: 6n }); await oldFailure; });
  expect(original.send).toHaveBeenCalledExactlyOnceWith("old", input, { expectedGeneration: 6n });
  expect(replacement.send).not.toHaveBeenCalled();
  expect(replacement.clearNewSessionDraft).not.toHaveBeenCalled();
  expect(probe.error()).toBeUndefined();
  expect(probe.busy()).toBe(newBusy);
  await act(async () => { newCreation.resolve({ sessionId: "new", generation: 8n }); await next; });
  expect(replacement.send).toHaveBeenCalledExactlyOnceWith("new", input, { expectedGeneration: 8n });
  expect(replacement.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "new" });
});

it("rechecks the draft after its clear completes and never navigates a retired owner", async () => {
  const original = api();
  const clear = deferred<void>();
  vi.mocked(original.clearNewSessionDraft).mockReturnValue(clear.promise);
  const probe = await mount(original);
  let current = true;
  let pending!: Promise<void>;
  await act(async () => { pending = probe.submit(draft, input, { ownerDocument: document, signal: new AbortController().signal, isCurrent: () => current }); });
  expect(original.clearNewSessionDraft).toHaveBeenCalledTimes(1);
  current = false;
  await act(async () => { clear.resolve(); await pending; });
  expect(original.navigate).not.toHaveBeenCalled();
  expect(original.send).toHaveBeenCalledExactlyOnceWith("created", input, { expectedGeneration: 4n });
});

it("does not record a recent project before Session creation or for a managed dialogue", async () => {
  const original = api();
  vi.mocked(original.createSession).mockRejectedValueOnce(new Error("Creation failed"));
  const probe = await mount(original);
  const owner = { ownerDocument: document, signal: new AbortController().signal, isCurrent: () => true };
  await act(async () => { await expect(probe.submit(draft, input, owner)).rejects.toThrow("Creation failed"); });
  expect(original.recordRecentProject).not.toHaveBeenCalled();

  await act(async () => { await probe.submit({ ...draft, selection: { kind: "dialogue", backendId: "backend" }, expectedTargetRevision: undefined }, input, owner); });
  expect(original.createTarget).toHaveBeenCalledOnce();
  expect(original.recordRecentProject).not.toHaveBeenCalled();
});

it("forwards the first-runtime guard and records usage only after actual input acceptance", async () => {
  const original = api();
  const probe = await mount(original);
  const beforeFirstInput = vi.fn(async (_sessionId: string) => { throw new Error("Runtime command changed"); });
  const accepted = vi.fn(() => { throw new Error("Usage history failed"); });
  const owner = { ownerDocument: document, signal: new AbortController().signal, isCurrent: () => true,
    beforeFirstInput, onFirstInputAccepted: accepted };
  await act(async () => { await expect(probe.submit(draft, input, owner)).rejects.toThrow("Runtime command changed"); });
  expect(beforeFirstInput).toHaveBeenCalledExactlyOnceWith("created");
  expect(original.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "created" });
  expect(original.send).not.toHaveBeenCalled();
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", input);
  expect(accepted).not.toHaveBeenCalled();
  await act(async () => { await probe.submit(draft, input, { ...owner, beforeFirstInput: async () => undefined }); });
  expect(original.send).toHaveBeenCalledOnce(); expect(accepted).toHaveBeenCalledOnce();
});

it("reveals the created task, accepts local learning without a message, then opens its distillation task", async () => {
  const original = api();
  const probe = await mount(original);
  const accepted = vi.fn(() => { throw new Error("Usage history failed"); });
  const draftLifetime = new AbortController();
  const owner = {
    ownerDocument: document,
    signal: draftLifetime.signal,
    isCurrent: () => true,
    firstInputDisposition: {
      kind: "learn" as const,
      requestId: "new-task-learn",
      backendId: "backend",
      instruction: "",
      evidence: "createdSession" as const,
      application: { kind: "eligible" as const }
    },
    onFirstInputAccepted: accepted
  };
  vi.mocked(original.navigate).mockImplementation((route) => {
    if (route.kind === "session" && route.sessionId === "created") draftLifetime.abort();
  });

  await act(async () => { await probe.submit(draft, { ...input, text: "/learn" }, owner); });

  expect(original.navigate).toHaveBeenNthCalledWith(1, { kind: "session", sessionId: "created" });
  expect(original.navigate).toHaveBeenNthCalledWith(2, { kind: "session", sessionId: "distilled" });
  const commandSignal = vi.mocked(original.listCommands).mock.calls[0]?.[1];
  expect(commandSignal).toBeInstanceOf(AbortSignal);
  expect(commandSignal).not.toBe(owner.signal);
  expect(original.listCommands).toHaveBeenCalledExactlyOnceWith("created", commandSignal);
  expect(original.startSkillLearning).toHaveBeenCalledExactlyOnceWith({
    requestId: "new-task-learn", targetId: "target", instruction: "", sourceSessionId: "created"
  }, commandSignal);
  expect(original.send).not.toHaveBeenCalled();
  expect(original.restoreFirstInputDraft).not.toHaveBeenCalled();
  expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ kind: "learned", sessionId: "created" }));
});

it("does not re-dispatch local learning after its owner retires while durable creation is pending", async () => {
  const original = api();
  const creation = deferred<{ sessionId: string; generation: bigint }>();
  vi.mocked(original.createSession).mockReturnValue(creation.promise);
  const probe = await mount(original);
  let current = true;
  const lifetime = new AbortController();
  let pending!: Promise<unknown>;
  await act(async () => {
    pending = probe.submit(draft, { ...input, text: "/learn keep this" }, {
      ownerDocument: document,
      signal: lifetime.signal,
      isCurrent: () => current,
      firstInputDisposition: {
        kind: "learn", requestId: "retired-learn", backendId: "backend", instruction: "keep this", evidence: "freeText",
        application: { kind: "eligible" }
      }
    }).catch((error: unknown) => error);
  });
  await act(async () => { current = false; lifetime.abort(); });
  let result: unknown;
  await act(async () => { creation.resolve({ sessionId: "created", generation: 4n }); result = await pending; });

  expect(result).toMatchObject({ name: "AbortError" });
  expect(original.listCommands).not.toHaveBeenCalled();
  expect(original.startSkillLearning).not.toHaveBeenCalled();
  expect(original.send).not.toHaveBeenCalled();
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", expect.objectContaining({ text: "/learn keep this" }));
  expect(original.navigate).not.toHaveBeenCalled();
});

it("aborts fresh runtime reconciliation on an unexpected route and restores the complete invocation", async () => {
  const original = api();
  const catalog = deferred<readonly []>();
  vi.mocked(original.listCommands).mockImplementation(async (_sessionId, signal) => {
    return await new Promise<readonly []>((resolve, reject) => {
      const abort = (): void => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      if (signal?.aborted === true) { abort(); return; }
      signal?.addEventListener("abort", abort, { once: true });
      void catalog.promise.then(resolve, reject);
    });
  });
  const probe = await mount(original);
  const invocation = { ...input, text: "/learn keep this" };
  const owner = {
    ownerDocument: document,
    signal: new AbortController().signal,
    isCurrent: () => true,
    firstInputDisposition: {
      kind: "learn" as const,
      requestId: "route-retired-learn",
      backendId: "backend",
      instruction: "keep this",
      evidence: "freeText" as const,
      application: { kind: "eligible" as const }
    }
  };
  let failure!: Promise<unknown>;
  await act(async () => {
    failure = probe.submit(draft, invocation, owner).catch((error: unknown) => error);
  });
  expect(original.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "created" });
  await probe.render({ ...original, state: { ...original.state, route: { kind: "settings" }, navigationRevision: 1 } });
  let result: unknown;
  await act(async () => { result = await failure; });

  expect(result).toMatchObject({ name: "AbortError" });
  expect(original.startSkillLearning).not.toHaveBeenCalled();
  expect(original.send).not.toHaveBeenCalled();
  expect(original.restoreFirstInputDraft).toHaveBeenCalledExactlyOnceWith("created", invocation);
});

function objectiveView(sessionId: string, sessionGeneration: bigint, text: string): ObjectiveView {
  return {
    sessionId,
    sessionGeneration,
    text,
    status: "active",
    turnsUsed: 0,
    tokensUsed: 0,
    noProgressTurns: 0,
    ownerGeneration: 1n,
    startedAt: 1,
    revision: 1n
  };
}
