import { describe, expect, it } from "vitest";
import type { TimelineItemView } from "../model.js";
import {
  MAX_RUNNING_WORK_CHILDREN,
  TIMELINE_WORK_HISTORY_GAP_MS,
  findTimelineRenderItemIndex,
  isTimelineWorkActivity,
  latestTimelineReplySpan,
  projectTimelineRenderItems,
  timelineRenderChildIndex,
  type TimelineWorkRenderItem
} from "./timeline-render-items.js";

it("uses the current question across work but never reaches across a previous completion, gap or synthetic trigger", () => {
  const question = timelineItem("question", "user", 1, { runId: "run", text: "Why?" });
  const reply = timelineItem("reply", "assistant", 4, { runId: "run", text: "Answer", streaming: true });
  const work = timelineItem("tool", "tool", 3, { runId: "run" });
  const span = (...items: TimelineItemView[]) => latestTimelineReplySpan(projectTimelineRenderItems(items));
  const lead = timelineItem("lead", "assistant", 2, { runId: "run", text: "Checking" });
  expect(span(question, lead, work, reply)).toEqual({ question: 0, start: 3, end: 3 });
  expect(span(question, lead, work)).toBeUndefined();
  expect(span(question, { ...lead, runTerminal: "completed" }, reply)).toEqual({ start: 2, end: 2 });
  expect(span(question, { ...reply, runId: "different" })).toEqual({ start: 1, end: 1 });
  expect(span({ ...question, inputDelivery: "scheduler" }, reply)).toEqual({ start: 1, end: 1 });
  expect(span(question, { ...lead, streamAttempt: "gone" }, { ...reply, streamAttempt: "new" })).toEqual({ start: 2, end: 2 });
  expect(latestTimelineReplySpan(projectTimelineRenderItems([question, reply], { unloadedGapBefore: reply.id })))
    .toEqual({ start: 1, end: 1 });
  expect(span(question, lead, reply)).toEqual({ question: 0, start: 1, end: 2 });
});

describe("projectTimelineRenderItems", () => {
  it("uses the first durable child id as a deterministic work key", () => {
    const source = [
      timelineItem("user-1", "user", 1),
      timelineItem("thinking-1", "thinking", 2),
      timelineItem("tool-1", "tool", 3),
      timelineItem("answer-1", "assistant", 4)
    ] as const;

    const first = projectTimelineRenderItems(source);
    const second = projectTimelineRenderItems(source);

    expect(first).toEqual(second);
    expect(first.map((item) => item.key)).toEqual(["user-1", "thinking-1", "answer-1"]);
    expect(workAt(first, 1)).toMatchObject({
      firstChildId: "thinking-1",
      lastChildId: "tool-1",
      childIds: ["thinking-1", "tool-1"]
    });
    expect(source.map((item) => item.id)).toEqual(["user-1", "thinking-1", "tool-1", "answer-1"]);
  });

  it.each([
    "assistant",
    "user",
    "image",
    "artifact",
    "diff",
    "error",
    "interaction",
    "background",
    "compaction"
  ] as const)("flushes work on a %s boundary", (boundaryKind) => {
    const projected = projectTimelineRenderItems([
      timelineItem("before", "tool", 1),
      timelineItem("boundary", boundaryKind, 2),
      timelineItem("after", "thinking", 3)
    ]);

    expect(projected.map((item) => [item.type, item.key])).toEqual([
      ["work", "before"],
      ["item", "boundary"],
      ["work", "after"]
    ]);
  });

  it("groups only streamed statuses and leaves lifecycle statuses visible", () => {
    const streamingStatus = timelineItem("stream-status", "status", 1, { streaming: false });
    const lifecycleStatus = timelineItem("run-done", "status", 2);

    expect(isTimelineWorkActivity(streamingStatus)).toBe(true);
    expect(isTimelineWorkActivity(lifecycleStatus)).toBe(false);
    expect(projectTimelineRenderItems([
      timelineItem("thinking", "thinking", 0),
      streamingStatus,
      lifecycleStatus
    ]).map((item) => item.type)).toEqual(["work", "item"]);
  });

  it("keeps an inline plan out of the collapsed work group and preserves all covered anchors", () => {
    const plan = timelineItem("plan-latest", "toolResult", 2, {
      inlinePlan: {
        identity: "inline-plan:plan-first",
        source: "updatePlan",
        sourceItemIds: ["plan-first", "plan-latest"],
        steps: [{ id: "step-1", content: "Inspect", state: "inProgress" }]
      }
    });
    const projected = projectTimelineRenderItems([
      timelineItem("thinking", "thinking", 1),
      plan,
      timelineItem("tool-after", "tool", 3)
    ]);

    expect(isTimelineWorkActivity(plan)).toBe(false);
    expect(projected.map((item) => [item.type, item.key])).toEqual([
      ["work", "thinking"],
      ["item", "plan-latest"],
      ["work", "tool-after"]
    ]);
    expect(projected[1]?.childIds).toEqual(["plan-first", "plan-latest"]);
    expect(findTimelineRenderItemIndex(projected, "plan-first")).toBe(1);
  });

  it("keeps a valid Partner delegation card out of the collapsed work group", () => {
    const delegation = timelineItem("delegation", "toolResult", 2, {
      tool: partnerDelegationTool()
    });
    const projected = projectTimelineRenderItems([
      timelineItem("thinking", "thinking", 1),
      delegation,
      timelineItem("tool-after", "tool", 3)
    ]);

    expect(isTimelineWorkActivity(delegation)).toBe(false);
    expect(projected.map((item) => [item.type, item.key])).toEqual([
      ["work", "thinking"],
      ["item", "delegation"],
      ["work", "tool-after"]
    ]);
  });

  it("marks only an active tail group running and exposes its latest five children", () => {
    const activities = Array.from({ length: 8 }, (_, index) =>
      timelineItem(`activity-${index + 1}`, index % 2 === 0 ? "thinking" : "tool", index + 2)
    );
    const projected = projectTimelineRenderItems(
      [timelineItem("user", "user", 1), ...activities],
      { sessionActive: true }
    );
    const work = workAt(projected, 1);

    expect(work.running).toBe(true);
    expect(work.defaultCollapsed).toBe(false);
    expect(work.visibleChildren.map((item) => item.id)).toEqual([
      "activity-4",
      "activity-5",
      "activity-6",
      "activity-7",
      "activity-8"
    ]);
    expect(work.visibleChildren).toHaveLength(MAX_RUNNING_WORK_CHILDREN);
    expect(work.hiddenChildCount).toBe(3);
    expect(work.children).toHaveLength(8);
  });

  it("keeps completed groups collapsed, including groups before an active tail boundary", () => {
    const completed = projectTimelineRenderItems([
      timelineItem("tool", "toolResult", 1),
      timelineItem("answer", "assistant", 2)
    ], { sessionActive: true });
    const work = workAt(completed, 0);

    expect(work).toMatchObject({
      running: false,
      defaultCollapsed: true,
      hiddenChildCount: 1,
      visibleChildren: []
    });
  });

  it("splits work across a missing-history interval and records the gap", () => {
    const projected = projectTimelineRenderItems([
      timelineItem("old-tool", "toolResult", 1),
      timelineItem("new-thinking", "thinking", TIMELINE_WORK_HISTORY_GAP_MS + 2)
    ]);

    expect(projected.map((item) => item.key)).toEqual(["old-tool", "new-thinking"]);
    expect(workAt(projected, 1).historyGapBefore).toEqual({
      previousItemId: "old-tool",
      nextItemId: "new-thinking",
      durationMs: TIMELINE_WORK_HISTORY_GAP_MS + 1
    });

    const contiguous = projectTimelineRenderItems([
      timelineItem("left", "tool", 1),
      timelineItem("right", "thinking", TIMELINE_WORK_HISTORY_GAP_MS + 1)
    ]);
    expect(contiguous).toHaveLength(1);
  });

  it.each([
    {
      name: "thinking followed immediately by more work after a later delta",
      source: [
        timelineItem("long-thinking", "thinking", 0, { lastActivityAt: 40 * 60_000 }),
        timelineItem("next-tool", "tool", 41 * 60_000)
      ],
      keys: ["long-thinking"],
      gaps: []
    },
    {
      name: "thinking observations alongside earlier-settled parallel work",
      source: [
        timelineItem("long-thinking", "thinking", 0, { lastActivityAt: 40 * 60_000 }),
        timelineItem("short-tool", "toolResult", 10 * 60_000, { endedAt: 11 * 60_000 }),
        timelineItem("next-tool", "tool", 41 * 60_000)
      ],
      keys: ["long-thinking"],
      gaps: []
    },
    {
      name: "a real interval after the latest thinking observation",
      source: [
        timelineItem("long-thinking", "thinking", 0, { lastActivityAt: 40 * 60_000 }),
        timelineItem("next-tool", "tool", 71 * 60_000)
      ],
      keys: ["long-thinking", "next-tool"],
      gaps: [{ previousItemId: "long-thinking", nextItemId: "next-tool", durationMs: 31 * 60_000 }]
    },
    {
      name: "an invalid thinking observation falling back to the known start",
      source: [
        timelineItem("thinking-without-time", "thinking", 0, { lastActivityAt: Number.NaN }),
        timelineItem("next-tool", "tool", 41 * 60_000)
      ],
      keys: ["thinking-without-time", "next-tool"],
      gaps: [{ previousItemId: "thinking-without-time", nextItemId: "next-tool", durationMs: 41 * 60_000 }]
    },
    {
      name: "a long tool followed immediately by more work",
      source: [
        timelineItem("long-tool", "toolResult", 0, { endedAt: 40 * 60_000 }),
        timelineItem("next-tool", "tool", 41 * 60_000)
      ],
      keys: ["long-tool"],
      gaps: []
    },
    {
      name: "parallel tools settling out of source order",
      source: [
        timelineItem("long-tool", "toolResult", 0, { endedAt: 60 * 60_000 }),
        timelineItem("short-tool", "toolResult", 10 * 60_000, { endedAt: 11 * 60_000 }),
        timelineItem("next-thinking", "thinking", 61 * 60_000)
      ],
      keys: ["long-tool"],
      gaps: []
    },
    {
      name: "a real interval after the latest parallel completion",
      source: [
        timelineItem("long-tool", "toolResult", 0, { endedAt: 40 * 60_000 }),
        timelineItem("short-tool", "toolResult", 10 * 60_000, { endedAt: 11 * 60_000 }),
        timelineItem("next-tool", "tool", 71 * 60_000)
      ],
      keys: ["long-tool", "next-tool"],
      gaps: [{ previousItemId: "long-tool", nextItemId: "next-tool", durationMs: 31 * 60_000 }]
    },
    {
      name: "a new user boundary resetting the previous turn's completion",
      source: [
        timelineItem("long-tool", "toolResult", 0, { endedAt: 100 * 60_000 }),
        timelineItem("new-user", "user", 20 * 60_000),
        timelineItem("next-tool", "tool", 51 * 60_000)
      ],
      keys: ["long-tool", "new-user", "next-tool"],
      gaps: [{ previousItemId: "new-user", nextItemId: "next-tool", durationMs: 31 * 60_000 }]
    },
    {
      name: "a new user boundary with no usable timestamp retiring the old anchor",
      source: [
        timelineItem("long-tool", "toolResult", 0, { endedAt: 100 * 60_000 }),
        timelineItem("new-user", "user", 20 * 60_000, { createdAt: Number.NaN }),
        timelineItem("next-tool", "tool", 51 * 60_000)
      ],
      keys: ["long-tool", "new-user", "next-tool"],
      gaps: []
    },
    {
      name: "an invalid completion falling back to the known start",
      source: [
        timelineItem("tool-without-end", "toolResult", 0, { endedAt: Number.NaN }),
        timelineItem("next-tool", "tool", 41 * 60_000)
      ],
      keys: ["tool-without-end", "next-tool"],
      gaps: [{ previousItemId: "tool-without-end", nextItemId: "next-tool", durationMs: 41 * 60_000 }]
    }
  ])("uses known activity times for $name", ({ source, keys, gaps }) => {
    const projected = projectTimelineRenderItems(source);

    expect(projected.map((item) => item.key)).toEqual(keys);
    expect(projected.flatMap((item) => item.historyGapBefore === undefined ? [] : [item.historyGapBefore]))
      .toEqual(gaps);
    expect(projected.flatMap((item) => item.childIds)).toEqual(source.map((item) => item.id));
  });

  it("recovers child anchors after prepended history changes the group key", () => {
    const beforePrepend = projectTimelineRenderItems([
      timelineItem("old-anchor", "thinking", 2),
      timelineItem("tool", "tool", 3)
    ]);
    expect(beforePrepend[0]?.key).toBe("old-anchor");

    const afterPrepend = projectTimelineRenderItems([
      timelineItem("prepended", "toolResult", 1),
      timelineItem("old-anchor", "thinking", 2),
      timelineItem("tool", "tool", 3)
    ]);
    expect(afterPrepend[0]?.key).toBe("prepended");
    expect(findTimelineRenderItemIndex(afterPrepend, "old-anchor")).toBe(0);
    expect(findTimelineRenderItemIndex(afterPrepend, "missing")).toBe(-1);
    expect(timelineRenderChildIndex(afterPrepend).get("tool")).toBe(0);
  });
});

function timelineItem(
  id: string,
  kind: TimelineItemView["kind"],
  createdAt: number,
  overrides: Partial<TimelineItemView> = {}
): TimelineItemView {
  return {
    id,
    sequence: BigInt(createdAt),
    kind,
    createdAt,
    ...overrides
  };
}

function partnerDelegationTool(): NonNullable<TimelineItemView["tool"]> {
  return {
    id: "tool-delegation",
    name: "mcp__joko_partners__start_delegation",
    state: "succeeded",
    input: "",
    output: JSON.stringify({
      id: "delegation-one",
      revision: "1",
      requester_partner_id: "partner-one",
      target_partner_id: "partner-two",
      parent_session_id: "session-one",
      target_profile_version: "1",
      target_partner: {
        id: "partner-two",
        display_name: "Nova",
        avatar: "mint-crane",
        status: "active",
        ready: true
      },
      title: "Research",
      objective: "Find the durable answer",
      status: "queued",
      child_session_id: "session-two",
      run_id: "run-one",
      artifact_count: 0,
      created_at: 2_000,
      updated_at: 2_000
    }),
    isError: false
  };
}

function workAt(
  items: readonly ReturnType<typeof projectTimelineRenderItems>[number][],
  index: number
): TimelineWorkRenderItem {
  const item = items[index];
  expect(item?.type).toBe("work");
  return item as TimelineWorkRenderItem;
}
