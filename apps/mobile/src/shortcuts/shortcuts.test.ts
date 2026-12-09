import { describe, expect, it, vi } from "vitest";
import { CapabilitySupport, SessionAttentionKind, SessionState, TargetState, capabilityNames } from "@joko/contracts";
import { emptyMobileAutomationsState } from "../mobile-automation";
import type { MobileState } from "../mobile-client";
import { parseMobileNativeIntent } from "../mobile-native-intent";
import { emptyMobilePartnerPrivateState } from "../mobile-partner-private";
import { emptyMobileFilesState } from "../workspace-files";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => null }));
import {
  isJokoShortcutUrl,
  normalizeBackgroundRequestPayload,
  normalizeForegroundActionPayload,
  parseShortcutDeepLink,
  ShortcutDeduplicator,
} from "./shortcut-intent";
import { buildShortcutCatalog, stableShortcutCatalogFingerprint } from "./shortcut-catalog";
import {
  executeShortcutBackgroundRequest,
  executeShortcutForegroundAction,
} from "./shortcut-execution";

function sampleState(overrides: Partial<MobileState> = {}): MobileState {
  return {
    status: "connected",
    busy: false,
    connectionMode: "saved",
    discoveryState: "ready",
    nearby: [],
    older: [],
    live: [],
    liveStatus: "paused",
    historyBusy: false,
    historyEnd: true,
    pending: [],
    homeSearchQuery: "",
    homeSearchFilter: "active",
    homeSearchStatus: "idle",
    homeSearchMatches: [],
    files: emptyMobileFilesState(),
    automations: emptyMobileAutomationsState(),
    partnerPrivate: emptyMobilePartnerPrivateState(),
    activeProfileId: "profile-1",
    automaticProfileId: "profile-1",
    saved: [
      {
        profileId: "profile-1",
        origin: "https://node-a.example.test",
        serverId: "srv-1",
        connectionId: "conn-1",
        deviceId: "dev-1",
        displayName: "Studio Mac",
        automatic: true,
        credentialState: "available",
        pendingOperations: [],
      },
      {
        profileId: "profile-2",
        origin: "https://node-b.example.test",
        serverId: "srv-2",
        connectionId: "conn-2",
        deviceId: "dev-2",
        displayName: "Linux Box",
        automatic: false,
        credentialState: "available",
        pendingOperations: [],
      },
    ],
    owner: {
      server: { serverId: "srv-1" } as never,
      backends: [
        {
          backendId: "pi",
          capabilities: {
            capabilities: [{ name: capabilityNames.inputText, support: CapabilitySupport.SUPPORTED }],
          },
        } as never,
      ],
      targets: [
        { targetId: "target-1", backendId: "pi", state: TargetState.ACTIVE } as never,
      ],
      sessions: [
        {
          sessionId: "sess-waiting",
          displayName: "Review PR #42",
          state: SessionState.WAITING,
          archived: false,
          hidden: false,
          nativeBinding: { runtimeAttached: true },
        } as never,
        {
          sessionId: "sess-running",
          displayName: "Build release",
          state: SessionState.RUNNING,
          archived: false,
          hidden: false,
          nativeBinding: { runtimeAttached: true },
        } as never,
      ],
      sessionAttentions: [
        { sessionId: "sess-done", kind: SessionAttentionKind.DONE } as never,
      ],
    } as never,
    ...overrides,
  };
}

describe("Joko system shortcuts intent parsing and hardening", () => {
  it("parses valid joko://shortcut URLs while rejecting joko://app and unknown actions", () => {
    expect(isJokoShortcutUrl("joko://shortcut/voice-new-task?nonce=n1")).toBe(true);
    expect(isJokoShortcutUrl("joko://app/shortcut/voice-new-task")).toBe(false);
    expect(parseMobileNativeIntent("joko://app")).toBeUndefined();
    expect(parseShortcutDeepLink("joko://app/shortcut/voice-new-task")).toBeUndefined();
    expect(parseShortcutDeepLink("joko://shortcut/send-task-silent?prompt=hi")).toBeUndefined();

    const voice = parseShortcutDeepLink(
      "joko://shortcut/voice-new-task?profileId=profile-1&nodeName=Studio%20Mac&initialText=Check%20CI&nonce=n-1",
    );
    expect(voice).toEqual({
      id: "n-1",
      kind: "voice_new_task",
      profileId: "profile-1",
      nodeName: "Studio Mac",
      initialText: "Check CI",
    });

    const openInvalidDest = parseShortcutDeepLink("joko://shortcut/open?destination=../../secret&nonce=n-2");
    expect(openInvalidDest).toEqual({
      id: "n-2",
      kind: "open_destination",
      destination: "pending-tasks",
    });

    const callDefault = parseShortcutDeepLink("joko://shortcut/voice-call?partnerId=default&nonce=n-3");
    expect(callDefault).toEqual({
      id: "n-3",
      kind: "voice_call",
    });
  });

  it("normalizes native payloads, bounds attachments, and deduplicates repeated launches", () => {
    const fg = normalizeForegroundActionPayload({
      id: "a-1",
      kind: "open_destination",
      destination: "remote-desktop",
      profileId: "auto",
    });
    expect(fg).toEqual({
      id: "a-1",
      kind: "open_destination",
      destination: "remote-desktop",
    });

    const bg = normalizeBackgroundRequestPayload({
      id: "req-1",
      kind: "send_task",
      prompt: "Ship release",
      attachments: [
        { uri: "file:///tmp/1.png", name: "1.png", mimeType: "image/png", size: 512, kind: "image" },
        { uri: "file:///tmp/empty.txt", name: "empty.txt", mimeType: "text/plain", size: 0, kind: "file" },
      ],
    });
    expect(bg?.attachments).toHaveLength(1);
    expect(bg?.attachments?.[0]?.name).toBe("1.png");

    const dedupe = new ShortcutDeduplicator(5_000);
    expect(dedupe.claim("x", 1000)).toBe(true);
    expect(dedupe.claim("x", 2000)).toBe(false);
    expect(dedupe.claim("x", 7000)).toBe(true);
  });
});

describe("Joko system shortcuts catalog and revocation boundaries", () => {
  it("projects paired nodes, partners, and task counts, and returns null on disconnect or revocation", () => {
    const state = sampleState();
    const catalog = buildShortcutCatalog(state, [
      { id: "p-1", partnerId: "p-1", name: "Architect", profileId: "profile-1", hostName: "Studio Mac", hostOnline: true, isDefault: true },
    ], 12345);
    expect(catalog).not.toBeNull();
    expect(catalog?.ownerKey).toMatch(/^[0-9a-f]{64}$/u);
    expect(catalog?.nodes).toEqual([
      { id: "profile-1", name: "Studio Mac", online: true },
      { id: "profile-2", name: "Linux Box", online: false },
    ]);
    expect(catalog?.taskStatus?.waitingCount).toBe(1);
    expect(catalog?.taskStatus?.runningCount).toBe(1);
    expect(catalog?.taskStatus?.topTaskTitle).toBe("Review PR #42");
    expect(stableShortcutCatalogFingerprint(catalog)).toBe(
      stableShortcutCatalogFingerprint(buildShortcutCatalog(state, [
        { id: "p-1", partnerId: "p-1", name: "Architect", profileId: "profile-1", hostName: "Studio Mac", hostOnline: true, isDefault: true },
      ], 99999)),
    );

    expect(buildShortcutCatalog(sampleState({ status: "revoked" }), [])).toBeNull();
    expect(buildShortcutCatalog(sampleState({ status: "unpaired", activeProfileId: undefined }), [])).toBeNull();
  });
});

describe("Joko system shortcuts foreground and background execution", () => {
  it("routes voice_new_task, voice_call, and pending-tasks foreground actions", async () => {
    const state = sampleState();
    const openPage = vi.fn();
    const openRemoteDesktop = vi.fn();
    const openNewTaskWithShortcut = vi.fn();
    const openPartnerVoice = vi.fn(async () => undefined);
    const selectSession = vi.fn(async () => undefined);
    const connectProfile = vi.fn(async () => undefined);
    const runtime = {
      snapshot: () => state,
      connectProfile,
      selectSession,
      openPage,
      openRemoteDesktop,
      openNewTaskWithShortcut,
      openPartnerVoice,
    };

    await executeShortcutForegroundAction({
      id: "fg-1",
      kind: "voice_new_task",
      initialText: "Check logs",
    }, runtime);
    expect(openNewTaskWithShortcut).toHaveBeenCalledWith({
      nonce: "fg-1",
      initialText: "Check logs",
      autoStartVoice: true,
    });

    await executeShortcutForegroundAction({
      id: "fg-2",
      kind: "open_destination",
      destination: "pending-tasks",
    }, runtime);
    expect(selectSession).toHaveBeenCalledWith("sess-waiting");
    expect(openPage).toHaveBeenCalledWith("task");

    await executeShortcutForegroundAction({
      id: "fg-3",
      kind: "voice_call",
      partnerId: "p-1",
    }, runtime);
    expect(openPartnerVoice).toHaveBeenCalledWith("p-1");
  });

  it("fails closed when device is locked and always cleans up staged attachments", async () => {
    const cleanup = vi.fn();
    const locked = await executeShortcutBackgroundRequest({
      id: "req-locked",
      kind: "send_task",
      prompt: "Run build",
      attachments: [{ uri: "file:///tmp/a.png", name: "a.png", mimeType: "image/png", size: 10, kind: "image" }],
    }, {
      snapshot: () => sampleState(),
      isProtectedDataAvailable: async () => false,
      connectProfile: async () => undefined,
      createTask: vi.fn(async () => ({ ok: true, sessionId: "s-1" })),
      cleanupAttachments: cleanup,
      locale: () => "en",
    });
    expect(locked).toEqual({ ok: false, errorCode: "device_locked" });
    expect(cleanup).toHaveBeenCalledWith("req-locked");
  });

  it("sends background tasks and returns live task status", async () => {
    const cleanup = vi.fn();
    const createTask = vi.fn(async () => ({ ok: true, sessionId: "sess-created" }));
    const sent = await executeShortcutBackgroundRequest({
      id: "req-send",
      kind: "send_task",
      prompt: "Fix unit test",
      attachments: [{ uri: "file:///tmp/log.txt", name: "log.txt", mimeType: "text/plain", size: 42, kind: "file" }],
    }, {
      snapshot: () => sampleState(),
      isProtectedDataAvailable: async () => true,
      connectProfile: async () => undefined,
      createTask,
      cleanupAttachments: cleanup,
      locale: () => "en",
    });
    expect(sent).toMatchObject({
      ok: true,
      sessionId: "sess-created",
      profileId: "profile-1",
      nodeName: "Studio Mac",
    });
    expect(sent.deepLink).toBe("joko://task/sess-created?profile=profile-1&server=srv-1");
    expect(cleanup).toHaveBeenCalledWith("req-send");

    const status = await executeShortcutBackgroundRequest({
      id: "req-status",
      kind: "get_task_status",
      refreshLive: true,
    }, {
      snapshot: () => sampleState(),
      isProtectedDataAvailable: async () => true,
      connectProfile: async () => undefined,
      createTask,
      cleanupAttachments: cleanup,
      locale: () => "en",
    });
    expect(status).toMatchObject({
      ok: true,
      waitingCount: 1,
      runningCount: 1,
      topTaskTitle: "Review PR #42",
    });
  });

  it("stages shortcut task attachments via stageShortcutAttachments and dispatches Partner messages", async () => {
    const { sendShortcutPartnerMessage, stageShortcutAttachments } = await import("./shortcut-execution");
    type PickedCandidate = import("../mobile-attachments").MobilePickedAttachmentCandidate;
    const fakeAttachmentFiles = {
      stageCandidates: vi.fn(async (
        _profileId: string,
        _current: readonly import("../mobile-attachments").MobileComposerAttachment[],
        _policy: import("../mobile-attachments").MobileAttachmentPolicy,
        candidates: readonly PickedCandidate[],
      ) => candidates.map((candidate, index) => ({
        state: "local" as const,
        attachmentId: `staged-${index + 1}`,
        kind: candidate.mediaType.startsWith("image/") ? "image" as const : "file" as const,
        fileName: candidate.fileName,
        mediaType: candidate.mediaType,
        byteSize: candidate.byteSize,
        sha256Hex: "a".repeat(64),
        capturedAtUnixMs: 1_000,
      }))),
    };
    const policy = {
      images: true,
      files: true,
      maximumItems: 5,
      maximumBytes: 1024 * 1024,
      imageMediaTypes: [],
      fileMediaTypes: [],
    };
    const staged = await stageShortcutAttachments({
      profileId: "profile-1",
      policy,
      attachmentFiles: fakeAttachmentFiles,
      newId: () => "att-1",
      attachments: [{ uri: "file:///tmp/photo.png", name: "photo.png", mimeType: "image/png", size: 512, kind: "image" }],
    });
    expect(staged).toHaveLength(1);
    expect(fakeAttachmentFiles.stageCandidates).toHaveBeenCalledWith(
      "profile-1",
      [],
      policy,
      [{ uri: "file:///tmp/photo.png", fileName: "photo.png", mediaType: "image/png", byteSize: 512 }],
      expect.any(Function),
    );

    const state = sampleState({
      selectedId: undefined,
      owner: {
        ...sampleState().owner!,
        sessions: [
          ...sampleState().owner!.sessions,
          { sessionId: "partner-sess-1", targetId: "target-1", displayName: "Architect", state: 1, archived: false } as never,
        ],
      },
    });
    const mutableState = { ...state };
    const select = vi.fn(async (sessionId: string) => {
      mutableState.selectedId = sessionId;
      mutableState.detail = { sessions: [{ sessionId, targetId: "target-1", displayName: "Architect" }] } as never;
    });
    const send = vi.fn(async () => true);
    const cleanup = vi.fn();

    const result = await executeShortcutBackgroundRequest({
      id: "req-partner",
      kind: "message_partner",
      partnerId: "partner-1",
      message: "Check deployment",
      attachments: [{ uri: "file:///tmp/log.txt", name: "log.txt", mimeType: "text/plain", size: 120, kind: "file" }],
    }, {
      snapshot: () => mutableState,
      isProtectedDataAvailable: async () => true,
      connectProfile: async () => undefined,
      createTask: vi.fn(async () => ({ ok: false })),
      sendPartnerMessage: (partnerId, message, attachments) => sendShortcutPartnerMessage({
        client: {
          state: mutableState,
          select,
          send,
          partnerDirectoryTransport: () => ({
            ownerKey: "owner-1",
            list: async () => ({
              partners: [{
                partnerId: "partner-1",
                displayName: "Architect",
                canonicalSessionId: "partner-sess-1",
                lifecycle: "active",
                initializationState: "ready",
                pauseCleanupPending: false,
              }],
            } as never),
          }) as never,
          taskAttachmentControls: () => ({ surfaceOwnerKey: "s-owner", policy } as never),
        },
        attachmentFiles: fakeAttachmentFiles,
        newId: () => "att-partner-1",
        partnerId,
        message,
        attachments,
      }),
      cleanupAttachments: cleanup,
      locale: () => "en",
    });

    expect(result).toMatchObject({
      ok: true,
      sessionId: "partner-sess-1",
      partnerName: "Architect",
    });
    expect(select).toHaveBeenCalledWith("partner-sess-1");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      text: "Check deployment",
      attachments: [expect.objectContaining({ fileName: "log.txt" })],
    }), {});
    expect(cleanup).toHaveBeenCalledWith("req-partner");
  });

  it("honors request.profileId in get_quota_summary by connecting the requested saved node first", async () => {
    let currentState = sampleState({ activeProfileId: "profile-1" });
    const connectProfile = vi.fn(async (profileId: string) => {
      currentState = sampleState({
        activeProfileId: profileId,
        owner: {
          ...currentState.owner!,
          server: { serverId: profileId === "profile-2" ? "srv-2" : "srv-1" } as never,
        } as never,
      });
    });

    const today = new Date().toISOString().slice(0, 10);
    const quota = await executeShortcutBackgroundRequest({
      id: "req-quota-2",
      kind: "get_quota_summary",
      profileId: "profile-2",
      refreshLive: true,
    }, {
      snapshot: () => currentState,
      isProtectedDataAvailable: async () => true,
      connectProfile,
      createTask: vi.fn(async () => ({ ok: false })),
      readQuotaSource: () => ({
        key: "owner-2",
        catalog: "cat-2",
        providers: [{ providerId: "anthropic", displayName: "Claude" }],
        readQuota: async () => undefined,
        readUsage: async () => ({
          days: [{ day: today, costComplete: true, estimated: false, currencyTotals: [], usage: { totalTokens: 125_000n } }],
        }),
      }) as never,
      cleanupAttachments: vi.fn(),
      locale: () => "en",
    });

    expect(connectProfile).toHaveBeenCalledWith("profile-2");
    expect(quota).toMatchObject({
      ok: true,
      profileId: "profile-2",
      nodeName: "Linux Box",
      todayTokens: "125.0K",
    });
    expect(String(quota.summary)).toContain("Today: 125.0K tokens");
  });

  it("aborts in-flight background shortcut execution when cancelled via AbortSignal", async () => {
    const abort = new AbortController();
    const createTask = vi.fn(async () => ({ ok: true, sessionId: "should-not-create" }));
    const cleanup = vi.fn();

    const promise = executeShortcutBackgroundRequest({
      id: "req-cancel",
      kind: "send_task",
      profileId: "profile-2",
      prompt: "Run long task",
      attachments: [{ uri: "file:///tmp/a.txt", name: "a.txt", mimeType: "text/plain", size: 12, kind: "file" }],
    }, {
      snapshot: () => sampleState(),
      isProtectedDataAvailable: async () => true,
      connectProfile: async () => {
        abort.abort();
      },
      createTask,
      cleanupAttachments: cleanup,
      locale: () => "en",
    }, {
      signal: abort.signal,
    });

    await expect(promise).resolves.toEqual({ ok: false, errorCode: "cancelled" });
    expect(createTask).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledWith("req-cancel");
  });
});
