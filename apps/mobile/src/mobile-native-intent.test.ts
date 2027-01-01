import { create } from "@bufbuild/protobuf";
import { EventSchema, MessageRole } from "@joko/contracts";
import { planMobileGroupLink, planMobileTaskLink, taskLocationAvailable, taskLocationSelected } from "./mobile-task-link-navigation";
import type { MobileState } from "./mobile-client";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  MobileNativeIntentDelivery,
  MobileExternalIntentFence,
  buildMobileMessageDeepLink,
  buildMobileTaskDeepLink,
  mobileCardTaskLink,
  executeMobileNativeIntent,
  isMobileIncomingShareUrl,
  installMobileNativeIntentLinking,
  mobileConnectionStageRequired,
  mobileNativeIntentDuplicateWindowMilliseconds,
  mobileNativeIntentHistoryPageMaximum,
  mobileNativeIntentMessageMatches,
  parseMobileNativeIntent,
  projectMobileNativeIntentSnapshot,
  type MobileNativeIntentClaim,
  type MobileNativeIntentMessageFocus,
  type MobileNativeIntentRecovery,
  type MobileNativeIntentRuntime,
  type MobileNativeIntentSnapshot
} from "./mobile-native-intent";
import { parseMobileNotificationResponseIntent } from "./mobile-notification-intent";

describe("mobile public native intents", () => {
  it("binds internal card navigation to the saved source even when tasks share an ID", () => {
    const saved = [{ profileId: "source", serverId: "east" }, { profileId: "other", serverId: "west" }];
    const link = (serverId?: string, sources = saved) => mobileCardTaskLink(
      { sessionId: "same", ...(serverId && { serverId }) }, "source", sources);
    const reply = mobileCardTaskLink({ sessionId: "same", serverId: "west", messageId: "reply", messageEventId: "event" }, "source", saved);
    expect(parseMobileNativeIntent(reply)).toEqual({ kind: "session", sessionId: "same", profileId: "other", serverId: "west",
      messageId: "reply", messageEventId: "event" });
    expect(parseMobileNativeIntent(link())).toEqual({ kind: "session", sessionId: "same", profileId: "source", serverId: "east" });
    expect(parseMobileNativeIntent(link("west"))).toEqual({ kind: "session", sessionId: "same", profileId: "other", serverId: "west" });
    expect(link("gone")).toBeUndefined();
    expect(link("west", [...saved, { profileId: "again", serverId: "west" }])).toBeUndefined();
    expect(link(undefined, [saved[1]!])).toBeUndefined();
  });

  it("round-trips an exact public source without a local profile, address or credential", () => {
    const task = buildMobileTaskDeepLink("task", "node / 一");
    const message = buildMobileMessageDeepLink("task", "message", "event", "node / 一");
    expect(parseMobileNativeIntent(task)).toEqual({ kind: "session", sessionId: "task", serverId: "node / 一" });
    expect(parseMobileNativeIntent(message)).toEqual({ kind: "session", sessionId: "task", messageId: "message", messageEventId: "event", serverId: "node / 一" });
    expect(message).toBe("joko://task/task?message=message&event=event&server=node%20%2F%20%E4%B8%80");
    for (const suffix of ["server=", "server=a&server=b", "server=%0A", `server=${"x".repeat(257)}`]) {
      expect(parseMobileNativeIntent(`joko://task/task?${suffix}`)).toBeUndefined();
    }
  });

  it.each([
    ["link", false], ["link", true], ["notification", false], ["notification", true]
  ] as const)("returns a source-bearing %s from B to saved A (message=%s)", async (channel, message) => {
    const sources = [{ profileId: "local-A", serverId: "node-A" }, { profileId: "local-B", serverId: "node-B" }];
    const url = message ? buildMobileMessageDeepLink("task", "message", "event", "node-A") : buildMobileTaskDeepLink("task", "node-A");
    const accepted = channel === "link" ? url : parseMobileNotificationResponseIntent({ notification: { request: { content: { data: { intent: url } } } } });
    expect(accepted).toBe(url);
    const f = harness(accepted!, snapshot({ status: "connected", activeProfileId: "local-B", savedProfileIds: sources.map(source => source.profileId),
      savedSources: sources, sessionIds: ["task"], selectedSessionId: "task", messages: [{ messageId: "wrong-B", eventId: "wrong-B" }] }));
    f.fake.onConnect = profileId => { f.fake.state = snapshot({ ...f.fake.state, activeProfileId: profileId,
      messages: [{ messageId: "message", eventId: "event" }] }); };
    await expect(executeMobileNativeIntent(f.claim, f.delivery, f.runtime)).resolves.toBe(message ? "message" : "session");
    expect(f.fake.connectProfile).toHaveBeenCalledExactlyOnceWith("local-A");
    expect(f.fake.selectSession).toHaveBeenCalledExactlyOnceWith("task");
    expect(f.fake.messageFocus?.messageId).toBe(message ? "message" : undefined);
    expect(f.fake.recoveries).toEqual([]);
  });

  it.each(["missing", "ambiguous", "conflicting profile"] as const)("does not contact any node for a %s source", async condition => {
    const sources = [{ profileId: "B", serverId: "node-B" }, ...(condition === "missing" ? [] : [
      { profileId: "A", serverId: "node-A" }, ...(condition === "ambiguous" ? [{ profileId: "A2", serverId: "node-A" }] : [])])];
    const f = harness(`joko://task/task?server=node-A${condition === "conflicting profile" ? "&profile=B" : ""}`,
      snapshot({ status: "connected", activeProfileId: "B", savedProfileIds: sources.map(source => source.profileId), savedSources: sources, sessionIds: ["task"] }));
    await expect(executeMobileNativeIntent(f.claim, f.delivery, f.runtime)).resolves.toBe("profile-unavailable");
    expect(f.fake.connectProfile).not.toHaveBeenCalled(); expect(f.fake.selectSession).not.toHaveBeenCalled();
    expect(f.fake.loadAround).not.toHaveBeenCalled(); expect(f.fake.loadOlder).not.toHaveBeenCalled();
  });

  it("uses an already active matching saved credential and rejects source replacement during connection or history adoption", async () => {
    const sources = [{ profileId: "A", serverId: "node-A" }, { profileId: "A2", serverId: "node-A" }, { profileId: "B", serverId: "node-B" }];
    const base = snapshot({ status: "connected", activeProfileId: "A", savedProfileIds: sources.map(source => source.profileId), savedSources: sources, sessionIds: ["task"], selectedSessionId: "task" });
    const active = harness(buildMobileTaskDeepLink("task", "node-A"), base);
    await expect(executeMobileNativeIntent(active.claim, active.delivery, active.runtime)).resolves.toBe("session");
    expect(active.fake.connectProfile).not.toHaveBeenCalled();
    const connecting = harness("joko://task/task?profile=A&server=node-A", snapshot({ ...base, activeProfileId: "B" }));
    connecting.fake.onConnect = () => { connecting.fake.state = snapshot({ ...base,
      savedSources: sources.map(source => source.profileId === "A" ? { ...source, serverId: "replacement" } : source) }); };
    await expect(executeMobileNativeIntent(connecting.claim, connecting.delivery, connecting.runtime)).resolves.toBe("profile-connect-failed");
    expect(connecting.fake.selectSession).not.toHaveBeenCalled();
    const history = harness(buildMobileMessageDeepLink("task", "message", "event", "node-A"), base);
    history.fake.onAround = () => { history.fake.state = snapshot({ ...base, savedSources: [], messages: [{ messageId: "message", eventId: "event" }] }); };
    await expect(executeMobileNativeIntent(history.claim, history.delivery, history.runtime)).resolves.toBe("retired");
    expect(history.fake.messageFocus).toBeUndefined();
    const delivery = new MobileNativeIntentDelivery();
    expect(delivery.offer(buildMobileTaskDeepLink("task", "node-A"), 1)).toBe(true);
    const old = delivery.take()!;
    expect(delivery.offer(buildMobileTaskDeepLink("task", "node-B"), 2)).toBe(true);
    expect(delivery.isCurrent(old)).toBe(false);
  });

  it("keeps the original group notification position through profile resolution and distinguishes separate replies", async () => {
    const groupId = "network:join:room", prefix = "joko://partner-group/network%3Ajoin%3Aroom?";
    const url = prefix + "server=server-1&message=reply&sequence=301&thread=thread";
    for (const query of ["server=a", "message=b&sequence=1", "server=a&message=b&sequence=1&thread=b",
      "server=a&message=b&sequence=00", "server=a&message=b&sequence=9007199254740992", "server=a&message=b&sequence=2&profile=foreign",
      "server=a&message=b&sequence=1&sequence=2"]) expect(parseMobileNativeIntent(prefix + query)).toBeUndefined();
    const intent = parseMobileNotificationResponseIntent({ notification: { request: { trigger: { type: "push",
      remoteMessage: { data: { intent: url } } } } } });
    expect(intent).toBe(url);
    const f = harness(intent!, snapshot({ status: "connected", activeProfileId: "B", savedProfileIds: ["A", "B"],
      savedSources: [{ profileId: "A", serverId: "server-1" }, { profileId: "B", serverId: "server-2" }] }));
    f.fake.onConnect = profileId => { f.fake.state = { ...f.fake.state, activeProfileId: profileId }; };
    f.runtime.loadGroup = vi.fn(async () => {});
    f.runtime.showGroup = vi.fn();
    await expect(executeMobileNativeIntent(f.claim, f.delivery, f.runtime)).resolves.toBe("group");
    expect(f.fake.connectProfile).toHaveBeenCalledExactlyOnceWith("A");
    expect(f.runtime.loadGroup).toHaveBeenCalledExactlyOnceWith(groupId, { messageId: "reply", threadRootId: "thread", sequence: 301n });
    expect(f.runtime.showGroup).toHaveBeenCalledExactlyOnceWith(groupId);
    f.delivery.complete(f.claim);
    expect(f.delivery.offer(url)).toBe(false);
    expect(f.delivery.offer(url.replace("reply&sequence=301", "next&sequence=302"))).toBe(true);
  });

  it("parses the bounded group handoff and rejects task-only query fields", () => {
    expect(parseMobileNativeIntent("joko://partner-group/group-one")).toEqual({ kind: "group", groupId: "group-one" });
    expect(parseMobileNativeIntent("joko://partner-group/group-one?profile=node-one")).toEqual({ kind: "group", groupId: "group-one", profileId: "node-one" });
    for (const suffix of ["/", "/one/two", "/one?message=two", "/one?profile=a&profile=b", "/one?server=", "/one?server=a&server=b", "/one#two"]) expect(parseMobileNativeIntent(`joko://partner-group${suffix}`)).toBeUndefined();
  });
  it.each([true, false])("opens a delayed group notification on its source A when B has the same group ID (%s)", async collision => {
    const sources = [{ profileId: "A", serverId: "server-1" }, { profileId: "B", serverId: "server-2" }];
    const url = "joko://partner-group/group-one?server=server-1";
    const intent = parseMobileNotificationResponseIntent({ notification: { request: { content: { data: { intent: url } } } } });
    expect(intent).toBe(url);
    const f = harness(intent!, snapshot({ status: "connected", activeProfileId: "B", savedProfileIds: ["A", "B"], savedSources: sources }));
    f.fake.onConnect = profileId => { f.fake.state = { ...f.fake.state, activeProfileId: profileId }; };
    const loads: string[] = [], opens: string[] = [];
    f.runtime.loadGroup = async id => {
      loads.push(`${f.fake.state.activeProfileId}/${id}`);
      if (f.fake.state.activeProfileId === "B" && !collision) throw new Error("Group is missing on B");
    };
    f.runtime.showGroup = id => { opens.push(`${f.fake.state.activeProfileId}/${id}`); };
    await expect(executeMobileNativeIntent(f.claim, f.delivery, f.runtime)).resolves.toBe("group");
    expect(f.fake.connectProfile).toHaveBeenCalledExactlyOnceWith("A");
    expect(loads).toEqual(["A/group-one"]); expect(opens).toEqual(["A/group-one"]);
    expect(f.fake.recoveries).toEqual([]);
    expect(f.delivery.offer("joko://partner-group/group-one?server=server-2")).toBe(true);
  });
  it("checks the group on the selected authenticated node without using the ordinary task directory", async () => {
    const f = harness("joko://partner-group/group-one", snapshot({ status: "connected", activeProfileId: "node-one", savedProfileIds: ["node-one"], sessionIds: [] }));
    const loadGroup = vi.fn(async () => undefined), showGroup = vi.fn(); const runtime = { ...f.runtime, snapshot: () => f.fake.snapshot(), loadGroup, showGroup } as MobileNativeIntentRuntime;
    // Keep the original runtime methods, including the connection/recovery fences.
    Object.setPrototypeOf(runtime, f.runtime);
    await expect(executeMobileNativeIntent(f.claim, f.delivery, runtime)).resolves.toBe("group"); expect(loadGroup).toHaveBeenCalledWith("group-one"); expect(showGroup).toHaveBeenCalledWith("group-one"); expect(f.fake.selectSession).not.toHaveBeenCalled();
    const late = harness("joko://partner-group/group-two", snapshot({ status: "connected", activeProfileId: "node-one", savedProfileIds: ["node-one"] }));
    let release!: () => void; late.runtime.loadGroup = () => new Promise<void>(resolve => { release = resolve; }); late.runtime.showGroup = showGroup;
    const pending = executeMobileNativeIntent(late.claim, late.delivery, late.runtime); late.delivery.offer("joko://settings"); release();
    await expect(pending).resolves.toBe("retired"); expect(showGroup).toHaveBeenCalledTimes(1);
  });
  it("recovers an unavailable group on the same node and never dispatches an ordinary task", async () => {
    const f = harness("joko://partner-group/group-missing", snapshot({ status: "connected", activeProfileId: "node-one", savedProfileIds: ["node-one"] }));
    f.runtime.loadGroup = async () => { throw new Error("No visible group"); }; f.runtime.showGroup = vi.fn();
    await expect(executeMobileNativeIntent(f.claim, f.delivery, f.runtime)).resolves.toBe("group-unavailable"); expect(f.fake.recoveries).toEqual(["group-unavailable"]); expect(f.fake.selectSession).not.toHaveBeenCalled();
  });
  it("builds portable canonical task and exact message links that round-trip through the public parser", () => {
    const task = buildMobileTaskDeepLink("task / 一");
    const message = buildMobileMessageDeepLink("task / 一", "message / 一", "event / 一");
    expect(task).toBe("joko://task/task%20%2F%20%E4%B8%80");
    expect(message).toBe("joko://task/task%20%2F%20%E4%B8%80?message=message%20%2F%20%E4%B8%80&event=event%20%2F%20%E4%B8%80");
    expect(parseMobileNativeIntent(task)).toEqual({ kind: "session", sessionId: "task / 一" });
    expect(parseMobileNativeIntent(message)).toEqual({
      kind: "session",
      sessionId: "task / 一",
      messageId: "message / 一",
      messageEventId: "event / 一"
    });
  });

  it("refuses invalid identities and encoded links beyond the public budget", () => {
    expect(() => buildMobileTaskDeepLink(" task")).toThrow(/bounded/u);
    expect(() => buildMobileMessageDeepLink("task", "", "event")).toThrow(/bounded/u);
    expect(() => buildMobileMessageDeepLink("😀".repeat(128), "😀".repeat(128), "😀".repeat(128))).toThrow(/canonical/u);
  });

  it("parses the canonical task handoff with bounded profile and message identities", () => {
    expect(parseMobileNativeIntent(
      "joko://task/task%20%2F%20%E4%B8%80?event=event+%2F+%E4%B8%80&message=message+%2F+%E4%B8%80&profile=machine+%2F+%E4%B8%80"
    )).toEqual({
      kind: "session",
      sessionId: "task / 一",
      profileId: "machine / 一",
      messageId: "message / 一",
      messageEventId: "event / 一"
    });
    expect(parseMobileNativeIntent("joko://task/task-one")).toEqual({ kind: "session", sessionId: "task-one" });
  });

  it("accepts only the mobile Settings root and a bounded focus-only source", () => {
    expect(parseMobileNativeIntent("joko://settings")).toEqual({ kind: "settings" });
    expect(parseMobileNativeIntent("joko://settings/")).toEqual({ kind: "settings" });
    expect(parseMobileNativeIntent("joko://focus")).toEqual({ kind: "focus" });
    expect(parseMobileNativeIntent("joko://focus/notification%20return"))
      .toEqual({ kind: "focus", source: "notification return" });
  });

  it("rejects privileged, share, legacy, malformed, ambiguous, and unbounded routes", () => {
    for (const value of [
      "https://example.test/task/one",
      "joko://app/index.html",
      "joko://expo-sharing",
      "joko://session/task-one",
      "joko://task/",
      "joko://task/one/two",
      "joko://task/%ZZ",
      "joko://task/%0A",
      " joko://task/one",
      "joko://task/one\n",
      "joko://task/one#fragment",
      "joko://user@task/one",
      "joko://task:9/one",
      "joko://task/one?unknown=value",
      "joko://task/one?message=a&message=b",
      "joko://task/one?message=",
      "joko://task/one?event=event-without-message",
      "joko://settings/general",
      "joko://settings?panel=voice",
      "joko://focus/one/two",
      `joko://task/${"x".repeat(257)}`,
      `joko://focus/${"x".repeat(129)}`,
      `joko://task/${"x".repeat(4_097)}`
    ]) expect(parseMobileNativeIntent(value), value).toBeUndefined();
  });

  it("keeps the incoming-share callback isolated from public navigation", () => {
    expect(isMobileIncomingShareUrl("joko://expo-sharing")).toBe(true);
    expect(isMobileIncomingShareUrl("joko://expo-sharing?batch=1")).toBe(true);
    expect(isMobileIncomingShareUrl("joko://expo-sharing.evil/path")).toBe(false);
    expect(parseMobileNativeIntent("joko://expo-sharing?batch=1")).toBeUndefined();
  });

  it("keeps the registered Expo scheme on the public Joko identity", () => {
    const config = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../app.json"), "utf8")) as {
      readonly expo?: { readonly scheme?: unknown };
    };
    expect(config.expo?.scheme).toBe("joko");
  });

  it("keeps local Settings reachable before pairing without exposing other product pages", () => {
    expect(mobileConnectionStageRequired(undefined, "settings")).toBe(false);
    expect(mobileConnectionStageRequired(undefined, "home")).toBe(true);
    expect(mobileConnectionStageRequired(undefined, "task")).toBe(true);
    expect(mobileConnectionStageRequired("profile", "settings")).toBe(false);
    expect(mobileConnectionStageRequired("profile", "connection")).toBe(true);
  });
});

describe("mobile native-intent delivery", () => {
  it("keeps durable incoming-share navigation last-writer-wins without letting focus replace it", () => {
    const fence = new MobileExternalIntentFence();
    expect(fence.shareMayNavigate()).toBe(true);
    fence.offerNative({ kind: "session", sessionId: "task" });
    expect(fence.shareMayNavigate()).toBe(false);
    fence.offerNative({ kind: "focus", source: "return" });
    expect(fence.shareMayNavigate()).toBe(false);
    fence.offerShare();
    expect(fence.shareMayNavigate()).toBe(true);
    fence.offerNative({ kind: "settings" });
    expect(fence.shareMayNavigate()).toBe(false);
  });

  it("keeps a valid warm URL newer than an unresolved cold URL and retires the listener on cleanup", async () => {
    let listener: ((event: { readonly url: string }) => void) | undefined;
    let finishInitial!: (url: string | null) => void;
    const remove = vi.fn();
    const onUrl = vi.fn();
    const cleanup = installMobileNativeIntentLinking({
      addEventListener: (_event, next) => { listener = next; return { remove }; },
      getInitialURL: () => new Promise((resolve) => { finishInitial = resolve; })
    }, onUrl);
    listener?.({ url: "joko://task/warm" });
    finishInitial("joko://task/cold");
    await Promise.resolve();
    expect(onUrl.mock.calls.map(([url]) => url)).toEqual(["joko://task/warm"]);
    cleanup();
    listener?.({ url: "joko://task/retired" });
    expect(remove).toHaveBeenCalledOnce();
    expect(onUrl).toHaveBeenCalledOnce();
  });

  it("does not deliver a late initial URL after the linking owner is retired", async () => {
    let finishInitial!: (url: string | null) => void;
    const onUrl = vi.fn();
    const cleanup = installMobileNativeIntentLinking({
      addEventListener: () => ({ remove: vi.fn() }),
      getInitialURL: () => new Promise((resolve) => { finishInitial = resolve; })
    }, onUrl);
    cleanup();
    finishInitial("joko://task/late");
    await Promise.resolve();
    expect(onUrl).not.toHaveBeenCalled();
  });

  it("deduplicates the same warm event against a later identical initial URL", async () => {
    let listener: ((event: { readonly url: string }) => void) | undefined;
    let finishInitial!: (url: string | null) => void;
    const onUrl = vi.fn();
    installMobileNativeIntentLinking({
      addEventListener: (_event, next) => { listener = next; return { remove: vi.fn() }; },
      getInitialURL: () => new Promise((resolve) => { finishInitial = resolve; })
    }, onUrl);
    listener?.({ url: "joko://task/same" });
    finishInitial("joko://task/same");
    await Promise.resolve();
    await Promise.resolve();
    expect(onUrl).toHaveBeenCalledOnce();
  });

  it("does not let an invalid warm event hide a valid unresolved initial URL", async () => {
    let listener: ((event: { readonly url: string }) => void) | undefined;
    let finishInitial!: (url: string | null) => void;
    const onUrl = vi.fn((url: string) => parseMobileNativeIntent(url) !== undefined);
    installMobileNativeIntentLinking({
      addEventListener: (_event, next) => { listener = next; return { remove: vi.fn() }; },
      getInitialURL: () => new Promise((resolve) => { finishInitial = resolve; })
    }, onUrl);
    listener?.({ url: "https://example.test/not-joko" });
    finishInitial("joko://task/cold");
    await Promise.resolve();
    await Promise.resolve();
    expect(onUrl.mock.calls.map(([url]) => url)).toEqual([
      "https://example.test/not-joko",
      "joko://task/cold"
    ]);
  });

  it("buffers only the latest navigation until ready and consumes it once", () => {
    const delivery = new MobileNativeIntentDelivery();
    expect(delivery.offer("joko://task/first", 1)).toBe(true);
    expect(delivery.offer("joko://settings", 2)).toBe(true);
    expect(delivery.take(false)).toBeUndefined();
    const claim = delivery.take(true);
    expect(claim?.intent).toEqual({ kind: "settings" });
    expect(delivery.take(true)).toBeUndefined();
    expect(claim && delivery.isCurrent(claim)).toBe(true);
  });

  it("does not let a focus-only handoff cancel pending navigation", () => {
    const delivery = new MobileNativeIntentDelivery();
    expect(delivery.offer("joko://task/first", 1)).toBe(true);
    expect(delivery.offer("joko://focus/return", 2)).toBe(false);
    const claim = delivery.take()!;
    expect(claim.intent).toEqual({ kind: "session", sessionId: "first" });
    expect(delivery.offer("joko://focus/return", 3)).toBe(false);
    expect(delivery.isCurrent(claim)).toBe(true);
  });

  it("does not let an invalid URL replace the last valid buffered intent", () => {
    const delivery = new MobileNativeIntentDelivery();
    expect(delivery.offer("joko://task/valid", 1)).toBe(true);
    expect(delivery.offer("joko://app/index.html", 2)).toBe(false);
    expect(delivery.take()?.intent).toEqual({ kind: "session", sessionId: "valid" });
  });

  it("retires an active claim for a later navigation and suppresses immediate cold/warm duplicates", () => {
    const delivery = new MobileNativeIntentDelivery();
    expect(delivery.offer("joko://task/first", 10)).toBe(true);
    const first = delivery.take()!;
    expect(delivery.offer("joko://settings", 11)).toBe(true);
    expect(delivery.isCurrent(first)).toBe(false);
    expect(delivery.complete(first, 12)).toBe(true);
    const settings = delivery.take()!;
    expect(delivery.isCurrent(settings)).toBe(true);
    expect(delivery.complete(settings, 20)).toBe(true);
    expect(delivery.offer("joko://settings", 20 + mobileNativeIntentDuplicateWindowMilliseconds)).toBe(false);
    expect(delivery.offer("joko://settings", 21 + mobileNativeIntentDuplicateWindowMilliseconds)).toBe(true);
  });
});

describe("mobile native-intent execution", () => {
  it("opens local Settings without requiring a connection and leaves focus-only handoffs in place", async () => {
    const settings = harness("joko://settings", snapshot({ status: "unpaired" }));
    await expect(executeMobileNativeIntent(settings.claim, settings.delivery, settings.runtime)).resolves.toBe("settings");
    expect(settings.fake.pages).toEqual(["settings"]);
    expect(settings.fake.recoveries).toEqual([]);

    const focus = harness("joko://focus/return", snapshot({ status: "unpaired" }));
    await expect(executeMobileNativeIntent(focus.claim, focus.delivery, focus.runtime)).resolves.toBe("focused");
    expect(focus.fake.focusApplication).toHaveBeenCalledOnce();
    expect(focus.fake.pages).toEqual([]);
  });

  it("connects only the explicitly saved profile and selects its exact task", async () => {
    const test = harness("joko://task/session-1?profile=profile-2", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1", "profile-2"],
      sessionIds: ["other"]
    }));
    test.fake.onConnect = (profileId) => {
      expect(profileId).toBe("profile-2");
      test.fake.state = snapshot({
        status: "connected",
        activeProfileId: "profile-2",
        savedProfileIds: ["profile-1", "profile-2"],
        sessionIds: ["session-1"]
      });
    };
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("session");
    expect(test.fake.actions).toEqual([
      "clear-recovery", "clear-focus", "saved", "connect:profile-2", "select:session-1", "page:task"
    ]);
    expect(test.fake.state.selectedSessionId).toBe("session-1");
  });

  it("never guesses another node when profile identity is absent or unavailable", async () => {
    const absent = harness("joko://task/session-1", snapshot({
      status: "unpaired",
      savedProfileIds: ["profile-1"]
    }));
    await expect(executeMobileNativeIntent(absent.claim, absent.delivery, absent.runtime))
      .resolves.toBe("connection-required");
    expect(absent.fake.actions).toEqual(["clear-recovery", "clear-focus", "clear-focus", "saved", "page:connection",
      "recovery:connection-required"]);

    const missing = harness("joko://task/session-1?profile=missing", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"]
    }));
    await expect(executeMobileNativeIntent(missing.claim, missing.delivery, missing.runtime))
      .resolves.toBe("profile-unavailable");
    expect(missing.fake.connectProfile).not.toHaveBeenCalled();
    expect(missing.fake.pages).toEqual(["connection"]);

    const duplicate = harness("joko://task/session-1?profile=profile-1", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1", "profile-1"],
      sessionIds: ["session-1"]
    }));
    await expect(executeMobileNativeIntent(duplicate.claim, duplicate.delivery, duplicate.runtime))
      .resolves.toBe("profile-unavailable");
    expect(duplicate.fake.selectSession).not.toHaveBeenCalled();
  });

  it("keeps a failed explicit profile verification on the connection recovery surface", async () => {
    const test = harness("joko://task/session-1?profile=profile-2", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1", "profile-2"],
      sessionIds: ["session-1"]
    }));
    test.fake.connectProfile.mockRejectedValueOnce(new Error("offline"));
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime))
      .resolves.toBe("profile-connect-failed");
    expect(test.fake.selectSession).not.toHaveBeenCalled();
    expect(test.fake.pages).toEqual(["connection"]);
  });

  it("fails closed on duplicate or missing task identities", async () => {
    for (const sessionIds of [[], ["session-1", "session-1"]]) {
      const test = harness("joko://task/session-1", snapshot({
        status: "connected",
        activeProfileId: "profile-1",
        savedProfileIds: ["profile-1"],
        sessionIds
      }));
      await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime))
        .resolves.toBe("session-unavailable");
      expect(test.fake.selectSession).not.toHaveBeenCalled();
      expect(test.fake.pages).toEqual(["home"]);
    }
  });

  it("loads an authenticated around window and focuses only the exact message/event pair", async () => {
    const test = harness("joko://task/session-1?message=message-1&event=event-1", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"]
    }));
    test.fake.onAround = (eventId) => {
      expect(eventId).toBe("event-1");
      test.fake.state = snapshot({
        ...test.fake.state,
        messages: [{ messageId: "message-1", eventId: "event-1" }],
        historyKey: "around"
      });
    };
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("message");
    expect(test.fake.messageFocus).toEqual({
      requestId: test.claim.sequence,
      sessionId: "session-1",
      messageId: "message-1",
      messageEventId: "event-1"
    });
  });

  it("keeps a copied group reply separate from a tapped system alert and pins both ends of a task visit", () => {
    const url = "joko://partner-group/network%3Ajoin%3Aroom?server=B&message=reply&sequence=301&thread=thread";
    const saved = ["A", "B"].map(key => ({ profileId: "p" + key, serverId: key, connectionId: "c" + key,
      deviceId: "d" + key, credentialState: "available" }));
    const current = { saved, activeProfileId: "pA", selectedId: "task", status: "connected",
      owner: { sessions: [{ sessionId: "task" }] }, node: { serverId: "A" } } as unknown as MobileState;
    const planned = planMobileGroupLink(current, undefined, url)!;
    const copied = new MobileNativeIntentDelivery();
    expect(copied.offer(url.replace("reply", "different"), 1, planned)).toBe(false);
    expect(copied.offer(url, 2, planned)).toBe(true);
    const claim = copied.take()!;
    expect(claim.notification).toBeUndefined();
    expect(claim.intent).toMatchObject({ kind: "group", serverId: "B", profileId: "pB", groupId: "network:join:room" });
    expect(taskLocationSelected(current, planned.source)).toBe(true);
    const changed = { ...current, saved: current.saved.map(profile => ({ ...profile, connectionId: "replacement" })) };
    expect(taskLocationSelected(changed, planned.source)).toBe(false);
    expect(taskLocationAvailable(changed, planned.destination)).toBe(false);
    expect(planMobileGroupLink({ ...current, saved: current.saved.slice(0, 1) }, undefined, url)).toBeUndefined();
    const alert = new MobileNativeIntentDelivery();
    expect(alert.offer(url, 1, "notification")).toBe(true);
    expect(alert.take()?.notification).toBe(true);
  });

  it("binds task drill-down to the original pairing on both computers and ignores a replaced return target", async () => {
    const saved = ["A", "B"].map(key => ({ profileId: "profile-" + key, serverId: "server-" + key,
      deviceId: "phone-" + key, connectionId: "pair-" + key, credentialState: "available" }));
    const current = (key: string) => ({ status: "connected", activeProfileId: "profile-" + key, selectedId: "same",
      node: { serverId: "server-" + key }, owner: { sessions: [{ sessionId: "same" }] }, saved }) as unknown as MobileState;
    const a = current("A"), b = current("B");
    const plan = planMobileTaskLink(a, undefined, "joko://task/same?server=server-B&message=one&event=sent")!;
    expect(taskLocationSelected(a, plan.destination)).toBe(false);
    expect(taskLocationSelected(b, plan.destination)).toBe(true);
    expect(plan.destination.previous).toBe(plan.source);
    const delivery = new MobileNativeIntentDelivery();
    expect(delivery.offer(plan.url.replace("server-B", "server-A"), 1, plan)).toBe(false);
    expect(delivery.offer(plan.url, 2, plan)).toBe(true);
    const claim = delivery.take()!;
    const fake = new FakeRuntime(snapshot({ status: "connected", activeProfileId: "profile-A", savedSources: saved,
      savedProfileIds: saved.map(row => row.profileId), sessionIds: ["same"], selectedSessionId: "same" }));
    fake.onConnect = profileId => { fake.state = snapshot({ ...fake.state, activeProfileId: profileId,
      messages: [{ messageId: "one", eventId: "sent" }] }); };
    await expect(executeMobileNativeIntent(claim, delivery, fake)).resolves.toBe("message");
    expect(fake.connectProfile).toHaveBeenCalledExactlyOnceWith("profile-B");
    expect(fake.selectSession).toHaveBeenCalledExactlyOnceWith("same");
    expect(delivery.complete(claim, 3)).toBe(true);
    expect(delivery.offer(plan.url, 4)).toBe(false);
    expect(delivery.offer(plan.url, 4, plan)).toBe(true);
    const back = planMobileTaskLink(b, plan.destination)!;
    expect(parseMobileNativeIntent(back.url)).toEqual({ kind: "session", sessionId: "same", profileId: "profile-A", serverId: "server-A" });
    expect(back.destination.previous).toBeUndefined();
    const refocus = planMobileTaskLink(b, plan.destination, "joko://task/same?message=two")!;
    expect(refocus.destination).toBe(refocus.source);
    expect(planMobileTaskLink(b, refocus.destination)?.url).toBe(back.url);
    const replaced = { ...b, saved: b.saved.map(row => row.profileId === "profile-A" ? { ...row, connectionId: "replacement" } : row) };
    expect(taskLocationAvailable(replaced, plan.source)).toBe(false);
    expect(planMobileTaskLink(replaced, plan.destination)).toBeUndefined();
    expect(planMobileTaskLink({ ...b, saved: b.saved.slice(1) }, plan.destination)).toBeUndefined();
    expect(planMobileTaskLink({ ...b, selectedId: "unrelated" }, plan.destination)).toBeUndefined();
    expect(planMobileTaskLink({ ...b, status: "revoked" }, plan.destination)).toBeUndefined();
  });

  it("focuses a message already in the current owner task without replacing its selection, history or draft", async () => {
    const current = projectMobileNativeIntentSnapshot({
      status: "connected", activeProfileId: "p", saved: [{ profileId: "p", serverId: "node" }],
      owner: { sessions: [{ sessionId: "current" }] }, selectedId: "current", detail: { sessions: [{ sessionId: "current" }] },
      taskSource: { kind: "own" }, window: [create(EventSchema, { eventId: "sent", identity: { sessionId: "current" },
        cursor: { sequence: 3n }, payload: { kind: { case: "messageCompleted", value: { messageId: "answer", role: MessageRole.ASSISTANT,
          blocks: [{ content: { case: "text", value: "Hello" } }] } } } })], historyEnd: false
    } as unknown as MobileState);
    for (const message of [true, false]) {
      const test = harness("joko://task/current?server=node" + (message ? "&message=answer&event=sent" : ""), current);
      await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe(message ? "message" : "session");
      expect(test.fake.selectSession).not.toHaveBeenCalled();
      expect(test.fake.loadAround).not.toHaveBeenCalled();
      expect(test.fake.returnLatest).not.toHaveBeenCalled();
      expect(test.fake.messageFocus?.messageId).toBe(message ? "answer" : undefined);
    }
  });

  it("rejects a neighbouring message event even when the named message is visible in the same window", async () => {
    const test = harness("joko://task/current?message=answer&event=neighbour", snapshot({ status: "connected",
      activeProfileId: "p", savedProfileIds: ["p"], sessionIds: ["current"] }));
    test.fake.onAround = () => {
      test.fake.state = snapshot({ ...test.fake.state, messages: [
        { messageId: "different", eventId: "neighbour" }, { messageId: "answer", eventId: "correct" }
      ] });
    };
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("message-unavailable");
    expect(test.fake.returnLatest).toHaveBeenCalledOnce();
    expect(test.fake.messageFocus).toBeUndefined();
  });

  it.each([true, false])("accepts differing start and completion events only from the same attempt, matching=%s", async matching => {
    const test = harness("joko://task/session-1?message=message-1&event=event-started", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"]
    }));
    test.fake.onAround = () => {
      test.fake.state = snapshot({
        ...test.fake.state,
        messages: projectMobileNativeIntentSnapshot({ selectedId: "session-1", saved: [],
          window: ["messageStarted", "messageCompleted"].map((kind, index) => create(EventSchema, {
            eventId: index ? "event-completed" : "event-started", identity: { sessionId: "session-1", generation: 1n, runId: "run", attemptId: index || matching ? "attempt" : "old" },
            cursor: { generation: 1n, sequence: BigInt(index + 1) },
            payload: { kind: kind === "messageStarted"
              ? { case: "messageStarted", value: { messageId: "message-1", role: MessageRole.ASSISTANT } }
              : { case: "messageCompleted", value: { messageId: "message-1", role: MessageRole.ASSISTANT,
                blocks: [{ content: { case: "text", value: "Done" } }] } } }
          }))
        } as unknown as MobileState).messages,
        historyKey: "around"
      });
    };
    if (matching) {
      await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("message");
      expect(test.fake.messageFocus?.messageEventId).toBe("event-completed");
    } else {
      await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("message-unavailable");
      expect(test.fake.messageFocus).toBeUndefined();
    }
  });

  it("returns to latest and exposes recovery when an event does not ground the named message", async () => {
    const test = harness("joko://task/session-1?message=message-1&event=event-1", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"]
    }));
    test.fake.onAround = () => {
      test.fake.state = snapshot({
        ...test.fake.state,
        messages: [{ messageId: "another-message", eventId: "event-1" }],
        historyKey: "wrong-around"
      });
    };
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime))
      .resolves.toBe("message-unavailable");
    expect(test.fake.returnLatest).toHaveBeenCalledOnce();
    expect(test.fake.messageFocus).toBeUndefined();
    expect(test.fake.pages.at(-1)).toBe("task");
  });

  it("walks bounded history for a message-only link and stops as soon as the message appears", async () => {
    const test = harness("joko://task/session-1?message=message-older", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"],
      historyEnd: false,
      historyKey: "page-0"
    }));
    let page = 0;
    test.fake.onOlder = () => {
      page += 1;
      test.fake.state = snapshot({
        ...test.fake.state,
        messages: page === 2 ? [{ messageId: "message-older", eventId: "event-older" }] : [],
        historyEnd: false,
        historyKey: `page-${page}`
      });
    };
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("message");
    expect(test.fake.loadOlder).toHaveBeenCalledTimes(2);
    expect(test.fake.messageFocus?.messageId).toBe("message-older");
  });

  it("does not perform history I/O for a message present in the verified offline copy", async () => {
    const test = harness("joko://task/session-1?message=message-1", snapshot({
      status: "offline",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"],
      messages: [{ messageId: "message-1", eventId: "event-1" }]
    }));
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime)).resolves.toBe("message");
    expect(test.fake.loadAround).not.toHaveBeenCalled();
    expect(test.fake.loadOlder).not.toHaveBeenCalled();
  });

  it("shows task recovery without network history I/O when an offline message is absent", async () => {
    const test = harness("joko://task/session-1?message=missing", snapshot({
      status: "offline",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"],
      messages: []
    }));
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime))
      .resolves.toBe("message-unavailable");
    expect(test.fake.loadAround).not.toHaveBeenCalled();
    expect(test.fake.loadOlder).not.toHaveBeenCalled();
    expect(test.fake.pages.at(-1)).toBe("task");
  });

  it("stops message-only traversal when a history page makes no progress", async () => {
    const test = harness("joko://task/session-1?message=missing", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1"],
      sessionIds: ["session-1"],
      historyEnd: false,
      historyKey: "unchanged"
    }));
    await expect(executeMobileNativeIntent(test.claim, test.delivery, test.runtime))
      .resolves.toBe("message-unavailable");
    expect(test.fake.loadOlder).toHaveBeenCalledOnce();
  });

  it("retires a slow profile switch before it can navigate after a newer intent", async () => {
    const test = harness("joko://task/session-1?profile=profile-2", snapshot({
      status: "connected",
      activeProfileId: "profile-1",
      savedProfileIds: ["profile-1", "profile-2"],
      sessionIds: []
    }));
    let finish!: () => void;
    test.fake.connectProfile.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const execution = executeMobileNativeIntent(test.claim, test.delivery, test.runtime);
    await vi.waitFor(() => expect(test.fake.connectProfile).toHaveBeenCalledOnce());
    expect(test.delivery.offer("joko://settings", 2)).toBe(true);
    finish();
    await expect(execution).resolves.toBe("retired");
    expect(test.fake.selectSession).not.toHaveBeenCalled();
    expect(test.fake.pages).toEqual([]);
  });

  it("matches a rendered message only when both supplied identities agree", () => {
    const focus: MobileNativeIntentMessageFocus = {
      requestId: 1,
      sessionId: "session",
      messageId: "message",
      messageEventId: "event"
    };
    expect(mobileNativeIntentMessageMatches(focus, { id: "message", eventId: "event" })).toBe(true);
    expect(mobileNativeIntentMessageMatches(focus, { id: "message", eventId: "other" })).toBe(false);
    expect(mobileNativeIntentMessageMatches(focus, { id: "other", eventId: "event" })).toBe(false);
  });

  it("keeps history traversal explicitly bounded", () => {
    expect(mobileNativeIntentHistoryPageMaximum).toBeGreaterThan(0);
    expect(mobileNativeIntentHistoryPageMaximum).toBeLessThanOrEqual(256);
  });
});

class FakeRuntime implements MobileNativeIntentRuntime {
  state: MobileNativeIntentSnapshot;
  readonly actions: string[] = [];
  readonly pages: Array<"connection" | "home" | "settings" | "task"> = [];
  readonly recoveries: MobileNativeIntentRecovery[] = [];
  messageFocus: MobileNativeIntentMessageFocus | undefined;
  onConnect?: (profileId: string) => void;
  onAround?: (eventId: string) => void;
  onOlder?: () => void;

  readonly connectProfile = vi.fn(async (profileId: string) => {
    this.actions.push(`connect:${profileId}`);
    this.onConnect?.(profileId);
  });
  readonly selectSession = vi.fn(async (sessionId: string) => {
    this.actions.push(`select:${sessionId}`);
    this.state = snapshot({ ...this.state, selectedSessionId: sessionId });
  });
  readonly loadAround = vi.fn(async (eventId: string) => {
    this.actions.push(`around:${eventId}`);
    this.onAround?.(eventId);
  });
  readonly loadOlder = vi.fn(async () => {
    this.actions.push("older");
    this.onOlder?.();
  });
  readonly returnLatest = vi.fn(() => { this.actions.push("latest"); });
  readonly focusApplication = vi.fn(() => { this.actions.push("focus-application"); });

  constructor(value: MobileNativeIntentSnapshot) { this.state = value; }
  snapshot(): MobileNativeIntentSnapshot { return this.state; }
  showPage(page: "connection" | "home" | "settings" | "task"): void {
    this.pages.push(page);
    this.actions.push(`page:${page}`);
  }
  showSavedConnections(): void { this.actions.push("saved"); }
  showRecovery(recovery: MobileNativeIntentRecovery): void {
    this.recoveries.push(recovery);
    this.actions.push(`recovery:${recovery}`);
  }
  clearRecovery(): void { this.actions.push("clear-recovery"); }
  focusMessage(focus: MobileNativeIntentMessageFocus): void {
    this.messageFocus = focus;
    this.actions.push(`focus:${focus.messageId}`);
  }
  clearMessageFocus(): void {
    this.messageFocus = undefined;
    this.actions.push("clear-focus");
  }
}

function harness(url: string, initial: MobileNativeIntentSnapshot): {
  readonly delivery: MobileNativeIntentDelivery;
  readonly claim: MobileNativeIntentClaim;
  readonly runtime: MobileNativeIntentRuntime;
  readonly fake: FakeRuntime;
} {
  const delivery = new MobileNativeIntentDelivery();
  expect(delivery.offer(url, 1)).toBe(true);
  const claim = delivery.take();
  if (!claim) throw new Error("Expected a native-intent claim.");
  const fake = new FakeRuntime(initial);
  return { delivery, claim, runtime: fake, fake };
}

function snapshot(
  input: Partial<MobileNativeIntentSnapshot> & Pick<MobileNativeIntentSnapshot, "status">
): MobileNativeIntentSnapshot {
  return {
    status: input.status,
    ...(input.activeProfileId === undefined ? {} : { activeProfileId: input.activeProfileId }),
    savedProfileIds: input.savedProfileIds ?? [],
    ...(input.savedSources === undefined ? {} : { savedSources: input.savedSources }),
    sessionIds: input.sessionIds ?? [],
    ...(input.selectedSessionId === undefined ? {} : { selectedSessionId: input.selectedSessionId }),
    messages: input.messages ?? [],
    historyEnd: input.historyEnd ?? true,
    historyKey: input.historyKey ?? "initial"
  };
}
