import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationalStore, operationBodyHash } from "@joko/store";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { FileDelivery } from "./file-delivery.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { networkReplyBytes } from "./partner-network-reply-files.js";
import type { RemoteWorkspaceAuthority } from "./remote-execution-router.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });

async function fixture(ssh = false) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "joko-deliver-")));
  const store = new OperationalStore(join(directory, "operations.db"));
  cleanup.push(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const root = join(directory, "project");
  await mkdir(root);
  const targetId = "target", sessionId = "task", now = Date.now();
  const binding = { kind: "ssh" as const, hostTargetId: targetId, hostId: "ssh-original", workspaceRoot: "/project" };
  store.upsertBackend({ id: "backend", displayName: "Backend", version: "test", health: "healthy", adapterKind: "pi", instanceGeneration: 0,
    installationState: "installed", authenticationState: "not_required", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: targetId, backendId: "backend", displayName: "Project", workspaceRoot: ssh ? binding.workspaceRoot : root,
    managed: false, trusted: true, ...(ssh ? { remoteWorkspace: binding } : {}) });
  store.createSession({ id: sessionId, backendId: "backend", targetId, title: sessionId, binding: { opaqueRef: sessionId, generation: 1 },
    pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: now, updatedAt: now,
    ...(ssh ? { remoteWorkspace: binding } : {}) });
  const artifacts = new ArtifactStore({ rootDirectory: join(directory, "artifacts"), ingestRoots: [root], repository: new OperationalArtifactRepository(store) });
  await artifacts.initialize();
  const connection = store.createConnection({ id: "device", name: "Original device", authKeyDigest: "digest" });
  const input = { id: "queue-item", runId: "run", attemptId: "attempt" };
  store.createRun({ id: input.runId, sessionId, source: "user", state: "queued", createdAt: now });
  store.createAttempt({ id: input.attemptId, runId: input.runId, ordinal: 1, generation: 1, startedAt: now });
  const prompt = { text: "Send files", images: [], files: [], mentions: [], disposition: "prompt" as const };
  store.runOperation({ id: "send", kind: "sendInput", connectionId: connection.id, body: { sessionId, prompt } }, tx => {
    tx.enqueueQueueItem({ ...input, sessionId, operationId: "send", disposition: "prompt", body: prompt }); return {};
  });
  store.claimNextQueueItem({ sessionId, backendInstanceGeneration: 0, traceId: "dispatch" });
  store.updateRunState({ runId: input.runId, state: "running", activeAttemptId: input.attemptId, traceId: "running" });
  const remoteBytes = Buffer.from("From SSH");
  const stat = { kind: "file", size: remoteBytes.length, mode: 0o600, modifiedAt: 123, version: "a".repeat(64) };
  const remote = { pathStyle: "posix", binding, assertCurrent: vi.fn(), assertFilesCurrent: vi.fn(),
    files: { realpath: vi.fn(async (path: string) => path), stat: vi.fn(async () => stat), read: vi.fn(async () => remoteBytes) } };
  const provider = new FileDelivery({ store, artifacts, captureOwner: () => ({ connection, assertCurrent() {} }),
    redact: value => value, group: () => undefined, remote: async () => remote as unknown as RemoteWorkspaceAuthority });
  const context: BridgeToolCallContext = { sessionId, targetId, generation: 1, providerGeneration: 1,
    localProductScope: true, inputQueueItem: input, assertCurrent() {}, assertNativeRoot() {}, normalizeResultForStorage: value => value };
  const deliver = (files: { path: string; title?: string }[], permissions: Partial<BridgeToolCallContext> = {}, id: string = randomUUID()) =>
    provider.callTool("deliver_files", { files }, undefined, { ...context, requestIdentity: createHash("sha256").update(id).digest("hex"),
      requestBodyHash: operationBodyHash(files), ...permissions });
  const cards = () => store.listEvents({ sessionId }).flatMap(event => event.payload.type === "artifact" ? [event.payload.artifact] : []);
  return { root, directory, artifacts, store, deliver, cards, remote, stat };
}

it("publishes 20 original deliver_files cards atomically, replays once and limits the model receipt", async () => {
  const f = await fixture();
  const files = Array.from({ length: 20 }, (_, i) => ({ path: "note-" + i + ".txt", title: "结果 " + i }));
  for (const file of files) await writeFile(join(f.root, file.path), file.title);
  await expect(f.deliver([])).rejects.toThrow();
  await expect(f.deliver([...files, files[0]!])).rejects.toThrow();
  await expect(f.deliver([{ path: files[0]!.path, title: "f".repeat(161) }])).rejects.toThrow();
  await expect(f.deliver(files.map(file => ({ ...file, title: "字".repeat(160) })))).rejects.toThrow();
  expect(f.cards()).toEqual([]);
  expect(f.store.listArtifacts({ sessionId: "task" })).toEqual([]);
  const response = await f.deliver(files, {}, "once");
  expect(f.cards().map(card => card.fileName).sort()).toEqual(files.map(file => file.path).sort());
  expect(f.store.getArtifact(f.cards()[0]!.id)).toMatchObject({ sessionId: "task", runId: "run", metadata: { title: expect.stringMatching(/^结果 /u) } });
  expect(await f.deliver(files, {}, "once")).toEqual(response);
  await expect(f.deliver(files.slice(1), {}, "once")).rejects.toThrow();
  expect(f.cards()).toHaveLength(20);
});

it("rejects linked, private, non-regular, oversized and missing files without partial publication", async () => {
  const f = await fixture();
  await writeFile(join(f.root, "ok.txt"), "Public");
  await writeFile(join(f.root, "private.txt"), "api_key=private-plan-fixture-value");
  await writeFile(join(f.root, "empty.txt"), "");
  await writeFile(join(f.root, "big.txt"), "");
  await truncate(join(f.root, "big.txt"), networkReplyBytes + 1);
  await link(join(f.root, "private.txt"), join(f.root, "alias.txt"));
  await writeFile(join(f.root, "other.txt"), "api_key=private-plan-fixture-value");
  await mkdir(join(f.root, "data"));
  await writeFile(join(f.root, "data", "item.txt"), "Data");
  await symlink(join(f.root, "data"), join(f.root, "redirect"), process.platform === "win32" ? "junction" : "dir");
  const approval = vi.fn(async () => () => {});
  for (const path of ["data", "missing.txt", "empty.txt", "big.txt", "alias.txt", "other.txt", "redirect/item.txt",
    ".env", ".ssh/key", ".docker/config.json", "Keychains/item", "id_ed25519", "credentials.json", "//host/share/s"]) {
    await expect(f.deliver([{ path: "ok.txt" }, { path }], { authorizeTaskPath: approval })).rejects.toThrow();
  }
  expect(approval).not.toHaveBeenCalled();
  expect(f.cards()).toEqual([]);
  expect(f.store.listArtifacts({ sessionId: "task" })).toEqual([]);
});

it("holds an exact external read approval across the whole batch and refuses path replacement, revocation and retired root proof", async () => {
  const f = await fixture();
  const first = join(f.directory, "external.txt"), second = join(f.directory, "other.txt");
  await writeFile(first, "Original"); await writeFile(second, "Other");
  await expect(f.deliver([{ path: first }])).rejects.toThrow();
  await expect(f.deliver([{ path: first }], { authorizeTaskPath: async () => {
    await rename(first, first + ".old"); await writeFile(first, "Replaced"); return () => {};
  } })).rejects.toThrow();
  let valid = true;
  await expect(f.deliver([{ path: first }, { path: second }], { authorizeTaskPath: async request => {
    if (request.path === second) valid = false;
    return () => { if (!valid) throw new Error("Revoked"); };
  } })).rejects.toThrow();
  const approval = vi.fn(async () => () => {});
  await expect(f.deliver([{ path: first }], { authorizeTaskPath: approval, assertNativeRoot: () => { throw new Error("Retired"); } })).rejects.toThrow();
  expect(f.cards()).toEqual([]);
  expect(approval).not.toHaveBeenCalled();
  expect((await f.deliver([{ path: first }], { authorizeTaskPath: approval })).isError).toBe(false);
  expect(approval).toHaveBeenCalledWith(expect.objectContaining({ path: first, operation: "read" }));
  expect(f.cards()).toHaveLength(1);
});

it("binds SSH delivery to the original workspace, file version and lease without a local read fallback", async () => {
  const f = await fixture(true);
  const approval = vi.fn(async () => () => {});
  for (const path of ["../report.txt", "/other/project.txt", ".env", join(f.root, "report.txt")]) {
    await expect(f.deliver([{ path }], { authorizeTaskPath: approval })).rejects.toThrow();
  }
  expect(f.remote.files.read).not.toHaveBeenCalled();
  expect(approval).not.toHaveBeenCalled();
  f.remote.files.stat.mockResolvedValueOnce(f.stat).mockResolvedValueOnce({ ...f.stat, version: "b".repeat(64) });
  await expect(f.deliver([{ path: "report.txt" }])).rejects.toThrow();
  f.remote.files.read.mockImplementationOnce(async () => {
    f.remote.assertFilesCurrent.mockImplementationOnce(() => { throw new Error("Revoked"); });
    return Buffer.from("From SSH");
  });
  await expect(f.deliver([{ path: "report.txt" }])).rejects.toThrow();
  expect(f.cards()).toEqual([]);
  await f.deliver([{ path: "report.txt" }, { path: "/project/report.txt" }]);
  expect(f.remote.files.read).toHaveBeenLastCalledWith(expect.objectContaining({ path: "/project/report.txt", expectedVersion: f.stat.version }));
  expect(f.cards()).toHaveLength(1);
  expect(Buffer.from((await f.artifacts.readBlob(f.cards()[0]!)).data).toString()).toBe("From SSH");
});
