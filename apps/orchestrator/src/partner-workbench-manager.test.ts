import { incomingScope, sessionBindingKey } from "./paired-worker-binding.js";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeSessionBinding, NativeSessionCatalogEntry, NativeSessionCatalogResult, NativeSessionPreview } from "@joko/core";
import { OperationalStore, PartnerStore, PartnerWorkbenchStore, PartnerRoutineStore } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient, type HandlerContext } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { PartnerManager } from "./partner-manager.js";
import { PartnerSessionTaskManager } from "./partner-session-tasks.js";
import { PartnerRoutineManager } from "./partner-routine-manager.js";
import { ScheduleCoordinator } from "./schedule-coordinator.js";
import { PartnerWorkbenchManager, type PartnerWorkbenchStateView } from "./partner-workbench-manager.js";
import { PartnerWorkbenchToolProvider } from "./partner-workbench-tool-provider.js";
import { createPartnerWorkbenchConnectMethods, toProtoGlanceWorkspace, toProtoWorkbench } from "./partner-workbench-connect-service.js";
import { createPartnerAutonomyConnectMethods } from "./partner-autonomy-connect-service.js";
import { PartnerAutonomyManager } from "./partner-autonomy.js";
import { SessionHost } from "./session-host.js";
import { ConnectionManager } from "./connection-manager.js";
import { createPublicServer } from "./server.js";
import type { OrchestratorApplication } from "./application.js";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { AuthenticatedCodeHostProvider, CodeHostPullRequestNotFoundError, createGhCliTokenSource, PublicCodeHostProvider,
  type CodeHostProvider, type CodeHostSessionAuthorizationPort } from "@joko/code-host";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const PROFILE = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities.map((capability) => capability.key === "permission.modes"
  ? { key: "permission.modes", supported: true, options: ["ask", "auto", "bypassPermissions"] } : capability), { key: "permission.change", supported: true },
  { key: "session.preview", supported: true }, { key: "session.catalog", supported: true }] } as const;
class CatalogAdapter extends FakeBackendAdapter {
  entries: NativeSessionCatalogEntry[] = [];
  readonly bind = vi.fn();
  readonly preview = vi.fn();
  materialization: "present" | "absent" | "unknown" = "present";
  failAfterClaim = false;
  previewGate?: Promise<void>;
  async scanNativeSessionCatalog(): Promise<NativeSessionCatalogResult> { return { entries: this.entries, rejectedCount: 0 }; }
  async readNativeSessionPreview(_entry: NativeSessionCatalogEntry): Promise<NativeSessionPreview> {
    this.preview(); await this.previewGate;
    return { messages: [{ role: "user", text: "Original project purpose", at: 1 }, { role: "assistant", text: "Recent source answer", at: 2 }], truncated: false };
  }
  async bindCatalogSession(entry: NativeSessionCatalogEntry, generation: number, claim: (input: { readonly binding: NativeSessionBinding; readonly recoveryReference: string }) => Promise<void>): Promise<NativeSessionBinding> {
    this.bind(); const binding = { opaqueRef: entry.nativeReference, nativeSessionId: entry.nativeSessionId!, generation };
    await claim({ binding, recoveryReference: entry.nativeReference });
    if (this.failAfterClaim) throw new Error("Native acknowledgement unavailable");
    return binding;
  }
  async inspectCatalogSessionMaterialization(): Promise<"present" | "absent" | "unknown"> { return this.materialization; }
}

describe("Partner workbench service and Queue ownership", () => {
  it.runIf(process.platform !== "win32")("grants the exact selected POSIX project and leaves its plain sibling unapproved", async () => {
    const f = await fixture(), selected = f.project + " ";
    mkdirSync(selected);
    writeFileSync(join(selected, "README.md"), "Selected path");
    writeFileSync(join(f.project, "README.md"), "Other path");
    const initial = await f.workbench.readState(f.partner.id);
    const added = await f.workbench.addProject(initial.owner, initial.state.revision, selected);
    expect(added.acceptedProject).toBe(selected);
    const approved = () => f.host.extraDirectories.listForTarget(f.partner.homeTargetId);
    expect(approved()).toMatchObject([{ path: selected, access: "read_write" }]);
    await expect(f.workbench.readProjectFile(added.owner, join(selected, "README.md"))).resolves.toMatchObject({ text: "Selected path" });
    await expect(f.workbench.readProjectFile(added.owner, join(f.project, "README.md"))).rejects.toMatchObject({ code: "WORKBENCH_INVALID" });
    await expect(f.workbench.removeProject(added.owner, added.state.revision, f.project)).rejects.toMatchObject({ code: "WORKBENCH_PROJECT_NOT_FOUND" });
    const literal = join(selected, "literal\\notes.md");
    writeFileSync(literal, "literal");
    await expect(f.workbench.resolveReference(added.owner, literal)).resolves.toMatchObject({ relativePath: "literal\\notes.md" });
    await f.workbench.removeProject(added.owner, added.state.revision, selected);
    expect(approved()).toEqual([]);
  });

  it("reads one question and answer across overlapping 120-event windows and flags a clipped message body", async () => {
    const f = await fixture();
    const { owner } = await grant(f);
    const session = createProjectTask(f, Date.now());
    const route = { sessionId: session.id, targetId: session.targetId, backendId: session.backendId, generation: session.binding.generation, traceId: "preview" };
    const message = (role: "user" | "assistant", text: string) => f.store.appendEvent({ ...route,
      payload: { type: "message_complete", role, blocks: [{ kind: "text", text }] } });
    f.store.transaction(() => {
      f.store.appendEvent({ ...route, payload: { type: "status", key: "started" } });
      message("user", "Q".repeat(1100)); message("assistant", "A".repeat(1100));
      for (let index = 0; index < 118; index++) f.store.appendEvent({ ...route, payload: { type: "status", key: "progress" } });
    });
    const detail = () => f.workbench.readDetail(owner, `task:${session.id}`);
    const initial = await detail();
    expect(initial.truncated).toBe(false);
    expect(initial.transcript.map(item => item.role)).toEqual(["user", "assistant"]);
    message("user", "q".repeat(1100)); message("assistant", "a".repeat(1100));
    const clipped = await detail();
    expect(clipped.transcript.map(item => item.text.length)).toEqual([200, 1100, 1100, 1100]);
    expect(clipped.truncated).toBe(true);
  });

  it("keeps a paired Worker out of project workbench counts, reads and follow-ups even after release", async () => {
    const f = await fixture();
    const { owner } = await grant(f);
    const task = createProjectTask(f, Date.now());
    const id = "task:" + task.id;
    const projectRows = async () => {
      const view = await f.workbench.readState(f.partner.id);
      return [...view.tasks, ...view.candidates].filter(row => row.sessionId === task.id);
    };
    expect((await projectRows()).map(row => row.id)).toEqual([id, id]);
    f.store.setSetting("service", task.id, sessionBindingKey, task.id);
    for (const state of ["missing", "ready", "released"]) {
      if (state !== "missing") f.store.setSetting("service", incomingScope, task.id, { sessionId: task.id, state });
      expect(await projectRows()).toEqual([]);
      const view = await f.workbench.readState(f.partner.id);
      expect(view.projectOptions.some(option => option.path === f.project && option.taskCount > 0)).toBe(false);
      await expect(f.workbench.readDetail(owner, id)).rejects.toMatchObject({ code: "WORKBENCH_TASK_NOT_FOUND" });
      await expect(f.workbench.continueTask(owner, id, "Continue", "continue-" + state))
        .rejects.toMatchObject({ code: "WORKBENCH_TASK_NOT_FOUND" });
      expect(f.store.listQueueItems({ sessionId: task.id })).toEqual([]);
    }
  });

  it("discards a project observation when a paired Worker binding arrives during the native scan", async () => {
    const f = await fixture();
    await grant(f);
    const task = createProjectTask(f, Date.now());
    const scan = f.host.scanNativeSessionPreviews.bind(f.host);
    vi.spyOn(f.host, "scanNativeSessionPreviews").mockImplementationOnce(async (...args) => {
      const result = await scan(...args);
      f.store.setSetting("service", task.id, sessionBindingKey, task.id);
      f.store.setSetting("service", incomingScope, task.id, { sessionId: task.id, state: "ready" });
      return result;
    });
    await expect(f.workbench.readState(f.partner.id)).rejects.toMatchObject({ code: "WORKBENCH_TASK_NOT_FOUND" });
    expect((await f.workbench.readState(f.partner.id)).tasks.some(row => row.sessionId === task.id)).toBe(false);
  });

  it("lists an old project task by the time of its recent answer", async () => {
    const now = Date.now();
    const f = await fixture([], { now: () => now });
    await grant(f);
    const session = createProjectTask(f, now - 37 * 86_400_000);
    const before = await f.workbench.readState(f.partner.id);
    expect(before.tasks.some(task => task.sessionId === session.id)).toBe(false);
    f.store.appendEvent({ sessionId: session.id, backendId: session.backendId, targetId: session.targetId,
      generation: session.binding.generation, emittedAt: now, traceId: "recent-answer",
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Recent answer" }] } });
    const after = await f.workbench.readState(f.partner.id);
    expect(after.tasks.find(task => task.sessionId === session.id)).toMatchObject({ updatedAt: now });
    expect(after.olderCount).toBe(before.olderCount - 1);
  });

  it("reads item pull requests through the original provider cache and retires a revoked grant during an outbound read", async () => {
    let now = Date.now(); let authorization!: CodeHostSessionAuthorizationPort;
    let finish!: (value: Awaited<ReturnType<CodeHostProvider["getPullRequest"]>>) => void;
    const pending = new Promise<Awaited<ReturnType<CodeHostProvider["getPullRequest"]>>>((resolve) => { finish = resolve; });
    const result = { state: "merged" as const, draft: false, title: "Change", headBranch: "topic" };
    const getPullRequest = vi.fn<CodeHostProvider["getPullRequest"]>().mockImplementationOnce(() => pending).mockResolvedValue(result);
    const f = await fixture([], { now: () => now, pullRequestProviders: (port) => { authorization = port;
      return [{ capability: "code-host.pull-request", supports: () => true, getPullRequest }]; } });
    const granted = await grant(f);
    let view = await f.workbench.setJudgment(granted.owner, granted.state.revision, { taskId: "item:change", project: f.project, title: "Change", verdict: "unfinished", next: "Review it", ref: "https://code.example/acme/work/pull/42" });
    await vi.waitFor(() => expect(getPullRequest).toHaveBeenCalledOnce());
    const reference = getPullRequest.mock.calls[0]![0];
    expect(view.tasks.find((task) => task.id === "item:change")?.pullRequest).toMatchObject({ reference: { number: 42 } });
    expect(authorization.authorize(f.partner.canonicalSessionId!, reference)).toBeDefined();
    view = await f.workbench.removeProject(view.owner, view.state.revision, f.project);
    expect(authorization.authorize(f.partner.canonicalSessionId!, reference)).toBeUndefined();
    finish(result); await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await f.workbench.readState(f.partner.id)).tasks).toEqual([]);
    await f.workbench.addProject(view.owner, view.state.revision, f.project);
    await vi.waitFor(async () => expect((await f.workbench.readState(f.partner.id)).tasks.find((task) => task.id === "item:change")?.pullRequest?.projection?.state).toBe("merged"));
    expect(getPullRequest).toHaveBeenCalledTimes(2);
    now += 61_000; getPullRequest.mockRejectedValueOnce(new Error("Provider unavailable"));
    const cached = await f.workbench.readState(f.partner.id);
    expect(cached.tasks.find((task) => task.id === "item:change")?.pullRequest?.projection?.state).toBe("merged");
    await vi.waitFor(() => expect(getPullRequest).toHaveBeenCalledTimes(3));
    expect((await f.workbench.readDetail(cached.owner, "item:change")).task.pullRequest?.projection?.state).toBe("merged");
    expect(JSON.stringify((await f.workbench.readState(f.partner.id)).tasks)).not.toContain("Provider unavailable");

    now += 11 * 60_000 + 1;
    getPullRequest.mockRejectedValueOnce(new CodeHostPullRequestNotFoundError());
    const methods = createPartnerWorkbenchConnectMethods(f.workbench, () => ({ id: "owner" }));
    const context = {} as HandlerContext;
    const request = create(contract.GetPartnerWorkbenchRequestSchema, { partnerId: f.partner.id });
    const read = async () => {
      const response = create(contract.GetPartnerWorkbenchResponseSchema, await methods.getPartnerWorkbench(request, context));
      return response.workbench?.tasks.find(task => task.id === "item:change")?.pullRequest;
    };
    await vi.waitFor(async () => expect(await read()).toMatchObject({ observed: false,
      state: contract.CodeHostPullRequestState.UNSPECIFIED, reference: { number: 42n, webUrl: reference.webUrl } }));
    const persisted = await f.workbench.readDetail(cached.owner, "item:change");
    expect(persisted.task.judgment?.ref).toBe(reference.webUrl);
    expect(persisted.task.pullRequest?.projection).toBeUndefined();
    expect(getPullRequest).toHaveBeenCalledTimes(4);
    expect((await read())?.observed).toBe(false);
    expect(getPullRequest).toHaveBeenCalledTimes(4);

    now += 30_001;
    getPullRequest.mockRejectedValueOnce(new Error("Temporary provider failure"));
    expect((await read())?.observed).toBe(false);
    await vi.waitFor(() => expect(getPullRequest).toHaveBeenCalledTimes(5));
    expect((await read())?.observed).toBe(false);

    now += 60_001;
    await vi.waitFor(async () => expect(await read()).toMatchObject({ observed: true, state: contract.CodeHostPullRequestState.MERGED }));
    expect(getPullRequest).toHaveBeenCalledTimes(6);
  });

  it("retires the original workbench pull request on account replacement and target retirement", async () => {
    let revision = 1;
    let authorization!: CodeHostSessionAuthorizationPort;
    const result = { state: "merged" as const, draft: false, title: "First account", headBranch: "topic" };
    const getPullRequest = vi.fn<CodeHostProvider["getPullRequest"]>().mockResolvedValue(result);
    const f = await fixture([], {
      now: () => 1_700_000_000_000,
      pullRequestCredentialRevision: () => revision,
      pullRequestProviders: port => {
        authorization = port;
        return [{ capability: "code-host.pull-request", supports: () => true, getPullRequest }];
      }
    });
    const granted = await grant(f);
    await f.workbench.setJudgment(granted.owner, granted.state.revision, { taskId: "item:change", project: f.project,
      title: "Change", verdict: "unfinished", next: "Review", ref: "https://code.example/acme/work/pull/42" });
    const observation = async () => (await f.workbench.readState(f.partner.id)).tasks.find(task => task.id === "item:change")?.pullRequest?.projection;
    await vi.waitFor(async () => expect((await observation())?.title).toBe("First account"));
    const reference = getPullRequest.mock.calls[0]![0];
    const first = authorization.authorize(granted.owner.sessionId, reference)!;
    expect(authorization.isCurrent(first, reference)).toBe(true);
    revision++;
    getPullRequest.mockResolvedValue({ ...result, title: "Second account" });
    expect(authorization.isCurrent(first, reference)).toBe(false);
    expect(await observation()).toBeUndefined();
    await vi.waitFor(async () => expect((await observation())?.title).toBe("Second account"));
    f.workbench.retirePartner(f.partner.id, granted.owner.targetId);
    expect(authorization.authorize(granted.owner.sessionId, reference)).toBeUndefined();
  });

  it.each([[404, 200], [200, 200], [200, 404]])("refreshes an anonymous %i workbench observation with authenticated status %i", async (anonymousStatus, firstAuthenticatedStatus) => {
    let now = Date.now();
    let loggedIn = false;
    let anonymousRequests = 0;
    let authenticatedRequests = 0;
    let authenticatedStatus: number = firstAuthenticatedStatus;
    const token = "workbench-fixture-credential";
    const command = vi.fn(async () => {
      if (!loggedIn) throw new Error("The fixture is signed out.");
      return Buffer.from(`${token}\n`);
    });
    const credentialSource = createGhCliTokenSource({ command, exists: () => false, now: () => now });
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      const credential = new Headers(init?.headers).get("authorization");
      expect(url.origin).toBe("https://api.github.com");
      if (url.pathname === "/graphql") return new Response(null, { status: 503 });
      expect(url.pathname).toBe("/repos/acme/work/pulls/42");
      const authenticated = credential !== null;
      if (authenticated) {
        expect(credential).toBe(`Bearer ${token}`);
        authenticatedRequests += 1;
      } else anonymousRequests += 1;
      const status = authenticated ? authenticatedStatus : anonymousStatus;
      if (status !== 200) return new Response(null, { status });
      return new Response(JSON.stringify({ state: authenticated ? "closed" : "open", draft: false, merged: authenticated,
        merged_at: authenticated ? "2026-11-13T06:00:00Z" : null, title: "Change", head: { ref: "topic" } }),
      { headers: { "content-type": "application/json" } });
    });
    const f = await fixture([], { now: () => now, pullRequestProviders: authorization => [
      new AuthenticatedCodeHostProvider({ authorization, credentialSource, fetch, now: () => now }),
      new PublicCodeHostProvider({ fetch, now: () => now })
    ] });
    const granted = await grant(f);
    const webUrl = "https://github.com/acme/work/pull/42";
    await f.workbench.setJudgment(granted.owner, granted.state.revision, {
      taskId: "item:login", project: f.project, title: "Change", verdict: "unfinished", next: "Review it", ref: webUrl
    });
    const methods = createPartnerWorkbenchConnectMethods(f.workbench, () => ({ id: "owner" }));
    const request = create(contract.GetPartnerWorkbenchRequestSchema, { partnerId: f.partner.id });
    const readWorkbench = async () => create(contract.GetPartnerWorkbenchResponseSchema, await methods.getPartnerWorkbench(request, {} as HandlerContext));
    const read = async () => (await readWorkbench()).workbench?.tasks.find(task => task.id === "item:login")?.pullRequest;
    await vi.waitFor(async () => {
      expect(await read()).toMatchObject({ observed: anonymousStatus === 200, reference: { webUrl },
        state: anonymousStatus === 200 ? contract.CodeHostPullRequestState.OPEN : contract.CodeHostPullRequestState.UNSPECIFIED });
      expect(anonymousRequests).toBe(1);
    });
    expect(command).toHaveBeenCalledOnce();
    loggedIn = true;
    now += 29_000;
    expect((await read())?.state).toBe(anonymousStatus === 200 ? contract.CodeHostPullRequestState.OPEN : contract.CodeHostPullRequestState.UNSPECIFIED);
    expect(authenticatedRequests).toBe(0);
    now += 91_000;
    await vi.waitFor(async () => {
      expect(await read()).toMatchObject({ observed: firstAuthenticatedStatus === 200, reference: { webUrl },
        state: firstAuthenticatedStatus === 200 ? contract.CodeHostPullRequestState.MERGED : contract.CodeHostPullRequestState.UNSPECIFIED });
      expect(authenticatedRequests).toBe(1);
    });
    expect(command).toHaveBeenCalledTimes(2);
    expect(anonymousRequests).toBe(1);
    expect(toJsonString(contract.GetPartnerWorkbenchResponseSchema, await readWorkbench())).not.toContain(token);

    now += 60_001;
    authenticatedStatus = 503;
    await vi.waitFor(async () => { await read(); expect(authenticatedRequests).toBe(2); });
    expect((await read())?.observed).toBe(firstAuthenticatedStatus === 200);
    await new Promise<void>(resolve => setImmediate(resolve));
    now += 60_001;
    authenticatedStatus = 200;
    await vi.waitFor(async () => {
      expect(await read()).toMatchObject({ observed: true, state: contract.CodeHostPullRequestState.MERGED });
      expect(authenticatedRequests).toBe(3);
    });
    expect(anonymousRequests).toBe(1);
    await new Promise<void>(resolve => setImmediate(resolve));

    loggedIn = false;
    credentialSource.invalidate();
    now += 60_001;
    await vi.waitFor(async () => { await read(); expect(command).toHaveBeenCalledTimes(3); });
    expect(anonymousRequests).toBe(1);
  });

  it("projects only current bound channel labels and status into both workspaces, including after a rebind", async () => {
    const bindings = new Map<string, import("./partner-messaging.js").PartnerMessagingBinding>();
    const f = await fixture([], { messaging: { binding: id => bindings.get(id)! } });
    for (const id of ["mine", "foreign", "stale", "mismatched", "unassigned"]) {
      const row = f.store.createMessagingConnection({ id, channel: "telegram", ownerProviderUserId: "private-owner",
        configuration: { private: "private-settings" } });
      const enabled = f.store.replaceMessagingCredential({ connectionId: id, expectedRevision: row.revision, expectedGeneration: row.generation,
        credentialReferenceId: "private-credential-" + id, credentialGeneration: "1".repeat(64), enable: true });
      const connection = f.store.updateMessagingConnectionRuntime({ connectionId: id, expectedGeneration: enabled.generation,
        expectedRevision: enabled.revision, runtimeStatus: "connected", providerUsername: "bot-" + id, providerAccountId: "private-account-" + id });
      bindings.set(id, { connectionId: id === "mismatched" ? "mine" : id, revision: 1,
        connectionGeneration: id === "stale" ? row.generation : connection.generation,
        ...(id === "unassigned" ? {} : { partnerId: id === "foreign" ? "other" : f.partner.id }) });
    }
    const expected = create(contract.PartnerWorkspaceChannelSchema, { channel: contract.MessagingChannel.TELEGRAM,
      runtimeStatus: contract.MessagingConnectionRuntimeStatus.CONNECTED, displayName: "bot-mine" });
    const check = async (rows: contract.PartnerWorkspaceChannel[]) => {
      const summary = toProtoGlanceWorkspace(await f.workbench.readGlance(f.partner.id));
      const full = toProtoWorkbench(await f.workbench.readState(f.partner.id));
      expect(summary.channels).toEqual(rows);
      expect(full.channels).toEqual(rows);
      expect(toJsonString(contract.PartnerGlanceWorkspaceSchema, summary)).not.toContain("private-");
      expect(toJsonString(contract.PartnerWorkbenchSnapshotSchema, full)).not.toContain("private-");
    };
    await check([expected]);
    bindings.set("mine", { ...bindings.get("mine")!, revision: 2, partnerId: "other" });
    await check([]);
  });

  it("observes only bound project labels and original routines without scanning, granting or disclosing prompts", async () => {
    const f = await fixture();
    const observer = new PartnerAutonomyManager({ store: f.store, profiles: f.partnerStore, partners: f.partners, tasks: f.sessionTasks });
    const routine = await f.routines.save({ partnerId: f.partner.id, partnerRevision: f.partner.revision, requestId: "workbench-glance-routine",
      definition: { name: "Evening review", prompt: "Private review instructions", enabled: true, silentWhenIdle: true,
        triggers: [{ id: "time", kind: "interval", intervalMs: 3_600_000, anchorMs: Date.now() + 86_400_000 }] } });
    await f.workbenches.addProject(f.partner.id, 1n, f.project);
    const scan = vi.spyOn(f.host, "scanNativeSessionPreviews"), grant = vi.spyOn(f.host, "refreshTargetExtraDirectories");
    const read = vi.spyOn(f.workbenches, "read");
    const methods = createPartnerAutonomyConnectMethods(observer, () => ({ id: "owner" }), f.workbench);
    const context = { signal: new AbortController().signal } as HandlerContext;
    const glance = async (includeWorkspace: boolean) => create(contract.GetPartnerGlanceResponseSchema, await methods.getPartnerGlance(
      create(contract.GetPartnerGlanceRequestSchema, { partnerId: f.partner.id, includeWorkspace }), context));
    expect((await glance(false)).workspace).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const result = await glance(true);
    expect(result.workspace).toMatchObject({ owner: { partnerId: f.partner.id, sessionId: f.partner.canonicalSessionId },
      projectNames: ["project"], automations: [{ source: { case: "routineId", value: routine.id }, title: "Evening review", enabled: true,
        writableRoutineRevision: { value: BigInt(routine.revision) } }] });
    const serialized = JSON.stringify(result.workspace, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    expect(serialized).not.toContain("Private review instructions");
    expect(serialized).not.toContain(JSON.stringify(f.project).slice(1, -1));
    expect(scan).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    read.mockRejectedValueOnce(new Error("Unavailable file"));
    expect(await glance(true)).toMatchObject({ workspaceUnavailable: true, partnerId: f.partner.id });
  });

  it("projects owned routines from their definition, activity and history without exposing backing schedules", async () => {
    const f = await fixture();
    const definition = { name: "Standing review", prompt: "Review changes.", enabled: true, silentWhenIdle: true,
      triggers: [{ id: "time", kind: "interval" as const, intervalMs: 3_600_000, anchorMs: Date.now() + 86_400_000 }] };
    const items = await Promise.all(["running", "queued", "disabled", "failed", "new"].map(async name => {
      return f.routines.save({ partnerId: f.partner.id, partnerRevision: f.partner.revision, requestId: `workbench-routine-${name}`,
        definition: { ...definition, name, enabled: name !== "disabled" } });
    }));
    vi.spyOn(f.routines, "list").mockImplementation(id => id === f.partner.id ? items.map(item => ({ ...item,
      ...(item.name === "running" || item.name === "queued" ? { activity: item.name } : {}) })) : []);
    vi.spyOn(f.routines, "history").mockImplementation((_id, routineId) => ({ runs: routineId === items[3]!.id ? [{
      id: "failed-run", routineId, revision: 1, triggerIds: ["time"], events: [], status: "failed", createdAt: 4_000_000_000_000,
      finishedAt: 4_000_000_000_001, error: "Check failed\n  explicitly" }] : [] }));
    const schedule = { backendId: f.adapter.id, targetId: f.partner.homeTargetId, sessionMode: "bound" as const,
      sessionId: f.partner.canonicalSessionId!, name: "Ordinary interval", kind: "interval" as const, expression: "3600s", anchorAt: Date.now(), timezone: "UTC", enabled: false,
      prompt: { text: "Check", images: [], files: [], mentions: [], disposition: "prompt" as const }, executionSnapshot: {}, overlapPolicy: "skip" as const, misfirePolicy: "skip" as const };
    f.store.upsertSchedule({ ...schedule, id: "ordinary" });
    f.store.upsertSchedule({ ...schedule, id: "private-backing", executionSnapshot: { partnerRoutine: { partnerId: f.partner.id, routineId: items[0]!.id } } });
    const summary = await f.workbench.readGlance(f.partner.id);
    expect(summary.automations.filter(item => item.source === "scheduleId")).toMatchObject([{ id: "ordinary", state: "stopped" }]);
    expect(summary.automations.find(item => item.id === items[0]!.id)?.state).toBe("running");
    expect(summary.automations.find(item => item.id === items[1]!.id)?.state).toBe("queued");
    const view = await f.workbench.readState(f.partner.id);
    expect(view.projects).toEqual([]);
    expect(view.tasks.filter(task => task.routine !== undefined)).toHaveLength(items.length);
    expect(view.tasks.find(task => task.routine?.id === items[0]!.id)).toMatchObject({ state: "running", group: "running", project: "" });
    expect(view.tasks.find(task => task.routine?.id === items[1]!.id)).toMatchObject({ state: "queued", group: "todo" });
    expect(view.tasks.find(task => task.routine?.id === items[2]!.id)).toMatchObject({ state: "stopped", group: "done", routine: { enabled: false } });
    expect(view.tasks.find(task => task.routine?.id === items[3]!.id)).toMatchObject({ state: "automation", group: "done", updatedAt: 4_000_000_000_001,
      routine: { lastRun: { status: "failed", summary: "Check failed explicitly" } } });
    expect(view.tasks.find(task => task.routine?.id === items[4]!.id)?.routine?.lastRun).toBeUndefined();
    expect(view.tasks.find(task => task.scheduleId === "ordinary")).toMatchObject({ sourceLabel: "Automation" });
    expect(view.tasks.some(task => task.scheduleId === "private-backing")).toBe(false);
    await expect(f.workbench.continueTask(view.owner, `routine:${items[0]!.id}`, "", "routine-not-task")).rejects.toMatchObject({ code: "WORKBENCH_TASK_NOT_FOUND" });
  });
  it("reads independent tasks and continues the same owned Session through its task owner", async () => {
    const f = await fixture(); const task = await f.sessionTasks.start(f.partner.canonicalSessionId!, "workbench-independent", { instruction: "Prepare the draft", workingDir: f.project }, () => undefined);
    const view = await grant(f); const row = view.tasks.find(item => item.sessionId === task.sessionId)!;
    expect(row).toMatchObject({ ownedBackground: true, project: f.project });
    const next = await f.workbench.continueTask(view.owner, row.id, "Add a summary", "workbench-task-followup");
    expect(next.sessionId).toBe(task.sessionId); expect(f.store.listSessions()).toHaveLength(2);
    expect(f.store.listQueueItems({ sessionId: task.sessionId! })).toHaveLength(2);
  });
  it("keeps owned routines readable while a canonical model change waits for the next send", async () => {
    const secondary = new FakeBackendAdapter({ ...PROFILE, id: "next-backend" });
    const f = await fixture([secondary]);
    const routine = await f.routines.save({ partnerId: f.partner.id, partnerRevision: f.partner.revision, requestId: "workbench-pending-routine", definition: {
      name: "Standing review", prompt: "Review changes.", enabled: false, silentWhenIdle: true,
      triggers: [{ id: "interval", kind: "interval", intervalMs: 3_600_000 }] } });
    const route = { backendId: secondary.id, providerId: "test", modelId: "text", effort: "medium", fastMode: false };
    const updated = await f.partners.updatePartner(f.partner.id, f.partner.revision, { capabilities: { ...f.partner.capabilities, modelChain: [route] } });
    expect(f.host.getSessionRuntimeControl(f.partner.canonicalSessionId!)).toMatchObject({ handoffState: "pending" });
    expect(f.store.getSession(f.partner.canonicalSessionId!).descriptor.backendId).toBe(f.adapter.id);
    const view = await f.workbench.readState(updated.id);
    expect(view.owner.profileVersion).toBe(updated.profileVersion);
    expect(view.tasks.find(task => task.routine?.id === routine.id)).toMatchObject({ title: "Standing review" });
  });
  it("creates a visible ordinary task with the independent route and preserves the model of existing work", async () => {
    const secondary = new FakeBackendAdapter({ ...PROFILE, id: "task-backend", models: [{ ...PROFILE.models[0]!, modelId: "task-model" }] });
    const f = await fixture([secondary]);
    const selected = await f.partners.updatePartner(f.partner.id, f.partner.revision, {
      taskModelOverride: { backendId: secondary.id, providerId: "test", modelId: "task-model", effort: "medium", fastMode: false }
    });
    let view: PartnerWorkbenchStateView = await grant(f);
    view = await f.workbench.setJudgment(view.owner, view.state.revision, { taskId: "item:task-model", project: f.project,
      title: "Task model", verdict: "idea", next: "Create the deliverable" });
    const createTask = vi.spyOn(f.host, "createServiceSession");
    const first = await f.workbench.continueTask(view.owner, "item:task-model", "Create the deliverable", "independent-model-effect");
    const child = f.store.getSession(first.sessionId).descriptor;
    expect(child).toMatchObject({ backendId: secondary.id, modelId: "task-model", effort: "medium", fastMode: false });
    expect(f.store.listQueueItems({ sessionId: child.id })).toHaveLength(1);
    expect(f.partnerStore.getSessionLink(child.id)).toBeUndefined();
    expect(f.store.getSession(f.partner.canonicalSessionId!).descriptor.backendId).toBe(f.adapter.id);
    const after = await f.workbench.readState(f.partner.id);
    expect(after.tasks.find(task => task.sessionId === child.id)).toMatchObject({ ownedBackground: true });
    await f.partners.updatePartner(f.partner.id, selected.revision, { taskModelOverride: null });
    const current = await f.workbench.readState(f.partner.id);
    await f.workbench.continueTask(current.owner, `task:${child.id}`, "Add a summary", "same-task-followup");
    expect(createTask).toHaveBeenCalledOnce(); expect(f.store.getSession(child.id).descriptor.backendId).toBe(secondary.id);
  });

  it("delivers a project handover through production HTTP, authenticated contracts, SQLite and the canonical user Queue", async () => {
    const f = await fixture(); const connections = new ConnectionManager(f.store);
    const routine = await f.routines.save({ partnerId: f.partner.id, partnerRevision: f.partner.revision, requestId: "workbench-http-routine", definition: {
      name: "Standing review", prompt: "Review changes.", enabled: false, silentWhenIdle: true,
      triggers: [{ id: "cron", kind: "cron", expression: "0 * * * *", timezone: "Asia/Taipei" }] } });
    const challenge = connections.issuePairing("Workbench observer");
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Workbench observer" });
    const server = await createPublicServer({ config: { publicOrigin: "http://127.0.0.1", allowInsecureLoopback: true, allowInsecureLan: false, corsOrigins: [], webDirectory: join(f.root, "no-web-build"), dataDirectory: f.managed },
      store: f.store, connections, artifacts: {}, blobTransfers: {}, artifactRepository: {}, workspaces: f.workspace, workspaceChanges: {}, scheduler: {},
      adapters: [f.adapter], browserActivity: [], sessionHost: f.host, partners: f.partners, partnerWorkbenches: f.workbench
    } as unknown as OrchestratorApplication);
    server.log.level = "silent";
    try {
      const baseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      const transport = createConnectTransport({ baseUrl, httpVersion: "1.1", defaultTimeoutMs: 10_000,
        interceptors: [next => request => { request.header.set("authorization", `Bearer ${paired.authKey}`); return next(request); }] });
      const client = createClient(contract.PartnerService, transport);
      const initial = (await client.getPartnerWorkbench({ partnerId: f.partner.id })).workbench!;
      expect(initial.tasks).toMatchObject([{ id: `routine:${routine.id}`, kind: contract.PartnerWorkbenchTaskKind.AUTOMATION, state: contract.PartnerWorkbenchTaskState.STOPPED,
        routine: { id: routine.id, enabled: false, triggers: [{ kind: { case: "cron", value: { expression: "0 * * * *", timezone: "Asia/Taipei" } } }] } }]);
      expect(initial.tasks[0]?.scheduleId).toBeUndefined();
      const handed = (await client.addPartnerWorkbenchProject({ owner: initial.owner, expectedRevision: initial.revision, path: f.project })).workbench!;
      expect(handed.projects).toMatchObject([{ path: f.project, exists: true }]);
      expect(f.host.extraDirectories.listForTarget(f.partner.homeTargetId)).toMatchObject([{ path: f.project }]);
      expect(f.store.listSessions()).toHaveLength(1);
      const canonical = f.store.getSession(f.partner.canonicalSessionId!).descriptor;
      const response = await createClient(contract.OperationService, transport).submitOperation({ operationId: "workbench-human-handover", connectionId: paired.connection.id,
        mutation: { preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: canonical.id }, expectedGeneration: BigInt(canonical.binding.generation) }],
          payload: { case: "sendInput", value: { sessionId: canonical.id, input: { parts: [{ content: { case: "text", value: `Please take over ongoing work in ${f.project}.` } }] }, deliveryMode: contract.QueueDeliveryMode.PROMPT } } } });
      expect(response.operation?.state).toBe(contract.OperationState.SUCCEEDED);
      const queue = f.store.listQueueItems({ sessionId: canonical.id });
      expect(queue).toHaveLength(1); expect(f.store.getRun(queue[0]!.runId).descriptor.source).toBe("user");
      expect(f.store.getOperation("workbench-human-handover")).toMatchObject({ status: "completed", connectionId: paired.connection.id });
      const detail = await client.getPartnerWorkbench({ partnerId: f.partner.id });
      expect(detail.workbench?.owner?.sessionId).toBe(canonical.id);
      await client.removePartnerWorkbenchProject({ owner: handed.owner, expectedRevision: handed.revision, path: f.project });
      expect(f.host.extraDirectories.listForTarget(f.partner.homeTargetId)).toEqual([]);
      expect(f.store.listQueueItems({ sessionId: canonical.id })).toHaveLength(1);
      const unauthenticated = createClient(contract.PartnerService, createConnectTransport({ baseUrl, httpVersion: "1.1" }));
      await expect(unauthenticated.getPartnerWorkbench({ partnerId: f.partner.id })).rejects.toMatchObject({ code: Code.Unauthenticated });
    } finally { await server.close(); }
  });

  it("authenticates both sides of generated reads and maps project CAS, detail and reference boundaries", async () => {
    const f = await fixture(); const authenticate = vi.fn(() => ({ id: "owner" }));
    const methods = createPartnerWorkbenchConnectMethods(f.workbench, authenticate); const context = {} as HandlerContext;
    const initial = (await methods.getPartnerWorkbench(create(contract.GetPartnerWorkbenchRequestSchema, { partnerId: f.partner.id }), context)).workbench!;
    const added = await methods.addPartnerWorkbenchProject(create(contract.AddPartnerWorkbenchProjectRequestSchema, { owner: initial.owner, expectedRevision: initial.revision, path: f.project }), context);
    expect(added.acceptedProject).toBe(f.project);
    await expect(methods.removePartnerWorkbenchProject(create(contract.RemovePartnerWorkbenchProjectRequestSchema, { owner: initial.owner, expectedRevision: initial.revision, path: f.project }), context)).rejects.toMatchObject({ code: Code.Aborted });
    const judged = (await methods.setPartnerWorkbenchJudgment(create(contract.SetPartnerWorkbenchJudgmentRequestSchema, { owner: added.workbench!.owner, expectedRevision: added.workbench!.revision,
      judgment: { taskId: "item:idea", project: f.project, title: "Idea", verdict: contract.PartnerWorkbenchVerdict.IDEA, next: "Review" } }), context)).workbench!;
    expect((await methods.getPartnerWorkbenchDetail(create(contract.GetPartnerWorkbenchDetailRequestSchema, { owner: judged.owner, taskId: "item:idea" }), context)).detail?.task).toMatchObject({ kind: contract.PartnerWorkbenchTaskKind.ITEM, group: contract.PartnerWorkbenchGroup.TODO });
    writeFileSync(join(f.project, "README.md"), "Project context");
    expect(await methods.readPartnerWorkbenchDocument(create(contract.ReadPartnerWorkbenchDocumentRequestSchema, { owner: judged.owner, path: join(f.project, "README.md") }), context)).toMatchObject({ text: "Project context", truncated: false });
    expect(await methods.resolvePartnerWorkbenchReference(create(contract.ResolvePartnerWorkbenchReferenceRequestSchema, { owner: judged.owner, ref: join(f.project, "README.md") }), context)).toMatchObject({ kind: "file", relativePath: "README.md" });
    expect((await methods.removePartnerWorkbenchProject(create(contract.RemovePartnerWorkbenchProjectRequestSchema, { owner: judged.owner, expectedRevision: judged.revision, path: f.project }), context)).workbench).toMatchObject({ projects: [], judgments: [{ taskId: "item:idea" }] });
    await expect(methods.getPartnerWorkbenchDetail(create(contract.GetPartnerWorkbenchDetailRequestSchema, { owner: { ...judged.owner!, sessionGeneration: 0n }, taskId: "item:idea" }), context)).rejects.toMatchObject({ code: Code.InvalidArgument });
    authenticate.mockClear(); authenticate.mockImplementationOnce(() => ({ id: "owner" })).mockImplementationOnce(() => { throw new ConnectError("Revoked", Code.Unauthenticated); });
    await expect(methods.getPartnerWorkbench(create(contract.GetPartnerWorkbenchRequestSchema, { partnerId: f.partner.id }), context)).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(authenticate).toHaveBeenCalledTimes(2);
  });

  it("hands over an existing project, derives its runtime grant and withdraws only its workbench projection", async () => {
    const f = await fixture(); const initial = await f.workbench.readState(f.partner.id);
    await expect(f.workbench.addProject(initial.owner, initial.state.revision, f.home)).rejects.toMatchObject({ code: "PROJECT_PATH_INVALID" });
    const added = await f.workbench.addProject(initial.owner, initial.state.revision, f.project);
    expect(added.acceptedProject).toBe(f.project);
    let view: PartnerWorkbenchStateView = added;
    expect(f.host.extraDirectories.listForTarget(f.partner.homeTargetId)).toMatchObject([{ path: f.project, access: "read_write" }]);
    view = await f.workbench.setJudgment(view.owner, view.state.revision, { taskId: "item:proposal", project: f.project, title: "Proposal", verdict: "idea", next: "Review this" });
    writeFileSync(join(f.project, "README.md"), "Project context");
    expect(await f.workbench.readProjectFile(view.owner, join(f.project, "README.md"))).toMatchObject({ text: "Project context", truncated: false });
    view = await f.workbench.removeProject(view.owner, view.state.revision, f.project);
    expect(view.tasks).toEqual([]); expect(view.state.judgments).toHaveLength(1);
    expect(f.host.extraDirectories.listForTarget(f.partner.homeTargetId)).toEqual([]);
    await expect(f.workbench.readProjectFile(view.owner, join(f.project, "README.md"))).rejects.toMatchObject({ code: "WORKBENCH_INVALID" });
    expect(f.workspace.unregister).toHaveBeenCalled();
    await expect(f.workbench.addProject({ ...view.owner, sessionGeneration: view.owner.sessionGeneration + 1 }, view.state.revision, f.project)).rejects.toMatchObject({ code: "WORKBENCH_OWNER_CHANGED" });
  });

  it("checks the original document grant after closing its file handle", async () => {
    const f = await fixture();
    const granted = await grant(f);
    const path = join(f.project, "README.md");
    writeFileSync(path, "Approved workbench content");
    const handle = await open(path, "r");
    const close = handle.close.bind(handle);
    let entered!: () => void;
    let release!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(handle, "close").mockImplementationOnce(async () => {
      entered();
      await held;
      await close();
    });
    const openFile = vi.mocked(open).getMockImplementation()!;
    vi.mocked(open).mockImplementation(async (...args) => args[0] === path ? handle : openFile(...args));
    const read = f.workbench.readProjectFile(granted.owner, path);
    void read.catch(() => undefined);
    try {
      await Promise.race([closing, read.then(() => { throw new Error("The document returned before close was observed."); })]);
      await f.workbench.removeProject(granted.owner, granted.state.revision, f.project);
    } finally {
      release();
      vi.mocked(open).mockImplementation(openFile);
    }
    await expect(read).rejects.toMatchObject({ code: "WORKBENCH_PROJECT_NOT_FOUND" });
    await expect(f.workbench.readProjectFile(granted.owner, path)).rejects.toMatchObject({ code: "WORKBENCH_INVALID" });
  });

  it("ties a handed-over alias to the original directory across reference and runtime reads", async () => {
    const f = await fixture();
    const alias = join(f.root, "project-alias");
    const replacement = join(f.root, "another-project");
    mkdirSync(replacement);
    writeFileSync(join(f.project, "README.md"), "Approved directory");
    writeFileSync(join(replacement, "README.md"), "Different directory");
    const link = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(f.project, alias, link);
    const methods = createPartnerWorkbenchConnectMethods(f.workbench, () => ({ id: "owner" }));
    const context = {} as HandlerContext;
    const initial = (await methods.getPartnerWorkbench(create(contract.GetPartnerWorkbenchRequestSchema, { partnerId: f.partner.id }), context)).workbench!;
    const added = await methods.addPartnerWorkbenchProject(create(contract.AddPartnerWorkbenchProjectRequestSchema, {
      owner: initial.owner, expectedRevision: initial.revision, path: alias
    }), context);
    expect(added.acceptedProject).toBe(alias);
    const provider = new PartnerWorkbenchToolProvider({ partners: f.partners, store: f.store, workbench: f.workbench });
    const owner = f.workbench.ownerForCaller(f.partner.canonicalSessionId!, "canonical");
    const caller: BridgeToolCallContext = { sessionId: owner.sessionId, targetId: owner.targetId, generation: owner.sessionGeneration, providerGeneration: 1 };
    const path = join(alias, "README.md");
    const read = () => provider.callTool("read_workbench", { path }, undefined, caller);
    expect(await read()).toMatchObject({ isError: false, content: [{ text: expect.stringContaining("Approved directory") }] });
    expect(await f.workbenches.read(f.partner.id)).toMatchObject({
      projects: [{ path: alias, localIdentity: { root: realpathSync(f.project) } }]
    });
    const native = f.host.extraDirectories.listForTarget(owner.targetId);
    expect(native).toMatchObject([{ path: realpathSync(f.project) }]);

    unlinkSync(alias);
    symlinkSync(replacement, alias, link);
    expect(() => f.host.extraDirectories.assertCurrent(owner.targetId, native)).toThrow("approval changed");
    await expect(methods.resolvePartnerWorkbenchReference(create(contract.ResolvePartnerWorkbenchReferenceRequestSchema, {
      owner: added.workbench!.owner, ref: path
    }), context)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect(await read()).toMatchObject({ isError: true });
    expect(f.host.extraDirectories.listForTarget(owner.targetId)).toEqual([]);
    const changed = await f.workbench.readState(f.partner.id);
    expect(changed.projects).toEqual([{ path: alias, addedAt: expect.any(Number), name: "project-alias", exists: false }]);
    expect(changed.briefs).toEqual([]);

    const restored = await f.workbench.addProject(owner, changed.state.revision, alias);
    expect(restored.projects).toMatchObject([{ path: alias, exists: true }]);
    expect(await read()).toMatchObject({ isError: false, content: [{ text: expect.stringContaining("Different directory") }] });
    expect(f.host.extraDirectories.listForTarget(owner.targetId)).toMatchObject([{ path: realpathSync(replacement) }]);

    // Switch the directory during reference registration while preserving its name.
    f.workspace.register.mockImplementationOnce(async (input) => {
      renameSync(replacement, join(f.root, "retired-directory"));
      mkdirSync(replacement);
      writeFileSync(join(replacement, "README.md"), "New inode");
      return input;
    });
    expect(await read()).toMatchObject({ isError: true });
    expect(await read()).toMatchObject({ isError: true });
    expect(f.host.extraDirectories.listForTarget(owner.targetId)).toEqual([]);
  });

  it("retains legacy project labels while requiring a new grant for an unresolved legacy alias", async () => {
    const f = await fixture();
    const alias = join(f.root, "legacy-alias");
    symlinkSync(f.project, alias, process.platform === "win32" ? "junction" : "dir");
    let saved = await f.workbenches.addProject(f.partner.id, 1n, alias);
    await f.workbenches.addProject(f.partner.id, saved.revision, realpathSync(f.project));
    const view = await f.workbench.readState(f.partner.id);
    expect(view.projects).toMatchObject([{ path: realpathSync(f.project), exists: true }, { path: alias, exists: false }]);
    await expect(f.workbench.resolveReference(view.owner, alias)).rejects.toMatchObject({ code: "PROJECT_UNAVAILABLE" });
    saved = (await f.workbench.removeProject(view.owner, view.state.revision, alias)).state;
    expect(saved.projects.map((item) => item.path)).toEqual([realpathSync(f.project)]);
  });

  it("creates one owned background task for an item and records its actual Queue result before removing the judgment", async () => {
    const f = await fixture(); let view: PartnerWorkbenchStateView = await grant(f);
    view = await f.workbench.setJudgment(view.owner, view.state.revision, { taskId: "item:proposal", project: f.project, title: "Proposal", verdict: "idea", next: "Write the proposal" });
    const [first, replay] = await Promise.all([f.workbench.continueTask(view.owner, "item:proposal", "Write a draft", "background-effect"), f.workbench.continueTask(view.owner, "item:proposal", "Write a draft", "background-effect")]);
    expect(replay).toEqual(first);
    expect(f.store.listQueueItems({ sessionId: first.sessionId })).toHaveLength(1);
    expect(f.store.getRun(first.runId).descriptor.source).toBe("system");
    const after = await f.workbench.readState(f.partner.id);
    expect(after.state.judgments).toEqual([]);
    expect(after.tasks.find((task) => task.sessionId === first.sessionId)).toMatchObject({ ownedBackground: true, project: f.project });
    expect(await f.workbench.continueTask(after.owner, "item:proposal", "Write a draft", "background-effect")).toMatchObject({ sessionId: first.sessionId, runId: first.runId });
    expect(f.store.listQueueItems({ sessionId: first.sessionId })).toHaveLength(1);
    await expect(f.workbench.continueTask(after.owner, "item:proposal", "Different request", "background-effect")).rejects.toMatchObject({ code: "WORKBENCH_INVALID" });
  });

  it("projects a completed local Workbench note in Done through the public read", async () => {
    const f = await fixture();
    const view = await grant(f);
    const note = { taskId: "item:finished-review", project: f.project, title: "Review handoff" };
    const draft = await f.workbench.setJudgment(view.owner, view.state.revision, { ...note, verdict: "unfinished", next: "Read the result" });
    expect(draft.tasks.find(task => task.id === note.taskId)).toMatchObject({ group: "todo" });
    await f.workbench.setJudgment(draft.owner, draft.state.revision, { ...note, verdict: "done", next: null });
    const methods = createPartnerWorkbenchConnectMethods(f.workbench, () => ({ id: "owner" }));
    const response = create(contract.GetPartnerWorkbenchResponseSchema, await methods.getPartnerWorkbench(
      create(contract.GetPartnerWorkbenchRequestSchema, { partnerId: f.partner.id }), {} as HandlerContext
    ));
    expect(response.workbench?.tasks.find(task => task.id === note.taskId)).toMatchObject({
      state: contract.PartnerWorkbenchTaskState.DONE, group: contract.PartnerWorkbenchGroup.DONE
    });
  });

  it("recovers a completed background creation after twenty earlier Workbench receipts", { timeout: 30_000 }, async () => {
    const f = await fixture();
    let view: PartnerWorkbenchStateView = await grant(f);
    for (let index = 0; index < 20; index += 1) {
      const taskId = `item:older-${index}`;
      view = await f.workbench.setJudgment(view.owner, view.state.revision, {
        taskId, project: f.project, title: `Older ${index}`, verdict: "idea", next: "Work on the older item"
      });
      await f.workbench.continueTask(view.owner, taskId, "Work on the older item", `a-workbench-${index}`);
      view = await f.workbench.readState(f.partner.id);
    }
    const taskId = "item:later";
    const originalEffect = "z-workbench-interrupted";
    const backgroundScope = "partner.workbench.background";
    const firstDirection = "Start the later item";
    view = await f.workbench.setJudgment(view.owner, view.state.revision, {
      taskId, project: f.project, title: "Later item", verdict: "idea", next: firstDirection
    });
    const save = f.store.setSetting.bind(f.store);
    const interrupted = vi.spyOn(f.store, "setSetting").mockImplementation((...args) => {
      if (args[1] === backgroundScope && args[2] === originalEffect
        && (args[3] as { status?: string }).status === "ready") throw new Error("Interrupted while recording the created task");
      return save(...args);
    });
    try {
      await expect(f.workbench.continueTask(view.owner, taskId, firstDirection, originalEffect)).rejects.toThrow("Interrupted while recording the created task");
    } finally { interrupted.mockRestore(); }

    const record = () => f.store.findSetting("service", backgroundScope, originalEffect)?.value;
    expect(record()).toMatchObject({ status: "preparing" });
    expect(f.store.listSettings("service", backgroundScope).map(setting => setting.key).at(20)).toBe(originalEffect);
    const created = f.store.getOperation<{ sessionId: string }>(`${originalEffect}:create`);
    expect(created.status).toBe("completed");
    const sessionId = created.response!.sessionId;
    expect(f.store.findOperation(`${originalEffect}:send`)).toBeUndefined();
    const sessions = f.store.listSessions().length;

    const withdrawn = await f.workbench.removeProject(view.owner, view.state.revision, f.project);
    expect((await f.workbench.readState(f.partner.id)).tasks.some(task => task.sessionId === sessionId)).toBe(false);
    expect(record()).toMatchObject({ status: "preparing" });
    await f.workbench.addProject(withdrawn.owner, withdrawn.state.revision, f.project);

    const recovered = await f.workbench.readState(f.partner.id);
    expect(record()).toMatchObject({ status: "ready", sessionId });
    expect(recovered.tasks.find(task => task.sessionId === sessionId)).toMatchObject({ ownedBackground: true, project: f.project });
    await f.workbench.readState(f.partner.id);
    await expect(f.workbench.continueTask(recovered.owner, taskId, firstDirection, originalEffect))
      .rejects.toMatchObject({ code: "WORKBENCH_UNAVAILABLE" });
    expect(f.store.listQueueItems({ sessionId })).toEqual([]);

    const continued = await f.workbench.continueTask(recovered.owner, taskId, "Send the next direction", "workbench-later-direction");
    expect(continued.sessionId).toBe(sessionId);
    expect(f.store.listSessions()).toHaveLength(sessions);
    expect(f.store.listQueueItems({ sessionId })).toMatchObject([{ runId: continued.runId,
      operationId: "workbench-later-direction:send", body: { text: "Send the next direction" } }]);
  });

  it("adopts exactly one native candidate and retains the imported task and judgment as owned work", async () => {
    const f = await fixture(); f.adapter.entries = [entry(f.project)]; let view: PartnerWorkbenchStateView = await grant(f);
    const native = view.candidates.find((task) => task.kind === "external")!;
    view = await f.workbench.setJudgment(view.owner, view.state.revision, { taskId: native.id, project: f.project, title: "Native follow-up", verdict: "unfinished", next: "Finish the draft" });
    const result = await f.workbench.continueTask(view.owner, native.id, "Finish the draft", "native-effect");
    expect(f.adapter.bind).toHaveBeenCalledOnce();
    expect(f.store.getSession(result.sessionId).descriptor.binding.nativeSessionId).toBe("native-source");
    const after = await f.workbench.readState(f.partner.id);
    expect(after.tasks.find((task) => task.sessionId === result.sessionId)).toMatchObject({ ownedBackground: true, judgment: { taskId: `task:${result.sessionId}` } });
    expect(after.candidates.some((task) => task.id === native.id)).toBe(false);
    expect(f.store.listQueueItems({ sessionId: result.sessionId })).toHaveLength(1);
  });

  it("inspects an uncertain native materialization without replaying it or dispatching a new input", async () => {
    const f = await fixture(); f.adapter.entries = [entry(f.project)]; f.adapter.failAfterClaim = true; f.adapter.materialization = "unknown";
    const view = await grant(f); const native = view.candidates.find((task) => task.kind === "external")!;
    await expect(f.workbench.continueTask(view.owner, native.id, "Continue", "uncertain-effect")).rejects.toThrow();
    await expect(f.workbench.continueTask(view.owner, native.id, "Continue", "another-effect")).rejects.toMatchObject({ code: "WORKBENCH_DISPATCH_UNKNOWN" });
    expect(f.adapter.bind).toHaveBeenCalledOnce();
    f.adapter.materialization = "present";
    const after = await f.workbench.readState(f.partner.id);
    const imported = after.tasks.find((task) => task.sessionId !== undefined)!;
    expect(imported).toMatchObject({ state: "stopped", ownedBackground: true });
    expect(f.store.listQueueItems({ sessionId: imported.sessionId! })).toEqual([]);
    const result = await f.workbench.continueTask(after.owner, imported.id, "Now continue", "confirmed-effect");
    expect(f.adapter.bind).toHaveBeenCalledOnce();
    expect(result.sessionId).toBe(imported.sessionId);
  });

  it("keeps a native detail's own catalog when an overlapping overview cannot read that backend", async () => {
    const f = await fixture();
    f.adapter.entries = [entry(f.project)];
    const view = await grant(f);
    const native = view.candidates.find(task => task.kind === "external")!;
    let pauseReached!: () => void;
    let resume!: () => void;
    const reached = new Promise<void>(resolve => { pauseReached = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    // Let the first read collect its catalog and outputs before its final grant check.
    const listArtifacts = f.store.listArtifacts.bind(f.store);
    const read = f.workbenches.read.bind(f.workbenches);
    vi.spyOn(f.store, "listArtifacts").mockImplementationOnce((...args) => {
      vi.spyOn(f.workbenches, "read").mockImplementationOnce(async id => {
        pauseReached();
        await paused;
        return read(id);
      });
      return listArtifacts(...args);
    });
    const detail = f.workbench.readDetail(view.owner, native.id);
    await reached;
    try {
      vi.spyOn(f.host, "scanNativeSessionPreviews").mockRejectedValueOnce(new Error("Catalog temporarily unavailable"));
      const overview = await f.workbench.readState(f.partner.id);
      expect(overview.candidates.some(task => task.id === native.id)).toBe(false);
    } finally { resume(); }
    expect(await detail).toMatchObject({ task: { id: native.id }, transcript: [{ role: "user" }, { role: "assistant" }] });
  });

  it("retires a native read when its project grant is removed during the await", async () => {
    const f = await fixture(); f.adapter.entries = [entry(f.project)]; const view = await grant(f);
    const native = view.candidates.find((task) => task.kind === "external")!;
    let release!: () => void; f.adapter.preview.mockClear(); f.adapter.previewGate = new Promise<void>((resolve) => { release = resolve; });
    const pending = f.workbench.readDetail(view.owner, native.id);
    await vi.waitFor(() => expect(f.adapter.preview).toHaveBeenCalled());
    await f.workbench.removeProject(view.owner, view.state.revision, f.project);
    release(); await expect(pending).rejects.toMatchObject({ code: "WORKBENCH_OWNER_CHANGED" });
  });

  it("lets an independent routine read its own overview under its live scope without acquiring canonical tool authority", async () => {
    const f = await fixture(); await grant(f);
    const routine = await f.partners.ensureRoutineSession({ partnerId: f.partner.id, key: "routine:workbench-overview", title: "Review work", assertCurrent: () => undefined });
    expect(routine.id).not.toBe(f.partner.canonicalSessionId);
    const provider = new PartnerWorkbenchToolProvider({ store: f.store, partners: f.partners, workbench: f.workbench });
    const context = { sessionId: routine.id, targetId: routine.targetId, generation: routine.binding.generation,
      providerGeneration: provider.generation, effectIdentity: "a".repeat(64) };
    const result = await provider.callTool("get_workbench", {}, undefined, context);
    expect(result.isError).toBe(false);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ projects: [{ path: f.project }] });
    expect((await provider.callTool("set_workbench", { task_id: "item:routine", project: f.project, title: "Review", verdict: "done" }, undefined, context)).isError).toBe(true);
    expect((await f.workbench.readState(f.partner.id)).tasks.some(task => task.id === "item:routine")).toBe(false);
    await f.partners.closeRoutineSession(routine.id);
    expect((await provider.callTool("get_workbench", {}, undefined, context)).isError).toBe(true);
  });

  it("uses the same canonical tool authority and reports each batch judgment independently", async () => {
    const f = await fixture(); const view = await grant(f);
    const provider = new PartnerWorkbenchToolProvider({ store: f.store, partners: f.partners, workbench: f.workbench });
    const context: BridgeToolCallContext = { sessionId: view.owner.sessionId, targetId: view.owner.targetId, generation: view.owner.sessionGeneration, providerGeneration: 1, effectIdentity: "a".repeat(64) };
    const reply = await provider.callTool("set_many_workbench", { items: [
      { task_id: "item:bad", project: f.project, title: "x".repeat(41), verdict: "done" },
      { task_id: "item:good", project: f.project, title: "Good", verdict: "idea", next: "Review" }
    ] }, undefined, context);
    expect(reply.isError).toBe(false);
    expect(JSON.parse((reply.content[0] as { text: string }).text)).toMatchObject({ results: [{ ok: false }, { ok: true }] });
    expect((await f.workbench.readState(f.partner.id)).state.judgments).toMatchObject([{ taskId: "item:good" }]);
    expect((await provider.callTool("get_workbench", {}, undefined, { ...context, generation: context.generation + 1 })).isError).toBe(true);
  });
});

async function fixture(additionalAdapters: readonly FakeBackendAdapter[] = [], options: Partial<Pick<ConstructorParameters<typeof PartnerWorkbenchManager>[0], "pullRequestProviders" | "pullRequestCredentialRevision" | "now" | "messaging">> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "joko-workbench-manager-")));
  const managed = join(root, "managed"); const project = join(root, "project"); const home = join(root, "home");
  mkdirSync(managed); mkdirSync(project); mkdirSync(home);
  const store = new OperationalStore(join(managed, "operational.db")); const partnerStore = new PartnerStore(join(managed, "partners.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(managed, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] }); await artifacts.initialize();
  let partners: PartnerManager | undefined;
  const adapter = new CatalogAdapter(PROFILE);
  const host = new SessionHost(store, artifacts, [adapter, ...additionalAdapters], {
    partnerSessionRetiring: id => partnerStore.isPartnerSessionRetiring(id) || partners?.isRoutineSessionRetiring(id) === true
  });
  await host.initialize();
  const homesRoot = join(managed, "partner-homes"); const workspace = { register: vi.fn(async (input: { id: string; root: string; displayName: string; trusted: boolean }) => input), unregister: vi.fn() };
  partners = new PartnerManager({ store: partnerStore, operationalStore: store, sessionHost: host, workspaceService: workspace, homesRoot });
  const partner = await partners.createPartner({ requestId: "creation-request-workbench", expectedDirectoryRevision: partnerStore.directoryState().revision, displayName: "Aster", avatar: "mint-crane", identitySource: "You help with ongoing projects.", templateId: "general", usesDirectoryDefaults: false,
    capabilities: { modelChain: [{ backendId: adapter.id, providerId: "test", modelId: "text", effort: "medium", fastMode: false }], permissionMode: "ask", planMode: false } });
  const sessionTasks = new PartnerSessionTaskManager(store, partners, host, workspace, managed); await sessionTasks.initialize();
  const scheduler = new ScheduleCoordinator(store, host);
  const routines = new PartnerRoutineManager({ partners, store, scheduler, storage: new PartnerRoutineStore(join(managed, "routines")) }); await routines.start();
  const workbenches = new PartnerWorkbenchStore(homesRoot);
  const workbench = new PartnerWorkbenchManager({ partners, partnerStore, store, host, workspaces: workspace, workbenches, managedDataDirectory: managed, homeDirectory: home,
    briefs: { read: async (path, assertScope) => { assertScope(); return { project: path, docs: [], recent: [], codeHost: { pullRequests: [], issues: [] } }; } }, sessionTasks: () => sessionTasks, routines: () => routines, ...options });
  cleanups.push(async () => { await routines.stop(); await scheduler.stop(); await sessionTasks.close(); await host.dispose(); partnerStore.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, managed, home, project, adapter, host, store, partnerStore, partners, partner, workspace, workbenches, workbench, sessionTasks, routines };
}
function createProjectTask(f: Awaited<ReturnType<typeof fixture>>, at: number) {
  const target = f.store.upsertTarget({ id: "project-target", backendId: f.adapter.id, displayName: "Project",
    workspaceRoot: f.project, managed: false, trusted: true }).descriptor;
  return f.store.createSession({ id: "project-task", targetId: target.id, backendId: f.adapter.id, title: "Project task",
    binding: { opaqueRef: "project-task-native", generation: 1 }, pinned: false, archived: false,
    permissionMode: "ask", planMode: false, fastMode: false, createdAt: at, updatedAt: at }).descriptor;
}
async function grant(f: Awaited<ReturnType<typeof fixture>>) { const view = await f.workbench.readState(f.partner.id); return f.workbench.addProject(view.owner, view.state.revision, f.project); }
function entry(project: string): NativeSessionCatalogEntry { return { nativeReference: "native:source", nativeSessionId: "native-source", title: "Original native task", workingDirectory: project, projectDirectory: project,
  placement: "project", existingMatch: "binding", archived: false, createdAt: Date.now() - 1_000, modifiedAt: Date.now() }; }
