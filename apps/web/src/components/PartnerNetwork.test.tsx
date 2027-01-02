// @vitest-environment jsdom
import { networkDraftScope, readNetworkDraft, writeNetworkDraft } from "../partner-network-drafts.js";
import { Blob as NodeBlob } from "node:buffer";
import { createHash, webcrypto } from "node:crypto";
import { locks } from "node:worker_threads";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as wire from "@joko/contracts";
import type { AppController } from "../controller.js";
import type { PartnerNetworkApi } from "../partner-network-api.js";
import { PartnerNetworkNavigation, PartnerNetworkPage, PartnerNetworkSection } from "./PartnerNetwork.js";
import { DEFAULT_SIDEBAR_PARTNER_LIST } from "../sidebar-layout.js";
import { SidebarConversationList, SidebarPartnerHeader, SidebarPartnerView } from "./SidebarPartnerView.js";
import type { Translator } from "./types.js";
import * as imageAttachments from "../image-attachment.js";

const roots: Root[] = [];
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.stubGlobal("crypto", webcrypto); localStorage.clear();
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks }); });
afterEach(async () => { await act(async () => { for (const root of roots.splice(0)) root.unmount(); }); document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const room = create(wire.PartnerNetworkRoomSchema, { id: "room", name: "Shared room", notifications: { mode: "all", inherited: true }, hostServerId: "authority", hostOrigin: "https://authority.test", revision: 1n, state: "active", selfId: "human", availability: "available", replyMode: "all", speakingMode: "auto",
  members: [{ id: "human", name: "Owner", kind: "human", role: "owner", state: "joined" }, { id: "partner", name: "Nova", kind: "partner", role: "member", state: "joined", ownerId: "human", guestAccess: "chat", accessRevision: 1n }] });
const t = ((key: string) => key) as Translator;
function setup() {
  const rows: wire.PartnerNetworkMessage[] = [];
  const api = { listPartnerNetwork: vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [room] })),
    getPartnerNetwork: vi.fn(async (_request: MessageInitShape<typeof wire.GetPartnerNetworkRequestSchema>) => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room, messages: rows } })),
    sendPartnerNetwork: vi.fn(async (request: wire.SendPartnerNetworkRequest) => { const message = create(wire.PartnerNetworkMessageSchema, { id: "accepted-once", text: request.text, authorId: "human", authorName: "Owner", sequence: 1n, createdAtMs: 1n }); rows.push(message); return create(wire.SendPartnerNetworkResponseSchema, { message }); }),
    managePartnerNetwork: vi.fn(async (_request: MessageInitShape<typeof wire.ManagePartnerNetworkRequestSchema>) => create(wire.ManagePartnerNetworkResponseSchema, { room })),
    getPartnerNetworkOwnerControls: vi.fn(async () => create(wire.GetPartnerNetworkOwnerControlsResponseSchema)),
    readPartnerNetworkFailures: vi.fn(async (_request: Partial<wire.ReadPartnerNetworkFailuresRequest>) => create(wire.ReadPartnerNetworkFailuresResponseSchema)),
    configurePartnerNetworkProject: vi.fn(async () => create(wire.ConfigurePartnerNetworkProjectResponseSchema)),
    invitePartnerNetwork: vi.fn(async (_request: Partial<wire.InvitePartnerNetworkRequest>) => create(wire.InvitePartnerNetworkResponseSchema, { invitation: "joko://conversation/join#retained", link: { id: "invite", roomId: room.id, state: "active", reusable: true, expiresAtMs: 0n } })),
    previewPartnerNetwork: vi.fn(async () => create(wire.PreviewPartnerNetworkResponseSchema, {
      room: { ...room, selfId: "" }, link: { id: "link", roomId: "room", state: "active" } })),
    joinPartnerNetwork: vi.fn(async (_request: Partial<wire.JoinPartnerNetworkRequest>) => create(wire.JoinPartnerNetworkResponseSchema, { room: { ...room, joinId: "joined" } })) };
  const controller = { partnerNetwork: api as unknown as PartnerNetworkApi, state: { route: { kind: "session" }, effectiveLocale: "en", activeProfile: { id: crypto.randomUUID(), deviceId: "browser", serverId: "authority", origin: "https://authority.test" }, connectionGeneration: 1, snapshot: { generation: 1n } },
    listPartners: vi.fn(async () => ({ partners: [] })), navigate: vi.fn() } as unknown as AppController;
  return { api, controller, rows };
}
async function mount(node: ReactNode) { const element = document.createElement("div"); document.body.append(element); const root = createRoot(element); roots.push(root); await act(async () => { root.render(node); await settle(); }); return { root, element }; }
async function settle() { await new Promise(resolve => setTimeout(resolve, 15)); }
function button(text: string, parent: ParentNode = document.body) { const value = [...parent.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent === text || item.getAttribute("aria-label") === text); if (!value) throw new Error(`Missing button ${text}`); return value; }
async function fill(input: HTMLTextAreaElement | HTMLInputElement, value: string) { await act(async () => { const type = input.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(type.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); await settle(); }); }

function mockConversationViewport(narrow = false) {
  const hidden = (element: Element) => narrow && element.closest(".has-thread > .partner-network-main") !== null;
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function(this: Element) { return hidden(this) ? 0 : 240; });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function(this: Element) { return hidden(this) ? 0 : 360; });
}

describe("Shared conversation UI receipts", () => {
  async function directoryMenu(element: HTMLElement) {
    const row = element.querySelector<HTMLButtonElement>(".partner-group-directory-row")!;
    await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    return document.querySelector<HTMLElement>('[role="menu"]')!;
  }

  it("archives the observed group once, restores it from history and removes only the selected membership from all devices", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    let current = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "original" });
    const scope = networkDraftScope(f.controller.state.activeProfile, current.id, current.joinId);
    writeNetworkDraft(scope, "reply", { ...readNetworkDraft(scope, "reply"), text: "Still here" });
    const route = { kind: "partners", groupId: wire.networkGroupRoute(current) };
    Object.assign(f.controller.state, { connectionState: "connected", route });
    f.api.listPartnerNetwork.mockImplementation(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [current] }));
    f.api.managePartnerNetwork.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable)).mockImplementation(async request => {
      current = create(wire.PartnerNetworkRoomSchema, { ...current, revision: current.revision + 1n,
        state: request.action === "archive" ? "archived" : "active", removedFromList: request.action === "remove-list" });
      return create(wire.ManagePartnerNetworkResponseSchema, { room: current });
    });
    const { element } = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    const choose = async (label: string) => {
      const menu = await directoryMenu(element);
      await act(async () => { button(label, menu).click(); await settle(); });
    };
    await act(async () => { button("Pin Shared room", element).click(); await settle(); });
    await choose(m.archive);
    expect(confirm.mock.calls[0]?.[0]).toContain(room.name);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    await choose(m.archive);
    expect(element.querySelector('[role="alert"]')?.textContent).toContain("unconfirmed");
    expect(button("Unpin Shared room", element)).toBeDefined();
    await choose(m.archive);
    const calls = f.api.managePartnerNetwork.mock.calls;
    expect(calls[0]![0]).toEqual(calls[1]![0]);
    expect(calls[1]![0]).toMatchObject({ roomId: room.id, joinId: "original", action: "archive", expectedRevision: 1n, operationId: expect.any(String) });
    expect(element.querySelector(".partner-group-directory-row")).toBeNull();
    await act(async () => element.querySelector<HTMLInputElement>(".partner-group-check input")!.click());
    expect(element.textContent).toContain(m.archived);
    expect(element.querySelector('[aria-label="Unpin Shared room"]')).toBeNull();
    await choose(m.restore);
    expect(calls[2]![0]).toMatchObject({ action: "restore", expectedRevision: 2n });
    expect(readNetworkDraft(scope, "reply").text).toBe("Still here");
    expect(button("Pin Shared room", element)).toBeDefined();
    expect(f.controller.navigate).not.toHaveBeenCalled();
    await choose(m.removeList);
    expect(confirm.mock.calls.at(-1)?.[0]).toContain(m.removeListNote);
    expect(calls[3]![0]).toMatchObject({ action: "remove-list", expectedRevision: 3n, joinId: "original", actorId: room.selfId });
    expect(readNetworkDraft(scope, "reply").text).toBe("");
    expect(f.controller.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "partners" });
    expect(element.querySelector(".partner-group-directory-row")).toBeNull();
  });

  it("limits the navigation menu to current member authority and ignores another membership's removal receipt", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    const member = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "original",
      members: room.members.map(actor => ({ ...actor, role: "member" })) });
    Object.assign(f.controller.state, { connectionState: "connected", route: { kind: "partners", groupId: wire.networkGroupRoute(member) } });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [member] }));
    f.api.managePartnerNetwork.mockResolvedValue(create(wire.ManagePartnerNetworkResponseSchema,
      { room: { ...member, joinId: "other", removedFromList: true, revision: 2n } }));
    const { element } = await mount(<PartnerNetworkNavigation controller={f.controller} onClose={vi.fn()}>
      <SidebarConversationList t={t} />
    </PartnerNetworkNavigation>);
    await act(async () => { button("Pin Shared room", element).click(); await settle(); });
    const menu = await directoryMenu(element);
    expect(menu.textContent).not.toContain(m.archive);
    await act(async () => { button(m.removeList, menu).click(); await settle(); });
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(element.textContent).toContain("unconfirmed");
    expect(button("Unpin Shared room", element)).toBeDefined();
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [{ ...member, availability: "unavailable" }] }));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    const offline = await directoryMenu(element);
    expect(offline.textContent).not.toContain(m.removeList);
    expect(offline.textContent).not.toContain(m.archive);
  });

  it("disables pending list changes and retires a delayed success on a new connection", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    vi.spyOn(window, "confirm").mockReturnValue(true);
    Object.assign(f.controller.state, { connectionState: "connected", route: { kind: "partners", groupId: wire.networkGroupRoute(room) } });
    let complete!: () => void;
    f.api.managePartnerNetwork.mockImplementationOnce(() => new Promise(resolve => {
      complete = () => resolve(create(wire.ManagePartnerNetworkResponseSchema, { room: { ...room, removedFromList: true, revision: 2n } }));
    }));
    const section = () => <PartnerNetworkSection controller={f.controller} partners={[]} />;
    const view = await mount(section());
    await act(async () => { button("Pin Shared room", view.element).click(); await settle(); });
    const menu = await directoryMenu(view.element);
    await act(async () => button(m.removeList, menu).click());
    expect(button(m.archive, await directoryMenu(view.element)).disabled).toBe(true);
    Object.assign(f.controller.state, { connectionGeneration: 2 });
    await act(async () => view.root.render(section()));
    await act(async () => { complete(); await settle(); });
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(f.api.managePartnerNetwork).toHaveBeenCalledOnce();
    expect(button("Unpin Shared room", view.element)).toBeDefined();
  });

  it("restores only the hidden human membership at its observed revision and keeps the original request on a lost reply", async () => {
    const f = setup();
    const controller = { ...f.controller, state: { ...f.controller.state, connectionState: "connected" as const } };
    const hidden = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "home", removedFromList: true, unreadCount: 1n });
    const excluded = [
      { state: "archived" }, { state: "dissolved" }, { selfId: "partner" }, { selfId: "missing" },
      { availability: "denied" }, { availability: "unavailable" }, { revision: 0n },
      { members: [create(wire.PartnerNetworkActorSchema, { id: hidden.selfId, kind: "human", state: "left" })] }
    ].map((patch, i) => create(wire.PartnerNetworkRoomSchema, { ...hidden, id: "other-" + i, name: "Excluded " + i, ...patch }));
    let current = hidden;
    f.api.listPartnerNetwork.mockImplementation(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [current, ...excluded] }));
    f.api.managePartnerNetwork.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable)).mockImplementationOnce(async () => {
      current = create(wire.PartnerNetworkRoomSchema, { ...hidden, removedFromList: false, revision: 2n });
      return create(wire.ManagePartnerNetworkResponseSchema, { room: current });
    });
    const view = await mount(<PartnerNetworkSection controller={controller} partners={[]} />);
    expect(view.element.textContent).not.toContain(hidden.name);
    await act(async () => button("Hidden groups", view.element).click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain("Excluded");
    const restore = () => button("Restore to list · Shared room", dialog);
    await act(async () => { const row = restore(); row.click(); row.click(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain("Restore unconfirmed");
    const request = f.api.managePartnerNetwork.mock.calls[0]![0];
    expect(request).toMatchObject({ roomId: "room", actorId: "human", joinId: "home",
      action: "restore-list", operationId: expect.any(String), expectedRevision: 1n });
    await act(async () => restore().click());
    expect(f.api.managePartnerNetwork.mock.calls[1]![0]).toEqual(request);
    expect(dialog.textContent).toContain("No hidden groups");
    expect(view.element.querySelector(".partner-group-directory-row strong")?.textContent).toBe(hidden.name);
    expect(view.element.querySelector(".partner-group-count")?.textContent).toBe("1");
    expect(view.element.querySelector(".partner-group-mention")).toBeNull();
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(f.api.getPartnerNetwork).not.toHaveBeenCalled();
    expect(f.api.joinPartnerNetwork).not.toHaveBeenCalled();
  });

  it("keeps ordinary group counts off icons and aggregates only ordinary rooms on collapse", async () => {
    const f = setup(), showAll = vi.fn();
    const rows = [
      { id: "ordinary", name: "Ordinary", unreadCount: 6n, notifications: { mode: "all" } },
      { id: "more", name: "More", unreadCount: 101n, notifications: { mode: "all" } },
      { id: "mention", name: "Direct", unreadCount: 4n, notifications: { mode: "mentions", mentioned: true } },
      { id: "mention-quiet", name: "Ordinary muted", unreadCount: 9n, notifications: { mode: "mentions" } },
      { id: "all-quiet", name: "Even mentions muted", unreadCount: 10n, notifications: { mode: "none", mentioned: true } },
      { id: "gone", name: "No access", availability: "denied", unreadCount: 12n, notifications: { mode: "all", mentioned: true } },
      { id: "hidden", name: "Hidden", removedFromList: true, unreadCount: 15n, notifications: { mode: "all" } }
    ];
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: rows.map(row => ({ ...room, ...row, notifications: create(wire.PartnerNetworkNotificationsSchema, row.notifications) })) }));
    const render = (icons: boolean, collapsed: boolean) => {
      const list = { ...DEFAULT_SIDEBAR_PARTNER_LIST, icons, collapsed, collapsedAvatars: false };
      return <SidebarPartnerView.Provider value={list}>
        <PartnerNetworkNavigation controller={f.controller} onClose={vi.fn()}>
          <SidebarConversationList t={t} showAll={showAll} header={<SidebarPartnerHeader list={list} t={t} change={vi.fn()} showAll={showAll} />} />
        </PartnerNetworkNavigation>
      </SidebarPartnerView.Provider>;
    };
    const { element, root } = await mount(render(false, false));
    const label = (name: string) => [...element.querySelectorAll(".partner-group-directory-row")].find(button => button.querySelector("strong")?.textContent === name);
    expect(label("Ordinary")!.querySelector(".partner-group-count")?.textContent).toBe("6");
    expect(label("More")!.querySelector(".partner-group-count")?.textContent).toBe("99+");
    expect(label("Direct")!.querySelector(".partner-group-mention")?.textContent).toBe("@4");
    expect(label("Ordinary muted")!.querySelector(".partner-group-muted")?.getAttribute("aria-label")).toBe("Mentions only");
    expect(label("Even mentions muted")!.querySelector(".partner-group-muted")).not.toBeNull();
    expect(label("No access")!.querySelector(".partner-group-count")).toBeNull();
    expect(element.querySelector(".partner-group-total")).toBeNull();
    await act(async () => root.render(render(true, false)));
    const total = element.querySelector<HTMLButtonElement>(".partner-group-total")!;
    expect(total.title).toBe("Ordinary (6)\nMore (101)");
    expect(total.getAttribute("aria-label")).toContain("107");
    expect(total.textContent).toBe("99+");
    expect(element.querySelectorAll(".partner-strip .partner-group-count, .partner-strip .partner-group-muted")).toHaveLength(0);
    expect(element.querySelectorAll(".partner-strip .partner-group-unread")).toHaveLength(1);
    expect(label("Direct")!.querySelector(".partner-group-mention")).not.toBeNull();
    await act(async () => total.click());
    expect(showAll).toHaveBeenCalledOnce();
    await act(async () => root.render(render(false, true)));
    expect(element.querySelectorAll(".partner-group-directory-row")).toHaveLength(1);
    expect(label("Direct")).toBeDefined();
    expect(element.querySelector(".partner-group-total")?.textContent).toBe("99+");
    expect(f.api.getPartnerNetwork).not.toHaveBeenCalled();
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });

  it("opens the selected membership settings directly and returns to that conversation on close", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en"), onClose = vi.fn();
    const joined = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "original" });
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [joined] }));
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: joined } }));
    Object.assign(f.controller.state, { connectionState: "connected" });
    const view = await mount(<PartnerNetworkNavigation controller={f.controller} onClose={onClose}>
      <SidebarConversationList t={t} />
    </PartnerNetworkNavigation>);
    const row = view.element.querySelector<HTMLButtonElement>(".partner-group-directory-row")!;
    await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true })); });
    await act(async () => button(m.settings, document.querySelector('[role="menu"]')!).click());
    const groupId = wire.networkGroupRoute(joined), route = { kind: "partners", groupId, groupSettings: true } as const;
    expect(f.controller.navigate).toHaveBeenCalledExactlyOnceWith(route);
    expect(onClose).toHaveBeenCalledOnce();
    Object.assign(f.controller.state, { route });
    await act(async () => {
      view.root.render(<PartnerNetworkPage controller={f.controller} route={groupId} t={t} onOpenNavigation={vi.fn()} />);
      await settle();
    });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(m.settings);
    await act(async () => button(m.close, dialog).click());
    expect(f.controller.navigate).toHaveBeenLastCalledWith({ kind: "partners", groupId }, { replace: true });
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });

  it("keeps the original node and full shared route on middle click, including a failed open", async () => {
    const f = setup(), onClose = vi.fn(), failed = vi.fn();
    const openPartner = vi.fn().mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue({ opened: true });
    vi.stubGlobal("jokoDesktop", { platform: "linux", capabilities: ["session.windows"], sessionWindows: { openPartner } });
    Object.assign(f.controller.state, { connectionState: "connected" });
    const view = await mount(<PartnerNetworkNavigation controller={f.controller} onClose={onClose}>
      <SidebarConversationList t={t} />
    </PartnerNetworkNavigation>);
    window.addEventListener("joko:partner-window-open-failed", failed);
    try {
      const row = view.element.querySelector<HTMLButtonElement>(".partner-group-directory-row")!;
      for (let i = 0; i < 2; i++) await act(async () => {
        row.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
      });
      const owner = { kind: "group", profileId: f.controller.state.activeProfile!.id,
        serverId: "authority", conversationId: wire.networkGroupRoute(room) };
      expect(openPartner.mock.calls).toEqual([[owner], [owner]]);
      expect(failed).toHaveBeenCalledOnce();
      await act(async () => {
        expect(row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 56, clientY: 72 }))).toBe(false);
      });
      const menu = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
      expect(menu.querySelector("kbd")?.textContent).toBeTruthy();
      await act(async () => menu.click());
      expect(openPartner.mock.calls).toEqual([[owner], [owner], [owner]]);
      expect(document.activeElement).toBe(row);
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(f.controller.navigate).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally { window.removeEventListener("joko:partner-window-open-failed", failed); }
  });

  it.each([true, false])("limits group icon overflow to personal mentions (mentioned = %s)", async mentioned => {
    const f = setup(), expand = vi.fn();
    const rooms = ["First", "Second", "Third"].map((name, index) => ({ ...room, id: name, name, unreadCount: BigInt(index + 1),
      notifications: create(wire.PartnerNetworkNotificationsSchema, { mode: "all", mentioned: index === 2 && mentioned }) }));
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms }));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 50, 36));
    const list = { ...DEFAULT_SIDEBAR_PARTNER_LIST, icons: true };
    const { element } = await mount(<SidebarPartnerView.Provider value={list}>
      <PartnerNetworkNavigation controller={f.controller} onClose={vi.fn()}>
        <SidebarConversationList t={t} showAll={expand} header={<SidebarPartnerHeader list={list} t={t} change={vi.fn()} showAll={expand} />} />
      </PartnerNetworkNavigation>
    </SidebarPartnerView.Provider>);
    expect(element.querySelector(".partner-group-total")?.textContent).toBe(mentioned ? "3" : "6");
    const more = element.querySelector<HTMLButtonElement>(".partner-group-overflow")!;
    expect(more.textContent).toBe("+2");
    expect(more.title).toContain("Second · Third");
    expect(!!more.querySelector(".partner-group-mention")).toBe(mentioned);
    expect(element.querySelector(".partner-strip .partner-group-count")).toBeNull();
    await act(async () => more.click());
    expect(expand).toHaveBeenCalledOnce();
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });

  it("keeps Partner reply previews scoped to visible network rooms and never fetches denied conversations for avatars", async () => {
    const f = setup();
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [
      { ...room, unreadCount: 1n, notifications: create(wire.PartnerNetworkNotificationsSchema, { mode: "all", mentioned: true }) }, { ...room, id: "denied", name: "Restricted", availability: "denied", unreadCount: 1n },
      { ...room, id: "hidden", name: "Removed room", removedFromList: true, unreadCount: 1n }
    ] }));
    const render = (collapsedAvatars: boolean) => <SidebarPartnerView.Provider value={{
      ...DEFAULT_SIDEBAR_PARTNER_LIST, compact: true, collapsed: true, collapsedAvatars
    }}><PartnerNetworkNavigation controller={f.controller} onClose={vi.fn()}><SidebarConversationList t={t} /></PartnerNetworkNavigation></SidebarPartnerView.Provider>;
    const view = await mount(render(false));
    const labels = () => [...view.element.querySelectorAll(".partner-group-directory-row strong")].map(node => node.textContent);
    expect(labels()).toEqual(["Shared room"]);
    expect(view.element.querySelector(".partner-compact small")?.textContent).toContain("Nova");
    await act(async () => view.root.render(render(true)));
    expect(labels().sort()).toEqual(["Restricted", "Shared room"]);
    expect(view.element.querySelectorAll(".partner-strip .partner-group-directory-row[title]")).toHaveLength(2);
    const restricted = view.element.querySelector('[title="Restricted"]')!;
    expect(restricted.textContent).not.toContain("Nova");
    expect(restricted.querySelector(".partner-group-unread")).toBeNull();
    expect(f.api.getPartnerNetwork).not.toHaveBeenCalled();
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });

  it("keeps the sidebar recovery action when every room is hidden and retires it with the original API", async () => {
    const f = setup();
    const hidden = create(wire.PartnerNetworkRoomSchema, { ...room, removedFromList: true });
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [hidden] }));
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.api.managePartnerNetwork.mockImplementationOnce(async () => {
      await gate;
      return create(wire.ManagePartnerNetworkResponseSchema, { room: { ...room, revision: 2n } });
    });
    const render = (source: AppController) => <PartnerNetworkNavigation controller={{ ...source,
      state: { ...source.state, connectionState: "connected" } }} onClose={vi.fn()}><SidebarConversationList t={t} /></PartnerNetworkNavigation>;
    const view = await mount(render(f.controller));
    await act(async () => button("Hidden groups", view.element).click());
    await act(async () => button("Restore to list · Shared room").click());
    const replacement = setup();
    await act(async () => view.root.render(render(replacement.controller)));
    await act(async () => { release(); await gate; });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(replacement.api.managePartnerNetwork).not.toHaveBeenCalled();
    expect(replacement.api.listPartnerNetwork).toHaveBeenCalledOnce();
    expect(f.api.listPartnerNetwork).toHaveBeenCalledTimes(2);
  });

  it("opens an HTML attachment on this desktop and closes its exact window when membership changes", async () => {
    const f = setup(), file = create(wire.PartnerNetworkAttachmentSchema, { id: "media:html", name: "result.HTM", sizeBytes: 4n, mediaType: "text/html" });
    const bytes = new TextEncoder().encode("test"), viewer = { open: vi.fn(async (_input: Parameters<wire.PartnerNetworkHtmlPreview["open"]>[0]) => true), renew: vi.fn(async () => true), close: vi.fn(async () => {}) };
    const mediaPartnerNetwork = vi.fn(async (request: Partial<wire.MediaPartnerNetworkRequest>) => create(wire.MediaPartnerNetworkResponseSchema,
      { attachment: file, offset: 4n, complete: true, data: request.offset === 0n ? bytes : new Uint8Array() }));
    Object.assign(f.api, { mediaPartnerNetwork });
    vi.stubGlobal("jokoDesktop", { partnerNetworkHtml: viewer });
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "html-message", authorId: room.selfId, sequence: 1n, attachments: [file] }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("partnerNetwork.previewHtml", view.element).click(); await settle(); });
    expect(viewer.open).toHaveBeenCalledOnce();
    const [{ bytes: openedBytes, name, requestId }] = viewer.open.mock.calls[0]!;
    expect(name).toBe(file.name); expect([...openedBytes]).toEqual([...bytes]); expect(requestId).toBeTruthy();
    expect(viewer.renew).toHaveBeenCalledWith(requestId);
    expect(mediaPartnerNetwork.mock.calls.map(([request]) => request)).toEqual([0n, 4n].map(offset => ({ action: "read", roomId: room.id, joinId: "", mediaId: file.id, offset })));
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, members: room.members.map(member => member.id === room.selfId ? { ...member, state: "left" } : member) }, messages: f.rows } }));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(viewer.close).toHaveBeenCalledExactlyOnceWith(requestId);
    expect(view.element.textContent).not.toContain("partnerNetwork.previewHtml");
  });

  it("keeps the original room image preview until its native open receipt succeeds", async () => {
    const f = setup(), bytes = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZfekAAAAASUVORK5CYII=", "base64"));
    const photo = create(wire.PartnerNetworkAttachmentSchema, {
      id: "media:photo", name: "original room image.png", mediaType: "image/png", sizeBytes: BigInt(bytes.length)
    });
    const read = vi.fn(async (_input: wire.MediaPartnerNetworkRequest) => create(wire.MediaPartnerNetworkResponseSchema,
      { attachment: photo, offset: photo.sizeBytes, complete: true, data: bytes }));
    Object.assign(f.api, { mediaPartnerNetwork: read });
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "image-message", authorId: room.selfId, sequence: 1n, attachments: [photo] }));
    const openFile = vi.fn<NonNullable<Window["jokoDesktop"]>["openFile"]>()
      .mockResolvedValueOnce({ status: "unknown" }).mockResolvedValueOnce({ status: "opened" });
    vi.stubGlobal("jokoDesktop", { capabilities: ["files.open"], openFile, cancelFileOpen: vi.fn(async () => undefined) });
    vi.stubGlobal("Blob", NodeBlob);
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = () => "blob:original-room-image";
      static override revokeObjectURL = () => undefined;
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const thumbnail = view.element.querySelector<HTMLButtonElement>(".partner-network-photo")!;
    await act(async () => thumbnail.click());
    const dialog = () => document.querySelector<HTMLElement>('.workspace-image-lightbox[role="dialog"]');
    const open = () => button("media.openFile", dialog()!);

    read.mockResolvedValueOnce(create(wire.MediaPartnerNetworkResponseSchema, {
      attachment: { ...photo, id: "different-room-photo" }, offset: photo.sizeBytes, complete: true, data: bytes
    }));
    await act(async () => { open().click(); await settle(); });
    expect(openFile).not.toHaveBeenCalled();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("media.fileOpenFailed");
    await act(async () => { open().click(); await settle(); });
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("media.fileOpenUnknown");
    await act(async () => { open().click(); await new Promise(resolve => setTimeout(resolve, 220)); });
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(thumbnail);
    expect(openFile).toHaveBeenCalledTimes(2);
    expect(openFile.mock.calls.map(([request]) => request.file)).toEqual([
      { name: photo.name, mediaType: photo.mediaType, bytes }, { name: photo.name, mediaType: photo.mediaType, bytes }
    ]);
    expect(read.mock.calls.map(([request]) => request)).toEqual(Array.from({ length: 4 }, () => ({
      roomId: room.id, joinId: "", action: "read", mediaId: photo.id, offset: 0n
    })));
  });
  it("lets a slow earlier history page reach the conversation across periodic refreshes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const f = setup();
      let release!: (response: wire.GetPartnerNetworkResponse) => void;
      const latest = create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room, hasMore: true,
        messages: [{ id: "latest", text: "Latest message", sequence: 101n }] } });
      f.api.getPartnerNetwork.mockImplementation(async input => input.beforeSequence
        ? new Promise<wire.GetPartnerNetworkResponse>(resolve => { release = resolve; }) : latest);
      const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
      await act(async () => { button("View earlier", view.element).click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
      await act(async () => { release(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room,
        messages: [{ id: "previous", text: "Earlier message", sequence: 1n }] } })); });
      expect(view.element.textContent).toContain("Earlier message");
      expect(view.element.textContent).toContain("Latest message");
      expect(f.api.getPartnerNetwork.mock.calls.map(([input]) => input.beforeSequence)).toEqual([undefined, 101n]);
    } finally { vi.useRealTimers(); }
  });
  it("keeps the newest plan revision when concurrent history pages return different revisions", async () => {
    const f = setup();
    const page = (sequence: bigint, revision: bigint) => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room, hasMore: sequence > 1n, messages: [sequence === 1n ? { id: "plan-card", sequence, kind: "plan", planId: "work" }
        : { id: String(sequence), sequence, text: "Later message" }],
      plans: [{ id: "work", roomId: room.id, status: "proposed", requesterId: room.selfId, revision,
        steps: [{ actorId: "partner", status: "pending", task: revision === 1n ? "First proposal" : "Revised proposal" }] }]
    } });
    const oldest = page(1n, 1n);
    f.api.getPartnerNetwork.mockImplementation(async ({ beforeSequence }) =>
      beforeSequence === 201n ? page(101n, 1n) : beforeSequence === 101n ? oldest : page(201n, 1n));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    for (let index = 0; index < 2; index++) await act(async () => { button("View earlier", view.element).click(); await settle(); });
    expect(view.element.textContent).toContain("First proposal");

    let release!: (result: wire.GetPartnerNetworkResponse) => void;
    f.api.getPartnerNetwork.mockClear().mockImplementation(async ({ beforeSequence }) => {
      if (beforeSequence === 201n) return new Promise<wire.GetPartnerNetworkResponse>(resolve => { release = resolve; });
      return beforeSequence === 101n ? oldest : page(201n, 1n);
    });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(f.api.getPartnerNetwork.mock.calls.map(([input]) => input.beforeSequence)).toEqual([undefined, 201n, 101n]);
    await act(async () => { release(page(101n, 2n)); await settle(); });
    expect(view.element.textContent).toContain("Revised proposal");
    expect(view.element.textContent).not.toContain("First proposal");
  });
  it("keeps the original network group unread while its settings cover the focused timeline", async () => {
    mockConversationViewport();
    const f = setup();
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "latest", text: "Latest", authorId: "partner", sequence: 7n }));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    focus.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); await settle(); });
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    await act(async () => { button("Close", document.querySelector('[role="dialog"]')!).click(); await settle(); });
    await vi.waitFor(() => expect(f.api.managePartnerNetwork).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "mark-read", roomId: room.id, throughSequence: 7n }), expect.anything()));
  });
  it.each([false, true])("preserves the main cursor behind a narrow thread until the tail is visible (looking back %s)", async lookingBack => {
    mockConversationViewport(true);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const f = setup();
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "original", text: "Discussion", authorId: "partner", sequence: 1n }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const main = view.element.querySelector(".partner-network-main")!;
    const timeline = main.querySelector<HTMLElement>(".partner-group-timeline")!;
    const reads = () => f.api.managePartnerNetwork.mock.calls.map(([r]) => r)
      .filter(r => r.action === "mark-read" && !r.threadRootId).map(r => r.throughSequence);
    expect(reads()).toEqual([1n]);
    if (lookingBack) {
      Object.defineProperty(timeline, "scrollHeight", { get: () => timeline.clientHeight ? 900 : 0 });
      timeline.scrollTop = 120;
      await act(async () => { timeline.dispatchEvent(new Event("scroll")); });
    }
    await act(async () => { button("Create thread", main).click(); await settle(); });
    expect(timeline.clientHeight).toBe(0);
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "later", text: "Another message", authorId: "partner", sequence: 2n }));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(main.textContent).toContain("Another message");
    await act(async () => { timeline.dispatchEvent(new Event("scroll")); window.dispatchEvent(new Event("focus")); await settle(); });
    expect(reads()).toEqual([1n]);
    await act(async () => { button("Close", view.element.querySelector(".partner-network-thread")!).click(); await settle(); });
    expect(timeline.clientHeight).toBeGreaterThan(0);
    if (lookingBack) {
      expect(timeline.scrollTop).toBe(120);
      expect(reads()).toEqual([1n]);
      timeline.scrollTop = timeline.scrollHeight - timeline.clientHeight;
      await act(async () => { timeline.dispatchEvent(new Event("scroll")); await settle(); });
    }
    expect(reads()).toEqual([1n, 2n]);
  });
  it("keeps the main chat mounted beside a resizable thread and advances only that reader at the visible bottom", async () => {
    mockConversationViewport();
    const f = setup(), root = create(wire.PartnerNetworkMessageSchema, { id: "root", authorId: "partner", authorName: "Nova", text: "Thread source", sequence: 1n,
      threadPreview: { rootId: "root", replyCount: 2n, authorName: "Other", text: "New reply" } });
    const replies = [2n, 3n].map(sequence => create(wire.PartnerNetworkMessageSchema, { id: `reply-${sequence}`, threadRootId: root.id, text: `Reply ${sequence}`, authorId: "other", authorName: "Other", sequence }));
    let read = 2n, following = false; vi.spyOn(document, "hasFocus").mockReturnValue(true);
    f.api.getPartnerNetwork.mockImplementation(async request => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, singleSpeaker: true }, messages: request.threadRootId ? [root, ...replies] : [root], readerStateSupported: true,
      threadReadSequence: request.threadRootId ? read : 0n, threadFollowing: request.threadRootId ? following : false,
      threads: [{ rootId: root.id, rootText: root.text, replyCount: BigInt(replies.length), readSequence: read, unreadCount: BigInt(replies.filter(reply => reply.sequence > read).length), latestUnreadSequence: replies.at(-1)!.sequence, mentioned: true, following }] } }));
    f.api.managePartnerNetwork.mockImplementation(async request => { if (request.threadRootId === root.id) {
      if (request.action === "mark-read") read = request.throughSequence ?? read;
      if (request.action === "follow-thread") following = request.following ?? false;
    } return create(wire.ManagePartnerNetworkResponseSchema, { room }); });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await fill(view.element.querySelector("textarea")!, "Main stays here"); await act(async () => { button("Create thread", view.element).click(); await settle(); });
    const main = view.element.querySelector(".partner-network-main")!, thread = view.element.querySelector(".partner-network-thread")!, timeline = thread.querySelector<HTMLElement>(".partner-group-timeline")!;
    expect(main.querySelector("textarea")!.value).toBe("Main stays here"); expect(thread.querySelector("textarea")!.value).toBe("");
    expect(thread.textContent).toContain("New replies"); expect(read).toBe(3n);
    const separator = view.element.querySelector<HTMLElement>('[role="separator"][aria-orientation="vertical"]')!;
    await act(async () => { separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); }); expect(separator.getAttribute("aria-valuenow")).toBe("45");
    await act(async () => { button("Follow", thread).click(); await settle(); }); expect(following).toBe(true);
    expect(f.api.managePartnerNetwork.mock.calls.some(([request]) => request.action === "mark-read" && request.threadRootId === root.id && request.throughSequence === 3n)).toBe(true);
    expect(f.api.managePartnerNetwork.mock.calls.some(([request]) => request.action === "follow-thread" && request.threadRootId === root.id && request.following === true && request.throughSequence === 2n)).toBe(true);
    expect(read).toBe(3n);
    Object.defineProperties(timeline, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 } }); timeline.scrollTop = 0;
    await act(async () => { timeline.dispatchEvent(new Event("scroll", { bubbles: true })); });
    replies.push(create(wire.PartnerNetworkMessageSchema, { id: "reply-4", threadRootId: root.id, text: "Unread while looking back", authorId: "other", sequence: 4n }));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(read).toBe(3n); expect(thread.textContent).toContain("Unread while looking back");
    timeline.scrollTop = 800; await act(async () => { timeline.dispatchEvent(new Event("scroll", { bubbles: true })); await settle(); }); expect(read).toBe(4n);
  });
  it("folds a long talk queue and retries the immutable continue request after a lost receipt", async () => {
    const f = setup(); let revision = 1n;
    const plan = create(wire.PartnerNetworkPlanSchema, { id: "talk", roomId: room.id, requesterId: room.selfId, kind: "talk", status: "waiting", currentStep: 4, revision,
      steps: Array.from({ length: 6 }, (_, position) => ({ position, actorId: "partner", status: position < 5 ? "completed" : "pending" })) });
    const planMessage = create(wire.PartnerNetworkMessageSchema, { id: "card", sequence: 1n, kind: "plan", planId: plan.id });
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: { ...room, singleSpeaker: true }, messages: [planMessage], plans: [{ ...plan, revision }] } }));
    const actPlan = vi.fn(async (_request: Partial<wire.PlanPartnerNetworkRequest>) => { throw new ConnectError("Lost continue receipt", Code.Unavailable); }); Object.assign(f.api, { planPartnerNetwork: actPlan });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect(view.element.querySelectorAll(".partner-group-plan-card li")).toHaveLength(3);
    await act(async () => { button("6 speakers", view.element).click(); await settle(); }); expect(view.element.querySelectorAll(".partner-group-plan-card li")).toHaveLength(6);
    await act(async () => { button("Continue", view.element).click(); await settle(); }); const original = actPlan.mock.calls[0]![0];
    revision = 2n; await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); button("Continue", view.element).click(); await settle(); });
    expect(actPlan.mock.calls[1]![0]).toEqual(original); expect(original).toMatchObject({ action: "continue", expectedRevision: 1n, planId: "talk" });
  });
  it("keeps the original send across a lost reply, remount and explicit retry without resending on entry", async () => {
    const f = setup(); f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
    const page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    const first = await mount(page()); await fill(first.element.querySelector("textarea")!, "Retained original message");
    await act(async () => { button("Send", first.element).click(); await settle(); }); expect(f.api.sendPartnerNetwork).toHaveBeenCalledTimes(1);
    const original = f.api.sendPartnerNetwork.mock.calls[0]![0]; await act(async () => { first.root.unmount(); }); roots.splice(roots.indexOf(first.root), 1);
    const resumed = await mount(page()); expect(resumed.element.textContent).toContain("Retained original message"); expect(f.api.sendPartnerNetwork).toHaveBeenCalledTimes(1);
    await act(async () => { button("Retry", resumed.element).click(); await settle(); }); expect(f.api.sendPartnerNetwork).toHaveBeenCalledTimes(2);
    expect(f.api.sendPartnerNetwork.mock.calls[1]![0]).toEqual(original); expect(f.rows).toHaveLength(1); expect(resumed.element.textContent).not.toContain("Not sent");
  });
  it("settles the late retry in both views after another view has displayed the same group message", async () => {
    const f = setup(), page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    const message = create(wire.PartnerNetworkMessageSchema, { id: "accepted-once", text: "Retry in both views", sequence: 1n });
    const receipt = create(wire.SendPartnerNetworkResponseSchema, { message });
    f.api.sendPartnerNetwork.mockImplementationOnce(async () => { f.rows.push(message); throw new ConnectError("Reply lost", Code.Unavailable); });
    const first = await mount(page()); await fill(first.element.querySelector("textarea")!, message.text);
    await act(async () => { button("Send", first.element).click(); await settle(); });
    const second = await mount(page());
    let release!: (result: wire.SendPartnerNetworkResponse) => void;
    f.api.sendPartnerNetwork.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValueOnce(receipt);
    await act(async () => { button("Retry", first.element).click(); await settle(); });
    await act(async () => { button("Retry", second.element).click(); await settle(); });
    const outbox = Object.keys(localStorage).find(key => key.startsWith("joko.conversation-outbox.v1:"))!;
    expect(JSON.parse(localStorage.getItem(outbox)!).entries).toEqual([]);
    await act(async () => { release(receipt); await settle(); });
    for (const { element } of [first, second]) {
      expect(element.querySelectorAll('[data-rendered-share-message-id="accepted-once"]')).toHaveLength(1);
      expect(element.textContent).not.toContain(wire.partnerNetworkMessages("en").failed);
      expect(element.querySelector('[role="alert"]')).toBeNull();
    }
    const original = f.api.sendPartnerNetwork.mock.calls[0]![0];
    expect(f.api.sendPartnerNetwork.mock.calls.map(([request]) => request)).toEqual([original, original, original]);
    expect(JSON.parse(localStorage.getItem(outbox)!).entries).toEqual([]);
  });
  it("resumes an unknown join with the same ID after closing the dialog and keeps invitation secrets out of storage", async () => {
    const f = setup(); f.api.joinPartnerNetwork.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
    const invitation = "joko://conversation/join#private-invitation-secret", view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    const open = async () => { await act(async () => { button("Enter invitation link…", view.element).click(); await settle(); }); const inputs = document.body.querySelectorAll<HTMLInputElement>('[role="dialog"] input'); await fill(inputs[0]!, invitation); await fill(inputs[1]!, "Guest"); };
    await open(); await act(async () => {
      button("Read invitation").click();
      await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(1));
    });
    await act(async () => {
      button("Accept and join").click();
      // Preparing the original ID hashes and verifies its journal before RPC.
      // A fixed delay does not establish that private asynchronous boundary.
      await vi.waitFor(() => expect(f.api.joinPartnerNetwork).toHaveBeenCalledTimes(1));
    });
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
    expect(f.api.joinPartnerNetwork).toHaveBeenCalledTimes(1); const original = f.api.joinPartnerNetwork.mock.calls[0]; expect(JSON.stringify(Object.values(localStorage))).not.toContain("private-invitation-secret");
    const close = document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]');
    await act(async () => { close!.click(); await settle(); }); await open();
    await act(async () => { button("Read invitation").click(); await settle(); });
    await vi.waitFor(() => expect(button("Retry joining").disabled).toBe(false));
    expect(f.api.joinPartnerNetwork).toHaveBeenCalledOnce();
    expect(f.controller.navigate).not.toHaveBeenCalled();
    await act(async () => {
      button("Retry joining").click();
      // Joining is followed by an asynchronous journal confirmation before
      // navigation. A request count alone does not prove that receipt settled.
      await vi.waitFor(() => expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners", groupId: "network:joined:room" }));
    });
    expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(1); expect(f.api.joinPartnerNetwork).toHaveBeenCalledTimes(2); expect(f.api.joinPartnerNetwork.mock.calls[1]?.[0]).toEqual(original?.[0]);
    expect(f.controller.navigate).toHaveBeenCalledTimes(1);
  });
  it("requests admission from the preview and withdraws using only the original application", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    const pending = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "pending", removedFromList: true, members: [],
      availability: "requested", myApplication: create(wire.PartnerNetworkJoinApplicationSchema, { id: "pending", roomId: room.id, note: "Please review", state: "pending" }) });
    f.api.previewPartnerNetwork.mockResolvedValue(create(wire.PreviewPartnerNetworkResponseSchema, {
      room: { ...room, selfId: "", joinVerification: "approval" }, link: { roomId: room.id, state: "active" } }));
    f.api.joinPartnerNetwork.mockImplementation(async () => {
      f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [pending] }));
      return create(wire.JoinPartnerNetworkResponseSchema, { room: pending });
    });
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    await act(async () => button(m.join, view.element).click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!, inputs = dialog.querySelectorAll<HTMLInputElement>("input");
    await fill(inputs[0]!, "joko://conversation/join#review"); await fill(inputs[1]!, "Guest");
    await act(async () => { button(m.preview, dialog).click(); await settle(); });
    await fill(dialog.querySelector("textarea")!, " Please review ");
    await act(async () => { button(m.requestJoin, dialog).click(); await settle(); });
    await vi.waitFor(() => expect(view.element.textContent).toContain(m.joinPending));
    expect(f.api.joinPartnerNetwork.mock.calls[0]?.[0]).toMatchObject({ note: "Please review", requestApproval: true });
    expect(f.controller.navigate).not.toHaveBeenCalled(); expect(f.api.getPartnerNetwork).not.toHaveBeenCalled();
    await act(async () => { button(m.withdrawJoin, view.element).click(); await settle(); });
    expect(f.api.managePartnerNetwork.mock.calls[0]?.[0]).toMatchObject({ action: "withdraw-join", joinId: "pending", value: "pending", roomId: room.id });
  });
  it("reviews join applications at the exact displayed settings revision", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, revision: 6n, joinVerification: "approval" }, pendingApplicationCount: 1,
      pendingApplications: [{ id: "application", roomId: room.id, note: "Review this note", displayName: "Third", state: "pending" }]
    } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button(m.settings, view.element).click(); await settle(); });
    expect(document.body.textContent).toContain("Review this note");
    await act(async () => { button(m.approveJoin).click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({
      action: "approve-join", roomId: room.id, expectedRevision: 6n, value: "application"
    }), expect.anything());
  });
  it("retires an explicitly rejected invitation operation and requires a new preview before joining again", async () => {
    const f = setup();
    f.api.joinPartnerNetwork.mockRejectedValueOnce(new ConnectError("invitation retired", Code.FailedPrecondition));
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    await act(async () => button("Enter invitation link…", view.element).click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const inputs = dialog.querySelectorAll<HTMLInputElement>("input");
    await fill(inputs[0]!, "joko://conversation/join#original"); await fill(inputs[1]!, "Guest");
    const preview = async () => {
      await act(async () => { button("Read invitation", dialog).click(); await settle(); });
      await vi.waitFor(() => expect(button("Accept and join", dialog).disabled).toBe(false));
    };
    await preview();
    await act(async () => { button("Accept and join", dialog).click(); await settle(); });
    await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(dialog.textContent).not.toContain("Accept and join");
    await preview();
    expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(2);
    expect(f.api.joinPartnerNetwork).toHaveBeenCalledOnce();
    await act(async () => {
      button("Accept and join", dialog).click();
      await vi.waitFor(() => expect(f.controller.navigate).toHaveBeenCalledOnce());
    });
    expect(f.api.joinPartnerNetwork).toHaveBeenCalledTimes(2);
    const [first, second] = f.api.joinPartnerNetwork.mock.calls;
    expect(second![0].operationId).not.toBe(first![0].operationId);
  });
  it("does not turn a retry into a fresh join after another window confirms the original invitation", async () => {
    const f = setup();
    f.api.joinPartnerNetwork.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    await act(async () => button("Enter invitation link…", view.element).click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const [link, guest] = dialog.querySelectorAll<HTMLInputElement>("input");
    await fill(link!, "joko://conversation/join#first"); await fill(guest!, "Guest");
    await act(async () => {
      button("Read invitation", dialog).click();
      await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledOnce());
    });
    await act(async () => {
      button("Accept and join", dialog).click();
      await vi.waitFor(() => expect(f.api.joinPartnerNetwork).toHaveBeenCalledOnce());
    });
    const key = Object.keys(localStorage).find(key => key.startsWith("joko.conversation-entry.v1:"))!;
    const row = JSON.parse(localStorage.getItem(key)!);
    expect(row.operationId).toBe(f.api.joinPartnerNetwork.mock.calls[0]![0].operationId);
    localStorage.setItem(key, JSON.stringify({ ...row, confirmed: true }));
    await act(async () => { button("Retry joining", dialog).click(); await settle(); });
    await vi.waitFor(() => expect(button("Read invitation", dialog).disabled).toBe(false));
    expect(f.api.joinPartnerNetwork).toHaveBeenCalledOnce();
    expect(f.controller.navigate).not.toHaveBeenCalled();
  });
  it("opens a current member's own invitation route without accepting, restoring or asking for a new name", async () => {
    const f = setup();
    const existing = create(wire.PreviewPartnerNetworkResponseSchema, { room: { ...room, joinId: "original", removedFromList: true },
      link: { id: "another", roomId: room.id, state: "active" } });
    f.api.previewPartnerNetwork.mockResolvedValue(existing);
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    await act(async () => button("Enter invitation link…", view.element).click());
    await fill(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "joko://conversation/join#existing-member");
    await act(async () => {
      button("Read invitation").click();
      await vi.waitFor(() => expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners", groupId: "network:original:room" }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(f.api.joinPartnerNetwork).not.toHaveBeenCalled();
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });
  it("drops a pending member preview when its original connection is replaced", async () => {
    const f = setup();
    let release!: (response: wire.PreviewPartnerNetworkResponse) => void;
    f.api.previewPartnerNetwork.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    await act(async () => button("Enter invitation link…", view.element).click());
    await fill(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, "joko://conversation/join#pending");
    await act(async () => {
      button("Read invitation").click();
      await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(1));
    });
    const next = setup();
    await act(async () => view.root.render(<PartnerNetworkSection controller={next.controller} partners={[]} />));
    await act(async () => release(create(wire.PreviewPartnerNetworkResponseSchema, { room: { ...room, joinId: "old" },
      link: { id: "original", roomId: room.id, state: "active" } })));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(next.controller.navigate).not.toHaveBeenCalled();
  });
  it("requires the replacement invitation's own preview before joining its group", async () => {
    const f = setup(), first = "joko://conversation/join#first", second = "joko://conversation/join#second";
    const replacement = create(wire.PartnerNetworkRoomSchema, { ...room, id: "second-room", name: "Second group", joinId: "guest" });
    let release!: (response: wire.PreviewPartnerNetworkResponse) => void;
    f.api.previewPartnerNetwork.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce(create(wire.PreviewPartnerNetworkResponseSchema, { room: { ...replacement, joinId: "", selfId: "" },
        link: { roomId: replacement.id, state: "active" } }));
    f.api.joinPartnerNetwork.mockResolvedValueOnce(create(wire.JoinPartnerNetworkResponseSchema, { room: replacement }));
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    await act(async () => { button("Enter invitation link…", view.element).click(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const [invitation, name] = dialog.querySelectorAll<HTMLInputElement>("input");
    await fill(invitation!, first); await fill(name!, "Guest");
    await act(async () => {
      button("Read invitation", dialog).click();
      await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(1));
    });
    await fill(invitation!, second);
    await act(async () => { release(create(wire.PreviewPartnerNetworkResponseSchema, { room: { ...room, joinId: "old" },
      link: { id: "original", roomId: room.id, state: "active" } })); });
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(dialog.textContent).not.toContain(room.name);
    await act(async () => {
      button("Read invitation", dialog).click();
      await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(2));
    });
    expect(dialog.textContent).toContain(replacement.name);
    expect(f.api.joinPartnerNetwork).not.toHaveBeenCalled();
    await act(async () => {
      button("Accept and join", dialog).click();
      await vi.waitFor(() => expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners", groupId: "network:guest:second-room" }));
    });
    expect(f.api.joinPartnerNetwork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invitation: second }), expect.anything());
  });
  it.each(["revoked", "wrong room", "expired", "expires before confirmation"])(
    "does not accept an invalid invitation preview (%s)", async problem => {
      const f = setup(), now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      f.api.previewPartnerNetwork.mockResolvedValue(create(wire.PreviewPartnerNetworkResponseSchema, {
        room: { ...room, selfId: "" }, link: { roomId: problem === "wrong room" ? "other" : room.id,
          state: problem === "revoked" ? "revoked" : "active", expiresAtMs: BigInt(problem === "expired" ? now : now + 60_000) }
      }));
      const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
      await act(async () => button("Enter invitation link…", view.element).click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const inputs = dialog.querySelectorAll<HTMLInputElement>("input");
      await fill(inputs[0]!, "joko://conversation/join#original"); await fill(inputs[1]!, "Guest");
      await act(async () => {
        button("Read invitation", dialog).click();
        await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledOnce());
      });
      if (problem === "expires before confirmation") {
        clock.mockReturnValue(now + 60_000);
        await act(async () => { button("Accept and join", dialog).click(); await settle(); });
      }
      expect(dialog.querySelector('[role="alert"]')?.textContent).toMatch(/invalid|expired/u);
      expect(dialog.textContent).not.toContain("Accept and join");
      expect(f.api.joinPartnerNetwork).not.toHaveBeenCalled();
      expect(f.controller.navigate).not.toHaveBeenCalled();
    });
  it.each(["wrong group", "wrong host", "missing receipt", "left", "no membership"])(
    "never opens an unverified invitation response (%s)", async problem => {
      const f = setup();
      f.api.previewPartnerNetwork.mockResolvedValue(create(wire.PreviewPartnerNetworkResponseSchema, {
        room: { ...room, selfId: "" }, link: { roomId: room.id, state: "active" }
      }));
      f.api.joinPartnerNetwork.mockResolvedValueOnce(create(wire.JoinPartnerNetworkResponseSchema,
        problem === "missing receipt" ? {} : { room: { ...room, joinId: "original",
          id: problem === "wrong group" ? "other" : room.id,
          hostServerId: problem === "wrong host" ? "other" : room.hostServerId,
          availability: problem === "left" ? "denied" : "available",
          members: problem === "no membership" ? [] : room.members } }));
      const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
      await act(async () => button("Enter invitation link…", view.element).click());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const inputs = dialog.querySelectorAll<HTMLInputElement>("input");
      await fill(inputs[0]!, "joko://conversation/join#original"); await fill(inputs[1]!, "Guest");
      await act(async () => {
        button("Read invitation", dialog).click();
        await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledOnce());
      });
      await act(async () => {
        button("Accept and join", dialog).click();
        await vi.waitFor(() => expect(f.api.joinPartnerNetwork).toHaveBeenCalledOnce());
      });
      await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());
      expect(f.controller.navigate).not.toHaveBeenCalled();
      if (problem === "left" || problem === "no membership") {
        expect(button("Read invitation", dialog).disabled).toBe(false);
        await act(async () => {
          button("Read invitation", dialog).click();
          await vi.waitFor(() => expect(f.api.previewPartnerNetwork).toHaveBeenCalledTimes(2));
        });
        expect(f.api.joinPartnerNetwork).toHaveBeenCalledOnce();
      } else {
        await act(async () => {
          button("Retry joining", dialog).click();
          await vi.waitFor(() => expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners", groupId: "network:joined:room" }));
        });
        expect(f.api.joinPartnerNetwork.mock.calls[1]?.[0]).toEqual(f.api.joinPartnerNetwork.mock.calls[0]?.[0]);
      }
    });
  it("removes cached members from denied directory rows, searches and navigation without losing the original route", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, {
      rooms: [{ ...room, availability: "denied", unreadCount: 1n }]
    }));
    const { element } = await mount(<><PartnerNetworkNavigation controller={f.controller} onClose={() => {}}><SidebarConversationList t={t} /></PartnerNetworkNavigation>
      <PartnerNetworkSection controller={f.controller} partners={[]} /></>);
    const rows = element.querySelectorAll<HTMLButtonElement>(".partner-group-directory-row");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.textContent).toContain(room.name);
      expect(row.textContent).toContain(m.denied);
      expect(row.textContent).not.toContain("Nova");
      expect(row.querySelector(".partner-group-unread, .partner-group-count, .partner-group-muted")).toBeNull();
    }
    await fill(element.querySelector<HTMLInputElement>('input[aria-label="' + m.search + '"]')!, "Nova");
    expect(element.querySelector(".partner-network-section .partner-group-directory-row")).toBeNull();
    await act(async () => { rows[0]!.click(); await settle(); });
    expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners", groupId: "network:host:room" });
  });
  it("withdraws a denied network directory and only reloads it on explicit retry", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    const { element } = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    expect(element.textContent).toContain("Nova");
    f.api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("temporary", Code.Unavailable));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(element.textContent).toContain("Nova");
    f.api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("revoked", Code.Unauthenticated));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(element.textContent).toContain(m.denied);
    expect(element.textContent).not.toContain("Nova");
    const attempts = f.api.listPartnerNetwork.mock.calls.length;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(f.api.listPartnerNetwork).toHaveBeenCalledTimes(attempts);
    let failRetry!: (error: Error) => void;
    f.api.listPartnerNetwork.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRetry = reject; }));
    await act(async () => { button(m.refresh, element).click(); await settle(); });
    expect(element.textContent).not.toContain(m.create);
    expect(element.textContent).not.toContain(m.join);
    await act(async () => { failRetry(new ConnectError("offline", Code.Unavailable)); await settle(); });
    expect(element.textContent).toContain(m.unavailable);
    expect(element.textContent).not.toContain(m.create);
    expect(element.textContent).not.toContain(m.join);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(f.api.listPartnerNetwork).toHaveBeenCalledTimes(attempts + 1);
    await act(async () => { button(m.refresh, element).click(); await settle(); });
    expect(element.textContent).toContain("Nova");
    expect(element.textContent).toContain(m.create);
    expect(element.textContent).toContain(m.join);
  });
  it("requires a fresh directory receipt before enabling entry on a reconnected profile", async () => {
    const first = setup(), reconnected = setup(), m = wire.partnerNetworkMessages("en");
    const original = first.controller.state.activeProfile;
    const directory = (controller: AppController) => <PartnerNetworkSection
      key={controller.state.connectionGeneration} controller={controller} partners={[]} />;
    const { element, root } = await mount(directory(first.controller));
    expect(element.textContent).toContain(m.create);
    first.api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("revoked", Code.PermissionDenied));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(element.textContent).toContain(m.denied);

    let failRead!: (error: Error) => void;
    reconnected.api.listPartnerNetwork.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
    await act(async () => root.render(directory({ ...reconnected.controller,
      state: { ...reconnected.controller.state, activeProfile: original, connectionGeneration: 2, connectionState: "connected" } })));
    expect(element.textContent).not.toContain(m.create);
    expect(element.textContent).not.toContain(m.join);
    expect(element.textContent).not.toContain(m.hiddenGroups);
    await act(async () => { failRead(new ConnectError("offline", Code.Unavailable)); await settle(); });
    expect(element.textContent).toContain(m.unavailable);
    expect(element.textContent).not.toContain(m.create);
    expect(element.textContent).not.toContain(m.join);

    reconnected.api.listPartnerNetwork.mockResolvedValueOnce(create(wire.ListPartnerNetworkResponseSchema));
    await act(async () => { button(m.refresh, element).click(); await settle(); });
    expect(element.textContent).toContain(m.create);
    expect(element.textContent).toContain(m.join);
    expect(element.textContent).toContain(m.hiddenGroups);
    expect(element.textContent).not.toContain("Nova");
  });
  it("withdraws history and the composer on an explicit membership rejection", async () => {
    const f = setup(); f.api.getPartnerNetwork.mockRejectedValue(new ConnectError("revoked", Code.PermissionDenied));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect(view.element.textContent).toContain("You no longer have access"); expect(view.element.querySelector("textarea")!.disabled).toBe(true); expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });
  it("keeps a failed retry tied to the denied sidebar connection", async () => {
    const first = setup(), replacement = setup(), m = wire.partnerNetworkMessages("en");
    const sidebar = (controller: AppController) => <PartnerNetworkNavigation controller={controller} onClose={vi.fn()}><SidebarConversationList t={t} /></PartnerNetworkNavigation>;
    first.api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("revoked", Code.PermissionDenied));
    const { element, root } = await mount(sidebar(first.controller));
    expect(element.textContent).toContain(m.denied);
    first.api.listPartnerNetwork.mockRejectedValueOnce(new ConnectError("offline", Code.Unavailable));
    await act(async () => { button(m.refresh, element).click(); await settle(); });
    expect(element.textContent).toContain(m.unavailable);
    expect(element.textContent).not.toContain("Nova");
    await act(async () => { root.render(sidebar(replacement.controller)); await settle(); });
    expect(element.textContent).toContain("Nova");
    expect(element.textContent).not.toContain(m.denied);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(first.api.listPartnerNetwork).toHaveBeenCalledTimes(2);
    expect(replacement.api.listPartnerNetwork).toHaveBeenCalledTimes(2);
  });
  it.each(["request", "snapshot"])("withdraws both panes when the original thread reports a denied %s and restores each draft on refresh", async reason => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "root", text: "Private topic", authorId: "partner", authorName: "Nova", sequence: 1n }));
    let denied = false;
    f.api.getPartnerNetwork.mockImplementation(async request => {
      const blocked = denied && !!request.threadRootId;
      if (blocked && reason === "request") throw new ConnectError("revoked", Code.PermissionDenied);
      return create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
        room: { ...room, availability: blocked ? "denied" : "available" }, messages: f.rows
      } });
    });
    const { element } = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await fill(element.querySelector("textarea")!, "Main draft");
    await act(async () => { button("Create thread", element).click(); await settle(); });
    await fill(element.querySelector<HTMLTextAreaElement>(".partner-network-thread textarea")!, "Thread draft");
    denied = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(element.textContent).toContain(m.denied);
    for (const text of ["Nova", "Shared room", "Private topic"]) expect(element.textContent).not.toContain(text);
    expect([...element.querySelectorAll("textarea")].every(input => input.disabled && !input.value)).toBe(true);
    const attempts = f.api.getPartnerNetwork.mock.calls.length;
    denied = false;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    expect(f.api.getPartnerNetwork).toHaveBeenCalledTimes(attempts);
    await act(async () => { button(m.refresh, element).click(); await settle(); });
    expect(element.querySelector<HTMLTextAreaElement>(".partner-network-main textarea")?.value).toBe("Main draft");
    expect(element.querySelector<HTMLTextAreaElement>(".partner-network-thread textarea")?.value).toBe("Thread draft");
    expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });
  it("keeps separate main and thread drafts, quotes and division flags for the current owner across navigation", async () => {
    const f = setup(); f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "root", text: "Topic source", authorId: "partner", authorName: "Nova", sequence: 1n, createdAtMs: 1n }));
    const page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />, first = await mount(page());
    await fill(first.element.querySelector("textarea")!, "Main draft @Nova"); await act(async () => { button("Quote reply", first.element).click(); button(wire.partnerGroupMessages("en").divide, first.element).click(); await settle(); });
    await act(async () => { button("Create thread", first.element).click(); await settle(); }); const thread = first.element.querySelector(".partner-network-thread")!;
    expect(first.element.querySelector(".partner-network-main textarea")!.getAttribute("disabled")).toBeNull(); expect(thread.querySelector("textarea")!.value).toBe("");
    await fill(thread.querySelector("textarea")!, "Thread draft"); await act(async () => { button("Close", thread).click(); await settle(); });
    expect(first.element.querySelector("textarea")!.value).toBe("@Nova (Owner) Main draft @Nova"); expect(first.element.textContent).toContain(wire.partnerGroupMessages("en").divisionTag); expect(first.element.textContent).toContain("Quote reply: Topic source");
    await act(async () => { first.root.unmount(); }); roots.splice(roots.indexOf(first.root), 1); first.element.remove();
    const next = await mount(page()); expect(next.element.querySelector("textarea")!.value).toBe("@Nova (Owner) Main draft @Nova"); expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });
  it("recovers both pending sends after using the main room and its thread together", async () => {
    const f = setup();
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "topic", text: "Topic", sequence: 1n }));
    f.api.sendPartnerNetwork.mockRejectedValue(new ConnectError("Reply lost", Code.Unavailable));
    const page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    const view = await mount(page());
    const openThread = async (parent: Element) => { await act(async () => { button("Create thread", parent).click(); await settle(); }); };
    await openThread(view.element);
    for (const [selector, text] of [[".partner-network-main", "Main pending"], [".partner-network-thread", "Reply pending"]] as const) {
      const pane = view.element.querySelector(selector)!;
      await fill(pane.querySelector("textarea")!, text);
      await act(async () => { button("Send", pane).click(); await settle(); });
    }
    expect(f.api.sendPartnerNetwork.mock.calls.map(([request]) => request.threadRootId)).toEqual(["", "topic"]);
    await act(async () => view.root.unmount()); roots.splice(roots.indexOf(view.root), 1); view.element.remove();
    const reopened = await mount(page());
    await openThread(reopened.element);
    expect(reopened.element.querySelector(".partner-network-main")?.textContent).toContain("Main pending");
    expect(reopened.element.querySelector(".partner-network-thread")?.textContent).toContain("Reply pending");
    expect(f.api.sendPartnerNetwork).toHaveBeenCalledTimes(2);
  });
  it("copies visible excerpts from the original human reply without exposing hidden transport markers", async () => {
    const f = setup(), writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "share", sequence: 2n, kind: "thread-share", authorId: "partner",
      threadShareId: "reply", sharedReply: { id: "reply", authorId: "human", threadRootId: "original",
        text: wire.formatGroupQuotes([{ author: "Nova", text: "@Everyone" }], "Check") } }),
    create(wire.PartnerNetworkMessageSchema, { id: "missing", sequence: 3n, kind: "thread-share", threadShareId: "missing", text: "Old preview" }));
    const { element } = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect([...element.querySelectorAll("button")].filter(button => button.textContent === "Copy message")).toHaveLength(1);
    await act(async () => { button("Copy message", element).click(); await settle(); });
    expect(writeText).toHaveBeenCalledWith("Nova: @Everyone\n\nCheck");
    expect(element.textContent).toContain("Copied");
  });
  it("keeps multiple selected excerpts separate from the network addressee and restores them on outbox edit", async () => {
    const f = setup();
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "excerpt", authorName: "Nova", authorId: "partner", text: "One @Everyone", sequence: 1n }));
    f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable));
    const { element } = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const add = async (start: number) => {
      const selection = document.getSelection()!;
      const range = document.createRange();
      const body = element.querySelector('[data-group-quote-author="Nova"]')!;
      range.selectNodeContents(body);
      range.setStart(document.createTreeWalker(body, NodeFilter.SHOW_TEXT).nextNode()!, start);
      await act(async () => { selection.removeAllRanges(); selection.addRange(range); document.dispatchEvent(new Event("selectionchange")); });
      await act(async () => button("Quote selection", element).click());
    };
    await add(0); await add(4);
    await act(async () => element.querySelector<HTMLButtonElement>('[aria-label="Remove quote · Nova"]')!.click());
    await fill(element.querySelector("textarea")!, "check");
    await act(async () => { button("Send", element).click(); await settle(); });
    const first = f.api.sendPartnerNetwork.mock.calls[0]![0];
    expect(first).toMatchObject({ mentions: [], quoteId: "", mentionAll: false, mentionAllPartners: false });
    expect(wire.parseGroupQuotes(first.text)).toEqual({ body: "check", quotes: [{ author: "Nova", text: "@Everyone" }] });
    await act(async () => { button("Edit", element).click(); await settle(); });
    expect(element.querySelector("textarea")!.value).toBe("check");
    expect(element.querySelector(".partner-network-composer blockquote")?.textContent).toBe("@Everyone");
    await act(async () => { button("Send", element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls[1]![0]).toEqual(first);
  });

  it("reuses unknown send IDs when editing the unchanged mention-all and division request", async () => {
    const f = setup(); f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable)); const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await fill(view.element.querySelector("textarea")!, "@Everyone arrange this"); await act(async () => { button(wire.partnerGroupMessages("en").divide, view.element).click(); await settle(); button("Send", view.element).click(); await settle(); });
    const original = f.api.sendPartnerNetwork.mock.calls[0]![0]; expect(original).toMatchObject({ mentionAll: true, forcePlan: true });
    await act(async () => { button("Edit", view.element).click(); await settle(); button("Send", view.element).click(); await settle(); }); expect(f.api.sendPartnerNetwork.mock.calls[1]![0]).toEqual(original);
  });
  it("replaces a confirmed rejection after reopening and leaves only the edited message", async () => {
    const f = setup(), page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("Invalid draft", Code.InvalidArgument));
    const initial = await mount(page());
    await fill(initial.element.querySelector("textarea")!, "Rejected input");
    await act(async () => { button("Send", initial.element).click(); await settle(); });
    const original = f.api.sendPartnerNetwork.mock.calls[0]![0];
    await act(async () => initial.root.unmount()); roots.splice(roots.indexOf(initial.root), 1); initial.element.remove();
    const resumed = await mount(page());
    expect(resumed.element.textContent).toContain("Send rejected");
    expect(() => button("Retry", resumed.element)).toThrow();
    await act(async () => { button("Edit", resumed.element).click(); await settle(); });
    await fill(resumed.element.querySelector("textarea")!, "Corrected message");
    await act(async () => { button("Send", resumed.element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls[1]![0].operationId).not.toBe(original.operationId);
    expect(f.rows.map(row => row.text)).toEqual(["Corrected message"]);
    expect(resumed.element.textContent).not.toContain("Rejected input");
    const outbox = Object.keys(localStorage).find(key => key.startsWith("joko.conversation-outbox.v1:"))!;
    expect(JSON.parse(localStorage.getItem(outbox)!).entries).toEqual([]);
  });
  it("coalesces rapid retries and confirms removal when a previous delivery is uncertain", async () => {
    const f = setup(), view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("Reply lost", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("Precondition changed", Code.FailedPrecondition));
    await fill(view.element.querySelector("textarea")!, "Unconfirmed message");
    await act(async () => { button("Send", view.element).click(); await settle(); });
    await act(async () => { const retry = button("Retry", view.element); retry.click(); retry.click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls.map(([request]) => request)).toEqual(Array(2).fill(f.api.sendPartnerNetwork.mock.calls[0]![0]));
    expect(view.element.textContent).toContain("Send result unconfirmed");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await act(async () => { button("Discard", view.element).click(); await settle(); });
    expect(view.element.textContent).toContain("Unconfirmed message");
    await act(async () => { button("Discard", view.element).click(); await settle(); });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(view.element.textContent).not.toContain("Unconfirmed message");
    const outbox = Object.keys(localStorage).find(key => key.startsWith("joko.conversation-outbox.v1:"))!;
    expect(JSON.parse(localStorage.getItem(outbox)!).entries).toEqual([]);
  });
  it("navigates and dismisses live mention options without swallowing composition or modified Enter", async () => {
    const f = setup();
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room: { ...room, allowMentionAllPartners: true }, messages: [] }
    }));
    const { element } = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const editor = element.querySelector("textarea")!;
    const press = async (key: string, extra: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
      await act(async () => { editor.dispatchEvent(event); await settle(); });
      return event.defaultPrevented;
    };
    const active = () => element.querySelector('[aria-selected="true"][role="option"]');
    await fill(editor, "@");
    expect(active()?.getAttribute("aria-description")).toBe("My companion");
    expect(active()?.id).toBe(editor.getAttribute("aria-activedescendant"));
    expect(await press("Enter", { isComposing: true })).toBe(false);
    expect(await press("Enter", { shiftKey: true })).toBe(false);
    expect(await press("ArrowUp")).toBe(true);
    expect(active()?.getAttribute("aria-label")).toBe("Everyone");
    expect(await press("ArrowDown")).toBe(true);
    expect(active()?.getAttribute("aria-label")).toBe("@Nova (Owner)");
    expect(await press("Escape")).toBe(true);
    await fill(editor, "@No");
    expect(active()).toBeNull();
    expect(await press("Tab")).toBe(false);
    await fill(editor, "");
    await fill(editor, "@All c");
    expect(active()?.getAttribute("aria-label")).toBe("All companions");
    expect(await press("Tab")).toBe(true);
    expect(editor.value).toBe("@All companions ");
    await fill(editor, "@nov");
    expect(await press("Enter")).toBe(true);
    expect(editor.value).toBe("@Nova (Owner) ");
    expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });
  it("orders the live mention menu by conversation and sends the selected matching member without a broadcast", async () => {
    const f = setup();
    const guest = create(wire.PartnerNetworkActorSchema, { id: "guest", kind: "human", name: "Allan", state: "joined" });
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room: { ...room, allowMentionAllPartners: true, assistantId: "assistant", members: [...room.members, guest] },
        messages: [{ id: "m", sequence: 1n, authorId: "guest", authorName: "Allan", text: "Ready?" }] }
    }));
    const { element } = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const editor = element.querySelector("textarea")!;
    const menu = () => [...editor.closest("form")!.querySelectorAll("details[open] button")].map(node => node.getAttribute("aria-label"));
    await fill(editor, "@");
    expect(menu()).toEqual(["@Allan", "@Joko", "@Nova (Owner)", "All companions", "Everyone"]);
    await fill(editor, "@all");
    expect(menu()).toEqual(["@Allan", "All companions"]);
    await act(async () => { button("@Allan", element).click(); await settle(); });
    expect(editor.value).toBe("@Allan ");
    await act(async () => { button("Send", element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls[0]?.[0]).toMatchObject({ mentions: ["guest"], mentionAll: false, mentionAllPartners: false });
  });
  it("keeps a picked recipient when resubmitting an unchanged message whose text also names an audience", async () => {
    const f = setup();
    const member = create(wire.PartnerNetworkActorSchema, { id: "person", name: "all", kind: "human", state: "joined" });
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room: { ...room, members: [...room.members, member] }, messages: f.rows }
    }));
    f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("Reply lost", Code.Unavailable));
    f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("Retry reply lost", Code.Unavailable));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("@all", view.element).click(); await settle(); });
    await act(async () => { button("Send", view.element).click(); await settle(); });
    const original = f.api.sendPartnerNetwork.mock.calls[0]![0];
    expect(original).toMatchObject({ mentions: [member.id], mentionAll: false });
    await act(async () => { button("Edit", view.element).click(); await settle(); });
    await act(async () => { button("Send", view.element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls[1]![0]).toEqual(original);
    await act(async () => { button("Edit", view.element).click(); await settle(); });
    const composer = view.element.querySelector("textarea")!;
    await fill(composer, ""); await fill(composer, original.text);
    await act(async () => { button("Send", view.element).click(); await settle(); });
    const changed = f.api.sendPartnerNetwork.mock.calls[2]![0];
    expect(changed).toMatchObject({ text: original.text, mentions: [], mentionAll: true });
    expect(changed.operationId).not.toBe(original.operationId);
    expect(button("Retry", view.element)).toBeDefined();
  });
  it("retains the edited send's identity with its draft when returning to the room", async () => {
    const f = setup(); f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("Reply lost", Code.Unavailable));
    const page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    const view = await mount(page());
    await fill(view.element.querySelector("textarea")!, "Keep this send");
    await act(async () => { button("Send", view.element).click(); await settle(); });
    const original = f.api.sendPartnerNetwork.mock.calls[0]![0];
    await act(async () => { button("Edit", view.element).click(); await settle(); });
    await act(async () => view.root.unmount()); roots.splice(roots.indexOf(view.root), 1); view.element.remove();
    const resumed = await mount(page());
    expect(resumed.element.querySelector("textarea")!.value).toBe(original.text);
    expect(f.api.sendPartnerNetwork).toHaveBeenCalledTimes(1);
    await act(async () => { button("Send", resumed.element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls[1]![0]).toEqual(original);
  });
  it("uses the original room actor for photos, shares visible reads and offers no controls for another person", async () => {
    const f = setup();
    const jpeg = Uint8Array.of(255, 216, 255, 217);
    const digest = createHash("sha256").update(jpeg).digest("hex");
    const updated = create(wire.PartnerNetworkRoomSchema, { ...room, $typeName: undefined, supportsMemberAvatar: true, members: [
      ...room.members.map(actor => ({ ...actor, avatarSha256: actor.kind === "partner" ? digest : undefined })),
      { id: "guest", kind: "human", role: "member", state: "joined", name: "Visitor" }
    ] });
    const read = vi.fn(async () => create(wire.ReadPartnerNetworkAvatarResponseSchema, { jpeg }));
    Object.assign(f.api, { readPartnerNetworkAvatar: read });
    for (const sequence of [1n, 2n]) f.rows.push(create(wire.PartnerNetworkMessageSchema,
      { id: "reply" + sequence, sequence, authorId: "partner", authorName: "Nova", text: "Hello", createdAtMs: 1n }));
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: updated, messages: f.rows } }));
    f.api.managePartnerNetwork.mockImplementation(async () => {
      updated.members[1]!.avatarSha256 = undefined;
      updated.revision++;
      return create(wire.ManagePartnerNetworkResponseSchema, { room: updated });
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect(view.element.querySelectorAll("header .partner-group-photo")).toHaveLength(2);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith({ roomId: "room", joinId: "", actorId: "partner", sha256: digest }, expect.anything());
    expect(button("Choose group photo for Owner")).toBeDefined();
    expect(document.body.textContent).not.toContain("Choose group photo for Visitor");
    await act(async () => { button("Reset group photo for Nova").click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ action: "member-avatar", actorId: "partner",
      roomId: "room", expectedRevision: 1n, avatarSelection: { value: { case: "reset", value: true } } }), expect.anything());
    expect(view.element.querySelectorAll("header .partner-group-photo")).toHaveLength(0);
  });

  it.each([false, true])("shows the disabled-by-default companion audience setting only on a capable authority (%s)", async supported => {
    const f = setup();
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: { ...room, supportsMentionAudiences: supported } } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    expect(document.querySelector('[role="dialog"]')!.textContent?.includes("Allow mentioning all companions")).toBe(supported);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });
  const issuedLink = (expiresAtMs = 0n) => create(wire.InvitePartnerNetworkResponseSchema, {
    invitation: "joko://conversation/join#issued", link: { id: "original", roomId: room.id, state: "active", reusable: true, expiresAtMs }
  });
  it("saves group notifications even when choosing the inherited value and restores the current receipt after a conflict", async () => {
    const f = setup(), current = create(wire.PartnerNetworkRoomSchema, { ...room, notifications: create(wire.PartnerNetworkNotificationsSchema, { mode: "mentions", inherited: true }) });
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: current } }));
    f.api.managePartnerNetwork.mockImplementationOnce(async () => {
      current.notifications = create(wire.PartnerNetworkNotificationsSchema, { mode: "mentions", revision: 1n });
      return create(wire.ManagePartnerNetworkResponseSchema, { room: current });
    }).mockRejectedValueOnce(new Error("conflict"));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Group notifications"]')!;
    const choose = (mode: string) => act(async () => {
      select.value = mode; select.dispatchEvent(new Event("change", { bubbles: true })); await settle();
    });
    expect(select.value).toBe("");
    expect(select.selectedOptions[0]!.textContent).toContain("Group default");
    await choose("mentions");
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ action: "notifications", expectedRevision: 0n,
      notificationPreference: { mode: "mentions", expectedRevision: 0n } }), expect.anything());
    expect(select.value).toBe("mentions");
    await choose("none");
    expect(select.value).toBe("mentions");
    expect(document.body.textContent).toContain("Notification setting wasn’t saved");
  });

  it("opens message readers for the author's own message, retries a failed query and keeps the original timeline", async () => {
    const f = setup();
    let fail = true;
    f.api.getPartnerNetwork.mockImplementation(async request => {
      if (request.readersMessageId && fail) { fail = false; throw new Error("offline"); }
      return create(wire.GetPartnerNetworkResponseSchema, { snapshot: request.readersMessageId ? { room, messageReaders: {
        messageId: request.readersMessageId, eligibleCount: 2, readCount: 1, listed: true,
        readers: [{ actorId: "other", name: "Quinn", readAtMs: 10000n, formerMember: true }]
      } } : { room, messages: [
        { id: "q", authorId: "human", text: "My question", sequence: 1n, readByOthers: true },
        { id: "foreign", authorId: "partner", text: "Foreign answer", sequence: 2n, readByOthers: true }
      ] } });
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect([...view.element.querySelectorAll("button")].filter(node => node.textContent === "Read")).toHaveLength(1);
    await act(async () => { button("Read").click(); await settle(); });
    await act(async () => { button("Retry", document.querySelector('[role="dialog"]')!).click(); await settle(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Quinn · Former member");
    expect(f.api.getPartnerNetwork).toHaveBeenCalledWith({ roomId: "room", joinId: "", readersMessageId: "q" }, expect.anything());
    expect(view.element.textContent).toContain("Foreign answer");
  });

  it.each([false, true])("opens a group notification on its older original thread with the matching device and generation (narrow %s)", async narrow => {
    mockConversationViewport(narrow);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(960);
    const f = setup(), state = f.controller.state, groupId = "network:host:room", profileId = state.activeProfile!.id;
    const groupMessage = { kind: "groupMessage", groupId, profileId, deviceId: "browser", serverId: "authority", connectionGeneration: 1,
      messageId: "answer", sequence: "311", threadRootId: "original" } as const;
    const controller: AppController = { ...f.controller, state: { ...state, connectionState: "connected",
      route: { kind: "partners", groupId, profileId, groupMessage } } };
    f.api.getPartnerNetwork.mockImplementation(async request => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room: { ...room, unreadCount: 2n, readSequence: 4n }, readingAfterSequence: request.afterSequence, messages: request.threadRootId ?
        [{ id: "original", sequence: 5n, text: "Original" }, { id: "answer", sequence: 311n, threadRootId: "original", text: "Earlier reply" }] :
        [{ id: "own", sequence: 312n, text: "Own post", authorId: "human" },
          { id: "last", sequence: 313n, text: "Newer ordinary message", authorId: "partner" }] }
    }));
    const view = await mount(<PartnerNetworkPage controller={controller} route={groupId} t={t} onOpenNavigation={() => {}} />);
    expect(view.element.querySelector(".partner-network-thread .partner-network-thread-target")?.textContent).toContain("Earlier reply");
    expect(f.api.getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: "original", afterSequence: 310n }), expect.anything());
    expect(f.api.getPartnerNetwork.mock.calls.find(([query]) => query.threadRootId === "")?.[0])
      .toEqual({ roomId: "room", joinId: "", threadRootId: "" });
    const mainReads = f.api.managePartnerNetwork.mock.calls.filter(([query]) => query.action === "mark-read" && !query.threadRootId);
    expect(mainReads.map(([query]) => query.throughSequence)).toEqual(narrow ? [] : [313n]);
    await act(async () => { view.root.render(<PartnerNetworkPage controller={{ ...controller, state: { ...controller.state, connectionGeneration: 2 } }}
      route={groupId} t={t} onOpenNavigation={() => {}} />); await settle(); });
    expect(view.element.querySelector(".partner-network-thread")).toBeNull();
  });

  it.each(["main", "reply", "blurred", "covered", "mention", "clipped", "earlier", "next", "missing"])(
    "acknowledges an ordinary notification at a fully visible, non-scrolling tail only (%s)", async mode => {
      mockConversationViewport();
      const focused = vi.spyOn(document, "hasFocus").mockReturnValue(mode !== "blurred");
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(240);
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function(this: Element) {
        return this.hasAttribute("data-rendered-share-message-id")
          ? new DOMRect(0, mode === "clipped" ? 236 : 110, 340, 52) : new DOMRect(0, 0, 360, 240);
      });
      if (mode === "covered") document.body.appendChild(document.createElement("dialog")).setAttribute("aria-modal", "true");
      const f = setup(), state = f.controller.state, groupId = "network:host:room", profileId = state.activeProfile!.id;
      const threadRootId = mode === "reply" ? "parent" : "";
      const groupMessage = { kind: "groupMessage", groupId, profileId, deviceId: "browser", serverId: "authority", connectionGeneration: 1,
        messageId: "notice", sequence: "5", threadRootId } as const;
      const controller: AppController = { ...f.controller, state: { ...state, connectionState: "connected",
        route: { kind: "partners", groupId, profileId, groupMessage } } };
      f.api.getPartnerNetwork.mockImplementation(async request => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
        room: { ...room, unreadCount: 1n, readSequence: 4n }, readingAfterSequence: request.afterSequence,
        nextAfterSequence: mode === "next" ? 5n : undefined,
        messages: request.afterSequence === undefined ? [] : [
          ...(threadRootId ? [{ id: threadRootId, text: "Parent", sequence: 1n }] : []),
          { id: mode === "missing" ? "other" : "notice", sequence: 5n, text: "Notice", authorId: "partner", threadRootId, unreadMention: mode === "mention" },
          ...(mode === "earlier" ? [{ id: "later", text: "Later", sequence: 6n }] : [])
        ]
      } }));
      const view = await mount(<PartnerNetworkPage controller={controller} route={groupId} t={t} onOpenNavigation={() => {}} />);
      expect(f.api.getPartnerNetwork.mock.calls.filter(([query]) => query.afterSequence === 4n)).toHaveLength(1);
      expect(!!view.element.querySelector(".partner-network-thread-target")).toBe(mode !== "missing");
      const reads = () => f.api.managePartnerNetwork.mock.calls.filter(([query]) => query.action === "mark-read")
        .map(([query]) => [query.threadRootId, query.throughSequence]);
      expect(reads()).toEqual(mode === "main" || mode === "reply" ? [[threadRootId, 5n]] : []);
      if (mode === "covered" || mode === "blurred") {
        document.querySelector("dialog")?.remove();
        focused.mockReturnValue(true);
        await act(async () => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
        expect(reads()).toEqual([["", 5n]]);
      }
    }
  );

  it.each([[70, 50, 110], [-100, 440, 110], [-20, 50, 90], [210, 80, 160], [35, 360, 145]])(
    "moves only to the nearest edge for a loaded personal mention at %i of height %i", async (top, height, expected) => {
      const f = setup();
      const item = { messageId: "original", text: "Notice", sequence: 5n, unread: true, revision: 1 };
      f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
        room, personalMentions: { items: [item], unreadCount: 1 },
        messages: [{ id: item.messageId, text: "Original text", sequence: item.sequence, authorId: "peer", revision: 1, unreadMention: true }]
      } }));
      const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
      const scroll = view.element.querySelector<HTMLElement>(".partner-group-timeline")!;
      const article = view.element.querySelector<HTMLElement>('[data-rendered-share-message-id="original"]')!;
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(800);
      vi.spyOn(scroll, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 400, 240));
      vi.spyOn(article, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100 + top, 400, height));
      scroll.scrollTop = 110; f.api.getPartnerNetwork.mockClear();
      await act(async () => { button("Mentioned you · 1").click(); await settle(); });
      expect(scroll.scrollTop).toBe(expected);
      expect(article.classList.contains("partner-network-mention-target")).toBe(true);
      expect(f.api.getPartnerNetwork).not.toHaveBeenCalled();
      expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    });

  it("keeps the original draft and focus when dismissing a batch of personal mentions", async () => {
    const f = setup();
    const items = [3n, 2n].map(sequence => ({ messageId: "notice-" + sequence, threadRootId: "original",
      text: "Mention " + sequence, sequence, authorName: "Peer", unread: true, revision: 1 }));
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room, personalMentions: { items, unreadCount: 2 } }
    }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const editor = view.element.querySelector<HTMLTextAreaElement>("textarea")!;
    editor.focus();
    await fill(editor, "An unsent thought");
    expect(button("Mentioned you · 2")).toBeTruthy();
    const dismiss = button("Dismiss mention alert");
    expect(dismiss.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false);
    await act(async () => { dismiss.click(); await settle(); });
    expect(document.activeElement).toBe(editor);
    expect(editor.value).toBe("An unsent thought");
    expect(view.element.querySelector(".partner-mention-hint")).toBeNull();
    await act(async () => { button("Mentions of me").click(); await settle(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Mention 2");
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
  });

  it("opens personal mentions without marking the list read and locates the original older reply", async () => {
    const f = setup(), mention = { messageId: "answer", threadRootId: "original", text: "Earlier reply", sequence: 311n,
      authorName: "Peer", unread: true, revision: 2 };
    f.api.getPartnerNetwork.mockImplementation(async request => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room, personalMentions: { items: [mention], unreadCount: 1 },
        readingAfterSequence: request.afterSequence, messages: request.threadRootId ?
          [{ id: "original", sequence: 5n, text: "Original" }, { id: "answer", sequence: 311n, threadRootId: "original", text: "Earlier reply" }] : [] }
    }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Mentions of me").click(); await settle(); });
    const modal = document.querySelector('[role="dialog"]')!;
    expect(modal.textContent).toContain("Earlier reply");
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    await act(async () => { button("Unread · Peer · Thread reply · Earlier reply", modal).click(); await settle(); });
    const pane = view.element.querySelector(".partner-network-thread")!;
    expect(pane.textContent).toContain("Earlier reply");
    expect(pane.querySelector(".partner-network-thread-target")?.textContent).toContain("Earlier reply");
    expect(f.api.getPartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ threadRootId: "original", afterSequence: 310n }), expect.anything());
    expect(f.api.managePartnerNetwork.mock.calls.map(([r]) => r.action)).not.toContain("mark-mentions-read");
  });

  it("edits group history with an explicit conflict decision and one stable retry on the reviewed revision", async () => {
    const f = setup(), original = create(wire.PartnerNetworkMessageSchema, { id: "original", text: "First", sequence: 1n,
      authorId: room.selfId, canEdit: true, revision: 1, editWork: "restart" });
    f.rows.push(original);
    const writes: MessageInitShape<typeof wire.ManagePartnerNetworkRequestSchema>[] = [];
    f.api.managePartnerNetwork.mockImplementation(async request => {
      if (request.action === "edit-message") {
        writes.push(request);
        if (writes.length === 1) {
          Object.assign(original, { text: "Another device", revision: 2 });
          throw new ConnectError("Revision changed", Code.Aborted);
        }
        if (writes.length === 2) throw new ConnectError("Lost", Code.Unavailable);
        Object.assign(original, { text: request.messageTarget!.edit!.text, revision: 3 });
      }
      return create(wire.ManagePartnerNetworkResponseSchema, { room });
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const field = () => view.element.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit message"]')!;
    const press = async (label: string) => act(async () => { button(label).click(); await settle(); });
    await press("Edit message");
    expect(view.element.textContent).toContain("Saving will stop the current reply and start a new one.");
    expect(button("Save").disabled).toBe(true);
    await fill(field(), "My draft");
    await press("Save");
    expect(field().value).toBe("My draft");
    expect(view.element.textContent).toContain("Another device");
    expect(button("Load latest text")).toBeTruthy();
    await press("Overwrite with my edit");
    expect(field().value).toBe("My draft");
    await press("Overwrite with my edit");
    expect(writes).toHaveLength(3);
    expect(writes[0]!.messageTarget?.expectedRevision).toBe(1);
    expect(writes[1]!.messageTarget).toMatchObject({ messageId: original.id, expectedRevision: 2, edit: { text: "My draft", rerunIfActive: true } });
    expect(writes[1]!.operationId).not.toBe(writes[0]!.operationId);
    expect(writes[2]).toEqual(writes[1]);
    expect(field()).toBeNull();
    expect(view.element.textContent).toContain("Edited");
    expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });

  it("confirms deletion of the reviewed group message and opens its preserved read-only replies", async () => {
    const f = setup(), confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const original = create(wire.PartnerNetworkMessageSchema, { id: "original", text: "Withdraw me", sequence: 1n, authorId: "human",
      revision: 3, canDelete: true, threadPreview: { rootId: "original", replyCount: 1n, text: "Still readable" } });
    f.rows.push(original);
    f.api.managePartnerNetwork.mockImplementation(async request => {
      if (request.action === "delete-message") Object.assign(original, { text: "", revision: 4, deleted: true, canDelete: false });
      return create(wire.ManagePartnerNetworkResponseSchema, { room });
    });
    f.api.getPartnerNetwork.mockImplementation(async request => create(wire.GetPartnerNetworkResponseSchema, {
      snapshot: { room, messages: [original, ...(request.threadRootId ?
        [create(wire.PartnerNetworkMessageSchema, { id: "reply", threadRootId: original.id, sequence: 2n, text: "Still readable" })] : [])] }
    }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const writes = () => f.api.managePartnerNetwork.mock.calls.map(([request]) => request).filter(row => row.action === "delete-message");
    await act(async () => { button("Delete message").click(); await settle(); });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("read-only"));
    expect(writes()).toHaveLength(0);
    expect(view.element.textContent).toContain("Withdraw me");
    await act(async () => { button("Delete message").click(); await settle(); });
    expect(writes()).toMatchObject([{ roomId: room.id, expectedRevision: room.revision,
      messageTarget: { messageId: original.id, expectedRevision: 3 } }]);
    expect(view.element.textContent).not.toContain("Withdraw me");
    await act(async () => { button("1 Thread").click(); await settle(); });
    const pane = view.element.querySelector(".partner-network-thread")!;
    expect(pane.textContent).toContain("Still readable");
    expect(pane.textContent).toContain("read-only");
    expect(button("Send", pane).disabled).toBe(true);
    expect(writes()).toHaveLength(1);
  });

  it("edits the group topic and background together, then keeps them readable after losing manager access", async () => {
    const f = setup();
    const profile = { name: "Review", topic: "Design", description: "First decision\nSecond decision" };
    const updated = create(wire.PartnerNetworkRoomSchema, { ...room, ...profile, revision: 2n });
    const reader = create(wire.PartnerNetworkRoomSchema, { ...updated, revision: 3n,
      members: updated.members.map(member => member.id === room.selfId ? { ...member, role: "member" } : member) });
    f.api.managePartnerNetwork.mockImplementationOnce(async () => {
      f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: reader } }));
      return create(wire.ManagePartnerNetworkResponseSchema, { room: updated });
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const field = (name: string) => [...document.querySelectorAll("label")].find(label =>
      label.textContent?.startsWith(name))!.querySelector<HTMLInputElement | HTMLTextAreaElement>("input,textarea")!;
    expect(field("Group name").maxLength).toBe(40);
    expect(field("Group topic").maxLength).toBe(250);
    expect(field("Group background").maxLength).toBe(2000);
    await fill(field("Group name"), profile.name);
    await fill(field("Group topic"), profile.topic);
    await fill(field("Group background"), profile.description);
    await act(async () => { button("Save").click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledOnce();
    expect(f.api.managePartnerNetwork.mock.calls[0]?.[0]).toMatchObject({ action: "update-profile",
      roomId: room.id, expectedRevision: room.revision, profile });
    expect(field("Group topic").value).toBe(profile.topic);
    expect(field("Group background").value).toBe(profile.description);
    expect(field("Group background").readOnly).toBe(true);
  });

  const issuedInvitationFields = () => [...document.querySelectorAll<HTMLInputElement>("input[readonly]")]
    .filter(field => field.labels?.[0]?.textContent === wire.partnerNetworkMessages("en").invitation);
  const expectNoInvitation = () => {
    expect(issuedInvitationFields()).toEqual([]);
    expect([...document.querySelectorAll("input")].some(field => field.value.startsWith("joko://conversation/"))).toBe(false);
  };
  const openInvitations = async (f: ReturnType<typeof setup>) => {
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    return async () => { await act(async () => { button("Invite people").click(); await settle(); }); };
  };
  it("blocks typed and picked human broadcasts without hiding the independent companion audience", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, allowMemberMentionAll: false, allowMentionAllPartners: true,
        members: [{ ...room.members[0]!, role: "member" }, room.members[1]!] }
    } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const labels = Array.from(view.element.querySelectorAll("button"), item => item.textContent);
    expect(labels).not.toContain(m.everyone);
    expect(labels).toContain(m.allPartners);
    await fill(view.element.querySelector("textarea")!, "@Everyone hello");
    await act(async () => { button(m.send, view.element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
    expect(view.element.textContent).toContain(m.memberBroadcastDisabled);
    expect(view.element.querySelector("textarea")!.value).toBe("@Everyone hello");
  });
  it("explains all-device removal and hides only the confirmed room without leaving it", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    const profile = f.controller.state.activeProfile!;
    const scope = networkDraftScope(profile, room.id, "");
    const another = networkDraftScope(profile, room.id, "separate");
    const saved = { ...readNetworkDraft(scope, ""), text: "Thread draft" };
    writeNetworkDraft(scope, "reply", saved);
    writeNetworkDraft(another, "reply", saved);
    const page = <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    const view = await mount(page);
    await fill(view.element.querySelector("textarea")!, "Main draft");
    f.api.managePartnerNetwork.mockResolvedValueOnce(create(wire.ManagePartnerNetworkResponseSchema, {
      room: { ...room, revision: 2n, removedFromList: true, joinId: "different" }
    })).mockResolvedValueOnce(create(wire.ManagePartnerNetworkResponseSchema, {
      room: { ...room, revision: 2n, removedFromList: true }
    }));
    await act(async () => { button(m.settings, view.element).click(); await settle(); });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    const hide = () => act(async () => { button(m.removeList, view.element).click(); await settle(); });
    await hide();
    expect(confirm).toHaveBeenCalledWith(m.removeListNote);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    await hide();
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({
      action: "remove-list", roomId: room.id, expectedRevision: 1n
    }), expect.anything());
    expect(f.controller.navigate).not.toHaveBeenCalled();
    expect(readNetworkDraft(scope, "reply").text).toBe("Thread draft");
    await hide();
    expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners" });
    await act(async () => { view.root.render(null); await settle(); });
    expect(readNetworkDraft(scope, "").text).toBe("");
    expect(readNetworkDraft(scope, "reply").text).toBe("");
    expect(readNetworkDraft(another, "reply").text).toBe("Thread draft");
    await act(async () => { view.root.render(page); await settle(); });
    expect(view.element.querySelector("textarea")!.value).toBe("");
  });
  it("confirms the atomic topic switch and allows reply rules on a single-speaker group", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, singleSpeaker: true, chatMode: "standard", supportsTopicReplyRules: true }
    } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button(m.settings, view.element).click(); await settle(); });
    const select = Array.from(view.element.querySelectorAll("select")).find(item => item.value === "standard")!;
    const change = () => act(async () => { select.value = "topic"; select.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(view.element.textContent).toContain(m.replyMode);
    expect(view.element.textContent).not.toContain(m.speakingMode);
    await change();
    expect(confirm).toHaveBeenCalledWith(m.switchToTopics);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    await change();
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({
      action: "chat-mode", value: "topic", expectedRevision: 1n
    }), expect.anything());
  });
  it("renames a locked topic only with host authorization and retries the same lost receipt", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "root", topicRoot: true, locked: true,
      topicTitle: "Before", authorId: "partner", canRenameTopic: true, text: "Body", sequence: 1n }),
    create(wire.PartnerNetworkMessageSchema, { id: "other", topicRoot: true, authorId: "human", text: "Other", sequence: 2n }));
    f.api.managePartnerNetwork.mockRejectedValueOnce(new Error("lost"));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect([...view.element.querySelectorAll("button")].filter(element => element.textContent === m.renameTopic)).toHaveLength(1);
    await act(async () => { button(m.renameTopic, view.element).click(); await settle(); });
    const input = view.element.querySelector<HTMLInputElement>(`input[aria-label="${m.newTitle}"]`)!;
    expect(input.value).toBe("Before"); expect(button(m.save, view.element).disabled).toBe(true);
    await fill(input, "  New   name ");
    for (let attempt = 0; attempt < 2; attempt++) await act(async () => { button(m.save, view.element).click(); await settle(); });
    expect(f.api.managePartnerNetwork.mock.calls[0]?.[0]).toMatchObject({
      action: "rename-topic", value: "New name", roomId: room.id, threadRootId: "root", expectedRevision: 1n
    });
    expect(f.api.managePartnerNetwork.mock.calls[1]?.[0]).toEqual(f.api.managePartnerNetwork.mock.calls[0]?.[0]);
    expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });
  it("posts a named topic and locks only its original root", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, chatMode: "topic", topicPostPermission: "all" }, messages: [
        { id: "original-topic", topicRoot: true, topicTitle: "Original topic", text: "Meeting", authorId: "human", sequence: 1n }
      ]
    } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    expect(view.element.textContent).toContain("Original topic");
    await fill(view.element.querySelector<HTMLInputElement>('input[aria-label="Topic title (optional)"]')!, "  New   title ");
    await fill(view.element.querySelector("textarea")!, "Body");
    await act(async () => { button(m.newTopic, view.element).click(); await settle(); });
    await vi.waitFor(() => expect(f.api.sendPartnerNetwork.mock.calls[0]?.[0]).toMatchObject({ topicPost: true, topicTitle: "New title", text: "Body" }));
    await act(async () => { button(m.lockTopic, view.element).click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({
      action: "lock-topic", value: "original-topic", roomId: room.id, expectedRevision: 1n
    }), expect.anything());
  });
  it("retains a writable draft while the original room send interval is active", async () => {
    const f = setup();
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, slowmodeSeconds: 30, nextMessageAtMs: BigInt(Date.now() + 30000),
        members: [{ ...room.members[0]!, role: "member" }, room.members[1]!] }
    } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await fill(view.element.querySelector("textarea")!, "Keep this draft");
    expect(view.element.textContent).toContain("Send again in");
    expect(button("Send", view.element).disabled).toBe(true);
    expect(view.element.querySelector("textarea")!.value).toBe("Keep this draft");
    expect(f.api.sendPartnerNetwork).not.toHaveBeenCalled();
  });
  it("shares the published group address as a regular member without private link controls", async () => {
    const f = setup(), m = wire.partnerNetworkMessages("en");
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, publicAddress: "project-team", allowMemberInvites: false, members: [{ ...room.members[0]!, role: "member" }, room.members[1]!] }
    } }));
    const invitation = "joko://conversation/g/project-team#original";
    f.api.invitePartnerNetwork.mockResolvedValue(create(wire.InvitePartnerNetworkResponseSchema, {
      invitation, link: { roomId: room.id, id: "original", publicAddress: "project-team", state: "active", reusable: true } }));
    const invite = await openInvitations(f); await invite();
    expect(f.api.invitePartnerNetwork.mock.calls[0]?.[0]).toMatchObject({ publicAddress: "project-team", reusable: true, lifetimeMs: 0n });
    expect(issuedInvitationFields().map(field => field.value)).toEqual([invitation]);
    expect(document.body.textContent).not.toContain(m.revoke);
    expect(document.body.textContent).not.toContain(m.publishGroupAddress);
  });
  it("exposes only the original member invitation permission and hides companion enrollment", async () => {
    const f = setup();
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, allowMemberInvites: true, allowMemberPartners: false, members: [{ ...room.members[0]!, role: "member" }, room.members[1]!] }
    } }));
    const invite = await openInvitations(f);
    expect(document.body.textContent).not.toContain("Allow members to invite people");
    expect(document.body.textContent).not.toContain(wire.partnerNetworkMessages("en").addPartner);
    await invite();
    expect(f.api.invitePartnerNetwork).toHaveBeenCalledOnce();
  });
  it.each(["copy", "revoke"])("rechecks an issued invitation on %s after the clock advances without a render", async action => {
    const f = setup(), now = Date.now(), writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    f.api.invitePartnerNetwork.mockResolvedValue(issuedLink(BigInt(now + 60_000)));
    const invite = await openInvitations(f);
    await invite();
    expect(button("Copy").disabled).toBe(false);
    if (action === "copy") clock.mockReturnValue(now + 60_000);
    else vi.spyOn(window, "confirm").mockImplementation(() => { clock.mockReturnValue(now + 60_000); return true; });
    await act(async () => { button(action === "copy" ? "Copy" : "Revoke this link").click(); await settle(); });
    expect(writeText).not.toHaveBeenCalled();
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    expect(button("Copy").disabled).toBe(true);
    expect(button("Revoke this link").disabled).toBe(true);
    expect(document.body.textContent).toContain("Invitation expired");
  });
  it("expires the issued invitation in an idle dialog and uses the visible one-day limit for a single use", async () => {
    const f = setup();
    await openInvitations(f);
    const toggle = [...document.querySelectorAll("label")].find(label => label.textContent === "Allow repeated joins")!;
    await act(async () => toggle.querySelector("input")!.click());
    const expiry = [...document.querySelectorAll("select")].find(select => select.textContent?.includes("One day"))!;
    expect(expiry.value).toBe("86400000");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const result = issuedLink(BigInt(Date.now() + 86_400_000));
      result.link!.reusable = false;
      f.api.invitePartnerNetwork.mockResolvedValueOnce(result);
      await act(async () => button("Invite people").click());
      expect(f.api.invitePartnerNetwork.mock.calls[0]![0]).toMatchObject({ reusable: false, lifetimeMs: 86_400_000n });
      expect(button("Copy").disabled).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(86_400_000); });
      expect(button("Copy").disabled).toBe(true);
      expect(button("Revoke this link").disabled).toBe(true);
      expect(document.body.textContent).toContain("Invitation expired");
    } finally { vi.useRealTimers(); }
  });
  it("reports issued invitation clipboard failure and confirms the next real write", async () => {
    const f = setup(), writeText = vi.fn(async () => {}).mockRejectedValueOnce(new Error("blocked"));
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    f.api.invitePartnerNetwork.mockResolvedValue(issuedLink());
    const invite = await openInvitations(f);
    await invite();
    const copy = async () => { await act(async () => { button("Copy").click(); await settle(); }); };
    await copy();
    expect(document.body.textContent).toContain("Could not copy the invitation");
    await copy();
    expect(writeText.mock.calls).toEqual([[issuedLink().invitation], [issuedLink().invitation]]);
    expect(document.body.textContent).toContain("Invitation copied");
    expect(document.body.textContent).not.toContain("Could not copy the invitation");
  });
  it.each(["missing", "different room", "revoked"])("rejects an issued invitation with a %s link", async problem => {
    const f = setup(), result = issuedLink();
    if (problem === "missing") result.link = undefined;
    else if (problem === "different room") result.link!.roomId = "other";
    else result.link!.state = "revoked";
    f.api.invitePartnerNetwork.mockResolvedValueOnce(result);
    const invite = await openInvitations(f);
    await invite();
    expectNoInvitation();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("invalid");
    await invite();
    expect(button("Copy").disabled).toBe(false);
  });
  it("renews an issued invitation operation after the host can no longer recover the original secret", async () => {
    const f = setup();
    f.api.invitePartnerNetwork.mockRejectedValueOnce(new ConnectError("original no longer available", Code.FailedPrecondition));
    const invite = await openInvitations(f);
    await invite();
    await invite();
    const [first, second] = f.api.invitePartnerNetwork.mock.calls;
    expect(second![0].operationId).not.toBe(first![0].operationId);
    expect(button("Copy").disabled).toBe(false);
  });
  it.each([false, true])("retires an issued invitation across a loss and restoration of admin rights (pending %s)", async pending => {
    const f = setup();
    let resolve!: (value: wire.InvitePartnerNetworkResponse) => void;
    if (pending) f.api.invitePartnerNetwork.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const invite = await openInvitations(f);
    await invite();
    const changeRole = async (role: string, revision: bigint) => {
      f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, {
        snapshot: { room: { ...room, revision, members: [{ ...room.members[0]!, role }, room.members[1]!] } }
      }));
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    };
    await changeRole("member", 2n);
    expect(document.body.textContent).not.toContain("Invite people");
    expect(document.querySelector<HTMLInputElement>("input[readonly][maxlength='40']")?.value).toBe(room.name);
    expectNoInvitation();
    await changeRole("owner", 3n);
    if (pending) await act(async () => { resolve(issuedLink()); await settle(); });
    expectNoInvitation();
    await invite();
    expect(f.api.invitePartnerNetwork.mock.calls[1]![0].expectedRevision).toBe(3n);
    expect(button("Copy").disabled).toBe(false);
  });
  it.each(["missing", "different room", "stale"])("rejects a %s revocation receipt and retries the original operation", async problem => {
    const f = setup(), invite = await openInvitations(f);
    await invite();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    f.api.managePartnerNetwork.mockResolvedValueOnce(create(wire.ManagePartnerNetworkResponseSchema,
      problem === "missing" ? {} : { room: { ...room, id: problem === "different room" ? "other" : room.id,
        revision: problem === "stale" ? 1n : 2n } }))
      .mockResolvedValueOnce(create(wire.ManagePartnerNetworkResponseSchema, { room: { ...room, revision: 2n } }));
    const revoke = async () => { await act(async () => { button("Revoke this link").click(); await settle(); }); };
    await revoke();
    expect(document.body.textContent).not.toContain("Invitation revoked");
    expect(button("Revoke this link").disabled).toBe(false);
    await revoke();
    expect(f.api.managePartnerNetwork.mock.calls[1]![0]).toEqual(f.api.managePartnerNetwork.mock.calls[0]![0]);
    expect(document.body.textContent).toContain("Invitation revoked");
  });
  it("retains invitations on cancelled or failed revocation and invalidates copy only after acknowledgement", async () => {
    const f = setup(), view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); button("Invite people").click(); await settle(); });
    expect(f.api.invitePartnerNetwork.mock.calls[0]![0]).toMatchObject({ reusable: true, lifetimeMs: 0n });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false); await act(async () => { button("Revoke this link").click(); await settle(); }); expect(f.api.managePartnerNetwork).not.toHaveBeenCalled(); expect(button("Copy").disabled).toBe(false);
    confirm.mockReturnValue(true); f.api.managePartnerNetwork.mockRejectedValueOnce(new ConnectError("lost", Code.Unavailable))
      .mockResolvedValueOnce(create(wire.ManagePartnerNetworkResponseSchema, { room: { ...room, revision: 2n } }));
    await act(async () => { button("Revoke this link").click(); await settle(); }); expect(button("Copy").disabled).toBe(false);
    await act(async () => { button("Revoke this link").click(); await settle(); }); expect(f.api.managePartnerNetwork.mock.calls[1]).toEqual(f.api.managePartnerNetwork.mock.calls[0]); expect(button("Copy").disabled).toBe(true); expect(document.body.textContent).toContain("Invitation revoked");
  });
  it("replays a lost invitation receipt and renews the request after a confirmed stale room revision", async () => {
    const f = setup();
    let revision = 1n;
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: { ...room, revision } } }));
    f.api.invitePartnerNetwork.mockRejectedValueOnce(new ConnectError("response lost", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("room changed", Code.Aborted));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const invite = async () => { await act(async () => { button("Invite people").click(); await settle(); }); };
    await invite();
    const original = f.api.invitePartnerNetwork.mock.calls[0]![0];
    expect(original.expectedRevision).toBe(1n);
    revision = 2n;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); });
    await invite();
    expect(f.api.invitePartnerNetwork.mock.calls[1]![0]).toEqual(original);
    await invite();
    const replacement = f.api.invitePartnerNetwork.mock.calls[2]![0];
    expect(replacement).toMatchObject({ roomId: room.id, expectedRevision: 2n });
    expect(replacement.operationId).not.toBe(original.operationId);
    expect(button("Copy").disabled).toBe(false);
  });
  it("uploads the same ordinary image input from a Thread composer and journals only the uploaded reference", async () => {
    const f = setup(), written: Uint8Array[] = []; f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "thread-root", text: "Topic", authorId: "partner", authorName: "Nova", sequence: 1n, createdAtMs: 1n }));
    Object.assign(f.api, { mediaPartnerNetwork: vi.fn(async (request: wire.MediaPartnerNetworkRequest) => {
      if (request.action === "begin") return create(wire.MediaPartnerNetworkResponseSchema, { attachment: { id: "media-image", name: request.name, mediaType: request.mediaType, sizeBytes: request.sizeBytes }, offset: 0n });
      written.push(Uint8Array.from(request.data)); return create(wire.MediaPartnerNetworkResponseSchema, { offset: request.offset + BigInt(request.data.length), complete: true }); }) });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:local-image" }); Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Create thread", view.element).click(); await settle(); }); const thread = view.element.querySelector(".partner-network-thread")!, picker = thread.querySelector<HTMLInputElement>('input[type="file"]')!; expect(picker).toBeTruthy();
    const bytes = new Uint8Array([137, 80, 78, 71]), file = new File([bytes], "annotated.png", { type: "image/png" }); Object.defineProperty(file, "arrayBuffer", { value: async () => bytes.buffer });
    await act(async () => { Object.defineProperty(picker, "files", { configurable: true, value: [file] }); picker.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    expect(written).toEqual([]); expect(view.element.querySelector('img[src="blob:local-image"]')).toBeTruthy();
    await act(async () => { button("Send", thread).click(); await settle(); }); expect(written).toEqual([bytes]);
    expect(f.api.sendPartnerNetwork.mock.calls[0]![0]).toMatchObject({ text: "", threadRootId: "thread-root", attachments: [{ id: "media-image", name: "annotated.png", mediaType: "image/png", sizeBytes: 4n }] });
    expect(JSON.stringify(Object.values(localStorage))).not.toContain("blob:local-image");
  });

  it("stages draft files locally without uploading until Send, burns annotations once, and keeps newer drafts", async () => {
    const f = setup(), originalBytes = new Uint8Array([1, 2, 3]), burnedBytes = new Uint8Array([7, 8, 9, 10]);
    const file = new File([originalBytes], "photo.jpg", { type: "image/jpeg" }); Object.defineProperty(file, "arrayBuffer", { value: async () => originalBytes.buffer });
    const burned = new File([burnedBytes], "photo.png", { type: "image/png" }); Object.defineProperty(burned, "arrayBuffer", { value: async () => burnedBytes.buffer });
    Object.defineProperties(URL, { createObjectURL: { configurable: true, value: () => "blob:network-original" }, revokeObjectURL: { configurable: true, value: () => {} } });
    let uploadCount = 0;
    const media = vi.fn(async (request: wire.MediaPartnerNetworkRequest) => request.action === "begin"
      ? create(wire.MediaPartnerNetworkResponseSchema, { attachment: { id: `media-${++uploadCount}`, name: request.name, mediaType: request.mediaType, sizeBytes: request.sizeBytes }, offset: 0n })
      : create(wire.MediaPartnerNetworkResponseSchema, { offset: request.offset + BigInt(request.data.length), complete: true }));
    Object.assign(f.api, { mediaPartnerNetwork: media });
    let finish!: (value: File) => void;
    const materialize = vi.spyOn(imageAttachments, "materializeImageAttachment").mockImplementation(() => new Promise<File>(resolve => { finish = resolve; }));
    const page = () => <PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />;
    const first = await mount(page()), picker = first.element.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, "files", { value: [file] }); await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
    await editNetworkDraftImage(first.element, true); expect(uploadCount).toBe(0); expect(materialize).not.toHaveBeenCalled();
    await act(async () => first.root.unmount()); roots.splice(roots.indexOf(first.root), 1);
    const resumed = await mount(page()); await editNetworkDraftImage(resumed.element, false); await editNetworkDraftImage(resumed.element, true);
    expect(uploadCount).toBe(0); expect(materialize).not.toHaveBeenCalled();
    f.api.sendPartnerNetwork.mockRejectedValueOnce(new ConnectError("reply lost", Code.Unavailable));
    await act(async () => { button("Send", resumed.element).click(); await settle(); });
    expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file, annotationStrokes: [expect.objectContaining({ points: expect.any(Array) })] }), expect.any(AbortSignal));
    await fill(resumed.element.querySelector("textarea")!, "Keep this newer draft");
    await act(async () => { finish(burned); await settle(); });
    const sent = f.api.sendPartnerNetwork.mock.calls[0]![0];
    expect(sent).toMatchObject({ text: "", attachments: [{ id: "media-1", name: "photo.png", mediaType: "image/png", sizeBytes: 4n }] });
    expect(resumed.element.querySelector("textarea")!.value).toBe("Keep this newer draft");
    expect(uploadCount).toBe(1); expect(JSON.stringify(Object.values(localStorage))).not.toContain("blob:network-original");
    await act(async () => { button("Retry", resumed.element).click(); await settle(); });
    expect(f.api.sendPartnerNetwork.mock.calls[1]![0]).toEqual(sent); expect(uploadCount).toBe(1); expect(materialize).toHaveBeenCalledOnce();
    expect(resumed.element.querySelector("textarea")!.value).toBe("Keep this newer draft");
  });
  it("opens only the exact inline file attached to this message through the original room", async () => {
    const f = setup(), id = "media:" + "a".repeat(64), other = "media:" + "b".repeat(64);
    const media = vi.fn(async () => { throw new Error("offline"); });
    Object.assign(f.api, { mediaPartnerNetwork: media });
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "reply", authorId: "partner", text: "Open report or missing", sequence: 1n,
      attachments: [{ id, name: "result.pdf", mediaType: "application/pdf", sizeBytes: 16n }],
      attachmentLinks: [{ attachmentId: id, start: 5, end: 11 }, { attachmentId: other, start: 15, end: 22 }] }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { await settle(); });
    expect(view.element.querySelectorAll(".partner-network-inline-file")).toHaveLength(1);
    expect(view.element.textContent).toContain("missing");
    await act(async () => { button("report", view.element).click(); await settle(); });
    expect(media).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "read", roomId: room.id, joinId: "", mediaId: id }), expect.anything());
  });
  it("anchors a short main timeline at the original incoming divider after the owner's earlier row", async () => {
    const f = setup();
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
      room: { ...room, unreadCount: 1n, readSequence: 1n },
      messages: [{ id: "sent", text: "mine", sequence: 2n, authorId: "human" }, { id: "incoming", text: "to read", authorId: "partner", sequence: 3n }] } }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { await settle(); });
    const row = view.element.querySelector(".partner-network-unread-divider");
    expect(row?.textContent).toBe("New messages");
    expect(row?.parentElement?.textContent).toContain("to read");
    expect(row?.parentElement?.textContent).not.toContain("mine");
  });
  it("reads a long main timeline forward from its original cursor and refreshes tombstones without marking the unseen tail", async () => {
    const f = setup();
    let deleted = false;
    f.api.getPartnerNetwork.mockImplementation(async query => {
      const after = query.fromUnread ? 0n : query.afterSequence;
      const sequence = (after ?? 200n) + 1n;
      return create(wire.GetPartnerNetworkResponseSchema, { snapshot: {
        room: { ...room, unreadCount: 1n, readSequence: 0n }, readingAfterSequence: after,
        nextAfterSequence: after === undefined ? undefined : sequence,
        messages: [{ id: "m" + sequence, sequence, authorId: "partner", text: "Unread row " + sequence, deleted: deleted && sequence === 1n }] } });
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { await settle(); });
    expect(view.element.textContent).not.toContain("New messages");
    expect(view.element.textContent).toContain("Unread row 1");
    expect(view.element.textContent).not.toContain("Unread row 201");
    deleted = true;
    await act(async () => { button("Read next messages", view.element).click(); await settle(); });
    expect(view.element.textContent).toContain("Unread row 2");
    expect(view.element.textContent).not.toContain("Unread row 1");
    expect(view.element.querySelector('[data-rendered-share-message-id="m1"]')).toBeNull();
    expect(f.api.managePartnerNetwork.mock.calls.some(([request]) => request.action === "mark-read")).toBe(false);
    await act(async () => { button("Jump to latest", view.element).click(); await settle(); });
    expect(view.element.textContent).toContain("Unread row 201");
    expect(view.element.textContent).not.toContain("Read next messages");
  });
  it("keeps local companion diagnostics out of shares and copies only the matched lease on demand", async () => {
    const f = setup(), writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: "request", authorId: "human", text: "test", sequence: 1n }));
    f.api.readPartnerNetworkFailures.mockImplementation(async () => create(wire.ReadPartnerNetworkFailuresResponseSchema, {
      executions: [{ id: "round", roomId: room.id, actorId: "partner", accessRevision: 1n, sourceMessageId: "request", lease: 3n, status: "failed", failureCode: "RATE_LIMITED" }],
      localDiagnostics: [{ executionId: "round", actorId: "partner", sourceMessageId: "request", lease: 3n, stage: "runtime", errorCode: "RATE_LIMITED", httpStatus: 429 }]
    }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { await settle(); });
    const details = view.element.querySelector("[data-rendered-share-exclude] details")!;
    expect(details.querySelector("summary")?.textContent).toBe("Local failure details");
    expect(details.hasAttribute("open")).toBe(false);
    await act(async () => { details.querySelector("summary")!.click(); await settle(); });
    expect(details.hasAttribute("open")).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    writeText.mockRejectedValueOnce(new Error("denied"));
    await act(async () => { button("Copy diagnostics", view.element).click(); await settle(); });
    expect(details.textContent).toContain("Copy failed");
    await act(async () => { button("Copy diagnostics", view.element).click(); await settle(); });
    expect(details.textContent).toContain("Copied");
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining("Execution · HTTP 429 · RATE_LIMITED"));
  });
  it("keeps group history failures under their original message with retry limited to the author's exact plan decision", async () => {
    const f = setup(), planPartnerNetwork = vi.fn(async () => create(wire.PlanPartnerNetworkResponseSchema));
    Object.assign(f.api, { planPartnerNetwork });
    for (const [id, authorId] of [["my-work", "human"], ["other-work", "visitor"]] as const) {
      f.rows.push(create(wire.PartnerNetworkMessageSchema, { id, authorId, text: id, sequence: BigInt(f.rows.length + 1) }));
    }
    const job = { actorId: "partner", lease: 2n, status: "failed", failureCode: "NETWORK_ERROR" };
    f.api.readPartnerNetworkFailures.mockImplementation(async () => create(wire.ReadPartnerNetworkFailuresResponseSchema,
      { executions: [{ ...job, id: "original", sourceMessageId: "my-work", kind: "plan-decision" },
        { ...job, id: "sibling", sourceMessageId: "my-work", kind: "reply", failureCode: "RATE_LIMITED" },
        { ...job, id: "foreign", sourceMessageId: "other-work", kind: "plan-decision" }] }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { await settle(); });
    const mine = view.element.querySelector('[data-rendered-share-message-id="my-work"]')!;
    const theirs = view.element.querySelector('[data-rendered-share-message-id="other-work"]')!;
    expect(mine.querySelectorAll("[data-network-execution-failure]")).toHaveLength(2);
    expect(mine.textContent).toContain(wire.partnerNetworkFailureMessage("NETWORK_ERROR", "en"));
    expect(mine.textContent).toContain(wire.partnerNetworkFailureMessage("RATE_LIMITED", "en"));
    expect(theirs.querySelectorAll("[data-network-execution-failure]")).toHaveLength(1);
    const retry = wire.partnerGroupMessages("en").planFailed + " · " + wire.partnerNetworkMessages("en").retry;
    expect(theirs.textContent).not.toContain(retry);
    expect(view.element.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalled();
    await act(async () => { button(retry, mine).click(); await settle(); });
    expect(planPartnerNetwork).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "retry-decision",
      roomId: "room", sourceMessageId: "my-work", decisionExecutionId: "original", decisionLease: 2n }), expect.anything());
  });
  it("reads failures for every loaded old source and removes notices when authority clears them", async () => {
    const f = setup(); for (let index = 0; index < 215; index++) f.rows.push(create(wire.PartnerNetworkMessageSchema, { id: `source-${index}`, text: `Message ${index}`, authorId: "human", sequence: BigInt(index + 1), createdAtMs: 1n }));
    f.api.readPartnerNetworkFailures.mockImplementation(async request => create(wire.ReadPartnerNetworkFailuresResponseSchema, { executions: request.sourceMessageIds?.includes("source-0") ? [{ id: "old-source-failure", sourceMessageId: "source-0", actorId: "partner", lease: 1n, status: "failed", failureCode: "RATE_LIMITED" }] : [] }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { await settle(); }); expect(f.api.readPartnerNetworkFailures.mock.calls.map(call => call[0].sourceMessageIds?.length)).toEqual([100, 100, 15]);
    expect(view.element.querySelector('[data-rendered-share-message-id="source-0"] [data-network-execution-failure]')?.textContent).toContain("temporarily rate limited");
    expect(view.element.querySelectorAll('[data-rendered-share-message-id]')).toHaveLength(215);
    f.api.readPartnerNetworkFailures.mockImplementation(async () => create(wire.ReadPartnerNetworkFailuresResponseSchema));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await settle(); }); expect(view.element.querySelector('[data-network-execution-failure]')).toBeNull();
  });
  it.each([
    ["dissolved", { ...room, state: "dissolved" }],
    ["archived", { ...room, state: "archived" }],
    ["denied", { ...room, availability: "denied" }]
  ] as const)("stops the 2-second open-room refresh interval when the room becomes %s", async (_label, inactiveRoom) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const f = setup();
      f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: inactiveRoom, messages: [] } }));
      await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
      const afterOpen = f.api.getPartnerNetwork.mock.calls.length;
      expect(afterOpen).toBe(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(f.api.getPartnerNetwork).toHaveBeenCalledTimes(afterOpen);
    } finally {
      vi.useRealTimers();
    }
  });
  it("orders and toggles pinned rooms in PartnerNetworkSection directory", async () => {
    const f = setup();
    Object.assign(f.controller.state, { connectionState: "connected" });
    const alpha = create(wire.PartnerNetworkRoomSchema, { ...room, id: "alpha", name: "Alpha Room" });
    const beta = create(wire.PartnerNetworkRoomSchema, { ...room, id: "beta", name: "Beta Room" });
    f.api.listPartnerNetwork.mockResolvedValue(create(wire.ListPartnerNetworkResponseSchema, { rooms: [alpha, beta] }));
    const view = await mount(<PartnerNetworkSection controller={f.controller} partners={[]} />);
    const names = () => [...view.element.querySelectorAll(".partner-group-directory-row strong")].map((node) => node.textContent);
    expect(names()).toEqual(["Alpha Room", "Beta Room"]);

    const pinBeta = view.element.querySelector<HTMLButtonElement>('button[aria-label="Pin Beta Room"]')!;
    expect(pinBeta).not.toBeNull();
    await act(async () => { pinBeta.click(); await settle(); });
    expect(names()).toEqual(["Beta Room", "Alpha Room"]);
    expect(view.element.querySelector('button[aria-label="Unpin Beta Room"]')?.getAttribute("aria-pressed")).toBe("true");
    const change = vi.fn(), showAll = vi.fn();
    const list = { ...DEFAULT_SIDEBAR_PARTNER_LIST, collapsed: true };
    await act(async () => view.root.render(<SidebarPartnerView.Provider value={list}>
      <PartnerNetworkNavigation controller={f.controller} onClose={vi.fn()}>
        <SidebarConversationList t={t} showAll={showAll} header={<SidebarPartnerHeader list={list} t={key => key} change={change} showAll={showAll} />} />
      </PartnerNetworkNavigation>
    </SidebarPartnerView.Provider>));
    expect(change).toHaveBeenCalledExactlyOnceWith({ ...list, collapsedAvatars: true });
  });
  it("binds automatic group assistant replies to the selected thread preference and opens local task history on Web", async () => {
    const f = setup();
    const group = create(wire.PartnerNetworkRoomSchema, { ...room, assistantId: "joko:group-assistant", assistantRevision: 4, replyInThread: true });
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: group },
      localTasks: [{ sessionId: "previous", current: false, title: "Previous project" }] }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    const click = async (label: string) => act(async () => { button(label).click(); await settle(); });
    expect(button("@Joko")).toBeTruthy();
    await fill(view.element.querySelector("textarea")!, "Summarize this"); await click("Send");
    expect(f.api.sendPartnerNetwork.mock.calls.at(-1)?.[0]).toMatchObject({ mentions: [], assistantRevision: 4, assistantReplyInThread: true });
    await fill(view.element.querySelector("textarea")!, "@Nova report"); await click("Send");
    expect(f.api.sendPartnerNetwork.mock.calls.at(-1)?.[0].assistantRevision).toBeUndefined();
    await click("Group settings"); await click("Previous task · Previous project");
    expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "previous" }, expect.anything());
  });

  it("saves only the owned companion model and group instructions and reuses a lost Web receipt", async () => {
    const f = setup(), c = wire.companionLabels("en");
    const group = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "joined",
      members: [room.members[0]!, { ...room.members[1]!, partnerId: "nova" }, { ...room.members[1]!, partnerId: "other", id: "guest", ownerId: "another" }] });
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
    let lost = true;
    const configure = vi.fn(async (request: wire.ConfigurePartnerNetworkCompanionRequest) => {
      if (request.replacement && lost) { lost = false; throw new Error("ack lost"); }
      return create(wire.ConfigurePartnerNetworkCompanionResponseSchema, {
        revision: request.replacement ? request.expectedRevision + 1n : 4n, settings: request.replacement ?? { systemPrompt: "Keep it short" },
        supportsModelSources: true, modelGroups: [{ groupId: "team", name: "Team reviewers" },
          { groupId: "remote", name: "Editors", sourceBackendIds: ["paired"], modelSourceKey: "remote-key" }], modelGroupRevision: 11n,
        modelSources: [{ backendId: "paired", executionDeviceId: "desktop", name: "Office", key: "original" }],
        projects: [{ key: "local-project", name: "App", directory: "/app" }],
        models: [{ name: "Team model", efforts: ["low", "high"], supportsFastMode: true,
          route: { backendId: "local", selection: { model: { modelId: "one", providerId: "provider" }, effortId: "low" } } },
          { name: "Team model", route: { backendId: "paired", selection: { model: { modelId: "one", providerId: "provider" } } } }] });
    });
    Object.assign(f.api, { configurePartnerNetworkCompanion: configure });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:joined:room" t={t} onOpenNavigation={() => {}} />);
    const click = async (label: string) => act(async () => { button(label).click(); await settle(); });
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    expect(Array.from(document.querySelectorAll("button")).filter(node => node.textContent === c.open)).toHaveLength(1);
    await click(c.open);
    const select = async (label: string, value: string) => act(async () => {
      const field = document.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
      field.value = value; field.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const input = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="' + c.prompt + '"]')!;
    expect(input.value).toBe("Keep it short");
    await select(c.project, "none"); await select(c.project, "local-project");
    await fill(input, "Only in this room"); await select(c.model, "0"); await select(c.effort, "high"); await select(c.speed, "true");
    await click(c.save); expect(document.body.textContent).toContain(c.failed);
    await click(c.save);
    expect(configure.mock.calls[1]![0]).toMatchObject({ roomId: "room", hostServerId: "authority", joinId: "joined", actorId: "partner", partnerId: "nova",
      accessRevision: 1n, expectedRevision: 4n, replacement: { systemPrompt: "Only in this room", projectMode: "project", projectKey: "local-project", modelOverride: { backendId: "local", selection: { effortId: "high", fastMode: true } } } });
    expect(configure.mock.calls[2]![0]).toEqual(configure.mock.calls[1]![0]); expect(document.body.textContent).toContain(c.saved);
    expect(document.body.textContent).toContain(c.device + " · Office · Team model");
    await select(c.model, "1"); await click(c.save);
    expect(configure.mock.calls[3]![0]).toMatchObject({ supportsModelSources: true, expectedRevision: 5n,
      replacement: { modelOverride: { backendId: "paired" }, executionDeviceId: "desktop", modelSourceKey: "original" } });
    await select(c.model, "group:team"); await click(c.save);
    expect(configure.mock.calls[4]![0]).toMatchObject({ expectedRevision: 6n, expectedModelGroupRevision: 11n,
      replacement: { taskModelGroupId: "team", executionDeviceId: "", modelSourceKey: "", systemPrompt: "Only in this room" } });
    expect(configure.mock.calls[4]![0].replacement?.modelOverride).toBeUndefined();
    expect(document.body.textContent).toContain(c.routedGroup + " · Editors · " + c.device + " · Office");
    await select(c.model, "group:remote"); await click(c.save);
    expect(configure.mock.calls[5]![0]).toMatchObject({ supportsGroupModelSources: true, expectedRevision: 7n, expectedModelGroupRevision: 11n,
      replacement: { taskModelGroupId: "remote", groupModelSourceKey: "remote-key", modelSourceKey: "", executionDeviceId: "" } });
    expect(document.body.textContent).toContain(c.saved);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalledWith(expect.objectContaining({ value: "Only in this room" }), expect.anything());
  });

  it("reviews the exact Home grant for an unconfirmed companion on the joined Web route", async () => {
    const f = setup(), group = create(wire.PartnerNetworkRoomSchema, { ...room, joinId: "joined",
      supportsGuestRequests: true, supportsGuestMemory: true,
      members: [room.members[0]!, { ...room.members[1]!, homeAuthorizationRequired: true, guestRequests: create(wire.PartnerNetworkGuestRequestsSchema, { allowGuestMemory: true }) }] });
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
    f.api.managePartnerNetwork.mockResolvedValue(create(wire.ManagePartnerNetworkResponseSchema, { room: group }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:joined:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const review = button("Confirm access on Home");
    await act(async () => review.click());
    expect(confirm).toHaveBeenCalledWith(wire.partnerNetworkMessages("en").reviewHomePrompt);
    expect(f.api.managePartnerNetwork).not.toHaveBeenCalledWith(expect.objectContaining({ action: "confirm-home-access" }), expect.anything());
    await act(async () => { review.click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ action: "confirm-home-access", joinId: "joined",
      roomId: "room", actorId: "partner", expectedRevision: 1n, value: "chat", guestRequests: group.members[1]!.guestRequests }), expect.anything());
  });

  it("exposes read-only-project guest access in settings with confirmation warning", async () => {
    const f = setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const select = [...dialog.querySelectorAll<HTMLSelectElement>("select")].find(el =>
      [...el.options].some(opt => opt.value === "read-only-project")
    )!;
    expect(select).toBeDefined();
    expect([...select.options].map(opt => opt.value)).toEqual(["none", "chat", "read-only-project", "tools"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "read-only-project");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();
    });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("read-only mode"));
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({
      action: "set-access", actorId: "partner", value: "read-only-project"
    }), expect.anything());
  });

  it("exposes auto guest access in settings when supported with confirmation warning", async () => {
    const f = setup();
    const group = create(wire.PartnerNetworkRoomSchema, { ...room, supportsAutoGuestAccess: true });
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
    f.api.managePartnerNetwork.mockResolvedValue(create(wire.ManagePartnerNetworkResponseSchema, { room: group }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const select = [...dialog.querySelectorAll<HTMLSelectElement>("select")].find(el =>
      [...el.options].some(opt => opt.value === "read-only-project")
    )!;
    expect([...select.options].map(opt => opt.value)).toEqual(["none", "chat", "read-only-project", "auto", "tools"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "auto");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await settle();
    });
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("auto permission mode"));
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({
      action: "set-access", actorId: "partner", value: "auto"
    }), expect.anything());
  });

  it("sets the companion's trusted member from its original Web group settings", async () => {
    const f = setup();
    const group = create(wire.PartnerNetworkRoomSchema, { ...room, supportsGuestRequests: true, supportsGuestMemory: true,
      members: [room.members[0]!, create(wire.PartnerNetworkActorSchema, { ...room.members[1]!,
        guestAccess: "chat", guestRequests: create(wire.PartnerNetworkGuestRequestsSchema, { trustedOnly: true }) }),
        create(wire.PartnerNetworkActorSchema, { id: "known-guest", kind: "human", state: "joined", name: "Alex" })] });
    f.api.getPartnerNetwork.mockResolvedValue(create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
    f.api.managePartnerNetwork.mockResolvedValue(create(wire.ManagePartnerNetworkResponseSchema, { room: group }));
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const labels = [...document.querySelectorAll<HTMLLabelElement>('[role="dialog"] label')];
    const allowMemory = labels.find(label => label.textContent === wire.partnerNetworkMessages("en").guestMemory)?.querySelector<HTMLInputElement>("input");
    expect(allowMemory?.checked).toBe(false);
    await act(async () => { allowMemory!.click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenLastCalledWith(expect.objectContaining({ action: "set-guest-requests", actorId: "partner",
      guestRequests: { trustedOnly: true, trustedMemberIds: [], allowGuestMemory: true } }), expect.anything());
    const alex = labels.find(label => label.textContent === "Alex");
    const choice = alex?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(choice?.checked).toBe(false);
    await act(async () => { choice!.click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room", expectedRevision: 1n,
      action: "set-guest-requests", actorId: "partner", guestRequests: { trustedOnly: true, trustedMemberIds: ["known-guest"] } }), expect.anything());
  });

  it("sets and resumes the guest reply limit from the companion's group settings", async () => {
    const f = setup(), copy = wire.partnerNetworkMessages("en");
    let group = create(wire.PartnerNetworkRoomSchema, { ...room, supportsGuestRequests: true, supportsIdleGuestReplyLimit: true });
    f.api.getPartnerNetwork.mockImplementation(async () => create(wire.GetPartnerNetworkResponseSchema, { snapshot: { room: group } }));
    f.api.managePartnerNetwork.mockImplementation(async request => {
      const actor = group.members[1]!;
      group = create(wire.PartnerNetworkRoomSchema, { ...group, revision: group.revision + 1n, members: [group.members[0]!,
        { ...actor, guestRequests: create(wire.PartnerNetworkGuestRequestsSchema, { ...actor.guestRequests, ...request.guestRequests, $typeName: undefined }),
          idleGuestRepliesPaused: request.guestRequests?.idleReplyLimit === 3 }] });
      return create(wire.ManagePartnerNetworkResponseSchema, { room: group });
    });
    const view = await mount(<PartnerNetworkPage controller={f.controller} route="network:host:room" t={t} onOpenNavigation={() => {}} />);
    await act(async () => { button("Group settings", view.element).click(); await settle(); });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const checkbox = [...dialog.querySelectorAll("label")].find(label => label.textContent === copy.limitIdleGuestReplies)!.querySelector("input")!;
    expect(checkbox.checked).toBe(false);
    await act(async () => { checkbox.click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenLastCalledWith(expect.objectContaining({ action: "set-guest-requests", actorId: "partner",
      guestRequests: { trustedOnly: false, trustedMemberIds: [], idleReplyLimitEnabled: true } }), expect.anything());
    const input = dialog.querySelector<HTMLInputElement>('input[type="number"]')!;
    expect(input.value).toBe("5");
    await fill(input, "51");
    expect(button(copy.saveIdleGuestReplyLimit, dialog).disabled).toBe(true);
    await fill(input, "3");
    await act(async () => { button(copy.saveIdleGuestReplyLimit, dialog).click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 2n,
      guestRequests: { trustedOnly: false, trustedMemberIds: [], idleReplyLimit: 3 } }), expect.anything());
    expect(dialog.querySelector('[role="status"]')?.textContent).toBe(copy.idleGuestRepliesPaused);
    await act(async () => { button(copy.resumeIdleGuestReplies, dialog).click(); await settle(); });
    expect(f.api.managePartnerNetwork).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 3n, actorId: "partner",
      action: "resume-idle-guest-replies" }), expect.anything());
    expect(dialog.querySelector('[role="status"]')).toBeNull();
  });
});

async function editNetworkDraftImage(parent: ParentNode, draw: boolean): Promise<void> {
  act(() => parent.querySelector<HTMLButtonElement>(".attachment-chip__content")!.click());
  const overlay = document.querySelector<HTMLElement>(".workspace-image-lightbox")!, image = overlay.querySelector<HTMLImageElement>(".workspace-image-lightbox__image-wrap img")!, wrap = image.parentElement!;
  Object.defineProperties(image, { naturalWidth: { value: 400 }, naturalHeight: { value: 300 } });
  image.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 } as DOMRect);
  overlay.setPointerCapture = () => {}; overlay.hasPointerCapture = () => false;
  act(() => { image.dispatchEvent(new Event("load")); button("workspace.imageAnnotate", overlay).click(); });
  if (draw) { for (const type of ["pointerdown", "pointerup"]) { const event = new Event(type, { bubbles: true }); Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "pen" }, button: { value: 0 }, clientX: { value: 100 }, clientY: { value: 100 } }); act(() => (type === "pointerdown" ? wrap : overlay).dispatchEvent(event)); } }
  else { expect(overlay.querySelectorAll(".workspace-image-lightbox__image-wrap g")).toHaveLength(1); act(() => button("workspace.imageUndoAnnotation", overlay).click()); }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => { button("Save", overlay).click(); });
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  } finally {
    vi.useRealTimers();
  }
  expect(document.querySelector(".workspace-image-lightbox")).toBeNull();
}
