// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { PluginVisibility, regions, windowVisibility } from "./extension-visibility.js";

const current = () => true;
const allowed = async () => true;
afterEach(() => { delete document.documentElement.dataset.pluginHidden; });

it("scopes visibility to its window and reconciles each hidden region with its owning package", async () => {
  const view = windowVisibility(document);
  const second = windowVisibility(document.implementation.createHTMLDocument());
  expect(await view.apply("a", { regions: { header: false, messages: false } }, allowed, current)).toMatchObject({
    ok: true, result: { regions: { header: false, messages: false, sidebar: true } }
  });
  await view.apply("b", { regions: { messages: false, tools: false } }, allowed, current);
  expect(windowVisibility(document)).toBe(view);
  expect(second.snapshot().size).toBe(0);
  view.reconcile(new Set(["b"]));
  expect([...view.snapshot().keys()]).toEqual(["messages", "tools"]);
  expect(document.documentElement.dataset.pluginHidden).toBe("messages tools");
  view.reconcile(new Set());
  expect(document.documentElement.hasAttribute("data-plugin-hidden")).toBe(false);
});

it("rejects foreign window IDs, invalid patch keys, browser window writes and lost authority before mutation", async () => {
  const view = new PluginVisibility(document);
  const native = vi.fn(async () => true);
  for (const bad of [false, null, [], { visible: 1 }, { id: 2 }, { regions: {} }, { regions: { messages: 0 } },
    { regions: { header: false, control: true } }]) {
    expect(await view.apply("a", bad, allowed, current, native)).toMatchObject({ ok: false, errorCode: "INVALID_REQUEST" });
  }
  expect(await view.apply("a", { visible: false }, allowed, current)).toMatchObject({ ok: false, errorCode: "UNAVAILABLE" });
  expect(await view.apply("a", { visible: false }, async () => false, current, native)).toMatchObject({ ok: false });
  expect(await view.apply("a", { visible: true }, allowed, () => false, native)).toMatchObject({ ok: false });
  expect(native).not.toHaveBeenCalled();
  expect(view.snapshot().size).toBe(0);
});

it("restores native controls on withdrawal and compensates an in-flight hide after a user reset", async () => {
  const view = new PluginVisibility(document);
  const native = vi.fn(async (command: { visible?: boolean; windowControls?: boolean }) => command.visible !== false);
  expect(await view.apply("a", { visible: false, regions: { workspace: false } }, allowed, current, native))
    .toMatchObject({ ok: true, result: { visible: false, regions: { workspace: false, windowControls: true } } });
  expect(native).toHaveBeenCalledWith({ visible: false, windowControls: false });
  view.reset();
  expect(native).toHaveBeenLastCalledWith({ visible: true, windowControls: true });
  let finish!: (value: boolean) => void;
  native.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = view.apply("a", { visible: false, regions: { windowControls: false } }, allowed, current, native);
  await Promise.resolve();
  expect(await view.apply("a", {}, allowed, current, native)).toMatchObject({ errorCode: "BUSY" });
  view.reset();
  finish(false);
  expect(await pending).toMatchObject({ ok: false });
  expect(native).toHaveBeenLastCalledWith({ visible: true, windowControls: true });
  expect(await view.apply("a", {}, allowed, current, native)).toEqual({
    ok: true, result: { visible: true, regions: Object.fromEntries(regions.map(key => [key, true])) }
  });
});
