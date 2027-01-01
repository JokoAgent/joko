import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  ArtifactKind,
  AudioArtifactKind,
  AuthenticationState,
  BackendHealth,
  BackgroundTaskState,
  BrowserAutomationTarget,
  BrowserProviderState,
  BrowserTakeoverState,
  CapabilitySupport,
  CompactionState,
  ContextRebuildReason,
  EventPayloadSchema,
  EventSchema,
  ExtensionStatusChangedEventSchema,
  ExtensionStatusSchema,
  ExtensionWidgetChangedEventSchema,
  ExtensionWidgetSchema,
  ExtensionWidgetPlacement,
  DiffLineKind,
  FileChangeKind,
  ErrorSeverity,
  GitFileStatus,
  GitSafetyMode,
  InteractionKind,
  InteractionState,
  InstallationState,
  MessageInputDelivery,
  MessageRole,
  ModelInputModality,
  ModelOutputModality,
  ObjectiveLifecycleAction,
  ObjectiveStatus,
  ProviderApiCompatibility,
  ProviderKind,
  ProviderLoginMethod,
  QueueDeliveryMode,
  QueueDispatchState,
  QueueInputDispatchOutcome,
  QueueItemState,
  QueueSourceKind,
  RetryState,
  ReviewFailureCode,
  ReviewFreshnessState,
  ReviewRunState,
  ReviewTargetKind,
  RunState,
  RunUsageSummarySchema,
  RuntimeRecoveryState,
  RuntimeCommandSource,
  RuntimeCommandInputMode,
  SessionAttentionKind,
  SessionState,
  SnapshotInvalidationReason,
  MODEL_FAVORITES_INVALIDATION_SCOPE,
  SnapshotSchema,
  TaskTagColor,
  ToolCallOutputMode,
  ToolCallState,
  type Event
} from "@joko/contracts";
import { describe, expect, it } from "vitest";
import {
  classifyEventContinuity,
  mapSnapshot,
  projectSnapshotEvent,
  requiresEventSnapshotResync
} from "./gateway.js";
import { collectTimelineGalleryImages } from "./components/timeline-image-gallery.js";
import { projectTimelineRenderItems } from "./components/timeline-render-items.js";
import {
  createSidebarDoneAttentionVisibilityState,
  reconcileSidebarDoneAttentionVisibility,
  sidebarSessionIndicatorState,
  visibleSidebarAttention
} from "./sidebar-layout.js";
import { Code, ConnectError } from "@connectrpc/connect";

const serviceNodeLocation = { kind: { case: "serviceNode" as const, value: {} } } as const;

it("shows a successful Pi generation beside collapsed work and yields to the same image in the assistant body", () => {
  const serviceGeneration = 9n;
  let raw = create(SnapshotSchema, { generation: serviceGeneration });
  let snapshot = mapSnapshot(raw);
  const identity = { backendId: "pi", targetId: "target", sessionId: "task", runId: "run", attemptId: "attempt", generation: 1n };
  const image = { altText: "Generated sample", blob: {
    blobId: "generated-blob", fileName: "generated.png", mediaType: "image/png", byteSize: 68n, sha256Hex: "a".repeat(64)
  } };
  const normalImage = { ...image, blob: { ...image.blob, blobId: "screenshot-blob", fileName: "screenshot.png" } };
  const apply = (event: Event) => { ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, event)); };
  const tool = (sequence: bigint, toolId: string, state: ToolCallState, output: typeof image) => create(EventSchema, {
    eventId: `completion-${sequence}`, identity, cursor: { generation: serviceGeneration, sequence }, payload: { kind: {
      case: "toolCallCompleted", value: { toolCall: { toolCallId: `call-${sequence}`, toolId, state,
        sessionId: "task", runId: "run", attemptId: "attempt", result: { parts: [{ content: { case: "image", value: output } }] } }
      }
    } }
  });
  apply(tool(1n, "screenshot", ToolCallState.SUCCEEDED, normalImage));
  apply(tool(2n, "image_generate", ToolCallState.SUCCEEDED, image));
  const items = () => snapshot.timelineBySession.get("task") ?? [];
  expect(projectTimelineRenderItems(items())).toMatchObject([
    { type: "work", defaultCollapsed: true, children: [
      { id: "call-1", attachments: [{ blobId: "screenshot-blob" }] }, { id: "call-2", attachments: [] }
    ] },
    { type: "item", item: { kind: "image", sourceEventId: "completion-2", artifact: { blobId: "generated-blob" } } }
  ]);
  expect(collectTimelineGalleryImages(items()).filter(entry => entry.blobId === image.blob.blobId)).toHaveLength(1);
  apply(create(EventSchema, { eventId: "assistant", identity, cursor: { generation: serviceGeneration, sequence: 3n }, payload: { kind: {
    case: "messageCompleted", value: { messageId: "reply", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "image", value: image } }] }
  } } }));
  expect(items().filter(item => item.kind === "image")).toEqual([]);
  expect(items().find(item => item.id === "reply")?.attachments).toMatchObject([{ blobId: "generated-blob" }]);
  expect(collectTimelineGalleryImages(items()).filter(entry => entry.blobId === image.blob.blobId)).toHaveLength(1);
});

describe("independent thinking completion", () => {
  const scoped = (sequence: bigint, kind: any, scope = {}) => create(EventSchema, { eventId: `thinking-${sequence}`,
    cursor: { generation: 1n, sequence }, occurredAt: { seconds: sequence },
    identity: { backendId: "pi", targetId: "target", sessionId: "task", runId: "run", attemptId: "attempt", generation: 4n, ...scope },
    payload: { kind } });
  const delta = scoped(1n, { case: "thinkingDelta", value: { messageId: "original-block", contentIndex: 0, delta: "Draft" } });
  const completion = (scope = {}) => scoped(4n, { case: "messageCompleted", value: { messageId: "completed-message", role: MessageRole.ASSISTANT, blocks: [
    { content: { case: "thinking", value: { text: "Final reasoning", streamBlockId: "original-block", durationMs: 2_500n } } },
    { content: { case: "text", value: "Answer" } }
  ] } }, scope);

  it("seals the original card before the full message and adopts its exact source without changing the completion id", () => {
    let raw = create(SnapshotSchema, { generation: 1n });
    let snapshot = mapSnapshot(raw);
    const apply = (event: Event) => { ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, event)); };
    apply(delta);
    const originalId = snapshot.timelineBySession.get("task")?.[0]?.id;
    const terminal = scoped(2n, { case: "thinkingDelta", value: { messageId: "original-block", contentIndex: 0, delta: "", final: true,
      finalText: "Final reasoning", durationMs: 2_500n } });
    apply(terminal);
    expect(snapshot.timelineBySession.get("task")).toMatchObject([{ id: originalId, text: "Final reasoning", streaming: false, thinkingCompleted: true, thinkingDurationMs: 2_500 }]);
    apply(scoped(3n, { case: "thinkingDelta", value: { messageId: "original-block", contentIndex: 0, delta: " late" } }));
    expect(snapshot.timelineBySession.get("task")?.[0]?.text).toBe("Final reasoning");
    const final = completion();
    const originalWire = toBinary(EventSchema, final);
    apply(final);
    expect(snapshot.timelineBySession.get("task")?.filter(item => item.kind === "thinking")).toMatchObject([
      { id: originalId, messageId: "completed-message", sourceEventId: final.eventId, text: "Final reasoning", streaming: false, thinkingDurationMs: 2_500 }
    ]);
    expect(snapshot.timelineBySession.get("task")).toHaveLength(2);
    expect(toBinary(EventSchema, final)).toEqual(originalWire);
    apply(scoped(5n, { case: "thinkingDelta", value: { messageId: "original-block", contentIndex: 0, delta: " late after adoption" } }));
    expect(snapshot.timelineBySession.get("task")).toHaveLength(2);
    expect(snapshot.timelineBySession.get("task")?.[0]?.text).toBe("Final reasoning");
    const empty = create(SnapshotSchema, { generation: 1n });
    const first = projectSnapshotEvent(empty, mapSnapshot(empty), delta);
    const hidden = projectSnapshotEvent(first.rawSnapshot, first.snapshot, scoped(2n, { case: "thinkingDelta", value: {
      messageId: "original-block", contentIndex: 0, delta: "", final: true, hidden: true, finalText: "PRIVATE"
    } }));
    const adopted = projectSnapshotEvent(hidden.rawSnapshot, hidden.snapshot, final).snapshot;
    expect(adopted.timelineBySession.get("task")?.find(item => item.kind === "thinking"))
      .toMatchObject({ text: "", thinkingRedacted: true, streaming: false });
  });

  it.each([{ backendId: "codex" }, { targetId: "other" }, { sessionId: "other" }, { runId: "other" },
    { attemptId: "other" }, { attemptId: "" }, { backendId: "" }, { targetId: "" }, { generation: 5n }])("retains the original thinking when a completion cites it from another owner: %o", scope => {
    const raw = create(SnapshotSchema, { generation: 1n });
    const first = projectSnapshotEvent(raw, mapSnapshot(raw), delta);
    const result = projectSnapshotEvent(first.rawSnapshot, first.snapshot, completion(scope)).snapshot;
    const all = [...result.timelineBySession.values()].flat().filter(item => item.kind === "thinking");
    expect(all).toHaveLength(2);
    expect(all.find(item => item.text === "Draft")).toMatchObject({ streaming: true, thinkingStreamOwner: expect.any(String) });
  });
});

describe("event continuity", () => {
  const eventAt = (sequence: bigint, generation = 7n): Event => create(EventSchema, {
    eventId: `event-${sequence}`,
    cursor: { generation, sequence },
    payload: { kind: { case: "statusStream", value: { statusId: "status", label: "Working" } } }
  });

  it("detects duplicate, gap, generation, and missing-cursor fallbacks", () => {
    expect(classifyEventContinuity(7n, 4n, eventAt(5n))).toBe("contiguous");
    expect(classifyEventContinuity(7n, 4n, eventAt(4n))).toBe("duplicate");
    expect(classifyEventContinuity(7n, 4n, eventAt(6n))).toBe("gap");
    expect(classifyEventContinuity(7n, 4n, eventAt(5n, 8n))).toBe("generationChanged");
    expect(classifyEventContinuity(7n, 4n, create(EventSchema, { eventId: "missing" }))).toBe("missingCursor");
  });

  it("requests a fresh snapshot when the stream rejects a stale generation or cursor", () => {
    expect(requiresEventSnapshotResync(new ConnectError("stale cursor", Code.FailedPrecondition))).toBe(true);
    expect(requiresEventSnapshotResync(new Error("wrapped", { cause: new ConnectError("old generation", Code.FailedPrecondition) }))).toBe(true);
    expect(requiresEventSnapshotResync(new ConnectError("temporarily offline", Code.Unavailable))).toBe(false);
  });
});

describe("Backend instance projection", () => {
  it("preserves typed installation, authentication, generation, and public failure state", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      backends: [{
        backendId: "backend-runtime",
        displayName: "Runtime",
        version: "1.2.3",
        health: BackendHealth.UNAVAILABLE,
        installationState: InstallationState.NOT_INSTALLED,
        authenticationState: AuthenticationState.SIGNED_OUT,
        entityVersion: { revision: { value: 4n }, generation: 9n },
        error: { code: "BACKEND_NOT_INSTALLED", message: "Install the runtime before use." }
      }]
    }));

    expect(snapshot.backends).toEqual([expect.objectContaining({
      id: "backend-runtime",
      health: "unavailable",
      instanceGeneration: 9,
      installationState: "notInstalled",
      authenticationState: "signedOut",
      error: "Install the runtime before use."
    })]);
  });

  it("preserves runtime resource kinds used to gate resource tooling", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      backends: [{
        backendId: "backend-resources",
        displayName: "Resource runtime",
        version: "1.0.0",
        health: BackendHealth.HEALTHY,
        installationState: InstallationState.INSTALLED,
        authenticationState: AuthenticationState.AUTHENTICATED,
        capabilities: {
          schemaVersion: "joko.core.v1",
          capabilities: [{
            name: "runtime.resources",
            support: CapabilitySupport.SUPPORTED,
            options: {
              kind: {
                case: "runtime",
                value: {
                  reportsResources: true,
                  resourceKinds: ["extension", "skill", "prompt", "package"]
                }
              }
            }
          }]
        }
      }]
    }));

    expect(snapshot.backends[0]?.capabilities.get("runtime.resources")?.options)
      .toEqual(["extension", "skill", "prompt", "package"]);
  });
});

describe("durable extension graphical state", () => {
  it("uses server timestamps for stable widget order after a reconnect snapshot", () => {
    const raw = create(SnapshotSchema, {
      extensionWidgets: [
        widget("latest", "above", 40n),
        widget("same-b", "above", 20n),
        widget("earliest", "below", 10n),
        widget("same-a", "above", 20n),
        { ...widget("cleared", "above", 30n), removed: true },
        { ...widget("empty", "above", 30n), lines: [] }
      ]
    });

    expect(mapSnapshot(raw).extensionWidgetsBySession.get("session-extension")?.map((value) => value.key)).toEqual([
      "earliest",
      "same-a",
      "same-b",
      "empty",
      "latest"
    ]);
    expect(mapSnapshot(raw).extensionWidgetsBySession.get("session-extension")?.map((value) => value.key)).toEqual([
      "earliest",
      "same-a",
      "same-b",
      "empty",
      "latest"
    ]);
  });

  it("moves one widget across placements, fences its clear, then allows a newer re-add", () => {
    let raw = create(SnapshotSchema, {});
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const applyWidget = (value: ReturnType<typeof widget> & { readonly removed?: boolean }): void => {
      sequence += 1n;
      const result = projectSnapshotEvent(raw, snapshot, create(EventSchema, {
        eventId: `extension-widget-${sequence}`,
        cursor: { generation: 1n, sequence },
        payload: { kind: { case: "extensionWidgetChanged", value: { widget: value } } }
      }));
      raw = result.rawSnapshot;
      snapshot = result.snapshot;
    };

    applyWidget(widget("moving", "above", 10n));
    applyWidget(widget("moving", "below", 20n));
    expect(snapshot.extensionWidgetsBySession.get("session-extension")).toEqual([
      expect.objectContaining({ key: "moving", placement: "belowEditor", lines: ["below"] })
    ]);

    applyWidget({ ...widget("moving", "below", 30n), removed: true });
    expect(snapshot.extensionWidgetsBySession.get("session-extension")).toBeUndefined();
    expect(raw.extensionWidgets).toEqual([expect.objectContaining({ widgetKey: "moving", removed: true })]);

    applyWidget(widget("moving", "above", 40n));
    expect(snapshot.extensionWidgetsBySession.get("session-extension")).toEqual([
      expect.objectContaining({ key: "moving", placement: "aboveEditor", lines: ["above"] })
    ]);
    expect(raw.extensionWidgets).toHaveLength(1);
  });

  it("ignores late older widget and status events, including resurrection after a clear", () => {
    let raw = create(SnapshotSchema, {});
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const apply = (kind: NonNullable<NonNullable<Event["payload"]>["kind"]>): void => {
      sequence += 1n;
      const result = projectSnapshotEvent(raw, snapshot, create(EventSchema, {
        eventId: `extension-state-${sequence}`,
        cursor: { generation: 1n, sequence },
        payload: { kind }
      }));
      raw = result.rawSnapshot;
      snapshot = result.snapshot;
    };

    apply({ case: "extensionWidgetChanged", value: create(ExtensionWidgetChangedEventSchema, { widget: widget("stable", "below", 50n) }) });
    apply({ case: "extensionWidgetChanged", value: create(ExtensionWidgetChangedEventSchema, { widget: widget("stable", "above", 40n) }) });
    expect(snapshot.extensionWidgetsBySession.get("session-extension")).toEqual([
      expect.objectContaining({ key: "stable", placement: "belowEditor", lines: ["below"] })
    ]);

    apply({ case: "extensionWidgetChanged", value: create(ExtensionWidgetChangedEventSchema, { widget: { ...widget("stable", "below", 60n), removed: true } }) });
    apply({ case: "extensionWidgetChanged", value: create(ExtensionWidgetChangedEventSchema, { widget: widget("stable", "above", 55n) }) });
    expect(snapshot.extensionWidgetsBySession.get("session-extension")).toBeUndefined();

    apply({ case: "extensionStatusChanged", value: create(ExtensionStatusChangedEventSchema, { status: status("mode", "new", 50n) }) });
    apply({ case: "extensionStatusChanged", value: create(ExtensionStatusChangedEventSchema, { status: status("mode", "old", 40n) }) });
    expect(snapshot.extensionStatusesBySession.get("session-extension")).toEqual([
      expect.objectContaining({ key: "mode", text: "new" })
    ]);
    apply({ case: "extensionStatusChanged", value: create(ExtensionStatusChangedEventSchema, { status: status("mode", undefined, 60n) }) });
    apply({ case: "extensionStatusChanged", value: create(ExtensionStatusChangedEventSchema, { status: status("mode", "late", 55n) }) });
    expect(snapshot.extensionStatusesBySession.get("session-extension")).toBeUndefined();
  });
});

function widget(key: string, placement: "above" | "below", seconds: bigint) {
  return create(ExtensionWidgetSchema, {
    sessionId: "session-extension",
    widgetKey: key,
    lines: [placement],
    placement: placement === "below" ? ExtensionWidgetPlacement.BELOW_EDITOR : ExtensionWidgetPlacement.ABOVE_EDITOR,
    updatedAt: { seconds, nanos: 0 }
  });
}

function status(key: string, text: string | undefined, seconds: bigint) {
  return create(ExtensionStatusSchema, {
    sessionId: "session-extension",
    statusKey: key,
    ...(text === undefined ? {} : { statusText: text }),
    updatedAt: { seconds, nanos: 0 }
  });
}

describe("browser takeover projection", () => {
  it("retains the complete remote-control fence and owner", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      browsers: [{
        browserProviderId: "browser-1",
        displayName: "Managed browser",
        state: BrowserProviderState.READY,
        generation: 9n,
        pages: [{ pageId: "page-1", title: "Example", url: "https://example.test" }],
        takeover: {
          takeoverId: "takeover-1",
          pageId: "page-1",
          connectionId: "connection-1",
          state: BrowserTakeoverState.ACTIVE,
          generation: 9n,
          startedAt: { seconds: 100n },
          expiresAt: { seconds: 200n }
        }
      }]
    }));

    expect(snapshot.browsers[0]?.takeover).toEqual({
      id: "takeover-1",
      pageId: "page-1",
      connectionId: "connection-1",
      state: "active",
      generation: 9n,
      startedAt: 100_000,
      expiresAt: 200_000
    });
  });
});

describe("incremental event projection", () => {
  it("joins whole-Run usage to the exact completion in either live order and after rebuilding", () => {
    const completion = create(EventSchema, { eventId: "completed", identity: { sessionId: "task", sequence: 1n, runId: "run" },
      cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageCompleted", value: {
        messageId: "answer", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Done" } }],
        usage: { totalTokens: 15n, outputTokens: 5n, currencyCode: "USD" }, generationDurationMs: 1_000n, generationReliable: true
      } } } });
    const summary = { usage: { inputTokens: 100n, outputTokens: 20n, totalTokens: 120n, currencyCode: "USD", costMicros: 20_000n },
      completionEventId: "completed", messageId: "answer", estimated: false, costComplete: true };
    const changed = create(EventSchema, { eventId: "run-summary", cursor: { generation: 1n, sequence: 2n },
      payload: { kind: { case: "runChanged", value: { run: { runId: "run", sessionId: "task", state: RunState.SUCCEEDED,
        version: { revision: { value: 3n } }, usage: summary } } } } });
    for (const events of [[completion, changed], [changed, completion]]) {
      let raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
      let snapshot = mapSnapshot(raw);
      for (const event of events) ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, event));
      const item = snapshot.timelineBySession.get("task")?.[0];
      expect(item).toMatchObject({ usage: { totalTokens: 15, outputTokens: 5, generationDurationMs: 1_000 },
        turnUsage: { totalTokens: 120, outputTokens: 20, cost: 0.02, currency: "USD", isEstimate: false, costComplete: true } });
      expect(item?.turnUsage).not.toHaveProperty("generationDurationMs");
      expect(mapSnapshot(raw).timelineBySession.get("task")).toEqual(snapshot.timelineBySession.get("task"));
      const stale = create(EventSchema, { payload: { kind: { case: "runChanged", value: { run: {
        runId: "run", sessionId: "task", state: RunState.RUNNING, version: { revision: { value: 2n } },
        usage: { ...summary, usage: { totalTokens: 1n, currencyCode: "USD" } }
      } } } } });
      ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, stale));
      expect(raw.runs[0]?.state).toBe(RunState.SUCCEEDED);
      expect(snapshot.timelineBySession.get("task")?.[0]?.turnUsage?.totalTokens).toBe(120);
      ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, completion));
      expect(snapshot.timelineBySession.get("task")).toHaveLength(1);
      expect(snapshot.timelineBySession.get("task")?.[0]?.turnUsage?.totalTokens).toBe(120);
    }
    for (const owner of [{ runId: "other" }, { sessionId: "other" }, { completionEventId: "other" }, { messageId: "other" }]) {
      const raw = create(SnapshotSchema, { timeline: [completion], runs: [{ runId: owner.runId ?? "run", sessionId: owner.sessionId ?? "task",
        usage: { ...summary, completionEventId: owner.completionEventId ?? "completed", messageId: owner.messageId ?? "answer" } }] });
      expect(mapSnapshot(raw).timelineBySession.get("task")?.[0]?.turnUsage).toBeUndefined();
    }
  });

  it("retains exact tokens and price estimate metadata with unavailable or mixed currency while rejecting invalid Run summaries", () => {
    const completion = create(EventSchema, { eventId: "completed", identity: { sessionId: "task", runId: "run" },
      payload: { kind: { case: "messageCompleted", value: { messageId: "answer", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Done" } }], turnUsage: {
          usage: { totalTokens: 120n }, completionEventId: "completed", messageId: "answer", estimated: true, costComplete: false
        } } } } });
    const raw = create(SnapshotSchema, { timeline: [completion] });
    expect(mapSnapshot(raw).timelineBySession.get("task")?.[0]?.turnUsage).toMatchObject({
      totalTokens: 120, cost: 0, currency: "", isEstimate: true, costComplete: false
    });
    if (completion.payload!.kind.case !== "messageCompleted") throw new Error("Wrong completion fixture");
    const summary = completion.payload!.kind.value.turnUsage!;
    for (const invalid of [
      { completionEventId: "other" }, { messageId: "other" }, { messageId: "" },
      { usage: { totalTokens: -1n } }, { usage: { totalTokens: BigInt(Number.MAX_SAFE_INTEGER) + 1n } },
      { usage: { totalTokens: 120n, currencyCode: "US" } }, { usage: { totalTokens: 120n, costMicros: 1n } },
      { usage: { totalTokens: 120n, currencyCode: "USD", costMicros: -1n } }, { costComplete: true }
    ]) {
      const badSummary = create(RunUsageSummarySchema, { usage: summary.usage,
        completionEventId: summary.completionEventId, messageId: summary.messageId,
        estimated: summary.estimated, costComplete: summary.costComplete, ...invalid });
      const bad = create(EventSchema, { eventId: completion.eventId, identity: completion.identity, payload: { kind: { case: "messageCompleted", value: {
        ...completion.payload!.kind.value, turnUsage: badSummary
      } } } });
      expect(() => mapSnapshot(create(SnapshotSchema, { timeline: [bad] }))).toThrow();
    }
  });

  it("joins long native message identities through snapshots and live events within the current contract limit", () => {
    const nativeMessageId = "native-".padEnd(300, "n");
    const completionEventId = "completion-".padEnd(512, "e");
    const completion = create(EventSchema, { eventId: completionEventId, identity: { sessionId: "task", runId: "run" },
      payload: { kind: { case: "messageCompleted", value: { messageId: nativeMessageId, role: MessageRole.ASSISTANT,
        nativeIdentity: { entryId: nativeMessageId }, blocks: [{ content: { case: "text", value: "Done" } }] } } } });
    const run = { runId: "run", sessionId: "task", version: { revision: { value: 1n } }, usage: {
      usage: { totalTokens: 120n }, completionEventId, messageId: nativeMessageId, estimated: false, costComplete: false
    } };
    const hydrated = create(SnapshotSchema, { timeline: [completion], runs: [run] });
    expect(mapSnapshot(hydrated).timelineBySession.get("task")?.[0]).toMatchObject({
      nativeEntryId: nativeMessageId, sourceEventId: completionEventId, turnUsage: { totalTokens: 120 }
    });
    const changed = create(EventSchema, { payload: { kind: { case: "runChanged", value: { run } } } });
    for (const events of [[completion, changed], [changed, completion]]) {
      let raw = create(SnapshotSchema);
      let snapshot = mapSnapshot(raw);
      for (const event of events) ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, event));
      expect(snapshot.timelineBySession.get("task")).toEqual(mapSnapshot(hydrated).timelineBySession.get("task"));
    }
    for (const usage of [{ ...run.usage, messageId: "n".repeat(513) }, { ...run.usage, completionEventId: "e".repeat(513) }]) {
      expect(() => mapSnapshot(create(SnapshotSchema, { timeline: [completion], runs: [{ ...run, usage }] }))).toThrow();
      const invalid = create(EventSchema, { payload: { kind: { case: "runChanged", value: { run: { ...run, usage } } } } });
      const raw = create(SnapshotSchema, { timeline: [completion] });
      expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), invalid)).toThrow();
    }
  });

  it("adopts the later completion anchor within one transaction revision and retires prior turn accounting", () => {
    const completion = (eventId: string, messageId: string): Event => create(EventSchema, {
      eventId, identity: { sessionId: "task", runId: "run" }, payload: { kind: { case: "messageCompleted", value: {
        messageId, role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: messageId } }]
      } } }
    });
    const summary = { usage: { totalTokens: 120n }, estimated: false, costComplete: false,
      completionEventId: "first-completion", messageId: "first-answer" };
    let raw = create(SnapshotSchema, { timeline: [completion("first-completion", "first-answer")],
      runs: [{ runId: "run", sessionId: "task", version: { revision: { value: 4n } }, usage: summary }] });
    let snapshot = mapSnapshot(raw);
    expect(snapshot.timelineBySession.get("task")?.[0]?.turnUsage?.totalTokens).toBe(120);
    const changed = create(EventSchema, { eventId: "later-anchor", payload: { kind: { case: "runChanged", value: { run: {
      runId: "run", sessionId: "task", version: { revision: { value: 4n } },
      usage: { ...summary, completionEventId: "second-completion", messageId: "second-answer" }
    } } } } });
    ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, changed));
    expect(snapshot.timelineBySession.get("task")?.[0]?.turnUsage).toBeUndefined();
    ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, completion("second-completion", "second-answer")));
    expect(snapshot.timelineBySession.get("task")?.map((item) => item.turnUsage?.totalTokens)).toEqual([undefined, 120]);
    expect(mapSnapshot(raw).timelineBySession.get("task")).toEqual(snapshot.timelineBySession.get("task"));
    const unanchored = create(EventSchema, { eventId: "unanchored", payload: { kind: { case: "runChanged", value: { run: {
      runId: "run", sessionId: "task", version: { revision: { value: 5n } }, usage: {
        usage: { totalTokens: 120n }, estimated: false, costComplete: false
      }
    } } } } });
    ({ rawSnapshot: raw, snapshot } = projectSnapshotEvent(raw, snapshot, unanchored));
    expect(snapshot.timelineBySession.get("task")?.map((item) => item.turnUsage)).toEqual([undefined, undefined]);
  });

  it("retains native model substitution and estimate semantics through completion and snapshot rebuilding", () => {
    const event = create(EventSchema, { eventId: "facts", identity: { sessionId: "task", sequence: 1n, runId: "run" }, cursor: { generation: 1n, sequence: 1n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "answer", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Done" } }], usage: { totalTokens: 15n, costMicros: 20_000n, currencyCode: "USD" },
        usageIsEstimate: true, modelSubstitution: { selectedModelId: "selected", actualModelId: "actual" } } } } });
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), event);
    const expected = { text: "Done", modelSubstitution: { selectedModelId: "selected", actualModelId: "actual" }, usage: { cost: 0.02, isEstimate: true, totalTokens: 15 } };
    expect(projected.snapshot.timelineBySession.get("task")?.[0]).toMatchObject(expected);
    expect(mapSnapshot(projected.rawSnapshot).timelineBySession.get("task")?.[0]).toMatchObject(expected);
    event.payload!.kind.case === "messageCompleted" && (event.payload!.kind.value.modelSubstitution = undefined);
    expect(projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("task")?.[0]?.modelSubstitution).toBeUndefined();
  });
  it("keeps the message's start position while preserving its completion global cursor and private origin", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const start = create(EventSchema, { eventId: "start", cursor: { generation: 1n, sequence: 12n }, identity: { sessionId: "session", sequence: 2n, runId: "run" },
      payload: { kind: { case: "textDelta", value: { messageId: "message", delta: "Draft", contentIndex: 0 } } } });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), start);
    const partnerPrivateOrigin = { messageId: "private", threadId: "thread", senderPartnerId: "sender", recipientPartnerId: "recipient", senderDisplayName: "Sender" };
    const completed = create(EventSchema, { eventId: "completed", cursor: { generation: 1n, sequence: 91n }, identity: { sessionId: "session", sequence: 3n, runId: "run" },
      payload: { kind: { case: "messageCompleted", value: { messageId: "message", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Final" } }], partnerPrivateOrigin } } } });
    const result = projectSnapshotEvent(projected.rawSnapshot, projected.snapshot, completed).snapshot.timelineBySession.get("session");
    expect(result?.[0]).toMatchObject({ sequence: 12n, completionCursor: 91n, sourceEventId: "completed", text: "Final", partnerPrivateOrigin, streaming: false });
  });

  it("does not invent a read cursor from a per-Session sequence when a completion has no global cursor", () => {
    const raw = create(SnapshotSchema, { generation: 1n });
    const event = create(EventSchema, { eventId: "unscoped-completion", identity: { sessionId: "session", sequence: 9n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "message", role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: "Final" } }] } } } });
    expect(projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("session")?.[0]?.completionCursor).toBeUndefined();
  });
  it("keeps the completed user row cursor from the v1 user input event", () => {
    const raw = create(SnapshotSchema, { generation: 1n });
    const identity = { sessionId: "session", sequence: 1n, runId: "run" };
    const event = create(EventSchema, { eventId: "complete", identity, cursor: { generation: 1n, sequence: 5n },
      payload: { kind: { case: "messageStarted", value: { messageId: "user", role: MessageRole.USER, userInputAccepted: true } } } });
    expect(projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("session")?.[0])
      .toMatchObject({ sourceEventId: "complete", completionCursor: 5n, streaming: false });
  });
  it("reconciles loaded Session labels from one bounded owner catalog event", () => {
    const work = {
      taskTagId: "preset:work",
      name: "Work",
      color: TaskTagColor.INDIGO,
      presetKey: "work",
      sortOrder: 0,
      revision: { value: 1n },
      associationRevision: { value: 2n }
    };
    const life = {
      taskTagId: "preset:life",
      name: "Life",
      color: TaskTagColor.TEAL,
      presetKey: "life",
      sortOrder: 1,
      revision: { value: 1n },
      associationRevision: { value: 2n }
    };
    const raw = create(SnapshotSchema, {
      generation: 4n,
      resumeCursor: { generation: 4n, sequence: 5n },
      taskTagCatalog: { taskTags: [work, life], revision: { value: 3n } },
      sessions: [{
        sessionId: "session-tags",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        state: SessionState.IDLE,
        taskTags: [work, life]
      }]
    });
    const event = create(EventSchema, {
      eventId: "task-tag-catalog-update",
      cursor: { generation: 4n, sequence: 6n },
      payload: { kind: { case: "taskTagCatalogChanged", value: { catalog: {
        taskTags: [{
          ...life,
          name: "Personal",
          color: TaskTagColor.PINK,
          nameCustomized: true,
          sortOrder: 0,
          revision: { value: 6n }
        }],
        revision: { value: 6n }
      } } } }
    });

    const result = projectSnapshotEvent(raw, mapSnapshot(raw), event);

    expect(result.refresh).toBe("none");
    expect(result.rawSnapshot.sessions[0]?.taskTags).toEqual([
      expect.objectContaining({ taskTagId: "preset:life", name: "Personal", color: TaskTagColor.PINK })
    ]);
    expect(result.snapshot.taskTags).toEqual([
      expect.objectContaining({ id: "preset:life", name: "Personal", color: "pink", sortOrder: 0 })
    ]);
    expect(result.snapshot.sessions[0]?.taskTags).toEqual([
      expect.objectContaining({ id: "preset:life", name: "Personal", color: "pink", sortOrder: 0 })
    ]);
  });

  it("projects owner-snapshot background activity and its terminal stream edge", () => {
    const raw = create(SnapshotSchema, {
      generation: 8n,
      resumeCursor: { generation: 8n, sequence: 0n },
      sessions: [{
        sessionId: "session-background",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        state: SessionState.IDLE
      }, {
        sessionId: "session-other",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        state: SessionState.IDLE
      }],
      backgroundTasks: [{
        backgroundTaskId: "subagent-a",
        sessionId: "session-background",
        backendId: "pi",
        targetId: "target",
        displayName: "Research",
        state: BackgroundTaskState.RUNNING
      }, {
        backgroundTaskId: "subagent-a",
        sessionId: "session-other",
        backendId: "pi",
        targetId: "target",
        displayName: "Same native id, other Session",
        state: BackgroundTaskState.WAITING
      }]
    });
    const snapshot = mapSnapshot(raw);
    expect(snapshot.backgroundTasks).toEqual([
      { id: "subagent-a", sessionId: "session-background", state: "running" },
      { id: "subagent-a", sessionId: "session-other", state: "waiting" }
    ]);

    const completed = create(EventSchema, {
      eventId: "background-completed",
      cursor: { generation: 8n, sequence: 1n },
      identity: { sessionId: "session-background" },
      payload: { kind: { case: "backgroundTaskChanged", value: { backgroundTask: {
        backgroundTaskId: "subagent-a",
        parentTaskId: "parent-task",
        sessionId: "session-background",
        backendId: "pi",
        targetId: "target",
        runId: "run-background",
        displayName: "Research",
        state: BackgroundTaskState.SUCCEEDED,
        statusText: "Research complete",
        progressRatio: 1,
        startedAt: { seconds: 100n },
        endedAt: { seconds: 105n }
      } } } }
    });
    const projected = projectSnapshotEvent(raw, snapshot, completed);
    expect(projected.refresh).toBe("none");
    expect(projected.snapshot.backgroundTasks).toEqual([
      { id: "subagent-a", sessionId: "session-background", state: "completed" },
      { id: "subagent-a", sessionId: "session-other", state: "waiting" }
    ]);
    expect(projected.snapshot.backgroundTasks).not.toBe(snapshot.backgroundTasks);
    expect(projected.snapshot.timelineBySession.get("session-background")).toEqual([
      expect.objectContaining({
        background: expect.objectContaining({
          id: "subagent-a",
          parentTaskId: "parent-task",
          runId: "run-background",
          state: "completed",
          detail: "Research complete",
          progressRatio: 1,
          startedAt: 100_000,
          endedAt: 105_000
        })
      })
    ]);
  });

  it("keeps dual-cursor Session attention typed and outside the timeline", () => {
    const raw = create(SnapshotSchema, {
      generation: 8n,
      resumeCursor: { generation: 8n, sequence: 0n },
      sessions: [{
        sessionId: "session-attention",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        state: SessionState.IDLE,
        attention: {
          kind: SessionAttentionKind.ERROR,
          unread: true,
          subjectCursor: { opaqueToken: "subject-40", sequence: 40n, generation: 3n },
          attentionCursor: { opaqueToken: "fence-44", sequence: 44n, generation: 3n },
          readThroughCursor: { opaqueToken: "read-0", sequence: 0n, generation: 0n },
          updatedAt: { seconds: 4n }
        }
      }]
    });
    const snapshot = mapSnapshot(raw);
    expect(snapshot.sessions[0]?.attention).toMatchObject({
      kind: "error",
      unread: true,
      subjectCursor: { sequence: 40n, generation: 3n },
      attentionCursor: { sequence: 44n, generation: 3n }
    });

    const event = create(EventSchema, {
      eventId: "attention-read",
      cursor: { generation: 8n, sequence: 1n },
      identity: { sessionId: "session-attention" },
      payload: { kind: { case: "sessionAttentionChanged", value: { attention: {
        kind: SessionAttentionKind.ERROR,
        unread: false,
        subjectCursor: { opaqueToken: "subject-40", sequence: 40n, generation: 3n },
        attentionCursor: { opaqueToken: "fence-46", sequence: 46n, generation: 3n },
        readThroughCursor: { opaqueToken: "fence-46", sequence: 46n, generation: 3n },
        updatedAt: { seconds: 5n }
      } } } }
    });
    const projected = projectSnapshotEvent(raw, snapshot, event);
    expect(projected.refresh).toBe("none");
    expect(projected.snapshot.sessions[0]?.attention).toMatchObject({
      kind: "error",
      unread: false,
      subjectCursor: { sequence: 40n },
      attentionCursor: { sequence: 46n },
      readThroughCursor: { sequence: 46n }
    });
    expect(projected.snapshot.timelineBySession.get("session-attention")).toBeUndefined();
  });

  it("never exposes queued-turn done attention between terminal and next-running stream events", () => {
    let raw = create(SnapshotSchema, {
      generation: 8n,
      resumeCursor: { generation: 8n, sequence: 0n },
      sessions: [{
        sessionId: "session-queue-attention",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        state: SessionState.IDLE,
        attention: {
          kind: SessionAttentionKind.DONE,
          unread: true,
          subjectCursor: { opaqueToken: "done-a", sequence: 40n, generation: 3n },
          attentionCursor: { opaqueToken: "done-a", sequence: 40n, generation: 3n },
          readThroughCursor: { sequence: 0n, generation: 0n }
        }
      }]
    });
    let snapshot = mapSnapshot(raw);
    const visibility = createSidebarDoneAttentionVisibilityState();
    expect(reconcileSidebarDoneAttentionVisibility(visibility, snapshot.sessions, 0).nextRevealDelayMs).toBe(500);

    const apply = (sequence: bigint, payload: Event["payload"], runId = "run-b"): void => {
      const event = create(EventSchema, {
        eventId: `queue-attention-${sequence}`,
        cursor: { generation: 8n, sequence },
        identity: { sessionId: "session-queue-attention", runId },
        payload
      });
      const projected = projectSnapshotEvent(raw, snapshot, event);
      expect(projected.refresh).toBe("none");
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };

    apply(1n, create(EventPayloadSchema, { kind: { case: "runChanged", value: { run: {
      runId: "run-b",
      sessionId: "session-queue-attention",
      backendId: "pi",
      targetId: "target",
      state: RunState.RUNNING
    } } } }));
    expect(snapshot.sessions[0]).toMatchObject({ state: "running", attention: { kind: "done", unread: true } });
    const cancelled = reconcileSidebarDoneAttentionVisibility(visibility, snapshot.sessions, 100);
    expect(cancelled.nextRevealDelayMs).toBeUndefined();
    expect(visibility.observations.size).toBe(0);

    apply(2n, create(EventPayloadSchema, { kind: { case: "sessionAttentionChanged", value: { attention: {
      kind: SessionAttentionKind.DONE,
      unread: false,
      subjectCursor: { opaqueToken: "done-a", sequence: 40n, generation: 3n },
      attentionCursor: { opaqueToken: "running-b", sequence: 42n, generation: 3n },
      readThroughCursor: { opaqueToken: "running-b", sequence: 42n, generation: 3n }
    } } } }));
    apply(3n, create(EventPayloadSchema, { kind: { case: "runChanged", value: { run: {
      runId: "run-b",
      sessionId: "session-queue-attention",
      backendId: "pi",
      targetId: "target",
      state: RunState.SUCCEEDED
    } } } }));
    apply(4n, create(EventPayloadSchema, { kind: { case: "sessionAttentionChanged", value: { attention: {
      kind: SessionAttentionKind.DONE,
      unread: true,
      subjectCursor: { opaqueToken: "done-b", sequence: 44n, generation: 3n },
      attentionCursor: { opaqueToken: "done-b", sequence: 44n, generation: 3n },
      readThroughCursor: { opaqueToken: "running-b", sequence: 42n, generation: 3n }
    } } } }));

    const finalStart = reconcileSidebarDoneAttentionVisibility(visibility, snapshot.sessions, 200);
    const finalBefore = reconcileSidebarDoneAttentionVisibility(visibility, snapshot.sessions, 699);
    const finalVisible = reconcileSidebarDoneAttentionVisibility(visibility, snapshot.sessions, 700);
    expect(finalStart.nextRevealDelayMs).toBe(500);
    expect(visibleSidebarAttention(snapshot.sessions[0]!, { visibleDoneAttentionKeys: finalBefore.visibleAttentionKeys })).toBeUndefined();
    expect(visibleSidebarAttention(snapshot.sessions[0]!, { visibleDoneAttentionKeys: finalVisible.visibleAttentionKeys })).toEqual(snapshot.sessions[0]?.attention);

    // Orchestrator publishes runChanged(waiting) before the matching authoritative
    // attention event. A previously revealed completion must disappear in
    // that intermediate stream frame rather than flashing as done.
    apply(5n, create(EventPayloadSchema, { kind: { case: "runChanged", value: { run: {
      runId: "run-c",
      sessionId: "session-queue-attention",
      backendId: "pi",
      targetId: "target",
      state: RunState.WAITING
    } } } }));
    const waitingFrame = reconcileSidebarDoneAttentionVisibility(visibility, snapshot.sessions, 701);
    expect(visibleSidebarAttention(snapshot.sessions[0]!, { visibleDoneAttentionKeys: waitingFrame.visibleAttentionKeys })).toBeUndefined();
    expect(sidebarSessionIndicatorState(snapshot.sessions[0]!, { visibleDoneAttentionKeys: waitingFrame.visibleAttentionKeys })).toBeUndefined();

    apply(6n, create(EventPayloadSchema, { kind: { case: "sessionAttentionChanged", value: { attention: {
      kind: SessionAttentionKind.AWAITING,
      unread: true,
      subjectCursor: { opaqueToken: "awaiting-c", sequence: 46n, generation: 3n },
      attentionCursor: { opaqueToken: "awaiting-c", sequence: 46n, generation: 3n },
      readThroughCursor: { opaqueToken: "running-b", sequence: 42n, generation: 3n }
    } } } }));
    expect(sidebarSessionIndicatorState(snapshot.sessions[0]!, { visibleDoneAttentionKeys: waitingFrame.visibleAttentionKeys })).toBe("awaiting");
  });

  it("manufactures only a missing running Review card in the source task", () => {
    const run = {
      reviewRunId: "review-fallback",
      sourceSessionId: "source-task",
      reviewerSessionId: "reviewer-task",
      state: ReviewRunState.RUNNING,
      targetKind: ReviewTargetKind.MIXED,
      freshness: { state: ReviewFreshnessState.CURRENT, checkedAt: { seconds: 100n } },
      evidence: {
        sealSha256Hex: "a".repeat(64),
        sourceRevision: {
          sealVersion: 1,
          conversationSha256Hex: "b".repeat(64),
          workspaceSha256Hex: "c".repeat(64),
          filesSha256Hex: "d".repeat(64),
          artifactsSha256Hex: "e".repeat(64)
        },
        targetKind: ReviewTargetKind.MIXED,
        capturedAt: { seconds: 100n }
      },
      createdAt: { seconds: 100n },
      updatedAt: { seconds: 101n },
      revision: { value: 1n }
    };
    const running = mapSnapshot(create(SnapshotSchema, {
      resumeCursor: { generation: 1n, sequence: 8n },
      reviewRuns: [run]
    }));
    expect(running.timelineBySession.get("source-task")).toEqual([
      expect.objectContaining({ id: "review:review-fallback", sequence: 9n, kind: "review" })
    ]);
    expect(running.timelineBySession.get("reviewer-task")).toBeUndefined();

    const terminal = mapSnapshot(create(SnapshotSchema, {
      resumeCursor: { generation: 1n, sequence: 8n },
      reviewRuns: [{ ...run, state: ReviewRunState.COMPLETED, resultMarkdown: "Done" }]
    }));
    expect(terminal.timelineBySession.get("source-task")).toBeUndefined();
  });

  it("projects one durable Review card only into the source task and updates it in place", () => {
    let raw = create(SnapshotSchema, { generation: 8n, resumeCursor: { generation: 8n, sequence: 0n } });
    let snapshot = mapSnapshot(raw);
    const apply = (
      sequence: bigint,
      state: ReviewRunState,
      resultMarkdown = "",
      failureCode = ReviewFailureCode.UNSPECIFIED,
      freshness = ReviewFreshnessState.CURRENT
    ): void => {
      const event = create(EventSchema, {
        eventId: `review-${sequence}`,
        cursor: { generation: 8n, sequence },
        identity: { sessionId: "source-task" },
        occurredAt: { seconds: 100n + sequence },
        payload: { kind: { case: "reviewRunChanged", value: { reviewRun: {
          reviewRunId: "review-1",
          sourceSessionId: "source-task",
          reviewerSessionId: "reviewer-task",
          state,
          targetKind: ReviewTargetKind.MIXED,
          resultMarkdown,
          freshness: { state: freshness, checkedAt: { seconds: 100n + sequence } },
          evidence: {
            sealSha256Hex: "a".repeat(64),
            sourceRevision: {
              sealVersion: 1,
              conversationSha256Hex: "b".repeat(64),
              workspaceSha256Hex: "c".repeat(64),
              filesSha256Hex: "d".repeat(64),
              artifactsSha256Hex: "e".repeat(64)
            },
            targetKind: ReviewTargetKind.MIXED,
            capturedAt: { seconds: 100n }
          },
          failureCode,
          createdAt: { seconds: 100n },
          updatedAt: { seconds: 100n + sequence },
          revision: { value: sequence }
        } } } }
      });
      const projected = projectSnapshotEvent(raw, snapshot, event);
      expect(projected.refresh).toBe("none");
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };

    apply(1n, ReviewRunState.RUNNING);
    apply(2n, ReviewRunState.COMPLETED, "## Findings\n\nNo blockers.");
    apply(3n, ReviewRunState.COMPLETED, "## Findings\n\nNo blockers.", ReviewFailureCode.UNSPECIFIED, ReviewFreshnessState.STALE);

    expect(snapshot.reviewRuns).toEqual([expect.objectContaining({
      id: "review-1",
      sourceSessionId: "source-task",
      reviewerSessionId: "reviewer-task",
      state: "completed",
      freshness: "stale",
      result: "## Findings\n\nNo blockers.",
      revision: 3n
    })]);
    expect(snapshot.timelineBySession.get("source-task")).toEqual([expect.objectContaining({
      id: "review:review-1",
      sequence: 1n,
      kind: "review",
      review: expect.objectContaining({ state: "completed", freshness: "stale" })
    })]);
    expect(snapshot.timelineBySession.get("reviewer-task")).toBeUndefined();
  });

  it("rejects Review records missing first-version freshness or evidence fields", () => {
    const reviewWithoutFreshness = {
      reviewRunId: "review-strict-v1",
      sourceSessionId: "source-task",
      state: ReviewRunState.RUNNING,
      targetKind: ReviewTargetKind.MIXED,
      createdAt: { seconds: 100n },
      updatedAt: { seconds: 100n },
      revision: { value: 1n }
    };
    expect(() => mapSnapshot(create(SnapshotSchema, { reviewRuns: [reviewWithoutFreshness] }))).toThrow(/without freshness/u);
    expect(() => mapSnapshot(create(SnapshotSchema, { reviewRuns: [{
      ...reviewWithoutFreshness,
      freshness: { state: ReviewFreshnessState.CURRENT, checkedAt: { seconds: 100n } }
    }] }))).toThrow(/without evidence identity/u);
  });

  it("requests an authoritative transcript after a durable message deletion event", () => {
    const raw = create(SnapshotSchema, {
      generation: 4n,
      resumeCursor: { generation: 4n, sequence: 1n }
    });
    const deleted = create(EventSchema, {
      eventId: "message-delete-boundary",
      cursor: { generation: 4n, sequence: 2n },
      identity: { sessionId: "session-delete" },
      payload: { kind: { case: "messageDeleted", value: {
        productSessionId: "session-delete",
        requestedEventId: "event-assistant-complete",
        deletedEventIds: ["event-assistant-complete", "event-tool-result"]
      } } }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), deleted);
    expect(projected.refresh).toBe("authoritative");
    expect(projected.snapshot.timelineHistoryRevisionBySession.get("session-delete")).toBe(2n);
  });

  it("projects a native context replacement as a typed system boundary", () => {
    const raw = create(SnapshotSchema, {
      generation: 4n,
      resumeCursor: { generation: 4n, sequence: 1n }
    });
    const rebuilt = create(EventSchema, {
      eventId: "context-rebuild-boundary",
      cursor: { generation: 4n, sequence: 2n },
      identity: { sessionId: "session-rebuild" },
      occurredAt: { seconds: 123n },
      payload: { kind: { case: "contextRebuilt", value: {
        productSessionId: "session-rebuild",
        reason: ContextRebuildReason.CONTEXT_OVERFLOW,
        handoff: "[JOKO SAFE CONTEXT HANDOFF]\nSurviving context.",
        sourceRunId: "run-failed",
        replayScheduled: true
      } } }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), rebuilt);
    expect(projected.refresh).toBe("none");
    expect(projected.rawSnapshot.timeline).toEqual([rebuilt]);
    expect(projected.snapshot.timelineBySession.get("session-rebuild")).toEqual([{
      id: "context-rebuild-boundary",
      sequence: 2n,
      kind: "contextRebuild",
      createdAt: 123_000,
      contextRebuild: {
        reason: "contextOverflow",
        handoff: "[JOKO SAFE CONTEXT HANDOFF]\nSurviving context.",
        sourceRunId: "run-failed",
        replayScheduled: true
      }
    }]);
  });

  it("identifies a missing work directory only on the original failed input before dispatch", () => {
    const original = { sessionId: "task", sourceKind: QueueSourceKind.UI, sourceId: "original-op", runId: "original-run",
      version: { generation: 1n, revision: { value: 3n } }, state: QueueItemState.FAILED, deliveryMode: QueueDeliveryMode.PROMPT,
      dispatchOutcome: QueueInputDispatchOutcome.NOT_DISPATCHED, retryBeforeDispatch: true,
      error: { code: "WORKDIR_MISSING", message: "private diagnostic" } };
    const { queue } = mapSnapshot(create(SnapshotSchema, { generation: 1n, queueItems: [
      { ...original, queueItemId: "missing" },
      { ...original, queueItemId: "attachment", error: { code: "PI_WORKSPACE_DIRECTORY_UNAVAILABLE", message: "WORKDIR_MISSING" } },
      { ...original, queueItemId: "retired", retryBeforeDispatch: false },
      { ...original, queueItemId: "accepted", dispatchOutcome: QueueInputDispatchOutcome.BACKEND_ACCEPTED }
    ] }));
    expect(queue.filter(item => item.workdirMissing).map(item => item.id)).toEqual(["missing"]);
    expect(queue[0]).toMatchObject({ retryRunId: "original-run", failedDispatch: { operationId: "original-op", outcome: "notDispatched" } });
    expect(queue[0]).not.toHaveProperty("error");
  });

  it("keeps a local task letter only after the backend accepts its original input", () => {
    const taskMessageOrigin = { senderSessionId: "local-task", senderSessionTitle: "Draft review" };
    const project = (userInputAccepted: boolean) => {
      const event = create(EventSchema, { eventId: "letter", identity: { sessionId: "inbox" }, cursor: { generation: 1n, sequence: 1n },
        payload: { kind: { case: "messageStarted", value: { messageId: "mail", role: MessageRole.USER,
          taskMessageOrigin, userInputAccepted, userInput: { parts: [{ content: { case: "text", value: "Original text" } }] } } } } });
      return mapSnapshot(create(SnapshotSchema, { generation: 1n, timeline: [event] })).timelineBySession.get("inbox")![0]!;
    };
    expect(project(true)).toMatchObject({ taskMessageSource: taskMessageOrigin, text: "Original text", historyRewindExcluded: true });
    expect(project(false).taskMessageSource).toBeUndefined();
  });

  it("shows cross-computer reply limits only for accepted paired inputs and preserves the exact user body", () => {
    const taskMessageOrigin = { senderSessionId: "source", senderDeviceId: "paired", replyUnavailable: true, groupReplyUnavailable: true };
    const project = (userInputAccepted: boolean, source = taskMessageOrigin) => {
      const event = create(EventSchema, { eventId: "handoff", identity: { sessionId: "task" }, cursor: { generation: 1n, sequence: 1n },
        payload: { kind: { case: "messageStarted", value: { messageId: "request", role: MessageRole.USER,
          taskMessageOrigin: source, userInputAccepted, userInput: { parts: [{ content: { case: "text", value: "Literal message" } }] } } } } });
      return mapSnapshot(create(SnapshotSchema, { generation: 1n, timeline: [event] })).timelineBySession.get("task")![0]!;
    };
    expect(project(true)).toMatchObject({ text: "Literal message", taskMessageSource: taskMessageOrigin, historyRewindExcluded: true });
    expect(project(false).taskMessageSource).toBeUndefined();
    expect(project(true, { ...taskMessageOrigin, senderDeviceId: "local" }).taskMessageSource).toBeUndefined();
  });

  it("projects only complete imported Codex replies without changing canonical input or upgrading delivery", () => {
    const wrap = (text: string) => "<send_user_message_question_reply>\n" + text + "\n</send_user_message_question_reply>";
    const reply = wrap(JSON.stringify([{ question: "First\npart", answer: "Yes" }, { question: "Second", answer: "" }]));
    const display = "> First\n> part\n\nYes\n\n> Second";
    const project = (value: string, externalCodexImport: boolean, userInputAccepted = false) => {
      const event = create(EventSchema, { eventId: "imported", identity: { sessionId: "task" }, cursor: { generation: 1n, sequence: 1n },
        payload: { kind: { case: "messageStarted", value: { messageId: "request", role: MessageRole.USER,
          externalCodexImport, userInputAccepted, userInput: { parts: [{ content: { case: "text", value } }] } } } } });
      const raw = create(SnapshotSchema, { generation: 1n, timeline: [event] });
      const before = toBinary(SnapshotSchema, raw);
      const row = mapSnapshot(raw).timelineBySession.get("task")![0]!;
      expect(toBinary(SnapshotSchema, raw)).toEqual(before);
      return row;
    };
    const projected = project(reply, true);
    expect(projected).toMatchObject({ kind: "user", text: display });
    expect(projected).not.toHaveProperty("userInputAccepted");
    expect(project(reply, false)).toMatchObject({ text: reply });
    expect(project(reply, true, true)).toMatchObject({ text: reply, userInputAccepted: true });
    for (const raw of [wrap("[]"), wrap("bad-json"), wrap('[{"question":"Q","answer":"A"},null]'), reply + " more", "ordinary"]) {
      expect(project(raw, true)).toMatchObject({ text: raw });
    }
  });

  it("keeps both history-import markers around the transcript during a live timeline update", () => {
    const identity = { sessionId: "imported-session" };
    const boundary = (finished: boolean, sequence: bigint) => create(EventSchema, {
      eventId: finished ? "import-end" : "import-start", identity, cursor: { generation: 1n, sequence },
      payload: { kind: { case: "externalHistoryImportBoundary", value: { sourceLabel: "Codex", finished, nativeSession: true } } }
    });
    const message = create(EventSchema, { eventId: "original-request", identity, cursor: { generation: 1n, sequence: 2n },
      payload: { kind: { case: "messageStarted", value: { messageId: "original-request", role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: "Keep the original request." } }] } } } } });
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 2n }, timeline: [boundary(false, 1n), message] });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), boundary(true, 3n));
    expect(projected.refresh).toBe("none");
    expect(projected.snapshot.timelineBySession.get(identity.sessionId)).toMatchObject([
      { kind: "status", externalHistoryImportBoundary: { sourceLabel: "Codex", finished: false, nativeSession: true } },
      { kind: "user", text: "Keep the original request." },
      { kind: "status", externalHistoryImportBoundary: { sourceLabel: "Codex", finished: true, nativeSession: true } }
    ]);
  });

  it("eagerly hides only the cleared task and requests its authoritative empty generation", () => {
    const timelineEvent = (sessionId: string, sequence: bigint): Event => create(EventSchema, {
      eventId: `status-${sessionId}`,
      cursor: { generation: 4n, sequence },
      identity: { sessionId },
      payload: { kind: { case: "statusStream", value: { statusId: `status-${sessionId}`, label: "Old work" } } }
    });
    const raw = create(SnapshotSchema, {
      generation: 4n,
      resumeCursor: { generation: 4n, sequence: 2n },
      sessions: [
        { sessionId: "session-clear", backendId: "pi", targetId: "target", location: serviceNodeLocation, state: SessionState.IDLE },
        { sessionId: "session-keep", backendId: "pi", targetId: "target", location: serviceNodeLocation, state: SessionState.IDLE }
      ],
      runtimeCommands: [
        { commandId: "clear-old", sessionId: "session-clear", name: "old", source: RuntimeCommandSource.EXTENSION, inputMode: RuntimeCommandInputMode.TEXT, loaded: true },
        { commandId: "keep-command", sessionId: "session-keep", name: "keep", source: RuntimeCommandSource.EXTENSION, inputMode: RuntimeCommandInputMode.TEXT, loaded: true }
      ],
      timeline: [timelineEvent("session-clear", 1n), timelineEvent("session-keep", 2n)]
    });
    const reset = create(EventSchema, {
      eventId: "reset-boundary",
      cursor: { generation: 4n, sequence: 3n },
      identity: { sessionId: "session-clear" },
      payload: { kind: { case: "sessionReset", value: { productSessionId: "session-clear" } } }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), reset);
    expect(projected.refresh).toBe("authoritative");
    expect(projected.rawSnapshot.sessions.map((session) => session.sessionId)).toEqual(["session-clear", "session-keep"]);
    expect(projected.rawSnapshot.timeline.map((event) => event.identity?.sessionId)).toEqual(["session-keep"]);
    expect(projected.snapshot.timelineBySession.get("session-clear")).toBeUndefined();
    expect(projected.snapshot.timelineBySession.get("session-keep")).toHaveLength(1);
    expect(projected.snapshot.commands.map((command) => command.id)).toEqual(["keep-command"]);
  });

  it("eagerly removes only the pruned task history while retaining the task shell", () => {
    const timelineEvent = (sessionId: string, sequence: bigint): Event => create(EventSchema, {
      eventId: `history-${sessionId}`,
      cursor: { generation: 4n, sequence },
      identity: { sessionId },
      payload: { kind: { case: "statusStream", value: { statusId: `history-${sessionId}`, label: "Old work" } } }
    });
    const raw = create(SnapshotSchema, {
      generation: 4n,
      resumeCursor: { generation: 4n, sequence: 2n },
      sessions: [
        { sessionId: "session-pruned", backendId: "pi", targetId: "target", location: serviceNodeLocation, state: SessionState.IDLE },
        { sessionId: "session-retained", backendId: "pi", targetId: "target", location: serviceNodeLocation, state: SessionState.IDLE }
      ],
      runtimeCommands: [
        { commandId: "pruned-command", sessionId: "session-pruned", name: "old", source: RuntimeCommandSource.EXTENSION, inputMode: RuntimeCommandInputMode.TEXT, loaded: true },
        { commandId: "retained-command", sessionId: "session-retained", name: "keep", source: RuntimeCommandSource.EXTENSION, inputMode: RuntimeCommandInputMode.TEXT, loaded: true }
      ],
      timeline: [timelineEvent("session-pruned", 1n), timelineEvent("session-retained", 2n)]
    });
    const pruned = create(EventSchema, {
      eventId: "history-pruned-boundary",
      cursor: { generation: 4n, sequence: 3n },
      identity: { sessionId: "session-pruned" },
      payload: { kind: { case: "historyPruned", value: {
        productSessionId: "session-pruned",
        activeContextReset: true
      } } }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), pruned);
    expect(projected.refresh).toBe("authoritative");
    expect(projected.rawSnapshot.sessions.map((session) => session.sessionId))
      .toEqual(["session-pruned", "session-retained"]);
    expect(projected.rawSnapshot.timeline.map((event) => event.identity?.sessionId))
      .toEqual(["session-retained"]);
    expect(projected.snapshot.timelineBySession.get("session-pruned")).toBeUndefined();
    expect(projected.snapshot.timelineBySession.get("session-retained")).toHaveLength(1);
    expect(projected.snapshot.commands.map((command) => command.id)).toEqual(["retained-command"]);
  });

  it("coalesces ordinary answered questions into a stable Q/A item", () => {
    let raw = create(SnapshotSchema, { generation: 2n, resumeCursor: { generation: 2n, sequence: 0n } });
    let snapshot = mapSnapshot(raw);
    const apply = (sequence: bigint, state: InteractionState, resolution?: any): void => {
      const event = create(EventSchema, {
        eventId: "interaction-event-" + sequence,
        cursor: { generation: 2n, sequence },
        identity: { sessionId: "session-1" },
        payload: { kind: { case: "interactionChanged", value: { interaction: {
          interactionId: "question-1",
          kind: InteractionKind.QUESTION,
          state,
          sessionId: "session-1",
          createdAt: { seconds: 100n },
          request: { case: "question", value: {
            title: "Choose release mode",
            prompt: "Two details",
            fields: [
              { fieldId: "mode", label: "Mode", input: { case: "singleChoice", value: {
                choices: [{ choiceId: "fast", label: "Fast" }], allowOther: false
              } } },
              { fieldId: "targets", label: "Targets", input: { case: "multipleChoice", value: {
                choices: [{ choiceId: "web", label: "Web" }, { choiceId: "desktop", label: "Desktop" }],
                minimumSelections: 1,
                maximumSelections: 2,
                allowOther: true
              } } },
              { fieldId: "notes", label: "Notes", input: { case: "text", value: {} } }
            ]
          } },
          ...(resolution === undefined ? {} : { resolution })
        } } } }
      });
      const projected = projectSnapshotEvent(raw, snapshot, event);
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };

    apply(1n, InteractionState.PENDING);
    apply(2n, InteractionState.RESOLVED, { decision: { case: "question", value: { answers: [
      { fieldId: "mode", value: { case: "singleChoice", value: {
        selection: { case: "choiceId", value: "fast" }
      } } },
      { fieldId: "targets", value: { case: "multipleChoice", value: {
        choiceIds: ["web"], otherText: "desktop"
      } } },
      { fieldId: "notes", value: { case: "text", value: "Ready" } }
    ] } } });

    const timeline = snapshot.timelineBySession.get("session-1") ?? [];
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({
      id: "interaction:question-1",
      sequence: 1n,
      interaction: {
          state: "resolved",
          questions: [
            { question: "Mode", answer: { kind: "text", values: ["Fast"] } },
            { question: "Targets", answer: { kind: "text", values: ["Web", "desktop"] } },
            { question: "Notes", answer: { kind: "text", values: ["Ready"] } }
        ]
      }
    });
  });

  it("clears stale context usage when Pi reports that the post-compaction window is unknown", () => {
    const raw = create(SnapshotSchema, {
      generation: 3n,
      resumeCursor: { generation: 3n, sequence: 0n },
      sessions: [{
        sessionId: "session-context",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        state: SessionState.IDLE,
        context: {
          usedTokens: 90n,
          contextWindowTokens: 100n,
          cumulativeUsage: { inputTokens: 70n, outputTokens: 20n, totalTokens: 90n }
        }
      }]
    });
    const event = create(EventSchema, {
      eventId: "context-unknown",
      cursor: { generation: 3n, sequence: 1n },
      identity: { sessionId: "session-context" },
      payload: { kind: { case: "contextUsageChanged", value: { context: undefined } } }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), event);
    expect(projected.rawSnapshot.sessions[0]?.context).toBeUndefined();
    expect(projected.snapshot.sessions[0]?.context).toBeUndefined();
  });

  it("retains Pi retry countdown data as transient run-owned timeline state", () => {
    const raw = create(SnapshotSchema, {
      generation: 3n,
      resumeCursor: { generation: 3n, sequence: 0n },
      sessions: [{
        sessionId: "session-retry",
        backendId: "pi",
        targetId: "target",
        location: serviceNodeLocation,
        displayName: "Retry task",
        state: SessionState.RUNNING
      }],
      runs: [{
        runId: "run-retry",
        sessionId: "session-retry",
        backendId: "pi",
        targetId: "target",
        state: RunState.RUNNING
      }]
    });
    const silentEvent = create(EventSchema, {
      eventId: "retry-silent",
      cursor: { generation: 3n, sequence: 1n },
      identity: { sessionId: "session-retry", runId: "run-retry" },
      payload: { kind: { case: "retryChanged", value: {
        runId: "run-retry",
        state: RetryState.WAITING,
        attemptNumber: 1,
        maxAttempts: 5,
        retryAt: { seconds: 101n }
      } } }
    });
    const silent = projectSnapshotEvent(raw, mapSnapshot(raw), silentEvent);
    expect(silent.rawSnapshot.runs[0]?.state).toBe(RunState.RETRYING);
    expect(silent.snapshot.sessions[0]?.state).toBe("retrying");
    expect(silent.snapshot.timelineBySession.get("session-retry")?.[0]?.retry).not.toHaveProperty("error");

    const event = create(EventSchema, {
      eventId: "retry-waiting",
      cursor: { generation: 3n, sequence: 2n },
      identity: { sessionId: "session-retry", runId: "run-retry" },
      payload: { kind: { case: "retryChanged", value: {
        runId: "run-retry",
        state: RetryState.WAITING,
        attemptNumber: 2,
        maxAttempts: 5,
        retryAt: { seconds: 105n },
        error: {
          code: "UPSTREAM_OVERLOAD",
          message: "redacted capacity detail",
          phase: "retry",
          severity: ErrorSeverity.RETRYABLE,
          retryable: true
        }
      } } }
    });

    const item = projectSnapshotEvent(silent.rawSnapshot, silent.snapshot, event).snapshot.timelineBySession.get("session-retry")?.at(-1);
    expect(item).toMatchObject({
      id: "retry-waiting",
      runId: "run-retry",
      kind: "status",
      retry: {
        state: "waiting",
        source: "auto",
        attemptNumber: 2,
        maxAttempts: 5,
        retryAt: 105_000,
        error: {
          code: "UPSTREAM_OVERLOAD",
          message: "redacted capacity detail",
          phase: "retry",
          severity: "retryable",
          retryable: true
        }
      }
    });
  });

  it("replaces only the Session-scoped runtime catalog named by event identity", () => {
    const raw = create(SnapshotSchema, {
      snapshotId: "commands-snapshot",
      generation: 7n,
      revision: { value: 1n },
      resumeCursor: { generation: 7n, sequence: 0n },
      runtimeCommands: [
        {
          commandId: "session-1-review",
          sessionId: "session-1",
          name: "review",
          description: "Review",
          source: RuntimeCommandSource.EXTENSION,
          inputMode: RuntimeCommandInputMode.TEXT,
          loaded: true
        },
        {
          commandId: "session-2-old",
          sessionId: "session-2",
          name: "old",
          description: "Old",
          source: RuntimeCommandSource.PROMPT,
          inputMode: RuntimeCommandInputMode.TEXT,
          loaded: true
        }
      ]
    });
    const snapshot = mapSnapshot(raw);
    const event = create(EventSchema, {
      eventId: "commands-event",
      cursor: { generation: 7n, sequence: 1n },
      identity: { sessionId: "session-2" },
      payload: {
        kind: {
          case: "runtimeCommandsChanged",
          value: {
            commands: [{
              commandId: "session-2-new",
              // The identity is authoritative even if a malformed payload
              // attempts to claim another Session.
              sessionId: "session-1",
              name: "new",
              description: "New",
              source: RuntimeCommandSource.SKILL,
              inputMode: RuntimeCommandInputMode.RESOURCE_MENTION,
              resourceId: "approved-skill",
              loaded: true
            }]
          }
        }
      }
    });

    const projected = projectSnapshotEvent(raw, snapshot, event);
    expect(projected.snapshot.commands).toEqual([
      expect.objectContaining({ id: "session-1-review", sessionId: "session-1", name: "review" }),
      expect.objectContaining({ id: "session-2-new", sessionId: "session-2", name: "new", inputMode: "resource_mention", resourceId: "approved-skill" })
    ]);
    expect(projected.snapshot.commands.some((command) => command.name === "old")).toBe(false);
    expect(projected.rawSnapshot.runtimeCommands.map((command) => command.sessionId)).toEqual([
      "session-1",
      "session-2"
    ]);
  });

  it("rejects a command catalog with an unknown or unbound input mode", () => {
    for (const command of [
      { commandId: "unknown-mode", sessionId: "session-1", name: "review", source: RuntimeCommandSource.SKILL, inputMode: 0, loaded: true },
      { commandId: "unbound-mode", sessionId: "session-1", name: "review", source: RuntimeCommandSource.SKILL, inputMode: RuntimeCommandInputMode.RESOURCE_MENTION, loaded: true }
    ]) {
      expect(() => mapSnapshot(create(SnapshotSchema, { runtimeCommands: [command] }))).toThrow(/invalid runtime command input mode/u);
    }
  });

  it("applies live tool output modes and keeps the terminal result authoritative", () => {
    let raw = create(SnapshotSchema, {
      generation: 3n,
      resumeCursor: { generation: 3n, sequence: 0n },
      sessions: [{
        sessionId: "session-tool-stream",
        backendId: "backend-1",
        targetId: "target-1",
        location: serviceNodeLocation,
        state: SessionState.RUNNING
      }]
    });
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const apply = (payload: Event["payload"]): void => {
      sequence += 1n;
      const projected = projectSnapshotEvent(raw, snapshot, create(EventSchema, {
        eventId: `tool-stream-${sequence}`,
        cursor: { generation: 3n, sequence },
        identity: { sessionId: "session-tool-stream", runId: "run-1" },
        payload
      }));
      expect(projected.refresh).toBe("none");
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };
    const output = (): string | undefined => snapshot.timelineBySession
      .get("session-tool-stream")
      ?.find((item) => item.id === "tool-stream")
      ?.tool?.output;

    apply(create(EventPayloadSchema, { kind: { case: "toolCallStarted", value: { toolCall: {
      toolCallId: "tool-stream",
      toolId: "shell",
      sessionId: "session-tool-stream",
      runId: "run-1",
      state: ToolCallState.RUNNING
    } } } }));
    apply(create(EventPayloadSchema, { kind: { case: "toolCallUpdated", value: {
      toolCall: { toolCallId: "tool-stream", toolId: "shell", state: ToolCallState.RUNNING },
      incrementalResult: { parts: [
        { content: { case: "text", value: "A" } },
        { content: { case: "image", value: { altText: "first", blob: {
          blobId: "image-a",
          fileName: "a.png",
          mediaType: "image/png",
          byteSize: 10n
        } } } }
      ] },
      outputMode: ToolCallOutputMode.APPEND
    } } }));
    expect(output()).toBe("A");

    apply(create(EventPayloadSchema, { kind: { case: "toolCallUpdated", value: {
      toolCall: { toolCallId: "tool-stream", toolId: "shell", state: ToolCallState.RUNNING },
      incrementalResult: { parts: [
        { content: { case: "command", value: { stdoutPreview: "B", stderrPreview: "C" } } },
        { content: { case: "image", value: { altText: "second", blob: {
          blobId: "image-b",
          fileName: "b.png",
          mediaType: "image/png",
          byteSize: 20n
        } } } }
      ] },
      outputMode: ToolCallOutputMode.APPEND
    } } }));
    expect(output()).toBe("ABC");
    expect(snapshot.timelineBySession.get("session-tool-stream")?.find((item) => item.id === "tool-stream")?.attachments)
      .toEqual([
        expect.objectContaining({ blobId: "image-a", title: "first" }),
        expect.objectContaining({ blobId: "image-b", title: "second" })
      ]);

    apply(create(EventPayloadSchema, { kind: { case: "toolCallUpdated", value: {
      toolCall: { toolCallId: "tool-stream", toolId: "shell", state: ToolCallState.RUNNING },
      incrementalResult: { parts: [{ content: { case: "command", value: { stderrPreview: "replacement" } } }] },
      outputMode: ToolCallOutputMode.REPLACE
    } } }));
    expect(output()).toBe("replacement");
    expect(snapshot.timelineBySession.get("session-tool-stream")?.find((item) => item.id === "tool-stream")?.attachments)
      .toBeUndefined();

    apply(create(EventPayloadSchema, { kind: { case: "toolCallCompleted", value: { toolCall: {
      toolCallId: "tool-stream",
      toolId: "shell",
      sessionId: "session-tool-stream",
      runId: "run-1",
      state: ToolCallState.SUCCEEDED,
      result: { parts: [{ content: { case: "command", value: { stdoutPreview: "terminal", stderrPreview: "\nwarning" } } }] }
    } } } }));
    expect(snapshot.timelineBySession.get("session-tool-stream")?.find((item) => item.id === "tool-stream")).toMatchObject({
      kind: "toolResult",
      tool: { state: "succeeded", output: "terminal\nwarning" }
    });
    expect(mapSnapshot(raw).timelineBySession.get("session-tool-stream"))
      .toEqual(snapshot.timelineBySession.get("session-tool-stream"));
  });

  it("keeps exact tool completion times through live updates and rebuilt history", () => {
    let raw = create(SnapshotSchema, {
      generation: 3n,
      resumeCursor: { generation: 3n, sequence: 0n }
    });
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const apply = (seconds: bigint, payload: Event["payload"]): void => {
      sequence += 1n;
      const projected = projectSnapshotEvent(raw, snapshot, create(EventSchema, {
        eventId: `tool-time-${sequence}`,
        cursor: { generation: 3n, sequence },
        identity: { sessionId: "session-tool-time", runId: "run-1" },
        occurredAt: { seconds },
        payload
      }));
      expect(projected.refresh).toBe("none");
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };
    const toolItem = () => snapshot.timelineBySession.get("session-tool-time")
      ?.find((item) => item.id === "long-tool");

    apply(0n, create(EventPayloadSchema, { kind: { case: "toolCallStarted", value: { toolCall: {
      toolCallId: "long-tool",
      toolId: "shell",
      state: ToolCallState.RUNNING
    } } } }));
    expect(toolItem()?.endedAt).toBeUndefined();

    apply(2_460n, create(EventPayloadSchema, { kind: { case: "toolCallCompleted", value: { toolCall: {
      toolCallId: "long-tool",
      toolId: "shell",
      state: ToolCallState.SUCCEEDED,
      endedAt: { seconds: 2_400n, nanos: 125_000_000 },
      result: { parts: [{ content: { case: "text", value: "finished" } }] }
    } } } }));
    expect(toolItem()).toMatchObject({
      id: "long-tool",
      sequence: 1n,
      createdAt: 0,
      endedAt: 2_400_125,
      kind: "toolResult"
    });

    apply(2_520n, create(EventPayloadSchema, { kind: { case: "toolCallCompleted", value: { toolCall: {
      toolCallId: "long-tool",
      toolId: "shell",
      state: ToolCallState.SUCCEEDED,
      result: { parts: [{ content: { case: "text", value: "authoritative final result" } }] }
    } } } }));
    expect(toolItem()).toMatchObject({
      sequence: 1n,
      createdAt: 0,
      endedAt: 2_400_125,
      tool: { output: "authoritative final result" }
    });

    apply(2_580n, create(EventPayloadSchema, { kind: { case: "toolCallCompleted", value: { toolCall: {
      toolCallId: "other-tool",
      toolId: "read",
      state: ToolCallState.SUCCEEDED
    } } } }));
    const otherTool = snapshot.timelineBySession.get("session-tool-time")?.find((item) => item.id === "other-tool");
    expect(otherTool?.createdAt).toBe(2_580_000);
    expect(otherTool?.endedAt).toBeUndefined();

    apply(2_640n, create(EventPayloadSchema, { kind: { case: "messageCompleted", value: {
      messageId: "answer",
      role: MessageRole.ASSISTANT,
      blocks: [{ content: { case: "text", value: "Completed the work." } }]
    } } }));
    expect(toolItem()).toMatchObject({ createdAt: 0, endedAt: 2_400_125, sequence: 1n });
    expect(mapSnapshot(raw).timelineBySession.get("session-tool-time"))
      .toEqual(snapshot.timelineBySession.get("session-tool-time"));
  });

  it("retains only observed thinking-block activity through completion and history replay", () => {
    let raw = create(SnapshotSchema, {
      generation: 3n,
      resumeCursor: { generation: 3n, sequence: 0n }
    });
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const apply = (
      occurredAt: { readonly seconds: bigint; readonly nanos?: number } | undefined,
      payload: Event["payload"]
    ): void => {
      sequence += 1n;
      const projected = projectSnapshotEvent(raw, snapshot, create(EventSchema, {
        eventId: `thinking-time-${sequence}`,
        cursor: { generation: 3n, sequence },
        identity: { sessionId: "session-thinking-time", runId: "run-1" },
        ...(occurredAt === undefined ? {} : { occurredAt }),
        payload
      }));
      expect(projected.refresh).toBe("none");
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };
    const delta = (messageId: string, contentIndex: number, text: string) => create(EventPayloadSchema, {
      kind: { case: "thinkingDelta", value: { messageId, contentIndex, delta: text } }
    });
    const thinkingItem = (messageId: string, contentIndex: number) =>
      snapshot.timelineBySession.get("session-thinking-time")?.find((item) =>
        item.kind === "thinking" && item.messageId === messageId && item.contentIndex === contentIndex
      );

    apply({ seconds: 0n }, delta("reasoning", 0, "First reasoning."));
    expect(thinkingItem("reasoning", 0)).toMatchObject({ createdAt: 0, lastActivityAt: 0, sequence: 1n });
    apply({ seconds: 2_400n, nanos: 125_000_000 }, delta("reasoning", 0, " Later reasoning."));
    apply({ seconds: 2_340n }, delta("reasoning", 0, " An earlier observation."));
    for (const occurredAt of [
      undefined,
      { seconds: 2_700n, nanos: 1_000_000_000 },
      { seconds: 2_700n, nanos: 1 },
      { seconds: 9_007_199_254_740_992n },
      { seconds: 2_700n, nanos: -1 }
    ]) {
      apply(occurredAt, delta("reasoning", 0, " An observation without a valid time."));
    }
    expect(thinkingItem("reasoning", 0)).toMatchObject({
      id: "reasoning:thinking:0",
      createdAt: 0,
      lastActivityAt: 2_400_125,
      sequence: 1n,
      streaming: true
    });

    apply({ seconds: 600n }, delta("reasoning", 1, "A separate draft block."));
    expect(thinkingItem("reasoning", 1)?.lastActivityAt).toBe(600_000);
    apply({ seconds: 2_460n }, create(EventPayloadSchema, { kind: { case: "toolCallStarted", value: { toolCall: {
      toolCallId: "next-tool",
      toolId: "read",
      state: ToolCallState.RUNNING
    } } } }));
    apply({ seconds: 2_520n }, create(EventPayloadSchema, { kind: { case: "messageCompleted", value: {
      messageId: "reasoning",
      role: MessageRole.ASSISTANT,
      generationDurationMs: 2_520_000n,
      generationReliable: true,
      blocks: [
        { content: { case: "thinking", value: { text: "Authoritative reasoning." } } },
        { content: { case: "text", value: "Answer." } },
        { content: { case: "thinking", value: { text: "A different final block." } } }
      ]
    } } }));
    expect(thinkingItem("reasoning", 0)).toMatchObject({
      createdAt: 0,
      lastActivityAt: 2_400_125,
      sequence: 1n,
      text: "Authoritative reasoning.",
      streaming: false
    });
    expect(thinkingItem("reasoning", 1)).toBeUndefined();
    expect(thinkingItem("reasoning", 2)).toMatchObject({ createdAt: 2_520_000, streaming: false });
    expect(thinkingItem("reasoning", 2)).not.toHaveProperty("lastActivityAt");
    expect(snapshot.timelineBySession.get("session-thinking-time")?.map((item) => item.id)).toEqual([
      "reasoning:thinking:0", "reasoning", "reasoning:thinking:2", "next-tool"
    ]);
    expect(snapshot.timelineBySession.get("session-thinking-time")?.find((item) => item.id === "reasoning"))
      .not.toHaveProperty("lastActivityAt");

    apply(undefined, delta("missing-time", 0, "No observed time."));
    expect(thinkingItem("missing-time", 0)).not.toHaveProperty("lastActivityAt");
    apply({ seconds: 2_580n }, create(EventPayloadSchema, { kind: { case: "messageCompleted", value: {
      messageId: "missing-time",
      role: MessageRole.ASSISTANT,
      generationDurationMs: 2_400_000n,
      generationReliable: true,
      blocks: [{ content: { case: "thinking", value: { text: "Final without an observed time." } } }]
    } } }));
    expect(thinkingItem("missing-time", 0)).not.toHaveProperty("lastActivityAt");
    apply({ seconds: 2_640n }, create(EventPayloadSchema, { kind: { case: "messageCompleted", value: {
      messageId: "native-final",
      role: MessageRole.ASSISTANT,
      generationDurationMs: 2_400_000n,
      generationReliable: true,
      blocks: [{ content: { case: "thinking", value: { text: "Native final without deltas." } } }]
    } } }));
    expect(thinkingItem("native-final", 0)).toMatchObject({ createdAt: 2_640_000, streaming: false });
    expect(thinkingItem("native-final", 0)).not.toHaveProperty("lastActivityAt");
    apply({ seconds: -2n }, delta("signed-time", 0, "An observed signed time."));
    apply({ seconds: -1n }, delta("signed-time", 0, "A later signed observation."));
    expect(thinkingItem("signed-time", 0)).toMatchObject({ createdAt: -2_000, lastActivityAt: -1_000 });
    expect(mapSnapshot(raw).timelineBySession.get("session-thinking-time"))
      .toEqual(snapshot.timelineBySession.get("session-thinking-time"));
  });

  it("creates a generic assistant message with text and image from completion alone", () => {
    const raw = create(SnapshotSchema, {
      generation: 1n,
      resumeCursor: { generation: 1n, sequence: 0n }
    });
    const event = create(EventSchema, {
      eventId: "generic-complete-event",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "generic-session", runId: "generic-run" },
      payload: { kind: { case: "messageCompleted", value: {
        messageId: "generic-message",
        role: MessageRole.ASSISTANT,
        blocks: [
          { content: { case: "text", value: "Final without deltas" } },
          { content: { case: "image", value: {
            altText: "Final preview",
            blob: {
              blobId: "generic-image",
              fileName: "preview.png",
              mediaType: "image/png",
              byteSize: 17n,
              sha256Hex: "c".repeat(64)
            }
          } } }
        ]
      } } }
    });

    const timeline = projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("generic-session");
    expect(timeline).toEqual([expect.objectContaining({
      id: "generic-message",
      messageId: "generic-message",
      contentIndex: 0,
      sourceEventId: "generic-complete-event",
      runId: "generic-run",
      kind: "assistant",
      text: "Final without deltas",
      streaming: false,
      attachments: [expect.objectContaining({
        blobId: "generic-image",
        kind: "image",
        title: "Final preview"
      })]
    })]);
  });

  it("creates a native-identified assistant message from completion alone", () => {
    const raw = create(SnapshotSchema, {
      generation: 1n,
      resumeCursor: { generation: 1n, sequence: 0n }
    });
    const event = create(EventSchema, {
      eventId: "native-complete-event",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "native-session", runId: "native-run" },
      payload: { kind: { case: "messageCompleted", value: {
        messageId: "native-message",
        role: MessageRole.ASSISTANT,
        nativeIdentity: { entryId: "native-entry", parentEntryId: "native-parent" },
        blocks: [
          { content: { case: "text", value: "Recovered native answer" } },
          { content: { case: "image", value: {
            blob: {
              blobId: "native-image",
              fileName: "native.png",
              mediaType: "image/png",
              byteSize: 23n,
              sha256Hex: "d".repeat(64)
            }
          } } }
        ]
      } } }
    });

    expect(projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("native-session"))
      .toEqual([expect.objectContaining({
        id: "native-message",
        nativeEntryId: "native-entry",
        nativeParentEntryId: "native-parent",
        text: "Recovered native answer",
        attachments: [expect.objectContaining({ blobId: "native-image", kind: "image" })],
        streaming: false
      })]);
  });

  it("keeps Claude completions on the original sides of the intermediate tool", () => {
    let raw = create(SnapshotSchema, { generation: 7n, resumeCursor: { generation: 7n, sequence: 0n } });
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const identity = { sessionId: "session", backendId: "claude", targetId: "workspace", generation: 5n, runId: "run", attemptId: "attempt" };
    const apply = (payload: NonNullable<Event["payload"]>["kind"]) => {
      sequence += 1n;
      const event = create(EventSchema, { eventId: `event-${sequence}`, identity, cursor: { generation: 7n, sequence }, payload: { kind: payload } });
      const next = projectSnapshotEvent(raw, snapshot, event);
      raw = next.rawSnapshot;
      snapshot = next.snapshot;
    };
    const first = "The first part describes the report request. ".repeat(13).trimEnd();
    const last = "The last part confirms the report result. ".repeat(15).trimEnd();
    const toolCall = { toolCallId: "tool-call", toolId: "mcp__joko_0123456789abcdef01234567__read_report", sessionId: identity.sessionId,
      runId: identity.runId, attemptId: identity.attemptId };
    const finishText = (part: number, text: string) => {
      apply(create(EventPayloadSchema, { kind: { case: "messageCompleted", value: { messageId: `done-${part}`,
        role: MessageRole.ASSISTANT, blocks: [{ content: { case: "text", value: text } }] } } }).kind);
    };
    apply(create(EventPayloadSchema, { kind: { case: "textDelta", value: { messageId: "claude-block-1-0", delta: first.slice(0, 40) } } }).kind);
    finishText(1, first);
    apply(create(EventPayloadSchema, { kind: { case: "toolCallStarted", value: { toolCall: { ...toolCall, state: ToolCallState.RUNNING } } } }).kind);
    expect(snapshot.timelineBySession.get(identity.sessionId)).toMatchObject([
      { kind: "assistant", id: "done-1", streaming: false, text: first }, { kind: "tool", id: toolCall.toolCallId }
    ]);
    apply(create(EventPayloadSchema, { kind: { case: "toolCallCompleted", value: { toolCall: { ...toolCall, state: ToolCallState.SUCCEEDED,
      result: { parts: [{ content: { case: "text", value: "Read one report." } }] } } } } }).kind);
    apply(create(EventPayloadSchema, { kind: { case: "textDelta", value: { messageId: "claude-block-2-0", delta: last.slice(0, 40) } } }).kind);
    finishText(2, last);
    expect(snapshot.timelineBySession.get(identity.sessionId)).toMatchObject([
      { kind: "assistant", id: "done-1", streaming: false, text: first },
      { kind: "toolResult", id: toolCall.toolCallId, tool: { output: "Read one report.", state: "succeeded" } },
      { kind: "assistant", id: "done-2", streaming: false, text: last }
    ]);
    expect(mapSnapshot(raw).timelineBySession.get(identity.sessionId)).toEqual(snapshot.timelineBySession.get(identity.sessionId));
  });

  it("reconciles indexed deltas against authoritative completion blocks without duplicates", () => {
    let raw = create(SnapshotSchema, {
      generation: 1n,
      resumeCursor: { generation: 1n, sequence: 0n }
    });
    let snapshot = mapSnapshot(raw);
    let sequence = 0n;
    const apply = (kind: any): void => {
      sequence += 1n;
      const result = projectSnapshotEvent(raw, snapshot, create(EventSchema, {
        eventId: `indexed-event-${sequence}`,
        cursor: { generation: 1n, sequence },
        identity: { sessionId: "indexed-session", runId: "indexed-run" },
        payload: { kind }
      }));
      raw = result.rawSnapshot;
      snapshot = result.snapshot;
    };

    apply({ case: "thinkingDelta", value: { messageId: "indexed-message", contentIndex: 0, delta: "draft reasoning" } });
    apply({ case: "textDelta", value: { messageId: "indexed-message", contentIndex: 3, delta: "draft tail" } });
    apply({ case: "textDelta", value: { messageId: "indexed-message", contentIndex: 1, delta: "draft answer" } });
    apply({ case: "textDelta", value: { messageId: "indexed-message", contentIndex: 4, delta: "stale block" } });
    expect(snapshot.timelineBySession.get("indexed-session")?.find((item) => item.kind === "assistant")?.text)
      .toBe("draft answerdraft tailstale block");
    apply({ case: "messageCompleted", value: {
      messageId: "indexed-message",
      role: MessageRole.ASSISTANT,
      blocks: [
        { content: { case: "thinking", value: { text: "final reasoning" } } },
        { content: { case: "text", value: "Final answer" } },
        { content: { case: "image", value: {
          altText: "Answer diagram",
          blob: {
            blobId: "indexed-image",
            fileName: "diagram.png",
            mediaType: "image/png",
            byteSize: 31n,
            sha256Hex: "e".repeat(64)
          }
        } } },
        { content: { case: "text", value: "Final tail" } }
      ]
    } });

    const timeline = snapshot.timelineBySession.get("indexed-session") ?? [];
    expect(timeline.map((item) => [item.kind, item.contentIndex, item.text])).toEqual([
      ["thinking", 0, "final reasoning"],
      ["assistant", 1, "Final answerFinal tail"]
    ]);
    expect(timeline.filter((item) => item.id === "indexed-message")).toHaveLength(1);
    expect(timeline.filter((item) => item.messageId === "indexed-message")).toHaveLength(2);
    expect(timeline.find((item) => item.id === "indexed-message")?.attachments)
      .toEqual([expect.objectContaining({ blobId: "indexed-image", title: "Answer diagram" })]);
    expect(timeline.every((item) => item.streaming === false)).toBe(true);
  });

  it("reduces streaming, tool, run, queue, and session events without requesting a snapshot", () => {
    let raw = create(SnapshotSchema, {
      snapshotId: "snapshot-1",
      generation: 7n,
      revision: { value: 1n },
      resumeCursor: { generation: 7n, sequence: 0n },
      sessions: [{
        sessionId: "session-1",
        backendId: "backend-1",
        targetId: "target-1",
        location: serviceNodeLocation,
        displayName: "Initial",
        state: SessionState.IDLE,
        permissionMode: 1,
        lastActivityAt: { seconds: 999n }
      }]
    });
    let snapshot = mapSnapshot(raw);
    expect(snapshot.sessions[0]).not.toHaveProperty("activeRunStartedAt");
    let sequence = 0n;

    const apply = (payload: any, identity: { sessionId?: string; runId?: string } = { sessionId: "session-1" }): string => {
      sequence += 1n;
      const event = create(EventSchema, {
        eventId: `event-${sequence}`,
        cursor: { generation: 7n, sequence },
        identity,
        payload: { kind: payload }
      });
      const result = projectSnapshotEvent(raw, snapshot, event);
      expect(result.refresh).toBe("none");
      raw = result.rawSnapshot;
      snapshot = result.snapshot;
      return event.eventId;
    };

    apply({ case: "runChanged", value: {
      run: {
        runId: "run-1",
        sessionId: "session-1",
        targetId: "target-1",
        backendId: "backend-1",
        state: RunState.RUNNING,
        startedAt: { seconds: 123n, nanos: 456_000_000 }
      }
    } });
    expect(snapshot.sessions.find((candidate) => candidate.id === "session-1")).toMatchObject({
      activeRunId: "run-1",
      activeRunStartedAt: 123_456
    });
    apply({ case: "queueItemChanged", value: {
      queueItem: {
        queueItemId: "queue-1",
        sessionId: "session-1",
        targetId: "target-1",
        backendId: "backend-1",
        runId: "run-1",
        sourceKind: QueueSourceKind.UI,
        state: QueueItemState.BACKEND_ACCEPTED,
        editLocked: true,
        deliveryMode: QueueDeliveryMode.PROMPT,
        version: { revision: { value: 1n }, generation: 1n },
        input: { parts: [{ content: { case: "text", value: "Explain this" } }] }
      }
    } });
    apply({ case: "queueControlChanged", value: {
      queueControl: { sessionId: "session-1", backendId: "backend-1", targetId: "target-1", dispatchState: QueueDispatchState.PAUSED, pauseReason: "Review first", queuedItemCount: 1n, interactionLocked: true, version: { revision: { value: 1n }, generation: 1n } }
    } });
    apply({ case: "messageStarted", value: { messageId: "message-1", role: MessageRole.ASSISTANT } });
    apply({ case: "textDelta", value: { messageId: "message-1", contentIndex: 1, delta: "Hello" } });
    apply({ case: "thinkingDelta", value: { messageId: "message-1", contentIndex: 0, delta: "Reasoning" } });
    apply(
      { case: "statusStream", value: { statusId: "working", label: "Working", detail: "Half way" } },
      { sessionId: "session-1", runId: "run-1" }
    );
    apply(
      { case: "statusStream", value: { statusId: "working", label: "Working", detail: "Done", terminal: true } },
      { sessionId: "session-1", runId: "run-1" }
    );
    apply({ case: "toolCallStarted", value: {
      toolCall: {
        toolCallId: "tool-1",
        sessionId: "session-1",
        runId: "run-1",
        toolId: "read",
        state: ToolCallState.RUNNING,
        arguments: [{ fieldPath: "$", value: { case: "text", value: "{\"path\":\"README.md\"}" } }]
      }
    } });
    apply({ case: "artifactProduced", value: {
      artifact: {
        artifactId: "image-1",
        title: "tool preview",
        description: "The tool's actual preview description",
        kind: ArtifactKind.IMAGE,
        blob: {
          blobId: "image-1",
          fileName: "preview.png",
          mediaType: "image/png",
          byteSize: 12n,
          sha256Hex: "a".repeat(64)
        }
      }
    } });
    expect(snapshot.timelineBySession.get("session-1")?.find((item) => item.artifact?.blobId === "image-1")?.artifact?.description)
      .toBe("The tool's actual preview description");
    apply({ case: "artifactProduced", value: { embeddedInExtensionCard: true, artifact: {
      artifactId: "card-image", title: "Card image", kind: ArtifactKind.IMAGE,
      blob: { blobId: "card-image", fileName: "card.png", mediaType: "image/png", byteSize: 12n, sha256Hex: "d".repeat(64) }
    } } });
    expect(snapshot.timelineBySession.get("session-1")?.some(item => item.artifact?.blobId === "card-image")).toBe(false);
    apply({ case: "artifactProduced", value: { artifact: {
      artifactId: "track-1", title: "Track", description: "Strings", kind: ArtifactKind.FILE,
      blob: { blobId: "track-1", fileName: "audio.wav", mediaType: "audio/wav", byteSize: 204n, sha256Hex: "b".repeat(64) },
      audioMetadata: { kind: AudioArtifactKind.MUSIC, title: "Track", description: "Strings", durationSeconds: 18,
        artwork: { blob: { blobId: "cover-1", mediaType: "image/png", byteSize: 99n, sha256Hex: "c".repeat(64) }, widthPixels: 2, heightPixels: 2, altText: "Artwork" } }
    } } });
    expect(snapshot.timelineBySession.get("session-1")?.find((item) => item.artifact?.blobId === "track-1")?.artifact?.audioMetadata)
      .toEqual({ kind: "music", title: "Track", description: "Strings", durationSeconds: 18, artwork: { blobId: "cover-1", width: 2, height: 2, alt: "Artwork" } });
    apply({ case: "toolCallCompleted", value: {
      toolCall: {
        toolCallId: "tool-1",
        sessionId: "session-1",
        runId: "run-1",
        toolId: "read",
        state: ToolCallState.SUCCEEDED,
        result: { parts: [
          { content: { case: "text", value: "file contents" } },
          { content: { case: "image", value: {
            altText: "tool preview",
            blob: {
              blobId: "image-1",
              fileName: "preview.png",
              mediaType: "image/png",
              byteSize: 12n,
              sha256Hex: "a".repeat(64)
            }
          } } }
        ] }
      }
    } });
    const completionEventId = apply({ case: "messageCompleted", value: {
      messageId: "message-1",
      role: MessageRole.ASSISTANT,
      blocks: [
        { content: { case: "thinking", value: { text: "Reasoning" } } },
        { content: { case: "text", value: "Hello" } }
      ],
      usage: {
        inputTokens: 11n,
        outputTokens: 7n,
        cacheReadTokens: 3n,
        cacheWriteTokens: 2n,
        totalTokens: 23n,
        costMicros: 12_345n,
        currencyCode: "USD"
      },
      generationDurationMs: 1_200n,
      generationReliable: true
    } });
    apply({ case: "extensionWidgetChanged", value: {
      widget: {
        sessionId: "session-1",
        widgetKey: "checks",
        lines: ["Unit: passed"],
        placement: ExtensionWidgetPlacement.BELOW_EDITOR
      }
    } });
    apply({ case: "extensionWidgetChanged", value: {
      widget: {
        sessionId: "session-1",
        widgetKey: "checks",
        lines: [],
        placement: ExtensionWidgetPlacement.BELOW_EDITOR,
        removed: false
      }
    } });
    apply({ case: "extensionStatusChanged", value: {
      status: { sessionId: "session-1", statusKey: "lint", statusText: "Checking" }
    } });
    apply({ case: "runDone", value: { runId: "run-1" } }, { sessionId: "session-1", runId: "run-1" });
    apply({ case: "sessionChanged", value: {
      session: {
        sessionId: "session-1",
        backendId: "backend-1",
        targetId: "target-1",
        location: serviceNodeLocation,
        displayName: "Renamed",
        automationOrigin: {
          scheduleId: "schedule-1",
          scheduleName: "Nightly",
          runId: "run-1"
        },
        state: SessionState.IDLE,
        permissionMode: 1
      }
    } });

    const session = snapshot.sessions.find((candidate) => candidate.id === "session-1");
    expect(session).toMatchObject({
      name: "Renamed",
      state: "idle",
      automationOrigin: {
        kind: "scheduler",
        scheduleId: "schedule-1",
        scheduleName: "Nightly",
        runId: "run-1"
      }
    });
    expect(session?.activeRunId).toBeUndefined();
    expect(session?.activeRunStartedAt).toBeUndefined();
    expect(snapshot.queue).toEqual([expect.objectContaining({ id: "queue-1", text: "Explain this", state: "acceptedByBackend", editLocked: true })]);
    expect(snapshot.queueControls).toEqual([expect.objectContaining({ sessionId: "session-1", state: "paused", pauseReason: "Review first", queuedItemCount: 1, interactionLocked: true })]);
    expect(snapshot.extensionWidgetsBySession.get("session-1")).toEqual([
      expect.objectContaining({ key: "checks", lines: [], placement: "belowEditor" })
    ]);
    expect(snapshot.extensionStatusesBySession.get("session-1")).toEqual([
      expect.objectContaining({ key: "lint", text: "Checking" })
    ]);
    apply({ case: "extensionWidgetChanged", value: {
      widget: {
        sessionId: "session-1",
        widgetKey: "checks",
        lines: [],
        placement: ExtensionWidgetPlacement.BELOW_EDITOR,
        removed: true
      }
    } });
    expect(snapshot.extensionWidgetsBySession.get("session-1")).toBeUndefined();

    const timeline = snapshot.timelineBySession.get("session-1") ?? [];
    expect(timeline.find((item) => item.id === "message-1")).toMatchObject({
      kind: "assistant",
      text: "Hello",
      streaming: false,
      sourceEventId: completionEventId,
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
        totalTokens: 23,
        cost: 0.012345,
        currency: "USD",
        generationDurationMs: 1_200,
        generationReliable: true
      }
    });
    expect(timeline.find((item) => item.id === "message-1:thinking:0")).toMatchObject({ kind: "thinking", text: "Reasoning", streaming: false });
    expect(timeline.find((item) => item.id === "message-1:thinking:0")).not.toHaveProperty("usage");
    expect(timeline.filter((item) => item.id === "working")).toEqual([expect.objectContaining({
      text: "Done",
      streaming: false,
      runId: "run-1"
    })]);
    expect(timeline.find((item) => item.id === "tool-1")).toMatchObject({
      kind: "toolResult",
      runId: "run-1",
      tool: { name: "read", state: "succeeded", input: "$: {\"path\":\"README.md\"}", output: "file contents" },
      attachments: [{ blobId: "image-1", kind: "image", fileName: "preview.png", title: "tool preview" }]
    });
    expect(timeline.filter((item) => item.kind === "artifact" && item.artifact?.blobId === "image-1")).toEqual([]);
    expect(timeline.at(-1)).toMatchObject({ title: "Task complete", runId: "run-1", runTerminal: "completed" });
    expect(snapshot.cursor).toBe(sequence);
    expect(raw.resumeCursor?.sequence).toBe(sequence);
  });

  it("rejects reliable generation timing without an authoritative positive duration", () => {
    const raw = create(SnapshotSchema, { resumeCursor: { generation: 1n, sequence: 0n } });
    const snapshot = mapSnapshot(raw);
    const event = create(EventSchema, {
      eventId: "message-complete-invalid-timing",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-1" },
      payload: {
        kind: {
          case: "messageCompleted",
          value: {
            messageId: "message-1",
            role: MessageRole.ASSISTANT,
            usage: {
              inputTokens: 1n,
              outputTokens: 1n,
              totalTokens: 2n,
              currencyCode: "USD"
            },
            generationReliable: true
          }
        }
      }
    });
    expect(() => projectSnapshotEvent(raw, snapshot, event)).toThrow(/without a duration/u);
  });

  it("refreshes model favorites at their owner cursor without retiring task timelines", () => {
    const raw = create(SnapshotSchema, { generation: 3n, resumeCursor: { generation: 3n, sequence: 4n } });
    const snapshot = mapSnapshot(raw);
    const event = create(EventSchema, { eventId: "favorites", cursor: { generation: 3n, sequence: 5n },
      payload: { kind: { case: "projectionInvalidated", value: {
        scope: MODEL_FAVORITES_INVALIDATION_SCOPE, reason: SnapshotInvalidationReason.PROJECTION_REBUILT
      } } } });
    const projected = projectSnapshotEvent(raw, snapshot, event);
    expect(projected.refresh).toBe("authoritative");
    expect(projected.snapshot.cursor).toBe(5n);
    expect(projected.rawSnapshot.resumeCursor?.sequence).toBe(5n);
    expect(projected.snapshot.timelineHistoryRevisionBySession).toBe(snapshot.timelineHistoryRevisionBySession);
  });

  it("coalesces unsafe entity refreshes and marks invalidations authoritative", () => {
    const raw = create(SnapshotSchema, {
      snapshotId: "snapshot-1",
      generation: 3n,
      revision: { value: 1n },
      resumeCursor: { generation: 3n, sequence: 0n }
    });
    const snapshot = mapSnapshot(raw);
    const workspaceDiff = create(EventSchema, {
      eventId: "diff-1",
      cursor: { generation: 3n, sequence: 1n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "workspaceDiffProduced", value: { turnId: "turn-1", changeSet: { changeSetId: "changes-1", workspaceId: "workspace-1", completeBaseline: true }, diff: { workspaceId: "workspace-1", truncated: true, files: [{ relativePath: "src/app.ts", status: GitFileStatus.MODIFIED, hunks: [{ oldStart: 2, oldCount: 1, newStart: 2, newCount: 1, heading: "handler", lines: [{ kind: DiffLineKind.REMOVED, oldLine: 2, text: "old" }, { kind: DiffLineKind.ADDED, newLine: 2, text: "new" }] }] }] } } } }
    });
    const projected = projectSnapshotEvent(raw, snapshot, workspaceDiff);
    expect(projected.refresh).toBe("batched");
    expect(projected.snapshot.timelineBySession.get("session-1")).toEqual([
      expect.objectContaining({ kind: "diff", title: "Workspace changes", workspaceDiff: expect.objectContaining({ workspaceId: "workspace-1", changeSetId: "changes-1", truncated: true, completeBaseline: true, files: [expect.objectContaining({ path: "src/app.ts", hunks: [expect.objectContaining({ heading: "handler", lines: [expect.objectContaining({ kind: "removed" }), expect.objectContaining({ kind: "added" })] })] })] }) })
    ]);

    const invalidated = create(EventSchema, {
      eventId: "invalidate-1",
      cursor: { generation: 3n, sequence: 2n },
      payload: { kind: { case: "projectionInvalidated", value: { reason: SnapshotInvalidationReason.EVENT_GAP } } }
    });
    expect(projectSnapshotEvent(projected.rawSnapshot, projected.snapshot, invalidated).refresh).toBe("authoritative");
  });

  it("projects authoritative created files alongside the existing workspace diff", () => {
    const raw = create(SnapshotSchema, { resumeCursor: { generation: 3n, sequence: 0n } });
    const event = create(EventSchema, {
      eventId: "generated-files-one",
      cursor: { generation: 3n, sequence: 1n },
      identity: { sessionId: "session-one" },
      payload: {
        kind: {
          case: "workspaceDiffProduced",
          value: {
            turnId: "turn-one",
            changeSet: {
              changeSetId: "change-set-one",
              runId: "run-one",
              workspaceId: "workspace-one",
              completeBaseline: true,
              changes: [
                { relativePath: "reports/output.pdf", kind: FileChangeKind.CREATED, afterRevision: { opaqueRevision: "created-one" } },
                { relativePath: "src/existing.ts", kind: FileChangeKind.UPDATED, afterRevision: { opaqueRevision: "updated-one" } }
              ]
            },
            diff: {
              workspaceId: "workspace-one",
              files: [{ relativePath: "reports/output.pdf", status: GitFileStatus.ADDED }]
            }
          }
        }
      }
    });

    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), event);
    expect(projected.snapshot.timelineBySession.get("session-one")?.[0]?.runId).toBe("run-one");
    expect(projected.snapshot.timelineBySession.get("session-one")?.[0]?.workspaceDiff).toMatchObject({
      files: [expect.objectContaining({ path: "reports/output.pdf" })],
      generatedFiles: [{ relativePath: "reports/output.pdf", displayName: "output.pdf" }]
    });
  });

  it("binds a timeline error to the run that emitted it", () => {
    const raw = create(SnapshotSchema, { resumeCursor: { generation: 4n, sequence: 0n } });
    const snapshot = mapSnapshot(raw);
    const event = create(EventSchema, {
      eventId: "error-1",
      cursor: { generation: 4n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-old" },
      payload: { kind: { case: "recoverableError", value: { error: { code: "RATE_LIMIT", message: "Try later", phase: "stream", severity: ErrorSeverity.RETRYABLE, retryable: true } } } }
    });
    const projected = projectSnapshotEvent(raw, snapshot, event);
    expect(projected.snapshot.timelineBySession.get("session-1")?.[0]?.error).toMatchObject({ runId: "run-old", code: "RATE_LIMIT", retryable: true });
  });

  it("keeps a failed model only on the exact original terminal input receipt", () => {
    const raw = create(SnapshotSchema, { resumeCursor: { generation: 4n, sequence: 0n } });
    const failedModel = { providerId: "original-provider", modelId: "original-model" };
    const project = (operationId: string) => {
      const event = create(EventSchema, {
        eventId: "failed-1", cursor: { generation: 4n, sequence: 1n },
        identity: { backendId: "pi", targetId: "project", sessionId: "session-1", runId: "run", queueItemId: "queue", operationId },
        payload: { kind: { case: "terminalError", value: { failedModel, error: { code: "LIMIT", message: "Stopped" } } } }
      });
      return projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("session-1")?.[0]?.failedInput;
    };
    expect(project("operation")).toEqual({ backendId: "pi", targetId: "project", runId: "run", queueItemId: "queue", operationId: "operation", failedModel });
    expect(project("")).toBeUndefined();
  });

  it("projects failed and aborted run terminals as durable plan-lifetime metadata", () => {
    const raw = create(SnapshotSchema, { resumeCursor: { generation: 4n, sequence: 0n } });
    const failed = create(EventSchema, {
      eventId: "failed-1",
      cursor: { generation: 4n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-failed" },
      payload: { kind: { case: "terminalError", value: { error: { code: "FAILED", message: "Stopped", phase: "stream", severity: ErrorSeverity.FATAL } } } }
    });
    const failedProjection = projectSnapshotEvent(raw, mapSnapshot(raw), failed);
    expect(failedProjection.snapshot.timelineBySession.get("session-1")?.[0]).toMatchObject({
      runId: "run-failed",
      runTerminal: "failed",
      kind: "error"
    });

    const aborted = create(EventSchema, {
      eventId: "aborted-1",
      cursor: { generation: 4n, sequence: 2n },
      identity: { sessionId: "session-1", runId: "run-aborted" },
      payload: { kind: { case: "runAborted", value: { runId: "run-aborted", reason: "User stopped" } } }
    });
    const abortedProjection = projectSnapshotEvent(failedProjection.rawSnapshot, failedProjection.snapshot, aborted);
    expect(abortedProjection.snapshot.timelineBySession.get("session-1")?.at(-1)).toMatchObject({
      runId: "run-aborted",
      runTerminal: "aborted",
      kind: "status"
    });
  });

  it("coalesces each typed compaction lifecycle without merging later compactions", () => {
    let raw = create(SnapshotSchema, { generation: 4n, resumeCursor: { generation: 4n, sequence: 0n } });
    let snapshot = mapSnapshot(raw);
    const apply = (eventId: string, sequence: bigint, value: {
      readonly compactionId: string;
      readonly state: CompactionState;
      readonly reason: string;
      readonly automatic: boolean;
      readonly boundaryId?: string;
      readonly tokensBefore?: bigint;
      readonly tokensAfter?: bigint;
      readonly willRetry?: boolean;
    }): void => {
      const event = create(EventSchema, {
        eventId,
        cursor: { generation: 4n, sequence },
        identity: { sessionId: "session-1" },
        payload: { kind: { case: "compactionChanged", value } }
      });
      const projected = projectSnapshotEvent(raw, snapshot, event);
      raw = projected.rawSnapshot;
      snapshot = projected.snapshot;
    };

    apply("compact-1:start", 1n, { compactionId: "compact-1", state: CompactionState.STARTED, reason: "threshold", automatic: true, tokensBefore: 12_345n });
    expect(snapshot.timelineBySession.get("session-1")).toEqual([
      expect.objectContaining({
        id: "compact-1:start",
        sequence: 1n,
        compaction: expect.objectContaining({ id: "compact-1", state: "started", reason: "threshold", automatic: true })
      })
    ]);
    expect(snapshot.timelineBySession.get("session-1")?.[0]?.title).toBeUndefined();

    apply("compact-1:end", 2n, { compactionId: "compact-1", state: CompactionState.COMPLETED, reason: "threshold", automatic: true, boundaryId: "entry-7", tokensBefore: 12_345n, tokensAfter: 2_345n, willRetry: false });
    expect(snapshot.timelineBySession.get("session-1")).toEqual([
      expect.objectContaining({
        id: "compact-1:start",
        sequence: 1n,
        compaction: { id: "compact-1", state: "completed", reason: "threshold", automatic: true, boundaryId: "entry-7", tokensBefore: 12_345, tokensAfter: 2_345, willRetry: false }
      })
    ]);
    expect(snapshot.timelineBySession.get("session-1")?.[0]?.text).toBeUndefined();

    apply("compact-2:start", 3n, { compactionId: "compact-2", state: CompactionState.STARTED, reason: "manual", automatic: false });
    apply("compact-2:end", 4n, { compactionId: "compact-2", state: CompactionState.ABORTED, reason: "manual", automatic: false, willRetry: false });
    const timeline = snapshot.timelineBySession.get("session-1") ?? [];
    expect(timeline).toHaveLength(2);
    expect(timeline[1]).toMatchObject({
      id: "compact-2:start",
      sequence: 3n,
      compaction: { id: "compact-2", state: "aborted", reason: "manual", automatic: false, willRetry: false }
    });
    expect(timeline[1]?.title).toBeUndefined();
    expect(timeline[1]?.text).toBeUndefined();

    apply("compact-3:start", 5n, { compactionId: "compact-3", state: CompactionState.STARTED, reason: "overflow", automatic: true, tokensBefore: 40_000n });
    apply("compact-3:end", 6n, { compactionId: "compact-3", state: CompactionState.COMPLETED, reason: "", automatic: false, tokensAfter: 8_000n });
    expect(snapshot.timelineBySession.get("session-1")?.[2]?.compaction).toEqual({
      id: "compact-3",
      state: "completed",
      reason: "overflow",
      automatic: true,
      tokensBefore: 40_000,
      tokensAfter: 8_000
    });
  });

  it("keeps a native manual compaction offer and its withdrawal local to the original session", () => {
    const project = (manualCompaction: boolean) => mapSnapshot(create(SnapshotSchema, {
      sessions: ["original", "unrelated"].map(sessionId => ({
        sessionId, backendId: "engine", targetId: "target", location: serviceNodeLocation, state: SessionState.IDLE,
        contextState: { manualCompaction: sessionId === "original" && manualCompaction }
      }))
    })).sessions.map(session => session.manualCompaction);
    expect(project(true)).toEqual([true, false]);
    expect(project(false)).toEqual([false, false]);
  });

  it("projects compacting only from the Backend-neutral Session context state", () => {
    const project = (compacting: boolean | undefined) => mapSnapshot(create(SnapshotSchema, {
      sessions: [{
        sessionId: "session-1",
        backendId: "backend-1",
        targetId: "target-1",
        location: serviceNodeLocation,
        state: SessionState.IDLE,
        ...(compacting === undefined ? {} : { contextState: { compacting } })
      }],
      // Namespaced detail cannot affect the shared Session projection.
      pi: { sessions: [{
        backendId: "backend-1",
        targetId: "target-1",
        productSessionId: "session-1",
        sessionState: { compacting: true }
      }] }
    })).sessions[0]?.compacting;

    expect(project(false)).toBe(false);
    expect(project(true)).toBe(true);
    expect(project(undefined)).toBeUndefined();
  });

  it("overlays typed lifecycle events without rewriting namespaced Backend detail", () => {
    const raw = create(SnapshotSchema, {
      generation: 4n,
      resumeCursor: { generation: 4n, sequence: 0n },
      sessions: [{
        sessionId: "session-1",
        backendId: "backend-1",
        targetId: "target-1",
        location: serviceNodeLocation,
        state: SessionState.IDLE,
        contextState: { compacting: false }
      }],
      pi: { sessions: [{
        backendId: "backend-1",
        targetId: "target-1",
        productSessionId: "session-1",
        sessionState: { compacting: false }
      }] }
    });
    const started = create(EventSchema, {
      eventId: "compact:start",
      cursor: { generation: 4n, sequence: 1n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "compactionChanged", value: { compactionId: "compact-1", state: CompactionState.STARTED, reason: "manual" } } }
    });
    const projection = projectSnapshotEvent(raw, mapSnapshot(raw), started);
    expect(projection.snapshot.sessions[0]?.compacting).toBe(true);
    expect(projection.rawSnapshot.pi?.sessions[0]?.sessionState?.compacting).toBe(false);

    const completed = create(EventSchema, {
      eventId: "compact:end",
      cursor: { generation: 4n, sequence: 2n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "compactionChanged", value: { compactionId: "compact-1", state: CompactionState.COMPLETED } } }
    });
    const terminal = projectSnapshotEvent(projection.rawSnapshot, projection.snapshot, completed);
    expect(terminal.snapshot.sessions[0]?.compacting).toBe(false);
    expect(terminal.rawSnapshot.pi?.sessions[0]?.sessionState?.compacting).toBe(false);
  });

  it("projects typed historical image and file input as authenticated blob attachments", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const event = create(EventSchema, {
      eventId: "message-event",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-1" },
      payload: { kind: { case: "messageStarted", value: { messageId: "message-1", role: MessageRole.USER, userInput: { parts: [
        { content: { case: "text", value: "Inspect these" } },
        { content: { case: "image", value: { altText: "diagram", blob: { blobId: "blob-image", fileName: "diagram.png", mediaType: "image/png", byteSize: 120n } } } },
        { content: { case: "file", value: { blobId: "blob-file", fileName: "notes.txt", mediaType: "text/plain", byteSize: 42n } } }
      ] } } } }
    });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("session-1")?.[0];
    expect(projected).toMatchObject({ kind: "user", runId: "run-1", text: "Inspect these", attachments: [
      { blobId: "blob-image", kind: "image", title: "diagram", byteSize: 120 },
      { blobId: "blob-file", kind: "file", fileName: "notes.txt", byteSize: 42 }
    ] });
  });

  it("keeps accepted mention identities and repeated occurrences independent of labels and native echo", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const input = { parts: [
      { content: { case: "text" as const, value: "@same @same @same" } },
      { content: { case: "workspaceMention" as const, value: { workspaceId: "workspace", relativePath: "src/main.ts", displayText: "same", lineRange: { startLine: 2, endLine: 3 } } } },
      { content: { case: "image" as const, value: { blob: { blobId: "image", fileName: "image.png", mediaType: "image/png" } } } },
      { content: { case: "resourceMention" as const, value: {
        resourceId: "resource", displayText: "same", discoveredRevision: "revision-one", resourceVersion: 7n, runtimeGeneration: 3n
      } } },
      { content: { case: "artifactMention" as const, value: { sourceSessionId: "artifact-source", artifactId: "artifact", displayText: "same" } } },
      { content: { case: "sessionMention" as const, value: { sessionId: "earlier", displayText: "same" } } }
    ], mentionRanges: [{ start: 0, end: 5, mentionIndex: 2 }, { start: 6, end: 11, mentionIndex: 0 }, { start: 12, end: 17, mentionIndex: 2 }] };
    const started = create(EventSchema, { eventId: "receipt", cursor: { generation: 1n, sequence: 1n }, identity: { sessionId: "s" }, payload: { kind: { case: "messageStarted", value: {
      messageId: "m", role: MessageRole.USER, userInputAccepted: true, userInput: input
    } } } });
    const accepted = projectSnapshotEvent(raw, mapSnapshot(raw), started);
    const row = accepted.snapshot.timelineBySession.get("s")?.[0];
    expect(row).toMatchObject({ text: "@same @same @same", userInputAccepted: true, mentionRanges: input.mentionRanges, inputMentions: [
      { kind: "workspace", workspaceId: "workspace", relativePath: "src/main.ts", displayText: "same", directory: false, lineRange: { startLine: 2, endLine: 3 } },
      { kind: "resource", resourceId: "resource", displayText: "same", discoveredRevision: "revision-one", resourceVersion: "7", runtimeGeneration: 3 },
      { kind: "artifact", sourceSessionId: "artifact-source", artifactId: "artifact", displayText: "same" },
      { kind: "session", sessionId: "earlier", displayText: "same" }
    ] });
    const completed = create(EventSchema, { eventId: "echo", cursor: { generation: 1n, sequence: 2n }, identity: { sessionId: "s" }, payload: { kind: { case: "messageCompleted", value: {
      messageId: "m", role: MessageRole.USER, blocks: [{ content: { case: "text", value: "Native enriched prompt" } }]
    } } } });
    expect(projectSnapshotEvent(accepted.rawSnapshot, accepted.snapshot, completed).snapshot.timelineBySession.get("s")?.[0]).toMatchObject({
      text: row?.text, inputMentions: row?.inputMentions, mentionRanges: row?.mentionRanges, attachments: row?.attachments
    });
    const unowned = create(EventSchema, { eventId: "unowned", identity: { sessionId: "s" }, cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageStarted", value: { messageId: "m", role: MessageRole.USER, userInput: input } } } });
    expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), unowned)).toThrow("without an accepted receipt");
    const invalid = create(EventSchema, { eventId: "invalid", identity: { sessionId: "s" }, cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageStarted", value: { messageId: "m", role: MessageRole.USER, userInputAccepted: true, userInput: { ...input, mentionRanges: [{ start: 0, end: 5, mentionIndex: 4 }] } } } } });
    expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), invalid)).toThrow("invalid mention occurrence metadata");
    const oldResourceShape = create(EventSchema, { eventId: "old-resource", identity: { sessionId: "s" }, cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageStarted", value: {
      messageId: "m", role: MessageRole.USER, userInputAccepted: true, userInput: { ...input, parts: input.parts.map((part) => part.content.case === "resourceMention"
        ? { content: { case: "resourceMention" as const, value: { resourceId: "resource", displayText: "same" } } }
        : part) }
    } } } });
    expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), oldResourceShape)).toThrow("exact runtime identity");

    const oldArtifactShape = create(EventSchema, { eventId: "old-artifact", identity: { sessionId: "s" }, cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageStarted", value: {
      messageId: "m", role: MessageRole.USER, userInputAccepted: true, userInput: { ...input, parts: input.parts.map((part) => part.content.case === "artifactMention"
        ? { content: { case: "artifactMention" as const, value: { artifactId: "artifact", displayText: "same" } } }
        : part) }
    } } } });
    expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), oldArtifactShape)).toThrow("original task and object identity");

    const splitText = create(EventSchema, { eventId: "split", identity: { sessionId: "split" }, cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageStarted", value: {
      messageId: "split", role: MessageRole.USER, userInputAccepted: true, userInput: { parts: [
        { content: { case: "text", value: "@sa" } },
        { content: { case: "text", value: "me" } },
        { content: { case: "artifactMention", value: { sourceSessionId: "artifact-source", artifactId: "artifact-split", displayText: "same" } } }
      ], mentionRanges: [{ start: 0, end: 5, mentionIndex: 0 }] }
    } } } });
    expect(projectSnapshotEvent(raw, mapSnapshot(raw), splitText).snapshot.timelineBySession.get("split")?.[0]).toMatchObject({
      text: "@same",
      mentionRanges: [{ start: 0, end: 5, mentionIndex: 0 }],
      inputMentions: [{ kind: "artifact", sourceSessionId: "artifact-source", artifactId: "artifact-split" }]
    });
  });

  it("projects quote and paste metadata only from canonical accepted user input", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const markedText = "> <!-- joko-selection-quote -->\n> selected\n\nreply";
    const encoded = create(EventSchema, {
      eventId: "encoded-quote-event",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-1" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "encoded-user-message",
        role: MessageRole.USER,
        userInput: {
          parts: [{ content: { case: "text", value: markedText } }],
          quotesEncoded: true,
          pastedTextRanges: [{ start: 44, end: 49, display: "Pasted text (1 line)" }]
        },
        userInputAccepted: true
      } } }
    });
    const encodedProjection = projectSnapshotEvent(raw, mapSnapshot(raw), encoded).snapshot;
    expect(encodedProjection.timelineBySession.get("session-1")?.[0]).toMatchObject({
      kind: "user",
      text: markedText,
      quotesEncoded: true,
      pastedTextRanges: [{ start: 44, end: 49, display: "Pasted text (1 line)" }]
    });

    const typed = create(EventSchema, {
      eventId: "typed-marker-event",
      cursor: { generation: 1n, sequence: 2n },
      identity: { sessionId: "session-2", runId: "run-2" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "typed-user-message",
        role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: markedText } }] }
      } } }
    });
    const typedProjection = projectSnapshotEvent(raw, mapSnapshot(raw), typed).snapshot;
    expect(typedProjection.timelineBySession.get("session-2")?.[0]).toMatchObject({ kind: "user", text: markedText });
    expect(typedProjection.timelineBySession.get("session-2")?.[0]).not.toHaveProperty("quotesEncoded");

    const malformed = create(EventSchema, {
      eventId: "malformed-paste-event",
      cursor: { generation: 1n, sequence: 3n },
      identity: { sessionId: "session-3", runId: "run-3" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "malformed-user-message",
        role: MessageRole.USER,
        userInputAccepted: true,
        userInput: {
          parts: [{ content: { case: "text", value: "short" } }],
          pastedTextRanges: [{ start: 0, end: 8, display: "outside" }]
        }
      } } }
    });
    expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), malformed)).toThrow("invalid pasted-text metadata");
  });

  it("projects a continuation marker and folds recovery lifecycle updates into one activity row", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const waiting = create(EventSchema, {
      eventId: "runtime-recovery-waiting",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-source" },
      payload: { kind: { case: "runtimeRecoveryChanged", value: {
        recoveryId: "recovery-1",
        sourceRunId: "run-source",
        state: RuntimeRecoveryState.WAITING,
        attempt: 2,
        maximumAttempts: 5,
        sessionTotal: 4,
        delayMs: 6_000,
        error: {
          code: "UPSTREAM_OVERLOAD",
          message: "Stream disconnected.",
          phase: "stream",
          severity: ErrorSeverity.RETRYABLE,
          retryable: true
        }
      } } }
    });
    const projectedWaiting = projectSnapshotEvent(raw, mapSnapshot(raw), waiting);
    expect(projectedWaiting.snapshot.timelineBySession.get("session-1")?.[0]).toMatchObject({
      kind: "runtimeRecovery",
      runtimeRecovery: {
        id: "recovery-1",
        sourceRunId: "run-source",
        state: "waiting",
        attempt: 2,
        maximumAttempts: 5,
        sessionTotal: 4,
        delayMs: 6_000
      }
    });

    const prompt = create(EventSchema, {
      eventId: "runtime-recovery-prompt",
      cursor: { generation: 1n, sequence: 2n },
      identity: { sessionId: "session-1", runId: "run-continuation" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "message-continuation",
        role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: "Continue" } }] },
        automaticContinuation: true,
        runtimeRecoveryId: "recovery-1"
      } } }
    });
    const projectedPrompt = projectSnapshotEvent(projectedWaiting.rawSnapshot, projectedWaiting.snapshot, prompt);
    expect(projectedPrompt.snapshot.timelineBySession.get("session-1")?.find((item) => item.id === "message-continuation"))
      .toMatchObject({ automaticContinuation: { recoveryId: "recovery-1" } });

    const objectivePrompt = create(EventSchema, {
      eventId: "objective-prompt",
      cursor: { generation: 1n, sequence: 3n },
      identity: { sessionId: "session-1", runId: "run-objective" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "message-objective-continuation",
        role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: "Internal objective directive" } }] },
        objectiveContinuation: { ownerGeneration: 7n, turn: 2 }
      } } }
    });
    const projectedObjectivePrompt = projectSnapshotEvent(projectedPrompt.rawSnapshot, projectedPrompt.snapshot, objectivePrompt);
    expect(projectedObjectivePrompt.snapshot.timelineBySession.get("session-1")?.find((item) => item.id === "message-objective-continuation"))
      .toMatchObject({ objectiveContinuation: { ownerGeneration: 7n, turn: 2 } });

    const commandPrompt = create(EventSchema, {
      eventId: "command-completion", cursor: { generation: 1n, sequence: 4n },
      identity: { sessionId: "session-1", runId: "command-run" },
      payload: { kind: { case: "messageStarted", value: { messageId: "command-notice", role: MessageRole.USER,
        userInputAccepted: true, backgroundCommandContinuation: true,
        userInput: { parts: [{ content: { case: "text", value: "Command exited" } }] } } } }
    });
    const projectedCommand = projectSnapshotEvent(projectedObjectivePrompt.rawSnapshot, projectedObjectivePrompt.snapshot, commandPrompt);
    expect(projectedCommand.snapshot.timelineBySession.get("session-1")?.find(item => item.id === "command-notice"))
      .toMatchObject({ backgroundCommandContinuation: true });

    const succeeded = create(EventSchema, {
      eventId: "runtime-recovery-succeeded",
      cursor: { generation: 1n, sequence: 3n },
      identity: { sessionId: "session-1", runId: "run-continuation" },
      payload: { kind: { case: "runtimeRecoveryChanged", value: {
        recoveryId: "recovery-1",
        sourceRunId: "run-source",
        continuationRunId: "run-continuation",
        state: RuntimeRecoveryState.SUCCEEDED,
        attempt: 2,
        maximumAttempts: 5,
        sessionTotal: 4,
        error: {
          code: "UPSTREAM_OVERLOAD",
          message: "Stream disconnected.",
          phase: "stream",
          severity: ErrorSeverity.RETRYABLE,
          retryable: true
        }
      } } }
    });
    const projectedSucceeded = projectSnapshotEvent(projectedPrompt.rawSnapshot, projectedPrompt.snapshot, succeeded).snapshot;
    const recoveryRows = projectedSucceeded.timelineBySession.get("session-1")
      ?.filter((item) => item.runtimeRecovery?.id === "recovery-1");
    expect(recoveryRows).toHaveLength(1);
    expect(recoveryRows?.[0]?.runtimeRecovery).toMatchObject({
      state: "succeeded",
      continuationRunId: "run-continuation"
    });
  });

  it("projects strict Objective lifecycle events into dedicated Timeline rows", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const started = create(EventSchema, {
      eventId: "objective-started",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "objectiveLifecycle", value: {
        action: ObjectiveLifecycleAction.STARTED,
        status: ObjectiveStatus.ACTIVE,
        ownerGeneration: 4n,
        turnsUsed: 0,
        objectiveText: "Ship the complete feature",
        tokensUsed: 0n,
        elapsedMs: 0n
      } } }
    });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), started);
    expect(projected.snapshot.timelineBySession.get("session-1")?.[0]).toMatchObject({
      kind: "objective",
      objectiveLifecycle: {
        action: "started",
        status: "active",
        ownerGeneration: 4n,
        turnsUsed: 0,
        tokensUsed: 0,
        elapsedMs: 0,
        objectiveText: "Ship the complete feature"
      }
    });

    const invalid = create(EventSchema, {
      eventId: "objective-invalid",
      cursor: { generation: 1n, sequence: 2n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "objectiveLifecycle", value: {
        action: ObjectiveLifecycleAction.COMPLETED,
        status: ObjectiveStatus.ACTIVE,
        ownerGeneration: 4n,
        turnsUsed: 2,
        tokensUsed: 1_000n,
        elapsedMs: 30_000n
      } } }
    });
    expect(() => projectSnapshotEvent(projected.rawSnapshot, projected.snapshot, invalid))
      .toThrow("invalid Objective lifecycle event");
  });

  it.each([
    [ObjectiveStatus.ACTIVE, "active"],
    [ObjectiveStatus.PAUSED, "paused"],
    [ObjectiveStatus.BLOCKED, "blocked"],
    [ObjectiveStatus.COMPLETE, "complete"],
    [ObjectiveStatus.BUDGET_LIMITED, "budgetLimited"],
    [ObjectiveStatus.USAGE_LIMITED, "usageLimited"],
    [ObjectiveStatus.DISPATCH_UNKNOWN, "dispatchUnknown"]
  ] as const)("accepts replaced Objective lifecycle status %s", (status, expectedStatus) => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const event = create(EventSchema, {
      eventId: `objective-replaced-${expectedStatus}`,
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "objectiveLifecycle", value: {
        action: ObjectiveLifecycleAction.REPLACED,
        status,
        ownerGeneration: 5n,
        turnsUsed: 2,
        objectiveText: "Ship the replacement",
        tokensUsed: 1_000n,
        elapsedMs: 30_000n
      } } }
    });

    expect(projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("session-1")?.[0])
      .toMatchObject({
        kind: "objective",
        objectiveLifecycle: {
          action: "replaced",
          status: expectedStatus,
          objectiveText: "Ship the replacement"
        }
      });
  });

  it("rejects a replaced Objective lifecycle event without a status", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const event = create(EventSchema, {
      eventId: "objective-replaced-without-status",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1" },
      payload: { kind: { case: "objectiveLifecycle", value: {
        action: ObjectiveLifecycleAction.REPLACED,
        status: ObjectiveStatus.UNSPECIFIED,
        ownerGeneration: 5n,
        turnsUsed: 2,
        objectiveText: "Ship the replacement",
        tokensUsed: 1_000n,
        elapsedMs: 30_000n
      } } }
    });

    expect(() => projectSnapshotEvent(raw, mapSnapshot(raw), event))
      .toThrow("invalid Objective lifecycle event");
  });

  it("projects only typed scheduler origin metadata onto user timeline rows", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const event = create(EventSchema, {
      eventId: "scheduled-message-event",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-1" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "scheduled-message",
        role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: "Inspect nightly" } }] },
        inputDelivery: MessageInputDelivery.SCHEDULER,
        automationOrigin: { scheduleId: "schedule-1", scheduleName: "Nightly", runId: "run-1" }
      } } }
    });

    expect(projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot.timelineBySession.get("session-1")?.[0]).toMatchObject({
      kind: "user",
      inputDelivery: "scheduler",
      automationOrigin: { kind: "scheduler", scheduleId: "schedule-1", scheduleName: "Nightly", runId: "run-1" }
    });
  });

  it("maps explicit continuation delivery while leaving untyped imported history unspecified", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const steer = create(EventSchema, {
      eventId: "steer-message-event",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", runId: "run-steer" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "steer-message",
        role: MessageRole.USER,
        inputDelivery: MessageInputDelivery.STEER,
        userInput: { parts: [{ content: { case: "text", value: "redirect" } }] }
      } } }
    });
    const imported = create(EventSchema, {
      eventId: "imported-message-event",
      cursor: { generation: 1n, sequence: 2n },
      identity: { sessionId: "session-2", runId: "run-imported" },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "imported-message",
        role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: "imported" } }] }
      } } }
    });

    expect(projectSnapshotEvent(raw, mapSnapshot(raw), steer).snapshot.timelineBySession.get("session-1")?.[0])
      .toMatchObject({ kind: "user", inputDelivery: "steer" });
    expect(projectSnapshotEvent(raw, mapSnapshot(raw), imported).snapshot.timelineBySession.get("session-2")?.[0])
      .not.toHaveProperty("inputDelivery");
  });

  it("refreshes observer views from authority when a native marker changes or clears the active prefix", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const event = create(EventSchema, { eventId: "branch-marker", cursor: { generation: 1n, sequence: 1n }, identity: { sessionId: "session-1" }, payload: { kind: { case: "nativeSessionChanged", value: { productSessionId: "session-1", opaqueNativeReference: "native-ref" } } } });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), event);
    expect(projected.refresh).toBe("authoritative");
    expect(projected.snapshot.timelineNativeMarkerBySession?.get("session-1"))
      .toBe(JSON.stringify(["1", "1", "0", "branch-marker"]));
    const reset = create(EventSchema, { eventId: "reset", cursor: { generation: 1n, sequence: 2n }, identity: { sessionId: "session-1" },
      payload: { kind: { case: "sessionReset", value: { productSessionId: "session-1" } } } });
    expect(projectSnapshotEvent(projected.rawSnapshot, projected.snapshot, reset).snapshot.timelineNativeMarkerBySession?.has("session-1")).toBe(false);
  });

  it("keeps the live Pi answer visible once until its native history marker publishes the branch", () => {
    const identity = { backendId: "pi", targetId: "work", sessionId: "session-1", runId: "run", attemptId: "attempt", generation: 1n };
    const live = create(EventSchema, { eventId: "live-answer", identity, cursor: { generation: 1n, sequence: 1n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "live-answer", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Original answer" } }] } } } });
    const pi = { payload: { case: "messageLifecycle" as const, value: { role: "assistant", nativeMessageId: "entry", nativeEntryId: "entry" } } };
    const delta = create(EventSchema, { eventId: "native-text", identity: { ...identity, trace: { traceId: "native-history:native-text" } },
      cursor: { generation: 1n, sequence: 2n }, pi, payload: { kind: { case: "textDelta", value: { messageId: "entry", delta: "Original answer" } } } });
    const complete = create(EventSchema, { eventId: "native-complete", identity: { ...identity, trace: { traceId: "native-history:native-complete" } },
      cursor: { generation: 1n, sequence: 3n }, pi, payload: { kind: { case: "messageCompleted", value: { messageId: "entry", role: MessageRole.ASSISTANT,
        nativeIdentity: { entryId: "entry" }, blocks: [{ content: { case: "text", value: "Original answer" } }] } } } });
    let raw = create(SnapshotSchema, { generation: 1n, timeline: [live] }), view = mapSnapshot(raw);
    for (const event of [delta, complete]) {
      ({ rawSnapshot: raw, snapshot: view } = projectSnapshotEvent(raw, view, event));
      expect(view.timelineBySession.get("session-1")?.map(item => item.id)).toEqual(["live-answer"]);
      expect(raw.resumeCursor?.sequence).toBe(event.cursor!.sequence);
    }
    const marker = create(EventSchema, { eventId: "native-leaf", identity, cursor: { generation: 1n, sequence: 4n },
      payload: { kind: { case: "nativeSessionChanged", value: { productSessionId: "session-1", opaqueNativeReference: "pi-session" } } } });
    expect(projectSnapshotEvent(raw, view, marker).refresh).toBe("authoritative");
    const canonical = mapSnapshot(create(SnapshotSchema, { timeline: [delta, complete] }));
    expect(canonical.timelineBySession.get("session-1")).toMatchObject([{ id: "entry", text: "Original answer", streaming: false }]);
  });

  it("retains a sampling-interrupted native item independently of later replies and clears it only on its own completion", () => {
    const identity = { backendId: "codex-instance", targetId: "project", sessionId: "session-1", runId: "run", attemptId: "attempt", generation: 7n };
    const delta = create(EventSchema, { eventId: "native-A-delta", identity, cursor: { generation: 14n, sequence: 1n },
      payload: { kind: { case: "textDelta", value: { messageId: "native-item-A", delta: "Received partial text." } } } });
    const payload = create(EventPayloadSchema, { kind: { case: "statusStream", value: {
      statusId: "codex_sampling_interrupted:native-item-A", terminal: true, label: "Response interrupted" } } });
    const marker = create(EventSchema, { eventId: "native-A-interrupted", identity, cursor: { generation: 14n, sequence: 2n }, payload });
    const raw = create(SnapshotSchema, { generation: 14n, resumeCursor: { generation: 14n, sequence: 1n }, timeline: [delta] });
    for (const changed of [{ runId: "other" }, { attemptId: "other" }, { generation: 8n }]) {
      const stale = create(EventSchema, { eventId: marker.eventId, identity: { ...identity, ...changed }, cursor: marker.cursor, payload });
      const items = projectSnapshotEvent(raw, mapSnapshot(raw), stale).snapshot.timelineBySession.get("session-1");
      expect(items).toMatchObject([{ id: "native-item-A", streaming: true }]);
      expect(items?.[0]?.samplingInterrupted).toBeUndefined();
    }
    const otherService = create(SnapshotSchema, { generation: 15n, resumeCursor: { generation: 15n, sequence: 1n }, timeline: [delta] });
    const later = create(EventSchema, { eventId: marker.eventId, identity, cursor: { generation: 15n, sequence: 2n }, payload });
    expect(projectSnapshotEvent(otherService, mapSnapshot(otherService), later).snapshot.timelineBySession.get("session-1")?.[0]?.streaming).toBe(true);
    const interrupted = projectSnapshotEvent(raw, mapSnapshot(raw), marker);
    const partial = interrupted.snapshot.timelineBySession.get("session-1")?.[0];
    expect(partial).toMatchObject({ id: "native-item-A", text: "Received partial text.", streaming: false,
      samplingInterrupted: true, sourceEventId: delta.eventId });
    expect(partial?.completionCursor).toBeUndefined(); expect(partial?.nativeEntryId).toBeUndefined();
    expect(mapSnapshot(interrupted.rawSnapshot).timelineBySession.get("session-1"))
      .toEqual(interrupted.snapshot.timelineBySession.get("session-1"));
    const residual = create(EventSchema, { eventId: "residual-A", identity, cursor: { generation: 14n, sequence: 3n },
      payload: { kind: { case: "textDelta", value: { messageId: "native-item-A", delta: " Late received bytes." } } } });
    expect(projectSnapshotEvent(interrupted.rawSnapshot, interrupted.snapshot, residual).snapshot.timelineBySession.get("session-1")?.[0])
      .toMatchObject({ samplingInterrupted: true, streaming: false, text: "Received partial text. Late received bytes." });
    const complete = (id: string, sequence: bigint) => create(EventSchema, { eventId: `${id}-complete`, identity,
      cursor: { generation: 14n, sequence }, payload: { kind: { case: "messageCompleted", value: {
        messageId: id, role: MessageRole.ASSISTANT, nativeIdentity: { entryId: id }, blocks: [{ content: { case: "text", value: `Full ${id}.` } }] } } } });
    const withB = projectSnapshotEvent(interrupted.rawSnapshot, interrupted.snapshot, complete("native-item-B", 4n));
    expect(withB.snapshot.timelineBySession.get("session-1")?.[0]).toEqual(partial);
    expect(withB.snapshot.timelineBySession.get("session-1")).toHaveLength(2);
    const authoritativeA = projectSnapshotEvent(withB.rawSnapshot, withB.snapshot, complete("native-item-A", 5n));
    const finalA = authoritativeA.snapshot.timelineBySession.get("session-1")?.find(item => item.id === "native-item-A");
    expect(finalA).toMatchObject({ text: "Full native-item-A.", streaming: false, nativeEntryId: "native-item-A" });
    expect(finalA?.samplingInterrupted).toBeUndefined();
    const repeated = create(EventSchema, { eventId: "repeated-marker", identity, cursor: { generation: 14n, sequence: 6n }, payload });
    expect(projectSnapshotEvent(authoritativeA.rawSnapshot, authoritativeA.snapshot, repeated).snapshot.timelineBySession.get("session-1"))
      .toEqual(authoritativeA.snapshot.timelineBySession.get("session-1"));
  });

  it.each(["runDone", "runAborted", "terminalError"] as const)("ends received native text on its exact %s without inventing a message completion", terminalKind => {
    const identity = { backendId: "codex-instance", targetId: "project", sessionId: "session-1", runId: "run", attemptId: "attempt", generation: 7n };
    const delta = create(EventSchema, { eventId: "native-partial", identity, cursor: { generation: 14n, sequence: 1n },
      payload: { kind: { case: "textDelta", value: { messageId: "native-item-A", delta: "Received partial text." } } } });
    const payload = terminalKind === "runDone" ? create(EventPayloadSchema, { kind: { case: "runDone", value: { runId: "run" } } })
      : terminalKind === "runAborted" ? create(EventPayloadSchema, { kind: { case: "runAborted", value: { runId: "run", reason: "Stopped" } } })
        : create(EventPayloadSchema, { kind: { case: "terminalError", value: { error: { message: "The app-server exited." } } } });
    const terminal = create(EventSchema, { eventId: "terminal", identity, cursor: { generation: 14n, sequence: 2n }, payload });
    const raw = create(SnapshotSchema, { generation: 14n, resumeCursor: { generation: 14n, sequence: 1n }, timeline: [delta] });
    for (const changed of [{ runId: "other" }, { attemptId: "other" }, { generation: 8n }]) {
      const stale = create(EventSchema, { eventId: terminal.eventId, identity: { ...identity, ...changed }, cursor: terminal.cursor, payload });
      expect(projectSnapshotEvent(raw, mapSnapshot(raw), stale).snapshot.timelineBySession.get("session-1")?.[0])
        .toMatchObject({ id: "native-item-A", text: "Received partial text.", streaming: true });
    }
    const recoverable = create(EventSchema, { eventId: terminal.eventId, identity, cursor: terminal.cursor,
      payload: { kind: { case: "recoverableError", value: { error: { message: "Retrying" } } } } });
    expect(projectSnapshotEvent(raw, mapSnapshot(raw), recoverable).snapshot.timelineBySession.get("session-1")?.[0]?.streaming).toBe(true);
    const ended = projectSnapshotEvent(raw, mapSnapshot(raw), terminal);
    const item = ended.snapshot.timelineBySession.get("session-1")?.[0];
    expect(item).toMatchObject({ id: "native-item-A", text: "Received partial text.", streaming: false, sourceEventId: "native-partial" });
    expect(item?.completionCursor).toBeUndefined(); expect(item?.nativeEntryId).toBeUndefined();
    expect(mapSnapshot(ended.rawSnapshot).timelineBySession.get("session-1")).toEqual(ended.snapshot.timelineBySession.get("session-1"));
    const nextMessage = create(EventSchema, { eventId: "native-B-completed", identity, cursor: { generation: 14n, sequence: 3n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "native-item-B", role: MessageRole.ASSISTANT,
        nativeIdentity: { entryId: "native-item-B" }, blocks: [{ content: { case: "text", value: "Different native item." } }] } } } });
    expect(projectSnapshotEvent(ended.rawSnapshot, ended.snapshot, nextMessage).snapshot.timelineBySession.get("session-1")?.[0])
      .toEqual(item);
    const otherService = create(SnapshotSchema, { generation: 15n, resumeCursor: { generation: 15n, sequence: 1n }, timeline: raw.timeline });
    const laterTerminal = create(EventSchema, { eventId: terminal.eventId, identity, cursor: { generation: 15n, sequence: 2n }, payload });
    expect(projectSnapshotEvent(otherService, mapSnapshot(otherService), laterTerminal).snapshot.timelineBySession.get("session-1")?.[0]?.streaming).toBe(true);
  });

  it.each(["claude-block", "assistant-b324bbdc-36f8-4014-a181-76bee0e27d4e"])("preserves interrupted %s text and replaces only the completed attempt's live row", (prefix) => {
    const identity = { sessionId: "session-1", runId: "run", attemptId: "first", generation: 2n };
    const first = create(EventSchema, { eventId: "partial-1", identity, cursor: { generation: 1n, sequence: 1n },
      payload: { kind: { case: "textDelta", value: { messageId: `${prefix}-1-0`, delta: "First reply." } } } });
    const failed = create(EventSchema, { eventId: "failed", identity, cursor: { generation: 1n, sequence: 2n },
      payload: { kind: { case: "terminalError", value: { error: { message: "The stream ended." } } } } });
    const retry = { ...identity, attemptId: "second" };
    const next = create(EventSchema, { eventId: "partial-2", identity: retry, cursor: { generation: 1n, sequence: 3n },
      payload: { kind: { case: "textDelta", value: { messageId: `${prefix}-2-0`, delta: "Next reply" } } } });
    const final = create(EventSchema, { eventId: "final", identity: retry, cursor: { generation: 1n, sequence: 4n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "final", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Next reply finished." } }] } } } });
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 3n }, timeline: [first, failed, next] });
    const current = mapSnapshot(raw);
    expect(current.timelineBySession.get("session-1")?.filter(item => item.kind === "assistant")).toMatchObject([
      { text: "First reply.", streaming: false }, { text: "Next reply", streaming: true }
    ]);
    const projected = projectSnapshotEvent(raw, current, final);
    expect(projected.snapshot.timelineBySession.get("session-1")?.filter(item => item.kind === "assistant")).toMatchObject([
      { text: "First reply.", streaming: false }, { id: "final", text: "Next reply finished.", streaming: false }
    ]);
    expect(mapSnapshot(projected.rawSnapshot).timelineBySession.get("session-1"))
      .toEqual(projected.snapshot.timelineBySession.get("session-1"));
    const nextRun = { ...retry, runId: "next-run" };
    const nextDelta = create(EventSchema, { eventId: "next-run-delta", identity: nextRun, cursor: { generation: 1n, sequence: 5n },
      payload: { kind: { case: "textDelta", value: { messageId: `${prefix}-3-0`, delta: "Another turn." } } } });
    const nextFinal = create(EventSchema, { eventId: "next-run-final", identity: nextRun, cursor: { generation: 1n, sequence: 6n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "next-final", role: MessageRole.ASSISTANT,
        blocks: [{ content: { case: "text", value: "Another turn." } }] } } } });
    const streaming = projectSnapshotEvent(projected.rawSnapshot, projected.snapshot, nextDelta);
    const completed = projectSnapshotEvent(streaming.rawSnapshot, streaming.snapshot, nextFinal);
    expect(completed.snapshot.timelineBySession.get("session-1")?.filter(item => item.kind === "assistant")).toMatchObject([
      { text: "First reply.", streaming: false }, { id: "final", text: "Next reply finished.", streaming: false },
      { id: "next-final", text: "Another turn.", streaming: false }
    ]);
  });

  it("retires the original creator on a same-generation change and projects current group ownership", () => {
    const task = { sessionId: "child", backendId: "backend", targetId: "target", location: serviceNodeLocation,
      nativeBinding: { backendId: "backend", opaqueReference: "native", runtimeGeneration: 7n } };
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n },
      sessions: [{ ...task, listOrigin: { createdByTask: true, partnerId: "partner" } }] });
    expect(mapSnapshot(raw).sessions[0]?.listOrigin).toMatchObject({ createdByTask: true, partnerId: "partner" });
    for (const listOrigin of [{ createdByTask: true, groupAssistant: true, partnerRoutine: false }, undefined]) {
      const event = create(EventSchema, { eventId: "change", cursor: { generation: 1n, sequence: 1n },
        identity: { sessionId: task.sessionId, generation: 7n },
        payload: { kind: { case: "sessionChanged", value: { session: { ...task, listOrigin } } } } });
      const next = projectSnapshotEvent(raw, mapSnapshot(raw), event);
      expect(next.snapshot.sessions[0]?.listOrigin).toEqual(listOrigin);
      expect(mapSnapshot(next.rawSnapshot).sessions[0]?.listOrigin).toEqual(listOrigin);
    }
  });

  it("revokes history rewind on SessionChanged without changing the runtime generation", () => {
    const task = { sessionId: "session-1", backendId: "backend-1", targetId: "target-1", location: serviceNodeLocation,
      nativeBinding: { backendId: "backend-1", opaqueReference: "native", runtimeGeneration: 7n } };
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n },
      sessions: [{ ...task, historyRewindAllowed: true }] });
    expect(mapSnapshot(raw).sessions[0]).toMatchObject({ generation: 7n, historyRewindAllowed: true });
    for (const historyRewindAllowed of [false, undefined]) {
      const event = create(EventSchema, { eventId: "authority", cursor: { generation: 1n, sequence: 1n },
        identity: { sessionId: task.sessionId, generation: 7n },
        payload: { kind: { case: "sessionChanged", value: { session: { ...task, historyRewindAllowed } } } } });
      const next = projectSnapshotEvent(raw, mapSnapshot(raw), event);
      expect(next.snapshot.sessions[0]?.historyRewindAllowed).toBe(historyRewindAllowed);
      expect(mapSnapshot(next.rawSnapshot).sessions[0]?.historyRewindAllowed).toBe(historyRewindAllowed);
    }
  });

  it.each([["run", true], ["another", false]] as const)(
    "matches a durable accepted prompt to the original file run (%s)", (turnId, confirmed) => {
      const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
      const owner = { sessionId: "session-1", backendId: "backend", targetId: "target", runId: "run" };
      const prompt = create(EventSchema, { eventId: "prompt", identity: { ...owner, generation: 7n },
        cursor: { generation: 1n, sequence: 1n }, payload: { kind: { case: "messageStarted", value: {
          messageId: "user", role: MessageRole.USER, userInputAccepted: true, turnId,
          userInput: { parts: [{ content: { case: "text", value: "Hello" } }] }
        } } } });
      const row = projectSnapshotEvent(raw, mapSnapshot(raw), prompt).snapshot.timelineBySession.get("session-1")![0]!;
      expect(row.sourceRunOwner).toEqual({ ...owner, confirmed });
    });

  it.each(["original", "generation", "backendId", "targetId", "runId"] as const)(
    "binds the retained file checkpoint to matching prompt events (%s)", field => {
      const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
      const owner = { sessionId: "session-1", backendId: "backend", targetId: "target", runId: "run" };
      const identity = { ...owner, generation: 7n };
      const started = create(EventSchema, { eventId: "started", identity, cursor: { generation: 1n, sequence: 1n },
        payload: { kind: { case: "messageStarted", value: { messageId: "prompt", role: MessageRole.USER } } } });
      const first = projectSnapshotEvent(raw, mapSnapshot(raw), started);
      const completed = create(EventSchema, { eventId: "completed", cursor: { generation: 1n, sequence: 2n },
        identity: field === "original" ? identity : { ...identity, [field]: field === "generation" ? 8n : "different" },
        payload: { kind: { case: "messageCompleted", value: { messageId: "prompt", role: MessageRole.USER } } } });
      const row = projectSnapshotEvent(first.rawSnapshot, first.snapshot, completed).snapshot.timelineBySession.get("session-1")![0]!;
      expect(row.sourceEventId).toBe("completed");
      expect(row.sourceRunOwner).toEqual(field === "original" ? { ...owner, confirmed: true } : undefined);
    });

  it("retains exact opaque message entry boundaries from the Backend-neutral event payload", () => {
    const raw = create(SnapshotSchema, { generation: 1n, resumeCursor: { generation: 1n, sequence: 0n } });
    const started = create(EventSchema, {
      eventId: "message-started",
      cursor: { generation: 1n, sequence: 1n },
      identity: { sessionId: "session-1", generation: 7n },
      payload: { kind: { case: "messageStarted", value: {
        messageId: "message-1",
        role: MessageRole.USER,
        userInput: { parts: [{ content: { case: "text", value: "Question" } }] },
        nativeIdentity: { entryId: "user-entry", parentEntryId: "parent-entry", rewindBefore: { kind: { case: "nativeEntryId", value: "parent-entry" } } }
      } } }
    });
    const projected = projectSnapshotEvent(raw, mapSnapshot(raw), started);
    expect(projected.snapshot.timelineBySession.get("session-1")?.[0]).toMatchObject({
      sourceSessionGeneration: 7n,
      nativeEntryId: "user-entry",
      nativeParentEntryId: "parent-entry",
      nativeRewindBefore: { kind: "native_entry", entryId: "parent-entry" }
    });

    const completed = create(EventSchema, {
      eventId: "message-completed",
      cursor: { generation: 1n, sequence: 2n },
      identity: { sessionId: "session-1", generation: 8n },
      payload: { kind: { case: "messageCompleted", value: {
        messageId: "message-1",
        role: MessageRole.USER,
        nativeIdentity: { entryId: "user-entry", parentEntryId: "parent-entry", rewindBefore: { kind: { case: "nativeEntryId", value: "parent-entry" } } }
      } } }
    });
    expect(projectSnapshotEvent(projected.rawSnapshot, projected.snapshot, completed).snapshot.timelineBySession.get("session-1")?.[0]).toMatchObject({
      sourceEventId: "message-completed",
      sourceSessionGeneration: 8n,
      nativeEntryId: "user-entry",
      nativeParentEntryId: "parent-entry",
      nativeRewindBefore: { kind: "native_entry", entryId: "parent-entry" },
      streaming: false
    });
  });
});

describe("provider and model projection", () => {
  const currentSettings = {
    auxiliaryText: { revision: { value: 0n }, runtimeRevision: "fixture:0" },
    agentResource: {},
    collaboration: {},
    gitSafety: { mode: GitSafetyMode.EXISTING_GIT },
    modelFavorites: { revision: { value: 0n } }
  } as const;

  it("accepts only exact Browser automation targets from settings snapshots", () => {
    const snapshotFor = (automationTarget: BrowserAutomationTarget) => create(SnapshotSchema, {
      settings: {
        ...currentSettings,
        browsers: [{ browserProviderId: "browser", automationTarget }]
      }
    });

    expect(mapSnapshot(snapshotFor(BrowserAutomationTarget.SIDEBAR)).settings.browsers[0]?.automationTarget).toBe("sidebar");
    expect(mapSnapshot(snapshotFor(BrowserAutomationTarget.EXTERNAL)).settings.browsers[0]?.automationTarget).toBe("external");
    expect(mapSnapshot(snapshotFor(BrowserAutomationTarget.USER_BROWSER)).settings.browsers[0]?.automationTarget).toBe("user-browser");
    expect(() => mapSnapshot(snapshotFor(BrowserAutomationTarget.UNSPECIFIED))).toThrow(/invalid Browser automation target/u);
    expect(() => mapSnapshot(snapshotFor(99 as BrowserAutomationTarget))).toThrow(/invalid Browser automation target/u);
  });

  it("preserves provider auth/rate state and complete BYOM model configuration", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [{ backendId: "backend-custom", providerId: "custom", displayName: "Custom", kind: ProviderKind.CUSTOM_ENDPOINT, apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES, authenticationState: AuthenticationState.AUTHENTICATED, endpointDisplay: "https://example.test/v1", supportsLogin: true, loginMethods: [ProviderLoginMethod.API_KEY], supportsLogout: true, supportsRefresh: true, capabilities: { schemaVersion: "joko.provider.v1", capabilities: [{ name: "provider.account_usage", support: CapabilitySupport.SUPPORTED }] }, accountUsage: { providerId: "custom", primaryWindow: { usedPercent: 42, windowMinutes: 300, resetAt: { seconds: 1_800_003_600n } }, secondaryWindow: { usedPercent: 75, windowMinutes: 10_080 }, limitReached: false, planType: "pro", credits: { hasCredits: true, unlimited: false, balance: "4.50", observedAt: { seconds: 1_800_000_000n } }, observedAt: { seconds: 1_800_000_000n } }, rateLimit: { limited: false, requestLimit: 100n, requestsRemaining: 77n, tokenLimit: 1_000n, tokensRemaining: 800n }, usage: { providerId: "custom", usage: { inputTokens: 12n, outputTokens: 8n, costMicros: 25_000n, currencyCode: "USD" }, estimated: true } }],
      models: [{ backendId: "backend-custom", key: { providerId: "custom", modelId: "model-a" }, displayName: "Model A", contextWindowTokens: 128_000n, maximumOutputTokens: 16_000n, inputModalities: [ModelInputModality.TEXT, ModelInputModality.IMAGE, ModelInputModality.FILE], outputModalities: [ModelOutputModality.TEXT], supportsFastMode: true, available: true, inputCostMicrosPerMillion: 10n, outputCostMicrosPerMillion: 20n, currencyCode: "USD", effortLevels: [{ effortId: "high", order: 1 }] }],
      settings: { ...currentSettings, providers: [{ providerId: "custom", displayName: "Custom", kind: ProviderKind.CUSTOM_ENDPOINT, enabled: true, version: { revision: { value: 3n } }, runtimes: [{ backendId: "backend-custom", credentialOrigin: "https://example.test", apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES, endpoint: "https://example.test/v1", authHeader: true, headers: [{ headerName: "X-Key", environmentName: "CUSTOM_KEY" }], models: [{ modelId: "model-a", displayName: "Model A", reasoning: true, inputModalities: [ModelInputModality.TEXT, ModelInputModality.IMAGE], contextWindowTokens: 128_000n, maximumOutputTokens: 16_000n, inputCostMicrosPerMillion: 10n, outputCostMicrosPerMillion: 20n, cacheReadCostMicrosPerMillion: 2n, cacheWriteCostMicrosPerMillion: 3n, thinkingLevels: [{ effortId: "high", nativeLevel: "xhigh" }], sampling: { temperature: 0.2, topP: 0.9, seed: 4n }, compatibility: { supportsDeveloperRole: true, supportsStrictTools: false, thinkingFormat: "openai" }, supportsFastMode: true, supportsTools: false }] }] }] }
    }));
    expect(snapshot.providers[0]).toMatchObject({ backendId: "backend-custom", authenticationState: "authenticated", supportsLogin: true, loginMethods: ["apiKey"], supportsLogout: true, supportsRefresh: true, capabilities: new Set(["provider.account_usage"]), accountUsage: { planType: "pro", limitReached: false, primaryWindow: { usedPercent: 42, windowMinutes: 300, resetAt: 1_800_003_600_000 }, secondaryWindow: { usedPercent: 75, windowMinutes: 10_080 }, credits: { hasCredits: true, unlimited: false, balance: "4.50", observedAt: 1_800_000_000_000 } }, rateLimit: { requestLimit: 100, requestsRemaining: 77 }, usage: { inputTokens: 12, outputTokens: 8, cost: 0.025, currency: "USD", estimated: true } });
    expect(snapshot.models[0]).toMatchObject({ backendId: "backend-custom", inputModalities: ["text", "image", "file"], outputModalities: ["text"], maximumOutputTokens: 16_000, inputCostMicrosPerMillion: 10, supportsFast: true });
    expect(snapshot.settings.providers[0]).toMatchObject({ revision: 3n, runtimes: [{ backendId: "backend-custom", credentialOrigin: "https://example.test", headers: [{ headerName: "X-Key", environmentName: "CUSTOM_KEY" }], models: [{ modelId: "model-a", reasoning: true, inputModalities: ["text", "image"], contextWindowTokens: 128_000, maximumOutputTokens: 16_000, thinkingLevels: [{ effortId: "high", nativeLevel: "xhigh" }], sampling: { temperature: 0.2, topP: 0.9, seed: 4 }, compatibilityOptions: { supportsDeveloperRole: true, supportsStrictTools: false, thinkingFormat: "openai" }, supportsFastMode: true, supportsTools: false }] }] });
  });

  it("keeps native quota buckets, model windows and reset credits through the generated snapshot", () => {
    const wire = create(SnapshotSchema, { providers: [{
      backendId: "backend-native", providerId: "native-provider", displayName: "Native provider",
      accountUsage: { providerId: "native-provider", observedAt: { seconds: 1_800_000_000n },
        buckets: [{ id: "metered", displayName: "Metered", primaryWindow: { usedPercent: 20, windowMinutes: 300 } }],
        modelWindows: [{ modelId: "scoped-model", displayName: "Scoped model", window: { usedPercent: 40, windowMinutes: 10_080, severity: "warning" } }],
        resetCredits: { availableCount: 3, earliestExpiryAt: { seconds: 1_800_001_000n } },
        extraUsage: { enabled: false, usedCredits: 0, monthlyLimit: 100 }
      }
    }], settings: currentSettings });
    const snapshot = mapSnapshot(fromBinary(SnapshotSchema, toBinary(SnapshotSchema, wire)));
    expect(snapshot.providers[0]?.accountUsage).toMatchObject({
      buckets: [{ id: "metered", displayName: "Metered", primaryWindow: { usedPercent: 20, windowMinutes: 300 } }],
      modelWindows: [{ modelId: "scoped-model", displayName: "Scoped model", window: { usedPercent: 40, windowMinutes: 10_080, severity: "warning" } }],
      resetCredits: { availableCount: 3, earliestExpiryAt: 1_800_001_000_000 },
      extraUsage: { enabled: false, usedCredits: 0, monthlyLimit: 100 }
    });
    expect(snapshot.providers[0]?.accountUsage?.primaryWindow).toBeUndefined();
  });

  it("projects subscription access and missing upstream pricing onto model rows", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [{
        backendId: "backend-subscription",
        providerId: "provider-subscription",
        displayName: "Subscription provider",
        kind: ProviderKind.SUBSCRIPTION,
        capabilities: {
          schemaVersion: "joko.provider.v1",
          capabilities: [{ name: "model.pricing", support: CapabilitySupport.UPSTREAM_MISSING }]
        }
      }],
      models: [{
        backendId: "backend-subscription",
        key: { providerId: "provider-subscription", modelId: "model-one" },
        displayName: "Model one",
        available: true
      }]
    }));

    expect(snapshot.models[0]).toMatchObject({
      providerAccessKind: "subscription",
      pricingKnown: false
    });
  });

  it("projects a restricted ACP default without persisting an extra disable or hiding the approved model", () => {
    const backendId = "plugin-acp-" + "1".repeat(32);
    const route = (modelId: string) => ({ backendId, key: { providerId: backendId, modelId }, displayName: modelId, available: true });
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [{ backendId, providerId: backendId, displayName: "Native plugin" }],
      models: [route("default"), route("beta"), route("alpha")],
      settings: { ...currentSettings, backends: [{ backendId, enabled: true,
        modelAccess: { disabledModels: [{ providerId: backendId, modelId: "beta" }] } }] }
    }));
    expect(snapshot.models.map(model => [model.modelId, model.routingEnabled])).toEqual([
      ["default", false], ["beta", false], ["alpha", true]
    ]);
    expect(snapshot.settings.backendSettings[0]?.modelAccess?.disabledModels).toEqual([{ providerId: backendId, modelId: "beta" }]);
  });

  it("projects Backend model access settings onto Provider and model routes", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [
        { backendId: "backend-access", providerId: "provider-disabled", displayName: "Disabled Provider" },
        { backendId: "backend-access", providerId: "provider-enabled", displayName: "Enabled Provider" }
      ],
      models: [
        { backendId: "backend-access", key: { providerId: "provider-disabled", modelId: "model-a" }, displayName: "Model A", available: true },
        { backendId: "backend-access", key: { providerId: "provider-enabled", modelId: "model-b" }, displayName: "Model B", available: true }
      ],
      settings: {
        ...currentSettings,
        backends: [{
          backendId: "backend-access",
          enabled: true,
          modelAccess: {
            disabledProviderIds: ["provider-disabled"],
            disabledModels: [{ providerId: "provider-enabled", modelId: "model-b" }]
          }
        }]
      }
    }));

    expect(snapshot.providers.map((provider) => [provider.id, provider.routingEnabled])).toEqual([
      ["provider-disabled", false],
      ["provider-enabled", true]
    ]);
    expect(snapshot.models.map((model) => [model.modelId, model.routingEnabled])).toEqual([
      ["model-a", false],
      ["model-b", false]
    ]);
  });

  it("keeps a disabled Provider configuration out of projected routing", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [{ backendId: "backend-access", providerId: "provider-disabled", displayName: "Disabled Provider", ownerManaged: true }],
      models: [{ backendId: "backend-access", key: { providerId: "provider-disabled", modelId: "model-a" }, displayName: "Model A", available: true }],
      settings: {
        ...currentSettings,
        providers: [{
          providerId: "provider-disabled",
          displayName: "Disabled Provider",
          kind: ProviderKind.CUSTOM_ENDPOINT,
          version: { revision: { value: 1n } },
          runtimes: [{ backendId: "backend-access", apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES }],
          enabled: false
        }]
      }
    }));

    expect(snapshot.providers[0]?.routingEnabled).toBe(false);
    expect(snapshot.models[0]?.routingEnabled).toBe(false);
  });

  it("keeps a disabled Provider configuration out of routing after a settings event", () => {
    const provider = {
      providerId: "provider-event",
      displayName: "Event Provider",
      kind: ProviderKind.CUSTOM_ENDPOINT,
      version: { revision: { value: 1n } },
      runtimes: [{ backendId: "backend-event", apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES }],
      enabled: true
    };
    const raw = create(SnapshotSchema, {
      generation: 1n,
      resumeCursor: { generation: 1n, sequence: 0n },
      providers: [{ backendId: "backend-event", providerId: provider.providerId, displayName: provider.displayName, ownerManaged: true }],
      models: [{ backendId: "backend-event", key: { providerId: provider.providerId, modelId: "model-event" }, displayName: "Event Model", available: true }],
      settings: { ...currentSettings, providers: [provider] }
    });
    const event = create(EventSchema, {
      eventId: "settings-provider-disabled",
      cursor: { generation: 1n, sequence: 1n },
      payload: { kind: { case: "settingsChanged", value: { settings: {
        ...currentSettings,
        providers: [{ ...provider, enabled: false, version: { revision: { value: 2n } } }]
      } } } }
    });

    const snapshot = projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot;

    expect(snapshot.providers[0]?.routingEnabled).toBe(false);
    expect(snapshot.models[0]?.routingEnabled).toBe(false);
  });

  it("keeps native routing enabled when a managed Provider with the same ID is disabled", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [
        { backendId: "backend-managed", providerId: "provider-shared", displayName: "Managed Provider", ownerManaged: true },
        { backendId: "backend-native", providerId: "provider-shared", displayName: "Native Provider", ownerManaged: false }
      ],
      models: [
        { backendId: "backend-managed", key: { providerId: "provider-shared", modelId: "managed-model" }, displayName: "Managed Model", available: true },
        { backendId: "backend-native", key: { providerId: "provider-shared", modelId: "native-model" }, displayName: "Native Model", available: true }
      ],
      settings: {
        ...currentSettings,
        providers: [{
          providerId: "provider-shared",
          displayName: "Managed Provider",
          kind: ProviderKind.CUSTOM_ENDPOINT,
          version: { revision: { value: 1n } },
          runtimes: [{ backendId: "backend-managed", apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES }],
          enabled: false
        }]
      }
    }));

    expect(snapshot.providers.map((provider) => [provider.backendId, provider.routingEnabled])).toEqual([
      ["backend-managed", false],
      ["backend-native", true]
    ]);
    expect(snapshot.models.map((model) => [model.backendId, model.routingEnabled])).toEqual([
      ["backend-managed", false],
      ["backend-native", true]
    ]);
  });

  it("preserves native routing when a settings event disables a managed Provider with the same ID", () => {
    const configuredProvider = {
      providerId: "provider-shared-event",
      displayName: "Managed Provider",
      kind: ProviderKind.CUSTOM_ENDPOINT,
      version: { revision: { value: 1n } },
      runtimes: [{ backendId: "backend-managed", apiCompatibility: ProviderApiCompatibility.OPENAI_RESPONSES }],
      enabled: true
    };
    const raw = create(SnapshotSchema, {
      generation: 1n,
      resumeCursor: { generation: 1n, sequence: 0n },
      providers: [
        { backendId: "backend-managed", providerId: configuredProvider.providerId, displayName: configuredProvider.displayName, ownerManaged: true },
        { backendId: "backend-native", providerId: configuredProvider.providerId, displayName: "Native Provider", ownerManaged: false }
      ],
      models: [
        { backendId: "backend-managed", key: { providerId: configuredProvider.providerId, modelId: "managed-model" }, displayName: "Managed Model", available: true },
        { backendId: "backend-native", key: { providerId: configuredProvider.providerId, modelId: "native-model" }, displayName: "Native Model", available: true }
      ],
      settings: { ...currentSettings, providers: [configuredProvider] }
    });
    const event = create(EventSchema, {
      eventId: "settings-shared-provider-disabled",
      cursor: { generation: 1n, sequence: 1n },
      payload: { kind: { case: "settingsChanged", value: { settings: {
        ...currentSettings,
        providers: [{ ...configuredProvider, enabled: false, version: { revision: { value: 2n } } }]
      } } } }
    });

    const snapshot = projectSnapshotEvent(raw, mapSnapshot(raw), event).snapshot;

    expect(snapshot.providers.map((provider) => [provider.backendId, provider.routingEnabled])).toEqual([
      ["backend-managed", false],
      ["backend-native", true]
    ]);
    expect(snapshot.models.map((model) => [model.backendId, model.routingEnabled])).toEqual([
      ["backend-managed", false],
      ["backend-native", true]
    ]);
  });

  it("resolves a Session model with its Backend, Provider, and model identity", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [
        { backendId: "backend-a", providerId: "shared", displayName: "Provider A" },
        { backendId: "backend-b", providerId: "shared", displayName: "Provider B" }
      ],
      models: [
        { backendId: "backend-a", key: { providerId: "shared", modelId: "same" }, displayName: "Model A", available: true },
        { backendId: "backend-b", key: { providerId: "shared", modelId: "same" }, displayName: "Model B", available: true }
      ],
      sessions: [{
        sessionId: "session-b",
        backendId: "backend-b",
        location: serviceNodeLocation,
        model: { model: { providerId: "shared", modelId: "same" } }
      }]
    }));

    expect(snapshot.sessions[0]?.model).toMatchObject({
      backendId: "backend-b",
      providerName: "Provider B",
      name: "Model B"
    });
  });

  it("retains a disconnected Session model identity after its catalog route disappears", () => {
    const snapshot = mapSnapshot(create(SnapshotSchema, {
      providers: [{
        backendId: "backend-a",
        providerId: "provider-a",
        displayName: "Provider A",
        authenticationState: AuthenticationState.SIGNED_OUT
      }],
      sessions: [{
        sessionId: "session-a",
        backendId: "backend-a",
        location: serviceNodeLocation,
        model: { model: { providerId: "provider-a", modelId: "model-a" } }
      }]
    }));

    expect(snapshot.sessions[0]?.model).toMatchObject({
      backendId: "backend-a",
      providerId: "provider-a",
      providerName: "Provider A",
      modelId: "model-a",
      name: "model-a",
      available: false,
      routingEnabled: false
    });
  });
});
