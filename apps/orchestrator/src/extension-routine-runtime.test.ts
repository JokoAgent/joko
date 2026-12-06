import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import type { RoutineInput } from "@joko/core";
import { PartnerRoutineStore, type StoredBackend } from "@joko/store";
import { ExtensionRoutineRuntime, validateRoutineRequestSize, type RoutinePublisherStartupError } from "./extension-routine-runtime.js";
import { ExtensionMainViewManager } from "./extension-main-view-manager.js";
import { RoutineEngine } from "./partner-routine-engine.js";
import type { ExtensionCatalogDescriptor } from "./extension-catalog.js";
import type { PiInstalledPackageLease, PiResourceDescriptor } from "./resource-manager.js";

const browserIt = process.env.JOKO_BROWSER_EXECUTABLE ? it : it.skip;
describe("resident Extension event authority", () => {
  it("lists only current declarations and reconciles siblings after one source hits its quota", async () => {
    const revision = `sha256:${"a".repeat(64)}`;
    const events = { html: "ui/index.html", events: [{ type: "changed", name: "Changed", fields: [] }] };
    const entries = ["first", "second"].map(id => ({
      id, revision: 1n, name: id, installed: true, enabled: true,
      owner: { kind: "resource", resourceId: id, resourceVersion: 1n, discoveredRevision: revision },
      setup: { state: "not_required" }, routineEvents: { ...events, extensionEntry: "main.js" }
    } as unknown as ExtensionCatalogDescriptor));
    const engine = new RoutineEngine({ load: async () => null, save: async state => state, execute: async () => ({}),
      id: () => "unused", now: Date.now, changed: () => undefined, onError: () => undefined });
    const register = engine.registerSource.bind(engine);
    vi.spyOn(engine, "registerSource").mockImplementation(source => {
      if (source.id === "extension:first") throw new Error("Source quota reached");
      register(source);
    });
    const runtime = new ExtensionRoutineRuntime({ engine, surfaces: {} as ExtensionMainViewManager,
      store: { getBackend: () => ({ revision: 1n, descriptor: { instanceGeneration: 1 } } as StoredBackend) },
      resources: { get: (id) => ({ id, kind: "package", scope: "managed", state: "installed", enabled: true, backendId: "pi",
        versionNumber: 1n, discoveredRevision: revision, packageIdentity: id,
        resourceDetails: [{ kind: "extension", entryPath: "main.js", routineEvents: events }] } as unknown as PiResourceDescriptor) },
      catalog: { get: id => entries.find(entry => entry.id === id)!,
        snapshot: () => ({ revision: 1n, entries, recoveredFromCorruption: false }), onAuthorityChanged: () => () => {} } });
    try {
      await runtime.start();
      expect(runtime.availableSources().map(source => source.id)).toEqual(["extension:second"]);
      entries[1] = { ...entries[1]!, revision: 2n };
      expect(runtime.availableSources()).toEqual([]);
    } finally { await runtime.stop(); }
  });

  it("waits for the browser opened during publisher shutdown to finish closing", async () => {
    const revision = `sha256:${"f".repeat(64)}`;
    const events = { html: "ui/index.html", events: [{ type: "changed", name: "Changed", fields: [] }] };
    const entry = {
      id: "calendar", revision: 1n, name: "Calendar", installed: true, enabled: true,
      owner: { kind: "resource", resourceId: "calendar", resourceVersion: 1n, discoveredRevision: revision },
      setup: { state: "not_required" }, routineEvents: { ...events, extensionEntry: "main.js" }
    } as unknown as ExtensionCatalogDescriptor;
    const engine = new RoutineEngine({ load: async () => null, save: async state => state, execute: async () => ({}),
      id: () => "calendar-review-routine", now: Date.now, changed: () => undefined, onError: () => undefined });
    let openBrowser!: (browser: Browser) => void, finishClose!: () => void;
    const opening = new Promise<Browser>(resolve => { openBrowser = resolve; });
    const closing = new Promise<void>(resolve => { finishClose = resolve; });
    const launch = vi.fn(() => opening), close = vi.fn(() => closing);
    const browser = { close } as unknown as Browser;
    const runtime = new ExtensionRoutineRuntime({ engine, surfaces: {} as ExtensionMainViewManager, launch,
      store: { getBackend: () => ({ revision: 1n, descriptor: { instanceGeneration: 1 } } as StoredBackend) },
      resources: { get: () => ({ id: "calendar", kind: "package", scope: "managed", state: "installed", enabled: true, backendId: "pi",
        versionNumber: 1n, discoveredRevision: revision, packageIdentity: "calendar",
        resourceDetails: [{ kind: "extension", entryPath: "main.js", routineEvents: events }] } as unknown as PiResourceDescriptor) },
      catalog: { get: () => entry, snapshot: () => ({ revision: 1n, entries: [entry], recoveredFromCorruption: false }), onAuthorityChanged: () => () => {} } });
    try {
      await engine.start();
      await runtime.start();
      await engine.createOnce("partner", { name: "Calendar review", prompt: "Review the calendar.", enabled: true, silentWhenIdle: false,
        triggers: [{ id: "changed", kind: "event", sourceId: "extension:calendar", eventType: "changed", filters: [] }] }, "calendar-review-creation");
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      let stopped = false;
      const stopping = runtime.stop().then(() => { stopped = true; });
      openBrowser(browser);
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(stopped).toBe(false);
      finishClose();
      await stopping;
      expect(runtime.availableSources()).toEqual([]);
      expect(engine.listSources()).toMatchObject([{ id: "extension:calendar", status: "disconnected" }]);
    } finally { openBrowser(browser); finishClose(); await runtime.stop(); await engine.stop(); }
  });

  it("bounds the complete request including ignored fields, cycles, arrays and hostile prototypes", () => {
    validateRoutineRequestSize({ action: "publish", event: { id: "one", data: { scope: "home" } } });
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    for (const payload of [cyclic, { ignored: "x".repeat(128 * 1024) }, new Date(), { ignored: new Array(4097).fill(0) }, { ignored: 1n }]) {
      expect(() => validateRoutineRequestSize(payload)).toThrow();
    }
  });
  browserIt.each(["ready", "cold retry", "unavailable"])("follows a real subscription through Chrome startup (%s) and the original publisher authority", async scenario => {
    const root = await mkdtemp(join(tmpdir(), "joko-routine-publisher-"));
    const id = "extension_0123456789abcdef0123456789abcdef"; const revision = `sha256:${"a".repeat(64)}`;
    let enabled = true; let notify: ((ids: readonly string[]) => void) | undefined; let serial = 0;
    const events = { html: "ui/events/index.html", events: [{ type: "changed", name: "Changed", fields: ["scope"] }] };
    const extension = () => ({ id, revision: 1n, name: "Calendar", installed: true, enabled, owner: { kind: "resource", resourceId: "resource-calendar", resourceVersion: 1n, discoveredRevision: revision },
      setup: { state: "not_required" }, routineEvents: { ...events, extensionEntry: "extensions/events.js" } } as unknown as ExtensionCatalogDescriptor);
    const resource = { id: "resource-calendar", kind: "package", scope: "managed", state: "installed", enabled: true, backendId: "pi", versionNumber: 1n, discoveredRevision: revision, packageIdentity: "@sample/calendar", version: "1.0.0",
      resourceDetails: [{ kind: "extension", entryPath: "extensions/events.js", routineEvents: events }] } as unknown as PiResourceDescriptor;
    const storage = new PartnerRoutineStore(join(root, "routines")); const execute = vi.fn(async () => ({}));
    const engine = new RoutineEngine({ load: () => storage.load(), save: state => storage.save(state), execute, id: () => `run-${++serial}`, now: Date.now, changed: () => undefined, onError: () => undefined });
    const surfaces = new ExtensionMainViewManager({ rootDirectory: join(root, "surfaces"), resources: { acquireInstalledPackage: async (): Promise<PiInstalledPackageLease> => ({
      resource, assertCurrent: async () => { if (!enabled) throw new Error("Disabled"); }, release: async () => undefined,
      snapshotTo: async destination => {
        await mkdir(join(destination, "extensions"), { recursive: true }); await mkdir(join(destination, "ui/events"), { recursive: true });
        await writeFile(join(destination, "package.json"), JSON.stringify({ name: "@sample/calendar", version: "1.0.0", pi: { extensions: ["extensions/events.js"] },
          joko: { extensionSurfaces: { schemaVersion: 1, extensions: [{ entry: "extensions/events.js", routineEvents: events }] } } }));
        await writeFile(join(destination, "extensions/events.js"), "export default function setup() {}\n");
        await writeFile(join(destination, "ui/events/index.html"), '<!doctype html><html><head><script src="./publisher.js"></script></head><body></body></html>');
        await writeFile(join(destination, "ui/events/publisher.js"), `async function publish() {
          const read = await window.joko.routines.request({action:"subscriptions",sourceId:"extension:other"});
          if (JSON.stringify(read.subscriptions) !== JSON.stringify([{events:["changed"]}])) return;
          window.joko.routines.onSubscriptionsChanged(async rows => {
            if (rows.length === 0) await window.joko.routines.request({action:"status",status:"disconnected"});
          });
          await window.joko.routines.request({action:"status",status:"listening"});
          await window.joko.routines.request({action:"publish",sourceId:"extension:impostor",event:{id:"event-one",type:"changed",occurredAt:Date.now(),data:{scope:"home"}}});
          await window.joko.routines.request({action:"publish",event:{id:"event-secret",type:"changed",occurredAt:Date.now(),data:{token:"private-token"}}});
          await window.joko.routines.request({action:"publish",event:{id:"event-undeclared",type:"other",occurredAt:Date.now(),data:{scope:"home"}}});
        } publish();`);
        return { discoveredRevision: revision, files: 4, bytes: 2048, entries: [] };
      }
    }) } });
    const launch = vi.spyOn(chromium, "launch");
    const startupMessage = "Fixture browser exited before DevTools was ready.";
    if (scenario !== "ready") launch.mockRejectedValueOnce(new Error(startupMessage));
    if (scenario === "unavailable") launch.mockRejectedValueOnce(new Error("Fixture DevTools pipe closed."));
    let opened!: () => void, failed!: (failure: RoutinePublisherStartupError) => void;
    const surfaceOpened = new Promise<void>(resolve => { opened = resolve; });
    const startupFailed = new Promise<RoutinePublisherStartupError>(resolve => { failed = resolve; });
    const observedFailures: RoutinePublisherStartupError[] = [];
    const originalOpen = surfaces.open.bind(surfaces);
    const openSurface = vi.spyOn(surfaces, "open").mockImplementation(async (...args) => {
      const surface = await originalOpen(...args);
      opened();
      return surface;
    });
    const readSubscriptions = vi.spyOn(engine, "readPublisherSubscriptions");
    const publish = vi.spyOn(engine, "publish");
    const runtime = new ExtensionRoutineRuntime({ engine, surfaces, executablePath: process.env.JOKO_BROWSER_EXECUTABLE,
      onStartupError: failure => { observedFailures.push(failure); if (!failure.retrying) failed(failure); },
      resources: { get: () => resource }, store: { getBackend: () => ({ revision: 1n, descriptor: { instanceGeneration: 1 } } as StoredBackend) },
      catalog: { get: () => extension(), snapshot: () => ({ revision: 1n, entries: [extension()], recoveredFromCorruption: false }), onAuthorityChanged: listener => { notify = listener; return () => { notify = undefined; }; } } });
    try {
      await surfaces.initialize(); await engine.start(); await runtime.start();
      expect(engine.listSources()).toMatchObject([{ id: `extension:${id}`, status: "disconnected" }]);
      expect(launch).not.toHaveBeenCalled();
      expect(openSurface).not.toHaveBeenCalled();
      const definition: RoutineInput = { name: "Calendar review", prompt: "Review the event.", enabled: true, silentWhenIdle: false,
        triggers: [{ id: "event", kind: "event", sourceId: `extension:${id}`, eventType: "changed", filters: [] }] };
      const routine = await engine.createOnce("partner-one", definition, "publisher-routine-creation");
      expect(engine.publisherSubscriptions(`extension:${id}`)).toEqual([{ events: ["changed"] }]);
      await vi.waitFor(() => expect(launch).toHaveBeenCalled());
      expect(launch).toHaveBeenLastCalledWith(expect.objectContaining({ chromiumSandbox: true,
        args: expect.arrayContaining(["--site-per-process", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]) }));
      if (scenario === "unavailable") {
        expect(await startupFailed).toEqual({ extensionId: id, stage: "browser", retrying: false, message: "Fixture DevTools pipe closed." });
        await vi.waitFor(() => expect(engine.listSources()[0]?.status).toBe("error"));
        expect(launch).toHaveBeenCalledTimes(2);
        expect(openSurface).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        return;
      }
      const failOnStartupError = startupFailed.then(failure => { throw new Error(`Routine publisher ${failure.stage}: ${failure.message}`); });
      await Promise.race([surfaceOpened, failOnStartupError]);
      expect(openSurface).toHaveBeenCalledOnce();
      await Promise.race([vi.waitFor(() => expect(readSubscriptions).toHaveBeenCalledWith(`extension:${id}`), { timeout: 20_000 }), failOnStartupError]);
      if (scenario === "cold retry") expect(observedFailures).toContainEqual({ extensionId: id, stage: "browser", retrying: true, message: startupMessage });
      expect(readSubscriptions.mock.results[0]?.value).toEqual([{ events: ["changed"] }]);
      await vi.waitFor(() => expect(engine.history(routine.id)[0]?.status).toBe("success"), { timeout: 10_000 });
      expect(execute).toHaveBeenCalledOnce(); expect(engine.history(routine.id)[0]?.events[0]?.sourceId).toBe(`extension:${id}`);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(publish.mock.calls).toMatchObject([
        [`extension:${id}`, { id: "event-one" }, expect.any(Function)],
        [`extension:${id}`, { id: "event-undeclared" }, expect.any(Function)]
      ]);
      await expect(publish.mock.results[1]!.value).rejects.toThrow("Event type is undeclared");
      expect(engine.history(routine.id)).toHaveLength(1);
      expect((await storage.load())?.runs.flatMap(run => run.events).some(item => item.event.id === "event-secret")).toBe(false);
      await engine.setPartnerPaused("partner-one", true);
      await vi.waitFor(() => expect(engine.listSources()[0]?.status).toBe("disconnected"), { timeout: 5_000 });
      enabled = false; notify?.([id]); expect(engine.listSources()[0]?.status).toBe("disconnected");
    } finally { launch.mockRestore(); await runtime.stop(); await engine.stop(); await surfaces.close(); await rm(root, { recursive: true, force: true }); }
  }, 60_000);
});
