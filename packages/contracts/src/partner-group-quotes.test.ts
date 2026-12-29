import { expect, it } from "vitest";
import { inspectPartnerGroupMentions } from "./partner-group-mentions.js";
import { inspectNetworkMentions } from "./partner-network-mentions.js";
import { clipGroupSelection, formatGroupQuotes, groupMessageCopyText, groupOwnWords, parseGroupQuotes } from "./partner-group-quotes.js";

it("copies attributed human excerpts without silent mention guards or Markdown transport markers", () => {
  const quotes = [{ author: "A", text: "@Everyone\nline two" }, { author: "@B", text: "at 7:00" }];
  const text = formatGroupQuotes(quotes, "reply");
  expect(groupMessageCopyText(text, true)).toBe("A: @Everyone\nline two\n\n@B: at 7:00\n\nreply");
  expect(groupMessageCopyText(text, false)).toBe(text);
  expect(groupMessageCopyText(formatGroupQuotes([quotes[0]!], ""), true)).toBe("A: @Everyone\nline two");
  for (const raw of ["  > body\n\ntext", "> A: \uFEFFbad\rheader"]) expect(groupMessageCopyText(raw, true)).toBe(raw);
});

it("round-trips separate multiline selections, silencing author, member and broadcast tags without hiding the reply", () => {
  const snippets = [{ author: " Ze\n @All ", text: "\r\n  @Ann\r\n\r\n@Bots \r" }, { author: "李", text: "> 复查 @\uFEFF所有人" }];
  const encoded = formatGroupQuotes(snippets, "  @Bo answer  ");
  expect(encoded).toBe("> Ze @\uFEFFAll: \uFEFF  @\uFEFFAnn\n>\n> @\uFEFFBots \n\n> 李: \uFEFF> 复查 @\uFEFF所有人\n\n@Bo answer");
  const parsed = parseGroupQuotes(encoded);
  expect(parsed).toEqual({ quotes: [{ author: "Ze @All", text: "  @Ann\n\n@Bots " }, { author: "李", text: "> 复查 @所有人" }], body: "@Bo answer" });
  expect(formatGroupQuotes(parsed.quotes, parsed.body)).toBe(encoded);
  expect(groupOwnWords(encoded)).toBe("@Bo answer");
  expect(inspectNetworkMentions(encoded, { members: [{ name: "Ann", actorId: "a" }, { name: "Bo", actorId: "b" }],
    allLabels: ["All"], allPartnerLabels: ["Bots"] }).mentions).toEqual({ all: false, allPartners: false, actorIds: ["b"] });
  expect(inspectPartnerGroupMentions(encoded, { members: [{ name: "Ann", partnerId: "a" }, { name: "Bo", partnerId: "b" }] }).mentions)
    .toEqual({ all: false, partnerIds: ["b"] });
});

it("uses attributed selections for a quote-only title and leaves ordinary Markdown and plain drafts untouched", () => {
  const quote = formatGroupQuotes([{ author: "L", text: "@all" }, { author: "S", text: "two" }], "");
  expect(groupOwnWords(quote)).toBe("L: @all\nS: two");
  expect(inspectPartnerGroupMentions(quote, { members: [] }).mentions).toEqual({ all: false, partnerIds: [] });
  for (const body of ["> L: @Ann\n\nplain", "first\n\n" + quote, "  untouched  "]) {
    expect(formatGroupQuotes([], body)).toBe(body);
    expect(parseGroupQuotes(body)).toEqual({ quotes: [], body });
    expect(groupOwnWords(body)).toBe(body);
  }
});

it("bounds selections on UTF-16 boundaries even after restoring the encoded draft", () => {
  const head = "x".repeat(3999), long = head + "🙂z";
  expect(clipGroupSelection(long)).toBe(head + "…");
  expect(clipGroupSelection(head + "y")).toBe(head + "y");
  const encoded = formatGroupQuotes([{ author: "Sam", text: long }], "go");
  expect(parseGroupQuotes(encoded).quotes[0]?.text).toBe(head + "…");
  expect(formatGroupQuotes(parseGroupQuotes(encoded).quotes, "go")).toBe(encoded);
});
