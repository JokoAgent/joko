import { Code, createClient, createRouterTransport, type ConnectRouter } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { DESKTOP_HOST_AUTHORIZATION_HEADER } from "@joko/contracts/desktop-bootstrap";
import { create } from "@bufbuild/protobuf";
import { createAuthenticatedCodeHostProvider, createPublicCodeHostProvider, GhCliCommandError, GhCliTokenSource } from "@joko/code-host";
import type { PartnerLearningFeedback } from "@joko/core";
import { OperationalStore, TaskShareStore, type PersistedEvent } from "@joko/store";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { TerminalProvider } from "@joko/tool-terminal";
import { describe, expect, it, vi } from "vitest";

import type { OrchestratorApplication } from "./application.js";
import type { ArtifactStore } from "./artifact-store.js";
import { BrowserTaskFocus } from "./browser-extension/task-focus.js";
import { createConnectServices, eventWithServiceCursor, registerConnectServices, type ConnectServiceDependencies } from "./connect-services.js";
import { ConnectionManager } from "./connection-manager.js";
import { DevicePeerOwner } from "./device-peer-owner.js";
import { DeviceTerminalOwner } from "./device-terminal-connect-service.js";
import { OperationalCodeHostSessionAuthorization } from "./session-code-host-context.js";
import { SessionHost } from "./session-host.js";

function stubApplication(overrides: Record<string, unknown> = {}): OrchestratorApplication {
  return {
    config: { publicOrigin: "https://orchestrator.example.test" },
    store: {},
    connections: {},
    artifacts: {},
    blobTransfers: {},
    artifactRepository: {},
    workspaces: {},
    sessionHost: { hydrateBoundNativeCatalogHistory: async () => false },
    scheduler: {},
    adapters: [],
    browserActivity: [],
    close: async () => undefined,
    ...overrides
  } as unknown as OrchestratorApplication;
}

describe("Connect service composition", () => {
  it("returns an authenticated browser task only to the original live Desktop document", async () => {
    const store = new OperationalStore(":memory:");
    const sessionHost = new SessionHost(store, {} as ArtifactStore, []);
    const abort = new AbortController();
    try {
      await sessionHost.initialize();
      const connections = new ConnectionManager(store);
      const desktopHostAuthKey = Buffer.alloc(32, 19).toString("base64url");
      const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
        desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform: "linux", appVersion: "0.1.0", desktopHostAuthKey });
      connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
      const headers = { authorization: `Bearer ${desktop.authKey}` };
      const options = { headers: { ...headers, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${desktopHostAuthKey}` }, signal: abort.signal };
      const focus = new BrowserTaskFocus();
      const app = stubApplication({ store, sessionHost, connections, browserTaskFocus: focus });
      const client = createClient(contract.BrowserService, createRouterTransport(router => registerConnectServices(router, app)));
      const documentId = "original";
      expect(await focus.open("task-one", () => true)).toBe(false);
      await expect(client.watchBrowserTaskFocus({ documentId }, { headers })[Symbol.asyncIterator]().next())
        .rejects.toMatchObject({ code: Code.Unauthenticated });
      const stream = client.watchBrowserTaskFocus({ documentId }, options)[Symbol.asyncIterator]();
      expect((await stream.next()).value).toMatchObject({ requestId: "" });
      const pending = focus.open("task-one", () => true);
      expect(await focus.open("task-two", () => true)).toBe(false);
      const event = (await stream.next()).value!;
      expect(event.requestId).toBeTruthy();
      expect(JSON.stringify(event)).not.toContain("task-one");
      const request = { documentId, requestId: event.requestId };
      await expect(client.claimBrowserTaskFocus(request, { headers })).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect((await client.claimBrowserTaskFocus({ ...request, documentId: "wrong" }, options)).sessionId).toBeUndefined();
      expect((await client.completeBrowserTaskFocus({ ...request, opened: true }, options)).resolved).toBe(false);
      expect((await client.claimBrowserTaskFocus(request, options)).sessionId).toBe("task-one");
      expect((await client.claimBrowserTaskFocus(request, options)).sessionId).toBeUndefined();
      await expect(client.completeBrowserTaskFocus({ ...request, opened: true }, { headers })).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect((await client.completeBrowserTaskFocus({ ...request, opened: true }, options)).resolved).toBe(true);
      expect(await pending).toBe(true);
      expect((await client.completeBrowserTaskFocus({ ...request, opened: true }, options)).resolved).toBe(false);
      let current = true;
      const retired = focus.open("task-one", () => current);
      const stale = (await stream.next()).value!;
      current = false;
      expect((await client.claimBrowserTaskFocus({ documentId, requestId: stale.requestId }, options)).sessionId).toBeUndefined();
      expect(await retired).toBe(false);
      const replaced = focus.open("task-one", () => true);
      const other = client.watchBrowserTaskFocus({ documentId: "new" }, options)[Symbol.asyncIterator]();
      expect((await other.next()).value).toMatchObject({ requestId: "" });
      expect(await replaced).toBe(false);
      abort.abort();
      await Promise.allSettled([stream.return?.(), other.return?.()]);
    } finally { abort.abort(); await sessionHost.dispose(); store.close(); }
  });

  it("requires the Desktop host proof and seals one browser host switch before touching registration", async () => {
    const store = new OperationalStore(":memory:");
    const sessionHost = new SessionHost(store, {} as ArtifactStore, []);
    try {
      await sessionHost.initialize();
      const connections = new ConnectionManager(store);
      const desktopHostAuthKey = Buffer.alloc(32, 19).toString("base64url");
      const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
        desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform: "linux", appVersion: "0.1.0", desktopHostAuthKey });
      connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
      const headers = { authorization: `Bearer ${desktop.authKey}` };
      const options = { headers: { ...headers, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${desktopHostAuthKey}` } };
      let selection = "selected", reviewId = "pending";
      const operationId = "switch-native-host";
      const refreshUserBrowserHealth = vi.fn(async (review: { reviewId: string; assertCurrent: () => void }) => {
        expect(store.getOperation(operationId).status).toBe("started");
        expect(review.reviewId).toBe("pending");
        review.assertCurrent();
        selection = "replaced";
        expect(() => review.assertCurrent()).toThrow("selection changed");
        selection = "selected";
        reviewId = "retired";
      });
      const app = stubApplication({ store, sessionHost, connections, refreshUserBrowserHealth,
        browserTransfers: { browserProviderId: "browser" },
        browserSettings: { anyTargetEnabled: () => true, automationTarget: () => "user-browser",
          pageControlKey: () => selection, backendHealth: () => ({ nativeHostConflict: { reviewId } }) } });
      const client = createClient(contract.OperationService, createRouterTransport(router => registerConnectServices(router, app)));
      const request = (id: string) => create(contract.SubmitOperationRequestSchema, { operationId,
        mutation: { payload: { case: "recoverBrowser", value: { browserProviderId: "browser", nativeHostReviewId: id } } } });
      await expect(client.submitOperation(request("pending"), { headers })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(client.submitOperation(request("stale"), options)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(store.findOperation(operationId)).toBeUndefined();
      await client.submitOperation(request("pending"), options);
      expect((await client.getOperation({ operationId }, options)).operation).toMatchObject({
        state: contract.OperationState.SUCCEEDED, mutation: request("pending").mutation });
      expect((await client.submitOperation(request("pending"), options)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      await expect(client.submitOperation(request("pending"), { headers })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(client.submitOperation(request("different"), options)).rejects.toThrow();
      expect(refreshUserBrowserHealth).toHaveBeenCalledOnce();
    } finally { await sessionHost.dispose(); store.close(); }
  });

  it("keeps a pinned private channel out of the owner task catalog while preserving its exact session event", async () => {
    const store = new OperationalStore(":memory:");
    const adapter = new FakeBackendAdapter(PI_LIKE_PROFILE);
    const sessionHost = new SessionHost(store, {} as ArtifactStore, [adapter]);
    try {
      await sessionHost.initialize();
      const backendId = adapter.id, targetId = "local", sessionId = "channel";
      store.upsertTarget({ id: targetId, backendId, displayName: "Local", workspaceRoot: process.cwd(), managed: false, trusted: true });
      store.createSession({ id: sessionId, backendId, targetId, title: "Private", binding: { opaqueRef: "native/private", generation: 1 },
        pinned: false, hidden: true, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
      const deps = { store, sessionHost } as unknown as ConnectServiceDependencies;
      const pin = store.updateSession(sessionId, { pinned: true });
      const event = store.listEvents({ sessionId, order: "desc", limit: 1 })[0]!;
      expect(event.payload.type).toBe("session_changed");
      expect(eventWithServiceCursor(event, deps, 1n, "ownerCatalog")).toMatchObject({
        cursor: { sequence: event.globalCursor },
        payload: { kind: { case: "projectionInvalidated", value: { scope: "owner", minimumRevision: { value: pin.revision } } } }
      });
      expect(eventWithServiceCursor(event, deps, 1n, "node").payload?.kind).toMatchObject({
        case: "sessionChanged", value: { session: { sessionId, pinned: true, hidden: true, displayName: "Private" } }
      });
      store.updateSession(sessionId, { hidden: false });
      const shown = store.listEvents({ sessionId, order: "desc", limit: 1 })[0]!;
      expect(eventWithServiceCursor(shown, deps, 1n, "ownerCatalog").payload?.kind).toMatchObject({
        case: "sessionChanged", value: { session: { sessionId, pinned: true, hidden: false } }
      });
    } finally { await sessionHost.dispose(); store.close(); }
  });

  it("projects explicit owner dialogue rewind on the wire and recovers only the original dialogue receipt", async () => {
    const store = new OperationalStore(":memory:");
    const adapter = new FakeBackendAdapter({ ...PI_LIKE_PROFILE,
      capabilities: PI_LIKE_PROFILE.capabilities.filter(capability => capability.key !== "session.rewind") });
    const sessionHost = new SessionHost(store, {} as ArtifactStore, [adapter]);
    try {
      await sessionHost.initialize();
      const backendId = adapter.id, targetId = "local", sessionId = "original";
      const target = { id: targetId, backendId, displayName: "Local", workspaceRoot: process.cwd(), managed: false, trusted: true };
      store.upsertTarget(target);
      store.createSession({ id: sessionId, backendId, targetId, title: "Conversation", binding: { opaqueRef: "native/first", generation: 1 },
        pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
      const scope = { sessionId, backendId, targetId, generation: 1, traceId: "original" };
      store.appendEvent({ ...scope, id: "original-user", payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Selected request" }] } });
      const changed = store.appendEvent({ ...scope, id: "changed", payload: { type: "session_changed" } });
      const connections = new ConnectionManager(store);
      const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
        desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform: "linux", appVersion: "0.1.0",
        desktopHostAuthKey: Buffer.alloc(32, 19).toString("base64url") });
      connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
      const options = { headers: { authorization: `Bearer ${desktop.authKey}` } };
      const app = stubApplication({ store, sessionHost, connections, adapters: [adapter] });
      const transport = createRouterTransport(router => registerConnectServices(router, app));
      const sessions = createClient(contract.SessionService, transport), events = createClient(contract.EventService, transport);
      const operations = createClient(contract.OperationService, transport);
      const get = async () => (await sessions.getSession({ sessionId }, options)).session?.historyRewindAllowed;
      expect(create(contract.SessionSchema, { historyForkSourceAllowed: true }).historyRewindAllowed).toBeUndefined();
      expect(await get()).toBe(true);
      expect((await sessions.listSessions({}, options)).sessions[0]?.historyRewindAllowed).toBe(true);
      const snapshot = await events.getSnapshot({ scope: { kind: { case: "session", value: { sessionId } } } }, options);
      expect(snapshot.snapshot?.sessions[0]?.historyRewindAllowed).toBe(true);
      const deps = { store, sessionHost } as unknown as ConnectServiceDependencies;
      expect(eventWithServiceCursor(changed, deps, 1n).payload?.kind).toMatchObject({
        case: "sessionChanged", value: { session: { historyRewindAllowed: true } }
      });
      const rebuild = vi.spyOn(adapter, "rebuildContext").mockResolvedValue({ opaqueRef: "native/second", generation: 2 });
      const send = vi.spyOn(adapter, "send");
      const request = create(contract.SubmitOperationRequestSchema, { operationId: "dialogue-rewind", connectionId: desktop.connection.id,
        mutation: { preconditions: [{ entity: { kind: contract.EntityKind.SESSION, id: sessionId }, expectedGeneration: 1n }],
          payload: { case: "navigateSessionBranch", value: { sessionId, sourceMessageId: "original-user", sourceEventId: "original-user", rebuildFromHistory: true } } } });
      const shares = new TaskShareStore(store);
      const ownerChange = (afterCursor: bigint) => {
        const changes = store.listEvents({ sessionId, afterCursor }).filter(event => event.payload.type === "session_changed");
        expect(changes).toHaveLength(1);
        return eventWithServiceCursor(changes[0]!, deps, 1n).payload?.kind;
      };
      const beforeShare = store.getSessionSnapshot(sessionId).globalCursor;
      const share = shares.create({ sessionId, shareId: "shared", invitationSha256Hex: "1".repeat(64) });
      expect(ownerChange(beforeShare)).toMatchObject({ case: "sessionChanged", value: { session: { historyRewindAllowed: false } } });
      expect(await get()).toBe(false);
      await expect(operations.submitOperation({ ...request, operationId: "shared-denied" }, options)).rejects.toThrow();
      expect(rebuild).not.toHaveBeenCalled();
      const beforeEnd = store.getSessionSnapshot(sessionId).globalCursor;
      shares.end(share.shareId);
      expect(ownerChange(beforeEnd)).toMatchObject({ case: "sessionChanged", value: { session: { historyRewindAllowed: true } } });
      store.upsertTarget({ ...target, trusted: false });
      expect(await get()).toBe(false);
      store.upsertTarget(target);
      expect(await get()).toBe(true);
      // Discard the response, as on a disconnect after the Host commit.
      await operations.submitOperation(request, options);
      const operationId = request.operationId;
      const recovered = (await operations.getOperation({ operationId }, options)).operation;
      expect(recovered).toMatchObject({ operationId, connectionId: desktop.connection.id, state: contract.OperationState.SUCCEEDED,
        mutation: request.mutation, result: { payload: { case: "acknowledgement", value: { accepted: true } } } });
      expect((await operations.submitOperation(request, options)).operation?.state).toBe(contract.OperationState.SUCCEEDED);
      const refreshed = await sessions.getSession({ sessionId, messageRewindOperationId: operationId }, options);
      expect(refreshed.session?.nativeBinding?.runtimeGeneration).toBe(2n);
      expect(refreshed.messageRewindContinuationGeneration).toBeUndefined();
      expect(rebuild).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      const backend = store.getBackend(backendId).descriptor;
      store.upsertBackend({ ...backend, capabilities: new Map(backend.capabilities).set("model.remote_execution",
        { key: "model.remote_execution", supported: true }) });
      expect(await get()).toBe(false);
      store.upsertBackend({ ...backend, capabilities: new Map([["session.rewind", { key: "session.rewind", supported: true }]]) });
      expect(await get()).toBe(false);
    } finally { await sessionHost.dispose(); store.close(); }
  });

  it("signs in only for a local Desktop's unobserved PR and rechecks the original reference after sign-in", async () => {
    const store = new OperationalStore(":memory:");
    const sessionHost = new SessionHost(store, {} as ArtifactStore, []);
    const requestAbort = new AbortController();
    try {
      store.upsertBackend({ id: "pi", displayName: "Pi", version: "1", health: "healthy", adapterKind: "pi",
        instanceGeneration: 0, installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
      store.upsertTarget({ id: "local", backendId: "pi", displayName: "Local", workspaceRoot: process.cwd(), managed: false, trusted: true });
      store.createSession({ id: "task", backendId: "pi", targetId: "local", title: [42, 43, 44].map(number => `https://github.com/acme/widgets/pull/${number}`).join(" "),
        binding: { opaqueRef: "native/task", generation: 0 }, pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false,
        createdAt: 1, updatedAt: 1 });
      const connections = new ConnectionManager(store);
      const hostKey = Buffer.alloc(32, 14).toString("base64url");
      const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
        desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform: "linux", appVersion: "0.1.0", desktopHostAuthKey: hostKey });
      connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
      const authorization = `Bearer ${desktop.authKey}`;
      const headers = { authorization, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` };

      let signedIn = false;
      let finishLogin: () => void = () => { throw new Error("The device code was not issued."); };
      const loginCommand = vi.fn(async (_file: string, signal: AbortSignal, onDeviceCode: (code: string) => void) => {
        await new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          finishLogin = () => { signedIn = true; resolve(); };
          onDeviceCode("AB12-CD34");
        });
      });
      const credentials = new GhCliTokenSource({ loginCommand, command: async () => {
        if (!signedIn) throw new GhCliCommandError("notSignedIn");
        return new TextEncoder().encode("gho_test_fixture\n");
      } });
      const reads: Array<{ path: string; authenticated: boolean }> = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        const authenticated = new Headers(init?.headers).get("authorization") === "Bearer gho_test_fixture";
        reads.push({ path, authenticated });
        if (path === "/graphql") return new Response(null, { status: 503 });
        if (path.endsWith("/44")) return new Response(null, { status: 503 });
        if (path.endsWith("/42") && !authenticated) return new Response(null, { status: 404 });
        return Response.json({ state: "open", draft: false, merged: authenticated, merged_at: null, title: "Original pull request", head: { ref: "topic" } });
      };
      const codeHostProviders = [createAuthenticatedCodeHostProvider({ authorization: new OperationalCodeHostSessionAuthorization(store),
        credentialSource: credentials, fetch }), createPublicCodeHostProvider({ fetch })];
      const application = stubApplication({ store, sessionHost, connections, codeHostProviders, codeHostCredentials: credentials });
      const client = createClient(contract.SessionService, createRouterTransport(router => registerConnectServices(router, application)));
      const scope = (number: number) => ({ sessionId: "task", targetId: "local", generation: 0n, referenceKey: `github.com/acme/widgets#${number}` });
      await expect(client.getSessionCodeHostLogin({ scope: scope(42) }, { headers: { authorization } })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(client.getSessionCodeHostLogin({ scope: { ...scope(42), generation: 1n } }, { headers })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(client.getSessionCodeHostLogin({ scope: scope(42) }, { headers })).resolves.toMatchObject({ signInRequired: true });
      for (const number of [43, 44, 45]) {
        await expect(client.getSessionCodeHostLogin({ scope: scope(number) }, { headers })).resolves.toMatchObject({ signInRequired: false });
      }
      expect(loginCommand).not.toHaveBeenCalled();
      const aborted = new AbortController();
      const first = client.startSessionCodeHostLogin({ scope: scope(42) }, {
        headers, signal: AbortSignal.any([aborted.signal, requestAbort.signal])
      })[Symbol.asyncIterator]();
      expect((await first.next()).value?.update).toEqual({ case: "deviceCode", value: "AB12-CD34" });
      aborted.abort();
      await first.next().catch(() => undefined);
      await first.return?.();
      expect(loginCommand.mock.calls[0]?.[1].aborted).toBe(true);

      const retry = client.startSessionCodeHostLogin({ scope: scope(42) }, { headers, signal: requestAbort.signal })[Symbol.asyncIterator]();
      expect((await retry.next()).value?.update).toEqual({ case: "deviceCode", value: "AB12-CD34" });
      finishLogin();
      expect((await retry.next()).value?.update).toEqual({ case: "connected", value: true });
      expect((await retry.next()).done).toBe(true);
      expect(loginCommand).toHaveBeenCalledTimes(2);
      expect(reads.filter(read => read.path.endsWith("/42"))).toEqual([
        { path: "/repos/acme/widgets/pulls/42", authenticated: false }, { path: "/repos/acme/widgets/pulls/42", authenticated: true }
      ]);
      expect(reads.filter(read => read.path.endsWith("/43"))).toHaveLength(1);
      const result = await client.getSession({ sessionId: "task" }, { headers: { authorization } });
      expect(result.session?.codeHostPullRequests.find(entry => entry.reference?.number === 42n)).toMatchObject({
        observed: true, state: contract.CodeHostPullRequestState.MERGED, title: "Original pull request"
      });
      expect(JSON.stringify(store.findSetting("session", "task", "codeHost.pullRequests.v1")?.value)).not.toMatch(/AB12-CD34|gho_test_fixture/u);
    } finally {
      requestAbort.abort();
      await sessionHost.dispose();
      store.close();
    }
  });

  it("accepts a plugin host locale only from the current committed native Desktop", async () => {
    const store = new OperationalStore(":memory:");
    try {
      const connections = new ConnectionManager(store);
      const hostKey = Buffer.alloc(32, 13).toString("base64url");
      const desktop = connections.issueTrustedDesktopConnection({ desktopInstanceId: "4e56f4d8-c6ee-4a17-9a89-56e059b7e592",
        desktopDeviceId: "d6a365ef-ef33-4fb7-a0f1-a02eb57fef75", defaultDeviceName: "Desktop", platform: "linux", appVersion: "0.1.0", desktopHostAuthKey: hostKey });
      const setDesktopHostLocale = vi.fn();
      const application = stubApplication({ store, connections, desktopExtensionContext: { setDesktopHostLocale } });
      const client = createClient(contract.ExtensionService, createRouterTransport(router => registerConnectServices(router, application)));
      const authorization = `Bearer ${desktop.authKey}`;
      const nativeHeaders = { authorization, [DESKTOP_HOST_AUTHORIZATION_HEADER]: `Bearer ${hostKey}` };
      const request = { locale: "zh-CN", changeSequence: 1n };
      await expect(client.setDesktopExtensionHostLocale(request, { headers: nativeHeaders })).rejects.toMatchObject({ code: Code.Unauthenticated });
      connections.confirmTrustedDesktopConnection(desktop.connection.id, desktop.authKey);
      await expect(client.setDesktopExtensionHostLocale(request, { headers: { authorization } })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(client.setDesktopExtensionHostLocale({ ...request, locale: "unsupported" }, { headers: nativeHeaders })).rejects.toMatchObject({ code: Code.InvalidArgument });
      await client.setDesktopExtensionHostLocale(request, { headers: nativeHeaders });
      connections.revoke(desktop.connection.id);
      await expect(client.setDesktopExtensionHostLocale(request, { headers: nativeHeaders })).rejects.toMatchObject({ code: Code.Unauthenticated });
      expect(setDesktopHostLocale).toHaveBeenCalledExactlyOnceWith("zh-CN", 1n);
    } finally { store.close(); }
  });

  it("joins original learning feedback consistently in event stream, history and around-message responses", async () => {
    const feedback: PartnerLearningFeedback = { revision: "5", receipts: [{ kind: "memory", entryId: "memory-1", title: "Preference", action: "created" }] };
    const original: PersistedEvent = { id: "original-completion", sequence: 1n, globalCursor: 1n, revision: 1n, emittedAt: 1_000,
      backendId: "backend", targetId: "target", sessionId: "session", generation: 1, traceId: "learning:original",
      payload: { type: "message_complete", role: "assistant", blocks: [{ kind: "text", text: "Original reply" }] } };
    const getFeedback = vi.fn((id: string) => id === original.id ? feedback : undefined);
    const connections = { authenticate: () => ({ id: "owner" }), fence: vi.fn(), onRevoked: () => () => undefined };
    const store = { health: () => ({ globalCursor: 1n, revision: 5n }), listEvents: () => [original], listEventsAround: () => [original],
      getPartnerLearningFeedback: getFeedback, subscribe: () => () => undefined,
      getSession: () => { throw new Error("Historical session omitted"); }, getTarget: () => { throw new Error("Historical target omitted"); } };
    const services = createConnectServices(stubApplication({ store, connections }));
    const signal = new AbortController();
    const handler = { requestHeader: new Headers(), signal: signal.signal };
    const timeline = services.session.listSessionTimeline as (request: contract.ListSessionTimelineRequest, context: unknown) => contract.ListSessionTimelineResponse;
    const older = await timeline(create(contract.ListSessionTimelineRequestSchema, { sessionId: "session", limit: 10 }), handler);
    const around = await timeline(create(contract.ListSessionTimelineRequestSchema, { sessionId: "session", aroundEventId: original.id, limit: 10 }), handler);
    const stream = services.event.streamEvents as (request: contract.StreamEventsRequest, context: unknown) => AsyncIterable<contract.StreamEventsResponse>;
    const iterator = stream(create(contract.StreamEventsRequestSchema, {}), handler)[Symbol.asyncIterator]();
    const live = await iterator.next();
    for (const projected of [older.events[0], around.events[0], live.value?.event]) {
      expect(projected?.eventId).toBe(original.id);
      expect(projected?.payload?.kind).toMatchObject({ case: "messageCompleted", value: { messageId: original.id,
        blocks: [{ content: { case: "text", value: "Original reply" } }], learning: { revision: { value: 5n },
          receipts: [{ kind: contract.PartnerLearningKind.MEMORY, entryId: "memory-1", title: "Preference", action: contract.PartnerLearningAction.CREATED }] } } });
    }
    expect(getFeedback).toHaveBeenCalledTimes(3);
    expect(connections.fence.mock.calls).toEqual(Array.from({ length: 5 }, () => [{ id: "owner" }]));
    signal.abort(); await iterator.return?.();
  });
  it.each([false, true])("registers every public service and RPC handler (device terminals=%s)", async enabled => {
    const registrations: Array<{ descriptor: { method: Record<string, unknown> }; implementation: Record<string, unknown> }> = [];
    const router = {
      service(descriptor: { method: Record<string, unknown> }, implementation: Record<string, unknown>) {
        registrations.push({ descriptor, implementation });
      }
    } as unknown as ConnectRouter;

    const store = new OperationalStore(":memory:");
    const connections = new ConnectionManager(store);
    const peers = new DevicePeerOwner({ store });
    const cleanups: (() => void)[] = [];
    const deviceTerminals = enabled ? new DeviceTerminalOwner({
      store, connections, peers, terminals: new TerminalProvider(), registerCleanup: cleanup => cleanups.push(cleanup)
    }) : undefined;
    try {
      registerConnectServices(router, stubApplication({ store, connections, deviceTerminals }));
    } finally {
      try { await deviceTerminals?.dispose(); } finally {
        for (const cleanup of cleanups) cleanup();
        peers.shutdown();
        store.close();
      }
    }

    const expectedServices = [
      contract.DesktopVoiceConversationService,
      contract.MobilePartnerVoiceService,
      contract.ServerAccessService,
      contract.ComposerDraftService,
      contract.ConnectionService,
      contract.AppDefaultModelService,
      contract.HelpService,
      contract.PiReleaseService,
      contract.McpAppService,
      contract.ExtensionCardService,
      contract.ExtensionNetworkService,
      contract.ExtensionOAuthService,
      contract.ExtensionTaskService,
      contract.McpAppNativeService,
      contract.PersonalDevelopmentService,
      contract.DesktopPersonalDevelopmentHostService,
      contract.EventService,
      contract.TaskActivityService,
      contract.OperationService,
      contract.BackendService,
      contract.TargetService,
      contract.SessionService,
      contract.ObjectiveService,
      contract.PortableSessionService,
      contract.RunService,
      contract.SubagentService,
      contract.ReviewService,
      contract.QueueService,
      contract.SchedulerService,
      contract.InteractionService,
      contract.WorkspaceService,
      contract.WorktreeService,
      contract.ArtifactService,
      contract.HistoryMaintenanceService,
      contract.CredentialService,
      contract.SettingsService,
      contract.MessagingService,
      contract.ContactService,
      contract.PartnerService,
      contract.PartnerRoutineService,
      contract.PartnerGroupService,
      contract.PartnerImportService,
      contract.PartnerHomeService,
      contract.CollaborationService,
      contract.ManagedModelRuntimeService,
      contract.ToolService,
      contract.ExtensionService,
      contract.SkillService,
      contract.BrowserService,
      contract.RemoteHostService,
      contract.DevicePeerService,
      contract.RemoteDesktopService,
      contract.SshKeyService,
      contract.VoiceInputService,
      contract.TerminalService,
      ...(enabled ? [contract.DeviceTerminalService] : []),
      contract.PiService
    ] as unknown as Array<{ method: Record<string, unknown> }>;
    expect(registrations.map((item) => item.descriptor)).toEqual(expectedServices);
    expect(registrations.reduce((total, item) => total + Object.keys(item.descriptor.method).length, 0))
      .toBe(expectedServices.reduce((total, item) => total + Object.keys(item.method).length, 0));
    for (const { descriptor, implementation } of registrations) {
      for (const rpcName of Object.keys(descriptor.method)) expect(implementation[rpcName]).toBeTypeOf("function");
    }
  });

  it("projects the owner task-tag catalog, Session associations, and deletion fence", async () => {
    const tag = {
      id: "preset:work",
      name: "Work",
      color: "indigo" as const,
      presetKey: "work",
      nameCustomized: false,
      sortOrder: 0,
      revision: 7n,
      associationRevision: 9n,
      createdAt: 1_000,
      updatedAt: 2_000
    };
    const authenticate = vi.fn(() => ({ id: "owner-connection" }));
    const getTaskTagCatalog = vi.fn(() => ({ tags: [tag], revision: 11n }));
    const listTaskTagsForSessions = vi.fn(() => [{ sessionId: "session-a", tags: [tag] }]);
    const previewTaskTagDeletion = vi.fn(() => ({
      tagId: tag.id,
      affectedSessionCount: 3,
      tagRevision: tag.revision,
      associationRevision: tag.associationRevision
    }));
    const services = createConnectServices(stubApplication({
      connections: { authenticate },
      store: { getTaskTagCatalog, listTaskTagsForSessions, previewTaskTagDeletion }
    }));
    const context = { requestHeader: new Headers({ authorization: "Bearer owner-key" }) };

    const catalog = await (services.session.listTaskTags as any)({}, context);
    expect(catalog.catalog).toMatchObject({
      revision: { value: 11n },
      taskTags: [{
        taskTagId: tag.id,
        name: "Work",
        color: contract.TaskTagColor.INDIGO,
        presetKey: "work",
        revision: { value: 7n },
        associationRevision: { value: 9n }
      }]
    });

    const associations = await (services.session.getSessionTaskTags as any)({ sessionIds: ["session-a"] }, context);
    expect(listTaskTagsForSessions).toHaveBeenCalledWith(["session-a"]);
    expect(associations.sessions).toEqual([
      expect.objectContaining({
        sessionId: "session-a",
        taskTags: [expect.objectContaining({ taskTagId: tag.id })]
      })
    ]);

    const deletion = await (services.session.previewTaskTagDeletion as any)({ taskTagId: tag.id }, context);
    expect(deletion.preview).toMatchObject({
      taskTagId: tag.id,
      affectedSessionCount: 3n,
      tagRevision: { value: 7n },
      associationRevision: { value: 9n }
    });
    expect(authenticate).toHaveBeenCalledTimes(3);
  });

  it("does not disclose the owner-visible pairing code to a remote caller", async () => {
    const requestPairing = vi.fn(() => ({
      id: "pairing-1",
      code: "493821",
      expiresAt: Date.now() + 60_000
    }));
    const services = createConnectServices(stubApplication({ connections: { requestPairing } }));
    const beginPairing = services.connection.beginPairing as unknown as (
      request: contract.BeginPairingRequest,
      context: unknown
    ) => Promise<{ challenge?: { humanCode: string } }> | { challenge?: { humanCode: string } };

    const response = await beginPairing(
      create(contract.BeginPairingRequestSchema, { deviceDisplayName: "Remote device", deviceKind: contract.DeviceKind.WEB }),
      { requestHeader: new Headers() }
    );

    expect(requestPairing).toHaveBeenCalledWith("Remote device", {
      defaultName: "Joko Browser",
      manualName: "Remote device",
      kind: "web",
      platform: "",
      appVersion: ""
    });
    expect(response.challenge?.humanCode).toBe("");
  });

  it("preserves a native mobile device kind at the pairing boundary", async () => {
    const requestPairing = vi.fn(() => ({ id: "mobile-pair", code: "204816", expiresAt: Date.now() + 60_000 }));
    const services = createConnectServices(stubApplication({ connections: { requestPairing } }));
    const beginPairing = services.connection.beginPairing as unknown as (
      request: contract.BeginPairingRequest,
      context: unknown
    ) => { challenge?: { humanCode: string } };
    beginPairing(create(contract.BeginPairingRequestSchema, { deviceDisplayName: "Phone", deviceKind: contract.DeviceKind.MOBILE, deviceNameSource: { defaultDisplayName: "Fixture phone" }, platform: "android", appVersion: "0.1.0" }),
      { requestHeader: new Headers() });
    expect(requestPairing).toHaveBeenCalledWith("Phone", {
      defaultName: "Fixture phone", manualName: "Phone", kind: "mobile", platform: "android", appVersion: "0.1.0"
    });
  });

  it("only reopens pairing and returns the code to an authenticated owner", async () => {
    const authenticate = vi.fn(() => ({ id: "owner" }));
    const openPairingWindow = vi.fn();
    const requestPairing = vi.fn(() => ({ id: "pairing-2", code: "384201", expiresAt: Date.now() + 60_000 }));
    const services = createConnectServices(stubApplication({ connections: { authenticate, openPairingWindow, requestPairing } }));
    const beginPairing = services.connection.beginPairing as unknown as (
      request: contract.BeginPairingRequest,
      context: unknown
    ) => { challenge?: { humanCode: string } };

    const response = beginPairing(
      create(contract.BeginPairingRequestSchema, { deviceDisplayName: "Owner-provisioned device", deviceKind: contract.DeviceKind.WEB }),
      { requestHeader: new Headers({ authorization: "Bearer owner-key" }) }
    );

    expect(authenticate).toHaveBeenCalledWith("Bearer owner-key");
    expect(openPairingWindow).toHaveBeenCalledOnce();
    expect(response.challenge?.humanCode).toBe("384201");
  });

  it("cancels the exact private challenge and rejects invalid owner credentials before cancellation", () => {
    const authenticate = vi.fn(() => ({ id: "owner" })), cancelPairing = vi.fn(() => true);
    const services = createConnectServices(stubApplication({ connections: { authenticate, cancelPairing } }));
    const cancel = services.connection.cancelPairing as (request: contract.CancelPairingRequest, context: unknown) => { cancelled: boolean };
    const request = create(contract.CancelPairingRequestSchema, { challengeId: "private-challenge" });
    expect(cancel(request, { requestHeader: new Headers() }).cancelled).toBe(true);
    expect(authenticate).not.toHaveBeenCalled(); expect(cancelPairing).toHaveBeenCalledWith("private-challenge");
    authenticate.mockImplementationOnce(() => { throw new Error("Revoked"); });
    expect(() => cancel(request, { requestHeader: new Headers({ authorization: "Bearer revoked" }) })).toThrow("Revoked");
    expect(cancelPairing).toHaveBeenCalledTimes(1);
  });

  it("reads the current published address for pairing and fallback discovery without mutating deployment configuration", () => {
    let origin = "https://current.trycloudflare.com";
    const application = stubApplication({ advertisedOrigin: () => origin,
      connections: { requestPairing: () => ({ id: "pairing", code: "1234-5678", expiresAt: Date.now() + 60_000 }) } });
    const services = createConnectServices(application);
    const begin = services.connection.beginPairing as (request: contract.BeginPairingRequest, context: unknown) => contract.BeginPairingResponse;
    const discover = services.connection.listDiscoveredNodes as () => contract.ListDiscoveredNodesResponse;
    const context = { requestHeader: new Headers() }, request = create(contract.BeginPairingRequestSchema, { deviceDisplayName: "Guest" });
    expect(begin(request, context).challenge?.verificationUri).toBe(`${origin}/pair`);
    expect(discover().nodes[0]?.origin).toBe(origin);
    origin = application.config.publicOrigin;
    expect(begin(request, context).challenge?.verificationUri).toBe(`${origin}/pair`);
    expect(discover().nodes[0]?.origin).toBe(origin);
    expect(application.config.publicOrigin).toBe("https://orchestrator.example.test");
  });

  it("maps portable task drafts without forwarding a transient password into commit", async () => {
    const connection = {
      id: "connection-one",
      deviceId: "device-one",
      name: "Device",
      authKeyDigest: "digest",
      state: "active",
      pairedAt: 1,
      revision: 1n
    };
    const packageBlob = {
      $typeName: "joko.v1.BlobRef",
      blobId: "package-artifact",
      fileName: "task.jshare",
      mediaType: "application/vnd.joko.session",
      byteSize: 128n,
      sha256Hex: "a".repeat(64),
      disposition: contract.BlobDisposition.ATTACHMENT
    };
    const preview = {
      draftId: "portable-draft-one",
      expiresAt: 60_001,
      encrypted: true,
      passwordRequired: false,
      preview: {
        title: "Portable task",
        workspaceKind: "project" as const,
        exportedAt: "2026-08-25T00:00:00.000Z",
        applicationVersion: "1.2.3",
        formatVersion: 1 as const,
        backendCapability: "native-portable-session-v1",
        fidelity: "full" as const,
        messageCount: 4,
        mediaCount: 2,
        workerCount: 1,
        nativeHistory: true
      }
    };
    const sessionHost = {
      exportPortableSession: vi.fn(async () => ({
        artifact: {
          id: "package-artifact",
          fileName: "task.jshare",
          mimeType: "application/vnd.joko.session",
          byteLength: 128,
          sha256: "a".repeat(64)
        },
        fidelity: "full",
        messageCount: 4,
        mediaCount: 2,
        missingMediaCount: 0,
        workerCount: 1,
        mediaBytes: 64
      })),
      inspectPortableSessionImport: vi.fn(async () => preview),
      unlockPortableSessionImport: vi.fn(async () => preview),
      cancelPortableSessionImport: vi.fn(),
      commitPortableSessionImport: vi.fn(async () => ({
        replayed: false,
        value: {
          sessionId: "session-imported",
          fidelity: "full",
          messageCount: 4,
          mediaCount: 2,
          workerCount: 1,
          replacedSessionIds: []
        }
      }))
    };
    const services = createConnectServices(stubApplication({
      connections: { authenticate: vi.fn(() => connection) },
      sessionHost
    }));
    const context = { requestHeader: new Headers({ authorization: "Bearer owner-key" }) };

    const inspected = await (services.portableSession.inspectPortableSessionImport as any)({ package: packageBlob }, context);
    expect(inspected.draft).toMatchObject({
      draftId: "portable-draft-one",
      encrypted: true,
      passwordRequired: false,
      preview: { title: "Portable task", workspaceKind: contract.WorkspaceKind.USER_PROJECT }
    });
    await (services.portableSession.unlockPortableSessionImport as any)({
      draftId: "portable-draft-one",
      password: "transient package secret"
    }, context);
    const committed = await (services.portableSession.commitPortableSessionImport as any)({
      operationId: "portable-import-operation",
      draftId: "portable-draft-one",
      targetId: "target-one",
      permissionMode: contract.PermissionMode.ASK,
      planMode: false,
      overwrite: false,
      useWorktree: false,
      refreshWorktreeRemote: false
    }, context);

    expect(committed).toMatchObject({
      replayed: false,
      result: { sessionId: "session-imported", fidelity: contract.PortableSessionFidelity.FULL }
    });
    expect(sessionHost.commitPortableSessionImport).toHaveBeenCalledWith(expect.not.objectContaining({
      password: expect.anything(),
      package: expect.anything()
    }));
  });
});
