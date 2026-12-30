// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { CollaborationGoalTreeSchema, CollaborationGoalStatus, CollaborationWorkerStatus, DevicePeerDescriptorSchema, ListCollaborationExecutionTargetsResponseSchema, PermissionMode } from "@joko/contracts";
import { assertExecutionSelection, mobileExecutionTargets, pairedWorkerOpen } from "./mobile-paired-workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MobileCollaborationApi, MobileCollaborationView } from "./mobile-collaboration";
import { MobileWorkerStorage } from "./mobile-worker-storage";
import { Platform } from "react-native";
vi.mock("./MobileCollaborationNativeSheet", () => import("./MobileCollaborationNativeSheet.ios"));
vi.mock("@expo/ui", () => ({ Host: ({ children }: { children: ReactNode }) => children }));
vi.mock("@expo/ui/swift-ui/modifiers", () => Object.fromEntries([
  "accessibilityLabel", "buttonBorderShape", "buttonStyle", "disabled", "font", "foregroundStyle", "frame", "lineLimit",
  "onLongPressGesture", "pickerStyle", "presentationDragIndicator", "tag"
].map(key => [key, (value: unknown) => value])));
vi.mock("@expo/ui/swift-ui", async () => {
  const React = await import("react");
  const content = ({ children }: { children: ReactNode }) => children;
  return { BottomSheet: content, Form: content, Group: content, Text: content,
    Section: ({ children, title }: { children: ReactNode; title?: string }) => React.createElement("section", null, title, children),
    ProgressView: () => null,
    useNativeState: (initial: string) => {
      const [current, set] = React.useState(initial);
      return { current, set };
    },
    TextField: ({ text, placeholder, onTextChange, modifiers }: {
      text: { current: string; set(value: string): void }; placeholder: string; onTextChange(value: string): void; modifiers: unknown[];
    }) => React.createElement("textarea", { "aria-label": placeholder, disabled: modifiers.includes(true), value: text.current,
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => { text.set(event.target.value); onTextChange(event.target.value); } }),
    Button: ({ label, onPress, modifiers }: { label: string; onPress: () => void; modifiers: unknown[] }) =>
      React.createElement("button", { "aria-label": label, onClick: onPress, disabled: modifiers.includes(true) }, label),
    Picker: ({ label, selection, onSelectionChange, children }: { label: string; selection: string; onSelectionChange: (v: string) => void; children: ReactNode }) =>
      React.createElement("select", { "aria-label": label, value: selection, onChange: (e: React.ChangeEvent<HTMLSelectElement>) => onSelectionChange(e.target.value) },
        React.Children.map(children, child => React.isValidElement<{ modifiers: string[]; children: ReactNode }>(child)
          ? React.createElement("option", { value: child.props.modifiers[0] }, child.props.children) : null))
  };
});
vi.mock("react-native", () => ({
  Platform: { get OS() { return "android"; } }, StyleSheet: { create: (value: unknown) => value },
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? createElement("div", null, children) : null,
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children), ScrollView: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  Text: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  Switch: () => null,
  TextInput: ({ value, onChangeText, editable, accessibilityLabel }: { value: string; onChangeText: (value: string) => void; editable: boolean; accessibilityLabel: string }) =>
    createElement("textarea", { value, disabled: !editable, "aria-label": accessibilityLabel, onChange: (event: { target: { value: string } }) => onChangeText(event.target.value) }),
  Pressable: ({ children, onPress, onLongPress, disabled, accessibilityLabel }: { children: ReactNode; onPress?: () => void; onLongPress?: () => void; disabled: boolean; accessibilityLabel?: string }) =>
    createElement("button", { onClick: onPress, onContextMenu: onLongPress, disabled, "aria-label": accessibilityLabel }, children)
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children: ReactNode }) => createElement("div", null, children) }));
vi.mock("./MobileKeyboardAvoidingView", () => ({ MobileKeyboardAvoidingView: ({ children }: { children: ReactNode }) => createElement("div", null, children), useMobileKeyboardState: () => ({ shown: false, height: 0 }) }));
import { MobileCollaborationSheet } from "./MobileCollaborationSheet";
const colors = { background: "#fff", surface: "#fff", ink: "#111", muted: "#666", border: "#ccc", accent: "#f80", negative: "#c00", brandBackground: "#ffe" };
let root: Root, host: HTMLDivElement;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });
function api(view: MobileCollaborationView = { role: "ordinary" }, ownerKey = "owner"): MobileCollaborationApi {
  return { ownerKey, sessionId: "task", generation: 7n, profileId: "profile", writable: true, initialTargetId: "target",
    targets: [{ id: "target", name: "Project", backendId: "backend", backendName: "Backend", models: [], permissionModes: [PermissionMode.AUTO, PermissionMode.ASK, PermissionMode.BYPASS_PERMISSIONS], canSetEffort: false, canSetFastMode: false }],
    restore: vi.fn(async () => undefined), load: vi.fn(async () => view), enable: vi.fn(async (): Promise<MobileCollaborationView> => ({ role: "lead" })), create: vi.fn(), archive: vi.fn(async () => view), end: vi.fn(), openWorker: vi.fn(), openLead: vi.fn(), resolveReport: vi.fn() };
}
async function render(value: MobileCollaborationApi, storage?: MobileWorkerStorage) { await act(async () => root.render(createElement(MobileCollaborationSheet, { visible: true, api: value, storage, colors, locale: "en", disabled: false, onClose() {} }))); }
async function press(label: string) { const button = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(value => value.getAttribute("aria-label") === label);
  expect(button, label).toBeDefined(); await act(async () => button!.click()); }
describe("mobile collaboration native form controller", () => {
  it.each(["android", "ios"] as const)("waits for the selected project's saved model and permissions while the role stays editable on %s", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const value = api(), read = Promise.withResolvers<string | null>();
    const storage = new MobileWorkerStorage({ getItem: () => read.promise, setItem: vi.fn(), removeItem: vi.fn() });
    const model = { providerId: "provider", modelId: "selected", fastMode: false };
    const second = { ...value.targets[0]!, id: "review", backendId: "selected", backendName: "Secondary",
      models: [{ ...model, key: "key", displayName: "Selected", providerName: "Provider", efforts: [], supportsFastMode: false }] };
    await render({ ...value, targets: [...value.targets, second], restore: async () => ({
      role: "developer", initialTask: "Keep my assignment", targetId: "target", permissionMode: PermissionMode.AUTO
    }) }, storage);
    if (platform === "ios") {
      for (const [label, id] of [["Project and backend", "review"], ["Role", "reviewer"]] as const) {
        await act(async () => {
          const picker = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
          picker.value = id; picker.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
    } else {
      await press("Backend · Project"); await press("Secondary · Project");
      await press("Developer"); await press("Reviewer");
    }
    await press("Enable collaboration");
    expect(value.enable).not.toHaveBeenCalled();
    await act(async () => read.resolve(JSON.stringify({ version: 1, backendId: "selected", selections: {
      selected: { model, permissionMode: PermissionMode.BYPASS_PERMISSIONS }
    } })));
    await press("Enable collaboration");
    expect(host.textContent).toContain("Allow full permissions?");
    expect(value.enable).not.toHaveBeenCalled();
    await press("Confirm");
    expect(value.enable).toHaveBeenCalledExactlyOnceWith({ role: "reviewer", initialTask: "Keep my assignment",
      permissionMode: PermissionMode.BYPASS_PERMISSIONS, targetId: "review", model }, expect.any(AbortSignal));
  });

  it("retires a failed preference read after the user returns to the first project", async () => {
    const value = api(), read = Promise.withResolvers<string | null>();
    const storage = new MobileWorkerStorage({ getItem: vi.fn(async (): Promise<string | null> => null).mockReturnValueOnce(read.promise),
      setItem: vi.fn(), removeItem: vi.fn() });
    const second = { ...value.targets[0]!, id: "review", backendId: "selected", backendName: "Secondary" };
    await render({ ...value, targets: [...value.targets, second], restore: async () => ({
      role: "reviewer", initialTask: "Original", targetId: "target", permissionMode: PermissionMode.AUTO
    }) }, storage);
    await press("Backend · Project"); await press("Secondary · Project");
    await press("Secondary · Project"); await press("Backend · Project");
    await act(async () => read.reject(new Error("Unavailable secondary preferences")));
    expect(host.textContent).not.toContain("Unavailable secondary preferences");
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: "target", initialTask: "Original" }), expect.any(AbortSignal));
  });

  it("keeps the previous complete route on read failure and accepts only the new selection after retry", async () => {
    const value = api();
    const storage = new MobileWorkerStorage({ getItem: vi.fn(async () => JSON.stringify({ version: 1, backendId: "selected",
      selections: { selected: { permissionMode: PermissionMode.AUTO } } })).mockRejectedValueOnce(new Error("Cannot read choices")),
      setItem: vi.fn(), removeItem: vi.fn() });
    const second = { ...value.targets[0]!, id: "review", backendId: "selected", backendName: "Secondary" };
    await render({ ...value, targets: [...value.targets, second], restore: async () => ({
      role: "reviewer", initialTask: "Original", targetId: "target", permissionMode: PermissionMode.ASK
    }) }, storage);
    await press("Backend · Project"); await press("Secondary · Project");
    expect(host.textContent).toContain("Cannot read choices");
    expect(host.textContent).toContain("Backend · Project");
    expect(value.enable).not.toHaveBeenCalled();
    await press("Backend · Project"); await press("Secondary · Project");
    expect(host.textContent).not.toContain("Cannot read choices");
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledExactlyOnceWith({ targetId: "review", initialTask: "Original", role: "reviewer",
      permissionMode: PermissionMode.AUTO }, expect.any(AbortSignal));
  });

  it.each(["android", "ios"] as const)("keeps Worker edits made while discovering projects on %s and submits only the selected computer", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const value = api();
    const device = create(DevicePeerDescriptorSchema, { displayName: "Remote E", route: { targetDeviceId: "E", relationId: "C-E",
      targetDeviceRevision: { value: 2n }, relationRevision: { value: 3n }, routeGeneration: 4n } });
    const remote = mobileExecutionTargets(create(ListCollaborationExecutionTargetsResponseSchema, {
      catalog: { serverId: "server-E", supportsWorkerCommands: true, targets: [{ targetId: "target", displayName: "Remote project", backendId: "native-E",
        backendGeneration: 6n, revision: { value: 5n }, models: [{ providerId: "provider-E", modelId: "model-E" }], permissionModes: [PermissionMode.ASK] }] }
    }), device.route!);
    const pending = Promise.withResolvers<typeof remote>(), old = Promise.withResolvers<typeof remote>();
    const projects = vi.fn(() => pending.promise).mockReturnValueOnce(old.promise);
    await render({ ...value, devices: async () => [device], projects, restore: async () => ({
      role: "developer", initialTask: "Old instructions", targetId: "target", permissionMode: PermissionMode.AUTO
    }) });
    const pick = async (label: string, key: string) => act(async () => {
      const picker = host.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
      picker.value = key; picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const choose = (remote: boolean) => platform === "ios" ? pick("Execution computer", remote ? "E" : "") : press(remote ? "Remote E" : "Lead computer");
    const edit = (value: string) => act(async () => {
      const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Initial task (optional)"]')!;
      expect(field.disabled).toBe(false);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await choose(true);
    await edit("Still writing");
    await choose(false);
    await choose(true);
    await edit("Review the patch without pushing");
    if (platform === "ios") await pick("Role", "reviewer");
    else { await press("Developer"); await press("Reviewer"); }
    await act(async () => old.resolve(remote));
    await press("Enable collaboration");
    expect(value.enable).not.toHaveBeenCalled();
    await act(async () => pending.resolve(remote));
    expect(projects).toHaveBeenCalledTimes(2);
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      role: "reviewer", initialTask: "Review the patch without pushing", permissionMode: PermissionMode.ASK,
      placement: expect.objectContaining({ deviceId: "E", backendId: "native-E", targetRevision: "5" }),
      model: { providerId: "provider-E", modelId: "model-E", fastMode: false }
    }), expect.any(AbortSignal));
  });

  it("previews a new task's execution computer without creating a Goal and rechecks the selected project before retaining the form", async () => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue("android");
    const local = api(), device = create(DevicePeerDescriptorSchema, { displayName: "Remote E", route: { targetDeviceId: "E", relationId: "C-E",
      targetDeviceRevision: { value: 2n }, relationRevision: { value: 3n }, routeGeneration: 4n } });
    const catalog = create(ListCollaborationExecutionTargetsResponseSchema, { catalog: { serverId: "E", supportsWorkerCommands: true, targets: [{ targetId: "target", displayName: "E project", backendId: "remote",
      backendGeneration: 1n, revision: { value: 5n }, models: [{ providerId: "E-provider", modelId: "E-model" }] }] } });
    expect(mobileExecutionTargets({ ...catalog, catalog: { ...catalog.catalog!, supportsWorkerCommands: false } }, device.route!)).toEqual([]);
    const execution = { devices: vi.fn(async () => [device]), projects: vi.fn(async () => mobileExecutionTargets(catalog, device.route!)) }, submit = vi.fn(async () => undefined);
    await act(async () => root.render(createElement(MobileCollaborationSheet, { visible: true, colors, locale: "en", disabled: false, onClose() {},
      configure: { ownerKey: "new-lead", profileId: "phone", initialTargetId: "target", targets: local.targets, execution, submit } })));
    await press("Remote E"); expect(submit).not.toHaveBeenCalled();
    catalog.catalog!.targets[0]!.revision!.value += 1n;
    await press("Confirm"); expect(submit).not.toHaveBeenCalled();
    expect(host.textContent).toContain("project or model changed");
    await press("Remote E"); await press("Confirm");
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: "target", placement: expect.objectContaining({ serverId: "E", targetRevision: "6" }),
      model: { providerId: "E-provider", modelId: "E-model", fastMode: false } }));
  });
  it.each(["android", "ios"] as const)("selects the execution computer's project and model for a Lead on %s", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const device = create(DevicePeerDescriptorSchema, { displayName: "Execution computer E", route: { targetDeviceId: "E", relationId: "C-E",
      targetDeviceRevision: { value: 2n }, relationRevision: { value: 3n }, routeGeneration: 4n } });
    const target = mobileExecutionTargets(create(ListCollaborationExecutionTargetsResponseSchema, { supportsWorkerDirectory: true,
      catalog: { serverId: "server-E", supportsWorkerCommands: true, targets: [{ targetId: "target", displayName: "Project on E", backendId: "native-E", backendGeneration: 6n, revision: { value: 5n },
        models: [{ providerId: "provider-E", modelId: "model-E", displayName: "E model", effortIds: ["high"], supportsUltrafastMode: true }], permissionModes: [PermissionMode.BYPASS_PERMISSIONS] }] } }), device.route!);
    const tree = create(CollaborationGoalTreeSchema, { goal: { goalId: "goal", leadSessionId: "lead", status: CollaborationGoalStatus.ACTIVE } });
    const value = api({ role: "lead", tree });
    value.devices = vi.fn(async () => [device]); value.projects = vi.fn(async () => target);
    await render(value); await press("Create worker");
    if (platform === "ios") {
      const choose = async (label: string, key: string) => act(async () => { const picker = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
        picker.value = key; picker.dispatchEvent(new Event("change", { bubbles: true })); });
      await choose("Execution computer", "E"); await choose("Speed", "ultrafast");
    } else { await press("Execution computer E"); await press("Ultrafast"); }
    await press("Create worker");
    expect(value.projects).toHaveBeenCalledWith(expect.objectContaining({ role: "lead" }), device.route, expect.any(AbortSignal));
    expect(value.create).toHaveBeenCalledWith(expect.objectContaining({ tree }), expect.objectContaining({ targetId: "target",
      placement: { deviceId: "E", relationId: "C-E", deviceRevision: "2", relationRevision: "3", routeGeneration: "4", targetRevision: "5", backendGeneration: "6",
        backendId: "native-E", serverId: "server-E", supportsWorkingDirectory: true }, model: { providerId: "provider-E", modelId: "model-E", fastMode: "ultrafast" }, permissionMode: PermissionMode.ASK }), expect.any(AbortSignal));
    expect(value.enable).not.toHaveBeenCalled();
  });
  it.each(["android", "ios"] as const)("restores the Lead computer selection after a remote Worker preset on %s and checks the group again", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const value = api();
    const device = create(DevicePeerDescriptorSchema, { displayName: "Remote E", route: { targetDeviceId: "E", relationId: "C-E",
      targetDeviceRevision: { value: 2n }, relationRevision: { value: 3n }, routeGeneration: 4n } });
    const remote = mobileExecutionTargets(create(ListCollaborationExecutionTargetsResponseSchema, {
      catalog: { serverId: "server-E", supportsWorkerCommands: true, targets: [{ targetId: "target", displayName: "Remote project", backendId: "native-E",
        backendGeneration: 6n, revision: { value: 5n }, models: [{ providerId: "provider-E", modelId: "model-E" }] }] }
    }), device.route!);
    const original = { role: "Reviewer", initialTask: "Read this", targetId: "review", taskModelGroupId: "review-group", permissionMode: PermissionMode.AUTO };
    const group = { revision: "5", groups: [{ id: "review-group", name: "Review" }] };
    const pending = Promise.withResolvers<typeof group>();
    const list = vi.fn(() => pending.promise).mockResolvedValueOnce(group);
    const local = { ...value.targets[0]!, id: "review", backendId: "second", modelGroups: { ownerKey: "lead", list } };
    await render({ ...value, targets: [...value.targets, local], restore: async () => original,
      devices: async () => [device], projects: async () => remote });
    const choose = async (id: string) => {
      if (platform === "android") return press(id ? "Remote E" : "Lead computer");
      const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Execution computer"]')!;
      await act(async () => { picker.value = id; picker.dispatchEvent(new Event("change", { bubbles: true })); });
    };
    await choose("E");
    expect(host.textContent).toContain("Remote project");
    await choose("");
    await press("Enable collaboration");
    expect(value.enable).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve({ ...group, revision: "6" }));
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal));
  });
  it.each(["android", "ios"] as const)("edits the existing Worker on %s without substituting a lost model or the original workspace Backend", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const tree = create(CollaborationGoalTreeSchema, {
      goal: { goalId: "team", status: CollaborationGoalStatus.ACTIVE, leadSessionId: "task", sessionGeneration: 7n, revision: { value: 1n } },
      workers: [{ workerId: "worker", goalId: "team", label: "Reviewer", role: "reviewer", sessionId: "worker-task", sessionGeneration: 3n,
        revision: { value: 5n }, status: CollaborationWorkerStatus.IDLE, route: {
          targetId: "target", backendId: "selected", providerId: "p", modelId: "withdrawn", permissionMode: PermissionMode.ASK
        } }]
    });
    const view: MobileCollaborationView = { role: "lead", tree };
    const value = api(view), change = vi.fn(async () => view);
    const model = { key: "chosen", providerId: "p", providerName: "Provider", modelId: "chosen", displayName: "Chosen",
      efforts: [], supportsFastMode: false, supportsUltrafastMode: true };
    const original = { ...value.targets[0]!, models: [model], modelGroups: { ownerKey: "team",
      list: async () => ({ revision: "23", groups: [{ id: "review", name: "Review group" }] }) } };
    const selected = { ...value.targets[0]!, id: "second", backendId: "selected", backendName: "Selected", canSetFastMode: true, models: [model] };
    await render({ ...value, targets: [original, selected], setWorkerRuntime: change });
    const select = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    const choose = (label: string, key: string) => act(async () => {
      const field = select(label); field.value = key; field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await press("Change runtime · Reviewer");
    expect(host.querySelector<HTMLButtonElement>('[aria-label="Save runtime"]')!.disabled).toBe(true);
    await press("Save runtime");
    expect(change).not.toHaveBeenCalled();
    if (platform === "ios") {
      expect(select("Project and backend").value).toBe("second");
      await choose("Model", "chosen");
      await choose("Speed", "ultrafast");
    } else {
      expect(host.querySelector('[aria-label="Selected · Project"]')).not.toBeNull();
      await press("Model"); await press("Provider · Chosen"); await press("Ultrafast");
    }
    await press("Save runtime");
    expect(change).toHaveBeenCalledWith(view, tree.workers[0], { backendId: "selected", providerId: "p", modelId: "chosen", fastMode: "ultrafast" }, expect.any(AbortSignal));
    await press("Change runtime · Reviewer");
    if (platform === "ios") await choose("Model group", "review");
    else { await press("Model group · Use a specific model"); await press("Review group"); }
    await press("Save runtime");
    expect(change).toHaveBeenCalledTimes(2);
    expect(change).toHaveBeenLastCalledWith(view, tree.workers[0], { taskModelGroup: { groupId: "review", revision: "23" } }, expect.any(AbortSignal));
  });

  it.each(["android", "ios"] as const)("requires the current owner's Worker group before submitting a restored form on %s", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const value = api();
    const restored = { role: "developer", initialTask: "Run review", permissionMode: PermissionMode.ASK, targetId: "target", taskModelGroupId: "review" };
    vi.mocked(value.restore).mockResolvedValue(restored);
    const next = Promise.withResolvers<{ revision: string; groups: { id: string; name: string }[] }>();
    const target = { ...value.targets[0]!, modelGroups: { ownerKey: "catalog", list: () => next.promise } };
    await render({ ...value, targets: [target] });
    await press("Enable collaboration");
    expect(value.enable).not.toHaveBeenCalled();
    await act(async () => next.resolve({ revision: "3", groups: [{ id: "review", name: "Review" }] }));
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledExactlyOnceWith(restored, expect.any(AbortSignal));
    const other = api({ role: "ordinary" }, "other");
    vi.mocked(other.restore).mockResolvedValue(restored);
    await render({ ...other, targets: [{ ...target, modelGroups: { ownerKey: "other-catalog",
      list: async () => ({ revision: "4", groups: [{ id: "different", name: "Review" }] }) } }] });
    await press("Enable collaboration");
    expect(other.enable).not.toHaveBeenCalled();
    if (platform === "ios") {
      const picker = host.querySelector<HTMLSelectElement>('select[aria-label="Model group"]')!;
      await act(async () => { picker.value = ""; picker.dispatchEvent(new Event("change", { bubbles: true })); });
    } else { await press("Model group · review"); await press("Use a specific model"); }
    await press("Enable collaboration");
    expect(other.enable).toHaveBeenCalledExactlyOnceWith({ role: "developer", initialTask: "Run review",
      permissionMode: PermissionMode.ASK, targetId: "target" }, expect.any(AbortSignal));
  });

  it.each(["android", "ios"] as const)("submits Ultrafast on %s for a worker route that has no ordinary Fast tier", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const value = api();
    const route = { key: "chosen", backendId: "backend", providerId: "provider", providerName: "Provider", modelId: "chosen",
      displayName: "Chosen", family: "", contextWindowTokens: 0n, maximumOutputTokens: 0n, efforts: [], supportsFastMode: false, supportsUltrafastMode: true };
    await render({ ...value, targets: [{ ...value.targets[0]!, canSetFastMode: true, models: [route] }] });
    if (platform === "ios") {
      const select = (label: string) => host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      const choose = async (label: string, key: string) => act(async () => { const picker = select(label); picker.value = key; picker.dispatchEvent(new Event("change", { bubbles: true })); });
      await choose("Model", "chosen");
      expect(Array.from(select("Speed").options, option => [option.value, option.text])).toEqual([["false", "Standard"], ["ultrafast", "Ultrafast"]]);
      await choose("Speed", "ultrafast");
    } else {
      await press("Backend default"); await press("Provider · Chosen"); await press("Ultrafast");
      expect(host.querySelector('[aria-label="Fast"]')).toBeNull();
    }
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: PermissionMode.ASK, model: { providerId: "provider", modelId: "chosen", fastMode: "ultrafast" } }), expect.any(AbortSignal));
  });

  it.each([["auto", PermissionMode.AUTO], ["acceptEdits", PermissionMode.ASK], ["", PermissionMode.ASK]] as const)(
    "uses the latest owner preference %s only when supported", async (saved, expected) => {
      const value = api({ role: "ordinary", settings: { $typeName: "joko.v1.CollaborationSettings", workerSoftLimit: 4, workerHardLimit: 12,
        workerIdleReleaseMinutes: 15, customized: true, defaultWorkerPermissionMode: saved } });
      await render({ ...value, targets: [{ ...value.targets[0]!, defaultPermissionMode: PermissionMode.BYPASS_PERMISSIONS }] });
      await press("Enable collaboration");
      expect(value.enable).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: expected }), expect.any(AbortSignal));
    });

  it("follows the current supported permission until explicitly pinned and reconfirms full access on reset", async () => {
    vi.useFakeTimers();
    const settings = { $typeName: "joko.v1.CollaborationSettings" as const, workerSoftLimit: 4, workerHardLimit: 12,
      workerIdleReleaseMinutes: 15, customized: true, defaultWorkerPermissionMode: "auto" };
    const value = api({ role: "ordinary", settings });
    await render(value);
    await press("Follow default · Allow safe actions"); await press("Ask before actions");
    vi.mocked(value.load).mockResolvedValue({ role: "ordinary", settings: { ...settings, defaultWorkerPermissionMode: "bypassPermissions" } });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    await press("Ask before actions"); await press("Follow default · Full access");
    await press("Enable collaboration");
    expect(value.enable).not.toHaveBeenCalled();
    await press("Confirm");
    expect(value.enable).toHaveBeenCalledWith(expect.objectContaining({ followDefault: true, permissionMode: PermissionMode.BYPASS_PERMISSIONS }), expect.any(AbortSignal));
  });
  it("retires the full access prompt if the owner changes the default before confirmation", async () => {
    vi.useFakeTimers();
    const settings = { $typeName: "joko.v1.CollaborationSettings" as const, workerSoftLimit: 4, workerHardLimit: 12,
      workerIdleReleaseMinutes: 15, customized: true, defaultWorkerPermissionMode: "bypassPermissions" };
    const value = api({ role: "ordinary", settings });
    await render(value);
    await press("Enable collaboration");
    expect(host.textContent).toContain("Allow full permissions?");
    vi.mocked(value.load).mockResolvedValue({ role: "ordinary", settings: { ...settings, defaultWorkerPermissionMode: "ask" } });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(host.textContent).not.toContain("Allow full permissions?");
    expect(host.textContent).toContain("Follow default · Ask before actions");
    expect(value.enable).not.toHaveBeenCalled();
    await press("Enable collaboration");
    expect(value.enable).toHaveBeenCalledWith(expect.objectContaining({ followDefault: true, permissionMode: PermissionMode.ASK }), expect.any(AbortSignal));
  });
  it("creates a waiting worker only after explicit full-permission confirmation and keeps the form after partial enable failure", async () => {
    const value = api(); vi.mocked(value.enable).mockRejectedValueOnce(new Error("Worker creation was not confirmed")); await render(value);
    await press("Follow default · Ask before actions"); await press("Full access"); await press("Enable collaboration");
    expect(value.enable).not.toHaveBeenCalled(); expect(host.textContent).toContain("Allow full permissions?");
    await press("Confirm"); expect(host.textContent).toContain("Worker creation was not confirmed");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("");
    await press("Enable collaboration"); await press("Confirm");
    expect(value.enable).toHaveBeenLastCalledWith({ role: "developer", targetId: "target", initialTask: "", permissionMode: PermissionMode.BYPASS_PERMISSIONS }, expect.any(AbortSignal));
    expect(value.enable).toHaveBeenCalledTimes(2);
  });
  it.each([0, 20])("shows worker capacity with idle release %i, opens the original worker, and confirms archive", async idleRelease => {
    const tree = create(CollaborationGoalTreeSchema, { goal: { goalId: "goal", status: CollaborationGoalStatus.ACTIVE }, workers: [{ workerId: "worker", sessionId: "worker-task", label: "reviewer", role: "reviewer", status: CollaborationWorkerStatus.COMPLETED }] });
    const view: MobileCollaborationView = { role: "lead", tree, settings: { $typeName: "joko.v1.CollaborationSettings", workerSoftLimit: 4, workerHardLimit: 12, workerIdleReleaseMinutes: idleRelease, customized: false } };
    const value = api(view); await render(value); expect(host.textContent).toContain("hard limit 12");
    expect(host.textContent).toContain(idleRelease === 0 ? "idle release off" : "idle release 20 min");
    await press("reviewer · Complete"); expect(value.openWorker).toHaveBeenCalledWith(view, tree.workers[0], expect.any(AbortSignal));
    await press("Archive worker · reviewer"); expect(value.archive).not.toHaveBeenCalled(); await press("Confirm");
    expect(value.archive).toHaveBeenCalledWith(view, tree.workers[0], expect.any(AbortSignal));
  });
  it("keeps worker control limited to return-lead and self-archive and rejects a late old-owner form", async () => {
    const tree = create(CollaborationGoalTreeSchema, { goal: { leadSessionId: "lead" }, workers: [{ workerId: "self", sessionId: "task", label: "self", status: CollaborationWorkerStatus.IDLE }] });
    const value = api({ role: "worker", tree, self: tree.workers[0] }); await render(value);
    expect(host.textContent).toContain("read-only"); expect(host.querySelector("textarea")).toBeNull();
    await press("Return to lead"); expect(value.openLead).toHaveBeenCalledOnce(); expect(value.create).not.toHaveBeenCalled();
    const pending = api(); let complete: (value: MobileCollaborationView) => void = () => {};
    vi.mocked(pending.load).mockImplementation(() => new Promise(resolve => { complete = resolve; })); await render(pending);
    const replacement = api({ role: "worker", tree, self: tree.workers[0] }, "replacement"); await render(replacement);
    await act(async () => complete({ role: "ordinary" })); expect(host.querySelector("textarea")).toBeNull();
  });
  it("does not let a poll that started before archive resurrect the worker", async () => {
    vi.useFakeTimers();
    const tree = create(CollaborationGoalTreeSchema, { workers: [{ workerId: "worker", sessionId: "worker-task", label: "reviewer", status: CollaborationWorkerStatus.COMPLETED }] });
    const shown: MobileCollaborationView = { role: "lead", tree }, value = api(shown);
    let complete: (value: MobileCollaborationView) => void = () => {};
    vi.mocked(value.load).mockResolvedValueOnce(shown).mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    vi.mocked(value.archive).mockResolvedValue({ role: "lead", tree: create(CollaborationGoalTreeSchema, {}) });
    await render(value); await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await press("Archive worker · reviewer"); await press("Confirm");
    expect(host.textContent).not.toContain("reviewer · Complete");
    await act(async () => complete(shown)); expect(host.textContent).not.toContain("reviewer · Complete");
  });
  it("shows archived local and paired workers read-only under the Archived section without archive actions", async () => {
    const tree = create(CollaborationGoalTreeSchema, {
      workers: [
        { workerId: "worker-active", sessionId: "session-active", label: "builder", role: "developer", status: CollaborationWorkerStatus.RUNNING },
        { workerId: "worker-archived", sessionId: "session-archived", label: "auditor", role: "reviewer", status: CollaborationWorkerStatus.ARCHIVED }
      ],
      pairedWorkers: [
        { workerId: "paired-archived", label: "remote-qa", role: "tester", deviceId: "mac-2", deviceName: "Mac Studio", state: "archived" }
      ]
    });
    const value = api({ role: "lead", tree });
    await render(value);
    expect(host.textContent).toContain("Archived");
    expect(host.textContent).toContain("auditor · reviewer");
    expect(host.textContent).toContain("remote-qa · tester");
    expect(host.querySelector('[aria-label="Archive worker · auditor"]')).toBeNull();
    expect(host.querySelector('[aria-label="Archive worker · builder"]')).not.toBeNull();
    await press("auditor · Archived");
    expect(value.openWorker).toHaveBeenCalledWith(
      expect.objectContaining({ role: "lead" }),
      expect.objectContaining({ workerId: "worker-archived", sessionId: "session-archived" }),
      expect.any(AbortSignal)
    );
  });
  it.each(["android", "ios"] as const)("selects an execution-node Partner on %s, serializes it in pairedWorkerOpen, rejects stale profileVersion, and displays bound Partner names", async platform => {
    vi.spyOn(Platform, "OS", "get").mockReturnValue(platform);
    const device = create(DevicePeerDescriptorSchema, {
      displayName: "Execution computer E",
      route: { targetDeviceId: "E", relationId: "C-E", targetDeviceRevision: { value: 2n }, relationRevision: { value: 3n }, routeGeneration: 4n }
    });
    const targets = mobileExecutionTargets(create(ListCollaborationExecutionTargetsResponseSchema, {
      catalog: {
        serverId: "server-E",
        supportsWorkerCommands: true,
        partners: [{ id: "partner-arch", displayName: "Architect", profileVersion: 4n }],
        targets: [{
          targetId: "target", displayName: "Project on E", backendId: "native-E", backendGeneration: 6n, revision: { value: 5n },
          models: [{ providerId: "provider-E", modelId: "model-E", displayName: "E model" }],
          permissionModes: [PermissionMode.ASK],
        }],
      },
    }), device.route!);
    const tree = create(CollaborationGoalTreeSchema, {
      goal: { goalId: "goal", leadSessionId: "lead", revision: { value: 1n }, status: CollaborationGoalStatus.ACTIVE },
      pairedWorkers: [{
        workerId: "pw-1", label: "arch-1", role: "developer", deviceId: "E", deviceName: "Execution computer E", state: "ready",
        project: {
          serverId: "server-E", backendId: "native-E", backendGeneration: 6n, targetId: "target", targetRevision: { value: 5n },
          providerId: "provider-E", modelId: "model-E", permissionMode: PermissionMode.ASK,
          partner: { id: "partner-arch", displayName: "Architect", profileVersion: 4n },
        },
      }],
    });
    const value = api({ role: "lead", tree });
    value.devices = vi.fn(async () => [device]);
    value.projects = vi.fn(async () => targets);
    await render(value);
    expect(host.textContent).toContain("model-E · Architect");

    await press("Create worker");
    if (platform === "ios") {
      const choose = async (label: string, key: string) => act(async () => {
        const picker = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
        picker.value = key;
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await choose("Execution computer", "E");
      await choose("Execution Partner (optional)", "partner-arch");
    } else {
      await press("Execution computer E");
      await press("None (standard worker)");
      await press("Architect");
    }
    await press("Create worker");
    expect(value.create).toHaveBeenCalledTimes(1);
    const submittedForm = vi.mocked(value.create).mock.calls[0]![1];
    expect(submittedForm.partner).toEqual({ partnerId: "partner-arch", displayName: "Architect", profileVersion: "4" });

    const request = pairedWorkerOpen(tree.goal!, submittedForm, "dev-1", "op-1");
    expect(request.command.case).toBe("open");
    if (request.command.case === "open") {
      expect(request.command.value.project?.partner).toMatchObject({ id: "partner-arch", displayName: "Architect", profileVersion: 4n });
    }
    const staleTargets = [{ ...targets[0]!, partners: [{ partnerId: "partner-arch", displayName: "Architect", profileVersion: "5" }] }];
    expect(() => assertExecutionSelection(submittedForm, staleTargets)).toThrow(/project or model changed/i);
  });
});
