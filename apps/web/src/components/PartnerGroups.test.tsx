// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { base64Encode } from "@bufbuild/protobuf/wire";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import * as wire from "@joko/contracts";
import { locks } from "node:worker_threads";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type PartnerProfileView } from "../model.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { PartnerGroupPage, PartnerGroupsNavigation, PartnerGroupsSection } from "./PartnerGroups.js";
import { PartnerNetworkNavigation } from "./PartnerNetwork.js";
import { DEFAULT_SIDEBAR_PARTNER_LIST } from "../sidebar-layout.js";
import { SidebarConversationList, SidebarPartnerHeader, SidebarPartnerView } from "./SidebarPartnerView.js";
import * as imageAttachments from "../image-attachment.js";
import * as partnerAvatar from "../partner-avatar.js";
import { sha256HexSync } from "../web-crypto.js";

const m = wire.partnerGroupMessages("en"), t = (key: string) => key;
let root: Root, host: HTMLDivElement;
const observers: IntersectionObserverCallback[] = [];
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); localStorage.clear(); observers.length = 0;
  vi.stubGlobal("IntersectionObserver", class { constructor(callback: IntersectionObserverCallback) { observers.push(callback); } observe() {} disconnect() {} });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); localStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function fixture(empty = false) {
  let group = create(wire.PartnerGroupSummarySchema, { id: "group-one", name: "Shared project", revision: { value: 1n }, unreadCount: 4n,
    replyMode: wire.PartnerGroupReplyMode.MENTIONED, speakingMode: wire.PartnerGroupSpeakingMode.AUTO,
    members: ["first", "second"].map(partnerId => ({ partnerId, name: "Alex", status: wire.PartnerGroupMemberStatus.ACTIVE })) });
  let changeSequence = 1n, groups = empty ? [] : [group], messages = [4n, 5n].map(sequence => create(wire.PartnerGroupMessageSchema, { id: `message-${sequence}`, sequence, kind: wire.PartnerGroupMessageKind.MESSAGE,
    authorKind: wire.PartnerGroupAuthorKind.PARTNER, authorPartnerId: "first", authorName: "Alex", content: `Reply ${sequence}` }));
  let plans: wire.PartnerGroupPlan[] = [];
  const receipts = new Map<string, wire.PartnerGroupMessage>();
  const api: wire.PartnerGroupApi = { ownerKey: "group-node-one", newRequestId: vi.fn(() => "group-request-original-0001"),
    list: vi.fn(async () => create(wire.ListPartnerGroupsResponseSchema, { revision: { value: changeSequence }, groups, changeSequence })),
    get: vi.fn(async (_id, before) => create(wire.GetPartnerGroupResponseSchema, { detail: { group, messages: before === undefined ? messages : [2n, 3n].map(sequence => ({ id: `message-${sequence}`, sequence, content: `Earlier ${sequence}` })),
      plans, hasMoreBefore: before === undefined, canContinue: true } })),
    readAvatar: vi.fn(),
    create: vi.fn(async (_revision, name, ids) => { group = { ...group, name, members: group.members.filter(item => ids.includes(item.partnerId)) }; groups = [group]; throw new Error("Creation response was lost"); }),
    lookup: vi.fn(async () => create(wire.GetPartnerGroupCreationResponseSchema, { group })), retire: vi.fn(),
    send: vi.fn(async (_group, input, requestId) => { const prior = receipts.get(requestId); if (prior) return prior;
      const message = create(wire.PartnerGroupMessageSchema, { id: `sent-${requestId}`, sequence: 6n, content: input.text, mentions: input.mentions, attachments: input.attachments, kind: wire.PartnerGroupMessageKind.MESSAGE, authorKind: wire.PartnerGroupAuthorKind.USER });
      messages.push(message); receipts.set(requestId, message); throw new Error("Send response was lost"); }),
    update: vi.fn(async (_group, patch) => { group = { ...group, name: patch.name ?? group.name }; groups = [group]; return group; }), members: vi.fn(), remove: vi.fn(async () => undefined),
    continue: vi.fn(async () => undefined), stop: vi.fn(async () => undefined), markRead: vi.fn(async () => undefined),
    planAction: vi.fn(async () => undefined), planEdit: vi.fn(async () => undefined), respond: vi.fn(async () => undefined), file: vi.fn(async () => create(wire.BlobRefSchema, { blobId: "handoff-blob", fileName: "result.txt", byteSize: 10n })),
    changes: vi.fn(async function* (_after, signal) { if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })); }) };
  const partners = group.members.map(member => ({ id: member.partnerId, displayName: member.name, avatar: "mint-crane", lifecycle: "active" } as PartnerProfileView));
  const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, snapshot: emptySnapshot(), effectiveLocale: "en", preferences: DEFAULT_UI_PREFERENCES,
    activeProfile: { id: "profile-one", serverId: "node-one", deviceId: "device-one", origin: "http://localhost:4318" }, route: { kind: "session", sessionId: "session-one" } },
    partnerGroupApi: vi.fn(() => api), listPartners: vi.fn(async () => ({ partners })), navigate: vi.fn(),
    uploadPartnerGroupFile: vi.fn(async (file: File) => create(wire.BlobRefSchema, { blobId: "uploaded-blob", fileName: file.name, mediaType: file.type, byteSize: BigInt(file.size), sha256Hex: "a".repeat(64) })),
    getArtifactUrl: vi.fn(async () => "blob:group-image"), releaseArtifactUrl: vi.fn(), downloadArtifact: vi.fn(async () => ({ status: "downloaded" })),
    openArtifactFile: vi.fn(async () => ({ status: "unavailable" })) } as unknown as AppController;
  return { api, controller, partners, group, setGroups: (value: wire.PartnerGroupSummary[]) => { groups = value; changeSequence++; },
    setMessages: (value: wire.PartnerGroupMessage[]) => { messages = value; }, setPlans: (value: wire.PartnerGroupPlan[]) => { plans = value; } };
}
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve(); }
function button(label: string, parent: ParentNode = host) { const found = [...parent.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === label || item.textContent === label); expect(found, label).toBeDefined(); return found!; }
async function input(element: HTMLInputElement | HTMLTextAreaElement, text: string) { await act(async () => { Object.getOwnPropertyDescriptor(element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(element, text); element.dispatchEvent(new Event("input", { bubbles: true })); }); }
it("hides group identity, history and the local draft after a denied page until access is restored", async () => {
  const f = fixture();
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  expect(host.textContent).toContain("Reply 5");
  await input(host.querySelector("textarea")!, "My draft");
  vi.mocked(f.api.get).mockRejectedValueOnce(Object.assign(new Error("Group access changed."), { code: 7 }));
  await act(async () => { button(m.older).click(); await settle(); });
  expect(host.textContent).toContain("Group access changed.");
  expect(host.textContent).not.toContain("Reply 5");
  expect(host.textContent).not.toContain(f.group.name);
  expect(host.textContent).not.toContain("Alex");
  expect(host.querySelector("textarea")).toBeNull();
  const fresh = Promise.withResolvers<wire.GetPartnerGroupResponse>();
  vi.mocked(f.api.get).mockReturnValueOnce(fresh.promise);
  await act(async () => { button(m.refresh).click(); await settle(); });
  expect(host.querySelector("textarea")).toBeNull();
  expect(host.textContent).not.toContain(f.group.name);
  await act(async () => {
    fresh.resolve(create(wire.GetPartnerGroupResponseSchema, { detail: { group: f.group } }));
    await settle();
  });
  expect(host.textContent).toContain(f.group.name);
  expect(host.querySelector("textarea")?.value).toBe("My draft");
  expect(f.api.markRead).not.toHaveBeenCalled();
  expect(f.api.send).not.toHaveBeenCalled();
});
it("keeps the original member order across missing, restored and deliberately matching portraits", async () => {
  const f = fixture();
  const show = (partners: PartnerProfileView[]) => act(async () => {
    root.render(<PartnerGroupsSection controller={f.controller} partners={partners} t={t} />);
    await settle();
  });
  const portraits = () => Array.from(host.querySelectorAll(".partner-group-avatars .partner-avatar"),
    node => node.className.split("partner-avatar--")[1]);
  await show([]);
  expect(portraits()).toEqual(["initial", "initial"]);
  expect(host.querySelector(".partner-group-avatars")?.textContent).toBe("AA");
  await show([{ ...f.partners[1]!, avatar: "peach" }, f.partners[0]!]);
  expect(portraits()).toEqual(["mint-crane", "peach"]);
  expect(host.querySelectorAll('.partner-group-avatars img[data-portrait="close"]')).toHaveLength(2);
  await show(f.partners);
  expect(portraits()).toEqual(["mint-crane", "mint-crane"]);
});

it("updates and resets the original group avatar from its mounted settings", async () => {
  const f = fixture(); f.group.supportsGroupAvatar = true;
  const jpeg = Uint8Array.of(255, 216, 255, 217), digest = sha256HexSync(jpeg);
  vi.spyOn(partnerAvatar, "preparePartnerPhoto").mockResolvedValue({ base64: base64Encode(jpeg) });
  vi.mocked(f.api.readAvatar).mockResolvedValue(jpeg);
  vi.mocked(f.api.update).mockImplementation(async (_group, { avatarSelection }) => {
    f.group.avatarSha256 = avatarSelection?.value?.case === "jpeg" ? digest : undefined;
    f.group.revision = create(wire.RevisionSchema, { value: f.group.revision!.value + 1n });
    return f.group;
  });
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  await act(async () => button(m.settings).click());
  const dialog = document.querySelector('[role="dialog"]')!;
  const picker = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { value: [new File([jpeg], "group.jpg", { type: "image/jpeg" })] });
  await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); await settle(); });
  await act(async () => { for (const callback of observers) callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver); await settle(); });
  expect(f.api.update).toHaveBeenCalledWith(expect.objectContaining({ id: f.group.id }), { avatarSelection: { value: { case: "jpeg", value: jpeg } } }, expect.any(AbortSignal));
  expect(f.api.readAvatar).toHaveBeenCalledWith(f.group.id, digest, expect.any(AbortSignal));
  expect(dialog.querySelector("img.partner-group-photo")?.getAttribute("src")).toBe(wire.partnerGroupAvatarUri(jpeg));
  await act(async () => { button(m.resetAvatar, dialog).click(); await settle(); });
  expect(f.api.update).toHaveBeenLastCalledWith(expect.objectContaining({ id: f.group.id }), { avatarSelection: { value: { case: "reset", value: true } } }, expect.any(AbortSignal));
  expect(dialog.querySelector("img.partner-group-photo")).toBeNull();
});
it("preserves mentions and literal paths beside public task and thread links in the user's own group message", async () => {
  const f = fixture(), openConversationLink = vi.fn(async () => {});
  const task = "joko://task/target?server=node-one&message=one";
  const thread = "joko://partner-group/network%3Ajoin%3Aroom?server=node-one&message=reply&sequence=17&thread=root";
  f.setMessages([create(wire.PartnerGroupMessageSchema, { id: "index", sequence: 6n, kind: wire.PartnerGroupMessageKind.MESSAGE,
    authorKind: wire.PartnerGroupAuthorKind.USER, content: "@Alex [Report](" + task + ") " + thread + "。 [Local](./notes.md)" })]);
  await act(async () => {
    root.render(<PartnerGroupPage controller={{ ...f.controller, openConversationLink }} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />);
    await settle();
  });
  const body = host.querySelector(".partner-group-user-bubble")!;
  expect(body.querySelector(".partner-group-mention")?.textContent).toBe("@Alex");
  expect(body.textContent).toContain("[Local](./notes.md)");
  expect(body.querySelectorAll(".timeline-reference-chip")).toHaveLength(2);
  await act(async () => { button("Report", body).click(); button(thread, body).click(); });
  expect(openConversationLink.mock.calls).toEqual([[task, false], [thread, false]]);
});

it("retains an authenticated text attachment preview through snapshots and retires it on connection replacement", async () => {
  const f = fixture();
  vi.mocked(f.controller.partnerGroupApi).mockImplementation(ownerKey => ({ ...f.api, ownerKey }));
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, blob: async () => ({
    size: 22, text: async () => "Group attachment bytes"
  }) } as Response)));
  f.setMessages([create(wire.PartnerGroupMessageSchema, {
    id: "attachment-message", sequence: 6n, kind: wire.PartnerGroupMessageKind.MESSAGE,
    authorKind: wire.PartnerGroupAuthorKind.USER, attachments: [{ id: "attachment-one", name: "notes.txt",
      category: wire.PartnerGroupAttachmentCategory.TEXT,
      blob: { blobId: "attachment-blob", fileName: "notes.txt", mediaType: "text/plain", byteSize: 22n } }]
  })]);
  const render = async (controller: AppController) => act(async () => {
    root.render(<PartnerGroupPage controller={controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />);
    await settle();
  });
  await render(f.controller);
  await act(async () => { button("workspace.preview: notes.txt").click(); await settle(); });
  expect(document.querySelector("[role='dialog'] pre")?.textContent).toBe("Group attachment bytes");

  const next = { ...f.controller, state: { ...f.controller.state, snapshot: { ...f.controller.state.snapshot } } };
  await render(next);
  expect(document.querySelector("[role='dialog'] pre")?.textContent).toBe("Group attachment bytes");
  expect(f.controller.getArtifactUrl).toHaveBeenCalledTimes(1);
  expect(f.controller.releaseArtifactUrl).not.toHaveBeenCalled();

  await render({ ...next, state: { ...next.state, connectionGeneration: 2 } });
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(f.controller.releaseArtifactUrl).toHaveBeenCalledExactlyOnceWith("attachment-blob");
});

it("identifies a node without group support and rechecks on explicit refresh", async () => {
  vi.useFakeTimers();
  const f = fixture();
  vi.mocked(f.api.list).mockRejectedValueOnce(Object.assign(new Error("[unimplemented] ListPartnerGroups"), { code: 12 }));
  await act(async () => { root.render(<PartnerGroupsNavigation controller={f.controller} t={t} onClose={() => undefined}><SidebarConversationList t={t} /></PartnerGroupsNavigation>); await settle(); });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(m.unsupported);
  expect(host.textContent).not.toContain("[unimplemented]");
  expect(button(m.create).disabled).toBe(true);
  await act(async () => { vi.advanceTimersByTime(4_000); await settle(); });
  expect(f.api.list).toHaveBeenCalledOnce();
  await act(async () => { button(m.refresh).click(); await settle(); });
  expect(f.api.list).toHaveBeenCalledTimes(2);
  expect(host.textContent).toContain(f.group.name);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("opens a group by Command-click on macOS and leaves plain activation in the current window", async () => {
  const f = fixture(), onClose = vi.fn(), openPartner = vi.fn().mockResolvedValue({ opened: true });
  vi.stubGlobal("jokoDesktop", { platform: "darwin", capabilities: ["session.windows"], sessionWindows: { openPartner } });
  await act(async () => {
    root.render(<PartnerGroupsNavigation controller={f.controller} t={t} onClose={onClose}>
      <SidebarConversationList t={t} />
    </PartnerGroupsNavigation>);
    await settle();
  });
  const row = host.querySelector<HTMLButtonElement>(".partner-group-directory-row")!;
  await act(async () => { row.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })); });
  expect(openPartner).toHaveBeenCalledExactlyOnceWith({ kind: "group", profileId: "profile-one",
    serverId: "node-one", conversationId: f.group.id });
  await act(async () => {
    expect(row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }))).toBe(false);
  });
  const open = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  expect(open).toBe(document.activeElement);
  expect(open.querySelector("kbd")?.textContent).toBeTruthy();
  await act(async () => open.click());
  expect(openPartner).toHaveBeenCalledTimes(2);
  expect(openPartner.mock.calls[1]).toEqual(openPartner.mock.calls[0]);
  expect(document.activeElement).toBe(row);
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(f.controller.navigate).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => row.click());
  expect(f.controller.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "partners", groupId: f.group.id });
  expect(onClose).toHaveBeenCalledOnce();
});

it("opens settings for the original group from navigation and consumes the settings route on close", async () => {
  const f = fixture(), onClose = vi.fn(), groupId = f.group.id;
  await act(async () => {
    root.render(<PartnerGroupsNavigation controller={f.controller} t={t} onClose={onClose}>
      <SidebarConversationList t={t} />
    </PartnerGroupsNavigation>);
    await settle();
  });
  const row = host.querySelector<HTMLButtonElement>(".partner-group-directory-row")!;
  await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
  await act(async () => button(m.settings, document.querySelector('[role="menu"]')!).click());
  const route = { kind: "partners", groupId, groupSettings: true } as const;
  expect(f.controller.navigate).toHaveBeenCalledExactlyOnceWith(route);
  expect(onClose).toHaveBeenCalledOnce();
  Object.assign(f.controller.state, { route });
  await act(async () => {
    root.render(<PartnerGroupPage controller={f.controller} groupId={groupId} t={t} onOpenNavigation={vi.fn()} />);
    await settle();
  });
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain(m.settings);
  await act(async () => button(m.cancel, dialog).click());
  expect(f.controller.navigate).toHaveBeenLastCalledWith({ kind: "partners", groupId }, { replace: true });
  expect(f.api.update).not.toHaveBeenCalled();
});

it("pins a group from the browser menu and retires the menu on a connection change", async () => {
  vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: locks } }));
  const f = fixture();
  const render = () => act(async () => {
    root.render(<PartnerGroupsNavigation controller={f.controller} t={t} onClose={vi.fn()}>
      <SidebarConversationList t={t} />
    </PartnerGroupsNavigation>);
    await settle();
  });
  await render();
  const row = host.querySelector<HTMLButtonElement>(".partner-group-directory-row")!;
  await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
  const pin = document.querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  expect(pin.textContent).toBe("Pin Shared project");
  await act(async () => {
    pin.click();
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Unpin Shared project"]')).not.toBeNull());
  });
  await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true })); });
  expect(document.querySelector('[role="menuitem"]')?.textContent).toBe("Unpin Shared project");
  Object.assign(f.controller.state, { connectionState: "offline" });
  await render();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  expect(f.controller.navigate).not.toHaveBeenCalled();
});

it("hides only the selected local group on this device and restores it without dropping its pin or hiding another membership", async () => {
  vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: locks } }));
  const f = fixture();
  const peer = create(wire.PartnerNetworkRoomSchema, { id: f.group.id, name: "Original membership", hostServerId: "authority",
    state: "active", availability: "available", joinId: "first", updatedAtMs: 2000n, unreadCount: 2n });
  const other = create(wire.PartnerNetworkRoomSchema, { ...peer, name: "Other membership", joinId: "second" });
  const network = { listPartnerNetwork: vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [peer, other] })),
    managePartnerNetwork: vi.fn() };
  const controller = { ...f.controller, partnerNetwork: network } as unknown as AppController;
  Object.assign(controller.state, { route: { kind: "partners", groupId: f.group.id } });
  const render = () => act(async () => {
    root.render(<PartnerGroupsNavigation controller={controller} t={t} onClose={vi.fn()}>
      <PartnerNetworkNavigation controller={controller} onClose={vi.fn()}>
        <SidebarConversationList t={(key, values) => translate("en", key, values)} />
      </PartnerNetworkNavigation>
    </PartnerGroupsNavigation>);
    await settle();
  });
  const row = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".partner-group-directory-row")]
    .find(button => button.querySelector("strong")?.textContent === name);
  const hide = async (name: string) => {
    await act(async () => { row(name)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    const action = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === "Hide on this device");
    await act(async () => { action!.click(); await settle(); });
    expect(row(name)).toBeUndefined();
  };
  await render();
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Pin Shared project"]')!.click(); await settle(); });
  await hide(f.group.name);
  expect(controller.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "partners" });
  expect(row(peer.name)).toBeDefined();
  await hide(peer.name);
  expect(row(other.name)).toBeDefined();
  expect(controller.navigate).toHaveBeenCalledTimes(1);
  const key = Object.keys(localStorage).find(value => value.startsWith("joko.hidden-groups.v1:"))!;
  const stored = localStorage.getItem(key)!;
  expect(JSON.parse(stored)).toEqual(["group:" + f.group.id, JSON.stringify(["authority", peer.id, "first"])]);
  const hidden = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Groups hidden on this device");
  await act(async () => hidden()!.click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(peer.name);
  Object.assign(controller.state, { activeProfile: { ...controller.state.activeProfile!, deviceId: "device-two" } });
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(row(f.group.name)).toBeDefined();
  expect(row(peer.name)).toBeDefined();
  expect(hidden()).toBeUndefined();
  Object.assign(controller.state, { activeProfile: { ...controller.state.activeProfile!, deviceId: "device-one" } });
  await render();
  expect(row(f.group.name)).toBeUndefined();
  await act(async () => hidden()!.click());
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[aria-label="Show Shared project on this device"]')!.click();
    await settle();
  });
  expect(row(f.group.name)).toBeDefined();
  expect(host.querySelector('[aria-label="Unpin Shared project"]')).not.toBeNull();
  expect(row(peer.name)).toBeUndefined();
  await act(async () => {
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
  expect(row(peer.name)).toBeDefined();
  expect(hidden()).toBeUndefined();
  expect(network.managePartnerNetwork).not.toHaveBeenCalled();
  expect(f.api.remove).not.toHaveBeenCalled();
});

it("enables collapsed avatars once for a current group pin and respects an explicit opt-out", async () => {
  const f = fixture();
  vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: locks } }));
  const change = vi.fn(), showAll = vi.fn();
  const render = (owner: string, optOut = false) => act(async () => {
    const list = { ...DEFAULT_SIDEBAR_PARTNER_LIST, compact: true, ...(optOut ? { collapsedAvatars: false } : {}) };
    root.render(<SidebarPartnerView.Provider key={owner} value={list}>
      <PartnerGroupsNavigation controller={f.controller} t={t} onClose={vi.fn()}>
        <SidebarConversationList t={t} showAll={showAll} header={<SidebarPartnerHeader list={list} t={t} change={change} showAll={showAll} />} />
      </PartnerGroupsNavigation>
    </SidebarPartnerView.Provider>);
  });
  await render("original");
  expect(change).not.toHaveBeenCalled();
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[aria-label="Pin Shared project"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Unpin Shared project"]')).not.toBeNull());
  });
  expect(change).toHaveBeenCalledExactlyOnceWith({ ...DEFAULT_SIDEBAR_PARTNER_LIST, compact: true, collapsedAvatars: true });
  change.mockClear();
  await render("reopened", true);
  expect(host.querySelector('[aria-label="Unpin Shared project"]')).not.toBeNull();
  expect(change).not.toHaveBeenCalled();
  await render("unset");
  expect(change).toHaveBeenCalledOnce();
});

it("combines original group and Partner rows by pin time and activity with one preview and overflow", async () => {
  vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: locks } }));
  const f = fixture();
  f.setGroups([create(wire.PartnerGroupSummarySchema, { ...f.group, updatedAt: timestampFromMs(2000) })]);
  const peer = create(wire.PartnerNetworkRoomSchema, { id: f.group.id, name: "Peer group", hostServerId: "authority",
    state: "active", availability: "available", updatedAtMs: 3000n, unreadCount: 2n, notifications: { mode: "all", mentioned: true } });
  const listPartnerNetwork = vi.fn(async () => create(wire.ListPartnerNetworkResponseSchema, { rooms: [peer] }));
  const pinnedAt = 9000;
  const source = { key: "peer", profileId: "peer", name: "Other computer", epoch: 1, status: "online",
    rows: [{ id: "pinned", lifecycle: "active", initializationState: "ready", pinnedAt }] };
  const controller = { ...f.controller, partnerNetwork: { listPartnerNetwork }, state: { ...f.controller.state,
    partnerSources: [source, { ...source, key: "revoked", status: "accessDenied", rows: [{ ...source.rows[0], pinnedAt: 20000 }] }]
  } } as unknown as AppController;
  const partners = ["Pinned", "Recent", "Quiet", "Selected"].map((name, i) => ({
    name, key: name, pinnedAt: i === 0 ? pinnedAt : undefined, activityAt: [3, 4000, 600, 1][i]!, active: i === 3,
    attention: i === 2 ? "Waiting for a decision" : undefined,
    node: <button className="partner-group-directory-row"><strong>{name}</strong></button>
  }));
  const showAll = vi.fn(), toggle = { label: "More", click: vi.fn() };
  const render = (icons: boolean, unfolded: boolean) => act(async () => {
    root.render(<SidebarPartnerView.Provider value={{ ...DEFAULT_SIDEBAR_PARTNER_LIST, icons }}>
      <PartnerGroupsNavigation controller={controller} t={t} onClose={vi.fn()}>
        <PartnerNetworkNavigation controller={controller} onClose={vi.fn()}>
          <SidebarConversationList t={t} partners={partners} showAll={showAll} toggle={toggle} unfolded={unfolded} />
        </PartnerNetworkNavigation>
      </PartnerGroupsNavigation>
    </SidebarPartnerView.Provider>);
  });
  const names = () => [...host.querySelectorAll(".partner-group-directory-row strong")].map(node => node.textContent);
  await render(false, false);
  expect(names()).toEqual(["Pinned", "Recent", "Peer group", "Shared project", "Selected"]);
  await act(async () => host.querySelector<HTMLButtonElement>(".session-list-show-all")!.click());
  expect(toggle.click).toHaveBeenCalledOnce();
  await render(false, true);
  expect(names()).toEqual(["Pinned", "Recent", "Peer group", "Shared project", "Quiet", "Selected"]);

  const pressPin = (name: string) => act(async () => {
    host.querySelector<HTMLButtonElement>(`[aria-label="Pin ${name}"]`)!.click();
    await vi.waitFor(() => expect(host.querySelector(`[aria-label="Unpin ${name}"]`)).not.toBeNull());
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(2001);
  await pressPin("Shared project");
  expect(names().slice(0, 3)).toEqual(["Shared project", "Pinned", "Recent"]);
  await pressPin("Peer group");
  clock.mockRestore();
  expect(names().slice(0, 3)).toEqual(["Peer group", "Shared project", "Pinned"]);
  const storage = Object.keys(localStorage).find(key => key.startsWith("joko.group-pins.v1:"))!;
  expect(JSON.parse(localStorage.getItem(storage)!).map(([, at]: [string, number]) => at)).toEqual([9001, 9002]);
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[aria-label="Unpin Peer group"]')!.click();
    await vi.waitFor(() => expect(host.querySelector('[aria-label="Pin Peer group"]')).not.toBeNull());
  });
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    constructor(measure: () => void) { resize = measure; }
    observe() {} disconnect() {}
  });
  const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(165);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
    return new DOMRect(0, 0, this.classList.contains("partner-group-pin-row") ? 70 : 40, 36);
  });
  await render(true, false);
  expect(names()).toEqual(["Shared project", "Selected"]);
  expect(host.querySelectorAll(".partner-group-overflow")).toHaveLength(1);
  const more = host.querySelector<HTMLButtonElement>(".partner-group-overflow")!;
  expect(more.textContent).toBe("+4");
  expect(more.title).toContain("Pinned · Recent · Peer group · Quiet");
  expect(more.querySelector(".partner-group-mention")).not.toBeNull();
  expect(more.title).toContain("Waiting for a decision");
  await act(async () => { width.mockReturnValue(70); resize(); });
  expect(names()).toEqual([]);
  expect(more.textContent).toBe("+6");
  await act(async () => { width.mockReturnValue(500); resize(); });
  expect(names()).toEqual(["Shared project", "Pinned", "Recent", "Peer group", "Quiet", "Selected"]);
  expect(host.querySelector(".partner-group-overflow")).toBeNull();
  await act(async () => { width.mockReturnValue(165); resize(); });
  await act(async () => host.querySelector<HTMLButtonElement>(".partner-group-overflow")!.click());
  expect(showAll).toHaveBeenCalledOnce();
  expect(f.api.list).toHaveBeenCalledTimes(1);
  expect(listPartnerNetwork).toHaveBeenCalledTimes(1);
});

it("keeps Partner reply previews in the compact group list, totals ordinary replies once when collapsed and opens the original avatar", async () => {
  const f = fixture();
  f.setGroups([create(wire.PartnerGroupSummarySchema, { ...f.group,
    lastMessage: create(wire.PartnerGroupPreviewSchema, { content: "Reply in the group" }) }),
    create(wire.PartnerGroupSummarySchema, { ...f.group, id: "quiet", name: "Quiet group", unreadCount: 0n })]);
  const expand = vi.fn();
  const render = async (collapsed: boolean, collapsedAvatars = false) => act(async () => {
    const list = { ...DEFAULT_SIDEBAR_PARTNER_LIST, compact: true, collapsed, collapsedAvatars };
    root.render(<SidebarPartnerView.Provider value={list}>
      <PartnerGroupsNavigation controller={f.controller} t={t} onClose={() => undefined}>
        <SidebarConversationList t={t} showAll={expand} header={<SidebarPartnerHeader list={list} change={vi.fn()} t={t} showAll={expand} />} />
      </PartnerGroupsNavigation>
    </SidebarPartnerView.Provider>);
    await settle();
  });
  await render(false);
  expect(host.querySelector(".partner-compact small")?.textContent).toBe("Reply in the group");
  expect(host.querySelector(".partner-compact .partner-group-count")?.textContent).toBe("4");
  await render(true);
  expect(host.textContent).not.toContain("Quiet group");
  expect(host.querySelector(".partner-group-directory-row")).toBeNull();
  expect(host.querySelector(".partner-group-total")?.textContent).toBe("4");
  await act(async () => host.querySelector<HTMLButtonElement>(".partner-group-total")!.click());
  expect(expand).toHaveBeenCalledOnce();
  await render(true, true);
  expect(host.querySelectorAll(".partner-strip .partner-group-directory-row")).toHaveLength(2);
  expect(host.querySelector(".partner-strip .partner-group-count, .partner-strip .partner-group-unread")).toBeNull();
  expect(host.querySelector(".partner-group-total")?.textContent).toBe("4");
  await act(async () => host.querySelector<HTMLButtonElement>('.partner-group-directory-row[title="Quiet group"]')!.click());
  expect(f.controller.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "partners", groupId: "quiet" });
});

it("keeps the ordinary task navigation current from an empty directory and retires finite reads when hidden", async () => {
  vi.useFakeTimers(); const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const f = fixture(true);
  await act(async () => { root.render(<PartnerGroupsNavigation controller={f.controller} t={t} onClose={() => undefined}><SidebarConversationList t={t} /></PartnerGroupsNavigation>); await settle(); });
  expect(host.querySelector(".partner-group-directory-row")).toBeNull(); expect(f.api.changes).not.toHaveBeenCalled(); expect(f.api.list).toHaveBeenCalledTimes(1);
  let finish: ((value: wire.ListPartnerGroupsResponse) => void) | undefined, readSignal: AbortSignal | undefined;
  vi.mocked(f.api.list).mockImplementationOnce(signal => { readSignal = signal; return new Promise(resolve => { finish = resolve; }); });
  await act(async () => { vi.advanceTimersByTime(1_000); await settle(); }); expect(f.api.list).toHaveBeenCalledTimes(2);
  await act(async () => { vi.advanceTimersByTime(2_000); await settle(); }); expect(f.api.list).toHaveBeenCalledTimes(2);
  await act(async () => { visibility.mockReturnValue("hidden"); document.dispatchEvent(new Event("visibilitychange")); await settle(); });
  expect(readSignal?.aborted).toBe(true);
  await act(async () => { finish!(create(wire.ListPartnerGroupsResponseSchema, { revision: { value: 99n }, groups: [f.group], changeSequence: 99n })); await settle(); });
  expect(host.querySelector(".partner-group-directory-row")).toBeNull();
  f.setGroups([f.group]);
  await act(async () => { visibility.mockReturnValue("visible"); document.dispatchEvent(new Event("visibilitychange")); await settle(); });
  expect(host.querySelector(".partner-group-directory-row")?.textContent).toContain("Shared project"); expect(f.api.list).toHaveBeenCalledTimes(3);
  await act(async () => { window.dispatchEvent(new Event("pagehide")); vi.advanceTimersByTime(10_000); await settle(); });
  expect(f.api.list).toHaveBeenCalledTimes(3); expect(f.api.changes).not.toHaveBeenCalled();
});
it("keeps a persisted unknown creation in the actual StrictMode dialog until its authenticated receipt is recovered", async () => {
  const f = fixture(true); await act(async () => { root.render(<StrictMode><PartnerGroupsSection controller={f.controller} partners={f.partners} t={t} /></StrictMode>); await settle(); });
  await act(async () => button(m.create).click()); const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await input(dialog.querySelector("input")!, "Shared project"); expect(button(m.create, dialog).disabled).toBe(true);
  await act(async () => { const members = dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'); members[0]!.click(); members[1]!.click(); });
  await act(async () => { button(m.create, dialog).click(); await settle(); }); expect(f.api.create).toHaveBeenCalledTimes(1); expect(localStorage.length).toBe(1);
  expect(dialog.textContent).toContain(m.pendingCreate); expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true);
  await act(async () => { button(m.checkCreate, dialog).click(); await settle(); }); expect(f.controller.navigate).toHaveBeenCalledWith({ kind: "partners", groupId: f.group.id }); expect(localStorage.length).toBe(0);
});
it("keeps editable image vectors on the same original and reuses the burned upload for an unknown group send", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = fixture(), file = new File(["original"], "photo.jpg", { type: "image/jpeg" });
  vi.mocked(f.api.newRequestId).mockReturnValueOnce("original-image-send").mockReturnValueOnce("unexpected-replacement");
  Object.defineProperties(URL, { createObjectURL: { configurable: true, value: () => "blob:group-original" }, revokeObjectURL: { configurable: true, value: () => {} } });
  const materialize = vi.spyOn(imageAttachments, "materializeImageAttachment").mockResolvedValue(new File(["burned"], "photo.png", { type: "image/png" }));
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { value: [file] }); await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  await editGroupDraftImage(true); await editGroupDraftImage(false); await editGroupDraftImage(true);
  expect(materialize).not.toHaveBeenCalled(); expect(f.controller.uploadPartnerGroupFile).not.toHaveBeenCalled();
  await act(async () => { button(m.send).click(); await settle(); });
  const original = vi.mocked(f.api.send).mock.calls[0]!;
  expect(original[1].attachments).toEqual([expect.objectContaining({ name: "photo.png", annotated: true })]);
  expect(materialize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ file, kind: "image", annotationStrokes: [expect.objectContaining({ points: expect.any(Array) })] }), expect.any(AbortSignal));
  await editGroupDraftImage();
  await act(async () => { button(m.send).click(); await settle(); });
  expect(materialize).toHaveBeenCalledOnce(); expect(f.controller.uploadPartnerGroupFile).toHaveBeenCalledOnce();
  expect(vi.mocked(f.api.send).mock.calls[1]![2]).toBe(original[2]);
  expect(f.api.newRequestId).toHaveBeenCalledOnce();
  expect(vi.mocked(f.api.send).mock.calls[1]![1].attachments).toEqual(original[1].attachments);
});

it.each(["Alex", "all", "小满"])("sends only the newly picked %s after erasing a namesake and reconnecting", async name => {
  const f = fixture();
  const render = () => act(async () => {
    root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />);
    await settle();
  });
  f.group.members[0]!.name = name;
  f.group.members[1]!.name = "Reviewer";
  await render();
  const editor = host.querySelector("textarea")!;
  const pick = async () => {
    const choices = host.querySelectorAll<HTMLButtonElement>(".partner-group-mention-picker button");
    // The broadcast option precedes the one matching member for "all".
    expect(choices).toHaveLength(name === "all" ? 2 : 1);
    await act(async () => choices[choices.length - 1]!.click());
  };
  await input(editor, name === "小满" ? "@xm" : `@${name}`); await pick();
  await input(editor, "");
  await input(editor, "draft ");
  Object.assign(f.controller.state, { connectionState: "reconnecting" });
  await render();
  f.group.members[0]!.name = "Writer";
  f.group.members[1]!.name = name;
  vi.mocked(f.controller.partnerGroupApi).mockReturnValue({ ...f.api, ownerKey: "reconnected" });
  Object.assign(f.controller.state, { connectionState: "connected", connectionGeneration: 2 });
  await render();
  expect(editor.value).toBe("draft ");
  await input(editor, name === "小满" ? "draft @xiaoman" : `draft @${name}`); await pick();
  await act(async () => { button(m.send).click(); await settle(); });
  expect(f.api.send).toHaveBeenCalledOnce();
  expect(vi.mocked(f.api.send).mock.calls[0]![1]).toMatchObject({
    text: `draft @${name} `, mentions: { all: false, partnerIds: ["second"] }
  });
});

it("selects just the visible slices across two authors and retains a quote-only send through a lost local receipt", async () => {
  const f = fixture();
  f.setMessages(["skip @all", "keep end"].map((content, i) => create(wire.PartnerGroupMessageSchema, {
    id: "excerpt-" + i, sequence: BigInt(i + 4), content, authorKind: wire.PartnerGroupAuthorKind.PARTNER,
    authorName: i ? "Bo" : "Ann", kind: wire.PartnerGroupMessageKind.MESSAGE
  })));
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  const selected = document.getSelection()!;
  const text = (author: string) => document.createTreeWalker(host.querySelector('[data-group-quote-author="' + author + '"]')!, NodeFilter.SHOW_TEXT).nextNode()!;
  const range = document.createRange();
  range.setStart(text("Ann"), 5); range.setEnd(text("Bo"), 4);
  await act(async () => { selected.removeAllRanges(); selected.addRange(range); document.dispatchEvent(new Event("selectionchange")); });
  await act(async () => button("Quote selection").click());
  const quotes = () => [...host.querySelectorAll(".partner-group-composer .group-excerpts blockquote")].map(el => el.textContent);
  expect(quotes()).toEqual(["@all", "keep"]);
  await act(async () => { button(m.send).click(); await settle(); });
  expect(quotes()).toEqual(["@all", "keep"]);
  await act(async () => { button(m.send).click(); await settle(); });
  const calls = vi.mocked(f.api.send).mock.calls;
  expect(calls).toHaveLength(2); expect(calls[0]![2]).toBe(calls[1]![2]);
  expect(calls[1]![1].mentions).toEqual({ all: false, partnerIds: [] });
  expect(wire.parseGroupQuotes(calls[1]![1].text!)).toEqual({ body: "", quotes: [{ author: "Ann", text: "@all" }, { author: "Bo", text: "keep" }] });
  expect(quotes()).toEqual([]);
});

it("preserves the picked member and uploaded attachment across a lost send response without duplicate intent", async () => {
  const f = fixture(); await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  const editor = host.querySelector("textarea")!; await input(editor, "@"); const choices = host.querySelectorAll<HTMLButtonElement>(".partner-group-mention-picker button");
  await act(async () => choices[2]!.click()); expect(editor.value).toBe("@Alex ");
  const file = new File(["source"], "notes.txt", { type: "text/plain" }), picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { value: [file] }); await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  await act(async () => { button(m.send).click(); await settle(); }); expect(editor.value).toBe("@Alex ");
  Object.assign(f.controller.state, { connectionState: "reconnecting" });
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  expect(host.querySelector("textarea")!.value).toBe("@Alex "); expect(button(m.send).disabled).toBe(true);
  vi.mocked(f.controller.partnerGroupApi).mockReturnValue({ ...f.api, ownerKey: "group-node-reconnected" });
  Object.assign(f.controller.state, { connectionState: "connected", connectionGeneration: 2 });
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  await act(async () => { button(m.send).click(); await settle(); });
  expect(f.controller.uploadPartnerGroupFile).toHaveBeenCalledTimes(1); expect(f.api.send).toHaveBeenCalledTimes(2);
  const send = vi.mocked(f.api.send).mock.calls; expect(send[0]![2]).toBe(send[1]![2]); expect(send[1]![1].mentions).toEqual({ all: false, partnerIds: ["second"] }); expect(send[1]![1].attachments).toHaveLength(1); expect(editor.value).toBe("");
});

async function editGroupDraftImage(draw?: boolean): Promise<void> {
  act(() => host.querySelector<HTMLButtonElement>(".attachment-chip__content")!.click());
  const overlay = document.querySelector<HTMLElement>(".workspace-image-lightbox")!, image = overlay.querySelector<HTMLImageElement>(".workspace-image-lightbox__image-wrap img")!, wrap = image.parentElement!;
  Object.defineProperties(image, { naturalWidth: { value: 400 }, naturalHeight: { value: 300 } });
  image.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300 } as DOMRect);
  overlay.setPointerCapture = () => {}; overlay.hasPointerCapture = () => false;
  act(() => { image.dispatchEvent(new Event("load")); button("workspace.imageAnnotate", overlay).click(); });
  if (draw) { for (const type of ["pointerdown", "pointerup"]) { const event = new Event(type, { bubbles: true }); Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "pen" }, button: { value: 0 }, clientX: { value: 100 }, clientY: { value: 100 } }); act(() => (type === "pointerdown" ? wrap : overlay).dispatchEvent(event)); } }
  else if (draw === false) { expect(overlay.querySelectorAll(".workspace-image-lightbox__image-wrap g")).toHaveLength(1); act(() => button("workspace.imageUndoAnnotation", overlay).click()); }
  await act(async () => button("Save", overlay).click());
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  expect(document.querySelector(".workspace-image-lightbox")).toBeNull();
}
it("keeps the original group unread while its document is blurred or a modal covers the timeline", async () => {
  const f = fixture();
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); });
  const report = observers.at(-1)!;
  const entry = (intersectionRatio: number) => ({ target: host.querySelector(".partner-group-last")!, isIntersecting: true, intersectionRatio }) as IntersectionObserverEntry;
  await act(async () => report([entry(1)], {} as IntersectionObserver));
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => button(m.settings).click());
  focus.mockReturnValue(true);
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    report([entry(1)], {} as IntersectionObserver);
    await settle();
  });
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => report([entry(0.1)], {} as IntersectionObserver));
  await act(async () => { button(m.cancel, document.querySelector('[role="dialog"]')!).click(); await settle(); });
  expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => observers.at(-1)!([entry(1)], {} as IntersectionObserver));
  expect(f.api.markRead).toHaveBeenCalledExactlyOnceWith(f.group.id, 5n, expect.any(AbortSignal));
});

it("acknowledges only observed messages and exposes plan retry, reassignment, continuation and authenticated handoff actions", async () => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const f = fixture(), plan = create(wire.PartnerGroupPlanSchema, { id: "plan-one", groupId: f.group.id, revision: { value: 2n }, status: wire.PartnerGroupPlanStatus.WAITING, currentStep: 0,
    organizerName: "Alex", steps: [{ position: 0, partnerId: "first", partnerName: "Alex", task: "Create result", status: wire.PartnerGroupStepStatus.FAILED }, { position: 1, partnerId: "second", partnerName: "Alex", task: "Review result", status: wire.PartnerGroupStepStatus.PENDING }] });
  f.setPlans([plan]); f.setMessages([create(wire.PartnerGroupMessageSchema, { id: "plan-message", sequence: 4n, kind: wire.PartnerGroupMessageKind.PLAN, planId: plan.id }),
    create(wire.PartnerGroupMessageSchema, { id: "handoff-message", sequence: 5n, kind: wire.PartnerGroupMessageKind.MESSAGE, authorKind: wire.PartnerGroupAuthorKind.PARTNER, content: "Ready", files: ["result.txt"] })]);
  await act(async () => { root.render(<PartnerGroupPage controller={f.controller} groupId={f.group.id} t={t} onOpenNavigation={() => undefined} />); await settle(); }); expect(f.api.markRead).not.toHaveBeenCalled();
  await act(async () => { observers.at(-1)!([{ target: host.querySelector(".partner-group-last")!, isIntersecting: true, intersectionRatio: 1 }] as IntersectionObserverEntry[], {} as IntersectionObserver); await settle(); }); expect(f.api.markRead).toHaveBeenCalledWith(f.group.id, 5n, expect.any(AbortSignal));
  await act(async () => button(`${m.reassign} 1`).click());
  await act(async () => { document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[1]!.click(); await settle(); }); expect(f.api.planEdit).toHaveBeenCalledWith(f.group.id, expect.objectContaining({ id: plan.id }), 0, wire.PartnerGroupPlanEditAction.REASSIGN, "second", expect.any(AbortSignal));
  await act(async () => { button(m.retry).click(); await settle(); }); expect(f.api.planAction).toHaveBeenCalledWith(f.group.id, expect.objectContaining({ id: plan.id }), wire.PartnerGroupPlanAction.RETRY, expect.any(AbortSignal));
  await act(async () => { button(m.continue).click(); await settle(); }); expect(f.api.continue).toHaveBeenCalledWith(f.group.id, expect.any(AbortSignal));
  await act(async () => { button("result.txt").click(); await settle(); }); expect(f.api.file).toHaveBeenCalledWith(f.group.id, "handoff-message", "result.txt", expect.any(AbortSignal)); expect(f.controller.downloadArtifact).toHaveBeenCalledWith("handoff-blob", "result.txt", expect.any(Object));
});
