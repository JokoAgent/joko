import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { SetupDesktopWindowBehaviorSettingSchema, SetupDesktopWindowCloseSetting_Choice as Choice } from "@joko/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { createDesktopWindowSetupPort } from "../src/setup-window-behavior-port.js";
import { createDesktopWindowInteractionSettingsStore } from "../src/window-interaction-settings.js";
import { createDesktopMainWindowCloseSettingsStore } from "../src/window-close-settings.js";
import { createDesktopMainWindowCloseController } from "../src/window-lifecycle.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function root() { const directory = await mkdtemp(join(tmpdir(), "joko-window-setup-")); roots.push(directory); return directory; }
function fixture(directory: string, platform: string) {
  const click = createDesktopWindowInteractionSettingsStore(join(directory, "interaction.json"));
  const close = createDesktopMainWindowCloseSettingsStore(join(directory, "close.json"), platform);
  const notifyInteraction = vi.fn(), notifyClose = vi.fn(), canChangeClose = vi.fn(() => true);
  const port = createDesktopWindowSetupPort({ platform, receiptDirectory: join(directory, "setup-settings-receipts"),
    interaction: () => click, close: () => close, notifyInteraction, notifyClose, canChangeClose });
  return { click, close, port, notifyInteraction, notifyClose, canChangeClose };
}
const scope = ["service", "owner", "controller", "connection", "original"];
it("keeps an explicit activation-click default on the native owner and publishes a concurrent identical operation only once", async () => {
  const f = fixture(await root(), "darwin");
  const choice = (enabled: boolean) => create(SetupDesktopWindowBehaviorSettingSchema, { ownerDeviceId: "owner", swallowActivationClick: { enabled } });
  const results = await Promise.allSettled([f.port.apply(scope, choice(false), () => {}), f.port.apply(scope, choice(false), () => {}),
    f.port.apply(scope, choice(true), () => {})]);
  expect(results.slice(0, 2)).toEqual(Array(2).fill({ status: "fulfilled", value: { appliedFields: 1, retainedFields: 0 } }));
  expect(results[2]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("different body") }) });
  expect(f.notifyInteraction).toHaveBeenCalledTimes(1); expect(f.notifyClose).not.toHaveBeenCalled();
  expect((await f.port.read("owner")).windowBehavior?.swallowActivationClick?.enabled).toBe(false);
  await f.click.setSwallowActivationClick(false);
  expect((await f.port.read("owner")).windowBehavior?.swallowActivationClick?.enabled).toBeUndefined();
  expect(await f.port.apply(scope, choice(false), () => {})).toEqual({ appliedFields: 1, retainedFields: 0 });
  expect(f.notifyInteraction).toHaveBeenCalledTimes(1);
});

it("advertises only the native window controls on each platform and preserves a readable sibling of a corrupt preference", async () => {
  const directory = await root();
  for (const [platform, expected] of [["darwin", ["swallowActivationClick"]], ["win32", ["swallowActivationClick", "windowsCloseBehavior"]],
    ["linux", ["linuxCloseBehavior"]]] as const) {
    const f = fixture(directory, platform), { windowBehavior, partial } = await f.port.read("owner");
    expect(partial).toBe(false);
    expect(Object.keys(windowBehavior!).filter(key => key !== "$typeName" && key !== "ownerDeviceId")).toEqual(expected);
    for (const key of expected) expect(Object.keys(windowBehavior![key]!)).toEqual(["$typeName"]);
  }
  const linux = fixture(directory, "linux");
  await expect(linux.port.apply(scope, create(SetupDesktopWindowBehaviorSettingSchema, { windowsCloseBehavior: { choice: Choice.QUIT } }), () => {}))
    .rejects.toThrow("does not use");
  await expect(linux.port.apply(scope, create(SetupDesktopWindowBehaviorSettingSchema, { linuxCloseBehavior: { choice: Choice.TRAY } }), () => {}))
    .rejects.toThrow("unavailable");
  await writeFile(join(directory, "interaction.json"), "{bad", { mode: 0o600 });
  const windows = fixture(directory, "win32");
  await windows.close.set({ behavior: "tray", expectedRevision: 0 });
  const partial = await windows.port.read("owner");
  expect(partial).toMatchObject({ partial: true, windowBehavior: { windowsCloseBehavior: { choice: Choice.TRAY } } });
  expect(partial.windowBehavior?.swallowActivationClick).toBeUndefined();
  expect(await fixture(directory, "freebsd").port.read("owner")).toEqual({});
});

it("recovers each conditional write after a Windows group is interrupted between native files", async () => {
  const directory = await root(), original = fixture(directory, "win32");
  const input = create(SetupDesktopWindowBehaviorSettingSchema, { ownerDeviceId: "owner", swallowActivationClick: { enabled: true },
    windowsCloseBehavior: { choice: Choice.TRAY } });
  let live = true;
  original.notifyInteraction.mockImplementation(() => { live = false; });
  await expect(original.port.apply(scope, input, () => { if (!live) throw new Error("owner retired"); })).rejects.toThrow("owner retired");
  expect(original.click.get().swallowActivationClick).toBe(true);
  expect(original.close.get()).toEqual({ behavior: null, revision: 0 });
  expect(original.notifyClose).not.toHaveBeenCalled();
  await original.click.setSwallowActivationClick(false);
  const current = fixture(directory, "win32");
  await current.close.set({ behavior: "quit", expectedRevision: 0 });
  expect(await current.port.apply(scope, input, () => {})).toEqual({ appliedFields: 1, retainedFields: 1 });
  expect(current.click.get().swallowActivationClick).toBe(false); expect(current.close.get()).toEqual({ behavior: "quit", revision: 1 });
  expect(current.notifyClose).not.toHaveBeenCalled(); expect(current.notifyInteraction).not.toHaveBeenCalled();
  await expect(current.port.apply(scope, create(SetupDesktopWindowBehaviorSettingSchema, { swallowActivationClick: { enabled: false } }), () => {}))
    .rejects.toThrow("different body");
  await expect(current.port.apply(scope, create(SetupDesktopWindowBehaviorSettingSchema, { windowsCloseBehavior: { choice: Choice.TRAY } }), () => {}))
    .rejects.toThrow("different body");
});

it("keeps explicit defaults and applies the retained platform choice only on the next native close request", async () => {
  const directory = await root(), f = fixture(directory, "linux");
  const choose = (choice: Choice) => create(SetupDesktopWindowBehaviorSettingSchema, { ownerDeviceId: "owner", linuxCloseBehavior: { choice } });
  f.canChangeClose.mockReturnValueOnce(false);
  await expect(f.port.apply(scope, choose(Choice.ASK), () => {})).rejects.toThrow("retiring");
  expect((await f.port.read("owner")).windowBehavior?.linuxCloseBehavior?.choice).toBeUndefined();
  expect(await f.port.apply(scope, choose(Choice.ASK), () => {})).toEqual({ appliedFields: 1, retainedFields: 0 });
  expect((await f.port.read("owner")).windowBehavior?.linuxCloseBehavior?.choice).toBe(Choice.ASK);
  expect(await f.port.apply([...scope, "second"], choose(Choice.QUIT), () => {})).toEqual({ appliedFields: 0, retainedFields: 1 });
  await f.close.set({ behavior: null, expectedRevision: 1 });
  expect((await f.port.read("owner")).windowBehavior?.linuxCloseBehavior?.choice).toBeUndefined();
  const reopened = fixture(directory, "linux"), apply = vi.fn(async () => {}), prompt = vi.fn(async () => null);
  const native = createDesktopMainWindowCloseController({ isCurrent: () => true, read: reopened.close.initialize, currentSettings: reopened.close.get,
    prompt, save: (behavior, expectedRevision, check) => reopened.close.set({ behavior, expectedRevision }, check), apply, onError: async () => {} });
  expect(await reopened.port.apply([...scope, "third"], choose(Choice.MINIMIZE), () => {})).toEqual({ appliedFields: 1, retainedFields: 0 });
  expect(apply).not.toHaveBeenCalled(); expect(prompt).not.toHaveBeenCalled();
  await native.request();
  expect(apply).toHaveBeenCalledWith("minimize", expect.any(Function)); expect(prompt).not.toHaveBeenCalled();
  expect(await reopened.port.apply(scope, choose(Choice.ASK), () => {})).toEqual({ appliedFields: 1, retainedFields: 0 });
  expect(reopened.close.get().behavior).toBe("minimize");
});
