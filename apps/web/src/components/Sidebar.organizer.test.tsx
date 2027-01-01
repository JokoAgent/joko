// @vitest-environment jsdom

import { act, createRef } from "react";
import { locks } from "node:worker_threads";
import { createRoot, type Root } from "react-dom/client";
import Sortable, { type SortableEvent } from "sortablejs";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { ListPartnerGroupsResponseSchema, PartnerNetworkRoomSchema } from "@joko/contracts";
import { GetPartnerGlanceResponseSchema, PartnerGlanceRowSchema, PartnerTaskGroupSchema, ReadPartnerChannelResponseSchema } from "@joko/contracts";

import type { AppController } from "../controller.js";
import { DEFAULT_UI_PREFERENCES } from "../local-state.js";
import { translate } from "../i18n.js";
import { machineCacheFromSnapshot, remoteMachineProfileKey } from "../machine-federation.js";
import { emptySnapshot, type ExtensionCatalogEntryView, type ScheduleView, type SessionTitleSuggestionView, type SessionView } from "../model.js";
import { savedConnectionProfileKey } from "../connection-owner.js";
import { partnerSourceKey } from "../partner-sources.js";
import { DEFAULT_SIDEBAR_OWNER_LAYOUT, DEFAULT_SIDEBAR_PARTNER_LIST, SIDEBAR_DIALOGUE_FILTER_ID, withSidebarOwnerLayout,
  type SidebarDisplayPreferences, type SidebarOwnerLayout } from "../sidebar-layout.js";
import { CONVERSATION_HYBRID_DEBOUNCE_MS, CONVERSATION_KEYWORD_DEBOUNCE_MS, Sidebar, type SidebarProps, visibleSidebarSessionIds, sessionsForSidebarStatus } from "./Sidebar.js";
import { SIDEBAR_HOVER_CARD_CLOSE_DELAY_MS, SIDEBAR_HOVER_CARD_OPEN_DELAY_MS } from "./SidebarHoverCard.js";
import type { Translator } from "./types.js";

const roots: Root[] = [];

beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  window.localStorage.clear();
  document.documentElement.removeAttribute("style");
  Reflect.deleteProperty(window, "jokoDesktop");
  vi.useRealTimers();
});

describe("Sidebar organizer display controls", () => {
  it("keeps Partner reply previews, unread and selected rows and restores the original owner's compact list from avatars", async () => {
    const machineControl = activeProfileMachineControl("local"), activeProfile = machineControl.activeProfile;
    const snapshot = { ...scheduleSnapshot([]), generation: 1n };
    const rows = Array.from({ length: 7 }, (_, index) => ({
      id: `partner-${index}`, revision: 1n, displayName: `Name ${index}`, description: "", avatar: "mint-crane",
      lifecycle: "active", initializationState: "ready", unreadReplyCount: index === 5 ? 2 : 0,
      latestReplyPreview: `Private reply ${index}`
    }));
    const source = partnerSourceKey(activeProfile), openSourcePartner = vi.fn(async () => undefined);
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1,
      activeProfile, snapshot, route: { kind: "session", partnerId: "partner-6" }, partnerSources: [
        { key: source, profileId: activeProfile.id, name: "Local", epoch: 1, status: "online", rows,
          attention: new Map([["partner-1", "waiting"], ["partner-3", "error"]]) }
      ] }, openSourcePartner } as unknown as AppController;
    const changed = vi.fn<(patch: Partial<SidebarOwnerLayout>) => void>();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot, machineControl, partnerController: controller, onSidebarOwnerLayoutChange: changed
    });
    const section = () => required(view.container.querySelector<HTMLElement>(".sidebar-partners"));
    const entries = () => [...section().querySelectorAll<HTMLElement>("[data-sidebar-partner-id]")].map(el => el.dataset["sidebarPartnerId"]);
    const press = async (label: string) => act(async () => {
      required(section().querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)).click();
    });
    let layouts: SidebarProps["sidebarOwnerLayouts"] = {};
    const commit = async () => {
      const patch = changed.mock.lastCall?.[0];
      expect(patch?.partnerList).toBeDefined();
      layouts = withSidebarOwnerLayout(layouts, "owner", patch!);
      changed.mockClear();
      await view.rerenderOwnerLayouts(layouts);
    };
    const choose = async (label: string) => {
      await press("partners.sidebarView");
      const menu = required(document.querySelector<HTMLElement>('[role="menu"][aria-label="partners.sidebarView"]'));
      const choices = [...menu.querySelectorAll<HTMLButtonElement>("button")];
      expect(document.activeElement).toBe(choices[0]);
      await act(async () => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
      expect(document.activeElement).toBe(choices.at(-1));
      await act(async () => required(choices.find(item => item.textContent === label) ?? null).click());
      await commit();
    };
    expect(entries()).toEqual(["partner-0", "partner-1", "partner-2", "partner-3", "partner-6"]);
    expect(section().querySelector(".is-active small")?.textContent).toBe("Private reply 6");
    await choose("partners.compact");
    expect(section().classList.contains("partner-compact")).toBe(true);
    expect(section().textContent).toContain("Private reply 0");
    await press("partners.collapse"); await commit();
    expect(entries()).toEqual(["partner-1", "partner-3", "partner-5", "partner-6"]);
    expect([...section().querySelectorAll(".partner-group-unread")].map(node => node.getAttribute("aria-label")))
      .toEqual(["workbench.state.waiting", "partners.state.error", "partners.unreadReplies"]);
    await choose("partners.collapsedAvatars");
    expect(entries()).toHaveLength(7);
    expect(section().classList.contains("partner-strip")).toBe(true);
    await press("partners.expand"); await commit();
    expect(section().classList.contains("partner-compact")).toBe(true);
    await choose("partners.icons");
    expect(section().classList.contains("partner-strip")).toBe(true);
    await act(async () => required(section().querySelector<HTMLButtonElement>('[data-sidebar-partner-id="partner-5"] button')).click());
    expect(openSourcePartner).toHaveBeenCalledExactlyOnceWith(source, "partner-5", "session");
    await view.rerenderOwnerId("other");
    expect(section().classList.contains("partner-strip")).toBe(false);
    await view.rerenderOwnerId("owner");
    expect(section().classList.contains("partner-strip")).toBe(true);
    await press("partners.showAll"); await commit();
    expect(entries()).toHaveLength(7);
    expect(section().classList.contains("partner-compact")).toBe(true);
    expect(section().textContent).toContain("Private reply 5");
    expect(JSON.stringify(layouts)).not.toMatch(/Private reply|Name 5|partner-5/);
  });

  it("only moves matching visible Partner tasks into the active sidebar and rechecks their original owner before opening", async () => {
    const machineControl = activeProfileMachineControl("local");
    const activeProfile = machineControl.activeProfile;
    const source = partnerSourceKey(activeProfile);
    const original = { ...session(), id: "partner-original", generation: 7n, name: "Snapshot task title" };
    const wrongGeneration = { ...original, id: "other-generation", name: "Other generation" };
    const pinned = { ...original, id: "pinned-task", name: "Pinned task", pinned: true };
    const partner = { id: "original-partner", revision: 3n, displayName: "Original partner", description: "",
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 } as const;
    const observed = (sessionId: string, generation: bigint, title: string) => create(PartnerGlanceRowSchema, {
      sessionId, generation, title, targetId: original.targetId, deviceId: activeProfile.deviceId, creatorPartnerId: partner.id, online: true
    });
    const rows = [observed(original.id, original.generation, "Original Partner task"), observed(wrongGeneration.id, 6n, "Stale task")];
    rows.push(create(PartnerGlanceRowSchema, { sessionId: "channel", generation: 3n, targetId: original.targetId, title: "Pinned room",
      online: true, creatorPartnerId: partner.id, readOnly: true, channel: { bindingKey: "room", connectionKey: "telegram", displayName: "IM",
        backendId: "pi", activityAt: { seconds: 1n }, pinned: true, sessionRevision: { value: 3n } } }));
    const readChannel = vi.fn(async () => create(ReadPartnerChannelResponseSchema, { messages: [{ cursor: 9n, text: "Room text" }] }));
    const page = (revision: bigint) => create(GetPartnerGlanceResponseSchema, { partnerId: partner.id, partnerRevision: { value: revision }, rows });
    const glance = vi.fn(async () => page(partner.revision));
    const snapshot = { ...scheduleSnapshot([original, wrongGeneration, pinned]), generation: 1n };
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1,
      activeProfile, snapshot, route: { kind: "session" }, partnerSources: [{ key: source, profileId: activeProfile.id, name: "Local", epoch: 1,
        status: "online", rows: [partner] }] }, partnerAutonomyApi: () => ({ glance, readChannel }) } as unknown as AppController;
    const onNavigate = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, machineControl,
      partnerController: controller, onNavigate });
    const task = (id: string) => `[data-session-id="${id}"]`;
    const expand = () => required(view.container.querySelector<HTMLButtonElement>('[data-sidebar-partner-id="original-partner"] button[aria-expanded]'));
    const nested = (id: string) => view.container.querySelector<HTMLButtonElement>(`.sidebar-partner-tasks ${task(id)}`);

    expect(view.container.querySelectorAll(task(original.id))).toHaveLength(1);
    expect(glance).not.toHaveBeenCalled();
    await act(async () => expand().click());
    expect(glance).toHaveBeenLastCalledWith(partner.id, expect.any(AbortSignal), undefined, false);
    expect(view.container.querySelectorAll(task(original.id))).toHaveLength(1);
    expect(nested(original.id)?.textContent).toContain("Original Partner task");
    const channel = required(view.container.querySelector<HTMLButtonElement>('[data-partner-channel-id="channel"]'));
    await act(async () => channel.click());
    expect(view.container.textContent).toContain("Room text");
    expect(onNavigate).not.toHaveBeenCalled();
    expect(nested("channel")).toBeNull();
    await act(async () => channel.click());
    expect(view.container.textContent).not.toContain("Room text");
    expect(nested(wrongGeneration.id)).toBeNull();
    expect(view.container.querySelector(task(wrongGeneration.id))).not.toBeNull();
    expect(view.container.querySelector(`.session-section--pinned ${task(pinned.id)}`)).not.toBeNull();

    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT,
      partnerList: { ...DEFAULT_SIDEBAR_PARTNER_LIST, icons: true } } });
    expect(nested(original.id)).toBeNull();
    expect(view.container.querySelectorAll(task(original.id))).toHaveLength(1);
    await view.rerenderOwnerLayouts({});
    expect(nested(original.id)?.textContent).toContain("Original Partner task");
    expect(view.container.querySelectorAll(task(original.id))).toHaveLength(1);

    glance.mockResolvedValueOnce(page(4n));
    await act(async () => required(nested(original.id)).click());
    expect(onNavigate).not.toHaveBeenCalled();
    expect(nested(original.id)).toBeNull();
    expect(view.container.querySelectorAll(task(original.id))).toHaveLength(1);

    await act(async () => expand().click());
    await act(async () => expand().click());
    await act(async () => required(nested(original.id)).click());
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: original.id });
    await act(async () => expand().click());
    expect(nested(original.id)).toBeNull();
    expect(view.container.querySelectorAll(task(original.id))).toHaveLength(1);
  });

  it("groups two original members' tasks once and rechecks the room access revision when opening", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const machineControl = activeProfileMachineControl("local"), activeProfile = machineControl.activeProfile;
    const partners = ["Ada", "Lin"].map((id, index) => ({ id, revision: BigInt(index + 1), displayName: id, description: "",
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 } as const));
    const taskGroups = partners.map(({ id }) => create(PartnerTaskGroupSchema, { hostServerId: "team", roomId: "room",
      joinId: "original", name: "Team room", actorId: `actor-${id}`, partnerId: id, accessRevision: 3n }));
    const sessions = partners.map(({ id }) => ({ ...session(), id: `room-${id}`, generation: 7n, name: `Task from ${id}`,
      inboxSnoozeAllowed: false, ...(id === "Lin" ? { state: "running" as const, updatedAt: now - 1000 }
        : { snooze: { setAt: now, until: now + 1000 }, attention: attention("done", 2n), updatedAt: now }) }));
    const snapshot = { ...scheduleSnapshot(sessions), generation: 1n };
    let replaced = false;
    const glance = vi.fn(async (id: string) => {
      const index = partners.findIndex(partner => partner.id === id), task = sessions[index]!;
      return create(GetPartnerGlanceResponseSchema, { partnerId: id, partnerRevision: { value: partners[index]!.revision },
        rows: [{ sessionId: task.id, generation: task.generation, title: task.name, targetId: task.targetId, creatorPartnerId: id,
          online: true, group: { ...taskGroups[index]!, accessRevision: replaced ? 4n : 3n } }] });
    });
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile,
      snapshot, route: { kind: "session" }, partnerSources: [{ key: partnerSourceKey(activeProfile), profileId: activeProfile.id,
        name: "Local", epoch: 1, status: "online", rows: partners, taskGroups }] },
      partnerAutonomyApi: () => ({ glance }) } as unknown as AppController;
    const onNavigate = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, machineControl,
      partnerController: controller, onNavigate });
    const rooms = [...view.container.querySelectorAll<HTMLButtonElement>(".sidebar-partners button")].filter(button => button.textContent === "Team room");
    expect(rooms).toHaveLength(1);
    await act(async () => rooms[0]!.click());
    const nested = (id: string) => required(view.container.querySelector<HTMLButtonElement>(`.sidebar-partner-tasks [data-session-id="room-${id}"]`));
    for (const task of sessions) expect(view.container.querySelectorAll(`[data-session-id="${task.id}"]`)).toHaveLength(1);
    const order = () => [...view.container.querySelectorAll<HTMLElement>(".sidebar-partner-tasks [data-session-id]")].map(node => node.dataset["sessionId"]);
    expect(order()).toEqual(["room-Lin"]);
    await act(async () => vi.advanceTimersByTimeAsync(999));
    expect(order()).toEqual(["room-Lin"]);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(order()).toEqual(["room-Lin", "room-Ada"]);
    expect(glance).toHaveBeenCalledTimes(2);
    for (const task of sessions) expect(view.container.querySelectorAll(`[data-session-id="${task.id}"]`)).toHaveLength(1);
    await act(async () => nested("Lin").click());
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: "room-Lin" });
    replaced = true;
    await act(async () => nested("Ada").click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector(".sidebar-partner-tasks [data-session-id]")).toBeNull();
    for (const task of sessions) expect(view.container.querySelectorAll(`[data-session-id="${task.id}"]`)).toHaveLength(1);
  });

  it("only moves matching visible Partner or group assistant tasks and rejects another join before opening", async () => {
    const machineControl = activeProfileMachineControl("local"), activeProfile = machineControl.activeProfile;
    const task = { ...session(), id: "assistant-work", generation: 7n, name: "Group draft", state: "running" as const };
    const snapshot = { ...scheduleSnapshot([task]), generation: 1n };
    const group = create(PartnerTaskGroupSchema, { hostServerId: "team", roomId: "same", joinId: "original",
      actorId: "assistant", assistant: true, name: "Research", accessRevision: 3n });
    const page = (joinId: string) => create(GetPartnerGlanceResponseSchema, { assistantGroup: { ...group, joinId },
      rows: [{ sessionId: task.id, generation: task.generation, title: task.name, targetId: task.targetId, online: true, group: { ...group, joinId } }] });
    const glance = vi.fn(async () => page("original"));
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile,
      snapshot, route: { kind: "session" }, partnerSources: [{ key: partnerSourceKey(activeProfile), profileId: activeProfile.id,
        name: "Local", epoch: 1, status: "online", rows: [], taskGroups: [group] }] },
      partnerAutonomyApi: () => ({ glance }) } as unknown as AppController;
    const onNavigate = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, machineControl,
      partnerController: controller, onNavigate });
    await act(async () => required(view.container.querySelector<HTMLButtonElement>(".sidebar-partners .partner-group-directory-row")).click());
    expect(glance).toHaveBeenCalledWith("", expect.any(AbortSignal), undefined, false, group);
    const nested = () => required(view.container.querySelector<HTMLButtonElement>('.sidebar-partner-tasks [data-session-id="assistant-work"]'));
    expect(view.container.querySelectorAll('[data-session-id="assistant-work"]')).toHaveLength(1);
    await act(async () => nested().click());
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: task.id });
    glance.mockResolvedValueOnce(page("other-join"));
    await act(async () => nested().click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector(".sidebar-partner-tasks [data-session-id]")).toBeNull();
    expect(view.container.querySelectorAll('[data-session-id="assistant-work"]')).toHaveLength(1);
  });

  it("keeps local Partner hiding on Home and remote hiding on this device, including same IDs and an empty roster", async () => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
    onTestFinished(() => { Reflect.deleteProperty(navigator, "locks"); });
    const active = activeProfileMachineControl("local"), local = active.activeProfile!;
    const peer = { id: "peer", deviceId: "other", serverId: "studio", name: "Studio", origin: "https://studio.example" };
    const machineControl = { ...active, profiles: [local, peer], presenceByProfile: { local: "current", peer: "online" } as const };
    const snapshot = { ...scheduleSnapshot([]), generation: 1n };
    const row = { id: "same", revision: 3n, displayName: "Alex", description: "", pinnedAt: 400, activityAt: 100,
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 };
    const sources = machineControl.profiles.map(profile => ({
      key: partnerSourceKey(profile), profileId: profile.id, name: profile.name, epoch: 5, status: "online",
      rows: [{ ...row, hiddenAt: profile.id === peer.id ? 500 : undefined }]
    }));
    const setPartnerHidden = vi.fn(async (_id: string, _version: bigint, hide: boolean) => {
      sources[0]!.rows[0]!.hiddenAt = hide ? 600 : undefined;
    });
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile: local,
      profiles: machineControl.profiles, route: { kind: "session", partnerId: row.id }, snapshot, partnerSources: sources },
      setPartnerHidden, refreshPartnerSource: vi.fn(), navigate: vi.fn(), readSourcePartnerTasks: vi.fn(), openSourcePartnerTask: vi.fn() } as unknown as AppController;
    const preferences = DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences;
    const view = await renderSidebar(preferences, vi.fn(), { snapshot, machineControl, partnerController: controller,
      t: (key, values) => translate("en", key, values) });
    const find = (profileId: string) => view.container.querySelector<HTMLButtonElement>(`[data-machine-profile="${profileId}"] .partner-group-directory-row`);
    const press = async (label: string) => {
      const target = [...document.querySelectorAll("button")].find(element =>
        element.textContent === label || element.getAttribute("aria-label") === label);
      await act(async () => { required(target ?? null).click(); await new Promise(resolve => setTimeout(resolve, 10)); });
    };
    const hide = async (profileId: string) => {
      await act(async () => { required(find(profileId)).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
      await press("Hide from sidebar");
      await view.rerender(preferences);
      expect(find(profileId)).toBeNull();
    };
    await hide(peer.id);
    expect(setPartnerHidden).not.toHaveBeenCalled();
    expect(controller.navigate).not.toHaveBeenCalled();
    expect(find(local.id)).not.toBeNull();
    const key = "joko.hidden-remote-partners.v1:" + partnerSourceKey(local);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([JSON.stringify([partnerSourceKey(peer), row.id])]);
    await hide(local.id);
    expect(setPartnerHidden).toHaveBeenCalledExactlyOnceWith("same", 3n, true, expect.any(AbortSignal));
    expect(controller.refreshPartnerSource).toHaveBeenCalledWith(partnerSourceKey(local));
    expect(controller.navigate).toHaveBeenCalledExactlyOnceWith({ kind: "partners" });
    await press("Hidden partners");
    await press("Show Alex in the sidebar · Local");
    await view.rerender(preferences);
    expect(required(find(local.id)).querySelector(".sidebar-partner-pin")).not.toBeNull();
    expect(find(peer.id)).toBeNull();
    await press("Show Alex in the sidebar · Studio");
    expect(find(peer.id)).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(setPartnerHidden).toHaveBeenCalledTimes(2);
    expect(setPartnerHidden).toHaveBeenLastCalledWith("same", 3n, false, expect.any(AbortSignal));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
  });

  it("searches Partners by their local skills and remote computer, then opens the original group by member", async () => {
    const openPartner = vi.fn(async () => ({ opened: true }));
    Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      capabilities: ["session.windows"], platform: "win32", sessionWindows: { openPartner }
    } });
    onTestFinished(() => { Reflect.deleteProperty(window, "jokoDesktop"); });
    const active = activeProfileMachineControl("local"), local = active.activeProfile!;
    const peer = { id: "peer", deviceId: "other", serverId: "studio", name: "Studio", origin: "https://studio.example" };
    const machineControl = { ...active, profiles: [local, peer], presenceByProfile: { local: "current", peer: "online" } as const };
    const snapshot = { ...scheduleSnapshot([]), generation: 1n };
    const row = { id: "same", revision: 3n, displayName: "Alex", description: "Release lead", activityAt: 100,
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 };
    const sources = machineControl.profiles.map(profile => ({
      key: partnerSourceKey(profile), profileId: profile.id, name: profile.name, epoch: 5, status: "online", rows: [row]
    }));
    const list = vi.fn(async () => ({ owner: { partnerId: row.id, revision: row.revision },
      skills: [{ name: "Publish report", slug: "publish-report" }], total: 1 }));
    const read = vi.fn(), openSourcePartner = vi.fn(async () => {}), navigate = vi.fn();
    const group = { id: "ordinary", name: "Review room", members: [{ name: "Alex" }] };
    const room = create(PartnerNetworkRoomSchema, { id: "original", name: "Across computers", joinId: "guest",
      availability: "available", state: "archived", members: [{ name: "Maya", state: "joined" }, { name: "Former", state: "left" }] });
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile: local,
      profiles: machineControl.profiles, route: { kind: "session" }, snapshot, partnerSources: sources },
      partnerSkillsApi: () => ({ list, read }), openSourcePartner, navigate,
      partnerGroupApi: (ownerKey: string) => ({ ownerKey, list: async () => create(ListPartnerGroupsResponseSchema, {
        revision: { value: 1n }, groups: [group], changeSequence: 1n }) }),
      partnerNetwork: { listPartnerNetwork: async () => ({ rooms: [room, { ...room, id: "denied", availability: "denied" }] }) }
    } as unknown as AppController;
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, machineControl, partnerController: controller });
    const input = required(view.container.querySelector<HTMLInputElement>("#conversation-search-input"));
    const search = async (value: string) => {
      await act(async () => setNativeValue(input, value));
      return [...view.container.querySelectorAll<HTMLButtonElement>('.conversation-search-result__session')];
    };
    const enter = () => act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    const matches = await search("aLeX");
    expect(matches.map(item => item.querySelector(".conversation-search-result__title")?.textContent)).toEqual(["Alex", "Alex", "Review room"]);
    expect(matches[0]!.textContent).toContain("Release lead");
    expect(matches[1]!.textContent).toContain("Studio");
    expect(input.getAttribute("aria-activedescendant")).toBe(matches[0]!.id);
    await act(async () => {
      matches[1]!.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1, cancelable: true }));
      matches[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, cancelable: true }));
    });
    expect(openPartner).toHaveBeenNthCalledWith(1, { kind: "private", profileId: "peer", serverId: "studio", conversationId: "same" });
    expect(openPartner).toHaveBeenNthCalledWith(2, { kind: "group", profileId: "local", serverId: local.serverId, conversationId: "ordinary" });
    expect(openSourcePartner).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(input.getAttribute("aria-activedescendant")).toBe(matches[1]!.id);
    await enter();
    expect(openSourcePartner).toHaveBeenLastCalledWith(partnerSourceKey(peer), "same", "session");
    expect(await search("Publish report")).toHaveLength(1);
    await enter();
    expect(openSourcePartner).toHaveBeenLastCalledWith(partnerSourceKey(local), "same", "session");
    expect(read).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledOnce();
    expect(await search("STUDIO")).toHaveLength(1);
    const localRooms = await search("review room");
    await act(async () => localRooms[0]!.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "partners", groupId: "ordinary" });
    expect(await search("Former")).toHaveLength(0);
    expect(await search("Maya")).toHaveLength(1);
    await enter();
    expect(navigate).toHaveBeenLastCalledWith({ kind: "partners", groupId: "network:guest:original" });
    const pinned = required(view.container.querySelector<HTMLInputElement>(".conversation-search-filter__projects input"));
    await act(async () => pinned.click());
    expect(await search("Alex")).toHaveLength(0);
    await act(async () => pinned.click());
    expect(await search("Alex")).toHaveLength(3);
    await view.rerenderMachineControl({ ...machineControl, selection: ["peer"] });
    expect(await search("alex")).toHaveLength(1);
    sources[1]!.status = "offline";
    await view.rerenderSnapshot({ ...snapshot, revision: 4n });
    expect(await search("Studio")).toHaveLength(0);
  });

  it("opens archived Partner settings and deletion only from the current computer when the active list is empty", async () => {
    const active = activeProfileMachineControl("local"), local = active.activeProfile!;
    const peer = { id: "peer", deviceId: "other", serverId: "studio", name: "Studio", origin: "https://studio.example" };
    const machineControl = { ...active, profiles: [local, peer], presenceByProfile: { local: "current", peer: "online" } as const };
    const snapshot = { ...scheduleSnapshot([]), generation: 1n };
    const sources = machineControl.profiles.map(profile => ({
      key: partnerSourceKey(profile), profileId: profile.id, name: profile.name, epoch: 5, status: "online", rows: [],
      archived: [{ id: "same", revision: 3n, displayName: profile.id === peer.id ? "Remote Alex" : "Alex", homeTargetId: "home" }]
    }));
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile: local,
      profiles: machineControl.profiles, route: { kind: "partners" }, snapshot, partnerSources: sources },
      navigate: vi.fn(), openSourcePartner: vi.fn(), readSourcePartnerTasks: vi.fn(), openSourcePartnerTask: vi.fn() } as unknown as AppController;
    const preferences = DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences;
    const view = await renderSidebar(preferences, vi.fn(), { snapshot, machineControl, partnerController: controller,
      t: (key, values) => translate("en", key, values) });
    const section = required(view.container.querySelector('[aria-label="Archived partners"]'));
    expect(section.textContent).not.toContain("Remote Alex");
    const selection = { sourceKey: partnerSourceKey(local), connectionGeneration: 1, serviceGeneration: "1",
      partnerId: "same", name: "Alex", revision: "3", homeTargetId: "home" };
    for (const [selector, kind] of [['button[title="Alex"]', "archived-settings"], ['button[aria-label="Delete Alex?"]', "archived-delete"]] as const) {
      await act(async () => required(section.querySelector<HTMLButtonElement>(selector)).click());
      expect(controller.navigate).toHaveBeenLastCalledWith({ kind: "partners", rosterSelection: { ...selection, kind } });
    }
    expect(controller.openSourcePartner).not.toHaveBeenCalled();
    sources[0]!.status = "offline";
    await view.rerender(preferences);
    expect(view.container.querySelector('[aria-label="Archived partners"]')).toBeNull();
  });

  it.each([false, true])("pins the original Partner and activates the newer peer ahead of the same local ID (desktop %s)", async desktop => {
    const openPartner = vi.fn().mockResolvedValue({ opened: true });
    if (desktop) Object.defineProperty(window, "jokoDesktop", { configurable: true, value: {
      capabilities: ["session.windows"], platform: "win32", sessionWindows: { openPartner }
    } });
    const active = activeProfileMachineControl("local");
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const machineControl = { ...active, profiles: [...active.profiles, peer], presenceByProfile: { local: "current", peer: "online" } as const };
    const snapshot = { ...scheduleSnapshot([]), generation: 1n };
    const pinSourcePartner = vi.fn(async () => undefined), openSourcePartner = vi.fn(async () => undefined);
    const partner = { id: "same-partner", revision: 3n, displayName: "Partner", description: "",
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 };
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile: active.activeProfile,
      profiles: machineControl.profiles, route: { kind: "session" }, snapshot, partnerSources: machineControl.profiles.map(profile => ({
        key: partnerSourceKey(profile), profileId: profile.id, name: profile.name, epoch: 5, status: "online",
        rows: [{ ...partner, pinnedAt: profile.id === peer.id ? 500 : 100 }]
      })) }, readSourcePartnerTasks: vi.fn(), openSourcePartnerTask: vi.fn(), pinSourcePartner, openSourcePartner,
      readPartnerTransfer: vi.fn() } as unknown as AppController;
    const changed = vi.fn<(patch: Partial<SidebarOwnerLayout>) => void>();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot, machineControl, partnerController: controller, onSidebarOwnerLayoutChange: changed
    });
    expect(changed).toHaveBeenCalledExactlyOnceWith({ partnerList: { ...DEFAULT_SIDEBAR_PARTNER_LIST, collapsedAvatars: true } });
    const rows = view.container.querySelectorAll<HTMLElement>('[data-sidebar-partner-id="same-partner"]');
    expect(rows).toHaveLength(2); expect(rows[0]!.dataset["machineProfile"]).toBe(peer.id);
    await act(async () => { required(rows[0]!.querySelector("button")).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    const button = required(rows[0]!.querySelector("button"));
    const scroller = required(button.closest<HTMLElement>(".sidebar__sessions"));
    // A scroll queued before the right click arrives after the popup has focused.
    const menu = required(document.querySelector('[role="menu"]'));
    await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
    expect(document.querySelector('[role="menu"]')).toBe(menu);
    scroller.scrollTop += 20;
    await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await act(async () => { button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    if (desktop) {
      const open = required(document.querySelector<HTMLButtonElement>('[role="menuitem"]'));
      expect(open.textContent).toContain("session.openNewWindow");
      expect(open.querySelector("kbd")?.getAttribute("aria-hidden")).toBe("true");
      await act(async () => open.click());
      const owner = { kind: "private", profileId: peer.id, serverId: peer.serverId, conversationId: partner.id };
      expect(openPartner).toHaveBeenCalledExactlyOnceWith(owner);
      await act(async () => {
        for (const [type, buttonId] of [["mousedown", 1], ["auxclick", 1], ["click", 0]] as const) {
          expect(button.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: buttonId, ctrlKey: !buttonId }))).toBe(false);
        }
        button.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 2 }));
      });
      expect(openPartner.mock.calls).toEqual([[owner], [owner], [owner]]);
      await act(async () => {
        expect(button.dispatchEvent(new KeyboardEvent("keydown", { key: "ContextMenu", bubbles: true, cancelable: true }))).toBe(false);
      });
      expect(document.activeElement?.textContent).toContain("session.openNewWindow");
    }
    const unpin = required(Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find(item => item.textContent?.includes("partnerGroup.unpin")) ?? null);
    expect(unpin.textContent).toContain("partnerGroup.unpin");
    await act(async () => unpin.click());
    expect(pinSourcePartner).toHaveBeenCalledExactlyOnceWith(partnerSourceKey(peer), 5, { ...partner, pinnedAt: 500 });
    expect(openSourcePartner).not.toHaveBeenCalled();
    await act(async () => { button.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, shiftKey: desktop })); });
    expect(openSourcePartner).toHaveBeenCalledExactlyOnceWith(partnerSourceKey(peer), partner.id, "session");
    expect(openPartner).toHaveBeenCalledTimes(desktop ? 3 : 0);
    await act(async () => { button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    const options = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(options.some(item => item.textContent === "partners.duplicate")).toBe(false);
    await act(async () => required(options.find(item => item.textContent === "partners.transfer") ?? null).click());
    const destinations = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    expect(destinations.some(item => item.textContent === peer.name)).toBe(false);
    await act(async () => required(destinations.find(item => item.textContent === "Local") ?? null).click());
    expect(openSourcePartner).toHaveBeenLastCalledWith(partnerSourceKey(peer), partner.id, {
      kind: "transfer", epoch: 5, revision: partner.revision, name: partner.displayName, targetKey: partnerSourceKey(active.activeProfile!)
    });
  });

  it("keeps a second node's displayed Partner task and duplicate suppression bound to its original profile", async () => {
    const active = activeProfileMachineControl("local");
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const localTask = { ...session(), id: "same-task", generation: 7n, name: "First node task", inboxSnoozeAllowed: true };
    const peerTask = { ...localTask, name: "Second node task" };
    const snapshot = { ...scheduleSnapshot([localTask]), generation: 1n };
    const peerSnapshot = { ...scheduleSnapshot([peerTask]), generation: 1n };
    const machineControl = { ...active, profiles: [...active.profiles, peer], caches: [machineCacheFromSnapshot(peer, peerSnapshot)],
      presenceByProfile: { local: "current", peer: "online" } as const };
    const partner = { id: "same-partner", revision: 3n, displayName: "Partner", description: "",
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 } as const;
    const row = create(PartnerGlanceRowSchema, { sessionId: peerTask.id, generation: peerTask.generation, title: peerTask.name,
      targetId: peerTask.targetId, deviceId: peer.deviceId, creatorPartnerId: partner.id, online: true });
    const readSourcePartnerTasks = vi.fn(async () => ({ snapshot: peerSnapshot, rows: [row] }));
    const openSourcePartnerTask = vi.fn(async () => undefined), onNavigate = vi.fn();
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile: active.activeProfile,
      profiles: machineControl.profiles, route: { kind: "session" }, snapshot, partnerSources: machineControl.profiles.map(profile => ({
        key: partnerSourceKey(profile), profileId: profile.id, name: profile.name, epoch: 1, status: "online", rows: [partner]
      })) }, readSourcePartnerTasks, openSourcePartnerTask } as unknown as AppController;
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, machineControl,
      partnerController: controller, onNavigate });
    const remoteRows = () => view.container.querySelectorAll('.remote-machine-session-sections [data-session-id="same-task"]');
    expect(remoteRows()).toHaveLength(1);
    const toggle = required(view.container.querySelector<HTMLButtonElement>('button[aria-label="Partner · Studio · projects.tasks"]'));
    await act(async () => toggle.click());
    expect(readSourcePartnerTasks).toHaveBeenCalledExactlyOnceWith(partnerSourceKey(peer), partner.id, 3n, expect.any(AbortSignal));
    expect(remoteRows()).toHaveLength(0);
    expect(view.container.querySelector('[data-session-id="same-task"]')?.textContent).toContain(localTask.name);
    await act(async () => required(view.container.querySelector<HTMLButtonElement>('[data-partner-task-id="same-task"]')).click());
    expect(openSourcePartnerTask).toHaveBeenCalledExactlyOnceWith(partnerSourceKey(peer), partner.id, 3n, row, expect.any(AbortSignal));
    expect(onNavigate).not.toHaveBeenCalled();
    await act(async () => toggle.click());
    expect(remoteRows()).toHaveLength(1);
  });

  it("keeps Inbox filters separate and opens or completes the exact task from its section", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const message = { ...session(), id: "same-task", name: "Local message", generation: 1n, messagingOrigin: true, inboxSnoozeAllowed: true };
    const archive = { ...message, id: "archived", name: "Archived original", messagingOrigin: false, archived: true };
    const working = { ...message, id: "working", name: "Working original", messagingOrigin: false, state: "running" as const };
    const snoozed = { ...message, id: "snoozed", name: "Snoozed original", messagingOrigin: false, snooze: { setAt: Date.now() } };
    const remoteTask = { ...message, name: "Remote original", messagingOrigin: false };
    const peerSnapshot = { ...scheduleSnapshot([remoteTask]), generation: 1n };
    const onInboxChoice = vi.fn();
    const machineControl = { ...local, profiles: [...local.profiles, remote], caches: [machineCacheFromSnapshot(remote, peerSnapshot)],
      presenceByProfile: { local: "current", peer: "online" } as const, onInboxChoice,
      liveProjectSources: [{ profile: remote, snapshot: peerSnapshot, epoch: 1 }] };
    const onCompleteInboxTask = vi.fn(), onSidebarOwnerLayoutChange = vi.fn(), onPreferencesChange = vi.fn();
    const preferences = { ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, backendId: "backend" };
    const owner = { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, hideMessagingTasks: true };
    const view = await renderSidebar(preferences, onPreferencesChange, { snapshot: scheduleSnapshot([message, archive, working, snoozed]),
      sidebarOwnerLayouts: { owner }, machineControl, onSidebarOwnerLayoutChange, onCompleteInboxTask });
    expect(view.container.textContent).not.toContain(message.name);
    const settings = await openOrganizer(view.container);
    await act(async () => buttonWithExactText(settings, "inbox.title").click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ listMode: "inbox" });
    await view.rerender({ ...preferences, listMode: "inbox" });

    const section = (name: string) => required([...view.container.querySelectorAll<HTMLElement>(".sidebar-inbox-section")]
      .find(element => element.querySelector("h2")?.textContent?.includes(`inbox.section.${name}`)) ?? null);
    expect(section("inbox").querySelectorAll('[data-session-id="same-task"]')).toHaveLength(2);
    expect(section("working").textContent).toContain(working.name);
    expect(section("snoozed").textContent).toContain(snoozed.name);
    expect(section("archived").textContent).toContain(archive.name);
    const peerButton = required(section("inbox").querySelector<HTMLButtonElement>('[data-machine-profile="peer"]'));
    await act(async () => peerButton.click());
    expect(machineControl.onOpenCachedSession).toHaveBeenCalledWith(remote.id, remoteTask.id);
    const peerRow = required(peerButton.closest("li"));
    await act(async () => required(peerRow.querySelector<HTMLButtonElement>('button[aria-label="inbox.snooze"]')).click());
    const dialog = required(document.querySelector<HTMLElement>('[role="dialog"]'));
    await act(async () => buttonWithText(dialog, "inbox.indefinitely").click());
    expect(onInboxChoice).toHaveBeenLastCalledWith(remote, expect.objectContaining({ session: expect.objectContaining({
      id: remoteTask.id, name: remoteTask.name, generation: remoteTask.generation, targetId: remoteTask.targetId }) }), "indefinitely");
    await act(async () => required(peerRow.querySelector<HTMLButtonElement>('button[aria-label="inbox.done"]')).click());
    expect(onInboxChoice).toHaveBeenLastCalledWith(remote, expect.objectContaining({ session: expect.objectContaining({ name: remoteTask.name }) }), "complete");
    expect(onCompleteInboxTask).not.toHaveBeenCalled();
    const localRow = required(required(section("inbox").querySelector('[data-session-id="same-task"]:not([data-machine-profile])')).closest("li"));
    await act(async () => required(localRow.querySelector<HTMLButtonElement>('button[aria-label="inbox.done"]')).click());
    expect(onCompleteInboxTask).toHaveBeenCalledWith(message, false, message.updatedAt);
    await act(async () => buttonWithText(section("working"), "inbox.section.working").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedInboxSections: ["working"] });

    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.querySelector<HTMLElement>('.sidebar-list-settings__submenu[aria-label="nav.filters"]'));
    await act(async () => buttonWithText(filters, "nav.hideMessagingTasks").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ inboxSourceFilters: { hideMessagingTasks: true } });
    await view.rerenderOwnerLayouts({ owner: { ...owner, inboxSourceFilters: { hideMessagingTasks: true }, collapsedInboxSections: ["working"] } });
    expect(section("inbox").textContent).not.toContain(message.name);
    expect(section("inbox").textContent).toContain(remoteTask.name);
    expect(section("working").textContent).not.toContain(working.name);
    await act(async () => required(peerRow.querySelector<HTMLButtonElement>('button[aria-label="inbox.snooze"]')).click());
    await view.rerenderMachineControl({ ...machineControl, presenceByProfile: { local: "current", peer: "identityMismatch" } });
    expect(section("inbox").textContent).not.toContain(remoteTask.name);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await view.rerender(preferences);
    expect(view.container.querySelector(".sidebar-inbox-section")).toBeNull();
    expect(view.container.textContent).not.toContain(message.name);
  });

  it("projects and cancels an offline paired Inbox action on only the original row", async () => {
    const local = activeProfileMachineControl("local");
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const task = { ...session(), id: "same-task", name: "Local original", generation: 7n, inboxSnoozeAllowed: true };
    const remoteTask = { ...task, name: "Offline original" };
    const cache = machineCacheFromSnapshot(peer, { ...scheduleSnapshot([remoteTask]), generation: 1n });
    const onInboxChoice = vi.fn(), onCancelInboxChoice = vi.fn(), onCompleteInboxTask = vi.fn();
    const machineControl = { ...local, profiles: [...local.profiles, peer], caches: [cache], onInboxChoice, onCancelInboxChoice,
      presenceByProfile: { local: "current", peer: "offline" } as const, inboxEntries: () => [] };
    const view = await renderSidebar({ ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, listMode: "inbox" }, vi.fn(), {
      snapshot: scheduleSnapshot([task]), machineControl, onCompleteInboxTask
    });
    const peerRow = () => required(required(view.container.querySelector('[data-machine-profile="peer"][data-session-id="same-task"]')).closest("li"));
    await act(async () => required(peerRow().querySelector<HTMLButtonElement>('button[aria-label="inbox.done"]')).click());
    expect(onInboxChoice).toHaveBeenCalledWith(peer, expect.objectContaining({ session: expect.objectContaining({ generation: 7n, targetId: task.targetId }) }), "complete");
    const pending = { operationId: "original-operation", sessionId: task.id, targetId: task.targetId, backendId: task.backendId, generation: "7",
      activityAt: task.updatedAt, userInputAt: task.lastUserInputAt, sent: false, choice: "complete" as const, createdAt: Date.now() };
    await view.rerenderMachineControl({ ...machineControl, inboxEntries: profile => profile.id === peer.id ? [pending] : undefined });
    const heading = (row: Element) => row.closest(".sidebar-inbox-section")?.querySelector("h2")?.textContent;
    expect(heading(peerRow())).toContain("inbox.section.archived");
    expect(heading(required(view.container.querySelector('[data-session-id="same-task"]:not([data-machine-profile])')))).toContain("inbox.section.inbox");
    expect(peerRow().textContent).toContain("inbox.offlinePending");
    expect(peerRow().querySelector('button[aria-label="session.unarchive"]')).toBeNull();
    await act(async () => required(peerRow().querySelector<HTMLButtonElement>('button[aria-label="common.cancel"]')).click());
    expect(onCancelInboxChoice).toHaveBeenCalledOnce();
    expect(onCancelInboxChoice).toHaveBeenCalledWith(peer, pending.operationId);
    expect(onCompleteInboxTask).not.toHaveBeenCalled();
    await view.rerenderMachineControl({ ...machineControl, inboxEntries: () => [{ ...pending, generation: "6" }] });
    expect(heading(peerRow())).toContain("inbox.section.inbox");
    expect(peerRow().textContent).not.toContain("inbox.offlinePending");
  });

  it("shows the optional device filter without switching the active pairing or grouping the list", async () => {
    const local = activeProfileMachineControl("local");
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const revoked = { ...peer, id: "revoked", name: "Revoked", deviceId: "revoked-device", serverId: "revoked-node" };
    const onSelectionChange = vi.fn(), onSwitch = vi.fn(), onPreferencesChange = vi.fn();
    const peerTask = { ...session(), id: "remote-original", name: "Original remote task" };
    const machineControl = { ...local, profiles: [...local.profiles, peer, revoked], presenceByProfile: { local: "current", peer: "online", revoked: "accessDenied" } as const,
      caches: [machineCacheFromSnapshot(peer, { ...emptySnapshot(), sessions: [peerTask] }, 1_000)], onSelectionChange, onSwitch };
    const preferences = { ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, groupDevice: false };
    const view = await renderSidebar(preferences, onPreferencesChange, { machineControl });
    const strip = () => view.container.querySelector<HTMLElement>('.machine-device-strip');
    expect(strip()).toBeNull();
    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.deviceStrip").click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ showDeviceStrip: true });
    await view.rerender({ ...preferences, showDeviceStrip: true });
    expect(buttonWithText(required(strip()), "Revoked").disabled).toBe(true);
    await act(async () => buttonWithText(required(strip()), "Studio").click());
    expect(onSelectionChange).toHaveBeenLastCalledWith([peer.id]);
    expect(onSwitch).not.toHaveBeenCalled();
    await view.rerenderMachineControl({ ...machineControl, selection: [peer.id] });
    expect(buttonWithText(required(strip()), "Studio").getAttribute("aria-pressed")).toBe("true");
    expect(view.container.querySelector('[data-session-id="remote-original"]')).not.toBeNull();
    expect(view.container.querySelector(`[data-session-id="${session().id}"]`)).toBeNull();
    expect(view.container.querySelector(".sidebar-device-section")).toBeNull();
    const localButton = required([...required(strip()).querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes(local.activeProfile.name)) ?? null);
    await act(async () => localButton.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })));
    expect(onSelectionChange).toHaveBeenLastCalledWith("all");
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("keeps the original Worker computer only on authorized history search results and retires it with the source", async () => {
    vi.useFakeTimers();
    const snapshot = (released: boolean) => scheduleSnapshot([{ ...session(), collaborationWorker: true,
      pairedWorkerOrigin: { deviceName: "Desk $&", leadTitle: "Lead $1", released } }]);
    const sidebar = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: snapshot(false), t: (key, values) => translate("en", key, values)
    });
    const row = () => sidebar.container.querySelector(".sidebar-main-view [data-session-id='session']");
    const result = () => sidebar.container.querySelector(".conversation-search-result");
    const mark = () => result()?.querySelector<HTMLElement>("[role=img][aria-label]");
    expect(row()).toBeNull();
    await act(async () => setNativeValue(required(sidebar.container.querySelector<HTMLInputElement>("#conversation-search-input")), "Release task"));
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    const status = required([...sidebar.container.querySelectorAll<HTMLSelectElement>(".conversation-search-filter select")]
      .find(select => [...select.options].some(option => option.value === "archived")) ?? null);
    const setStatus = async (value: string) => {
      await act(async () => {
        status.value = value;
        status.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    };
    await setStatus("all");
    expect(result()).toBeNull();
    await sidebar.rerenderSnapshot(snapshot(true));
    expect(result()?.textContent).toContain("Release task");
    expect(mark()?.getAttribute("aria-label")).toBe("Collaboration ended · Desk $&");
    expect(mark()?.title).toContain("Lead $1");
    expect(row()).toBeNull();
    await setStatus("active");
    expect(result()).toBeNull();
    await setStatus("archived");
    expect(result()).toBeNull();
    await setStatus("all");
    expect(mark()?.getAttribute("aria-label")).toBe("Collaboration ended · Desk $&");
    await sidebar.rerenderSnapshot(snapshot(false));
    expect(result()).toBeNull();
  });

  it("exposes a paired Worker origin in remote search from the matching live computer only", async () => {
    vi.useFakeTimers();
    const local = activeProfileMachineControl("local");
    const remote = { id: "remote", serverId: "server-remote", deviceId: "device-remote", origin: "https://remote.example", name: "Studio" };
    const source = (released: boolean) => scheduleSnapshot([{ ...session(), name: "History on Studio", collaborationWorker: true,
      pairedWorkerOrigin: { deviceName: "Lead laptop", leadTitle: "Lead task", released } }]);
    const snapshot = source(true);
    const machineControl = { ...local, profiles: [...local.profiles, remote], caches: [machineCacheFromSnapshot(remote, snapshot)],
      presenceByProfile: { local: "current", remote: "online" } as const, liveProjectSources: [{ profile: remote, snapshot, epoch: 1 }] };
    const sidebar = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      machineControl, t: (key, values) => translate("en", key, values)
    });
    await act(async () => setNativeValue(required(sidebar.container.querySelector<HTMLInputElement>("#conversation-search-input")), "History on Studio"));
    const status = required([...sidebar.container.querySelectorAll<HTMLSelectElement>(".conversation-search-filter select")]
      .find(select => [...select.options].some(option => option.value === "archived")) ?? null);
    await act(async () => {
      status.value = "all";
      status.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    const mark = () => sidebar.container.querySelector<HTMLElement>(".conversation-search-result--remote [role=img][aria-label]");
    expect(mark()?.getAttribute("aria-label")).toBe("Collaboration ended · Lead laptop");
    expect(mark()?.title).toContain("Lead task");
    await sidebar.rerenderMachineControl({ ...machineControl, liveProjectSources: [], presenceByProfile: { local: "current", remote: "offline" } });
    expect(mark()?.getAttribute("aria-label")).toBe("Collaboration ended · another computer");
    expect(sidebar.container.innerHTML).not.toContain("Lead laptop");
    expect(sidebar.container.innerHTML).not.toContain("Lead task");
    await sidebar.rerenderMachineControl({ ...machineControl, liveProjectSources: [{ profile: remote, snapshot: source(false), epoch: 2 }] });
    expect(sidebar.container.querySelector(".conversation-search-result--remote")).toBeNull();
  });

  it("shows selected identities from each row's own project, runtime and machine during active work", async () => {
    const local = activeProfileMachineControl("local");
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const original = { ...session(), id: "same-task", state: "running" as const, generation: 1n,
      automationOrigin: { kind: "scheduler" as const, scheduleId: "same-schedule", scheduleName: "Local automation" },
      taskActivity: { runId: "run", completedReplySummary: "", completionNotification: "pending" as const, inboxPolicy: "default" as const },
      remoteWorkspace: { kind: "ssh" as const, hostId: "host", hostTargetId: "host-target", workspaceRoot: "/unpublished" } };
    const makeSnapshot = (project: string, backend: string, row: SessionView) => {
      const base = scheduleSnapshot([row]);
      return { ...base, generation: 2n, targets: [{ ...base.targets[0]!, name: project }], backends: [{ ...base.backends[0]!, name: backend }] };
    };
    const peerSnapshot = makeSnapshot("Remote project", "Remote Backend", { ...original, name: "Peer task",
      automationOrigin: { ...original.automationOrigin, scheduleName: "Remote automation" }, taskActivity: undefined });
    const machineControl = { ...local, profiles: [...local.profiles, peer], caches: [machineCacheFromSnapshot(peer, peerSnapshot)],
      presenceByProfile: { local: "current", peer: "online" } as const };
    const opts = { ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, groupBy: "flat" as const, groupDevice: false };
    const view = await renderSidebar(opts, vi.fn(), { snapshot: makeSnapshot("Local project", "Local Backend", original), machineControl,
      t: (key, values) => translate("en", key, values) });
    const row = (remote: boolean) => required(view.container.querySelector<HTMLButtonElement>(`[data-session-id="${original.id}"]${remote ? '[data-machine-profile="peer"]' : ':not([data-machine-profile])'}`));
    expect(row(false).querySelectorAll("[data-task-identity]")).toHaveLength(0);
    await view.rerender({ ...opts, sessionInfoFields: ["project", "projectName", "backend", "automation", "teammate", "remote"] });
    const fields = (remote: boolean) => [...row(remote).querySelectorAll<HTMLElement>("[data-task-identity]")].map(node => node.dataset["taskIdentity"]);
    expect(fields(false)).toEqual(["project", "projectName", "backend", "automation", "teammate", "remote"]);
    expect(fields(true)).toEqual(["project", "projectName", "backend", "automation", "remote"]);
    expect(row(false).getAttribute("aria-label")).toContain("Local project · Local Backend · Local automation · Partner task · SSH workspace");
    expect(row(true).getAttribute("aria-label")).toContain("Remote project · Remote Backend · Remote automation · Studio");
    expect(row(true).getAttribute("aria-label")).not.toContain("Local automation");
    expect(row(false).getAttribute("aria-label")).not.toContain("/unpublished");
  });

  it("shows a paired draft badge only on unopened active tasks and clears it when opened or cleared", async () => {
    const taskA = { ...session(), id: "task-a", name: "Task A" };
    const taskB = { ...session(), id: "task-b", name: "Task B" };
    const snapshot = {
      ...emptySnapshot(),
      revision: 1n,
      targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
      sessions: [taskA, taskB]
    };
    const sidebar = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot,
      activeSessionId: "task-a",
      pairedDraftSessionIds: new Set(["task-a", "task-b"]),
      t: (key, values) => translate("en", key, values)
    });
    const badgeIn = (id: string) => sidebar.container.querySelector(`[data-session-id="${id}"] [data-testid="session-draft-badge"]`);
    expect(badgeIn("task-a")).toBeNull();
    expect(badgeIn("task-b")?.textContent).toBe("Draft");
    expect(sidebar.container.querySelector(`[data-session-id="task-b"]`)?.getAttribute("aria-label")).toContain("Draft");
    await sidebar.rerenderActiveSessionId("task-b");
    expect(badgeIn("task-b")).toBeNull();
    expect(badgeIn("task-a")?.textContent).toBe("Draft");
  });

  it("does not promote Side Chat children into an ordinary task list or search result", () => {
    const parent = { id: "parent", archived: false } as SessionView;
    const child = { ...parent, id: "aside", pinned: true, derivationOrigin: { kind: "fork" as const, sideChat: true as const,
      sourceSessionId: parent.id, sourceSessionAvailable: true, sourceMessageAvailable: true } };
    expect(sessionsForSidebarStatus([parent, child], "all").map(session => session.id)).toEqual([parent.id]);
    expect(sessionsForSidebarStatus([parent, child], "active").map(session => session.id)).toEqual([parent.id]);
    expect(child.hidden).toBeUndefined();
  });
  it("shows only ready enabled Extension shortcuts and opens their exact main view", async () => {
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    const ready = sidebarExtension();
    const snapshot = {
      ...emptySnapshot(),
      revision: 1n,
      server: { name: "Orchestrator", version: "test", health: "healthy" as const },
      extensions: [
        ready,
        { ...ready, id: "extension_11111111111111111111111111111111", name: "Needs setup", setup: { ...ready.setup, state: "required" as const } },
        { ...ready, id: "extension_22222222222222222222222222222222", name: "Disabled", enabled: false },
        { ...ready, id: "extension_33333333333333333333333333333333", name: "Hidden", sidebarVisible: false }
      ]
    };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot,
      onNavigate,
      onClose
    });

    const shortcuts = rendered.container.querySelectorAll<HTMLButtonElement>(".sidebar-extension-shortcuts [data-extension-id]");
    expect(shortcuts).toHaveLength(1);
    expect(shortcuts[0]?.textContent).toContain("Ready extension");
    await act(async () => shortcuts[0]?.click());
    expect(onNavigate).toHaveBeenCalledWith({ kind: "extensionMainView", extensionId: ready.id });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("offers created-time sorting through the organizer", async () => {
    const onPreferencesChange = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, onPreferencesChange);

    let menu = await openOrganizer(rendered.container);
    const created = buttonWithText(menu, "nav.sortCreated");
    expect(created.getAttribute("role")).toBe("menuitemradio");
    expect(created.getAttribute("aria-checked")).toBe("false");
    await act(async () => created.click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ sortBy: "created" });

    await rendered.rerender({ ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, sortBy: "created" });
    menu = await openOrganizer(rendered.container);
    expect(buttonWithText(menu, "nav.sortCreated").getAttribute("aria-checked")).toBe("true");
  });

  it("hands a completed task drag to the Desktop outside-window fence", async () => {
    installDragPreviewTokens();
    const beginDragPreview = vi.fn().mockResolvedValue(true);
    const endDragPreview = vi.fn().mockResolvedValue(true);
    const openIfDroppedOutside = vi.fn().mockResolvedValue({ opened: false });
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        capabilities: ["session.windows"],
        sessionWindows: { beginDragPreview, endDragPreview, openIfDroppedOutside }
      }
    });
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      machineControl: activeProfileMachineControl("profile-local")
    });
    const button = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session']");
    const row = button?.closest<HTMLElement>(".session-row");
    if (button === null || row === null || button === undefined || row === undefined) {
      throw new Error("Task row was not rendered.");
    }
    const setData = vi.fn();
    const setDragImage = vi.fn();
    const clearData = vi.fn();
    const dragStart = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, "dataTransfer", {
      value: { effectAllowed: "", setData, setDragImage, clearData }
    });
    await act(async () => {
      button.dispatchEvent(dragStart);
      await Promise.resolve();
    });
    const request = beginDragPreview.mock.calls[0]?.[0] as JokoDesktopSessionDragPreviewRequest | undefined;
    expect(request).toMatchObject({ profileId: "profile-local", sessionId: "session" });
    expect(setDragImage).toHaveBeenCalledOnce();
    expect(clearData).toHaveBeenCalledOnce();
    expect(setData).not.toHaveBeenCalledWith("text/plain", expect.anything());
    expect(row.classList.contains("is-session-dragging")).toBe(true);
    await act(async () => {
      button.dispatchEvent(new Event("dragend", { bubbles: true }));
      button.dispatchEvent(new Event("dragend", { bubbles: true }));
      await Promise.resolve();
    });
    expect(row.classList.contains("is-session-dragging")).toBe(false);
    expect(openIfDroppedOutside).toHaveBeenCalledOnce();
    expect(openIfDroppedOutside).toHaveBeenCalledWith(request?.gestureId);
    expect(endDragPreview).not.toHaveBeenCalled();
  });

  it("does not open a task window after Escape cancels its native drag", async () => {
    installDragPreviewTokens();
    const beginDragPreview = vi.fn().mockResolvedValue(true);
    const endDragPreview = vi.fn().mockResolvedValue(true);
    const openIfDroppedOutside = vi.fn().mockResolvedValue({ opened: false });
    Object.defineProperty(window, "jokoDesktop", {
      configurable: true,
      value: {
        capabilities: ["session.windows"],
        sessionWindows: { beginDragPreview, endDragPreview, openIfDroppedOutside }
      }
    });
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      machineControl: activeProfileMachineControl("profile-local")
    });
    const button = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session']");
    const row = button?.closest<HTMLElement>(".session-row");
    if (button === null || row === null || button === undefined || row === undefined) {
      throw new Error("Task row was not rendered.");
    }
    const dragStart = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, "dataTransfer", {
      value: { effectAllowed: "", setData: vi.fn(), setDragImage: vi.fn(), clearData: vi.fn() }
    });
    await act(async () => {
      button.dispatchEvent(dragStart);
      await Promise.resolve();
    });
    expect(row.classList.contains("is-session-dragging")).toBe(true);

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(escape);
    await act(async () => button.dispatchEvent(new Event("dragend", { bubbles: true })));

    expect(row.classList.contains("is-session-dragging")).toBe(false);
    expect(escape.defaultPrevented).toBe(false);
    expect(endDragPreview).toHaveBeenCalledOnce();
    expect(endDragPreview).toHaveBeenCalledWith(beginDragPreview.mock.calls[0]?.[0]?.gestureId);
    expect(openIfDroppedOutside).not.toHaveBeenCalled();
  });

  it("shows Session-owned pull request state in the sidebar hover surface", async () => {
    const tracked = {
      ...session(),
      codeHostPullRequests: [{
        key: "code.example/acme/widgets#42",
        host: "code.example",
        repositoryOwner: "acme",
        repositoryName: "widgets",
        number: 42,
        webUrl: "https://code.example/acme/widgets/pull/42",
        projection: {
          state: "open" as const,
          draft: true,
          title: "Sidebar review badge",
          headBranch: "feature/sidebar-badge",
          unresolvedReviewThreadCount: 3,
          observedAt: 1
        }
      }]
    };
    const rendered = await renderSidebar({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      sessionInfoFields: ["pr"]
    }, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: [tracked]
      }
    });
    const button = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session']");
    const badge = button?.querySelector<HTMLElement>(".session-row__code-host");
    expect(button?.getAttribute("aria-label")).toContain("codeHost.statusDraft");
    expect(badge?.getAttribute("role")).toBe("img");
    expect(badge?.getAttribute("data-state")).toBe("draft");
    expect(badge?.getAttribute("aria-label")).toContain("codeHost.unresolvedReviewThreads");
    expect(badge?.textContent).toContain("#42");
    expect(badge?.querySelector(".session-row__code-host-review")?.textContent).toBe("");
  });

  it("shows actionable project and task details from pointer and keyboard focus", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-25T12:00:00.000Z"));
    const onNavigate = vi.fn();
    const onClose = vi.fn();
    const running = { ...session(), id: "running", name: "Running task", state: "running" as const };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      onNavigate,
      onClose,
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Local Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: [session(), running],
        workspaces: [{ id: "workspace", targetId: "target", name: "Project", kind: "userProject", serverPath: "D:\\joko", trusted: true, dirty: false, entries: [] }]
      }
    });
    const project = rendered.container.querySelector<HTMLElement>(".project-group__header");
    if (project === null) throw new Error("Project row was not rendered.");

    await act(async () => project.dispatchEvent(new Event("pointerover", { bubbles: true })));
    expect(document.body.querySelector(".sidebar-hover-card--project")).toBeNull();
    await act(async () => vi.advanceTimersByTime(SIDEBAR_HOVER_CARD_OPEN_DELAY_MS));
    const projectCard = document.body.querySelector<HTMLElement>(".sidebar-hover-card--project");
    expect(projectCard?.textContent).toContain("2 projects.tasks");
    expect(projectCard?.textContent).toContain("1 projects.activeTasks");
    expect(projectCard?.textContent).toContain("D:\\joko");

    await act(async () => project.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })));
    expect(document.body.querySelector(".sidebar-hover-card--project")).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(SIDEBAR_HOVER_CARD_CLOSE_DELAY_MS));
    expect(document.body.querySelector(".sidebar-hover-card--project")).toBeNull();

    await act(async () => project.focus());
    expect(project.getAttribute("aria-haspopup")).toBe("dialog");
    await act(async () => {
      project.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      vi.advanceTimersByTime(20);
    });
    const edit = document.body.querySelector<HTMLButtonElement>(".sidebar-hover-card__edit");
    expect(document.activeElement).toBe(edit);
    await act(async () => edit?.click());
    expect(onNavigate).toHaveBeenCalledWith({ kind: "projects", projectId: "target" });
    expect(onClose).toHaveBeenCalled();

    const task = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session']");
    if (task === null) throw new Error("Task row was not rendered.");
    await act(async () => task.focus());
    const taskCard = document.body.querySelector<HTMLElement>(".sidebar-hover-card--task");
    expect(taskCard?.textContent).toContain("Release task");
    expect(taskCard?.textContent).toContain("5 minutes ago");
    expect(taskCard?.textContent).toContain("Project");
    expect(taskCard?.querySelector(".sidebar-hover-card__environment")?.getAttribute("aria-label")).toBe("session.environment");
    await act(async () => task.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.body.querySelector(".sidebar-hover-card--task")).toBeNull();
  });

  it("presents a durable retrying run as ordinary running work", async () => {
    const retrying = { ...session(), state: "retrying" as const, activeRunId: "run-retry" };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: [retrying]
      }
    });

    const row = rendered.container.querySelector<HTMLElement>("[data-session-id='session']")?.closest<HTMLElement>(".session-row");
    expect(row?.textContent).toContain("session.running");
    expect(row?.textContent).not.toContain("session.retrying");
  });

  it("keeps main and pinned display modes independent and orders SessionView-backed information", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-25T12:00:00.000Z"));
    const onPreferencesChange = vi.fn();
    const pinnedSession = { ...session(), pinned: true };
    const onSidebarOwnerLayoutChange = vi.fn();
    const rendered = await renderSidebar({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      mainViewMode: "list",
      pinnedViewMode: "text",
      sessionInfoFields: ["time"]
    }, onPreferencesChange, {
      onSidebarOwnerLayoutChange,
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: [pinnedSession]
      }
    });

    let menu = await openPinnedViewMenu(rendered.container);
    await act(async () => buttonWithText(menu, "nav.viewCard").click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ pinnedViewMode: "card" });

    const pinnedHeading = rendered.container.querySelector<HTMLButtonElement>(".session-section--pinned .session-section__heading-label");
    if (pinnedHeading === null) throw new Error("Pinned section heading was not rendered.");
    await act(async () => pinnedHeading.click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedPinned: true });
    await rendered.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, collapsedPinned: true } });
    expect(pinnedHeading.getAttribute("aria-expanded")).toBe("false");
    expect(rendered.container.querySelector(".session-section--pinned [data-session-id='session']")).toBeNull();
    await act(async () => pinnedHeading.click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedPinned: false });
    await rendered.rerenderOwnerLayouts({});
    expect(pinnedHeading.getAttribute("aria-expanded")).toBe("true");

    menu = await openOrganizer(rendered.container);
    await act(async () => buttonWithText(menu, "nav.viewText").click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ mainViewMode: "text" });

    menu = await openOrganizer(rendered.container);
    await act(async () => buttonWithText(menu, "nav.sessionInfo").click());
    const taskInfoMenu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu");
    if (taskInfoMenu === null) throw new Error("Task information submenu was not rendered.");
    await act(async () => buttonWithText(taskInfoMenu, "nav.sessionInfoTokens").click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ sessionInfoFields: ["time", "tokens"] });

    await rendered.rerender({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      mainViewMode: "list",
      pinnedViewMode: "card",
      sessionInfoFields: ["cost", "time", "tokens", "pr", "worktree"]
    });
    expect(rendered.container.querySelector(".sidebar-main-view.sidebar-view--list")).not.toBeNull();
    expect(rendered.container.querySelector(".session-section--pinned.sidebar-view--card")).not.toBeNull();
    expect([...rendered.container.querySelectorAll<HTMLElement>(".session-row__metadata")].map((node) => node.textContent))
      .toEqual(["$0.125", "5 minutes ago", "1.4M"]);

    await rendered.rerender({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      mainViewMode: "text",
      pinnedViewMode: "text",
      sessionInfoFields: []
    });
    expect(rendered.container.querySelector(".sidebar-main-view.sidebar-view--text")).not.toBeNull();
    expect(rendered.container.querySelector(".session-row__right-slot")?.textContent).toBe("");
  });

  it("hides empty projects without consuming pinned tasks or the hidden manual slots", async () => {
    const ownerChange = vi.fn(), displayChange = vi.fn();
    const base = { ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, projectOrder: "custom" as const };
    const target = { id: "target", backendId: "backend", name: "Main", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false };
    const empty = { ...target, id: "empty", name: "Empty" };
    const pin = { ...target, id: "pin", name: "Pinned project", pinned: true };
    const snapshot = { ...emptySnapshot(), revision: 1n, targets: [target, empty, pin, { ...empty, id: "retired", archived: true }],
      sessions: [{ ...session(), id: "independent", pinned: true, projectId: pin.id },
        { ...session(), id: "automatic", automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } }, session()] };
    const owner = { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, manualProjectOrder: ["empty", "target", "pin", "retired"], manualPinnedOrder: ["project:pin", "independent"] };
    const view = await renderSidebar(base, displayChange, { snapshot, sidebarOwnerLayouts: { owner }, onSidebarOwnerLayoutChange: ownerChange });
    const rows = (parent: string, key: string) => [...view.container.querySelectorAll(parent + " [" + key + "]")].map(row => row.getAttribute(key));
    const projects = () => rows(".sidebar-main-view", "data-project-header");
    const pins = () => rows(".session-section--pinned", "data-sortable-id");
    expect(projects()).toEqual(["empty", "target"]);
    expect(pins()).toEqual(["project:pin", "independent"]);
    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu"));
    const toggle = buttonWithExactText(filters, "nav.hideEmptyProjects");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(displayChange).toHaveBeenLastCalledWith({ hideEmptyProjects: true });
    expect(ownerChange).not.toHaveBeenCalled();
    await view.rerender({ ...base, hideEmptyProjects: true });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(projects()).toEqual(["target"]);
    expect(pins()).toEqual(["independent"]);
    await view.rerenderOwnerLayouts({ owner: { ...owner, hideScheduledTasks: true } });
    expect(rows(".sidebar-main-view", "data-session-id")).toEqual(["session"]);
    expect(projects()).toEqual(["target"]);
    await view.rerenderSnapshot({ ...snapshot, sessions: snapshot.sessions.filter(row => row.id !== "session") });
    expect(projects()).toEqual([]);
    await view.rerenderSnapshot(snapshot);
    await view.rerenderOwnerLayouts({ owner });
    await act(async () => buttonWithText(filters, "nav.searchFilterReset").click());
    expect(displayChange).toHaveBeenLastCalledWith({ status: "active", backendId: "all", lastActivity: "all", hideEmptyProjects: false });
    await view.rerender(base);
    expect(projects()).toEqual(["empty", "target"]);
    expect(pins()).toEqual(["project:pin", "independent"]);
  });

  it("offers the empty project filter only in applicable views and isolates the Inbox choice", async () => {
    const change = vi.fn();
    const base = { ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, groupBy: "flat" as const, hideEmptyProjects: true };
    const target = { id: "target", backendId: "backend", name: "Main", workspaceId: "workspace", revision: 1n, workspaceName: "Main", trusted: true, pinned: false, archived: false };
    const snapshot = { ...emptySnapshot(), revision: 1n, targets: [target], sessions: [{ ...session(), pinned: true }] };
    const view = await renderSidebar(base, change, { snapshot });
    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu"));
    expect(filters.textContent).not.toContain("nav.hideEmptyProjects");
    expect(buttonWithText(filters, "nav.searchFilterReset").disabled).toBe(true);
    await view.rerenderSnapshot({ ...snapshot, targets: [{ ...target, pinned: true }] });
    const toggle = () => buttonWithExactText(filters, "nav.hideEmptyProjects");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(view.container.querySelector("[data-sortable-id='project:target']")).toBeNull();
    await view.rerender({ ...base, listMode: "inbox" });
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(view.container.querySelector("[data-sortable-id='project:target']")).not.toBeNull();
    await act(async () => toggle().click());
    expect(change).toHaveBeenLastCalledWith({ inboxDisplayFilters: { hideEmptyProjects: true } });
    await view.rerender({ ...base, listMode: "inbox", inboxDisplayFilters: { hideEmptyProjects: true } });
    expect(view.container.querySelector("[data-sortable-id='project:target']")).toBeNull();
    expect(view.container.querySelector(".session-section--pinned [data-session-id='session']")).not.toBeNull();
    await view.rerenderSnapshot(snapshot);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("locates the current task through its folded pins and project without opening unrelated groups", async () => {
    vi.useFakeTimers();
    const change = vi.fn();
    const snapshot = scheduleSnapshot([session(), { ...session(), id: "action", attention: attention("error", 2n) },
      { ...session(), id: "independent", pinned: true }]);
    const owner = { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, collapsedPinned: true, collapsedProjectIds: ["target", "sibling"], collapsedDialogue: true };
    const target = { ...snapshot.targets[0]!, pinned: true };
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      activeSessionId: "session", snapshot: { ...snapshot, targets: [target, { ...target, id: "sibling", pinned: false }] },
      sidebarOwnerLayouts: { owner }, onSidebarOwnerLayoutChange: change
    });
    const row = (id: string) => view.container.querySelector<HTMLElement>(".session-section--pinned [data-session-id='" + id + "']");
    expect(row("session")).toBeNull();
    expect(row("independent")).toBeNull();
    expect(row("action")).not.toBeNull();
    const locate = required(view.container.querySelector<HTMLButtonElement>("[aria-label='nav.locateCurrentTask']"));
    await act(async () => locate.click());
    expect(change).toHaveBeenLastCalledWith({ collapsedPinned: false, collapsedProjectIds: ["sibling"] });
    await view.rerenderOwnerLayouts({ owner: { ...owner, collapsedPinned: false, collapsedProjectIds: ["sibling"] } });
    await act(async () => vi.advanceTimersByTimeAsync(48));
    expect(required(row("session")).dataset.sidebarLocated).toBe("true");
    expect(row("action")?.dataset.sidebarLocated).toBeUndefined();
    await view.rerenderActiveSessionId("independent");
    expect(row("session")?.dataset.sidebarLocated).toBeUndefined();
    await view.rerenderOwnerLayouts({ owner });
    await act(async () => locate.click());
    expect(change).toHaveBeenLastCalledWith({ collapsedPinned: false });
    await view.rerenderActiveSessionId(undefined);
    await view.rerenderOwnerLayouts({});
    await act(async () => vi.advanceTimersByTimeAsync(48));
    expect(view.container.querySelector("[data-sidebar-located]")).toBeNull();
    expect(view.container.querySelector("[aria-label='nav.locateCurrentTask']")).toBeNull();
  });

  it("does not promote a managed dialogue workspace into an empty project", async () => {
    const snapshot = scheduleSnapshot([{ ...session(), projectId: undefined }]);
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot: {
      ...snapshot, workspaces: [{ id: "workspace", targetId: "target", name: "Managed", kind: "managedDialogue",
        serverPath: "/dialogue", trusted: false, dirty: false, entries: [] }]
    } });
    expect(view.container.querySelector(".sidebar-main-view [data-project-header]")).toBeNull();
    expect(view.container.querySelector(".sidebar-main-view [data-session-id='session']")).not.toBeNull();
  });

  it("promotes pinned projects as mixed pinned entries without duplicating individually pinned tasks", async () => {
    const onPinTarget = vi.fn();
    const pinnedTarget = { id: "pinned-target", backendId: "backend", name: "Pinned project", workspaceId: "workspace-pinned", revision: 1n, workspaceName: "Pinned project", trusted: true, pinned: true, archived: false };
    const mainTarget = { id: "main-target", backendId: "backend", name: "Main project", workspaceId: "workspace-main", revision: 1n, workspaceName: "Main project", trusted: true, pinned: false, archived: false };
    const individuallyPinned = { ...session(), id: "pinned-task", name: "Pinned task", projectId: pinnedTarget.id, targetId: pinnedTarget.id, pinned: true, updatedAt: 30 };
    const projectTask = { ...session(), id: "project-task", name: "Project task", projectId: pinnedTarget.id, targetId: pinnedTarget.id, updatedAt: 20 };
    const mainTask = { ...session(), id: "main-task", name: "Main task", projectId: mainTarget.id, targetId: mainTarget.id, updatedAt: 10 };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [pinnedTarget, mainTarget],
        sessions: [projectTask, individuallyPinned, mainTask]
      },
      onPinTarget
    });

    const pinnedTaskEntry = required(rendered.container.querySelector<HTMLElement>(".session-section--pinned [data-sortable-id='pinned-task']"));
    const pinnedProjectEntry = required(rendered.container.querySelector<HTMLElement>(".session-section--pinned [data-sortable-id='project:pinned-target']"));
    expect(pinnedTaskEntry.querySelector("[data-session-id='pinned-task']")).not.toBeNull();
    expect([...pinnedProjectEntry.querySelectorAll<HTMLElement>("[data-session-id]")].map((element) => element.dataset.sessionId)).toEqual(["project-task"]);
    expect(rendered.container.querySelector(".sidebar-main-view [data-session-id='pinned-task']")).toBeNull();
    expect(rendered.container.querySelector(".sidebar-main-view [data-session-id='project-task']")).toBeNull();
    expect(rendered.container.querySelector(".sidebar-main-view [data-session-id='main-task']")).not.toBeNull();

    const pinnedProjectMore = required(pinnedProjectEntry.querySelector<HTMLButtonElement>("[aria-label='common.more']"));
    mockRect(pinnedProjectMore, 220, 100, 28, 28);
    await act(async () => pinnedProjectMore.click());
    let projectMenu = required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
    await act(async () => buttonWithText(projectMenu, "projects.unpin").click());
    expect(onPinTarget).toHaveBeenLastCalledWith(pinnedTarget);
    const mainProjectMore = required(rendered.container.querySelector<HTMLButtonElement>(".sidebar-main-view [aria-label='common.more']"));
    mockRect(mainProjectMore, 220, 140, 28, 28);
    await act(async () => mainProjectMore.click());
    projectMenu = required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
    await act(async () => buttonWithText(projectMenu, "projects.pin").click());
    expect(onPinTarget).toHaveBeenLastCalledWith(mainTarget);
  });

  it.each(["expanded", "rail"] as const)("identifies same-named pinned tasks by project, Dialogue and original device in %s mode", async mode => {
    const now = 1_000;
    const main = { id: "local", deviceId: "local-device", serverId: "local-node", name: "Home", origin: "http://127.0.0.1:1" };
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const onOpenCachedSession = vi.fn();
    const targets = ["north", "south"].map(id => ({ id, backendId: "backend", name: "Roadmap", workspaceId: "workspace-" + id,
      revision: 1n, workspaceName: "Roadmap", trusted: true, pinned: false, archived: false }));
    const name = "Release task";
    const workspaces = targets.map(target => ({ id: target.workspaceId, targetId: target.id, name: target.name,
      kind: "userProject" as const, serverPath: `/work/${target.id}`, trusted: true, dirty: false, entries: [] }));
    workspaces.push({ ...workspaces[0]!, id: "isolated", serverPath: "/checkouts/north" });
    const local = targets.map(target => ({ ...session(), id: "task-" + target.id, name, projectId: target.id, targetId: target.id, pinned: true }));
    const dialogue = { ...session(), id: "task-dialogue", name, projectId: undefined, pinned: true };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      mode,
      snapshot: { ...emptySnapshot(), revision: 1n, targets, workspaces, sessions: [...local, dialogue] },
      machineControl: { profiles: [main, peer], activeProfile: main, selection: "all", presenceByProfile: { local: "current", peer: "online" },
        onSelectionChange: vi.fn(), onRefresh: vi.fn(), onSwitch: vi.fn(), onOpenCachedSession, onOpenMessageMatch: vi.fn(),
        caches: [{ profileId: peer.id, serverId: peer.serverId, origin: peer.origin, name: peer.name, updatedAt: now,
          sessions: [{ id: local[0]!.id, name, state: "idle", pinned: true, archived: false, taskTags: [], lastActivityAt: now,
            project: { id: "studio-roadmap", name: "Roadmap" } }] }] }
    });
    const pinned = required(rendered.container.querySelector(mode === "expanded" ? ".session-section--pinned" : ".sidebar__rail-pinned"));
    const identities = [
      ["button[data-session-id='task-north']:not([data-machine-profile])", "Roadmap (/work/north)"],
      ["button[data-session-id='task-south']:not([data-machine-profile])", "Roadmap (/work/south)"],
      ["button[data-session-id='task-dialogue']:not([data-machine-profile])", "nav.dialogue"],
      ["button[data-session-id='task-north'][data-machine-profile='peer']", "Roadmap · Studio"]
    ] as const;
    for (const [selector, location] of identities) {
      const row = required(pinned.querySelector<HTMLButtonElement>(selector));
      expect(row.getAttribute("aria-label")).toContain(`${name} · ${location} · `);
      if (mode === "expanded") expect(row.querySelector("small")?.textContent).toContain(location);
      else {
        await act(async () => row.focus());
        expect(document.body.querySelector(".sidebar-rail-preview")?.textContent).toContain(location);
      }
      expect(row.tabIndex).toBe(0);
    }
    await act(async () => required(pinned.querySelector<HTMLButtonElement>(identities[3][0])).click());
    expect(onOpenCachedSession).toHaveBeenCalledExactlyOnceWith(peer.id, local[0]!.id);
  });

  it("uses pinned task tiles and keyboard-reachable project and dialogue rail panels", async () => {
    vi.useFakeTimers();
    const onPinTarget = vi.fn();
    const onNewDialogue = vi.fn();
    const onNavigate = vi.fn();
    const pinnedTarget = { id: "pinned-target", backendId: "backend", name: "Pinned project", workspaceId: "workspace-pinned", revision: 1n, workspaceName: "Pinned project", trusted: true, pinned: true, archived: false } as const;
    const mainTarget = { id: "main-target", backendId: "backend", name: "Main project", workspaceId: "workspace-main", revision: 1n, workspaceName: "Main project", trusted: true, pinned: false, archived: false } as const;
    const pinnedTask = { ...session(), id: "pinned-task", name: "Pinned task", projectId: pinnedTarget.id, targetId: pinnedTarget.id, pinned: true, updatedAt: 30 };
    const mainTask = { ...session(), id: "main-task", name: "Main task", projectId: mainTarget.id, targetId: mainTarget.id, updatedAt: 20 };
    const { projectId: _projectId, ...dialogueTask } = { ...session(), id: "dialogue-task", name: "Dialogue task", targetId: mainTarget.id, updatedAt: 10 };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      mode: "rail",
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map([["input.text", { name: "input.text", supported: true, options: [] }]]) }],
        targets: [pinnedTarget, mainTarget],
        sessions: [pinnedTask, mainTask, dialogueTask]
      },
      onPinTarget,
      onNewDialogue,
      onNavigate
    });

    const rail = required(rendered.container.querySelector<HTMLElement>(".sidebar__rail-view"));
    expect([...rail.querySelectorAll<HTMLElement>(".sidebar__rail-pinned-tile")].map((element) => element.dataset.sessionId)).toEqual(["pinned-task"]);
    expect(rail.querySelector(".sidebar__rail-pinned-tile[data-session-id='main-task']")).toBeNull();
    expect(rail.querySelector(".sidebar__rail-pinned-tile[data-session-id='dialogue-task']")).toBeNull();

    const projectsTrigger = required(rail.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='projects']"));
    mockRect(projectsTrigger, 70, 120, 36, 36);
    await act(async () => { projectsTrigger.focus(); vi.advanceTimersByTime(400); });
    await act(async () => projectsTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(projectsTrigger.hasAttribute("aria-describedby")).toBe(false);
    let projectPanel = required(document.body.querySelector<HTMLElement>(".sidebar-rail-panel[data-sidebar-rail-panel-level='1']"));
    expect(projectPanel.textContent).toContain("Pinned project");
    expect(projectPanel.textContent).toContain("Main project");
    const pinnedRailProject = [...projectPanel.querySelectorAll<HTMLElement>(".sidebar-rail-project")]
      .find((element) => element.textContent?.includes("Pinned project") === true);
    const pinnedRailMore = required(pinnedRailProject?.querySelector<HTMLButtonElement>("[aria-label='common.more']") ?? null);
    mockRect(pinnedRailMore, 306, 132, 24, 24);
    await act(async () => pinnedRailMore.click());
    const railProjectMenu = required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
    await act(async () => buttonWithText(railProjectMenu, "projects.unpin").click());
    expect(onPinTarget).toHaveBeenLastCalledWith(pinnedTarget);

    const mainProject = required([...projectPanel.querySelectorAll<HTMLElement>(".sidebar-rail-project")]
      .find((element) => element.textContent?.includes("Main project") === true)
      ?.querySelector<HTMLElement>(".project-group__header") ?? null);
    mockRect(mainProject, 118, 170, 220, 32);
    await act(async () => mainProject.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
    const projectTasks = required(document.body.querySelector<HTMLElement>(".sidebar-rail-panel[data-sidebar-rail-panel-level='2']"));
    const mainTaskRow = required(projectTasks.querySelector<HTMLButtonElement>("button[data-session-id='main-task']"));
    for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
      onNavigate.mockClear();
      await act(async () => mainTaskRow.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, ...modifiers })));
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "session", sessionId: mainTask.id });
    }

    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.body.querySelector(".sidebar-rail-panel")).toBeNull();

    const dialoguesTrigger = required(rail.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='dialogues']"));
    mockRect(dialoguesTrigger, 70, 162, 36, 36);
    await act(async () => dialoguesTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
    const dialoguePanel = required(document.body.querySelector<HTMLElement>(".sidebar-rail-panel[data-sidebar-rail-panel-level='1']"));
    expect(dialoguePanel.querySelector("[data-session-id='dialogue-task']")).not.toBeNull();
    expect(dialoguePanel.querySelector("[data-session-id='pinned-task']")).toBeNull();
    await act(async () => required(dialoguePanel.querySelector<HTMLButtonElement>("[aria-label='newTask.dialogue']")).click());
    expect(onNewDialogue).toHaveBeenCalledWith("backend");
  });

  it("preserves hidden pinned slots when changing the shown machine or reordering its pins", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "remote", serverId: "remote-server", deviceId: "remote-device", origin: "https://remote.example", name: "Remote node" };
    const remoteSessions = ["b1", "b2"].map((id, index) => ({
      id, name: id, state: "idle" as const, archived: false, pinned: true, taskTags: [], lastActivityAt: 20 - index
    }));
    const cache = { profileId: remote.id, serverId: remote.serverId, origin: remote.origin, name: remote.name, updatedAt: 50, sessions: remoteSessions };
    const onSelectionChange = vi.fn();
    const machineControl = {
      ...local,
      profiles: [...local.profiles, remote],
      presenceByProfile: { local: "current", remote: "online" } as const,
      caches: [cache],
      onSelectionChange
    };
    const ownerLayout = {
      ...DEFAULT_SIDEBAR_OWNER_LAYOUT,
      manualPinnedOrder: ["a1", "remote:remote:b1", "a2", "remote:remote:b2"]
    };
    const onOwnerLayoutChange = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: { ...emptySnapshot(), revision: 1n, sessions: ["a1", "a2"].map((id) => ({ ...session(), id, pinned: true })) },
      machineControl,
      sidebarOwnerLayouts: { owner: ownerLayout },
      onSidebarOwnerLayoutChange: onOwnerLayoutChange
    });
    const list = required(rendered.container.querySelector<HTMLElement>(".session-section--pinned .session-section__sortable-sessions"));
    const ids = () => [...list.querySelectorAll<HTMLElement>("[data-sortable-id]")].map((item) => item.dataset.sortableId);
    expect(ids()).toEqual(ownerLayout.manualPinnedOrder);

    const switcher = required(rendered.container.querySelector<HTMLDetailsElement>("details.machine-switcher"));
    await act(async () => required(switcher.querySelector<HTMLElement>("summary")).click());
    const remoteOption = required([...switcher.querySelectorAll(".machine-switcher__profile")]
      .find((entry) => entry.textContent?.includes(remote.name)) ?? null);
    await act(async () => required(remoteOption.querySelector<HTMLButtonElement>("button[role='checkbox']")).click());
    expect(onSelectionChange).toHaveBeenCalledExactlyOnceWith([remote.id]);
    await rendered.rerenderMachineControl({ ...machineControl, selection: [remote.id] });
    expect(ids()).toEqual(["remote:remote:b1", "remote:remote:b2"]);
    expect(onOwnerLayoutChange).not.toHaveBeenCalled();

    const afterFilteredDrag = ["a1", "remote:remote:b2", "a2", "remote:remote:b1"];
    const item = required(list.lastElementChild);
    const sortable = Sortable.get(list);
    expect(sortable?.options.onEnd).toBeTypeOf("function");
    await act(async () => {
      list.prepend(item);
      sortable?.options.onEnd?.({ from: list, to: list, item, oldIndex: 1, newIndex: 0 } as SortableEvent);
    });
    expect(onOwnerLayoutChange).toHaveBeenCalledExactlyOnceWith({ manualPinnedOrder: afterFilteredDrag });
    await rendered.rerenderOwnerLayouts({ owner: { ...ownerLayout, manualPinnedOrder: afterFilteredDrag } });
    await rendered.rerenderMachineControl({ ...machineControl, presenceByProfile: { local: "current", remote: "offline" } });
    expect(ids()).toEqual(afterFilteredDrag);

    onOwnerLayoutChange.mockClear();
    await rendered.rerenderMachineControl({
      ...machineControl,
      caches: [{ ...cache, sessions: remoteSessions.map((task) => task.id === "b1" ? { ...task, pinned: false } : task) }]
    });
    expect(onOwnerLayoutChange).toHaveBeenCalledExactlyOnceWith({ manualPinnedOrder: afterFilteredDrag.slice(0, -1) });
  });

  it("opens a remote automation from its live task and retires the shortcut when disconnected", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "remote", serverId: "remote-server", deviceId: "remote-device", origin: "https://remote.example", name: "Remote node" };
    const task = { ...session(), id: "remote-run", automationOrigin: { kind: "scheduler" as const, scheduleId: "same-plan" } };
    const remoteSnapshot = { ...emptySnapshot(), sessions: [task], schedules: [schedule("same-plan", [])] };
    const cache = machineCacheFromSnapshot(remote, remoteSnapshot, Date.now());
    const machineControl = { ...local, profiles: [...local.profiles, remote], caches: [cache],
      presenceByProfile: { local: "current", remote: "online" } as const };
    const onNavigate = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      machineControl, onNavigate, snapshot: { ...emptySnapshot(), schedules: [schedule("same-plan", [])] }
    });
    const shortcut = () => rendered.container.querySelector<HTMLButtonElement>('.session-row--remote [aria-label="nav.openSchedule"]');
    expect(shortcut()).toBeNull();
    await rendered.rerenderMachineControl({ ...machineControl, liveProjectSources: [{ profile: { ...remote, serverId: "replacement" }, epoch: 1, snapshot: remoteSnapshot }] });
    expect(shortcut()).toBeNull();
    const connected = { ...machineControl, liveProjectSources: [{ profile: remote, epoch: 2, snapshot: remoteSnapshot }] };
    await rendered.rerenderMachineControl(connected);
    await act(async () => required(shortcut()).click());
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith({ kind: "schedules", scheduleId: "same-plan", profileId: remote.id, serverId: remote.serverId });
    await rendered.rerenderMachineControl({ ...connected, presenceByProfile: { local: "current", remote: "offline" } });
    expect(shortcut()).toBeNull();
    expect(rendered.container.querySelector('[data-session-id="remote-run"]')).not.toBeNull();
  });

  it("keeps a remote-only Agent selected across disconnection, adds a second and filters Inbox independently", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "peer", deviceId: "device", serverId: "server", name: "Studio", origin: "https://studio.example" };
    const task = (id: string, backendId: string) => ({
      ...session(), id, name: id, backendId, generation: 1n, inboxSnoozeAllowed: true
    });
    const backend = (id: string) => ({ id, name: id.toUpperCase(), version: "1", health: "healthy" as const, capabilities: new Map() });
    const snapshot = { ...scheduleSnapshot([task("here", "pi"), task("other", "codex")]), backends: [backend("pi"), backend("codex")] };
    const peer = { ...scheduleSnapshot([task("there", "ext-review"), task("remote-codex", "codex")]),
      generation: 1n, backends: [backend("ext-review"), backend("codex")] };
    const connected = { ...local, profiles: [...local.profiles, remote], caches: [machineCacheFromSnapshot(remote, peer)],
      presenceByProfile: { local: "current", peer: "online" } as const, liveProjectSources: [{ profile: remote, snapshot: peer, epoch: 1 }] };
    const change = vi.fn();
    const base = { ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, backendId: "ext-review" };
    const view = await renderSidebar(base, change, { snapshot, machineControl: connected });
    const visible = (id: string) => !!view.container.querySelector(`[data-session-id="${id}"]`);
    expect(["here", "other", "there", "remote-codex"].map(visible)).toEqual([false, false, true, false]);
    await view.rerenderMachineControl({ ...connected, presenceByProfile: { local: "current", peer: "offline" }, liveProjectSources: [] });
    expect(["here", "there", "remote-codex"].map(visible)).toEqual([false, true, false]);
    for (const peer of ["accessDenied", "identityMismatch"] as const) {
      await view.rerenderMachineControl({ ...connected, presenceByProfile: { local: "current", peer } });
      expect(visible("there")).toBe(false);
    }
    for (const stale of [{ deviceId: "other" }, { serverId: "other" }, { origin: "https://other.example" }]) {
      await view.rerenderMachineControl({ ...connected, caches: [{ ...connected.caches[0]!, ...stale }] });
      expect(visible("there")).toBe(false);
    }
    await view.rerenderMachineControl({ ...connected, caches: [], liveProjectSources: [] });
    expect(["here", "other", "there", "remote-codex"].map(visible)).toEqual([false, false, false, false]);
    await view.rerenderMachineControl(connected);
    expect(change).not.toHaveBeenCalled();
    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu"));
    await act(async () => buttonWithText(filters, "nav.searchAgent").click());
    const choices = () => required(document.body.querySelectorAll<HTMLElement>(".sidebar-list-settings__submenu").item(1));
    expect(buttonWithExactText(choices(), "EXT-REVIEW").getAttribute("aria-checked")).toBe("true");
    const pi = buttonWithExactText(choices(), "PI");
    expect(pi.getAttribute("role")).toBe("menuitemcheckbox");
    await act(async () => pi.click());
    const both = { ...base, backendId: ["ext-review", "pi"] };
    expect(change).toHaveBeenLastCalledWith({ backendId: both.backendId });
    await view.rerender(both);
    expect(["here", "other", "there", "remote-codex"].map(visible)).toEqual([true, false, true, false]);
    await act(async () => buttonWithExactText(choices(), "EXT-REVIEW").click());
    expect(change).toHaveBeenLastCalledWith({ backendId: "pi" });
    await view.rerender({ ...base, backendId: "pi" });
    await act(async () => buttonWithExactText(choices(), "PI").click());
    expect(change).toHaveBeenLastCalledWith({ backendId: "all" });
    await view.rerender({ ...both, listMode: "inbox", inboxDisplayFilters: { backendId: ["ext-review", "codex"] } });
    expect(["here", "other", "there", "remote-codex"].map(visible)).toEqual([false, true, true, true]);
    await view.rerender(both);
    expect(["here", "other", "there", "remote-codex"].map(visible)).toEqual([true, false, true, false]);
  });

  it("uses the cached Agent identity in expanded and rail lists and keeps same-named remote projects separate", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "remote", serverId: "remote-server", deviceId: "remote-device", origin: "https://remote.example", name: "Remote node" };
    const target = { id: "target", backendId: "codex", name: "Local project", workspaceId: "workspace", revision: 1n, workspaceName: "Local", trusted: true, pinned: false, archived: false };
    const east = { ...target, id: "east", name: "Twin project", workspaceId: "east-workspace" };
    const west = { ...target, id: "west", name: "Twin project", workspaceId: "west-workspace" };
    const remoteTask = (id: string, backendId: string, projectId: string | undefined, updatedAt: number) => ({
      ...session(), id, name: id, backendId, projectId, updatedAt
    });
    const cache = machineCacheFromSnapshot(remote, {
      ...emptySnapshot(),
      targets: [{ ...target, name: "Execution workspace" }, east, west],
      sessions: [
        remoteTask("east-codex", "codex", east.id, 30),
        remoteTask("west-codex", "codex", west.id, 20),
        remoteTask("remote-dialogue", "codex", undefined, 10),
        remoteTask("remote-pi", "pi", west.id, 5),
        { ...remoteTask("remote-pinned", "pi", west.id, 40), pinned: true }
      ]
    }, 100);
    const onOpenCachedSession = vi.fn();
    const machineControl = {
      ...local,
      profiles: [...local.profiles, remote],
      presenceByProfile: { local: "current", remote: "online" } as const,
      caches: [cache],
      onOpenCachedSession
    };
    const snapshot = {
      ...emptySnapshot(),
      revision: 1n,
      targets: [target],
      backends: [
        { id: "codex", name: "Codex", version: "1", health: "healthy" as const, capabilities: new Map() },
        { id: "pi", name: "Pi", version: "1", health: "healthy" as const, capabilities: new Map() }
      ],
      sessions: [remoteTask("local-codex", "codex", target.id, 30), remoteTask("local-pi", "pi", target.id, 20)]
    };
    const onPreferencesChange = vi.fn();
    const preferences = DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences;
    const expanded = await renderSidebar(preferences, onPreferencesChange, { snapshot, machineControl });
    const listedRemoteIds = () => [...expanded.container.querySelectorAll<HTMLElement>(".remote-machine-session-sections button[data-session-id]")].map((row) => row.dataset.sessionId);
    expect(listedRemoteIds()).toEqual(["east-codex", "west-codex", "remote-dialogue", "remote-pi"]);
    const menu = await openOrganizer(expanded.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu"));
    await act(async () => buttonWithText(filters, "nav.searchAgent").click());
    const agentChoices = required(document.body.querySelectorAll<HTMLElement>(".sidebar-list-settings__submenu").item(1));
    await act(async () => buttonWithExactText(agentChoices, "Codex").click());
    expect(onPreferencesChange).toHaveBeenCalledExactlyOnceWith({ backendId: "codex" });

    const filtered = { ...preferences, backendId: "codex" };
    await expanded.rerender(filtered);
    expect(listedRemoteIds()).toEqual(["east-codex", "west-codex", "remote-dialogue"]);
    expect(expanded.container.querySelector(".sidebar-main-view [data-session-id='local-codex']")).not.toBeNull();
    expect(expanded.container.querySelector(".sidebar-main-view [data-session-id='local-pi']")).toBeNull();
    expect(expanded.container.querySelector(".session-section--pinned [data-session-id='remote-pinned']")).not.toBeNull();
    await expanded.rerenderMachineControl({ ...machineControl, presenceByProfile: { local: "current", remote: "offline" } });
    expect(listedRemoteIds()).toEqual(["east-codex", "west-codex", "remote-dialogue"]);

    const rail = await renderSidebar(filtered, vi.fn(), { snapshot, machineControl, mode: "rail" });
    const projects = required(rail.container.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='projects']"));
    mockRect(projects, 70, 120, 36, 36);
    await act(async () => projects.click());
    const projectMenu = required(document.body.querySelector(".sidebar-rail-panel[data-sidebar-rail-panel-level='1']"));
    const twins = [...projectMenu.querySelectorAll<HTMLButtonElement>(".sidebar-rail-project__main")];
    expect(twins.map((row) => row.querySelector("span[title]")?.textContent)).toEqual(["Twin project · Remote node", "Twin project · Remote node"]);
    for (const [index, taskId] of ["east-codex", "west-codex"].entries()) {
      const row = twins[index]!;
      mockRect(row, 106, 160 + index * 34, 215, 32);
      await act(async () => row.click());
      const tasks = required(document.body.querySelector(".sidebar-rail-panel[data-sidebar-rail-panel-level='2']"));
      const buttons = [...tasks.querySelectorAll<HTMLButtonElement>("button[data-session-id]")];
      expect(buttons.map((button) => button.dataset.sessionId)).toEqual([taskId]);
      await act(async () => buttons[0]!.click());
      expect(onOpenCachedSession).toHaveBeenLastCalledWith(remote.id, taskId);
    }
  });

  it.each(["expanded", "rail"] as const)("keeps hidden-project tasks reachable as dialogues in %s navigation and restores their original group", async (mode) => {
    const target = { id: "target", backendId: "backend", name: "Hidden project", workspaceId: "workspace", revision: 1n, workspaceName: "Hidden project", trusted: true, pinned: false, archived: true } as const;
    const task = session();
    const onArchive = vi.fn();
    const snapshot = {
      ...emptySnapshot(), revision: 1n,
      server: { name: "Orchestrator", version: "test", health: "healthy" as const },
      backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy" as const, capabilities: new Map() }],
      targets: [target], sessions: [task, { ...task, id: "pinned-task", pinned: true }]
    };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      mode, snapshot, onArchive,
      sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: [SIDEBAR_DIALOGUE_FILTER_ID] } }
    });
    let dialogue: HTMLElement;
    if (mode === "rail") {
      const rail = required(rendered.container.querySelector<HTMLElement>(".sidebar__rail-view"));
      const trigger = required(rail.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='dialogues']"));
      mockRect(trigger, 70, 162, 36, 36);
      await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
      dialogue = required(document.body.querySelector<HTMLElement>(".sidebar-rail-panel[data-sidebar-rail-panel-level='1']"));
      expect(rail.querySelector(".sidebar__rail-pinned-tile[data-session-id='pinned-task']")).not.toBeNull();
    } else {
      dialogue = required(rendered.container.querySelector<HTMLElement>(".sidebar-main-view .project-group--dialogue"));
      expect(rendered.container.querySelector(".sidebar-main-view .project-group:not(.project-group--dialogue)")).toBeNull();
    }
    const row = required(dialogue.querySelector<HTMLElement>("[data-session-id='session']"));
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 170, clientY: 190 })));
    const menu = required(document.body.querySelector<HTMLElement>(".session-menu-popover"));
    await act(async () => buttonWithText(menu, "session.archive").click());
    expect(onArchive).toHaveBeenCalledExactlyOnceWith(task);
    expect(onArchive.mock.calls[0]?.[0]).toBe(task);
    expect(task.projectId).toBe("target");
    if (mode === "rail") await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    await rendered.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: [target.id] } });
    await rendered.rerenderSnapshot({ ...snapshot, targets: [{ ...target, archived: false }] });
    if (mode === "rail") {
      const trigger = required(rendered.container.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='projects']"));
      mockRect(trigger, 70, 120, 36, 36);
      await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
      expect(document.body.querySelector(".sidebar-rail-panel")?.textContent).toContain("Hidden project");
    } else {
      const group = required(rendered.container.querySelector<HTMLElement>(".sidebar-main-view .project-group:not(.project-group--dialogue)"));
      expect(group.textContent).toContain("Hidden project");
      expect(group.querySelector("[data-session-id='session']")).not.toBeNull();
      expect(rendered.container.querySelector(".sidebar-main-view .project-group--dialogue")).toBeNull();
    }
  });

  it.each(["expanded", "rail"] as const)("previews large project lists in %s navigation by default", async (mode) => {
    const now = Date.now();
    const targets = Array.from({ length: 21 }, (_, index) => ({
      id: `project-${index}`, backendId: "backend", name: `Project ${index}`, workspaceId: `workspace-${index}`,
      revision: 1n, workspaceName: `Project ${index}`, trusted: true, pinned: false, archived: false
    }));
    const sessions = targets.map((target, index) => ({
      ...session(), id: `task-${index}`, targetId: target.id, projectId: target.id, updatedAt: now - index * 1_000
    }));
    const complete = {
      ...emptySnapshot(),
      revision: 1n,
      server: { name: "Orchestrator", version: "test", health: "healthy" as const },
      targets,
      sessions
    };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      mode,
      snapshot: { ...complete, targets: targets.slice(0, 20), sessions: sessions.slice(0, 20) }
    });
    let list: HTMLElement = required(rendered.container.querySelector<HTMLElement>(".sidebar-main-view"));
    if (mode === "rail") {
      const trigger = required(rendered.container.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='projects']"));
      mockRect(trigger, 70, 120, 36, 36);
      await act(async () => trigger.click());
      list = required(document.body.querySelector<HTMLElement>(".sidebar-rail-panel[data-sidebar-rail-panel-level='1']"));
    }
    const projectNames = () => [...list.querySelectorAll(".project-group__name")].map((node) => node.textContent);
    expect(projectNames()).toHaveLength(20);
    expect(list.querySelector(".session-list-show-all")).toBeNull();

    await rendered.rerenderSnapshot(complete);
    expect(projectNames()).toHaveLength(20);
    expect(projectNames()).not.toContain("Project 20");
    expect(buttonWithText(list, "nav.showAllProjects")).toBeDefined();

    await rendered.rerenderActiveSessionId("task-20");
    expect(projectNames()).toHaveLength(21);
    expect(projectNames()).toContain("Project 20");
    expect(list.querySelector(".session-list-show-all")).toBeNull();
    await rendered.rerenderActiveSessionId(undefined);
    expect(projectNames()).toHaveLength(20);

    const lastTask = sessions[20]!;
    await rendered.rerenderSnapshot({
      ...complete,
      sessions: [...sessions.slice(0, 20), { ...lastTask, state: "running", activeRunId: "active-tail-run" }]
    });
    expect(projectNames()).toHaveLength(21);
    expect(projectNames()).toContain("Project 20");

    await rendered.rerenderSnapshot(complete);
    await act(async () => buttonWithText(list, "nav.showAllProjects").click());
    expect(projectNames()).toHaveLength(21);
    expect(projectNames()).toContain("Project 20");
  });

  it("executes the complete local project action surface with confirmation and inline rename", async () => {
    const target = { id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false } as const;
    const idle = { ...session(), id: "idle-task", name: "Idle task" };
    const running = { ...session(), id: "running-task", name: "Running task", state: "running" as const, activeRunId: "run" };
    const onNewTaskInTarget = vi.fn();
    const onRenameTarget = vi.fn();
    const onRemoveTarget = vi.fn();
    const onTaskBatch = vi.fn();
    const onCopyTargetLink = vi.fn();
    const onNavigate = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map([["workspace.files", { name: "workspace.files", supported: true, options: [] }]]) }],
        targets: [target],
        workspaces: [{ id: "workspace", targetId: target.id, name: "Project", kind: "userProject", serverPath: "/project", trusted: true, dirty: false, revision: "1", entries: [] }],
        sessions: [idle, running]
      },
      onNavigate,
      onNewTaskInTarget,
      onRenameTarget,
      onRemoveTarget,
      onTaskBatch,
      onCopyTargetLink
    });
    const project = required(rendered.container.querySelector<HTMLElement>(".sidebar-main-view .project-group"));
    await act(async () => required(project.querySelector<HTMLButtonElement>("[aria-label='projects.newTask']")).click());
    expect(onNewTaskInTarget).toHaveBeenCalledWith(target);

    const header = required(project.querySelector<HTMLElement>(".project-group__header"));
    await act(async () => header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2 })));
    const rename = required(project.querySelector<HTMLInputElement>("[aria-label='projects.renameLabel']"));
    await act(async () => {
      setNativeValue(rename, "Renamed project");
      rename.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onRenameTarget).toHaveBeenCalledWith(target, "Renamed project");

    const openMenu = async (): Promise<HTMLElement> => {
      const more = required(project.querySelector<HTMLButtonElement>("[aria-label='common.more']"));
      mockRect(more, 220, 120, 28, 28);
      await act(async () => more.click());
      return required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
    };
    let menu = await openMenu();
    await act(async () => buttonWithText(menu, "projects.rename").click());
    const cancelledRename = required(project.querySelector<HTMLInputElement>("[aria-label='projects.renameLabel']"));
    expect(document.activeElement).toBe(cancelledRename);
    await act(async () => {
      setNativeValue(cancelledRename, "Discarded project name");
      cancelledRename.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onRenameTarget).toHaveBeenCalledExactlyOnceWith(target, "Renamed project");
    expect(project.querySelector("[aria-label='projects.renameLabel']")).toBeNull();
    expect(document.activeElement).toBe(required(project.querySelector("[aria-label='common.more']")));

    menu = await openMenu();
    await act(async () => buttonWithText(menu, "workspace.browseFiles").click());
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "files", sessionId: "idle-task" });

    menu = await openMenu();
    await act(async () => buttonWithText(menu, "projects.copyLink").click());
    expect(onCopyTargetLink).toHaveBeenCalledWith(target);

    menu = await openMenu();
    await act(async () => buttonWithText(menu, "projects.archiveAll").click());
    expect(onTaskBatch).toHaveBeenCalledOnce();
    expect(onTaskBatch.mock.calls[0]?.[0]).toMatchObject({
      group: { name: target.name, scope: { group: { case: "project", value: { targetId: target.id, targetRevision: { value: 1n } } } } },
      sessions: [idle], archived: true, skipped: { pinned: 0, running: 1, attached: 0 }
    });
    expect(document.body.querySelector("[role='alertdialog']")).toBeNull();

    menu = await openMenu();
    await act(async () => buttonWithText(menu, "projects.removeFromSidebar").click());
    const dialog = required(document.body.querySelector<HTMLElement>("[role='alertdialog']"));
    await act(async () => buttonWithText(dialog, "common.remove").click());
    expect(onRemoveTarget).toHaveBeenCalledWith(target, undefined);

    menu = await openMenu();
    await act(async () => buttonWithText(menu, "projects.search").click());
    await act(async () => { await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined))); });
    expect(document.activeElement).toBe(rendered.container.querySelector(".sidebar-search input"));
  });

  it.each(["member", "dialogue", "search", "user-focus", "owner-change"] as const)("continues project-removal focus only for the original scope: %s", async (outcome) => {
    const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
      return (this.matches(".sidebar-main-view .session-row__main, .sidebar-main-view .project-group--dialogue .project-group__header, .sidebar-search input")
        ? [new DOMRect(0, 0, 20, 20)] : []) as unknown as DOMRectList;
    });
    onTestFinished(() => rects.mockRestore());
    const target = { id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false };
    const snapshot = { ...emptySnapshot(), targets: [target], sessions: [session()] };
    const onRemoveTarget = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, onRemoveTarget,
      sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, collapsedDialogue: outcome === "dialogue" } }
    });
    const more = required(view.container.querySelector<HTMLButtonElement>(".project-group [aria-label='common.more']"));
    await act(async () => { more.focus(); more.click(); });
    await act(async () => buttonWithText(required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu")), "projects.removeFromSidebar").click());
    const confirm = buttonWithText(required(document.body.querySelector<HTMLElement>("[role='alertdialog']")), "common.remove");
    await act(async () => { confirm.focus(); confirm.click(); });
    expect(onRemoveTarget).toHaveBeenCalledExactlyOnceWith(target, undefined);
    expect(document.activeElement).toBe(more);
    if (outcome === "user-focus") {
      const other = document.createElement("button"); document.body.append(other);
      other.focus(); other.blur();
    }
    if (outcome === "owner-change") await view.rerenderOwnerId("other-owner");
    await view.rerenderSnapshot({ ...snapshot, targets: [{ ...target, archived: true }], sessions: outcome === "search" ? [] : snapshot.sessions });
    await act(async () => { await new Promise((resolve) => window.requestAnimationFrame(resolve)); });
    if (outcome === "member") expect(document.activeElement).toBe(view.container.querySelector(".sidebar-main-view [data-session-id='session']"));
    else if (outcome === "dialogue") expect(document.activeElement).toBe(view.container.querySelector(".sidebar-main-view .project-group--dialogue .project-group__header"));
    else if (outcome === "search") expect(document.activeElement).toBe(view.container.querySelector(".sidebar-search input"));
    else expect(document.activeElement).toBe(document.body);
  });

  it("uses click-open filter and task-information submenus while keeping filter edits open", async () => {
    const onPreferencesChange = vi.fn();
    const onOwnerLayoutChange = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, onPreferencesChange, { onSidebarOwnerLayoutChange: onOwnerLayoutChange });

    const menu = await openOrganizer(rendered.container);
    expect(document.body.querySelector(".sidebar-list-settings__submenu")).toBeNull();
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filterSubmenu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu");
    if (filterSubmenu === null) throw new Error("Filter submenu was not rendered.");
    expect(buttonWithText(filterSubmenu, "nav.searchStatus")).toBeDefined();
    expect(buttonWithText(filterSubmenu, "nav.searchProjects")).toBeDefined();
    expect(buttonWithText(filterSubmenu, "nav.searchAgent")).toBeDefined();
    expect(buttonWithText(filterSubmenu, "nav.searchLastActivity")).toBeDefined();

    await act(async () => buttonWithText(filterSubmenu, "nav.searchProjects").click());
    let leaf = document.body.querySelectorAll<HTMLElement>(".sidebar-list-settings__submenu").item(1);
    expect(leaf).not.toBeNull();
    await act(async () => buttonWithExactText(leaf, "Project").click());
    expect(onOwnerLayoutChange).toHaveBeenLastCalledWith({ projectFilter: ["target"] });
    expect(document.body.contains(filterSubmenu)).toBe(true);

    await act(async () => buttonWithText(filterSubmenu, "nav.searchAgent").click());
    leaf = document.body.querySelectorAll<HTMLElement>(".sidebar-list-settings__submenu").item(1);
    await act(async () => buttonWithText(leaf, "Backend").click());
    expect(onPreferencesChange).toHaveBeenLastCalledWith({ backendId: "backend" });
    expect(document.body.contains(filterSubmenu)).toBe(true);

    await act(async () => {
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      leaf.dispatchEvent(escape);
    });
    expect(document.body.querySelectorAll(".sidebar-list-settings__submenu")).toHaveLength(1);
    const remainingSubmenu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu");
    if (remainingSubmenu === null) throw new Error("Filter submenu closed with its child.");
    await act(async () => remainingSubmenu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.body.querySelector(".sidebar-list-settings__submenu")).toBeNull();
    expect(document.body.querySelector(".sidebar-list-settings__menu")).not.toBeNull();
  });

  it("operates the task-list source menu by keyboard, prunes bulk selection and resets without filtering pins", async () => {
    const ordinary = { ...session(), id: "ordinary", taskSource: { extensionId: "", installationId: "" } };
    const plugin = { ...session(), id: "plugin", taskSource: { extensionId: "extension", installationId: "install" } };
    const base = scheduleSnapshot([ordinary, plugin, { ...session(), id: "unknown" },
      { ...session(), id: "partial", taskSource: { extensionId: "extension", installationId: "" } },
      { ...session(), id: "pin", pinned: true }, { ...session(), id: "pin-child", projectId: "pinned-project" }]);
    const onTaskBatch = vi.fn();
    const onSidebarOwnerLayoutChange = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: { ...base, targets: [...base.targets, { ...base.targets[0]!, id: "pinned-project", pinned: true }] },
      onTaskBatch, onSidebarOwnerLayoutChange
    });
    const ids = () => [...view.container.querySelectorAll<HTMLElement>(".sidebar-main-view [data-session-id]")].map(row => row.dataset.sessionId).sort();
    expect(ids()).toEqual(["ordinary", "partial", "plugin", "unknown"]);
    await act(async () => {
      required(view.container.querySelector<HTMLElement>("[data-session-id='ordinary']"))
        .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true, detail: 1 }));
    });
    expect(view.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);
    await act(async () => {
      required(view.container.querySelector<HTMLElement>("[data-session-id='plugin']"))
        .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
    });
    expect(view.container.querySelectorAll(".session-row.is-selected")).toHaveLength(2);
    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu"));
    const trigger = buttonWithExactText(filters, "nav.searchSource");
    const key = (node: HTMLElement, value: string) => node.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true }));
    await act(async () => key(trigger, "ArrowRight"));
    const source = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu[aria-label='nav.searchSource']"));
    expect(buttonWithText(source, "nav.searchSourceAll").getAttribute("aria-checked")).toBe("true");
    const plugins = buttonWithText(source, "nav.searchSourcePlugins");
    await act(async () => {
      key(source, "End");
      expect(document.activeElement).toBe(buttonWithText(source, "extension · install"));
      key(source, "ArrowUp");
      expect(document.activeElement).toBe(plugins);
      plugins.click();
    });
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ taskSource: "plugins" });
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "plugins" } });
    expect(plugins.getAttribute("aria-checked")).toBe("true");
    expect(ids()).toEqual(["plugin"]);
    for (const id of ["pin", "pin-child"]) expect(view.container.querySelector(`.session-section--pinned [data-session-id='${id}']`)).not.toBeNull();
    await act(async () => required(view.container.querySelector<HTMLButtonElement>(".sidebar-bulk-actions button[aria-label='session.archive']")).click());
    expect(onTaskBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessions: [plugin] }));
    await act(async () => buttonWithText(source, "nav.searchSourceOrdinary").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ taskSource: "ordinary" });
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "ordinary" } });
    expect(ids()).toEqual(["ordinary"]);
    expect(trigger.textContent).toContain("nav.searchSourceOrdinary");
    await act(async () => key(source, "ArrowLeft"));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await act(async () => buttonWithText(filters, "nav.searchFilterReset").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ projectFilter: "all", taskSource: undefined });
    await view.rerenderOwnerLayouts({});
    expect(ids()).toEqual(["ordinary", "partial", "plugin", "unknown"]);
    expect(buttonWithText(filters, "nav.searchFilterReset").disabled).toBe(true);
  });

  it.each(["expanded", "rail"] as const)("locks dialogue search to original members without broadening an empty group in %s", async mode => {
    vi.useFakeTimers();
    const dialogue = { ...session(), projectId: undefined, id: "original", name: "Quartz dialogue" };
    const project = { ...session(), name: "Quartz project" };
    const scheduled = ["task-1", "task-2"].map(id => ({ ...dialogue, id, name: "Quartz automation",
      automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } }));
    const onSearchMessages = vi.fn<SidebarProps["onSearchMessages"]>(async () => []);
    const onSearchRemoteMessages = vi.fn<NonNullable<SidebarProps["onSearchRemoteMessages"]>>(async () => []);
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      mode, snapshot: scheduleSnapshot([project, dialogue, ...scheduled]), onSearchMessages, onSearchRemoteMessages
    });
    if (mode === "rail") {
      const trigger = required(view.container.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='dialogues']"));
      mockRect(trigger, 70, 162, 36, 36);
      await act(async () => trigger.click());
      await act(async () => required(document.body.querySelector<HTMLButtonElement>("[aria-label='nav.searchDialogues']")).click());
    } else {
      const heading = required(view.container.querySelector<HTMLElement>(".sidebar-main-view .project-group--dialogue .project-group__heading"));
      await act(async () => heading.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const menu = required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
      await act(async () => buttonWithText(menu, "nav.searchDialogues").click());
    }
    await act(async () => vi.advanceTimersByTimeAsync(32));
    const input = required(document.body.querySelector<HTMLInputElement>("#conversation-search-input"));
    expect(input.placeholder).toBe("nav.searchProjectPlaceholder");
    await act(async () => setNativeValue(input, "Quartz"));
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_HYBRID_DEBOUNCE_MS));
    expect(onSearchMessages.mock.calls.map(call => call[1])).toEqual(["keyword", "hybrid"]);
    for (const [, , filters] of onSearchMessages.mock.calls) expect(filters.sessionIds).toEqual(["original"]);
    expect(onSearchRemoteMessages).not.toHaveBeenCalled();
    const results = () => [...document.querySelectorAll(".conversation-search-result")].map(row => row.textContent).join(" ");
    expect(results()).toContain("Quartz dialogue");
    expect(results()).not.toContain("Quartz project");
    expect(results()).not.toContain("Quartz automation");
    const last = onSearchMessages.mock.calls.at(-1)!;
    onSearchMessages.mockClear();
    await view.rerenderSnapshot(scheduleSnapshot([project, { ...dialogue, projectId: "target" }, { ...dialogue, id: "joined" }]));
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_HYBRID_DEBOUNCE_MS));
    expect(last[3].aborted).toBe(true);
    expect(onSearchMessages).not.toHaveBeenCalled();
    expect(onSearchRemoteMessages).not.toHaveBeenCalled();
    expect(results()).toBe("");
    await view.rerenderOwnerId("second");
    expect(document.querySelector(".conversation-search__project-lock")).toBeNull();
    expect(input.value).toBe("");
  });

  it("follows the owner's task-list source until conversation search explicitly requests all sources", async () => {
    vi.useFakeTimers();
    const plugin = { ...session(), name: "QuartzPlugin", taskSource: { extensionId: "extension", installationId: "install" } };
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot([plugin]), sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "ordinary" } }
    });
    expect(view.container.querySelector(".sidebar-main-view [data-session-id='session']")).toBeNull();
    await act(async () => setNativeValue(required(view.container.querySelector<HTMLInputElement>("#conversation-search-input")), "QuartzPlugin"));
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    expect(view.container.querySelector(".conversation-search-result")).toBeNull();
    const source = required([...view.container.querySelectorAll<HTMLSelectElement>(".conversation-search-filter select")]
      .find(select => [...select.options].some(option => option.value === "plugins")) ?? null);
    expect(source.value).toBe("list");
    await act(async () => {
      source.value = "all";
      source.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    expect(view.container.querySelector("#conversation-search-results")?.textContent).toContain("QuartzPlugin");
    expect(view.container.querySelector(".sidebar-main-view [data-session-id='session']")).toBeNull();
  });

  it("filters creators by the original computer and excludes nested group assistants without hiding ordinary tasks", async () => {
    const active = activeProfileMachineControl("local");
    const peer = { id: "peer", deviceId: "peer-device", serverId: "peer-node", name: "Studio", origin: "https://studio.example" };
    const partner = { id: "same-partner", revision: 3n, displayName: "Ada", description: "",
      avatar: "mint-crane", lifecycle: "active", initializationState: "ready", unreadReplyCount: 0 } as const;
    const origin = { createdByTask: true, partnerId: partner.id, groupAssistant: false, partnerRoutine: false };
    const tasks = [{ ...session(), id: "owned", listOrigin: origin }, { ...session(), id: "plain" },
      { ...session(), id: "group", listOrigin: { ...origin, partnerId: undefined, groupAssistant: true } }];
    const snapshot = { ...scheduleSnapshot(tasks), generation: 1n, revision: 1n };
    const machineControl = { ...active, profiles: [...active.profiles, peer], caches: [machineCacheFromSnapshot(peer, snapshot)],
      presenceByProfile: { local: "current", peer: "online" } as const, liveProjectSources: [{ profile: peer, snapshot, epoch: 1 }] };
    const controller = { state: { ready: true, connectionState: "connected", connectionGeneration: 1, activeProfile: active.activeProfile,
      profiles: machineControl.profiles, route: { kind: "session" }, snapshot, partnerSources: machineControl.profiles.map(profile => ({
        key: partnerSourceKey(profile), profileId: profile.id, name: profile.name, epoch: 1, status: "online", rows: [partner]
      })) } } as unknown as AppController;
    const onSidebarOwnerLayoutChange = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot, partnerController: controller, machineControl, onSidebarOwnerLayoutChange
    });
    const row = (id: string, remote = false) => view.container.querySelector(
      (remote ? ".remote-machine-session-sections" : ".sidebar-main-view") + ' [data-session-id="' + id + '"]');
    expect(row("owned")).toBeTruthy();
    expect(row("owned", true)).toBeTruthy();
    const organizer = await openOrganizer(view.container);
    await act(async () => buttonWithText(organizer, "nav.filters").click());
    const filters = required(document.querySelector<HTMLElement>('.sidebar-list-settings__submenu[aria-label="nav.filters"]'));
    await act(async () => buttonWithText(filters, "nav.taskCreators").click());
    const creators = required(document.querySelector<HTMLElement>('.sidebar-list-settings__submenu[aria-label="nav.taskCreators"]'));
    await act(async () => buttonWithText(creators, "Ada · Studio").click());
    const selected = { profileScope: savedConnectionProfileKey(peer), partnerId: partner.id };
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ creators: [selected] });
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, creators: [selected] } });
    expect(row("owned")).toBeNull();
    expect(row("owned", true)).toBeTruthy();
    expect(row("plain", true)).toBeNull();
    expect(row("group", true)).toBeNull();
    await view.rerenderMachineControl({ ...machineControl, liveProjectSources: [] });
    expect(row("owned", true)).toBeNull();
    await view.rerenderMachineControl(machineControl);
    await act(async () => buttonWithText(creators, "nav.noTaskCreators").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ creators: "none" });
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, creators: "none" } });
    for (const remote of [false, true]) {
      expect(row("owned", remote)).toBeNull();
      expect(row("group", remote)).toBeNull();
      expect(row("plain", remote)).toBeTruthy();
    }
    await act(async () => buttonWithText(filters, "nav.searchFilterReset").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ projectFilter: "all", taskSource: undefined, creators: undefined });
  });

  it("keeps waiting, failed and live input requests when hiding task-created rows and filters inbox independently", async () => {
    const origin = { createdByTask: true, groupAssistant: false, partnerRoutine: false };
    const child = { ...session(), id: "child", generation: 2n, listOrigin: origin };
    const tasks = [child, { ...child, id: "waiting", state: "waiting" as const },
      { ...child, id: "error", state: "error" as const }, { ...child, id: "handoff" },
      { ...child, id: "stale" }, { ...session(), id: "plain" },
      { ...session(), id: "routine", listOrigin: { ...origin, partnerId: "partner", createdByTask: false, partnerRoutine: true } }];
    const snapshot = { ...scheduleSnapshot(tasks), inputHandoffs: [
      { sessionId: "handoff", generation: 2, requestId: "input", stepNumber: 1 },
      { sessionId: "stale", generation: 1, requestId: "old", stepNumber: 1 }
    ] };
    const onSidebarOwnerLayoutChange = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, onSidebarOwnerLayoutChange });
    const row = (id: string) => view.container.querySelector('.sidebar-main-view [data-session-id="' + id + '"]');
    expect(row("child")).toBeTruthy();
    const organizer = await openOrganizer(view.container);
    await act(async () => buttonWithText(organizer, "nav.filters").click());
    const filters = required(document.querySelector<HTMLElement>('.sidebar-list-settings__submenu[aria-label="nav.filters"]'));
    await act(async () => buttonWithText(filters, "nav.hideTaskCreated").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ hideTaskCreated: true });
    const layout = { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, hideTaskCreated: true, hideScheduledTasks: true };
    await view.rerenderOwnerLayouts({ owner: layout });
    for (const id of ["child", "stale", "routine"]) expect(row(id), id).toBeNull();
    for (const id of ["waiting", "error", "handoff", "plain"]) expect(row(id), id).toBeTruthy();
    await view.rerender({ ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, listMode: "inbox" });
    expect(buttonWithText(filters, "nav.hideTaskCreated").getAttribute("aria-checked")).toBe("false");
    await act(async () => buttonWithText(filters, "nav.hideTaskCreated").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ inboxSourceFilters: { hideTaskCreated: true } });
  });

  it("scopes plugin installations to their original nodes and hides proven messaging tasks", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "remote", serverId: "server-remote", deviceId: "device-remote", origin: "https://remote.example", name: "Studio" };
    const task = { ...session(), id: "same-task", taskSource: { extensionId: "extension", installationId: "installation" } };
    const channelTask = { ...session(), id: "messaging", messagingOrigin: true };
    const pairedSnapshot = { ...emptySnapshot(), generation: 1n, revision: 1n, sessions: [task, channelTask] };
    const machineControl = { ...local, profiles: [...local.profiles, remote], caches: [machineCacheFromSnapshot(remote, pairedSnapshot)],
      presenceByProfile: { local: "current", remote: "online" } as const, liveProjectSources: [{ profile: remote, snapshot: pairedSnapshot, epoch: 1 }] };
    const onSidebarOwnerLayoutChange = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot([task, channelTask]), machineControl, onSidebarOwnerLayoutChange
    });
    const localRow = (id: string) => view.container.querySelector(`.sidebar-main-view [data-session-id="${id}"]`);
    const remoteRow = (id: string) => view.container.querySelector(`.remote-machine-session-sections [data-session-id="${id}"]`);
    expect(localRow(task.id)).not.toBeNull();
    expect(remoteRow(task.id)).not.toBeNull();
    const organizer = await openOrganizer(view.container);
    await act(async () => buttonWithText(organizer, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>('.sidebar-list-settings__submenu[aria-label="nav.filters"]'));
    await act(async () => buttonWithText(filters, "nav.searchSource").click());
    const sources = required(document.body.querySelector<HTMLElement>('.sidebar-list-settings__submenu[aria-label="nav.searchSource"]'));
    const remoteOption = buttonWithText(sources, "extension · Studio · installa");
    await act(async () => remoteOption.click());
    const original = { profileScope: JSON.stringify(remoteMachineProfileKey(remote)), installationId: "installation" };
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ taskSource: [original] });
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: [original] } });
    expect(remoteOption.getAttribute("aria-checked")).toBe("true");
    expect(localRow(task.id)).toBeNull();
    expect(remoteRow(task.id)).not.toBeNull();
    await view.rerenderMachineControl({ ...machineControl, liveProjectSources: [] });
    expect(remoteRow(task.id)).toBeNull();
    await view.rerenderMachineControl(machineControl);
    await act(async () => buttonWithText(filters, "nav.hideMessagingTasks").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ hideMessagingTasks: true });
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, hideMessagingTasks: true } });
    expect(localRow(channelTask.id)).toBeNull();
    expect(remoteRow(channelTask.id)).toBeNull();
    expect(remoteRow(task.id)).not.toBeNull();
    await view.rerenderMachineControl({ ...machineControl, liveProjectSources: [] });
    expect(remoteRow(channelTask.id)).not.toBeNull();
  });

  it("hides only proven schedule-created tasks from the list, composes with plugin source and resets both", async () => {
    vi.useFakeTimers();
    const manual = { ...session(), id: "manual", name: "Daily check", taskSource: { extensionId: "extension", installationId: "install" } };
    const scheduled = { ...manual, id: "scheduled", automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } };
    const detached = { ...scheduled, id: "detached", name: "HiddenRunNeedle", automationOrigin: { kind: "scheduler" as const, scheduleId: "another" } };
    const snapshot = scheduleSnapshot([scheduled, manual, detached, { ...scheduled, id: "pinned", pinned: true },
      { ...session(), id: "unknown", automationOrigin: { kind: "scheduler", scheduleId: " " } }]);
    const onSidebarOwnerLayoutChange = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, onSidebarOwnerLayoutChange });
    const ids = () => [...view.container.querySelectorAll<HTMLElement>(".sidebar-main-view [data-session-id]")].map(row => row.dataset.sessionId).sort();
    expect(ids()).toEqual(["detached", "manual", "scheduled", "unknown"]);
    const menu = await openOrganizer(view.container);
    await act(async () => buttonWithText(menu, "nav.filters").click());
    const filters = required(document.body.querySelector<HTMLElement>(".sidebar-list-settings__submenu"));
    const hide = buttonWithExactText(filters, "nav.hideScheduledTasks");
    expect(hide.getAttribute("role")).toBe("menuitemcheckbox");
    expect(hide.getAttribute("aria-checked")).toBe("false");
    await act(async () => hide.click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ hideScheduledTasks: true });
    const hidden = { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, hideScheduledTasks: true };
    await view.rerenderOwnerLayouts({ owner: hidden });
    expect(hide.getAttribute("aria-checked")).toBe("true");
    expect(ids()).toEqual(["manual", "unknown"]);
    expect(view.container.querySelector(".session-section--pinned [data-session-id='pinned']")).not.toBeNull();
    await view.rerenderOwnerLayouts({ owner: { ...hidden, taskSource: "plugins" } });
    expect(ids()).toEqual(["manual"]);
    await act(async () => buttonWithText(filters, "nav.searchFilterReset").click());
    expect(onSidebarOwnerLayoutChange).toHaveBeenLastCalledWith({ projectFilter: "all", taskSource: undefined, hideScheduledTasks: false });
    await view.rerenderOwnerLayouts({});
    expect(ids()).toEqual(["detached", "manual", "scheduled", "unknown"]);
    await view.rerenderOwnerLayouts({ owner: hidden });
    await act(async () => setNativeValue(required(view.container.querySelector<HTMLInputElement>("#conversation-search-input")), "HiddenRunNeedle"));
    await act(async () => vi.advanceTimersByTimeAsync(CONVERSATION_KEYWORD_DEBOUNCE_MS));
    expect(view.container.querySelector("#conversation-search-results")?.textContent).toContain("HiddenRunNeedle");
  });

  it("never subtracts an unproven remote schedule or borrows a same-ID local task's origin", async () => {
    const local = activeProfileMachineControl("local");
    const remote = { id: "remote", serverId: "server-remote", deviceId: "device-remote", origin: "https://remote.example", name: "Remote" };
    const manual = { ...session(), id: "twin", taskSource: { extensionId: "", installationId: "" } };
    const scheduled = { ...manual, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } };
    const snapshot = { ...emptySnapshot(), revision: 1n, generation: 1n, sessions: [scheduled] };
    const cache = machineCacheFromSnapshot(remote, snapshot);
    const live = { profile: remote, snapshot, epoch: 1 };
    const machineControl = { ...local, profiles: [...local.profiles, remote], caches: [cache],
      presenceByProfile: { local: "current", remote: "online" } as const, liveProjectSources: [live] };
    const hidden = { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, hideScheduledTasks: true };
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot([scheduled]), machineControl, sidebarOwnerLayouts: { owner: hidden }
    });
    const remoteRow = () => view.container.querySelector(".session-row--remote [data-session-id='twin']");
    expect(remoteRow()).toBeNull();
    await view.rerenderMachineControl({ ...machineControl, liveProjectSources: [{ ...live, snapshot: { ...snapshot, sessions: [manual] } }] });
    expect(remoteRow()).not.toBeNull();
    await view.rerenderMachineControl({ ...machineControl, caches: [{ ...cache, deviceId: "previous" }] });
    expect(remoteRow()).not.toBeNull();
    await view.rerenderMachineControl({ ...machineControl, liveProjectSources: [{ ...live, snapshot: {
      ...snapshot, sessions: [{ ...scheduled, backendId: "other" }]
    } }] });
    expect(remoteRow()).not.toBeNull();
    await view.rerenderMachineControl({ ...machineControl, presenceByProfile: { local: "current", remote: "offline" } });
    expect(remoteRow()).not.toBeNull();
    await view.rerenderOwnerLayouts({ owner: { ...hidden, taskSource: "ordinary" } });
    expect(remoteRow()).toBeNull();
    await view.rerenderMachineControl(machineControl);
    expect(remoteRow()).toBeNull();
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "ordinary" } });
    expect(remoteRow()).not.toBeNull();
    expect(machineControl.onRefresh).not.toHaveBeenCalled();
  });

  it("collapses every visible main-list group and omits the fold action when only pinned tasks remain", async () => {
    const onOwnerLayoutChange = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { onSidebarOwnerLayoutChange: onOwnerLayoutChange });
    const fold = rendered.container.querySelector<HTMLButtonElement>(".sidebar-list-settings__fold");
    if (fold === null) throw new Error("Fold-all action was not rendered.");
    expect(fold.disabled).toBe(false);
    await act(async () => fold.click());
    expect(onOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedProjectIds: ["target"], collapsedDialogue: false });

    const pinnedOnly = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: [{ ...session(), pinned: true }]
      }
    });
    expect(pinnedOnly.container.querySelector(".sidebar-list-settings__fold")).toBeNull();
  });

  it.each([true, false])("preserves hidden group preferences when folding a filtered list (collapsed=%s)", async (wasCollapsed) => {
    const onOwnerLayoutChange = vi.fn();
    const visible = { id: "visible", backendId: "backend", name: "Visible project", workspaceId: "visible-workspace", revision: 1n, workspaceName: "Visible", trusted: true, pinned: false, archived: false } as const;
    const hidden = { ...visible, id: "hidden", name: "Hidden project", workspaceId: "hidden-workspace", workspaceName: "Hidden" };
    const ownerLayout = {
      ...DEFAULT_SIDEBAR_OWNER_LAYOUT,
      projectFilter: [visible.id],
      collapsedProjectIds: wasCollapsed ? [hidden.id] : [],
      collapsedDialogue: wasCollapsed
    };
    const snapshot = {
      ...emptySnapshot(),
      revision: 1n,
      targets: [visible, hidden],
      sessions: [
        { ...session(), id: "visible-task", projectId: visible.id, targetId: visible.id },
        { ...session(), id: "hidden-task", projectId: hidden.id, targetId: hidden.id }
      ]
    };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot,
      sidebarOwnerLayouts: { owner: ownerLayout },
      onSidebarOwnerLayoutChange: onOwnerLayoutChange
    });
    const groupHeaders = (container: HTMLElement): HTMLElement[] => [...container.querySelectorAll<HTMLElement>(".sidebar-main-view [data-project-header]")];
    expect(groupHeaders(rendered.container).map((header) => header.getAttribute("aria-expanded"))).toEqual(["true"]);
    const fold = required(rendered.container.querySelector<HTMLButtonElement>("[aria-label='nav.collapseAllGroups']"));
    await act(async () => fold.click());
    const change = onOwnerLayoutChange.mock.lastCall?.[0] as Partial<typeof ownerLayout>;
    expect(change).toEqual({ collapsedProjectIds: [...ownerLayout.collapsedProjectIds, visible.id], collapsedDialogue: wasCollapsed });

    const savedLayout = { owner: { ...ownerLayout, ...change, projectFilter: "all" as const } };
    await rendered.rerenderOwnerLayouts(savedLayout);
    const reopened = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot, sidebarOwnerLayouts: savedLayout });
    for (const view of [rendered, reopened]) {
      const headers = groupHeaders(view.container);
      expect(headers).toHaveLength(2);
      expect(headers.find((header) => header.textContent?.includes(visible.name))?.getAttribute("aria-expanded")).toBe("false");
      expect(headers.find((header) => header.textContent?.includes(hidden.name))?.getAttribute("aria-expanded")).toBe(String(!wasCollapsed));
    }
  });

  it("applies project, backend, and activity filters only to the main list", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-27T12:00:00.000Z");
    vi.setSystemTime(now);
    const sessions = [
      { ...session(), id: "visible", name: "Visible", updatedAt: now - 1_000 },
      { ...session(), id: "old", name: "Old", updatedAt: now - 8 * 86_400_000 },
      { ...session(), id: "other-backend", name: "Other backend", backendId: "other", updatedAt: now - 1_000 },
      { ...session(), id: "pinned", name: "Pinned", backendId: "other", pinned: true, updatedAt: now - 60 * 86_400_000 }
    ];
    const rendered = await renderSidebar({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      backendId: "backend",
      lastActivity: "7d"
    }, vi.fn(), {
      sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: ["target"] } },
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [
          { id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() },
          { id: "other", name: "Other", version: "1", health: "healthy", capabilities: new Map() }
        ],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions
      }
    });
    expect([...rendered.container.querySelectorAll<HTMLElement>(".sidebar__sessions [data-session-id]")].map((element) => element.dataset.sessionId)).toEqual(["pinned", "visible"]);
  });

  it("prunes a newly hidden project in every mounted renderer without toggling it back", async () => {
    const firstChange = vi.fn();
    const secondChange = vi.fn();
    const firstTarget = { id: "target", backendId: "backend", name: "First", workspaceId: "workspace", revision: 1n, workspaceName: "First", trusted: true, pinned: false, archived: false };
    const secondTarget = { ...firstTarget, id: "second-target", name: "Second", workspaceId: "second-workspace", workspaceName: "Second" };
    const visibleSnapshot = {
      ...emptySnapshot(),
      revision: 1n,
      server: { name: "Orchestrator", version: "test", health: "healthy" as const },
      backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy" as const, capabilities: new Map() }],
      targets: [firstTarget, secondTarget],
      sessions: [session(), { ...session(), id: "second-session", targetId: secondTarget.id, projectId: secondTarget.id }]
    };
    const first = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: visibleSnapshot,
      sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: [firstTarget.id] } },
      onSidebarOwnerLayoutChange: firstChange
    });
    const second = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: visibleSnapshot,
      sidebarOwnerLayouts: { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: [firstTarget.id, secondTarget.id] } },
      onSidebarOwnerLayoutChange: secondChange
    });
    const hiddenSnapshot = {
      ...visibleSnapshot,
      targets: [{ ...firstTarget, archived: true }, secondTarget]
    };

    await first.rerenderSnapshot(hiddenSnapshot);
    await second.rerenderSnapshot(hiddenSnapshot);
    expect(firstChange).toHaveBeenCalledExactlyOnceWith({ projectFilter: "all" });
    expect(secondChange).toHaveBeenCalledExactlyOnceWith({ projectFilter: [secondTarget.id] });

    await first.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: "all" } });
    await second.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, projectFilter: [secondTarget.id] } });
    firstChange.mockClear();
    secondChange.mockClear();
    await first.rerenderSnapshot(hiddenSnapshot);
    await second.rerenderSnapshot(hiddenSnapshot);
    expect(firstChange).not.toHaveBeenCalled();
    expect(secondChange).not.toHaveBeenCalled();
  });

  it("shows archived tasks from a pinned project only under the matching status", async () => {
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: true, archived: false }],
        sessions: [
          { ...session(), id: "archived-pinned", pinned: true, archived: true },
          { ...session(), id: "archived-main", pinned: false, archived: true }
        ]
      }
    });
    expect(rendered.container.querySelector("[data-session-id='archived-pinned']")).toBeNull();
    expect(rendered.container.querySelector("[data-session-id='archived-main']")).toBeNull();

    await rendered.rerender({ ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, status: "archived" });
    expect(rendered.container.querySelector(".session-section--pinned [data-session-id='archived-pinned']")).toBeNull();
    expect(rendered.container.querySelector(".sidebar-main-view [data-session-id='archived-main']")).not.toBeNull();
    const legacy = required(rendered.container.querySelector(".sidebar-main-view [data-session-id='archived-pinned']"));
    expect(legacy.querySelector(".session-row__pin")).toBeNull();
  });

  it("reviews only original local dialogues and generated automation tasks without deleting or toggling the schedule", async () => {
    const active = { ...session(), projectId: undefined, id: "local" };
    const linked = { ...active, id: "linked", pinned: true };
    const archived = { ...active, id: "archived", archived: true };
    const runs = ["one", "two"].map(id => ({ ...active, id, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } }));
    const original = scheduleSnapshot([active, linked, archived, ...runs, session()]);
    const daily = { ...original.schedules[0]!, revision: 6n, sessionMode: "bound" as const, sessionId: active.id };
    const onTaskBatch = vi.fn(), onToggleSchedule = vi.fn(), onDeleteSchedule = vi.fn();
    const preferences = DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences;
    const view = await renderSidebar(preferences, vi.fn(), {
      snapshot: { ...original, schedules: [daily] }, onTaskBatch, onToggleSchedule, onDeleteSchedule
    });
    const dialogueAction = async (label: string) => {
      const more = required(view.container.querySelector<HTMLButtonElement>(".sidebar-main-view .project-group--dialogue [aria-label='common.more']"));
      await act(async () => more.click());
      const menu = required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
      await act(async () => buttonWithText(menu, label).click());
    };
    await dialogueAction("projects.archiveAll");
    expect(onTaskBatch.mock.calls.at(-1)?.[0]).toMatchObject({
      group: { scope: { group: { case: "dialogue", value: true } } }, sessions: [active], archived: true, skipped: { pinned: 1 }
    });
    const menu = required(view.container.querySelector<HTMLDetailsElement>(".sidebar-main-view [data-schedule-group-id='daily'] .schedule-session-group__menu"));
    await act(async () => required(menu.querySelector<HTMLElement>("summary")).click());
    await act(async () => buttonWithText(menu, "projects.archiveAll").click());
    expect(onTaskBatch.mock.calls.at(-1)?.[0]).toMatchObject({
      group: { name: daily.name, scope: { group: { case: "schedule", value: { scheduleId: "daily", scheduleRevision: { value: 6n } } } } },
      sessions: runs, archived: true
    });
    expect(onToggleSchedule).not.toHaveBeenCalled();
    expect(onDeleteSchedule).not.toHaveBeenCalled();
    await view.rerender({ ...preferences, status: "archived" });
    await dialogueAction("projects.unarchiveAll");
    expect(onTaskBatch).toHaveBeenCalledTimes(3);
    expect(onTaskBatch.mock.calls.at(-1)?.[0]).toMatchObject({
      group: { scope: { group: { case: "dialogue", value: true } } }, sessions: [archived], archived: false
    });
  });

  it("uses the current sidebar status for project batch actions and preserves separately pinned tasks", async () => {
    const target = { id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n,
      workspaceName: "Project", trusted: true, pinned: false, archived: false } as const;
    const active = { ...session(), id: "active" };
    const pinned = { ...session(), id: "pinned", pinned: true };
    const archived = { ...session(), id: "archived", archived: true, pinned: true };
    const snapshot = { ...emptySnapshot(), revision: 1n, targets: [target], sessions: [active, pinned, archived],
      backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy" as const, capabilities: new Map() }] };
    const onTaskBatch = vi.fn();
    const onArchive = vi.fn();
    const preferences = DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences;
    const view = await renderSidebar(preferences, vi.fn(), { snapshot, onTaskBatch, onArchive });
    const openProjectMenu = async () => {
      const more = required(view.container.querySelector<HTMLButtonElement>(".sidebar-main-view .project-group [aria-label='common.more']"));
      mockRect(more, 220, 120, 28, 28);
      await act(async () => more.click());
      return required(document.body.querySelector<HTMLElement>(".sidebar-project-actions-menu"));
    };
    for (const status of ["active", "all", "archived"] as const) {
      await view.rerender({ ...preferences, status });
      const menu = await openProjectMenu();
      const restoring = status === "archived";
      const button = buttonWithText(menu, restoring ? "projects.unarchiveAll" : "projects.archiveAll");
      expect(button.disabled).toBe(false);
      await act(async () => button.click());
      expect(onTaskBatch.mock.calls.at(-1)?.[0]).toMatchObject({
        group: { name: target.name, scope: { group: { case: "project", value: { targetId: target.id, targetRevision: { value: 1n } } } } },
        sessions: restoring ? [archived] : [active], archived: !restoring, skipped: { pinned: restoring ? 0 : 1, running: 0, attached: 0 }
      });
    }
    await view.rerender({ ...preferences, status: "all" });
    await view.rerenderSnapshot({ ...snapshot, sessions: [pinned, archived] });
    const disabled = buttonWithText(await openProjectMenu(), "projects.archiveAll");
    expect(disabled.disabled).toBe(true);
    expect(disabled.getAttribute("aria-description")).toContain("projects.batchSkipped");
    await act(async () => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    const pinnedRow = required(view.container.querySelector<HTMLElement>("[data-session-id='pinned']"));
    await act(async () => pinnedRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 170, clientY: 140 })));
    const rowMenu = required(document.body.querySelector<HTMLElement>(".session-menu-popover"));
    await act(async () => buttonWithText(rowMenu, "session.archive").click());
    expect(onArchive).toHaveBeenCalledWith(pinned);
  });

  it("classifies same-ID remote rows only from the selected online owner, never from a stale or unclassified cache", async () => {
    const local = activeProfileMachineControl("local");
    const east = { id: "east", serverId: "east-server", deviceId: "device-east", origin: "https://east.example", name: "East" };
    const west = { id: "west", serverId: "west-server", deviceId: "device-west", origin: "https://west.example", name: "West" };
    const plugin = { ...session(), id: "shared", taskSource: { extensionId: "extension", installationId: "install" } };
    const ordinary = { ...session(), id: "shared", taskSource: { extensionId: "", installationId: "" } };
    const eastSnapshot = { ...emptySnapshot(), revision: 1n, generation: 3n, sessions: [plugin, { ...session(), id: "legacy" }] };
    const westSnapshot = { ...emptySnapshot(), revision: 1n, generation: 4n, sessions: [ordinary] };
    const eastCache = machineCacheFromSnapshot(east, eastSnapshot);
    const westCache = machineCacheFromSnapshot(west, westSnapshot);
    const eastLive = { profile: east, snapshot: eastSnapshot, epoch: 1 };
    const westLive = { profile: west, snapshot: westSnapshot, epoch: 1 };
    const machineControl = { ...local, profiles: [...local.profiles, east, west], caches: [eastCache, westCache],
      presenceByProfile: { local: "current", east: "online", west: "online" } as const, liveProjectSources: [eastLive, westLive] };
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { machineControl, snapshot: emptySnapshot() });
    const rows = (parent: ParentNode) => [...parent.querySelectorAll<HTMLElement>(".session-row--remote button[data-session-id]")]
      .map(row => [row.dataset.machineProfile, row.dataset.sessionId].join(":")).sort();
    expect(rows(view.container)).toEqual(["east:legacy", "east:shared", "west:shared"]);
    await view.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "ordinary" } });
    expect(rows(view.container)).toEqual(["west:shared"]);
    await view.rerenderMachineControl({ ...machineControl, liveProjectSources: [eastLive] });
    expect(rows(view.container)).toEqual([]);
    await view.rerenderMachineControl(machineControl);
    const plugins = { owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, taskSource: "plugins" as const } };
    await view.rerenderOwnerLayouts(plugins);
    expect(rows(view.container)).toEqual(["east:shared"]);
    await act(async () => required(view.container.querySelector<HTMLButtonElement>(".session-row--remote button[data-session-id]")).click());
    expect(machineControl.onOpenCachedSession).toHaveBeenCalledExactlyOnceWith("east", "shared");
    for (const change of [
      { selection: ["west"] },
      { presenceByProfile: { ...machineControl.presenceByProfile, east: "offline" as const } },
      { presenceByProfile: { ...machineControl.presenceByProfile, east: "accessDenied" as const } },
      { caches: [{ ...eastCache, deviceId: "other-device" }, westCache] },
      { caches: [{ ...eastCache, origin: west.origin }, westCache] },
      { caches: [{ ...eastCache, sessions: eastCache.sessions.map(row => ({ ...row, backendId: "replacement" })) }, westCache] },
      { caches: [{ ...eastCache, sessions: eastCache.sessions.map(row => ({ ...row, project: { id: "moved", name: "Other" } })) }, westCache] },
      { caches: [{ ...eastCache, sessions: eastCache.sessions.map(row => ({ ...row, inbox: {
        targetId: "old-target", generation: plugin.generation.toString(), allowed: true, subscribed: false, teammate: false
      } })) }, westCache] },
      { caches: [{ ...eastCache, sessions: eastCache.sessions.map(row => ({ ...row, inbox: {
        targetId: plugin.targetId, generation: "99", allowed: true, subscribed: false, teammate: false
      } })) }, westCache] },
      { liveProjectSources: [{ ...eastLive, profile: { ...east, deviceId: "replacement" } }, westLive] },
      { liveProjectSources: [{ ...eastLive, profile: { ...east, serverId: "replacement" } }, westLive] },
      { liveProjectSources: [{ ...eastLive, snapshot: { ...eastSnapshot, generation: 5n } }, westLive] },
      { liveProjectSources: [{ ...eastLive, snapshot: { ...eastSnapshot, sessions: [{ ...plugin, hidden: true }] } }, westLive] }
    ]) {
      await view.rerenderMachineControl({ ...machineControl, ...change });
      expect(rows(view.container)).toEqual([]);
    }
    expect(machineControl.onRefresh).not.toHaveBeenCalled();
    const rail = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      mode: "rail", machineControl, snapshot: emptySnapshot(), sidebarOwnerLayouts: plugins
    });
    const trigger = required(rail.container.querySelector<HTMLButtonElement>("[data-sidebar-rail-trigger='dialogues']"));
    mockRect(trigger, 70, 162, 36, 36);
    await act(async () => trigger.click());
    expect(rows(required(document.body.querySelector(".sidebar-rail-panel[data-sidebar-rail-panel-level='1']")))).toEqual(["east:shared"]);
  });

  it("keeps remote expanded and rail views on the same fail-closed content filters", async () => {
    const now = Date.parse("2026-08-27T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const localProfile = { id: "local", deviceId: "device-local", serverId: "server-local", name: "Local", origin: "http://127.0.0.1:1" };
    const remoteProfile = { id: "remote", deviceId: "device-remote", serverId: "server-remote", name: "Remote", origin: "https://remote.example" };
    const machineControl: NonNullable<SidebarProps["machineControl"]> = {
      profiles: [localProfile, remoteProfile],
      activeProfile: localProfile,
      presenceByProfile: { local: "current", remote: "online" },
      caches: [{
        profileId: "remote",
        serverId: "server-remote",
        name: "Remote",
        origin: "https://remote.example",
        updatedAt: now,
        sessions: [
          { id: "remote-fresh", name: "Fresh", state: "idle", pinned: false, archived: false, taskTags: [], lastActivityAt: now - 1_000 },
          { id: "remote-old", name: "Old", state: "idle", pinned: false, archived: false, taskTags: [], lastActivityAt: now - 60 * 86_400_000 },
          { id: "remote-pinned", name: "Pinned", state: "idle", pinned: true, archived: false, taskTags: [], lastActivityAt: now - 60 * 86_400_000 },
          { id: "remote-archived", name: "Archived", state: "idle", pinned: true, archived: true, taskTags: [], lastActivityAt: now - 1_000 }
        ]
      }],
      selection: "all",
      onSelectionChange: vi.fn(),
      onRefresh: vi.fn(),
      onSwitch: vi.fn(),
      onOpenCachedSession: vi.fn(),
      onOpenMessageMatch: vi.fn()
    };
    const onOwnerLayoutChange = vi.fn();
    const rendered = await renderSidebar({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      backendId: "backend",
      lastActivity: "7d"
    }, vi.fn(), { machineControl, onSidebarOwnerLayoutChange: onOwnerLayoutChange });

    expect([...rendered.container.querySelectorAll<HTMLElement>(".session-row--remote [data-session-id]")].map((element) => element.dataset.sessionId)).toEqual(["remote-pinned"]);
    expect(rendered.container.querySelector(".session-section--pinned [data-sortable-id='remote:remote:remote-pinned']")).not.toBeNull();
    expect(rendered.container.querySelector(".remote-machine-session-sections [data-session-id='remote-pinned']")).toBeNull();
    expect([...rendered.container.querySelectorAll<HTMLElement>(".sidebar__rail-pinned-tile.is-remote")].map((element) => element.dataset.sessionId)).toEqual(["remote-pinned"]);

    await rendered.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, collapsedProjectIds: ["target"] } });
    const foldDevices = rendered.container.querySelector<HTMLButtonElement>(".sidebar-list-settings__fold");
    expect(foldDevices?.getAttribute("aria-label")).toBe("nav.collapseAllDevices");
    await act(async () => foldDevices?.click());
    expect([...rendered.container.querySelectorAll<HTMLButtonElement>(".sidebar-device-section__header")].map((button) => button.getAttribute("aria-expanded"))).toEqual(["false"]);
    const expandAll = rendered.container.querySelector<HTMLButtonElement>(".sidebar-list-settings__fold");
    expect(expandAll?.getAttribute("aria-label")).toBe("nav.expandAllGroups");
    await act(async () => expandAll?.click());
    expect(onOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedProjectIds: [], collapsedDialogue: false });
    expect([...rendered.container.querySelectorAll<HTMLButtonElement>(".sidebar-device-section__header")].map((button) => button.getAttribute("aria-expanded"))).toEqual(["true"]);

    await rendered.rerender({ ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, status: "all", lastActivity: "all" });
    expect(new Set([...rendered.container.querySelectorAll<HTMLElement>(".session-row--remote [data-session-id]")].map((element) => element.dataset.sessionId)))
      .toEqual(new Set(["remote-fresh", "remote-old", "remote-pinned", "remote-archived"]));
    expect(rendered.container.querySelector(".session-section--pinned [data-session-id='remote-archived']")).toBeNull();
  });

  it("groups by navigation project and exposes the complete project move submenu", async () => {
    const onMoveSessionProject = vi.fn();
    const projectA = {
      id: "project-a",
      backendId: "backend",
      name: "Project A",
      workspaceId: "workspace-a",
      revision: 1n,
      workspaceName: "Project A",
      trusted: true,
      pinned: false,
      archived: false
    } as const;
    const projectB = { ...projectA, id: "project-b", name: "Project B", workspaceId: "workspace-b", workspaceName: "Project B" };
    const moved = { ...session(), id: "session-moved", name: "Moved task", targetId: "project-a", projectId: "project-b" };
    const { projectId: _projectId, ...dialogue } = { ...session(), id: "session-dialogue", name: "Dialogue task" };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [projectA, projectB],
        sessions: [moved, dialogue]
      },
      onMoveSessionProject
    });

    const projectGroups = [...rendered.container.querySelectorAll<HTMLElement>(".project-group")];
    expect(projectGroups.find((group) => group.querySelector(".project-group__name")?.textContent === "Project B")?.textContent).toContain("Moved task");
    const source = required(projectGroups.find(group => group.querySelector(".project-group__name")?.textContent === "Project A") ?? null);
    expect(source.querySelector("[data-session-id]")).toBeNull();
    expect(rendered.container.querySelectorAll("[data-session-id='session-moved']")).toHaveLength(1);
    await rendered.rerender({ ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, hideEmptyProjects: true });
    expect(rendered.container.querySelector("[data-project-header='project-a']")).toBeNull();
    expect(rendered.container.querySelector("[data-project-header='project-b']")).not.toBeNull();
    expect([...rendered.container.querySelectorAll(".project-group")].find(group =>
      group.querySelector(".project-group__name")?.textContent === "nav.dialogue")?.textContent).toContain("Dialogue task");

    const row = rendered.container.querySelector<HTMLElement>("[data-session-id='session-moved']")?.closest<HTMLElement>(".session-row");
    const trigger = row?.querySelector<HTMLButtonElement>(".session-menu > button");
    if (trigger === null || trigger === undefined) throw new Error("Session action trigger was not rendered.");
    mockRect(trigger, 240, 120, 28, 28);
    await act(async () => trigger.click());
    let menu = document.body.querySelector<HTMLElement>(".session-menu-popover");
    if (menu === null) throw new Error("Session action menu was not rendered.");
    const projectTrigger = buttonWithText(menu, "session.moveToProject");
    mockRect(projectTrigger, 248, 150, 176, 31);
    projectTrigger.focus();
    await act(async () => projectTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    let projectMenu = document.body.querySelector<HTMLElement>(".session-project-menu-popover");
    if (projectMenu === null) throw new Error("Project submenu was not rendered.");
    const projectList = required(projectMenu.querySelector(".session-project-menu__projects"));
    await act(async () => { projectList.dispatchEvent(new Event("scroll")); });
    expect(projectMenu.isConnected).toBe(true);
    const parentMenu = menu;
    await act(async () => { parentMenu.dispatchEvent(new Event("scroll")); });
    expect(parentMenu.isConnected).toBe(true);
    expect(projectMenu.isConnected).toBe(false);
    await act(async () => projectTrigger.click());
    projectMenu = required(document.body.querySelector<HTMLElement>(".session-project-menu-popover"));
    expect(buttonWithText(projectMenu, "Project B").disabled).toBe(true);
    const projectAButton = buttonWithText(projectMenu, "Project A");
    await act(async () => projectAButton.click());
    expect(onMoveSessionProject).toHaveBeenLastCalledWith(moved, { kind: "project", projectId: "project-a" });

    await act(async () => trigger.click());
    menu = document.body.querySelector<HTMLElement>(".session-menu-popover");
    if (menu === null) throw new Error("Session action menu was not reopened.");
    const reopenedProjectTrigger = buttonWithText(menu, "session.moveToProject");
    mockRect(reopenedProjectTrigger, 248, 150, 176, 31);
    await act(async () => reopenedProjectTrigger.click());
    projectMenu = document.body.querySelector<HTMLElement>(".session-project-menu-popover");
    if (projectMenu === null) throw new Error("Project submenu was not reopened.");
    const dialogueButton = buttonWithText(projectMenu, "session.moveToDialogue");
    await act(async () => dialogueButton.click());
    expect(onMoveSessionProject).toHaveBeenLastCalledWith(moved, { kind: "dialogue" });
  });

  it("opens the original task after its menu scrolls and dismisses the menu on outside scroll or resize", async () => {
    const onOpenSessionWindow = vi.fn();
    const { container } = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { onOpenSessionWindow });
    const row = required(container.querySelector("[data-session-id='session']"));
    const openMenu = async () => {
      await act(async () => {
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 82, clientY: 90 }));
      });
      return required(document.body.querySelector<HTMLElement>(".session-menu-popover"));
    };

    const scrolledMenu = await openMenu();
    await act(async () => { scrolledMenu.dispatchEvent(new Event("scroll")); });
    expect(scrolledMenu.isConnected).toBe(true);
    await act(async () => buttonWithText(scrolledMenu, "session.openNewWindow").click());
    expect(onOpenSessionWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "session" }));
    expect(scrolledMenu.isConnected).toBe(false);

    const outsideScrollMenu = await openMenu();
    await act(async () => { container.dispatchEvent(new Event("scroll")); });
    expect(outsideScrollMenu.isConnected).toBe(false);

    const resizedMenu = await openMenu();
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(resizedMenu.isConnected).toBe(false);
  });

  it("keeps a timed follow-up working until its owner deadline and restores unread on focus without another snapshot", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-25T12:00:00Z");
    vi.setSystemTime(now);
    const task = { ...session(), updatedAt: now, inboxSnoozeAllowed: true, attention: attention("done", 1n),
      inboxAutoRunHoldUntil: now + 1_000 };
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot: scheduleSnapshot([task]) });
    const dot = () => buttonWithText(view.container, "inbox.title").querySelector(".notification-dot");
    await act(async () => vi.advanceTimersByTime(999));
    expect(dot()).toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(dot()).not.toBeNull();
    await view.rerenderSnapshot(scheduleSnapshot([{ ...task, inboxAutoRunHoldUntil: now + 2_000 }]));
    expect(dot()).toBeNull();
    vi.setSystemTime(now + 2_001);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(dot()).not.toBeNull();
    expect(task.attention.unread).toBe(true);
  });

  it("wakes the sidebar inbox dot on a deadline and on focus without another snapshot", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-25T12:00:00Z");
    vi.setSystemTime(now);
    const task = { ...session(), inboxSnoozeAllowed: true, attention: attention("done", 1n), snooze: { setAt: now, until: now + 1_000 } };
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot: scheduleSnapshot([task]) });
    const dot = () => buttonWithText(view.container, "inbox.title").querySelector(".notification-dot");
    expect(dot()).toBeNull();
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(dot()).not.toBeNull();
    await view.rerenderSnapshot(scheduleSnapshot([{ ...task, snooze: { setAt: now, until: now + 2_000 } }]));
    expect(dot()).toBeNull();
    vi.setSystemTime(now + 3_000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(dot()).not.toBeNull();
    await view.rerenderSnapshot(scheduleSnapshot([{ ...task, snooze: { setAt: now } }]));
    expect(dot()).toBeNull();
  });

  it("exposes the online Partner snooze action without ordinary inbox permissions", async () => {
    const task = { ...session(), inboxSnoozeAllowed: false, partnerSnoozeAllowed: true };
    const onSnooze = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot: scheduleSnapshot([task]), onSnooze });
    const row = required(view.container.querySelector<HTMLElement>("[data-session-id='session']"));
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 82, clientY: 90 })));
    const menu = required(document.body.querySelector<HTMLElement>(".session-menu-popover"));
    await act(async () => buttonWithText(menu, "inbox.snooze").click());
    expect(onSnooze).toHaveBeenCalledExactlyOnceWith(task);
  });

  it("keeps the original focused snooze action open and flips its label exactly at the task deadline", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-25T12:00:00Z");
    vi.setSystemTime(now);
    const task = { ...session(), inboxSnoozeAllowed: true, snooze: { setAt: now, until: now + 1_000 } };
    const onSnooze = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot([task]), onSnooze
    });
    const row = required(view.container.querySelector<HTMLElement>("[data-session-id='session']"));
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 82, clientY: 90 })));
    const menu = required(document.body.querySelector<HTMLElement>(".session-menu-popover"));
    const action = buttonWithText(menu, "inbox.wake");
    await act(async () => vi.advanceTimersByTime(999));
    await act(async () => action.focus());
    expect(action.textContent).toBe("inbox.wake");
    await act(async () => vi.advanceTimersByTime(1));
    expect(buttonWithText(menu, "inbox.snooze")).toBe(action);
    expect(document.activeElement).toBe(action);
    expect(onSnooze).not.toHaveBeenCalled();
    await act(async () => action.click());
    expect(onSnooze).toHaveBeenCalledExactlyOnceWith(task);
    expect(onSnooze.mock.calls[0]?.[0]).toBe(task);
    expect(document.body.contains(menu)).toBe(false);
  });

  it("rechecks the open task menu on focus and visibility, follows replacement deadlines and retires revoked actions", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-25T12:00:00Z");
    vi.setSystemTime(now);
    const task = { ...session(), inboxSnoozeAllowed: true, snooze: { setAt: now, until: now + 60_000 } };
    const onSnooze = vi.fn();
    const view = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot([task]), onSnooze
    });
    const trigger = required(view.container.querySelector<HTMLButtonElement>(".session-row .session-menu > button[aria-haspopup='menu']"));
    await act(async () => trigger.click());
    const menu = required(document.body.querySelector<HTMLElement>(".session-menu-popover"));
    const action = buttonWithText(menu, "inbox.wake");
    vi.setSystemTime(now + 61_000);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(action.textContent).toBe("inbox.snooze");
    await view.rerenderSnapshot(scheduleSnapshot([{ ...task, snooze: { setAt: now, until: now + 120_000 } }]));
    expect(buttonWithText(menu, "inbox.wake")).toBe(action);
    vi.setSystemTime(now + 121_000);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(action.textContent).toBe("inbox.snooze");
    await view.rerenderSnapshot(scheduleSnapshot([{ ...task, snooze: { setAt: now } }]));
    expect(buttonWithText(menu, "inbox.wake")).toBe(action);
    await view.rerenderSnapshot(scheduleSnapshot([{ ...task, inboxSnoozeAllowed: false }]));
    expect(menu.isConnected).toBe(true);
    expect(menu.textContent).not.toContain("inbox.wake");
    expect(menu.textContent).not.toContain("inbox.snooze");
    expect(onSnooze).not.toHaveBeenCalled();
  });

  it("keeps a cancelled deletion selected and releases only confirmed or unresolved rows after review", async () => {
    const onBulkDelete = vi.fn<NonNullable<SidebarProps["onBulkDelete"]>>();
    const sessions = ["a", "b", "c"].map(id => ({ ...session(), id, name: id }));
    const { container } = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot(sessions), onBulkDelete
    });
    for (const id of ["a", "b", "c"]) {
      const row = container.querySelector<HTMLButtonElement>(`[data-session-id="${id}"]`)!;
      await act(async () => row.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 })));
    }
    const review = () => container.querySelector<HTMLButtonElement>(".sidebar-bulk-actions button[aria-label='session.delete']")!.click();
    await act(review);
    expect(container.querySelectorAll(".session-row.is-selected")).toHaveLength(3);
    await act(review);
    expect(onBulkDelete).toHaveBeenCalledTimes(2);
    const [submitted, settle] = onBulkDelete.mock.calls[1]!;
    expect(submitted).toEqual(sessions);
    await act(async () => settle(new Set(["a", "c"])));
    expect(container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);
    expect(container.querySelector(".session-row.is-selected [data-session-id='b']")).not.toBeNull();
  });

  it("opens the task menu at the row context point and supports synchronous selection, inline rename, bulk actions, and quick archive", async () => {
    const onNavigate = vi.fn();
    const onRename = vi.fn();
    const onArchive = vi.fn();
    const onTaskBatch = vi.fn();
    const sessions = [
      { ...session(), id: "session-a", name: "Alpha" },
      { ...session(), id: "session-b", name: "Beta" },
      { ...session(), id: "session-c", name: "Gamma" }
    ];
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions
      },
      onNavigate,
      onRename,
      onArchive,
      onTaskBatch
    });

    const first = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session-a']");
    const last = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session-c']");
    if (first === null || last === null) throw new Error("Task rows were not rendered.");
    const contextMenu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 82, clientY: 90 });
    await act(async () => first.dispatchEvent(contextMenu));
    expect(contextMenu.defaultPrevented).toBe(true);
    expect(document.body.querySelector<HTMLElement>(".session-menu-popover")?.style.left).toBe("82px");
    await act(async () => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));

    await act(async () => first.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 })));
    await act(async () => last.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true, detail: 1 })));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(3);
    expect(onNavigate).not.toHaveBeenCalled();
    const bulkArchive = rendered.container.querySelector<HTMLButtonElement>(`.sidebar-bulk-actions button[aria-label='session.archive']`);
    if (bulkArchive === null) throw new Error("Bulk archive action was not rendered.");
    await act(async () => bulkArchive.click());
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(3);
    expect(onTaskBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessions, archived: true, group: expect.objectContaining({ scope: expect.objectContaining({ group: { case: "selection", value: true } }) })
    }));
    await act(async () => onTaskBatch.mock.calls[0]![0].onSettled(new Set([sessions[0]!.id, sessions[2]!.id])));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);
    expect(rendered.container.querySelector(`.session-row.is-selected [data-session-id="${sessions[1]!.id}"]`)).not.toBeNull();

    await act(async () => {
      first.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      first.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      first.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "session", sessionId: "session-a" });
    expect(onRename).not.toHaveBeenCalled();

    const doubleClickRenameInput = rendered.container.querySelector<HTMLInputElement>(".session-row__rename-input");
    if (doubleClickRenameInput === null) throw new Error("Inline rename input was not rendered after double-click.");
    await act(async () => {
      setNativeValue(doubleClickRenameInput, "Alpha renamed");
      doubleClickRenameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
    });
    expect(onRename).not.toHaveBeenCalled();
    expect(doubleClickRenameInput.isConnected).toBe(true);
    expect(doubleClickRenameInput.value).toBe("Alpha renamed");
    await act(async () => {
      doubleClickRenameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      doubleClickRenameInput.blur();
    });
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenLastCalledWith(sessions[0], "Alpha renamed");

    const renamedRow = rendered.container.querySelector<HTMLElement>("[data-session-id='session-a']")?.closest<HTMLElement>(".session-row");
    const menuTrigger = renamedRow?.querySelector<HTMLButtonElement>(".session-menu > button");
    if (menuTrigger === null || menuTrigger === undefined) throw new Error("Task menu trigger was not restored after rename.");
    mockRect(menuTrigger, 240, 120, 28, 28);
    await act(async () => menuTrigger.click());
    const menu = document.body.querySelector<HTMLElement>(".session-menu-popover");
    if (menu === null) throw new Error("Task menu was not rendered for inline rename.");
    await act(async () => buttonWithText(menu, "session.rename").click());
    const menuRenameInput = rendered.container.querySelector<HTMLInputElement>(".session-row__rename-input");
    if (menuRenameInput === null) throw new Error("Task menu did not start inline rename.");
    await act(async () => {
      setNativeValue(menuRenameInput, "Discard this title");
      menuRenameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(rendered.container.querySelector(".session-row__rename-input")).toBeNull();

    const blurRenameButton = rendered.container.querySelector<HTMLButtonElement>("[data-session-id='session-a']");
    if (blurRenameButton === null) throw new Error("Task row was not restored after cancelling rename.");
    await act(async () => blurRenameButton.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
    const blurRenameInput = rendered.container.querySelector<HTMLInputElement>(".session-row__rename-input");
    if (blurRenameInput === null) throw new Error("Inline rename input was not restored for blur commit.");
    await act(async () => {
      setNativeValue(blurRenameInput, "Alpha blurred");
      blurRenameInput.blur();
    });
    expect(onRename).toHaveBeenCalledTimes(2);
    expect(onRename).toHaveBeenLastCalledWith(sessions[0], "Alpha blurred");

    const quickArchive = rendered.container.querySelector<HTMLElement>("[data-session-id='session-a']")?.closest(".session-row")?.querySelector<HTMLButtonElement>(".session-row__quick-archive");
    if (quickArchive === null || quickArchive === undefined) throw new Error("Quick archive action was not rendered.");
    await act(async () => quickArchive.click());
    expect(onArchive).toHaveBeenCalledWith(sessions[0]);
  });

  it("fills an inline AI title draft without submitting and keeps its generation button keyboard accessible", async () => {
    const result = deferredTitle();
    const onRename = vi.fn();
    const onSuggestTitle = vi.fn<NonNullable<SidebarProps["onSuggestTitle"]>>(() => result.promise);
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: titleSuggestionSnapshot(),
      onRename,
      onSuggestTitle
    });
    const input = await beginTitleRename(rendered.container);
    await act(async () => setNativeValue(input, "Manual draft"));
    const magic = required(rendered.container.querySelector<HTMLButtonElement>(".session-row__rename-magic"));
    await act(async () => magic.focus());
    expect(input.isConnected).toBe(true);
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => magic.click());
    expect(magic.disabled).toBe(false);
    expect(magic.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(magic);
    await act(async () => magic.click());
    expect(onSuggestTitle).toHaveBeenCalledOnce();
    expect(onSuggestTitle.mock.calls[0]?.[0].id).toBe("session");
    await act(async () => result.resolve({ title: "Generated title", status: "ok" }));
    expect(input.value).toBe("Generated title");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("Generated title".length);
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })));
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.blur();
    });
    expect(onRename).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "session" }), "Generated title");
  });

  it("preserves an inline AI title draft through failures until an explicit retry", async () => {
    const onSuggestTitle = vi.fn<NonNullable<SidebarProps["onSuggestTitle"]>>()
      .mockResolvedValueOnce({ title: "", status: "no_material" })
      .mockRejectedValueOnce(new Error("Connection failed."))
      .mockResolvedValueOnce({ title: "Retried title", status: "ok" });
    const onRename = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: titleSuggestionSnapshot(), onRename, onSuggestTitle
    });
    const input = await beginTitleRename(rendered.container);
    await act(async () => setNativeValue(input, "Keep my title"));
    const magic = required(rendered.container.querySelector<HTMLButtonElement>(".session-row__rename-magic"));
    await act(async () => magic.click());
    expect(input.value).toBe("Keep my title");
    expect(rendered.container.querySelector(".session-row__rename-notice")?.textContent).toBe("session.generateTitleNoMaterial");
    await act(async () => magic.click());
    expect(input.value).toBe("Keep my title");
    expect(rendered.container.querySelector(".session-row__rename-notice")?.textContent).toBe("session.generateTitleFailed");
    expect(onSuggestTitle).toHaveBeenCalledTimes(2);
    await act(async () => magic.click());
    expect(onSuggestTitle).toHaveBeenCalledTimes(3);
    expect(input.value).toBe("Retried title");
    expect(rendered.container.querySelector(".session-row__rename-notice")).toBeNull();
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => input.blur());
    expect(onRename).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "session" }), "Retried title");
  });

  it("discards inline AI title results after manual edits, Escape, task changes, and node changes", async () => {
    const pending: Array<ReturnType<typeof deferredTitle>> = [];
    const signals: AbortSignal[] = [];
    const onSuggestTitle = vi.fn((_session: SessionView, signal: AbortSignal) => {
      const result = deferredTitle();
      pending.push(result);
      signals.push(signal);
      return result.promise;
    });
    const onRename = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: titleSuggestionSnapshot(), activeSessionId: "session", onRename, onSuggestTitle
    });
    let input = await beginTitleRename(rendered.container);
    const generate = async (): Promise<HTMLButtonElement> => {
      const magic = required(rendered.container.querySelector<HTMLButtonElement>(".session-row__rename-magic"));
      await act(async () => magic.click());
      return magic;
    };
    await generate();
    await act(async () => setNativeValue(input, "Manual replacement"));
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => pending[0]!.resolve({ title: "Superseded", status: "ok" }));
    expect(input.value).toBe("Manual replacement");
    const magic = await generate();
    await act(async () => {
      magic.focus();
      magic.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(signals[1]?.aborted).toBe(true);
    expect(rendered.container.querySelector(".session-row__rename-input")).toBeNull();
    input = await beginTitleRename(rendered.container);
    await act(async () => pending[1]!.resolve({ title: "Cancelled", status: "ok" }));
    expect(input.value).toBe(session().name);

    await generate();
    await rendered.rerenderActiveSessionId("another-task");
    expect(signals[2]?.aborted).toBe(true);
    expect(rendered.container.querySelector(".session-row__rename-input")).toBeNull();
    await act(async () => pending[2]!.resolve({ title: "Old task", status: "ok" }));
    input = await beginTitleRename(rendered.container);
    expect(input.value).toBe(session().name);
    await generate();
    await rendered.rerenderOwnerId("other-node");
    expect(signals[3]?.aborted).toBe(true);
    expect(rendered.container.querySelector(".session-row__rename-input")).toBeNull();
    await act(async () => pending[3]!.resolve({ title: "Old node", status: "ok" }));
    input = await beginTitleRename(rendered.container);
    expect(input.value).toBe(session().name);
    expect(onRename).not.toHaveBeenCalled();
  });

  it("does not offer inline AI title generation without its declared capability", async () => {
    const onSuggestTitle = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { onSuggestTitle });
    await beginTitleRename(rendered.container);
    expect(rendered.container.querySelector(".session-row__rename-magic")).toBeNull();
    expect(onSuggestTitle).not.toHaveBeenCalled();
  });

  it("retires hidden and foreign-owner selections before bulk actions", async () => {
    const onTaskBatch = vi.fn();
    const first = { ...session(), id: "session-a", name: "Alpha", backendId: "backend-a" };
    const second = { ...session(), id: "session-b", name: "Beta", backendId: "backend-b" };
    const snapshot = {
      ...emptySnapshot(),
      revision: 1n,
      server: { name: "Orchestrator", version: "test", health: "healthy" as const },
      backends: [
        { id: "backend-a", name: "Backend A", version: "1", health: "healthy" as const, capabilities: new Map() },
        { id: "backend-b", name: "Backend B", version: "1", health: "healthy" as const, capabilities: new Map() }
      ],
      targets: [{ id: "target", backendId: "backend-a", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
      sessions: [first, second]
    };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot,
      onTaskBatch
    });

    await act(async () => {
      required(rendered.container.querySelector<HTMLElement>("[data-session-id='session-a']"))
        .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
      required(rendered.container.querySelector<HTMLElement>("[data-session-id='session-b']"))
        .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
    });
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(2);

    await rendered.rerender({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      backendId: "backend-a"
    });
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);
    await act(async () => required(rendered.container.querySelector<HTMLButtonElement>(".sidebar-bulk-actions button[aria-label='session.archive']")).click());
    expect(onTaskBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessions: [first] }));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);
    await act(async () => onTaskBatch.mock.calls[0]![0].onSettled(new Set([first.id])));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(0);

    await rendered.rerender(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences);
    await act(async () => required(rendered.container.querySelector<HTMLElement>("[data-session-id='session-a']"))
      .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 })));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);

    const search = required(rendered.container.querySelector<HTMLInputElement>("#conversation-search-input"));
    await act(async () => setNativeValue(search, "Alpha"));
    expect(rendered.container.querySelector(".sidebar-bulk-actions")).toBeNull();
    await act(async () => setNativeValue(search, ""));
    await act(async () => required(rendered.container.querySelector<HTMLElement>("[data-session-id='session-a']"))
      .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 })));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);

    await rendered.rerenderOwnerId("other-server");
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(0);
    expect(rendered.container.querySelector(".sidebar-bulk-actions")).toBeNull();
    expect(onTaskBatch).toHaveBeenCalledTimes(1);
  });

  it("submits a Shift range in the current filtered and sorted render order", async () => {
    const onTaskBatch = vi.fn();
    const oldest = { ...session(), id: "oldest", name: "Oldest", updatedAt: 10 };
    const newest = { ...session(), id: "newest", name: "Newest", updatedAt: 30 };
    const middle = { ...session(), id: "middle", name: "Middle", updatedAt: 20 };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: [oldest, newest, middle]
      },
      onTaskBatch
    });
    const renderedOrder = [...rendered.container.querySelectorAll<HTMLElement>(".sidebar-main-view [data-session-id]")]
      .map((element) => element.dataset.sessionId);
    expect(renderedOrder).toEqual(["newest", "middle", "oldest"]);

    await act(async () => required(rendered.container.querySelector<HTMLElement>("[data-session-id='newest']"))
      .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 })));
    await act(async () => required(rendered.container.querySelector<HTMLElement>("[data-session-id='oldest']"))
      .dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true, detail: 1 })));
    await act(async () => required(rendered.container.querySelector<HTMLButtonElement>(".sidebar-bulk-actions button[aria-label='session.archive']")).click());
    expect(onTaskBatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessions: [newest, middle, oldest] }));
  });

  it("retires a selection when the active profile changes on the same server", async () => {
    const firstProfile = { id: "profile-a", deviceId: "device-a", serverId: "server", name: "A", origin: "http://127.0.0.1:1" };
    const secondProfile = { id: "profile-b", deviceId: "device-b", serverId: "server", name: "B", origin: "http://127.0.0.1:2" };
    const machineControl = (activeProfile: typeof firstProfile): NonNullable<SidebarProps["machineControl"]> => ({
      profiles: [firstProfile, secondProfile],
      activeProfile,
      presenceByProfile: { "profile-a": activeProfile.id === "profile-a" ? "current" : "online", "profile-b": activeProfile.id === "profile-b" ? "current" : "online" },
      caches: [],
      selection: "all",
      onSelectionChange: vi.fn(),
      onRefresh: vi.fn(),
      onSwitch: vi.fn(),
      onOpenCachedSession: vi.fn(),
      onOpenMessageMatch: vi.fn()
    });
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      machineControl: machineControl(firstProfile)
    });
    await act(async () => required(rendered.container.querySelector<HTMLElement>("[data-session-id='session']"))
      .dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 })));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(1);

    await rendered.rerenderMachineControl(machineControl(secondProfile));
    expect(rendered.container.querySelectorAll(".session-row.is-selected")).toHaveLength(0);
    expect(rendered.container.querySelector(".sidebar-bulk-actions")).toBeNull();
  });

  it("uses card row-major order and excludes hidden or remote-cache rows from range authority", () => {
    const root = document.createElement("div");
    const group = root.appendChild(document.createElement("div"));
    group.dataset.sidebarCardOrder = "row-major";
    for (const [id, order, hidden] of [
      ["a", 0, false],
      ["c", 2, false],
      ["b", 1, false],
      ["hidden", 3, true]
    ] as const) {
      const card = group.appendChild(document.createElement("div"));
      card.dataset.sidebarRowOrder = String(order);
      if (hidden) card.hidden = true;
      const row = card.appendChild(document.createElement("div"));
      row.className = "session-row";
      const button = row.appendChild(document.createElement("button"));
      button.dataset.sessionId = id;
    }
    const cssHidden = root.appendChild(document.createElement("div"));
    cssHidden.style.display = "none";
    const cssHiddenRow = cssHidden.appendChild(document.createElement("div"));
    cssHiddenRow.className = "session-row";
    const cssHiddenButton = cssHiddenRow.appendChild(document.createElement("button"));
    cssHiddenButton.dataset.sessionId = "css-hidden";
    const remoteRow = root.appendChild(document.createElement("div"));
    remoteRow.className = "session-row";
    const remoteButton = remoteRow.appendChild(document.createElement("button"));
    remoteButton.dataset.sessionId = "hidden";
    remoteButton.dataset.machineProfile = "remote-profile";
    expect(visibleSidebarSessionIds(root)).toEqual(["a", "b", "c"]);
  });

  it("scrolls the active task row into the nearest visible position", async () => {
    const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
    try {
      await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
        activeSessionId: "session"
      });
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
    } finally {
      if (original === undefined) delete (Element.prototype as Partial<Element>).scrollIntoView;
      else Object.defineProperty(Element.prototype, "scrollIntoView", original);
    }
  });

  it("collapses project, dialogue, and flat lists to five old tasks and resets Show all after a section collapse", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-26T12:00:00.000Z"));
    const oldTime = Date.parse("2026-08-20T12:00:00.000Z");
    const projectSessions = Array.from({ length: 8 }, (_, index) => ({
      ...session(),
      id: `project-${index}`,
      name: `Project task ${index}`,
      updatedAt: oldTime - index
    }));
    const dialogueSessions = Array.from({ length: 8 }, (_, index) => {
      const { projectId: _projectId, ...dialogue } = {
        ...session(),
        id: `dialogue-${index}`,
        name: `Dialogue task ${index}`,
        updatedAt: oldTime - index
      };
      return dialogue;
    });
    const snapshot = {
      ...emptySnapshot(),
      revision: 1n,
      server: { name: "Orchestrator", version: "test", health: "healthy" as const },
      backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy" as const, capabilities: new Map() }],
      targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
      sessions: [...projectSessions, ...dialogueSessions]
    };
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), { snapshot });
    const projectGroup = [...rendered.container.querySelectorAll<HTMLElement>(".project-group")]
      .find((group) => group.querySelector(".project-group__name")?.textContent === "Project");
    const dialogueGroup = rendered.container.querySelector<HTMLElement>(".project-group--dialogue");
    if (projectGroup === undefined || dialogueGroup === null) throw new Error("Project and Dialogue groups were not rendered.");

    expect(projectGroup.querySelectorAll("[data-session-id]")).toHaveLength(5);
    expect(dialogueGroup.querySelectorAll("[data-session-id]")).toHaveLength(5);
    await act(async () => buttonWithText(projectGroup, "nav.showAllTasks").click());
    await act(async () => buttonWithText(dialogueGroup, "nav.showAllTasks").click());
    expect(projectGroup.querySelectorAll("[data-session-id]")).toHaveLength(8);
    expect(dialogueGroup.querySelectorAll("[data-session-id]")).toHaveLength(8);

    await rendered.rerenderOwnerLayouts({
      owner: {
        ...DEFAULT_SIDEBAR_OWNER_LAYOUT,
        collapsedProjectIds: ["target"],
        collapsedDialogue: true
      }
    });
    await rendered.rerenderOwnerLayouts({ owner: DEFAULT_SIDEBAR_OWNER_LAYOUT });
    expect(projectGroup.querySelectorAll("[data-session-id]")).toHaveLength(5);
    expect(dialogueGroup.querySelectorAll("[data-session-id]")).toHaveLength(5);

    const flat = await renderSidebar({
      ...DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences,
      groupBy: "flat"
    }, vi.fn(), { snapshot: { ...snapshot, sessions: projectSessions } });
    expect(flat.container.querySelectorAll(".session-section--flat [data-session-id]")).toHaveLength(5);
    expect(buttonWithText(flat.container, "nav.showAllTasks")).toBeDefined();
  });

  it("groups fresh schedule runs and exposes their schedule controls", async () => {
    const operations: string[] = [];
    const onNavigate = vi.fn();
    const onRunSchedule = vi.fn(async () => undefined);
    const onToggleSchedule = vi.fn(async () => undefined);
    const onDeleteSchedule = vi.fn(async (_schedule: ScheduleView, disposition: "keep" | "archive" | "delete") => { operations.push(disposition); });
    const onOwnerLayoutChange = vi.fn();
    const runs = [
      { ...session(), id: "run-new", name: "Newest run", updatedAt: 20, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } },
      { ...session(), id: "run-old", name: "Older run", updatedAt: 10, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } }
    ];
    const daily = schedule("daily", []);
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: {
        ...emptySnapshot(),
        revision: 1n,
        server: { name: "Orchestrator", version: "test", health: "healthy" },
        backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
        targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
        sessions: runs,
        schedules: [daily]
      },
      onNavigate,
      onRunSchedule,
      onToggleSchedule,
      onDeleteSchedule,
      onPreviewScheduleDeletion: async () => ({ generatedSessionIds: runs.map((run) => run.id), inflightCount: 0, worktreeRemoval: { clean: runs.length, dirty: 0, unknown: 0 } }),
      onSidebarOwnerLayoutChange: onOwnerLayoutChange
    });

    let group = required(rendered.container.querySelector<HTMLElement>("[data-schedule-group-id='daily']"));
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(0);

    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__main")).click());
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "session", sessionId: "run-new" });
    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__schedule")).click());
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "schedules", scheduleId: "daily" });

    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__toggle")).click());
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(2);
    await act(async () => required(rendered.container.querySelector<HTMLButtonElement>(".sidebar-list-settings__fold")).click());
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(0);
    expect(onOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedProjectIds: ["target"], collapsedDialogue: false });
    await rendered.rerenderOwnerLayouts({ owner: { ...DEFAULT_SIDEBAR_OWNER_LAYOUT, collapsedProjectIds: ["target"] } });
    const expandAll = required(rendered.container.querySelector<HTMLButtonElement>(".sidebar-list-settings__fold"));
    expect(expandAll.getAttribute("aria-label")).toBe("nav.expandAllGroups");
    await act(async () => expandAll.click());
    expect(onOwnerLayoutChange).toHaveBeenLastCalledWith({ collapsedProjectIds: [], collapsedDialogue: false });
    await rendered.rerenderOwnerLayouts({ owner: DEFAULT_SIDEBAR_OWNER_LAYOUT });
    group = required(rendered.container.querySelector<HTMLElement>("[data-schedule-group-id='daily']"));
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(2);
    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__run")).click());
    expect(onRunSchedule).toHaveBeenCalledWith(daily);

    const menu = required(group.querySelector<HTMLDetailsElement>(".schedule-session-group__menu"));
    await act(async () => required(menu.querySelector<HTMLElement>("summary")).click());
    await act(async () => buttonWithText(menu, "common.disable").click());
    expect(onToggleSchedule).toHaveBeenCalledWith(daily);

    await act(async () => required(menu.querySelector<HTMLElement>("summary")).click());
    await act(async () => buttonWithText(menu, "common.delete").click());
    let dialog = required(document.body.querySelector<HTMLElement>(".schedule-delete-dialog"));
    expect(dialog.textContent).toContain("scheduler.deleteGeneratedCount");
    expect(buttonWithText(dialog, "scheduler.deleteOptionKeep").getAttribute("aria-checked")).toBe("true");
    await act(async () => buttonWithText(dialog, "scheduler.deleteConfirm").click());
    expect(onDeleteSchedule).toHaveBeenCalledWith(daily, "keep");
    expect(operations).toEqual(["keep"]);

    await act(async () => required(menu.querySelector<HTMLElement>("summary")).click());
    await act(async () => buttonWithText(menu, "common.delete").click());
    dialog = required(document.body.querySelector<HTMLElement>(".schedule-delete-dialog"));
    await act(async () => buttonWithText(dialog, "scheduler.deleteOptionArchive").click());
    await act(async () => buttonWithText(dialog, "scheduler.deleteConfirm").click());
    expect(onDeleteSchedule).toHaveBeenLastCalledWith(daily, "archive");
    expect(operations).toEqual(["keep", "archive"]);

    await act(async () => required(menu.querySelector<HTMLElement>("summary")).click());
    await act(async () => buttonWithText(menu, "common.delete").click());
    dialog = required(document.body.querySelector<HTMLElement>(".schedule-delete-dialog"));
    await act(async () => buttonWithText(dialog, "scheduler.deleteOptionDelete").click());
    await act(async () => buttonWithText(dialog, "scheduler.deleteConfirmWithTasks").click());
    expect(onDeleteSchedule).toHaveBeenLastCalledWith(daily, "delete");
    expect(operations).toEqual(["keep", "archive", "delete"]);
  });

  it("does not dispose generated tasks when deleting their schedule fails", async () => {
    const runs = [
      { ...session(), id: "run-new", updatedAt: 20, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } },
      { ...session(), id: "run-old", updatedAt: 10, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } }
    ];
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot(runs),
      onDeleteSchedule: vi.fn(async () => { throw new Error("schedule delete failed"); }),
      onPreviewScheduleDeletion: async () => ({ generatedSessionIds: runs.map((run) => run.id), inflightCount: 0, worktreeRemoval: { clean: runs.length, dirty: 0, unknown: 0 } })
    });
    const group = required(rendered.container.querySelector<HTMLElement>("[data-schedule-group-id='daily']"));
    const menu = required(group.querySelector<HTMLDetailsElement>(".schedule-session-group__menu"));

    await act(async () => required(menu.querySelector<HTMLElement>("summary")).click());
    await act(async () => buttonWithText(menu, "common.delete").click());
    const dialog = required(document.body.querySelector<HTMLElement>(".schedule-delete-dialog"));
    await act(async () => buttonWithText(dialog, "scheduler.deleteOptionArchive").click());
    await act(async () => buttonWithText(dialog, "scheduler.deleteConfirm").click());

    expect(document.body.querySelector(".schedule-delete-dialog")).not.toBeNull();
  });

  it("uses the latest run status while expanded and the whole-group status while collapsed", async () => {
    const runs = [
      { ...session(), id: "latest", updatedAt: 20, automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } },
      { ...session(), id: "older-error", updatedAt: 10, attention: attention("error", 1n), automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" } }
    ];
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot(runs),
      onDeleteSchedule: vi.fn(async () => undefined)
    });
    const group = required(rendered.container.querySelector<HTMLElement>("[data-schedule-group-id='daily']"));
    const headerStatus = (): HTMLElement | null => group.querySelector(".schedule-session-group__status [data-sidebar-right-status]");

    expect(headerStatus()?.dataset.sidebarRightStatus).toBe("error");
    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__toggle")).click());
    expect(headerStatus()).toBeNull();
    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__toggle")).click());
    expect(headerStatus()?.dataset.sidebarRightStatus).toBe("error");
  });

  it("resets a group's show-all state when its focus anchor leaves or its fold changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-25T12:00:00.000Z"));
    const runs = Array.from({ length: 7 }, (_, index) => ({
      ...session(),
      id: `run-${index}`,
      updatedAt: Date.parse("2026-08-20T12:00:00.000Z") - index,
      attention: attention("error", BigInt(index + 1)),
      automationOrigin: { kind: "scheduler" as const, scheduleId: "daily" }
    }));
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      snapshot: scheduleSnapshot(runs),
      activeSessionId: "outside",
      onDeleteSchedule: vi.fn(async () => undefined)
    });
    const group = required(rendered.container.querySelector<HTMLElement>("[data-schedule-group-id='daily']"));

    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(5);
    await act(async () => buttonWithText(group, "nav.showAllTasks").click());
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(7);
    await rendered.rerenderActiveSessionId("run-0");
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(7);
    await rendered.rerenderActiveSessionId("outside-again");
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(5);

    await act(async () => buttonWithText(group, "nav.showAllTasks").click());
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(7);
    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__toggle")).click());
    await act(async () => required(group.querySelector<HTMLButtonElement>(".schedule-session-group__toggle")).click());
    expect(group.querySelectorAll("[data-session-id]")).toHaveLength(5);
  });

  it("requests drawer closure after every route-bearing primary navigation action", async () => {
    const onNavigate = vi.fn();
    const onNewTask = vi.fn();
    const onClose = vi.fn();
    const rendered = await renderSidebar(DEFAULT_UI_PREFERENCES.sidebarDisplayPreferences, vi.fn(), {
      onNavigate,
      onNewTask,
      onClose
    });

    const routes = [
      ["nav.projects", { kind: "projects" }],
      ["nav.schedules", { kind: "schedules" }],
      ["nav.tools", { kind: "tools" }],
      ["nav.settings", { kind: "settings" }]
    ] as const;
    for (const [label, route] of routes) {
      await act(async () => buttonWithText(rendered.container, label).click());
      expect(onNavigate).toHaveBeenLastCalledWith(route);
    }

    await act(async () => required(rendered.container.querySelector<HTMLButtonElement>(".server-summary")).click());
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: "session" });
    await act(async () => required(rendered.container.querySelector<HTMLButtonElement>(".new-task-button")).click());
    expect(onNewTask).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledTimes(routes.length + 2);
  });
});

interface SidebarRenderOptions {
  readonly t?: Translator;
  readonly snapshot?: SidebarProps["snapshot"];
  readonly pairedDraftSessionIds?: SidebarProps["pairedDraftSessionIds"];
  readonly activeSessionId?: string;
  readonly mode?: SidebarProps["mode"];
  readonly partnerController?: SidebarProps["partnerController"];
  readonly sidebarOwnerLayouts?: SidebarProps["sidebarOwnerLayouts"];
  readonly onMoveSessionProject?: SidebarProps["onMoveSessionProject"];
  readonly onOpenSessionWindow?: SidebarProps["onOpenSessionWindow"];
  readonly onNavigate?: SidebarProps["onNavigate"];
  readonly onNewTask?: SidebarProps["onNewTask"];
  readonly onNewTaskInTarget?: SidebarProps["onNewTaskInTarget"];
  readonly onNewDialogue?: SidebarProps["onNewDialogue"];
  readonly onClose?: SidebarProps["onClose"];
  readonly onRename?: SidebarProps["onRename"];
  readonly onSuggestTitle?: SidebarProps["onSuggestTitle"];
  readonly onPinTarget?: SidebarProps["onPinTarget"];
  readonly onRenameTarget?: SidebarProps["onRenameTarget"];
  readonly onRemoveTarget?: SidebarProps["onRemoveTarget"];
  readonly onTaskBatch?: SidebarProps["onTaskBatch"];
  readonly onBulkDelete?: SidebarProps["onBulkDelete"];
  readonly onSearchMessages?: SidebarProps["onSearchMessages"];
  readonly onSearchRemoteMessages?: SidebarProps["onSearchRemoteMessages"];
  readonly onCopyTargetLink?: SidebarProps["onCopyTargetLink"];
  readonly onArchive?: SidebarProps["onArchive"];
  readonly onSnooze?: SidebarProps["onSnooze"];
  readonly onCompleteInboxTask?: SidebarProps["onCompleteInboxTask"];
  readonly onSidebarOwnerLayoutChange?: SidebarProps["onSidebarOwnerLayoutChange"];
  readonly onRunSchedule?: SidebarProps["onRunSchedule"];
  readonly onToggleSchedule?: SidebarProps["onToggleSchedule"];
  readonly onPreviewScheduleDeletion?: SidebarProps["onPreviewScheduleDeletion"];
  readonly onDeleteSchedule?: SidebarProps["onDeleteSchedule"];
  readonly machineControl?: SidebarProps["machineControl"];
}

function activeProfileMachineControl(profileId: string): NonNullable<SidebarProps["machineControl"]> {
  const activeProfile = {
    id: profileId,
    deviceId: `device-${profileId}`,
    serverId: `server-${profileId}`,
    name: "Local",
    origin: "http://127.0.0.1:1"
  };
  return {
    profiles: [activeProfile],
    activeProfile,
    presenceByProfile: { [profileId]: "current" },
    caches: [],
    selection: "all",
    onSelectionChange: vi.fn(),
    onRefresh: vi.fn(),
    onSwitch: vi.fn(),
    onOpenCachedSession: vi.fn(),
    onOpenMessageMatch: vi.fn()
  };
}

async function renderSidebar(
  preferences: SidebarDisplayPreferences,
  onPreferencesChange: SidebarProps["onSidebarDisplayPreferencesChange"],
  options: SidebarRenderOptions = {}
): Promise<{
  readonly container: HTMLDivElement;
  readonly rerender: (next: SidebarDisplayPreferences) => Promise<void>;
  readonly rerenderOwnerLayouts: (next: SidebarProps["sidebarOwnerLayouts"]) => Promise<void>;
  readonly rerenderActiveSessionId: (next: string | undefined) => Promise<void>;
  readonly rerenderSnapshot: (next: SidebarProps["snapshot"]) => Promise<void>;
  readonly rerenderOwnerId: (next: string) => Promise<void>;
  readonly rerenderMachineControl: (next: SidebarProps["machineControl"]) => Promise<void>;
}> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const noop = vi.fn();
  let snapshot = options.snapshot ?? {
    ...emptySnapshot(),
    revision: 1n,
    server: { name: "Orchestrator", version: "test", health: "healthy" as const },
    backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy" as const, capabilities: new Map() }],
    targets: [{
      id: "target",
      backendId: "backend",
      name: "Project",
      workspaceId: "workspace",
      revision: 1n,
      workspaceName: "Project",
      trusted: true,
      pinned: false,
      archived: false
    }],
    sessions: [session()]
  };
  let currentPreferences = preferences;
  let currentOwnerLayouts = options.sidebarOwnerLayouts ?? DEFAULT_UI_PREFERENCES.sidebarOwnerLayouts;
  let currentActiveSessionId = options.activeSessionId;
  let currentOwnerId = "owner";
  let currentMachineControl = options.machineControl;
  const render = async (next: SidebarDisplayPreferences, ownerLayouts: SidebarProps["sidebarOwnerLayouts"], nextActiveSessionId: string | undefined): Promise<void> => {
    currentPreferences = next;
    currentOwnerLayouts = ownerLayouts;
    currentActiveSessionId = nextActiveSessionId;
    await act(async () => root.render(<Sidebar
      snapshot={snapshot}
      partnerController={options.partnerController}
      pairedDraftSessionIds={options.pairedDraftSessionIds}
      activeSessionId={nextActiveSessionId}
      route={{ kind: "session" }}
      locale="en"
      messageSearchSort="relevance"
      sidebarOwnerId={currentOwnerId}
      sidebarDisplayPreferences={next}
      sidebarOwnerLayouts={ownerLayouts}
      open
      mode={options.mode ?? "expanded"}
      width={320}
      searchInputRef={createRef<HTMLInputElement>()}
      t={options.t ?? ((key: string) => key) as Translator}
      probeRuntimeActivity={async () => false}
      onNavigate={options.onNavigate ?? noop}
      onNewTask={options.onNewTask ?? noop}
      onNewTaskInTarget={options.onNewTaskInTarget}
      onNewDialogue={options.onNewDialogue}
      onRename={options.onRename ?? noop}
      onSuggestTitle={options.onSuggestTitle}
      onPin={noop}
      onPinTarget={options.onPinTarget ?? noop}
      onRenameTarget={options.onRenameTarget}
      onRemoveTarget={options.onRemoveTarget}
      onTaskBatch={options.onTaskBatch}
      onBulkDelete={options.onBulkDelete}
      onCopyTargetLink={options.onCopyTargetLink}
      onArchive={options.onArchive ?? noop}
      onSnooze={options.onSnooze}
      {...(options.onCompleteInboxTask === undefined ? {} : { onCompleteInboxTask: options.onCompleteInboxTask })}
      onDelete={noop}
      onRunSchedule={options.onRunSchedule}
      onToggleSchedule={options.onToggleSchedule}
      onPreviewScheduleDeletion={options.onPreviewScheduleDeletion}
      onDeleteSchedule={options.onDeleteSchedule}
      onMoveSessionProject={options.onMoveSessionProject}
      onOpenSessionWindow={options.onOpenSessionWindow}
      onSearchMessages={options.onSearchMessages ?? (async () => [])}
      onSearchRemoteMessages={options.onSearchRemoteMessages}
      onMessageSearchSortChange={noop}
      onSidebarDisplayPreferencesChange={onPreferencesChange}
      onSidebarOwnerLayoutChange={options.onSidebarOwnerLayoutChange ?? noop}
      onOpenMessageMatch={noop}
      onClose={options.onClose ?? noop}
      onHide={noop}
      onCollapse={noop}
      onExpand={noop}
      onResizePointerDown={noop}
      onResizePointerMove={noop}
      onResizePointerUp={noop}
      onResizePointerCancel={noop}
      onResizeKeyDown={noop}
      onResetWidth={noop}
      onDisconnect={noop}
      machineControl={currentMachineControl}
    />));
  };
  await render(currentPreferences, currentOwnerLayouts, currentActiveSessionId);
  return {
    container,
    rerender: (next) => render(next, currentOwnerLayouts, currentActiveSessionId),
    rerenderOwnerLayouts: (next) => render(currentPreferences, next, currentActiveSessionId),
    rerenderActiveSessionId: (next) => render(currentPreferences, currentOwnerLayouts, next),
    rerenderSnapshot: (next) => { snapshot = next; return render(currentPreferences, currentOwnerLayouts, currentActiveSessionId); },
    rerenderOwnerId: (next) => { currentOwnerId = next; return render(currentPreferences, currentOwnerLayouts, currentActiveSessionId); },
    rerenderMachineControl: (next) => { currentMachineControl = next; return render(currentPreferences, currentOwnerLayouts, currentActiveSessionId); }
  };
}

async function openOrganizer(container: HTMLElement): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>(".sidebar-list-settings > button[aria-haspopup='menu']");
  if (trigger === null) throw new Error("Sidebar organizer trigger was not rendered.");
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
    x: 220,
    y: 125,
    width: 28,
    height: 28,
    top: 125,
    right: 248,
    bottom: 153,
    left: 220,
    toJSON: () => ({})
  });
  await act(async () => trigger.click());
  const menu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__menu");
  if (menu === null) throw new Error("Sidebar organizer menu was not rendered.");
  return menu;
}

async function openPinnedViewMenu(container: HTMLElement): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>(".session-section--pinned button[aria-label='nav.pinnedDisplay']");
  if (trigger === null) throw new Error("Pinned display trigger was not rendered.");
  mockRect(trigger, 220, 125, 22, 22);
  await act(async () => trigger.click());
  const menu = document.body.querySelector<HTMLElement>(".sidebar-list-settings__menu--compact");
  if (menu === null) throw new Error("Pinned display menu was not rendered.");
  return menu;
}

function installDragPreviewTokens(): void {
  const style = document.documentElement.style;
  style.setProperty("--surface-raised", "#ffffff");
  style.setProperty("--line", "#d8d8d8");
  style.setProperty("--text", "#0d0d0d");
  style.setProperty("--text-soft", "#5f5f5f");
  style.setProperty("--accent", "#ff9800");
}

function sidebarExtension(): ExtensionCatalogEntryView {
  return {
    id: "extension_0123456789abcdef0123456789abcdef",
    revision: 1n,
    owner: {
      kind: "resource",
      resourceId: "resource-1",
      discoveredRevision: "sha256:owner",
      resourceRevision: 1n
    },
    source: "local",
    installed: true,
    installState: "installed",
    name: "Ready extension",
    description: "A ready sidebar extension",
    mainView: { title: "Ready extension", icon: "layout" },
    enabled: true,
    sidebarSupported: true,
    sidebarVisible: true,
    tools: [],
    permissions: [],
    commands: [],
    setup: { state: "ready", attemptId: "attempt-1", revision: 1n, fields: [] },
    useSupported: false
  };
}

function buttonWithText(container: ParentNode, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.includes(text) === true);
  if (button === undefined) throw new Error(`Button ${text} was not rendered.`);
  return button;
}

function buttonWithExactText(container: ParentNode, text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.querySelector("span")?.textContent?.trim() === text);
  if (button === undefined) throw new Error(`Button ${text} was not rendered.`);
  return button;
}

function setNativeValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (setter === undefined) throw new Error("The native input value setter is unavailable.");
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function beginTitleRename(container: HTMLElement): Promise<HTMLInputElement> {
  const row = required(container.querySelector<HTMLButtonElement>("button[data-session-id='session']"));
  await act(async () => row.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
  return required(container.querySelector<HTMLInputElement>(".session-row__rename-input"));
}

function titleSuggestionSnapshot(): SidebarProps["snapshot"] {
  return {
    ...emptySnapshot(),
    revision: 1n,
    server: { name: "Orchestrator", version: "test", health: "healthy" },
    backends: [{
      id: "backend", name: "Backend", version: "1", health: "healthy",
      capabilities: new Map([["session.ai_rename", { name: "session.ai_rename", supported: true, options: [] }]])
    }],
    targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
    sessions: [session()]
  };
}

function deferredTitle(): { readonly promise: Promise<SessionTitleSuggestionView>; readonly resolve: (value: SessionTitleSuggestionView) => void } {
  let resolve!: (value: SessionTitleSuggestionView) => void;
  const promise = new Promise<SessionTitleSuggestionView>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function mockRect(element: Element, left: number, top: number, width: number, height: number): void {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    x: left,
    y: top,
    width,
    height,
    top,
    right: left + width,
    bottom: top + height,
    left,
    toJSON: () => ({})
  });
}

function session(): SessionView {
  return {
    id: "session",
    backendId: "backend",
    targetId: "target",
    projectId: "target",
    name: "Release task",
    state: "idle",
    pinned: false,
    archived: false,
    generation: 0n,
    model: {
      backendId: "backend",
      providerId: "provider",
      providerName: "Provider",
      modelId: "reasoner",
      name: "Reasoner",
      available: true,
      supportsImages: false,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsFast: false,
      efforts: [],
      contextWindow: 2_000_000,
      maximumOutputTokens: 100_000,
      inputCostMicrosPerMillion: 0,
      outputCostMicrosPerMillion: 0,
      currencyCode: "USD"
    },
    fastMode: false,
    permissionMode: "ask",
    planMode: false,
    updatedAt: Date.parse("2026-08-25T11:55:00.000Z"),
    usage: {
      inputTokens: 1_000_000,
      outputTokens: 430_000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 1_430_000,
      costMicros: 125_000,
      currencyCode: "USD"
    },
    context: {
      usedTokens: 90_000,
      contextWindow: 2_000_000,
      reservedTokens: 1_910_000,
      utilizationRatio: 0.045
    }
  };
}

function schedule(id: string, history: ScheduleView["history"]): ScheduleView {
  return {
    id,
    name: "Daily check",
    backendId: "backend",
    targetId: "target",
    source: "user",
    sessionMode: "fresh",
    enabled: true,
    kind: "cron",
    expression: "0 9 * * *",
    timezone: "UTC",
    inputText: "Check",
    executionMode: "agent",
    permissionMode: "ask",
    planMode: false,
    useWorktree: false,
    refreshWorktreeRemote: false,
    extraDirectoryIds: [],
    silentWhenIdle: false,
    notifyDesktop: true,
    overlapPolicy: "queue",
    misfirePolicy: "runOnce",
    unreadRunCount: 0,
    history
  };
}

function scheduleSnapshot(sessions: readonly SessionView[]): SidebarProps["snapshot"] {
  return {
    ...emptySnapshot(),
    revision: 1n,
    server: { name: "Orchestrator", version: "test", health: "healthy" },
    backends: [{ id: "backend", name: "Backend", version: "1", health: "healthy", capabilities: new Map() }],
    targets: [{ id: "target", backendId: "backend", name: "Project", workspaceId: "workspace", revision: 1n, workspaceName: "Project", trusted: true, pinned: false, archived: false }],
    sessions,
    schedules: [schedule("daily", [])]
  };
}

function attention(kind: NonNullable<SessionView["attention"]>["kind"], sequence: bigint): NonNullable<SessionView["attention"]> {
  return {
    kind,
    unread: true,
    subjectCursor: { opaqueToken: `cursor-${sequence}`, sequence, generation: 0n },
    attentionCursor: { opaqueToken: `cursor-${sequence}`, sequence, generation: 0n },
    readThroughCursor: { opaqueToken: "cursor-0", sequence: 0n, generation: 0n },
    updatedAt: Number(sequence)
  };
}


function required<T>(value: T | null): T {
  if (value === null) throw new Error("Expected element was not rendered.");
  return value;
}
