import { execFile } from "node:child_process";
import { access, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { invokeProjectSnapshotTool, type AdapterContext, type CreateNativeSessionInput, type DurableNativeDispatchPreparation, type PromptInput } from "@joko/core";
import { ContactStore, OperationalStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { ArtifactStore } from "./artifact-store.js";
import { DOCUMENT_TOOL_POLICY_ID } from "./document-tool-provider.js";
import { BROWSER_BRIDGE_PROVIDER_ID, BROWSER_TOOLS } from "./browser-tool-bridge.js";
import { ContactManager } from "./contact-manager.js";
import { CONTACT_TOOL_POLICY_ID, ContactToolBridgeProvider } from "./contact-tool-provider.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { MakerMemoryBridgeProvider, MakerMemoryController } from "./maker-memory.js";
import { McpRouter, type BridgeToolProvider } from "./mcp-router.js";
import { SessionHost } from "./session-host.js";
import { advanceSessionLifecycleCleanup } from "./session-lifecycle-cleanup.js";
import { readProvisionalSession } from "./session-prewarm.js";
import { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { mkdtempSync } from "./test-paths.js";
import { WorkspaceService } from "./workspace-service.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await execFileAsync("git", args, {
    cwd,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" }
  })).stdout.trim();

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

class PrewarmWorktreeAdapter extends FakeBackendAdapter {
  creations = 0;
  kind = "pi";
  override async describe() {
    const value = await super.describe();
    return {
      ...value,
      adapterKind: this.kind,
      capabilities: new Map(value.capabilities)
        .set("permission.change", { key: "permission.change", supported: true })
        .set("session.prewarm", { key: "session.prewarm", supported: true })
    };
  }
  override async createSession(input: CreateNativeSessionInput, context: AdapterContext) {
    this.creations += 1;
    return super.createSession(input, context);
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function createWorktreePrewarmFixture(kind = "pi") {
  const root = await realpath(mkdtempSync(join(tmpdir(), "joko-provisional-wt-")));
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.email", "wt@example.test");
  await git(repo, "config", "user.name", "WT Test");
  await writeFile(join(repo, "README.md"), "hello\n");
  await writeFile(join(repo, ".gitignore"), ".env.local\n");
  await writeFile(join(repo, ".worktreeinclude"), ".env.local\n");
  await writeFile(join(repo, ".env.local"), "SECRET_KEY=dev\n");
  await git(repo, "add", "README.md", ".gitignore", ".worktreeinclude");
  await git(repo, "commit", "-m", "initial");

  const store = new OperationalStore(join(root, "state.sqlite"));
  const artifacts = new ArtifactStore({
    rootDirectory: join(root, "artifacts"),
    repository: new OperationalArtifactRepository(store),
    ingestRoots: [root]
  });
  const workspaces = new WorkspaceService();
  await artifacts.initialize();
  const worktrees = new SessionWorktreeCoordinator({
    store,
    workspaces,
    storageRoot: join(root, "worktrees")
  });
  await worktrees.initialize();

  const adapter = new PrewarmWorktreeAdapter(PI_LIKE_PROFILE);
  adapter.kind = kind;
  const documentPolicy = { enabled: true };
  const projectTools: { router?: McpRouter; contactsEnabled: boolean } = { contactsEnabled: true };
  const host = new SessionHost(store, artifacts, [adapter], {
    worktrees,
    includeToolPolicy: (_sessionId, targetId, id) => targetId === "target-git" &&
      (id === DOCUMENT_TOOL_POLICY_ID && documentPolicy.enabled || id === CONTACT_TOOL_POLICY_ID && projectTools.contactsEnabled),
    projectRead: { readForProject: input => projectTools.router!.readForProject(input),
      resolveProjectExtension: (...args) => projectTools.router!.resolveProjectExtension(...args) },
    assertPrewarmResources: () => "approved"
  });
  await host.initialize();

  const connection = store.createConnection({
    id: "owner-conn",
    name: "Owner",
    authKeyDigest: "owner-digest"
  });
  await host.registerTarget({
    id: "target-git",
    backendId: adapter.id,
    displayName: "Git Project",
    workspaceRoot: repo,
    trusted: true,
    managed: false
  });

  cleanups.push(async () => {
    await host.dispose();
    worktrees.dispose();
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });

  return { root, repo, store, host, worktrees, adapter, connection, artifacts, documentPolicy, projectTools, model: PI_LIKE_PROFILE.models[0]! };
}

async function createProjectReadFixture() {
  const f = await createWorktreePrewarmFixture();
  const { root, store, host, connection, model } = f;
  const vault = await CredentialVault.open(join(root, "vault.key"));
  const credentials = new CredentialManager({ vault, storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  const router = new McpRouter({ store, credentials });
  await router.initialize();
  f.projectTools.router = router;
  const directory = new ContactStore(join(root, "contacts.db"));
  const contacts = new ContactManager(directory);
  contacts.setEnabled(contacts.directory().revision, true);
  const person = contacts.create({ expectedDirectoryRevision: contacts.directory().revision, kind: "person",
    displayName: "Project Tester", source: "manual" }).contact!;
  router.registerBridgeToolProvider(new ContactToolBridgeProvider({ store, contacts }));
  const memory = new MakerMemoryController({ store });
  await memory.update({ makerEnabled: true });
  const entry = store.putMakerMemoryEntry({ targetId: "target-git", kind: "project", slug: "note",
    title: "Known project", description: "For pinned tasks", body: "project-marker-327", mode: "create" });
  router.registerBridgeToolProvider(new MakerMemoryBridgeProvider(memory));
  cleanups.push(async () => { await router.dispose(); directory.close(); memory.dispose(); });
  const sessionId = (await host.createSession({ operationId: "create-reader", connection, targetId: "target-git", title: "Research",
    providerId: model.providerId, modelId: model.modelId, permissionMode: "ask", planMode: false, fastMode: false,
    worktree: { sourceRef: "main", refreshRemote: false, onDemand: true } })).value.sessionId;
  const send = () => host.enqueueInput({ sessionId, connection, operationId: "research",
    prompt: { text: "Read a note", images: [], files: [], mentions: [], disposition: "prompt" } }).value.runId;
  return { ...f, router, contacts, person, entry, memory, sessionId, send };
}

describe("Provisional worktree precreation and discard reclamation", () => {
  it("allows on-demand reads of enabled original contacts and memory without exposing the MCP bridge", { timeout: 45_000 }, async () => {
    const f = await createProjectReadFixture();
    const { sessionId, store } = f;
    const replies: (string | undefined)[] = [];
    vi.spyOn(f.adapter, "send").mockImplementation(async (_, context) => {
      const read = async (operation: string, args: object) => {
        replies.push(await invokeProjectSnapshotTool(context, "joko_project_query", "read-" + replies.length,
          { operation, arguments_json: JSON.stringify(args) }));
      };
      await read("contacts_find", { query: "Tester" });
      await read("contacts_get", { id: f.person.id });
      await read("contacts_list", { kind: "person" });
      await read("contacts_stats", {});
      await read("contacts_find_duplicates", { limit: 3 });
      await read("memory_search", { query: "Known project" });
      await read("memory_read", { entry_id: f.entry.id });
      await read("contacts_delete", { id: f.person.id });
      await read("memory_read", { entry_id: f.entry.id, project: "elsewhere" });
      await read("memory_search", { query: "Known project", scope: "arbitrary" });
      await read("memory_write", { title: "new" });
      f.projectTools.contactsEnabled = false;
      await read("contacts_stats", {});
      await f.memory.update({ backendId: f.adapter.id, backendEnabled: false });
      await read("memory_read", { entry_id: f.entry.id });
      await context.emit({ type: "done", outcome: "completed" });
    });
    const runId = f.send();
    await vi.waitFor(() => expect(store.getRun(runId).descriptor.endedAt).toBeDefined(), { timeout: 20_000 });
    expect(store.getRun(runId).descriptor.state).toBe("completed");
    expect(replies).toEqual([expect.stringContaining("Project Tester"), expect.stringContaining(f.person.id),
      expect.stringContaining(f.person.id), expect.stringContaining("people"), expect.stringContaining("ok"),
      expect.stringContaining("Known project"), expect.stringContaining("project-marker-327"),
      undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(f.contacts.get(f.person.id).displayName).toBe("Project Tester");
    expect(store.listArtifacts({ sessionId })).toEqual([]);
    expect(store.findSessionWorktree(sessionId)?.checkoutPending).toBe(true);
    expect(store.listInteractions({ sessionId })).toEqual([]);
  });

  it("rechecks the selected on-demand plugin across owner consent, project revocation and replacement", { timeout: 45_000 }, async () => {
    const f = await createProjectReadFixture(), { sessionId, store } = f;
    const calls: unknown[] = [], replies: (string | undefined)[] = [];
    let revision = 1;
    const provider = (id: string, service: "github" | "feishu" | "xd-feishu"): BridgeToolProvider => ({
      id, available: true, generation: 1,
      projectExtension: { service, packageName: "approved-" + service, tools: ["call_tool"] },
      tools: [{ name: "call_tool", description: "Plugin", inputSchema: { type: "object" }, serverId: id, requiresPermission: false }],
      captureProjectRead() {
        const start = revision;
        return () => { if (start !== revision) throw new Error("Project settings changed"); };
      },
      async callTool(name, args, _signal, context) {
        context.assertCurrent!();
        calls.push({ name, args, service: context.projectExtension?.service, read: context.projectRead });
        if (service === "xd-feishu") revision++;
        return { isError: false, content: [{ type: "text", text: service + " result" }] };
      }
    });
    const server = provider("gh-runtime", "github");
    const { projectExtension: _removed, ...impostor } = provider("github", "github");
    f.router.registerBridgeToolProvider(impostor);
    vi.spyOn(f.adapter, "send").mockImplementation(async (_, context) => {
      const read = async (operation: string, args: object) => {
        replies.push(await invokeProjectSnapshotTool(context, "joko_project_query", "plugin-" + replies.length,
          { operation, arguments_json: JSON.stringify(args) }));
      };
      await read("github_info", {});
      const remove = f.router.registerBridgeToolProvider(server);
      const duplicate = f.router.registerBridgeToolProvider(provider("other-runtime", "github"));
      await read("github_info", {});
      duplicate();
      await read("github_info", {});
      await read("github_list_tools", { query: "list_pull_request" });
      await read("get_issue", { owner: "org", repo: "project", issue_number: 1 });
      await read("get_issue", { owner: "org", repo: "project", output_path: "file" });
      await read("update_issue", {});
      await read("wiki_read", { node_id: "id" });
      f.router.registerBridgeToolProvider(provider("docs-runtime", "feishu"));
      await read("wiki_read", { node_id: "id" });
      await read("xd_wiki_read", { node_id: "id" });
      f.router.registerBridgeToolProvider(provider("legacy-runtime", "xd-feishu"));
      await read("xd_wiki_read", { node_id: "id" });
      await read("list_issues", {});
      remove();
      await context.emit({ type: "done", outcome: "completed" });
    });
    const runId = f.send();
    for (const action of ["github_info", "github_list_tools", "get_issue", "wiki_read", "xd_wiki_read", "list_issues"]) {
      const opened = await vi.waitFor(() => {
        const row = store.listInteractions({ sessionId, status: "open" })[0];
        if (!row) throw new Error("Missing plugin permission");
        return row;
      }, { timeout: 10_000 });
      expect(opened.payload).toMatchObject({ kind: "permission", toolName: action });
      expect(JSON.stringify(opened.payload)).toContain("approved-");
      if (action === "list_issues") f.router.registerBridgeToolProvider(provider("substitute-runtime", "github"));
      const approve = () => f.host.resolveInteraction(opened.id, opened.generation, { kind: "permission", decision: "allow_once" },
        "approve-" + action, undefined, f.connection.id);
      if (action === "list_issues") expect(approve).toThrow("plugin selection changed");
      else approve();
    }
    await vi.waitFor(() => expect(store.getRun(runId).descriptor.endedAt).toBeDefined(), { timeout: 12_000 });
    expect(store.getRun(runId).descriptor.state).toBe("completed");
    expect(replies).toEqual([undefined, undefined, expect.stringContaining("approved-github"),
      expect.stringContaining("list_pull_request_files"), "github result", undefined, undefined, undefined,
      "feishu result", undefined, undefined, undefined]);
    expect(calls).toEqual([
      { service: "github", read: true, name: "call_tool", args: { name: "get_issue", args: { owner: "org", repo: "project", issue_number: 1 } } },
      ...["feishu", "xd-feishu"].map(service => ({ service, read: true, name: "call_tool",
        args: { name: "wiki_read", args: { node_id: "id", max_images: 0 } } }))
    ]);
    expect(store.findSessionWorktree(sessionId)?.checkoutPending).toBe(true);
    expect(store.listArtifacts({ sessionId })).toEqual([]);
    expect(store.listInteractions({ sessionId, status: "open" })).toEqual([]);
  });

  it("confines on-demand documentation reads to approved URLs and discards a retired provider result", { timeout: 45_000 }, async () => {
    const f = await createProjectReadFixture(), { sessionId, store } = f;
    const calls: unknown[] = [];
    const browser: BridgeToolProvider = { id: BROWSER_BRIDGE_PROVIDER_ID, available: true, generation: 1, tools: BROWSER_TOOLS,
      async callTool(name, args, _signal, context) {
        calls.push({ name, args });
        context.assertCurrent!();
        if (calls.length === 2) unregister();
        return { isError: false, content: [{ type: "text", text: calls.length === 1 ? "page from docs" : "stale status" }] };
      } };
    const unregister = f.router.registerBridgeToolProvider(browser);
    const replies: (string | undefined)[] = [];
    const url = "https://docs.python.org/3/library/";
    vi.spyOn(f.adapter, "send").mockImplementation(async (_, context) => {
      const read = async (operation: string, args: object) => {
        replies.push(await invokeProjectSnapshotTool(context, "joko_project_query", "call-" + replies.length,
          { operation, arguments_json: JSON.stringify(args) }));
      };
      for (const address of [url + "?query", url + "#x", url + "../path", "https://docs.python.org.attacker.invalid/",
        "https://docs.python.org@localhost/", "https://127.0.0.1/", "http://docs.python.org/"]) {
        await read("browser_read", { url: address });
      }
      await read("browser_read", { url, maxChars: 12_001 });
      await read("browser_read", { url, outPath: "local.txt" });
      await read("browser_status", { action: "navigate" });
      await read("browser_read", { url, maxChars: 42, offset: 3 });
      await read("browser_status", {});
      await context.emit({ type: "done", outcome: "completed" });
    });
    const runId = f.send();
    for (const action of ["read", "status"]) {
      const opened = await vi.waitFor(() => {
        const row = store.listInteractions({ sessionId, status: "open" })[0];
        if (!row) throw new Error("Missing browser permission");
        return row;
      }, { timeout: 10_000 });
      expect(opened.payload).toMatchObject({ kind: "permission", toolName: "browser_" + action });
      f.host.resolveInteraction(opened.id, opened.generation, { kind: "permission", decision: "allow_once" },
        "approve-" + action, undefined, f.connection.id);
    }
    await vi.waitFor(() => expect(store.getRun(runId).descriptor.endedAt).toBeDefined(), { timeout: 15_000 });
    expect(store.getRun(runId).descriptor.state).toBe("completed");
    expect(calls).toEqual([
      { name: "call_tool", args: { name: "browser", args: { action: "read", url, maxChars: 42, offset: 3 } } },
      { name: "call_tool", args: { name: "browser", args: { action: "status" } } }
    ]);
    expect(replies.slice(0, 7)).toEqual(Array(7).fill(expect.stringContaining("No website request")));
    expect(replies.slice(7)).toEqual([undefined, undefined, undefined, "page from docs", undefined]);
    expect(store.findSessionWorktree(sessionId)?.checkoutPending).toBe(true);
  });

  it("runs an on-demand query and continues the same input once at the original commit after prewarm", { timeout: 45_000 }, async () => {
    const f = await createWorktreePrewarmFixture();
    const input = {
      operationId: "prepare-pinned", connection: f.connection, targetId: "target-git", title: "Pinned draft",
      provisionalDraftId: "provisional_pinned_wt_01", providerId: f.model.providerId, modelId: f.model.modelId,
      permissionMode: "auto" as const, planMode: false, fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false, onDemand: true }
    };
    const create = vi.spyOn(f.adapter, "createSession");
    const sessionId = (await f.host.createSession(input)).value.sessionId;
    const original = f.store.getSession(sessionId).descriptor;
    const lease = original.worktree!;
    expect(lease.checkoutPending).toBe(true);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ runtimePolicy: "review_read_only", permissionMode: "ask" });
    expect(create.mock.calls[0]?.[1]).toMatchObject({ projectSnapshot: { commit: lease.sourceCommit },
      privateMemoryDisabled: true, extraDirectories: [] });
    expect(await pathExists(join(lease.path, "README.md"))).toBe(false);
    const adopt = { ...input, reuseProvisionalSessionId: sessionId };
    await expect(f.host.createSession({ ...adopt, operationId: "wrong-mode",
      worktree: { sourceRef: "main", refreshRemote: false } })).rejects.toThrow("configuration changed");
    await f.host.createSession({ ...adopt, operationId: "adopt-pinned" });
    await writeFile(join(f.repo, "README.md"), "moved\n");
    await git(f.repo, "commit", "-am", "move source");
    await expect(f.host.executeUserShell(sessionId, { command: "echo premature", excludeFromContext: true })).rejects.toThrow("Check out");
    const sent: { context: AdapterContext; text: string }[] = [];
    const fences: string[] = [];
    Object.assign(f.adapter, {
      sendWithDurableNativeDispatchFence: async (prompt: PromptInput, context: AdapterContext,
        persist: (preparation: DurableNativeDispatchPreparation) => Promise<void>) => {
        await persist({ inputFingerprint: (context.projectSnapshot ? "a" : "b").repeat(64), nativeHistory: { events: [], activeLineage: [] } });
        fences.push(context.inputAttemptId!);
        await f.adapter.send(prompt, context);
      }
    });
    let answer: string | undefined;
    const close = vi.spyOn(f.adapter, "closeSession");
    const resume = vi.spyOn(f.adapter, "resumeSession");
    const settings = vi.spyOn(f.adapter, "setPermissionMode");
    vi.spyOn(f.adapter, "send").mockImplementation(async (prompt, context) => {
      sent.push({ context, text: prompt.text });
      await context.emit({ type: "message_complete", role: "user", blocks: [{ kind: "text", text: prompt.text }] });
      if (context.projectSnapshot) {
        const invoke = context.projectSnapshot.invoke!;
        answer = await invoke({ kind: "query", callId: "read", operation: "snapshot_read", args: { path: "README.md" } }, context.signal);
        await invoke({ kind: "checkout", callId: "activate" }, context.signal);
        await expect(invoke({ kind: "checkout", callId: "replay" }, context.signal)).rejects.toThrow();
      }
      await context.emit({ type: "done", outcome: "completed" });
    });
    const request = { sessionId, connection: f.connection, operationId: "run-pinned",
      prompt: { text: "Make the change", images: [], files: [], mentions: [], disposition: "prompt" as const } };
    const result = f.host.enqueueInput(request).value;
    await vi.waitFor(() => expect(f.store.getRun(result.runId).descriptor.endedAt).toBeDefined(), { timeout: 20_000 });
    expect(f.store.getRun(result.runId).descriptor).toMatchObject({ state: "completed" });
    expect(answer).toContain("hello");
    expect(answer).not.toContain("moved");
    expect(sent).toHaveLength(2);
    expect(fences).toEqual(sent.map(row => row.context.inputAttemptId));
    expect(new Set(fences).size).toBe(2);
    expect(sent[1]!.text).toContain("Make the change");
    expect(sent[1]!.text).toContain("isolated checkout");
    expect(sent[1]!.context.projectSnapshot).toBeUndefined();
    expect(sent[1]!.context.runtimePolicy).toBeUndefined();
    expect(sent[1]!.context.operationId).not.toEqual(sent[0]!.context.operationId);
    expect(sent[1]!.context.inputQueueItemId).toBe(sent[0]!.context.inputQueueItemId);
    expect(close).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
    expect(settings.mock.calls.at(-1)?.[0]).toBe("auto");
    expect(f.store.getSession(sessionId).descriptor.binding).toEqual({ ...original.binding, generation: original.binding.generation + 1 });
    expect(f.store.listAttempts(result.runId)).toHaveLength(2);
    expect(f.store.listRuns({ sessionId })).toHaveLength(1);
    expect(f.store.getQueueItem(result.queueItemId).state).toBe("completed");
    expect(f.store.findSessionWorktree(sessionId)?.checkoutPending).toBeUndefined();
    expect(await git(lease.path, "rev-parse", "HEAD")).toBe(lease.sourceCommit);
    expect(f.host.enqueueInput(request).replayed).toBe(true);
    await expect(sent[0]!.context.projectSnapshot!.invoke!({ kind: "query", operation: "snapshot_list", callId: "late", args: {} },
      new AbortController().signal)).rejects.toThrow();
    await sent[0]!.context.emit({ type: "done", outcome: "failed" });
    const events = f.store.listEvents({ sessionId, limit: 500 }).map(event => event.payload);
    expect(events.filter(value => value.type === "done")).toEqual([{ type: "done", outcome: "completed" }]);
    expect(events.filter(value => value.type === "message_complete" && value.role === "user" && !value.automaticContinuation)).toHaveLength(1);
    expect(events.filter(value => value.type === "message_complete" && value.role === "user" && value.automaticContinuation)).toHaveLength(1);
  });

  it.each(["aborted", "failed", "read", "stop"] as const)("keeps an on-demand reservation after %s without replay",
    { timeout: 45_000 }, async outcome => {
      const f = await createWorktreePrewarmFixture();
      const sessionId = (await f.host.createSession({
        operationId: "create-" + outcome, connection: f.connection, targetId: "target-git", title: "Read only",
        providerId: f.model.providerId, modelId: f.model.modelId, permissionMode: "ask", planMode: false, fastMode: false,
        worktree: { sourceRef: "main", refreshRemote: false, onDemand: true }
      })).value.sessionId;
      const lease = f.store.findSessionWorktree(sessionId)!;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const close = vi.spyOn(f.adapter, "closeSession");
      if (outcome === "stop") close.mockImplementationOnce(() => gate);
      const send = vi.spyOn(f.adapter, "send").mockImplementation(async (_, context) => {
        if (outcome !== "read") await context.projectSnapshot!.invoke!({ kind: "checkout", callId: "activate" }, context.signal);
        await context.emit({ type: "done", outcome: outcome === "read" || outcome === "stop" ? "completed" : outcome });
      });
      const { runId } = f.host.enqueueInput({ sessionId, connection: f.connection, operationId: "run-" + outcome,
        prompt: { text: "Inspect this", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
      if (outcome === "stop") {
        try {
          await vi.waitFor(() => expect(close).toHaveBeenCalledOnce(), { timeout: 10_000 });
          await f.host.abort(sessionId, runId);
        } finally { release(); }
      }
      await vi.waitFor(() => expect(f.store.getRun(runId).descriptor.endedAt).toBeDefined(), { timeout: 10_000 });
      expect(f.store.getRun(runId).descriptor.state).toBe(outcome === "read" ? "completed" : outcome === "stop" ? "aborted" : outcome);
      expect(f.store.findSessionWorktree(sessionId)).toEqual(lease);
      expect(f.worktrees.activeWorkspacePath(sessionId, lease)).toBeUndefined();
      expect(await pathExists(join(lease.path, "README.md"))).toBe(false);
      expect(f.store.listAttempts(runId)).toHaveLength(1);
      expect(send).toHaveBeenCalledOnce();
    });

  it.each(["allow_once", "deny_once", "revoked", "replaced"] as const)(
    "attaches an on-demand document only to the same approved owner turn (%s)", { timeout: 45_000 }, async scenario => {
      const f = await createWorktreePrewarmFixture();
      const other = f.store.createConnection({ id: "another-device", name: "Other", authKeyDigest: "other-digest" });
      const sessionId = (await f.host.createSession({
        operationId: "create-document", connection: f.connection, targetId: "target-git", title: "Notes",
        providerId: f.model.providerId, modelId: f.model.modelId, permissionMode: "bypassPermissions", planMode: false, fastMode: false,
        worktree: { sourceRef: "main", refreshRemote: false, onDemand: true }
      })).value.sessionId;
      const worktree = f.store.findSessionWorktree(sessionId)!;
      const args = { format: "md", content: "Original text", title: "Report" };
      let reply: string | undefined;
      const ingest = vi.spyOn(f.artifacts, "ingestBytes");
      if (scenario === "revoked") {
        const ingestBytes = ArtifactStore.prototype.ingestBytes.bind(f.artifacts);
        ingest.mockImplementationOnce(async (...params) => {
          const staged = await ingestBytes(...params);
          f.documentPolicy.enabled = false;
          return staged;
        });
      }
      vi.spyOn(f.adapter, "send").mockImplementation(async (_, context) => {
        const invoke = context.projectSnapshot!.invoke!;
        const request = { kind: "document", callId: "attach", args } as const;
        await expect(invoke({ ...request, callId: "bad", args: { ...args, path: "file.md" } }, context.signal)).rejects.toThrow();
        const result = invoke(request, context.signal);
        if (scenario === "allow_once") reply = await result;
        else await expect(result).rejects.toThrow();
        await expect(invoke(request, context.signal)).rejects.toThrow("already handled");
        await context.emit({ type: "done", outcome: "completed" });
      });
      const { runId } = f.host.enqueueInput({ sessionId, connection: f.connection, operationId: "write-note",
        prompt: { text: "Attach a report", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
      const opened = await vi.waitFor(() => {
        const row = f.store.listInteractions({ sessionId, status: "open" })[0];
        if (!row) throw new Error("Missing attachment permission");
        return row;
      }, { timeout: 10_000 });
      expect(opened.payload).toMatchObject({ kind: "permission", toolName: "snapshot_document",
        summary: expect.stringContaining("Original text"), choices: ["allow_once", "deny_once"] });
      expect(() => f.host.resolveInteraction(opened.id, opened.generation, { kind: "permission", decision: "allow_once" },
        "wrong-device", undefined, other.id)).toThrow("connection that started");
      args.content = "Different text";
      if (scenario === "replaced") await writeFile(join(worktree.path, "new-owner"), "preserve");
      f.host.resolveInteraction(opened.id, opened.generation, { kind: "permission", decision: scenario === "deny_once" ? "deny_once" : "allow_once" },
        "own-device", undefined, f.connection.id);
      await vi.waitFor(() => expect(f.store.getRun(runId).descriptor.endedAt).toBeDefined(), { timeout: 15_000 });
      expect(f.store.getRun(runId).descriptor.state).toBe("completed");
      expect(f.store.findSessionWorktree(sessionId)?.checkoutPending).toBe(true);
      const events = f.store.listEvents({ sessionId, limit: 500 }).filter(e => e.payload.type === "artifact");
      expect(events).toHaveLength(scenario === "allow_once" ? 1 : 0);
      expect(ingest).toHaveBeenCalledTimes(scenario === "allow_once" || scenario === "revoked" ? 1 : 0);
      expect(f.store.listArtifacts({ sessionId })).toHaveLength(events.length);
      expect(await pathExists(join(worktree.path, "document.md"))).toBe(false);
      expect(await pathExists(join(f.repo, "document.md"))).toBe(false);
      if (scenario === "allow_once") {
        const blob = f.store.listArtifacts({ sessionId })[0]!.blob;
        expect(Buffer.from((await f.artifacts.readBlob(blob)).data).toString()).toBe("# Report\n\nOriginal text");
        expect(JSON.parse(reply!)).toEqual({ fileName: "document.md", format: "md", size: blob.byteLength, artifactId: blob.id });
        expect(events[0]).toMatchObject({ runId, payload: { artifact: blob, purpose: "file" } });
        const receipt = f.store.getOperation(events[0]!.operationId!);
        expect(receipt).toMatchObject({ connectionId: f.connection.id, status: "completed", kind: "project_document" });
        expect(JSON.stringify([receipt.body, receipt.response])).not.toContain("Original text");
      } else if (scenario === "revoked") {
        const staged = await ingest.mock.results[0]!.value;
        expect(f.store.getArtifact(staged.id).metadata).toMatchObject({ expiresAt: 0 });
      } else if (scenario === "replaced") expect(await pathExists(join(worktree.path, "new-owner"))).toBe(true);
    });

  it.each([
    ["claude-agent-sdk-stdio", "external_read", "allow_once"], ["claude-agent-sdk-stdio", "external_read", "deny_once"],
    ["codex", "task", "allow_once"], ["codex", "task", "deny_once"],
    ["codex", "external_read", "allow_once"], ["codex", "external_read", "deny_once"]
  ] as const)("requires the original device for an on-demand %s checkout even in bypass mode (%s, %s)",
    { timeout: 45_000 }, async (kind, purpose, decision) => {
      const f = await createWorktreePrewarmFixture(kind);
      const other = f.store.createConnection({ id: "another-device", name: "Other", authKeyDigest: "other-digest" });
      const sessionId = (await f.host.createSession({
        operationId: "create-" + decision, connection: f.connection, targetId: "target-git", title: "Work request",
        providerId: f.model.providerId, modelId: f.model.modelId, permissionMode: "bypassPermissions", planMode: false, fastMode: false,
        worktree: { sourceRef: "main", refreshRemote: false, onDemand: true }
      })).value.sessionId;
      const send = vi.spyOn(f.adapter, "send").mockImplementation(async (_, context) => {
        if (context.projectSnapshot) {
          const invoke = context.projectSnapshot.invoke!;
          await expect(invoke({ kind: "checkout", callId: "missing-purpose" }, context.signal)).rejects.toThrow();
          const result = invoke({ kind: "checkout", confirmation: purpose, callId: "approve" }, context.signal);
          if (decision === "allow_once") await result;
          else await expect(result).rejects.toThrow("did not approve");
          await expect(invoke({ kind: "checkout", confirmation: "task", callId: "again" }, context.signal)).rejects.toThrow();
        }
        await context.emit({ type: "done", outcome: "completed" });
      });
      const { runId } = f.host.enqueueInput({ sessionId, connection: f.connection, operationId: "run-" + decision,
        prompt: { text: "Verify documentation", images: [], files: [], mentions: [], disposition: "prompt" } }).value;
      const opened = await vi.waitFor(() => {
        const one = f.store.listInteractions({ sessionId, status: "open" })[0];
        if (!one) throw new Error("Missing original approval");
        return one;
      }, { timeout: 10_000 });
      expect(opened.payload).toMatchObject({ kind: "permission", toolName: "joko_request_worktree",
        summary: expect.stringContaining(purpose === "external_read" ? "outside the project" : "continue this task"),
        choices: ["allow_once", "deny_once"] });
      expect(opened.payload).toMatchObject({ summary: expect.stringContaining("only checkout") });
      expect(() => f.host.resolveInteraction(opened.id, opened.generation, { kind: "permission", decision: "allow_once" },
        "wrong-device", undefined, other.id)).toThrow("connection that started");
      f.host.resolveInteraction(opened.id, opened.generation, { kind: "permission", decision }, "own-device", undefined, f.connection.id);
      await vi.waitFor(() => expect(f.store.getRun(runId).descriptor.endedAt).toBeDefined(), { timeout: 15_000 });
      expect(f.store.getRun(runId).descriptor.state).toBe("completed");
      expect(send).toHaveBeenCalledTimes(decision === "allow_once" ? 2 : 1);
      expect(f.store.findSessionWorktree(sessionId)?.checkoutPending).toBe(decision === "allow_once" ? undefined : true);
      expect(f.store.listInteractions({ sessionId, status: "open" })).toEqual([]);
    });

  it("adopts only the original sparse profile after verifying the project and the precreated checkout", { timeout: 45_000 }, async () => {
    const f = await createWorktreePrewarmFixture(), target = f.store.getTarget("target-git").descriptor;
    await mkdir(join(f.repo, ".joko"));
    for (const dir of ["src", "other"]) {
      await mkdir(join(f.repo, dir));
      await writeFile(join(f.repo, dir, "index.txt"), dir);
    }
    const configure = (dir: string) => writeFile(join(f.repo, ".joko", "worktree-profiles.json"),
      JSON.stringify({ profiles: { code: { sparse_paths: [dir] } } }));
    await configure("src");
    await git(f.repo, "add", "."); await git(f.repo, "commit", "-m", "two scopes");
    const { id, revision } = (await f.worktrees.sparseProfiles(target, {})).profiles[0]!;
    const input = {
      operationId: "prepare-scoped", connection: f.connection, targetId: target.id, title: "Scoped draft",
      provisionalDraftId: "provisional_wt_sparse_01", providerId: f.model.providerId, modelId: f.model.modelId,
      permissionMode: "ask" as const, planMode: false, fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false, sparseProfile: { id, revision } }
    };
    const sessionId = (await f.host.createSession(input)).value.sessionId;
    const binding = f.store.findSessionWorktree(sessionId)!;
    expect(binding.sparseProfile).toEqual({ id, revision });
    expect(await pathExists(join(binding.path, "other"))).toBe(false);
    const adopt = { ...input, reuseProvisionalSessionId: sessionId };
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-scoped-as-full",
      worktree: { sourceRef: "main", refreshRemote: false } })).rejects.toThrow("configuration changed");
    await configure("other");
    const changed = (await f.worktrees.sparseProfiles(target, {})).profiles[0]!.revision;
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-different-profile",
      worktree: { ...input.worktree, sparseProfile: { id, revision: changed } } })).rejects.toThrow("configuration changed");
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-stale-profile" })).rejects.toThrow();
    expect(readProvisionalSession(f.store, sessionId)?.draftId).toBe(input.provisionalDraftId);
    await configure("src");
    await git(binding.path, "sparse-checkout", "add", "other");
    await expect(f.host.createSession({ ...adopt, operationId: "adopt-changed-checkout" })).rejects.toThrow();
    await git(binding.path, "sparse-checkout", "set", "--cone", "src");
    const result = await f.host.createSession({ ...adopt, operationId: "adopt-scoped" });
    expect(result.value.sessionId).toBe(sessionId);
    expect(f.adapter.creations).toBe(1);
    expect(readProvisionalSession(f.store, sessionId)).toBeUndefined();
    expect(f.store.findSessionWorktree(sessionId)).toEqual(binding);
    expect(await pathExists(join(binding.path, "other"))).toBe(false);
  });

  it("precreates an isolated worktree before first input and adopts it without creating a second worktree", { timeout: 30_000 }, async () => {
    const f = await createWorktreePrewarmFixture();
    const input = {
      operationId: "prepare-wt-task",
      connection: f.connection,
      targetId: "target-git",
      title: "Unsent task",
      provisionalDraftId: "provisional_wt_draft_01",
      providerId: f.model.providerId,
      modelId: f.model.modelId,
      permissionMode: "ask" as const,
      planMode: false,
      fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false }
    };

    const prepared = await f.host.createSession(input);
    const sessionId = prepared.value.sessionId;
    expect(readProvisionalSession(f.store, sessionId)?.draftId).toBe(input.provisionalDraftId);

    const preparedSession = f.store.getSession(sessionId).descriptor;
    expect(preparedSession.worktree).toBeDefined();
    expect(preparedSession.worktree?.state).toBe("active");
    const wtPath = preparedSession.worktree!.path;
    const wtBranch = preparedSession.worktree!.branch;
    expect(await pathExists(wtPath)).toBe(true);
    expect(await pathExists(join(wtPath, ".env.local"))).toBe(true);

    // Prewarm touch succeeds while provisional with worktree.
    await f.host.prewarmSession(sessionId, f.connection, input.provisionalDraftId);

    // Mismatched worktree choice (toggling worktree off) must reject adoption of the worktree session.
    await expect(f.host.createSession({
      ...input,
      worktree: undefined,
      operationId: "adopt-mismatch",
      title: "Mismatch",
      reuseProvisionalSessionId: sessionId
    })).rejects.toThrow("configuration changed");

    // Adopting with matching worktree configuration reuses the exact precreated session & worktree.
    const adopted = await f.host.createSession({
      ...input,
      operationId: "adopt-wt-task",
      title: "Real task with worktree",
      reuseProvisionalSessionId: sessionId
    });
    expect(adopted.value.sessionId).toBe(sessionId);
    expect(f.adapter.creations).toBe(1);
    expect(readProvisionalSession(f.store, sessionId)).toBeUndefined();
    expect(f.store.getSession(sessionId).descriptor.worktree?.path).toBe(wtPath);
    expect(f.store.getSession(sessionId).descriptor.worktree?.branch).toBe(wtBranch);

    // First input runs inside the adopted precreated worktree session.
    f.host.enqueueInput({
      operationId: "wt-first-input",
      connection: f.connection,
      sessionId,
      prompt: { text: "Verify precreated worktree", images: [], files: [], mentions: [], disposition: "prompt" }
    });
    await vi.waitFor(() => expect(f.store.listRuns({ sessionId })[0]?.descriptor.state).toBe("completed"));
    expect(f.adapter.creations).toBe(1);
  });

  it("completely removes the precreated worktree directory and temporary branch on provisional discard", { timeout: 30_000 }, async () => {
    const f = await createWorktreePrewarmFixture();
    const prepared = await f.host.createSession({
      operationId: "prepare-discard-wt",
      connection: f.connection,
      targetId: "target-git",
      title: "Unsent task",
      provisionalDraftId: "provisional_wt_discard_01",
      providerId: f.model.providerId,
      modelId: f.model.modelId,
      permissionMode: "ask",
      planMode: false,
      fastMode: false,
      worktree: { sourceRef: "main", refreshRemote: false }
    });
    const sessionId = prepared.value.sessionId;
    const wt = f.store.getSession(sessionId).descriptor.worktree!;
    expect(await pathExists(wt.path)).toBe(true);
    expect(await git(f.repo, "branch", "--list")).toContain(wt.branch);

    // Discard via provisional delete lifecycle cleanup (same path as Connect deleteSession + provisionalDraftId).
    f.host.assertProvisionalDiscard(sessionId, f.connection, "provisional_wt_discard_01");
    let cleanup = f.store.prepareSessionLifecycleCleanup({
      operationId: "discard-wt-op",
      sessionId,
      disposition: "delete",
      deleteNativeSession: true,
      deleteArtifacts: false,
      releaseWorktree: true,
      cleanupGitSafety: false,
      at: Date.now()
    });
    cleanup = await advanceSessionLifecycleCleanup({
      store: f.store,
      sessionHost: f.host,
      sessionWorktrees: f.worktrees
    }, cleanup);
    f.store.finalizeSessionLifecycleCleanup({ operationId: cleanup.operationId, at: Date.now() });

    expect(await pathExists(wt.path)).toBe(false);
    expect(await git(f.repo, "branch", "--list")).not.toContain(wt.branch);
    expect(f.store.findSession(sessionId)?.descriptor.deletedAt).toBeDefined();
  });
});
