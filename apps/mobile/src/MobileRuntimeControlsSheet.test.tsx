// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { TaskModelGroupQuotaSchema, AuthenticationState, BackendDescriptorSchema, CapabilitySupport, ModelFavoriteSettingsSchema, ModelSourceDescriptorSchema, ModelSourceKind, PermissionMode,
  ProviderAccountUsageSnapshotSchema, ProviderDescriptorSchema, ContextUsageSchema, SessionSchema, capabilityNames, encodeModelSpeed, type ProviderAccountUsageSnapshot } from "@joko/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileRuntimeControls } from "./mobile-runtime-controls";
import type { MobileProviderUsageTransport } from "./mobile-account-usage";

type MenuItem = { readonly text: string; readonly onPress: () => void };
const { modelAlert, dismiss, platform } = vi.hoisted(() => ({
  modelAlert: vi.fn<(_title: string, _message: unknown, buttons: MenuItem[]) => void>(),
  dismiss: vi.fn(), platform: { OS: "web" }
}));

vi.mock("react-native", async () => {
  const React = await import("react");
  const element = React.createElement;
  const primitive = (tag: "div" | "span") => ({ children }: { readonly children?: ReactNode }) => element(tag, {}, children);
  const ScrollView = React.forwardRef((_props: {
    readonly children?: ReactNode;
    readonly onScroll?: (event: { readonly nativeEvent: { readonly contentOffset: { readonly y: number } } }) => void;
  }, ref) => {
    React.useImperativeHandle(ref, () => ({ scrollTo: () => undefined }));
    return element("div", { "data-scroll-view": "true" }, _props.children);
  });
  return {
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
    Modal: ({ visible, children }: { readonly visible: boolean; readonly children?: ReactNode }) =>
      visible ? element("div", { role: "dialog" }, children) : null,
    Platform: platform, Alert: { alert: modelAlert }, Keyboard: { dismiss },
    Pressable: ({ accessibilityLabel, accessibilityRole, accessibilityState, disabled, onPress, onLongPress, onAccessibilityAction, children }: {
      readonly accessibilityLabel?: string;
      readonly accessibilityRole?: string;
      readonly accessibilityState?: { readonly selected?: boolean };
      readonly disabled?: boolean;
      readonly onPress?: () => void;
      readonly onLongPress?: () => void;
      readonly onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
      readonly children?: ReactNode;
    }) => element("button", {
      "aria-label": accessibilityLabel,
      "aria-checked": accessibilityState?.selected,
      role: accessibilityRole,
      disabled,
      onClick: onPress, onContextMenu: onLongPress,
      onDoubleClick: () => onAccessibilityAction?.({ nativeEvent: { actionName: "favorite" } })
    }, children),
    ScrollView,
    StyleSheet: { create: (styles: unknown) => styles },
    Switch: ({ accessibilityLabel, disabled, value, onValueChange }: {
      readonly accessibilityLabel?: string;
      readonly disabled?: boolean;
      readonly value: boolean;
      readonly onValueChange: (value: boolean) => void;
    }) => element("input", { "aria-label": accessibilityLabel, type: "checkbox", checked: value, disabled,
      onChange: (event: { readonly currentTarget: { readonly checked: boolean } }) => onValueChange(event.currentTarget.checked) }),
    Text: primitive("span"),
    TextInput: ({ accessibilityLabel, editable, onChangeText, value }: {
      readonly accessibilityLabel?: string;
      readonly editable?: boolean;
      readonly onChangeText: (value: string) => void;
      readonly value: string;
    }) => element("input", { "aria-label": accessibilityLabel, disabled: editable === false, value,
      onInput: (event: { readonly currentTarget: { readonly value: string } }) => onChangeText(event.currentTarget.value),
      onChange: () => undefined }),
    View: primitive("div")
  };
});

vi.mock("react-native-safe-area-context", async () => {
  const React = await import("react");
  return {
    SafeAreaView: React.forwardRef(({ children }: { readonly children?: ReactNode }, _ref) =>
      React.createElement("div", {}, children)),
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 })
  };
});

vi.mock("./MobileKeyboardAvoidingView", async () => {
  const React = await import("react");
  return {
    MobileKeyboardAvoidingView: ({ children }: { readonly children?: ReactNode }) => React.createElement("div", {}, children),
    useMobileKeyboardState: () => ({ height: 0, visible: false })
  };
});

import { MobileRuntimeControlsSheet } from "./MobileRuntimeControlsSheet";
import { MobileNewTaskModelSelector } from "./MobileNewTaskModelSelector";
import { MobileTaskModelGroupPicker, useNewTaskGroupDisclosure } from "./MobileTaskModelGroupPicker";

const colors = {
  background: "#fff",
  surface: "#fafafa",
  ink: "#111",
  muted: "#666",
  border: "#ccc",
  accent: "#ff9800",
  negative: "#b00",
  brandBackground: "#fff4df"
};

const controls: MobileRuntimeControls = {
  authorityKey: "authority-one",
  surfaceOwnerKey: "owner-one",
  session: create(SessionSchema, {
    sessionId: "session-one",
    backendId: "backend",
    targetId: "target",
    permissionMode: PermissionMode.ASK
  }),
  backend: create(BackendDescriptorSchema, { backendId: "backend", displayName: "Backend" }),
  models: [{
    key: "alpha/a",
    backendId: "backend",
    providerId: "alpha",
    providerName: "Alpha Provider",
    modelId: "a",
    displayName: "Alpha Model",
    family: "alpha",
    contextWindowTokens: 128_000n,
    maximumOutputTokens: 16_000n,
    efforts: [
      { id: "low", label: "Low", order: 0, default: true },
      { id: "high", label: "High", order: 1, default: false }
    ],
    supportsFastMode: true
  }],
  currentModel: {
    providerId: "alpha",
    providerName: "Alpha Provider",
    modelId: "a",
    displayName: "Alpha Model",
    effortId: "low",
    fastMode: false,
    selectable: true
  },
  canListModels: true,
  canSwitchModel: true,
  canSetEffort: true,
  canSetFastMode: true,
  permissionModes: [PermissionMode.ASK],
  canSetPermission: false,
  canSetPlanMode: false,
  favorites: [{
    favoriteId: "favorite-alpha",
    backendId: "backend",
    providerId: "alpha",
    modelId: "a",
    effortId: "low",
    fastMode: false
  }],
  favoriteRevision: 4n,
  favoritesSeeded: true
};

let host: HTMLDivElement;
let root: Root;
const close = vi.fn();
const setModel = vi.fn(async () => true);
const withdrawFailedModelSwitch = vi.fn(async () => true);
const mutateFavorite = vi.fn(async () => true);

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  close.mockReset();
  setModel.mockClear();
  withdrawFailedModelSwitch.mockClear();
  mutateFavorite.mockClear();
  modelAlert.mockClear();
  dismiss.mockClear();
  platform.OS = "web";
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

async function render(value: MobileRuntimeControls = controls, transport?: MobileProviderUsageTransport, visible = true): Promise<void> {
  await act(async () => root.render(createElement(MobileRuntimeControlsSheet, {
    visible,
    providerUsageTransport: transport,
    controls: value,
    busy: false,
    colors,
    locale: "en",
    onClose: close,
    onSetModel: setModel,
    onWithdrawFailedModelSwitch: withdrawFailedModelSwitch,
    onMutateFavorite: mutateFavorite,
    newFavoriteId: () => "favorite-new",
    onSetPermission: async () => true,
    onSetPlanMode: async () => true,
    onError: vi.fn()
  })));
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
    .find((candidate) => candidate.getAttribute("aria-label") === label);
  expect(found, label).toBeDefined();
  return found!;
}

async function click(label: string): Promise<void> {
  await act(async () => button(label).click());
}

async function clickText(text: string): Promise<void> {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
    .find((candidate) => candidate.textContent?.startsWith(text));
  expect(found, text).toBeDefined();
  await act(async () => found!.click());
}

it("keeps the original model for the failed model switch displayed in the task sheet", async () => {
  await render({ ...controls, failedModelSwitch: { generation: 24n, token: "original-failure" } });
  expect(host.textContent).toContain("Couldn’t check context usage");
  await click("Keep current model");
  expect(withdrawFailedModelSwitch).toHaveBeenCalledExactlyOnceWith(controls.authorityKey, 24n, "original-failure");
  expect(setModel).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
  await render(controls);
  expect(host.textContent).not.toContain("Keep current model");
});

describe("MobileRuntimeControlsSheet model favorites", () => {
  it("keeps the original new-task group expanded after a favorite reconnect and retires the old menu and catalog", async () => {
    const select = vi.fn(), save = vi.fn(async () => true);
    const catalog = vi.fn(async () => ({ revision: "5", groups: [{ id: "work", name: "Phone review" }] }));
    function Form({ owner, generation, epoch }: { owner?: string; generation: bigint; epoch: number }) {
      const disclosure = useNewTaskGroupDisclosure(owner, generation, !owner);
      const transport = owner ? { ownerKey: owner + epoch, list: catalog,
        favorites: { ids: epoch === 1 ? [] : ["work"], revision: BigInt(epoch), save } } : undefined;
      return createElement(MobileNewTaskModelSelector, {
        key: owner ?? "retired", models: controls.models, favorites: undefined, colors, locale: "en", disabled: false,
        onSelect: select, group: { transport, disclosure, onSelect: select }
      });
    }
    const show = async (owner: string | undefined, epoch: number, generation = 1n) => {
      await act(async () => root.render(createElement(Form, { owner, epoch, generation })));
    };
    await show("original", 1);
    await clickText("Model group ·");
    await click("Add favorite · Phone review");
    await act(async () => { button("Phone review").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    const stale = modelAlert.mock.lastCall![2][1]!;
    await show(undefined, 2);
    expect(host.textContent).not.toContain("Phone review");
    await show("original", 2);
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(button("Use a specific model")).toBeTruthy();
    expect(button("Remove favorite · Phone review")).toBeTruthy();
    await act(async () => { stale.onPress(); });
    expect(save).toHaveBeenCalledExactlyOnceWith({ groupId: "work", revision: "5" }, true);
    await show("other", 3);
    expect(host.textContent).not.toContain("Phone review");
    await clickText("Model group ·");
    expect(button("Phone review")).toBeTruthy();
    await show("other", 4, 2n);
    expect(host.textContent).not.toContain("Phone review");
    expect(select).not.toHaveBeenCalled();
  });
  it("retires the original owner group quota on time and sends only the selected group revision", async () => {
    vi.useFakeTimers();
    const select = vi.fn(), quota = create(TaskModelGroupQuotaSchema, { groupId: "work", accountCount: 2, measuredCount: 2, calibratedCount: 2,
      validUntilMs: Date.now() + 5000, availablePercent: 66, cyclePercent: 66, fullUsd: 1500, remainingUsd: 990 });
    const show = async (ownerKey: string) => {
      const transport = { ownerKey, list: async () => ({ revision: "4", groups: [{ id: "work", name: "Work" }],
        quotas: ownerKey === "one" ? [quota] : [] }) };
      await act(async () => root.render(createElement(MobileTaskModelGroupPicker, {
        transport, colors, locale: "en", disabled: false, onSelect: select
      })));
      await clickText("Model group ·");
    };
    await show("one");
    expect(host.textContent).toContain("2 accounts · 66% available · ~$990 left this cycle");
    await show("two");
    expect(host.textContent).not.toContain("~$990");
    await show("one");
    expect(host.textContent).toContain("66%");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(host.textContent).not.toContain("66%");
    await click("Work");
    expect(select).toHaveBeenCalledExactlyOnceWith({ groupId: "work", revision: "4" });
  });
  it.each(["new task", "existing task"])("searches available model groups and filters group-only favorites on %s", async surface => {
    const select = vi.fn(async () => true), save = vi.fn(async () => true);
    const models = [controls.models[0]!, { ...controls.models[0]!, key: "studio", backendId: "studio",
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, nodeId: "two", nodeName: "Studio", displayName: "Gateway" }) }];
    const transport = {
      ownerKey: "computer-a", favorites: { ids: ["work", "removed"], revision: 3n, save },
      list: vi.fn(async () => ({ revision: "7", groups: [{ id: "study", name: "Study team" }, { id: "work", name: "Work team" }] }))
    };
    if (surface === "new task") {
      await act(async () => root.render(createElement(MobileNewTaskModelSelector, {
        models, favorites: undefined, colors, locale: "en", disabled: false, onSelect: async () => {},
        group: { transport, onSelect: select }
      })));
      await click("Model");
    } else {
      await act(async () => root.render(createElement(MobileRuntimeControlsSheet, {
        visible: true, controls: { ...controls, models, unifiedSources: true, favorites: [] }, busy: false, colors, locale: "en", modelGroups: transport,
        onSetModelGroup: select, onClose: close, onSetModel: setModel, onMutateFavorite: mutateFavorite,
        newFavoriteId: () => "unused", onSetPermission: async () => true, onSetPlanMode: async () => true, onError: vi.fn()
      })));
    }
    const search = host.querySelector("input")!;
    const type = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value);
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rows = () => Array.from(host.querySelectorAll("button")).map(item => item.getAttribute("aria-label"))
      .filter(label => label?.endsWith(" team") && !label.includes("favorite"));
    expect(rows()).toEqual(["Work team"]);
    await click("Show models: Studio · Gateway");
    expect(rows()).toEqual([]);
    await click("Show models: Favorites");
    expect(rows()).toEqual(["Work team"]);
    expect(host.querySelector('[aria-label="Alpha Model, Alpha Provider"]')).toBeNull();
    await type("  StUDY ");
    expect(rows()).toEqual(["Study team"]);
    expect(host.textContent).not.toContain("No current models match");
    await click("Add favorite · Study team");
    expect(save).toHaveBeenCalledExactlyOnceWith({ groupId: "study", revision: "7" }, true);
    expect(select).not.toHaveBeenCalled();
    await type("gone");
    expect(rows()).toEqual([]);
    expect(host.textContent).toContain("No current models match");
    await type("");
    expect(rows()).toEqual(["Work team"]);
    await click("Work team");
    expect(select.mock.calls).toEqual([surface === "new task"
      ? [{ groupId: "work", revision: "7" }] : [controls.authorityKey, { groupId: "work", revision: "7" }]]);
    expect(transport.list).toHaveBeenCalledOnce();
    expect(setModel).not.toHaveBeenCalled();
  });

  it("drops a removed group and its open favorite menu immediately on an owner change", async () => {
    const save = vi.fn(async () => true);
    const show = async (ownerKey: string, groups: { id: string; name: string }[]) => {
      const transport = { ownerKey, list: async () => ({ revision: "4", groups }),
        favorites: { ids: ["work"], revision: 2n, save } };
      await act(async () => root.render(createElement(MobileNewTaskModelSelector, {
        models: controls.models, favorites: undefined, colors, locale: "en", disabled: false, onSelect: async () => {},
        group: { transport, onSelect: vi.fn() }
      })));
    };
    await show("one", [{ id: "work", name: "Original team" }]);
    await click("Model");
    await click("Show models: Favorites");
    await act(async () => { button("Original team").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    const stale = modelAlert.mock.lastCall![2][1]!;
    await show("two", [{ id: "other", name: "Other group" }]);
    expect(host.textContent).not.toContain("Original team");
    expect(host.querySelector('[aria-label="Show models: Favorites"]')).toBeNull();
    await act(async () => { stale.onPress(); });
    expect(save).not.toHaveBeenCalled();
  });

  it.each(["new task", "existing task"])("edits a group favorite without changing the route on %s and retires the original menu", async surface => {
    const select = vi.fn(async () => true), save = vi.fn(async () => true);
    const catalog = { revision: "4", groups: [{ id: "study", name: "Study" }, { id: "work", name: "Work" }] };
    const show = async (ownerKey: string, revision: bigint, ids?: string[]) => {
      const transport = { ownerKey, list: async () => catalog, ...(ids && { favorites: { ids, revision, save } }) };
      if (surface === "new task") {
        await act(async () => root.render(createElement(MobileTaskModelGroupPicker, {
          transport, colors, locale: "en", disabled: false, onSelect: select
        })));
      } else {
        await act(async () => root.render(createElement(MobileRuntimeControlsSheet, {
          visible: true, controls, busy: false, colors, locale: "en", modelGroups: transport,
          onSetModelGroup: select, onClose: close, onSetModel: setModel, onMutateFavorite: mutateFavorite,
          newFavoriteId: () => "unused", onSetPermission: async () => true, onSetPlanMode: async () => true, onError: vi.fn()
        })));
      }
    };
    const menu = async () => {
      await act(async () => { button("Work").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
      return modelAlert.mock.lastCall![2][1]!;
    };
    await show("one", 2n, ["work"]);
    await clickText("Model group ·");
    const order = () => Array.from(host.querySelectorAll("button")).map(item => item.getAttribute("aria-label"))
      .filter(item => item === "Work" || item === "Study");
    expect(order()).toEqual(["Work", "Study"]);
    const stale = await menu();
    expect(stale.text).toBe("Remove favorite");
    await show("two", 2n, ["work"]);
    await act(async () => { stale.onPress(); });
    expect(save).not.toHaveBeenCalled();
    await clickText("Model group ·");
    await click("Remove favorite · Work");
    expect(save).toHaveBeenCalledExactlyOnceWith({ groupId: "work", revision: "4" }, false);
    await show("two", 3n, []);
    expect(order()).toEqual(["Study", "Work"]);
    const add = await menu();
    expect(add.text).toBe("Add favorite");
    await act(async () => { add.onPress(); add.onPress(); });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith({ groupId: "work", revision: "4" }, true);
    expect(select).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await show("two", 4n);
    expect(host.querySelector("[aria-label$='· Work']")).toBeNull();
    await click("Work");
    expect(select).toHaveBeenCalledOnce();
    expect(setModel).not.toHaveBeenCalled();
  });

  it.each(["new task", "existing task"] as const)("toggles the exact row favorite on %s and retires a stale menu without applying the model", async surface => {
    platform.OS = "ios";
    const model = { ...controls.models[0]!, canSetEffort: true, canSetFastMode: true };
    const select = vi.fn(async () => undefined), change = vi.fn(async () => undefined);
    const show = async (revision: bigint, effortId: string) => {
      if (surface === "new task") {
        await act(async () => root.render(createElement(MobileNewTaskModelSelector, {
          models: [model], colors, locale: "en", disabled: false, onSelect: select, onFavorite: change,
          favorites: create(ModelFavoriteSettingsSchema, { revision: { value: revision }, favorites: [
            { favoriteId: "favorite-alpha", backendId: "backend", selection: { model: { providerId: "alpha", modelId: "a" }, effortId } }
          ] })
        })));
      } else {
        await render({ ...controls, models: [model], favoriteRevision: revision, favorites: [{ ...controls.favorites[0]!, effortId }] });
      }
    };
    const open = async (type: "contextmenu" | "dblclick", label: string) => {
      const target = button("Alpha Model, Alpha Provider");
      await act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true })); });
      const actions = modelAlert.mock.lastCall?.[2];
      expect(actions?.map(item => item.text)).toEqual(["Cancel", label]);
      return actions![1]!.onPress;
    };
    await show(4n, "low");
    if (surface === "new task") await click("Model");
    expect(dismiss).toHaveBeenCalledOnce();
    const stale = await open("contextmenu", "Remove favorite");
    await show(5n, "high");
    await act(async () => { stale(); });
    expect([change.mock.calls, mutateFavorite.mock.calls]).toEqual([[], []]);
    const add = await open("dblclick", "Add favorite");
    await act(async () => { add(); add(); });
    const item = { backendId: "backend", providerId: "alpha", modelId: "a", effortId: "low", fastMode: false };
    if (surface === "new task") expect(change).toHaveBeenCalledExactlyOnceWith(item, 5n, undefined);
    else expect(mutateFavorite).toHaveBeenCalledExactlyOnceWith("owner-one", 5n,
      { kind: "add", item: { ...item, favoriteId: "favorite-new" } });
    await show(6n, "low");
    const remove = await open("contextmenu", "Remove favorite");
    await act(async () => { remove(); });
    if (surface === "new task") expect(change).toHaveBeenLastCalledWith(item, 6n, "favorite-alpha");
    else expect(mutateFavorite).toHaveBeenLastCalledWith("owner-one", 6n, { kind: "remove", favoriteId: "favorite-alpha" });
    expect(setModel).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    if (surface === "new task") {
      await click("Alpha Model, Alpha Provider");
      await clickText("Remove favorite");
      expect(change).toHaveBeenCalledTimes(3);
      expect(change).toHaveBeenLastCalledWith(item, 6n, "favorite-alpha");
    } else {
      await click("Alpha Model, Alpha Provider");
      await click("Remove favorite");
      expect(mutateFavorite).toHaveBeenCalledTimes(3);
      expect(mutateFavorite).toHaveBeenLastCalledWith("owner-one", 6n, { kind: "remove", favoriteId: "favorite-alpha" });
    }
  });

  it("does not offer quick favorites for shared models or disabled settings", async () => {
    const shared = { ...controls.models[0]!, source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.SHARE, displayName: "Shared" }) };
    for (const value of [{ ...controls, models: [shared] }, { ...controls, favoritesAvailable: false }]) {
      await render(value);
      await act(async () => { button("Alpha Model, Alpha Provider").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    }
    expect(modelAlert).not.toHaveBeenCalled();
    expect(mutateFavorite).not.toHaveBeenCalled();
  });

  it.each(["new task", "existing task"] as const)("identifies usable saved settings before selecting a same-route favorite on %s", async surface => {
    const route = { ...controls.models[0]!, canSetEffort: true, canSetFastMode: true, supportsUltrafastMode: true };
    const identity = { backendId: route.backendId, providerId: route.providerId, modelId: route.modelId };
    const favorites: MobileRuntimeControls["favorites"] = [
      { ...identity, favoriteId: "low-fast", effortId: "low", fastMode: true },
      { ...identity, favoriteId: "high-fast", effortId: "high", fastMode: true },
      { ...identity, favoriteId: "high-ultra", effortId: "high", fastMode: "ultrafast" },
      { ...identity, favoriteId: "plain", fastMode: false }
    ];
    const select = vi.fn(async () => undefined);
    const show = async (model: MobileRuntimeControls["models"][number]) => {
      if (surface === "new task") {
        await act(async () => root.render(createElement(MobileNewTaskModelSelector, { models: [model], colors, locale: "en", disabled: false,
          favorites: create(ModelFavoriteSettingsSchema, { favorites: favorites.map(({ favoriteId, backendId, providerId, modelId, effortId, fastMode }) =>
            ({ favoriteId, backendId, selection: { model: { providerId, modelId }, effortId: effortId ?? "", ...encodeModelSpeed(fastMode) } })) }),
          onSelect: select })));
      } else await render({ ...controls, models: [model], favorites, unifiedSources: true });
    };
    const rows = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-label*="Saved favorite"]'));
    const check = (expected: readonly string[]) => {
      expect(rows()).toHaveLength(expected.length);
      rows().forEach((row, index) => {
        const description = expected[index]!;
        const label = row.getAttribute("aria-label")!;
        expect(label.split("Saved favorite")[1]).toBe(description ? ", " + description : "");
        const captions = Array.from(row.querySelectorAll("span"), item => item.textContent).filter(text => /effort|fast|standard/i.test(text ?? ""));
        expect(captions).toEqual(description ? [description] : []);
      });
    };
    await show(route);
    if (surface === "new task") await click("Model");
    await click("Show models: Favorites");
    check(["Effort Low · Fast", "Effort High · Fast", "Effort High · Ultrafast", ""]);
    await show({ ...route, efforts: route.efforts.map(item => ({ ...item, label: "Balanced" })) });
    check(["Effort Balanced (low) · Fast", "Effort Balanced (high) · Fast", "Effort Balanced (high) · Ultrafast", ""]);
    await show({ ...route, efforts: route.efforts.slice(0, 1), supportsUltrafastMode: false });
    check(["Effort Low · Fast", "Fast", "", ""]);
    await show({ ...route, canSetEffort: false, canSetFastMode: false });
    check(["", "", "", ""]);
    await show(route);
    await act(async () => rows()[2]!.click());
    expect(select).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    await clickText("Apply model settings");
    const expected = { ...identity, effortId: "high", fastMode: "ultrafast" };
    if (surface === "new task") expect(select).toHaveBeenCalledExactlyOnceWith(expected);
    else expect(setModel).toHaveBeenCalledExactlyOnceWith(controls.authorityKey, expected);
    expect(mutateFavorite).not.toHaveBeenCalled();
  });

  it.each(["new task", "existing task"] as const)("filters local model brands and saved favorites together on %s", async surface => {
    const source = create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.LOCAL, displayName: "Gateway" });
    const local = ["openai/gpt-5.3", "openrouter/anthropic/claude-opus-4-7", "models/gemini-3-pro", "Private/gpt-5.3", "opaque"].map(modelId =>
      ({ ...controls.models[0]!, source, key: modelId, modelId, displayName: modelId }));
    const remote = local.map(model => ({ ...model, key: "remote-" + model.key, backendId: "studio", displayName: "Other " + model.modelId,
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, nodeId: "two", nodeName: "Studio", displayName: "Gateway" }) }));
    const favorites = local.slice(0, 3).map(({ modelId }) => ({ ...controls.favorites[0]!, modelId, favoriteId: "saved-" + modelId }));
    const select = vi.fn(async () => undefined);
    const show = async (models: MobileRuntimeControls["models"]) => {
      if (surface === "new task") {
        await act(async () => root.render(createElement(MobileNewTaskModelSelector, { models, colors, locale: "en", disabled: false,
          favorites: create(ModelFavoriteSettingsSchema, { favorites: favorites.map(({ backendId, providerId, modelId, favoriteId }) =>
            ({ backendId, favoriteId, selection: { model: { providerId, modelId } } })) }), onSelect: select })));
      } else await render({ ...controls, models, favorites, unifiedSources: true });
    };
    const rows = () => Array.from(host.querySelectorAll('button[role="radio"]:not([aria-label*="Saved favorite"])'), button => button.textContent);
    const saved = () => Array.from(host.querySelectorAll('button[aria-label*="Saved favorite"]'), button => button.textContent);
    const brands = () => host.querySelectorAll('button[aria-label^="Model brand: "]');
    await show([...local, ...remote]);
    if (surface === "new task") await click("Model");
    expect(brands()).toHaveLength(0);
    await click("Show models: Gateway");
    expect(brands()).toHaveLength(5);
    await click("Model brand: OpenAI");
    expect(rows()).toEqual([expect.stringContaining("openai/gpt-5.3")]);
    expect(saved()).toEqual([expect.stringContaining("openai/gpt-5.3")]);
    await click("Model brand: Private");
    expect(rows()).toEqual([expect.stringContaining("Private/gpt-5.3")]);
    expect(saved()).toHaveLength(0);
    await click("Model brand: Anthropic");
    expect(saved()).toEqual([expect.stringContaining("claude-opus")]);
    await click("Show models: Studio · Gateway");
    expect(brands()).toHaveLength(0);
    expect(rows()).toHaveLength(5);
    await click("Show models: Gateway");
    expect(rows()).toEqual([expect.stringContaining("claude-opus")]);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search task models"]')!;
    const search = async (text: string) => act(async () => {
      input.value = text;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    await search("Other opaque");
    expect(brands()).toHaveLength(0);
    expect(rows()).toEqual([expect.stringContaining("Other opaque")]);
    await search("");
    expect(button("Model brand: Anthropic").getAttribute("aria-checked")).toBe("true");
    await show(local.slice(0, 3));
    await click("Model brand: Google");
    expect(saved()).toEqual([expect.stringContaining("gemini-3-pro")]);
    await click("Model brand: All brands");
    expect(rows()).toHaveLength(3);
    await show(local.slice(0, 2));
    expect(brands()).toHaveLength(0);
    expect(rows()).toHaveLength(2);
    expect(select).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(mutateFavorite).not.toHaveBeenCalled();
  });

  it.each(["new task", "existing task"] as const)("filters exact device and provider routes before subscription folding on %s", async surface => {
    const local = controls.models[0]!;
    const studio = { ...local, key: "studio", backendId: "studio", displayName: "Studio copy", canSetEffort: true,
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, nodeId: "one", nodeName: "Studio",
        displayName: "Alpha", nativeAdapterKind: "pi", duplicateSubscriptionSource: local, coveredSubscriptionSource: local }) };
    const second = { ...local, key: "second", backendId: "other", displayName: "Other copy",
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, nodeId: "two", nodeName: "Studio", displayName: "Alpha" }) };
    const beta = { ...local, key: "beta", backendId: studio.backendId, providerId: "beta", displayName: "Beta copy",
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, nodeId: "one", nodeName: "Studio", displayName: "Beta" }) };
    const share = { ...local, key: "share", backendId: "shared", displayName: "Team copy",
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.SHARE, nodeId: "three", nodeName: "Team", displayName: "Alpha" }) };
    const select = vi.fn(async () => undefined);
    const show = async (models: MobileRuntimeControls["models"]) => {
      if (surface === "new task") {
        await act(async () => root.render(createElement(MobileNewTaskModelSelector, { models, colors, locale: "en", disabled: false,
          favorites: create(ModelFavoriteSettingsSchema, { favorites: [{ favoriteId: "local", backendId: local.backendId,
            selection: { model: { providerId: local.providerId, modelId: local.modelId } } }] }), onSelect: select })));
      } else await render({ ...controls, models, unifiedSources: true });
    };
    const models = [local, studio, second, beta, share];
    await show(models);
    if (surface === "new task") await click("Model");
    const rows = () => Array.from(host.querySelectorAll('button[role="radio"]'), button => button.textContent);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search task models"]')!;
    const search = async (text: string) => act(async () => {
      input.value = text;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    const first = "Show models: Studio · Alpha";
    expect(rows().some(row => row?.includes("Studio copy"))).toBe(false);
    await click("Show models: Favorites");
    expect(host.querySelectorAll('button[aria-label*="Saved favorite"]')).toHaveLength(1);
    expect(rows().some(row => row?.includes("Other copy"))).toBe(false);
    await click(first);
    expect(rows()).toEqual([expect.stringContaining("Studio copy")]);
    expect(host.querySelector('button[aria-label*="Saved favorite"]')).toBeNull();
    await search("Other copy");
    expect(rows()).toEqual([expect.stringContaining("Other copy")]);
    await search("");
    expect(button(first).getAttribute("aria-checked")).toBe("true");
    await search("Other copy");
    await click("Show models: Studio · Beta");
    expect(input.value).toBe("");
    expect(rows()).toEqual([expect.stringContaining("Beta copy")]);
    await click("Show models: Studio · Alpha (2)");
    expect(rows()).toEqual([expect.stringContaining("Other copy")]);
    await click("Show models: Shared · Team · Alpha");
    expect(rows()).toEqual([expect.stringContaining("Team copy")]);
    await show([local, studio, second, beta]);
    expect(button("Show models: All sources").getAttribute("aria-checked")).toBe("true");
    expect(rows().some(row => row?.includes("Team copy"))).toBe(false);
    expect(select).not.toHaveBeenCalled();
    expect(setModel).not.toHaveBeenCalled();
    expect(mutateFavorite).not.toHaveBeenCalled();
    await click(first);
    await clickText("Studio copy");
    if (surface === "existing task") {
      await click("Back");
      expect(rows()).toEqual([expect.stringContaining("Studio copy")]);
      await clickText("Studio copy");
    }
    await clickText("High");
    await clickText("Apply model settings");
    const expected = { backendId: studio.backendId, providerId: studio.providerId, modelId: studio.modelId, effortId: "high", fastMode: false };
    if (surface === "new task") expect(select).toHaveBeenCalledExactlyOnceWith(expected);
    else expect(setModel).toHaveBeenCalledExactlyOnceWith(controls.authorityKey, expected);
  });

  it.each(["new task", "existing task"] as const)("retains exact-machine search and selected routes while folding a covered subscription on %s", async surface => {
    const local = controls.models[0]!;
    const remote = { ...local, key: "studio-model", backendId: "studio", displayName: "Remote copy",
      source: create(ModelSourceDescriptorSchema, { kind: ModelSourceKind.DEVICE, nodeName: "Studio", displayName: "Paid account", nativeAdapterKind: "pi",
        duplicateSubscriptionSource: local, coveredSubscriptionSource: local }) };
    const models = [local, remote];
    if (surface === "new task") {
      await act(async () => root.render(createElement(MobileNewTaskModelSelector, { models, colors, locale: "en", disabled: false,
        favorites: undefined, onSelect: async () => {} })));
      await click("Model");
    } else await render({ ...controls, models, favorites: [] });
    const rows = () => Array.from(host.querySelectorAll('button[role="radio"]'), button => button.textContent);
    expect(rows().some(text => text?.includes("Alpha Model"))).toBe(true);
    expect(rows().some(text => text?.includes("Remote copy"))).toBe(false);
    const search = host.querySelector("input")!;
    await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "Studio"); search.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(rows().filter(text => text?.includes("Remote copy"))).toHaveLength(1);
    if (surface === "existing task") {
      await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(search, ""); search.dispatchEvent(new Event("input", { bubbles: true })); });
      await render({ ...controls, backend: create(BackendDescriptorSchema, { backendId: remote.backendId }), models, favorites: [],
        currentModel: { ...controls.currentModel!, route: remote } });
      expect(rows().filter(text => text?.includes("Remote copy"))).toHaveLength(1);
      expect(rows().some(text => text?.includes("Alpha Model"))).toBe(false);
    }
  });
  it("warns before shrinking the working window in the actual model editor", async () => {
    await render({ ...controls,
      session: create(SessionSchema, { ...controls.session, context: create(ContextUsageSchema, { usedTokens: 9_000n, contextWindowTokens: 100_000n }) }),
      currentModel: { ...controls.currentModel!, providerId: "other-account" },
      models: controls.models.map(route => ({ ...route, ownerWorkingContextTokens: 10_000n, contextWindowMaxTokens: 1_000_000n }))
    });
    await click("Alpha Model, Saved favorite, Effort Low");
    expect(host.textContent).toContain("Current context would use 90% of this window. Earlier messages may be condensed.");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("shows reported capacity separately from the estimated working window in the actual model editor", async () => {
    await render({ ...controls, models: controls.models.map(route => ({ ...route, contextWindowMaxTokens: 1_000_000n, contextWindowSource: "estimated" })) });
    await click("Alpha Model, Saved favorite, Effort Low");
    expect(host.textContent).toContain("128K context");
    expect(host.textContent).toContain("Estimated working window");
    expect(host.textContent).toContain("Maximum capacity: 1M context");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("applies the exact new-task source configuration and keeps the selector available after a failed save", async () => {
    const route = { ...controls.models[0]!, backendId: "opaque-device", key: "other-source-model", canSetEffort: true, canSetFastMode: true };
    const select = vi.fn(async () => { throw new Error("Source changed"); });
    await act(async () => root.render(createElement(MobileNewTaskModelSelector, { models: [route], colors, locale: "en", disabled: false,
      favorites: undefined, onSelect: select, onFavorite: async () => undefined })));
    await click("Model"); await click("Alpha Model, Alpha Provider"); await clickText("High");
    await clickText("Apply model");
    expect(select).toHaveBeenCalledExactlyOnceWith({ backendId: "opaque-device", providerId: "alpha", modelId: "a", effortId: "high", fastMode: false });
    expect(host.textContent).toContain("Source changed"); expect(host.querySelector('input[aria-label="Search task models"]')).not.toBeNull();
  });
  it.each(["new task", "existing task"] as const)("shows only the owning Codex weekly quota on %s model rows and favorites", async surface => {
    vi.useFakeTimers();
    const now = Date.now();
    const seconds = BigInt(Math.floor(now / 1000));
    const route = { ...controls.models[0]!, canSetEffort: true, modelId: "gpt-5.3-codex-spark", displayName: "Spark", source: create(ModelSourceDescriptorSchema,
      { kind: ModelSourceKind.LOCAL, nativeAdapterKind: "codex", displayName: "Codex account" }) };
    const models = [route,
      { ...route, key: "other-model", modelId: "unmatched", displayName: "Unmatched" },
      { ...route, key: "other-runtime", displayName: "Other runtime", source: { ...route.source, nativeAdapterKind: "pi" } },
      { ...route, key: "group-route", displayName: "Group", source: { ...route.source, kind: ModelSourceKind.GROUP } },
      { ...route, key: "other-owner", backendId: "other-backend", displayName: "Other Backend" }
    ];
    const provider = create(ProviderDescriptorSchema, { backendId: route.backendId, providerId: route.providerId,
      authenticationState: AuthenticationState.AUTHENTICATED, version: { generation: 0n, revision: { value: 1n } },
      capabilities: { schemaVersion: "joko.provider.v1", capabilities: [{ name: capabilityNames.providerAccountUsage, support: CapabilitySupport.SUPPORTED }] } });
    const snapshot = create(ProviderAccountUsageSnapshotSchema, { providerId: route.providerId, observedAt: { seconds }, buckets: [
      { id: "codex", secondaryWindow: { usedPercent: 20, windowMinutes: 10_080, resetAt: { seconds: seconds + 604_815n } } },
      { id: "spark-bucket", displayName: "GPT-5.3-Codex-Spark", secondaryWindow: { usedPercent: 90, windowMinutes: 10_080,
        resetAt: { seconds: seconds + 20n } } }
    ] });
    const read = vi.fn<MobileProviderUsageTransport["read"]>().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error("Read failed"));
    const transport = { ownerKey: "codex-owner", providers: [provider], read };
    if (surface === "new task") {
      await act(async () => root.render(createElement(MobileNewTaskModelSelector, { models, colors, locale: "en", disabled: false,
        providerUsageTransport: transport, favorites: create(ModelFavoriteSettingsSchema, { favorites: [{ favoriteId: "spark-favorite",
          backendId: route.backendId, selection: { model: { providerId: route.providerId, modelId: route.modelId }, effortId: "low" } }] }),
        onSelect: async () => undefined, onFavorite: async () => undefined })));
      expect(read).not.toHaveBeenCalled();
      await click("Model");
    } else {
      await render({ ...controls, models, favorites: [{ ...controls.favorites[0]!, modelId: route.modelId }] }, transport);
    }
    expect(read).toHaveBeenCalledExactlyOnceWith(route.backendId, route.providerId, expect.any(AbortSignal));
    const row = (prefix: string) => host.querySelector<HTMLButtonElement>(`button[aria-label^="${prefix},"]`);
    for (const prefix of ["Other runtime", "Group", "Other Backend"]) {
      expect(row(prefix)).not.toBeNull();
      expect(row(prefix)?.textContent).not.toContain("remaining");
    }
    const spark = Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Spark,"]'));
    expect(spark).toHaveLength(2);
    const saved = spark.find(item => item.getAttribute("aria-label")?.includes("Saved favorite"));
    expect(saved?.textContent).toContain("Effort Low");
    expect(saved?.getAttribute("aria-label")).toContain("Effort Low");
    for (const item of spark) {
      expect(item.textContent).toContain("10% remaining · Resets in 20s");
      expect(item.getAttribute("aria-label")).toContain("10% remaining · Resets in 20s");
    }
    expect(row("Unmatched")?.textContent).toContain("80% remaining · Resets in 7d");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    for (const item of spark) expect(item.textContent).not.toContain("remaining");
    expect(row("Unmatched")?.textContent).toContain("Last known account limits · 80% remaining");
    expect(read).toHaveBeenCalledTimes(2);
  });
  it("keeps a same-owner observation marked stale when the visible quota refresh fails", async () => {
    vi.useFakeTimers();
    const provider = create(ProviderDescriptorSchema, { backendId: "backend", providerId: "alpha", displayName: "Alpha",
      authenticationState: AuthenticationState.AUTHENTICATED, version: { generation: 0n, revision: { value: 1n } },
      capabilities: { schemaVersion: "joko.provider.v1", capabilities: [{ name: capabilityNames.providerAccountUsage, support: CapabilitySupport.SUPPORTED }] } });
    const snapshot = create(ProviderAccountUsageSnapshotSchema, { providerId: "alpha", primaryWindow: { usedPercent: 25 },
      observedAt: { seconds: BigInt(Math.floor(Date.now() / 1000)) } });
    const read = vi.fn<MobileProviderUsageTransport["read"]>().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error("Temporary connection failure"));
    await render(controls, { ownerKey: "same-owner", providers: [provider], read });
    expect(host.textContent).toContain("75% remaining");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("75% remaining");
    expect(host.textContent).toContain("Last known account limits");
    expect(host.textContent).toContain("Observed");
    expect(setModel).not.toHaveBeenCalled();
  });

  it("reads catalog account limits only while visible and discards a late response from a retired owner", async () => {
    const provider = create(ProviderDescriptorSchema, { backendId: "backend", providerId: "alpha", displayName: "Alpha",
      authenticationState: AuthenticationState.AUTHENTICATED, version: { generation: 0n, revision: { value: 1n } },
      capabilities: { schemaVersion: "joko.provider.v1", capabilities: [{ name: capabilityNames.providerAccountUsage, support: CapabilitySupport.SUPPORTED }] } });
    let release!: (value: ProviderAccountUsageSnapshot) => void;
    const read = vi.fn((_backendId: string, _providerId: string, _signal: AbortSignal) => new Promise<ProviderAccountUsageSnapshot>(resolve => { release = resolve; }));
    const transport: MobileProviderUsageTransport = { ownerKey: "account-owner-one", providers: [provider], read };
    await render(controls, transport, false);
    expect(read).not.toHaveBeenCalled();
    await render(controls, transport);
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith("backend", "alpha", expect.any(AbortSignal));
    const replacement = { ...transport, ownerKey: "account-owner-two", read: vi.fn(async () => create(ProviderAccountUsageSnapshotSchema, {
      providerId: "alpha", primaryWindow: { usedPercent: 25 }, observedAt: { seconds: BigInt(Math.floor(Date.now() / 1000)) },
      modelWindows: [{ modelId: "a", displayName: "Alpha Model", window: { usedPercent: 40 } },
        { modelId: "a-other", displayName: "Other Model", window: { usedPercent: 99 } }]
    })) };
    await render({ ...controls, surfaceOwnerKey: "owner-two" }, replacement);
    expect(read.mock.calls[0]![2].aborted).toBe(true);
    expect(host.textContent).toContain("75% remaining");
    expect(host.textContent).toContain("60% remaining");
    expect(host.textContent).not.toContain("1% remaining");
    await act(async () => release(create(ProviderAccountUsageSnapshotSchema, { providerId: "alpha", primaryWindow: { usedPercent: 98 } })));
    expect(host.textContent).not.toContain("2% remaining");
    await render({ ...controls, surfaceOwnerKey: "owner-two" }, replacement, false);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(replacement.read).toHaveBeenCalledOnce();
    expect(setModel).not.toHaveBeenCalled();
    expect(mutateFavorite).not.toHaveBeenCalled();
  });

  it("edits a shared favorite without applying it and preserves the search on return", async () => {
    await render();
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search task models"]')!;
    await act(async () => {
      search.value = "Alpha";
      search.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    await click("Alpha Model, Saved favorite, Effort Low");
    await clickText("High");
    await click("Save favorite");

    expect(mutateFavorite).toHaveBeenCalledExactlyOnceWith("owner-one", 4n, {
      kind: "replace",
      item: {
        favoriteId: "favorite-alpha",
        backendId: "backend",
        providerId: "alpha",
        modelId: "a",
        effortId: "high",
        fastMode: false
      }
    });
    expect(setModel).not.toHaveBeenCalled();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Search task models"]')?.value).toBe("Alpha");

    await render({
      ...controls,
      favoriteRevision: 5n,
      favorites: [{ ...controls.favorites[0]!, effortId: "high" }]
    });
    await click("Alpha Model, Saved favorite, Effort High");
    await click("Apply model settings");
    expect(setModel).toHaveBeenCalledExactlyOnceWith("authority-one", {
      providerId: "alpha",
      modelId: "a",
      effortId: "high",
      fastMode: false
    });
    expect(close).toHaveBeenCalledOnce();
  });
});
