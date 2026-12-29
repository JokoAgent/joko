import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { DevicePeerRouteIdentitySchema, RemoteDesktopStartMode, StartRemoteDesktopRequestSchema, StartRemoteDesktopResponseSchema } from "@joko/contracts";
import { CollaborationGoalStatus, CollaborationSessionRole, ListCollaborationGoalsRequestSchema, ListCollaborationGoalsResponseSchema } from "@joko/contracts";
import { SuggestSessionTitleRequestSchema, SuggestSessionTitleResponseSchema, SessionTitleSuggestionStatus } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { mobileNetwork, type PairedCredential } from "./network";
import { mobileNetworkFixtureEndpointPublicKey } from "./test/mobile-network-transport";

vi.mock("@joko/connection-transport", async importOriginal => {
  const { controlledMobileConnectionTransport } = await import("./test/mobile-network-transport");
  return controlledMobileConnectionTransport(await importOriginal<typeof import("@joko/connection-transport")>());
});

const credential: PairedCredential = { endpointPublicKey: mobileNetworkFixtureEndpointPublicKey, profileId: "profile", origin: "https://node.example", serverId: "server", connectionId: "connection",
  deviceId: "phone", displayName: "Phone", authKey: "header-fixture-key" };
afterEach(() => vi.restoreAllMocks());
it("requires the private input window receipt even when the host display differs", async () => {
  const peer = create(DevicePeerRouteIdentitySchema, { targetDeviceId: "mac", relationId: "pair", routeGeneration: 8n,
    relationRevision: { value: 1n, etag: "relation" }, targetDeviceRevision: { value: 3n, etag: "host" } });
  const reply = create(StartRemoteDesktopResponseSchema, { peer, lease: { leaseId: "lease", inputHandoffRequestId: "request",
    display: { displayId: "second", width: 900, height: 500 }, window: { app: "Task" }, controlGeneration: 2n } });
  const calls: (string | undefined)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe("/joko.v1.RemoteDesktopService/StartRemoteDesktop");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
    const request = fromBinary(StartRemoteDesktopRequestSchema, new Uint8Array(init!.body as Uint8Array));
    expect(request.peer).toEqual(peer);
    calls.push(request.inputHandoffRequestId);
    return new Response(toBinary(StartRemoteDesktopResponseSchema, reply), { headers: { "content-type": "application/proto" } });
  });
  const start = (id?: string) => mobileNetwork.startRemoteDesktop!(credential, peer, "first", RemoteDesktopStartMode.NEW, undefined, true, id);
  expect((await start("request")).window?.app).toBe("Task");
  reply.lease!.display!.displayId = "first";
  await expect(start()).rejects.toThrow();
  await expect(start("other")).rejects.toThrow();
  reply.lease!.window = undefined;
  await expect(start("request")).rejects.toThrow();
  reply.lease!.inputHandoffRequestId = undefined;
  await expect(start("request")).rejects.toThrow();
  expect((await start()).display?.displayId).toBe("first");
  expect(calls).toEqual(["request", undefined, "other", "request", "request", undefined]);
});

it("suggests only through the authenticated generated session contract and preserves non-success statuses", async () => {
  let response = create(SuggestSessionTitleResponseSchema, { title: "Draft only", status: SessionTitleSuggestionStatus.OK });
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe("/joko.v1.SessionService/SuggestSessionTitle");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
    expect(fromBinary(SuggestSessionTitleRequestSchema, new Uint8Array(init!.body as Uint8Array))).toMatchObject({ sessionId: "task" });
    return new Response(toBinary(SuggestSessionTitleResponseSchema, response), { headers: { "content-type": "application/proto" } });
  });
  expect(await mobileNetwork.suggestSessionTitle(credential, "task")).toMatchObject({ title: "Draft only", status: SessionTitleSuggestionStatus.OK });
  response = create(SuggestSessionTitleResponseSchema, { status: SessionTitleSuggestionStatus.NO_MATERIAL });
  expect(await mobileNetwork.suggestSessionTitle(credential, "task")).toMatchObject({ title: "", status: SessionTitleSuggestionStatus.NO_MATERIAL });
  const controller = new AbortController(); controller.abort();
  await expect(mobileNetwork.suggestSessionTitle(credential, "task", controller.signal)).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it("reads exact authenticated generated task access, including archived worker membership and lead presentation", async () => {
  let response = create(ListCollaborationGoalsResponseSchema);
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe("/joko.v1.CollaborationService/ListCollaborationGoals");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${credential.authKey}`);
    expect(new Headers(init?.headers).get("connect-timeout-ms")).toBe("12000");
    expect(fromBinary(ListCollaborationGoalsRequestSchema, new Uint8Array(init!.body as Uint8Array)))
      .toMatchObject({ sessionId: "task", includeArchived: true });
    return new Response(toBinary(ListCollaborationGoalsResponseSchema, response), { headers: { "content-type": "application/proto" } });
  });
  expect(await mobileNetwork.readTaskHeaderRole(credential, "task")).toBe("ordinary");
  response = create(ListCollaborationGoalsResponseSchema, { access: [{ goal: { goalId: "goal", leadSessionId: "task" }, role: CollaborationSessionRole.LEAD }] });
  expect(await mobileNetwork.readTaskHeaderRole(credential, "task")).toBe("lead");
  response = create(ListCollaborationGoalsResponseSchema, { access: [{ goal: { goalId: "goal", leadSessionId: "lead", status: CollaborationGoalStatus.ARCHIVED },
    role: CollaborationSessionRole.WORKER, workerId: "member" }] });
  expect(await mobileNetwork.readTaskHeaderRole(credential, "task")).toBe("worker"); expect(fetcher).toHaveBeenCalledTimes(3);
});
it("rejects foreign, ambiguous and untyped task access and cancels before dispatch", async () => {
  let response = create(ListCollaborationGoalsResponseSchema);
  const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(toBinary(ListCollaborationGoalsResponseSchema, response), { headers: { "content-type": "application/proto" } }));
  const controller = new AbortController(); controller.abort();
  await expect(mobileNetwork.readTaskHeaderRole(credential, "task", controller.signal)).rejects.toThrow(); expect(fetcher).not.toHaveBeenCalled();
  for (const access of [
    [{ goal: { goalId: "goal", leadSessionId: "other" }, role: CollaborationSessionRole.LEAD }],
    [{ goal: { goalId: "goal", leadSessionId: "task" }, role: CollaborationSessionRole.WORKER, workerId: "member" }],
    [{ goal: { goalId: "goal", leadSessionId: "task" }, role: CollaborationSessionRole.UNSPECIFIED }],
    [{ goal: { goalId: "lead-goal", leadSessionId: "task" }, role: CollaborationSessionRole.LEAD },
      { goal: { goalId: "worker-goal", leadSessionId: "lead" }, role: CollaborationSessionRole.WORKER, workerId: "member" }],
    ["one", "two"].map(goalId => ({ goal: { goalId, leadSessionId: "lead" }, role: CollaborationSessionRole.WORKER, workerId: "member" }))
  ]) {
    response = create(ListCollaborationGoalsResponseSchema, { access });
    await expect(mobileNetwork.readTaskHeaderRole(credential, "task")).rejects.toThrow("task header access");
  }
});
