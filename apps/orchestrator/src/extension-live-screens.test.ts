import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExtensionLiveScreenGeometryChangedSchema, ExtensionLiveScreenInputSchema } from "@joko/contracts";
import type { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionLiveScreens, type ExtensionLiveScreenProvider, type LiveScreenCaller } from "./extension-live-screens.js";

const screens = (sessionId: string) => ({
  screens: [{ id: "phone", name: "Phone", state: "running", platform: "android", taskIds: [sessionId] }]
});
const timeout = () => new DOMException("Screen list timed out", "TimeoutError");

function pendingRead() {
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void;
  const promise = new Promise<unknown>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function plugin(extensionId: string) {
  const instance = new AbortController();
  const invoke = vi.fn<ExtensionLiveScreenProvider["invoke"]>(async (method, input) => {
    if (method === "list") return screens(String(input.sessionId));
    if (method === "open") return { width: 120, height: 80, keyboard: true, maxTouches: 2 };
    if (method === "frame") return { mediaType: "image/png",
      base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
    return null;
  });
  return { instance, extensionId, extensionName: extensionId, revision: 1n, signal: instance.signal, invoke,
    assertCurrent: () => instance.signal.throwIfAborted() };
}

function fixture() {
  const binding = { generation: 1 };
  const store = {
    findSession: () => ({ descriptor: { createdAt: 1, targetId: "target", backendId: "pi", binding } }),
    getTarget: () => ({ descriptor: {} }),
    getBackend: () => ({ descriptor: { adapterKind: "pi" } }),
    findSessionRuntimePolicy: () => undefined,
    findCollaborationWorkerBySession: () => undefined
  } as unknown as OperationalStore;
  const revocation = new AbortController();
  const caller: LiveScreenCaller = { connectionId: "owner", assertCurrent: () => revocation.signal.throwIfAborted(), onRevoked(listener) {
    revocation.signal.addEventListener("abort", listener);
    return () => revocation.signal.removeEventListener("abort", listener);
  } };
  const original = plugin("original"), providers = [original];
  const service = new ExtensionLiveScreens(store, () => providers);
  const idle = new AbortController().signal;
  const list = (sessionId = "task", signal = idle) => service.list(sessionId, caller, signal);
  const open = () => service.open({ sessionId: "task", expectedSessionGeneration: 1n, extensionId: original.extensionId,
    revision: 1n, screenId: "phone", control: true }, caller, idle);
  return { service, original, providers, list, open, binding, caller, idle, revocation };
}

describe("plugin screen input teardown", () => {
  const touch = (pointerId: number, phase: string) => create(ExtensionLiveScreenInputSchema, {
    event: { case: "touch", value: { touches: [{ pointerId, phase, x: 0.5, y: 0.5 }] } }
  });

  it.each(["held", "authorizing"])("rejects old coordinates across rotation without retiring the original lease (%s)", async phase => {
    const { service, original, caller, idle } = fixture();
    const { leaseId } = await service.open({ sessionId: "task", expectedSessionGeneration: 1n, extensionId: original.extensionId,
      revision: 1n, screenId: "phone", control: true, video: { fps: 60, quality: "hd" } }, caller, idle);
    const watcher = service.watch(leaseId, caller, idle);
    const grant = pendingRead(), frameStarted = pendingRead(), frameReady = pendingRead();
    try {
      expect((await watcher.next()).value).toMatchObject({ geometryRevision: 1 });
      const held = phase === "held";
      if (held) await service.input(leaseId, 1n, [touch(1, "down")], caller, idle, 1);
      const sequence = held ? 2n : 1n;
      const attempt = () => service.input(leaseId, sequence, [touch(1, held ? "up" : "down")], caller, idle, 1)
        .catch(error => ConnectError.from(error));
      original.invoke.mockImplementationOnce(async method => {
        expect(method).toBe("frame");
        frameStarted.resolve(undefined);
        await frameReady.promise;
        return { mediaType: "image/png", rotation: 1, upright: true,
          base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
      });
      const rotating = watcher.next();
      await frameStarted.promise;
      if (!held) original.invoke.mockImplementationOnce(async method => {
        expect(method).toBe("list");
        return grant.promise;
      });
      const pending = held ? undefined : attempt();
      frameReady.resolve(undefined);
      expect((await rotating).value).toMatchObject({ geometryRevision: 2 });
      grant.resolve(screens("task"));
      const refused = await (pending ?? attempt());
      expect(refused).toMatchObject({ code: Code.FailedPrecondition });
      expect((refused as ConnectError).findDetails(ExtensionLiveScreenGeometryChangedSchema)).toMatchObject([
        { leaseId, sequence, geometryRevision: 2 }
      ]);
      const inputs = () => original.invoke.mock.calls.filter(([method]) => method === "input");
      expect(inputs()).toHaveLength(held ? 2 : 0);
      if (held) expect(inputs()[1]![1]).toMatchObject({ leaseId, events: [{ kind: "release" }] });
      await expect(service.input(leaseId, sequence, [touch(2, "down"), touch(2, "up")], caller, idle, 2)).resolves.toBe(sequence);
      expect(inputs()).toHaveLength(held ? 3 : 1);
    } finally { grant.resolve(screens("task")); frameReady.resolve(undefined); await watcher.return(undefined); }
  });

  it("releases remaining fingers once on the same lease before close and refuses excess held contacts", async () => {
    const { service, original, open, caller, idle } = fixture();
    const { leaseId } = await open();
    const watcher = service.watch(leaseId, caller, idle);
    await watcher.next();
    try {
      await service.input(leaseId, 1n, [touch(1, "down"), touch(2, "down")], caller, idle);
      await expect(service.input(leaseId, 2n, [touch(3, "down")], caller, idle)).rejects.toThrow();
      await service.input(leaseId, 2n, [touch(1, "up")], caller, idle);
      await service.close(leaseId, caller);
    } finally { await watcher.return(undefined); }
    const calls = original.invoke.mock.calls;
    expect(calls.slice(-3).map(([method]) => method)).toEqual(["list", "input", "close"]);
    expect(calls.at(-2)![1]).toEqual({ sessionId: "task", screenId: "phone", leaseId, events: [{ kind: "release" }] });
    expect(calls.filter(([method]) => method === "input")).toHaveLength(3);
    expect(calls.filter(([method]) => method === "close")).toHaveLength(1);
  });

  it.each(["up", "cancel", "release", "transferred", "generation", "revoked"])("avoids fresh input after %s", async reason => {
    const { service, original, open, caller, idle, binding, revocation } = fixture();
    const { leaseId } = await open();
    const watcher = service.watch(leaseId, caller, idle);
    await watcher.next();
    await service.input(leaseId, 1n, [touch(1, "down")], caller, idle);
    if (reason === "up" || reason === "cancel") await service.input(leaseId, 2n, [touch(1, reason)], caller, idle);
    if (reason === "release") await service.input(leaseId, 2n, [
      create(ExtensionLiveScreenInputSchema, { event: { case: "release", value: true } })
    ], caller, idle);
    original.invoke.mockClear();
    if (reason === "transferred") original.invoke.mockResolvedValueOnce(screens("other-task"));
    if (reason === "generation") binding.generation++;
    if (reason === "revoked") revocation.abort();
    await watcher.return(undefined);
    expect(original.invoke.mock.calls.map(([method]) => method)).toEqual(reason === "transferred" ? ["list", "close"] : ["close"]);
  });

  it("cleans up a possibly delivered down without replaying a failed touch batch", async () => {
    const { service, original, open, caller, idle } = fixture();
    const { leaseId } = await open();
    const watcher = service.watch(leaseId, caller, idle);
    await watcher.next();
    original.invoke.mockClear().mockResolvedValueOnce(screens("task")).mockRejectedValueOnce(timeout());
    await expect(service.input(leaseId, 1n, [touch(1, "down"), touch(1, "up")], caller, idle)).rejects.toThrow();
    await watcher.return(undefined);
    expect(original.invoke.mock.calls.map(([method]) => method)).toEqual(["list", "input", "list", "input", "close"]);
    expect(original.invoke.mock.calls[3]![1].events).toEqual([{ kind: "release" }]);
  });
});

describe("plugin screen discovery", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("shares only simultaneous lists for the same plugin, original task and generation", async () => {
    const { original, list, binding } = fixture();
    const pending = pendingRead();
    original.invoke.mockImplementationOnce(() => pending.promise);
    const cancelled = new AbortController();
    const first = list("task", cancelled.signal), second = list();
    expect(await list("other")).toHaveLength(1);
    expect(original.invoke).toHaveBeenCalledTimes(2);
    cancelled.abort();
    await expect(first).rejects.toThrow();
    expect(original.invoke.mock.calls[0]![2].aborted).toBe(false);
    binding.generation++;
    expect(await list()).toHaveLength(1);
    pending.resolve(screens("task"));
    await expect(second).rejects.toThrow();
    expect(await list()).toHaveLength(1);
    expect(original.invoke).toHaveBeenCalledTimes(4);
  });

  it("retires the final cancelled waiter and discards results after the provider or project changes", async () => {
    const { original, providers, list } = fixture();
    const pending = pendingRead(), cancelled = new AbortController();
    original.invoke.mockImplementationOnce(() => pending.promise);
    const first = list("task", cancelled.signal);
    await Promise.resolve();
    cancelled.abort();
    await expect(first).rejects.toThrow();
    expect(original.invoke.mock.calls[0]![2].aborted).toBe(true);
    pending.reject(timeout());
    expect(await list()).toHaveLength(1);
    const slow = plugin("slow"), slowList = pendingRead();
    slow.invoke.mockImplementationOnce(() => slowList.promise);
    providers.push(slow);
    const both = list();
    await new Promise(resolve => setImmediate(resolve));
    original.instance.abort();
    slowList.resolve(screens("task"));
    expect((await both).map(screen => screen.extensionId)).toEqual(["slow"]);
    providers.splice(0, 1, plugin("original"));
    expect(await list()).toHaveLength(2);
  });

  it("isolates revocation and runtime reload even if a provider ignores its cancellation signal", async () => {
    const { original, caller, service, providers, list, idle } = fixture();
    const granted = pendingRead(), revoked = new AbortController();
    original.invoke.mockImplementationOnce(() => granted.promise);
    const lost = service.list("task", {
      ...caller, connectionId: "revoked",
      onRevoked: stop => { revoked.signal.addEventListener("abort", stop); return () => revoked.signal.removeEventListener("abort", stop); }
    }, idle);
    const existing = list();
    revoked.abort();
    await expect(lost).rejects.toThrow();
    expect(original.invoke).toHaveBeenCalledOnce();
    expect(original.invoke.mock.calls[0]![2].aborted).toBe(false);
    original.instance.abort();
    expect(await existing).toEqual([]);
    providers[0] = plugin("original");
    granted.reject(timeout());
    expect(await list()).toHaveLength(1);
    providers[0]!.assertCurrent = () => { throw new Error("Project no longer approved."); };
    expect(await list()).toEqual([]);
    expect(providers[0]!.invoke).toHaveBeenCalledOnce();
  });

  it("bounds a stalled discovery and does not reuse its late response", async () => {
    const { original, list } = fixture();
    const stalled = pendingRead(), deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
    original.invoke.mockImplementationOnce(() => stalled.promise);
    const first = list();
    expect(AbortSignal.timeout).toHaveBeenCalledWith(5_000);
    deadline.abort(timeout());
    expect(await first).toEqual([]);
    stalled.resolve(screens("task"));
    expect(await list()).toEqual([]);
    expect(original.invoke).toHaveBeenCalledOnce();
  });

  it("backs off repeated failures up to five minutes, resets after success and tolerates a backwards clock", async () => {
    const { original, list } = fixture();
    let now = 500_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]) {
      original.invoke.mockRejectedValueOnce(new Error("plugin busy"));
      expect(await list()).toEqual([]);
      now += delay - 1;
      expect(await list()).toEqual([]);
      now++;
    }
    expect(original.invoke).toHaveBeenCalledTimes(6);
    expect(await list()).toHaveLength(1);
    original.invoke.mockRejectedValueOnce(new Error("plugin busy"));
    expect(await list()).toEqual([]);
    now += 30_000;
    expect(await list()).toHaveLength(1);
    original.invoke.mockRejectedValueOnce(new Error("plugin busy"));
    expect(await list()).toEqual([]);
    now -= 1;
    expect(await list()).toHaveLength(1);
  });

  it("suspends only after three consecutive timeouts and never gates interactive admission or other plugins", async () => {
    const { original, providers, list, open, service, caller } = fixture();
    providers.push(plugin("healthy"));
    let now = 100_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    for (const error of [timeout(), timeout(), new Error("offline"), timeout(), timeout(), timeout()]) {
      original.invoke.mockRejectedValueOnce(error);
      expect((await list()).map(item => item.extensionId)).toEqual(["healthy"]);
      now += 400_000;
    }
    expect((await list()).map(item => item.extensionId)).toEqual(["healthy"]);
    expect(original.invoke).toHaveBeenCalledTimes(6);
    const active = await open();
    try { expect(await list()).toHaveLength(2); }
    finally { await service.close(active.leaseId, caller); }
  });

  it("does not allow background checks or release to reset failures, or late failures to overwrite real input", async () => {
    const { service, original, caller, open, list, idle } = fixture();
    let now = 200_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const active = await open();
    try {
      original.invoke.mockRejectedValueOnce(timeout());
      expect(await list()).toEqual([]);
      now += 2_000;
      const watcher = service.watch(active.leaseId, caller, idle);
      expect((await watcher.next()).done).toBe(false);
      const send = (sequence: bigint, text: boolean) => service.input(active.leaseId, sequence, [create(ExtensionLiveScreenInputSchema,
        { event: text ? { case: "text", value: "Hello" } : { case: "release", value: true } })], caller, idle);
      expect(await send(1n, false)).toBe(1n);
      expect(await list()).toEqual([]);
      expect(await send(2n, true)).toBe(2n);
      expect(await list()).toHaveLength(1);
      const stalled = pendingRead();
      original.invoke.mockImplementationOnce(() => stalled.promise);
      const old = list();
      expect(await send(3n, true)).toBe(3n);
      stalled.reject(timeout());
      expect(await old).toEqual([]);
      expect(await list()).toHaveLength(1);
      await watcher.return(undefined);
    } finally { await service.close(active.leaseId, caller); }
  });
});
