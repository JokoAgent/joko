import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import type { PiResourceManager } from "./resource-manager.js";
import { SessionHost } from "./session-host.js";
import { SkillLearningManager } from "./skill-learning-manager.js";
import { SkillMutationCoordinator } from "./skill-mutation-coordinator.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function createLearningFixture() {
  const root = mkdtempSync(join(tmpdir(), "joko-skill-learning-"));
  const store = new OperationalStore(join(root, "operational.db"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root]
  });
  await artifacts.initialize();
  const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
  const sessions = new SessionHost(store, artifacts, [adapter]);
  await sessions.initialize();
  await sessions.registerTarget({
    id: "target-learn",
    backendId: adapter.id,
    displayName: "Learning project",
    workspaceRoot: root,
    managed: false,
    trusted: true
  });
  const connection = store.createConnection({
    id: "conn-learn",
    name: "Owner",
    authKeyDigest: "digest-learn"
  });
  const learning = new SkillLearningManager({
    store,
    sessions,
    resources: {} as unknown as PiResourceManager,
    artifacts,
    mutations: new SkillMutationCoordinator(),
    rootDirectory: join(root, "learning")
  });
  await learning.initialize();
  cleanups.push(async () => {
    await learning.dispose();
    await sessions.dispose();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store, sessions, connection, learning };
}

describe("SkillLearningManager cancellation and disposal fences", () => {
  it("cleans up the unused distillationSessionId and skips enqueueServiceInput when cancel() fires while createServiceSession is in flight", async () => {
    const { store, sessions, connection, learning } = await createLearningFixture();
    const originalCreate = sessions.createServiceSession.bind(sessions);
    const enqueueSpy = vi.spyOn(sessions, "enqueueServiceInput");

    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });

    vi.spyOn(sessions, "createServiceSession").mockImplementationOnce(async (input) => {
      enteredCreate();
      await createGate;
      return originalCreate({ ...input, assertServiceScope: undefined });
    });

    const startPromise = learning.start({
      requestId: "req-cancel-inflight",
      connection,
      targetId: "target-learn",
      instruction: "Create a deployment checklist skill."
    });

    await createEntered;
    const listed = await learning.list();
    expect(listed).toHaveLength(1);
    const run = listed[0]!;
    expect(run.state).toBe("collecting");

    const cancelled = await learning.cancel(connection, "op-cancel-inflight", run.id, run.revision);
    expect(cancelled.state).toBe("cancelled");

    releaseCreate();
    const settled = await startPromise;
    expect(settled.state).toBe("cancelled");
    expect(enqueueSpy).not.toHaveBeenCalled();

    const after = await learning.get(run.id);
    expect(after.state).toBe("cancelled");
    expect(after.distillationSessionId).toBeUndefined();

    await vi.waitFor(() => {
      expect(store.listSessions({ includeArchived: true, includeDeleted: false })).toEqual([]);
    });
  });

  it("fences new operations and cleans up in-flight session creation when dispose() runs", async () => {
    const { store, sessions, connection, learning } = await createLearningFixture();
    const originalCreate = sessions.createServiceSession.bind(sessions);
    const enqueueSpy = vi.spyOn(sessions, "enqueueServiceInput");

    let enteredCreate!: () => void;
    const createEntered = new Promise<void>((resolve) => { enteredCreate = resolve; });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });

    vi.spyOn(sessions, "createServiceSession").mockImplementationOnce(async (input) => {
      enteredCreate();
      await createGate;
      return originalCreate({ ...input, assertServiceScope: undefined });
    });

    const startPromise = learning.start({
      requestId: "req-dispose-inflight",
      connection,
      targetId: "target-learn",
      instruction: "Create a changelog skill."
    });

    await createEntered;
    const disposePromise = learning.dispose();
    releaseCreate();

    await disposePromise;
    await startPromise;
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(store.listSessions({ includeArchived: true, includeDeleted: false })).toEqual([]);

    await expect(learning.start({
      requestId: "req-after-dispose",
      connection,
      targetId: "target-learn",
      instruction: "Should be rejected after dispose."
    })).rejects.toThrow("disposed");
  });
});
