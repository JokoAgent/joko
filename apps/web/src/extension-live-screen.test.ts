import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  CloseExtensionLiveScreenResponseSchema, ExtensionLiveScreenGeometryChangedSchema, ExtensionLiveScreenSchema, ListExtensionLiveScreensResponseSchema,
  OpenExtensionLiveScreenResponseSchema, SendExtensionLiveScreenInputResponseSchema, WatchExtensionLiveScreenResponseSchema
} from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { createTaskScreenAccess, type ScreenInput } from "./extension-live-screen.js";

const screen = create(ExtensionLiveScreenSchema, {
  extensionId: "phone", extensionRevision: { value: 9n }, screenId: "android", name: "Phone"
});
const video = { fps: 30, quality: "auto" } as const;
const press: ScreenInput = { event: { case: "buttonId", value: "home" } };
const frame = (geometryRevision: number) => create(WatchExtensionLiveScreenResponseSchema, {
  mediaType: "image/png", width: 120, height: 80, frame: new Uint8Array([1]), geometryRevision
});

function fixture(control = true, legacy = false) {
  const owner = new AbortController(), view = new AbortController();
  const response = create(OpenExtensionLiveScreenResponseSchema, { lease: {
    leaseId: "original", sessionId: "task", screen, control, width: 120, height: 80, ...(legacy ? {} : { video })
  } });
  const client = {
    listExtensionLiveScreens: vi.fn(async () => create(ListExtensionLiveScreensResponseSchema, { screens: [screen, { screenId: "stale" }] })),
    openExtensionLiveScreen: vi.fn(async () => response),
    watchExtensionLiveScreen: vi.fn(async function* () { yield frame(legacy ? 0 : 1); yield frame(legacy ? 0 : 2); }),
    sendExtensionLiveScreenInput: vi.fn(async () => create(SendExtensionLiveScreenInputResponseSchema, { sequence: 1n })),
    closeExtensionLiveScreen: vi.fn(async () => create(CloseExtensionLiveScreenResponseSchema, { closed: true }))
  };
  const access = createTaskScreenAccess(client, "task", 7n, owner.signal, () => undefined)!;
  const open = () => access.open(screen, { control, ...video }, view.signal);
  return { client, access, open, owner, view, response };
}

describe("plugin screens on the active task", () => {
  it("binds discovery and opening to the original plugin revision and retires a late opening once", async () => {
    const { client, access, open, view, response } = fixture();
    expect(await access.list(view.signal)).toEqual([screen]);
    const pending = Promise.withResolvers<typeof response>();
    client.openExtensionLiveScreen.mockImplementationOnce(() => pending.promise);
    const opening = open();
    expect(client.openExtensionLiveScreen).toHaveBeenCalledWith({
      sessionId: "task", expectedSessionGeneration: 7n, screenId: screen.screenId, extensionId: screen.extensionId,
      expectedRevision: screen.extensionRevision, control: true, video
    }, expect.anything());
    view.abort();
    pending.resolve(response);
    await expect(opening).rejects.toThrow();
    expect(client.closeExtensionLiveScreen).toHaveBeenCalledExactlyOnceWith({ leaseId: "original" }, expect.anything());
    expect(client.watchExtensionLiveScreen).not.toHaveBeenCalled();
  });

  it("rejects foreign receipts and never closes a lease on the wrong task", async () => {
    const { client, open, response } = fixture();
    response.lease!.sessionId = "other";
    await expect(open()).rejects.toThrow(/another task/);
    expect(client.closeExtensionLiveScreen).not.toHaveBeenCalled();
    response.lease!.sessionId = "task";
    response.lease!.control = false;
    await expect(open()).rejects.toThrow(/settings/);
    expect(client.closeExtensionLiveScreen).toHaveBeenCalledOnce();
  });

  it("accepts only rendered geometry and never sends input on a replacement connection", async () => {
    const { client, open, owner } = fixture();
    const lease = await open();
    await expect(lease.input([press], 1)).rejects.toThrow();
    const rotated = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const watching = lease.watch(async next => {
      if (next.geometryRevision === 2) { rotated.resolve(); await finish.promise; }
    });
    await rotated.promise;
    await expect(lease.input([press], 1)).rejects.toThrow();
    await expect(lease.input([press], 2)).rejects.toThrow();
    owner.abort();
    finish.resolve();
    await expect(watching).rejects.toThrow();
    await expect(lease.input([press], 2)).rejects.toThrow();
    await lease.close();
    expect(client.sendExtensionLiveScreenInput).not.toHaveBeenCalled();
    expect(client.closeExtensionLiveScreen).not.toHaveBeenCalled();
  });

  it.each(["current", "wrong sequence", "different lease", "older frame", "unknown", "timeout"] as const)(
    "reuses a sequence only after a pre-dispatch geometry refusal for this exact input (%s)", async mode => {
      const { client, open } = fixture();
      const lease = await open();
      const first = Promise.withResolvers<void>(), rotate = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      client.watchExtensionLiveScreen.mockImplementationOnce(async function* () {
        yield frame(1); first.resolve(); await rotate.promise; yield frame(2); second.resolve(); await finish.promise;
      });
      const watching = lease.watch(async () => {});
      try {
        await first.promise;
        const reason = new ConnectError("Refused", mode === "timeout" ? Code.DeadlineExceeded : Code.FailedPrecondition,
          undefined, mode === "unknown" ? [] : [{ desc: ExtensionLiveScreenGeometryChangedSchema, value: {
            sequence: mode === "wrong sequence" ? 9n : 1n, leaseId: mode === "different lease" ? "another" : "original",
            geometryRevision: mode === "older frame" ? 1 : 2
          } }]);
        client.sendExtensionLiveScreenInput.mockRejectedValueOnce(reason);
        if (mode === "current") {
          await expect(lease.input([press], 1)).resolves.toBe(2);
          await expect(lease.input([press], 1)).rejects.toThrow();
        } else await expect(lease.input([press], 1)).rejects.toBe(reason);
        expect(client.sendExtensionLiveScreenInput).toHaveBeenCalledOnce();
        rotate.resolve();
        await second.promise;
        if (mode === "current") {
          await lease.input([press], 2);
          expect(client.sendExtensionLiveScreenInput).toHaveBeenLastCalledWith({
            leaseId: "original", sequence: 1n, geometryRevision: 2, events: [press]
          }, expect.anything());
        } else {
          await expect(lease.input([press], 2)).rejects.toThrow();
          expect(client.sendExtensionLiveScreenInput).toHaveBeenCalledOnce();
        }
      } finally {
        rotate.resolve(); finish.resolve();
        await expect(watching).rejects.toThrow();
        await lease.close();
      }
    });

  it.each([false, true])("keeps the first frame and input sequence bound to control=%s on a legacy provider", async control => {
    const { client, open } = fixture(control, true);
    const lease = await open();
    await expect(lease.input([press], 0)).rejects.toThrow();
    const next = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
    let frames = 0;
    const watching = lease.watch(async () => {
      if (++frames === 2) { next.resolve(); await finished.promise; }
    });
    await next.promise;
    if (control) {
      await lease.input([press], 0);
      expect(client.sendExtensionLiveScreenInput).toHaveBeenCalledExactlyOnceWith({
        leaseId: "original", events: [press], sequence: 1n, geometryRevision: 0
      }, expect.anything());
      await expect(lease.input([press], 0)).rejects.toThrow(/receipt/);
      await expect(lease.input([press], 0)).rejects.toThrow();
      expect(client.sendExtensionLiveScreenInput).toHaveBeenCalledTimes(2);
    } else {
      await expect(lease.input([press], 0)).rejects.toThrow();
      expect(client.sendExtensionLiveScreenInput).not.toHaveBeenCalled();
    }
    await lease.close();
    await lease.close();
    finished.resolve();
    await expect(watching).rejects.toThrow();
    expect(client.closeExtensionLiveScreen).toHaveBeenCalledOnce();
  });
});
