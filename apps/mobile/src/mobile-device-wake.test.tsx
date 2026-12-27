// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { DevicePeerWakeStatus as Status, DevicePeerWakeTargetSchema, DevicePresenceState, WakeDevicePeerResponseSchema } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { useMobileDeviceWake, type MobileDeviceWakeTransport } from "./mobile-device-wake";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const id = "desktop";
const sent = create(WakeDevicePeerResponseSchema, { targetDeviceId: id, status: Status.SENT, packetsSent: 1 });
const online = create(DevicePeerWakeTargetSchema, { deviceId: id, status: Status.ONLINE });
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.useRealTimers();
});

async function setup() {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  const list = vi.fn<MobileDeviceWakeTransport["list"]>().mockResolvedValue([
    create(DevicePeerWakeTargetSchema, { deviceId: id, status: Status.READY })
  ]);
  const wake = vi.fn<MobileDeviceWakeTransport["wake"]>().mockResolvedValue(sent);
  const read = vi.fn<MobileDeviceWakeTransport["read"]>().mockResolvedValue(sent);
  const newId = vi.fn(() => "original-request");
  let action: ReturnType<typeof useMobileDeviceWake>;
  function Page({ owner, present }: { owner: string; present?: string }) {
    action = useMobileDeviceWake(owner ? { ownerKey: owner, isCurrent: () => true, list, wake, read } : undefined, newId,
      present ? [{ deviceId: present, presence: DevicePresenceState.ONLINE, revoked: false }] : []);
    return null;
  }
  const render = async (owner: string, present?: string) => { await act(async () => root.render(<Page owner={owner} present={present} />)); };
  await render("phone");
  return { list, wake, read, newId, render, start: () => action.wake(id),
    click: () => act(async () => action.wake(id)), status: () => action.status(id), refresh: () => act(async () => action.refresh()) };
}

it("reads a lost result after returning to the same device without sending a second wake", async () => {
  const page = await setup();
  page.wake.mockRejectedValueOnce(new Error("reply lost"));
  await page.click();
  await page.render("");
  expect(page.status()).toBeUndefined();
  await page.render("phone");
  expect(page.status()).toMatchObject({ status: Status.OUTCOME_UNKNOWN, canWake: true });
  await page.click();
  expect(page.read).toHaveBeenCalledWith(id, "original-request", expect.anything());
  expect(page.status()).toMatchObject({ status: Status.SENT, canWake: false });
  await page.click();
  expect(page.wake).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(30_000).then(() => undefined));
  expect(page.status()).toMatchObject({ status: Status.SENT, canWake: false, timedOut: false });
  await act(async () => vi.advanceTimersByTimeAsync(30_000).then(() => undefined));
  expect(page.status()).toMatchObject({ status: Status.READY, canWake: true, timedOut: true });
  expect(page.wake).toHaveBeenCalledTimes(1);
});

it("keeps timeout feedback through a failed poll and clears it on a manual refresh without sending again", async () => {
  const page = await setup();
  await page.click();
  page.list.mockRejectedValue(new Error("unreachable"));
  await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
  expect(page.status()).toMatchObject({ status: Status.SENT, canWake: false, timedOut: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(page.status()).toMatchObject({ timedOut: true });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(page.status()).toMatchObject({ timedOut: true });
  page.list.mockResolvedValue([create(DevicePeerWakeTargetSchema, { deviceId: id, status: Status.READY })]);
  await page.refresh();
  expect(page.status()).toMatchObject({ canWake: true, timedOut: false });
  expect(page.wake).toHaveBeenCalledTimes(1);
  page.newId.mockReturnValueOnce("next-request");
  await page.click();
  expect(page.wake).toHaveBeenNthCalledWith(2, id, "next-request", expect.anything());
});

it("refreshes only for the waiting device's online transition and retires an older offline read", async () => {
  const page = await setup();
  await page.click();
  let stale!: () => void;
  page.list.mockImplementationOnce(() => new Promise(resolve => {
    stale = () => resolve([create(DevicePeerWakeTargetSchema, { deviceId: id, status: Status.READY })]);
  }));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  await page.render("phone", "another");
  expect(page.list).toHaveBeenCalledTimes(2);
  page.list.mockResolvedValueOnce([online]);
  await page.render("phone", id);
  expect(page.list.mock.calls[1]![0].aborted).toBe(true);
  await page.render("phone", id);
  await act(async () => stale());
  expect(page.list).toHaveBeenCalledTimes(3);
  expect(page.status()).toMatchObject({ status: Status.ONLINE, canWake: false });
  await page.click();
  expect(page.wake).toHaveBeenCalledTimes(1);
});

it("honors an already-online reply immediately and ignores its pending refresh on a different connection", async () => {
  const page = await setup();
  page.wake.mockResolvedValueOnce(create(WakeDevicePeerResponseSchema, { targetDeviceId: id, status: Status.ONLINE }));
  let late!: () => void;
  page.list.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve([online]); }));
  await page.click();
  expect(page.list).toHaveBeenCalledTimes(2);
  expect(page.status()).toMatchObject({ status: Status.ONLINE, canWake: false });
  await page.click();
  await page.render("second");
  await act(async () => late());
  expect(page.status()).toMatchObject({ status: Status.READY, canWake: true });
  expect(page.wake).toHaveBeenCalledTimes(1);
});

it("only retries the original action after a separate read found no receipt and the user pressed retry", async () => {
  const page = await setup();
  page.wake.mockRejectedValueOnce(new Error("request lost"));
  page.read.mockResolvedValueOnce(undefined);
  await page.click();
  await page.click();
  expect(page.status()).toMatchObject({ missing: true, canWake: true });
  expect(page.wake).toHaveBeenCalledTimes(1);
  await page.click();
  expect(page.wake).toHaveBeenNthCalledWith(2, id, "original-request", expect.anything());
  expect(page.newId).toHaveBeenCalledTimes(1);
});

it("never falls back to sending on older nodes or transfers the previous decision to another connection", async () => {
  const page = await setup();
  page.wake.mockRejectedValueOnce(new Error("reply lost"));
  page.read.mockRejectedValueOnce(new ConnectError("old node", Code.Unimplemented));
  await page.click();
  await page.click();
  expect(page.status()).toMatchObject({ needsUpdate: true, canWake: false });
  await page.click();
  expect(page.wake).toHaveBeenCalledTimes(1);
  expect(page.read).toHaveBeenCalledTimes(1);
  await page.render("second");
  expect(page.status()).toMatchObject({ status: Status.READY, canWake: true });
  await page.render("phone");
  expect(page.status()).toMatchObject({ needsUpdate: true, canWake: false });
  await page.click();
  expect(page.wake).toHaveBeenCalledTimes(1);
});

it("retires in-flight results when the original target comes online", async () => {
  const page = await setup();
  let finish!: () => void;
  page.wake.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(sent); }));
  let pending!: Promise<void>;
  await act(async () => { pending = page.start(); });
  expect(page.status()).toMatchObject({ busy: true, canWake: false });
  page.list.mockResolvedValueOnce([create(DevicePeerWakeTargetSchema, { deviceId: id, status: Status.ONLINE })]);
  await act(async () => vi.advanceTimersByTimeAsync(5_000).then(() => undefined));
  expect(page.status()).toMatchObject({ status: Status.ONLINE, canWake: false });
  await act(async () => { finish(); await pending; await vi.advanceTimersByTimeAsync(5_000); });
  expect(page.status()).toMatchObject({ status: Status.READY, canWake: true });
});
