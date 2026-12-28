// @vitest-environment jsdom
import { act, type JSX } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtensionInferenceConcurrencySchema, ExtensionTaskServiceSetInferenceConcurrencyResponseSchema,
  ExtensionTaskPreferencesSchema, ExtensionTaskImSettingsSchema, ExtensionTaskServiceGetPreferencesResponseSchema, ExtensionTaskServiceReviewImPermissionResponseSchema,
  ExtensionTaskServiceUpdatePreferencesResponseSchema, ExtensionTaskServiceSetImBindingResponseSchema, ExtensionTaskServiceListBackgroundTasksResponseSchema,
  ExtensionTaskServiceRevealTaskResponseSchema, ExtensionTaskServiceRetryWriteAccessResponseSchema, ExtensionTaskWriteRequestSchema, PermissionMode, RevisionSchema } from "@joko/contracts";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { ExtensionCatalogEntryView, ExtensionTaskApi } from "../model.js";
import { translate } from "../i18n.js";
import { ExtensionTasksSection } from "./ExtensionTasksSection.js";

const roots: Root[] = [];
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); });
const preferences = () => create(ExtensionTaskPreferencesSchema, { extensionId: "plugin", revision: { value: 1n }, showPreferences: true,
  tasksAvailable: true, targetId: "approved-directory", permissionMode: PermissionMode.AUTO,
  model: { backendId: "runtime", providerId: "provider", modelId: "answer", effort: "low", fastMode: false },
  models: [{ name: "Answer", route: { backendId: "runtime", providerId: "provider", modelId: "answer", fastMode: false }, efforts: ["low", "high"], supportsFastMode: false }],
  directories: [{ targetId: "approved-directory", name: "Approved project", backendId: "runtime" }] });
async function render(patch: Partial<ExtensionTaskApi> = {}, targets = false) {
  const state = preferences(), api: ExtensionTaskApi = {
    reviewImPermission: vi.fn(),
    setImBinding: vi.fn(), setInferenceConcurrency: vi.fn(),
    getPreferences: vi.fn(async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, { preferences: state })),
    updatePreferences: vi.fn(async () => create(ExtensionTaskServiceUpdatePreferencesResponseSchema, { preferences: state })),
    listBackgroundTasks: vi.fn(async () => create(ExtensionTaskServiceListBackgroundTasksResponseSchema)),
    revealTask: vi.fn(async () => create(ExtensionTaskServiceRevealTaskResponseSchema, { taskId: "background" })),
    retryWriteAccess: vi.fn(async () => create(ExtensionTaskServiceRetryWriteAccessResponseSchema, { granted: true, preferences: state })), ...patch };
  const controller = { extensionTaskApi: () => api, navigate: vi.fn(), refresh: vi.fn(async () => {}), state: {
    connectionState: "connected", activeProfile: { id: "profile", serverId: "server" }, snapshot: { interactions: [] }
  } } as unknown as AppController;
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  const view: JSX.Element = <ExtensionTasksSection controller={controller} extension={{ id: "plugin", revision: 1n,
    permissions: targets ? [{ id: "runtime-targets", granted: true }] : [] } as unknown as ExtensionCatalogEntryView}
    disabled={false} t={(key, values) => translate("en", key, values)} runAction={(_key, action) => { void action(); }} />;
  await act(async () => root.render(view)); return { root, container, controller, api };
}
it("edits and resets the host inference limit independently of a plugin's model and task permission form", async () => {
  const before = { revision: { value: 3n }, extensionRevision: { value: 1n }, limit: 2n };
  const update = vi.fn<ExtensionTaskApi["setInferenceConcurrency"]>(async request =>
    create(ExtensionTaskServiceSetInferenceConcurrencyResponseSchema, {
      concurrency: { ...before, limit: request.limit, revision: { value: request.expectedRevision!.value! + 1n } }
    }));
  const { container, api } = await render({ setInferenceConcurrency: update, getPreferences: async () =>
    create(ExtensionTaskServiceGetPreferencesResponseSchema, { preferences: { ...preferences(), showPreferences: false, concurrency: create(ExtensionInferenceConcurrencySchema, before) } }) });
  const save = async (value: string) => {
    const form = container.querySelector<HTMLFormElement>('form[aria-label="Concurrent AI requests"]')!;
    form.querySelector("input")!.value = value;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  };
  expect(container.querySelector("input")!.value).toBe("2");
  await save("0");
  expect(update).not.toHaveBeenCalled();
  await save("1");
  expect(update.mock.calls[0]?.[0]).toMatchObject({ extensionId: "plugin", expectedRevision: { value: 3n },
    expectedExtensionRevision: { value: 1n }, limit: 1n });
  await save("");
  expect(update.mock.calls[1]?.[0]).toMatchObject({ expectedRevision: { value: 4n }, limit: undefined });
  expect(container.querySelector("input")!.value).toBe("");
  expect(api.updatePreferences).not.toHaveBeenCalled();
});
it("keeps a group, an execution device and a concrete route distinct even when their fallback models match", async () => {
  const state = preferences(), route = state.model!;
  const group = { ...route, modelGroup: "review", selectionKey: "a".repeat(64) };
  const remote = { ...route, agentDeviceId: "office", selectionKey: "b".repeat(64) };
  const f = await render({ getPreferences: async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, {
    preferences: { ...state, models: [...state.models, { ...state.models[0]!, name: "Answer", route: remote, sourceName: "Office" },
      { ...state.models[0]!, name: "Reviewers", route: group, sourceName: "Office" }] }
  }) });
  const select = f.container.querySelector("select")!;
  expect([...select.options].map(item => item.text)).toEqual(expect.arrayContaining(["Answer · Office · provider", "Model groups · Reviewers · Office"]));
  expect(new Set([...select.options].map(item => item.value)).size).toBe(4);
  await act(async () => { select.value = group.selectionKey; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(f.container.textContent).not.toContain(translate("en", "extensions.tasks.effort"));
  await act(async () => f.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(vi.mocked(f.api.updatePreferences).mock.calls[0]?.[0]).toMatchObject({ supportsModelSources: true, model: group, targetId: "approved-directory" });
});
it.each([true, false])("reviews only the original messaging project without changing plugin defaults (%s)", async allow => {
  const reviewImPermission = vi.fn<ExtensionTaskApi["reviewImPermission"]>(async () =>
    create(ExtensionTaskServiceReviewImPermissionResponseSchema, { preferences: preferences() }));
  const f = await render({ reviewImPermission, getPreferences: async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, {
    preferences: { extensionId: "plugin", revision: { value: 7n }, imPermissionReview: { reviewId: "single", extensionRevision: { value: 1n },
      projectLabel: "Original directory", conversationLabel: "Team", group: true, projectPermission: PermissionMode.ASK,
      requestedPermission: PermissionMode.BYPASS_PERMISSIONS } } }) }, true);
  const click = async (label: string) => act(async () => [...document.querySelectorAll("button")].find(node => node.textContent === label)!.click());
  await click("Review messaging project access");
  expect(reviewImPermission).not.toHaveBeenCalled();
  const content = document.querySelector("[role='alertdialog']")?.textContent;
  expect(content).toContain("Original directory · Team");
  expect(content).toContain("Other people in the group");
  expect(content).toContain("Full access");
  await click(allow ? "Allow for one task" : "Deny request");
  expect(reviewImPermission.mock.calls[0]?.[0]).toMatchObject({ extensionId: "plugin", reviewId: "single", allow,
    expectedExtensionRevision: { value: 1n }, expectedPreferencesRevision: { value: 7n } });
  expect(f.api.updatePreferences).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain("Review messaging project access");
});
it("binds plugin IM to the displayed Partner only after explicit private chat approval and permits disconnection", async () => {
  const partner = { partnerId: "partner", displayName: "Jane", partnerRevision: { value: 8n }, bindingRevision: { value: 3n } };
  const im = { extensionRevision: { value: 1n }, partners: [partner], candidates: [{ candidateId: "candidate", label: "Personal" }] };
  const setImBinding = vi.fn<ExtensionTaskApi["setImBinding"]>(async () => create(ExtensionTaskServiceSetImBindingResponseSchema, {
    preferences: { ...preferences(), im: create(ExtensionTaskImSettingsSchema, { ...im, partners: [{ ...partner, bindingRevision: { value: 4n }, bound: true, ownerPaired: true }] }) }
  }));
  const f = await render({ setImBinding, getPreferences: async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, {
    preferences: { ...preferences(), im: create(ExtensionTaskImSettingsSchema, im) } }) });
  const press = async (text: string) => {
    const button = [...document.body.querySelectorAll("button")].find(node => node.textContent === text);
    await act(async () => button!.click());
  };
  await press("Pair direct chat · Personal");
  expect(setImBinding).not.toHaveBeenCalled();
  expect(document.body.querySelector("[role='alertdialog']")?.textContent).toContain("on your behalf");
  await press("Pair direct chat");
  expect(setImBinding.mock.calls[0]?.[0]).toMatchObject({ extensionId: "plugin", partnerId: "partner", enabled: true, ownerCandidateId: "candidate",
    expectedExtensionRevision: { value: 1n }, expectedPartnerRevision: { value: 8n }, expectedBindingRevision: { value: 3n } });
  await press("Disconnect");
  expect(setImBinding.mock.calls[1]?.[0]).toMatchObject({ partnerId: "partner", enabled: false, expectedBindingRevision: { value: 4n } });
  expect(f.api.updatePreferences).not.toHaveBeenCalled();
});
it("clears the model while preserving the approved directory and permission, retaining a failed draft", async () => {
  let failed = true;
  const update = vi.fn<ExtensionTaskApi["updatePreferences"]>(async () => {
    if (failed) throw new Error("Unavailable"); return create(ExtensionTaskServiceUpdatePreferencesResponseSchema, { preferences: { ...preferences(), model: undefined, revision: create(RevisionSchema, { value: 2n }) } });
  });
  const f = await render({ updatePreferences: update });
  await act(async () => { const select = f.container.querySelector("select")!; select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
  const submit = () => f.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await act(async () => { submit(); });
  expect(f.container.querySelector("[role=alert]")).not.toBeNull(); expect(f.container.querySelector("select")!.value).toBe("");
  expect(update.mock.calls[0]?.[0]).toMatchObject({ expectedRevision: { value: 1n }, targetId: "approved-directory", permissionMode: PermissionMode.AUTO });
  expect(update.mock.calls[0]?.[0].model).toBeUndefined();
  failed = false; await act(async () => { submit(); }); expect(update).toHaveBeenCalledTimes(2); expect(f.container.querySelector("[role=alert]")).toBeNull();
});
it("keeps background recovery available when the preferences form is opted out", async () => {
  const f = await render({ getPreferences: async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, { preferences: { ...preferences(), showPreferences: false } }),
    listBackgroundTasks: async () => create(ExtensionTaskServiceListBackgroundTasksResponseSchema, { tasks: [{ taskId: "background", title: "Background review" }] }) });
  expect(f.container.querySelector("form")).toBeNull(); expect(f.container.textContent).toContain("Background review");
  const actions = [...f.container.querySelectorAll("button")];
  await act(async () => { actions.find(button => button.textContent === translate("en", "extensions.tasks.open"))!.click(); });
  expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "background", backgroundExtensionId: "plugin" });
  await act(async () => { actions.find(button => button.textContent === translate("en", "extensions.tasks.reveal"))!.click(); });
  expect(f.api.revealTask).toHaveBeenCalledWith({ extensionId: "plugin", taskId: "background" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});
it("aborts pending writes with the original preference surface lifetime", async () => {
  let signal!: AbortSignal;
  const f = await render({ updatePreferences: async (_request, options) => { signal = options!.signal!; return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Retired")), { once: true })); } });
  await act(async () => { f.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(signal.aborted).toBe(false); await act(async () => f.root.unmount()); roots.splice(roots.indexOf(f.root), 1); expect(signal.aborted).toBe(true);
});
it("keeps explicit permission recovery available after preference opt-out and sends only the selected task identity", async () => {
  const f = await render({ getPreferences: async () => create(ExtensionTaskServiceGetPreferencesResponseSchema, { preferences: { ...preferences(), showPreferences: false,
    writeRequests: [create(ExtensionTaskWriteRequestSchema, { taskId: "task-write", title: "Draft", mode: PermissionMode.ACCEPT_EDITS })] } }) });
  expect(f.container.querySelector("form")).toBeNull();
  const button = [...f.container.querySelectorAll("button")].find(value => value.textContent === translate("en", "extensions.tasks.retryPermission"))!;
  await act(async () => button.click());
  expect(f.api.retryWriteAccess).toHaveBeenCalledWith({ extensionId: "plugin", taskId: "task-write" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
});
it("requires explicit confirmation before saving full access and sends workerPermissionMode", async () => {
  const update = vi.fn<ExtensionTaskApi["updatePreferences"]>(async () => create(ExtensionTaskServiceUpdatePreferencesResponseSchema, {
    preferences: { ...preferences(), permissionMode: PermissionMode.BYPASS_PERMISSIONS, workerPermissionMode: PermissionMode.AUTO, revision: create(RevisionSchema, { value: 2n }) }
  }));
  const f = await render({ updatePreferences: update });
  const selects = [...f.container.querySelectorAll("select")];
  const permissionSelect = selects.find(select => select.textContent?.includes(translate("en", "extensions.tasks.fullAccess")))!;
  await act(async () => { permissionSelect.value = String(PermissionMode.BYPASS_PERMISSIONS); permissionSelect.dispatchEvent(new Event("change", { bubbles: true })); });
  const workerSelect = [...f.container.querySelectorAll("select")].find(select => select.textContent?.includes(translate("en", "extensions.tasks.followTaskPermission")))!;
  await act(async () => { workerSelect.value = String(PermissionMode.AUTO); workerSelect.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { f.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(update).not.toHaveBeenCalled();
  const dialog = document.body.querySelector("[role='alertdialog']");
  expect(dialog).not.toBeNull();
  const cancel = [...dialog!.querySelectorAll("button")].find(button => button.textContent === translate("en", "common.cancel"))!;
  await act(async () => cancel.click());
  expect(update).not.toHaveBeenCalled();
  await act(async () => { f.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  const confirm = [...document.body.querySelector("[role='alertdialog']")!.querySelectorAll("button")]
    .find(button => button.textContent === `${translate("en", "common.enable")} ${translate("en", "permission.full")}`)!;
  await act(async () => confirm.click());
  expect(update).toHaveBeenCalledOnce();
  expect(update.mock.calls[0]?.[0]).toMatchObject({
    permissionMode: PermissionMode.BYPASS_PERMISSIONS,
    workerPermissionMode: PermissionMode.AUTO
  });
});
