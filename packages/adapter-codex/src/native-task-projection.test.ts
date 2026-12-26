import { describe, expect, it } from "vitest";
import { CodexNativeTaskProjection, type CodexNativeTaskEffects } from "./native-task-projection.js";
import type { NativeThread, NativeThreadItem } from "./protocol.js";

function projection(): CodexNativeTaskProjection {
  return new CodexNativeTaskProjection({
    sessionId: "session-one",
    rootThreadId: "root-thread",
    now: () => 100
  });
}

function latestRun(effects: CodexNativeTaskEffects) {
  return effects.emissions.filter((emission) => emission.type === "subagent_run").at(-1)?.run;
}

describe("CodexNativeTaskProjection", () => {
  it("keeps a native sleep on its own child and turn, counting the requested wait only once", () => {
    const tasks = projection();
    const spawn = delegatedSpawn("spawn", "child", "running");
    const run = latestRun(tasks.observeRootNotification("item/completed", { item: spawn }))!;
    const childId = run.children![0]!.id;
    const startTurn = (id: string) => tasks.observeDescendantNotification("child", "turn/started", {
      threadId: "child", turn: { id, status: "inProgress", items: [] }
    });
    const item = { type: "sleep", id: "native-call", durationMs: 15_000 };
    const notification = { threadId: "child", turnId: "original-turn", item };
    const observe = (method: string) => tasks.observeDescendantNotification("child", method, notification);
    const transcript = (effects: CodexNativeTaskEffects) =>
      effects.emissions.filter(event => event.type === "subagent_transcript").map(event => event.entry);
    startTurn("original-turn");
    expect(tasks.observeRootNotification("item/started", notification).emissions).toEqual([]);
    expect(tasks.observeDescendantNotification("child", "item/started", { ...notification, threadId: "sibling" }).emissions).toEqual([]);
    const started = observe("item/started");
    const callId = transcript(started)[0]!.toolCallId;
    expect(callId).toMatch(/^codex-tool-[a-f0-9]{32}$/u);
    const tool = { childId, role: "tool", toolName: "sleep", toolCallId: callId, toolInputJson: '{"durationMs":15000}', isError: false };
    expect(transcript(started)).toMatchObject([{ ...tool, toolPhase: "start", content: "sleep started (15s)." }]);
    expect(observe("item/started").emissions).toEqual([]);
    expect(observe("item/updated").emissions).toEqual([]);
    const completed = observe("item/completed");
    expect(transcript(completed)).toMatchObject([{ ...tool, toolPhase: "end", content: "sleep completed (15s)." }]);
    expect(latestRun(completed)).toMatchObject({ id: run.id, state: "running",
      children: [{ id: childId, state: "running", usage: { toolUses: 1 } }] });
    expect(latestRun(completed)?.activity?.at(-1)).toMatchObject({ lastToolName: "sleep", summary: "sleep completed (15s)." });
    expect(observe("item/completed").emissions).toEqual([]);
    tasks.observeDescendantNotification("child", "turn/completed", { turn: { id: "original-turn", status: "completed" } });
    startTurn("next-turn");
    expect(observe("item/started").emissions).toEqual([]);
    const next = tasks.observeDescendantNotification("child", "item/completed", { ...notification, turnId: "next-turn" });
    expect(transcript(next)[0]!.toolCallId).not.toBe(callId);
    expect(latestRun(next)?.children?.[0]?.usage?.toolUses).toBe(2);
  });

  it("keeps a late sleep duration for completion without publishing arbitrary native fields", () => {
    const tasks = projection();
    tasks.seed(taskHistory(delegatedSpawn("spawn", "child", "running")));
    tasks.observeDescendantNotification("child", "turn/started", { turn: { id: "turn", status: "inProgress" } });
    const observe = (method: string, extra: Record<string, number | string> = {}) =>
      tasks.observeDescendantNotification("child", method, {
        threadId: "child", turnId: "turn", item: { type: "sleep", id: "wait", ...extra }
      });
    const started = observe("item/started", { durationMs: "private detail" });
    expect(JSON.stringify(started)).not.toContain("private detail");
    expect(latestRun(started)?.activity?.at(-1)?.summary).toBe("sleep started.");
    const updated = observe("item/updated", { duration_ms: 65_000 });
    expect(updated.emissions.find(event => event.type === "subagent_transcript")?.entry)
      .toMatchObject({ toolPhase: "update", toolInputJson: '{"durationMs":65000}', content: "sleep updated (1m 5s)." });
    const completed = observe("item/completed");
    expect(latestRun(completed)?.activity?.at(-1)?.summary).toBe("sleep completed (1m 5s).");
    expect(latestRun(completed)?.children?.[0]?.usage?.toolUses).toBe(1);
  });

  it("tracks child image generation by turn through updates, retries and final-only notifications", () => {
    const tasks = projection();
    tasks.observeRootNotification("item/completed", { item: delegatedSpawn("spawn", "child", "running") });
    const start = (id: string) => tasks.observeDescendantNotification("child", "turn/started", {
      threadId: "child", turn: { id, status: "inProgress", items: [] }
    });
    const item = { type: "imageGeneration", id: "sensitive-image-call", result: "raw image bytes" };
    const observe = (method: string, turnId: string, extra: Record<string, string> = {}) =>
      tasks.observeDescendantNotification("child", method, { threadId: "child", turnId, item: { ...item, ...extra } });
    const tool = (effects: CodexNativeTaskEffects) =>
      effects.emissions.find(event => event.type === "subagent_transcript")?.entry;
    start("first");
    expect(observe("item/started", "invalid-turn").emissions).toEqual([]);
    const first = observe("item/started", "first");
    expect(tool(first)).toMatchObject({ toolName: "image_generation", toolPhase: "start" });
    expect(observe("item/started", "first").emissions).toEqual([]);
    const update = observe("item/updated", "first", { revisedPrompt: "Clouds over hills" });
    expect(tool(update)).toMatchObject({ toolPhase: "update", toolCallId: tool(first)!.toolCallId,
      content: "image_generation updated (Clouds over hills)." });
    const failed = observe("item/completed", "first", { status: "failed" });
    expect(tool(failed)).toMatchObject({ toolPhase: "end", isError: true, toolCallId: tool(first)!.toolCallId,
      content: "image_generation failed (Clouds over hills)." });
    expect(latestRun(failed)?.children?.[0]?.usage?.toolUses).toBe(1);
    expect(observe("item/completed", "first").emissions).toEqual([]);
    expect(observe("item/started", "first").emissions).toEqual([]);
    start("second");
    expect(observe("item/completed", "first").emissions).toEqual([]);
    const completed = observe("item/completed", "second");
    expect(tool(completed)?.toolCallId).not.toBe(tool(first)?.toolCallId);
    expect(latestRun(completed)?.children?.[0]?.usage?.toolUses).toBe(2);
    expect(JSON.stringify([first, update, failed, completed])).not.toMatch(/sensitive-image-call|raw image bytes/u);
  });

  it.each<[NativeThreadItem, string, boolean]>([
    [{ type: "commandExecution", id: "1", command: "git status", exitCode: -1 }, "command failed (git status).", true],
    [{ type: "fileChange", id: "1", status: "declined", changes: [
      { path: "C:\\private-dir\\one" }, { path: "/private-dir/two" }, { path: "one" }, { path: "three" }
    ] }, "file_change failed (one, two (+1)).", true],
    [{ type: "mcpToolCall", id: "1", server: "docs", tool: "search",
      arguments: { query: "outline", body: "private-body" }, error: { message: "private-error" } }, "docs/search failed (outline).", true],
    [{ type: "mcpToolCall", id: "1", server: "joko_joko_session_helper_a07305b8fd52", tool: "call_tool",
      arguments: { name: "search_chat_history", args: { query: "outline", body: "private-body" } }, error: { message: "private-error" } },
      "joko_joko_session_helper_a07305b8fd52/search_chat_history failed (outline).", true],
    [{ type: "mcpToolCall", id: "1", server: "joko_joko_computer_a07305b8fd52", tool: "call_tool",
      arguments: { name: "type_text", args: { text: "private-text" } } },
      "joko_joko_computer_a07305b8fd52/type_text completed.", false],
    [{ type: "dynamicToolCall", id: "1", tool: "inspect", arguments: { path: "/private-dir/report.md" } },
      "inspect completed (report.md).", false],
    [{ type: "imageView", id: "1", path: "C:\\private-dir\\plot.png" }, "view_image completed (plot.png).", false],
    [{ type: "webSearch", id: "1", action: { queries: ["weather", "private-others"] } }, "web_search completed (weather).", false]
  ])("counts a final-only $type once and limits details to safe fields", (item, content, failed) => {
    const tasks = projection();
    tasks.observeRootNotification("item/completed", { item: delegatedSpawn("spawn", "child", "running") });
    tasks.observeDescendantNotification("child", "turn/started", { threadId: "child", turn: { id: "turn", status: "inProgress", items: [] } });
    const notice = { threadId: "child", turnId: "turn", item };
    expect(tasks.observeDescendantNotification("child", "item/started", { ...notice, threadId: "other" }).emissions).toEqual([]);
    const effects = tasks.observeDescendantNotification("child", "item/completed", notice);
    expect(latestRun(effects)?.children?.[0]?.usage?.toolUses).toBe(1);
    expect(latestRun(effects)?.activity?.at(-1)?.summary).toBe(content);
    expect(effects.emissions.find(event => event.type === "subagent_transcript")?.entry).toMatchObject({ content, isError: failed, toolPhase: "end" });
    expect(JSON.stringify(effects)).not.toContain("private-");
    expect(tasks.observeDescendantNotification("child", "item/completed", notice).emissions).toEqual([]);
  });

  it("keeps memory searches, credentials and opaque payloads out of native child activity", () => {
    const tasks = projection();
    tasks.observeRootNotification("item/completed", { item: delegatedSpawn("spawn", "child", "running") });
    tasks.observeDescendantNotification("child", "turn/started", { threadId: "child", turn: { id: "turn", status: "inProgress", items: [] } });
    const items: NativeThreadItem[] = [
      { id: "1", type: "mcpToolCall", server: "joko_joko_memory_0123456789ab", tool: "memory_search", arguments: { query: "private-memory" } },
      { id: "2", type: "commandExecution", command: "curl --token private-key -u foo:private-pass https://example.test",
        aggregatedOutput: "private-result", exitCode: 1 },
      { id: "3", type: "webSearch", action: { url: "https://user:private-pass@example.test/search?token=private-token" } },
      { id: "4", type: "imageGeneration", revisedPrompt: "sky\napi_key=private-secret " + "x".repeat(150), result: "private-result" }
    ];
    const effects = items.map(item => tasks.observeDescendantNotification("child", "item/completed", {
      threadId: "child", turnId: "turn", item
    }));
    expect(latestRun(effects.at(-1)!)?.children?.[0]?.usage?.toolUses).toBe(4);
    expect(JSON.stringify(effects)).not.toMatch(/private-|x{100}/u);
    expect(JSON.stringify(effects)).toContain("sky");
  });

  it("counts independent child requests and missed frames once, without the fork parent's history or cached input twice", () => {
    let tasks = projection();
    const spawn = delegatedSpawn("spawn", "child", "running");
    tasks.observeRootNotification("item/completed", { item: spawn });
    const counters = (inputTokens: number, outputTokens: number, cachedInputTokens: number, cacheWriteInputTokens: number) =>
      ({ inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens, totalTokens: inputTokens + outputTokens });
    const last = counters(10, 5, 3, 2), first = counters(100, 50, 30, 20), later = counters(130, 65, 36, 24);
    const observe = (total: typeof first) => tasks.observeDescendantNotification("child", "thread/tokenUsage/updated", { tokenUsage: { total, last } });
    expect(latestRun(observe(first))?.usage).toMatchObject({ inputTokens: 5, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, totalTokens: 15 });
    const run = latestRun(observe(later))!;
    expect(run.usage).toMatchObject({ inputTokens: 25, outputTokens: 20, cacheReadTokens: 9, cacheWriteTokens: 6, totalTokens: 60 });
    expect(observe(later).emissions).toEqual([]);
    expect(observe(first).emissions).toEqual([]);
    const child = run.children![0]!;
    tasks = new CodexNativeTaskProjection({ sessionId: "session-one", rootThreadId: "root-thread",
      readStoredUsage: () => new Map([[run.id, new Map([[child.id, child.usage!]])]]) });
    tasks.seed(taskHistory(spawn));
    expect(observe(later).emissions).toEqual([]);
    expect(latestRun(observe(counters(140, 70, 39, 26)))?.usage)
      .toMatchObject({ inputTokens: 30, outputTokens: 25, cacheReadTokens: 12, cacheWriteTokens: 8, totalTokens: 75 });
  });

  it("discovers history without replacing newer child completion with an old spawn snapshot", () => {
    const tasks = projection();
    const spawn = delegatedSpawn("retained-spawn", "child-one", "running");
    tasks.observeRootNotification("item/completed", { item: spawn });
    tasks.observeDescendantNotification("child-one", "turn/started", { turn: { id: "child-turn", status: "inProgress" } });
    expect(tasks.ownsActiveThread("child-one")).toBe(true);
    tasks.observeDescendantNotification("child-one", "turn/completed", { turn: { id: "child-turn", status: "completed" } });
    expect(tasks.ownsActiveThread("child-one")).toBe(false);
    expect(tasks.hasActiveTasks()).toBe(false);
    expect(tasks.mergeHistory(taskHistory(spawn))).toEqual([{ childThreadId: "child-one", parentThreadId: "root-thread" }]);
    expect(tasks.hasActiveTasks()).toBe(false);
    tasks.mergeHistory(taskHistory(spawn, delegatedSpawn("unseen-spawn", "unseen-child", "running")));
    expect(tasks.hasActiveTasks()).toBe(true);
  });

  it("retains the complete known subtree of a retained parent and drops removed branches", () => {
    const tasks = projection();
    const retained = delegatedSpawn("retained-spawn", "retained-child", "done");
    const removed = delegatedSpawn("removed-spawn", "removed-child", "done");
    tasks.seed(taskHistory(retained, removed));
    tasks.observeDescendantNotification("retained-child", "item/completed", { item: delegatedSpawn("nested-retained", "retained-grandchild", "done") });
    tasks.observeDescendantNotification("removed-child", "item/completed", { item: delegatedSpawn("nested-removed", "removed-grandchild", "done") });
    expect(tasks.replaceHistory(taskHistory(retained))).toEqual([
      { childThreadId: "retained-child", parentThreadId: "root-thread" },
      { childThreadId: "retained-grandchild", parentThreadId: "retained-child" }
    ]);
    expect(tasks.hasActiveTasks()).toBe(false);
    expect(latestRun(tasks.observeDescendantNotification("retained-grandchild", "turn/started", {
      turn: { id: "resumed-child", status: "inProgress" }
    }))).toMatchObject({ state: "running" });
    expect(tasks.observeDescendantNotification("removed-grandchild", "turn/started", {
      turn: { id: "removed-child", status: "inProgress" }
    }).emissions).toEqual([]);
  });

  it("accepts the native completed-only done spelling", () => {
    const tasks = projection();
    const effects = tasks.observeRootNotification("item/completed", {
      threadId: "root-thread",
      item: {
        type: "collabAgentToolCall",
        id: "spawn-one",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["child-one"],
        agentsStates: { "child-one": { status: "done", message: "Finished" } },
        prompt: "Inspect one module"
      },
      completedAtMs: 110
    });

    expect(latestRun(effects)).toMatchObject({
      state: "completed",
      returnedResult: "Finished",
      children: [expect.objectContaining({ state: "completed", result: "Finished" })]
    });
  });

  it("latches a failed spawn against late child activity and terminal snapshots", () => {
    const tasks = projection();
    tasks.observeRootNotification("item/started", {
      threadId: "root-thread",
      item: {
        type: "collabAgentToolCall",
        id: "spawn-failed",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["child-failed"],
        agentsStates: { "child-failed": { status: "running", message: null } }
      },
      startedAtMs: 120
    });
    const failed = tasks.observeRootNotification("item/completed", {
      threadId: "root-thread",
      item: {
        type: "collabAgentToolCall",
        id: "spawn-failed",
        tool: "spawnAgent",
        status: "failed",
        receiverThreadIds: ["child-failed"],
        agentsStates: { "child-failed": { status: "running", message: null } }
      },
      completedAtMs: 130
    });
    expect(latestRun(failed)).toMatchObject({ state: "failed", children: [expect.objectContaining({ state: "failed" })] });

    expect(tasks.observeDescendantNotification("child-failed", "turn/started", {
      threadId: "child-failed",
      turn: { id: "late-turn", status: "inProgress", items: [] },
      startedAtMs: 140
    }).emissions).toEqual([]);
    const late = tasks.observeRootNotification("item/completed", {
      threadId: "root-thread",
      item: {
        type: "collabAgentToolCall",
        id: "spawn-failed",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["child-failed"],
        agentsStates: { "child-failed": { status: "done", message: "Late success" } }
      },
      completedAtMs: 150
    });
    expect(latestRun(late)).toMatchObject({ state: "failed", children: [expect.objectContaining({ state: "failed" })] });
  });

  it("rejects oversized or cyclic native lineage before registration", () => {
    const tasks = projection();
    expect(() => tasks.observeRootNotification("item/started", {
      item: {
        type: "collabAgentToolCall",
        id: "spawn-cycle",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["root-thread"],
        agentsStates: {}
      }
    })).toThrow(/root or parent/u);

    expect(() => tasks.observeRootNotification("item/started", {
      item: {
        type: "collabAgentToolCall",
        id: "spawn-too-many",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: Array.from({ length: 4_097 }, (_, index) => `child-${index}`),
        agentsStates: {}
      }
    })).toThrow(/safe limit/u);
  });
});

function delegatedSpawn(id: string, childId: string, status: string): NativeThreadItem {
  return { id, type: "collabAgentToolCall", tool: "spawnAgent", status: "completed", receiverThreadIds: [childId], agentsStates: { [childId]: { status, message: null } } };
}

function taskHistory(...items: NativeThreadItem[]): NativeThread {
  return { id: "root-thread", turns: [{ id: "retained-turn", status: "completed", items }] };
}
