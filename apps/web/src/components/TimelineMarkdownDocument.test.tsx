// @vitest-environment jsdom
import { unicodeCorpus } from "../i18n/test-corpus.js";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TimelineMarkdownDocument } from "./TimelineMarkdownDocument.js";
import { StreamingMarkdown, Timeline } from "./Timeline.js";
import { buildTaskSettingsLink } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { SentMessageReferenceText } from "./TimelineReferenceContent.js";
import { ProjectLinkContext } from "../project-link-navigation.js";
import { TaskSettingsLinkProvider } from "./TaskSettingsLink.js";
import type { Translator } from "./types.js";

it.each([
  "joko://partner-group/network%3Ajoin%3Aroom?server=server-1&message=reply&sequence=17&thread=root",
  "joko://task/other?event=sent&message=first&profile=profile",
  "joko://task/other?message=first&event=sent&server=server-1"
])("keeps literal and authored conversation links out of code, images and wrong generation tasks (%s)", async href => {
  const session = { id: "original", generation: 1n };
  const open = vi.fn(async () => {});
  const state = { ready: true, connectionState: "connected", connectionGeneration: 3, profiles: [{ id: "profile", serverId: "server-1", deviceId: "device" }], activeProfile: {
    id: "profile", serverId: "server-1", deviceId: "device", managedLocal: true
  }, route: { kind: "session", sessionId: session.id }, snapshot: { sessions: [session] } };
  const controller = { state, openConversationLink: open } as unknown as AppController;
  const t: Translator = key => translate("en", key);
  const render = async (generation = 1n) => act(async () => root.render(
    <TaskSettingsLinkProvider controller={controller} session={{ ...session, generation }} blocked={false}>
      <StreamingMarkdown streaming={false} text={"[Original reply](" + href + ") and " + href + "。 `" + href + "` ![image](" + href + ") [bad](" + href + "&unsupported=elsewhere)"} t={t} />
      <SentMessageReferenceText text={href + " and [Thread](" + href + ")"} actions={{ ownerKey: "original", sessionId: session.id, t }} />
    </TaskSettingsLinkProvider>));
  await render();
  const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".timeline-reference-chip"));
  const label = href.startsWith("joko://task/") ? "Message" : href;
  expect(buttons().map(button => button.textContent)).toEqual(["Original reply", label, label, "Thread"]);
  expect(buttons().map(button => button.title)).toEqual([href, href, href, href]);
  expect(host.querySelector('[src^="joko:"], [href^="joko:"]')).toBeNull();
  await act(async () => buttons()[0]!.click());
  await act(async () => { buttons()[1]!.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 })); });
  await act(async () => { buttons()[2]!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", shiftKey: true })); });
  await act(async () => { buttons()[3]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); });
  expect(open.mock.calls).toEqual([[href, false], [href, true], [href, true], [href, true]]);
  await render(2n);
  expect(buttons().every(button => button.disabled)).toBe(true);
});

it("labels bare links from the exact live computer, retaining authored labels and ignoring unrelated messages", async () => {
  const session = { id: "current", generation: 1n };
  const here = { id: "local", serverId: "one", deviceId: "d1" };
  const there = { id: "remote", serverId: "two", deviceId: "d2" };
  const other = { id: "report", generation: 2n, name: "Local title" };
  const row = { id: "m", sourceEventId: "sent", kind: "user", text: "  Summary\n    for today " };
  const remote = { profile: there, epoch: 3, snapshot: { sessions: [{ ...other, name: "Remote title" }],
    timelineBySession: new Map([["report", [{ ...row, text: "", attachments: [{ fileName: "a.pdf" }, { title: "b.txt" }] }]]]) } };
  const state = { ready: true, connectionState: "connected", connectionGeneration: 3, profiles: [here, there], activeProfile: here, route: { kind: "session", sessionId: session.id },
    snapshot: { sessions: [session, other], timelineBySession: new Map([["report", [row]]]) },
    machinePresenceByProfile: { remote: "online" }, remoteMachineSnapshots: { remote } };
  const around = vi.fn(async () => [row]);
  const controller = { state, openConversationLink: vi.fn(), loadSessionTimelineAround: around } as unknown as AppController;
  const t: Translator = key => translate("en", key);
  const href = "joko://task/report", anchor = "&message=m&event=sent";
  const render = async () => act(async () => root.render(
    <TaskSettingsLinkProvider controller={controller} session={session} blocked={false}>
      <StreamingMarkdown streaming={false} text={[
        href, href + "?server=two", href + "?server=one" + anchor, href + "?profile=remote" + anchor,
        href + "?server=two&profile=local", href + "?server=two&message=m&event=other",
        "[Written title](" + href + "?server=one&message=offline&event=e)"
      ].join(" and ")} t={t} />
    </TaskSettingsLinkProvider>));
  const labels = () => [...host.querySelectorAll(".timeline-reference-chip span")].map(node => node.textContent);
  await render();
  expect(labels()).toEqual(["Local title", "Remote title", "Summary for today", "a.pdf · b.txt", "Task", "Message", "Written title"]);
  remote.profile = { ...there, deviceId: "retired" };
  state.snapshot.sessions.push({ ...other });
  await render();
  expect(labels()).toEqual(["Task", "Task", "Message", "Message", "Task", "Message", "Written title"]);
  expect(around).not.toHaveBeenCalled();
});

it("discards late history labels when the linked task is replaced and caps exact event summaries", async () => {
  const session = { id: "current", generation: 1n };
  const profile = { id: "local", serverId: "one", deviceId: "d1" };
  const other = { id: "target", name: "Report", generation: 2n };
  const state = { ready: true, connectionState: "connected", connectionGeneration: 3, profiles: [profile], activeProfile: profile, route: { kind: "session", sessionId: session.id },
    snapshot: { sessions: [session, other], timelineBySession: new Map() } };
  const row = { id: "m", sourceEventId: "e", kind: "assistant", text: "Private" };
  let release!: (items: typeof row[]) => void;
  const history = new Promise<typeof row[]>(resolve => { release = resolve; });
  const around = vi.fn().mockReturnValueOnce(history).mockResolvedValue([{ ...row, text: "A".repeat(238) + "🌕bc" }]);
  const controller = { state, openConversationLink: vi.fn(), loadSessionTimelineAround: around } as unknown as AppController;
  const t: Translator = key => translate("en", key);
  const href = "joko://task/target?server=one&message=m&event=e";
  const render = async (blocked = false) => act(async () => root.render(
    <TaskSettingsLinkProvider controller={controller} session={session} blocked={blocked}>
      <SentMessageReferenceText text={href} actions={{ ownerKey: "test", sessionId: session.id, t }} />
    </TaskSettingsLinkProvider>));
  const label = () => host.querySelector(".timeline-reference-chip span")?.textContent;
  await render();
  expect(around).toHaveBeenCalledExactlyOnceWith("target", "e", 160);
  expect(label()).toBe("Message");
  state.snapshot.sessions[1] = { ...other, generation: 3n };
  await render();
  await act(async () => release([row]));
  expect(label()).toBe("A".repeat(238) + "…");
  await render(true);
  expect(label()).toBe("Message");
  expect(around).toHaveBeenCalledTimes(2);
});

it("locates a project from both message roles, preserves its title and copies only its node-bound address", async () => {
  const href = "joko://project/work?server=one";
  const locate = vi.fn(async () => {}), openConversationLink = vi.fn(async () => {}), writeText = vi.fn(async () => {});
  const session = { id: "original", generation: 1n }, profile = { id: "p", serverId: "one", deviceId: "device" };
  const state = { ready: true, connectionState: "connected", connectionGeneration: 3, profiles: [profile], activeProfile: profile,
    machinePresenceByProfile: { p: "current" }, route: { kind: "session", sessionId: session.id },
    snapshot: { generation: 1n, sessions: [session], targets: [{ id: "work", name: "Engine" }] } };
  const controller = { state, openConversationLink } as unknown as AppController;
  const t: Translator = key => translate("en", key);
  const render = async (blocked = false) => act(async () => root.render(
    <ProjectLinkContext.Provider value={{ state: controller.state, locate }}>
      <TaskSettingsLinkProvider controller={controller} session={session} blocked={blocked}>
        <StreamingMarkdown streaming={false} text={"[Our repo](" + href + ") and " + href + "。 `" + href + "` ![image](" + href + ")"} t={t} />
        <SentMessageReferenceText text={href + " and [Plan](" + href + ") " + href + "&profile=p"}
          actions={{ ownerKey: "original", sessionId: session.id, t }} />
      </TaskSettingsLinkProvider>
    </ProjectLinkContext.Provider>));
  const buttons = () => [...host.querySelectorAll<HTMLButtonElement>(".timeline-reference-chip")];
  const menu = () => [...document.querySelectorAll<HTMLButtonElement>(".timeline-link-menu [role=menuitem]")];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    await render();
    expect(buttons().map(button => button.textContent)).toEqual(["Our repo", "Engine", "Engine", "Plan"]);
    expect(host.querySelector('[src^="joko:"], [href^="joko:"]')).toBeNull();
    await act(async () => buttons()[0]!.click());
    await act(async () => { buttons()[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })); });
    expect(menu().map(item => item.textContent)).toEqual(["Locate project", "Copy link"]);
    await act(async () => menu()[0]!.click());
    expect(locate.mock.calls).toEqual([[href], [href]]);
    await act(async () => { buttons()[3]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => menu()[1]!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(href);
    state.snapshot.targets = [];
    await render();
    expect(host.textContent).not.toContain("Engine");
    expect(menu().map(item => item.textContent)).not.toContain("Locate project");
    await act(async () => buttons()[2]!.click());
    expect(locate).toHaveBeenCalledTimes(2);
    expect(openConversationLink).not.toHaveBeenCalled();
    await render(true);
    expect(buttons().every(button => button.disabled)).toBe(true);
    expect(menu()).toHaveLength(0);
  } finally { Reflect.deleteProperty(navigator, "clipboard"); }
});

it("offers the exact task message in the current window, a separate window and the source clipboard", async () => {
  const href = "joko://task/other?server=source&message=a%2Fb&event=sent";
  const open = vi.fn(async () => {}), writeText = vi.fn(async () => {});
  const session = { id: "original", generation: 1n };
  const state = { ready: true, connectionState: "connected", connectionGeneration: 3, activeProfile: {
    id: "profile", serverId: "source", deviceId: "device"
  }, route: { kind: "session", sessionId: session.id }, snapshot: { sessions: [session] } };
  const controller = { state, openConversationLink: open } as unknown as AppController;
  const t: Translator = key => translate("en", key);
  const render = async (blocked = false) => act(async () => root.render(
    <TaskSettingsLinkProvider controller={controller} session={session} blocked={blocked}>
      <StreamingMarkdown streaming={false} text={"[A reply](" + href + ")"} t={t} />
    </TaskSettingsLinkProvider>));
  const button = () => host.querySelector<HTMLButtonElement>(".timeline-reference-chip")!;
  const menu = () => [...document.querySelectorAll<HTMLButtonElement>(".timeline-link-menu [role=menuitem]")];
  const show = async () => act(async () => {
    button().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 34, clientY: 72 }));
  });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    await render();
    await show();
    expect(menu().map(item => item.textContent)).toEqual(["Open in current window", "Open in new window", "Copy link"]);
    expect(document.activeElement).toBe(menu()[0]);
    await act(async () => menu()[0]!.click());
    await show();
    await act(async () => menu()[1]!.click());
    expect(open.mock.calls).toEqual([[href, false], [href, true]]);
    await act(async () => { button().dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })); });
    await act(async () => menu()[2]!.click());
    expect(writeText).toHaveBeenCalledExactlyOnceWith(href);
    await act(async () => { menu()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.activeElement).toBe(button());
    await show();
    state.connectionGeneration++;
    await render();
    expect(menu()).toHaveLength(0);
    Object.assign(state, { partnerWindowOwner: { kind: "private" } });
    await render();
    await show();
    expect(menu().map(item => item.textContent)).toEqual(["Open in new window", "Copy link"]);
    await render(true);
    expect(menu()).toHaveLength(0);
    expect(button().disabled).toBe(true);
  } finally { Reflect.deleteProperty(navigator, "clipboard"); }
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.getSelection()?.removeAllRanges();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

it("reuses unchanged blocks but applies later document definitions and current URL policy", async () => {
  const paragraphs = vi.fn();
  const components: Components = { p: ({ node: _node, ...props }) => { paragraphs(props.children); return <p {...props} />; } };
  const plugins = [remarkGfm];
  const render = (text: string, transform?: (url: string) => string): void => {
    act(() => root.render(<TimelineMarkdownDocument components={components} remarkPlugins={plugins} skipHtml urlTransform={transform}>{text}</TimelineMarkdownDocument>));
  };
  render("Stable **block**.\n\n[reference][target]\n\nTail");
  const stable = host.querySelector("strong")!.firstChild!;
  const range = document.createRange();
  range.selectNodeContents(stable);
  window.getSelection()!.addRange(range);
  paragraphs.mockClear();
  render("Stable **block**.\n\n[reference][target]\n\nTail grows");
  expect(paragraphs).toHaveBeenCalledTimes(1);
  expect(window.getSelection()!.anchorNode).toBe(stable);
  expect(host.querySelector("strong")!.firstChild).toBe(stable);
  render("Stable **block**.\n\n[reference][target]\n\nTail grows\n\n[target]: https://example.test\n\n<script>hidden()</script>");
  expect(host.querySelector("a")?.href).toBe("https://example.test/");
  expect(host.querySelector("script")).toBeNull();
  render("Stable **block**.\n\n[reference][target]\n\nTail grows\n\n[target]: https://example.test", () => "");
  expect(host.querySelector("a")?.getAttribute("href")).toBe("");
});

it("offers only authorized desktops for a remote settings link and rechecks the selected relation after binding", async () => {
  const navigate = vi.fn<AppController["navigate"]>(), session = { id: "original", generation: 4n };
  const bind = vi.fn(async () => undefined), open = vi.fn(async () => ({ focusedExisting: false }));
  vi.stubGlobal("jokoDesktop", { remoteDesktopViewer: { bind, open, retire: vi.fn() } });
  const activeProfile = { id: "p", serverId: "node-1", deviceId: "self", origin: "https://node.example", managedLocal: false };
  const desktop = { id: "desktop", name: "Original desktop", kind: "desktop", presence: "online", remoteControlEnabled: true, revision: 1n };
  const relation = { id: "r", controllerDeviceId: "self", targetDeviceId: desktop.id, effective: true, inboundAllowed: true, outboundEnabled: true, revision: 1n };
  const state = {
    ready: true, navigationRevision: 1, connectionState: "connected", connectionGeneration: 3, activeProfile,
    route: { kind: "session", sessionId: session.id }, snapshot: { sessions: [session],
      devices: [{ id: "self" }, desktop, { ...desktop, id: "another", name: "Unrelated desktop" }], deviceControlRelations: [relation] }
  };
  const controller = { state, navigate } as unknown as AppController;
  const link = "joko://settings-link/taskStatus?device=node-1";
  try {
    await act(async () => root.render(<TaskSettingsLinkProvider controller={controller} session={session} blocked={false}>
      <StreamingMarkdown streaming={false} text={"[Open settings](" + link + ")"} t={key => translate("en", key)} />
    </TaskSettingsLinkProvider>));
    const show = () => host.querySelector<HTMLButtonElement>(".timeline-reference-chip")!.click();
    const choose = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === desktop.name)!.click();
    await act(async () => show());
    expect(document.body.textContent).not.toContain("Unrelated desktop");
    expect(bind).not.toHaveBeenCalled();
    await act(async () => choose());
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ profileId: "p", serverId: "node-1" }),
      { deviceId: "desktop", name: desktop.name, settingsLink: link });
    await act(async () => show());
    bind.mockImplementationOnce(async () => {
      state.snapshot.deviceControlRelations = [{ ...relation, revision: 2n }];
      return undefined;
    });
    await act(async () => choose());
    expect(open).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("opens settings from actual task Markdown only after an owner click on the original connection and exact public page", async () => {
  const navigate = vi.fn<AppController["navigate"]>();
  const session = { id: "original", generation: 4n };
  const state = {
    ready: true, navigationRevision: 1, connectionState: "connected", connectionGeneration: 3,
    route: { kind: "session", sessionId: session.id }, activeProfile: {
      id: "profile", serverId: "node:abc-3", deviceId: "owner", origin: "https://node.example", managedLocal: true
    }, snapshot: { sessions: [session] }
  };
  const target = { page: "providers" as const, deviceId: state.activeProfile.serverId, query: "credentials" };
  const link = buildTaskSettingsLink(target);
  const show = async (href: string, patch: Record<string, unknown> = {}, blocked = false) => {
    const controller = { state: { ...state, ...patch }, navigate } as unknown as AppController;
    await act(async () => root.render(<TaskSettingsLinkProvider controller={controller} session={session} blocked={blocked}>
      <StreamingMarkdown streaming={false} text={"[Open settings](" + href + ")"} t={key => translate("en", key)} />
    </TaskSettingsLinkProvider>));
    expect(host.querySelector("a")).toBeNull();
    return host.querySelector<HTMLButtonElement>(".timeline-reference-chip");
  };
  const button = await show(link);
  expect(button?.disabled).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  await act(async () => button!.click());
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "settings" }, {
    exactHash: "#/settings/providers/credentials?search=providers.credentials", isCurrent: expect.any(Function)
  });
  const current = navigate.mock.calls[0]![1]!.isCurrent!;
  expect(current()).toBe(true);
  await show(link, { connectionGeneration: 4 });
  expect(current()).toBe(false);
  expect((await show(link, {}, true))?.disabled).toBe(true);
  for (const patch of [{ sessionAccess: { role: "guest" } }, { connectionState: "disconnected" }, { taskSource: { kind: "joined" } },
    { route: { kind: "session", sessionId: "other" } }]) expect((await show(link, patch))?.disabled).toBe(true);
  expect((await show(buildTaskSettingsLink({ ...target, deviceId: "other" })))?.disabled).toBe(true);
  expect((await show(buildTaskSettingsLink({ ...target, page: "taskStatus" })))?.disabled).toBe(true);
  const stale = await show(link, { snapshot: { sessions: [{ ...session, generation: 5n }] } });
  await act(async () => stale?.click());
  for (const wrong of [link + "&device=other", link + "&action=reset", "joko://settings/providers", "javascript:alert(1)"]) {
    expect(await show(wrong)).toBeNull();
  }
  expect(navigate).toHaveBeenCalledOnce();
});

it("keeps mounted words through appends and fresh application actions, and renders completed thinking code in its Markdown surface", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  const previousScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  onTestFinished(() => {
    if (previousScrollTo === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    else Object.defineProperty(HTMLElement.prototype, "scrollTo", previousScrollTo);
  });
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const t = ((key: string) => key) as Translator;
  const oldOpen = vi.fn();
  const currentOpen = vi.fn();
  const render = async (text: string, streaming = true, onOpen = currentOpen): Promise<void> => {
    await act(async () => {
      root.render(<Timeline
        ownerKey="mounted-word-owner" viewportOwnerKey="mounted-word-viewport" sessionId="mounted-word-continuity" sessionName="Words" sessionActive={streaming}
        items={[{ id: "answer", sequence: 1n, kind: "assistant", createdAt: 0, text, streaming }]}
        messageNavRailEnabled={false} streamFadeEnabled hasEarlier={false} historyLoading={false}
        locale="en" t={t} onLoadEarlier={async () => undefined}
        onOpenHttpLink={(url, options) => { onOpen(url, options); }}
        onArtifactUrl={async () => ""} onArtifactUrlRelease={() => undefined} onArtifactDownload={async () => "dispatched"}
      />);
    });
    now += 150;
    await act(async () => vi.advanceTimersByTime(150));
  };
  const stableParagraph = "First paragraph. [link](https://example.test/current)";
  await render(`${stableParagraph}\n\nNext`, true, oldOpen);
  const word = host.querySelector<HTMLElement>(".stream-word")!;
  const text = word.firstChild!;
  const style = word.getAttribute("style");
  const range = document.createRange();
  range.selectNodeContents(text);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const mutations: MutationRecord[] = [];
  const observer = new MutationObserver((records) => mutations.push(...records));
  observer.observe(word, { attributes: true, childList: true, subtree: true, characterData: true });
  await render(`${stableParagraph}\n\nNext words\n\n\`\`\`diff\n- old\n+ ne`);
  expect(host.querySelector(".timeline-markdown-diff__row--added .timeline-markdown-diff__text")?.textContent).toBe("ne");
  await render(`${stableParagraph}\n\nNext words\n\n\`\`\`diff\n- old\n+ new`);
  expect(host.querySelector(".timeline-markdown-diff__row--added .timeline-markdown-diff__text")?.textContent).toBe("new");
  expect(host.querySelector(".stream-word")).toBe(word);
  expect(word.getAttribute("style")).toBe(style);
  expect(window.getSelection()!.anchorNode).toBe(text);
  expect(mutations).toHaveLength(0);
  observer.disconnect();
  await act(async () => host.querySelector<HTMLAnchorElement>("a")!.click());
  expect(oldOpen).not.toHaveBeenCalled();
  expect(currentOpen).toHaveBeenCalledTimes(1);
  expect(currentOpen.mock.calls[0]![0]).toBe("https://example.test/current");
  await render(`${stableParagraph}\n\nNext words\n\n\`\`\`diff\n- old\n+ new\n\`\`\``, false);
  expect(host.querySelector(".stream-word")).toBeNull();
  expect(host.textContent).toContain("Next words");
  expect(host.querySelectorAll(".timeline-markdown-diff__row")).toHaveLength(2);
  await act(async () => root.render(<Timeline
    ownerKey="thinking-owner" viewportOwnerKey="thinking-viewport" sessionId="thinking-session" sessionName="Thinking" sessionActive={false}
    items={[{ id: "thinking", sequence: 1n, kind: "thinking", createdAt: 0, text: "```diff\n- old\n+ " + "long line ".repeat(50) + "\n```" }]}
    messageNavRailEnabled={false} streamFadeEnabled={false} hasEarlier={false} historyLoading={false}
    locale="en" t={t} onLoadEarlier={async () => undefined}
    onArtifactUrl={async () => ""} onArtifactUrlRelease={() => undefined} onArtifactDownload={async () => "dispatched"}
  />));
  await act(async () => vi.advanceTimersByTime(32));
  await act(async () => host.querySelector<HTMLButtonElement>(".work-group__header")!.click());
  const thinkingCode = host.querySelector(".thinking-block pre");
  expect(thinkingCode).not.toBeNull();
  expect(thinkingCode?.closest(".markdown")).toBe(host.querySelector(".thinking-block__content"));
  expect(thinkingCode?.getAttribute("tabindex")).toBe("0");
});

it("preserves explicit URL destinations while a streamed bare link returns punctuation and adjacent prose to text", async () => {
  vi.useFakeTimers();
  const t = ((key: string) => key) as Translator;
  const render = async (text: string, streaming = true): Promise<void> => {
    await act(async () => root.render(<StreamingMarkdown text={text} streaming={streaming} t={t} />));
    await act(async () => vi.advanceTimersByTime(150));
  };
  await render(unicodeCorpus.streamedUnclosedMarkdownLink);
  expect(host.querySelector("a")).toBeNull();
  const stable = host.querySelector("strong")!.firstChild!;
  const range = document.createRange();
  range.selectNodeContents(stable);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
  const source = unicodeCorpus.streamedCompleteMarkdownLinks;
  await render(source);
  expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
    "https://example.test/search?q=%5Ba%5D", "https://example.test/x;",
    "https://example.test/path%EF%BC%88%E8%AF%B4%E6%98%8E%EF%BC%89",
    "https://example.test/foo/93", "https://other.test/y"
  ]);
  expect(host.textContent).toContain(unicodeCorpus.bareLinksWithCjkProse);
  expect(host.querySelector("strong")!.firstChild).toBe(stable);
  expect(window.getSelection()!.anchorNode).toBe(stable);
  await render(source, false);
  expect(host.querySelectorAll("a")).toHaveLength(5);
  await render(unicodeCorpus.explicitLinksCodeAndCjkHeading, false);
  expect([...host.querySelectorAll("a")].map((link) => decodeURIComponent(link.href))).toEqual([
    unicodeCorpus.urlWithLiteralCjkParentheses, "https://example.test/search?q=[a]#part{b}", "https://example.test/search?q=a)b"
  ]);
  expect(host.querySelector("code")?.textContent).toBe(unicodeCorpus.codeUrlWithCjkParentheses);
  expect(host.querySelector("strong")?.textContent).toBe(unicodeCorpus.cjkHeadingWithColon);
});

it("uses the current streaming animation admission for incomplete Markdown repair", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
  const previousScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
  const previousMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  let reducedMotion = false;
  const motion = new EventTarget();
  Object.defineProperty(motion, "matches", { get: () => reducedMotion });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => motion as MediaQueryList });
  onTestFinished(() => {
    if (previousScrollTo === undefined) Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
    else Object.defineProperty(HTMLElement.prototype, "scrollTo", previousScrollTo);
    if (previousMatchMedia === undefined) Reflect.deleteProperty(window, "matchMedia");
    else Object.defineProperty(window, "matchMedia", previousMatchMedia);
  });
  const t = ((key: string) => key) as Translator;
  const incomplete = ["**unfinished", "[label](https://example.test/unfinished", "![image"];
  const render = async (streamFadeEnabled: boolean, streaming = true): Promise<void> => {
    await act(async () => root.render(<Timeline
      ownerKey="repair-admission" viewportOwnerKey="repair-admission-viewport" sessionId="repair-session" sessionName="Repair" sessionActive={streaming}
      items={incomplete.map((text, index) => ({ id: `incomplete-${index}`, sequence: BigInt(index + 1), kind: "assistant", createdAt: 0, text, streaming }))}
      messageNavRailEnabled={false} streamFadeEnabled={streamFadeEnabled} hasEarlier={false} historyLoading={false}
      locale="en" t={t} onLoadEarlier={async () => undefined}
      onArtifactUrl={async () => ""} onArtifactUrlRelease={() => undefined} onArtifactDownload={async () => "dispatched"}
    />));
  };
  const bodies = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>(".message-assistant__body")];
  const expectRepaired = (): void => {
    expect(bodies().map((body) => body.textContent)).toEqual(["unfinished", "label", "image"]);
    expect(bodies()[0]!.querySelector("strong")?.textContent).toBe("unfinished");
    expect(host.querySelector(".stream-word")).not.toBeNull();
  };
  const expectRaw = (): void => {
    expect(bodies().map((body) => body.textContent)).toEqual(incomplete);
    expect(bodies()[0]!.querySelector("strong")).toBeNull();
    expect(host.querySelector(".stream-word")).toBeNull();
  };
  const setReducedMotion = async (value: boolean): Promise<void> => {
    reducedMotion = value;
    const event = new Event("change");
    Object.defineProperty(event, "matches", { value });
    await act(async () => { motion.dispatchEvent(event); });
  };
  await render(true);
  await act(async () => vi.advanceTimersByTime(32));
  expectRepaired();
  await render(false);
  expectRaw();
  await render(true);
  expectRepaired();
  await setReducedMotion(true);
  expectRaw();
  await setReducedMotion(false);
  expectRepaired();
  await render(true, false);
  expectRaw();
});
