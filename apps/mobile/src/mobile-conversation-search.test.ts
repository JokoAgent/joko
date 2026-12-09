import { create } from "@bufbuild/protobuf";
import { SessionMessageSearchMatchSchema } from "@joko/contracts";
import { describe, expect, it, vi } from "vitest";
import { findMobileConversationSearchHits, nextConversationSearchIndex } from "./mobile-conversation-search";
import { collectSessionMessageSearchPages } from "./network";
import type { TimelineRow } from "./timeline";
import type { MobileWorkGroup } from "./mobile-work-projection";

const row = (id: string, text: string, extra: Partial<TimelineRow> = {}): TimelineRow => ({ id, eventId: `event/${id}`, label: "Reply",
  sequence: 1n, kind: "assistant", text, completed: true, ...extra });

describe("loaded conversation search", () => {
  it("finds one hit per collapsed parent and excludes pending and hidden inputs", () => {
    const child = row("child", "Alpha\n   beta");
    const group: MobileWorkGroup<TimelineRow> = { id: "work", eventId: "event/work", sequence: 1n, kind: "work", text: "", label: "Work",
      completed: true, streaming: false, children: [child, row("second", "ALPHA BETA")] };
    expect(findMobileConversationSearchHits([group, row("pending", "alpha beta", { optimistic: true }),
      row("internal", "alpha beta", { internalInput: true }), row("visible", "Alpha beta")], " aLpHa\tBETA ")).toEqual([
      { itemKey: "work", sourceKey: "child" }, { itemKey: "visible", sourceKey: "visible" }
    ]);
    expect(findMobileConversationSearchHits([group], " \n ")).toEqual([]);
  });

  it("searches loaded tool results and image names and keeps detached task cards in display order", () => {
    const tool = row("tool", "", { kind: "tool", tool: { scopeKey: "tool", name: "file.read", state: "succeeded", input: "Document",
      output: "Finished the document", error: "", inputTruncated: false, inputRedacted: false, outputTruncated: false } });
    const image = row("image", "", { images: [{ pageId: "image", title: "Document.png", mediaType: "image/png", byteSize: 1, sha256Hex: "a".repeat(64) }] });
    expect(findMobileConversationSearchHits([tool, image], "document", [{ itemKey: "delegated/task", sourceKey: "task", text: "Document analysis" }])).toEqual([
      { itemKey: "tool", sourceKey: "tool" }, { itemKey: "image", sourceKey: "image" }, { itemKey: "delegated/task", sourceKey: "task" }
    ]);
  });

  it("wraps in both directions and keeps an empty result non-navigable", () => {
    expect(nextConversationSearchIndex(3, 2, "next")).toBe(0);
    expect(nextConversationSearchIndex(3, 0, "previous")).toBe(2);
    expect(nextConversationSearchIndex(0, 0, "next")).toBe(-1);
  });

  it("honors explicit phrases, single-message conjunctions, literal C++, and empty explicit queries", () => {
    const rows = [
      row("phrase", "Observed a Login\n  Error on startup"),
      row("split", "Login retry error after clearing cache"),
      row("zh-phrase", "客户端 登录 失败 请重试"),
      row("zh-split", "客户端 登录 超时导致 失败"),
      row("cpp", "Built C++ toolchain")
    ];
    expect(findMobileConversationSearchHits(rows, '"login error"').map(hit => hit.itemKey)).toEqual(["phrase"]);
    expect(findMobileConversationSearchHits(rows, "\u201c登录 失败\u201d").map(hit => hit.itemKey)).toEqual(["zh-phrase"]);
    expect(findMobileConversationSearchHits(rows, "login + cache").map(hit => hit.itemKey)).toEqual(["split"]);
    expect(findMobileConversationSearchHits(rows, "C++").map(hit => hit.itemKey)).toEqual(["cpp"]);
    expect(findMobileConversationSearchHits(rows, '""')).toEqual([]);
    expect(findMobileConversationSearchHits(rows, "+")).toEqual([]);
  });

  it("enforces explicit snippet verification and poolCapped disclosure against legacy querySyntaxVersion 0 hosts", async () => {
    const readLegacyPage = vi.fn(async () => ({
      matches: [
        create(SessionMessageSearchMatchSchema, { sessionId: "partial-a", eventId: "e1", snippet: "login succeeded" }),
        create(SessionMessageSearchMatchSchema, { sessionId: "partial-b", eventId: "e2", snippet: "cache cleared" }),
        create(SessionMessageSearchMatchSchema, { sessionId: "together", eventId: "e3", snippet: "login failed before cache warmup" })
      ],
      nextPageToken: "",
      totalSize: 3n,
      poolCapped: false,
      vectorUsed: true,
      querySyntaxVersion: 0
    }));
    const legacy = await collectSessionMessageSearchPages(readLegacyPage, "login + cache");
    expect(legacy.matches.map(item => item.sessionId)).toEqual(["together"]);
    expect(legacy.poolCapped).toBe(true);
    expect(legacy.vectorUsed).toBe(false);

    const readCurrentPage = vi.fn(async () => ({
      matches: [
        create(SessionMessageSearchMatchSchema, { sessionId: "verified-by-host", eventId: "e4", snippet: "truncated window" })
      ],
      nextPageToken: "",
      totalSize: 1n,
      poolCapped: false,
      vectorUsed: false,
      querySyntaxVersion: 1
    }));
    const current = await collectSessionMessageSearchPages(readCurrentPage, "login + cache");
    expect(current.matches.map(item => item.sessionId)).toEqual(["verified-by-host"]);
    expect(current.poolCapped).toBe(false);
  });
});
