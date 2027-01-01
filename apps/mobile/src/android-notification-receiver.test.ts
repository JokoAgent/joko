import { Code, ConnectError } from "@connectrpc/connect";
import { expect, it, vi } from "vitest";
import { AndroidNotificationReceiver, type AndroidNotification, type AndroidNotificationService } from "./android-notification-receiver";

const task = { deliveryId: "task-event", title: "Task finished", body: "", intent: "joko://task/first?server=owner" };
const group = { deliveryId: "group-event", title: "New group message", body: "",
  intent: "joko://partner-group/network%3Ahost%3Aroom?server=owner&message=one&sequence=3" };

function fixture(queue: AndroidNotification[]) {
  let tick = async () => {}, pause = () => {}, live = true;
  const paused = vi.fn(), stop = vi.fn(), dismiss = vi.fn(async (_id: string) => {});
  const show = vi.fn(async (_item: AndroidNotification) => {});
  const permitted = vi.fn(async () => true);
  const service: AndroidNotificationService = {
    settings: async () => ({ mode: "auto", automatic: false, fcm: false }),
    setMode: async () => {},
    start: async (_session, _locale, onTick, onPaused) => { tick = onTick; pause = onPaused; },
    stop, permitted, dismiss, show
  };
  const receiver = new AndroidNotificationReceiver(service);
  const read = vi.fn(async (receipt: string, _signal: AbortSignal) => {
    if (queue[0]?.deliveryId === receipt) queue.shift();
    return queue[0];
  });
  const registration = new AbortController();
  const prepare = vi.fn(async (_signal: AbortSignal) => {});
  const start = () => receiver.start("session", { serverId: "owner", current: () => live, prepare, read }, "en", paused, registration.signal);
  return { start, prepare, registration, receiver, show, dismiss, stop, paused, permitted, read,
    tick: () => tick(), pause: () => pause(), retire: () => { live = false; receiver.checkOwner(); } };
}

it("waits for the renderer before publishing the service, then keeps it on Home", async () => {
  const view = fixture([task]);
  const start = vi.spyOn(view.receiver.service, "start");
  const ready = Promise.withResolvers<void>();
  view.prepare.mockImplementationOnce(() => ready.promise);
  const started = view.start();
  expect(view.prepare).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(view.read).not.toHaveBeenCalled();
  ready.resolve();
  await started;
  expect(start).toHaveBeenCalledOnce();
  view.registration.abort();
  expect(view.prepare.mock.calls[0]![0].aborted).toBe(false);
  await view.tick();
  expect(view.show).toHaveBeenCalledExactlyOnceWith(task);
  view.receiver.stop();
  expect(view.prepare.mock.calls[0]![0].aborted).toBe(true);
});

it.each(["registration", "owner"] as const)("never publishes a stale service after losing its %s during renderer startup", async reason => {
  const view = fixture([task]);
  const start = vi.spyOn(view.receiver.service, "start");
  const ready = Promise.withResolvers<void>();
  view.prepare.mockImplementationOnce(() => ready.promise);
  const started = view.start();
  if (reason === "registration") view.registration.abort();
  else view.retire();
  expect(view.prepare.mock.calls[0]![0].aborted).toBe(true);
  ready.resolve();
  await started;
  expect(start).not.toHaveBeenCalled();
  expect(view.read).not.toHaveBeenCalled();
  expect(view.stop).toHaveBeenCalledOnce();
});

it("only advances a presented Android notification and retries the original id after a failed presentation", async () => {
  const view = fixture([task, group]);
  view.show.mockRejectedValueOnce(new Error("not presented"));
  await view.start();
  await vi.waitFor(() => expect(view.show).toHaveBeenCalledOnce());
  expect(view.read.mock.calls.map(([id]) => id)).toEqual([""]);
  view.tick();
  await vi.waitFor(() => expect(view.show).toHaveBeenCalledTimes(3));
  expect(view.read.mock.calls.map(([id]) => id)).toEqual(["", "", "task-event", "group-event"]);
  expect(view.show.mock.calls.map(([item]) => item)).toEqual([task, task, group]);
  view.pause(); view.tick();
  expect(view.stop).toHaveBeenCalledExactlyOnceWith("session");
  expect(view.paused).toHaveBeenCalledOnce();
  expect(view.read).toHaveBeenCalledTimes(4);
});

it("keeps a native tick pending through the original in-flight read, presentation and acknowledgment", async () => {
  const view = fixture([task]);
  const pending = Promise.withResolvers<AndroidNotification>();
  view.read.mockImplementationOnce(() => pending.promise);
  await view.start();
  await vi.waitFor(() => expect(view.read).toHaveBeenCalledOnce());
  const finished = vi.fn();
  const work = view.tick().then(finished);
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  pending.resolve(task);
  await work;
  expect(view.show).toHaveBeenCalledExactlyOnceWith(task);
  expect(view.read.mock.calls.map(([id]) => id)).toEqual(["", task.deliveryId]);
  expect(view.permitted).toHaveBeenLastCalledWith("session");
});

it("does not display or acknowledge an item after the service lost permission during its read", async () => {
  const view = fixture([task]);
  view.permitted.mockResolvedValueOnce(true).mockResolvedValue(false);
  await view.start();
  await view.tick();
  expect(view.read).toHaveBeenCalledOnce();
  expect(view.show).not.toHaveBeenCalled();
  expect(view.paused).toHaveBeenCalledExactlyOnceWith("stopped");
});

it.each([Code.Unauthenticated, Code.PermissionDenied])("stops a revoked listener without requesting fresh access on %s", async code => {
  const view = fixture([task]);
  view.read.mockRejectedValueOnce(new ConnectError("revoked", code));
  await view.start();
  await vi.waitFor(() => expect(view.paused).toHaveBeenCalledExactlyOnceWith("revoked"));
  view.tick();
  expect(view.read).toHaveBeenCalledOnce();
  expect(view.stop).toHaveBeenCalledExactlyOnceWith("session");
  expect(view.show).not.toHaveBeenCalled();
});

it.each(["stop", "owner", "permission", "server", "scheme"])("fences an in-flight notification on %s", async reason => {
  const view = fixture([{ ...task, intent: reason === "server" ? "joko://task/first?server=other"
    : reason === "scheme" ? "https://example.org" : task.intent }]);
  if (reason === "permission") view.permitted.mockResolvedValue(false);
  if (reason === "stop" || reason === "owner") view.show.mockImplementationOnce(async () => {
    view.tick();
    if (reason === "stop") view.pause(); else view.retire();
  });
  await view.start();
  await vi.waitFor(() => expect(view.permitted).toHaveBeenCalled());
  if (reason === "stop" || reason === "owner") {
    await vi.waitFor(() => expect(view.dismiss).toHaveBeenCalledExactlyOnceWith(task.deliveryId));
    expect(view.read).toHaveBeenCalledOnce();
    expect(view.read.mock.calls[0]![1].aborted).toBe(true);
  } else {
    if (reason !== "permission") await vi.waitFor(() => expect(view.read).toHaveBeenCalledOnce());
    else expect(view.read).not.toHaveBeenCalled();
    expect(view.show).not.toHaveBeenCalled();
  }
});
