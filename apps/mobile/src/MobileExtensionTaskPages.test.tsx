// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtensionCatalogSnapshotSchema, ExtensionCatalogSource, ExtensionInstallState, ExtensionSetupFieldKind, ExtensionSetupState, ExtensionTaskPageSchema } from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_MOBILE_HOME_DISPLAY } from "./home-navigation";
import type { MobileExtensionTransport } from "./mobile-extensions";
import { useMobileExtensionTaskPages } from "./MobileExtensionTaskPages";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const view = vi.hoisted(() => ({ loaded: undefined as (() => void) | undefined }));
vi.mock("./MobileExtensionMainView", () => ({
  MobileExtensionMainView: ({ onPageLoaded, onBack }: { onPageLoaded: () => void; onBack: () => void }) => {
    view.loaded = onPageLoaded;
    return <button onClick={onBack}>Return to tasks</button>;
  }
}));
vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(style: T) => style, hairlineWidth: 1 },
  Pressable: ({ onPress, children, disabled }: { onPress: () => void; children: React.ReactNode; disabled?: boolean }) =>
    <button onClick={onPress} disabled={disabled}>{children}</button>,
  Text: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
  Modal: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  View: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));

type Options = Parameters<typeof useMobileExtensionTaskPages>[0];
const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#333", border: "#aaa", accent: "#444",
  negative: "#e00", brandBackground: "#fff" };
function Home(props: Options) {
  const { header, modal, plugins } = useMobileExtensionTaskPages(props);
  return <>{header}{modal}<output>{JSON.stringify(plugins)}</output></>;
}

function fixture() {
  const extensionId = "extension_" + "1".repeat(32);
  const catalog = create(ExtensionCatalogSnapshotSchema, { revision: { value: 1n }, entries: [{
    extensionId, revision: { value: 3n }, name: "Reporter", installed: true, enabled: true, source: ExtensionCatalogSource.LOCAL,
    installState: ExtensionInstallState.INSTALLED, hostUi: { supportsTaskPages: true },
    setup: { state: ExtensionSetupState.READY, attemptId: "original-review", revision: { value: 1n }, fields: [
      { fieldId: "extension-host-ui", kind: ExtensionSetupFieldKind.CONFIRMATION, label: "Show plugin controls", configured: true }
    ] },
    owner: { kind: { case: "resource", value: { resourceId: "resource", discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: { value: 3n } } } },
    permissions: ["extension-host-ui", "runtime-managed-tasks"].map(permissionId => ({ permissionId, label: permissionId, granted: true }))
  }] });
  const now = Date.now();
  let current = create(ExtensionTaskPageSchema, { pageId: "plugin-page-" + "7".repeat(64), extensionId, installationId: "original",
    extensionRevision: { value: 3n }, pageRevision: { value: 1n }, phase: "running", title: "Dashboard", preview: "Progress",
    updatedAt: { seconds: BigInt(Math.floor(now / 1_000)) }, unread: true });
  const list = vi.fn(async () => [current]);
  const update = vi.fn<NonNullable<MobileExtensionTransport["updateTaskPage"]>>(async (_extension, page, change) => {
    current = { ...page, unread: false, archived: change === true, pageRevision: { ...page.pageRevision!, value: page.pageRevision!.value + 1n } };
    return current;
  });
  const transport = { ownerKey: "computer", listTaskPages: list, openTaskPage: vi.fn(), updateTaskPage: update } as unknown as MobileExtensionTransport;
  const options: Options = { colors, catalog, locale: "en", transport, profileScope: "original-device", status: "active",
    display: DEFAULT_MOBILE_HOME_DISPLAY, search: "", sort: "relevance", now };
  return { options, list, update, catalog, transport, publish() {
    current = { ...current, pageRevision: { ...current.pageRevision!, value: 4n } };
  } };
}

let container: HTMLDivElement, root: Root;
const render = (options: Options) => act(async () => root.render(<Home {...options} />));
const click = (text: string) => act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent?.includes(text))!.click());
beforeEach(() => {
  vi.useFakeTimers();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); view.loaded = undefined; });

it("lists owned plugin pages outside Backend sessions, marks only a loaded revision, archives and restores from its original installation", async () => {
  const { options, update } = fixture();
  await render(options);
  expect(container.textContent).toContain("Dashboard");
  expect(container.textContent).toContain("Unread");
  expect(container.querySelector("output")?.textContent).toBe('[["original","Reporter"]]');
  await click("Dashboard");
  expect(update).not.toHaveBeenCalled();
  await act(async () => view.loaded!());
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ name: "Reporter" }), expect.objectContaining({ unread: true }), "markRead", expect.anything());
  expect(container.textContent).not.toContain("Unread");
  await click("Return to tasks");
  await click("Archive");
  expect(container.textContent).not.toContain("Dashboard");
  await render({ ...options, status: "archived" });
  await click("Restore");
  expect(container.textContent).not.toContain("Dashboard");
  await render(options);
  expect(container.textContent).toContain("Dashboard");
  expect(update.mock.calls.map(call => call[2])).toEqual(["markRead", true, false]);
});

it("filters by title or preview, time and the exact installation on the current device without borrowing a project or a model", async () => {
  const { options } = fixture();
  await render({ ...options, search: "progress", display: { ...options.display, lastActivity: "1d",
    taskSource: [{ profileScope: options.profileScope, installationId: "original" }] } });
  expect(container.textContent).toContain("Dashboard");
  for (const display of [{ taskSource: "ordinary" as const }, { backendId: "model" }, { projectFilter: ["project:other"] },
    { taskSource: [{ profileScope: "other", installationId: "original" }] }, { taskSource: [{ profileScope: options.profileScope, installationId: "retired" }] }]) {
    await render({ ...options, display: { ...options.display, ...display } });
    expect(container.textContent).not.toContain("Dashboard");
  }
  await render({ ...options, now: options.now + 86_400_000, display: { ...options.display, lastActivity: "1d" } });
  expect(container.textContent).not.toContain("Dashboard");
});

it("retires unread callbacks after updates, revocation or a computer switch and never lists from a guest", async () => {
  const { options, list, update, transport, catalog, publish } = fixture();
  await render({ ...options, transport: undefined });
  expect(list).not.toHaveBeenCalled();
  await render(options);
  await click("Dashboard");
  const stale = view.loaded!;
  publish();
  await act(async () => vi.advanceTimersByTimeAsync(8_000));
  await act(async () => { stale(); view.loaded!(); });
  expect(update).not.toHaveBeenCalled();
  await render({ ...options, transport: { ...transport, ownerKey: "other" } });
  expect(container.querySelector("section")).toBeNull();
  await click("Dashboard");
  const retired = view.loaded!;
  catalog.entries[0]!.permissions[0]!.granted = false;
  await render(options);
  expect(container.querySelector("section")).toBeNull();
  expect(container.textContent).not.toContain("Dashboard");
  await act(async () => retired());
  expect(update).not.toHaveBeenCalled();
});
