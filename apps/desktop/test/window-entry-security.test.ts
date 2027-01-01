import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  INSPECTOR_WINDOW_FRAME_NAME,
  INSPECTOR_WINDOW_URL,
  isDesktopExtensionId,
  isDesktopExtensionWindowOwner,
  isDesktopSessionWindowOpenRequest,
  isDesktopSessionWindowOwner,
  desktopExtensionWindowKey,
  isInspectorWindowOpenRequest
} from "../src/channels.js";
import {
  createNavigationPolicy,
  isAllowedDesktopAppEntrySearch,
  isAllowedExtensionWindowNavigation,
  extensionWindowEntryUrl,
  globalVoiceOverlayEntryUrl,
  isAllowedGlobalVoiceOverlayNavigation,
  isAllowedMainFrameNavigation,
  isAllowedPackagedBundleResource,
  isAllowedPartnerWindowNavigation,
  isAllowedPrimaryWindowNavigation,
  isAllowedRuntimeProcessMonitorNavigation,
  isAllowedSessionWindowNavigation,
  isAllowedSessionWindowMetadata,
  partnerWindowEntryUrl,
  runtimeProcessMonitorEntryUrl,
  sessionWindowRouteHash
} from "../src/security.js";
import { remoteDesktopViewerEntryUrl, isAllowedRemoteDesktopViewerNavigation } from "../src/security.js";

describe("trusted auxiliary window entries", () => {
  it("serves the packaged voice overlay and confines navigation to its own entry", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const entry = globalVoiceOverlayEntryUrl("joko://app/index.html?discard=1#/tasks/example");
    expect(entry).toBe("joko://app/index.html?globalVoiceOverlay=1");
    expect(isAllowedPackagedBundleResource(entry, policy)).toBe(true);
    expect(isAllowedGlobalVoiceOverlayNavigation(entry, policy)).toBe(true);
    expect(isAllowedPrimaryWindowNavigation(entry, policy)).toBe(false);
    for (const mismatch of [entry + "&globalVoiceOverlay=1", entry + "#/tasks/example", entry.replace("index.html", "other.html")]) {
      expect(isAllowedGlobalVoiceOverlayNavigation(mismatch, policy)).toBe(false);
      expect(isAllowedPackagedBundleResource(mismatch, policy)).toBe(false);
    }

    const dev = createNavigationPolicy(resolve("dist/web/index.html"), "http://127.0.0.1:4319/app");
    expect(isAllowedGlobalVoiceOverlayNavigation("http://127.0.0.1:4319/app?globalVoiceOverlay=1", dev)).toBe(true);
    expect(isAllowedGlobalVoiceOverlayNavigation("http://127.0.0.1:4319/other?globalVoiceOverlay=1", dev)).toBe(false);
  });

  it("loads the standalone remote viewer with a dedicated query and rejects primary or mixed entries", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const entry = remoteDesktopViewerEntryUrl("joko://app/index.html?old=1#/tasks/example");
    expect(entry).toBe("joko://app/index.html?remoteDesktopViewer=1");
    expect(isAllowedPackagedBundleResource(entry, policy)).toBe(true);
    expect(isAllowedRemoteDesktopViewerNavigation(entry, policy)).toBe(true);
    expect(isAllowedPrimaryWindowNavigation(entry, policy)).toBe(false);
    for (const value of [entry + "&runtimeProcessMonitor=1", entry + "#/tasks/example", "joko://app/index.html?remoteDesktopViewer=0"]) {
      expect(isAllowedRemoteDesktopViewerNavigation(value, policy)).toBe(false);
    }
  });
  it("accepts only current-v1 Extension identities", () => {
    expect(isDesktopExtensionId("extension_0123456789abcdef0123456789abcdef")).toBe(true);
    expect(isDesktopExtensionId("extension_0123456789ABCDEF0123456789ABCDEF")).toBe(false);
    expect(isDesktopExtensionId("extension_0123456789abcdef0123456789abcde")).toBe(false);
    expect(isDesktopExtensionId("../extension_0123456789abcdef0123456789abcdef")).toBe(false);
  });

  it("binds an Extension window to its exact native owner identity", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const id = "extension_0123456789abcdef0123456789abcdef";
    const owner = { extensionId: id, profileId: "connection/one", serverId: "node-one" };
    const entry = extensionWindowEntryUrl("joko://app/index.html?old=1#/tasks/old", owner);
    expect(entry).toBe(`joko://app/index.html?extensionWindow=1&bootExtension=${id}#/extensions/${id}?profile=connection%2Fone&server=node-one`);
    expect(isAllowedExtensionWindowNavigation(entry, owner, policy)).toBe(true);
    expect(isAllowedPackagedBundleResource(entry, policy)).toBe(true);
    expect(isAllowedExtensionWindowNavigation(entry, { ...owner, extensionId: "extension_11111111111111111111111111111111" }, policy)).toBe(false);
    expect(isAllowedExtensionWindowNavigation("joko://app/index.html", owner, policy)).toBe(false);
    expect(isAllowedExtensionWindowNavigation(entry, { ...owner, profileId: "other" }, policy)).toBe(false);
    expect(isAllowedExtensionWindowNavigation(entry, { ...owner, serverId: "other" }, policy)).toBe(false);
    expect(desktopExtensionWindowKey(owner)).not.toBe(desktopExtensionWindowKey({ ...owner, profileId: "other" }));
    expect(desktopExtensionWindowKey(owner)).not.toBe(desktopExtensionWindowKey({ ...owner, serverId: "other" }));
    expect(isDesktopExtensionWindowOwner({ ...owner, profileId: "" })).toBe(false);
    expect(isDesktopExtensionWindowOwner({ ...owner, secret: "unexpected" })).toBe(false);
    const mismatchedRoute = `joko://app/index.html?extensionWindow=1&bootExtension=${id}#/extensions/extension_11111111111111111111111111111111`;
    expect(isAllowedExtensionWindowNavigation(
      mismatchedRoute,
      owner,
      policy
    )).toBe(false);
    expect(isAllowedPackagedBundleResource(mismatchedRoute, policy)).toBe(false);
    expect(isAllowedExtensionWindowNavigation(
      `joko://app/index.html?extensionWindow=1&bootExtension=${id}&auth=secret#/extensions/${id}`,
      owner,
      policy
    )).toBe(false);
  });

  it("binds a Task window query, route, and native owner to one exact identity", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const entry = "joko://app/index.html?sessionWindow=1&bootSession=task%2Fone#/tasks/task%2Fone";
    expect(isAllowedSessionWindowNavigation(entry, "task/one", policy)).toBe(true);
    expect(isAllowedPackagedBundleResource(entry, policy)).toBe(true);
    expect(isAllowedSessionWindowNavigation(entry, "task/two", policy)).toBe(false);
    expect(isAllowedSessionWindowNavigation(
      "joko://app/index.html?sessionWindow=1&bootSession=task%2Fone#/tasks/task%2Ftwo",
      "task/one",
      policy
    )).toBe(false);
    expect(isAllowedPackagedBundleResource(
      "joko://app/index.html?sessionWindow=1&bootSession=task%2Fone#/tasks/task%2Ftwo",
      policy
    )).toBe(false);
  });

  it("admits bounded message-anchor hashes on a Task window while rejecting cross-task or unsafe hash queries", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const base = "joko://app/index.html?sessionWindow=1&bootSession=task-1";
    expect(sessionWindowRouteHash("task-1")).toBe("#/tasks/task-1");
    expect(sessionWindowRouteHash("task-1", { messageEventId: "evt-9", messageId: "msg-9" }))
      .toBe("#/tasks/task-1?event=evt-9&message=msg-9");
    expect(sessionWindowRouteHash("task-1", { messageEventId: "evt-9" })).toBe("#/tasks/task-1?event=evt-9");
    expect(sessionWindowRouteHash("task-1", { messageId: "msg-9" })).toBe("#/tasks/task-1?message=msg-9");

    for (const hash of [
      "#/tasks/task-1?event=evt-9&message=msg-9",
      "#/tasks/task-1?message=msg-9&event=evt-9",
      "#/tasks/task-1?event=evt-9",
      "#/tasks/task-1?message=msg-9",
      `#/tasks/task-1?event=${"e".repeat(256)}&message=${"m".repeat(256)}`
    ]) {
      expect(isAllowedSessionWindowNavigation(base + hash, "task-1", policy)).toBe(true);
      expect(isAllowedPackagedBundleResource(base + hash, policy)).toBe(true);
    }

    for (const rejectedHash of [
      "#/tasks/task-2?event=evt-9",
      "#/tasks/task-1?",
      "#/tasks/task-1?&",
      "#/tasks/task-1?event=",
      "#/tasks/task-1?message=",
      "#/tasks/task-1?event=evt-9&",
      "#/tasks/task-1?&event=evt-9",
      "#/tasks/task-1?profile=other",
      "#/tasks/task-1?partner=p1",
      "#/tasks/task-1?join=join-1",
      "#/tasks/task-1?server=node-1",
      "#/tasks/task-1?event=evt-9&profile=other",
      "#/tasks/task-1?event=evt-9&partner=p1",
      "#/tasks/task-1?event=evt-1&event=evt-2",
      "#/tasks/task-1?message=msg-1&message=msg-2",
      "#/tasks/task-1?event=evt-1&message=msg-1&event=evt-2",
      "#/tasks/task-1?event=%20evt-9",
      "#/tasks/task-1?message=msg-9+",
      "#/tasks/task-1?event=evt%009",
      "#/tasks/task-1?event=evt%0A9",
      "#/tasks/task-1?message=msg%7F9",
      "#/tasks/task-1?event=evt\n9",
      `#/tasks/task-1?event=${"e".repeat(257)}`,
      `#/tasks/task-1?message=${"m".repeat(257)}`
    ]) {
      expect(isAllowedSessionWindowNavigation(base + rejectedHash, "task-1", policy)).toBe(false);
      expect(isAllowedPackagedBundleResource(base + rejectedHash, policy)).toBe(false);
    }

    const owner = { profileId: "profile-a", sessionId: "task-1" };
    expect(isDesktopSessionWindowOwner(owner)).toBe(true);
    expect(isDesktopSessionWindowOwner({ ...owner, messageEventId: "evt-9" })).toBe(false);
    expect(isDesktopSessionWindowOpenRequest(owner)).toBe(true);
    expect(isDesktopSessionWindowOpenRequest({ ...owner, messageEventId: "evt-9", messageId: "msg-9" })).toBe(true);
    expect(isDesktopSessionWindowOpenRequest({ ...owner, messageEventId: "evt-9", extra: true })).toBe(false);
  });

  it("reads only the original task window metadata after navigating within the same profile", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const base = "joko://app/index.html?sessionWindow=1&bootSession=boot";
    const owner = { sessionId: "boot", profileId: "device" };
    for (const hash of ["#/settings/personalization", "#/tasks/new", "#/tasks/created?profile=device"]) {
      expect(isAllowedSessionWindowMetadata(base + hash, owner, policy)).toBe(true);
      expect(isAllowedSessionWindowNavigation(base + hash, owner.sessionId, policy)).toBe(false);
    }
    for (const hash of ["#/tasks/created?profile=other", "#/tasks/created?profile=device&profile=other",
      "#/tasks/created?partner=other", "#/shared-tasks/guest?profile=device", "#/extensions/another"]) {
      expect(isAllowedSessionWindowMetadata(base + hash, owner, policy)).toBe(false);
    }
    expect(isAllowedSessionWindowMetadata(base.replace("bootSession=boot", "bootSession=other") + "#/tasks/created", owner, policy)).toBe(false);
    expect(isAllowedSessionWindowMetadata(base.replace("joko://app", "https://example.test") + "#/tasks/created", owner, policy)).toBe(false);
  });

  it("binds a Partner window to its own node and conversation without admitting another route", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const owner = { kind: "group", profileId: "connection/one", serverId: "node-one", conversationId: "network:join-one:room" } as const;
    const entry = partnerWindowEntryUrl("joko://app/index.html?auth=old#/tasks/old", owner);
    expect(entry).toBe("joko://app/index.html?partnerWindow=group&bootPartner=network%3Ajoin-one%3Aroom&profile=connection%2Fone&server=node-one");
    expect(isAllowedPartnerWindowNavigation(entry, owner, policy)).toBe(true);
    const messageLink = "joko://partner-group/network%3Ajoin-one%3Aroom?server=node-one&message=reply&sequence=17&thread=root";
    // The verified native owner keeps the position out of the window URL.
    expect(partnerWindowEntryUrl(entry, { ...owner, messageLink })).toBe(entry);
    for (const bad of [{ ...owner, kind: "private" as const }, { ...owner, serverId: "node-two" },
      { ...owner, conversationId: "network:host:room" }]) expect(() => partnerWindowEntryUrl(entry, { ...bad, messageLink })).toThrow();
    expect(() => partnerWindowEntryUrl(entry, { ...owner, messageLink: messageLink + "&message=other" })).toThrow();

    expect(isAllowedPackagedBundleResource(entry, policy)).toBe(true);
    expect(isAllowedPrimaryWindowNavigation(entry, policy)).toBe(false);
    expect(isAllowedPartnerWindowNavigation(entry, { ...owner, serverId: "node-two" }, policy)).toBe(false);
    expect(isAllowedPartnerWindowNavigation(entry, { ...owner, conversationId: "network:host:room" }, policy)).toBe(false);
    expect(isAllowedPartnerWindowNavigation(entry, { ...owner, kind: "private" }, policy)).toBe(false);
    for (const mismatch of [entry + "&profile=other", entry + "&auth=secret", entry + "#/tasks/example"]) {
      expect(isAllowedPartnerWindowNavigation(mismatch, owner, policy)).toBe(false);
      expect(isAllowedPackagedBundleResource(mismatch, policy)).toBe(false);
    }
  });

  it("admits only exact credential-free application queries", () => {
    for (const search of [
      "?runtimeProcessMonitor=1",
      "?sessionWindow=1&bootSession=task-1",
      "?bootSession=task-1&sessionWindow=1",
      "?extensionWindow=1&bootExtension=extension_0123456789abcdef0123456789abcdef",
      "?bootExtension=extension_0123456789abcdef0123456789abcdef&extensionWindow=1"
    ]) expect(isAllowedDesktopAppEntrySearch(search)).toBe(true);

    for (const search of [
      "?runtimeProcessMonitor=0",
      "?runtimeProcessMonitor=1&auth=secret",
      "?runtimeProcessMonitor=1&runtimeProcessMonitor=1",
      "?sessionWindow=1&bootSession=%20task",
      "?sessionWindow=1&bootSession=task&auth=secret",
      `?sessionWindow=1&bootSession=${"x".repeat(257)}`,
      "?extensionWindow=1&bootExtension=extension_0123456789abcdef0123456789abcdeg",
      "?extensionWindow=1&bootExtension=extension_0123456789abcdef0123456789abcdef&auth=secret",
      "?extensionWindow=1&bootExtension=extension_0123456789abcdef0123456789abcdef&bootExtension=extension_11111111111111111111111111111111"
    ]) expect(isAllowedDesktopAppEntrySearch(search)).toBe(false);
  });

  it("admits only the exact internal Inspector frame request", () => {
    expect(isInspectorWindowOpenRequest(INSPECTOR_WINDOW_URL, INSPECTOR_WINDOW_FRAME_NAME)).toBe(true);
    expect(isInspectorWindowOpenRequest("https://example.com", INSPECTOR_WINDOW_FRAME_NAME)).toBe(false);
    expect(isInspectorWindowOpenRequest(INSPECTOR_WINDOW_URL, "other-window")).toBe(false);
    expect(isInspectorWindowOpenRequest(undefined, INSPECTOR_WINDOW_FRAME_NAME)).toBe(false);
  });

  it("constructs a strict packaged monitor entry without renderer route state", () => {
    const policy = createNavigationPolicy(resolve("dist/web/index.html"));
    const entry = runtimeProcessMonitorEntryUrl("joko://app/index.html?discard=private#/settings/about");
    expect(entry).toBe("joko://app/index.html?runtimeProcessMonitor=1");
    expect(isAllowedMainFrameNavigation(entry, policy)).toBe(true);
    expect(isAllowedRuntimeProcessMonitorNavigation(entry, policy)).toBe(true);
    expect(isAllowedRuntimeProcessMonitorNavigation(`${entry}#/settings/about`, policy)).toBe(false);
    expect(isAllowedPrimaryWindowNavigation(entry, policy)).toBe(false);
    expect(isAllowedPrimaryWindowNavigation("joko://app/index.html#/settings/about", policy)).toBe(true);
    expect(isAllowedPackagedBundleResource("joko://app/index.html#/settings/about", policy)).toBe(true);
    expect(isAllowedPackagedBundleResource(entry, policy)).toBe(true);
    expect(isAllowedPackagedBundleResource(`${entry}#/runtime-process-monitor`, policy)).toBe(false);
    expect(runtimeProcessMonitorEntryUrl("http://127.0.0.1:4319/app?discard=private#/settings/about"))
      .toBe("http://127.0.0.1:4319/app?runtimeProcessMonitor=1");
    const developmentPolicy = createNavigationPolicy(resolve("dist/web/index.html"), "http://127.0.0.1:4319/app");
    expect(isAllowedPrimaryWindowNavigation("http://127.0.0.1:4319/app#/settings/about", developmentPolicy)).toBe(true);
    expect(isAllowedPrimaryWindowNavigation("http://127.0.0.1:4319/app?runtimeProcessMonitor=1", developmentPolicy)).toBe(false);
    expect(isAllowedRuntimeProcessMonitorNavigation("http://127.0.0.1:4319/app?runtimeProcessMonitor=1", developmentPolicy)).toBe(true);
    expect(isAllowedRuntimeProcessMonitorNavigation("http://127.0.0.1:4319/other?runtimeProcessMonitor=1", developmentPolicy)).toBe(false);
  });
});
