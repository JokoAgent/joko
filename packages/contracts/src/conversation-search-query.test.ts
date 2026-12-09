import { describe, expect, it } from "vitest";
import {
  CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION,
  enforceExplicitMessageSearchMatches,
  matchExplicitConversationSearchText,
  parseConversationSearchQuery,
  setConversationSearchAll,
  tokenizeConversationSearchQuery
} from "./conversation-search-query.js";

describe("conversation-search-query", () => {
  it("parses paired ASCII and curly quotes, standalone '+', and literal punctuation terms", () => {
    expect(tokenizeConversationSearchQuery('C++ \u201c登录 失败\u201d + "login error"')).toEqual([
      "C++",
      "\u201c登录 失败\u201d",
      "+",
      "\"login error\""
    ]);
    const parsed = parseConversationSearchQuery('C++ \u201c登录 失败\u201d + 缓存');
    expect(parsed).toEqual({
      all: true,
      explicit: true,
      terms: [
        { raw: "C++", text: "C++", quoted: false },
        { raw: "\u201c登录 失败\u201d", text: "登录 失败", quoted: true },
        { raw: "缓存", text: "缓存", quoted: false }
      ]
    });
  });

  it("handles unclosed quotes and empty explicit queries deterministically", () => {
    const unclosed = parseConversationSearchQuery('Hello" OR *');
    expect(unclosed.explicit).toBe(false);
    expect(unclosed.all).toBe(false);
    expect(unclosed.terms.map((term) => term.text)).toEqual(["Hello\"", "OR", "*"]);

    expect(parseConversationSearchQuery('""')).toEqual({ all: false, explicit: true, terms: [] });
    expect(parseConversationSearchQuery("\u201c\u201d")).toEqual({ all: false, explicit: true, terms: [] });
    expect(parseConversationSearchQuery("+")).toEqual({ all: true, explicit: true, terms: [] });
  });

  it("toggles all-keywords mode while preserving quoted phrases", () => {
    expect(setConversationSearchAll('"login error" + cache', false)).toBe('"login error" cache');
    expect(setConversationSearchAll('"login error" cache', true)).toBe('+ "login error" cache');
    expect(setConversationSearchAll("", true)).toBe("+");
    expect(setConversationSearchAll("+", false)).toBe("");
  });

  it("matches contiguous phrases and single-message conjunctions accurately", () => {
    const phrase = parseConversationSearchQuery('"login error"');
    expect(matchExplicitConversationSearchText("User saw a Login Error on startup", phrase)).toEqual({
      score: 1,
      ranges: [{ start: 11, end: 22 }]
    });
    expect(matchExplicitConversationSearchText("User saw login, then error", phrase)).toBeNull();

    const both = parseConversationSearchQuery("登录 + 缓存");
    expect(matchExplicitConversationSearchText("登录后立即清理缓存", both)?.score).toBe(2);
    expect(matchExplicitConversationSearchText("登录失败", both)).toBeNull();
  });

  it("enforces explicit matching only against legacy querySyntaxVersion < 1 responses", () => {
    const legacy = enforceExplicitMessageSearchMatches(
      {
        matches: [{ snippet: "alpha only" }, { snippet: "beta only" }, { snippet: "alpha and beta together" }],
        poolCapped: false,
        vectorUsed: true
      },
      "alpha + beta"
    );
    expect(legacy).toEqual({
      matches: [{ snippet: "alpha and beta together" }],
      poolCapped: true,
      vectorUsed: false
    });

    const v1 = enforceExplicitMessageSearchMatches(
      {
        matches: [{ snippet: "truncated snippet where match was outside window" }],
        poolCapped: false,
        vectorUsed: false,
        querySyntaxVersion: CONVERSATION_SEARCH_QUERY_SYNTAX_VERSION
      },
      "alpha + beta"
    );
    expect(v1.matches).toHaveLength(1);
    expect(v1.poolCapped).toBe(false);
  });
});
