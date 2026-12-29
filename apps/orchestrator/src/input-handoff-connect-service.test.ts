import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { Code, createClient, createRouterTransport } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { expect, it, vi } from "vitest";
import { ConnectionManager } from "./connection-manager.js";
import { CredentialManager } from "./credential-manager.js";
import { CredentialVault } from "./credential-vault.js";
import type { DevicePeerOwner } from "./device-peer-owner.js";
import { createInputHandoffConnectService } from "./input-handoff-connect-service.js";
import { InputHandoffCoordinator, presentationDigest } from "./input-handoff/coordinator.js";
import type { NativeInputHandoffHost } from "./input-handoff/native-host.js";
import { fakeDesktop } from "./input-handoff/__tests__/fakeDesktop.js";

async function fixture(signIn = false) {
  const root = await mkdtemp(join(tmpdir(), "joko-handoff-owner-")), store = new OperationalStore(":memory:");
  const credentials = new CredentialManager({ vault: await CredentialVault.open(join(root, "vault.key")), storagePath: join(root, "credentials.json") });
  await credentials.initialize();
  const connections = new ConnectionManager(store);
  const connect = () => { const value = connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
    defaultDeviceName: "Owner", platform: "win32", appVersion: "0.1.0", desktopHostAuthKey: randomBytes(32).toString("base64url") });
    connections.confirmTrustedDesktopConnection(value.connection.id, value.authKey); return value; };
  const owner = connect(), other = connect(), desktop = fakeDesktop({ live: true, start: signIn ? "password" : "account" });
  let current = true, nativeDeviceId: string | null = "original-main";
  const continuation = vi.fn(async () => {});
  const coordinator = new InputHandoffCoordinator({ credentials, native: { createDriver: () => ({ driver: desktop.driver, hostPid: 1 }) },
    captureScope: identity => ({ ...identity, assertCurrent: () => { if (!current) throw new Error("The task changed."); } }),
    isDisabledForSession: async () => false, continueAgent: continuation, liveViewAvailable: () => true, askpass: { platform: "win32" } });
  const peer = { targetDeviceId: "original-main", targetDeviceRevision: 2n, relationId: "current-owner-relation", relationRevision: 3n, routeGeneration: 4 };
  const capture = vi.fn(() => ({ assertCurrent: () => { if (!current) throw new Error("The route changed."); } }));
  const peers = { listForCapabilities: () => [peer, { ...peer, targetDeviceId: "another-computer" }], capture } as unknown as DevicePeerOwner;
  const native = { currentDeviceId: () => nativeDeviceId, ownsConnection: (connection: { id: string }) => !!nativeDeviceId && connection.id === owner.connection.id } as unknown as NativeInputHandoffHost;
  const client = createClient(contract.InputHandoffService, createRouterTransport(({ service }) => service(contract.InputHandoffService,
    createInputHandoffConnectService({ coordinator, connections, peers, native }))));
  const headers = { authorization: `Bearer ${owner.authKey}` }, otherHeaders = { authorization: `Bearer ${other.authKey}` };
  const started = await coordinator.start({ sessionId: "task", targetId: "workspace", generation: 1 }, { purpose: "Sign in", target: { app: signIn ? "Google Chrome" : "Example" } });
  expect(started.ok).toBe(true);
  await vi.waitFor(() => expect(coordinator.list("task")[0]?.phase).toBe("ready"));
  const step = () => coordinator.list("task")[0]!;
  return { store, credentials, coordinator, client, connections, owner, headers, otherHeaders, continuation, capture, desktop, step,
    invalidate: () => { current = false; }, noNative: () => { nativeDeviceId = null; },
    close: async () => { await coordinator.close(); store.close();
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test directory."); await rm(root, { recursive: true, force: true }); } };
}

it("offers the same sign-in and remote form but only the original Desktop may raise the current presentation", async () => {
  const f = await fixture(true);
  try {
    const list = async (headers: typeof f.headers) => (await f.client.listInputHandoffs({ sessionId: "task" }, { headers })).states[0]!;
    expect(await list(f.headers)).toMatchObject({ directSignIn: true, preferRemoteForm: true, canBringToFront: true });
    expect(await list(f.otherHeaders)).toMatchObject({ directSignIn: true, preferRemoteForm: true, canBringToFront: false });
    const owner = { deviceId: f.owner.connection.deviceId, connectionId: f.owner.connection.id, assertCurrent: () => f.connections.fence(f.owner.connection) };
    const step = f.step(), digest = presentationDigest(step);
    const raise = (revision: number, key: string) => f.coordinator.bringToFront(step.requestId, revision, key, owner);
    expect(await raise(step.revision, "0".repeat(64))).toBe(false);
    expect(f.step().holder).toBeUndefined();
    const [opened, raced] = await Promise.all([raise(step.revision, digest), raise(step.revision, digest)]);
    expect([opened, raced]).toEqual([true, false]);
    const held = f.step();
    expect(held).toMatchObject({ revision: step.revision + 1, holder: { deviceId: owner.deviceId } });
    expect(await raise(step.revision, digest)).toBe(false);
    expect(await raise(held.revision, presentationDigest(held))).toBe(true);
    expect(f.step().revision).toBe(held.revision);
    await f.client.decideInputHandoff({ requestId: step.requestId, expectedRevision: BigInt(held.revision),
      decision: contract.InputHandoffDecisionKind.CLAIM }, { headers: f.otherHeaders });
    expect(await raise(step.revision, digest)).toBe(false);
    expect(await raise(f.step().revision, presentationDigest(f.step()))).toBe(false);
    expect(f.desktop.raised).toEqual([20, 20, 20]);
    f.invalidate();
    await expect(raise(step.revision, digest)).rejects.toThrow();
  } finally { await f.close(); }
});

it("binds a one-use private submission to the current owner and original presentation without storing values", async () => {
  const f = await fixture();
  try {
    await expect(f.client.listInputHandoffs({ sessionId: "task" }, { headers: { authorization: "ProviderShareGuest synthetic" } })).rejects.toBeDefined();
    const state = f.step(), field = state.controls.find(value => value.kind === "text")!;
    const tasks = await f.client.listInputHandoffTasks({}, { headers: f.headers });
    expect(tasks.tasks).toMatchObject([{ sessionId: "task", requestId: state.requestId, generation: 1n, stepNumber: 1 }]);
    expect(Object.keys(tasks.tasks[0]!).sort()).toEqual(["$typeName", "generation", "requestId", "sessionId", "stepNumber"]);
    const ticket = (await f.client.beginInputHandoffSubmission({ requestId: state.requestId, expectedRevision: BigInt(state.revision), presentationSha256: presentationDigest(state) }, { headers: f.headers })).ticket!;
    const submission = { expectedRevision: state.revision, values: { [field.id]: "synthetic-private-value" }, action: { kind: "submit" } };
    f.credentials.upload(ticket.ticketId, JSON.stringify(submission), f.owner.connection.id);
    const request = { requestId: state.requestId, expectedRevision: BigInt(state.revision), credentialUploadTicketId: ticket.ticketId };
    expect((await f.client.submitInputHandoff(request, { headers: f.otherHeaders })).accepted).toBe(false);
    expect((await f.client.submitInputHandoff(request, { headers: f.headers })).accepted).toBe(true);
    expect((await f.client.submitInputHandoff(request, { headers: f.headers })).accepted).toBe(false);
    expect(f.desktop.acts.some(value => value.kind === "text" && value.value === "synthetic-private-value")).toBe(true);
    expect(JSON.stringify(f.coordinator.list("task"))).not.toContain("synthetic-private-value");
    expect(f.credentials.list()).toEqual([]);
    await f.client.decideInputHandoff({ requestId: state.requestId, expectedRevision: BigInt(f.step().revision), decision: contract.InputHandoffDecisionKind.CANCEL }, { headers: f.headers });
    expect(f.continuation).toHaveBeenCalledOnce(); expect(JSON.stringify(f.continuation.mock.calls)).not.toContain("synthetic-private-value");
  } finally { await f.close(); }
});

it("resolves only the committed original Main peer and rejects stale task and owner authorities", async () => {
  const f = await fixture();
  try {
    const state = f.step(), request = { requestId: state.requestId, expectedRevision: BigInt(state.revision), presentationSha256: presentationDigest(state) };
    const result = await f.client.openInputHandoffLiveView(request, { headers: f.headers });
    expect(result.peer?.targetDeviceId).toBe("original-main"); expect(result.requestId).toBe(state.requestId);
    expect(f.capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: f.owner.connection.id }), expect.objectContaining({ targetDeviceId: "original-main" }), ["remote_desktop"]);
    f.noNative(); expect((await f.client.listInputHandoffs({ sessionId: "task" }, { headers: f.headers })).states[0]?.liveView).toBe(false);
    await expect(f.client.openInputHandoffLiveView(request, { headers: f.headers })).rejects.toBeDefined();
    f.invalidate(); await expect(f.client.beginInputHandoffSubmission(request, { headers: f.headers })).rejects.toBeDefined();
    f.connections.revoke(f.owner.connection.id); await expect(f.client.listInputHandoffs({ sessionId: "task" }, { headers: f.headers })).rejects.toBeDefined();
  } finally { await f.close(); }
});

it("limits original and current private input revisions to the phone that claimed the step", async () => {
  const f = await fixture();
  try {
    const original = f.step();
    const pending = (await f.client.beginInputHandoffSubmission({ requestId: original.requestId, expectedRevision: BigInt(original.revision),
      presentationSha256: presentationDigest(original) }, { headers: f.otherHeaders })).ticket!;
    const claim = await f.client.decideInputHandoff({ requestId: original.requestId, expectedRevision: BigInt(original.revision),
      decision: contract.InputHandoffDecisionKind.CLAIM }, { headers: f.headers });
    expect(claim.accepted).toBe(true);
    const held = f.step();
    expect(held.revision).toBe(original.revision + 1);
    const ask = (step: typeof original) => ({ requestId: step.requestId, expectedRevision: BigInt(step.revision),
      presentationSha256: presentationDigest(step) });
    for (const step of [original, held]) {
      await expect(f.client.beginInputHandoffSubmission(ask(step), { headers: f.otherHeaders })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }
    const revoked = await f.client.submitInputHandoff({ requestId: original.requestId, expectedRevision: BigInt(original.revision),
      credentialUploadTicketId: pending.ticketId }, { headers: f.otherHeaders });
    expect(revoked.accepted).toBe(false);
    expect(f.desktop.acts).toEqual([]);
    const fast = (await f.client.beginInputHandoffSubmission(ask(original), { headers: f.headers })).ticket!;
    const field = original.controls.find(value => value.kind === "text")!;
    f.credentials.upload(fast.ticketId, JSON.stringify({ expectedRevision: original.revision,
      values: { [field.id]: "private-autofill" }, action: { kind: "submit" } }), f.owner.connection.id);
    expect((await f.client.submitInputHandoff({ requestId: original.requestId, expectedRevision: BigInt(original.revision),
      credentialUploadTicketId: fast.ticketId }, { headers: f.headers })).accepted).toBe(true);
    expect(f.desktop.acts.filter(value => value.kind === "text" && value.value === "private-autofill")).toHaveLength(1);
    expect(JSON.stringify(f.coordinator.list("task"))).not.toContain("private-autofill");
  } finally { await f.close(); }
});

it("claims the private input window for the opener and retires it on an explicit takeover", async () => {
  const f = await fixture();
  try {
    const read = () => {
      const current = f.step();
      return { requestId: current.requestId, expectedRevision: BigInt(current.revision), presentationSha256: presentationDigest(current) };
    };
    const original = read();
    await expect(f.client.openInputHandoffLiveView({ ...original, presentationSha256: "0".repeat(64) }, { headers: f.headers })).rejects.toBeDefined();
    expect(f.step().holder).toBeUndefined();
    await f.client.openInputHandoffLiveView(original, { headers: f.headers });
    const phone = f.owner.connection.deviceId;
    expect(f.step().holder?.deviceId).toBe(phone);
    await expect(f.client.openInputHandoffLiveView(read(), { headers: f.otherHeaders })).rejects.toBeDefined();
    const window = await f.coordinator.liveWindow(original.requestId, phone);
    expect(window).not.toBeNull();
    expect(f.coordinator.isLiveViewCurrent(original.requestId, phone, window!.windowId, window!.pid)).toBe(true);
    expect((await f.client.decideInputHandoff({ ...read(), decision: contract.InputHandoffDecisionKind.CLAIM }, { headers: f.otherHeaders })).accepted).toBe(true);
    expect(f.coordinator.isLiveViewCurrent(original.requestId, phone, window!.windowId, window!.pid)).toBe(false);
    expect(await f.coordinator.liveWindow(original.requestId, phone)).toBeNull();
    await expect(f.client.openInputHandoffLiveView(original, { headers: f.headers })).rejects.toBeDefined();
    await expect(f.client.openInputHandoffLiveView(read(), { headers: f.otherHeaders })).resolves.toMatchObject({ requestId: original.requestId });
    expect(f.continuation).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("requires a fresh private input window authorization after the native viewer exits", async () => {
  const f = await fixture();
  try {
    const state = f.step(), phone = f.owner.connection.deviceId;
    await f.client.openInputHandoffLiveView({ requestId: state.requestId, expectedRevision: BigInt(state.revision),
      presentationSha256: presentationDigest(state) }, { headers: f.headers });
    const window = (await f.coordinator.liveWindow(state.requestId, phone))!;
    expect(window).not.toBeNull();
    f.coordinator.liveViewEnded(state.requestId, phone);
    expect(f.coordinator.isLiveViewCurrent(state.requestId, phone, window.windowId, window.pid)).toBe(false);
    expect(await f.coordinator.liveWindow(state.requestId, phone)).toBeNull();
    expect(f.continuation).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it("keeps a Google challenge off snapshots and with the current holder until verified by the engine", async () => {
  const f = await fixture();
  try {
    const url = "https://accounts.google.com/v3/signin/continue?plt=temporary&authuser=&continue=" +
      encodeURIComponent("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini");
    const check = vi.fn(), ended = vi.fn();
    const card = await f.coordinator.startVerification({ sessionId: "verification", targetId: "workspace", generation: 1 },
      { url, check, ended }, new AbortController().signal);
    const step = () => f.coordinator.list("verification")[0]!;
    expect(step()).toMatchObject({ accountVerification: true, controls: [], picture: true, phase: "ready" });
    expect(JSON.stringify(step())).not.toContain("plt=");
    const original = { requestId: step().requestId, expectedRevision: BigInt(step().revision), presentationSha256: presentationDigest(step()) };
    const decide = (decision: contract.InputHandoffDecisionKind, headers = f.headers) => f.client.decideInputHandoff({
      requestId: step().requestId, expectedRevision: BigInt(step().revision), decision
    }, { headers });
    expect((await decide(contract.InputHandoffDecisionKind.CLAIM)).accepted).toBe(true);
    await expect(f.client.readInputHandoffPicture(original, { headers: f.headers })).rejects.toBeDefined();
    const held = { ...original, expectedRevision: BigInt(step().revision), presentationSha256: presentationDigest(step()) };
    await expect(f.client.readInputHandoffPicture(held, { headers: f.otherHeaders })).rejects.toBeDefined();
    await expect(f.client.beginInputHandoffSubmission(held, { headers: f.headers })).rejects.toBeDefined();
    const picture = await f.client.readInputHandoffPicture(held, { headers: f.headers });
    expect(contract.readAccountVerificationPicture(step(), picture.accountVerificationUrl).qr.url).toBe(url);
    expect(() => contract.readAccountVerificationPicture(step(), url.replace("accounts.google.com", "example.invalid"))).toThrow();
    expect((await decide(contract.InputHandoffDecisionKind.DONE, f.otherHeaders)).accepted).toBe(false);
    expect(check).not.toHaveBeenCalled();
    expect((await decide(contract.InputHandoffDecisionKind.DONE)).accepted).toBe(true);
    expect(check).toHaveBeenCalledOnce();
    expect(step().phase).toBe("ready");
    f.invalidate();
    expect(() => card!.verified()).toThrow();
    await expect(f.client.readInputHandoffPicture(held, { headers: f.headers })).rejects.toBeDefined();
    f.coordinator.cleanupSession("verification");
    expect(ended).toHaveBeenCalledOnce();
    expect(f.continuation).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
