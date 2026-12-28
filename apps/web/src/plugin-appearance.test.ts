import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalState } from "./local-state.js";
import { executePluginAppearance } from "./plugin-appearance.js";

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("shows only approved fields, merges a partial edit and restores only the requested role", async () => {
  const local = await LocalState.open();
  const publish = vi.fn();
  const execute = (command: unknown) =>
    executePluginAppearance(local, publish, ["codeFont"], command, async () => true, () => true);
  await local.mutatePreferences(value => ({ ...value, uiSize: 17, terminalSize: 20, codeFamily: "Consolas" }));
  const before = await execute({});
  expect(before).toEqual({ ok: true, result: { revision: expect.any(String),
    values: { codeFont: { family: "Consolas", size: 14 } } } });
  if (!("result" in before)) throw new Error("Missing font snapshot.");
  const { revision } = before.result;
  expect(await execute({ patch: { codeFont: { size: 12 } }, ifRevision: revision })).toMatchObject({
    ok: true, result: { values: { codeFont: { family: "Consolas", size: 12 } } }
  });
  expect(await execute({ reset: ["codeFont"], ifRevision: revision })).toEqual({ ok: false, errorCode: "APPEARANCE_CHANGED" });
  expect(await execute({ reset: ["codeFont"] })).toMatchObject({ ok: true, result: { values: { codeFont: { family: "", size: 14 } } } });
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ uiSize: 17, terminalSize: 20, codeSize: 14, codeFamily: "" }));
});

it("rejects mixed, locked and malformed edits atomically", async () => {
  const local = await LocalState.open();
  const publish = vi.fn();
  const before = await local.readRendererSettings("appearance", () => {});
  for (const command of [
    { patch: { uiFont: { family: "serif" }, codeFont: { size: 17 } } }, { reset: ["uiFont", "terminalFont"] },
    { reset: ["uiFont", "uiFont"] }, { patch: { theme: { light: { surface: "#123456" } } } },
    { patch: { uiFont: { family: "url(file:///font)" } } }, { patch: { uiFont: { size: 12.5 } } },
    { patch: { uiFont: { size: 11 } } }, { patch: { uiFont: { size: 25 } } }, { reset: [], patch: {} },
    { patch: { uiFont: { size: 15, url: "asset:unknown" } } }, { patch: {}, ifRevision: false }
  ]) expect(await executePluginAppearance(local, publish, ["uiFont"], command, async () => true, () => true)).toMatchObject({ ok: false });
  expect(await local.readRendererSettings("appearance", () => {})).toEqual(before);
  expect(publish).not.toHaveBeenCalled();
});

it("does not commit after withdrawal or over another document's newer appearance", async () => {
  const local = await LocalState.open(), other = await LocalState.open();
  const publish = vi.fn();
  const change = { patch: { uiFont: { size: 16 } } };
  let valid = true;
  const apply = (allowed: boolean) => executePluginAppearance(local, publish, ["uiFont"], change, async () => allowed, () => valid);
  expect(await apply(false)).toMatchObject({ ok: false });
  const commit = local.commitRendererSettings.bind(local);
  vi.spyOn(local, "commitRendererSettings").mockImplementationOnce(async (...args) => {
    await other.mutatePreferences(value => ({ ...value, uiSize: 18 }));
    return commit(...args);
  }).mockImplementationOnce((...args) => { valid = false; return commit(...args); });
  expect(await apply(true)).toMatchObject({ ok: false });
  expect(await apply(true)).toMatchObject({ ok: false });
  expect((await other.readRendererSettings("appearance", () => {})).value).toMatchObject({ uiSize: 18 });
  expect(publish).not.toHaveBeenCalled();
});
