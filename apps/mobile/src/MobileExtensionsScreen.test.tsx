// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtensionCatalogSnapshotSchema, ExtensionCatalogSource, ExtensionInstallState, ExtensionSetupFieldKind, ExtensionSetupState, ExtensionTaskPreferencesSchema, InteractionSchema, PermissionDecisionKind, PermissionMode } from "@joko/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MobileExtensionsScreen, type MobileExtensionsScreenProps } from "./MobileExtensionsScreen";
import { MobileExtensionPackages } from "./MobileExtensionPackages";
import { MobilePluginUiNotice } from "./MobilePluginUiNotice";
import { projectMobileExtension } from "./mobile-extensions";
import type {
  MobileExtension,
  MobileExtensionCatalog,
  MobileExtensionComputers,
  MobileExtensionTransport
} from "./mobile-extensions";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const native = vi.hoisted(() => ({
  width: 390,
  state: "active",
  listeners: new Set<(state: string) => void>(),
  back: undefined as undefined | (() => boolean),
  alert: vi.fn(),
  refresh: undefined as undefined | (() => void),
  refreshing: false
}));

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = (tag: string) => ({ accessibilityLabel, accessibilityRole, accessibilityState, testID,
    nestedScrollEnabled: _nestedScrollEnabled, horizontal: _horizontal, visible, transparent: _transparent, animationType: _animationType, onRequestClose: _onRequestClose,
    accessibilityLiveRegion: _accessibilityLiveRegion, selectable: _selectable,
    onPress, disabled, numberOfLines: _numberOfLines, contentContainerStyle: _contentContainerStyle,
    ...props }: Record<string, unknown> & {
      children?: React.ReactNode;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      accessibilityState?: { selected?: boolean; disabled?: boolean };
      onPress?: () => void;
      disabled?: boolean;
      numberOfLines?: number;
      contentContainerStyle?: unknown;
    }) => React.createElement(tag, {
      ...props,
      testid: testID, hidden: visible === false,
      ...(accessibilityLabel ? { "aria-label": accessibilityLabel } : {}),
      ...(accessibilityRole ? { role: accessibilityRole } : {}),
      ...(accessibilityState?.selected === undefined ? {} : { "aria-selected": accessibilityState.selected }),
      ...(accessibilityState?.disabled === undefined ? {} : { "aria-disabled": accessibilityState.disabled }),
      ...(onPress ? { onClick: onPress } : {}),
      ...(disabled ? { disabled: true } : {}),
      "data-native-background": Object.assign({}, ...[props.style].flat()).backgroundColor,
      style: undefined
    }, props.children);
  return {
    ActivityIndicator: () => React.createElement("span", { "data-loading": true }),
    Alert: { alert: native.alert },
    AppState: { get currentState() { return native.state; }, addEventListener: (_name: string, listener: (state: string) => void) => {
      native.listeners.add(listener); return { remove: () => native.listeners.delete(listener) };
    } },
    BackHandler: { addEventListener: (_name: string, handler: () => boolean) => {
      native.back = handler;
      return { remove: () => { if (native.back === handler) native.back = undefined; } };
    } },
    FlatList: ({ data, renderItem, ListEmptyComponent, onRefresh, refreshing }: {
      onRefresh?: () => void;
      refreshing?: boolean;
      data: readonly unknown[];
      renderItem: (value: { item: unknown; index: number }) => React.ReactNode;
      ListEmptyComponent?: React.ReactNode;
    }) => {
      native.refresh = onRefresh;
      native.refreshing = !!refreshing;
      return React.createElement("div", {}, data.length === 0 ? ListEmptyComponent
        : data.map((item, index) => React.createElement(React.Fragment, { key: index }, renderItem({ item, index }))));
    },
    Modal: element("div"),
    Pressable: element("button"),
    ScrollView: element("div"),
    StyleSheet: { create: <T,>(value: T) => value, hairlineWidth: 1 },
    Switch: ({ accessibilityLabel, disabled, value }: { accessibilityLabel: string; disabled: boolean; value: boolean }) =>
      React.createElement("input", { "aria-label": accessibilityLabel, type: "checkbox", checked: value, disabled, readOnly: true }),
    Text: element("span"),
    TextInput: ({ accessibilityLabel, onChangeText, value, editable = true, secureTextEntry = false, testID, autoCorrect, placeholderTextColor: _color,
      ...props }: {
      accessibilityLabel?: string;
      onChangeText?: (value: string) => void;
      value?: string;
      editable?: boolean;
      secureTextEntry?: boolean;
      testID?: string;
      autoCorrect?: boolean;
      placeholderTextColor?: string;
    }) => React.createElement("input", { ...props, value, disabled: !editable, autoCorrect: autoCorrect === undefined ? undefined : autoCorrect ? "on" : "off",
      type: secureTextEntry ? "password" : "text", "data-testid": testID, "aria-label": accessibilityLabel,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChangeText?.(event.target.value), style: undefined }),
    View: element("div"),
    useWindowDimensions: () => ({ width: native.width, height: 844, scale: 1, fontScale: 1 })
  };
});

vi.mock("./MobileExtensionMainView", async () => {
  const React = await import("react");
  return {
    MobileExtensionMainView: ({ extension, onBack }: { readonly extension: MobileExtension; readonly onBack: () => void }) =>
      React.createElement("section", { "data-testid": "main-view" },
        React.createElement("span", {}, `Surface ${extension.name}`),
        React.createElement("button", { "aria-label": "Back to Extension details", onClick: onBack }, "Back"))
  };
});

vi.mock("./MobileExtensionLibrary", async () => {
  const React = await import("react");
  return {
    MobileExtensionLibrary: ({ extension, onBack }: { readonly extension: MobileExtension; readonly onBack: () => void }) =>
      React.createElement("section", { "data-testid": "library-view" },
        React.createElement("span", {}, `Library ${extension.name}`),
        React.createElement("button", { "aria-label": "Back", onClick: onBack }, "Back"))
  };
});

vi.mock("./MobileInteractionSheet", async () => {
  const React = await import("react");
  return { MobileInteractionSheet: (props: React.ComponentProps<typeof import("./MobileInteractionSheet").MobileInteractionSheet>) => {
    const interaction = props.interactions[0];
    return !props.visible || interaction === undefined ? null : React.createElement("button", {
      "aria-label": "Approve displayed plugin request",
      onClick: () => { void props.onResolve(interaction, { kind: "permission", decision: PermissionDecisionKind.ALLOW_ONCE }); }
    }, interaction.interactionId);
  } };
});

const colors: MobileExtensionsScreenProps["colors"] = {
  background: "#fafafa", surface: "#fff", ink: "#111", muted: "#666",
  border: "#ddd", accent: "#f90", negative: "#b00", brandBackground: "#fff0d0"
};
const mail = extensionFixture();
const calendar = extensionFixture({
  extensionId: "extension_11111111111111111111111111111111",
  name: "Calendar",
  description: "Plan meetings.",
  enabled: false,
  mainView: undefined,
  library: undefined,
  sidebarSupported: false,
  sidebarVisible: false,
  tools: [],
  permissions: [],
  commands: [],
  useSupported: false
});

function catalog(extensions: readonly MobileExtension[] = [mail, calendar], recoveredFromCorruption = false): MobileExtensionCatalog {
  return { revision: 4n, recoveredFromCorruption, extensions };
}

function transport(ownerKey = "owner-a", value = catalog()): MobileExtensionTransport {
  return {
    ownerKey,
    pending: [],
    list: vi.fn(async () => value),
    detail: vi.fn(async (expected) => expected),
    setEnabled: vi.fn(async (expected, enabled) => ({
      catalog: catalog(value.extensions.map((extension) => extension.extensionId === expected.extensionId
        ? { ...extension, revision: extension.revision + 1n, enabled } : extension)),
      extension: { ...expected, revision: expected.revision + 1n, enabled }
    })),
    setSidebarVisible: vi.fn(async (expected, sidebarVisible) => ({
      catalog: catalog(value.extensions.map((extension) => extension.extensionId === expected.extensionId
        ? { ...extension, revision: extension.revision + 1n, sidebarVisible } : extension)),
      extension: { ...expected, revision: expected.revision + 1n, sidebarVisible }
    })),
    beginSetup: vi.fn(async (expected) => ({ catalog: value, extension: expected })),
    submitSetupInteraction: vi.fn(async (expected) => ({ catalog: value, extension: expected })),
    saveSetupCredential: vi.fn(async (expected) => ({ catalog: value, extension: expected })),
    completeSetup: vi.fn(async (expected) => ({ catalog: value, extension: expected })),
    cancelSetup: vi.fn(async (expected) => ({ catalog: value, extension: expected })),
    revokeSetup: vi.fn(async (expected) => ({ catalog: value, extension: expected })),
    tasks: vi.fn(() => []),
    useCommand: vi.fn(async (_expected, _command, destination) => destination.kind === "newTask"
      ? { kind: "newTask" as const }
      : { kind: "task" as const, sessionId: destination.sessionId }),
    openMainView: vi.fn(async () => { throw new Error("No main-view fixture was configured."); }),
    readMainViewResource: vi.fn(async () => { throw new Error("No main-view resource fixture was configured."); }),
    probeMainView: vi.fn(async () => { throw new Error("No main-view fixture was configured."); }),
    closeMainView: vi.fn(async () => true),
    openLibrary: vi.fn(async () => { throw new Error("unused"); }),
    callLibrary: vi.fn(async () => { throw new Error("unused"); }),
    closeLibrary: vi.fn(async () => true),
    libraryStatus: vi.fn(async () => { throw new Error("unused"); }),
    loadLibrary: vi.fn(async () => ({ trash: [], grace: [] })),
    validateLibraryLocation: vi.fn(async () => { throw new Error("No Library fixture was configured."); }),
    mutateLibrary: vi.fn(async (_expected, snapshot) => snapshot),
    reconcile: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined)
  };
}

let container: HTMLDivElement;
let root: Root;
const onBack = vi.fn();
const onConnectComputer = vi.fn();
const onOpenNewTask = vi.fn();
const onOpenTask = vi.fn();

async function render(active?: MobileExtensionTransport, computers?: MobileExtensionsScreenProps["computers"], palette = colors) {
  if (!root) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => {
    root.render(createElement(MobileExtensionsScreen, {
      colors: palette, locale: "en", transport: active, computers, onBack, onConnectComputer, onOpenNewTask, onOpenTask
    }));
  });
}

async function press(label: string) {
  const button = Array.from(container.querySelectorAll("button"))
    .find((candidate) => candidate.getAttribute("aria-label") === label);
  expect(button, `Missing accessible button ${label}`).toBeTruthy();
  await act(async () => button!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

async function changeInput(label: string, value: string) {
  const input = container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement | null;
  expect(input, `Missing accessible input ${label}`).toBeTruthy();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function pressTestId(testID: string) {
  const button = container.querySelector(`[testid="${testID}"], [data-testid="${testID}"]`);
  expect(button, `Missing test control ${testID}`).toBeTruthy();
  await act(async () => button!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  root = undefined as unknown as Root;
  native.width = 390;
  native.back = undefined;
  native.refresh = undefined;
  native.refreshing = false;
  native.alert.mockReset();
  native.state = "active"; native.listeners.clear(); vi.useRealTimers();
  onBack.mockReset();
  onConnectComputer.mockReset();
  onOpenNewTask.mockReset();
  onOpenTask.mockReset();
});

describe("MobileExtensionsScreen", () => {
  it("keeps reading reachable Extension catalogs past a slow first computer and stops on directory retirement", async () => {
    const sources = Array.from({ length: 7 }, (_, index) => ({ key: "key-" + index, profileId: "pc-" + index, name: "PC " + index }));
    const finish = new Map<string, () => void>();
    const read = vi.fn<MobileExtensionComputers["read"]>(async (source, signal) => {
      if (source === sources[2]) throw new Error("offline");
      if (source === sources[0] || source === sources[1] || source === sources[5]) {
        await new Promise<void>(resolve => finish.set(source.key, resolve));
      }
      return { isCurrent: () => !signal.aborted, catalog: catalog([mail]) };
    });
    const active = transport(), computers = { selectMarket: vi.fn(), revision: "online", sources, read, open: vi.fn() };
    await render(active, computers);
    const ids = () => read.mock.calls.map(([source]) => source.profileId);
    const initial = ids();
    await act(async () => finish.get("key-1")!());
    expect(container.textContent).toContain("Unavailable: PC 2");
    expect(container.querySelector('button[aria-label="View Mail on PC 4"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="View Mail on PC 0"]')).toBeNull();
    expect(initial).toEqual(["pc-0", "pc-1"]);
    expect(ids()).toEqual(["pc-0", "pc-1", "pc-2", "pc-3", "pc-4", "pc-5"]);
    await render(active);
    expect(read.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
    await act(async () => { finish.get("key-0")!(); finish.get("key-5")!(); });
    expect(read).toHaveBeenCalledTimes(6);
    expect(container.textContent).not.toContain("PC 0");
  });

  it("protects the extension directory heading and unavailable computer notice over wallpaper", async () => {
    const home = { key: "home", profileId: "home", name: "Home" };
    const office = { key: "office", profileId: "office", name: "Office" };
    const computers = { selectMarket: vi.fn(), revision: "offline", sources: [home, office],
      read: vi.fn(async (source: typeof home) => {
        if (source === office) throw new Error("offline");
        return { isCurrent: () => true, catalog: catalog([mail]) };
      }), open: vi.fn() };
    await render(undefined, computers, { ...colors, canvas: "transparent" });
    await press("Switch or add Joko node");
    await press("Switch or add Joko node");
    expect(onConnectComputer).toHaveBeenCalledOnce();
    expect(computers.open).not.toHaveBeenCalled();
    for (const text of ["Extensions", "Unavailable: Office"]) {
      const node = Array.from(container.querySelectorAll("span")).find(element => element.textContent === text);
      expect(node?.closest('[data-native-background="#fff"]'), text).toBeTruthy();
    }
  });

  it("keeps the original extension description and package actions on reading surfaces over wallpaper", async () => {
    const active = transport();
    active.removePackage = vi.fn(async () => catalog([]));
    await render(active, undefined, { ...colors, canvas: "transparent" });
    await press("View Calendar");
    const description = Array.from(container.querySelectorAll("span")).find(node => node.textContent === calendar.description);
    expect(description?.getAttribute("data-native-background")).toBe(colors.surface);
    const remove = container.querySelector('button[aria-label="Remove package"]');
    expect(remove?.closest('[data-native-background="#fff"]')).toBeTruthy();
  });

  it("ranks local Extension use before host recency, then breaks equal host ranks by addition time", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home", recentExtensions: new Map([[mail.extensionId, 2]]) };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office],
      read: vi.fn(async (source: typeof home) => ({ isCurrent: () => true, catalog: catalog(source === home
        ? [mail, { ...calendar, recentIndex: 0, addedAt: 10 }]
        : [{ ...mail, addedAt: 50 }, { ...calendar, recentIndex: 0, addedAt: 20 }]) })), open: vi.fn() };
    await render(transport(), computers);
    const labels = () => Array.from(container.querySelectorAll('button[aria-label^="View "]')).map(button => button.getAttribute("aria-label"));
    expect(labels()).toEqual(["View Mail on Home", "View Calendar on Office", "View Calendar on Home", "View Mail on Office"]);
    await render(transport("one", catalog([{ ...mail, addedAt: 20 }, { ...calendar, addedAt: 40 }])));
    expect(labels()).toEqual(["View Calendar", "View Mail"]);
  });

  it("orders only the matching computer's recently used Extension before untouched lookalikes", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home", recentExtensions: new Map([[calendar.extensionId, 1]]) };
    const office = { key: "office-key", profileId: "office", name: "Office", recentExtensions: new Map([[mail.extensionId, 0]]) };
    const active = transport();
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office],
      read: vi.fn(async () => ({ isCurrent: () => true, catalog: catalog([mail, calendar]) })), open: vi.fn() };
    await render(active, computers);
    const labels = () => Array.from(container.querySelectorAll('button[aria-label^="View "]')).map(button => button.getAttribute("aria-label"));
    expect(labels()).toEqual(["View Mail on Office", "View Calendar on Home", "View Mail on Home", "View Calendar on Office"]);
    await press("Home");
    expect(labels()).toEqual(["View Calendar on Home", "View Mail on Home"]);
    await render({ ...active, recentExtensions: home.recentExtensions });
    expect(labels()).toEqual(["View Calendar", "View Mail"]);
    expect(computers.open).not.toHaveBeenCalled();
  });

  it("picks a separate market computer without changing the installed search, then honors another installed filter", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const available = { ...calendar, installed: false, updateAvailable: false, installState: "available" as const };
    const read = vi.fn<MobileExtensionComputers["read"]>(async (_source, _signal, scope) => ({
      isCurrent: () => true, catalog: catalog(scope === "installed" ? [mail] : [available])
    }));
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office], activeProfileId: home.profileId,
      marketProfileId: office.profileId, read, open: vi.fn() };
    await render(transport(), computers);
    await changeInput("Search Extensions", "a");
    expect(read).toHaveBeenLastCalledWith(office, expect.any(AbortSignal), "all");
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeTruthy();
    await press("Home");
    expect(container.querySelector('button[aria-label="View Calendar on Home"]')).toBeTruthy();
    await press("Available extensions on Home");
    await press("Cancel");
    expect(container.querySelector('button[aria-label="Browse on Office"]')).toBeNull();
    expect(computers.selectMarket).not.toHaveBeenCalled();
    await press("Available extensions on Home");
    await press("Browse on Office");
    expect(container.querySelector('button[aria-label="Available extensions on Office"]')).toBeTruthy();
    expect(computers.selectMarket).toHaveBeenCalledExactlyOnceWith(office);
    expect(container.querySelector('button[aria-label="View Mail on Office"]')).toBeNull();
    expect(container.querySelector('button[aria-label="View Mail on Home"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeTruthy();
    await press("Home");
    expect(container.querySelector('button[aria-label="View Calendar on Home"]')).toBeTruthy();
    await press("All computers");
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeTruthy();
    expect(computers.open).not.toHaveBeenCalled();
  });

  it("keeps the explicit market computer on failure but initially prefers a reachable paired computer", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const read = vi.fn<MobileExtensionComputers["read"]>(async (source) => {
      if (source === office) throw new Error("offline");
      return { isCurrent: () => true, catalog: catalog([]) };
    });
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office], activeProfileId: home.profileId,
      marketProfileId: office.profileId, read, open: vi.fn() };
    await render(transport(), computers);
    await press("Browse available Extensions");
    expect(read).toHaveBeenLastCalledWith(home, expect.any(AbortSignal), "all");
    expect(computers.selectMarket).not.toHaveBeenCalled();
    expect(container.querySelector('button[aria-label="All computers"]')).toBeNull();
    await press("Available extensions on Home");
    await press("Browse on Office");
    expect(container.textContent).toContain("Unavailable: Office");
    await press("Refresh Extensions");
    expect(read).toHaveBeenLastCalledWith(office, expect.any(AbortSignal), "all");
    expect(computers.selectMarket).toHaveBeenCalledExactlyOnceWith(office);
    expect(computers.open).not.toHaveBeenCalled();
  });

  it("searches available Extensions on the filtered computer without switching and ignores the former target", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const available = { ...calendar, installed: false, updateAvailable: false, installState: "available" as const };
    const installed = extensionFixture({ extensionId: "extension_" + "2".repeat(32), name: "Notes", updateAvailable: false, installState: "installed" });
    const active = transport("home-owner");
    active.browse = vi.fn(async () => catalog([{ ...available, name: "Calendar at Home" }]));
    const other = transport("office-owner");
    other.browse = vi.fn(async () => catalog([mail, available]));
    const snapshot = (entries: readonly MobileExtension[]) => ({ isCurrent: () => true, catalog: catalog(entries) });
    let finish!: () => void;
    const read = vi.fn<MobileExtensionComputers["read"]>(async (source, _signal, scope) => {
      if (scope === "installed") return snapshot([mail, installed]);
      if (source === home) await new Promise<void>(resolve => { finish = resolve; });
      return snapshot([mail, installed, source === home ? { ...available, name: "Calendar at Home" } : available]);
    });
    let opened!: () => void;
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office], activeProfileId: home.profileId, read,
      open: vi.fn<MobileExtensionComputers["open"]>(() => new Promise(resolve => {
        opened = () => resolve({ ownerKey: other.ownerKey, catalog: catalog([mail, available]), extension: available });
      })) };
    await render(active, computers);
    await changeInput("Search Extensions", "Cal");
    expect(read).toHaveBeenLastCalledWith(home, expect.any(AbortSignal), "all");
    const previous = read.mock.calls.at(-1)![1];
    await press("Office");
    expect(previous.aborted).toBe(true);
    await act(async () => finish());
    expect(read).toHaveBeenLastCalledWith(office, expect.any(AbortSignal), "all");
    expect(container.textContent).not.toContain("Calendar at Home");
    expect(container.querySelector('button[aria-label="View Mail on Office"]')).toBeNull();
    expect(computers.open).not.toHaveBeenCalled();
    await press("View Calendar on Office");
    expect(computers.open).toHaveBeenCalledExactlyOnceWith(office, available, expect.any(AbortSignal));
    await render(other, computers);
    await act(async () => opened());
    expect(container.textContent).toContain(available.description);
    expect(other.browse).toHaveBeenCalledOnce();
    await press("Back to Extensions");
    expect((container.querySelector('input[aria-label="Search Extensions"]') as HTMLInputElement).value).toBe("Cal");
    await changeInput("Search Extensions", "a");
    expect(container.querySelectorAll('button[aria-label="View Mail on Office"]')).toHaveLength(1);
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeTruthy();
    await changeInput("Search Extensions", "");
    await press("Browse available Extensions");
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="View Mail on Office"]')).toBeNull();
    expect(container.querySelector('button[aria-label="View Notes on Office"]')).toBeNull();
    expect(active.browse).not.toHaveBeenCalled();
    await press("Show installed Extensions");
    expect(container.querySelector('button[aria-label="View Notes on Office"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="View Mail on Office"]')?.textContent).toContain("Update available");
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeNull();
  });

  it("keeps installed results on the named computer when its available packages cannot be read", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const active = transport();
    active.browse = vi.fn(async () => catalog([calendar]));
    const read = vi.fn<MobileExtensionComputers["read"]>(async (source, _signal, scope) => {
      if (scope === "all" && source === office) throw new Error("offline");
      return { isCurrent: () => true, catalog: catalog(source === home ? [calendar] : [mail]) };
    });
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office], activeProfileId: home.profileId, read, open: vi.fn() };
    await render(active, computers);
    await press("Office");
    await changeInput("Search Extensions", "a");
    expect(container.textContent).toContain("Unavailable: Office");
    expect(container.querySelector('button[aria-label="View Mail on Office"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Calendar");
    expect(read.mock.calls.filter(([, , scope]) => scope === "all").map(([source]) => source.key)).toEqual([office.key]);
    expect(active.browse).not.toHaveBeenCalled();
    expect(computers.open).not.toHaveBeenCalled();
  });

  it.each([false, true])("filters available categories without hiding installed search results on paired computers: %s", async paired => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const available = { ...calendar, installed: false, installState: "available" as const, updateAvailable: false, marketCategory: "Planning" };
    const art = { ...available, name: "Maps", extensionId: "extension_" + "3".repeat(32), marketCategory: "Travel" };
    const installed = { ...mail, marketCategory: "Personal" };
    const active = transport("home", catalog([installed]));
    active.browse = vi.fn(async () => catalog([installed, available, art]));
    const read = vi.fn<MobileExtensionComputers["read"]>(async (source, _signal, scope) => ({
      isCurrent: () => true,
      catalog: scope === "installed" ? catalog([installed]) : catalog(source === home ? [installed, available, art] : [installed, art])
    }));
    const computers = { revision: "online", sources: [home, office], activeProfileId: home.profileId,
      selectMarket: vi.fn(), read, open: vi.fn() };
    await render(active, paired ? computers : undefined);
    const row = (name: string, computer = "Home") =>
      container.querySelector(`button[aria-label="View ${name}${paired ? " on " + computer : ""}"]`);
    await press("Browse available Extensions");
    expect(row("Mail")).toBeNull();
    expect(container.textContent).not.toContain("Personal");
    expect(row("Maps")).toBeTruthy();
    await press("Category Planning");
    expect(row("Calendar")).toBeTruthy();
    expect(row("Maps")).toBeNull();
    await changeInput("Search Extensions", "a");
    expect(row("Mail")).toBeTruthy();
    expect(row("Calendar")).toBeTruthy();
    expect(row("Maps")).toBeNull();
    await press("All categories");
    expect(row("Maps")).toBeTruthy();
    await press("Category Planning");
    if (paired) {
      await press("Available extensions on Home");
      await press("Browse on Office");
      expect(row("Maps", "Office")).toBeTruthy();
      expect(row("Calendar")).toBeNull();
      expect(row("Mail")).toBeTruthy();
      expect(container.textContent).not.toContain("Planning");
      expect(computers.open).not.toHaveBeenCalled();
    }
    await changeInput("Search Extensions", "");
    await press("Show installed Extensions");
    expect(container.querySelector('button[aria-label="All categories"]')).toBeNull();
    expect(row("Mail")).toBeTruthy();
    expect(row("Maps")).toBeNull();
  });

  it("distinguishes a failed available directory from no matches and restores it with pull to refresh", async () => {
    const active = transport("home", catalog([mail]));
    const available = { ...calendar, installed: false, installState: "available" as const, updateAvailable: false };
    let complete!: (result: MobileExtensionCatalog) => void;
    active.browse = vi.fn<NonNullable<MobileExtensionTransport["browse"]>>()
      .mockRejectedValueOnce(new Error("private transport details"))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
      .mockRejectedValueOnce(new Error("private transport details"))
      .mockResolvedValue(catalog([]));
    await render(active);
    await press("Browse available Extensions");
    expect(container.textContent).toContain("Extensions could not be loaded.");
    expect(container.textContent).not.toContain("No Extensions match");
    expect(container.textContent).not.toContain("private transport details");
    await act(async () => native.refresh!());
    expect(native.refreshing).toBe(true);
    expect(container.textContent).not.toContain("No Extensions match");
    await act(async () => complete(catalog([mail, available])));
    expect(native.refreshing).toBe(false);
    expect(container.querySelector('button[aria-label="View Calendar"]')).toBeTruthy();
    await press("Refresh Extensions");
    expect(container.textContent).toContain("Couldn't refresh Extensions");
    expect(container.querySelector('button[aria-label="View Calendar"]')).toBeTruthy();
    await act(async () => native.refresh!());
    expect(container.textContent).not.toContain("Couldn't refresh Extensions");
    expect(container.querySelector('button[aria-label="View Calendar"]')).toBeNull();
    expect(active.browse).toHaveBeenCalledTimes(4);
  });

  it("refreshes both original directories on search and does not report an offline market as empty", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    let offline = true;
    const available = { ...calendar, installed: false, installState: "available" as const, updateAvailable: false };
    const read = vi.fn<MobileExtensionComputers["read"]>(async (source, _signal, scope) => {
      if (source === office && scope === "all" && offline) throw new Error("offline");
      return { isCurrent: () => true, catalog: catalog(scope === "installed" ? [mail] : [available]) };
    });
    const computers = { revision: "online", sources: [home, office], activeProfileId: home.profileId,
      selectMarket: vi.fn(), read, open: vi.fn() };
    await render(transport(), computers);
    await press("Browse available Extensions");
    await press("Available extensions on Home");
    await press("Browse on Office");
    expect(container.textContent).toContain("Unavailable: Office");
    expect(container.textContent).not.toContain("No Extensions match");
    await changeInput("Search Extensions", "a");
    expect(container.querySelector('button[aria-label="View Mail on Home"]')).toBeTruthy();
    offline = false;
    read.mockClear();
    await act(async () => native.refresh!());
    expect(read).toHaveBeenCalledTimes(3);
    for (const source of [home, office]) expect(read).toHaveBeenCalledWith(source, expect.any(AbortSignal), "installed");
    expect(read).toHaveBeenCalledWith(office, expect.any(AbortSignal), "all");
    expect(container.querySelector('button[aria-label="View Calendar on Office"]')).toBeTruthy();
    expect(container.textContent).not.toContain("Unavailable: Office");
    expect(computers.open).not.toHaveBeenCalled();
  });

  it("searches installed and available Extensions together on a single computer", async () => {
    const active = transport("single", catalog([mail]));
    const available = { ...calendar, installed: false, installState: "available" as const };
    active.browse = vi.fn(async () => catalog([mail, available]));
    await render(active);
    expect(active.browse).not.toHaveBeenCalled();
    await changeInput("Search Extensions", "a");
    expect(container.querySelector('button[aria-label="View Mail"]')).toBeTruthy();
    await press("View Calendar");
    expect(active.detail).toHaveBeenCalledExactlyOnceWith(available, expect.any(AbortSignal));
    await press("Back to Extensions");
    await changeInput("Search Extensions", "");
    expect(container.querySelector('button[aria-label="View Calendar"]')).toBeNull();
    expect(active.browse).toHaveBeenCalledOnce();
  });

  it("shows same-name Extensions by computer, preserves reachable results and removes only from the opened source", async () => {
    const home = { key: "home-key", profileId: "home", name: "Home" };
    const office = { key: "office-key", profileId: "office", name: "Office" };
    const offline = { key: "offline-key", profileId: "offline", name: "Laptop" };
    const homeTransport = transport("home-owner", catalog([mail]));
    homeTransport.removePackage = vi.fn(async () => catalog([]));
    const officeTransport = transport("office-owner", catalog([mail]));
    officeTransport.removePackage = vi.fn(async () => catalog([]));
    let officeCatalog = catalog([mail]);
    let settle!: (value: { ownerKey: string; extension: MobileExtension; catalog: MobileExtensionCatalog }) => void;
    const computers = { selectMarket: vi.fn(), revision: "online", sources: [home, office, offline],
      read: vi.fn(async (source: typeof home) => {
        if (source === offline) throw new Error("offline");
        return { isCurrent: () => true, catalog: source === office ? officeCatalog : catalog([mail]) };
      }),
      open: vi.fn((_source: typeof home, _extension: MobileExtension, _signal: AbortSignal) =>
        new Promise<Parameters<typeof settle>[0]>(resolve => { settle = resolve; })) };
    await render(homeTransport, computers);
    expect(container.textContent).toContain("Unavailable: Laptop");
    const row = (computer: string) => container.querySelector(`button[aria-label="View Mail on ${computer}"]`);
    expect(row("Home")).toBeTruthy(); expect(row("Office")).toBeTruthy();
    await press("Office");
    expect(row("Home")).toBeNull(); expect(row("Office")).toBeTruthy();
    await press("View Mail on Office");
    expect(computers.open).toHaveBeenCalledExactlyOnceWith(office, mail, expect.any(AbortSignal));
    await render(officeTransport, computers);
    await act(async () => settle({ ownerKey: officeTransport.ownerKey, catalog: officeCatalog, extension: mail }));
    await press("Remove package");
    officeCatalog = catalog([]);
    const buttons = native.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => buttons[1]!.onPress?.());
    expect(officeTransport.removePackage).toHaveBeenCalledExactlyOnceWith(mail, expect.any(AbortSignal));
    expect(homeTransport.removePackage).not.toHaveBeenCalled();
    await press("Back");
    await press("All computers");
    expect(row("Home")).toBeTruthy(); expect(row("Office")).toBeNull();
  });

  it.each([false, true])("adopts a successful uninstall with an available package remaining when browsing is %s", async (browse) => {
    const available = { ...calendar, installed: false, installState: "available" as const };
    const active = transport("owner-package", catalog([mail]));
    active.browse = vi.fn(async () => catalog([mail, available]));
    active.removePackage = vi.fn(async () => catalog([available]));
    await render(active);
    if (browse) await press("Browse available Extensions");
    expect(container.textContent?.includes(available.name)).toBe(browse);
    if (browse) {
      expect(container.querySelector('button[aria-label="View Mail"]')).toBeNull();
      await changeInput("Search Extensions", "a");
      expect(container.querySelector('button[aria-label="View Calendar"]')).toBeTruthy();
    }
    await press("View Mail");
    await press("Remove package");
    const buttons = native.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => buttons[1]!.onPress?.());

    expect(active.removePackage).toHaveBeenCalledExactlyOnceWith(mail, expect.any(AbortSignal));
    expect(container.textContent).not.toContain("Remove package");
    expect(container.textContent).not.toContain(mail.name);
    expect(container.textContent?.includes(available.name)).toBe(browse);
  });

  it("clears the obsolete uninstall detail and failure after the original receipt is recovered on the same owner", async () => {
    const active = transport();
    const unknown = "The package change result is unknown. Check its original operation; it was not resent.";
    active.removePackage = vi.fn(async () => { throw new Error(unknown); });
    await render({ ...active, packageReceiptRevision: 0 });
    await press("View Mail"); await press("Remove package");
    const buttons = native.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => buttons[1]!.onPress?.());
    await render({ ...active, packageReceiptRevision: 0,
      pending: [{ operationId: "remove-original", extensionId: mail.extensionId, kind: "packageRemove", state: "unknown" }] });
    expect(container.textContent).toContain(unknown);
    expect(container.textContent).toContain("Check result");

    vi.mocked(active.list).mockResolvedValue({ ...catalog([calendar]), revision: 5n });
    await render({ ...active, packageReceiptRevision: 1, pending: [] });
    expect(active.list).toHaveBeenCalledTimes(2);
    expect(active.reconcile).not.toHaveBeenCalled();
    expect(active.removePackage).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Calendar");
    expect(container.textContent).not.toContain(unknown);
    expect(container.textContent).not.toContain("Remove package");
  });

  it("offers plugin controls only on the current owner, retires confirmation on task change and lets a deferred user review later", async () => {
    const snapshot = create(ExtensionCatalogSnapshotSchema, { revision: { value: 1n }, entries: [{
      extensionId: mail.extensionId, revision: { value: 1n }, name: "Mail", installed: true, enabled: true, hostUiPromptDeferred: false,
      source: ExtensionCatalogSource.LOCAL, installState: ExtensionInstallState.INSTALLED,
      owner: { kind: { case: "resource", value: { resourceId: "installed", discoveredRevision: "sha256:" + "a".repeat(64), resourceVersion: { value: 2n } } } },
      permissions: [{ permissionId: "extension-host-ui", label: "Controls", description: "Adds a task button" }],
      setup: { state: ExtensionSetupState.READY, attemptId: "original", revision: { value: 3n }, fields: [
        { fieldId: "extension-host-ui", label: "Controls", kind: ExtensionSetupFieldKind.CONFIRMATION }
      ] }
    }] });
    const extension = projectMobileExtension(snapshot.entries[0]!);
    const deferred = { ...extension, revision: 2n, hostUiPromptDeferred: true };
    const decide = vi.fn<NonNullable<MobileExtensionTransport["reviewHostUi"]>>(async (expected, value) => {
      const result = value === "defer" ? deferred : { ...expected, revision: expected.revision + 1n, hostUiPromptDeferred: false,
        permissions: expected.permissions.map(item => ({ ...item, granted: value === "enable" })) };
      return { extension: result, catalog: catalog([result]) };
    });
    const active = { ...transport("owner", catalog([deferred])), reviewHostUi: decide };
    const getTransport = vi.fn(() => active);
    const notice = (scope: string, guest = false) => act(async () => root.render(<MobilePluginUiNotice
      state={{ status: "connected", activeProfileId: "computer", owner: { extensionCatalog: snapshot }, pending: [],
        taskSource: { kind: guest ? "joined" : "own" } } as unknown as Parameters<typeof MobilePluginUiNotice>[0]["state"]}
      colors={colors} locale="en" getTransport={getTransport} scope={scope} />));
    container = document.createElement("div");
    root = createRoot(container);
    await notice("first", true);
    expect(getTransport).not.toHaveBeenCalled();
    await notice("first");
    await press("Enable controls");
    expect(container.textContent).toContain("Adds a task button");
    await notice("second");
    expect(container.textContent).not.toContain("Adds a task button");
    expect(decide).not.toHaveBeenCalled();
    await press("Later");
    expect(decide).toHaveBeenCalledWith(extension, "defer", expect.anything());
    snapshot.entries[0]!.hostUiPromptDeferred = true;
    await notice("new");
    expect(container.textContent).toBe("");
    await render(active);
    await press("View Mail");
    await press("Enable controls");
    await press("Confirm");
    expect(decide).toHaveBeenLastCalledWith(deferred, "enable", expect.anything());
    await press("Disable controls");
    await press("Confirm");
    expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3n }), "disable", expect.anything());
    expect(active.beginSetup).not.toHaveBeenCalled();
  });

  it("browses, searches, and loads authoritative Extension detail", async () => {
    const active = transport();
    await render(active);
    expect(container.textContent).toContain("Mail");
    expect(container.textContent).toContain("Calendar");
    expect(container.textContent).toContain("Ready");

    await press("View Mail");
    expect(active.detail).toHaveBeenCalledWith(mail, expect.any(AbortSignal));
    expect(container.textContent).toContain("Review messages that need attention");
    expect(container.textContent).toContain("Main view");
    expect(container.textContent).toContain("Library");
    expect(container.textContent).toContain("search");
    expect(container.textContent).toContain("Read mail");
    expect(container.textContent).toContain("/review");

    act(() => expect(native.back?.()).toBe(true));
    const input = container.querySelector('input[aria-label="Search Extensions"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "calendar");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).not.toContain("Review Mail");
    expect(container.textContent).toContain("Calendar");
  });

  it("saves a separate plugin inference limit even if the task form is hidden", async () => {
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId, showPreferences: false,
      concurrency: { revision: { value: 7n }, extensionRevision: { value: mail.revision }, limit: 3n } });
    const setInferenceConcurrency = vi.fn<NonNullable<MobileExtensionTransport["setInferenceConcurrency"]>>(async (_plugin, _original, limit) =>
      ({ ...preferences.concurrency!, limit, revision: { ...preferences.concurrency!.revision!, value: 8n } }));
    await render({ ...transport(), getTaskPreferences: async () => preferences, setInferenceConcurrency });
    await press("View Mail");
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Concurrent AI requests"]')!;
    expect(input.value).toBe("3");
    const edit = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await press("Save limit");
    };
    await edit("1.5");
    expect(setInferenceConcurrency).not.toHaveBeenCalled();
    await edit("2");
    expect(setInferenceConcurrency).toHaveBeenCalledExactlyOnceWith(mail, preferences, 2n, expect.any(AbortSignal));
    await edit("");
    expect(setInferenceConcurrency.mock.calls[1]?.[1].concurrency?.revision?.value).toBe(8n);
    expect(setInferenceConcurrency.mock.calls[1]?.[2]).toBeUndefined();
  });
  it("retains the chosen plugin model group and displays the actual execution computer", async () => {
    const local = { backendId: "pi", providerId: "local", modelId: "pi-model" };
    const group = { ...local, modelGroup: "reviewers", selectionKey: "a".repeat(64) };
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId, revision: { value: 7n },
      showPreferences: true, tasksAvailable: true, permissionMode: PermissionMode.ASK, model: local,
      models: [{ name: "Pi model", route: local }, { name: "Reviewers", route: group, sourceName: "Office" }] });
    const setTaskPreferences = vi.fn<NonNullable<MobileExtensionTransport["setTaskPreferences"]>>(async () => preferences);
    await render({ ...transport(), getTaskPreferences: async () => preferences, setTaskPreferences });
    await press("View Mail");
    const choose = (label: string) => act(async () => Array.from(container.querySelectorAll<HTMLButtonElement>('[testid="extensions.task-preferences"] button'))
      .find(button => button.textContent === label)!.click());
    await choose("Pi model · local");
    await choose("Model group · Reviewers · Office");
    expect(container.textContent).toContain("Reviewers · Model group · Office");
    await choose("Save");
    expect(setTaskPreferences).toHaveBeenCalledExactlyOnceWith(mail, preferences, expect.objectContaining(group), PermissionMode.ASK, expect.any(AbortSignal));
  });
  it("keeps the plugin task draft across same-owner renders and shows when the new model changes directories", async () => {
    const model = { backendId: "pi", providerId: "local", modelId: "pi-model" };
    const other = { backendId: "codex", providerId: "local", modelId: "codex-model" };
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId, revision: { value: 7n },
      showPreferences: true, tasksAvailable: true, permissionMode: PermissionMode.ASK, model, targetId: "approved",
      directories: [{ targetId: "approved", backendId: "pi", name: "Approved project" }],
      models: [{ name: "Pi model", route: model }, { name: "Codex model", route: other }] });
    const getTaskPreferences = vi.fn(async () => preferences);
    const setTaskPreferences = vi.fn<NonNullable<MobileExtensionTransport["setTaskPreferences"]>>(async () => preferences);
    const active = { ...transport(), getTaskPreferences, setTaskPreferences };
    await render(active);
    await press("View Mail");
    const pressPreference = (label: string) => act(async () => {
      const button = Array.from(container.querySelectorAll<HTMLButtonElement>('[testid="extensions.task-preferences"] button'))
        .find(value => value.textContent === label || value.textContent === `✓ ${label}`);
      expect(button).toBeDefined();
      button!.click();
    });
    await pressPreference("Accept file edits");
    await pressPreference("Pi model · local");
    await pressPreference("Codex model · codex · local");
    expect(container.textContent).toContain("Saving this model will use the plugin’s private directory for new tasks.");

    await render({ ...active });
    expect(getTaskPreferences).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("✓ Accept file edits");
    await pressPreference("Save");
    expect(setTaskPreferences).toHaveBeenCalledExactlyOnceWith(mail, preferences, expect.objectContaining(other), PermissionMode.ACCEPT_EDITS, expect.any(AbortSignal));
  });

  it("shows a separate group warning before allowing an original messaging project task on mobile", async () => {
    native.alert.mockReset();
    const active = { ...mail, permissions: [{ permissionId: "runtime-targets", label: "Targets", description: "", required: false, granted: true }] };
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: active.extensionId, showPreferences: false,
      revision: { value: 2n }, imPermissionReview: { reviewId: "issued", extensionRevision: { value: active.revision },
        projectLabel: "Directory", conversationLabel: "Team", group: true,
        projectPermission: PermissionMode.ASK, requestedPermission: PermissionMode.AUTO } });
    const reviewImPermission = vi.fn<NonNullable<MobileExtensionTransport["reviewImPermission"]>>(async () =>
      create(ExtensionTaskPreferencesSchema, { extensionId: active.extensionId }));
    await render({ ...transport("owner-a", catalog([active])), getTaskPreferences: async () => preferences, reviewImPermission });
    await press("View Mail");
    await press("Review messaging project access");
    expect(reviewImPermission).not.toHaveBeenCalled();
    expect(native.alert.mock.calls[0]?.[1]).toContain("Other people in the group");
    const decision = (native.alert.mock.calls[0]?.[2] as Array<{ text?: string; onPress?: () => void }>)
      .find(item => item.text === "Allow for one task");
    await act(async () => { decision!.onPress!(); });
    expect(reviewImPermission).toHaveBeenCalledExactlyOnceWith(active, preferences, true, expect.any(AbortSignal));
  });
  it("requires explicit plugin IM confirmation before pairing a Partner direct chat on mobile", async () => {
    native.alert.mockReset();
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId, showPreferences: false,
      im: { extensionRevision: { value: mail.revision }, partners: [{ partnerId: "partner", displayName: "Jane", partnerRevision: { value: 8n },
        bindingRevision: { value: 3n } }], candidates: [{ candidateId: "candidate", label: "Personal" }] } });
    const setImBinding = vi.fn<NonNullable<MobileExtensionTransport["setImBinding"]>>(async () => preferences);
    await render({ ...transport(), getTaskPreferences: async () => preferences, setImBinding });
    await press("View Mail");
    await press("Pair direct chat · Personal");
    expect(setImBinding).not.toHaveBeenCalled();
    expect(native.alert.mock.calls[0]?.[1]).toContain("on your behalf");
    const confirmAction = (native.alert.mock.calls[0]?.[2] as Array<{ text?: string; onPress?: () => void }>)
      .find(item => item.text === "Pair direct chat");
    await act(async () => { confirmAction!.onPress!(); });
    expect(setImBinding).toHaveBeenCalledExactlyOnceWith(mail, preferences, "partner", true, expect.any(AbortSignal), "candidate");
  });
  it("requires explicit confirmation on mobile before saving full access and forwards workerPermissionMode", async () => {
    native.alert.mockReset();
    const model = { backendId: "pi", providerId: "local", modelId: "pi-model" };
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId, revision: { value: 9n },
      showPreferences: true, tasksAvailable: true, permissionMode: PermissionMode.ASK, model,
      models: [{ name: "Pi model", route: model }] });
    const setTaskPreferences = vi.fn<NonNullable<MobileExtensionTransport["setTaskPreferences"]>>(async () => create(ExtensionTaskPreferencesSchema, {
      ...preferences, permissionMode: PermissionMode.BYPASS_PERMISSIONS, workerPermissionMode: PermissionMode.AUTO
    }));
    await render({ ...transport(), getTaskPreferences: async () => preferences, setTaskPreferences });
    await press("View Mail");
    const buttons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[testid="extensions.task-preferences"] button'));
    await act(async () => { buttons().find(button => button.textContent === "Full access")!.click(); });
    const autoButtons = buttons().filter(button => button.textContent === "Automatic approval");
    await act(async () => { autoButtons[autoButtons.length - 1]!.click(); });
    await act(async () => { buttons().find(button => button.textContent === "Save")!.click(); });
    expect(setTaskPreferences).not.toHaveBeenCalled();
    expect(native.alert).toHaveBeenCalledOnce();
    const confirmAction = (native.alert.mock.calls[0]?.[2] as Array<{ text?: string; onPress?: () => void }>)
      .find(item => item.text === "Enable Full access");
    await act(async () => { confirmAction!.onPress!(); });
    expect(setTaskPreferences).toHaveBeenCalledExactlyOnceWith(
      mail, preferences, expect.objectContaining(model), PermissionMode.BYPASS_PERMISSIONS, expect.any(AbortSignal), PermissionMode.AUTO
    );
  });

  it("presents the active plugin permission retry in the installed Extension detail", async () => {
    const preferences = create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId, showPreferences: false,
      writeRequests: [{ taskId: "plugin-task", title: "Mail review", mode: PermissionMode.AUTO }] });
    const approval = create(InteractionSchema, { interactionId: "extension-write-new", sessionId: "plugin-task" });
    let observed = false;
    let finish!: (value: { preferences: typeof preferences; granted: boolean }) => void;
    const result = new Promise<{ preferences: typeof preferences; granted: boolean }>(resolve => { finish = resolve; });
    const resolve = vi.fn(async () => { finish({ preferences: create(ExtensionTaskPreferencesSchema, { extensionId: mail.extensionId }), granted: true }); return true; });
    const retryTaskWriteAccess = vi.fn(() => ({ result, interaction: () => observed ? approval : undefined, resolve, dismiss: async () => false }));
    const active = { ...transport(), getTaskPreferences: async () => preferences, retryTaskWriteAccess };
    await render(active);
    await press("View Mail");
    const button = Array.from(container.querySelectorAll("button")).find(value => value.textContent === "Retry permission · Mail review")!;
    await act(async () => button.click());
    expect(retryTaskWriteAccess).toHaveBeenCalledExactlyOnceWith(mail, "plugin-task", expect.any(AbortSignal));
    expect(container.querySelector('[aria-label="Approve displayed plugin request"]')).toBeNull();

    observed = true;
    await render({ ...active });
    await press("Approve displayed plugin request");
    expect(resolve).toHaveBeenCalledExactlyOnceWith(approval, { kind: "permission", decision: PermissionDecisionKind.ALLOW_ONCE });
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Approve displayed plugin request"]')).toBeNull();
  });

  it("opens a ready Resource main view in the narrow detail pane and returns without losing detail", async () => {
    const active = transport();
    await render(active);
    await press("View Mail");

    await press("Open main view");
    expect(container.querySelector('[data-testid="main-view"]')?.textContent).toContain("Surface Mail");
    act(() => expect(native.back?.()).toBe(true));
    expect(container.querySelector('[data-testid="main-view"]')).toBeNull();
    expect(container.textContent).toContain("Review messages that need attention");

    const unavailable = transport("owner-disabled", catalog([{ ...mail, enabled: false }]));
    await render(unavailable);
    await press("View Mail");
    expect((container.querySelector('[testid="extensions.mainView.open"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the Extension directory available beside a wide main view and retires it on another selection", async () => {
    native.width = 900;
    const active = transport();
    await render(active);
    await press("View Mail");
    await press("Open main view");

    expect(container.querySelector('[data-testid="main-view"]')).not.toBeNull();
    expect(container.querySelector('[testid="extensions.directory"]')).not.toBeNull();
    await press("View Calendar");
    expect(container.querySelector('[data-testid="main-view"]')).toBeNull();
    expect(container.textContent).toContain("Plan meetings");
  });

  it("opens Library management in narrow detail and keeps the directory available in wide mode", async () => {
    const active = transport();
    await render(active);
    await press("View Mail");
    await press("Manage Library");

    expect(container.querySelector('[data-testid="library-view"]')?.textContent).toContain("Library Mail");
    act(() => expect(native.back?.()).toBe(true));
    expect(container.querySelector('[data-testid="library-view"]')).toBeNull();
    expect(container.textContent).toContain("Review messages that need attention");

    native.width = 900;
    await render(active);
    await press("Manage Library");
    expect(container.querySelector('[data-testid="library-view"]')).not.toBeNull();
    expect(container.querySelector('[testid="extensions.directory"]')).not.toBeNull();

    await press("View Calendar");
    expect(container.querySelector('[data-testid="library-view"]')).toBeNull();
    expect(container.textContent).toContain("Plan meetings");
  });

  it("keeps the authoritative descriptor visible while enabled and sidebar changes are pending", async () => {
    const active = transport();
    let finish!: (value: Awaited<ReturnType<MobileExtensionTransport["setEnabled"]>>) => void;
    vi.mocked(active.setEnabled).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(active);
    await press("View Mail");

    await press("Disable Extension");
    expect(active.setEnabled).toHaveBeenCalledWith(mail, false, expect.any(AbortSignal));
    expect(container.textContent).toContain("Saving Extension change");
    expect(container.textContent).toContain("Enabled");
    expect((container.querySelector('button[aria-label="Disable Extension"]') as HTMLButtonElement).disabled).toBe(true);

    const disabled = { ...mail, revision: 2n, enabled: false };
    await act(async () => finish({ catalog: catalog([disabled, calendar]), extension: disabled }));
    expect(container.textContent).toContain("Disabled");
    expect(container.textContent).not.toContain("Saving Extension change");

    await press("Hide from sidebar");
    expect(active.setSidebarVisible).toHaveBeenCalledWith(disabled, false, expect.any(AbortSignal));
    expect(container.textContent).toContain("Hidden from sidebar");
  });

  it("keeps the previous state and exposes an actionable error when a change fails", async () => {
    const active = transport();
    vi.mocked(active.setEnabled).mockRejectedValueOnce(new Error("revision conflict"));
    await render(active);
    await press("View Mail");
    await press("Disable Extension");

    expect(container.textContent).toContain("Extension change failed: revision conflict");
    expect(container.textContent).toContain("Enabled");
    expect(container.textContent).not.toContain("Disabled");
  });

  it("configures fields, clears protected input before upload, completes, revokes, and cancels setup", async () => {
    const setupFields: MobileExtension["setup"]["fields"] = [
      { fieldId: "task-engine-model:example", label: "Local model", description: "", kind: "text", required: false,
        configured: false, options: ["pi / messages / approved"], selectedModel: "" },
      { fieldId: "task-engine-model:empty", label: "Unavailable model", description: "", kind: "text", required: false,
        configured: false, options: [], selectedModel: "" },
      { fieldId: "region", label: "Region", description: "Choose a region", kind: "text", required: true,
        configured: false, options: ["east", "west"] },
      { fieldId: "terms", label: "Terms", description: "Accept the terms", kind: "confirmation", required: true,
        configured: false, options: [] },
      { fieldId: "token", label: "Token", description: "Protected token", kind: "secret", required: true,
        configured: false, options: [] }
    ];
    let current = extensionFixture({ setup: { state: "required", revision: 0n, fields: setupFields } });
    const active = transport("owner-setup", catalog([current, calendar]));
    vi.mocked(active.detail).mockImplementation(async () => current);
    const result = (next: MobileExtension) => {
      current = next;
      return { catalog: catalog([current, calendar]), extension: current };
    };
    vi.mocked(active.beginSetup).mockImplementation(async (expected) => result({
      ...expected,
      revision: expected.revision + 1n,
      setup: { state: "inProgress", attemptId: "attempt-1", revision: 1n, fields: setupFields }
    }));
    vi.mocked(active.submitSetupInteraction).mockImplementation(async (expected, fieldId, value) => result({
      ...expected,
      revision: expected.revision + 1n,
      setup: { ...expected.setup, revision: expected.setup.revision + 1n,
        fields: expected.setup.fields.map((field) => field.fieldId === fieldId
          ? { ...field, configured: field.kind === "confirmation" ? value === true : value !== "",
            ...(field.selectedModel === undefined ? {} : { selectedModel: String(value) }) }
          : field) }
    }));
    let finishCredential!: () => void;
    vi.mocked(active.saveSetupCredential).mockImplementation((expected, fieldId, kind, secret) => {
      expect({ fieldId, kind, secret }).toEqual({
        fieldId: "token", kind: "headerSecret", secret: "temporary-private-value"
      });
      return new Promise((resolve) => { finishCredential = () => resolve(result({
        ...expected,
        revision: expected.revision + 1n,
        setup: { ...expected.setup, revision: expected.setup.revision + 1n,
          fields: expected.setup.fields.map((field) => field.fieldId === fieldId
            ? { ...field, configured: true }
            : field) }
      })); });
    });
    vi.mocked(active.completeSetup).mockImplementation(async (expected) => result({
      ...expected,
      revision: expected.revision + 1n,
      setup: { ...expected.setup, state: "ready", revision: expected.setup.revision + 1n }
    }));
    vi.mocked(active.revokeSetup).mockImplementation(async (expected) => result({
      ...expected,
      revision: expected.revision + 1n,
      setup: { state: "required", revision: expected.setup.revision + 1n,
        fields: expected.setup.fields.map((field) => ({ ...field, configured: false })) }
    }));
    vi.mocked(active.cancelSetup).mockImplementation(async (expected) => result({
      ...expected,
      revision: expected.revision + 1n,
      setup: { ...expected.setup, state: "cancelled", revision: expected.setup.revision + 1n }
    }));

    await render(active);
    await press("View Mail");
    expect(container.textContent).toContain("must be configured");
    await press("Begin setup");
    expect(active.beginSetup).toHaveBeenCalledWith(expect.objectContaining({ setup: expect.objectContaining({ state: "required" }) }),
      expect.any(AbortSignal));
    expect(container.textContent).toContain("Choose a region");
    expect(container.textContent).toContain("Your account may be charged");
    expect(container.textContent).toContain("No compatible model is available");
    expect(container.querySelector('[testid="extensions.setup.input.task-engine-model:empty"]')).toBeNull();
    await press("pi / messages / approved");
    expect(active.submitSetupInteraction).toHaveBeenLastCalledWith(expect.anything(), "task-engine-model:example", "pi / messages / approved", expect.any(AbortSignal));
    await pressTestId("extensions.setup.model.task-engine-model:example.0");
    expect(active.submitSetupInteraction).toHaveBeenLastCalledWith(expect.anything(), "task-engine-model:example", "", expect.any(AbortSignal));
    expect((container.querySelector('[testid="extensions.setup.complete"]') as HTMLButtonElement).disabled).toBe(true);

    await press("west");
    await pressTestId("extensions.setup.save.region");
    expect(active.submitSetupInteraction).toHaveBeenLastCalledWith(expect.anything(), "region", "west", expect.any(AbortSignal));
    await press("Confirm");
    expect(active.submitSetupInteraction).toHaveBeenLastCalledWith(expect.anything(), "terms", true, expect.any(AbortSignal));
    await press("Header secret");
    await changeInput("Token", "temporary-private-value");
    await pressTestId("extensions.setup.save.token");
    expect((container.querySelector('input[aria-label="Token"]') as HTMLInputElement).value).toBe("");
    expect(container.textContent).toContain("Saving Extension change");
    await act(async () => finishCredential());
    expect(active.saveSetupCredential).toHaveBeenCalledOnce();
    expect((container.querySelector('[testid="extensions.setup.complete"]') as HTMLButtonElement).disabled).toBe(false);

    await press("Complete setup");
    expect(container.textContent).toContain("Setup is ready");
    await press("Revoke setup");
    expect(native.alert).toHaveBeenCalledOnce();
    const revokeButtons = native.alert.mock.calls[0]?.[2] as undefined | { onPress?: () => void }[];
    await act(async () => revokeButtons?.[1]?.onPress?.());
    expect(active.revokeSetup).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("must be configured");

    await press("Begin setup");
    await press("Cancel setup");
    expect(active.cancelSetup).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("previous setup attempt was cancelled");
  });

  it("shows unresolved receipts, checks them without replay, and confirms authoritative clearing", async () => {
    const active = {
      ...transport(),
      pending: [{ operationId: "extension-operation", extensionId: mail.extensionId,
        kind: "enabled" as const, state: "unknown" as const }]
    } satisfies MobileExtensionTransport;
    await render(active);
    await press("View Mail");
    expect(container.textContent).toContain("unknown durable result");
    expect((container.querySelector('button[aria-label="Disable Extension"]') as HTMLButtonElement).disabled).toBe(true);

    await press("Check result");
    expect(active.reconcile).toHaveBeenCalledWith("extension-operation", expect.any(AbortSignal));
    expect(active.setEnabled).not.toHaveBeenCalled();

    await press("Verify and clear");
    expect(native.alert).toHaveBeenCalledOnce();
    const buttons = native.alert.mock.calls[0]?.[2] as undefined | { onPress?: () => void }[];
    await act(async () => buttons?.[1]?.onPress?.());
    expect(active.dismiss).toHaveBeenCalledWith("extension-operation", expect.any(AbortSignal));
    expect(active.setEnabled).not.toHaveBeenCalled();
  });

  it("shows recovery evidence and does not adopt a late directory from a retired owner", async () => {
    let finish!: (value: MobileExtensionCatalog) => void;
    const old = transport("owner-old");
    vi.mocked(old.list).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(old);
    const next = transport("owner-new", catalog([calendar], true));
    await render(next);
    expect(container.textContent).toContain("recovered its Extension catalog");
    expect(container.textContent).toContain("Calendar");

    await act(async () => finish(catalog([mail])));
    expect(container.textContent).not.toContain("Review Mail");
    expect(container.textContent).toContain("Calendar");
  });

  it("retires a late detail response and unwinds the narrow detail with Android back", async () => {
    let finish!: (value: MobileExtension) => void;
    const old = transport("owner-old");
    vi.mocked(old.detail).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(old);
    await press("View Mail");

    const next = transport("owner-new", catalog([calendar]));
    await render(next);
    await act(async () => finish(mail));
    expect(container.textContent).not.toContain("Review messages that need attention");
    await press("View Calendar");
    act(() => expect(native.back?.()).toBe(true));
    expect(container.querySelector('input[aria-label="Search Extensions"]')).not.toBeNull();
    act(() => expect(native.back?.()).toBe(true));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("does not adopt a late mutation result from a retired owner", async () => {
    let finish!: (value: Awaited<ReturnType<MobileExtensionTransport["setEnabled"]>>) => void;
    const old = transport("owner-old");
    vi.mocked(old.setEnabled).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(old);
    await press("View Mail");
    await press("Disable Extension");

    const next = transport("owner-new", catalog([calendar]));
    await render(next);
    const disabled = { ...mail, revision: 2n, enabled: false };
    await act(async () => finish({ catalog: catalog([disabled]), extension: disabled }));
    expect(container.textContent).toContain("Calendar");
    expect(container.textContent).not.toContain("Review messages that need attention");
  });

  it("prefills a new task through the exact command handoff without sending", async () => {
    const usable = extensionFixture({
      commands: [{ name: "review", description: "Review mail", sessionId: "advertising-task" }]
    });
    const active = transport("owner-use-new", catalog([usable]));
    vi.mocked(active.tasks).mockReturnValue([{ sessionId: "advertising-task", displayName: "Inbox", targetName: "Mail project" }]);
    await render(active);
    await press("View Mail");
    await press("Use /review");

    expect(container.textContent).toContain("never sent automatically");
    expect(container.textContent).toContain("Inbox");
    await press("Use in new task");

    expect(active.useCommand).toHaveBeenCalledExactlyOnceWith(
      usable,
      usable.commands[0],
      { kind: "newTask" },
      expect.any(AbortSignal)
    );
    expect(onOpenNewTask).toHaveBeenCalledOnce();
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  it("searches applicable live tasks and opens the selected command draft", async () => {
    const usable = extensionFixture({
      commands: [{ name: "review", description: "Review mail", sessionId: "advertising-task" }]
    });
    const active = transport("owner-use-task", catalog([usable]));
    vi.mocked(active.tasks).mockReturnValue([
      { sessionId: "task-alpha", displayName: "Alpha", targetName: "Project One" },
      { sessionId: "task-beta", displayName: "Beta", targetName: "Project Two" }
    ]);
    await render(active);
    await press("View Mail");
    await press("Use /review");
    await changeInput("Search current tasks", "beta");

    expect(container.textContent).not.toContain("Alpha");
    expect(container.textContent).toContain("Beta");
    await press("Use /review in Beta");

    expect(active.useCommand).toHaveBeenCalledExactlyOnceWith(
      usable,
      usable.commands[0],
      { kind: "task", sessionId: "task-beta" },
      expect.any(AbortSignal)
    );
    expect(onOpenTask).toHaveBeenCalledOnce();
    expect(onOpenNewTask).not.toHaveBeenCalled();
  });

  it("keeps a failed handoff actionable and retires an in-flight handoff with its owner", async () => {
    const usable = extensionFixture({
      commands: [{ name: "review", description: "Review mail", sessionId: "advertising-task" }]
    });
    const active = transport("owner-use-old", catalog([usable]));
    vi.mocked(active.tasks).mockReturnValue([{ sessionId: "task-one", displayName: "Inbox", targetName: "Mail project" }]);
    vi.mocked(active.useCommand).mockRejectedValueOnce(new Error("runtime changed"));
    await render(active);
    await press("View Mail");
    await press("Use /review");
    await press("Use /review in Inbox");
    expect(container.textContent).toContain("runtime changed");
    expect(onOpenTask).not.toHaveBeenCalled();

    let fail!: (error: Error) => void;
    vi.mocked(active.useCommand).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await press("Use /review in Inbox");
    const signal = vi.mocked(active.useCommand).mock.calls.at(-1)?.[3];
    const next = transport("owner-use-new", catalog([calendar]));
    await render(next);
    expect(signal?.aborted).toBe(false);
    await act(async () => fail(new Error("owner changed")));
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("runtime changed");
  });

  it("keeps an authenticated task handoff alive through its intentional selection refresh", async () => {
    const usable = extensionFixture({
      commands: [{ name: "review", description: "Review mail", sessionId: "advertising-task" }]
    });
    const active = transport("owner-use-refresh", catalog([usable]));
    vi.mocked(active.tasks).mockReturnValue([{ sessionId: "task-one", displayName: "Inbox", targetName: "Mail project" }]);
    let finish!: (value: { readonly kind: "task"; readonly sessionId: string }) => void;
    vi.mocked(active.useCommand).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await render(active);
    await press("View Mail");
    await press("Use /review");
    await press("Use /review in Inbox");
    const signal = vi.mocked(active.useCommand).mock.calls[0]?.[3];

    await render(undefined);
    expect(signal?.aborted).toBe(false);
    expect(container.textContent).toContain("Preparing the command draft");
    await act(async () => finish({ kind: "task", sessionId: "task-one" }));

    expect(onOpenTask).toHaveBeenCalledOnce();
  });

  it("shows a bounded offline state", async () => {
    await render(undefined);
    expect(container.textContent).toContain("Reconnect to browse Extensions");
    native.state = "background";
    await press("Switch or add Joko node");
    expect(onConnectComputer).not.toHaveBeenCalled();
    native.state = "active";
    await press("Switch or add Joko node");
    await press("Switch or add Joko node");
    expect(onConnectComputer).toHaveBeenCalledOnce();
    expect(onOpenNewTask).not.toHaveBeenCalled();
  });
});

describe("MobileExtensionPackages native confirmation ownership", () => {
  it.each(["disabled", "owner", "revision", "background", "expired"])("rejects a native dialog after %s retirement", async reason => {
    const active = transport(), changed = vi.fn(), extension = extensionFixture();
    active.removePackage = vi.fn(async () => catalog());
    const show = async (next = active, value = extension, disabled = false) => {
      if (!root) { container = document.createElement("div"); document.body.append(container); root = createRoot(container); }
      await act(async () => root.render(createElement(MobileExtensionPackages, { extension: value, transport: next, colors, locale: "en", disabled, onChanged: changed })));
    };
    if (reason === "expired") vi.useFakeTimers();
    await show(); await press("Remove package");
    const buttons = native.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    if (reason === "disabled") await show(active, extension, true);
    else if (reason === "owner") await show({ ...active, ownerKey: "owner-other" });
    else if (reason === "revision") await show(active, { ...extension, revision: extension.revision + 1n });
    else if (reason === "background") {
      await act(async () => { native.state = "background"; native.listeners.forEach(listener => listener("background")); });
      await act(async () => { native.state = "active"; native.listeners.forEach(listener => listener("active")); });
    } else vi.setSystemTime(Date.now() + 60_001);
    await act(async () => buttons[1]!.onPress?.());
    expect(active.removePackage).not.toHaveBeenCalled(); expect(changed).not.toHaveBeenCalled();
  });

  it("submits one original confirmation and ignores repeated native callbacks", async () => {
    const active = transport(), changed = vi.fn(), extension = extensionFixture();
    active.removePackage = vi.fn(async () => catalog([]));
    container = document.createElement("div"); document.body.append(container); root = createRoot(container);
    await act(async () => root.render(createElement(MobileExtensionPackages, { extension, transport: active, colors, locale: "en", disabled: false, onChanged: changed })));
    await press("Remove package");
    const buttons = native.alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
    await act(async () => { buttons[1]!.onPress?.(); buttons[1]!.onPress?.(); });
    expect(active.removePackage).toHaveBeenCalledExactlyOnceWith(extension, expect.any(AbortSignal));
    expect(changed).toHaveBeenCalledExactlyOnceWith(catalog([]));
  });
});

function extensionFixture(overrides: Partial<MobileExtension> = {}): MobileExtension {
  return {
    extensionId: "extension_0123456789abcdef0123456789abcdef",
    revision: 1n,
    owner: {
      kind: "resource",
      resourceId: "resource-mail",
      discoveredRevision: `sha256:${"a".repeat(64)}`,
      resourceRevision: 3n
    },
    source: "local",
    installed: true,
    installState: "updateAvailable",
    name: "Mail",
    version: "1.4.0",
    author: "Joko Labs",
    description: "Review messages that need attention.",
    enabled: true,
    sidebarSupported: true,
    sidebarVisible: true,
    mainView: { title: "Mail", icon: "layout" },
    library: { schemaVersion: 1 },
    tools: [{ name: "search", description: "Search mail", requiresPermission: true }],
    permissions: [{ permissionId: "mail.read", label: "Read mail", description: "Reads selected mail.",
      required: true, granted: true }],
    commands: [{ name: "review", description: "Review mail", sessionId: "" }],
    setup: { state: "ready", revision: 0n, fields: [] },
    useSupported: true,
    updateAvailable: true,
    ...overrides
  };
}
