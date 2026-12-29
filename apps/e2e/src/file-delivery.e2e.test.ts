import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import * as contract from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { OrchestratorE2eFixture, waitFor } from "./fixture.js";
import { createSessionMutation, queueRunIdFrom, sendInputMutation, sessionIdFrom, submit } from "./operations.js";
import { REAL_PI_MODEL_ID, REAL_PI_PROVIDER_ID, RealPiSystemFixture } from "./real-pi-fixture.js";

interface ReceivedFile {
  readonly source: { kind: string; artifactId?: string; runId?: string };
  readonly title: string;
  readonly previewKind?: string;
}

async function mobileRecipient(home: OrchestratorE2eFixture) {
  vi.stubGlobal("window", { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
  const [{ MobileClient }, { mobileNetwork }, { createMobileStorage }, { timelineRows }] = await Promise.all([
    import(new URL("../../mobile/src/mobile-client.ts", import.meta.url).href),
    import(new URL("../../mobile/src/network.ts", import.meta.url).href),
    import(new URL("../../mobile/src/connection-storage.ts", import.meta.url).href),
    vi.importActual<{ timelineRows(events: readonly contract.Event[]): readonly { artifacts?: readonly ReceivedFile[] }[] }>(
      "../../mobile/src/timeline.js")
  ]);
  const driver = () => {
    const values = new Map<string, string>();
    return {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); },
      getAllKeys: async () => [...values.keys()]
    };
  };
  const downloadAtHome = vi.fn(mobileNetwork.downloadBlob);
  const phone = new MobileClient({ ...mobileNetwork, downloadBlob: downloadAtHome },
    createMobileStorage(driver(), { ...driver(), isAvailable: async () => true }), { scan: async () => [] }, randomUUID, "android");
  try {
    await phone.start();
    const challenge = await phone.requestPairing(home.baseUrl, "File recipient");
    await phone.pair(home.baseUrl, home.pairingCode(challenge), "File recipient");
    const files = () => timelineRows(phone.state.detail?.timeline ?? []).flatMap(row => row.artifacts ?? [])
      .filter(file => file.source.kind === "artifactProduced");
    return { phone, files, downloadAtHome };
  } catch (error) {
    phone.dispose();
    throw error;
  }
}

it("delivers immutable file cards from native Pi only to the original task and its active members", { timeout: 120_000 }, async () => {
  const sharing = (baseUrl: string, key: string) => createClient(contract.TaskSharingService, createConnectTransport({
    baseUrl, httpVersion: "1.1", useBinaryFormat: true,
    interceptors: [next => request => { request.header.set("authorization", "Bearer " + key); return next(request); }]
  }));
  let next: { path: string; title?: string }[] | undefined;
  const host = await RealPiSystemFixture.start({ enableInternalServer: true, taskSharing: true, providerResponder: ({ request }) => {
    if (!next) return { kind: "text", text: "The file tool returned." };
    const files = next;
    next = undefined;
    const definitions = request.body["tools"] as readonly { function?: { name?: string } }[];
    expect(definitions.map(item => item.function?.name)).toContain("deliver_files");
    return { kind: "tool", name: "deliver_files", arguments: { files } };
  } });
  let home: OrchestratorE2eFixture | undefined;
  let recipient: Awaited<ReturnType<typeof mobileRecipient>> | undefined;
  try {
    home = await OrchestratorE2eFixture.start({ taskSharing: true, serverId: "file-visitor" });
    const owner = await host.pair(), visitor = await home.pair();
    const ownerApi = sharing(host.baseUrl, owner.authKey), visitorApi = sharing(home.baseUrl, visitor.authKey);
    const { store } = host.application, targetId = "workspace-real-pi";
    const target = store.getTarget(targetId);
    store.upsertTarget({ ...target.descriptor, trusted: true }, target.metadata);
    const task = async () => sessionIdFrom(await submit(owner.clients.operation, owner.connectionId, createSessionMutation({
      targetId, backendId: "pi", providerId: REAL_PI_PROVIDER_ID, modelId: REAL_PI_MODEL_ID,
      permissionMode: contract.PermissionMode.BYPASS_PERMISSIONS
    })));
    const sessionId = await task();
    const share = (await ownerApi.createTaskShare({ operationId: randomUUID(), sessionId })).share!;
    const invitation = (await ownerApi.createTaskShareInvitation({ operationId: randomUUID(), shareId: share.shareId })).invitation;
    const joined = (await visitorApi.joinTaskShare({ operationId: randomUUID(), invitation, displayName: "Reader" })).intent!.joined!;
    const { joinId } = joined;
    const before = (await visitorApi.getJoinedTaskSnapshot({ joinId })).state!.snapshot!;
    const file = join(host.workspaceDirectory, "grade report.txt");
    await writeFile(file, "The original report");
    await writeFile(join(host.workspaceDirectory, ".env"), "Do not attach");
    const run = async (session: string, files: NonNullable<typeof next>, guest = false) => {
      next = files;
      const mutation = sendInputMutation(session, BigInt(store.getSession(session).descriptor.binding.generation), "Deliver these files");
      const method = contract.TaskShareMethod.SUBMIT_OPERATION;
      const operation = guest ? fromBinary(contract.SubmitOperationResponseSchema, (await visitorApi.invokeJoinedTask({ joinId, method,
        requestBytes: toBinary(contract.SubmitOperationRequestSchema, create(contract.SubmitOperationRequestSchema,
          { operationId: randomUUID(), mutation })) })).responseBytes).operation!
        : await submit(owner.clients.operation, owner.connectionId, mutation);
      const runId = queueRunIdFrom(operation);
      const finished = await waitFor(async () => store.getRun(runId).descriptor,
        row => row.state === "completed" || row.state === "failed", "the file delivery turn", 30000);
      expect(finished.state, finished.error?.message).toBe("completed");
      const events = store.listEvents({ sessionId: session }).filter(event => event.runId === runId);
      const result = events.find(event => event.payload.type === "tool_result" && event.payload.name === "deliver_files")?.payload;
      if (result?.type !== "tool_result") throw new Error("Missing native deliver_files result.");
      const cards = events.flatMap(event => event.payload.type === "artifact" && event.metadata?.namespace === "joko.file_delivery" ? [event.payload.artifact] : []);
      return { result, cards, runId };
    };
    const sent = await run(sessionId, [{ path: "grade report.txt", title: "成绩单" }, { path: file, title: "Duplicate" }]);
    expect(sent.result.isError, sent.result.output).toBe(false);
    expect(sent.cards).toHaveLength(1);
    expect(JSON.parse(sent.result.output)).toMatchObject({ ok: true, files: [{ name: "grade report.txt", title: "成绩单" }] });
    expect(sent.result.output).not.toContain(host.workspaceDirectory);
    const events = (await visitorApi.readJoinedTaskEvents({ joinId, after: before.resumeCursor })).batch!.events;
    const cards = events.flatMap(event => event.payload?.kind.case === "artifactProduced" ? [event.payload.kind.value.artifact] : []);
    expect(cards).toMatchObject([{ title: "成绩单", runId: sent.runId, sessionId, blob: { fileName: "grade report.txt", blobId: sent.cards[0]!.id } }]);
    const read = async (blobId: string) => Buffer.from((await visitorApi.transferJoinedTaskAttachment({ joinId,
      transfer: { action: { case: "read", value: { blobId, offset: 0n, maximumBytes: 256 } } } })).result!.data).toString();
    await writeFile(file, "Replacement");
    expect(await read(sent.cards[0]!.id)).toBe("The original report");
    recipient = await mobileRecipient(home);
    const { phone, files, downloadAtHome } = recipient;
    await phone.openJoinedTask(joined);
    expect(phone.state.status, phone.state.error).toBe("connected");
    const received = files();
    expect(received).toMatchObject([{ title: "成绩单", previewKind: "text",
      source: { artifactId: cards[0]!.artifactId, runId: sent.runId } }]);
    await phone.previewTimelineArtifact(received[0]!);
    expect(phone.state.timelinePreview).toMatchObject({ kind: "text", title: "成绩单",
      fileName: "grade report.txt", text: "The original report" });
    expect(downloadAtHome).not.toHaveBeenCalled();
    const guest = await run(sessionId, [{ path: "grade report.txt" }], true);
    expect(guest.result.isError, guest.result.output).toBe(false);
    expect(await read(guest.cards[0]!.id)).toBe("Replacement");
    const denied = await run(sessionId, [{ path: "grade report.txt" }, { path: ".env" }]);
    expect(denied.result.isError).toBe(true);
    expect(denied.cards).toEqual([]);
    const other = await run(await task(), [{ path: "grade report.txt" }]);
    expect(other.result.isError, other.result.output).toBe(false);
    await expect(read(other.cards[0]!.id)).rejects.toMatchObject({ code: Code.PermissionDenied });
    const updated = await waitFor(async () => files(), rows => rows.some(row => row.source.runId === guest.runId),
      "the guest's own file in the same mobile task");
    expect(updated).toHaveLength(2);
    expect(phone.state.timelinePreview).toMatchObject({ kind: "text", text: "The original report" });
    await phone.previewTimelineArtifact(updated.find(row => row.source.runId === guest.runId)!);
    expect(phone.state.timelinePreview).toMatchObject({ kind: "text", text: "Replacement" });
    await ownerApi.removeTaskShareMember({ operationId: randomUUID(), shareId: share.shareId,
      memberId: joined.member!.memberId, memberGeneration: joined.member!.memberGeneration });
    await expect(read(sent.cards[0]!.id)).rejects.toMatchObject({ code: Code.PermissionDenied });
    await waitFor(async () => phone.state.status, status => status === "offline", "mobile share revocation");
    expect(phone.state.detail).toBeUndefined();
    expect(phone.state.timelinePreview).toBeUndefined();
    await expect(phone.previewTimelineArtifact(received[0]!)).rejects.toThrow();
    expect(downloadAtHome).not.toHaveBeenCalled();
  } finally {
    recipient?.phone.dispose();
    vi.unstubAllGlobals();
    try { await home?.close(); } finally { await host.close({ removeRoot: true }); }
  }
});
