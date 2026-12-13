import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import {
  ManualRecurrenceSchema,
  PermissionMode,
  ProjectAutomationReview_State as ReviewState,
  ScheduleExecutionMode,
  ScheduleInputSchema,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleRecurrenceSchema,
  ScheduleSessionMode
} from "@joko/contracts";
import { OperationalStore, type UpsertScheduleInput } from "@joko/store";
import { afterEach, describe, expect, it } from "vitest";

import {
  PROJECT_AUTOMATION_CONFIG_PATH,
  ProjectAutomationConfigController,
  projectScheduleId,
  scheduleProjectAutomationOrigin,
  withoutScheduleProjectAutomationOrigin,
  withScheduleProjectAutomationOrigin,
  type ProjectScheduleMaterializer
} from "./project-automation-config.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

describe("ProjectAutomationConfigController", () => {
  it("reconciles checked-in schedules only while the project is trusted", async () => {
    const fixture = createFixture();
    const target = fixture.store.getTarget("target");
    await fixture.controller.upsert("target", "daily-review", scheduleInput("Daily review", "Review open work"));
    const trust = (trusted: boolean) => fixture.store.upsertTarget({ ...target.descriptor, trusted }, target.metadata);

    trust(false);
    expect(await fixture.controller.reconcileAll(materialize)).toEqual([
      { targetId: "target", inserted: 0, updated: 0, deleted: 0, skipped: "untrusted" }
    ]);
    expect(fixture.store.listSchedules({ targetId: "target" })).toEqual([]);

    trust(true);
    expect(await fixture.controller.reconcileTarget("target", materialize)).toMatchObject({ skipped: "approval_required" });
    expect(fixture.controller.pendingTargetIds()).toEqual(["target"]);
    expect(fixture.store.listSchedules()).toEqual([]);
    expect(await approve(fixture)).toMatchObject({ inserted: 1 });
    const id = projectScheduleId("target", "daily-review");
    const original = fixture.store.getSchedule(id);
    await fixture.controller.upsert("target", "daily-review", scheduleInput("Changed text", "Review updated work"));
    trust(false);
    expect(await fixture.controller.reconcileTarget("target", materialize)).toMatchObject({ skipped: "untrusted", updated: 0 });
    await expect(fixture.controller.reviewTarget("target", materialize)).rejects.toThrow("trusted project");
    expect(fixture.store.getSchedule(id)).toEqual(original);
  });

  it("writes a project-owned config, reconciles its source, and preserves a local pause", async () => {
    const fixture = createFixture();
    await fixture.controller.upsert("target", "daily-review", scheduleInput("Daily review", "Review open work"));

    const file = JSON.parse(readFileSync(join(fixture.workspace, ...PROJECT_AUTOMATION_CONFIG_PATH.split("/")), "utf8")) as {
      version: number;
      schedules: Array<{ id: string; schedule: { backendId: string; targetId: string } }>;
    };
    expect(file.version).toBe(1);
    expect(file.schedules).toEqual([
      expect.objectContaining({
        id: "daily-review",
        schedule: expect.objectContaining({ backendId: "pi", targetId: "target" })
      })
    ]);

    expect(await approve(fixture)).toEqual({
      targetId: "target",
      inserted: 1,
      updated: 0,
      deleted: 0,
      skipped: null
    });
    const id = projectScheduleId("target", "daily-review");
    const inserted = fixture.store.getSchedule(id);
    expect(inserted.name).toBe("Daily review");
    expect(scheduleProjectAutomationOrigin(inserted.executionSnapshot)).toEqual({
      targetId: "target",
      configId: "daily-review"
    });

    fixture.store.upsertSchedule({ ...inserted, enabled: false, expectedRevision: inserted.revision });
    expect(await fixture.controller.reconcileTarget("target", materialize)).toMatchObject({
      inserted: 0,
      updated: 0,
      deleted: 0
    });
    expect(fixture.store.getSchedule(id).enabled).toBe(false);
  });

  it("updates and deletes durable project schedules when the checked-in file changes", async () => {
    const fixture = createFixture();
    await fixture.controller.upsert("target", "one", scheduleInput("One", "First"));
    await fixture.controller.upsert("target", "two", scheduleInput("Two", "Second"));
    await approve(fixture);

    await fixture.controller.upsert("target", "one", scheduleInput("One changed", "Updated"));
    await fixture.controller.remove("target", "two");
    const restarted = new ProjectAutomationConfigController({ store: fixture.store });
    expect(await restarted.reconcileAll(materialize)).toMatchObject([{ skipped: "approval_required" }]);
    expect(fixture.store.getSchedule(projectScheduleId("target", "one")).name).toBe("One");
    expect(fixture.store.getSchedule(projectScheduleId("target", "two")).name).toBe("Two");
    expect(await restarted.reviewTarget("target", materialize)).toMatchObject({
      state: ReviewState.PENDING, hasApproval: true, removedNames: ["Two"],
      entries: [{ configId: "one", added: false, updated: true, schedule: { displayName: "One changed" } }]
    });
    expect(await approve({ ...fixture, controller: restarted })).toMatchObject({
      inserted: 0,
      updated: 1,
      deleted: 1,
      skipped: null
    });
    expect(fixture.store.getSchedule(projectScheduleId("target", "one")).name).toBe("One changed");
    expect(fixture.store.findSchedule(projectScheduleId("target", "two"))).toBeUndefined();
  });

  it("restores the previous config when the durable upsert commit fails", async () => {
    const fixture = createFixture();
    await fixture.controller.upsert("target", "guarded", scheduleInput("Before", "Original"));

    await expect(fixture.controller.upsertWithCommit(
      "target",
      "guarded",
      scheduleInput("After", "Changed"),
      async () => { throw new Error("store commit failed"); }
    )).rejects.toThrow("store commit failed");

    expect(readConfig(fixture.workspace).schedules).toEqual([
      expect.objectContaining({ id: "guarded", schedule: expect.objectContaining({ displayName: "Before" }) })
    ]);
  });

  it("removes a newly created config when its first durable commit fails", async () => {
    const fixture = createFixture();
    const configPath = join(fixture.workspace, ...PROJECT_AUTOMATION_CONFIG_PATH.split("/"));

    await expect(fixture.controller.upsertWithCommit(
      "target",
      "guarded",
      scheduleInput("Guarded", "Changed"),
      async () => { throw new Error("initial store commit failed"); }
    )).rejects.toThrow("initial store commit failed");

    expect(existsSync(configPath)).toBe(false);
  });

  it("restores a removed config entry when the durable delete commit fails", async () => {
    const fixture = createFixture();
    await fixture.controller.upsert("target", "guarded", scheduleInput("Guarded", "Original"));

    await expect(fixture.controller.removeWithCommit(
      "target",
      "guarded",
      async () => { throw new Error("store delete failed"); }
    )).rejects.toThrow("store delete failed");

    expect(readConfig(fixture.workspace).schedules).toEqual([
      expect.objectContaining({ id: "guarded", schedule: expect.objectContaining({ displayName: "Guarded" }) })
    ]);
  });

  it("does not let project update, create, or reconcile resurrect a Schedule with pending deletion", async () => {
    const fixture = createFixture();
    await fixture.controller.upsert("target", "guarded", scheduleInput("Guarded", "Original"));
    await approve(fixture);
    const scheduleId = projectScheduleId("target", "guarded");
    const schedule = fixture.store.getSchedule(scheduleId);
    fixture.store.prepareScheduleDeletionCleanup({
      operationId: "delete-project-guarded",
      scheduleId,
      disposition: "keep",
      occurrenceRunIds: [],
      projectTargetId: "target",
      projectConfigId: "guarded",
      at: 21_000
    });

    // The deletion effect removes the checked-in entry before its potentially
    // long generated-task cleanup. A racing create/update must restore that
    // missing state when the Store's deletion fence rejects its commit.
    await fixture.controller.remove("target", "guarded");
    const changed = scheduleInput("Guarded changed", "Concurrent update");
    await expect(fixture.controller.upsertWithCommit(
      "target",
      "guarded",
      changed,
      async () => {
        fixture.store.upsertSchedule({
          ...materialize(scheduleId, changed, 22_000, schedule),
          expectedRevision: fixture.store.getSchedule(scheduleId).revision
        });
      }
    )).rejects.toThrow(/deletion is in progress/u);
    expect(readConfig(fixture.workspace).schedules).toEqual([]);

    await expect(approve(fixture))
      .rejects.toThrow(/deletion is in progress/u);
    expect(fixture.store.getSchedule(scheduleId).enabled).toBe(false);

    fixture.store.finalizeScheduleDeletionCleanup({
      operationId: "delete-project-guarded",
      completedSessionIds: [],
      failures: [],
      at: 23_000
    });
    await fixture.controller.reconcileTarget("target", materialize);
    expect(fixture.store.findSchedule(scheduleId)).toBeUndefined();
  });

  it("keeps the approved projection on missing or malformed input without treating it as a removal", async () => {
    const fixture = createFixture();
    await fixture.controller.upsert("target", "guarded", scheduleInput("Guarded", "Check"));
    await approve(fixture);
    const configPath = join(fixture.workspace, ...PROJECT_AUTOMATION_CONFIG_PATH.split("/"));
    writeFileSync(configPath, "{not-json\n", "utf8");

    expect(await fixture.controller.reconcileTarget("target", materialize)).toEqual({
      targetId: "target",
      inserted: 0,
      updated: 0,
      deleted: 0,
      skipped: "invalid"
    });
    await expect(approve(fixture)).rejects.toThrow("review changed");
    rmSync(configPath);
    expect(await fixture.controller.reconcileTarget("target", materialize)).toMatchObject({ skipped: "missing", deleted: 0 });
    expect(fixture.store.listSchedules()).toHaveLength(1);
  });

  it("binds approval to the reviewed bytes, Target and live rows even across workspace validation", async () => {
    const fixture = createFixture();
    const { controller, store, workspace } = fixture;
    await controller.upsert("target", "one", scheduleInput("One", "Original"));
    const file = join(workspace, PROJECT_AUTOMATION_CONFIG_PATH);
    const original = readFileSync(file, "utf8");
    const review = await controller.reviewTarget("target", materialize);
    const decide = (validate: () => Promise<void>) => controller.applyReview({
      targetId: "target", approvedConfigHash: review.configHash, reviewToken: review.reviewToken, revoke: false
    }, materialize, validate, async apply => store.transaction(apply));
    await expect(decide(async () => { writeFileSync(file, original + "\n"); })).rejects.toThrow("review changed");
    writeFileSync(file, original);
    await expect(decide(async () => {
      const target = store.getTarget("target");
      store.upsertTarget({ ...target.descriptor, displayName: "Changed" }, target.metadata);
    })).rejects.toThrow("review changed");
    expect(store.listSchedules()).toEqual([]);
    await approve(fixture);
    await controller.upsert("target", "one", scheduleInput("Updated", "Changed"));
    const changed = await controller.reviewTarget("target", materialize);
    const schedule = store.getSchedule(projectScheduleId("target", "one"));
    store.upsertSchedule({ ...schedule, enabled: false, expectedRevision: schedule.revision });
    await expect(controller.applyReview({
      targetId: "target", approvedConfigHash: changed.configHash, reviewToken: changed.reviewToken, revoke: false
    }, materialize, async () => undefined, async apply => store.transaction(apply))).rejects.toThrow("review changed");
    expect(store.getSchedule(schedule.id)).toMatchObject({ enabled: false, name: "One" });
  });

  it("commits consent with all rows and fences stale approvals after revocation without editing the file", async () => {
    const fixture = createFixture();
    const { controller, store, workspace } = fixture;
    await controller.upsert("target", "one", scheduleInput("One", "First"));
    await controller.upsert("target", "two", scheduleInput("Two", "Second"));
    const original = readConfig(workspace);
    const review = await controller.reviewTarget("target", materialize);
    const decision = { targetId: "target", approvedConfigHash: review.configHash, reviewToken: review.reviewToken, revoke: false };
    await expect(controller.applyReview(decision, materialize, async () => undefined, async apply => store.transaction(tx => {
      apply(tx);
      throw new Error("Operation failed");
    }))).rejects.toThrow("Operation failed");
    expect(store.listSchedules()).toEqual([]);
    expect((await controller.reviewTarget("target", materialize)).hasApproval).toBe(false);
    await approve(fixture);
    const active = await controller.reviewTarget("target", materialize);
    expect(active).toMatchObject({ hasApproval: true, state: ReviewState.CURRENT, activeNames: ["One", "Two"] });
    await controller.applyReview({
      targetId: "target", approvedConfigHash: "", reviewToken: active.reviewToken, revoke: true
    }, materialize, async () => undefined, async apply => store.transaction(apply));
    expect(readConfig(workspace)).toEqual(original);
    expect(store.listSchedules()).toEqual([]);
    await expect(controller.applyReview(decision, materialize, async () => undefined, async apply => store.transaction(apply)))
      .rejects.toThrow("review changed");
    expect((await controller.reviewTarget("target", materialize)).hasApproval).toBe(false);
  });

  it("rejects bound task routing, unsafe IDs, and credential material", async () => {
    const fixture = createFixture();
    await expect(fixture.controller.upsert("target", "Bad_ID", scheduleInput("Bad", "No")))
      .rejects.toThrow("lowercase kebab-case");
    await expect(fixture.controller.upsert("target", "bound", create(ScheduleInputSchema, {
      ...scheduleInput("Bound", "No"),
      sessionMode: ScheduleSessionMode.BOUND,
      sessionId: "session"
    }))).rejects.toThrow("cannot bind");
    await expect(fixture.controller.upsert("target", "secret", scheduleInput("Secret", "use sk-abcdefghijklmnop")))
      .rejects.toThrow("credential material");
  });

  it("adds and removes source metadata without disturbing execution settings", () => {
    const snapshot = { permissionMode: "ask", scheduler: { format: 1 } };
    const owned = withScheduleProjectAutomationOrigin(snapshot, { targetId: "target", configId: "nightly" });
    expect(scheduleProjectAutomationOrigin(owned)).toEqual({ targetId: "target", configId: "nightly" });
    expect(withoutScheduleProjectAutomationOrigin(owned)).toEqual(snapshot);
  });
});

async function approve({ controller, store }: ReturnType<typeof createFixture>) {
  const { configHash, reviewToken } = await controller.reviewTarget("target", materialize);
  return controller.applyReview({ targetId: "target", approvedConfigHash: configHash, reviewToken, revoke: false },
    materialize, async () => undefined, async apply => store.transaction(apply));
}

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "joko-project-automations-"));
  const workspace = join(root, "workspace");
  const store = new OperationalStore(join(root, "operational.sqlite"), { now: () => 10_000 });
  store.upsertBackend({
    id: "pi",
    displayName: "Pi",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  mkdirSync(workspace, { recursive: true });
  store.upsertTarget({
    id: "target",
    backendId: "pi",
    displayName: "Project",
    workspaceRoot: workspace,
    managed: false,
    trusted: true
  });
  const controller = new ProjectAutomationConfigController({ store, now: () => 20_000 });
  cleanups.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, workspace, store, controller };
}

const materialize: ProjectScheduleMaterializer = (id, input, at, existing): UpsertScheduleInput => ({
  id,
  backendId: input.backendId,
  targetId: input.targetId,
  sessionMode: input.sessionMode === ScheduleSessionMode.PERSISTENT ? "persistent" : "fresh",
  name: input.displayName,
  kind: "manual",
  timezone: input.timeZone,
  enabled: input.enabled,
  prompt: {
    text: scheduleText(input),
    images: [],
    files: [],
    mentions: [],
    disposition: "prompt"
  },
  executionSnapshot: { scheduler: { format: 1 }, marker: input.displayName },
  overlapPolicy: "queue",
  misfirePolicy: "run_once",
  now: at,
  ...(existing === undefined ? {} : { expectedRevision: existing.revision })
});

function scheduleInput(name: string, prompt: string) {
  return create(ScheduleInputSchema, {
    displayName: name,
    backendId: "ignored",
    targetId: "ignored",
    sessionMode: ScheduleSessionMode.FRESH,
    recurrence: create(ScheduleRecurrenceSchema, {
      kind: { case: "manual", value: create(ManualRecurrenceSchema, {}) }
    }),
    timeZone: "UTC",
    input: { parts: [{ content: { case: "text", value: prompt } }] },
    execution: {
      executionMode: ScheduleExecutionMode.AGENT,
      permissionMode: PermissionMode.ASK,
      notify: { desktop: true }
    },
    overlapPolicy: ScheduleOverlapPolicy.QUEUE,
    misfirePolicy: ScheduleMisfirePolicy.RUN_ONCE,
    enabled: true
  });
}

function scheduleText(input: ReturnType<typeof scheduleInput>): string {
  const content = input.input?.parts[0]?.content;
  return content?.case === "text" ? content.value : "";
}

function readConfig(workspace: string): {
  readonly version: number;
  readonly schedules: readonly { readonly id: string; readonly schedule: { readonly displayName: string } }[];
} {
  return JSON.parse(readFileSync(join(workspace, ...PROJECT_AUTOMATION_CONFIG_PATH.split("/")), "utf8")) as {
    readonly version: number;
    readonly schedules: readonly { readonly id: string; readonly schedule: { readonly displayName: string } }[];
  };
}
