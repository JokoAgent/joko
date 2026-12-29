// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import { extensionCardHeightKey, observeExtensionCardHeight, readExtensionCardHeight } from "./extension-card-height.js";
import { TaskShortcutMenu } from "./TaskShortcutMenu.js";
import { ExtensionCardTaskShortcutSchema } from "@joko/contracts";
import { MergedTaskArchive } from "./MergedTaskArchive.js";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { ExtensionCardArchiveStatus as Archive, ExtensionCardPendingPhase, ExtensionCardPendingStateSchema, ExtensionCardSchema, ExtensionCardServiceGetResponseSchema, ExtensionAuthorizationPhase, extensionCardFormDeliveryScope, pendingExtensionCardFormDelivery } from "@joko/contracts";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import type { ExtensionCardApi } from "../model.js";
import { emptySnapshot } from "../model.js";
import { translate } from "../i18n.js";
import { ExtensionCard, ExtensionCardTimelineProvider } from "./ExtensionCard.js";
import { ExtensionMailLinkContext } from "./ExtensionMailReader.js";

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false }))); });
const roots: Array<{ root: Root; element: HTMLElement }> = [];
afterEach(async () => { for (const { root, element } of roots.splice(0)) { await act(async () => root.unmount()); element.remove(); } vi.useRealTimers(); });
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);
const escape = (value: unknown) => JSON.stringify(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;");
const html = (subject = "Draft") => `<div data-joko-form="${escape([{ name: "subject", label: "Subject", value: subject }])}" data-joko-change="save"></div><button data-joko-action="send">Send</button>`;
const card = (subject = "Draft") => create(ExtensionCardSchema, { cardId: "extension-card:one", sessionId: "task", extensionName: "Mail", html: html(subject), height: 160 });
function mount() { const element = document.body.appendChild(document.createElement("div")), root = createRoot(element); roots.push({ root, element }); return { root, element }; }
function controller(api: ExtensionCardApi, server = "one", guest = false): AppController {
  return { state: { connectionState: "connected", connectionGeneration: 1, navigationRevision: 1, route: { kind: "session", sessionId: "task" },
    activeProfile: { id: "owner", serverId: server, origin: `https://${server}.example.test` }, ...(guest ? { sessionAccess: { role: "guest" } } : {}) }, extensionCardApi: () => api,
    openHttpLink: vi.fn(async () => {}) } as unknown as AppController;
}
function apiFixture() {
  const owner = {}, formScope = () => extensionCardFormDeliveryScope(owner, "task");
  return { formScope, get: vi.fn(async () => create(ExtensionCardServiceGetResponseSchema, { card: card(), interactive: true })),
    dispatch: vi.fn(async () => ({ accepted: true })), authorizeLink: vi.fn(async () => ({ authorized: true })) } as unknown as ExtensionCardApi & { get: ReturnType<typeof vi.fn>; dispatch: ReturnType<typeof vi.fn> };
}
it.each(["pending click", "another pending action", "failed snapshot"])("recovers a failed prompt after checking its original card for %s", async outcome => {
  const f = mount(), api = apiFixture(), owner = controller(api);
  const value = create(ExtensionCardSchema, { ...card(), html: '<button data-joko-action="run" data-joko-prompt="Reason">Run</button>' });
  const result = () => create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true });
  api.get.mockResolvedValue(result());
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={owner}><ExtensionCard card={value} t={t} /></ExtensionCardTimelineProvider>));
  const frame = f.element.querySelector("iframe")!, doc = frame.contentDocument!;
  doc.open(); doc.write(frame.getAttribute("srcdoc")!); doc.close();
  const intercept = vi.spyOn(doc, "addEventListener");
  await act(async () => frame.dispatchEvent(new Event("load")));
  const bridge = intercept.mock.calls.find(([type]) => type === "click")![1] as EventListener;
  await act(async () => bridge.call(doc, { isTrusted: true, target: doc.querySelector("[data-joko-action]"), preventDefault() {} } as unknown as Event));
  const input = () => document.querySelector<HTMLTextAreaElement>(".extension-card__prompt");
  const submit = () => input()!.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input(), "  Keep draft  ");
    input()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const refresh = Promise.withResolvers<ReturnType<typeof result>>();
  api.get.mockReturnValueOnce(refresh.promise);
  api.dispatch.mockRejectedValueOnce(new Error("Delivery failed"));
  await act(async () => submit().click());
  expect(input()).toBeNull();
  expect(api.dispatch).toHaveBeenCalledOnce();
  vi.useFakeTimers();
  if (outcome === "failed snapshot") await act(async () => refresh.reject(new Error("Connection interrupted")));
  else await act(async () => refresh.resolve(create(ExtensionCardServiceGetResponseSchema, { ...result(),
    pending: create(ExtensionCardPendingStateSchema, { clickId: "click_original", actionId: outcome === "pending click" ? "run" : "other",
      label: "Running", phase: ExtensionCardPendingPhase.SLOW }) })));
  expect(input()?.value).toBe("  Keep draft  ");
  expect(submit().disabled).toBe(outcome !== "failed snapshot");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(submit().disabled).toBe(false);
  expect(api.dispatch).toHaveBeenCalledOnce();
  await act(async () => submit().click());
  expect(api.dispatch).toHaveBeenCalledTimes(2);
  expect(api.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: "run", prompt: "Keep draft" }), expect.anything());
  expect(input()).toBeNull();
});

it("retains a settled height for the same card revision and never shrinks on an unresolved image", async () => {
  const f = mount(), api = apiFixture(), owner = controller(api, "height-source");
  const value = create(ExtensionCardSchema, { ...card(), html: "<div>original height</div>", cardId: "height-card" });
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true }));
  const show = async (target: typeof value, current = owner) => {
    await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={current}>
      <ExtensionCard card={target} t={t} />
    </ExtensionCardTimelineProvider>));
    return f.element.querySelector("iframe")!;
  };
  const frame = await show(value), doc = frame.contentDocument!;
  doc.open(); doc.write(frame.getAttribute("srcdoc")!); doc.close();
  let measured = 317.5;
  vi.spyOn(doc.body, "getBoundingClientRect").mockImplementation(() => ({ height: measured } as DOMRect));
  await act(async () => frame.dispatchEvent(new Event("load")));
  expect(frame.style.height).toBe("318px");
  const image = doc.createElement("img");
  let ready = false;
  Object.defineProperty(image, "complete", { get: () => ready });
  doc.body.append(image);
  measured = 145;
  frame.dispatchEvent(new Event("load"));
  expect(frame.style.height).toBe("318px");
  measured = 450;
  frame.dispatchEvent(new Event("load"));
  expect(frame.style.height).toBe("450px");
  await Promise.resolve();
  const key = extensionCardHeightKey(JSON.stringify(["owner", "height-source", "https://height-source.example.test"]), value);
  expect(readExtensionCardHeight(key, 160)).toBe(318);
  measured = 205;
  ready = true;
  image.dispatchEvent(new Event("load"));
  expect(frame.style.height).toBe("205px");
  await act(async () => f.root.render(null));
  expect((await show(value)).style.height).toBe("205px");
  expect((await show(value, controller(api, "different"))).style.height).toBe("160px");
  expect((await show(create(ExtensionCardSchema, { ...value, html: "<div>new height</div>" }))).style.height).toBe("160px");
});

it("coalesces projections of a card and discards late writes from forms, replaced documents and detached frames", async () => {
  const controls: Array<() => void> = [];
  const host = (key: string, initial: number, form = false) => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    frame.style.height = "160px";
    const doc = frame.contentDocument!;
    doc.body.innerHTML = "<div>Card</div>";
    let height = initial;
    vi.spyOn(doc.body, "getBoundingClientRect").mockImplementation(() => ({ height } as DOMRect));
    const stop = observeExtensionCardHeight(frame, doc, form, key, 160);
    controls.push(() => { stop(); frame.remove(); });
    return { frame, stop, resize(next: number) { height = next; frame.dispatchEvent(new Event("load")); } };
  };
  const key = (name: string) => extensionCardHeightKey(name, card());
  try {
    const first = host(key("split"), 180), other = host(key("split"), 240);
    const late = host(key("detached"), 200), replaced = host(key("replaced"), 260);
    host(key("form"), 300, true);
    late.frame.remove(); replaced.stop();
    const coalesced = host(key("batch"), 175);
    coalesced.resize(187); coalesced.resize(312);
    await Promise.resolve();
    expect([first.frame.style.height, other.frame.style.height]).toEqual(["180px", "240px"]);
    expect(readExtensionCardHeight(key("split"), 160)).toBe(180);
    for (const id of ["form", "detached", "replaced"]) expect(readExtensionCardHeight(key(id), 160)).toBe(160);
    expect(readExtensionCardHeight(key("batch"), 160)).toBe(312);
    coalesced.resize(314);
    await Promise.resolve();
    expect(readExtensionCardHeight(key("batch"), 160)).toBe(312);
    coalesced.resize(1200);
    await Promise.resolve();
    expect(readExtensionCardHeight(key("batch"), 160)).toBe(900);
  } finally { for (const stop of controls) stop(); }
});

it("keeps the task source for keyboard and separate activations, refusing missing or ambiguous sources", async () => {
  const f = mount(), api = apiFixture(), owner = controller(api);
  const remote = vi.fn(async () => {}), navigate = vi.fn();
  const saved = [{ id: "owner", serverId: "one" }, { id: "other", serverId: "two" }];
  Object.assign(owner.state, { profiles: saved });
  Object.assign(owner, { openMachineSession: remote, navigate });
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const value = create(ExtensionCardSchema, { ...card(), html:
    '<button data-joko-action="run" data-joko-session-link="joko://session/same?server=two">Remote</button>'
    + '<a data-joko-link="joko://session/same">Local</a>'
    + '<button data-joko-action="danger">Act</button>' });
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true }));
  try {
    await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={owner}>
      <ExtensionCard card={value} t={t} />
    </ExtensionCardTimelineProvider>));
    const frame = f.element.querySelector("iframe")!, doc = frame.contentDocument!;
    doc.open(); doc.write(frame.getAttribute("srcdoc")!); doc.close();
    const intercept = vi.spyOn(doc, "addEventListener");
    await act(async () => frame.dispatchEvent(new Event("load")));
    const activate = (type: string, selector: string, extra: object = {}) => act(async () => {
      const listener = intercept.mock.calls.find(([name]) => name === type)![1] as EventListener;
      listener.call(doc, { type, target: doc.querySelector(selector), isTrusted: true, preventDefault() {}, ...extra } as unknown as Event);
    });
    await activate("keydown", "button", { key: "Enter" });
    expect(remote).toHaveBeenCalledWith("other", "same", expect.objectContaining({ serverId: "two" }));
    await activate("auxclick", "button", { button: 1 });
    expect(open).toHaveBeenCalledWith(expect.stringContaining("other"), "_blank", "noopener,noreferrer");
    await activate("click", "a", { ctrlKey: true });
    expect(open).toHaveBeenLastCalledWith(expect.stringContaining("owner"), "_blank", "noopener,noreferrer");
    await activate("auxclick", "button:last-child", { button: 1 });
    saved.push({ id: "duplicate", serverId: "two" });
    await activate("click", "button");
    saved.splice(1);
    await activate("click", "button");
    expect(remote).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(2);
    expect(api.dispatch).not.toHaveBeenCalled();
    expect(owner.openHttpLink).not.toHaveBeenCalled();
  } finally { open.mockRestore(); }
});

it("opens a single task shortcut directly, presents several by keyboard and drops inactive owners", async () => {
  vi.useFakeTimers();
  const f = mount(), api = apiFixture(), owner = new AbortController();
  const first = create(ExtensionCardTaskShortcutSchema, { cardId: "card", actionId: "open", revision: "a".repeat(64), label: "View map", icon: "globe" });
  const second = create(ExtensionCardTaskShortcutSchema, { ...first, cardId: "second", actionId: "play", label: "Play", icon: "gamepad" });
  const list = vi.fn(async () => [first]);
  const dispatch = vi.fn(async () => ({ accepted: true, clickId: "click-id" }));
  api.taskShortcuts = sessionId => ({ sessionId, owner: owner.signal, list, dispatch });
  const failures: string[] = [];
  const render = (catalogRevision: bigint) => act(async () => f.root.render(<TaskShortcutMenu
    sessionId="task" read={() => api} timeline={[]} catalogRevision={catalogRevision} t={t}
    runAction={(_key, work) => { void work().catch(error => { failures.push(String(error)); }); }} />));
  await render(1n);
  const target = () => f.element.querySelector<HTMLButtonElement>("button")!;
  expect(target().getAttribute("aria-label")).toBe("View map");
  await act(async () => { target().click(); target().click(); });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ actionId: "open", revision: first.revision }), expect.anything());
  list.mockResolvedValue([first, second]);
  await render(2n);
  await act(async () => vi.advanceTimersByTimeAsync(200).then(() => {}));
  expect(target().getAttribute("aria-label")).toBe("Plugin shortcuts");
  const key = (node: Element, value: string) => act(() => {
    node.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));
  });
  key(target(), "ArrowDown");
  expect(document.activeElement?.textContent).toBe("View map");
  key(document.activeElement!, "End");
  expect(document.activeElement?.textContent).toBe("Play");
  key(document.activeElement!, "Escape");
  expect(document.activeElement).toBe(target());
  act(() => target().click());
  dispatch.mockResolvedValueOnce({ accepted: false, clickId: "" });
  await act(async () => { f.element.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!.click(); });
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ actionId: "play" }), expect.anything());
  expect(failures[0]).toContain(t("extensionCards.actionRejected"));
  expect(api.dispatch).not.toHaveBeenCalled();
  act(() => owner.abort());
  expect(target()).toBeNull();
});

it("does not publish shortcuts from a previous task or send after the page is hidden", async () => {
  const f = mount(), api = apiFixture(), owner = new AbortController();
  const visible = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const hint = create(ExtensionCardTaskShortcutSchema, { cardId: "card", actionId: "go", revision: "b".repeat(64), label: "Go", icon: "panel" });
  let release!: () => void;
  const dispatch = vi.fn(), list = vi.fn().mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve([{ ...hint, label: "Old" }]);
  })).mockResolvedValue([hint]);
  api.taskShortcuts = sessionId => ({ sessionId, owner: owner.signal, list, dispatch });
  const render = (id: string) => act(async () => f.root.render(<TaskShortcutMenu
    sessionId={id} read={() => api} timeline={[]} catalogRevision={0n} t={t} runAction={(_key, work) => void work()} />));
  try {
    await render("old"); await render("current");
    await act(async () => release());
    const button = f.element.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("Go");
    visible.mockReturnValue(true);
    act(() => { button.click(); document.dispatchEvent(new Event("visibilitychange")); });
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.element.querySelector("button")).toBeNull();
    visible.mockReturnValue(false);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(list).toHaveBeenCalledTimes(3);
  } finally { visible.mockRestore(); }
});

it("keeps a focused poster action and its document through a published update, and replaces a changed action", async () => {
  const f = mount(), api = apiFixture(), owner = controller(api);
  const render = async (label: string, action: string, task = "task") => {
    const snapshot = create(ExtensionCardSchema, { ...card(), sessionId: task, html: `<p>${label}</p><button data-joko-action="${action}">${label}</button>` });
    api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: snapshot, interactive: true }));
    await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={owner}><ExtensionCard card={snapshot} t={t} /></ExtensionCardTimelineProvider>));
  };
  await render("Review", "open-pr");
  const frame = f.element.querySelector("iframe")!, poster = frame.contentDocument!, shell = frame.getAttribute("srcdoc")!;
  // jsdom does not load srcdoc. Fire the load after installing the same sandbox shell as the browser.
  poster.open(); poster.write(shell); poster.close();
  await act(async () => frame.dispatchEvent(new Event("load")));
  const button = poster.querySelector("button")!;
  button.focus(); button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  await render("Ready to review", "open-pr");
  expect(frame.getAttribute("srcdoc")).toBe(shell);
  expect(f.element.querySelector("iframe")?.contentDocument).toBe(poster);
  expect(poster.activeElement).toBe(button);
  expect(poster.querySelector("button")).toBe(button);
  expect(button.textContent).toBe("Ready to review");
  await render("Merge", "merge-pr");
  expect(button.isConnected).toBe(false);
  expect(poster.querySelector("button")?.getAttribute("data-joko-action")).toBe("merge-pr");
  await render("Review", "open-pr", "another-task");
  expect(f.element.querySelector("iframe")).not.toBe(frame);
});
it("keeps a focused host audio control while a publication updates its duration", async () => {
  const f = mount(), api = apiFixture(), owner = controller(api), uri = `joko-media://blobs/${"a".repeat(64)}.wav`;
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  Object.assign(api, { loadMedia: vi.fn() });
  const render = async (duration: number) => {
    const snapshot = create(ExtensionCardSchema, { ...card(), html: `<div data-joko-audio="${uri}" data-joko-audio-duration="${duration}"></div>` });
    api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: snapshot, interactive: true }));
    await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={owner}><ExtensionCard card={snapshot} t={t} /></ExtensionCardTimelineProvider>));
  };
  try {
    await render(12);
    const frame = f.element.querySelector("iframe")!, poster = frame.contentDocument!;
    poster.open(); poster.write(frame.getAttribute("srcdoc")!); poster.close();
    await act(async () => frame.dispatchEvent(new Event("load")));
    const seek = poster.querySelector<HTMLInputElement>("input[type=range]")!;
    seek.focus();
    await render(24);
    expect(poster.activeElement).toBe(seek);
    expect(poster.querySelector("input[type=range]")).toBe(seek);
    expect(seek.max).toBe("24");
  } finally {
    await act(async () => f.root.render(null));
    pause.mockRestore(); load.mockRestore();
  }
});
it("uses the current card's declared picker and clears without sending a route or form", async () => {
  const f = mount(), api = apiFixture(), owner = controller(api), snapshot = emptySnapshot();
  const capabilities = new Map([["input.text", { supported: true }], ["model.switch", { supported: true }]]);
  const saved = { backendId: "pi", providerId: "work", modelId: "review", effort: "", fastMode: false };
  const groupPreview = { selected: { available: true, source: saved }, effortId: "" };
  const preview = vi.fn(async () => groupPreview);
  Object.assign(owner, { providerGroups: { taskModels: { list: async () => ({ config: { revision: 7n, groups: [{ groupId: "reviews", name: "Reviews" }] } }), preview } } });
  Object.assign(owner.state, { snapshot: { ...snapshot, settings: { ...snapshot.settings, taskModelGroupsAvailable: true }, backends: [{ id: "pi", name: "Pi", health: "healthy", capabilities }],
    providers: [{ backendId: "pi", id: "work", authenticationState: "authenticated" }],
    models: [{ backendId: "pi", providerId: "work", providerName: "Work", modelId: "review", name: "Review model",
      available: true, inputModalities: ["text"], outputModalities: ["text"], efforts: [], defaultVisible: true,
      supportsFast: false, supportsImages: false, contextWindow: 2048, maximumOutputTokens: 512, currencyCode: "USD" }] } });
  const content = (action: string) => create(ExtensionCardSchema, { ...card(), html: `${html("Draft")}<button data-joko-action="${action}" data-joko-model-select="${escape(saved)}" data-joko-model-clear-action="pr:inherit" data-joko-model-clear-label="Follow task">Choose</button>` });
  const render = async (action: string) => {
    const publication = content(action);
    api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: publication, interactive: true }));
    await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={owner}><ExtensionCard card={publication} t={t} /></ExtensionCardTimelineProvider>));
  };
  await render("pr:pick");
  const frame = f.element.querySelector("iframe")!, poster = frame.contentDocument!;
  poster.open(); poster.write(frame.getAttribute("srcdoc")!); poster.close();
  const intercept = vi.spyOn(poster, "addEventListener");
  await act(async () => frame.dispatchEvent(new Event("load")));
  const bridge = intercept.mock.calls.find(([type]) => type === "click")![1] as EventListener;
  const open = async () => act(async () => bridge.call(poster, { isTrusted: true, target: poster.querySelector("[data-joko-model-select]"), preventDefault() {} } as unknown as Event));
  await open();
  await act(async () => document.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  await act(async () => [...document.querySelectorAll<HTMLElement>('.model-picker__row')].find(row => row.textContent?.includes("Review model"))!.click());
  expect(api.dispatch).toHaveBeenCalledOnce();
  expect(api.dispatch.mock.calls[0]![0]).toMatchObject({ actionId: "pr:pick", modelSelection: { backendId: "pi", providerId: "work", modelId: "review", fastMode: false, ultrafastMode: false } });
  expect(api.dispatch.mock.calls[0]![0]).not.toHaveProperty("formValues");
  await open();
  await act(async () => [...document.querySelectorAll("button")].find(button => button.textContent === "Follow task")!.click());
  expect(api.dispatch.mock.calls[1]![0]).toEqual({ sessionId: "task", cardId: card().cardId, actionId: "pr:inherit", prompt: "" });
  const selectGroup = (element: HTMLSelectElement) => act(async () => { element.value = "reviews"; element.dispatchEvent(new Event("change", { bubbles: true })); });
  await open(); await act(async () => document.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  await selectGroup(document.querySelector<HTMLSelectElement>(".model-picker__task-groups")!);
  expect(preview).toHaveBeenCalledOnce();
  expect(preview.mock.calls[0]).toEqual([{ groupId: "reviews", expectedRevision: 7n, hasImages: false }, expect.any(AbortSignal)]);
  expect(api.dispatch.mock.calls[2]![0]).toMatchObject({ actionId: "pr:pick", modelSelection: saved, modelGroup: { groupId: "reviews", expectedRevision: 7n } });
  let releasePreview!: (result: typeof groupPreview) => void;
  preview.mockImplementationOnce(() => new Promise<typeof groupPreview>(resolve => { releasePreview = resolve; }));
  await open(); await act(async () => document.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  await selectGroup(document.querySelector<HTMLSelectElement>(".model-picker__task-groups")!);
  expect(preview).toHaveBeenCalledTimes(2);
  await render("replacement");
  await act(async () => releasePreview(groupPreview));
  expect(document.querySelector(".model-picker-trigger")).toBeNull();
  expect(api.dispatch).toHaveBeenCalledTimes(3);

  // Empty/unavailable model group sets failed alert cleanly without unhandled rejection
  preview.mockResolvedValueOnce({ selected: { available: false, source: saved }, effortId: "" });
  await open(); await act(async () => document.querySelector<HTMLButtonElement>(".model-picker-trigger")!.click());
  await selectGroup(document.querySelector<HTMLSelectElement>(".model-picker__task-groups")!);
  expect(document.querySelector(".model-picker-trigger")).toBeNull();
  expect(f.element.querySelector('[role="alert"]')).not.toBeNull();
  expect(api.dispatch).toHaveBeenCalledTimes(3);
});
it("keeps host account authorization in Desktop controls and exposes an explicit cancel while authorizing", async () => {
  const f = mount(), api = apiFixture(), hostCard = create(ExtensionCardSchema, { cardId: "host-authorization", sessionId: "task", extensionName: "Mail", html: '<p>Connect account</p><button data-joko-action="host:connect-account">Connect account</button>' });
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: hostCard, interactive: true, hostAuthorization: true, authorizationPhase: ExtensionAuthorizationPhase.PREPARING, authorizationClientConfigured: true }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={hostCard} t={t} /></ExtensionCardTimelineProvider>));
  expect(f.element.textContent).toContain("Desktop");
  Object.assign(api, { canAuthorizeAccount: true });
  let signal!: AbortSignal;
  api.dispatch.mockImplementation(async (_request: unknown, options: { signal: AbortSignal }) => {
    signal = options.signal; return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true }));
  });
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api, "desktop")}><ExtensionCard card={hostCard} t={t} /></ExtensionCardTimelineProvider>));
  expect(f.element.querySelector("iframe")).toBeNull();
  await act(async () => [...f.element.querySelectorAll("button")].find(button => button.textContent === "Connect account")!.click());
  const cancel = [...f.element.querySelectorAll("button")].find(button => button.textContent === "Cancel"); expect(cancel).toBeDefined();
  await act(async () => cancel!.click()); expect(signal.aborted).toBe(true);
});
it("retains its original API while the same owner's mail-link callback or parent state changes", async () => {
  const f = mount(), api = apiFixture(), view = controller(api), bind = vi.fn(() => ({ ...api })); Object.assign(view, { extensionCardApi: bind });
  const render = () => <ExtensionMailLinkContext.Provider value={async () => false}><ExtensionCardTimelineProvider controller={view}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider></ExtensionMailLinkContext.Provider>;
  await act(async () => f.root.render(render())); await act(async () => f.root.render(render()));
  expect(bind).toHaveBeenCalledOnce();
});
function edit(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true }));
}

it("retains edits across autosave echoes and barriers survive Strict Mode effect replay", async () => {
  const f = mount(), api = apiFixture(), view = controller(api);
  const render = (value = card()) => <StrictMode><ExtensionCardTimelineProvider controller={view}><ExtensionCard card={value} t={t} /></ExtensionCardTimelineProvider></StrictMode>;
  await act(async () => f.root.render(render()));
  const input = f.element.querySelector<HTMLInputElement>('input[aria-label="Subject"]')!; expect(input.disabled).toBe(false);
  await act(async () => edit(input, "Local edit"));
  expect(api.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ formValues: [{ name: "subject", value: "Local edit" }], change: true }), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect((await pendingExtensionCardFormDelivery(api.formScope("task"))) ?? true).toBe(true);
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: card("Saved elsewhere"), interactive: true }));
  await act(async () => f.root.render(render(card("Saved elsewhere"))));
  expect(f.element.querySelector<HTMLInputElement>('input[aria-label="Subject"]')?.value).toBe("Local edit");
  const frame = f.element.querySelector("iframe")!; expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
  expect(frame.getAttribute("srcdoc")).toContain("script-src 'none'");
});

it("keeps failed form changes pending until a successful retry and releases them on owner retirement", async () => {
  const f = mount(), api = apiFixture(); api.dispatch.mockResolvedValue({ accepted: false });
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  await act(async () => edit(f.element.querySelector("input")!, "Unsaved"));
  expect(await pendingExtensionCardFormDelivery(api.formScope("task"))).toBe(false); expect(f.element.querySelector('[role="alert"]')).not.toBeNull();
  api.dispatch.mockResolvedValue({ accepted: true });
  await act(async () => [...f.element.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click());
  expect((await pendingExtensionCardFormDelivery(api.formScope("task"))) ?? true).toBe(true);
  api.dispatch.mockResolvedValue({ accepted: false }); await act(async () => edit(f.element.querySelector("input")!, "Another edit"));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api, "second")}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  expect((await pendingExtensionCardFormDelivery(api.formScope("task"))) ?? true).toBe(true);
});

it("ignores a late snapshot from the old connection and leaves shared history read-only", async () => {
  const f = mount(), first = apiFixture(), second = apiFixture(); let finish!: (value: unknown) => void;
  first.get.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(first)}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  second.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: card("Current owner"), interactive: true }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(second, "second")}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  await act(async () => finish(create(ExtensionCardServiceGetResponseSchema, { card: card("Old owner"), interactive: true })));
  expect(f.element.querySelector<HTMLInputElement>("input")?.value).toBe("Current owner");
  const shared = apiFixture();
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(shared, "second", true)}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  expect(shared.get).not.toHaveBeenCalled(); expect(shared.dispatch).not.toHaveBeenCalled(); expect(f.element.querySelector("input")).toBeNull(); expect(f.element.textContent).toContain("read-only");
});

it("refreshes a visible working card until the service reports its finite working window ended", async () => {
  const f = mount(), api = apiFixture(); vi.useFakeTimers();
  api.get.mockResolvedValueOnce(create(ExtensionCardServiceGetResponseSchema, { card: card(), interactive: true, working: true }))
    .mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: card(), interactive: true, working: false }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  expect(f.element.querySelector("article")?.getAttribute("aria-busy")).toBe("true");
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(f.element.querySelector("article")?.getAttribute("aria-busy")).toBe("false");
  const settled = api.get.mock.calls.length; await act(async () => { await vi.advanceTimersByTimeAsync(6000); }); expect(api.get).toHaveBeenCalledTimes(settled);
});

function mailCard() {
  const fields = [...["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: name === "subject" ? "Draft" : "" })),
    { name: "attachmentItems", label: "Files", value: "[]", kind: "mail-attachments" }];
  const mail = { accountId: "account", draftId: "draft", key: "11111111-1111-4111-8111-111111111111", from: "owner@example.test", fields, attachments: [], state: "draft", status: "Saved", sendLabel: "Send", fromLabel: "From" };
  return create(ExtensionCardSchema, { ...card(), html: `<div data-joko-mail="${escape(mail)}"></div><div data-joko-form="${escape(fields)}" data-joko-change="save"></div>` });
}
it.each(["send", "now"])("reads the original pending mail %s on refusal without repeating the click", async kind => {
  vi.useFakeTimers();
  const f = mount(), api = apiFixture(), source = mailCard(), actionId = `mail:${kind}:11111111-1111-4111-8111-111111111111`;
  const value = create(ExtensionCardSchema, { ...source, html: source.html + `<button data-joko-action="${actionId}">Send</button>` });
  const snapshot = create(ExtensionCardServiceGetResponseSchema, { card: value, interactive: true });
  api.get.mockResolvedValue(snapshot);
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={value} t={t} /></ExtensionCardTimelineProvider>));
  const frame = f.element.querySelector("iframe")!, doc = frame.contentDocument!;
  doc.open(); doc.write(frame.getAttribute("srcdoc")!); doc.close();
  const intercept = vi.spyOn(doc, "addEventListener");
  await act(async () => frame.dispatchEvent(new Event("load")));
  const bridge = intercept.mock.calls.find(([type]) => type === "click")![1] as EventListener;
  const button = () => doc.querySelector("[data-joko-action]")!;
  const fire = () => act(async () => bridge.call(doc, { isTrusted: true, target: button(), preventDefault() {} } as unknown as Event));
  api.dispatch.mockResolvedValueOnce({ accepted: false });
  api.get.mockResolvedValueOnce(create(ExtensionCardServiceGetResponseSchema, { ...snapshot, pending: create(ExtensionCardPendingStateSchema, {
    clickId: "click_other_view", actionId, phase: ExtensionCardPendingPhase.PENDING, label: "Sending"
  }) }));
  await fire();
  expect(button().getAttribute("data-host-busy")).toBe("Sending");
  expect(f.element.querySelector('article')?.getAttribute("aria-busy")).toBe("true");
  expect(f.element.querySelector('[role="alert"]')).toBeNull();
  await fire();
  expect(api.dispatch).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(button().textContent).toBe("Send");
  expect(f.element.querySelector('article')?.getAttribute("aria-busy")).toBe("false");
  expect(api.dispatch).toHaveBeenCalledOnce();
});
async function pick(element: HTMLElement) {
  const input = element.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["private bytes"], "notes.txt", { type: "text/plain" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
}
it("holds failed attachment delivery across snapshots until retry or explicit cancellation", async () => {
  const f = mount(), api = apiFixture(), upload = vi.fn<ExtensionCardApi["uploadAttachment"]>(async () => { throw new Error("Unavailable"); });
  Object.assign(api, { uploadAttachment: upload }); api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: mailCard(), interactive: true }));
  const render = () => <ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={mailCard()} t={t} /></ExtensionCardTimelineProvider>;
  await act(async () => f.root.render(render())); await pick(f.element);
  expect(await pendingExtensionCardFormDelivery(api.formScope("task"))).toBe(false);
  await act(async () => f.root.render(render())); expect(f.element.querySelector('[role="alert"]')).not.toBeNull();
  upload.mockImplementation(async () => "receipt");
  await act(async () => [...f.element.querySelectorAll("button")].find(button => button.textContent === "Retry")!.click());
  expect(api.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ uploadId: "receipt", actionId: "mail:attach:11111111-1111-4111-8111-111111111111" }), expect.anything());
  expect(pendingExtensionCardFormDelivery(api.formScope("task"))).toBeUndefined();
  upload.mockImplementation(async () => { throw new Error("Unavailable"); }); await pick(f.element);
  await act(async () => [...f.element.querySelectorAll("button")].find(button => button.textContent === "Cancel")!.click());
  expect(pendingExtensionCardFormDelivery(api.formScope("task"))).toBeUndefined();
});
it("retires the original attachment selection before a new connection can dispatch it", async () => {
  const f = mount(), first = apiFixture(), second = apiFixture(); let finish!: (value: string) => void; let signal!: AbortSignal;
  Object.assign(first, { uploadAttachment: vi.fn((_task, _card, _file, _inline, abort: AbortSignal) => { signal = abort; return new Promise<string>(resolve => { finish = resolve; }); }) });
  for (const api of [first, second]) api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: mailCard(), interactive: true }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(first)}><ExtensionCard card={mailCard()} t={t} /></ExtensionCardTimelineProvider>));
  await pick(f.element); expect(signal.aborted).toBe(false);
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(second, "second")}><ExtensionCard card={mailCard()} t={t} /></ExtensionCardTimelineProvider>));
  expect(signal.aborted).toBe(true); await act(async () => finish("late-receipt"));
  expect(first.dispatch).not.toHaveBeenCalled(); expect(second.dispatch).not.toHaveBeenCalled(); expect(pendingExtensionCardFormDelivery(first.formScope("task"))).toBeUndefined();
});

it.each([
  [ExtensionCardPendingPhase.REJECTED, "Mailbox quota reached"],
  [ExtensionCardPendingPhase.UNCONFIRMED, t("extensionCards.actionUnconfirmed")]
] as const)("locks the form while slow and releases it after host phase %s", async (phase, notice) => {
  const f = mount(), api = apiFixture(); vi.useFakeTimers();
  api.get
    .mockResolvedValueOnce(create(ExtensionCardServiceGetResponseSchema, {
      card: card(),
      interactive: true,
      pending: create(ExtensionCardPendingStateSchema, {
        clickId: "click_slow_01",
        actionId: "send",
        label: "Sending...",
        phase: ExtensionCardPendingPhase.SLOW
      })
    }))
    .mockResolvedValueOnce(create(ExtensionCardServiceGetResponseSchema, {
      card: card(),
      interactive: true,
      pending: create(ExtensionCardPendingStateSchema, {
        clickId: "click_slow_01",
        actionId: "send",
        label: "Sending...",
        phase,
        ...(phase === ExtensionCardPendingPhase.REJECTED ? { note: notice } : {})
      })
    }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={card()} t={t} /></ExtensionCardTimelineProvider>));
  expect(f.element.querySelector("article")?.getAttribute("aria-busy")).toBe("true");
  expect(f.element.querySelector('input[aria-label="Subject"]')).toBeNull();
  expect(f.element.querySelector(".extension-card-form__static")?.textContent).toBe("Draft");
  expect(api.dispatch).not.toHaveBeenCalled();
  expect(f.element.querySelector(".extension-card__pending-notice")?.textContent).toBe("Still working...");
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(f.element.querySelector("article")?.getAttribute("aria-busy")).toBe("false");
  expect(f.element.querySelector(".extension-card-form__static")).toBeNull();
  const subject = f.element.querySelector<HTMLInputElement>('input[aria-label="Subject"]')!;
  expect(subject.disabled).toBe(false);
  expect(subject.value).toBe("Draft");
  expect(f.element.querySelector(".extension-card__pending-notice")?.textContent).toBe(notice);
  await act(async () => edit(subject, "After release"));
  expect(api.dispatch).toHaveBeenCalledOnce();
  expect(api.dispatch).toHaveBeenCalledWith(
    expect.objectContaining({ formValues: [{ name: "subject", value: "After release" }], change: true }),
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
});

it("updates the mail countdown on second boundaries, pauses it while hidden, and stops at the original deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T12:00:00.000Z"));
  const deadline = Date.now() + 10_000;
  const f = mount(), api = apiFixture();
  const fields = ["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: name === "body" ? "Hello" : "" }));
  const mail = {
    accountId: "account",
    draftId: "draft",
    key: "11111111-1111-4111-8111-111111111111",
    from: "owner@example.test",
    fields,
    attachments: [],
    state: "sending",
    status: "Sending in 10s",
    sendLabel: "Send",
    sendingLabel: "Sending…",
    fromLabel: "From",
    pendingSend: { deadline, label: "Sending in {seconds}s", cancelLabel: "Undo", sendNowLabel: "Send now" },
  };
  const countdownHtml =
    `<div data-joko-mail="${escape(mail)}"></div>` +
    `<div data-joko-form="${escape(fields)}"></div>` +
    `<div><div>From: owner@example.test</div><div><span>Sending in 10s</span><div>` +
    `<button data-joko-action="mail:cancel:${mail.key}"><span>Undo</span></button>` +
    `<button data-joko-action="mail:now:${mail.key}" data-joko-pending-label="Sending…"><span data-mail-progress="true"><span style="transform:scaleX(0)"></span></span><span>Send now</span></button>` +
    `</div></div></div>`;
  const snapshot = create(ExtensionCardSchema, { ...card(), html: countdownHtml });
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: snapshot, interactive: true, working: false }));
  await act(async () => f.root.render(<ExtensionCardTimelineProvider controller={controller(api)}><ExtensionCard card={snapshot} t={t} /></ExtensionCardTimelineProvider>));

  const frame = f.element.querySelector("iframe")!, poster = frame.contentDocument!;
  poster.open(); poster.write(frame.getAttribute("srcdoc")!); poster.close();
  await act(async () => frame.dispatchEvent(new Event("load")));

  const statusSpan = () => poster.querySelector("body > div:last-child > div:last-child > span");
  const fill = () => poster.querySelector<HTMLElement>("[data-mail-progress] > span");
  const nowButton = () => poster.querySelector<HTMLButtonElement>(`[data-joko-action="mail:now:${mail.key}"]`);

  expect(statusSpan()?.textContent).toBe("Sending in 10s");
  expect(nowButton()?.getAttribute("aria-label")).toBe("Send now, Sending in 10s");
  const renamed = vi.spyOn(nowButton()!, "setAttribute");
  const visibility = vi.spyOn(frame.ownerDocument, "visibilityState", "get").mockReturnValue("visible");
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(renamed).not.toHaveBeenCalledWith("aria-label", expect.anything());

    await act(async () => { await vi.advanceTimersByTimeAsync(3750); });
    expect(statusSpan()?.textContent).toBe("Sending in 6s");
    expect(fill()?.style.transform).toBe("scaleX(0.4)");
    expect(nowButton()?.getAttribute("aria-label")).toBe("Send now, Sending in 6s");

    visibility.mockReturnValue("hidden");
    frame.ownerDocument.dispatchEvent(new Event("visibilitychange"));
    await act(async () => { await vi.advanceTimersByTimeAsync(3200); });
    expect(statusSpan()?.textContent).toBe("Sending in 6s");
    visibility.mockReturnValue("visible");
    frame.ownerDocument.dispatchEvent(new Event("visibilitychange"));
    expect(statusSpan()?.textContent).toBe("Sending in 3s");

    await act(async () => { await vi.advanceTimersByTimeAsync(2800); });
    expect(statusSpan()?.textContent).toBe("Sending in 0s");
    expect(fill()?.style.transform).toBe("scaleX(1)");
    renamed.mockClear();
    frame.ownerDocument.documentElement.classList.toggle("mail-countdown-test-theme");
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(renamed).not.toHaveBeenCalledWith("aria-label", expect.anything());
    expect(nowButton()?.getAttribute("aria-label")).toBe("Send now, Sending in 0s");
  } finally { visibility.mockRestore(); renamed.mockRestore(); }
});

it("hydrates declarative PR status, open-only, merge-ready, archive, copy-link, and session-link slots", async () => {
  const f = mount(), api = apiFixture();
  const archiveSession = vi.fn(async () => {});
  const navigate = vi.fn();
  const writeText = vi.fn(async () => {});
  Object.defineProperty(globalThis.navigator, "clipboard", { value: { writeText }, configurable: true });

  const makeOwner = (prState: "open" | "merged", overrides: {
    hasConflicts?: boolean;
    failedChecks?: number;
    unresolved?: number;
    archived?: boolean;
    guest?: boolean;
  } = {}) => {
    const owner = controller(api, "one", overrides.guest === true);
    const snapshot = emptySnapshot();
    Object.assign(owner.state, {
      snapshot: {
        ...snapshot,
        sessions: [{
          id: "task",
          archived: overrides.archived === true,
          hidden: false,
          codeHostPullRequests: [{
            key: "github.com/acme/app#42",
            host: "github.com",
            repositoryOwner: "acme",
            repositoryName: "app",
            number: 42,
            webUrl: "https://github.com/acme/app/pull/42",
            projection: {
              state: prState,
              draft: false,
              title: "Ship PR slots",
              headBranch: "feat/pr-slots",
              unresolvedReviewThreadCount: overrides.unresolved ?? 0,
              hasConflicts: overrides.hasConflicts ?? false,
              checks: { total: 3, passed: overrides.failedChecks ? 2 : 3, failed: overrides.failedChecks ?? 0, pending: 0, skipped: 0 },
              observedAt: Date.now(),
            },
          }],
        }],
      },
    });
    Object.assign(owner, { archiveSession, navigate });
    return owner;
  };

  const slotHtml =
    `<div data-joko-pr-status="acme/app#42">Fallback status</div>` +
    `<span data-joko-pr-open-only="acme/app#42">Open controls</span>` +
    `<button data-joko-action="pr:merge" data-joko-pr-merge-ready="acme/app#42" style="display:none">Merge</button>` +
    `<button data-joko-task-archive="acme/app#42" style="display:none">Archive</button>` +
    `<button data-joko-copy-link="https://github.com/acme/app/pull/42" style="display:none">Copy</button>` +
    `<button data-joko-action="open:worker" data-joko-session-link="joko://session/worker_42">Open worker</button>` +
    `<a data-joko-link="joko://session/task_99">Open linked task</a>`;
  const snapshotCard = create(ExtensionCardSchema, { ...card(), html: slotHtml });
  api.get.mockResolvedValue(create(ExtensionCardServiceGetResponseSchema, { card: snapshotCard, interactive: true }));

  const renderWith = async (owner: AppController) => {
    await act(async () => f.root.render(
      <ExtensionCardTimelineProvider controller={owner}>
        <ExtensionCard card={snapshotCard} t={t} />
      </ExtensionCardTimelineProvider>,
    ));
  };

  await renderWith(makeOwner("open"));
  const frame = f.element.querySelector("iframe")!, poster = frame.contentDocument!;
  poster.open(); poster.write(frame.getAttribute("srcdoc")!); poster.close();
  const intercept = vi.spyOn(poster, "addEventListener");
  await act(async () => frame.dispatchEvent(new Event("load")));
  const bridge = intercept.mock.calls.find(([type]) => type === "click")![1] as EventListener;
  const trustedClick = (selector: string) => act(async () => {
    const target = poster.querySelector(selector);
    expect(target).not.toBeNull();
    bridge.call(poster, { isTrusted: true, target, preventDefault() {} } as unknown as Event);
  });

  // Open & clean PR: status badges rendered, merge-ready visible, open-only visible, archive hidden, copy-link visible
  const statusRow = poster.querySelector("[data-host-pr-status-row]")!;
  expect(statusRow).not.toBeNull();
  expect(statusRow.textContent).toContain("3 passed");
  expect(statusRow.textContent).toContain("Threads resolved");
  expect(statusRow.textContent).toContain("Ready to merge");
  expect(poster.querySelector<HTMLElement>("[data-joko-pr-open-only]")!.style.display).not.toBe("none");
  expect(poster.querySelector<HTMLElement>("button[data-joko-pr-merge-ready]")!.style.display).toBe("inline-flex");
  expect(poster.querySelector<HTMLElement>("button[data-joko-task-archive]")!.style.display).toBe("none");
  expect(poster.querySelector<HTMLElement>("button[data-joko-copy-link]")!.style.display).toBe("inline-flex");

  // Copy link works and announces copied status
  await trustedClick("button[data-joko-copy-link]");
  expect(writeText).toHaveBeenCalledWith("https://github.com/acme/app/pull/42");
  expect(f.element.textContent).toContain("Link copied.");

  // Session link on button navigates in-app without dispatching card action
  await trustedClick("button[data-joko-session-link]");
  expect(navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "worker_42" });
  expect(api.dispatch).not.toHaveBeenCalled();

  // Session link on <a data-joko-link="joko://session/..."> navigates in-app without opening external link modal
  await trustedClick("a[data-joko-link]");
  expect(navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "task_99" });

  // Open PR with conflicts hides merge-ready button and displays conflict badge
  await renderWith(makeOwner("open", { hasConflicts: true, failedChecks: 1, unresolved: 2 }));
  expect(poster.querySelector<HTMLElement>("button[data-joko-pr-merge-ready]")!.style.display).toBe("none");
  expect(poster.querySelector("[data-host-pr-status-row]")!.textContent).toContain("1 failed");
  expect(poster.querySelector("[data-host-pr-status-row]")!.textContent).toContain("Merge conflicts");

  // Merged PR hides open-only and merge-ready, reveals task archive button, and clicking archives session
  await renderWith(makeOwner("merged"));
  expect(poster.querySelector<HTMLElement>("[data-joko-pr-open-only]")!.style.display).toBe("none");
  expect(poster.querySelector<HTMLElement>("button[data-joko-pr-merge-ready]")!.style.display).toBe("none");
  expect(poster.querySelector<HTMLElement>("button[data-joko-task-archive]")!.style.display).toBe("inline-flex");
  expect(poster.querySelector("[data-host-pr-status-row]")!.textContent).toContain("Merged");

  await trustedClick("button[data-joko-task-archive]");
  expect(archiveSession).toHaveBeenCalledWith("task", true);

  // Guest session hides archive button and blocks session navigation
  navigate.mockClear();
  await renderWith(makeOwner("merged", { guest: true }));
  const guestFrame = f.element.querySelector("iframe")!, guestPoster = guestFrame.contentDocument!;
  guestPoster.open(); guestPoster.write(guestFrame.getAttribute("srcdoc")!); guestPoster.close();
  const guestIntercept = vi.spyOn(guestPoster, "addEventListener");
  await act(async () => guestFrame.dispatchEvent(new Event("load")));
  expect(guestPoster.querySelector<HTMLElement>("button[data-joko-task-archive]")!.style.display).toBe("none");
  const guestBridge = guestIntercept.mock.calls.find(([type]) => type === "click")![1] as EventListener;
  await act(async () => {
    guestBridge.call(guestPoster, { isTrusted: true, target: guestPoster.querySelector("button[data-joko-session-link]"), preventDefault() {} } as unknown as Event);
  });
  expect(navigate).not.toHaveBeenCalled();
});

function archiveVisit() {
  const { root, element } = mount();
  const ready = { status: Archive.READY, reviewDigest: "original-review" };
  const reviewArchive = vi.fn(async () => ready);
  const archiveAfterMerge = vi.fn(async () => {});
  const archiveSession = vi.fn(async () => {});
  const readDraft = vi.fn(async (): Promise<unknown> => undefined);
  const original = create(ExtensionCardSchema, { cardId: "extension-card:merge", sessionId: "task", extensionId: "github",
    html: '<button data-joko-task-archive="acme/app#42" data-joko-task-archive-auto="">Archive</button>', updatedAt: timestampFromMs(555) });
  const session = { id: "task", name: "Original task", generation: 5n, lastUserInputAt: 123, archived: false,
    codeHostPullRequests: [{ key: "acme/app#42", webUrl: "https://github.com/acme/app/pull/42", projection: { state: "merged" } }] };
  const render = async (viewed: string[] = ["task"], key = "owner") => {
    const owner = controller({ reviewArchive, archiveAfterMerge } as unknown as ExtensionCardApi);
    Object.assign(owner, { archiveSession, readDraft });
    Object.assign(owner.state, { snapshot: { ...emptySnapshot(), sessions: [{ ...session }], timelineBySession: new Map([["task", [{ extensionCard: original }]]]) } });
    await act(async () => root.render(<StrictMode><MergedTaskArchive key={key} controller={owner} t={t} viewed={viewed}
      runAction={(_key, action) => { void action(); }} /></StrictMode>));
  };
  return { element, ready, session, reviewArchive, archiveAfterMerge, archiveSession, readDraft, render };
}

it("rechecks the exact merge on leaving the last split, then offers undo for the original task", async () => {
  const f = archiveVisit();
  await f.render();
  expect(f.element.textContent).toContain("Original task");
  expect(f.element.textContent).toContain("Keep open");
  await f.render(["other", "task"]);
  expect(f.archiveAfterMerge).not.toHaveBeenCalled();
  f.reviewArchive.mockClear();
  await f.render(["other"]);
  expect(f.reviewArchive).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "task", sessionGeneration: 5n,
    cardId: "extension-card:merge", lastUserInputAtMs: 123n, cardUpdatedAt: timestampFromMs(555) }), expect.objectContaining({ signal: expect.anything() }));
  expect(f.archiveAfterMerge).toHaveBeenCalledExactlyOnceWith("task", "extension-card:merge", "original-review", expect.anything());
  f.session.archived = true;
  await f.render(["other"]);
  expect(f.element.textContent).toContain("Undo archive");
  await act(async () => f.element.querySelector("button")!.click());
  expect(f.archiveSession).toHaveBeenCalledExactlyOnceWith("task", false);
});

it.each(["cancel", "continued", "draft", "dirty", "opted out", "new owner", "return"] as const)(
  "keeps the original task open after %s", async reason => {
    const f = archiveVisit();
    await f.render();
    expect(f.element.textContent).toContain("Keep open");
    if (reason === "cancel") await act(async () => f.element.querySelector("button")!.click());
    if (reason === "continued") { f.session.lastUserInputAt++; await f.render(); }
    if (reason === "draft") f.readDraft.mockResolvedValue({ text: "unsent", attachments: [], mentions: [] });
    if (reason === "dirty") f.reviewArchive.mockResolvedValue({ status: Archive.DIRTY, reviewDigest: "" });
    if (reason === "opted out") f.reviewArchive.mockResolvedValue({ status: Archive.DISABLED, reviewDigest: "" });
    const late = Promise.withResolvers<typeof f.ready>();
    if (reason === "return" || reason === "new owner") f.reviewArchive.mockReturnValueOnce(late.promise);
    await f.render([]);
    if (reason === "return") await f.render();
    if (reason === "new owner") await f.render([], "replacement");
    await act(async () => { late.resolve(f.ready); });
    expect(f.archiveAfterMerge).not.toHaveBeenCalled();
    if (reason === "dirty") expect(f.element.textContent).toContain("local changes");
    if (reason === "cancel" || reason === "continued") {
      await f.render();
      expect(f.element.textContent).not.toContain("Keep open");
    }
  });

it("retries an unmerged departure once fresh data is available without archiving a reopened task", async () => {
  vi.useFakeTimers();
  const f = archiveVisit();
  f.session.codeHostPullRequests[0]!.projection.state = "open";
  await f.render();
  f.reviewArchive.mockResolvedValueOnce({ status: Archive.WAITING, reviewDigest: "" });
  await f.render([]);
  expect(f.archiveAfterMerge).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(300_000));
  expect(f.archiveAfterMerge).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(300_000));
  expect(f.archiveAfterMerge).toHaveBeenCalledTimes(1);
});
