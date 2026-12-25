import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { OperationalStore, type ConnectionRecord, type OperationExecution } from "@joko/store";

import type { ArtifactStore } from "./artifact-store.js";
import { fromProtoEvent, toProtoEvent, toProtoReviewRun } from "./proto-mapper.js";
import {
  ReviewCoordinator,
  type CreateFreshReviewerInput,
  type ReviewRuntimeController,
  type ReviewRuntimeDispatch,
  type ReviewRuntimeOutcome
} from "./review-coordinator.js";
import { buildReviewEvidence, compareReviewFreshness } from "./review-evidence.js";
import { loadAdditionalReviewRepositories } from "./review-additional-repositories.js";
import { DurableReviewEvidenceProvider } from "./review-evidence-provider.js";
import { splitReviewFindingsMarker } from "./review-findings-marker.js";
import { buildReviewPrompt } from "./review-prompt.js";
import { WorkspaceService } from "./workspace-service.js";
import type { WorkspaceChangeSetService } from "./workspace-change-set.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Joko Test",
      GIT_AUTHOR_EMAIL: "test@joko.invalid",
      GIT_COMMITTER_NAME: "Joko Test",
      GIT_COMMITTER_EMAIL: "test@joko.invalid"
    }
  }).trim();
}

function initRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
}

function makeCoordinatorFixture(outcome: ReviewRuntimeOutcome) {
  const dir = mkdtempSync(join(tmpdir(), "joko-review-marker-"));
  const store = new OperationalStore(join(dir, "store.db"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.upsertBackend({
    id: "backend",
    displayName: "Backend",
    adapterKind: "pi",
    version: "1.0.0",
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    models: [],
    tools: [],
    diagnostics: [],
    capabilities: new Map(),
    instanceGeneration: 1
  });
  store.upsertTarget({ id: "target", backendId: "backend", displayName: "Project", workspaceRoot: dir, managed: false, trusted: true });
  store.createSession({
    id: "source",
    backendId: "backend",
    targetId: "target",
    title: "Source task",
    pinned: false,
    archived: false,
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    createdAt: 1,
    updatedAt: 1,
    binding: { opaqueRef: "native:source", generation: 1 }
  });
  const connection = store.createConnection({ id: "owner", name: "Owner", authKeyDigest: "digest" });

  const runtime: ReviewRuntimeController = {
    async mutate<T>(input: {
      readonly operationId: string;
      readonly connection: ConnectionRecord;
      readonly kind: string;
      readonly body: unknown;
      readonly commit: (store: OperationalStore) => T;
      readonly precondition?: (store: OperationalStore) => void;
      readonly effect?: () => Promise<void>;
    }): Promise<OperationExecution<T>> {
      const claim = store.claimAuthorizedDeferredEffectOperation<T>(
        input.connection.id,
        input.connection.authKeyDigest,
        { id: input.operationId, kind: input.kind, body: input.body },
        input.precondition
      );
      if (!claim.claimed) return { replayed: true, value: claim.value, operation: claim.operation };
      try {
        await input.effect?.();
        return store.completeAuthorizedDeferredEffectOperation(
          input.connection.id,
          input.connection.authKeyDigest,
          input.operationId,
          claim.operation.bodyHash,
          input.commit
        );
      } catch (error) {
        store.failEffectOperation(input.operationId, claim.operation.bodyHash, error);
        throw error;
      }
    },
    async createFreshReviewer(input: CreateFreshReviewerInput) {
      store.createSession({
        id: "reviewer-session",
        backendId: "backend",
        targetId: input.targetId,
        title: input.title ?? "Review",
        pinned: false,
        archived: false,
        fastMode: false,
        permissionMode: "ask",
        planMode: false,
        createdAt: 1,
        updatedAt: 1,
        binding: { opaqueRef: "native:reviewer", generation: 1 }
      });
      return { reviewerSessionId: "reviewer-session" };
    },
    async enqueueInitialPrompt(): Promise<ReviewRuntimeDispatch> {
      return { accepted: Promise.resolve(), outcome: Promise.resolve(outcome) };
    },
    async closeReviewer() {
      return undefined;
    }
  };

  return { dir, store, connection, runtime };
}

describe("review findings marker and additional repositories (D4-4A13)", () => {
  it("parses and strips <review-findings count=\"N\"/> markers cleanly", () => {
    expect(splitReviewFindingsMarker("P1: fix race condition\n\nP2: add test\n<review-findings count=\"2\"/>\n")).toEqual({
      text: "P1: fix race condition\n\nP2: add test",
      findingsCount: 2
    });
    expect(splitReviewFindingsMarker("No changes are needed.\n<review-findings count='0' />\n")).toEqual({
      text: "No changes are needed.",
      findingsCount: 0
    });
    expect(splitReviewFindingsMarker("Plain review without marker")).toEqual({
      text: "Plain review without marker",
      findingsCount: null
    });
    expect(splitReviewFindingsMarker("First <review-findings count=1>\nFinal\n<review-findings count=\"4\"/>")).toEqual({
      text: "First\nFinal",
      findingsCount: 4
    });
    expect(splitReviewFindingsMarker("<review-findings count=\"0\"/>")).toEqual({
      text: "",
      findingsCount: 0
    });
  });

  it("embeds marker instruction in review prompt, strips and persists findingsCount including zero, and rejects marker-only responses", async () => {
    const prompt = buildReviewPrompt({
      focus: "Check race conditions",
      context: [{ role: "user", text: "Please review" }],
      workspace: null,
      changeSet: null,
      artifacts: []
    });
    expect(prompt.prompt).toContain('<review-findings count="N"/>');

    const baseEvidence = () => ({
      conversation: {
        sessionId: "source",
        sessionGeneration: 1,
        nativeBindingIdentity: "native-1",
        messages: [{ id: "m1", ordinal: 0, role: "user" as const, text: "Review this" }]
      },
      workspace: { workspaceId: "target", files: [], git: null, changeSet: null },
      workspaceEvidence: null,
      changeSetEvidence: null,
      artifacts: []
    });

    // Non-zero findings count persists & round-trips through proto events.
    const f1 = makeCoordinatorFixture({
      state: "completed",
      visibleResult: "P1: Missing cancellation check.\n\n<review-findings count=\"1\"/>\n"
    });
    const coordinator1 = new ReviewCoordinator({
      store: f1.store,
      runtime: f1.runtime,
      evidence: { capture: async () => baseEvidence() }
    });
    const started1 = await coordinator1.start({
      operationId: "op-findings-1",
      connection: f1.connection,
      request: { sourceSessionId: "source", attachments: [] }
    });
    await coordinator1.waitForFinalizations();
    const completed1 = f1.store.getReviewRun(started1.reviewRunId);
    expect(completed1.state).toBe("completed");
    expect(completed1.result).toBe("P1: Missing cancellation check.");
    expect(completed1.findingsCount).toBe(1);
    const bundle1 = f1.store.getReviewRunBundle(started1.reviewRunId);
    expect(toProtoReviewRun(bundle1.run, bundle1.evidenceSeal).findingsCount).toBe(1);
    const terminalEvent = f1.store.listEvents({ sessionId: "source" }).at(-1)!;
    const roundTripped = fromProtoEvent(toProtoEvent(terminalEvent));
    expect(roundTripped.payload).toMatchObject({
      type: "review_run_changed",
      reviewRun: { result: "P1: Missing cancellation check.", findingsCount: 1 }
    });

    // Explicit zero findings count is preserved distinctly from undefined.
    const f0 = makeCoordinatorFixture({
      state: "completed",
      visibleResult: "No changes are needed.\n<review-findings count=\"0\"/>"
    });
    const coordinator0 = new ReviewCoordinator({
      store: f0.store,
      runtime: f0.runtime,
      evidence: { capture: async () => baseEvidence() }
    });
    const started0 = await coordinator0.start({
      operationId: "op-findings-0",
      connection: f0.connection,
      request: { sourceSessionId: "source", attachments: [] }
    });
    await coordinator0.waitForFinalizations();
    expect(f0.store.getReviewRun(started0.reviewRunId)).toMatchObject({
      state: "completed",
      result: "No changes are needed.",
      findingsCount: 0
    });

    // Marker-only response fails with no-visible-result.
    const fEmpty = makeCoordinatorFixture({
      state: "completed",
      visibleResult: "  <review-findings count=\"0\"/>  "
    });
    const coordinatorEmpty = new ReviewCoordinator({
      store: fEmpty.store,
      runtime: fEmpty.runtime,
      evidence: { capture: async () => baseEvidence() }
    });
    const startedEmpty = await coordinatorEmpty.start({
      operationId: "op-findings-empty",
      connection: fEmpty.connection,
      request: { sourceSessionId: "source", attachments: [] }
    });
    await coordinatorEmpty.waitForFinalizations();
    expect(fEmpty.store.getReviewRun(startedEmpty.reviewRunId)).toMatchObject({
      state: "failed",
      failureCode: "no-visible-result"
    });
  });

  it("seals untracked additional Review content even when the path, size, status and visible patch limits do not change", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-review-content-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "sub");
    initRepo(dir, { "main.ts": "original\n" });
    const capture = async () => {
      const { repos } = await loadAdditionalReviewRepositories({
        primaryRoot: root, allowedRoots: [], touchedDirs: [{ dir, edited: true, firstSeenAt: null }]
      });
      expect(repos).toHaveLength(1);
      return repos[0]!;
    };
    const text = join(dir, "new.ts"), large = join(dir, "large.txt"), binary = join(dir, "image.bin");
    writeFileSync(text, "first\n");
    writeFileSync(binary, Buffer.from([0, 1, 2]));
    writeFileSync(large, "a".repeat(90_000));
    const first = await capture();
    expect(first.workspace?.diffs).toEqual(expect.arrayContaining([
      expect.objectContaining({ relativePath: "new.ts", patch: expect.stringContaining("+first") }),
      expect.objectContaining({ relativePath: "image.bin", binary: true })
    ]));
    expect(first.workspace?.diffs.find(item => item.relativePath === "large.txt")?.patch).toBeUndefined();
    const revision = async () => (await capture()).git.worktreeRevision;
    expect(await revision()).toBe(first.git.worktreeRevision);
    writeFileSync(text, "other\n");
    const next = await revision();
    expect(next).not.toBe(first.git.worktreeRevision);
    writeFileSync(binary, Buffer.from([0, 1, 3]));
    const last = await revision();
    expect(last).not.toBe(next);
    writeFileSync(large, "a".repeat(89_999) + "b");
    expect(await revision()).not.toBe(last);
  }, 60_000);

  it("does not read additional Review data through hard links or probe unauthorized task directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "joko-review-bounds-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const primaryRoot = join(root, "primary"), dir = join(primaryRoot, "sub");
    initRepo(dir, { "main.ts": "original\n" });
    writeFileSync(join(root, "private.txt"), "hidden outside material\n");
    linkSync(join(root, "private.txt"), join(dir, "alias.txt"));
    writeFileSync(join(dir, "ok.ts"), "visible edit\n");
    const probed: string[] = [];
    const result = await loadAdditionalReviewRepositories({
      primaryRoot, allowedRoots: [], touchedDirs: [dir, root].map(dir => ({ dir, edited: true, firstSeenAt: null })),
      resolveRepoRoot: async candidate => { probed.push(candidate); return candidate; }
    });
    expect(probed).toEqual([realpathSync(dir)]);
    expect(JSON.stringify(result)).not.toContain("hidden outside material");
    expect(JSON.stringify(result)).toContain("visible edit");
  }, 30_000);

  it("collects bounded additional Git repositories up to 4, enforces trust & freshness boundaries, and omits raw host paths", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "joko-review-multi-repo-"));
    const store = new OperationalStore(join(baseDir, "store.db"));
    cleanups.push(() => {
      store.close();
      rmSync(baseDir, { recursive: true, force: true });
    });

    const primaryRoot = join(baseDir, "primary");
    initRepo(primaryRoot, { "README.md": "# Primary\n" });

    // Create 5 nested sub-repos inside primaryRoot + 1 sibling approved extra repo + 1 unauthorized external repo.
    const subRepos: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const subRoot = join(primaryRoot, "packages", `sub-${i}`);
      initRepo(subRoot, { "index.ts": `export const v = ${i};\n` });
      writeFileSync(join(subRoot, "index.ts"), `export const v = ${i + 100};\n`, "utf8");
      if (i === 1) {
        writeFileSync(join(subRoot, ".env"), "API_KEY=secret-value\n", "utf8");
      }
      subRepos.push(subRoot);
    }

    // Stale shell-only sub-repo whose file mtime is older than session firstSeenAt should be ignored.
    const staleSubRoot = join(primaryRoot, "packages", "stale-sub");
    initRepo(staleSubRoot, { "old.ts": "export const old = 1;\n" });
    writeFileSync(join(staleSubRoot, "old.ts"), "export const old = 2;\n", "utf8");
    const oldTime = new Date(Date.now() - 600_000);
    utimesSync(join(staleSubRoot, "old.ts"), oldTime, oldTime);

    // Unauthorized external repo outside primaryRoot and extraDirectories must never be read.
    const unauthorizedRoot = join(baseDir, "unauthorized-repo");
    initRepo(unauthorizedRoot, { "secret.ts": "export const secret = 1;\n" });
    writeFileSync(join(unauthorizedRoot, "secret.ts"), "export const secret = 2;\n", "utf8");

    store.upsertBackend({
      id: "backend",
      displayName: "Backend",
      adapterKind: "pi",
      version: "1.0.0",
      health: "healthy",
      installationState: "installed",
      authenticationState: "authenticated",
      models: [],
      tools: [],
      diagnostics: [],
      capabilities: new Map(),
      instanceGeneration: 1
    });
    store.upsertTarget({ id: "target", backendId: "backend", displayName: "Primary", workspaceRoot: primaryRoot, managed: false, trusted: true });
    store.createSession({
      id: "source",
      backendId: "backend",
      targetId: "target",
      title: "Multi-repo task",
      pinned: false,
      archived: false,
      fastMode: false,
      permissionMode: "ask",
      planMode: false,
      createdAt: 1,
      updatedAt: 1,
      binding: { opaqueRef: "native:multi", generation: 1 }
    });

    const now = Date.now();
    const appendTool = (id: string, name: string, input: Record<string, unknown>, emittedAt = now) => {
      store.appendEvent({
        id,
        backendId: "backend",
        targetId: "target",
        sessionId: "source",
        generation: 1,
        traceId: "trace",
        emittedAt,
        payload: { type: "tool_start", callId: id, name, input: JSON.stringify(input) }
      });
    };

    // Touch the stale shell-only repo first so it is evaluated before the 4-repo limit,
    // then all 5 edited sub-repos and the unauthorized external repo.
    appendTool("bash-stale", "Bash", { command: `cd "${staleSubRoot}" && git status` }, now);
    for (let i = 0; i < subRepos.length; i += 1) {
      appendTool(`edit-${i + 1}`, "Edit", { file_path: join(subRepos[i]!, "index.ts") });
    }
    appendTool("edit-unauth", "Edit", { file_path: join(unauthorizedRoot, "secret.ts") });

    const workspaces = new WorkspaceService();
    await workspaces.register({ id: "target", root: primaryRoot, displayName: "Primary", trusted: true });
    const provider = new DurableReviewEvidenceProvider({
      store,
      workspaces,
      workspaceChanges: { listChangeSets: async () => [] } as unknown as WorkspaceChangeSetService,
      artifacts: {} as ArtifactStore
    });

    const first = await provider.capture({ sourceSessionId: "source", attachments: [] });
    expect(first.additionalRepositories).toHaveLength(4);
    expect(first.additionalRepositories!.map((repo) => repo.label)).toEqual([
      "packages/sub-1",
      "packages/sub-2",
      "packages/sub-3",
      "packages/sub-4"
    ]);
    expect(first.skippedRepositories).toEqual([{ label: "packages/sub-5", reason: "limit" }]);

    // Sensitive .env in sub-1 must be omitted, and unauthorized external repo must not appear.
    const sub1Paths = first.additionalRepositories![0]!.workspace?.diffs.map((item) => item.relativePath) ?? [];
    expect(sub1Paths).toContain("index.ts");
    expect(sub1Paths).not.toContain(".env");

    const builtFirst = buildReviewEvidence(first);
    const rendered = buildReviewPrompt(builtFirst.promptInput);
    expect(rendered.targetKind).toBe("changes");
    expect(rendered.prompt).toContain("### Additional repository: packages/sub-1");
    expect(rendered.prompt).toContain("packages/sub-5 (repository limit reached)");
    expect(rendered.prompt).not.toContain(unauthorizedRoot);
    expect(rendered.prompt).not.toContain("stale-sub");
    expect(rendered.prompt).not.toContain("secret.ts");
    expect(rendered.prompt).not.toContain("API_KEY=secret-value");

    // Mutating an additional repository invalidates the freshness seal.
    writeFileSync(join(subRepos[0]!, "index.ts"), "export const v = 999;\n", "utf8");
    const second = await provider.capture({ sourceSessionId: "source", attachments: [] });
    const builtSecond = buildReviewEvidence(second);
    expect(compareReviewFreshness(builtFirst.freshness, builtSecond.freshness)).toBe("source-workspace-changed");
  }, 60_000);
});
