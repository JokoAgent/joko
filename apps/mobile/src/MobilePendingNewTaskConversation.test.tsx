// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileNewTaskDraftStore } from "./new-task-draft-store";
import { plainTextMobileComposerDraft } from "./mobile-composer-document";
import type { MobileClient } from "./mobile-client";
import type { MobileComposerRichInput } from "./MobileComposerRichInput";

let rich: ComponentProps<typeof MobileComposerRichInput>;
const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", () => ({
  Alert: { alert },
  StyleSheet: { create: (value: unknown) => value }, AppState: { currentState: "active" },
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement("div", { "data-testid": testID }, children),
  ScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement("div", { "data-testid": testID }, children),
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement("span", { "data-testid": testID }, children),
  Pressable: ({ children, disabled, onPress }: { children?: ReactNode; disabled?: boolean; onPress?: () => void }) => createElement("button", { disabled, onClick: onPress }, children)
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "follow-up-ui" }));
vi.mock("expo-clipboard", () => ({ getStringAsync: async () => "Pasted follow-up" }));
vi.mock("./MobileMarkdownMessage", () => ({ MobileMarkdownMessage: () => null }));
vi.mock("./MobileSelectableMessageText", () => ({ MobileSelectableMessageText: () => null }));
vi.mock("./network", () => ({ MOBILE_BLOB_PREVIEW_MAXIMUM_BYTES: 32 * 1024 * 1024 }));
vi.mock("./storage", () => ({ mobileAttachmentFiles: {}, mobileAttachmentCamera: {}, mobilePhotoLibrary: {} }));
vi.mock("./MobileComposerRichInput", () => ({ MobileComposerRichInput: (props: ComponentProps<typeof MobileComposerRichInput>) => {
  rich = props; return createElement("textarea", { "aria-label": props.accessibilityLabel, value: props.draft.text, readOnly: !props.editable, onChange: () => undefined });
} }));
import { MobilePendingNewTaskConversation } from "./MobilePendingNewTaskConversation";

let host: HTMLDivElement, root: Root;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });

async function renderConversation(locale: "en" | "zh-CN", busy: boolean, stop?: () => boolean, cancel?: () => Promise<void>) {
  const values = new Map<string, string>();
  const store = new MobileNewTaskDraftStore({ getItem: async key => values.get(key) ?? null,
    setItem: async (key, value) => { values.set(key, value); }, removeItem: async key => { values.delete(key); } });
  const identity = { profileId: "profile" };
  await store.beginSubmission(identity, { targetId: "project", name: "Working task", input: plainTextMobileComposerDraft("First message") }, {
    connectionId: "connection", serverId: "server", backendId: "backend", targetRevision: "1", createOperationId: "create-one", model: null });
  await store.openConversation(identity, "create-one");
  const reconcile = vi.fn(async () => {});
  const newTaskCreationStop = vi.fn(() => stop);
  const client = { state: { activeProfileId: "profile", busy, status: "connected" }, newTaskAttachmentControls: () => undefined,
    newTaskCreationStop, newTaskCreationCancel: () => cancel, reconcile } as unknown as MobileClient;
  function Harness() {
    useSyncExternalStore(listener => store.subscribe(listener), () => store.revision(identity));
    return <MobilePendingNewTaskConversation client={client} store={store} identity={identity} draft={store.readSync(identity)!}
      locale={locale} colors={{ background: "#fff", surface: "#fff", ink: "#111", muted: "#666", border: "#ccc", accent: "#f80", negative: "#c00", brandBackground: "#ffe" }} onBack={() => undefined} />;
  }
  await act(async () => root.render(<Harness />));
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label);
  return { store, identity, values, reconcile, button, newTaskCreationStop };
}

it.each([{ locale: "en", label: "Stop creating and keep input" }, { locale: "zh-CN", label: "停止创建，保留输入" }] as const)(
  "offers only the live preflight stop, never a receipt check or first-send stop ($locale)", async ({ locale, label }) => {
    const stop = vi.fn(() => true);
    const { store, identity, button, reconcile, newTaskCreationStop } = await renderConversation(locale, true, stop);
    expect(newTaskCreationStop).toHaveBeenCalledWith(identity, store.readSync(identity)!.submission);
    expect(button(label)?.disabled).toBe(false);
    act(() => button(label)!.click());
    expect(stop).toHaveBeenCalledOnce();
    expect(reconcile).not.toHaveBeenCalled();
    await act(async () => { await store.advanceToSending(identity, "create-one", "task", 1n); });
    expect(button(label)).toBeUndefined();
  });

it("confirms a dispatched creation before stopping and locks unsent messages until the node responds", async () => {
  const cancel = vi.fn(async () => {});
  const { store, identity, button, reconcile } = await renderConversation("zh-CN", true, undefined, cancel);
  const label = "停止创建，保留输入";
  act(() => button(label)!.click());
  expect(alert).toHaveBeenCalledWith(label, expect.stringContaining("保留已创建的任务"), expect.any(Array));
  expect(cancel).not.toHaveBeenCalled();
  const submission = store.readSync(identity)!.submission!;
  if (submission.phase !== "creating") throw new Error("Expected a pending creation.");
  cancel.mockImplementationOnce(() => store.requestCreationCancellation(identity, submission));
  await act(async () => { alert.mock.calls.at(-1)![2][1].onPress(); await store.flush(identity); });
  expect(cancel).toHaveBeenCalledOnce();
  expect(reconcile).not.toHaveBeenCalled();
  expect(button(label)).toBeUndefined();
  expect(rich.editable).toBe(false);
  expect(host.textContent).toContain("正在等待节点确认");
  expect(host.textContent).toContain("First message");
});

it.each([
  { locale: "en", resume: "Check status · Continue", check: "Check retained status",
    first: "This structured message is sent after the task is created",
    unknown: "Check the original operation. This input will not be sent again automatically." },
  { locale: "zh-CN", resume: "检查状态 · 继续", check: "检查保留状态",
    first: "此结构化消息会在任务创建后发送", unknown: "请核对原操作，此输入不会自动重新发送。" }
] as const)("distinguishes the original first send from checking its receipt and retires both hints after acceptance ($locale)", async copy => {
  const { store, identity, reconcile, button } = await renderConversation(copy.locale, false);
  const firstRow = () => host.querySelector('[data-testid="newTask.localMessage.create-one"]')!.textContent;
  expect(firstRow()).toContain(copy.first);
  expect(firstRow()).not.toContain(copy.unknown);
  expect(button(copy.resume)?.disabled).toBe(false);
  expect(reconcile).not.toHaveBeenCalled();
  act(() => button(copy.resume)!.click());
  expect(reconcile).toHaveBeenCalledOnce();
  await act(async () => { await store.advanceToSending(identity, "create-one", "task", 1n); });
  expect(firstRow()).toContain(copy.first);
  await act(async () => { await store.setSendOperation(identity, "create-one", "send-one"); });
  expect(firstRow()).not.toContain(copy.first);
  expect(firstRow()).toContain(copy.unknown);
  expect(button(copy.resume)).toBeUndefined();
  act(() => button(copy.check)!.click());
  expect(reconcile).toHaveBeenCalledTimes(2);
  await act(async () => { await store.markFirstInputAccepted(identity, "create-one"); });
  expect(firstRow()).toContain("First message");
  expect(firstRow()).not.toContain(copy.first);
  expect(firstRow()).not.toContain(copy.unknown);
  expect(button(copy.resume)).toBeUndefined();
  expect(reconcile).toHaveBeenCalledTimes(2);
});

it("shows the frozen first message and persists additional input while the create request is still unresolved", async () => {
  const { store, identity, values, button } = await renderConversation("en", true);
  expect(button("Stop creating and keep input")).toBeUndefined();
  expect(button("Check status · Continue")?.disabled).toBe(true);
  expect(host.textContent).toContain("First message"); expect(rich.editable).toBe(true);
  act(() => rich.onEdit({ draft: plainTextMobileComposerDraft("Follow-up before creation"), selection: { start: 25, end: 25 } }, rich.draft));
  const send = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Send")!;
  expect(send.disabled).toBe(false);
  await act(async () => { send.click(); await store.flush(identity); });
  expect(host.textContent).toContain("Follow-up before creation"); expect(rich.draft.text).toBe("");
  expect(store.readSync(identity)).toMatchObject({ submission: { phase: "creating", input: { text: "First message" } },
    conversation: { followUps: [{ operationId: "follow-up-ui", input: { text: "Follow-up before creation" }, state: "queued" }] } });
  expect([...values.values()].join("")).toContain("Follow-up before creation");
  await act(async () => rich.onPasteText({ draft: rich.draft, selection: { start: 0, end: 0 } }));
  expect(rich.draft.text).toBe("Pasted follow-up");
  await act(async () => store.sealConversation(identity, "create-one"));
  expect(rich.editable).toBe(false);
});
