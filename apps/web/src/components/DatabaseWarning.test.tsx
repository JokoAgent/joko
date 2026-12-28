// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { TaskActivityStateSchema, type TaskActivityState } from "@joko/contracts";
import type { DatabaseWarningPort, DatabaseWarningSnapshot, TaskActivityPort } from "@joko/connection-transport";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { dictionaryWatchFixture } from "../voice-dictionary.test-support.js";
import { DatabaseWarningBanner, DatabaseWarningContext, DatabaseWarningSettings } from "./DatabaseWarning.js";
import { TaskActivityProvider } from "./TaskActivity.js";
import { buildSettingsSearchDocuments, databaseWarningSearch, searchSettings, settingsSearchHash } from "./settings-search.js";

const update = vi.hoisted(() => ({ status: "", dismissed: false }));
vi.mock("../desktop-update.js", () => ({
  useDesktopUpdateStatus: () => update, useDesktopUpdateBannerDismiss: () => update
}));
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  update.status = ""; update.dismissed = false;
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });
const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
const GiB = 1024n ** 3n;
function fixture() {
  const initial = { revision: 1n, bytes: 11n * GiB, disabled: false, thresholdGiB: 10 };
  let saved: DatabaseWarningSnapshot = initial;
  const measure = vi.fn<DatabaseWarningPort["measure"]>(async () => ({ ...saved, bytes: 4000n }));
  const control = vi.fn<DatabaseWarningPort["control"]>(async (generation, base, _id, patch) => {
    if (generation !== 9n || base !== saved.revision) throw new Error("Old revision");
    saved = { ...saved, ...(patch ?? initial), revision: base + 1n, bytes: 5000n };
    return { committedRevision: saved.revision, state: saved, replayed: false };
  });
  const scope = { owner: "one", chinese: false, generation: 9n, port: { measure, control }, state: initial, open: vi.fn() };
  const render = async (patch: Partial<DatabaseWarningSnapshot> = {}, collapsed = false, owner = "one") => act(async () => {
    root.render(<DatabaseWarningContext.Provider value={{ ...scope, owner, state: { ...initial, ...patch } }}>
      <DatabaseWarningBanner collapsed={collapsed} t={t} /><DatabaseWarningSettings t={t} />
    </DatabaseWarningContext.Provider>);
  });
  return { initial, scope, render, measure, control };
}
const banner = () => host.querySelector(".database-warning-banner");
const input = () => host.querySelector<HTMLInputElement>("input[type=number]")!;
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
const button = (text: string) => [...host.querySelectorAll("button")].find(node => node.textContent === text)!;
async function type(text: string, commit = true) {
  const field = input();
  await act(async () => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  if (commit) await act(async () => field.blur());
}

it("shows only a strictly exceeded startup threshold, yields to desktop updates, and keeps a failed dismissal actionable", async () => {
  const f = fixture();
  for (const patch of [{ bytes: undefined }, { bytes: 10n * GiB }, { thresholdGiB: 11.25 }, { disabled: true }]) {
    await f.render(patch); expect(banner()).toBeNull();
  }
  await f.render({}, true); expect(banner()).toBeNull();
  for (const status of ["ready", "superseding"]) {
    update.status = status; await f.render(); expect(banner()).toBeNull();
  }
  update.dismissed = true;
  await f.render({ bytes: 10n * GiB + 1n });
  expect(banner()?.textContent).toContain("10 GiB");
  expect(host.querySelector(".database-warning-settings")?.textContent).toContain("3.9 KB");
  await act(async () => button("Manage storage").click()); expect(f.scope.open).toHaveBeenCalledOnce();
  f.control.mockRejectedValueOnce(new Error("Conflict"));
  await act(async () => button("Disable warning").click());
  expect(banner()?.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => button("Disable warning").click());
  expect(f.control).toHaveBeenLastCalledWith(9n, 1n, expect.any(String), { disabled: true });
  expect(banner()).toBeNull();
});

it("validates a decimal threshold, commits on Enter and blur, preserves the threshold on disable and resets both defaults", async () => {
  const f = fixture(); await f.render();
  for (const bad of ["", "0.5", "1025"]) { await type(bad); expect(input().getAttribute("aria-invalid")).toBe("true"); }
  expect(f.control).not.toHaveBeenCalled();
  await type("2.75", false);
  await act(async () => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(f.control).toHaveBeenCalledWith(9n, 1n, expect.any(String), { thresholdGiB: 2.75 });
  await type("4.25"); await act(async () => toggle().click());
  expect(f.control).toHaveBeenLastCalledWith(9n, 3n, expect.any(String), { disabled: true });
  expect(input().value).toBe("4.25"); expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => button("Reset to defaults").click());
  expect(f.control).toHaveBeenLastCalledWith(9n, 4n, expect.any(String), undefined);
  expect(input().value).toBe("10"); expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => button("Measure again").click()); expect(f.measure).toHaveBeenCalledTimes(2);
});

it("queues newer threshold edits and switch changes behind the exact confirmed revision without reverting a newer draft", async () => {
  const f = fixture(), resolve = Promise.withResolvers<void>();
  const original = f.control.getMockImplementation()!;
  f.control.mockImplementationOnce(async (...args) => { await resolve.promise; return original(...args); });
  await f.render(); await type("13"); await type("19.75");
  expect(f.control).toHaveBeenCalledTimes(1); expect(input().value).toBe("19.75");
  await act(async () => toggle().click()); expect(input().disabled).toBe(true);
  await act(async () => resolve.resolve());
  expect(f.control.mock.calls.map(([, base, , patch]) => [base, patch])).toEqual([
    [1n, { thresholdGiB: 13 }], [2n, { thresholdGiB: 19.75 }], [3n, { disabled: true }]
  ]);
  expect(input().value).toBe("19.75"); expect(toggle().getAttribute("aria-checked")).toBe("true");
});

it("preserves later typing on a failed save, rejects a competing policy, and retires a queued operation on connection change", async () => {
  const f = fixture(), first = Promise.withResolvers<Awaited<ReturnType<DatabaseWarningPort["control"]>>>();
  f.control.mockReturnValueOnce(first.promise);
  await f.render(); await type("12"); await type("17", false);
  await act(async () => first.reject(new Error("Lost")));
  expect(input().value).toBe("17"); expect(host.textContent).toContain("Could not confirm");
  await f.render({ revision: 3n, thresholdGiB: 14 });
  await act(async () => input().blur());
  expect(input().value).toBe("14"); expect(f.control).toHaveBeenCalledTimes(1);
  const late = Promise.withResolvers<Awaited<ReturnType<DatabaseWarningPort["control"]>>>();
  f.control.mockReturnValueOnce(late.promise);
  await type("20"); await type("30"); await f.render({ revision: 10n, thresholdGiB: 35 }, false, "two");
  await act(async () => late.resolve({ committedRevision: 4n, replayed: false, state: { ...f.initial, revision: 4n, thresholdGiB: 20 } }));
  expect(f.control).toHaveBeenCalledTimes(2); expect(input().value).toBe("35");
});

it("uses the existing owner stream for the storage shortcut, excludes unavailable profiles and removes the controls on disconnect", async () => {
  const f = fixture(), stream = dictionaryWatchFixture<TaskActivityState>();
  const port: TaskActivityPort = { databaseWarning: f.scope.port, watch: (_ids, signal) => stream.watch(signal), revoke: vi.fn() };
  const controller = { taskActivity: () => port, navigate: vi.fn(), state: {
    connectionState: "connected", connectionGeneration: 1, effectiveLocale: "en", snapshot: { generation: 9n, sessions: [] },
    activeProfile: { id: "original", serverId: "node", origin: "https://node.test", deviceId: "self" }
  } } as unknown as AppController;
  const render = async (active: AppController) => act(async () => root.render(<TaskActivityProvider controller={active} t={t}>
    <DatabaseWarningBanner collapsed={false} t={t} /><DatabaseWarningSettings t={t} />
  </TaskActivityProvider>));
  await render(controller);
  await act(async () => stream.push(create(TaskActivityStateSchema, { generation: 9n, revision: 1n })));
  expect(banner()).toBeNull(); expect(input()).toBeNull();
  await act(async () => stream.push(create(TaskActivityStateSchema, { generation: 9n, revision: 2n,
    databaseWarning: { revision: 1n, databaseBytes: 11n * GiB, settings: { thresholdGib: 10, disabled: false } } })));
  await act(async () => button("Manage storage").click());
  expect(controller.navigate).toHaveBeenCalledWith({ kind: "settings" }, { exactHash: settingsSearchHash(databaseWarningSearch) });
  for (const databaseWarningAvailable of [false, true]) {
    const docs = buildSettingsSearchDocuments(t, { visibleSections: ["about"], desktopCapabilities: [], databaseWarningAvailable });
    expect(searchSettings(docs, "数据库大小").some(hit => hit.entry === databaseWarningSearch)).toBe(databaseWarningAvailable);
  }
  await render({ ...controller, state: { ...controller.state, connectionState: "disconnected" } });
  expect(banner()).toBeNull(); expect(input()).toBeNull();
});
