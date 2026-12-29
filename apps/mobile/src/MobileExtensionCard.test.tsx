// @vitest-environment jsdom
import { runInNewContext } from "node:vm";
import { act, createElement, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { ExtensionCardPendingPhase, ExtensionCardPendingStateSchema, ExtensionCardSchema, ExtensionCardServiceGetResponseSchema, ExtensionCardServicePreviewMailResponseSchema, extensionCardFormDeliveryScope, pendingExtensionCardFormDelivery } from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MobileExtensionCardApi } from "./mobile-extension-card-api";
import { mobileMessage } from "./mobile-messages";

const native = vi.hoisted(() => ({ listeners: new Set<(state: string) => void>(), documents: new Map<string, Record<string, any>>(),
  state: "active", platform: { OS: "ios" }, dismiss: vi.fn() }));
vi.mock("react-native", () => {
  const surface = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
  return { View: surface, Text: ({ children, accessibilityRole }: { children?: ReactNode; accessibilityRole?: string }) => createElement("span", { role: accessibilityRole }, children),
    Platform: native.platform, Keyboard: { dismiss: native.dismiss },
    ScrollView: surface, ActivityIndicator: () => createElement("span", { role: "progressbar" }),
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => visible ? surface({ children }) : null,
    Pressable: ({ children, onPress, disabled, accessibilityLabel }: { children?: ReactNode; onPress?(): void; disabled?: boolean; accessibilityLabel?: string }) => createElement("button", { onClick: onPress, disabled, "aria-label": accessibilityLabel }, children),
    TextInput: ({ value, accessibilityLabel, onChangeText, editable }: { value?: string; accessibilityLabel?: string; onChangeText?(value: string): void; editable?: boolean }) => createElement("input", { value, "aria-label": accessibilityLabel, disabled: editable === false, onChange: (event: { target: HTMLInputElement }) => onChangeText?.(event.target.value) }),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 }, Alert: { alert: vi.fn() }, Linking: { openURL: vi.fn(async () => {}) },
    AppState: { get currentState() { return native.state; }, addEventListener: (_name: string, listener: (state: string) => void) => { native.listeners.add(listener); return { remove: () => native.listeners.delete(listener) }; } } };
});
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children) }));
vi.mock("react-native-webview", () => ({ WebView: (props: Record<string, any>) => {
  const key = props.source.html; native.documents.set(key, props); return createElement("div", { "data-webview": key });
} }));
vi.mock("./MobileMediaPlayer", () => ({ MobileMediaPlayer: ({ uri }: { uri: string }) => createElement("div", { "data-audio": uri }) }));
import { MobileExtensionCard, MobileExtensionCardsProvider } from "./MobileExtensionCard";
import { MobileExtensionMailReaderProvider, useMobileMailLink } from "./MobileExtensionMailReader";

const colors = { background: "#fff", surface: "#fafafa", ink: "#111", muted: "#666", border: "#ccc", accent: "#ff9800", negative: "#b00", brandBackground: "#fff4df", dark: false };
const escape = (value: unknown) => JSON.stringify(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const card = (subject = "Draft", extra = "") => create(ExtensionCardSchema, { cardId: "one", sessionId: "task", extensionName: "Calendar", html: `<div data-joko-form="${escape([{ name: "subject", label: "Subject", value: subject }])}" data-joko-change="save"></div><button data-joko-action="run">Run</button>${extra}`, height: 160 });
let root: Root, element: HTMLDivElement;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); native.state = "active"; element = document.body.appendChild(document.createElement("div")); root = createRoot(element); });
afterEach(async () => { await act(async () => root.unmount()); element.remove(); native.listeners.clear(); native.documents.clear(); });
function apiFixture(value = card()) {
  const owner = {}, api = { formScope: () => extensionCardFormDeliveryScope(owner, "task"), get: vi.fn(async () => create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true })),
    dispatch: vi.fn(async () => ({ accepted: true })), readMedia: vi.fn(async () => ({ dataUrl: "" })) };
  return api;
}
it.each(["android", "ios"])("lets the task owner select or clear the declared card model without disclosing form fields on %s", async platform => {
  native.platform.OS = platform;
  native.dismiss.mockReset();
  const value = card("private field", '<button data-joko-action="choose" data-joko-model-select="" data-joko-model-clear-action="inherit" data-joko-model-clear-label="Use project setting">Model</button>');
  const grouped = { backendId: "pi", providerId: "group-member", modelId: "group-runtime", effortId: "medium", supportsImages: false };
  const preview = vi.fn(async () => grouped);
  const api = { ...apiFixture(value), modelGroups: () => ({ ownerKey: "original-project", preview,
    list: async () => ({ revision: "7", groups: [{ id: "review", name: "Review group" }] }) }),
    modelRoutes: () => [{ key: "chosen", backendId: "pi", providerId: "my-account", providerName: "My account",
    modelId: "runtime", displayName: "Selected runtime", family: "general", contextWindowTokens: 0n, maximumOutputTokens: 0n,
    efforts: [{ id: "high", label: "High", default: true, order: 0 }], canSetEffort: true, supportsFastMode: false }] };
  await render(api, "owner", value);
  const click = async (label: string) => {
    const target = Array.from(element.querySelectorAll("button")).find(button => button.getAttribute("aria-label") === label || button.textContent === label);
    expect(target, label).toBeDefined();
    await act(async () => target!.click());
  };
  const open = async () => { const current = poster(); await message(current.props, current.id, { type: "action", action: "choose" }); };
  await open();
  await click("Model");
  await click("Selected runtime, My account");
  await click(mobileMessage("en", "controls.applyModel"));
  if (platform === "ios") expect(native.dismiss).toHaveBeenCalled();
  else expect(native.dismiss).not.toHaveBeenCalled();
  expect(api.dispatch).toHaveBeenLastCalledWith({ sessionId: "task", cardId: "one", actionId: "choose", modelSelection: {
    backendId: "pi", providerId: "my-account", modelId: "runtime", effort: "high", fastMode: false, ultrafastMode: false
  } }, expect.anything());
  await open();
  await click("Use project setting");
  expect(api.dispatch).toHaveBeenLastCalledWith({ sessionId: "task", cardId: "one", actionId: "inherit" }, expect.anything());
  await open();
  await click(mobileMessage("en", "models.group") + " · " + mobileMessage("en", "models.exact"));
  await click("Review group");
  expect(preview).toHaveBeenCalledWith({ groupId: "review", revision: "7" }, false, expect.any(AbortSignal));
  expect(api.dispatch).toHaveBeenLastCalledWith({ sessionId: "task", cardId: "one", actionId: "choose",
    modelSelection: { backendId: "pi", providerId: "group-member", modelId: "group-runtime", effort: "medium", fastMode: false, ultrafastMode: false },
    modelGroup: { groupId: "review", expectedRevision: 7n, hasImages: false }
  }, expect.anything());
});
it("shows the computer callback requirement and never opens a loopback authorization from a phone", async () => {
  const value = card(), api = apiFixture(value);
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true, hostAuthorization: true }));
  await render(api); expect(element.textContent).toContain("Open Joko Desktop");
  const current = poster(); await message(current.props, current.id, { type: "action", action: "host:connect-account" }); expect(api.dispatch).not.toHaveBeenCalled();
});
it("opens overlapping mail through the chosen native reader and retires its view on backgrounding", async () => {
  const url = "https://mail.example.test/messages/one";
  const previewMail = vi.fn(async (request: { read?: boolean; readerSelectionId?: string }) => create(ExtensionCardServicePreviewMailResponseSchema,
    request.readerSelectionId === "two" ? { supported: true, messageJson: JSON.stringify({ accountId: "one", messageId: "one", from: "Sender two",
      to: "Owner", cc: "", bcc: "", subject: "Second reader's message", date: "Today", bodyText: "Private fixture", bodyHtml: "", attachments: [] }) }
      : request.read ? { supported: true, error: "MAIL_PROVIDER_AMBIGUOUS", readerChoices: [
        { selectionId: "one", displayName: "First reader" }, { selectionId: "two", displayName: "Second reader" }
      ] } : { supported: true }));
  function Link() {
    const open = useMobileMailLink();
    return <button onClick={() => void open?.(url)}>Open mail link</button>;
  }
  const button = (label: string) => Array.from(element.querySelectorAll("button")).find(item => item.textContent === label)!;
  await act(async () => root.render(<MobileExtensionMailReaderProvider ownerKey="mail-owner" sessionId="task"
    bind={() => ({ previewMail }) as unknown as MobileExtensionCardApi} colors={colors} locale="en"><Link /></MobileExtensionMailReaderProvider>));
  await act(async () => button("Open mail link").click());
  expect(element.textContent).toContain("Choose a plugin to read this message");
  expect(previewMail.mock.calls.map(([request]) => request.readerSelectionId)).toEqual([undefined, undefined]);
  await act(async () => button("Second reader").click());
  expect(previewMail).toHaveBeenLastCalledWith({ sessionId: "task", url, read: true, opened: true, readerSelectionId: "two" }, expect.any(Object));
  expect(element.textContent).toContain("Second reader's message");
  await act(async () => { native.state = "background"; for (const listener of native.listeners) listener("background"); });
  expect(element.textContent).toBe("Open mail link");
  expect(previewMail).toHaveBeenCalledTimes(3);
});
async function render(api: ReturnType<typeof apiFixture>, ownerKey = "owner", value = card(), readOnly = false) {
  await act(async () => root.render(<StrictMode><MobileExtensionCardsProvider ownerKey={ownerKey} bind={() => api as unknown as MobileExtensionCardApi}>
    <MobileExtensionCard card={value} colors={colors} locale="en" enabled readOnly={readOnly} />
  </MobileExtensionCardsProvider></StrictMode>));
}
function poster() { const props = [...native.documents.values()].filter(props => props.injectedJavaScript?.includes("var id=" )).at(-1)!; return { props, id: Number(/var id=(\d+)/u.exec(props.injectedJavaScript)![1]) }; }
async function message(props: Record<string, any>, id: number, input: object) { await act(async () => props.onMessage({ nativeEvent: { data: JSON.stringify({ id, ...input }) } })); }
it("routes a declared in-card shortcut to its original header occurrence without an extra card dispatch", async () => {
  const value = card("subject", '<button data-joko-task-shortcut="gamepad" data-joko-action="play">Play</button>');
  const api = apiFixture(value), launch = vi.fn(() => true);
  const taskShortcut = { actionId: "play", cardId: value.cardId, revision: "a".repeat(64), label: "Play", icon: "gamepad" };
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true, taskShortcut }));
  await act(async () => root.render(<MobileExtensionCardsProvider ownerKey="one" bind={() => api as unknown as MobileExtensionCardApi}>
    <MobileExtensionCard card={value} colors={colors} locale="en" enabled readOnly={false} onShortcut={launch} />
  </MobileExtensionCardsProvider>));
  const { props, id } = poster();
  await message(props, id, { type: "action", action: "play" });
  expect(launch).toHaveBeenCalledWith(expect.objectContaining(taskShortcut));
  launch.mockReturnValue(false);
  await message(props, id, { type: "action", action: "play" });
  expect(api.dispatch).not.toHaveBeenCalled();
  expect(element.textContent).toContain("Retry");
});
it("routes current card links internally, without executing the button or opening an external URL", async () => {
  const value = card("subject", '<button data-joko-action="run" data-joko-session-link="joko://session/same?device=other">Open task</button>'
    + '<a data-joko-link="joko://session/same">Current</a>');
  const api = apiFixture(value), openSession = vi.fn(() => true);
  const show = (ownerKey: string) => act(async () => root.render(
    <MobileExtensionCardsProvider ownerKey={ownerKey} bind={() => api as unknown as MobileExtensionCardApi} openSession={openSession}>
      <MobileExtensionCard card={value} colors={colors} locale="en" enabled readOnly={false} />
    </MobileExtensionCardsProvider>));
  await show("source");
  const { props, id } = poster();
  const document = new DOMParser().parseFromString(props.source.html, "text/html");
  const intercept = vi.spyOn(document, "addEventListener");
  const postMessage = vi.fn();
  runInNewContext(props.injectedJavaScript, { document, window: { ReactNativeWebView: { postMessage } } });
  const click = intercept.mock.calls.find(([type]) => type === "click")![1] as EventListener;
  const press = async (selector: string) => {
    click.call(document, { isTrusted: true, target: document.querySelector(selector), preventDefault() {} } as unknown as Event);
    const payload = JSON.parse(postMessage.mock.calls.at(-1)![0]);
    expect(payload.action).toBeNull();
    await message(props, id, payload);
  };
  await press("[data-joko-session-link]");
  expect(openSession).toHaveBeenLastCalledWith("task", { sessionId: "same", serverId: "other" });
  await press("a");
  expect(openSession).toHaveBeenLastCalledWith("task", { sessionId: "same" });
  await message(props, id, { type: "action", link: "joko://session/undeclared" });
  native.state = "background";
  await press("a");
  native.state = "active";
  await show("replacement");
  await press("a");
  expect(openSession).toHaveBeenCalledTimes(2);
  expect(api.dispatch).not.toHaveBeenCalled();
});
it("pauses the mobile countdown while hidden, stops at zero, and dispatches Undo from the original card", async () => {
  const key = "11111111-1111-4111-8111-111111111111";
  let now = Date.UTC(2026, 11, 15, 12);
  const fields = ["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: name === "body" ? "Draft text" : "" }));
  const mail = { accountId: "mail-account", draftId: "mail-draft", key, from: "owner@example.test", fields,
    attachments: [], state: "sending", status: "Sending in 10s", sendLabel: "Send", fromLabel: "From",
    pendingSend: { deadline: now + 10_000, label: "Sending in {seconds}s", cancelLabel: "Undo", sendNowLabel: "Send now" } };
  const cancel = `mail:cancel:${key}`;
  const value = create(ExtensionCardSchema, { ...card(), extensionName: "Mail", html: `<div data-joko-mail="${escape(mail)}"></div>`
    + `<div data-joko-form="${escape(fields)}"></div>`
    + '<div><div>From: owner@example.test</div><div><span>Sending in 10s</span><div>'
    + `<button data-joko-action="${cancel}">Undo</button>`
    + `<button data-joko-action="mail:now:${key}"><span data-mail-progress><span></span></span>Send now</button>`
    + '</div></div></div>' });
  const api = apiFixture(value);
  await render(api, "owner", value);

  const { props, id } = poster();
  const document = new DOMParser().parseFromString(props.source.html, "text/html");
  const active = new Map<number, () => void>();
  let nextTimer = 0, visibility = "visible";
  Object.defineProperty(document, "visibilityState", { get: () => visibility });
  const later = vi.fn((tick: () => void, _delay: number) => {
    const timer = ++nextTimer;
    active.set(timer, tick);
    return timer;
  });
  runInNewContext(props.injectedJavaScript, {
    document, Date: { now: () => now }, window: {
      ReactNativeWebView: { postMessage: vi.fn() }, setTimeout: later, clearTimeout: (timer: number) => { active.delete(timer); },
      addEventListener: vi.fn()
    }
  });
  expect(later).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 1000);
  const tick = () => {
    const [timer, callback] = [...active][0]!;
    active.delete(timer);
    callback();
  };
  const sendNow = document.querySelector(`[data-joko-action="mail:now:${key}"]`)!;
  const fill = sendNow.querySelector<HTMLElement>("[data-mail-progress] > span")!;
  expect(sendNow.getAttribute("aria-label")).toBe("Send now, Sending in 10s");
  now += 4_000;
  tick();
  expect(document.body.textContent).toContain("Sending in 6s");
  expect(fill.style.transform).toBe("scaleX(0.4)");
  expect(sendNow.getAttribute("aria-label")).toBe("Send now, Sending in 6s");
  await message(props, id, { type: "action", action: cancel });
  expect(api.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "task", cardId: "one", actionId: cancel }), expect.anything());
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(active.size).toBe(0);
  now += 3_300;
  expect(document.body.textContent).toContain("Sending in 6s");
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(sendNow.getAttribute("aria-label")).toBe("Send now, Sending in 3s");
  expect(later).toHaveBeenLastCalledWith(expect.any(Function), 700);
  now += 2_700;
  tick();
  expect(document.body.textContent).toContain("Sending in 0s");
  expect(fill.style.transform).toBe("scaleX(1)");
  expect(active.size).toBe(0);
});

it.each(["restored", "offline"])("restores the original mobile prompt on delivery failure (%s snapshot) and discards it when the task changes", async outcome => {
  const value = card("Draft", '<button data-joko-action="explain" data-joko-prompt="Reason">Explain</button>');
  const api = apiFixture(value);
  await render(api, "owner", value);
  const original = poster();
  await message(original.props, original.id, { type: "action", action: "explain", prompt: "Reason" });
  const input = () => Array.from(element.querySelectorAll("input")).find(field => field.getAttribute("aria-label") !== "Subject");
  const submit = () => Array.from(element.querySelectorAll("button")).at(-1)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), "  Reason  ");
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  api.dispatch.mockRejectedValueOnce(new Error("Delivery failed"));
  if (outcome === "offline") api.get.mockRejectedValueOnce(new Error("Snapshot unavailable"));
  await act(async () => submit().click());
  expect(input()?.value).toBe("  Reason  ");
  expect(submit().disabled).toBe(false);
  expect(api.dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: "Reason", actionId: "explain" }), expect.anything());
  const next = create(ExtensionCardSchema, { ...value, sessionId: "another" });
  await render(apiFixture(next), "owner", next);
  expect(input()).toBeUndefined();
  expect(api.dispatch).toHaveBeenCalledOnce();
});

it("follows a pending mail submission from another device after a refused click without replay", async () => {
  const key = "11111111-1111-4111-8111-111111111111", action = `mail:send:${key}`;
  const fields = ["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: "" }));
  const mail = { accountId: "mail-account", draftId: "mail-draft", key, from: "owner@example.test", fields,
    attachments: [], state: "draft", status: "Saved", sendLabel: "Send", fromLabel: "From" };
  const value = create(ExtensionCardSchema, { ...card(), html: `<div data-joko-mail="${escape(mail)}"></div>`
    + `<div data-joko-form="${escape(fields)}"></div><button data-joko-action="${action}">Send</button>` });
  const api = apiFixture(value);
  await render(api, "owner", value);
  api.dispatch.mockResolvedValueOnce({ accepted: false });
  api.get.mockResolvedValueOnce(create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true,
    pending: { clickId: "original_send", phase: ExtensionCardPendingPhase.SLOW, actionId: action, label: "Sending" } }));
  const original = poster();
  await message(original.props, original.id, { type: "action", action });
  expect(element.textContent).toContain("Still working");
  const pending = poster();
  await message(pending.props, pending.id, { type: "action", action });
  expect(api.dispatch).toHaveBeenCalledOnce();
});

it("fences stale native documents and background actions while preserving the active task's form", async () => {
  const api = apiFixture(); await render(api); const old = poster();
  await message(old.props, old.id, { type: "action", action: "run" }); expect(api.dispatch).toHaveBeenCalledOnce();
  await act(async () => { native.state = "background"; for (const listener of native.listeners) listener("background"); });
  await message(old.props, old.id, { type: "action", action: "run" }); expect(api.dispatch).toHaveBeenCalledOnce(); expect(element.querySelector("[data-webview]")).toBeNull();
  await act(async () => { native.state = "active"; for (const listener of native.listeners) listener("active"); });
  const current = poster(); await message(current.props, current.id + 1, { type: "action", action: "run" }); expect(api.dispatch).toHaveBeenCalledOnce();
  const second = apiFixture(card("New task")); await render(second, "next-owner", card("New task"));
  await message(current.props, current.id, { type: "action", action: "run" }); expect(second.dispatch).not.toHaveBeenCalled(); expect(api.dispatch).toHaveBeenCalledOnce();
  expect(element.querySelector<HTMLInputElement>('input[aria-label="Subject"]')?.value).toBe("New task");
  expect(pendingExtensionCardFormDelivery(api.formScope())).toBeUndefined();
});
it("does not deliver late snapshots or grant shared history an action API", async () => {
  const api = apiFixture(); let finish!: (value: any) => void; api.get.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await render(api); const second = apiFixture(card("Current")); await render(second, "second", card("Current"));
  await act(async () => finish(create(ExtensionCardServiceGetResponseSchema, { card: card("Stale"), interactive: true })));
  expect(element.querySelector<HTMLInputElement>('input[aria-label="Subject"]')?.value).toBe("Current");
  const shared = apiFixture(); await render(shared, "shared", card(), true); expect(shared.get).not.toHaveBeenCalled(); expect(shared.dispatch).not.toHaveBeenCalled();
  expect(element.querySelector<HTMLInputElement>("input")?.disabled).toBe(true); expect(element.textContent).toContain("read-only");
});
it("releases an owned audio lease when its card leaves the foreground", async () => {
  const uri = `joko-media://blobs/${"a".repeat(64)}.wav`, value = card("Audio", `<div data-joko-audio="${uri}"></div>`), api = apiFixture(value), release = vi.fn(async () => {});
  Object.assign(api, { prepareAudio: vi.fn(async () => ({ uri: "file:///owned/audio.wav", instanceId: "audio-one", mediaType: "audio/wav", release })) });
  await render(api, "owner", value); const doc = poster(); await message(doc.props, doc.id, { type: "media", uri });
  expect(element.querySelector("[data-audio]")).not.toBeNull();
  await act(async () => { native.state = "background"; for (const listener of native.listeners) listener("background"); });
  expect(element.querySelector("[data-audio]")).toBeNull(); expect(release).toHaveBeenCalled();
});
it.each([
  [ExtensionCardPendingPhase.REJECTED, "Calendar is full"],
  [ExtensionCardPendingPhase.UNCONFIRMED, "Action did not confirm"]
] as const)("blocks a duplicate mobile card action while slow and releases it after host phase %s", async (phase, notice) => {
  vi.useFakeTimers();
  try {
    const api = apiFixture();
    let pendingState = create(ExtensionCardPendingStateSchema, {
      clickId: "click_mob_01",
      actionId: "run",
      label: "Running...",
      phase: ExtensionCardPendingPhase.SLOW
    });
    api.get.mockImplementation(async () => create(ExtensionCardServiceGetResponseSchema, {
      card: card(),
      interactive: true,
      pending: pendingState
    }));
    await render(api);
    expect(element.textContent).toContain("Still working...");
    expect(poster().props.injectedJavaScript).toContain('"label":"Running..."');
    const click = async () => {
      const current = poster();
      await message(current.props, current.id, { type: "action", action: "run" });
    };
    await click();
    expect(api.dispatch).not.toHaveBeenCalled();
    pendingState = create(ExtensionCardPendingStateSchema, {
      clickId: "click_mob_01",
      actionId: "run",
      label: "Running...",
      phase,
      ...(phase === ExtensionCardPendingPhase.REJECTED ? { note: notice } : {})
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(element.textContent).toContain(notice);
    await click();
    expect(api.dispatch).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
