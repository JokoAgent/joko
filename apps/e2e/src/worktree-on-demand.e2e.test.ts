import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { ContactKind, ContactSource, ContactStatus, NewTaskCheckoutMode, OperationState, PermissionMode, RunState } from "@joko/contracts";
import { expect, it } from "vitest";
import { waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, resolvePermissionMutation, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { createDispatchPhone } from "./paired-worker-mobile.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

async function initializeProject(fixture: RealPiSystemFixture) {
  const root = fixture.workspaceDirectory;
  const git = async (...args: string[]) => (await promisify(execFile)("git", args, { cwd: root, windowsHide: true })).stdout.trim();
  await git("init", "-b", "main");
  await git("config", "user.email", "project@example.test");
  await git("config", "user.name", "Project test");
  await writeFile(join(root, "README.md"), "original-boundary-4407\n");
  await git("add", "README.md");
  await git("commit", "-m", "original project");
  const pin = await git("rev-parse", "HEAD");
  return { root, git, pin };
}

async function createPinnedTask(fixture: RealPiSystemFixture) {
  const owner = await fixture.pair();
  const { root, git, pin } = await initializeProject(fixture);
  const availability = await owner.clients.worktree.probeTargetWorktree({ targetId: "workspace-real-pi" });
  expect(availability.onDemandAvailable).toBe(true);
  const create = createSessionMutation({ backendId: "pi", targetId: "workspace-real-pi", displayName: "Pinned project",
    providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID, permissionMode: PermissionMode.BYPASS_PERMISSIONS,
    useWorktree: true, worktreeSourceRef: "main" });
  if (create.payload.case !== "createSession") throw new Error("Missing task creation.");
  create.payload.value.worktreeOnDemand = true;
  const receipt = await submit(owner.clients.operation, owner.connectionId, create);
  expect(receipt.state, receipt.error?.message).toBe(OperationState.SUCCEEDED);
  const sessionId = sessionIdFrom(receipt);
  const store = fixture.application.store;
  const before = store.getSession(sessionId).descriptor;
  expect(before.worktree).toMatchObject({ checkoutPending: true, sourceCommit: pin });
  const pending = await owner.clients.event.getSnapshot({ scope: { kind: { case: "session", value: { sessionId } } } });
  expect(pending.snapshot!.workspaces.map(row => row.workspaceId)).not.toContain(before.worktree!.workspaceId);
  const isolated = before.worktree!.path;
  await expect(readFile(join(isolated, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
  return { owner, root, git, pin, sessionId, store, before, isolated };
}

it.each([false, true])("switches the original project branch from a paired phone, recovers the receipt and restores the staged draft (origin %s)", { timeout: 90_000 }, async remoteSource => {
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true });
  let phone: Awaited<ReturnType<typeof createDispatchPhone>>["phone"] | undefined;
  try {
    const { git, root, pin } = await initializeProject(fixture);
    await git("config", "core.autocrlf", "false");
    await git("branch", "topic");
    const source = remoteSource ? "refs/remotes/origin/topic" : "refs/heads/topic";
    let tip = pin;
    if (remoteSource) {
      const remote = join(fixture.rootDirectory, "upstream.git");
      await git("init", "--bare", remote);
      await git("remote", "add", "origin", remote);
      await git("push", "origin", "topic");
      tip = await git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "remote update");
      await git("-C", remote, "fetch", "--no-tags", root, tip + ":refs/heads/topic");
      expect(await git("-C", remote, "rev-parse", "topic")).toBe(tip);
      expect(await git("rev-parse", source)).toBe(pin);
    }
    await writeFile(join(root, "README.md"), "phone-index\n");
    await git("add", "README.md");
    await writeFile(join(root, "README.md"), "phone-working\n");
    await writeFile(join(root, "phone.txt"), "not tracked\n");
    phone = (await createDispatchPhone()).phone;
    await phone.start();
    const name = "Checkout phone", targetId = "workspace-real-pi";
    const challenge = await phone.requestPairing(fixture.baseUrl, name);
    await phone.pair(fixture.baseUrl, fixture.pairingCode(challenge), name);
    const api = phone.newTaskProjectCheckout(targetId)!;
    const signal = AbortSignal.timeout(70_000);
    const before = await api.review(source, signal);
    expect(await git("rev-parse", source)).toBe(pin);
    expect(before.status).toMatchObject({ branch: "main", dirtyFiles: 2 });
    expect(before.files.map(row => row.path).sort()).toEqual(["README.md", "phone.txt"]);
    expect(await git("branch", "--show-current")).toBe("main");
    const result = await api.apply(before, { kind: "stash" }, signal);
    expect(result).toMatchObject({ state: "complete", ok: true, previousBranch: "main", fetchedCommits: remoteSource ? 1 : 0,
      review: { status: { branch: "topic", headCommit: tip } } });
    expect(await git("status", "--porcelain")).toBe("");
    expect(await git("branch", "--show-current")).toBe("topic");
    const current = phone.newTaskProjectCheckout(targetId)!;
    const receipt = await current.resume(signal);
    expect(receipt).toEqual(result);
    if (receipt?.state !== "complete") throw new Error("Missing original checkout receipt.");
    const undone = await current.apply(receipt.review, { kind: "undo", operationId: receipt.operationId }, signal);
    expect(undone).toMatchObject({ state: "complete", ok: true, undoApplied: true });
    expect(await git("branch", "--show-current")).toBe("main");
    expect(await git("rev-parse", "HEAD")).toBe(pin);
    expect(await git("rev-parse", "topic")).toBe(tip);
    expect(await git("show", ":README.md")).toBe("phone-index");
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("phone-working\n");
    expect(await readFile(join(root, "phone.txt"), "utf8")).toBe("not tracked\n");
    expect(await git("stash", "list")).toBe("");
    expect(fixture.application.store.listSessions({ targetId })).toHaveLength(0);
  } finally { phone?.dispose(); await fixture.close(); }
});

it("fast-forwards the selected branch from a paired phone only after explicit sync and reads the original receipt", { timeout: 90_000 }, async () => {
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true });
  let phone: Awaited<ReturnType<typeof createDispatchPhone>>["phone"] | undefined;
  try {
    const { git, pin, root } = await initializeProject(fixture);
    const remote = join(fixture.rootDirectory, "upstream.git"), publisher = join(fixture.rootDirectory, "publisher");
    await git("init", "--bare", remote);
    await git("remote", "add", "origin", remote);
    await git("push", "-u", "origin", "main");
    await git("clone", "--branch", "main", remote, publisher);
    await writeFile(join(publisher, "README.md"), "phone-upstream-8532\n");
    await git("-C", publisher, "-c", "user.name=Publisher", "-c", "user.email=publisher@example.test", "commit", "-am", "Upstream");
    await git("-C", publisher, "push", "origin", "main");
    const head = await git("-C", publisher, "rev-parse", "HEAD");
    phone = (await createDispatchPhone()).phone;
    await phone.start();
    const name = "Branch phone", targetId = "workspace-real-pi", source = "refs/heads/main";
    const challenge = await phone.requestPairing(fixture.baseUrl, name);
    await phone.pair(fixture.baseUrl, fixture.pairingCode(challenge), name);
    const api = phone.newTaskBranchSync(targetId, source)!;
    const signal = AbortSignal.timeout(45_000);
    const { status } = await api.read(signal);
    expect(status).toMatchObject({ branch: "main", remote: "origin", remoteBranch: "main", ahead: 0, behind: 0 });
    expect(await git("rev-parse", "origin/main")).toBe(pin);
    expect(await git("rev-parse", "HEAD")).toBe(pin);
    expect((await api.sync(status!, signal)).pending).toBe(true);
    const result = await waitFor(() => api.read(signal), row => !row.pending, "paired phone branch update", 40_000);
    expect(result).toMatchObject({ updated: 1, status: { branch: "main", behind: 0 } });
    expect(await git("rev-parse", "HEAD")).toBe(head);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("phone-upstream-8532\n");
    expect((await phone.loadNewTaskWorktree(targetId)).sources.find(row => row.ref === source)?.commit).toBe(head);
    expect(fixture.application.store.listSessions({ targetId })).toHaveLength(0);
  } finally { phone?.dispose(); await fixture.close(); }
});

it("creates a pinned on-demand task from the paired phone and delivers one original Pi input without a checkout", { timeout: 125_000 }, async () => {
  const requests: string[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: ({ request }) => {
    requests.push(JSON.stringify(request.body["messages"]));
    return { kind: "text", text: "Read-only task completed." };
  } });
  let phone: Awaited<ReturnType<typeof createDispatchPhone>>["phone"] | undefined;
  try {
    const { pin, git } = await initializeProject(fixture);
    const mobile = await createDispatchPhone();
    phone = mobile.phone;
    await phone.start();
    const name = "New task phone", targetId = "workspace-real-pi";
    const challenge = await phone.requestPairing(fixture.baseUrl, name);
    await phone.pair(fixture.baseUrl, fixture.pairingCode(challenge), name);
    const proof = await phone.loadNewTaskWorktree(targetId);
    expect(proof.repositoryRoot).toBe(fixture.workspaceDirectory);
    expect(proof.onDemandAvailable).toBe(true);
    expect(proof.checkoutDefault).toMatchObject({ mode: "on-demand", atRepositoryRoot: true, sequence: 0n });
    const settings = (await fixture.pair()).clients.worktree;
    const savedMode = await settings.setNewTaskCheckoutDefault({ targetId,
      expectedRevision: proof.checkoutDefault!.revision, mode: NewTaskCheckoutMode.IMMEDIATE });
    expect(savedMode.checkoutDefault?.mode).toBe(NewTaskCheckoutMode.IMMEDIATE);
    const sourceRef = "refs/heads/main";
    expect(proof.sources.find(item => item.ref === sourceRef)?.commit).toBe(pin);
    const signal = AbortSignal.timeout(30_000);
    const saved = await phone.setTargetWorktreeSourcePreference(targetId, proof.sourcePreference!.revision, sourceRef, signal);
    const second = (await createDispatchPhone()).phone;
    try {
      await second.start();
      const challenge2 = await second.requestPairing(fixture.baseUrl, "Other source reader");
      await second.pair(fixture.baseUrl, fixture.pairingCode(challenge2), "Other source reader");
      const received = await second.loadNewTaskWorktree(targetId);
      expect(received.sourcePreference).toEqual(saved);
      expect(received.checkoutDefault).toMatchObject({ mode: "immediate", revision: savedMode.checkoutDefault!.revision });
      const restored = await settings.setNewTaskCheckoutDefault({ targetId,
        expectedRevision: received.checkoutDefault!.revision, mode: NewTaskCheckoutMode.ON_DEMAND });
      expect((await phone.loadNewTaskWorktree(targetId)).checkoutDefault).toMatchObject({
        mode: "on-demand", revision: restored.checkoutDefault!.revision
      });
      expect(saved.sourceRef).toBe(sourceRef);
      const watch = new AbortController();
      const notices = phone.watchTargetWorktreeSourcePreference(targetId, saved,
        AbortSignal.any([watch.signal, signal]))[Symbol.asyncIterator]();
      try {
        const [changed, reset] = await Promise.all([notices.next(),
          second.setTargetWorktreeSourcePreference(targetId, saved.revision, undefined, signal)]);
        expect(reset.sourceRef).toBeUndefined();
        expect(changed.done).toBeFalsy();
        expect(changed.value).toEqual(reset);
        expect((await phone.loadNewTaskWorktree(targetId)).sourcePreference).toEqual(reset);
      } finally { watch.abort(); await notices.return?.(); }
      await expect(phone.setTargetWorktreeSourcePreference(targetId, saved.revision, sourceRef, signal)).rejects.toThrow();
      expect(await git("rev-parse", "HEAD")).toBe(pin);
      expect(requests).toEqual([]);
    } finally { second.dispose(); }
    expect(await phone.selectNewTaskModel(targetId, { backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      fastMode: false })).toBe(targetId);
    const prompt = "Check the phone reservation 4392";
    const result = await phone.create(targetId, "Read from the phone", mobile.plainTextMobileComposerDraft(prompt),
      undefined, undefined, undefined, { sourceRef, refreshRemote: false, onDemand: true });
    expect(result).toMatchObject({ created: true, sent: true, sessionId: expect.any(String) });
    const store = fixture.application.store, sessionId = result.sessionId!;
    const runs = await waitFor(async () => store.listRuns({ sessionId }), items => items.some(item => item.descriptor.endedAt !== undefined),
      "the first mobile on-demand turn", 60_000);
    expect(runs).toHaveLength(1);
    expect(requests).toEqual([expect.stringContaining(prompt)]);
    const tree = store.getSession(sessionId).descriptor.worktree!;
    expect(tree).toMatchObject({ checkoutPending: true, sourceCommit: pin });
    await expect(readFile(join(tree.path, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(phone.canOpenFiles()).toBe(false);
  } finally { phone?.dispose(); await fixture.close(); }
});

it.each([
  { selection: "default", tools: undefined },
  { selection: "read and write only", tools: ["read", "write"] }
])("moves a real Pi on-demand turn from the pinned query to a normal isolated write exactly once ($selection)",
  { timeout: 150_000 }, async ({ tools: selection }) => {
  const calls: { tools: string[]; last: string }[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, ...(selection && { piSettings: { defaultTools: selection } }),
    providerResponder: ({ request }) => {
    const tools = (request.body["tools"] as { function: { name: string } }[] ?? []).map(row => row.function.name).sort();
    const last = JSON.stringify((request.body["messages"] as unknown[]).at(-1));
    calls.push({ tools, last });
    if (calls.length === 1) return { kind: "tool", name: "joko_project_query", callId: randomUUID(),
      arguments: { operation: "snapshot_read", arguments_json: JSON.stringify({ path: "README.md" }) } };
    if (calls.length === 2) return { kind: "tool", name: "joko_request_worktree", callId: randomUUID(), arguments: {} };
    if (calls.length === 3) return { kind: "text", text: "Preparing the worktree." };
    if (calls.length === 4) return { kind: "tool", name: "write", callId: randomUUID(),
      arguments: { path: "result.txt", content: "isolated result\n" } };
    return { kind: "text", text: "Wrote the result." };
  } });
  let phone: Awaited<ReturnType<typeof createDispatchPhone>>["phone"] | undefined;
  try {
    const { owner, root, git, pin, sessionId, store, before, isolated } = await createPinnedTask(fixture);
    if (!selection) {
      phone = (await createDispatchPhone()).phone;
      await phone.start();
      const name = "Worktree phone";
      const challenge = await phone.requestPairing(fixture.baseUrl, name);
      await phone.pair(fixture.baseUrl, fixture.pairingCode(challenge), name);
      await phone.select(sessionId);
      expect(phone.state).toMatchObject({ status: "connected", selectedId: sessionId });
      expect(phone.state.detail?.sessions.find(row => row.sessionId === sessionId)?.worktree?.checkoutPending).toBe(true);
      expect(phone.canOpenFiles()).toBe(false);
      expect(phone.taskWorkspaceMentionControls()).toBeUndefined();
      expect(phone.taskWorkspacePathPasteControls()).toBeUndefined();
    }
    await git("checkout", "-b", "later");
    await writeFile(join(root, "README.md"), "unrelated-changes\n");
    await git("commit", "-am", "advance project");
    await git("branch", "-f", "main", "HEAD");
    const text = "Read the original README and write the result into the isolated project.";
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(sessionId, BigInt(before.binding.generation), text)));
    await waitFor(async () => store.getRun(runId).descriptor, run => run.endedAt !== undefined, "Checkout and resume", 75_000);
    const observed = await owner.clients.run.getRun({ runId });
    expect(observed.run?.state, JSON.stringify(calls)).toBe(RunState.SUCCEEDED);
    expect(calls).toHaveLength(5);
    for (const call of calls.slice(0, 3)) expect(call.tools).toEqual(["joko_project_query", "joko_request_worktree"]);
    expect(calls[1]!.last).toContain("original-boundary-4407");
    expect(calls[1]!.last).not.toContain("unrelated-changes");
    expect(calls[2]!.last).toContain("Checkout requested");
    expect(calls[3]!.last).toContain(text);
    expect(calls[3]!.tools, JSON.stringify({ resumedTools: calls[3]!.tools, result: calls[4]!.last })).toContain("write");
    const builtin = new Set(["read", "write", "edit", "bash", "ls", "grep", "find"]);
    expect(calls[3]!.tools.filter(name => builtin.has(name))).toEqual(selection ?? ["bash", "edit", "read", "write"]);
    expect(calls[3]!.tools).not.toContain("joko_request_worktree");
    expect(calls[3]!.tools).not.toContain("joko_project_query");
    const after = store.getSession(sessionId).descriptor;
    expect(after.binding).toEqual({ ...before.binding, generation: before.binding.generation + 1 });
    expect(after.worktree?.checkoutPending).toBeUndefined();
    expect(after.worktree?.sourceCommit).toBe(pin);
    const active = await owner.clients.event.getSnapshot({ scope: { kind: { case: "session", value: { sessionId } } } });
    expect(active.snapshot!.workspaces.filter(row => row.workspaceId === after.worktree!.workspaceId)).toMatchObject([{
      targetId: after.targetId, trusted: true, serverPathDisplay: isolated, location: { kind: { case: "serviceNode" } }
    }]);
    expect(await readFile(join(isolated, "result.txt"), "utf8")).toBe("isolated result\n");
    await expect(readFile(join(root, "result.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    if (phone) {
      await phone.refresh();
      expect(phone.state.selectedId).toBe(sessionId);
      const workspaceId = after.worktree!.workspaceId;
      expect(phone.taskWorkspaceMentionControls()?.workspaceId).toBe(workspaceId);
      expect(phone.taskWorkspacePathPasteControls()).toMatchObject({ workspaceId, serverPathDisplay: isolated });
      expect(phone.canOpenFiles()).toBe(true);
      await phone.openFiles();
      expect(phone.state.files.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ workspaceId, relativePath: "result.txt" }),
        expect.objectContaining({ workspaceId, relativePath: "README.md" })
      ]));
      await phone.previewWorkspaceEntry(phone.state.files.entries.find(row => row.relativePath === "README.md")!);
      expect(phone.state.files.preview).toMatchObject({ kind: "text", text: "original-boundary-4407\n" });
    }
    expect(store.listRuns({ sessionId })).toHaveLength(1);
    expect(store.listAttempts(runId)).toHaveLength(2);
    expect(store.listEvents({ sessionId, limit: 500 }).filter(event => event.payload.type === "done")).toHaveLength(1);
  } finally { phone?.dispose(); await fixture.close(); }
});

it("publishes the approved real Pi on-demand attachment to its original task without a checkout", { timeout: 125_000 }, async () => {
  const calls: string[] = [];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: ({ request }) => {
    calls.push(JSON.stringify((request.body["messages"] as unknown[]).at(-1)));
    if (calls.length === 1) return { kind: "tool", name: "joko_project_query", callId: randomUUID(),
      arguments: { operation: "snapshot_document", arguments_json: JSON.stringify({ format: "md", title: "Summary", content: "Task report" }) } };
    return { kind: "text", text: "See the attached document.md." };
  } });
  try {
    const { owner, root, sessionId, store, before, isolated, git } = await createPinnedTask(fixture);
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(sessionId, BigInt(before.binding.generation), "Attach a report.")));
    const [opened] = await waitFor(async () => store.listInteractions({ sessionId, runId, status: "open" }),
      rows => rows.length === 1, "Document confirmation on the original device", 45_000);
    const visible = (await owner.clients.interaction.getInteraction({ interactionId: opened!.id })).interaction;
    expect(visible).toMatchObject({ runId, sessionId, request: { case: "permission",
      value: { explanation: expect.stringContaining("Task report") } } });
    expect((await owner.clients.artifact.listArtifacts({ sessionId })).artifacts).toHaveLength(0);
    const approval = await submit(owner.clients.operation, owner.connectionId, resolvePermissionMutation({
      connectionId: owner.connectionId, interactionId: opened!.id, generation: BigInt(opened!.generation)
    }));
    expect(approval.state, approval.error?.message).toBe(OperationState.SUCCEEDED);
    await waitFor(async () => store.getRun(runId).descriptor, run => run.endedAt !== undefined, "Attachment delivered", 40_000);
    expect((await owner.clients.run.getRun({ runId })).run?.state).toBe(RunState.SUCCEEDED);
    const artifacts = (await owner.clients.artifact.listArtifacts({ sessionId })).artifacts;
    expect(artifacts).toHaveLength(1);
    const record = artifacts[0]!;
    expect(record.blob?.fileName).toBe("document.md");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain(record.artifactId);
    expect(calls[1]).not.toContain(fixture.rootDirectory);
    const snapshot = await owner.clients.event.getSnapshot({ scope: { kind: { case: "session", value: { sessionId, recentTimelineItems: 100 } } } });
    const files = snapshot.snapshot!.timeline.flatMap(e => e.payload?.kind.case === "artifactProduced" ? [e.payload.kind.value.artifact?.artifactId] : []);
    expect(files).toEqual([record.artifactId]);
    const stored = store.getArtifact(record.artifactId);
    expect(stored).toMatchObject({ sessionId, runId });
    expect((await fixture.application.artifacts.readBlob(stored.blob)).data).toEqual(Buffer.from("# Summary\n\nTask report"));
    expect(store.getSession(sessionId).descriptor.worktree).toEqual(before.worktree);
    expect(await git("status", "--porcelain")).toBe("");
    for (const dir of [root, isolated]) await expect(readFile(join(dir, "document.md"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await fixture.close(); }
});

it("keeps real Pi contact and memory reads on the originating project without a checkout", { timeout: 125_000 }, async () => {
  const calls: { tools: string[]; last: string }[] = [];
  const queries = [
    { operation: "contacts_find", args: { query: "Tester" } },
    { operation: "memory_search", args: { query: "Known project" } },
    { operation: "browser_read", args: { url: "https://docs.python.org.attacker.invalid/" } }
  ];
  const fixture = await RealPiSystemFixture.start({ workspaceTrusted: true, providerResponder: ({ request }) => {
    const tools = (request.body["tools"] as { function: { name: string } }[] ?? []).map(row => row.function.name).sort();
    const query = queries[calls.length];
    calls.push({ tools, last: JSON.stringify((request.body["messages"] as unknown[]).at(-1)) });
    if (query) return { kind: "tool", name: "joko_project_query", callId: randomUUID(),
      arguments: { operation: query.operation, arguments_json: JSON.stringify(query.args) } };
    return { kind: "text", text: "I found your project note and contact." };
  } });
  try {
    await fixture.application.makerMemory!.update({ makerEnabled: true });
    const { owner, sessionId, store, before, git, isolated } = await createPinnedTask(fixture);
    const contact = owner.clients.contact;
    const initial = (await contact.getContactDirectory({})).directory!;
    const enabled = (await contact.setContactDirectoryEnabled({ expectedDirectoryRevision: initial.revision, enabled: true })).directory!;
    const person = (await contact.createContact({ expectedDirectoryRevision: enabled.revision, contact: {
      kind: ContactKind.PERSON, displayName: "Project Tester", status: ContactStatus.CONFIRMED, source: ContactSource.MANUAL
    } })).contact!;
    store.putMakerMemoryEntry({ targetId: before.targetId, kind: "project", slug: "note",
      title: "Known project", description: "For pinned tasks", body: "project-marker-327", mode: "create" });
    const runId = queueRunIdFrom(await submit(owner.clients.operation, owner.connectionId,
      sendInputMutation(sessionId, BigInt(before.binding.generation), "Look up my contact and my project note.")));
    await waitFor(async () => store.getRun(runId).descriptor, run => run.endedAt !== undefined, "Read project data", 60_000);
    expect((await owner.clients.run.getRun({ runId })).run?.state, JSON.stringify(calls)).toBe(RunState.SUCCEEDED);
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.tools).toEqual(["joko_project_query", "joko_request_worktree"]);
    expect(calls[1]!.last).toContain(person.summary!.contactId);
    expect(calls[1]!.last).toContain("Project Tester");
    expect(calls[2]!.last).toContain("Known project");
    expect(calls[3]!.last).toContain("No website request");
    expect(store.getSession(sessionId).descriptor.worktree).toEqual(before.worktree);
    expect(store.listArtifacts({ sessionId })).toEqual([]);
    expect(await git("status", "--porcelain")).toBe("");
    await expect(readFile(join(isolated, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await fixture.close(); }
});
