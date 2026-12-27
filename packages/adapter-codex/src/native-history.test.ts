import { createHash } from "node:crypto";
import { NATIVE_HISTORY_USER_IMAGES_FIELD } from "@joko/core";
import { describe, expect, it, vi } from "vitest";
import { codexNativeDispatchFingerprint, materializeCodexHistoryImages, projectCodexNativeHistory } from "./native-history.js";
import type { JsonObject, NativeThread, NativeThreadItem } from "./protocol.js";
import { CodexEventTranslator, createTranslatorState } from "./translator.js";

describe("Codex native history projection", () => {
  it.each(["joko_joko_session_helper_a07305b8fd52",
    "joko_source_" + createHash("sha256").update("joko_session_helper").digest("hex").slice(0, 24)])(
    "projects the selected built-in action consistently on start, progress, completion and reopen (%s)", server => {
      const item: NativeThreadItem = { type: "mcpToolCall", id: "call", server, tool: "call_tool", status: "completed",
        arguments: { name: "search_chat_history", args: { query: "deploy" } }, result: { content: [{ type: "text", text: "found" }] } };
      const before = structuredClone(item);
      const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
      const params = { threadId: "thread", turnId: "turn", item };
      const events = [
        ...translator.translate("item/started", params, state),
        ...translator.translate("item/mcpToolCall/progress", { ...params, itemId: item.id, message: "reading" }, state),
        ...translator.translate("item/completed", params, state)
      ];
      const name = server + "/search_chat_history";
      expect(events).toMatchObject([
        { type: "tool_start", callId: "call", name, input: '{"query":"deploy"}' },
        { type: "tool_update", callId: "call", name, output: "reading" },
        { type: "tool_result", callId: "call", name, isError: false }
      ]);
      const history = projectCodexNativeHistory({ id: "thread", turns: [{ id: "turn", status: "completed", items: [item] }] },
        { maximumEvents: 10 });
      expect(history.events.filter(event => event.projectionKind.startsWith("tool_")).map(event => event.payload)).toEqual([events[0], events[2]]);
      expect(item).toEqual(before);
    });

  it("preserves the original import tool JSON as text on completion and reopen", () => {
    const text = JSON.stringify([{ id: "original", name: "Local analyst", kind: "hermes" }]);
    const item: NativeThreadItem = { id: "source-list", type: "mcpToolCall", server: "joko_import_123456789abc",
      tool: "import_agent", status: "completed", arguments: { operation: "sources" }, result: { content: [{ type: "text", text }] } };
    const live = new CodexEventTranslator().translate("item/completed", { threadId: "thread", turnId: "turn", item }, createTranslatorState("thread"));
    const history = projectCodexNativeHistory({ id: "thread", turns: [{ id: "turn", status: "completed", items: [item] }] }, { maximumEvents: 10 });
    expect(live).toEqual([{ type: "tool_result", name: "joko_import_123456789abc/import_agent", callId: "source-list", output: text, isError: false }]);
    expect(history.events.find(event => event.projectionKind === "tool_result")?.payload).toEqual(live[0]);
  });

  it("keeps binary MCP parts out of text on completion and reopen while retaining the original response", () => {
    const item: NativeThreadItem = { id: "capture", type: "mcpToolCall", server: "records", tool: "capture", status: "completed",
      result: { content: [{ type: "image", data: "private-image" }, { type: "text", text: "Captured." },
        { type: "audio", data: "private-audio" }], structuredContent: { count: 2 } } };
    const before = structuredClone(item);
    const live = new CodexEventTranslator().translate("item/completed", { threadId: "thread", turnId: "turn", item }, createTranslatorState("thread"));
    const history = projectCodexNativeHistory({ id: "thread", turns: [{ id: "turn", status: "completed", items: [item] }] },
      { maximumEvents: 10 });
    const output = '[image output]\nCaptured.\n[audio output]\n{"count":2}';
    expect(live).toEqual([{ type: "tool_result", name: "records/capture", callId: "capture", output, isError: false }]);
    expect(history.events.find(event => event.projectionKind === "tool_result")?.payload).toEqual(live[0]);
    expect(item).toEqual(before);
  });

  it("preserves external or malformed wrapper identities and arguments", () => {
    const server = "joko_joko_session_helper_a07305b8fd52";
    const valid = { name: "search_chat_history", args: { query: "activity" } };
    for (const [source, input] of [
      ["external", valid], [server + "_other", valid], ["joko_joko_memory_a07305b8fd52", valid],
      ["joko_source_123456789123456789123456", valid], [server, { name: valid.name }], [server, { ...valid, name: "ghost_start_example" }],
      [server, { ...valid, extra: true }], [server, { ...valid, args: [] }],
      [server, { ...valid, name: "call_tool" }], [server, { ...valid, name: "list_tools" }],
      [server, { ...valid, name: " search_chat_history " }], [server, { ...valid, name: "fake/name" }]
    ] as [string, JsonObject][]) {
      const item: NativeThreadItem = { type: "mcpToolCall", id: "call", server: source, tool: "call_tool", arguments: input };
      expect(new CodexEventTranslator().translate("item/started", { threadId: "thread", turnId: "turn", item }, createTranslatorState("thread")))
        .toMatchObject([{ type: "tool_start", name: source + "/call_tool", input: JSON.stringify(input) }]);
    }
  });

  it.each(["memory_scopes", "memory_list", "memory_read", "memory_search", "memory_write", "memory_delete",
    "memory_review", "memory_consolidate"])("withholds built-in %s payloads live and on reopen, not from the native caller", tool => {
    const server = "joko_joko_memory_a07305b8fd52", name = server + "/" + tool;
    const item: NativeThreadItem = {
      id: "original", type: "mcpToolCall", server, tool, status: "completed",
      arguments: tool === "memory_review" || tool === "memory_scopes" ? {} : { entry_id: "sentinel-input" },
      result: { content: [{ type: "text", text: "sentinel-text" }], structuredContent: tool === "memory_review"
        ? { suggestions: "sentinel-advice" } : { entry: { body: "sentinel-body" } } }
    };
    const failed: NativeThreadItem = { ...item, id: "failed", status: "failed", result: null, error: { message: "sentinel-error" } };
    const before = structuredClone([item, failed]);
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
    const params = { threadId: "thread", turnId: "turn" };
    const live = [
      ...translator.translate("item/started", { ...params, item: { ...item, status: "inProgress", result: null } }, state),
      ...translator.translate("item/mcpToolCall/progress", { ...params, itemId: item.id, message: "sentinel-progress" }, state),
      ...translator.translate("item/completed", { ...params, item }, state),
      // Reconnect can deliver a completion with no matching start in this renderer.
      ...translator.translate("item/completed", { ...params, item: failed }, state)
    ];
    const input = "[private memory payload withheld]", output = "[private memory result withheld]";
    expect(live).toEqual([
      { type: "tool_start", callId: item.id, name, input },
      { type: "tool_update", callId: item.id, name, outputMode: "replace", output },
      { type: "tool_result", callId: item.id, name, output, isError: false },
      { type: "tool_result", callId: failed.id, name, output, isError: true }
    ]);
    const history = projectCodexNativeHistory({ id: "thread", historyMode: "paginated",
      turns: [{ id: "turn", status: "completed", items: [item, failed] }] }, { maximumEvents: 10 });
    expect(history.events.filter(event => event.projectionKind.startsWith("tool_")).map(event => event.payload)).toEqual([
      live[0], live[2], { type: "tool_start", callId: failed.id, name, input }, live[3]
    ]);
    expect(JSON.stringify({ live, history })).not.toContain("sentinel-");
    expect([item, failed]).toEqual(before);
  });

  it.each([
    ["joko_records_a07305b8fd52", "memory_read"],
    ["joko_joko_memory_a07305b8fd52", "memory_read_other"],
    ["joko_joko_memory_a07305b8fd52_extra", "memory_review"]
  ])("keeps ordinary MCP arguments and results for %s/%s", (server, tool) => {
    const item: NativeThreadItem = { type: "mcpToolCall", id: "other", server, tool, status: "completed",
      arguments: { query: "public-input" }, result: { content: [{ type: "text", text: "public-result" }] } };
    const translator = new CodexEventTranslator(), state = createTranslatorState("thread");
    const params = { threadId: "thread", turnId: "turn", item };
    const live = [...translator.translate("item/started", params, state), ...translator.translate("item/completed", params, state)];
    const history = projectCodexNativeHistory({ id: "thread", turns: [{ id: "turn", status: "completed", items: [item] }] },
      { maximumEvents: 10 });
    for (const events of [live, history.events.map(event => event.payload)]) {
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "tool_start", input: expect.stringContaining("public-input") }),
        expect.objectContaining({ type: "tool_result", output: expect.stringContaining("public-result") })
      ]));
    }
  });

  it.each<{ duration: JsonObject; input: string; output?: string }>([
    { duration: { durationMs: 500 }, input: "500ms" },
    { duration: { durationMs: 15_000 }, input: "15s" },
    { duration: { durationMs: 59_500 }, input: "1m" },
    { duration: { duration_ms: 65_000 }, input: "1m 5s" },
    { duration: { durationMs: 3_690_000 }, input: "1h 1m" },
    { duration: { durationMs: 43_200_000 }, input: "12h" },
    { duration: { durationMs: -1 }, input: "Wait", output: "Wait completed." }
  ])("keeps the original sleep identity and readable duration live and on reopen: $input", ({ duration, input, output = input }) => {
    const item: NativeThreadItem = { type: "sleep", id: "native-wait", ...duration };
    const translator = new CodexEventTranslator();
    const state = createTranslatorState("thread");
    const params = { threadId: "thread", turnId: "turn", item };
    const live = [...translator.translate("item/started", params, state), ...translator.translate("item/completed", params, state)];
    expect(live).toEqual([
      { type: "tool_start", callId: item.id, name: "sleep", input },
      { type: "tool_result", callId: item.id, name: "sleep", output, isError: false }
    ]);
    const thread: NativeThread = { id: "thread", historyMode: "paginated", turns: [{ id: "turn", status: "completed", items: [item] }] };
    const history = projectCodexNativeHistory(thread, { maximumEvents: 10 });
    const reopened = history.events.filter(event => event.projectionKind.startsWith("tool_"));
    expect(reopened).toMatchObject(live.map(payload => ({
      nativeEntryId: item.id, metadata: { fields: { turnId: "turn", nativeEntryType: "sleep" } }, payload
    })));
    expect(history.activeEntryId).toBe(item.id);
  });

  it.each<{ title: string; native: JsonObject; output: string; isError: boolean; historyIsError?: boolean }>([
    { title: "MCP business failure", native: { status: "failed", error: null, result: { content: [{ type: "text", text: "The record is locked." }] } },
      output: "The record is locked.", isError: true },
    { title: "MCP success", native: { status: "completed", error: null, result: { content: [{ type: "text", text: "Found the record." }] } },
      output: "Found the record.", isError: false },
    { title: "MCP transport failure", native: { status: "failed", error: { message: "Disconnected with password=fixture-secret" }, result: null },
      output: "Disconnected with password=[REDACTED]", isError: true },
    { title: "MCP interrupted call", native: { status: "interrupted", error: null, result: { content: [{ type: "text", text: "Interrupted." }] } },
      output: "Interrupted.", isError: true },
    { title: "MCP error from an older notification", native: { error: { message: "Connection unavailable." } },
      output: "Connection unavailable.", isError: true },
    { title: "MCP result from an older notification", native: { result: { content: [{ type: "text", text: "Found the record." }] } },
      output: "Found the record.", isError: false, historyIsError: true },
  ])("preserves the live and reopened state for $title", ({ native, output, isError, historyIsError = isError }) => {
    const item: NativeThreadItem = { id: "lookup", type: "mcpToolCall", server: "records", tool: "lookup", ...native };
    const translator = new CodexEventTranslator();
    const state = createTranslatorState("thread");
    translator.translate("turn/started", { threadId: "thread", turn: { id: "turn", status: "inProgress", items: [] } }, state);
    const notification = { threadId: "thread", turnId: "turn", item };
    translator.translate("item/started", notification, state);
    const live = translator.translate("item/completed", notification, state);
    expect(live).toMatchObject([{ type: "tool_result", name: "records/lookup", callId: "lookup", isError, output: expect.stringContaining(output) }]);
    expect(state.activeTurnId).toBe("turn");

    const thread: NativeThread = { id: "thread", turns: [{ id: "turn", status: "completed", items: [item] }] };
    const history = projectCodexNativeHistory(thread, { maximumEvents: 10 });
    expect(history.events.find((event) => event.projectionKind === "tool_result")?.payload).toMatchObject({
      type: "tool_result", name: "records/lookup", callId: "lookup", isError: historyIsError, output: expect.stringContaining(output),
    });
  });

  it("matches outgoing native input with persisted schema defaults while preserving image bytes, text spans and ordering", () => {
    const outgoing: JsonObject[] = [{ type: "text", text: "Source input", text_elements: [] }, { type: "image", url: "data:image/png;base64,AA==" }];
    const persisted: JsonObject[] = [{ text_elements: [], text: "Source input", type: "text" }, { detail: null, url: "data:image/png;base64,AA==", type: "image" }];
    expect(codexNativeDispatchFingerprint(outgoing)).toBe(codexNativeDispatchFingerprint(persisted));
    expect(codexNativeDispatchFingerprint(outgoing)).not.toBe(codexNativeDispatchFingerprint([...outgoing].reverse()));
    expect(codexNativeDispatchFingerprint(outgoing)).not.toBe(codexNativeDispatchFingerprint([{ ...outgoing[0]!, text: "Another input" }, outgoing[1]!]));
    expect(codexNativeDispatchFingerprint(outgoing)).not.toBe(codexNativeDispatchFingerprint([outgoing[0]!, { ...outgoing[1]!, url: "data:image/png;base64,AQ==" }]));
  });

  it("offers only original inline PNGs from completed local Paginated User Messages to their owning Host", async () => {
    const encoded = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPQSDlxIkUDAAlTAqltBY9kAAAAAElFTkSuQmCC";
    const inline = { type: "image", url: `data:image/png;base64,${encoded}` };
    const thread: NativeThread = { id: "import-source", historyMode: "paginated", turns: [
      { id: "original", status: "completed", items: [{ id: "original-user", type: "userMessage", content: [
        { type: "text", text: "See this image." }, { type: "localImage", path: "/private/untouched.png" },
        { type: "image", url: "https://example.invalid/untouched.png" }, inline,
        { type: "image", url: "data:image/png;base64,AA==" }
      ] }] },
      { id: "unfinished", status: "inProgress", items: [{ id: "unfinished-user", type: "userMessage", content: [inline] }] }
    ] };
    const projection = projectCodexNativeHistory(thread, { maximumEvents: 10 });
    const bytes = Buffer.from(encoded, "base64");
    const blob = { id: "authorized-png", sha256: "a".repeat(64), byteLength: bytes.length, mimeType: "image/png", fileName: "original.png" };
    const materializeNativeHistoryImage = vi.fn(async () => blob);
    const target = { id: "local", backendId: "codex", displayName: "Local", workspaceRoot: "/project", managed: false, trusted: true };
    const context = { target, artifactCapacityBytes: bytes.length, materializeNativeHistoryImage };
    const observed = await materializeCodexHistoryImages(thread, projection, context, () => undefined);
    expect(materializeNativeHistoryImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      nativeEntryId: "original-user", blockIndex: 3, png: bytes
    }));
    expect(observed.events).toBe(projection.events);
    expect(observed.activeEntryMetadata?.fields[NATIVE_HISTORY_USER_IMAGES_FIELD]).toBe(JSON.stringify([["original-user", 3, blob]]));
    materializeNativeHistoryImage.mockClear();
    await expect(materializeCodexHistoryImages(thread, projection, { ...context, artifactCapacityBytes: bytes.length - 1 }, () => undefined)).resolves.toBe(projection);
    await expect(materializeCodexHistoryImages({ ...thread, historyMode: "legacy" }, projection, context, () => undefined)).resolves.toBe(projection);
    await expect(materializeCodexHistoryImages(thread, projection, { ...context, target: { ...target,
      remoteWorkspace: { kind: "ssh", hostId: "host", hostTargetId: "host-target", workspaceRoot: "/project" } }
    }, () => undefined)).resolves.toBe(projection);
    expect(materializeNativeHistoryImage).not.toHaveBeenCalled();
  });

  it("projects native Skill input as a safe name without exposing its private mount or body", () => {
    const privatePath = "C:\\private-runtime\\approved-copy\\SKILL.md";
    const thread: NativeThread = { id: "skill-input", turns: [{ id: "turn", status: "completed", items: [{
      id: "user", type: "userMessage", content: [{ type: "skill", name: "native-report", path: privatePath, body: "Private instructions" }]
    }] }] };
    const result = projectCodexNativeHistory(thread, { maximumEvents: 10 });
    expect(JSON.stringify(result)).toContain("[Skill: native-report]");
    expect(JSON.stringify(result)).not.toContain("private-runtime");
    expect(JSON.stringify(result)).not.toContain("Private instructions");
  });
  it("projects file-change history with the same ordered source, target, and diff identity as live events", () => {
    const thread: NativeThread = { id: "file-changes", turns: [{ id: "turn", status: "completed", items: [{
      id: "change-one",
      type: "fileChange",
      status: "completed",
      changes: [
        { path: "src/old.ts", kind: { type: "update", movePath: "src/new.ts" }, diff: "-old\n+new" },
        { path: "src/gone.ts", kind: { type: "delete" }, diff: "-gone" }
      ]
    }] }] };

    const result = projectCodexNativeHistory(thread, { maximumEvents: 10 });
    expect(result.events.find((event) => event.projectionKind === "tool_start")?.payload).toMatchObject({
      type: "tool_start",
      name: "file_change",
      input: JSON.stringify({ changes: [
        { path: "src/old.ts", kind: { type: "update", movePath: "src/new.ts" }, diff: "-old\n+new" },
        { path: "src/gone.ts", kind: { type: "delete" }, diff: "-gone" }
      ] })
    });
    expect(result.events.find((event) => event.projectionKind === "tool_result")?.payload).toMatchObject({
      type: "tool_result",
      output: "move: src/old.ts -> src/new.ts\ndelete: src/gone.ts"
    });
  });

  it("publishes explicit pre-turn targets without treating a mid-turn user or an unavailable history as start", () => {
    const thread: NativeThread = { id: "turn-boundaries", historyMode: "paginated", turns: [
      { id: "first", status: "completed", items: [
        { id: "first-user", type: "userMessage", content: [{ type: "text", text: "First" }] },
        { id: "steer", type: "userMessage", content: [{ type: "text", text: "Steer" }] },
        { id: "first-answer", type: "agentMessage", text: "Answer" }
      ] },
      { id: "second", status: "completed", items: [{ id: "second-user", type: "userMessage", content: [{ type: "text", text: "Second" }] }] }
    ] };
    const result = projectCodexNativeHistory(thread, { maximumEvents: 20 });
    expect(result.events.find((event) => event.nativeEntryId === "first-user")?.nativeRewindBefore).toEqual({ kind: "session_start" });
    expect(result.events.find((event) => event.nativeEntryId === "steer")?.nativeRewindBefore).toBeUndefined();
    expect(result.events.find((event) => event.nativeEntryId === "second-user")?.nativeRewindBefore).toEqual({ kind: "native_entry", entryId: "first-answer" });
    expect(projectCodexNativeHistory({ ...thread, turns: [] }, { maximumEvents: 20 }).activeNavigationTarget).toEqual({ kind: "session_start" });
    const unavailable = projectCodexNativeHistory({ id: "unavailable", turns: [] }, { maximumEvents: 20 });
    expect(unavailable.activeNavigationTarget).toBeUndefined();
  });

  it("projects messages, reasoning, tools, turn state, and unknown items without leaking raw persistence", () => {
    const thread: NativeThread = {
      id: "thread-history",
      cwd: "C:\\workspace",
      turns: [{
        id: "turn-history",
        status: "completed",
        durationMs: 15,
        items: [
          {
            type: "userMessage",
            id: "user-history",
            clientId: null,
            content: [
              { type: "text", text: "apiKey=secret-value-123" },
              { type: "localImage", path: "C:\\private\\image.png" }
            ]
          },
          {
            type: "reasoning",
            id: "reasoning-history",
            summary: ["password=hidden-value"],
            content: ["safe reasoning"]
          },
          {
            type: "commandExecution",
            id: "command-history",
            command: "echo sk-abcdefghijklmnop",
            cwd: "C:\\private",
            status: "completed",
            aggregatedOutput: "token=private-token-value"
          },
          {
            type: "futureNativeItem",
            id: "unknown-history",
            secretPayload: "must-not-cross-the-adapter"
          },
          {
            type: "agentMessage",
            id: "assistant-history",
            text: "final answer",
            phase: null,
            memoryCitation: null,
            delivery: null
          }
        ]
      }]
    };

    const first = projectCodexNativeHistory(thread, { maximumEvents: 32 });
    const second = projectCodexNativeHistory(thread, { maximumEvents: 32 });
    expect(first).toEqual(second);
    expect(first.activeEntryId).toBe("assistant-history");
    expect(first.activeLineage).toEqual([
      { entryId: "user-history" },
      { entryId: "reasoning-history", parentEntryId: "user-history" },
      { entryId: "command-history", parentEntryId: "reasoning-history" },
      { entryId: "unknown-history", parentEntryId: "command-history" },
      { entryId: "assistant-history", parentEntryId: "unknown-history" }
    ]);
    expect(first.events.map((event) => event.projectionKind)).toEqual([
      "message_user",
      "reasoning_summary",
      "reasoning_content",
      "tool_start",
      "tool_result",
      "item_status",
      "message_assistant",
      "turn_status"
    ]);
    expect(first.events.find((event) => event.projectionKind === "message_user")?.payload).toMatchObject({
      type: "message_complete",
      role: "user",
      blocks: [{ kind: "text", text: "apiKey=[REDACTED]" }, { kind: "text", text: "[Image input]" }]
    });
    expect(first.events.find((event) => event.projectionKind === "message_assistant")?.metadata?.fields)
      .toMatchObject({ nativeTerminalOutcome: "completed", turnStatus: "completed" });
    expect(first.events.find((event) => event.nativeEntryId === "unknown-history")?.payload)
      .toEqual({ type: "status", key: "native_item_unsupported", text: "Codex history contains an unsupported futureNativeItem item." });
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain("secret-value-123");
    expect(serialized).not.toContain("hidden-value");
    expect(serialized).not.toContain("sk-abcdefghijklmnop");
    expect(serialized).not.toContain("private-token-value");
    expect(serialized).not.toContain("must-not-cross-the-adapter");
    expect(serialized).not.toContain("C:\\\\private\\\\image.png");
  });

  it("keeps yielded execution boundaries non-terminal until the persisted wait chain settles", () => {
    const privateOne = `joko-internal-yield:v1:${"a".repeat(64)}:1`;
    const privateTwo = `joko-internal-yield:v1:${"b".repeat(64)}:2`;
    const thread: NativeThread = { id: "yield-chain", turns: [
      { id: "yield-origin", status: "completed", items: [
        { id: "origin-user", type: "userMessage", clientId: "public-operation", content: [{ type: "text", text: "check" }] },
        {
          id: "origin-exec",
          type: "commandExecution",
          command: "pnpm check",
          status: "completed",
          aggregatedOutput: [
            "Script running with cell ID 11\nWall time 1.0 seconds\nOutput:\n",
            "Script running with cell ID 12\nWall time 1.0 seconds\nOutput:\n"
          ].join("\n")
        },
        {
          id: "origin-wait-11",
          type: "function_call",
          name: "wait",
          arguments: JSON.stringify({ cell_id: "11" }),
          content: [{ type: "output_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }]
        },
        { id: "origin-answer", type: "agentMessage", text: "waiting" }
      ] },
      { id: "yield-alive", status: "completed", items: [
        { id: "private-user-one", type: "userMessage", clientId: privateOne, content: [{ type: "text", text: "private" }] },
        {
          id: "alive-wait-12",
          type: "function_call",
          name: "wait",
          arguments: JSON.stringify({ cell_id: "12" }),
          content: [{ type: "output_text", text: "Script running with cell ID 12\nWall time 2.0 seconds\nOutput:\n" }]
        },
        { id: "alive-answer", type: "agentMessage", text: "still waiting" }
      ] },
      { id: "yield-settled", status: "completed", items: [
        { id: "private-user-two", type: "userMessage", clientId: privateTwo, content: [{ type: "text", text: "private" }] },
        {
          id: "settled-wait-12",
          type: "function_call",
          name: "wait",
          arguments: JSON.stringify({ cell_id: "12" }),
          content: [{ type: "output_text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" }]
        },
        { id: "settled-answer", type: "agentMessage", text: "done" }
      ] },
      { id: "near-prefix-turn", status: "completed", items: [
        {
          id: "near-prefix-user",
          type: "userMessage",
          clientId: `joko-internal-yield:v1:${"c".repeat(64)}:3`,
          content: [{ type: "text", text: "ordinary user" }]
        },
        { id: "near-prefix-answer", type: "agentMessage", text: "ordinary answer" }
      ] }
    ] };

    const projection = projectCodexNativeHistory(thread, { maximumEvents: 64 });
    for (const entryId of ["origin-answer", "alive-answer"]) {
      expect(projection.events.find((event) => event.nativeEntryId === entryId)?.metadata?.fields ?? {})
        .not.toHaveProperty("nativeTerminalOutcome");
    }
    expect(projection.events.some((event) =>
      event.projectionKind === "turn_status"
      && (event.metadata?.fields as { turnId?: string } | undefined)?.turnId === "yield-origin")).toBe(false);
    expect(projection.events.some((event) =>
      event.projectionKind === "turn_status"
      && (event.metadata?.fields as { turnId?: string } | undefined)?.turnId === "yield-alive")).toBe(false);
    expect(projection.events.find((event) => event.nativeEntryId === "settled-answer")?.metadata?.fields)
      .toMatchObject({ nativeTerminalOutcome: "completed" });
    expect((projection.activeLineage ?? []).map((entry) => entry.entryId)).toEqual(expect.arrayContaining([
      "private-user-one",
      "private-user-two"
    ]));
    expect(projection.events.some((event) =>
      event.nativeEntryId === "private-user-one" || event.nativeEntryId === "private-user-two")).toBe(false);
    expect(projection.events.find((event) => event.nativeEntryId === "near-prefix-user")?.payload)
      .toMatchObject({ type: "message_complete", role: "user" });
  });

  it("does not recover a completed product terminal from an origin turn whose yielded cell has no next turn", () => {
    const projection = projectCodexNativeHistory({ id: "yield-crash-window", turns: [{
      id: "crash-origin",
      status: "completed",
      items: [
        {
          id: "crash-command",
          type: "commandExecution",
          status: "completed",
          aggregatedOutput: "Script running with cell ID 226\nWall time 1.0 seconds\nOutput:\n"
        },
        { id: "crash-answer", type: "agentMessage", text: "waiting" }
      ]
    }] }, { maximumEvents: 16 });

    expect(projection.events.find((event) => event.nativeEntryId === "crash-answer")?.metadata?.fields ?? {})
      .not.toHaveProperty("nativeTerminalOutcome");
    expect(projection.events.some((event) => event.projectionKind === "turn_status")).toBe(false);
  });

  it("fails closed on duplicate native identities or an event-bound overflow", () => {
    const duplicate: NativeThread = {
      id: "thread-duplicate",
      turns: [{
        id: "turn-duplicate",
        status: "completed",
        items: [
          { type: "userMessage", id: "same", content: [] },
          { type: "agentMessage", id: "same", text: "answer" }
        ]
      }]
    };
    expect(() => projectCodexNativeHistory(duplicate, { maximumEvents: 10 })).toThrow();

    const bounded: NativeThread = {
      id: "thread-bounded",
      turns: [{
        id: "turn-bounded",
        status: "completed",
        items: [{ type: "agentMessage", id: "assistant-bounded", text: "answer" }]
      }]
    };
    expect(() => projectCodexNativeHistory(bounded, { maximumEvents: 1 })).toThrow();
  });
});
