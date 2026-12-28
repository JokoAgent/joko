// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { AppDefaultModelRouteValue } from "@joko/contracts";
import { emptySnapshot, type AppSnapshot } from "./model.js";
import type { AppDefaultModelUiPort } from "./app-default-model-ui.js";
import { isAppDefaultModelBridgeOwner, startAppDefaultModelBridge, writeBackAppDefaultModel } from "./app-default-model-bridge.js";
import { readAppDefaultModelPreference, setAppDefaultModelPreference } from "./app-default-model-preferences.js";
import type { AppController } from "./controller.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); window.localStorage.clear(); vi.restoreAllMocks(); });
const primary = { backendId: "backend", providerId: "provider", modelId: "primary", effort: "low", fastMode: true };
const requested = { ...primary, modelId: "requested", effort: "high", fastMode: false };
it("serves this window's settings before model ownership without processing mixed or foreign notifications", async () => {
  const handle = vi.fn(async (_id: string) => {});
  const port: AppDefaultModelUiPort = {
    async *watchAppDefaultModel(_owner, _signal, documentId) {
      expect(documentId).toBe("original-document");
      yield { ready: false, requestId: "", rendererRequestId: "settings" };
      yield { ready: false, requestId: "model", rendererRequestId: "mixed" };
      yield { ready: true, requestId: "", rendererRequestId: "invalid" };
      yield { ready: false, requestId: "not-owner" };
    },
    syncAppDefaultModel: vi.fn(),
    claimAppDefaultModel: vi.fn()
  };
  await startAppDefaultModelBridge(port, "node", { signal: new AbortController().signal, assertCurrent() {}, snapshot: emptySnapshot,
    renderer: { documentId: "original-document", handle } }).task;
  expect(handle.mock.calls).toEqual([["settings"]]);
  expect(port.syncAppDefaultModel).not.toHaveBeenCalled();
  expect(port.claimAppDefaultModel).not.toHaveBeenCalled();
});
it("confirms the persisted UI selection once and retains explicit false Fast tuning", async () => {
  const f = fixture(); await vi.waitFor(() => expect(f.sync).toHaveBeenCalled());
  f.push("confirmed"); await vi.waitFor(() => expect(f.receipts).toEqual(["confirmed"]));
  expect(readAppDefaultModelPreference("node")).toMatchObject({ current: requested, tuning: expect.arrayContaining([requested]) });
  expect(f.sync.mock.calls.find(call => call[1].confirmedRequestId)?.[1].current).toEqual(requested);
});
it("does not acknowledge an expired, changed-owner, conflicting, or unpersisted UI request", async () => {
  const f = fixture(); await vi.waitFor(() => expect(f.sync).toHaveBeenCalled());
  f.claim.mockImplementationOnce(async () => { f.advance(5_001); return { remainingMs: 4_000, expected: primary, requested }; });
  f.push("expired"); await vi.waitFor(() => expect(f.claim).toHaveBeenCalledTimes(1)); await vi.waitFor(() => expect(f.sync.mock.calls.length).toBeGreaterThan(1));
  expect(readAppDefaultModelPreference("node").current).toEqual(primary);
  f.claim.mockImplementationOnce(async () => { setAppDefaultModelPreference("node", { ...primary, modelId: "manual" }); return { remainingMs: 4_000, expected: primary, requested }; });
  f.push("conflict"); await vi.waitFor(() => expect(f.sync).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ current: expect.objectContaining({ modelId: "manual" }) }), expect.any(AbortSignal)));
  setAppDefaultModelPreference("node", primary);
  const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded"); });
  f.push("unpersisted"); await vi.waitFor(() => expect(f.claim).toHaveBeenCalledTimes(3)); await vi.waitFor(() => expect(write).toHaveBeenCalled()); write.mockRestore();
  f.claim.mockImplementationOnce(async () => { f.changeOwner(); return { remainingMs: 4_000, expected: primary, requested }; });
  f.push("changed-owner"); await vi.waitFor(() => expect(f.claim).toHaveBeenCalledTimes(4));
  expect(f.receipts).toEqual([]); expect(readAppDefaultModelPreference("node").current).toEqual(primary);
});
it("tracks bridge ownership and writes back remote defaults only on confirmed receipt without touching local computer defaults", async () => {
  window.localStorage.clear();
  const computerADefault = { ...primary, modelId: "computer-a-default" };
  const computerBDefault = { ...primary, modelId: "computer-b-default" };
  const switchedOnB = { ...primary, modelId: "switched-on-b", effort: "high", fastMode: false };
  setAppDefaultModelPreference("computer-a", computerADefault);

  // Computer A is NOT the bridge owner of computer-b; writeBackAppDefaultModel must call requestAppDefaultModel.
  expect(isAppDefaultModelBridgeOwner("computer-b")).toBe(false);
  const requestAppDefaultModel = vi.fn(async () => switchedOnB);
  const remoteController = {
    state: {
      connectionState: "connected",
      connectionGeneration: 3,
      activeProfile: { id: "profile-b", serverId: "computer-b", origin: "http://127.0.0.1:2", deviceId: "dev-a" }
    },
    appDefaultModelUi: {
      watchAppDefaultModel: vi.fn(),
      syncAppDefaultModel: vi.fn(),
      claimAppDefaultModel: vi.fn(),
      getAppDefaultModel: vi.fn(async () => ({ current: computerBDefault, hasLiveOwner: true })),
      requestAppDefaultModel
    }
  } as unknown as Pick<AppController, "state" | "appDefaultModelUi">;

  const ok = await writeBackAppDefaultModel(remoteController, "computer-b", switchedOnB, { sessionId: "sess-b-1" });
  expect(ok).toEqual({ confirmed: true, current: switchedOnB });
  expect(requestAppDefaultModel).toHaveBeenCalledWith({ requested: switchedOnB, sessionId: "sess-b-1" }, expect.any(AbortSignal));
  expect(readAppDefaultModelPreference("computer-b").current).toEqual(switchedOnB);
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(computerADefault);

  // Revocation / rejected remote writeback leaves both computers' defaults intact.
  requestAppDefaultModel.mockRejectedValueOnce(new Error("Connection revoked"));
  const revoked = await writeBackAppDefaultModel(remoteController, "computer-b", { ...primary, modelId: "revoked-attempt" }, { sessionId: "sess-b-1" });
  expect(revoked).toEqual({ confirmed: false });
  expect(readAppDefaultModelPreference("computer-b").current).toEqual(switchedOnB);
  expect(readAppDefaultModelPreference("computer-a").current).toEqual(computerADefault);

  // When this renderer IS the active bridge owner of computer-a, writeBack persists locally without invoking requestAppDefaultModel.
  const f = fixture();
  await vi.waitFor(() => expect(isAppDefaultModelBridgeOwner("node")).toBe(true));
  const localRequestSpy = vi.fn();
  const localController = {
    state: { connectionState: "connected", connectionGeneration: 1, activeProfile: { id: "p-local", serverId: "node", origin: "http://127.0.0.1:1", deviceId: "d-local" } },
    appDefaultModelUi: { watchAppDefaultModel: vi.fn(), syncAppDefaultModel: vi.fn(), claimAppDefaultModel: vi.fn(), requestAppDefaultModel: localRequestSpy }
  } as unknown as Pick<AppController, "state" | "appDefaultModelUi">;
  const localResult = await writeBackAppDefaultModel(localController, "node", requested);
  expect(localResult).toEqual({ confirmed: true, current: requested });
  expect(localRequestSpy).not.toHaveBeenCalled();
  expect(readAppDefaultModelPreference("node").current).toEqual(requested);
});
function fixture() {
  window.localStorage.clear(); setAppDefaultModelPreference("node", primary);
  const abort = new AbortController(), messages: { ready: boolean; requestId: string }[] = [{ ready: true, requestId: "" }];
  let wake: (() => void) | undefined, now = 0, active = true;
  const receipts: string[] = [];
  const sync = vi.fn<AppDefaultModelUiPort["syncAppDefaultModel"]>(async (_owner, mirror) => { if (mirror.confirmedRequestId) receipts.push(mirror.confirmedRequestId); return true; });
  const claim = vi.fn<AppDefaultModelUiPort["claimAppDefaultModel"]>(async () => ({ remainingMs: 4_000, expected: primary, requested }));
  const port: AppDefaultModelUiPort = { syncAppDefaultModel: sync, claimAppDefaultModel: claim,
    watchAppDefaultModel: async function* (_id, signal) {
      const stop = () => wake?.(); signal.addEventListener("abort", stop, { once: true });
      try { while (!signal.aborted) { if (!messages.length) await new Promise<void>(resolve => { wake = resolve; }); wake = undefined; if (signal.aborted) break; yield messages.shift()!; } }
      finally { signal.removeEventListener("abort", stop); }
    }
  };
  const snapshot: AppSnapshot = { ...emptySnapshot(), backends: [{ id: primary.backendId, name: "Backend", version: "1", health: "healthy", capabilities: new Map(
    ["model.effort", "model.fast_mode"].map(name => [name, { name, supported: true, options: [] }])) }],
    models: [primary, requested].map(route => ({ ...route, providerName: "Provider", name: route.modelId, available: true, supportsFast: true, supportsImages: false,
      inputModalities: ["text"], outputModalities: ["text"], efforts: ["low", "high"], contextWindow: 1, maximumOutputTokens: 1, inputCostMicrosPerMillion: 0, outputCostMicrosPerMillion: 0, currencyCode: "USD" })) };
  const bridge = startAppDefaultModelBridge(port, "node", { signal: abort.signal, assertCurrent: () => { if (!active) throw new Error("Owner changed"); }, snapshot: () => snapshot, now: () => now });
  cleanups.push(async () => { abort.abort(); await bridge.task.catch(() => undefined); });
  return { sync, claim, receipts, push(id: string) { messages.push({ ready: false, requestId: id }); wake?.(); }, advance(ms: number) { now += ms; }, changeOwner() { active = false; } };
}
