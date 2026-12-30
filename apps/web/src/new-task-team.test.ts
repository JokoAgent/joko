// @vitest-environment jsdom
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { create } from "@bufbuild/protobuf";
import { EntityKind, OperationSchema, OperationState } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { AppController } from "./controller.js";
import { extensionSettingsProfileKey } from "./extension-settings-operation.js";
import { LocalState } from "./local-state.js";
import { emptySnapshot, type AppSnapshot, type DevicePeerRouteIdentityView, type TimelineItemView } from "./model.js";
import { mergeTimelineWindows } from "./components/timeline-behavior.js";
import { checkedMember, inspectTeamMember, newTeamMember, restoreTeamTemplate, selectTeamComputer, snapshotTeamTemplate,
  validTaskTeam, validTeamRecord, type NewTaskTeamDraft, type TeamRun, type TeamTemplates } from "./new-task-team.js";
import { continueTaskTeam, hasTeamLeadInput, reviseTeamMember, stageTeamRun, verifyTeamLeadInput } from "./new-task-team-run.js";
import { taskInputOutcome } from "./task-input-admission.js";
import { plainTextToComposerDocument } from "./composer-quote-document.js";

const profile = { id: "home", deviceId: "desktop", serverId: "server", name: "Home", origin: "https://home.example" };
function project(): AppSnapshot {
  return { ...emptySnapshot(), backends: [{ id: "pi", name: "Pi", version: "1", health: "healthy",
    instanceGeneration: 3, capabilities: new Map() }], targets: [{ id: "repo", workspaceId: "work", backendId: "pi",
    name: "Project", workspaceName: "Project", revision: 4n, trusted: true, pinned: false, archived: false }] };
}

const member = { ...newTeamMember(project(), "repo", "provider", "model"), role: "Reviewer", label: "Analyst", assignment: "Private review" };
const team: NewTaskTeamDraft = { version: 1, members: [member] };
afterEach(() => vi.unstubAllGlobals());

it("rebinds inherited projects and clears a dialogue's old directory, review and task when saving a team template", async () => {
  const dialogue = { ...member, id: "dialogue", projectMode: "dialogue" as const, dialogueBackendId: "pi",
    targetId: "private-dialogue", review: { directory: "/private/dialogue", scope: "old" } };
  const template = snapshotTeamTemplate({ version: 1, members: [
    { ...member, projectMode: "lead" }, dialogue,
    { ...member, id: "project", projectMode: "project", directory: "/repo/sub" },
    { ...member, id: "fixed" }
  ] });
  expect(validTaskTeam(template)).toBe(true);
  expect(JSON.stringify(template)).not.toMatch(/private-dialogue|private\/dialogue|Private review/u);
  expect(template.members.map(item => item.targetId)).toEqual(["", "", "repo", "repo"]);
  const next = restoreTeamTemplate(template, "next");
  expect(next.map(item => item.targetId)).toEqual(["next", "", "repo", "repo"]);
  expect(next.every(item => !item.review && !item.assignment && !template.members.some(original => original.id === item.id))).toBe(true);
  expect(next[2]!.directory).toBe("/repo/sub");
  const malformed = [
    { ...dialogue, directory: "/private/dialogue" }, { ...dialogue, createWorktree: true },
    { ...dialogue, dialogueBackendId: undefined }, { ...member, projectMode: "lead", directory: "/old-lead" },
    { ...member, projectMode: "other" }, { ...member, projectMode: undefined }, { ...member, projectMode: "paired" }
  ];
  for (const row of malformed) expect(validTaskTeam({ ...team, members: [row] })).toBe(false);
  const preview = vi.fn();
  const controller = { state: { activeProfile: profile, connectionState: "connected", snapshot: project() },
    previewCollaborationWorkerProject: preview } as unknown as AppController;
  for (const row of [next[0]!, next[1]!, { ...dialogue, targetId: "repo" }]) {
    await expect(inspectTeamMember(controller, "repo", row, new AbortController().signal)).rejects.toThrow("Review each member");
  }
  expect(preview).not.toHaveBeenCalled();
});

it("restores the draft, templates and original operation IDs privately, rejecting a second writer or re-paired owner", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const scope = profile.serverId + "\0" + profile.id;
  const origin = { owner: extensionSettingsProfileKey(profile), profileId: profile.id, backendId: "pi", backendGeneration: 3,
    target: { id: "repo", revision: 4n, workspaceId: "work" } };
  const draft = { selection: { kind: "target", targetId: "repo" }, nativeStart: { kind: "fresh" }, providerId: "provider", modelId: "model",
    fastMode: false, permissionMode: "ask", planMode: false, text: "First", editorDocument: plainTextToComposerDocument("First"),
    mentions: [], attachments: [] } as const;
  await local.saveNewSessionDraft(scope, draft, origin);
  expect(await local.pendingNewComposerDraft(profile)).toBeDefined();
  await local.saveNewSessionDraft(scope, { ...draft, team }, origin);
  const original = local.taskTeams(profile);
  const templates: TeamTemplates = { kind: "templates", revision: 1, entries: [{ name: "Reviewers",
    team: { ...team, members: [{ ...member, assignment: "" }] } }] };
  const run = stageTeamRun("lead", 3n, "repo", team, "First");
  await original.save(templates);
  await original.save(run);
  const reopened = await LocalState.open();
  expect(await reopened.pendingNewComposerDraft(profile)).toBeUndefined();
  expect((await reopened.readNewSessionDraft(scope))?.team).toEqual(team);
  const saved = reopened.taskTeams(profile);
  expect(await saved.read()).toEqual(templates);
  expect(await saved.read("lead")).toEqual(run);
  await expect(reopened.taskTeams({ ...profile, deviceId: "replacement" }).read("lead")).rejects.toThrow("unavailable");
  const next = { ...run, revision: 2, goalStarted: true as const };
  await saved.save(next);
  await expect(original.save({ ...next, goalId: "other" })).rejects.toThrow("another window");
  await expect(original.remove(run)).rejects.toThrow("another window");
  await expect(original.save({ ...next, revision: 3, goalOperationId: "replaced" })).rejects.toThrow("another window");
  expect(await saved.read("lead")).toEqual(next);
  await reopened.deleteProfile(profile);
  await expect(original.read("lead")).rejects.toThrow("unavailable");
  await reopened.saveProfile(profile, "paired");
  expect(await saved.read()).toBeUndefined();
  expect(await saved.read("lead")).toBeUndefined();
  expect(await reopened.readNewSessionDraft(scope)).toBeUndefined();
});

it.each(["revoked", "repaired", "route", "server", "project", "instance", "permission", "effort", "speed", "directory", "older-computer", "replaced-folder", "partner", "lead-default"])(
  "rechecks the original remote member without opening a Worker when the reviewed selection changes (%s)", async change => {
    const route = { targetDeviceId: "target-computer", relationId: "relation", targetDeviceRevision: 10n,
      relationRevision: 7n, routeGeneration: 11n };
    const partner = { id: "identity", displayName: "Original", description: "Review", profileVersion: 4n };
    const model = { providerId: "provider", modelId: "model", displayName: "Current", efforts: ["high"], supportsFast: true };
    const target = { targetId: "repo", displayName: "Work", revision: 3n, backendId: "pi", backendGeneration: 5n,
      models: [model], permissionModes: ["auto"] as const };
    const selected = selectTeamComputer(member, { device: route, serverId: "destination", partner, project: target, permissionMode: "auto",
      providerId: "provider", modelId: "model", fastMode: true, effort: "high", workingDirectory: "/project/src" });
    const restored = restoreTeamTemplate(snapshotTeamTemplate({ version: 1, members: [selected] }), "other-lead")[0]!;
    expect(restored).toMatchObject({ computer: selected.computer, projectMode: "paired", targetId: "repo", directory: "/project/src", assignment: "" });
    expect(validTaskTeam({ version: 1, members: [restored] })).toBe(true);
    expect(validTaskTeam({ version: 1, members: [{ ...selected, computer: undefined }] })).toBe(false);
    expect(validTaskTeam({ version: 1, members: [{ ...selected, projectMode: undefined }] })).toBe(false);
    expect(validTaskTeam({ version: 1, members: [{ ...selected, projectMode: "lead" }] })).toBe(false);
    let updated = false;
    const changed = (kind: string) => updated && change === kind;
    const snapshot = project();
    const managePairedWorker = vi.fn();
    const fingerprint = "sha256:" + "a".repeat(64);
    const controller = { state: { activeProfile: profile, connectionState: "connected", snapshot },
      managePairedWorker,
      listCollaborationExecutionTargets: vi.fn(async (_lead: unknown, device: DevicePeerRouteIdentityView | undefined) => device ? {
        devices: [], catalog: { serverId: changed("server") ? "replacement" : "destination", supportsWorkerCommands: true,
          supportsWorkerDirectory: !changed("directory"), partners: [{ ...partner, profileVersion: changed("partner") ? 5n : 4n }],
          directoryFingerprint: changed("older-computer") ? undefined : changed("replaced-folder") ? "sha256:" + "b".repeat(64) : fingerprint,
          targets: [{ ...target, revision: changed("project") ? 4n : target.revision,
            backendGeneration: changed("instance") ? 8n : target.backendGeneration,
            models: [{ ...model, efforts: changed("effort") ? [] : model.efforts, supportsFast: !changed("speed") }],
            permissionModes: changed("permission") ? [] : target.permissionModes }] }
      } : { devices: changed("revoked") ? [] : [{ route: { ...route, relationId: changed("repaired") ? "replacement" : route.relationId,
        routeGeneration: changed("route") ? 14n : route.routeGeneration } }] })
    } as unknown as AppController;
    const signal = new AbortController().signal;
    if (change === "directory") {
      for (const directory of ["src", "~/work", "D:work", "\\\\server", "/project\nbad", "/" + "a".repeat(4096)]) {
        await expect(inspectTeamMember(controller, "repo", { ...selected, directory }, signal)).rejects.toThrow("absolute directory");
      }
      expect(controller.listCollaborationExecutionTargets).not.toHaveBeenCalled();
      for (const directory of ["D:\\repo\\src", "C:/repo/src", "\\\\server\\share\\src"]) {
        expect((await inspectTeamMember(controller, "repo", { ...selected, directory }, signal)).review.directory).toBe(directory);
      }
    }
    const review = (await inspectTeamMember(controller, "repo", selected, signal)).review;
    expect(review.fingerprint).toBe(fingerprint);
    expect(controller.listCollaborationExecutionTargets).toHaveBeenLastCalledWith(expect.objectContaining({ targetId: "repo" }), route, signal, {
      serverId: "destination", targetId: "repo", targetRevision: 3n, backendId: "pi", backendGeneration: 5n,
      providerId: "provider", modelId: "model", workingDirectory: "/project/src"
    });
    const checked = { ...selected, review };
    await expect(checkedMember(controller, "repo", checked, signal)).resolves.toMatchObject({ kind: "paired", action: {
      kind: "open", device: route, serverId: "destination", project: target, initialTask: "", permissionMode: "auto",
      fastMode: true, effort: "high", workingDirectory: "/project/src", directoryFingerprint: fingerprint, partner } });
    updated = true;
    if (changed("lead-default")) Object.assign(snapshot.settings.collaboration, { defaultWorkerPermissionMode: "auto" });
    await expect(checkedMember(controller, "repo", checked, signal)).rejects.toThrow("Review each member");
    expect(managePairedWorker).not.toHaveBeenCalled();
  });

it("follows a local Partner's exact current model without transferring its access or accepting a replacement profile", async () => {
  const identity = { id: "original", displayName: "Indigo", profileVersion: 4n };
  const form = { ...member, providerId: "", modelId: "", partner: { id: identity.id, name: identity.displayName, version: "4" } };
  const roster = vi.fn(async () => [identity]);
  const preview = vi.fn(async () => ({ targetId: "repo", targetRevision: 4n, backendId: "pi", backendGeneration: 3n,
    defaultPermissionMode: "ask", workingDirectory: "/project", projectFingerprint: "sha256:" + "4".repeat(64) }));
  const api = { state: { activeProfile: profile, connectionState: "connected", snapshot: project() },
    listDraftCollaborationPartners: roster, previewCollaborationWorkerProject: preview } as unknown as AppController;
  const signal = new AbortController().signal;
  const { review } = await inspectTeamMember(api, "repo", form, signal);
  const checked = { ...form, review };
  const selected = await checkedMember(api, "repo", checked, signal);
  expect(selected).toMatchObject({ kind: "local", draft: { partner: identity, permissionMode: "ask", assignment: "",
    workspace: { createWorktree: false, workingDirectory: "/project" } } });
  if (selected.kind !== "local") throw new Error("Missing local route");
  expect(selected.draft).not.toHaveProperty("providerId");
  expect(selected.draft).not.toHaveProperty("modelId");
  roster.mockResolvedValueOnce([{ ...identity, profileVersion: 5n }]).mockResolvedValueOnce([]);
  await expect(checkedMember(api, "repo", checked, signal)).rejects.toThrow("Review each member");
  await expect(checkedMember(api, "repo", checked, signal)).rejects.toThrow("Review each member");
  expect(preview).toHaveBeenCalledTimes(2);
});

it("reopens only the original manual Lead input receipt and checks the matched operation before allowing recovery", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const local = await LocalState.open();
  await local.saveProfile(profile, "paired");
  const run = stageTeamRun("lead", 3n, "repo", team, "First");
  await local.taskTeams(profile).save(run);
  const digest = "a".repeat(64);
  const stage = async (text: string, generation: bigint, manual: boolean) => {
    const record = { operationId: crypto.randomUUID(), sessionId: run.sessionId, generation };
    const draft = { text, deliveryMode: "prompt" as const, mentions: [], attachments: [] };
    await local.stageTaskInput(profile, "application", record, draft, manual);
    await local.markTaskInputIssued(profile, "application", record, digest);
    await local.finishTaskInput(profile, "application", { ...record, mutationDigest: digest }, false);
    return record.operationId;
  };
  await stage("First", 3n, false);
  await stage("Other", 3n, true);
  await stage("First", 4n, true);
  expect(await local.taskTeams(profile).read("lead")).toEqual(run);
  const operationId = await stage("First", 3n, true);
  const reopened = await LocalState.open();
  const saved = (await reopened.taskTeams(profile).read("lead")) as TeamRun;
  expect(saved).toEqual({ ...run, revision: 2, leadInput: { operationId, mutationDigest: digest } });
  expect(validTeamRecord({ ...saved, leadInput: { operationId, mutationDigest: "" } })).toBe(false);
  const operation = create(OperationSchema, { operationId, connectionId: profile.id, state: OperationState.SUCCEEDED, mutation: {
    preconditions: [{ entity: { kind: EntityKind.SESSION, id: run.sessionId }, expectedGeneration: 3n }],
    payload: { case: "sendInput", value: { sessionId: run.sessionId } }
  }, result: { payload: { case: "queueItem", value: { queueItemId: "queue", sessionId: run.sessionId, sourceId: operationId } } } });
  const item: TimelineItemView = { id: "original", sequence: 1n, createdAt: 1, kind: "user",
    userInputAccepted: true, inputOperationId: operationId, text: "First", sourceSessionGeneration: 3n };
  const verify = async (mode: string, alternate: object = {}) => {
    const timeline = new Map<string, TimelineItemView[]>();
    if (mode === "stale history") timeline.set("lead", [{ ...item, userInputAccepted: undefined }]);
    const controller = { state: { activeProfile: profile, connectionState: "connected",
      snapshot: { timelineBySession: timeline, sessions: [{ id: run.sessionId, targetId: "repo", generation: mode === "new generation" ? 4n : 3n }] } },
      readTeamLeadInput: async (record: Parameters<typeof taskInputOutcome>[2]) => taskInputOutcome({ ...operation,
        connectionId: mode === "other device" ? "another" : profile.id, state: mode === "not admitted" ? OperationState.FAILED : operation.state },
        profile, record, mode === "other digest" ? "b".repeat(64) : digest) === "accepted"
    } as unknown as AppController;
    const messages = mergeTimelineWindows(timeline.get("lead") ?? [], [{ ...item, ...alternate }]);
    expect(hasTeamLeadInput(messages, saved)).toBe(false);
    const verified = await verifyTeamLeadInput(controller, saved, new AbortController().signal);
    return hasTeamLeadInput(messages, saved, verified ? saved : undefined);
  };
  expect(await verify("original")).toBe(true);
  for (const mode of ["other device", "new generation", "not admitted", "other digest", "stale history"]) expect(await verify(mode)).toBe(false);
  for (const change of [{ inputOperationId: "other" }, { sourceSessionGeneration: 2n }, { userInputAccepted: false },
    { sharedTaskAuthor: {} }, { taskMessageSource: {} }, { failedInput: true }, { text: "Other" }]) {
    expect(await verify("original", change)).toBe(false);
  }
});

it("can resume only from an accepted local first message on the original Lead generation", () => {
  const run = stageTeamRun("lead", 3n, "repo", team, "First");
  const item: TimelineItemView = { id: "original", sequence: 1n, createdAt: 1, kind: "user", userInputAccepted: true,
    localUserInput: true, inputOperationId: "original", text: "First", sourceSessionGeneration: 3n };
  const seen = (change: object) => hasTeamLeadInput([{ ...item, ...change }], run);
  expect(seen({})).toBe(true);
  for (const change of [{ userInputAccepted: false }, { localUserInput: false }, { sharedTaskAuthor: {} }, { taskMessageSource: {} },
    { failedInput: true }, { inputOperationId: undefined }, { kind: "assistant" }, { text: "Other" }, { sourceSessionGeneration: 4n }]) {
    expect(seen(change)).toBe(false);
  }
});

it.each(["pending", "missing", "confirmed", "uncertain", "rejected", "wrong-release", "created", "stale"])(
  "edits only unopened members and leaves existing receipts intact (%s)", async mode => {
    const snapshot = { ...project(), sessions: [{ id: "lead", targetId: "repo", generation: 3n }],
      models: [{ backendId: "pi", providerId: "provider", modelId: "model", available: true, outputModalities: ["text"], efforts: [] }] };
    const signal = new AbortController().signal;
    const paired = ["rejected", "wrong-release", "uncertain"].includes(mode);
    const remote = selectTeamComputer(member, {
      device: { targetDeviceId: "remote", relationId: "relation", targetDeviceRevision: 1n, relationRevision: 5n, routeGeneration: 6n },
      serverId: "server-2", project: { targetId: "repo2", displayName: "Project", backendId: "pi", revision: 1n, backendGeneration: 1n, models: [] },
      providerId: "provider", modelId: "model" });
    const accepted = { ...member, id: "done", label: "Existing" };
    const initial = stageTeamRun("lead", 3n, "repo", { version: 1, members: [accepted, paired ? remote : member] }, "First");
    const goal = { id: "goal", leadSessionId: "lead", sessionGeneration: 3n, targetId: "repo", status: "active", revision: 6n };
    const existing = { ...initial.members[0]!, workerId: "existing", workerRevision: "2", workerGeneration: "4", sent: true as const };
    const pending = { ...initial.members[1]!, expectedGoalRevision: mode === "pending" ? undefined : "5",
      ...(mode === "created" && { workerId: "known", workerGeneration: "4" }),
      ...(paired && mode !== "uncertain" && { rejectedWorkerId: "blocked" }) };
    const run: TeamRun = { ...initial, goalStarted: true, goalId: goal.id, accepted: true, members: [existing, pending] };
    const save = vi.fn(async (_value: TeamRun) => {}), create = vi.fn(), send = vi.fn();
    const controller = { state: { activeProfile: profile, connectionState: "connected", snapshot },
      previewCollaborationWorkerProject: async () => ({ targetId: "repo", targetRevision: 4n, backendId: "pi", backendGeneration: 3n,
        defaultPermissionMode: "ask", workingDirectory: "/project", projectFingerprint: "sha256:" + "4".repeat(64) }),
      getCollaborationGoal: async () => ({ goal, workers: [], queue: [], pairedWorkers: [{ id: "blocked", openingRejected: true,
        state: "released", deviceId: "remote", lastQueueItemId: mode === "wrong-release" ? "delivered" : "" }] }),
      readTeamOperation: async () => mode === "confirmed" ? "confirmed" : "missing",
      createCollaborationWorker: create, sendCollaborationWorkerMessage: send, taskTeams: { save }
    } as unknown as AppController;
    const form = { ...member, label: "Revised", review: (await inspectTeamMember(controller, "repo", member, signal)).review };
    if (mode === "stale") snapshot.sessions[0]!.generation++;
    const revise = () => reviseTeamMember(() => controller, run, form, signal);
    if (["pending", "missing", "rejected"].includes(mode)) {
      await revise();
      const saved = save.mock.calls[0]![0];
      expect(validTeamRecord(saved)).toBe(true);
      expect(saved.members[0]).toEqual(existing);
      expect(saved.members[1]).toMatchObject({ form, assignmentId: pending.assignmentId });
      expect(saved.members[1]?.createId === pending.createId).toBe(mode !== "rejected");
      expect(saved.members[1]?.localOnly).toBe(mode === "missing" ? true : undefined);
      expect(saved.members[1]?.expectedGoalRevision).toBeUndefined();
    } else {
      await expect(revise()).rejects.toThrow();
      expect(save).not.toHaveBeenCalled();
    }
    if (mode === "rejected") await expect(continueTaskTeam(() => controller, run, signal)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

it("keeps the reviewed Worker branch and selection reason separate from the user's explicit source", async () => {
  const identity = { id: "original", displayName: "Indigo", profileVersion: 4n };
  const form = { ...member, providerId: "", modelId: "", createWorktree: true, sourceRef: "",
    partner: { id: identity.id, name: identity.displayName, version: "4" } };
  let sourceKind = "remembered", sourceRef = "refs/heads/topic";
  const api = { state: { activeProfile: profile, connectionState: "connected", snapshot: project() },
    listDraftCollaborationPartners: async () => [identity],
    previewCollaborationWorkerProject: async () => ({ targetId: "repo", targetRevision: 4n, backendId: "pi", backendGeneration: 3n,
      defaultPermissionMode: "ask", workingDirectory: "/project", projectFingerprint: "sha256:" + "4".repeat(64),
      sourceCommit: "a".repeat(40), sourceRef, sourceKind }) } as unknown as AppController;
  const signal = new AbortController().signal;
  const { review } = await inspectTeamMember(api, "repo", form, signal);
  expect(review).toMatchObject({ sourceKind, sourceRef, commit: "a".repeat(40) });
  const checked = { ...form, review };
  expect(validTaskTeam({ ...team, members: [checked] })).toBe(true);
  const selected = await checkedMember(api, "repo", checked, signal);
  if (selected.kind !== "local") throw new Error("Missing local route");
  expect(selected.draft.workspace).not.toHaveProperty("sourceRef");
  sourceKind = "unavailablePreference";
  await expect(checkedMember(api, "repo", checked, signal)).rejects.toThrow("Review each member");
  sourceKind = "remembered";
  sourceRef = "refs/heads/main";
  await expect(checkedMember(api, "repo", checked, signal)).rejects.toThrow("Review each member");
});
