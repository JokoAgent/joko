import { rmSync } from "node:fs";
import { mkdtempSync } from "./test-paths.js";
import { tmpdir } from "node:os";
import path from "node:path";

import { createGitLabCodeHostProvider, type CodeHostProvider, type CodeHostSessionAuthorizationPort } from "@joko/code-host";
import { OperationalStore } from "@joko/store";
import { sanitizeExtensionCardHtml } from "./extension-cards/sanitizer.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OperationalCodeHostSessionAuthorization,
  readSessionCodeHostProjection,
  SESSION_CODE_HOST_PROJECTION_SETTING_KEY,
  SessionCodeHostContextRuntime,
  validateNewPullRequestAssociations,
  writeSessionPullRequestAssociations
} from "./session-code-host-context.js";
import { nativeBindingFingerprint } from "./native-state-observation.js";
import { toProtoSession } from "./proto-mapper.js";
import { sessionProjectionContext } from "./snapshot-projector.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("Session code-host context", () => {
  it("validates a manual GitLab association and refreshes it under the stored session authorization", async () => {
    const { store } = createFixture("Ordinary task");
    const session = store.getSession("session-1");
    const url = "https://gitlab.com/team/project/-/merge_requests/7";
    const associations = { format: 1 as const, orderedUrls: [url], removedUrls: [] };
    let state = "opened";
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: { project: { mergeRequest: {
      state, draft: false, title: "Review this change", sourceBranch: "feature", conflicts: false
    } } } }));
    const providers = (authorization: CodeHostSessionAuthorizationPort) => [createGitLabCodeHostProvider({
      authorization, readToken: async host => host === "gitlab.com" ? "test-token" : undefined, fetch: fetcher
    })];
    await validateNewPullRequestAssociations(session.descriptor.id, associations, [], providers, () => {}, new AbortController().signal);
    writeSessionPullRequestAssociations(store, session, associations);
    state = "merged";
    const runtime = new SessionCodeHostContextRuntime({ store, providers: providers(new OperationalCodeHostSessionAuthorization(store)) });
    await runtime.refreshSession(session.descriptor.id);
    expect(readSessionCodeHostProjection(store, session.descriptor.id)?.references).toMatchObject([{
      reference: { webUrl: url }, projection: { state: "merged", hasConflicts: false }
    }]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403])("invalidates only the rejected GitLab MR on %s and publishes an unchanged recovery once", async status => {
    const { store } = createFixture("Two manual associations");
    const id = "session-1";
    const orderedUrls = [7, 8].map(iid => `https://git.room.example/group/project/-/merge_requests/${iid}`);
    writeSessionPullRequestAssociations(store, store.getSession(id), { format: 1, orderedUrls, removedUrls: [] });
    let now = 1_000, rejected = false;
    const fetcher = vi.fn<typeof fetch>(async (_, init) => {
      const { variables: { iid } } = JSON.parse(String(init?.body)) as { variables: { iid: string } };
      if (iid === "7" && rejected) return new Response(null, { status });
      return Response.json({ data: { project: { mergeRequest: {
        state: iid === "7" ? "opened" : "merged", draft: false, title: "Review " + iid, sourceBranch: "topic"
      } } } });
    });
    const provider = createGitLabCodeHostProvider({
      authorization: new OperationalCodeHostSessionAuthorization(store), fetch: fetcher, readToken: async () => "fixture"
    });
    const runtime = new SessionCodeHostContextRuntime({ store, providers: [provider], now: () => now });
    const initial = (await runtime.refreshSession(id))!.references;
    expect(initial.map(item => item.projection?.state)).toEqual(["open", "merged"]);
    const [target, other] = initial;
    const publish = vi.spyOn(store, "appendEvent");
    const refresh = () => runtime.refreshAfterSignIn(id, target!.reference.key, () => {});
    const current = () => readSessionCodeHostProjection(store, id)!.references;
    rejected = true;
    now += 60_001;
    await refresh();
    expect(current()).toEqual([{ reference: target!.reference }, other]);
    expect(publish).toHaveBeenCalledOnce();
    publish.mockClear();
    rejected = false;
    await refresh();
    await refresh();
    expect(current()).toEqual([{ ...target, projection: { ...target!.projection, observedAt: now }, freshUntil: now + 60_000 }, other]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: id, traceId: "session-code-host-projection" }));
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it("follows only declared review slots on the visible card and withdraws replaced declarations", async () => {
    const { store } = createFixture("Ordinary task");
    const sessionId = "session-1";
    const runtime = new SessionCodeHostContextRuntime({ store });
    runtime.install();
    const publish = (id: string, eventId: string, raw: string) => {
      const clean = sanitizeExtensionCardHtml(raw);
      if (!clean.ok) throw new Error(clean.reason);
      store.appendEvent({ id: eventId, backendId: "backend-1", targetId: "target-1", sessionId, generation: 0,
        traceId: "extension-card:" + id, payload: { type: "extension_card_changed", card: { id, sessionId,
          extensionId: "review", extensionName: "Review", toolUseId: "", html: clean.html, text: "https://github.com/acme/private/pull/90",
          height: 180, updatedAt: 100 } } });
    };
    const refs = () => readSessionCodeHostProjection(store, sessionId)?.references.map(item => item.reference.webUrl);
    publish("visible", "extension-card-created:original", '<div data-joko-pr-status="Acme/App#4">https://github.com/acme/unrelated/pull/9</div>');
    await vi.waitFor(() => expect(refs()).toEqual(["https://github.com/acme/app/pull/4"]));
    publish("visible", "extension-card-update:changed", '<button data-joko-task-archive="https://gitlab.com/group/app/-/merge_requests/8">Review</button>');
    publish("no-anchor", "extension-card-update:orphan", '<div data-joko-pr-status="acme/unbound#2"></div>');
    await vi.waitFor(() => expect(refs()).toEqual(["https://gitlab.com/group/app/-/merge_requests/8"]));
    publish("visible", "extension-card-update:cleared", '<div data-joko-link="https://github.com/acme/link/pull/12">Done</div>');
    await vi.waitFor(() => expect(refs()).toEqual([]));
  });

  it("reads each committed history batch once and publishes the final references", async () => {
    const { store } = createFixture("Ordinary task");
    const sessionId = "session-1";
    const runtime = new SessionCodeHostContextRuntime({ store });
    runtime.install();
    const reads = vi.spyOn(store, "listEvents");
    const appendMessage = (index: number, text: string) => store.appendEvent({
      backendId: "backend-1", targetId: "target-1", sessionId, generation: 0, traceId: `history-${index}`,
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text }] }
    });
    const references = () => readSessionCodeHostProjection(store, sessionId)?.references.map(entry => entry.reference.number);
    store.transaction(() => {
      for (let index = 0; index < 32; index++) appendMessage(index, "An original historical message.");
      appendMessage(32, "Review https://github.com/acme/widgets/pull/42");
    });
    runtime.refreshSessionInBackground(sessionId);
    await vi.waitFor(() => expect(references()).toEqual([42]));
    expect(reads.mock.calls.filter(([query]) => query?.messageHttpsOnly)).toHaveLength(1);

    appendMessage(33, "Then review https://github.com/acme/widgets/pull/43");
    await vi.waitFor(() => expect(references()).toEqual([43, 42]));
    expect(reads.mock.calls.filter(([query]) => query?.messageHttpsOnly)).toHaveLength(2);
  });

  it("extracts task/message references, binds them to the Session owner, and persists provider projections", async () => {
    const fixture = createFixture("Track https://code.example/acme/widgets/pull/42");
    const provider: CodeHostProvider = {
      capability: "code-host.pull-request",
      supports: (reference) => reference.host === "code.example",
      getPullRequest: vi.fn(async () => ({
        state: "merged" as const,
        draft: false,
        title: "Persist projection metadata",
        headBranch: "feature/persist-projection",
        unresolvedReviewThreadCount: 0,
        checks: { total: 4, passed: 1, failed: 1, pending: 1, skipped: 1 }
      }))
    };
    fixture.store.appendEvent({
      backendId: "backend-1",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      traceId: "message-1",
      payload: {
        type: "message_complete",
        role: "user",
        blocks: [{ kind: "text", text: "Also inspect https://forge.example/team/service/-/merge_requests/7" }]
      }
    });

    const runtime = new SessionCodeHostContextRuntime({ store: fixture.store, providers: [provider], now: () => 5_000 });
    const projection = await runtime.refreshSession("session-1");
    expect(projection).toMatchObject({
      sessionOwnerId: "session-1",
      references: [
        {
          reference: {
            key: "forge.example/team/service#7",
            number: 7,
            webUrl: "https://forge.example/team/service/-/merge_requests/7"
          }
        },
        {
          reference: {
            key: "code.example/acme/widgets#42",
            number: 42,
            webUrl: "https://code.example/acme/widgets/pull/42"
          },
          projection: {
            state: "merged",
            draft: false,
            title: "Persist projection metadata",
            headBranch: "feature/persist-projection",
            unresolvedReviewThreadCount: 0,
            observedAt: 5_000
          }
        }
      ]
    });
    expect(provider.getPullRequest).toHaveBeenCalledOnce();
    const proto = toProtoSession(
      fixture.store.getSession("session-1"),
      sessionProjectionContext(fixture.store, fixture.store.getSession("session-1"))
    );
    expect(proto.codeHostPullRequests).toHaveLength(2);
    expect(proto.codeHostPullRequests[0]).toMatchObject({
      observed: false,
      reference: { webUrl: "https://forge.example/team/service/-/merge_requests/7" }
    });
    expect(proto.codeHostPullRequests[1]).toMatchObject({
      observed: true,
      draft: false,
      title: "Persist projection metadata",
      headBranch: "feature/persist-projection",
      unresolvedReviewThreadCount: 0,
      checks: { total: 4, passed: 1, failed: 1, pending: 1, skipped: 1 }
    });

    const filePath = fixture.store.filePath;
    fixture.store.close();
    const reopened = new OperationalStore(filePath);
    fixture.replaceStore(reopened);
    expect(readSessionCodeHostProjection(reopened, "session-1")).toEqual(projection);
  });

  it("rejects credential-bearing references without persisting source text", async () => {
    const fixture = createFixture("https://secret@code.example/acme/widgets/pull/42");
    const runtime = new SessionCodeHostContextRuntime({ store: fixture.store });
    expect(await runtime.refreshSession("session-1")).toMatchObject({ sessionOwnerId: "session-1", references: [] });
    const durable = fixture.store.findSetting("session", "session-1", "codeHost.pullRequests.v1");
    expect(JSON.stringify(durable?.value)).not.toContain("secret");
  });

  it("projects one GitHub PR from legacy casing variants and keeps the newest observation", async () => {
    const canonicalUrl = "https://github.com/acme/widgets/pull/42";
    const fixture = createFixture(`Review https://github.com/Acme/Widgets/pull/42 and ${canonicalUrl}`);
    const sessionId = "session-1";
    const other = { key: "forge.example/team/other#8", host: "forge.example", repositoryOwner: "team", repositoryName: "other", number: 8,
      webUrl: "https://forge.example/team/other/-/merge_requests/8" };
    fixture.store.appendEvent({ backendId: "backend-1", targetId: "target-1", sessionId, generation: 0, traceId: "other-reference",
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: other.webUrl }] } });
    const reference = { key: "github.com/acme/widgets#42", host: "github.com", repositoryOwner: "acme", repositoryName: "widgets", number: 42, webUrl: canonicalUrl };
    const old = { ...reference, key: "github.com/Acme/Widgets#42", repositoryOwner: "Acme", repositoryName: "Widgets", webUrl: "https://github.com/Acme/Widgets/pull/42" };
    const observation = { state: "merged", draft: false, title: "Newest result", headBranch: "topic", observedAt: 200 };
    fixture.store.setSetting("session", sessionId, SESSION_CODE_HOST_PROJECTION_SETTING_KEY, { schemaVersion: 1, sessionOwnerId: sessionId,
      references: [{ reference: old, projection: observation, freshUntil: 8_000 },
        { reference, projection: { ...observation, state: "open", observedAt: 100 }, freshUntil: 7_000 }, { reference: other }] });
    const getPullRequest = vi.fn<CodeHostProvider["getPullRequest"]>();
    const runtime = new SessionCodeHostContextRuntime({ store: fixture.store, now: () => 5_000,
      providers: [{ capability: "code-host.pull-request", supports: candidate => candidate.host === "github.com", getPullRequest }] });
    const session = fixture.store.getSession(sessionId);
    const visible = () => toProtoSession(session, sessionProjectionContext(fixture.store, session)).codeHostPullRequests;
    expect(visible().filter(item => item.reference?.host === "github.com")).toEqual([expect.objectContaining({
      observed: true, title: "Newest result", reference: expect.objectContaining({ referenceKey: reference.key, webUrl: canonicalUrl })
    })]);
    const refreshed = await runtime.refreshSession(sessionId);
    expect(refreshed?.references.map(item => item.reference)).toEqual([other, reference]);
    expect(visible()).toHaveLength(2);
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it("keeps an older live reference beyond the first candidate page and withdraws its original sources", async () => {
    const { store } = createFixture("Current task");
    const origin = { backendId: "backend-1", targetId: "target-1", sessionId: "session-1", generation: 0 };
    const url = "https://github.com/acme/work/pull/42";
    const addMessage = (traceId: string, text: string) => store.appendEvent({ ...origin, traceId,
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text }] } });
    const older = addMessage("older-reference", url);
    const otherSource = addMessage("another-reference", url);
    for (let index = 0; index < 201; index++) {
      addMessage(`later-message:${index}`, index % 2 === 0 ? "Task progress" : "See https://example.test/progress");
      store.appendEvent({ ...origin, traceId: `later-event:${index}`, payload: { type: "session_changed" } });
    }
    for (let index = 0; index < 101; index++) addMessage(`more-candidates:${index}`, "See HTTPS://example.test/progress");
    const read = vi.spyOn(store, "listEvents");
    const runtime = new SessionCodeHostContextRuntime({ store });
    const authorize = new OperationalCodeHostSessionAuthorization(store);
    const reference = (await runtime.refreshSession(origin.sessionId))?.references[0]?.reference;
    expect(reference).toMatchObject({ webUrl: url });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0]?.messageHttpsOnly).toBe(true);
    expect(typeof read.mock.calls[1]?.[0]?.beforeCursor).toBe("bigint");
    if (reference === undefined) throw new Error("The original reference was not projected.");
    expect(authorize.authorize(origin.sessionId, reference)).toBeDefined();
    const deleteMessage = (id: string, operationId: string) => store.runOperation({
      id: operationId, kind: "delete_message", body: { eventId: id }
    }, owner => {
      owner.commitMessageDeletion({ sessionId: origin.sessionId, requestedEventId: id, deletedEventIds: [id], operationId, traceId: operationId });
      return {};
    });
    deleteMessage(otherSource.id, "delete-duplicate-reference");
    expect((await runtime.refreshSession(origin.sessionId))?.references.map(entry => entry.reference)).toEqual([reference]);
    deleteMessage(older.id, "delete-last-reference");
    expect((await runtime.refreshSession(origin.sessionId))?.references).toEqual([]);
    expect(authorize.authorize(origin.sessionId, reference)).toBeUndefined();
  });

  it("publishes references from the active native branch and restores them on a branch revisit", async () => {
    const { store } = createFixture("Ordinary task", "pi");
    const session = store.getSession("session-1").descriptor;
    const origin = { sessionId: session.id, backendId: session.backendId, targetId: session.targetId, generation: session.binding.generation };
    const metadata = { namespace: "pi.native_history", fields: { nativeHydration: true, nativeBindingFingerprint: nativeBindingFingerprint(session.binding.opaqueRef) } };
    const retainedUrl = "https://github.com/acme/work/pull/11";
    const branchUrl = "https://github.com/acme/work/pull/42";
    const append = (entryId: string, url: string, parentEntryId?: string) => store.appendEvent({ ...origin, traceId: entryId, metadata,
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: `Review ${url}` }],
        nativeHistory: { identity: { entryId, ...(parentEntryId === undefined ? {} : { parentEntryId }) } } } });
    append("retained", retainedUrl);
    const branch = append("branch", branchUrl, "retained");
    const navigate = (leafId: string) => store.appendEvent({ ...origin, traceId: `native-leaf:${leafId}`,
      payload: { type: "native_session_changed", opaqueRef: session.binding.opaqueRef, leafId } });
    navigate("branch");
    const runtime = new SessionCodeHostContextRuntime({ store });
    const visible = () => readSessionCodeHostProjection(store, session.id)?.references.map(item => item.reference.webUrl);
    await runtime.refreshSession(session.id);
    expect(visible()).toEqual([branchUrl, retainedUrl]);
    runtime.install();

    navigate("retained");
    await vi.waitFor(() => expect(visible()).toEqual([retainedUrl]));
    expect(store.findEvent(branch.id)).toBeDefined();
    navigate("branch");
    await vi.waitFor(() => expect(visible()).toEqual([branchUrl, retainedUrl]));
  });

  it.each(["success", "revoked", "failure"] as const)("reconciles a deleted reference after an in-flight %s response", async (outcome) => {
    const { store } = createFixture("Ordinary task");
    const sessionId = "session-1";
    const message = store.appendEvent({ backendId: "backend-1", targetId: "target-1", sessionId, generation: 0, traceId: "reference-message",
      payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Review https://github.com/acme/work/pull/42" }] } });
    let now = 5_000;
    const authorization = new OperationalCodeHostSessionAuthorization(store);
    const initial = { state: "open" as const, draft: false, title: "Original status", headBranch: "topic" };
    const late = { ...initial, state: "merged" as const };
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const getPullRequest = vi.fn<CodeHostProvider["getPullRequest"]>().mockResolvedValueOnce(initial)
      .mockImplementationOnce(async (reference, { sessionOwnerId }) => {
        const lease = authorization.authorize(sessionOwnerId, reference);
        if (lease === undefined) throw new Error("The fixture reference was not authorized.");
        await paused;
        if (outcome === "failure") throw new Error("Temporary Provider failure.");
        if (outcome === "revoked" && !authorization.isCurrent(lease, reference)) throw new Error("Original reference revoked.");
        return late;
      });
    const runtime = new SessionCodeHostContextRuntime({ store, now: () => now, providers: [
      { capability: "code-host.pull-request", supports: () => true, getPullRequest }
    ] });
    expect((await runtime.refreshSession(sessionId))?.references[0]?.projection).toMatchObject(initial);
    runtime.install();
    const publish = vi.spyOn(store, "appendEvent");
    const save = vi.spyOn(store, "setSetting");
    now += 60_001;
    const inflight = runtime.refreshSession(sessionId);
    try {
      await vi.waitFor(() => expect(getPullRequest).toHaveBeenCalledTimes(2));
      store.runOperation({ id: "delete-reference", kind: "delete_message", body: { eventId: message.id } }, owner => {
        owner.commitMessageDeletion({ sessionId, requestedEventId: message.id, deletedEventIds: [message.id],
          operationId: "delete-reference", traceId: "reference:delete" });
        return {};
      });
      const afterDeletion = runtime.refreshSession(sessionId);
      release();
      const projections = await Promise.all([inflight, afterDeletion]);
      expect(projections.map(value => value?.references)).toEqual([[], []]);
      expect(save).toHaveBeenCalledWith("session", sessionId, SESSION_CODE_HOST_PROJECTION_SETTING_KEY, expect.objectContaining({ references: [] }));
      expect(JSON.stringify(save.mock.calls)).not.toContain("merged");
      expect(readSessionCodeHostProjection(store, sessionId)?.references).toEqual([]);
      const session = store.getSession(sessionId);
      expect(toProtoSession(session, sessionProjectionContext(store, session)).codeHostPullRequests).toEqual([]);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(expect.objectContaining({ traceId: "session-code-host-projection",
        payload: { type: "session_changed" } })));
      expect(getPullRequest).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await inflight.catch(() => undefined);
      save.mockRestore();
      publish.mockRestore();
    }
  });

  it("authorizes only references currently attached to the durable Session owner", () => {
    const fixture = createFixture("Track https://github.com/acme/private-repo/pull/42");
    const authorization = new OperationalCodeHostSessionAuthorization(fixture.store);
    const reference = {
      key: "github.com/acme/private-repo#42",
      host: "github.com",
      repositoryOwner: "acme",
      repositoryName: "private-repo",
      number: 42,
      webUrl: "https://github.com/acme/private-repo/pull/42"
    };

    const lease = authorization.authorize("session-1", reference);
    expect(lease).toMatchObject({ sessionOwnerId: "session-1", referenceKey: reference.key });
    expect(lease === undefined ? false : authorization.isCurrent(lease, reference)).toBe(true);
    expect(authorization.authorize("missing-session", reference)).toBeUndefined();
    expect(authorization.authorize("session-1", {
      ...reference,
      key: "github.com/acme/private-repo#43",
      number: 43,
      webUrl: "https://github.com/acme/private-repo/pull/43"
    })).toBeUndefined();
    expect(authorization.authorize("session-1", {
      ...reference,
      webUrl: "https://github.com/acme/other/pull/42"
    })).toBeUndefined();
  });

  it("retains PR references from extension cards created before session target relocation", async () => {
    const fixture = createFixture("Relocated PR card");
    fixture.store.upsertTarget({
      id: "target-2",
      backendId: "backend-1",
      displayName: "Workspace 2",
      workspaceRoot: "D:/workspace-2",
      managed: false,
      trusted: true
    });
    fixture.store.appendEvent({
      id: "extension-card-created:before-relocate",
      backendId: "backend-1",
      targetId: "target-1",
      sessionId: "session-1",
      generation: 0,
      traceId: "extension-card:card-before-relocate",
      payload: {
        type: "extension_card_changed",
        card: {
          id: "card-before-relocate",
          sessionId: "session-1",
          extensionId: "github-ext",
          extensionName: "GitHub",
          toolUseId: "tool-1",
          html: '<div data-joko-pr-status="acme/repo#99">PR #99</div>',
          text: "PR #99",
          height: 120,
          updatedAt: 10
        }
      }
    });
    const current = fixture.store.getSession("session-1");
    fixture.store.relocateSessionTarget({
      sessionId: "session-1",
      expectedRevision: current.revision,
      expectedGeneration: current.descriptor.binding.generation,
      targetId: "target-2",
      projectId: "target-2",
      binding: { opaqueRef: "native/relocated", generation: 1 }
    });
    const runtime = new SessionCodeHostContextRuntime({ store: fixture.store });
    const refreshed = await runtime.refreshSession("session-1");
    expect(refreshed?.references.map((item) => item.reference.webUrl)).toContain("https://github.com/acme/repo/pull/99");
  });
});

function createFixture(title: string, adapterKind = "fixture"): {
  store: OperationalStore;
  replaceStore: (replacement: OperationalStore) => void;
} {
  const directory = mkdtempSync(path.join(tmpdir(), "joko-code-host-"));
  const filePath = path.join(directory, "operational.sqlite");
  let store = new OperationalStore(filePath);
  cleanups.push(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(directory, { recursive: true, force: true });
  });
  store.upsertBackend({
    id: "backend-1",
    displayName: "Coding agent",
    version: "1",
    health: "healthy",
    adapterKind,
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "backend-1",
    displayName: "Workspace",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  store.createSession({
    id: "session-1",
    backendId: "backend-1",
    targetId: "target-1",
    title,
    binding: { opaqueRef: "native/session", generation: 0 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 1,
    updatedAt: 1
  });
  return {
    get store() { return store; },
    replaceStore(replacement) { store = replacement; }
  };
}
