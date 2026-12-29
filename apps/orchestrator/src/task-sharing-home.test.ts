import { create, fromBinary, toBinary, toJsonString } from "@bufbuild/protobuf";
import { Code, ConnectError, type Client } from "@connectrpc/connect";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as contract from "@joko/contracts";
import { CredentialVault } from "./credential-vault.js";
import { toProtoEventCursor } from "./proto-mapper.js";
import { TaskSharingHome, type TaskSharingHomeAuthority, type TaskSharingHomeRemote } from "./task-sharing-home.js";
import { TaskSharingHomeReceipts } from "./task-sharing-home-storage.js";
import { mkdtemp } from "./test-paths.js";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const invitation = contract.buildTaskShareInvitation({ hostOrigin: "http://127.0.0.1:34567", hostServerId: "host-server",
  endpointPublicKey: `ed25519:${"a".repeat(64)}`, shareId: "share-one", shareGeneration: 1n, inviteSecret: "a".repeat(43) });
function authority(controller = new AbortController()): TaskSharingHomeAuthority {
  return { deviceId: "home-device", signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() };
}
function pause(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(finish => { resolve = finish; });
  return { promise, resolve };
}
function fixture() {
  const share = create(contract.TaskShareSchema, { shareId: "share-one", shareGeneration: 1n, revision: 1n,
    sessionId: "remote-session", hostOrigin: "http://127.0.0.1:34567", hostServerId: "host-server", status: "active", title: "A shared task" });
  const member = create(contract.TaskShareMemberSchema, { memberId: "member-one", memberGeneration: 1n, status: "active", displayName: "Guest" });
  let claimedDigest = "";
  const inspect = vi.fn(async () => ({ share }));
  const accept = vi.fn(async (request: { credentialSha256Hex: string }) => { claimedDigest = request.credentialSha256Hex; return { share, member }; });
  const lookup = vi.fn(async (request: { credentialSha256Hex: string }, options: { headers: { authorization: string } }) => {
    expect(request.credentialSha256Hex).toBe(claimedDigest);
    const secret = options.headers.authorization.slice("TaskShareGuest ".length);
    expect(createHash("sha256").update(secret).digest("hex")).toBe(claimedDigest);
    return { share, member };
  });
  const snapshot = vi.fn(async () => ({ state: create(contract.TaskShareSnapshotSchema, { share, member,
    snapshot: { scope: { kind: { case: "session", value: { sessionId: share.sessionId } } }, sessions: [{ sessionId: share.sessionId }] } }) }));
  const invoke = vi.fn(async (request: { method: contract.TaskShareMethod; requestBytes: Uint8Array }) => {
    if (request.method !== contract.TaskShareMethod.GET_OPERATION) throw new ConnectError("Response lost.", Code.Unavailable);
    const operationId = fromBinary(contract.GetOperationRequestSchema, request.requestBytes).operationId;
    return { responseBytes: toBinary(contract.GetOperationResponseSchema, create(contract.GetOperationResponseSchema, { operation: { operationId } })) };
  });
  const leave = vi.fn(async () => ({ share, member: create(contract.TaskShareMemberSchema, { ...member, status: "left", memberGeneration: 2n }) }));
  const verify = vi.fn(async (serverId: string) => { expect(serverId).toBe("host-server"); });
  const remote: TaskSharingHomeRemote = { verify, guest: { inspectTaskShareInvitation: inspect, acceptTaskShareJoin: accept,
    getTaskShareJoinReceipt: lookup, getSharedTaskSnapshot: snapshot, invokeSharedTask: invoke, leaveSharedTask: leave } as unknown as Client<typeof contract.TaskSharingGuestService> };
  return { remote, inspect, accept, lookup, snapshot, invoke, leave, verify };
}
async function owner(remote: TaskSharingHomeRemote) {
  const directory = await mkdtemp(join(tmpdir(), "joko-task-sharing-home-"));
  const vault = await CredentialVault.open(join(directory, "master.key"));
  const home = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: (origin, pin) => {
    expect(origin).toBe("http://127.0.0.1:34567"); expect(pin).toBe(contract.parseTaskShareInvitation(invitation).endpointPublicKey); return remote;
  } });
  await home.initialize(); return { directory, vault, home };
}

describe("TaskSharingHome", () => {
  it("reads only joined task progress, binds older pages to the membership and omits hidden content", async () => {
    const value = fixture(), { home } = await owner(value.remote);
    const auth = authority(), link = contract.joinedTaskLink("remote-session", "host-server");
    await expect(home.progress(invitation, undefined, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(home.progress(link, undefined, auth)).rejects.toMatchObject({ code: Code.NotFound });
    expect(value.verify).not.toHaveBeenCalled();
    await home.join("progress-join", invitation, "Guest", auth);
    const state = (await value.snapshot()).state;
    state.snapshot!.generation = 7n;
    state.snapshot!.runs.push(create(contract.RunSchema, { sessionId: "remote-session", state: contract.RunState.RUNNING }));
    value.snapshot.mockResolvedValue({ state });
    const cursor = (sequence: number) => toProtoEventCursor(BigInt(sequence), 7n, Date.now());
    value.invoke.mockImplementation(async ({ method, requestBytes }) => {
      expect(method).toBe(contract.TaskShareMethod.LIST_SESSION_TIMELINE);
      const request = fromBinary(contract.ListSessionTimelineRequestSchema, requestBytes);
      expect(request).toMatchObject({ sessionId: "remote-session", limit: 20 });
      if (request.beforeCursor) expect(request.beforeCursor.sequence).toBe(11n);
      const identity = { sessionId: "remote-session" };
      return { responseBytes: toBinary(contract.ListSessionTimelineResponseSchema, create(contract.ListSessionTimelineResponseSchema,
        request.beforeCursor ? { events: [{ identity, cursor: cursor(10), payload: { kind: { case: "messageCompleted", value: {
          role: contract.MessageRole.USER, blocks: [{ content: { case: "text", value: "Earlier" } }]
        } } } }] } : { events: [
          { identity, cursor: cursor(11), payload: { kind: { case: "messageCompleted", value: {
            role: contract.MessageRole.ASSISTANT, blocks: [
              { content: { case: "text", value: "Start" + "界".repeat(2200) + "End" } },
              { content: { case: "thinking", value: { text: "hidden reasoning" } } }
            ] } } } },
          { identity, cursor: cursor(12), payload: { kind: { case: "toolCallStarted", value: { toolCall: { toolId: "read" } } } } },
          { identity, cursor: cursor(13), payload: { kind: { case: "toolCallCompleted", value: {} } } }
        ], nextBeforeCursor: cursor(11) })) };
    });
    try {
      const current = await home.progress(link, undefined, auth);
      expect(current).toMatchObject({ title: "A shared task", inTurn: true, events: [
        { role: "assistant", truncated: true }, { role: "tool_use", text: "read" }, { role: "tool_result" }
      ] });
      expect(current.events[0]?.text).toHaveLength(2000);
      expect(current.events[0]?.text).toMatch(/^Start.+….+End$/u);
      expect(JSON.stringify(current)).not.toMatch(/hidden reasoning|guestSecret|127\.0\.0\.1/u);
      await expect(home.progress(link, current.nextBefore!, auth)).resolves.toMatchObject({ events: [{ role: "user", text: "Earlier" }], nextBefore: null });
      await expect(home.progress(link, "mismatched." + current.nextBefore!, auth)).rejects.toMatchObject({ code: Code.InvalidArgument });
      value.invoke.mockResolvedValueOnce({ responseBytes: toBinary(contract.ListSessionTimelineResponseSchema,
        create(contract.ListSessionTimelineResponseSchema, { events: [{ identity: { sessionId: "other" }, cursor: cursor(1) }] })) });
      await expect(home.progress(link, undefined, auth)).rejects.toThrow();
      expect(value.accept).toHaveBeenCalledOnce();
    } finally { await home.dispose(); }
  });

  it("discards a shared task progress response when the caller retires during the guest timeline read", async () => {
    const value = fixture(), { home } = await owner(value.remote);
    await home.join("progress-join", invitation, "Guest", authority());
    const controller = new AbortController();
    const started = pause(), finish = pause();
    value.invoke.mockImplementationOnce(async () => {
      started.resolve(); await finish.promise;
      return { responseBytes: new Uint8Array() };
    });
    const read = home.progress(contract.joinedTaskLink("remote-session", "host-server"), undefined, authority(controller));
    await started.promise;
    controller.abort(); finish.resolve();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    await home.dispose();
  });

  it("settles an original Join when one of two authorized callers disconnects", async () => {
    const value = fixture(), { home } = await owner(value.remote);
    const accepting = pause(), finish = pause();
    const accept = value.accept.getMockImplementation()!;
    value.accept.mockImplementationOnce(async request => {
      accepting.resolve();
      await finish.promise;
      return accept(request);
    });
    const first = new AbortController();
    const disconnected = home.join("shared-join", invitation, "Guest", authority(first));
    await accepting.promise;
    const current = home.join("shared-join", invitation, "Guest", authority());
    first.abort();
    try { await expect(disconnected).rejects.toMatchObject({ name: "AbortError" }); }
    finally { finish.resolve(); }
    await expect(current).resolves.toMatchObject({ operationId: "shared-join", status: "joined" });
    expect(value.accept).toHaveBeenCalledOnce();
    await home.dispose();
  });

  it("settles a verified Host denial after preview without retrying the original Join", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    await home.preview(invitation, auth);
    value.accept.mockRejectedValueOnce(new ConnectError("The task invitation is no longer available.", Code.PermissionDenied));
    const failed = await home.join("join-rejected", invitation, "Guest", auth);
    expect(failed).toMatchObject({ operationId: "join-rejected", status: "failed", errorCode: "PERMISSION_DENIED" });
    expect(failed.joined).toBeUndefined();
    expect(value.inspect).toHaveBeenCalledTimes(2);
    expect(value.accept).toHaveBeenCalledOnce();
    await home.dispose();

    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    await restarted.initialize();
    expect(await restarted.lookup("join-rejected", auth)).toEqual(failed);
    expect(await restarted.join("join-rejected", invitation, "Guest", auth)).toEqual(failed);
    expect(value.accept).toHaveBeenCalledOnce();
    expect(value.lookup).not.toHaveBeenCalled();
    expect(restarted.list().joined).toEqual([]);
    await restarted.dispose();
  });

  it("publishes a new Join only after its admission is durable and retries a failed local admission", async () => {
    const value = fixture(), { home } = await owner(value.remote), auth = authority();
    const publishing = pause(), release = pause();
    vi.mocked(rename).mockImplementationOnce(async () => {
      publishing.resolve();
      await release.promise;
      throw new Error("The new Join could not be published.");
    });
    const failed = home.join("retry-local-join", invitation, "Guest", auth).then(() => undefined, (error: unknown) => error);
    try {
      await publishing.promise;
      expect(home.list().intents).toEqual([]);
      expect(value.accept).not.toHaveBeenCalled();
      release.resolve();
      expect(await failed).toMatchObject({ message: "The new Join could not be published." });
      await expect(home.join("retry-local-join", invitation, "Guest", auth)).resolves.toMatchObject({ status: "joined" });
      expect(value.accept).toHaveBeenCalledOnce();
    } finally { release.resolve(); await home.dispose(); }
  });

  it("recovers a Host-accepted Join after the first Home publish fails", async () => {
    const value = fixture(), original = value.accept.getMockImplementation()!;
    value.accept.mockImplementationOnce(async request => {
      const accepted = await original(request);
      vi.mocked(rename).mockRejectedValueOnce(new Error("The first Home publish failed."));
      return accepted;
    });
    const { home, vault, directory } = await owner(value.remote), auth = authority();
    const first = await home.join("join-save-failed", invitation, "Guest", auth);
    expect(first).toMatchObject({ operationId: "join-save-failed", status: "unknown" });
    expect(first.joined).toBeUndefined();
    expect(home.list().joined).toEqual([]);
    await home.dispose();

    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    await restarted.initialize();
    const recovered = await restarted.lookup(first.operationId, auth);
    expect(recovered).toMatchObject({ operationId: first.operationId, status: "joined", joined: { member: { memberId: "member-one" } } });
    expect(value.accept).toHaveBeenCalledOnce();
    expect(value.lookup).toHaveBeenCalledOnce();
    expect(restarted.list().joined).toEqual([recovered.joined]);
    await restarted.dispose();
  });

  it("settles a previous v1 unknown intent with an exact durable member", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const path = join(directory, "home.json"), accept = value.accept.getMockImplementation()!;
    let legacy: Record<string, unknown> | undefined;
    value.accept.mockImplementationOnce(async request => {
      [legacy] = JSON.parse(await readFile(path, "utf8")).intents;
      return accept(request);
    });
    const applied = await home.join("join-old-v1", invitation, "Guest", auth);
    await home.dispose();
    const disk = JSON.parse(await readFile(path, "utf8"));
    const { hostServerId, shareId, hostOrigin, endpointPublicKey } = contract.parseTaskShareInvitation(invitation);
    const reference = `task-sharing-intent:home-server:${applied.operationId}:${applied.joined!.joinId}:${hostServerId}:${shareId}:${hostOrigin}:${endpointPublicKey}`;
    disk.intents = [{ ...legacy, status: "unknown", errorCode: "UNAVAILABLE", sealed: vault.seal("{}", reference) }];
    await writeFile(path, JSON.stringify(disk));
    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    await restarted.initialize();
    expect(await restarted.lookup(applied.operationId, auth)).toEqual(applied);
    expect(value.lookup).not.toHaveBeenCalled();
    expect(restarted.list().joined).toEqual([applied.joined]);
    await restarted.dispose();
  });

  it("migrates a legacy Home above the former recovery limit and preserves its original receipts", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("legacy-large-join", invitation, "Guest", auth);
    const leave = await home.leave("legacy-large-leave", joined.joined!.joinId, auth);
    const receipt = await home.lookupAction("legacy-large-leave", auth);
    await home.dispose();
    const path = join(directory, "home.json"), disk = JSON.parse(await readFile(path, "utf8"));
    const { hostServerId, shareId, hostOrigin, endpointPublicKey } = contract.parseTaskShareInvitation(invitation);
    const legacy = { hostServerId, shareId, hostOrigin, endpointPublicKey, shareGeneration: "1", homeDeviceId: auth.deviceId,
      displayName: "X".repeat(128), requestSha256Hex: "a".repeat(64), credentialSha256Hex: "b".repeat(64),
      status: "failed", errorCode: "PERMISSION_DENIED", sealed: vault.seal("{}", "legacy-join") };
    const count = 32_000;
    const intents = Array.from({ length: count }, (_, index) => ({ ...legacy, operationId: `legacy-refusal-${index}`, joinId: `legacy-member-${index}` }));
    const data = JSON.stringify({ ...disk, intents });
    const limit = 16 * 1024 * 1024;
    expect(Buffer.byteLength(data)).toBeGreaterThan(limit);
    await writeFile(path, data);
    const reopened = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    await expect(reopened.initialize()).resolves.toBe(true);
    await expect(reopened.lookup(joined.operationId, auth)).resolves.toEqual({ ...joined, joined: leave });
    await expect(reopened.lookup(`legacy-refusal-${count - 1}`, auth)).resolves.toMatchObject({ status: "failed", errorCode: "PERMISSION_DENIED" });
    expect(() => reopened.join(`legacy-refusal-${count - 1}`, invitation, "Guest", auth)).toThrow(expect.objectContaining({ code: Code.AlreadyExists }));
    await expect(reopened.lookupAction("legacy-large-leave", auth)).resolves.toEqual(receipt);
    await expect(reopened.leave("legacy-large-leave", leave.joinId, auth)).resolves.toEqual(leave);
    const compacted = await readFile(path, "utf8");
    expect(Buffer.byteLength(compacted)).toBeLessThan(limit);
    expect(JSON.parse(compacted).actions).toEqual([]);
    expect(JSON.parse(compacted).intents).toEqual([]);
    expect(JSON.parse(compacted).joined).toEqual([]);
    expect(reopened.list().joined).toEqual([leave]);
    await expect(reopened.snapshot(leave.joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(value.accept).toHaveBeenCalledOnce();
    expect(value.leave).toHaveBeenCalledOnce();
    await reopened.dispose();
  });

  it("loads an oversized legacy active directory and can leave an existing membership", { timeout: 60_000 }, async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const initial = await home.join("kept-join", invitation, "Guest", auth), joined = initial.joined!;
    const originalShare = joined.share!;
    await home.dispose();
    const path = join(directory, "home.json"), disk = JSON.parse(await readFile(path, "utf8"));
    const members = [joined.member!, ...Array.from({ length: 255 }, (_, index) => create(contract.TaskShareMemberSchema,
      { memberId: `legacy-participant-${index}`, memberGeneration: 1n, status: "active", displayName: "X".repeat(128) }))];
    const { endpointPublicKey } = contract.parseTaskShareInvitation(invitation);
    for (let index = 0; index < 360; index++) {
      const joinId = `legacy-active-join-${index}`;
      const share = create(contract.TaskShareSchema, { ...originalShare, shareId: `legacy-share-${index}`, members });
      const membership = create(contract.JoinedTaskShareSchema, { ...joined, joinId, share });
      const credentialReference = `task-sharing-guest:home-server:${joinId}:${share.hostServerId}:${share.shareId}:${share.shareGeneration}:${share.sessionId}:${joined.member!.memberId}:${joined.member!.memberGeneration}:${share.hostOrigin}:${endpointPublicKey}`;
      disk.joined.push({ value: toJsonString(contract.JoinedTaskShareSchema, membership), endpointPublicKey, credentialReference,
        sealed: vault.seal("A".repeat(43), credentialReference) });
    }
    const data = JSON.stringify(disk);
    expect(Buffer.byteLength(data)).toBeGreaterThan(16 * 1024 * 1024);
    await writeFile(path, data);
    const reopened = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    try {
      await expect(reopened.initialize()).resolves.toBe(true);
      await expect(reopened.join("above-admission-limit", invitation, "Guest", auth)).rejects.toMatchObject({ code: Code.ResourceExhausted });
      await expect(reopened.leave("retire-kept-join", joined.joinId, auth)).resolves.toMatchObject({ joinId: joined.joinId, status: "left" });
      expect(value.accept).toHaveBeenCalledOnce();
      expect(value.leave).toHaveBeenCalledOnce();
    } finally { await reopened.dispose(); }
    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    try {
      await expect(restarted.initialize()).resolves.toBe(true);
      expect(restarted.list().joined).toHaveLength(361);
      await expect(restarted.lookup(initial.operationId, auth)).resolves.toMatchObject({ joined: { joinId: joined.joinId, status: "left" } });
    } finally { await restarted.dispose(); }
  });

  it("recovers a lost Join response after restart with the sealed original secret and no second Join", async () => {
    const fixtureValue = fixture(), original = fixtureValue.accept.getMockImplementation()!;
    fixtureValue.accept.mockImplementationOnce(async request => { await original(request); throw new ConnectError("Response lost.", Code.Unavailable); });
    const { home, directory, vault } = await owner(fixtureValue.remote), auth = authority();
    const first = await home.join("join-operation", invitation, "Guest", auth);
    expect(first.status).toBe("unknown"); expect(fixtureValue.accept).toHaveBeenCalledTimes(1);
    const disk = await readFile(join(directory, "home.json"), "utf8");
    expect(disk).not.toContain(invitation); expect(disk).not.toContain("TaskShareGuest "); expect(disk).not.toContain('"secret"');
    expect(JSON.parse(disk).intents[0].endpointPublicKey).toBe(contract.parseTaskShareInvitation(invitation).endpointPublicKey);
    await home.dispose();
    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: (_origin, pin) => {
      expect(pin).toBe(contract.parseTaskShareInvitation(invitation).endpointPublicKey); return fixtureValue.remote;
    } }); await restarted.initialize();
    const recovered = await restarted.lookup("join-operation", auth);
    expect(recovered.status).toBe("joined"); expect(recovered.joined?.member?.memberId).toBe("member-one");
    expect(fixtureValue.accept).toHaveBeenCalledTimes(1); expect(fixtureValue.lookup).toHaveBeenCalledTimes(1);
    expect(restarted.list().joined).toHaveLength(1); await restarted.dispose();
  });
  it("verifies the Host identity before opening any foreign credential", async () => {
    const value = fixture(), { home, vault } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth);
    const openCredential = vi.spyOn(vault, "open");
    value.verify.mockRejectedValueOnce(new ConnectError("Different server.", Code.PermissionDenied));
    await expect(home.snapshot(joined.joined!.joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(openCredential).not.toHaveBeenCalled(); expect(value.snapshot).not.toHaveBeenCalled(); await home.dispose();
  });
  it("quarantines a private route whose endpoint key changed while its sealed credential remained", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    await home.join("join-operation", invitation, "Guest", auth); await home.dispose();
    const path = join(directory, "home.json"), disk = JSON.parse(await readFile(path, "utf8"));
    disk.joined[0].endpointPublicKey = `ed25519:${"b".repeat(64)}`;
    const invalid = JSON.stringify(disk);
    await writeFile(path, invalid);
    const connect = vi.fn(() => value.remote), restored = new TaskSharingHome({ directory, vault, serverId: "home-server", connect });
    try {
      await expect(restored.initialize()).resolves.toBe(false);
      expect(() => restored.list()).toThrow(expect.objectContaining({ code: Code.ResourceExhausted }));
      expect(connect).not.toHaveBeenCalled();
      expect(await readFile(path, "utf8")).toBe(invalid);
    } finally { await restored.dispose(); }
  });
  it("queries an unknown mutation's original Operation rather than dispatching it again", async () => {
    const value = fixture(), { home, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    const bytes = toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, { operationId: "input-operation" }));
    await expect(home.invoke(joinId, contract.TaskShareMethod.SUBMIT_OPERATION, bytes, auth)).rejects.toMatchObject({ code: Code.Unavailable });
    const response = await home.invoke(joinId, contract.TaskShareMethod.SUBMIT_OPERATION, bytes, auth);
    expect(fromBinary(contract.SubmitOperationResponseSchema, response).operation?.operationId).toBe("input-operation");
    expect(value.invoke.mock.calls.map(([request]) => request.method)).toEqual([contract.TaskShareMethod.SUBMIT_OPERATION, contract.TaskShareMethod.GET_OPERATION]);
    const receipts = (await TaskSharingHomeReceipts.open(directory, "home-server", false))!;
    try { expect(receipts.writeDigest(joinId, "input-operation")).toBeUndefined(); }
    finally { receipts.close(); await home.dispose(); }
  });
  it("keeps local mutation recovery records only while the original Host outcome is unconfirmed", async () => {
    const value = fixture(), { home, directory } = await owner(value.remote), auth = authority();
    const { joined } = await home.join("join-operation", invitation, "Guest", auth), joinId = joined!.joinId;
    const submit = (operationId: string) => home.invoke(joinId, contract.TaskShareMethod.SUBMIT_OPERATION,
      toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, { operationId })), auth);
    value.invoke.mockResolvedValueOnce({ responseBytes: toBinary(contract.SubmitOperationResponseSchema,
      create(contract.SubmitOperationResponseSchema, { operation: { operationId: "confirmed-write" } })) });
    await submit("confirmed-write");
    await expect(submit("unconfirmed-write")).rejects.toMatchObject({ code: Code.Unavailable });
    const receipts = (await TaskSharingHomeReceipts.open(directory, "home-server", false))!;
    try {
      expect(receipts.writeDigest(joinId, "confirmed-write")).toBeUndefined();
      expect(receipts.writeDigest(joinId, "unconfirmed-write")).toMatch(/^[a-f0-9]{64}$/u);
      expect(JSON.parse(await readFile(join(directory, "home.json"), "utf8")).writes).toEqual([]);
      const readOriginal = () => home.invoke(joinId, contract.TaskShareMethod.GET_OPERATION,
        toBinary(contract.GetOperationRequestSchema, create(contract.GetOperationRequestSchema, { operationId: "unconfirmed-write" })), auth);
      value.invoke.mockRejectedValueOnce(new ConnectError("No receipt has arrived.", Code.NotFound));
      await expect(readOriginal()).rejects.toMatchObject({ code: Code.NotFound });
      expect(receipts.writeDigest(joinId, "unconfirmed-write")).toMatch(/^[a-f0-9]{64}$/u);
      const response = await readOriginal();
      expect(fromBinary(contract.GetOperationResponseSchema, response).operation?.operationId).toBe("unconfirmed-write");
      expect(receipts.writeDigest(joinId, "unconfirmed-write")).toBeUndefined();
      await expect(submit("pending-at-leave")).rejects.toMatchObject({ code: Code.Unavailable });
      await home.leave("leave-operation", joinId, auth);
      expect(receipts.writeDigest(joinId, "pending-at-leave")).toBeUndefined();
    } finally { receipts.close(); }
    await home.dispose();
  });

  it("migrates a legacy write receipt without dispatching the original mutation again", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("legacy-write-join", invitation, "Guest", auth);
    await home.dispose();
    const path = join(directory, "home.json"), disk = JSON.parse(await readFile(path, "utf8"));
    const operationId = "legacy-write", joinId = joined.joined!.joinId;
    const request = toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema, { operationId }));
    disk.writes = [{ joinId, operationId, requestSha256Hex: createHash("sha256").update(request).digest("hex"), status: "sent" }];
    await writeFile(path, JSON.stringify(disk));
    const reopened = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    try {
      expect(await reopened.initialize()).toBe(true);
      const result = await reopened.invoke(joinId, contract.TaskShareMethod.SUBMIT_OPERATION, request, auth);
      expect(fromBinary(contract.SubmitOperationResponseSchema, result).operation?.operationId).toBe(operationId);
      expect(value.invoke.mock.calls.map(([call]) => call.method)).toEqual([contract.TaskShareMethod.GET_OPERATION]);
      expect(JSON.parse(await readFile(path, "utf8")).writes).toEqual([]);
    } finally { await reopened.dispose(); }
  });

  it("keeps a shared Leave alive for its remaining caller and binds it to the original action", async () => {
    const value = fixture(), { home } = await owner(value.remote), auth = authority();
    const { joined } = await home.join("join-operation", invitation, "Guest", auth), joinId = joined!.joinId;
    const leaving = pause(), finish = pause();
    const leave = value.leave.getMockImplementation()!;
    value.leave.mockImplementationOnce(async () => {
      leaving.resolve();
      await finish.promise;
      return leave();
    });
    const first = new AbortController(), disconnected = home.leave("shared-leave", joinId, authority(first));
    await leaving.promise;
    const current = home.leave("shared-leave", joinId, auth);
    first.abort();
    try {
      await expect(disconnected).rejects.toMatchObject({ name: "AbortError" });
      await expect(home.leave("different-leave", joinId, auth)).rejects.toMatchObject({ code: Code.AlreadyExists });
    } finally { finish.resolve(); }
    await expect(current).resolves.toMatchObject({ status: "left" });
    expect(value.leave).toHaveBeenCalledOnce();
    await home.dispose();
  });

  it("persists a confirmed Leave receipt and accepts the retired member generation without reissuing it", async () => {
    const value = fixture(), { home, directory, vault } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    expect((await home.leave("leave-operation", joinId, auth)).status).toBe("left");
    expect((await home.lookupAction("leave-operation"))?.status).toBe("applied"); await home.dispose();
    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote }); await restarted.initialize();
    expect((await restarted.leave("leave-operation", joinId, auth)).status).toBe("left");
    expect(value.leave).toHaveBeenCalledTimes(1);
    await expect(restarted.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied }); await restarted.dispose();
  });
  it("keeps a valid member after a single forbidden action and an unavailable membership recheck", async () => {
    const value = fixture(), { home } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    value.invoke.mockRejectedValueOnce(new ConnectError("Forbidden action.", Code.PermissionDenied));
    const request = toBinary(contract.GetOperationRequestSchema, create(contract.GetOperationRequestSchema, { operationId: "other-operation" }));
    await expect(home.invoke(joinId, contract.TaskShareMethod.GET_OPERATION, request, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(home.list().joined[0]?.status).toBe("active");
    value.invoke.mockRejectedValueOnce(new ConnectError("Forbidden action.", Code.PermissionDenied));
    value.snapshot.mockRejectedValueOnce(new ConnectError("Network unavailable.", Code.Unavailable));
    await expect(home.invoke(joinId, contract.TaskShareMethod.GET_OPERATION, request, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(home.list().joined[0]?.status).toBe("active");
    await expect(home.snapshot(joinId, auth)).resolves.toBeDefined();
    expect(value.invoke).toHaveBeenCalledTimes(2); await home.dispose();
  });
  it.each(["verification", "read"])("denies a late %s after a concurrent request confirmed membership revocation", async phase => {
    const value = fixture(), { home } = await owner(value.remote), auth = authority();
    const { joined } = await home.join("join-operation", invitation, "Guest", auth), joinId = joined!.joinId;
    const reading = pause(), release = pause(), snapshot = value.snapshot.getMockImplementation()!;
    if (phase === "verification") value.verify.mockImplementationOnce(async () => {
      reading.resolve();
      await release.promise;
      throw new ConnectError("Cancelled", Code.Canceled);
    });
    else value.snapshot.mockImplementationOnce(async () => {
      reading.resolve();
      await release.promise;
      return snapshot();
    });
    const earlier = home.snapshot(joinId, auth);
    try {
      await reading.promise;
      value.snapshot.mockRejectedValue(new ConnectError("Membership removed.", Code.PermissionDenied));
      await expect(home.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(home.list().joined[0]?.status).toBe("revoked");
      release.resolve();
      await expect(earlier).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(home.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(value.snapshot).toHaveBeenCalledTimes(phase === "verification" ? 2 : 3);
    } finally { release.resolve(); await home.dispose(); }
  });
  it("locally leaves confirmed revoked membership without opening its credential or sending a Host mutation", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    value.snapshot.mockRejectedValueOnce(new ConnectError("Membership removed.", Code.PermissionDenied));
    value.snapshot.mockRejectedValueOnce(new ConnectError("Membership removed.", Code.PermissionDenied));
    await expect(home.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(home.list().joined[0]?.status).toBe("revoked");
    const unseal = vi.spyOn(vault, "open"), beforeCalls = value.verify.mock.calls.length;
    expect((await home.leave("leave-revoked", joinId, auth)).status).toBe("left");
    expect(unseal).not.toHaveBeenCalled(); expect(value.verify).toHaveBeenCalledTimes(beforeCalls); expect(value.leave).not.toHaveBeenCalled();
    expect((await home.lookupAction("leave-revoked"))?.status).toBe("applied");
    const disk = JSON.parse(await readFile(join(directory, "home.json"), "utf8"));
    expect(vault.open(disk.joined[0].sealed, disk.joined[0].credentialReference)).toBe("{}"); await home.dispose();
  });
  it("keeps archived revocation if the active directory snapshot cannot be replaced", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-before-revocation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    value.snapshot.mockRejectedValueOnce(new ConnectError("Membership removed.", Code.PermissionDenied));
    value.snapshot.mockImplementationOnce(async () => {
      vi.mocked(rename).mockRejectedValueOnce(new Error("The original directory snapshot remains on disk."));
      throw new ConnectError("Membership removed.", Code.PermissionDenied);
    });
    await expect(home.snapshot(joinId, auth)).rejects.toThrow("The original directory snapshot remains on disk.");
    await home.dispose();

    const reopened = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    try {
      await expect(reopened.initialize()).resolves.toBe(true);
      expect(reopened.list().joined[0]).toMatchObject({ joinId, status: "revoked" });
      await expect(reopened.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(value.snapshot).toHaveBeenCalledTimes(2);
    } finally { await reopened.dispose(); }
  });
  it("keeps the original Leave credential when an older read reports retirement after dispatch", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const { joined } = await home.join("join-before-lost-leave", invitation, "Guest", auth), joinId = joined!.joinId;
    const reading = pause(), release = pause();
    value.snapshot.mockImplementationOnce(async () => {
      reading.resolve();
      await release.promise;
      throw new ConnectError("The member was retired.", Code.Unauthenticated);
    });
    const olderRead = home.snapshot(joinId, auth).then(() => undefined, (error: unknown) => error);
    const leave = value.leave.getMockImplementation()!;
    value.leave.mockImplementationOnce(async () => { await leave(); throw new ConnectError("The reply was lost.", Code.Unavailable); });
    try {
      await reading.promise;
      await expect(home.leave("original-leave", joinId, auth)).rejects.toMatchObject({ code: Code.Unavailable });
    } finally { release.resolve(); }
    expect(await olderRead).toMatchObject({ code: Code.FailedPrecondition });
    await home.dispose();

    const recoverLeave = vi.fn(async (request: { operationId: string }, options: { headers: { authorization: string } }) => {
      expect(request.operationId).toBe("original-leave");
      const credential = options.headers.authorization.slice("TaskShareGuest ".length);
      expect(createHash("sha256").update(credential).digest("hex")).toBe(value.accept.mock.calls[0]![0].credentialSha256Hex);
      return { applied: true };
    });
    Object.assign(value.remote.guest, { getSharedTaskLeaveReceipt: recoverLeave });
    const reopened = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
    try {
      await expect(reopened.initialize()).resolves.toBe(true);
      await expect(reopened.lookupAction("original-leave", auth)).resolves.toMatchObject({ status: "applied", joined: { joinId, status: "left" } });
      expect(recoverLeave).toHaveBeenCalledOnce();
      expect(value.leave).toHaveBeenCalledOnce();
    } finally { await reopened.dispose(); }
  });
  it("can locally close a legacy revoked membership whose original Leave is still unknown", async () => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = (await home.join("legacy-revoked-join", invitation, "Guest", auth)).joined!;
    const { joinId } = joined;
    value.leave.mockRejectedValueOnce(new ConnectError("The original reply is unknown.", Code.Unavailable));
    await expect(home.leave("legacy-unknown-leave", joinId, auth)).rejects.toMatchObject({ code: Code.Unavailable });
    await home.dispose();

    const path = join(directory, "home.json"), disk = JSON.parse(await readFile(path, "utf8"));
    const stored = disk.joined[0];
    stored.value = toJsonString(contract.JoinedTaskShareSchema, create(contract.JoinedTaskShareSchema, { ...joined, status: "revoked" }));
    stored.sealed = vault.seal("{}", stored.credentialReference);
    await writeFile(path, JSON.stringify(disk));
    const connect = vi.fn(() => value.remote), reopened = new TaskSharingHome({ directory, vault, serverId: "home-server", connect });
    try {
      await expect(reopened.initialize()).resolves.toBe(true);
      await expect(reopened.lookupAction("legacy-unknown-leave", auth)).resolves.toMatchObject({ status: "unknown" });
      await expect(reopened.leave("local-close-revoked", joinId, auth)).resolves.toMatchObject({ joinId, status: "left" });
      await expect(reopened.lookupAction("legacy-unknown-leave", auth)).resolves.toMatchObject({ status: "unknown" });
      expect(value.leave).toHaveBeenCalledOnce();
      expect(connect).not.toHaveBeenCalled();
    } finally { await reopened.dispose(); }
  });
  it.each(["response", "home publish"] as const)("recovers an applied Leave after losing the %s", async failure => {
    const value = fixture(), original = value.leave.getMockImplementation()!;
    value.leave.mockImplementationOnce(async () => {
      const accepted = await original();
      const unavailable = new ConnectError("The original Leave outcome was not recorded in Home.", Code.Unavailable);
      if (failure === "response") throw unavailable;
      vi.mocked(rename).mockRejectedValueOnce(unavailable);
      return accepted;
    });
    const getSharedTaskLeaveReceipt = vi.fn(async (request, options) => {
      expect(request.operationId).toBe("leave-lost"); expect(request.scope.memberGeneration).toBe(1n);
      expect(options.headers.authorization.startsWith("TaskShareGuest ")).toBe(true); return { applied: true };
    });
    (value.remote.guest as unknown as { getSharedTaskLeaveReceipt: typeof getSharedTaskLeaveReceipt }).getSharedTaskLeaveReceipt = getSharedTaskLeaveReceipt;
    const { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    await expect(home.leave("leave-lost", joinId, auth)).rejects.toMatchObject({ code: Code.Unavailable });
    await expect(home.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition }); await home.dispose();
    const restarted = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote }); await restarted.initialize();
    expect((await restarted.lookupAction("leave-lost", auth))?.status).toBe("applied");
    expect(restarted.list().joined[0]?.status).toBe("left"); expect(value.leave).toHaveBeenCalledTimes(1);
    expect(getSharedTaskLeaveReceipt).toHaveBeenCalledTimes(1); await restarted.dispose();
  });
  it.each([false, true])("restores the active member after an authenticated, unadmitted Leave (cold: %s)", async cold => {
    const value = fixture(), { home, vault, directory } = await owner(value.remote), auth = authority();
    const joined = await home.join("join-operation", invitation, "Guest", auth), joinId = joined.joined!.joinId;
    const operationId = "leave-not-admitted";
    value.verify.mockRejectedValueOnce(new ConnectError("The Host was unavailable before dispatch.", Code.Unavailable));
    await expect(home.leave(operationId, joinId, auth)).rejects.toMatchObject({ code: Code.Unavailable });
    await expect(home.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    await expect(home.leave("another-leave", joinId, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const getSharedTaskLeaveReceipt = vi.fn(async (request: { operationId: string; scope: { memberId: string; memberGeneration: bigint } },
      options: { headers: { authorization: string } }) => {
      expect(request).toMatchObject({ operationId, scope: { memberId: "member-one", memberGeneration: 1n } });
      const credential = options.headers.authorization.slice("TaskShareGuest ".length);
      expect(createHash("sha256").update(credential).digest("hex")).toBe(value.accept.mock.calls[0]![0].credentialSha256Hex);
      throw new ConnectError("No task leave was admitted with this identity.", Code.NotFound);
    });
    (value.remote.guest as unknown as { getSharedTaskLeaveReceipt: typeof getSharedTaskLeaveReceipt }).getSharedTaskLeaveReceipt = getSharedTaskLeaveReceipt;
    let current = home;
    if (cold) {
      await home.dispose();
      current = new TaskSharingHome({ directory, vault, serverId: "home-server", connect: () => value.remote });
      await current.initialize();
      await current.refreshDirectory(auth);
    } else {
      getSharedTaskLeaveReceipt.mockRejectedValueOnce(new ConnectError("The receipt lookup was unavailable.", Code.Unavailable));
      await expect(current.lookupAction(operationId, auth)).rejects.toMatchObject({ code: Code.Unavailable });
      await expect(current.snapshot(joinId, auth)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }
    expect(await current.lookupAction(operationId, auth)).toMatchObject({ status: "failed", errorCode: "NOT_FOUND", joined: { joinId, status: "active" } });
    expect(getSharedTaskLeaveReceipt).toHaveBeenCalledTimes(cold ? 1 : 2);
    await expect(current.snapshot(joinId, auth)).resolves.toMatchObject({ member: { memberId: "member-one" } });
    const request = toBinary(contract.GetOperationRequestSchema, create(contract.GetOperationRequestSchema, { operationId: "prior-work" }));
    await expect(current.invoke(joinId, contract.TaskShareMethod.GET_OPERATION, request, auth)).resolves.toBeInstanceOf(Uint8Array);
    await expect(current.leave(operationId, joinId, auth)).rejects.toMatchObject({ code: Code.NotFound });
    expect(value.leave).not.toHaveBeenCalled();
    expect((await current.leave("confirmed-second-leave", joinId, auth)).status).toBe("left");
    expect(value.leave).toHaveBeenCalledOnce();
    await current.dispose();
  });
  it("refreshes unopened joined directory metadata, preserves temporary disconnection, and confirms revocation", async () => {
    const value = fixture(), { home } = await owner(value.remote), auth = authority();
    await home.join("join-operation", invitation, "Guest", auth);
    value.snapshot.mockRejectedValueOnce(new ConnectError("Network unavailable.", Code.Unavailable));
    await home.refreshDirectory(auth); expect(home.list().joined[0]?.status).toBe("disconnected");
    const fresh = await value.snapshot(); fresh.state.share!.title = "Renamed task";
    value.snapshot.mockResolvedValueOnce(fresh);
    await home.refreshDirectory(auth);
    expect(home.list().joined[0]).toMatchObject({ status: "active", share: { title: "Renamed task" } });
    value.snapshot.mockRejectedValueOnce(new ConnectError("Member revoked.", Code.Unauthenticated));
    await home.refreshDirectory(auth); expect(home.list().joined[0]?.status).toBe("revoked");
    expect(value.invoke).not.toHaveBeenCalled(); expect(value.leave).not.toHaveBeenCalled(); await home.dispose();
  });
});
