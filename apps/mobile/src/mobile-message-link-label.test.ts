import { create } from "@bufbuild/protobuf";
import { EventSchema, InlineTextRangeSchema, MessageRole } from "@joko/contracts";
import { describe, expect, it } from "vitest";
import { mobileMessageLinkLabel } from "./mobile-message-link-label";
import { mobileLinkedMessages } from "./mobile-native-intent";
import { mobileSelectionQuoteMarkerLine, mobileVisibleSelectionQuoteText } from "./mobile-composer-document";
import type { TimelineRow } from "./timeline";

const reply = (text: string): TimelineRow => ({ text, id: "m", label: "Assistant", kind: "assistant", sequence: 1n, eventId: "e", completed: true });

describe("message link labels", () => {
  it.each(["👩🏾‍🔬", "🇨🇦", "a\u0301", "👨‍👧‍👦", "☀️"])("keeps the complete %s at the truncation boundary", character => {
    const line = "x".repeat(22) + character;
    expect(mobileMessageLinkLabel(reply(line + "z"))).toBe(line + "z");
    expect(mobileMessageLinkLabel(reply(line + "zz"))).toBe(line + "…");
  });

  it("uses readable image and table text and leaves no media address", () => {
    expect(mobileMessageLinkLabel(reply("# **Map** ![park](joko-media://blobs/image.png)\n\njoko-media://blobs/image.png"))).toBe("Map park");
    expect(mobileMessageLinkLabel(reply("| One | Two |\n| --- | --- |\n| [A](https://a.test) | **B** |"))).toBe("One Two A B");
    expect(mobileMessageLinkLabel(reply("**[Guide](https://example.test/" + "x".repeat(2300) + ")**\nNext"))).toBe("Guide");
  });

  it("resolves only the selected source and keeps accepted quotes out of labels without changing the copy body", () => {
    const original = mobileSelectionQuoteMarkerLine + "\n> Quoted words\n\n**My response**";
    const start = create(EventSchema, { eventId: "start", identity: { sessionId: "task" }, cursor: { sequence: 1n },
      payload: { kind: { case: "messageStarted", value: { messageId: "m", role: MessageRole.USER, userInputAccepted: true,
        userInput: { quotesEncoded: true, parts: [{ content: { case: "text", value: original } }] } } } } });
    const finish = create(EventSchema, { eventId: "finish", identity: { sessionId: "task" }, cursor: { sequence: 2n },
      payload: { kind: { case: "messageCompleted", value: { messageId: "m", role: MessageRole.USER } } } });
    const events = [start, finish];
    expect(mobileLinkedMessages(events, "other")).toEqual([]);
    const [linked] = mobileLinkedMessages(events, "task");
    expect(linked!.startedEventId).toBe("start");
    expect(mobileMessageLinkLabel(linked!.row)).toBe("My response");
    expect(linked!.row.copySource!.body).toBe("> Quoted words\n\n**My response**");
    expect(mobileVisibleSelectionQuoteText("> literal\n" + original, [], "message-link")).toBe("> literal\n\n**My response**");
    const paste = create(InlineTextRangeSchema, { start: 0, end: original.length, display: "Pasted text" });
    expect(mobileVisibleSelectionQuoteText(original, [paste], "message-link")).toBe(original);
    expect(mobileMessageLinkLabel({ ...linked!.row, messageLinkBody: "", copySource: { body: "> quote", attachmentNames: ["notes.md", "doc.pdf"] } }))
      .toBe("notes.md · doc.pdf");
  });
});
