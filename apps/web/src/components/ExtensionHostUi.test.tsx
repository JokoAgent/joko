// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { SessionView } from "../model.js";
import { ExtensionHostUiScope, ExtensionHostUiSlot } from "./ExtensionHostUi.js";

const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
const roots: Root[] = [];
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); });

const control = { invokesTool: true, position: "composer.header", taskScoped: true, inline: false, status: false };
const entry = { id: "original", revision: 3n, name: "Test", installed: true, enabled: true, installState: "installed", setup: { state: "ready" },
  owner: { kind: "resource" }, hostUi: { contributions: [
    { ...control, contributionId: "dynamic", title: "Plugin options", dynamicItems: true },
    { ...control, contributionId: "select", title: "Priority", options: [{ value: "urgent", title: "Urgent", disabled: false }] }
  ] } };
const choices = { items: [{ value: "one", title: "One", disabled: false }, { value: "two", title: "Two", disabled: true }], selectionToken: "bound" };
function fixture(run: NonNullable<AppController["runExtensionHostUi"]>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  roots.push(root);
  const controller = { state: { activeProfile: { id: "profile", serverId: "server" }, connectionState: "connected", connectionGeneration: 1,
    snapshot: { extensionCatalogRevision: 3n, extensions: [entry] } }, listExtensions: vi.fn(async () => ({ extensions: [entry] })),
    runExtensionHostUi: run } as unknown as AppController;
  return async (generation: bigint) => act(async () => root.render(<ExtensionHostUiScope controller={controller} t={t}
    session={{ id: "task", generation } as SessionView}><ExtensionHostUiSlot position="composer.header" t={t} /></ExtensionHostUiScope>));
}
it("offers only explicit plugin choices and invokes the displayed item on the verified original task", async () => {
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async input => input.list ? choices : undefined);
  await fixture(run)(7n);
  const buttons = Array.from(document.querySelectorAll("button"));
  expect(buttons.map(item => item.textContent)).toEqual(["One", "Two"]);
  expect(buttons[1]!.disabled).toBe(true);
  await act(async () => buttons[0]!.click());
  expect(run.mock.calls[1]?.[0]).toEqual({ extensionId: "original", revision: 3n, sessionId: "task", generation: 7n, kind: "contribution",
    id: "dynamic", value: "one", selectionToken: "bound" });
  const select = document.querySelector("select")!;
  await act(async () => { select.value = "urgent"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(run.mock.calls.at(-1)?.[0]).toMatchObject({ extensionId: "original", sessionId: "task", generation: 7n, id: "select", value: "urgent" });
});
it("retires a late dynamic plugin list on a same-ID generation change", async () => {
  let release!: () => void;
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async input => {
    if (input.generation === 7n) await new Promise<void>(resolve => { release = resolve; });
    return input.generation === 7n ? choices : { selectionToken: "new", items: [] };
  });
  const render = fixture(run);
  await render(7n);
  await render(8n);
  expect(run.mock.calls[0]?.[1].aborted).toBe(true);
  await act(async () => release());
  expect(document.body.textContent).not.toContain("One");
  expect(run.mock.calls[1]?.[0]).toMatchObject({ generation: 8n, list: true });
});
