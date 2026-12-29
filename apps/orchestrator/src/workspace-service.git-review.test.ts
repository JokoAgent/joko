import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, link, lstat, mkdir, open, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { makeTestDirectory, mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { discardReviewedFile } from "./workspace-review-discard.js";
import {
  WORKSPACE_GIT_COMMIT_MESSAGE_MAXIMUM_BYTES,
  WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES,
  isUnmergedGitStatus,
  WorkspaceService
} from "./workspace-service.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024 })).stdout.trim();
}

async function initializedRepository(prefix: string): Promise<string> {
  const root = await makeTestDirectory(join(tmpdir(), prefix));
  await git(root, "init", "--quiet");
  await git(root, "config", "user.email", "review@example.test");
  await git(root, "config", "user.name", "Review Test");
  await git(root, "config", "core.autocrlf", "false");
  return root;
}

describe("WorkspaceService Git Review backend", () => {
  it("reports the original Git write while background hooks still hold commit and push pipes", async () => {
    const root = await initializedRepository("joko-review-hook-");
    const remote = await makeTestDirectory(join(tmpdir(), "joko-review-hook-bare-"));
    const service = new WorkspaceService();
    const marker = (name: string) => join(root, ".git", name);
    const hooks = ["post-commit", "pre-push"];
    try {
      await git(remote, "init", "--bare", "--quiet");
      await git(root, "remote", "add", "origin", remote);
      await git(root, "checkout", "-b", "review");
      await git(root, "config", "core.hooksPath", ".git/hooks");
      await git(root, "commit", "--allow-empty", "-m", "base");
      await writeFile(join(root, "proof.txt"), "confirmed bytes\n");
      await git(root, "add", "--", "proof.txt");
      for (const hook of hooks) {
        await writeFile(marker("hooks/" + hook), [
          "#!/bin/sh", "echo started > .git/" + hook + "-started",
          "(", "  trap '' PIPE", "  n=0", "  while test ! -f .git/release && test $n -lt 160; do",
          "    sleep 0.05", "    n=$((n + 1))",
          // One child is quiet. The other exercises the upper bound on draining.
          hook === "pre-push" ? "    echo progress >&2" : "",
          "  done", "  echo finished > .git/" + hook + "-finished", ") </dev/null &", "exit 0", ""
        ].join("\n"), { mode: 0o755 });
      }
      await service.register({ id: "hooks", root, displayName: "Hooks", trusted: true });
      const staged = await service.gitReviewDiff("hooks", { source: "staged" });
      await writeFile(marker("hooks/pre-commit"), "#!/bin/sh\necho declined >&2\nexit 1\n", { mode: 0o755 });
      await expect(service.commitGitReview("hooks", { message: "denied", expectedRepositoryRevision: staged.repositoryRevision }))
        .rejects.toMatchObject({ kind: "apply_failed" });
      expect(await git(root, "rev-parse", "HEAD")).toBe(staged.headRevision);
      await rm(marker("hooks/pre-commit"));
      const commit = await service.commitGitReview("hooks", { message: "review", expectedRepositoryRevision: staged.repositoryRevision });
      expect(await git(root, "rev-parse", "HEAD")).toBe(commit.headRevision);
      expect((await readFile(marker("post-commit-started"), "utf8")).trim()).toBe("started");
      await expect(readFile(marker("post-commit-finished"))).rejects.toMatchObject({ code: "ENOENT" });
      const pushed = await service.pushGitReview("hooks", { expectedRepositoryRevision: commit.repositoryRevision,
        expectedHeadRevision: commit.headRevision, remote: "origin", remoteRef: "refs/heads/review" });
      expect(pushed.kind).toBe("pushed");
      expect(await git(remote, "rev-parse", "refs/heads/review")).toBe(commit.headRevision);
      expect((await readFile(marker("pre-push-started"), "utf8")).trim()).toBe("started");
      await expect(readFile(marker("pre-push-finished"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await writeFile(marker("release"), "");
      await service.close();
      try {
        for (const hook of hooks) {
          if (await readFile(marker(hook + "-started")).catch(() => undefined)) {
            await expect.poll(() => readFile(marker(hook + "-finished"), "utf8").catch(() => ""), { timeout: 5_000 })
              .toContain("finished");
          }
        }
      } finally {
        await Promise.all([root, remote].map(path => rm(path, { recursive: true, force: true, maxRetries: 5 })));
      }
    }
  }, 60_000);

  it("keeps local Review on its registered repository under inherited Git overrides", async () => {
    const root = await initializedRepository("joko-review-inherited-");
    const service = new WorkspaceService();
    try {
      await writeFile(join(root, "stable.txt"), "original\n");
      await git(root, "add", "stable.txt");
      await git(root, "commit", "-m", "base");
      const head = await git(root, "rev-parse", "HEAD");
      await writeFile(join(root, "stable.txt"), "edited\n");
      await service.register({ id: "review", root, displayName: "Review", trusted: true });
      vi.stubEnv("GIT_CONFIG_COUNT", "1");
      vi.stubEnv("GIT_CONFIG_KEY_0", "diff.noprefix");
      vi.stubEnv("GIT_CONFIG_VALUE_0", "true");
      vi.stubEnv("GIT_DIR", join(root, "absent"));
      vi.stubEnv("GIT_WORK_TREE", join(root, "other"));
      vi.stubEnv("GIT_INDEX_FILE", join(root, "other-index"));
      const diff = await service.gitReviewDiff("review", { source: "unstaged" });
      expect(diff.headRevision).toBe(head);
      expect(diff.workingTree).toContain("diff --git a/stable.txt b/stable.txt");
      expect(diff.workingTree).toContain("+edited");
      const original = await service.readGitReviewFile("review", {
        source: "commit", sourceRevision: head, path: "stable.txt", expectedRepositoryRevision:
          (await service.gitReviewDiff("review", { source: "commit", sourceRevision: head })).repositoryRevision
      });
      expect(original.text).toBe("original\n");
    } finally {
      vi.unstubAllEnvs();
      await service.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform === "win32").each([false, true])("pushes the confirmed local object after HEAD advances just before Git with lease=%s", async force => {
    const root = await initializedRepository("joko-review-push-frozen-head-");
    const bare = await mkdtemp(join(tmpdir(), "joko-review-push-frozen-remote-"));
    let service: WorkspaceService | undefined;
    try {
      await git(root, "branch", "-m", "topic");
      await git(bare, "init", "--bare", "--quiet");
      await git(root, "remote", "add", "origin", bare);
      await git(root, "commit", "--allow-empty", "-m", "remote base");
      const remoteOid = await git(root, "rev-parse", "HEAD");
      await git(root, "push", "--quiet", "origin", "HEAD:refs/heads/topic");
      await git(root, "commit", "--allow-empty", "-m", "reviewed");
      const reviewed = await git(root, "rev-parse", "HEAD");
      await git(root, "commit", "--allow-empty", "-m", "newer");
      const newer = await git(root, "rev-parse", "HEAD");
      await git(root, "update-ref", "refs/heads/topic", reviewed, newer);
      const wrapper = join(bare, "git-before-push.sh");
      await writeFile(wrapper, `#!/bin/sh\nif [ "$1" = "push" ]; then\n  git update-ref refs/heads/topic ${newer} ${reviewed} || exit 1\nfi\nexec git "$@"\n`, { mode: 0o700 });
      service = new WorkspaceService({ gitExecutable: wrapper });
      await service.register({ id: "frozen-head", root, displayName: "Frozen head", trusted: true });
      const diff = await service.gitReviewDiff("frozen-head", { source: "unstaged" });
      await expect(service.pushGitReview("frozen-head", { remote: "origin", remoteRef: "refs/heads/topic",
        expectedRepositoryRevision: diff.repositoryRevision, expectedHeadRevision: reviewed,
        ...(force ? { confirmForceWithLease: true, expectedRemoteOid: remoteOid } : {}) }))
        .resolves.toMatchObject({ kind: "pushed", headRevision: reviewed });
      expect(await git(root, "rev-parse", "HEAD")).toBe(newer);
      expect(await git(bare, "rev-parse", "refs/heads/topic")).toBe(reviewed);
    } finally { await service?.close(); await Promise.all([rm(root, { recursive: true, force: true }), rm(bare, { recursive: true, force: true })]); }
  }, 30_000);

  it("resolves and pushes the exact configured upstream when remote and branch names contain slashes", async () => {
    const root = await initializedRepository("joko-review-push-upstream-");
    await git(root, "branch", "-m", "feature/local");
    await writeFile(join(root, "source.txt"), "base\n", "utf8");
    await git(root, "add", "--", "source.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    const upstream = await mkdtemp(join(tmpdir(), "joko-review-push-upstream-remote-"));
    const origin = await mkdtemp(join(tmpdir(), "joko-review-push-origin-remote-"));
    await git(upstream, "init", "--bare", "--quiet");
    await git(origin, "init", "--bare", "--quiet");
    await git(root, "remote", "add", "team/upstream", upstream);
    await git(root, "remote", "add", "origin", origin);
    await git(root, "push", "--quiet", "--set-upstream", "team/upstream", "HEAD:refs/heads/published/topic");
    await git(root, "config", "branch.feature/local.pushRemote", "origin");
    await git(root, "config", "remote.pushDefault", "origin");
    await writeFile(join(root, "source.txt"), "next\n", "utf8");
    await git(root, "commit", "--quiet", "-am", "next");
    const service = new WorkspaceService();
    await service.register({ id: "upstream", root, displayName: "Upstream", trusted: true });
    const diff = await service.gitReviewDiff("upstream", { source: "unstaged" });
    expect(diff.pushTarget).toEqual({ remote: "team/upstream", remoteRef: "refs/heads/published/topic", hasUpstream: true });
    await expect(service.pushGitReview("upstream", {
      ...diff.pushTarget!, expectedRepositoryRevision: diff.repositoryRevision, expectedHeadRevision: diff.headRevision!
    })).resolves.toMatchObject({ kind: "pushed", remote: "team/upstream", remoteRef: "refs/heads/published/topic" });
    expect(await git(upstream, "rev-parse", "refs/heads/published/topic")).toBe(await git(root, "rev-parse", "HEAD"));
    expect(await git(origin, "show-ref").catch(() => "")).toBe("");
    expect(await git(root, "config", "--get", "branch.feature/local.merge")).toBe("refs/heads/published/topic");
  }, 30_000);

  it.each(["branch", "default", "origin"] as const)("uses the %s first-push destination and establishes its upstream", async (choice) => {
    const root = await initializedRepository("joko-review-first-push-");
    await git(root, "branch", "-m", "feature/local");
    await writeFile(join(root, "source.txt"), "base\n", "utf8");
    await git(root, "add", "--", "source.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    const destinations = new Map<string, string>();
    for (const remote of ["origin", "publish/default", "publish/branch"]) {
      const bare = await mkdtemp(join(tmpdir(), "joko-review-first-push-remote-"));
      await git(bare, "init", "--bare", "--quiet");
      await git(root, "remote", "add", remote, bare);
      destinations.set(remote, bare);
    }
    if (choice !== "origin") await git(root, "config", "remote.pushDefault", "publish/default");
    if (choice === "branch") await git(root, "config", "branch.feature/local.pushRemote", "publish/branch");
    if (choice === "default") await git(root, "config", "branch.autoSetupRebase", "remote");
    const remote = choice === "branch" ? "publish/branch" : choice === "default" ? "publish/default" : "origin";
    const service = new WorkspaceService();
    await service.register({ id: "first-push", root, displayName: "First push", trusted: true });
    const diff = await service.gitReviewDiff("first-push", { source: "staged" });
    expect(diff.pushTarget).toEqual({ remote, remoteRef: "refs/heads/feature/local", hasUpstream: false });
    await service.pushGitReview("first-push", {
      ...diff.pushTarget!, expectedRepositoryRevision: diff.repositoryRevision, expectedHeadRevision: diff.headRevision!
    });
    expect(await git(root, "config", "--get", "branch.feature/local.remote")).toBe(remote);
    expect(await git(root, "config", "--get", "branch.feature/local.merge")).toBe("refs/heads/feature/local");
    if (choice === "default") expect(await git(root, "config", "--get", "branch.feature/local.rebase")).toBe("true");
    expect(await git(destinations.get(remote)!, "rev-parse", "refs/heads/feature/local")).toBe(diff.headRevision);
    expect((await service.gitReviewDiff("first-push", { source: "unstaged" })).pushTarget?.hasUpstream).toBe(true);
  }, 30_000);

  it("recognizes every porcelain unmerged XY form without classifying ordinary changes", () => {
    for (const status of ["U", "UU", "AA", "DD", "AU", "UA", "DU", "UD"]) {
      expect(isUnmergedGitStatus(status)).toBe(true);
    }
    for (const status of [" M", "M ", "A ", " D", "R ", "??"]) expect(isUnmergedGitStatus(status)).toBe(false);
  });

  it("blocks Review writes for a real unmerged repository", async () => {
    const root = await initializedRepository("joko-review-unmerged-");
    await writeFile(join(root, "conflict.txt"), "base\n", "utf8");
    await git(root, "add", "--", "conflict.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    await git(root, "checkout", "--quiet", "-b", "other");
    await writeFile(join(root, "conflict.txt"), "other\n", "utf8");
    await git(root, "commit", "--quiet", "-am", "other");
    await git(root, "checkout", "--quiet", "master");
    await writeFile(join(root, "conflict.txt"), "main\n", "utf8");
    await git(root, "commit", "--quiet", "-am", "main");
    await expect(execFileAsync("git", ["merge", "other"], { cwd: root, windowsHide: true })).rejects.toBeDefined();

    const service = new WorkspaceService();
    await service.register({ id: "unmerged", root, displayName: "Unmerged", trusted: true });
    await expect(service.gitState("unmerged")).resolves.toMatchObject({
      unmerged: true,
      operationInProgress: true,
      changes: [expect.objectContaining({ index: "U", worktree: "U" })]
    });
    await expect(service.commitGitReview("unmerged", {
      message: "must not commit",
      expectedRepositoryRevision: "stale-is-never-reached"
    })).rejects.toMatchObject({ kind: "unsupported" });
  }, 20_000);

  it("resolves an omitted branch base from safe configured defaults and fences a moved base", async () => {
    const root = await initializedRepository("joko-review-default-base-");
    await git(root, "branch", "-m", "main");
    await writeFile(join(root, "base.txt"), "base\n", "utf8");
    await git(root, "add", "--", "base.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    const base = await git(root, "rev-parse", "HEAD");
    await git(root, "checkout", "--quiet", "-b", "feature");
    await writeFile(join(root, "feature.txt"), "feature\n", "utf8");
    await git(root, "add", "--", "feature.txt");
    await git(root, "commit", "--quiet", "-m", "feature");

    const service = new WorkspaceService();
    await service.register({ id: "default-base", root, displayName: "Default base", trusted: true });
    const initial = await service.gitReviewDiff("default-base", { source: "branch" });
    expect(initial).toMatchObject({ source: "branch", sourceRevision: base, resolvedBaseRef: "main", baseRevision: base, mergeBaseRevision: base });
    expect(initial.comparison).toContain("feature.txt");
    await expect(service.gitReviewDiff("default-base", { source: "branch", sourceRevision: "missing-base" })).resolves.toMatchObject({
      sourceRevision: base,
      requestedBaseRef: "missing-base",
      resolvedBaseRef: "main",
      branchBaseWarning: {
        kind: "requested_base_missing",
        requestedBaseRef: "missing-base",
        resolvedBaseRef: "main"
      }
    });

    await git(root, "checkout", "--quiet", "main");
    await writeFile(join(root, "main.txt"), "main moves\n", "utf8");
    await git(root, "add", "--", "main.txt");
    await git(root, "commit", "--quiet", "-m", "main moves");
    await git(root, "checkout", "--quiet", "feature");
    await expect(service.gitReviewDiff("default-base", {
      source: "branch",
      expectedRepositoryRevision: initial.repositoryRevision,
      expectedMergeBaseRevision: initial.mergeBaseRevision
    })).rejects.toMatchObject({ kind: "stale" });
  }, 20_000);

  it("fails closed when an omitted branch base has no upstream or known default", async () => {
    const root = await initializedRepository("joko-review-no-default-base-");
    await git(root, "branch", "-m", "feature");
    await writeFile(join(root, "feature.txt"), "feature\n", "utf8");
    await git(root, "add", "--", "feature.txt");
    await git(root, "commit", "--quiet", "-m", "feature");
    const service = new WorkspaceService();
    await service.register({ id: "no-default-base", root, displayName: "No default base", trusted: true });
    await expect(service.gitReviewDiff("no-default-base", { source: "branch" })).rejects.toMatchObject({ kind: "unsupported" });
  }, 20_000);

  it("prefers the remote default over the current branch upstream", async () => {
    const root = await initializedRepository("joko-review-upstream-base-");
    await git(root, "branch", "-m", "main");
    await writeFile(join(root, "base.txt"), "base\n", "utf8");
    await git(root, "add", "--", "base.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    await git(root, "checkout", "--quiet", "-b", "feature");
    await writeFile(join(root, "feature.txt"), "feature\n", "utf8");
    await git(root, "add", "--", "feature.txt");
    await git(root, "commit", "--quiet", "-m", "feature");
    const feature = await git(root, "rev-parse", "HEAD");
    const remote = await mkdtemp(join(tmpdir(), "joko-review-upstream-remote-"));
    await git(remote, "init", "--bare", "--quiet");
    await git(root, "remote", "add", "origin", remote);
    await git(root, "push", "--quiet", "origin", "main");
    await git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
    await git(root, "push", "--quiet", "-u", "origin", "feature");
    await git(root, "remote", "set-head", "origin", "-a");

    const service = new WorkspaceService();
    await service.register({ id: "upstream-base", root, displayName: "Upstream base", trusted: true });
    await expect(service.gitReviewDiff("upstream-base", { source: "branch" })).resolves.toMatchObject({
      resolvedBaseRef: "origin/main"
    });
    expect((await service.gitReviewDiff("upstream-base", { source: "branch" })).sourceRevision).not.toBe(feature);
  }, 20_000);

  it("does not use the current branch or its sole upstream as an implicit base", async () => {
    const root = await initializedRepository("joko-review-only-upstream-");
    await git(root, "branch", "-m", "feature");
    await writeFile(join(root, "feature.txt"), "feature\n", "utf8");
    await git(root, "add", "--", "feature.txt");
    await git(root, "commit", "--quiet", "-m", "feature");
    const remote = await mkdtemp(join(tmpdir(), "joko-review-only-upstream-remote-"));
    await git(remote, "init", "--bare", "--quiet");
    await git(root, "remote", "add", "origin", remote);
    await git(root, "push", "--quiet", "-u", "origin", "feature");
    await git(root, "tag", "tag-only");

    const service = new WorkspaceService();
    await service.register({ id: "only-upstream", root, displayName: "Only upstream", trusted: true });
    await expect(service.gitReviewDiff("only-upstream", { source: "branch" })).rejects.toMatchObject({ kind: "unsupported" });
    await expect(service.gitReviewDiff("only-upstream", { source: "branch", sourceRevision: "tag-only" })).rejects.toMatchObject({ kind: "unsupported" });
  }, 20_000);

  it("uses deterministic other-local then other-remote branch fallbacks", async () => {
    const root = await initializedRepository("joko-review-other-bases-");
    await git(root, "branch", "-m", "feature");
    await writeFile(join(root, "base.txt"), "base\n", "utf8");
    await git(root, "add", "--", "base.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    await git(root, "branch", "zeta");
    await git(root, "branch", "alpha");
    const service = new WorkspaceService();
    await service.register({ id: "other-bases", root, displayName: "Other bases", trusted: true });
    await expect(service.gitReviewDiff("other-bases", { source: "branch" })).resolves.toMatchObject({ resolvedBaseRef: "alpha" });

    const remote = await mkdtemp(join(tmpdir(), "joko-review-other-bases-remote-"));
    await git(remote, "init", "--bare", "--quiet");
    await git(root, "remote", "add", "origin", remote);
    await git(root, "push", "--quiet", "origin", "alpha", "zeta");
    await git(root, "branch", "-D", "alpha", "zeta");
    await expect(service.gitReviewDiff("other-bases", { source: "branch" })).resolves.toMatchObject({ resolvedBaseRef: "origin/alpha" });
  }, 20_000);

  it("keeps the four Git sources exact and revision-fences commit and branch reads", async () => {
    const root = await initializedRepository("joko-review-sources-");
    const oldImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const newImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=", "base64");
    await writeFile(join(root, "review.txt"), "base\n", "utf8");
    await writeFile(join(root, "format.txt"), "a b\n", "utf8");
    await writeFile(join(root, "photo.png"), oldImage);
    await git(root, "add", "--", "review.txt", "format.txt", "photo.png");
    await git(root, "commit", "--quiet", "-m", "base");
    const base = await git(root, "rev-parse", "HEAD");
    await git(root, "branch", "base-branch", base);
    await writeFile(join(root, "review.txt"), "head\n", "utf8");
    await writeFile(join(root, "format.txt"), "a  b\n", "utf8");
    await writeFile(join(root, "photo.png"), newImage);
    await git(root, "add", "--", "review.txt", "format.txt", "photo.png");
    await git(root, "commit", "--quiet", "-m", "head");
    const head = await git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "review.txt"), "staged\n", "utf8");
    await git(root, "add", "--", "review.txt");
    await writeFile(join(root, "review.txt"), "staged\nunstaged\n", "utf8");

    const service = new WorkspaceService();
    await service.register({ id: "sources", root, displayName: "Sources", trusted: true });
    const staged = await service.gitReviewDiff("sources", { source: "staged" });
    const unstaged = await service.gitReviewDiff("sources", { source: "unstaged" });
    const commit = await service.gitReviewDiff("sources", { source: "commit", sourceRevision: head });
    const branch = await service.gitReviewDiff("sources", { source: "branch", sourceRevision: "base-branch" });
    const filtered = await service.gitReviewDiff("sources", { source: "branch", sourceRevision: "base-branch", paths: ["review.txt"] });

    expect(staged).toMatchObject({ source: "staged", workingTree: "", comparison: "" });
    expect(staged.index).toContain("+staged");
    expect(unstaged).toMatchObject({ source: "unstaged", index: "", comparison: "" });
    expect(unstaged.workingTree).toContain("+unstaged");
    expect(commit).toMatchObject({ source: "commit", sourceRevision: head, baseRevision: base, headRevision: head });
    expect(commit.comparison).toContain("+head");
    await expect(service.gitReviewDiff("sources", { source: "commit", sourceRevision: "HEAD" })).resolves.toEqual(commit);
    await expect(service.gitReviewDiff("sources", { source: "commit", sourceRevision: "HEAD^" })).rejects.toMatchObject({ kind: "invalid" });
    expect(branch).toMatchObject({ source: "branch", sourceRevision: base, requestedBaseRef: "base-branch", resolvedBaseRef: "base-branch", baseRevision: base, headRevision: head, mergeBaseRevision: base });
    expect(filtered.repositoryRevision).toBe(branch.repositoryRevision);

    for (const [source, sourceRevision, unfiltered] of [["commit", head, commit], ["branch", base, branch]] as const) {
      const withoutWhitespace = await service.gitReviewDiff("sources", { source, sourceRevision, ignoreWhitespace: true });
      expect(unfiltered.comparison).toContain("format.txt");
      expect(withoutWhitespace.comparison).not.toContain("format.txt");
      expect(withoutWhitespace.comparison).toContain("photo.png");
      expect(withoutWhitespace.repositoryRevision).toBe(unfiltered.repositoryRevision);
      const image = await service.readGitDiffImage("sources", { source, sourceRevision, path: "photo.png",
        expectedRepositoryRevision: withoutWhitespace.repositoryRevision, expectedMergeBaseRevision: base });
      expect(image.oldImage.bytes).toEqual(oldImage);
      expect(image.newImage.bytes).toEqual(newImage);
    }

    await expect(service.gitReviewDiff("sources", {
      source: "branch",
      sourceRevision: base,
      expectedRepositoryRevision: branch.repositoryRevision,
      expectedMergeBaseRevision: "wrong"
    })).rejects.toMatchObject({ kind: "stale" });
    await expect(service.readGitReviewFile("sources", {
      path: "review.txt",
      source: "branch",
      sourceRevision: base,
      expectedRepositoryRevision: branch.repositoryRevision,
      expectedMergeBaseRevision: base
    })).resolves.toMatchObject({ text: "head\n", mergeBaseRevision: base });
    await expect(service.readGitReviewFile("sources", {
      path: "review.txt",
      source: "branch",
      sourceRevision: base,
      expectedRepositoryRevision: branch.repositoryRevision
    })).rejects.toMatchObject({ kind: "invalid" });
  }, 20_000);

  it("returns only guarded raster bytes and rejects SVG, absolute paths, symlinks, and oversize content", async () => {
    const root = await initializedRepository("joko-review-images-");
    const oldImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const newImage = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
    await writeFile(join(root, "photo.png"), oldImage);
    await writeFile(join(root, "unsafe.svg"), "<svg><script>bad()</script></svg>", "utf8");
    await git(root, "add", "--", "photo.png", "unsafe.svg");
    await git(root, "commit", "--quiet", "-m", "images");
    await writeFile(join(root, "photo.png"), newImage);

    const service = new WorkspaceService();
    await service.register({ id: "images", root, displayName: "Images", trusted: true });
    const diff = await service.gitReviewDiff("images", { source: "unstaged" });
    const preview = await service.readGitDiffImage("images", {
      path: "photo.png",
      source: "unstaged",
      expectedRepositoryRevision: diff.repositoryRevision
    });
    expect(preview.oldImage).toMatchObject({ present: true, tooLarge: false, mediaType: "image/png" });
    expect(preview.oldImage.bytes).toEqual(oldImage);
    expect(preview.newImage.bytes).toEqual(newImage);

    await expect(service.readGitDiffImage("images", {
      path: "unsafe.svg",
      source: "unstaged",
      expectedRepositoryRevision: diff.repositoryRevision
    })).rejects.toMatchObject({ kind: "unsupported" });
    await expect(service.readGitDiffImage("images", {
      path: join(root, "photo.png"),
      source: "unstaged",
      expectedRepositoryRevision: diff.repositoryRevision
    })).rejects.toMatchObject({ kind: "invalid" });

    await mkdir(join(root, "actual"));
    await writeFile(join(root, "actual", "linked.png"), newImage);
    // Directory junctions exercise the same lexical symlink guard without
    // requiring Windows developer-mode privileges for file symlinks.
    await symlink(join(root, "actual"), join(root, "linked"), "junction");
    const linkFence = await service.gitReviewDiff("images", { source: "unstaged" });
    await expect(service.readGitDiffImage("images", {
      path: "linked/linked.png",
      source: "unstaged",
      expectedRepositoryRevision: linkFence.repositoryRevision
    })).rejects.toMatchObject({ kind: "unsupported" });

    await writeFile(join(root, "large.png"), Buffer.alloc(WORKSPACE_GIT_IMAGE_MAXIMUM_BYTES + 1, 1));
    const largeFence = await service.gitReviewDiff("images", { source: "unstaged" });
    const large = await service.readGitDiffImage("images", {
      path: "large.png",
      source: "unstaged",
      expectedRepositoryRevision: largeFence.repositoryRevision
    });
    expect(large).toMatchObject({ newImage: { present: true, tooLarge: true } });
    expect(large.newImage.bytes).toBeUndefined();
  }, 20_000);

  it("uses one serialized, confirmed, revision-fenced backend for file and hunk actions", async () => {
    const root = await initializedRepository("joko-review-files-");
    const baseline = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`);
    await writeFile(join(root, "review.txt"), `${baseline.join("\n")}\n`, "utf8");
    await git(root, "add", "--", "review.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    const changed = [...baseline];
    changed[1] = "first changed";
    changed[20] = "second changed";
    await writeFile(join(root, "review.txt"), `${changed.join("\n")}\n`, "utf8");

    const service = new WorkspaceService();
    await service.register({ id: "files", root, displayName: "Files", trusted: true });
    const initial = await service.gitReviewDiff("files", { source: "unstaged" });
    const afterStageRevision = await service.applyGitDiff("files", {
      action: "stage",
      source: "unstaged",
      target: "file",
      path: "review.txt",
      expectedRepositoryRevision: initial.repositoryRevision
    });
    expect((await service.gitReviewDiff("files", { source: "staged" })).index).toContain("+second changed");
    const afterUnstageRevision = await service.applyGitDiff("files", {
      action: "unstage",
      source: "staged",
      target: "file",
      path: "review.txt",
      expectedRepositoryRevision: afterStageRevision
    });
    await expect(service.applyGitDiff("files", {
      action: "revert",
      source: "unstaged",
      target: "file",
      path: "review.txt",
      expectedRepositoryRevision: afterUnstageRevision
    })).rejects.toMatchObject({ kind: "invalid" });
    await service.applyGitDiff("files", {
      action: "revert",
      source: "unstaged",
      target: "file",
      path: "review.txt",
      expectedRepositoryRevision: afterUnstageRevision,
      confirmRevert: true
    });
    expect(await readFile(join(root, "review.txt"), "utf8")).toBe(`${baseline.join("\n")}\n`);

    await writeFile(join(root, "new.txt"), "new\n", "utf8");
    const untracked = await service.gitReviewDiff("files", { source: "unstaged" });
    expect(untracked.workingTree).toContain("diff --git a/new.txt b/new.txt");
    await writeFile(join(root, "new.txt"), "new content\n", "utf8");
    const changedUntracked = await service.gitReviewDiff("files", { source: "unstaged" });
    expect(changedUntracked.repositoryRevision).not.toBe(untracked.repositoryRevision);
    const outcomes = await Promise.allSettled([
      service.applyGitDiff("files", {
        action: "stage",
        source: "unstaged",
        target: "file",
        path: "new.txt",
        expectedRepositoryRevision: changedUntracked.repositoryRevision
      }),
      service.applyGitDiff("files", {
        action: "stage",
        source: "unstaged",
        target: "file",
        path: "new.txt",
        expectedRepositoryRevision: changedUntracked.repositoryRevision
      })
    ]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")[0]).toMatchObject({ reason: { kind: "stale" } });
  }, 20_000);

  it.each(["file", "hard link"] as const)("discards the confirmed read-only untracked %s without changing its sibling", async kind => {
    const root = await initializedRepository("joko-review-readonly-");
    const service = new WorkspaceService();
    const file = join(root, "sub dir", "review's [draft].txt");
    const sibling = join(root, "keep.txt");
    try {
      await git(root, "commit", "--allow-empty", "-m", "base");
      await mkdir(join(root, "sub dir"));
      await writeFile(file, "review\n");
      if (kind === "hard link") await link(file, sibling);
      else await writeFile(sibling, "unrelated\n");
      await chmod(file, 0o444);
      await service.register({ id: "readonly", root, displayName: "Read-only", trusted: true });
      const current = await service.gitReviewDiff("readonly", { source: "unstaged" });
      const input = { action: "revert", target: "file", source: "unstaged", path: "sub dir/review's [draft].txt",
        expectedRepositoryRevision: current.repositoryRevision } as const;
      await expect(service.applyGitDiff("readonly", input)).rejects.toMatchObject({ kind: "invalid" });
      expect(await readFile(file, "utf8")).toBe("review\n");
      const revision = await service.applyGitDiff("readonly", { ...input, confirmRevert: true });
      expect(revision).not.toBe(current.repositoryRevision);
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(sibling, "utf8")).toBe(kind === "hard link" ? "review\n" : "unrelated\n");
      if (kind === "hard link") expect((await lstat(sibling)).mode & 0o222).toBe(0);
    } finally {
      await service.close();
      for (const item of [file, sibling]) await chmod(item, 0o666).catch(() => undefined);
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
    }
  }, 60_000);

  it.runIf(process.platform === "win32")("identifies a Windows writer blocking untracked discard and retries only after release", async () => {
    const root = await initializedRepository("joko-review-locked-");
    const service = new WorkspaceService();
    const file = join(root, "locked.txt");
    try {
      await git(root, "commit", "--allow-empty", "-m", "base");
      await writeFile(file, "held\n");
      await service.register({ id: "locked", root, displayName: "Locked", trusted: true });
      const current = await service.gitReviewDiff("locked", { source: "unstaged" });
      const input = { action: "revert", target: "file", source: "unstaged", path: "locked.txt",
        expectedRepositoryRevision: current.repositoryRevision, confirmRevert: true } as const;
      const held = await open(file, "r+");
      try {
        await expect(service.applyGitDiff("locked", input)).rejects.toMatchObject({ kind: "apply_failed",
          message: "Cannot discard this file. It is in use, read-only, or you do not have permission to delete it." });
        expect(await readFile(file, "utf8")).toBe("held\n");
      } finally { await held.close(); }
      await service.applyGitDiff("locked", input);
      await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await service.close();
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
    }
  }, 60_000);

  it("refuses an untracked discard through a replaced parent or a different leaf after confirmation", async () => {
    const root = await makeTestDirectory(join(tmpdir(), "joko-review-replaced-"));
    const parent = join(root, "parent"), moved = join(root, "moved");
    const file = join(parent, "choice.txt");
    try {
      await mkdir(parent);
      await writeFile(file, "same\n");
      const original = await lstat(file);
      await rename(parent, moved);
      await symlink(moved, parent, process.platform === "win32" ? "junction" : "dir");
      const confirm = vi.fn(async () => {});
      await expect(discardReviewedFile(file, original, confirm)).resolves.toBe("changed");
      expect(confirm).not.toHaveBeenCalled();
      expect(await readFile(join(moved, "choice.txt"), "utf8")).toBe("same\n");
      await rm(parent);
      await rename(moved, parent);
      const outcome = await discardReviewedFile(file, original, async () => {
        await rename(file, join(parent, "saved.txt"));
        await writeFile(file, "same\n");
      });
      expect(outcome).toBe("changed");
      expect(await readFile(file, "utf8")).toBe("same\n");
      expect(await readFile(join(parent, "saved.txt"), "utf8")).toBe("same\n");
    } finally { await rm(root, { force: true, recursive: true, maxRetries: 5 }); }
  }, 60_000);

  it.each(["stage", "revert"] as const)("applies the displayed untracked local hunk for %s", async action => {
    const root = await initializedRepository("joko-review-untracked-hunk-");
    await writeFile(join(root, "seed.txt"), "base\n"); await git(root, "add", "-A"); await git(root, "commit", "-m", "base");
    const selected = "new[1].txt", other = "new1.txt";
    await writeFile(join(root, selected), "first new line\nsecond new line\n");
    await writeFile(join(root, other), "keep this sibling\n");
    const service = new WorkspaceService(); await service.register({ id: "hunks", root, displayName: "Hunks", trusted: true });
    const diff = await service.gitReviewDiff("hunks", { source: "unstaged", paths: [selected] });
    expect(diff.workingTree).toContain("@@ -0,0 +1,2 @@");
    const input = { action, source: "unstaged" as const, path: selected, hunkIndex: 0, expectedRepositoryRevision: diff.repositoryRevision };
    if (action === "revert") await expect(service.applyGitDiffHunk("hunks", input)).rejects.toMatchObject({ kind: "invalid" });
    const revision = await service.applyGitDiffHunk("hunks", { ...input, confirmRevert: action === "revert" });
    if (action === "stage") {
      expect(await git(root, "diff", "--cached", "--name-only")).toBe(selected);
      await service.applyGitDiffHunk("hunks", { action: "unstage", source: "staged", path: selected, hunkIndex: 0, expectedRepositoryRevision: revision });
      expect(await git(root, "diff", "--cached")).toBe("");
      expect(await readFile(join(root, selected), "utf8")).toBe("first new line\nsecond new line\n");
    } else await expect(readFile(join(root, selected))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, other), "utf8")).toBe("keep this sibling\n");
  }, 20_000);

  it.each(["file", "hunk"] as const)("keeps tracked CRLF bytes when staging a %s", async target => {
    const root = await initializedRepository("joko-review-crlf-");
    const service = new WorkspaceService();
    const path = "crlf.txt";
    try {
      await writeFile(join(root, path), "before\r\nold\r\nafter\r\n");
      await git(root, "add", "--", path);
      await git(root, "commit", "--quiet", "-m", "base");
      const updated = "before\r\nnew\r\nafter\r\n";
      await writeFile(join(root, path), updated);
      await service.register({ id: "crlf", root, displayName: "CRLF", trusted: true });
      const diff = await service.gitReviewDiff("crlf", { source: "unstaged" });
      expect(diff.workingTree).toContain("-old\r\n+new\r\n");
      await service.applyGitDiff("crlf", {
        action: "stage", source: "unstaged", path, target, hunkIndex: 0,
        expectedRepositoryRevision: diff.repositoryRevision
      });
      expect((await execFileAsync("git", ["show", `:${path}`], { cwd: root, windowsHide: true })).stdout).toBe(updated);
      expect(await readFile(join(root, path), "utf8")).toBe(updated);
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["stage", "unstage", "revert"] as const)("uses the selected hunk's preimage position for %s", async action => {
    const root = await initializedRepository("joko-review-hunk-position-");
    const service = new WorkspaceService();
    const path = "blocks.txt";
    const lines = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
    const contents = (value: readonly string[]) => `${value.join("\n")}\n`;
    try {
      const block = ["c1", "c2", "c3", "old", "c4", "c5", "c6"];
      const baseline = [...lines(19, "p"), ...block, ...lines(5, "sep"), ...block, ...lines(12, "q")];
      if (action !== "stage") baseline.splice(7, block.length, "c1", "c2", "c3", "new", "c4", "c5", "c6");
      await writeFile(join(root, path), contents(baseline));
      await git(root, "config", "diff.context", "3");
      await git(root, "config", "diff.interHunkContext", "0");
      await git(root, "add", "--", path);
      await git(root, "commit", "--quiet", "-m", "base");
      const changed = [...lines(12, "inserted"), ...baseline];
      changed[34] = "new";
      await writeFile(join(root, path), contents(changed));
      if (action === "unstage") await git(root, "add", "--", path);
      await service.register({ id: "hunk-position", root, displayName: "Hunk position", trusted: true });
      const source = action === "unstage" ? "staged" : "unstaged";
      const diff = await service.gitReviewDiff("hunk-position", { source });
      const patch = source === "staged" ? diff.index : diff.workingTree;
      expect(patch.match(/^@@ /gmu)).toHaveLength(2);
      expect(patch).toContain("@@ -20,7 +32,7 @@");
      await service.applyGitDiff("hunk-position", {
        action, source, path, target: "hunk", hunkIndex: 1,
        expectedRepositoryRevision: diff.repositoryRevision, confirmRevert: action === "revert"
      });

      const partial = [...(action === "stage" ? baseline : changed)];
      if (action === "stage") partial[22] = "new";
      else partial[34] = "old";
      expect((await execFileAsync("git", ["show", `:${path}`], { cwd: root, windowsHide: true })).stdout)
        .toBe(contents(action === "revert" ? baseline : partial));
      expect(await readFile(join(root, path), "utf8")).toBe(contents(action === "revert" ? partial : changed));
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  describe("Review local merge", () => {
    async function fixture() {
      const root = await initializedRepository("joko-review-local-merge-");
      const service = new WorkspaceService();
      await git(root, "symbolic-ref", "HEAD", "refs/heads/task");
      await writeFile(join(root, "notes.txt"), "base\n");
      await git(root, "add", "-A"); await git(root, "commit", "-m", "base");
      await git(root, "branch", "release/topic");
      await git(root, "branch", "--set-upstream-to=release/topic");
      await writeFile(join(root, "notes.txt"), "task\n");
      await git(root, "commit", "-am", "task");
      await service.register({ id: "task", root, displayName: "Task", trusted: true });
      return { root, service, dispose: async () => { await service.close(); await rm(root, { force: true, recursive: true }); } };
    }

    it("fast-forwards only the confirmed local upstream and rechecks authorization under the ref locks", async () => {
      const { root, service, dispose } = await fixture();
      const branch = "release/topic";
      const merge = (lease?: string) => service.localMerge("task", branch, () => "actor", lease);
      try {
        expect((await service.gitReviewSources("task", {})).branchCandidates).toContainEqual(expect.objectContaining({
          ref: branch, kind: "upstream", isLocalUpstream: true
        }));
        const head = await git(root, "rev-parse", "HEAD"), base = await git(root, "rev-parse", branch);
        await writeFile(join(root, "draft.txt"), "unfinished\n");
        const initial = await merge();
        expect(initial).toMatchObject({ state: "ready", sourceBranch: "task", targetBranch: branch, sourceOid: head,
          targetOid: base, commitCount: 1, fileCount: 1, excludesUncommitted: true });
        if (initial.state !== "ready") throw new Error("Missing local merge preview.");
        await writeFile(join(root, "draft.txt"), "unreviewed\n");
        await expect(merge(initial.lease)).rejects.toMatchObject({ kind: "stale" });
        const next = await merge();
        if (next.state !== "ready") throw new Error("Missing local merge preview.");
        await expect(service.localMerge("task", branch, () => "other-owner", next.lease)).rejects.toMatchObject({ kind: "stale" });
        await expect(service.localMerge("task", branch, () => {
          if (existsSync(join(root, ".git", "refs", "heads", "release", "topic.lock"))) throw new Error("revoked under lock");
          return "actor";
        }, next.lease)).rejects.toThrow("revoked under lock");
        expect(await git(root, "rev-parse", branch)).toBe(base);
        expect(await merge(next.lease)).toEqual({ state: "merged" });
        expect(await git(root, "rev-parse", branch)).toBe(head);
        expect(await git(root, "status", "--porcelain")).toBe("?? draft.txt");
        expect(await merge()).toEqual({ state: "current" });
        await expect(merge(next.lease)).rejects.toMatchObject({ kind: "stale" });
      } finally { await dispose(); }
    }, 60_000);

    it("requires the same trusted clean checkout and never pushes, switches or removes it", async () => {
      const { root, service, dispose } = await fixture();
      const target = await makeTestDirectory(join(tmpdir(), "joko-review-merge-target-"));
      const branch = "release/topic";
      const merge = (lease?: string) => service.localMerge("task", branch, id => id ?? "actor", lease);
      try {
        const vacant = await merge();
        if (vacant.state !== "ready") throw new Error("Missing local merge preview.");
        await git(root, "worktree", "add", target, branch);
        await expect(merge()).rejects.toMatchObject({ kind: "unsupported" });
        await service.register({ id: "target", root: target, displayName: "Release", trusted: true });
        await expect(merge(vacant.lease)).rejects.toMatchObject({ kind: "stale" });
        await writeFile(join(target, "notes.txt"), "dirty\n");
        expect(await merge()).toEqual({ state: "dirty" });
        await git(target, "restore", "--", "notes.txt");
        const admin = await git(target, "rev-parse", "--absolute-git-dir");
        await writeFile(join(admin, "index.lock"), "");
        expect(await merge()).toEqual({ state: "operation" });
        await rm(join(admin, "index.lock"));
        const preview = await merge();
        if (preview.state !== "ready") throw new Error("Missing local merge preview.");
        expect(await merge(preview.lease)).toEqual({ state: "merged" });
        expect(await readFile(join(target, "notes.txt"), "utf8")).toBe("task\n");
        expect(await git(target, "symbolic-ref", "--short", "HEAD")).toBe(branch);
        expect(await git(root, "symbolic-ref", "--short", "HEAD")).toBe("task");
        expect(await git(root, "remote")).toBe("");
      } finally { await dispose(); await rm(target, { recursive: true, force: true }); }
    }, 60_000);

    it("distinguishes divergent and conflicting branches and refuses symbolic targets", async () => {
      const { root, service, dispose } = await fixture();
      try {
        await git(root, "switch", "release/topic");
        await writeFile(join(root, "distinct.txt"), "other\n");
        await git(root, "add", "."); await git(root, "commit", "-m", "distinct");
        await git(root, "switch", "-c", "both");
        await writeFile(join(root, "notes.txt"), "other\n");
        await git(root, "commit", "-am", "same file");
        await git(root, "switch", "task");
        await git(root, "symbolic-ref", "refs/heads/alias", "refs/heads/both");
        const inspect = (branch: string) => service.localMerge("task", branch, () => "actor");
        expect(await inspect("release/topic")).toEqual({ state: "diverged" });
        expect(await inspect("both")).toEqual({ state: "conflict", conflictPaths: ["notes.txt"] });
        for (const invalid of ["alias", "task", "HEAD~1", "-f", "absent"]) expect(await inspect(invalid)).toEqual({ state: "blocked" });
        expect(await git(root, "status", "--porcelain")).toBe("");
      } finally { await dispose(); }
    }, 60_000);
  });

  describe("Review line selection", () => {
    const index = async (cwd: string, path: string) =>
      (await execFileAsync("git", ["show", ":" + path], { cwd, windowsHide: true, encoding: "buffer" })).stdout;

    it.each(["stage", "unstage", "revert"] as const)("keeps hidden spaces, raw bytes and unselected changes across hunks for %s", async action => {
      const root = await initializedRepository("joko-review-line-bytes-");
      const service = new WorkspaceService();
      const path = "café [1].txt";
      const bytes = (text: string) => Buffer.from(text, "latin1");
      const gap = Array.from({ length: 10 }, (_, i) => "gap" + i + "\n").join("");
      const before = "  caf\xe9\r\nold\nkeep\xff\nbefore\r\n" + gap + "old\nend\xe8";
      const after = "    caf\xe9\r\n\xd6\xd0\xce\xc4\nkeep\xff\nother\r\n" + gap + "new\nend\xe8\n";
      try {
        await writeFile(join(root, path), bytes(before));
        await git(root, "add", "-A"); await git(root, "commit", "-m", "base");
        await writeFile(join(root, path), bytes(after));
        if (action === "unstage") await git(root, "add", "-A");
        await service.register({ id: "lines", root, displayName: "Lines", trusted: true });
        const source = action === "unstage" ? "staged" : "unstaged";
        const diff = await service.gitReviewDiff("lines", { source, ignoreWhitespace: true });
        const input = {
          action, source, path, target: "lines", lines: { removedLines: [2, 15], addedLines: [2, 15] },
          ignoreWhitespace: true, expectedRepositoryRevision: diff.repositoryRevision, confirmRevert: action === "revert"
        } as const;
        if (action === "revert") await expect(service.applyGitDiff("lines", { ...input, confirmRevert: false }))
          .rejects.toMatchObject({ kind: "invalid" });
        await service.applyGitDiff("lines", input);
        const expected = action === "stage" ? "  caf\xe9\r\n\xd6\xd0\xce\xc4\nkeep\xff\nbefore\r\n" + gap + "new\nend\xe8"
          : "    caf\xe9\r\nold\nkeep\xff\nother\r\n" + gap + "old\nend\xe8\n";
        expect(await index(root, path)).toEqual(bytes(action === "revert" ? before : expected));
        expect(await readFile(join(root, path))).toEqual(bytes(action === "revert" ? expected : after));
        await expect(service.applyGitDiff("lines", input)).rejects.toMatchObject({ kind: "stale" });
      } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
    }, 30_000);

    it.each(["stage", "unstage", "revert"] as const)("changes only the chosen rows of new and deleted files for %s", async action => {
      const root = await initializedRepository("joko-review-line-file-");
      const service = new WorkspaceService();
      const created = "新 [1].txt", deleted = "旧 [2].txt";
      const text = "a\nb\na\nc\na\n";
      try {
        await writeFile(join(root, deleted), text);
        await git(root, "add", "-A"); await git(root, "commit", "-m", "base");
        await rm(join(root, deleted));
        await writeFile(join(root, created), text.toUpperCase());
        if (action === "unstage") await git(root, "add", "-A");
        await service.register({ id: "lines", root, displayName: "Lines", trusted: true });
        const source = action === "unstage" ? "staged" as const : "unstaged" as const;
        let revision = (await service.gitReviewDiff("lines", { source })).repositoryRevision;
        for (const path of [created, deleted]) {
          const positions = [2, 4, 5];
          revision = await service.applyGitDiff("lines", {
            action, source, path, target: "lines", expectedRepositoryRevision: revision, confirmRevert: action === "revert",
            lines: { removedLines: path === deleted ? positions : [], addedLines: path === created ? positions : [] }
          });
          const actual = action === "revert" ? await readFile(join(root, path)) : await index(root, path);
          const expected = (action === "stage") === (path === created) ? "b\nc\na\n" : "a\na\n";
          expect(actual.toString()).toBe(path === created ? expected.toUpperCase() : expected);
        }
      } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
    }, 30_000);

    it("refuses a staged rename passed as a separate addition or deletion", async () => {
      const root = await initializedRepository("joko-review-line-rename-");
      const service = new WorkspaceService();
      try {
        await writeFile(join(root, "old.txt"), "a\nb\nc\n");
        await git(root, "add", "-A"); await git(root, "commit", "-m", "base");
        await git(root, "mv", "old.txt", "new.txt");
        await service.register({ id: "lines", root, displayName: "Lines", trusted: true });
        const diff = await service.gitReviewDiff("lines", { source: "staged" });
        expect(diff.index).toContain("rename from old.txt");
        for (const path of ["old.txt", "new.txt"]) {
          await expect(service.applyGitDiff("lines", {
            action: "unstage", source: "staged", path, target: "lines", expectedRepositoryRevision: diff.repositoryRevision,
            lines: { removedLines: path === "old.txt" ? [1] : [], addedLines: path === "new.txt" ? [1] : [] }
          })).rejects.toMatchObject({ kind: "stale" });
        }
        expect(await git(root, "diff", "--cached", "--name-status")).toBe("R100\told.txt\tnew.txt");
      } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
    }, 30_000);

    it("preserves an adjacent CRLF when a selected line follows a previously unterminated line", async () => {
      const root = await initializedRepository("joko-review-line-eof-");
      const service = new WorkspaceService();
      const path = "tail.txt";
      try {
        await git(root, "config", "diff.context", "0");
        await writeFile(join(root, path), "a\r\nb");
        await git(root, "add", "-A"); await git(root, "commit", "-m", "base");
        await writeFile(join(root, path), "a\r\nB\r\nc\r\n");
        await service.register({ id: "lines", root, displayName: "Lines", trusted: true });
        const input = {
          action: "stage", source: "unstaged", path, target: "lines", lines: { removedLines: [], addedLines: [3] },
          expectedRepositoryRevision: (await service.gitReviewDiff("lines", { source: "unstaged" })).repositoryRevision
        } as const;
        let checks = 0;
        await expect(service.applyGitDiff("lines", input, () => {
          if (++checks > 1) throw new Error("authorization expired");
        })).rejects.toThrow("authorization expired");
        expect((await index(root, path)).toString()).toBe("a\r\nb");
        await expect(service.applyGitDiff("lines", { ...input, lines: { addedLines: [1, 3], removedLines: [] } }))
          .rejects.toMatchObject({ kind: "stale" });
        await service.applyGitDiff("lines", input);
        expect((await index(root, path)).toString()).toBe("a\r\nb\r\nc\r\n");
      } finally { await service.close(); await rm(root, { recursive: true, force: true }); }
    }, 30_000);
  });

  it("bounds commit messages and performs only explicit non-force pushes", async () => {
    const root = await initializedRepository("joko-review-effects-");
    await writeFile(join(root, "commit.txt"), "base\n", "utf8");
    await git(root, "add", "--", "commit.txt");
    await git(root, "commit", "--quiet", "-m", "base");
    await writeFile(join(root, "commit.txt"), "next\n", "utf8");
    await git(root, "add", "--", "commit.txt");

    const service = new WorkspaceService();
    await service.register({ id: "effects", root, displayName: "Effects", trusted: true });
    const beforeCommit = await service.gitReviewDiff("effects", { source: "staged" });
    await expect(service.commitGitReview("effects", {
      message: "bad\0message",
      expectedRepositoryRevision: beforeCommit.repositoryRevision
    })).rejects.toMatchObject({ kind: "invalid" });
    await expect(service.commitGitReview("effects", {
      message: "x".repeat(WORKSPACE_GIT_COMMIT_MESSAGE_MAXIMUM_BYTES + 1),
      expectedRepositoryRevision: beforeCommit.repositoryRevision
    })).rejects.toMatchObject({ kind: "invalid" });
    const committed = await service.commitGitReview("effects", {
      message: "review commit\n\nbody",
      expectedRepositoryRevision: beforeCommit.repositoryRevision
    });
    expect(await git(root, "log", "-1", "--pretty=%B")).toBe("review commit\n\nbody");

    const bare = await mkdtemp(join(tmpdir(), "joko-review-remote-"));
    await git(bare, "init", "--bare", "--quiet");
    await git(root, "remote", "add", "origin", bare);
    const pushFence = (await service.gitReviewDiff("effects", { source: "staged" })).repositoryRevision;
    await expect(service.pushGitReview("effects", {
      remote: "origin",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: pushFence,
      expectedHeadRevision: committed.headRevision
    })).resolves.toMatchObject({ kind: "pushed", remote: "origin", remoteRef: "refs/heads/review" });
    expect(await git(bare, "rev-parse", "refs/heads/review")).toBe(committed.headRevision);
    await git(root, "commit", "--quiet", "--allow-empty", "-m", "independent next commit");
    const advancedHead = await git(root, "rev-parse", "HEAD");
    await expect(service.pushGitReview("effects", {
      remote: "origin", remoteRef: "refs/heads/review",
      expectedRepositoryRevision: committed.repositoryRevision, expectedHeadRevision: committed.headRevision
    })).rejects.toMatchObject({ kind: "stale" });
    expect(await git(bare, "rev-parse", "refs/heads/review")).toBe(committed.headRevision);
    await git(root, "update-ref", "HEAD", committed.headRevision, advancedHead);

    const other = await mkdtemp(join(tmpdir(), "joko-review-other-"));
    await git(tmpdir(), "clone", "--quiet", "--branch", "review", bare, other);
    await git(other, "config", "user.email", "remote@example.test");
    await git(other, "config", "user.name", "Remote Test");
    await writeFile(join(other, "remote.txt"), "remote\n", "utf8");
    await git(other, "add", "--", "remote.txt");
    await git(other, "commit", "--quiet", "-m", "remote");
    await git(other, "push", "--quiet", "origin", "HEAD:refs/heads/review");
    const remoteOid = await git(other, "rev-parse", "HEAD");

    await writeFile(join(root, "local.txt"), "local\n", "utf8");
    await git(root, "add", "--", "local.txt");
    await git(root, "commit", "--quiet", "-m", "local");
    const diverged = await service.gitReviewDiff("effects", { source: "staged" });
    const divergedHead = await git(root, "rev-parse", "HEAD");
    const needsForce = await service.pushGitReview("effects", {
      remote: "origin",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: diverged.repositoryRevision,
      expectedHeadRevision: divergedHead
    });
    expect(needsForce).toMatchObject({
      kind: "needs_force",
      remoteOid,
      ahead: 1,
      behind: 1
    });
    if (needsForce.kind !== "needs_force") throw new Error("Expected force-with-lease confirmation.");
    await git(root, "commit", "--quiet", "--allow-empty", "-m", "commit after force confirmation");
    const newHead = await git(root, "rev-parse", "HEAD");
    await expect(service.pushGitReview("effects", {
      remote: needsForce.remote, remoteRef: needsForce.remoteRef,
      expectedRepositoryRevision: needsForce.repositoryRevision, expectedHeadRevision: needsForce.headRevision,
      confirmForceWithLease: true, expectedRemoteOid: needsForce.remoteOid
    })).rejects.toMatchObject({ kind: "stale" });
    expect(await git(bare, "rev-parse", "refs/heads/review")).toBe(remoteOid);
    await git(root, "update-ref", "HEAD", divergedHead, newHead);
    await expect(service.pushGitReview("effects", {
      remote: "origin",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: diverged.repositoryRevision,
      expectedHeadRevision: divergedHead,
      confirmForceWithLease: true,
      expectedRemoteOid: needsForce.remoteOid
    })).resolves.toMatchObject({ kind: "pushed" });
    expect(await git(bare, "rev-parse", "refs/heads/review")).toBe(divergedHead);

    await writeFile(join(root, "local-two.txt"), "local two\n", "utf8");
    await git(root, "add", "--", "local-two.txt");
    await git(root, "commit", "--quiet", "-m", "local two");
    const remoteTwo = await mkdtemp(join(tmpdir(), "joko-review-remote-two-"));
    await git(tmpdir(), "clone", "--quiet", "--branch", "review", bare, remoteTwo);
    await git(remoteTwo, "config", "user.email", "remote@example.test");
    await git(remoteTwo, "config", "user.name", "Remote Test");
    await writeFile(join(remoteTwo, "remote-two.txt"), "remote two\n", "utf8");
    await git(remoteTwo, "add", "--", "remote-two.txt");
    await git(remoteTwo, "commit", "--quiet", "-m", "remote two");
    await git(remoteTwo, "push", "--quiet", "origin", "HEAD:refs/heads/review");
    const secondFence = await service.gitReviewDiff("effects", { source: "staged" });
    const secondHead = await git(root, "rev-parse", "HEAD");
    const secondNeedsForce = await service.pushGitReview("effects", {
      remote: "origin",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: secondFence.repositoryRevision,
      expectedHeadRevision: secondHead
    });
    if (secondNeedsForce.kind !== "needs_force") throw new Error("Expected a second force-with-lease confirmation.");
    await writeFile(join(remoteTwo, "remote-three.txt"), "remote three\n", "utf8");
    await git(remoteTwo, "add", "--", "remote-three.txt");
    await git(remoteTwo, "commit", "--quiet", "-m", "remote three");
    await git(remoteTwo, "push", "--quiet", "origin", "HEAD:refs/heads/review");
    await expect(service.pushGitReview("effects", {
      remote: "origin",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: secondFence.repositoryRevision,
      expectedHeadRevision: secondHead,
      confirmForceWithLease: true,
      expectedRemoteOid: secondNeedsForce.remoteOid
    })).rejects.toMatchObject({ kind: "lease_expired" });

    const behind = await mkdtemp(join(tmpdir(), "joko-review-behind-"));
    await git(tmpdir(), "clone", "--quiet", "--branch", "review", bare, behind);
    await writeFile(join(remoteTwo, "remote-four.txt"), "remote four\n", "utf8");
    await git(remoteTwo, "add", "--", "remote-four.txt");
    await git(remoteTwo, "commit", "--quiet", "-m", "remote four");
    await git(remoteTwo, "push", "--quiet", "origin", "HEAD:refs/heads/review");
    const behindService = new WorkspaceService();
    await behindService.register({ id: "behind", root: behind, displayName: "Behind", trusted: true });
    const behindFence = await behindService.gitReviewDiff("behind", { source: "staged" });
    const behindHead = await git(behind, "rev-parse", "HEAD");
    await expect(behindService.pushGitReview("behind", {
      remote: "origin",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: behindFence.repositoryRevision,
      expectedHeadRevision: behindHead
    })).rejects.toMatchObject({ kind: "invalid" });

    await git(root, "remote", "add", "secret", "https://token@example.test/repository.git");
    const finalFence = await service.gitReviewDiff("effects", { source: "staged" });
    const finalHead = await git(root, "rev-parse", "HEAD");
    await expect(service.pushGitReview("effects", {
      remote: "secret",
      remoteRef: "refs/heads/review",
      expectedRepositoryRevision: finalFence.repositoryRevision,
      expectedHeadRevision: finalHead
    })).rejects.toMatchObject({ kind: "unsupported", message: expect.not.stringContaining("token") });
    await expect(service.pushGitReview("effects", {
      remote: "origin",
      remoteRef: "--force",
      expectedRepositoryRevision: finalFence.repositoryRevision,
      expectedHeadRevision: finalHead
    })).rejects.toMatchObject({ kind: "invalid" });
  }, 45_000);
});
