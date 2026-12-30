import { randomUUID } from "node:crypto";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  DevicePeerHostedAgentResultSchema, HostedAgentPeerMethod, TaskControlPeerFailure, TaskControlPeerReceiptSchema,
  TaskControlPeerDeleteSchema, TaskControlPeerMessageSchema, TaskControlPeerCreateSchema, TaskControlPeerModelQuerySchema,
  TaskControlPeerQueueQuerySchema, TaskControlPeerQueuePageSchema, TaskControlPeerQueueActionSchema, TaskControlPeerQueueSteer,
  TaskControlPeerStop_Status as StopStatus,
  TaskControlPeerProjectActionSchema, TaskControlPeerProjectDraftSchema, ForwardTaskReplyRequestSchema, TaskControlPeerMessageReceiptSchema, TaskControlPeerProjectQuerySchema,
  TaskControlPeerForkSchema, TaskControlPeerRewindSchema, TaskControlPeerRequestSchema, type DevicePeerCommand, type TaskControlPeerRequest
} from "@joko/contracts";
import type { ConnectionRecord } from "@joko/store";
import { expect, it, vi } from "vitest";
import type { DevicePeerAuthority, DevicePeerOwner } from "./device-peer-owner.js";
import { historyScopeDigest } from "./history-operation-authority.js";
import { forwardTaskReply, issueTaskReply } from "./task-reply.js";
import { appliedTaskChange, createTaskControlCapture, withTaskControlPeerPort } from "./task-control-peer.js";
import { projectDraftDigest } from "./task-control-projects.js";
import { appliedRuntime, runtimeCommand, runtimePatch, runtimePayload } from "./task-control-runtime.js";
import { reviewPeerRuntimePermission } from "./session-helper-runtime-permission.js";

const controller = { deviceId: "owner", id: "original" } as ConnectionRecord;
const archive = { case: "archived", value: true } as const;
const changed = appliedTaskChange({ title: "remote", working_dir: "/remote" }, archive);

function route() {
  let allowed = true;
  const assertCurrent = () => { if (!allowed) throw new Error("retired"); };
  const capture = vi.fn(() => ({ assertCurrent }));
  const encode = (original: TaskControlPeerRequest) =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original, result: changed }));
  const response = vi.fn(encode);
  const dispatch = vi.fn(async (_authority: unknown, command: { requestId: string; payload: DevicePeerCommand }) => {
    const action = command.payload.action;
    if (action.case !== "invokeHostedAgent" || action.value.method !== HostedAgentPeerMethod.TASK_CONTROL) throw new Error("unexpected method");
    const original = fromBinary(TaskControlPeerRequestSchema, action.value.requestBytes);
    return { outcome: "completed", requestId: command.requestId, value: {
      case: "hostedAgent", value: create(DevicePeerHostedAgentResultSchema, { responseBytes: response(original) })
    } };
  });
  const methods = {
    capture, dispatch, hasActiveRelation: () => allowed, isLocalDesktopRoute: () => false,
    listForCapabilities: () => [{ targetDeviceId: "remote", capabilities: ["task_control"] }]
  };
  return { methods, response, encode, revoke() { allowed = false; },
    open: () => createTaskControlCapture(methods as unknown as DevicePeerOwner)(controller, "remote") };
}

it("validates the original paired project key, artwork proof, settings and ordered access before exposing a result", async () => {
  const f = route(), remote = f.open().project!;
  const request = create(TaskControlPeerProjectActionSchema, { ownerScope: "a".repeat(64), projectKey: "local:C:\\Apps\\Docs",
    action: { case: "readProfile", value: true } });
  for (const projectKey of ["local:relative", "remote:invalid%:/src", "remote:dev:/app/../docs", "other::local:/source"]) {
    await expect(remote.invoke(create(TaskControlPeerProjectActionSchema, { ...request, projectKey }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  }
  expect(f.methods.dispatch).not.toHaveBeenCalled();
  const valid = { settingsVersion: 9, directoriesSupported: true, directories: [{ path: "C:\\Extra", writable: false }] };
  for (const value of [{ ...valid, icon: "https://example.com/image.jpg" }, { ...valid, directories: [{ path: "/docs" }] },
    { ...valid, directoriesSupported: false }, { ...valid, directories: [...valid.directories, ...valid.directories] }]) {
    f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "projectProfile", value }
    })));
    await expect(remote.invoke(request)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: { case: "projectProfile", value: valid }
  })));
  await expect(remote.invoke(request)).resolves.toMatchObject({ case: "projectProfile", value: valid });
  const confirm = create(TaskControlPeerProjectActionSchema, { ...request, action: { case: "confirmArtwork", value: randomUUID() } });
  for (const origin of ["https://a.example/secret", "http://example.org", "https://user@example.com", "https://example.com:4444"]) {
    f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "artworkPrompt", value: { token: randomUUID(), origin } }
    })));
    await expect(remote.invoke(confirm)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: { case: "artwork", value: { source: { case: "local", value: "assets/logo.png" }, png: new Uint8Array([0]) } }
  })));
  await expect(remote.invoke(confirm)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
});

it("admits only a complete paired registration preview and refuses another destination or a claimed restore during cloning", async () => {
  const f = route(), remote = f.open().project!;
  const draft = create(TaskControlPeerProjectDraftSchema, { backendId: "pi", adapterKind: "pi", workingDirectory: "/project",
    repositoryUrl: "https://example.org/source.git", profile: { name: "Docs", directories: { entries: [{ path: "/docs", writable: true }] } } });
  const request = (inputDigest = projectDraftDigest(draft)) => create(TaskControlPeerProjectActionSchema, {
    ownerScope: "a".repeat(64), action: { case: "registration", value: { operationId: "b".repeat(64), inputDigest,
      phase: { case: "preview", value: draft } } }
  });
  await expect(remote.invoke(request("0".repeat(64)))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(remote.invoke(create(TaskControlPeerProjectActionSchema, { ...request(), projectKey: "local:/other" })))
    .rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).not.toHaveBeenCalled();
  const respond = (workingDirectory: string, restore = false) => f.response.mockImplementationOnce(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "registrationReview", value: { token: randomUUID(), backendId: "pi", workingDirectory, restore } }
    })));
  respond("/other");
  await expect(remote.invoke(request())).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  respond("/project", true);
  await expect(remote.invoke(request())).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  respond("/project");
  await expect(remote.invoke(request())).resolves.toMatchObject({ case: "registrationReview", value: { workingDirectory: "/project" } });
});

it("binds queue writes to the original action and rejects malformed edits before dispatch", async () => {
  const f = route(), send = f.open().queueAction!;
  const input = { ownerScope: "a".repeat(64), senderSessionId: "sender", queueItemId: "original" };
  await expect(send("task", create(TaskControlPeerQueueActionSchema, { ...input, action: { case: "stopTurn", value: true } })))
    .rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", create(TaskControlPeerQueueActionSchema, { ...input, action: { case: "update",
    value: { token: "other", message: "private" } } }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).not.toHaveBeenCalled();
  const move = create(TaskControlPeerQueueActionSchema, { ...input, action: { case: "move", value: 4 } });
  const stop = create(TaskControlPeerQueueActionSchema, { ...input, queueItemId: "", action: { case: "stopTurn", value: true } });
  for (const [valid, value] of [
    [true, { status: StopStatus.NO_ACTIVE_TURN }],
    [true, { status: StopStatus.WAITING_FOR_SAFE_POINT, generation: 1n }],
    [true, { status: StopStatus.REQUESTED, generation: 5n }],
    [true, { status: StopStatus.UNCONFIRMED, generation: 2n, reason: "provider-confirmation-timeout" }],
    [false, { status: StopStatus.NO_ACTIVE_TURN, generation: 1n }],
    [false, { status: StopStatus.REQUESTED, generation: 0n }],
    [false, { status: StopStatus.WAITING_FOR_SAFE_POINT }],
    [false, { status: StopStatus.UNCONFIRMED, generation: 1n, reason: "private application detail" }],
    [false, { status: StopStatus.UNSPECIFIED }]
  ] as const) {
    f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "queueResult", value: { applied: { case: "stop", value } } }
    })));
    if (valid) await expect(send("task", stop)).resolves.toMatchObject({ applied: { case: "stop", value } });
    else await expect(send("task", stop)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  for (const applied of [{ case: "position", value: 5 }, { case: "cancelled", value: true }] as const) {
    f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "queueResult", value: { applied } }
    })));
    await expect(send("task", move)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: { case: "queueResult", value: { applied: { case: "position", value: 0 } } }
  })));
  await expect(send("task", move)).resolves.toMatchObject({ applied: { case: "position", value: 0 } });
  const steer = create(TaskControlPeerQueueActionSchema, { ...input, action: { case: "steer", value: true } });
  for (const value of [TaskControlPeerQueueSteer.UNSPECIFIED, 1000 as TaskControlPeerQueueSteer, TaskControlPeerQueueSteer.STEER_UNCERTAIN]) {
    f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "queueResult", value: { applied: { case: "steer", value } } }
    })));
    if (value === TaskControlPeerQueueSteer.STEER_UNCERTAIN) await expect(send("task", steer)).resolves.toMatchObject({ applied: { case: "steer", value } });
    else await expect(send("task", steer)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: { case: "failure", value: TaskControlPeerFailure.MESSAGE_HELD }
  })));
  await expect(send("task", steer)).rejects.toMatchObject({ code: "MESSAGE_HELD" });
  const resume = create(TaskControlPeerQueueActionSchema, { ...input, queueItemId: "", action: { case: "setPaused", value: false } });
  const block = { code: "DISPATCH_UNKNOWN", queueItemId: "original" };
  for (const value of [{ executionPaused: true }, { queuePaused: true }, { queueBlock: { ...block, code: "WORKDIR_MISSING" } },
    { queuePaused: true, queueBlock: block }]) {
    f.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "queueResult", value: { applied: { case: "execution", value } } }
    })));
    if (value.queueBlock === block) await expect(send("task", resume)).resolves.toMatchObject({ applied: { case: "execution", value } });
    else await expect(send("task", resume)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
});

it("captures a single authorized route and checks it on every task even when another route becomes available", async () => {
  const f = route(), remote = f.open();
  await expect(remote.apply("first", archive)).resolves.toMatchObject({ title: "remote", applied: archive });
  expect(f.methods.capture).toHaveBeenCalledWith(controller, expect.objectContaining({ targetDeviceId: "remote" }), ["task_control"]);
  expect(f.methods.dispatch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ capability: "task_control", effectKind: "side_effect" }));
  f.revoke();
  await expect(remote.apply("next", archive)).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(1);
  expect(f.methods.capture).toHaveBeenCalledTimes(1);
});

it("rejects malformed, crossed or revoked deletion requests and unrelated deletion receipts without resending", async () => {
  const f = route(), remote = f.open().deletion!;
  const ownerScope = "a".repeat(64), token = randomUUID();
  const preview = create(TaskControlPeerDeleteSchema, { ownerScope, action: { case: "preview", value: true } });
  const confirm = create(TaskControlPeerDeleteSchema, { ownerScope, action: { case: "confirm", value: token } });
  await expect(remote.preview("task", confirm)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(remote.confirm("task", preview)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(remote.confirm("task", create(TaskControlPeerDeleteSchema,
    { ownerScope, action: { case: "confirm", value: "invalid" } }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(remote.confirm("other::task", confirm)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).not.toHaveBeenCalled();
  f.response.mockImplementation(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: { case: "deletedSessionId", value: "other" }
  })));
  await expect(remote.preview("task", preview)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  await expect(remote.confirm("task", confirm)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  f.revoke();
  await expect(remote.confirm("task", confirm)).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(2);
});

it("keeps the task control envelope bounded and verifies the target before returning a message queue receipt", async () => {
  const f = route(), remote = f.open().message!;
  const base = { ownerScope: "a".repeat(64), senderSessionId: "source", messageDigest: "b".repeat(64) };
  const prepare = create(TaskControlPeerMessageSchema, { ...base, action: { case: "prepare", value: true } });
  const token = randomUUID();
  const send = (message: string) => remote.deliver("target", create(TaskControlPeerMessageSchema,
    { ...base, action: { case: "deliver", value: { token, message } } }));
  await expect(remote.deliver("target", prepare)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("文".repeat(16_384))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).not.toHaveBeenCalled();
  f.response.mockImplementation(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: { case: "queuedMessage", value: { sessionId: "other", queueItemId: "queued", backendId: "pi" } }
  })));
  await expect(send("Deliver once")).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(1);
  const strict = () => remote.deliver("target", create(TaskControlPeerMessageSchema, { ...base,
    delivery: { case: "strictSteer", value: true }, action: { case: "deliver", value: { token, message: "Only this turn" } }
  }));
  const receipt = (steerResult?: TaskControlPeerQueueSteer) => f.response.mockImplementationOnce(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original, result: { case: "queuedMessage", value: {
      sessionId: "target", queueItemId: "original", backendId: "pi", wasActive: true, steerResult
    } } })));
  receipt();
  await expect(strict()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  receipt(TaskControlPeerQueueSteer.NO_ACTIVE_TURN);
  await expect(strict()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  receipt(TaskControlPeerQueueSteer.STEERED);
  await expect(send("Never steer this")).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  receipt(TaskControlPeerQueueSteer.STEERED);
  await expect(strict()).resolves.toMatchObject({ queueItemId: "original", steerResult: TaskControlPeerQueueSteer.STEERED });
});

it("keeps project discovery scoped to one computer, page and visibility selection", async () => {
  const f = route(), remote = f.open();
  const list = (limit = 2) => remote.projects!(create(TaskControlPeerProjectQuerySchema, { limit }));
  await expect(list(501)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).not.toHaveBeenCalled();
  const page = (paths: string[], hidden = false) => f.response.mockImplementation(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original, result: { case: "projects",
      value: { projectsRoot: "/projects", projects: paths.map(path => ({ path, directoryName: "folder", hidden })), total: 3 } } })));
  page(["/folder"], true);
  await expect(list()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  page(["/folder", "/folder"]);
  await expect(list()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  page(["relative"]);
  await expect(list()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  page(["/folder", "/other"]);
  await expect(list(1)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  await expect(list()).resolves.toMatchObject({ total: 3, projects: [{ path: "/folder" }, { path: "/other" }] });
  f.revoke();
  await expect(list()).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(5);
});

it("fences model pages and new task delivery against another source or an invalid selection without resending", async () => {
  const f = route(), remote = f.open();
  const value = { backendId: "pi", providerId: "original", modelId: "selected" };
  const query = create(TaskControlPeerModelQuerySchema, { agent: "pi" });
  const page = (source: string, engine: string) => f.response.mockImplementation(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "models", value: { total: 1, choices: [{ name: "Select", source, engine, selection: { case: "direct", value } }] } }
    })));
  page("private@example.com", "pi");
  await expect(remote.models!(query)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  page("Provider", "codex");
  await expect(remote.models!(query)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  page("Provider", "pi");
  await expect(remote.models!(query)).resolves.toMatchObject({ total: 1, choices: [{ source: "Provider" }] });
  const nonce = randomUUID(), token = randomUUID();
  const base = { ownerScope: "a".repeat(64), senderSessionId: "source", messageDigest: "b".repeat(64) };
  const delivery = create(TaskControlPeerMessageSchema, { ...base, action: { case: "deliver", value: { token, message: "Proceed" } } });
  const task = { nonce, workingDirectory: "/project", selection: { case: "direct" as const, value } };
  const send = () => remote.message!.createTask!("new", create(TaskControlPeerCreateSchema, { task, delivery }));
  await expect(remote.message!.createTask!("new", create(TaskControlPeerCreateSchema, {
    task: { ...task, selection: { case: "groupId", value: "pool" }, speed: { case: "ultrafast", value: false } }, delivery
  }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(3);
  const reply = (providerId: string) => f.response.mockImplementation(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original,
      result: { case: "created", value: { admission: { sessionId: "new", backendId: "pi", queueItemId: "item" },
        providerId, modelId: "selected", speed: { case: "fastMode", value: false } } }
    })));
  reply("other");
  await expect(send()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  reply("original");
  await expect(send()).resolves.toMatchObject({ admission: { sessionId: "new", queueItemId: "item" } });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(5);
  const branch = (useWorktree = true) => remote.message!.createTask!("new", create(TaskControlPeerCreateSchema, {
    task: { ...task, useWorktree, worktreeSource: { case: "baseRef", value: "origin/release" } }, delivery
  }));
  await expect(branch(false)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(5);
  await expect(branch()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  const checkout = (worktreeBaseRef: string, worktreeBaseFetched?: boolean) => f.response.mockImplementation(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original,
      result: { case: "created", value: { admission: { sessionId: "new", backendId: "pi", queueItemId: "item" },
        providerId: "original", modelId: "selected", speed: { case: "fastMode", value: false },
        worktreePath: "/checkout", worktreeBaseRef, ...(worktreeBaseFetched !== undefined && { worktreeBaseFetched }) } }
    })));
  checkout("refs/remotes/origin/other", true);
  await expect(branch()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  checkout("refs/remotes/origin/release");
  await expect(branch()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  checkout("refs/remotes/origin/release", false);
  await expect(branch()).resolves.toMatchObject({ worktreeBaseRef: "refs/remotes/origin/release", worktreeBaseFetched: false });
  const grouped = () => remote.message!.createTask!("new", create(TaskControlPeerCreateSchema, {
    task: { ...task, selection: { case: "groupId", value: "pool" }, effort: "medium", speed: { case: "fastMode", value: true } }, delivery
  }));
  const groupReceipt = (effort: string, fastMode: boolean) => f.response.mockImplementation(original =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, { original,
      result: { case: "created", value: { admission: { sessionId: "new", backendId: "pi", queueItemId: "item" },
        providerId: "original", modelId: "selected", effort, speed: { case: "fastMode", value: fastMode } } }
    })));
  groupReceipt("high", true);
  await expect(grouped()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  groupReceipt("medium", false);
  await expect(grouped()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  groupReceipt("medium", true);
  await expect(grouped()).resolves.toMatchObject({ effort: "medium", speed: { case: "fastMode", value: true } });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(12);
  const preferred = () => remote.message!.createTask!("new", create(TaskControlPeerCreateSchema, {
    task: { ...task, useWorktree: true, worktreeSource: { case: "preferredBase", value: true } }, delivery
  }));
  checkout("refs/heads/local-ahead", true);
  await expect(preferred()).resolves.toMatchObject({ worktreeBaseRef: "refs/heads/local-ahead", worktreeBaseFetched: true });
  checkout("refs/heads/local-ahead", false);
  await expect(preferred()).resolves.toMatchObject({ worktreeBaseRef: "refs/heads/local-ahead", worktreeBaseFetched: false });
  await expect(branch()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  checkout("refs/remotes/origin/release");
  await expect(preferred()).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(16);
  f.revoke();
  await expect(send()).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
  expect(f.methods.dispatch).toHaveBeenCalledTimes(16);
});

it("accepts exactly one prepared reply from the original authenticated agent, task, queue and route", async () => {
  const actor = { id: "agent-connection", deviceId: "peer" } as ConnectionRecord;
  const current = vi.fn();
  const owner = { hasActiveRelation: () => true, hasExplicitInboundGrant: () => true, localDesktopRouteConnectionId: () => controller.id,
    captureBinding: () => ({ identity: { relationRevision: 1n }, assertCurrent: current }) } as unknown as DevicePeerOwner;
  const authority = { controllerDeviceId: controller.deviceId, controllerConnectionId: controller.id,
    identity: { targetDeviceId: actor.deviceId, routeGeneration: 4 }, assertCurrent: current } as unknown as DevicePeerAuthority;
  const accept = vi.fn(async () => create(TaskControlPeerMessageReceiptSchema, {
    sessionId: "original", queueItemId: "new-queue", backendId: "pi"
  }));
  const ticket = issueTaskReply(owner, authority, "review", "original", current, accept)!;
  const message = "A single result.";
  const request = create(ForwardTaskReplyRequestSchema, {
    requestId: randomUUID(), routeGeneration: 4n, senderSessionId: "review", senderQueueItemId: "source-queue",
    targetSessionId: "original", replyToken: ticket.token,
    action: { case: "messageDigest", value: historyScopeDigest(["task-reply.v1", message]) }
  });
  await expect(forwardTaskReply(owner, actor, request, current)).rejects.toThrow();
  ticket.acknowledge("source-queue");
  for (const extra of [{ senderQueueItemId: "different" }, { senderSessionId: "different" }, { targetSessionId: "different" },
    { routeGeneration: 5n }, { replyToken: randomUUID() }]) {
    await expect(forwardTaskReply(owner, actor, { ...request, ...extra }, current)).rejects.toThrow();
  }
  await expect(forwardTaskReply(owner, { ...actor, deviceId: "changed" }, request, current)).rejects.toThrow();
  const prepared = await forwardTaskReply(owner, actor, request, current);
  if (prepared.result.case !== "messageToken") throw new Error("Missing challenge.");
  await expect(forwardTaskReply(owner, actor, request, current)).rejects.toThrow();
  const response = create(ForwardTaskReplyRequestSchema, { ...request, requestId: randomUUID(),
    action: { case: "deliver", value: { $typeName: "joko.v1.TaskControlPeerMessageBody", message, token: prepared.result.value } } });
  await expect(forwardTaskReply(owner, { ...actor, id: "new-connection" }, response, current)).rejects.toThrow();
  expect(accept).not.toHaveBeenCalled();
  const first = forwardTaskReply(owner, actor, response, current);
  await expect(forwardTaskReply(owner, actor, response, current)).rejects.toThrow();
  expect((await first).result).toMatchObject({ case: "queuedMessage", value: { sessionId: "original", replyAvailable: false } });
  expect(accept).toHaveBeenCalledExactlyOnceWith(message, expect.stringMatching(/^peer-message-/u), expect.any(Function));
  expect(issueTaskReply({ ...owner, hasActiveRelation: () => false } as unknown as DevicePeerOwner,
    authority, "review", "original", current, accept)).toBeUndefined();
  expect(issueTaskReply({ ...owner, hasExplicitInboundGrant: () => false } as unknown as DevicePeerOwner,
    authority, "review", "original", current, accept)).toBeUndefined();
  expect(issueTaskReply({ ...owner, captureBinding: () => ({ identity: { relationRevision: 0n } }) } as unknown as DevicePeerOwner,
    authority, "review", "original", current, accept)).toBeUndefined();
});

it("requires a live remote control route, independent of history, generic agent and local desktop rights", () => {
  const f = route();
  f.methods.listForCapabilities = () => [];
  expect(f.open).toThrow(expect.objectContaining({ code: "REMOTE_DEVICE_OFFLINE" }));
  f.methods.listForCapabilities = () => [{ targetDeviceId: "remote", capabilities: ["history_read", "native_agents"] }];
  expect(f.open).toThrow(expect.objectContaining({ code: "REMOTE_UNSUPPORTED" }));
  f.methods.listForCapabilities = () => [{ targetDeviceId: "remote", capabilities: ["task_control"] }];
  f.methods.isLocalDesktopRoute = () => true;
  expect(f.open).toThrow(expect.objectContaining({ code: "REMOTE_UNSUPPORTED" }));
  f.revoke();
  expect(f.open).toThrow(expect.objectContaining({ code: "REMOTE_DISABLED" }));
  expect(f.methods.capture).not.toHaveBeenCalled();
});

it.each(["request", "task", "effect", "intent", "revoke", "lost", "trailing", "rejected"] as const)(
  "never replays a side effect and checks the full typed receipt for %s", async kind => {
    const f = route(), remote = f.open();
    f.response.mockImplementation(original => {
      if (kind === "request") original.requestId = randomUUID();
      if (kind === "task") original.sessionId = "other";
      if (kind === "intent") original.change = { case: "complete", value: true };
      if (kind === "effect") return toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
        original, result: appliedTaskChange({ title: "remote", working_dir: "/remote" }, { case: "archived", value: false })
      }));
      if (kind === "trailing") return new Uint8Array([...f.encode(original), 0x78, 0x01]);
      if (kind === "rejected") return toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
        original, result: { case: "failure", value: TaskControlPeerFailure.PRECONDITION_FAILED }
      }));
      if (kind === "lost") throw new Error("private diagnostic");
      if (kind === "revoke") f.revoke();
      return f.encode(original);
    });
    await expect(remote.apply("first", archive)).rejects.toMatchObject({
      code: kind === "rejected" ? "PRECONDITION_FAILED" : "REMOTE_RESULT_UNKNOWN"
    });
    expect(f.methods.dispatch).toHaveBeenCalledTimes(1);
  });

it("binds queue inspection to the original task, stable page and non-consuming head", async () => {
  const peer = route();
  const read = peer.open().queue!;
  const page = create(TaskControlPeerQueuePageSchema, {
    snapshot: "a".repeat(64), total: 1, stalledHead: "input",
    entries: [{ queueItemId: "input", enqueuedAtMs: 1n, source: "user", contentSummary: "Hello" }],
    runtime: { sessionId: "task", generation: 1n,
      result: { case: "state", value: { turnGeneration: 1n, lastActivityAtMs: 1n, phase: "queued", source: "user", gracefulStopState: "idle" } } }
  });
  const encode = (original: TaskControlPeerRequest, value = page) => toBinary(TaskControlPeerReceiptSchema,
    create(TaskControlPeerReceiptSchema, { original, result: { case: "queue", value } }));
  const query = create(TaskControlPeerQueueQuerySchema);
  peer.response.mockImplementation(original => encode(original));
  await expect(read("task", query)).resolves.toEqual(page);
  for (const change of [
    { stalledHead: "different" }, { total: 2 }, { snapshot: "" },
    { entries: [{ ...page.entries[0]!, consuming: true }] },
    { runtime: { ...page.runtime!, sessionId: "different" } }
  ]) {
    peer.response.mockImplementationOnce(original => encode(original, { ...page, ...change }));
    await expect(read("task", query)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  await expect(read("task", create(TaskControlPeerQueueQuerySchema, { offset: 48, snapshot: "b".repeat(64) })))
    .rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  await expect(read("task", create(TaskControlPeerQueueQuerySchema, { offset: 1 }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  peer.revoke();
  await expect(read("task", query)).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
});

it("binds runtime receipts to the requested task, generation, selection and delivery boundary", async () => {
  const peer = route(), send = peer.open().runtime!;
  const profile = { backendId: "pi", providerId: "source", modelId: "model", effort: "high", fastMode: "ultrafast" as const };
  const write = runtimeCommand(4, profile);
  const applied = appliedRuntime("task", { status: "deferred", effectiveBoundary: "next_send", generation: 5,
    effective: { ...profile, fastMode: false }, pending: { generation: 5, source: "agent", profile } });
  const encode = (original: TaskControlPeerRequest, runtime = applied) => toBinary(TaskControlPeerReceiptSchema,
    create(TaskControlPeerReceiptSchema, { original, result: { case: "runtime", value: runtime } }));
  peer.response.mockImplementation(original => encode(original));
  const result = await send("task", write);
  expect(runtimePayload("remote::task", result)).toMatchObject({ session_id: "remote::task", generation: 5, status: "deferred",
    effective_boundary: "next_send", effective: { fast: false }, pending: { source: "agent", profile: { fast: "ultrafast" } } });
  const read = { case: "readRuntime", value: true } as const;
  await expect(send("task", read)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  for (const patch of [
    { sessionId: "other" }, { generation: 4n, pendingGeneration: 4n }, { pendingGeneration: 3n }, { pending: undefined },
    { pendingSource: "other" }, { pending: { ...applied.pending!, backendId: "other" } },
    { pending: { ...applied.pending!, selection: { ...applied.pending!.selection!, fastMode: true } } },
    { result: { case: "effectiveBoundary" as const, value: "unexpected" } }
  ]) {
    peer.response.mockImplementationOnce(original => encode(original, { ...applied, ...patch }));
    await expect(send("task", write)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  const restore = runtimeCommand(5, { providerId: null, fastMode: false });
  await expect(send("task", runtimeCommand(4, { providerDeviceId: "third" }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(4, { modelGroup: null, fastMode: false }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(4, { modelGroup: "work", modelId: "model" }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(4, { modelGroup: "work" }))).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  peer.response.mockImplementationOnce(original => encode(original, { ...applied, modelGroupId: "work" }));
  await expect(send("task", runtimeCommand(4, { modelGroup: "work", effort: "high" }))).resolves.toMatchObject({ modelGroupId: "work" });
  peer.response.mockImplementationOnce(original => encode(original, { ...applied, detached: true,
    result: { case: "effectiveBoundary", value: "immediate" } }));
  await expect(send("task", runtimeCommand(5, { modelGroup: null }))).resolves.toMatchObject({ detached: true, generation: 5n });
  expect(restore.case === "setRuntime" && runtimePatch(restore.value)).toEqual({ providerId: null, fastMode: false });
  const dispatches = peer.methods.dispatch.mock.calls.length;
  await expect(send("task", { case: "readRuntime", value: false })).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(1, {}))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(-1, { fastMode: false }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(1, { backendId: "third::pi" }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("task", runtimeCommand(1, { effort: "invented" }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  const port = new AbortController();
  const origin = { route: port.signal, signal: new AbortController().signal, serverId: "home", controllerDeviceId: "desktop" };
  const patch = { permissionMode: "auto" as const, modelGroup: "review", fastMode: true };
  const review = (token?: string) => reviewPeerRuntimePermission(origin, "task", 4, patch, "proof", token);
  const token = review()!;
  expect(() => reviewPeerRuntimePermission(origin, "task", 4, { ...patch, fastMode: false }, "proof", token)).toThrow();
  expect(() => reviewPeerRuntimePermission({ ...origin, route: new AbortController().signal }, "task", 4, patch, "proof", token)).toThrow();
  expect(review(token)).toBeUndefined();
  expect(() => review(token)).toThrow();
  const stale = review()!;
  expect(() => reviewPeerRuntimePermission(origin, "task", 4, patch, "replaced", stale)).toThrow();
  expect(() => review(stale)).toThrow();
  const disconnected = review()!;
  port.abort();
  expect(() => review(disconnected)).toThrow();
  await expect(send("task", runtimeCommand(4, { permissionMode: "auto" }, "forged"))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(send("next::task", write)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  peer.revoke();
  await expect(send("task", write)).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
  expect(peer.methods.dispatch).toHaveBeenCalledTimes(dispatches);
});

it("binds a fork and its lookup to the original message, request, model, route and authenticated controller", async () => {
  const peer = route();
  const value = create(TaskControlPeerForkSchema, { forkId: randomUUID(), eventId: "user", ownerScope: "a".repeat(64),
    target: { agentKind: "pi", model: "selected", speed: { case: "fastMode", value: false } } });
  const fork = peer.open().fork!;
  const receipt = (original: TaskControlPeerRequest, sessionId = "child", historyHandoff = true) =>
    toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { case: "forked", value: { sessionId, historyHandoff } }
    }));
  peer.response.mockImplementation(original => receipt(original));
  await expect(fork("source", value)).resolves.toMatchObject({ sessionId: "child", historyHandoff: true });
  const lookup = create(TaskControlPeerForkSchema, { ...value, checkResult: true });
  await expect(fork("source", lookup)).resolves.toMatchObject({ sessionId: "child" });
  const [first, second] = peer.response.mock.calls;
  expect(first![0].requestId).not.toBe(second![0].requestId);
  expect(second![0].change).toEqual({ case: "fork", value: lookup });
  for (const altered of [
    (original: TaskControlPeerRequest) => receipt(original, "source"),
    (original: TaskControlPeerRequest) => receipt(original, "other::child"),
    (original: TaskControlPeerRequest) => receipt(original, "child", false),
    (original: TaskControlPeerRequest) => receipt(create(TaskControlPeerRequestSchema, { ...original, change: first![0].change }))
  ]) {
    peer.response.mockImplementationOnce(altered);
    await expect(fork("source", lookup)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  await expect(fork("other::source", value)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(fork("source", create(TaskControlPeerForkSchema, { ...value, eventId: "" }))).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(peer.methods.dispatch).toHaveBeenCalledTimes(6);
  peer.revoke();
  await expect(fork("source", value)).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
});

it("binds both rewind phases to the original arguments, validates the stop and file receipts and never changes route", async () => {
  const peer = route();
  const review = peer.open().rewind!;
  const token = randomUUID(), id = "target";
  const request = create(TaskControlPeerRewindSchema, { ownerScope: "a".repeat(64), eventId: "prompt", restoreFiles: true,
    action: { case: "preview", value: true } });
  const confirm = create(TaskControlPeerRewindSchema, { ...request, action: { case: "confirm", value: token } });
  const preview = { case: "rewindPreview" as const, value: { token, emittedAtMs: 2000n, title: "title", fileCount: 2 } };
  const applied = { case: "rewound" as const, value: { sessionId: id, filesRestored: 2 } };
  peer.response.mockImplementation(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
    original, result: original.change.case === "rewind" && original.change.value.action.case === "preview" ? preview : applied
  })));
  await expect(review.preview(id, request)).resolves.toMatchObject(preview.value);
  await expect(review.confirm(id, confirm)).resolves.toMatchObject(applied.value);
  expect(peer.methods.capture).toHaveBeenCalledOnce();
  for (const bad of [confirm, create(TaskControlPeerRewindSchema, { ...request, restoreFiles: undefined }),
    create(TaskControlPeerRewindSchema, { ...request, action: { case: "preview", value: false } })]) {
    await expect(review.preview(id, bad)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  }
  await expect(review.confirm(id, request)).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(peer.methods.dispatch).toHaveBeenCalledTimes(2);
  for (const value of [{ ...preview.value, token: "invalid" }, { ...preview.value, stop: true }, { ...preview.value, fileCount: undefined }]) {
    peer.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { ...preview, value }
    })));
    await expect(review.preview(id, request)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  for (const value of [{ ...applied.value, sessionId: "other" }, { ...applied.value, stopped: true }]) {
    peer.response.mockImplementationOnce(original => toBinary(TaskControlPeerReceiptSchema, create(TaskControlPeerReceiptSchema, {
      original, result: { ...applied, value }
    })));
    await expect(review.confirm(id, confirm)).rejects.toMatchObject({ code: "REMOTE_RESULT_UNKNOWN" });
  }
  peer.revoke();
  expect(() => review.assertCurrent()).toThrow(expect.objectContaining({ code: "REMOTE_ACCESS_REVOKED" }));
  await expect(review.confirm(id, confirm)).rejects.toMatchObject({ code: "REMOTE_ACCESS_REVOKED" });
  expect(peer.methods.dispatch).toHaveBeenCalledTimes(7);
});

it("binds the write to the authenticated controller and retires a delayed result with the receiving port", async () => {
  const base = { invoke: vi.fn(), retire: vi.fn() };
  const owner = vi.fn(), capture = vi.fn(() => owner);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => { await wait; return changed; });
  const port = withTaskControlPeerPort(base, execute, capture);
  const command = (sessionId: string, change: TaskControlPeerRequest["change"] = archive) =>
    port.invoke(HostedAgentPeerMethod.TASK_CONTROL, toBinary(TaskControlPeerRequestSchema, create(TaskControlPeerRequestSchema, {
      sessionId, change, requestId: randomUUID()
    })), new AbortController().signal, { controllerDeviceId: "source" });
  await expect(command("target::other")).rejects.toMatchObject({ code: "INVALID_ARGS" });
  await expect(command("task", { case: "complete", value: false })).rejects.toMatchObject({ code: "INVALID_ARGS" });
  expect(execute).not.toHaveBeenCalled();
  const attempt = command("task");
  expect(capture).toHaveBeenCalledWith("source");
  expect(owner).toHaveBeenCalled();
  expect(execute).toHaveBeenCalledTimes(1);
  await port.retire();
  release();
  await expect(attempt).rejects.toThrow();
  await expect(command("later")).rejects.toThrow();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(base.invoke).not.toHaveBeenCalled();
  expect(base.retire).toHaveBeenCalledTimes(1);
});
