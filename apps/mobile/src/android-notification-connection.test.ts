import { expect, it, vi } from "vitest";
import { androidNotificationConnection } from "./android-notification-connection";

const bridge = vi.hoisted(() => ({
  registerHeadlessTask: vi.fn<(name: string, create: () => (data: { session: string }) => Promise<void>) => void>(),
  start: vi.fn(async () => {}), stop: vi.fn(), remove: vi.fn(), permitted: vi.fn(() => true)
}));
vi.mock("react-native", () => ({ AppRegistry: { registerHeadlessTask: bridge.registerHeadlessTask } }));
vi.mock("expo-notifications", () => ({}));
vi.mock("expo-modules-core", () => ({
  requireNativeModule: () => ({ ...bridge, addListener: () => ({ remove: bridge.remove }) })
}));

it("keeps the Android task alive through the exact active listener and retires its session on stop", async () => {
  const service = androidNotificationConnection(false);
  const [name, create] = bridge.registerHeadlessTask.mock.calls[0]!;
  expect(name).toBe("JokoReadNotification");
  const task = create();
  const read = Promise.withResolvers<void>();
  const tick = vi.fn(() => read.promise), done = vi.fn();
  await service.start("active", "en", tick, vi.fn());
  expect(await service.permitted("active")).toBe(true);
  expect(bridge.permitted).toHaveBeenCalledExactlyOnceWith("active");
  await task({ session: "stale" });
  expect(tick).not.toHaveBeenCalled();
  const delivery = task({ session: "active" }).then(done);
  await Promise.resolve();
  expect(tick).toHaveBeenCalledOnce();
  expect(done).not.toHaveBeenCalled();
  read.resolve();
  await delivery;
  expect(done).toHaveBeenCalledOnce();
  service.stop("active");
  expect(bridge.remove).toHaveBeenCalledOnce();
  expect(bridge.stop).toHaveBeenCalledExactlyOnceWith("active");
  await service.start("next", "en", tick, vi.fn());
  await task({ session: "active" });
  expect(tick).toHaveBeenCalledOnce();
  await task({ session: "next" });
  expect(tick).toHaveBeenCalledTimes(2);
  service.stop("next");
});
