import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { workspaceEntryAbsentRevision } from "@joko/contracts";
import { DEVICE_PEER_RUNTIME_EXECUTABLES, LocalDevicePeerFileTransport } from "@joko/device-peer";
import type { RemoteProcessHandle, RemoteProcessStartRequest, RemoteProcessTransportPort } from "@joko/remote-ssh";
import { expect, it, vi } from "vitest";
import type { RemoteExecutionRouter } from "./remote-execution-router.js";
import { RemoteWorkspaceService } from "./remote-workspace-service.js";
import { parseWorkspaceDiff } from "./connect-services.js";
import { WorkspaceService } from "./workspace-service.js";

const execFileAsync = promisify(execFile);

class LocalRemoteProcess extends EventEmitter implements RemoteProcessHandle {
  readonly #child;
  readonly closed: Promise<void>;
  readonly stdin; readonly stdout; readonly stderr;
  constructor(request: RemoteProcessStartRequest) {
    super();
    this.#child = spawn(request.executable === DEVICE_PEER_RUNTIME_EXECUTABLES.node ? process.execPath : request.executable, [...request.args], {
      cwd: request.cwd, env: { ...process.env, ...request.env }, windowsHide: true, stdio: "pipe"
    });
    this.stdin = this.#child.stdin; this.stdout = this.#child.stdout; this.stderr = this.#child.stderr;
    this.on("error", () => undefined); this.stdin.on("error", () => undefined);
    const abort = () => { this.kill(); };
    request.signal?.addEventListener("abort", abort, { once: true });
    this.#child.once("error", error => this.emit("error", error));
    this.closed = new Promise(done => this.#child.once("close", (code, signal) => {
      request.signal?.removeEventListener("abort", abort); this.emit("exit", code, signal); done();
    }));
    if (request.signal?.aborted) abort();
  }
  get exitCode() { return this.#child.exitCode; }
  get signalCode() { return this.#child.signalCode; }
  kill(signal: NodeJS.Signals | number = "SIGTERM") { return this.#child.kill(signal); }
}

async function fixture(options: { readonly ssh?: boolean; readonly beforeProcess?: (request: RemoteProcessStartRequest) => Promise<void> } = {}) {
  const base = await mkdtemp(join(tmpdir(), "joko-remote-workspace-"));
  await mkdir(join(base, "repo")); await mkdir(join(base, "outside"));
  const root = await realpath(join(base, "repo")), outside = await realpath(join(base, "outside"));
  const files = new LocalDevicePeerFileTransport(), handles = new Set<LocalRemoteProcess>();
  const requests: RemoteProcessStartRequest[] = [];
  let retired = false;
  const processes: RemoteProcessTransportPort = { open: async request => {
    requests.push(request);
    if (options.beforeProcess !== undefined) await options.beforeProcess(request);
    const child = new LocalRemoteProcess(request); handles.add(child); child.once("exit", () => handles.delete(child)); return child;
  } };
  const binding = options.ssh
    ? { kind: "ssh", hostTargetId: "target", hostId: "host-a", workspaceRoot: root } as const
    : { kind: "device_peer", controllerDeviceId: "controller", targetDeviceId: "peer", workspaceRoot: root } as const;
  const assertCurrent = () => { if (retired) throw new Error("Route retired."); };
  const authority = () => ({ kind: binding.kind, binding, executionIdentity: "peer", authorityIdentity: "peer-route-1",
    pathStyle: process.platform === "win32" ? "win32" as const : "posix" as const, files, processes,
    assertCurrent, assertFilesCurrent: assertCurrent, assertForwardingCurrent: () => undefined });
  const router = { workspace: async () => authority(), files: async () => authority() } as unknown as RemoteExecutionRouter;
  const remote = new RemoteWorkspaceService(router), workspaces = new WorkspaceService({ remoteDelegate: remote });
  const registration = { id: "workspace", root, displayName: "Remote project", trusted: true, remote: { targetId: "target", binding } };
  await workspaces.register(registration);
  const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd: root, encoding: "utf8", windowsHide: true })).stdout.trim();
  await git("init", "-b", "main"); await git("config", "user.name", "Joko Test"); await git("config", "user.email", "test@example.invalid");
  await git("config", "core.autocrlf", "false"); await git("config", "core.hooksPath", join(base, "no-hooks"));
  return { root, outside, files, remote, registration, workspaces, git, requests, retire: () => { retired = true; }, close: async () => {
    vi.restoreAllMocks(); await workspaces.close(); const pending = [...handles]; for (const child of pending) child.kill("SIGKILL");
    await Promise.all(pending.map(child => child.closed));
    if (!resolve(base).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe fixture cleanup.");
    await rm(base, { recursive: true, force: true });
  } };
}

function gitArguments(request: RemoteProcessStartRequest): readonly string[] {
  if (request.executable !== "git") return [];
  let command = 0;
  while (request.args[command] === "-c" && request.args[command + 1]?.startsWith("core.")) command += 2;
  return request.args.slice(command);
}

it("filters Windows separators before looking up remote directory entries", async () => {
  const root = "C:\\work";
  const binding = { kind: "device_peer", controllerDeviceId: "controller", targetDeviceId: "peer", workspaceRoot: root } as const;
  const stat = vi.fn(async (path: string) => ({ kind: path === root ? "directory" : "file", size: 0, mode: 0o644, modifiedAt: 1 }));
  const files = { stat, realpath: async (path: string) => path, list: async () => [
    { name: "..\\outside", kind: "file" }, { name: "child\\nested", kind: "file" }, { name: "safe.txt", kind: "file" }
  ] };
  const capture = async () => ({ kind: binding.kind, binding, executionIdentity: "peer", authorityIdentity: "route",
    pathStyle: "win32", files, processes: {}, assertCurrent: () => undefined, assertFilesCurrent: () => undefined });
  const remote = new RemoteWorkspaceService({ workspace: capture, files: capture } as unknown as RemoteExecutionRouter);
  const workspaces = new WorkspaceService({ remoteDelegate: remote });
  try {
    await workspaces.register({ id: "workspace", root, displayName: "Remote", trusted: true, remote: { binding, targetId: "target" } });
    expect(await workspaces.list("workspace")).toMatchObject([{ path: "safe.txt" }]);
    // Both the captured root and the directory being traversed must be checked.
    expect(stat.mock.calls.map(([path]) => path)).toEqual([root, root, root + "\\safe.txt"]);
  } finally { await workspaces.close(); }
});

it.skipIf(process.platform === "win32")("keeps literal POSIX backslashes through remote listing, preview, search and scoped Git Review", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const name = "\\qa-backslash", path = name + "/note.txt";
    await mkdir(join(f.root, name));
    await mkdir(join(f.root, "qa-backslash"));
    const text = "needle in literal name\n";
    await writeFile(join(f.root, path), text);
    await writeFile(join(f.root, "qa-backslash", "note.txt"), "sibling content\n");
    const entries = await f.workspaces.list("workspace", "", { recursive: true });
    expect(entries).toContainEqual(expect.objectContaining({ name, path: name, kind: "directory" }));
    const entry = entries.find(item => item.path === path);
    expect(entry).toMatchObject({ name: "note.txt", kind: "file", revision: expect.stringMatching(/^remote-version:/u) });
    const revision = `sha256:${createHash("sha256").update(text).digest("hex")}:${Buffer.byteLength(text)}`;
    expect(await f.workspaces.preview("workspace", path)).toMatchObject({ entry: { ...entry, revision }, text });
    const result = await f.workspaces.searchPage("workspace", "needle", { includeEntryRevisions: true });
    expect(result.matches).toMatchObject([{ path, entryRevision: entry }]);
    await f.git("add", "-A");
    await f.git("commit", "-m", "root");
    const { comparison } = await f.workspaces.gitReviewDiff("workspace", {
      source: "commit", sourceRevision: await f.git("rev-parse", "HEAD"), paths: [path]
    });
    expect(comparison).toContain("+needle in literal name");
    expect(comparison).not.toContain("sibling content");
    expect(parseWorkspaceDiff("workspace", comparison).files).toMatchObject([{ relativePath: path }]);
  } finally { await f.close(); }
});

it.skipIf(process.platform === "win32")("rejects every configured SSH push URL before publishing to any destination", { timeout: 30_000 }, async () => {
  const f = await fixture({ ssh: true, beforeProcess: async request => {
    if (gitArguments(request)[0] === "push") throw new Error("Unexpected SSH push.");
  } });
  try {
    await f.git("commit", "--allow-empty", "-m", "base");
    await f.git("remote", "add", "origin", f.outside);
    await f.git("remote", "set-url", "--push", "--add", "origin", f.outside);
    await f.git("remote", "set-url", "--push", "--add", "origin", "https://fixture:private@example.invalid/project.git");
    const diff = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    await expect(f.workspaces.pushGitReview("workspace", { remote: "origin", remoteRef: "refs/heads/main",
      expectedRepositoryRevision: diff.repositoryRevision, expectedHeadRevision: diff.headRevision! }))
      .rejects.toMatchObject({ kind: "unsupported" });
    expect(f.requests.some(request => gitArguments(request).join(" ") === "remote get-url --push --all origin")).toBe(true);
    expect(f.requests.some(request => gitArguments(request)[0] === "push")).toBe(false);
  } finally { await f.close(); }
});

it.skipIf(process.platform === "win32")("pushes the reviewed SSH commit when the branch advances immediately before Git starts", { timeout: 30_000 }, async () => {
  let advance: (() => Promise<void>) | undefined;
  const f = await fixture({ ssh: true, beforeProcess: async request => {
    if (gitArguments(request)[0] === "push") await advance?.();
  } });
  try {
    await f.git("init", "--bare", "--quiet", f.outside);
    await f.git("remote", "add", "origin", f.outside);
    await f.git("commit", "--allow-empty", "-m", "reviewed");
    const reviewed = await f.git("rev-parse", "HEAD");
    await f.git("commit", "--allow-empty", "-m", "newer");
    const newer = await f.git("rev-parse", "HEAD");
    await f.git("update-ref", "refs/heads/main", reviewed, newer);
    const diff = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    advance = async () => { await f.git("update-ref", "refs/heads/main", newer, reviewed); };
    await expect(f.workspaces.pushGitReview("workspace", { remote: "origin", remoteRef: "refs/heads/main",
      expectedRepositoryRevision: diff.repositoryRevision, expectedHeadRevision: reviewed }))
      .resolves.toMatchObject({ kind: "pushed", headRevision: reviewed });
    expect(await f.git("rev-parse", "HEAD")).toBe(newer);
    expect(await f.git("--git-dir", f.outside, "rev-parse", "refs/heads/main")).toBe(reviewed);
  } finally { await f.close(); }
});

it.skipIf(process.platform === "win32")("rejects a tag on the SSH branch push entry point", { timeout: 30_000 }, async () => {
  const f = await fixture({ ssh: true });
  try {
    await f.git("init", "--bare", "--quiet", f.outside);
    await f.git("remote", "add", "origin", f.outside);
    await f.git("commit", "--allow-empty", "-m", "base");
    const { repositoryRevision, headRevision } = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    const input = { remote: "origin", expectedRepositoryRevision: repositoryRevision, expectedHeadRevision: headRevision! };
    await expect(f.workspaces.pushGitReview("workspace", { ...input, remoteRef: "refs/tags/unexpected" }))
      .rejects.toMatchObject({ kind: "invalid" });
    expect(f.requests.some(request => gitArguments(request)[0] === "push")).toBe(false);
    expect(await f.git("--git-dir", f.outside, "tag", "--list")).toBe("");
    await expect(f.workspaces.pushGitReview("workspace", { ...input, remoteRef: "refs/heads/main" }))
      .resolves.toMatchObject({ kind: "pushed", headRevision });
    expect(await f.git("--git-dir", f.outside, "rev-parse", "refs/heads/main")).toBe(headRevision);
  } finally { await f.close(); }
});

it.skipIf(process.platform === "win32")("publishes a first SSH Review upstream and confirms only the observed remote commit after rejection", { timeout: 30_000 }, async () => {
  let advanceBeforePush: (() => Promise<void>) | undefined;
  const f = await fixture({ ssh: true, beforeProcess: async request => {
    if (gitArguments(request)[0] === "push") await advanceBeforePush?.();
  } });
  const remote = "team/upstream", remoteRef = "refs/heads/review/topic";
  try {
    await f.git("init", "--bare", "--quiet", f.outside);
    await f.git("remote", "add", remote, f.outside);
    await f.git("config", "branch.main.pushRemote", remote);
    await f.git("commit", "--allow-empty", "-m", "base");
    const review = () => f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    const first = await review();
    expect(first.pushTarget).toEqual({ remote, remoteRef: "refs/heads/main", hasUpstream: false });
    const push = (fence: { repositoryRevision: string; headRevision?: string }, expectedRemoteOid?: string) =>
      f.workspaces.pushGitReview("workspace", { remote, remoteRef, expectedRepositoryRevision: fence.repositoryRevision,
        expectedHeadRevision: fence.headRevision!, ...(expectedRemoteOid === undefined ? {} : { confirmForceWithLease: true, expectedRemoteOid }) });
    await expect(push(first)).resolves.toMatchObject({ kind: "pushed", headRevision: first.headRevision });
    expect(await f.git("config", "--get", "branch.main.remote")).toBe(remote);
    expect(await f.git("config", "--get", "branch.main.merge")).toBe(remoteRef);
    expect((await review()).pushTarget).toEqual({ remote, remoteRef, hasUpstream: true });

    const publisher = join(f.root, "..", "publisher");
    await f.git("clone", "--quiet", "--branch", "review/topic", f.outside, publisher);
    const publishGit = async (...args: string[]) => (await execFileAsync("git", args, { cwd: publisher, encoding: "utf8", windowsHide: true })).stdout.trim();
    const publish = async (message: string) => {
      await publishGit("-c", "user.name=Publisher", "-c", "user.email=publisher@example.invalid", "commit", "--allow-empty", "-m", message);
      await publishGit("push", "origin", `HEAD:${remoteRef}`);
      return publishGit("rev-parse", "HEAD");
    };
    const upstream = await publish("upstream changes");
    await f.git("commit", "--allow-empty", "-m", "reviewed changes");
    const reviewed = await review(), local = reviewed.headRevision;
    const readPublished = () => f.git("--git-dir", f.outside, "rev-parse", remoteRef);
    const lease = await push(reviewed);
    expect(lease).toEqual({ kind: "needs_force", remote, remoteRef, remoteOid: upstream, ahead: 1, behind: 1,
      repositoryRevision: reviewed.repositoryRevision, headRevision: local });
    expect(await readPublished()).toBe(upstream);
    expect((await review()).repositoryRevision).toBe(reviewed.repositoryRevision);

    let newer: string | undefined;
    advanceBeforePush = async () => { newer = await publish("upstream changes during confirmation"); };
    await expect(push(lease, upstream)).rejects.toMatchObject({ kind: "lease_expired" });
    advanceBeforePush = undefined;
    expect(newer).toBeDefined();
    expect(await readPublished()).toBe(newer);

    const refreshed = await push(await review());
    expect(refreshed).toMatchObject({ kind: "needs_force", remoteOid: newer, ahead: 1, behind: 2 });
    await expect(push(refreshed, newer)).resolves.toMatchObject({ kind: "pushed", headRevision: local });
    expect(await readPublished()).toBe(local);
    expect(f.requests.map(gitArguments).filter(args => args[0] === "push" && args.some(arg => arg.startsWith("--force")))
      .map(args => args.find(arg => arg.startsWith("--force")))).toEqual([
      `--force-with-lease=${remoteRef}:${upstream}`, `--force-with-lease=${remoteRef}:${newer}`
    ]);
  } finally { await f.close(); }
});

it.skipIf(process.platform === "win32")("keeps an independent paused SSH merge from Review Commit", { timeout: 30_000 }, async () => {
  const f = await fixture({ ssh: true });
  try {
    await f.git("commit", "--allow-empty", "-m", "base");
    await f.git("switch", "-c", "other");
    await f.git("commit", "--allow-empty", "-m", "other branch");
    const other = await f.git("rev-parse", "HEAD");
    await f.git("switch", "main");
    await f.git("commit", "--allow-empty", "-m", "main branch");
    const head = await f.git("rev-parse", "HEAD");
    await f.git("merge", "--no-commit", "other");
    const review = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    for (const includeUnstaged of [false, true]) {
      await expect(f.workspaces.commitGitReview("workspace", { message: "Review commit", expectedRepositoryRevision: review.repositoryRevision, includeUnstaged }))
        .rejects.toMatchObject({ kind: "unsupported" });
    }
    expect(await f.git("rev-parse", "HEAD")).toBe(head);
    expect(await f.git("rev-parse", "MERGE_HEAD")).toBe(other);
    expect(f.requests.some(request => ["add", "commit"].includes(gitArguments(request)[0] ?? ""))).toBe(false);

    await f.git("merge", "--abort");
    await writeFile(join(f.root, "note.txt"), "A new review change");
    const ready = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    await expect(f.workspaces.commitGitReview("workspace", { message: "Review commit", expectedRepositoryRevision: ready.repositoryRevision, includeUnstaged: true }))
      .resolves.toMatchObject({ headRevision: expect.stringMatching(/^[a-f0-9]{40}$/u) });
    expect(await f.git("log", "-1", "--format=%s")).toBe("Review commit");
  } finally { await f.close(); }
});

it("rejects every remote mutation through an intermediate link before delegating its effect", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.outside, "note.txt"), "Outside bytes"); await writeFile(join(f.root, "source.txt"), "Source");
    await symlink(f.outside, join(f.root, "link"), process.platform === "win32" ? "junction" : "dir");
    const write = vi.spyOn(f.files, "write"), rename = vi.spyOn(f.files, "rename"), remove = vi.spyOn(f.files, "remove");
    const revision = (await f.workspaces.list("workspace", "")).find(entry => entry.path === "source.txt")!.revision;
    const outsideRevision = `sha256:${createHash("sha256").update("Outside bytes").digest("hex")}:${Buffer.byteLength("Outside bytes")}`;
    const outsideInfo = await f.files.stat(join(f.root, "link", "note.txt"));
    const outsideEntryRevision = `remote-version:${outsideInfo.version}:${outsideInfo.kind}:${outsideInfo.mode}:${outsideInfo.size}:${outsideInfo.modifiedAt}`;
    const rootInfo = await f.files.stat(f.root), rootRevision = `remote-version:${rootInfo.version}:${rootInfo.kind}:${rootInfo.mode}:${rootInfo.size}:${rootInfo.modifiedAt}`;
    for (const action of [
      () => f.workspaces.list("workspace", "link", { recursive: true }),
      () => f.workspaces.deleteEntry("workspace", { path: ".", expectedRevision: rootRevision, confirmRecursive: true }),
      () => f.workspaces.createEntry("workspace", { path: "link/new.txt", kind: "file", expectedRevision: workspaceEntryAbsentRevision }),
      () => f.workspaces.writeTextFile("workspace", { path: "link/note.txt", text: "Changed", expectedRevision: outsideRevision }),
      () => f.workspaces.moveEntry("workspace", { sourcePath: "source.txt", destinationPath: "link/moved.txt", expectedRevision: revision }),
      () => f.workspaces.moveEntry("workspace", { sourcePath: "link/note.txt", destinationPath: "moved.txt", expectedRevision: outsideEntryRevision }),
      () => f.workspaces.copyEntry("workspace", { sourcePath: "source.txt", destinationPath: "link/copied.txt", expectedRevision: revision }),
      () => f.workspaces.copyEntry("workspace", { sourcePath: "link/note.txt", destinationPath: "copied.txt", expectedRevision: outsideEntryRevision }),
      () => f.workspaces.deleteEntry("workspace", { path: "link/note.txt", expectedRevision: outsideEntryRevision, confirmRecursive: false })
    ]) await expect(action()).rejects.toBeDefined();
    expect(write).not.toHaveBeenCalled(); expect(rename).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(await readFile(join(f.outside, "note.txt"), "utf8")).toBe("Outside bytes");
    await expect(f.workspaces.copyEntry("workspace", { sourcePath: "link", destinationPath: "copy", expectedRevision: revision })).rejects.toBeDefined();
  } finally { await f.close(); }
});

it("rejects a recursive Device peer delete when the parent is redirected before the agent executes", async () => {
  const f = await fixture();
  try {
    const parent = join(f.root, "parent"), retained = join(f.root, "retained-parent");
    await mkdir(join(parent, "tree"), { recursive: true });
    await mkdir(join(f.outside, "tree"));
    await writeFile(join(parent, "tree", "marker.txt"), "original project bytes");
    await writeFile(join(f.outside, "tree", "marker.txt"), "outside bytes");
    const entry = (await f.workspaces.list("workspace", "parent")).find(item => item.path === "parent/tree");
    expect(entry?.revision).toBeDefined();
    const remove = f.files.remove.bind(f.files);
    vi.spyOn(f.files, "remove").mockImplementationOnce(async (path, options) => {
      await rename(parent, retained);
      await symlink(f.outside, parent, process.platform === "win32" ? "junction" : "dir");
      return remove(path, options);
    });
    await expect(f.workspaces.deleteEntry("workspace", { path: "parent/tree", expectedRevision: entry!.revision,
      confirmRecursive: true })).rejects.toThrow();
    expect(await readFile(join(retained, "tree", "marker.txt"), "utf8")).toBe("original project bytes");
    expect(await readFile(join(f.outside, "tree", "marker.txt"), "utf8")).toBe("outside bytes");
  } finally { await f.close(); }
});

it("cancels an agent rename while its local path checks are pending", async () => {
  const f = await fixture();
  try {
    const source = join(f.root, "before.txt"), destination = join(f.root, "after.txt");
    await writeFile(source, "original project bytes");
    const cancellation = new AbortController();
    const pending = f.files.rename(source, destination, cancellation.signal);
    cancellation.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(await readFile(source, "utf8")).toBe("original project bytes");
    await expect(readFile(destination, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.close(); }
});

it("searches past 200 matches in one remote file with stable pages and exact totals", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "matches.txt"), Array.from({ length: 305 }, (_, index) => `match ${index + 1}`).join("\n"));
    const first = await f.workspaces.searchPage("workspace", "match", { maximumResults: 50, includeEntryRevisions: true });
    const later = await f.workspaces.searchPage("workspace", "match", { maximumResults: 50, offset: 200, includeEntryRevisions: true });
    const final = await f.workspaces.searchPage("workspace", "match", { maximumResults: 50, offset: 300 });
    expect(first).toMatchObject({ totalResults: 305, totalFiles: 1, truncated: true, nextOffset: 50 });
    const entry = (await f.workspaces.list("workspace")).find(candidate => candidate.path === "matches.txt");
    expect(entry?.revision).toMatch(/^remote-(?:meta|version):/u);
    expect(first.matches.every(match => match.entryRevision?.revision === entry?.revision && match.revision !== entry?.revision)).toBe(true);
    expect(later.matches[0]?.entryRevision).toEqual(entry);
    expect(later.matches[0]).toMatchObject({ path: "matches.txt", line: 201 });
    expect(later.revision).toBe(first.revision); expect(final.revision).toBe(first.revision);
    expect(final.matches).toHaveLength(5); expect(final.truncated).toBe(false); expect(final.nextOffset).toBeUndefined();
    expect(final.matches[0]?.entryRevision).toBeUndefined();
    expect(f.requests.filter(request => request.executable === "rg").every(request => request.args.includes("--sort") && !request.args.includes("--max-count"))).toBe(true);
  } finally { await f.close(); }
});

it.each([
  { query: "^", ending: "LF", lineEnding: "\n" },
  { query: "$", ending: "LF", lineEnding: "\n" },
  { query: "^", ending: "CRLF", lineEnding: "\r\n" },
  { query: "$", ending: "CRLF", lineEnding: "\r\n" }
])("keeps remote $query anchor ranges on Unicode $ending lines", { timeout: 30_000 }, async ({ query, lineEnding }) => {
  const f = await fixture();
  try {
    const text = "先🐾abc", byte = query === "^" ? 0 : Buffer.byteLength(text), column = query === "^" ? 1 : text.length + 1;
    await writeFile(join(f.root, "unicode.txt"), `${text}${lineEnding}${text}${lineEnding}`, "utf8");
    const result = await f.workspaces.searchPage("workspace", query, { regularExpression: true });
    expect(result).toMatchObject({ totalResults: 2, totalFiles: 1, truncated: false, matches: [1, 2].map(line => {
      const absoluteByte = (line - 1) * Buffer.byteLength(text + lineEnding) + byte;
      return { path: "unicode.txt", line, preview: text, column, endColumn: column,
        startByte: absoluteByte, endByte: absoluteByte, submatches: [{ startByte: byte, endByte: byte }] };
    }) });
  } finally { await f.close(); }
});

it("serializes the same paired-node file reached through parent and nested workspace roots", { timeout: 30_000 }, async () => {
  const f = await fixture(); let release!: () => void;
  try {
    await mkdir(join(f.root, "nested")); const nested = await realpath(join(f.root, "nested"));
    await writeFile(join(nested, "note.txt"), "old");
    await f.workspaces.register({ ...f.registration, id: "nested", root: nested,
      remote: { ...f.registration.remote, binding: { ...f.registration.remote.binding, workspaceRoot: nested } } });
    const revision = (await f.workspaces.preview("workspace", "nested/note.txt")).entry.revision;
    let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; }), original = f.files.write.bind(f.files);
    const write = vi.spyOn(f.files, "write").mockImplementationOnce(async request => { entered(); await blocked; return original(request); });
    const first = f.workspaces.writeTextFile("workspace", { path: "nested/note.txt", text: "first", expectedRevision: revision });
    await started;
    const second = f.workspaces.writeTextFile("nested", { path: "note.txt", text: "second", expectedRevision: revision });
    release(); await first;
    await expect(second).rejects.toMatchObject({ code: "WORKSPACE_TEXT_FILE_STALE" });
    expect(write).toHaveBeenCalledOnce(); expect(await readFile(join(nested, "note.txt"), "utf8")).toBe("first");
  } finally { release?.(); await f.close(); }
});

it("keeps a concurrently created destination and retires an old registration before any write", async () => {
  const f = await fixture();
  try {
    const original = f.files.write.bind(f.files);
    vi.spyOn(f.files, "write").mockImplementationOnce(async request => { await writeFile(request.path, "Other window"); return original(request); });
    await expect(f.workspaces.createEntry("workspace", { path: "new.txt", kind: "file", expectedRevision: workspaceEntryAbsentRevision })).rejects.toBeDefined();
    expect(await readFile(join(f.root, "new.txt"), "utf8")).toBe("Other window");
    const stat = f.files.stat.bind(f.files), writes = vi.spyOn(f.files, "write"); writes.mockClear();
    vi.spyOn(f.files, "stat").mockImplementationOnce(async (...args) => {
      const result = await stat(...args); await f.remote.register(f.registration); return result;
    });
    await expect(f.workspaces.createEntry("workspace", { path: "stale.txt", kind: "file", expectedRevision: workspaceEntryAbsentRevision })).rejects.toBeDefined();
    expect(writes).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(["text", "binary", "untracked"])("binds remote Git mutations to %s content, including a second edit", { timeout: 30_000 }, async kind => {
  const f = await fixture();
  try {
    const file = join(f.root, "note.dat"), bytes = (value: number) => kind === "binary" ? Buffer.from([0, value, 0, 0]) : Buffer.from(`Edit ${value}\n`);
    await writeFile(file, bytes(1)); await f.git("add", "-A"); await f.git("commit", "-m", "base");
    if (kind === "untracked") await f.git("rm", "--cached", "note.dat");
    await writeFile(file, bytes(2)); const before = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    await writeFile(file, bytes(3)); const after = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    expect(after.repositoryRevision).not.toBe(before.repositoryRevision);
    await expect(f.workspaces.applyGitDiff("workspace", { action: "revert", source: "unstaged", target: "hunk", path: "note.dat", hunkIndex: 0,
      expectedRepositoryRevision: after.repositoryRevision, confirmRevert: false })).rejects.toMatchObject({ kind: "invalid" });
    await expect(f.workspaces.applyGitDiff("workspace", { action: "revert", source: "unstaged", target: "file", path: "note.dat", expectedRepositoryRevision: before.repositoryRevision, confirmRevert: true })).rejects.toMatchObject({ kind: "stale" });
    await expect(f.workspaces.applyGitDiffHunk("workspace", { action: "stage", source: "unstaged", path: "note.dat", hunkIndex: 0, expectedRepositoryRevision: before.repositoryRevision })).rejects.toMatchObject({ kind: "stale" });
    await expect(f.workspaces.commitGitReview("workspace", { message: "Stale commit", includeUnstaged: true, expectedRepositoryRevision: before.repositoryRevision })).rejects.toMatchObject({ kind: "stale" });
    expect(await readFile(file)).toEqual(bytes(3));
  } finally { await f.close(); }
});

it("reads image sides from the index, parent commit and merge base on the remote workspace", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const file = join(f.root, "image.png"), bytes = (value: number) => Buffer.from([0, value, 0, 0]);
    const review = async (source: "unstaged" | "staged" | "commit" | "branch", sourceRevision?: string) => {
      const input = { source, ...(sourceRevision ? { sourceRevision } : {}) }, diff = await f.workspaces.gitReviewDiff("workspace", input);
      return f.workspaces.readGitDiffImage("workspace", { ...input, path: "image.png", expectedRepositoryRevision: diff.repositoryRevision,
        ...(diff.mergeBaseRevision ? { expectedMergeBaseRevision: diff.mergeBaseRevision } : {}) });
    };
    await writeFile(file, bytes(1)); await f.git("add", "-A"); await f.git("commit", "-m", "base"); const base = await f.git("rev-parse", "HEAD");
    const first = await review("commit", base); expect(first.oldImage.present).toBe(false); expect(first.newImage.bytes).toEqual(bytes(1));
    await f.git("checkout", "-b", "comparison"); await writeFile(file, bytes(9)); await f.git("add", "-A"); await f.git("commit", "-m", "comparison");
    const comparison = await f.git("rev-parse", "HEAD"); await f.git("checkout", "main");
    await writeFile(file, bytes(2)); await f.git("add", "-A"); await f.git("commit", "-m", "feature"); const head = await f.git("rev-parse", "HEAD");
    await writeFile(file, bytes(3)); await f.git("add", "-A"); await writeFile(file, bytes(4));
    const staged = await review("staged"), unstaged = await review("unstaged"), commit = await review("commit", head), branch = await review("branch", comparison);
    expect(staged.oldImage.bytes).toEqual(bytes(2)); expect(staged.newImage.bytes).toEqual(bytes(3));
    expect(unstaged.oldImage.bytes).toEqual(bytes(3)); expect(unstaged.newImage.bytes).toEqual(bytes(4));
    expect(commit.oldImage.bytes).toEqual(bytes(1)); expect(commit.newImage.bytes).toEqual(bytes(2));
    expect(branch.oldImage.bytes).toEqual(bytes(1)); expect(branch.newImage.bytes).toEqual(bytes(2));
    await writeFile(file, Buffer.alloc(5 * 1024 * 1024)); await f.git("add", "image.png");
    const large = (await review("staged")).newImage;
    expect(large).toMatchObject({ present: true, tooLarge: true }); expect(large.bytes).toBeUndefined();
  } finally { await f.close(); }
});

it.each(["ssh", "device_peer"] as const)("reads the first-parent merge patch over %s with literal path scope", { timeout: 30_000 }, async kind => {
  const f = await fixture({ ssh: kind === "ssh" });
  try {
    const selected = "report[1].txt", excluded = "report1.txt";
    await writeFile(join(f.root, "base.txt"), "root content\n");
    await f.git("add", "-A"); await f.git("commit", "-m", "root");
    const root = await f.git("rev-parse", "HEAD");
    await writeFile(join(f.root, "first.txt"), "only on first parent\n");
    await f.git("add", "-A"); await f.git("commit", "-m", "first parent");
    const first = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "--detach", root);
    await writeFile(join(f.root, selected), "merged selected\n");
    await writeFile(join(f.root, excluded), "merged sibling\n");
    await f.git("add", "-A"); await f.git("commit", "-m", "second parent");
    const second = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "main"); await f.git("merge", "--no-ff", "-m", "merge", second);
    const head = await f.git("rev-parse", "HEAD");
    const review = await f.workspaces.gitReviewDiff("workspace", { source: "commit", sourceRevision: head });
    expect(review).toMatchObject({ baseRevision: first, headRevision: head, sourceRevision: head, index: "", workingTree: "" });
    expect(review.comparison).toContain("+merged selected");
    expect(review.comparison).toContain("+merged sibling");
    expect(review.comparison).not.toContain("+only on first parent");
    const scoped = await f.workspaces.gitReviewDiff("workspace", { source: "commit", sourceRevision: head, paths: [selected] });
    expect(scoped.comparison).toContain("+merged selected");
    expect(scoped.comparison).not.toContain("+merged sibling");
    const initial = await f.workspaces.gitReviewDiff("workspace", { source: "commit", sourceRevision: root });
    expect(initial.baseRevision).toBeUndefined();
    expect(initial.comparison).toContain("+root content");
  } finally { await f.close(); }
});

it.each(["ssh", "device_peer"] as const)("pins explicit HEAD only on the initial trusted %s commit Review", { timeout: 30_000 }, async kind => {
  const f = await fixture({ ssh: kind === "ssh" });
  try {
    const path = "report[1].txt", image = "image.png";
    await f.git("commit", "--allow-empty", "-m", "root");
    const parent = await f.git("rev-parse", "HEAD");
    await writeFile(join(f.root, path), "selected\n");
    await writeFile(join(f.root, "report1.txt"), "not selected\n");
    const bytes = Buffer.from([0, 7, 0, 0]);
    await writeFile(join(f.root, image), bytes);
    await f.git("add", "-A"); await f.git("commit", "-m", "reviewed");
    const head = await f.git("rev-parse", "HEAD");
    const input = { source: "commit", sourceRevision: "HEAD" } as const;
    const review = await f.workspaces.gitReviewDiff("workspace", { ...input, paths: [path, image] });
    expect(review).toMatchObject({ source: "commit", sourceRevision: head, headRevision: head, baseRevision: parent });
    expect(review.comparison).toContain("+selected");
    expect(review.comparison).not.toContain("+not selected");
    expect(f.requests.map(gitArguments).find(args => args[0] === "rev-list")).toEqual(["rev-list", "--parents", "-n", "1", head]);
    const fence = { ...input, expectedRepositoryRevision: review.repositoryRevision };
    const pinned = { ...fence, sourceRevision: review.sourceRevision! };
    await expect(f.workspaces.readGitReviewFile("workspace", { ...pinned, path })).resolves.toMatchObject({ text: "selected\n" });
    expect((await f.workspaces.readGitDiffImage("workspace", { ...pinned, path: image })).newImage.bytes).toEqual(bytes);

    await f.workspaces.register({ ...f.registration, id: "untrusted", trusted: false });
    const invalid = { kind: "invalid" };
    await expect(f.workspaces.gitReviewDiff("untrusted", input)).rejects.toMatchObject(invalid);
    await expect(f.workspaces.gitReviewDiff("workspace", fence)).rejects.toMatchObject(invalid);
    await expect(f.workspaces.gitReviewDiff("workspace", { ...input, expectedMergeBaseRevision: parent })).rejects.toMatchObject(invalid);
    await expect(f.workspaces.readGitReviewFile("workspace", { ...fence, path })).rejects.toMatchObject(invalid);
    await expect(f.workspaces.readGitDiffImage("workspace", { ...fence, path: image })).rejects.toMatchObject(invalid);
    await expect(f.workspaces.gitReviewDiff("workspace", { ...input, sourceRevision: "HEAD^" })).rejects.toMatchObject(invalid);
    expect(f.requests.every(request => request.executable === "git" && !request.args.includes("HEAD^"))).toBe(true);
  } finally { await f.close(); }
});

it.each(["ssh", "device_peer"] as const)("discards the pinned %s comparison if HEAD moves during the first-parent read", { timeout: 30_000 }, async kind => {
  let advance: (() => Promise<void>) | undefined;
  const f = await fixture({ ssh: kind === "ssh", beforeProcess: async request => {
    if (gitArguments(request)[0] === "rev-list") await advance?.();
  } });
  try {
    await f.git("commit", "--allow-empty", "-m", "root");
    await f.git("commit", "--allow-empty", "-m", "reviewed");
    const head = await f.git("rev-parse", "HEAD");
    await f.git("commit", "--allow-empty", "-m", "late");
    const newer = await f.git("rev-parse", "HEAD");
    await f.git("update-ref", "refs/heads/main", head, newer);
    advance = async () => { await f.git("update-ref", "refs/heads/main", newer, head); };
    const request = () => f.workspaces.gitReviewDiff("workspace", { source: "commit", sourceRevision: "HEAD" });
    await expect(request()).rejects.toMatchObject({ kind: "stale" });
    expect(await f.git("rev-parse", "HEAD")).toBe(newer);
    expect(f.requests.map(gitArguments).find(args => args[0] === "rev-list")).toEqual(["rev-list", "--parents", "-n", "1", head]);
    advance = async () => { f.retire(); };
    await expect(request()).rejects.toThrow("Route retired.");
  } finally { await f.close(); }
});

it("rejects the parent repository of a remote project before reading or changing Git content", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    const childRoot = join(f.root, "project"); await mkdir(childRoot);
    await writeFile(join(childRoot, "inside.txt"), "inside base\n"); await writeFile(join(f.root, "sibling.txt"), "outside base\n");
    await f.git("add", "-A"); await f.git("commit", "-m", "base");
    const head = await f.git("rev-parse", "HEAD");
    await writeFile(join(childRoot, "inside.txt"), "inside changed\n"); await writeFile(join(f.root, "sibling.txt"), "outside changed\n");
    const revision = (await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" })).repositoryRevision;
    await f.workspaces.register({ ...f.registration, id: "child", root: childRoot,
      remote: { ...f.registration.remote, binding: { ...f.registration.remote.binding, workspaceRoot: childRoot } } });
    f.requests.length = 0;
    for (const operation of [
      () => f.workspaces.gitState("child"),
      () => f.workspaces.gitReviewDiff("child", { source: "unstaged" }),
      () => f.workspaces.gitReviewDiff("child", { source: "commit", sourceRevision: "HEAD" }),
      () => f.workspaces.readGitDiffFile("child", { path: "inside.txt", source: "workingTree", expectedRepositoryRevision: revision }),
      () => f.workspaces.applyGitDiff("child", { action: "revert", source: "unstaged", target: "file", path: "inside.txt", expectedRepositoryRevision: revision, confirmRevert: true }),
      () => f.workspaces.commitGitReview("child", { message: "Do not commit outside this project", includeUnstaged: true, expectedRepositoryRevision: revision }),
      () => f.workspaces.pushGitReview("child", { remote: "origin", remoteRef: "refs/heads/main", expectedHeadRevision: head, expectedRepositoryRevision: revision })
    ]) await expect(operation()).rejects.toMatchObject({ kind: "unsupported" });
    expect(f.requests.every(request => request.executable === "git" && request.args.includes("--show-toplevel"))).toBe(true);
    expect(await f.git("rev-parse", "HEAD")).toBe(head); expect(await f.git("diff", "--cached")).toBe("");
    expect(await readFile(join(f.root, "sibling.txt"), "utf8")).toBe("outside changed\n");

    await f.workspaces.register({ ...f.registration, id: "non-git", root: f.outside,
      remote: { ...f.registration.remote, binding: { ...f.registration.remote.binding, workspaceRoot: f.outside } } });
    expect(await f.workspaces.gitState("non-git")).toMatchObject({ repository: false, dirty: false, changes: [] });
  } finally { await f.close(); }
});

it.each(["stage", "unstage", "revert"] as const)("applies remote %s only to the literal selected filename", { timeout: 30_000 }, async action => {
  const f = await fixture();
  try {
    const selected = "report[1].txt", other = "report1.txt";
    for (const name of [selected, other]) await writeFile(join(f.root, name), "base\n");
    await f.git("add", "-A"); await f.git("commit", "-m", "base");
    for (const name of [selected, other]) await writeFile(join(f.root, name), `changed ${name}\n`);
    if (action === "unstage") await f.git("add", "-A");
    const source = action === "unstage" ? "staged" : "unstaged";
    const diff = await f.workspaces.gitReviewDiff("workspace", { source, paths: [selected] });
    expect(diff[source === "staged" ? "index" : "workingTree"]).not.toContain(`b/${other}`);
    await f.workspaces.applyGitDiff("workspace", { action, source, target: "file", path: selected,
      expectedRepositoryRevision: diff.repositoryRevision, ...(action === "revert" ? { confirmRevert: true } : {}) });
    expect(await f.git("diff", "--cached", "--name-only")).toBe(action === "stage" ? selected : action === "unstage" ? other : "");
    expect(await readFile(join(f.root, other), "utf8")).toBe(`changed ${other}\n`);
    expect(await readFile(join(f.root, selected), "utf8")).toBe(action === "revert" ? "base\n" : `changed ${selected}\n`);
  } finally { await f.close(); }
});

it("stages a literal remote hunk without including a matching sibling path", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    for (const name of ["note[1].txt", "note1.txt"]) await writeFile(join(f.root, name), "before\n");
    await f.git("add", "-A"); await f.git("commit", "-m", "base");
    for (const name of ["note[1].txt", "note1.txt"]) await writeFile(join(f.root, name), "after\n");
    const diff = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    await f.workspaces.applyGitDiffHunk("workspace", { action: "stage", source: "unstaged", path: "note[1].txt", hunkIndex: 0, expectedRepositoryRevision: diff.repositoryRevision });
    expect(await f.git("diff", "--cached", "--name-only")).toBe("note[1].txt");
  } finally { await f.close(); }
});

it("shows bounded untracked remote files and safely stages or discards an exact file", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "seed.txt"), "base\n"); await f.git("add", "-A"); await f.git("commit", "-m", "base");
    await mkdir(join(f.root, "new"));
    await writeFile(join(f.root, "new", "note[1].txt"), "selected new content\n");
    await writeFile(join(f.root, "new", "note1.txt"), "other new content\n");
    await writeFile(join(f.root, "asset.bin"), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(f.root, "large.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, "x"));
    const state = await f.workspaces.gitState("workspace");
    expect(state.changes.map(change => change.path).sort()).toEqual(["asset.bin", "large.txt", "new/note1.txt", "new/note[1].txt"].sort());
    const before = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    expect(before.workingTree).toContain("+selected new content"); expect(before.workingTree).toContain("+other new content");
    expect(before.workingTree).toContain("asset.bin"); expect(before.workingTree).toContain("large.txt");
    expect(Buffer.byteLength(before.workingTree)).toBeLessThan(4_096);
    await f.workspaces.applyGitDiff("workspace", { action: "stage", source: "unstaged", target: "file", path: "new/note[1].txt", expectedRepositoryRevision: before.repositoryRevision });
    expect(await f.git("diff", "--cached", "--name-only")).toBe("new/note[1].txt");
    const afterStage = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged" });
    await expect(f.workspaces.applyGitDiff("workspace", { action: "revert", source: "unstaged", target: "file", path: "new/note1.txt", expectedRepositoryRevision: afterStage.repositoryRevision, confirmRevert: false })).rejects.toMatchObject({ kind: "invalid" });
    await f.workspaces.applyGitDiff("workspace", { action: "revert", source: "unstaged", target: "file", path: "new/note1.txt", expectedRepositoryRevision: afterStage.repositoryRevision, confirmRevert: true });
    await expect(readFile(join(f.root, "new", "note1.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(f.root, "new", "note[1].txt"), "utf8")).toBe("selected new content\n");
    expect(await readFile(join(f.root, "asset.bin"))).toEqual(Buffer.from([0, 1, 2, 3]));
  } finally { await f.close(); }
});

it("keeps one remote rename with its original path and unstages both sides together", { timeout: 30_000 }, async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "old[1].txt"), "unchanged rename content\n"); await f.git("add", "-A"); await f.git("commit", "-m", "base");
    await f.git("mv", "--", "old[1].txt", "new[1].txt");
    expect((await f.workspaces.gitState("workspace")).changes).toEqual([{ path: "new[1].txt", originalPath: "old[1].txt", index: "R", worktree: " " }]);
    const diff = await f.workspaces.gitReviewDiff("workspace", { source: "staged" });
    await f.workspaces.applyGitDiff("workspace", { action: "unstage", source: "staged", target: "file", path: "new[1].txt", oldPath: "old[1].txt", expectedRepositoryRevision: diff.repositoryRevision });
    expect(await f.git("diff", "--cached")).toBe("");
    expect(await readFile(join(f.root, "new[1].txt"), "utf8")).toBe("unchanged rename content\n");
    await expect(readFile(join(f.root, "old[1].txt"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await f.close(); }
});

it.each(["stage", "revert"] as const)("applies the displayed untracked remote hunk for %s", { timeout: 30_000 }, async action => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, "seed.txt"), "base\n"); await f.git("add", "-A"); await f.git("commit", "-m", "base");
    const selected = "new[1].txt", other = "new1.txt";
    await writeFile(join(f.root, selected), "first new line\nsecond new line\n");
    await writeFile(join(f.root, other), "keep this sibling\n");
    const diff = await f.workspaces.gitReviewDiff("workspace", { source: "unstaged", paths: [selected] });
    expect(diff.workingTree).toContain("@@ -0,0 +1,2 @@");
    const input = { action, source: "unstaged" as const, path: selected, hunkIndex: 0, expectedRepositoryRevision: diff.repositoryRevision };
    if (action === "revert") await expect(f.workspaces.applyGitDiffHunk("workspace", input)).rejects.toMatchObject({ kind: "invalid" });
    const revision = await f.workspaces.applyGitDiffHunk("workspace", { ...input, confirmRevert: action === "revert" });
    if (action === "stage") {
      expect(await f.git("diff", "--cached", "--name-only")).toBe(selected);
      await f.workspaces.applyGitDiffHunk("workspace", { action: "unstage", source: "staged", path: selected, hunkIndex: 0, expectedRepositoryRevision: revision });
      expect(await f.git("diff", "--cached")).toBe("");
      expect(await readFile(join(f.root, selected), "utf8")).toBe("first new line\nsecond new line\n");
    } else await expect(readFile(join(f.root, selected))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(f.root, other), "utf8")).toBe("keep this sibling\n");
  } finally { await f.close(); }
});

it("streams remote content and empty-directory changes and releases its watcher on cancellation", { timeout: 15_000 }, async () => {
  const f = await fixture(), abort = new AbortController();
  const watcher = f.workspaces.watchChanges({ kind: "workspace", workspaceId: "workspace" }, abort.signal);
  try {
    const file = join(f.root, "note.txt"); await writeFile(file, "before");
    expect((await watcher.next()).value?.kind).toBe("resync");
    for (const mutate of [() => writeFile(file, "after!"), () => mkdir(join(f.root, "empty")), () => rmdir(join(f.root, "empty"))]) {
      const next = watcher.next(); await mutate(); expect((await next).value?.kind).toBe("resync");
    }
    const pending = watcher.next(); abort.abort(); expect((await pending).done).toBe(true);
  } finally { abort.abort(); await watcher.return(undefined); await f.close(); }
});

it.each(["ssh", "device_peer"] as const)("resolves remote %s branch default/named refs and named commit refs to immutable SHAs", { timeout: 30_000 }, async kind => {
  const f = await fixture({ ssh: kind === "ssh" });
  try {
    await writeFile(join(f.root, "base.txt"), "base\n");
    await f.git("add", "-A");
    await f.git("commit", "-m", "base");
    const baseSha = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "-b", "feature/review");
    await writeFile(join(f.root, "feature.txt"), "feature line\n");
    await f.git("add", "-A");
    await f.git("commit", "-m", "feature work");
    const featureSha = await f.git("rev-parse", "HEAD");

    // Default branch base resolution (omitted sourceRevision) resolves main -> immutable SHA.
    const defaultBranch = await f.workspaces.gitReviewDiff("workspace", { source: "branch" });
    expect(defaultBranch).toMatchObject({
      source: "branch",
      sourceRevision: baseSha,
      baseRevision: baseSha,
      headRevision: featureSha,
      mergeBaseRevision: baseSha,
      resolvedBaseRef: "main"
    });
    expect(defaultBranch.comparison).toContain("+feature line");

    // Named branch ref resolution resolves main -> immutable SHA and echoes requestedBaseRef.
    const namedBranch = await f.workspaces.gitReviewDiff("workspace", { source: "branch", sourceRevision: "main" });
    expect(namedBranch).toMatchObject({
      source: "branch",
      sourceRevision: baseSha,
      requestedBaseRef: "main",
      resolvedBaseRef: "main"
    });

    // Missing named branch falls back to default base with requested_base_missing warning.
    const missingBranch = await f.workspaces.gitReviewDiff("workspace", { source: "branch", sourceRevision: "does-not-exist" });
    expect(missingBranch).toMatchObject({
      source: "branch",
      sourceRevision: baseSha,
      requestedBaseRef: "does-not-exist",
      resolvedBaseRef: "main",
      branchBaseWarning: { kind: "requested_base_missing", requestedBaseRef: "does-not-exist", resolvedBaseRef: "main" }
    });

    // Named commit ref resolves to immutable SHA and rejects fenced/untrusted symbolic calls.
    const namedCommit = await f.workspaces.gitReviewDiff("workspace", { source: "commit", sourceRevision: "feature/review" });
    expect(namedCommit).toMatchObject({
      source: "commit",
      sourceRevision: featureSha,
      headRevision: featureSha,
      baseRevision: baseSha
    });
    expect(namedCommit.comparison).toContain("+feature line");

    await f.workspaces.register({ ...f.registration, id: "untrusted", trusted: false });
    await expect(f.workspaces.gitReviewDiff("untrusted", { source: "branch" })).rejects.toMatchObject({ kind: "invalid" });
    await expect(f.workspaces.gitReviewDiff("untrusted", { source: "commit", sourceRevision: "feature/review" })).rejects.toMatchObject({ kind: "invalid" });
    await expect(f.workspaces.gitReviewDiff("workspace", {
      source: "branch",
      sourceRevision: "main",
      expectedRepositoryRevision: namedBranch.repositoryRevision
    })).rejects.toMatchObject({ kind: "invalid" });
    await expect(f.workspaces.readGitReviewFile("workspace", {
      source: "branch",
      sourceRevision: namedBranch.sourceRevision!,
      expectedRepositoryRevision: namedBranch.repositoryRevision,
      expectedMergeBaseRevision: namedBranch.mergeBaseRevision,
      path: "feature.txt"
    })).resolves.toMatchObject({ text: "feature line\n" });
  } finally { await f.close(); }
});

it.each(["ssh", "device_peer"] as const)("fences every %s branch patch reload with the selected merge base", { timeout: 30_000 }, async kind => {
  const f = await fixture({ ssh: kind === "ssh" });
  try {
    await writeFile(join(f.root, "base"), "base\n");
    await f.git("add", ".");
    await f.git("commit", "-m", "root");
    const base = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "-b", "work");
    await writeFile(join(f.root, "child"), "work\n");
    await f.git("add", ".");
    await f.git("commit", "-m", "child");
    const request = { source: "branch" as const, sourceRevision: base };
    const initial = await f.workspaces.gitReviewDiff("workspace", request);
    const reload = { ...request, paths: ["child"], expectedRepositoryRevision: initial.repositoryRevision };
    await expect(f.workspaces.gitReviewDiff("workspace", {
      ...reload, expectedMergeBaseRevision: initial.headRevision
    })).rejects.toMatchObject({ kind: "stale" });
    await expect(f.workspaces.gitReviewDiff("workspace", reload)).rejects.toMatchObject({ kind: "invalid" });
    await expect(f.workspaces.gitReviewDiff("workspace", {
      ...reload, expectedMergeBaseRevision: initial.mergeBaseRevision
    })).resolves.toMatchObject({ comparison: expect.stringContaining("+work"), mergeBaseRevision: base });
  } finally { await f.close(); }
});

it.each(["local", "ssh", "device_peer"] as const)("reloads %s Review renames by destination without merging adjacent patches", { timeout: 60_000 }, async kind => {
  const f = await fixture({ ssh: kind === "ssh" });
  const service = kind === "local" ? new WorkspaceService() : f.workspaces;
  try {
    if (kind === "local") await service.register({ id: "workspace", root: f.root, displayName: "Project", trusted: true });
    const old = "旧 [1].txt", path = "diff --git new [1].txt";
    const seed = "first line\nmore lines to retain similarity\nthird line\nfourth line\n";
    await writeFile(join(f.root, old), seed);
    await writeFile(join(f.root, "old.bin"), Buffer.from([0, 1, 2, 3]));
    await f.git("add", ".");
    await f.git("commit", "-m", "root");
    const base = await f.git("rev-parse", "HEAD");
    await f.git("checkout", "-b", "moves");
    await f.git("config", "diff.renames", "false");
    await f.git("config", "status.renames", "false");
    await f.git("mv", "--", old, path);
    await f.git("mv", "old.bin", "new.bin");
    await writeFile(join(f.root, path), seed + "indexed\n");
    await writeFile(join(f.root, "diff --git new 1.txt"), "sibling\n");
    await f.git("add", ".");
    await writeFile(join(f.root, path), seed + "indexed\nlocal\n");
    const verify = async (source: "staged" | "commit" | "branch", sourceRevision?: string) => {
      const request = { source, ...(sourceRevision && { sourceRevision }), ignoreWhitespace: true };
      const all = await service.gitReviewDiff("workspace", request);
      const single = await service.gitReviewDiff("workspace", {
        ...request, paths: [path], expectedRepositoryRevision: all.repositoryRevision,
        ...(all.mergeBaseRevision && { expectedMergeBaseRevision: all.mergeBaseRevision })
      });
      const patch = source === "staged" ? single.index : single.comparison;
      const parsed = parseWorkspaceDiff("workspace", patch);
      expect(parsed.files.map(file => [file.oldRelativePath, file.relativePath])).toEqual([[old, path]]);
      expect(patch).toContain("+indexed");
      expect(patch).not.toContain("sibling");
      expect(patch).not.toContain("+local");
    };
    await verify("staged");
    const binary = await service.gitReviewDiff("workspace", { source: "staged", paths: ["new.bin"] });
    expect(parseWorkspaceDiff("workspace", binary.index).files).toMatchObject([{ oldRelativePath: "old.bin", relativePath: "new.bin" }]);
    const unstaged = await service.gitReviewDiff("workspace", { source: "unstaged", paths: [path] });
    expect(unstaged.workingTree).toContain("+local");
    expect(unstaged.workingTree).not.toContain("rename from");
    await f.git("commit", "-m", "move files");
    await verify("commit", await f.git("rev-parse", "HEAD"));
    await verify("branch", base);
  } finally {
    if (kind === "local") await service.close();
    await f.close();
  }
});

it.each(["local", "ssh", "device_peer"] as const)("separates %s Review gitlinks and child patches under custom diff configuration", { timeout: 60_000 }, async kind => {
  const f = await fixture({ ssh: kind === "ssh" });
  const service = kind === "local" ? new WorkspaceService() : f.workspaces;
  try {
    if (kind === "local") await service.register({ id: "workspace", root: f.root, displayName: "Project", trusted: true });
    await f.git("config", "diff.submodule", kind === "ssh" ? "diff" : "log");
    await f.git("config", "diff.noPrefix", "true");
    await f.git("config", "color.diff", "always");
    await writeFile(join(f.root, "space.txt"), "a b\n");
    await f.git("add", "space.txt");
    await f.git("commit", "-m", "root");
    const seed = await f.git("rev-parse", "HEAD");
    await f.git("update-index", "--add", "--cacheinfo", `160000,${seed},lib`);
    await f.git("commit", "-m", "add submodule pointer");
    await f.git("checkout", "-b", "changes");
    await f.git("rm", "--cached", "lib");
    await mkdir(join(f.root, "lib"), { recursive: true });
    await writeFile(join(f.root, "lib", "child.txt"), "child content\n");
    const marker = "notes diff --git b/report.txt";
    await mkdir(join(f.root, "notes diff --git b"));
    await writeFile(join(f.root, marker), "meaningful\n");
    await writeFile(join(f.root, "space.txt"), "a   b\n");
    await f.git("add", ".");
    const check = (patch: string) => {
      const { files } = parseWorkspaceDiff("workspace", patch);
      expect(files.map(file => file.relativePath)).toEqual(["lib", "lib/child.txt", marker]);
      expect(files.map(file => file.hunks.flatMap(hunk => hunk.lines.map(line => line.text))))
        .toEqual([["Subproject commit " + seed], ["child content"], ["meaningful"]]);
    };
    const read = (source: "staged" | "unstaged" | "commit" | "branch", sourceRevision?: string, paths?: string[]) =>
      service.gitReviewDiff("workspace", { source, ignoreWhitespace: true, ...(sourceRevision && { sourceRevision }), ...(paths && { paths }) });
    check((await read("staged")).index);
    await f.git("commit", "-m", "replace pointer with directory");
    const head = await f.git("rev-parse", "HEAD");
    check((await read("commit", head)).comparison);
    check((await read("branch", "main")).comparison);
    await writeFile(join(f.root, marker), "amended\n");
    const single = (await read("unstaged", undefined, [marker])).workingTree;
    expect(parseWorkspaceDiff("workspace", single).files.map(file => file.relativePath)).toEqual([marker]);
    expect(single).toContain("+amended");
  } finally {
    if (kind === "local") await service.close();
    await f.close();
  }
});

it("caps oversized single files and multi-file diffs while preserving headers and setting truncated", () => {
  const lockfileLines = Array.from({ length: 40 }, (_, i) => `+lock-line-${i}`).join("\n");
  const raw = [
    "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
    "--- a/pnpm-lock.yaml",
    "+++ b/pnpm-lock.yaml",
    "@@ -0,0 +1,40 @@",
    lockfileLines,
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,1 +1,2 @@",
    " const a = 1;",
    "+const b = 2;",
    "diff --git a/src/extra.ts b/src/extra.ts",
    "--- a/src/extra.ts",
    "+++ b/src/extra.ts",
    "@@ -1,1 +1,2 @@",
    " const c = 3;",
    "+const d = 4;"
  ].join("\n");

  // Oversized single lockfile omits its hunks without starving smaller sibling files.
  const singleCapped = parseWorkspaceDiff("ws-1", raw, undefined, { maxSingleFileLines: 10, maxTotalLines: 100 });
  expect(singleCapped.truncated).toBe(true);
  expect(singleCapped.omittedFileCount).toBe(1);
  expect(singleCapped.omittedLineCount).toBe(40);
  expect(singleCapped.totalFileCount).toBe(3);
  expect(singleCapped.files.map(file => ({
    path: file.relativePath,
    hunks: file.hunks.length,
    patchOmitted: file.patchOmitted,
    omittedLineCount: file.omittedLineCount
  }))).toEqual([
    { path: "pnpm-lock.yaml", hunks: 0, patchOmitted: true, omittedLineCount: 40 },
    { path: "src/app.ts", hunks: 1, patchOmitted: undefined, omittedLineCount: undefined },
    { path: "src/extra.ts", hunks: 1, patchOmitted: undefined, omittedLineCount: undefined }
  ]);

  // Multi-file maxFiles cap preserves remaining headers with truncated=true and omission counts.
  const countCapped = parseWorkspaceDiff("ws-1", raw, undefined, { maxFiles: 2 });
  expect(countCapped.truncated).toBe(true);
  expect(countCapped.omittedFileCount).toBe(1);
  expect(countCapped.omittedLineCount).toBe(2);
  expect(countCapped.totalFileCount).toBe(3);
  expect(countCapped.files.map(file => ({
    path: file.relativePath,
    hunks: file.hunks.length,
    patchOmitted: file.patchOmitted,
    omittedLineCount: file.omittedLineCount
  }))).toEqual([
    { path: "pnpm-lock.yaml", hunks: 1, patchOmitted: undefined, omittedLineCount: undefined },
    { path: "src/app.ts", hunks: 1, patchOmitted: undefined, omittedLineCount: undefined },
    { path: "src/extra.ts", hunks: 0, patchOmitted: true, omittedLineCount: 2 }
  ]);

  // Hard file cap drops trailing files from the returned list while keeping exact total/omitted counts.
  const hardCapped = parseWorkspaceDiff("ws-1", raw, undefined, { maxFiles: 2, hardMaxFiles: 2 });
  expect(hardCapped.truncated).toBe(true);
  expect(hardCapped.files.map(file => file.relativePath)).toEqual(["pnpm-lock.yaml", "src/app.ts"]);
  expect(hardCapped.totalFileCount).toBe(3);
  expect(hardCapped.omittedFileCount).toBe(1);
  expect(hardCapped.omittedLineCount).toBe(2);

  // alreadyTruncated propagates even when parsed chunk is small.
  const inherited = parseWorkspaceDiff("ws-1", "diff --git a/a.ts b/a.ts\n@@ -1,1 +1,1 @@\n+x\n", undefined, { alreadyTruncated: true });
  expect(inherited.truncated).toBe(true);
  expect(inherited.totalFileCount).toBe(1);
});
