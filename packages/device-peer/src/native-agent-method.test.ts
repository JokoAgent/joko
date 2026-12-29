import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { clone, create, toBinary } from "@bufbuild/protobuf";
import { TaskControlPeerRequestSchema, DevicePeerCommandSchema, DevicePeerCapabilityKind, DevicePeerEffectKind, DevicePeerFailureCode, DevicePeerResponsePhase, HostedAgentPeerMethod } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { NodeDevicePeerAgentExecutor, type NodeDevicePeerAgentEmission } from "./node-agent-executor.js";

const command = (method: HostedAgentPeerMethod, effect: DevicePeerEffectKind) => create(DevicePeerCommandSchema, {
  capability: DevicePeerCapabilityKind.NATIVE_AGENTS, effect, controllerDeviceId: "authenticated-controller",
  action: { case: "invokeHostedAgent", value: { method, requestBytes: new Uint8Array() } }
});
it.each([
  [HostedAgentPeerMethod.PROVIDER_SETTINGS_REVIEW, DevicePeerEffectKind.READ_ONLY],
  [HostedAgentPeerMethod.PROVIDER_SETTINGS_APPLY, DevicePeerEffectKind.SIDE_EFFECT]
] as const)("isolates Provider settings method %i from member access and ordinary calls", async (method, effect) => {
  const root = await mkdtemp(join(tmpdir(), "joko-settings-route-")), invoke = vi.fn(async () => new Uint8Array());
  const make = (supportsProviderSettingsManage: boolean) => new NodeDevicePeerAgentExecutor({
    recentDirectoriesPath: join(root, String(supportsProviderSettingsManage)),
    nativeAgents: { invoke, retire: async () => {}, supportsProviderScriptRead: true, supportsProviderShareManage: true, supportsProviderSettingsManage }
  });
  const members = make(false), settings = make(true);
  try {
    const request = command(method, effect), signal = new AbortController().signal, emit = vi.fn();
    for (const capability of [DevicePeerCapabilityKind.NATIVE_AGENTS, DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ,
      DevicePeerCapabilityKind.PROVIDER_SHARE_MANAGE]) {
      request.capability = capability;
      await expect(settings.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    }
    request.capability = DevicePeerCapabilityKind.PROVIDER_SETTINGS_MANAGE;
    await expect(members.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.CAPABILITY_UNAVAILABLE });
    const wrong = effect === DevicePeerEffectKind.READ_ONLY ? DevicePeerEffectKind.SIDE_EFFECT : DevicePeerEffectKind.READ_ONLY;
    await expect(settings.execute({ ...request, effect: wrong }, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    const oversized = clone(DevicePeerCommandSchema, request);
    if (oversized.action.case !== "invokeHostedAgent") throw new Error("Missing agent.");
    oversized.action.value.requestBytes = new Uint8Array(256 * 1024 + 1);
    await expect(settings.execute(oversized, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled();
    await settings.execute(request, signal, emit);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(method, new Uint8Array(), expect.any(AbortSignal),
      { controllerDeviceId: "authenticated-controller" });
  } finally { await members.retire(); await settings.retire(); await rm(root, { recursive: true, force: true }); }
});
it("requires a distinct owner side effect for share changes, including on a Provider script reader", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-provider-change-")), invoke = vi.fn(async () => new Uint8Array());
  const make = (supportsProviderShareManage: boolean) => new NodeDevicePeerAgentExecutor({
    recentDirectoriesPath: join(root, String(supportsProviderShareManage)),
    nativeAgents: { invoke, retire: async () => {}, supportsProviderScriptRead: true, supportsProviderShareManage }
  });
  const reader = make(false), owner = make(true);
  try {
    const signal = new AbortController().signal, emit = vi.fn();
    const request = command(HostedAgentPeerMethod.PROVIDER_SHARE_MANAGE, DevicePeerEffectKind.SIDE_EFFECT);
    for (const capability of [DevicePeerCapabilityKind.NATIVE_AGENTS, DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ]) {
      request.capability = capability;
      await expect(owner.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    }
    request.capability = DevicePeerCapabilityKind.PROVIDER_SHARE_MANAGE;
    await expect(reader.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.CAPABILITY_UNAVAILABLE });
    await expect(owner.execute({ ...request, effect: DevicePeerEffectKind.READ_ONLY }, signal, emit))
      .rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    const large = clone(DevicePeerCommandSchema, request);
    if (large.action.case !== "invokeHostedAgent") throw new Error("Missing agent.");
    large.action.value.requestBytes = new Uint8Array(256 * 1024 + 1);
    await expect(owner.execute(large, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled();
    await owner.execute(request, signal, emit);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(HostedAgentPeerMethod.PROVIDER_SHARE_MANAGE, new Uint8Array(), expect.any(AbortSignal),
      { controllerDeviceId: "authenticated-controller" });
  } finally { await reader.retire(); await owner.retire(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true }); }
});
it("refuses task mutations on a history or generic agent grant and requires the side-effect channel", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-task-peer-")), invoke = vi.fn(async () => new Uint8Array()), retire = async () => {};
  const make = (supportsTaskControl: boolean) => new NodeDevicePeerAgentExecutor({
    recentDirectoriesPath: join(root, String(supportsTaskControl)), nativeAgents: { invoke, retire, supportsHistoryRead: true, supportsTaskControl }
  });
  const reader = make(false), controller = make(true);
  try {
    const signal = new AbortController().signal, emit = vi.fn();
    const request = command(HostedAgentPeerMethod.TASK_CONTROL, DevicePeerEffectKind.SIDE_EFFECT);
    for (const capability of [DevicePeerCapabilityKind.NATIVE_AGENTS, DevicePeerCapabilityKind.HISTORY_READ]) {
      request.capability = capability;
      await expect(controller.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    }
    request.capability = DevicePeerCapabilityKind.TASK_CONTROL;
    await expect(reader.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.CAPABILITY_UNAVAILABLE });
    request.effect = DevicePeerEffectKind.READ_ONLY;
    await expect(controller.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    request.effect = DevicePeerEffectKind.SIDE_EFFECT;
    const large = clone(DevicePeerCommandSchema, request);
    if (large.action.case !== "invokeHostedAgent") throw new Error("Missing agent.");
    large.action.value.requestBytes = new Uint8Array(32 * 1024 + 1);
    await expect(controller.execute(large, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled();
    await controller.execute(request, signal, emit);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(HostedAgentPeerMethod.TASK_CONTROL, new Uint8Array(), expect.any(AbortSignal),
      { controllerDeviceId: "authenticated-controller" });
    const envelope = (confirm: boolean, size: number) => toBinary(TaskControlPeerRequestSchema, create(TaskControlPeerRequestSchema, {
      change: { case: "projectAction", value: { action: { case: "edit", value: {
        phase: confirm ? { case: "confirm", value: "x".repeat(size) } : { case: "preview", value: { icon: "x".repeat(size) } }
      } } } }
    }));
    large.action.value.requestBytes = envelope(true, 36 * 1024);
    await expect(controller.execute(large, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    large.action.value.requestBytes = envelope(false, 192 * 1024);
    await expect(controller.execute(large, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).toHaveBeenCalledTimes(1);
    large.action.value.requestBytes = envelope(false, 36 * 1024);
    await controller.execute(large, signal, emit);
    expect(invoke).toHaveBeenCalledTimes(2);
  } finally {
    await reader.retire(); await controller.retire();
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup.");
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps encrypted plugin exchange behind its independent advertised capability", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-plugin-peer-capability-")), invoke = vi.fn(async () => new Uint8Array()), retire = async () => {};
  const basic = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "basic.json"), nativeAgents: { invoke, retire } });
  const enabled = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "enabled.json"), nativeAgents: { invoke, retire, supportsExtensionSync: true } });
  try {
    const signal = new AbortController().signal, emit = vi.fn();
    const request = command(HostedAgentPeerMethod.EXTENSION_SYNC, DevicePeerEffectKind.SIDE_EFFECT);
    request.capability = DevicePeerCapabilityKind.EXTENSION_SYNC;
    expect(basic.capabilities).not.toContain(DevicePeerCapabilityKind.EXTENSION_SYNC);
    await expect(basic.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.CAPABILITY_UNAVAILABLE });
    expect(emit).not.toHaveBeenCalled();
    expect(enabled.capabilities).toContain(DevicePeerCapabilityKind.EXTENSION_SYNC);
    const wrong = command(HostedAgentPeerMethod.EXTENSION_SYNC, DevicePeerEffectKind.SIDE_EFFECT);
    await expect(enabled.execute(wrong, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    const large = clone(DevicePeerCommandSchema, request); large.action = { case: "invokeHostedAgent", value: { $typeName: "joko.v1.DevicePeerInvokeHostedAgentAction", method: HostedAgentPeerMethod.EXTENSION_SYNC, requestBytes: new Uint8Array(96 * 1024 + 1) } };
    await expect(enabled.execute(large, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled(); await enabled.execute(request, signal, emit); expect(invoke).toHaveBeenCalledTimes(1);
  } finally { await basic.retire(); await enabled.retire(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true }); }
});
it("does not advertise native Agent hosting or admit its commands on a generic file/process node", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-native-peer-absent-"));
  const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "recent.json") }), emit = vi.fn();
  try {
    expect(executor.capabilities).not.toContain(DevicePeerCapabilityKind.NATIVE_AGENTS);
    await expect(executor.execute(command(HostedAgentPeerMethod.GET_SETTINGS, DevicePeerEffectKind.READ_ONLY), new AbortController().signal, emit))
      .rejects.toMatchObject({ code: DevicePeerFailureCode.CAPABILITY_UNAVAILABLE });
    expect(emit).not.toHaveBeenCalled();
  } finally { await executor.retire(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true }); }
});
it("admits a Worker receipt lookup only with its collaboration grant and read-only effect", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-worker-receipt-")), invoke = vi.fn(async () => new Uint8Array());
  const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "recent.json"),
    nativeAgents: { invoke, retire: async () => {}, supportsCollaborationWorkers: true } });
  try {
    const request = command(HostedAgentPeerMethod.WORKER_SETTLEMENT, DevicePeerEffectKind.READ_ONLY);
    const signal = new AbortController().signal, emit = vi.fn();
    await expect(executor.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    request.capability = DevicePeerCapabilityKind.COLLABORATION_WORKERS;
    request.effect = DevicePeerEffectKind.SIDE_EFFECT;
    await expect(executor.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled();
    request.effect = DevicePeerEffectKind.READ_ONLY;
    await executor.execute(request, signal, emit);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(HostedAgentPeerMethod.WORKER_SETTLEMENT, new Uint8Array(), signal, { controllerDeviceId: "authenticated-controller" });
  } finally { await executor.retire(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true }); }
});
it("fences native effects before acceptance, forwards only the closed native method, and retires its owned service", async () => {
  const root = await mkdtemp(join(tmpdir(), "joko-native-peer-command-")), invoke = vi.fn(async () => Uint8Array.of(1, 2, 3)), retire = vi.fn(async () => {});
  const executor = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "recent.json"), nativeAgents: { invoke, retire } });
  const emit = vi.fn(), frames: NodeDevicePeerAgentEmission[] = [], signal = new AbortController().signal;
  try {
    expect(executor.capabilities).toContain(DevicePeerCapabilityKind.NATIVE_AGENTS);
    await expect(executor.execute(command(HostedAgentPeerMethod.CALL, DevicePeerEffectKind.READ_ONLY), signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    await expect(executor.execute(command(999 as HostedAgentPeerMethod, DevicePeerEffectKind.SIDE_EFFECT), signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    const missingOwner = command(HostedAgentPeerMethod.GET_CATALOG, DevicePeerEffectKind.READ_ONLY); missingOwner.controllerDeviceId = "";
    await expect(executor.execute(missingOwner, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled(); expect(emit).not.toHaveBeenCalled();
    await executor.execute(command(HostedAgentPeerMethod.GET_SETTINGS, DevicePeerEffectKind.READ_ONLY), signal, async frame => { frames.push(frame); });
    expect(invoke).toHaveBeenCalledWith(HostedAgentPeerMethod.GET_SETTINGS, new Uint8Array(), signal, { controllerDeviceId: "authenticated-controller" });
    expect(frames.map(frame => frame.phase)).toEqual([DevicePeerResponsePhase.ACCEPTED, DevicePeerResponsePhase.COMPLETED]);
    expect(frames[1]?.payload).toMatchObject({ case: "hostedAgent", value: { responseBytes: Uint8Array.of(1, 2, 3) } });
    await executor.execute(command(HostedAgentPeerMethod.GET_CATALOG, DevicePeerEffectKind.READ_ONLY), signal, emit);
    expect(invoke).toHaveBeenLastCalledWith(HostedAgentPeerMethod.GET_CATALOG, new Uint8Array(), signal, { controllerDeviceId: "authenticated-controller" });
  } finally { await executor.retire(); expect(retire).toHaveBeenCalledTimes(1);
    if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true }); }
});
it.each([
  ["history", HostedAgentPeerMethod.HISTORY_QUERY, DevicePeerCapabilityKind.HISTORY_READ, "supportsHistoryRead"],
  ["Provider script", HostedAgentPeerMethod.PROVIDER_SCRIPT_READ, DevicePeerCapabilityKind.PROVIDER_SCRIPT_READ, "supportsProviderScriptRead"]
] as const)("gates read-only cross-device %s queries behind the advertised capability and request size limits", async (_, method, capability, flag) => {
  const root = await mkdtemp(join(tmpdir(), "joko-history-peer-")), invoke = vi.fn(async () => new Uint8Array());
  const basic = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "basic.json"), nativeAgents: { invoke, retire: async () => {} } });
  const enabled = new NodeDevicePeerAgentExecutor({ recentDirectoriesPath: join(root, "enabled.json"), nativeAgents: { invoke, retire: async () => {}, [flag]: true } });
  try {
    const signal = new AbortController().signal, emit = vi.fn();
    const request = command(method, DevicePeerEffectKind.READ_ONLY);
    await expect(enabled.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    request.capability = capability;
    expect(basic.capabilities).not.toContain(capability);
    await expect(basic.execute(request, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.CAPABILITY_UNAVAILABLE });
    expect(enabled.capabilities).toContain(capability);
    const sideEffect = clone(DevicePeerCommandSchema, request); sideEffect.effect = DevicePeerEffectKind.SIDE_EFFECT;
    await expect(enabled.execute(sideEffect, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    const tooBig = clone(DevicePeerCommandSchema, request);
    tooBig.action = { case: "invokeHostedAgent", value: { $typeName: "joko.v1.DevicePeerInvokeHostedAgentAction", method, requestBytes: new Uint8Array(32 * 1024 + 1) } };
    await expect(enabled.execute(tooBig, signal, emit)).rejects.toMatchObject({ code: DevicePeerFailureCode.INVALID_REQUEST });
    expect(invoke).not.toHaveBeenCalled();
    await enabled.execute(request, signal, emit);
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally { await basic.retire(); await enabled.retire(); if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unsafe test cleanup."); await rm(root, { recursive: true, force: true }); }
});
