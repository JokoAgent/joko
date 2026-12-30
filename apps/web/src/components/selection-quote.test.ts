// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { boundedTimelineSelectionText, SelectionQuoteButton, TIMELINE_SELECTION_QUOTE_MAX_CHARS } from "./SelectionQuoteButton.js";

describe("timeline selection quotes", () => {
  it("preserves indentation, strips only outer newlines, and bounds selected text", () => {
    expect(boundedTimelineSelectionText("\n  const value = 1;\n")).toBe("  const value = 1;");
    expect(boundedTimelineSelectionText(" \n ")).toBeUndefined();
    const bounded = boundedTimelineSelectionText("x".repeat(TIMELINE_SELECTION_QUOTE_MAX_CHARS + 20));
    expect(bounded).toBe(`${"x".repeat(TIMELINE_SELECTION_QUOTE_MAX_CHARS)}…`);
    const beforeEmoji = "x".repeat(TIMELINE_SELECTION_QUOTE_MAX_CHARS - 1);
    expect(boundedTimelineSelectionText(beforeEmoji + "🌲end")).toBe(beforeEmoji + "…");
  });

  it.each(["Add to chat", "Ask in a side chat"])("uses the current DOM range when activating %s", async label => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.body.appendChild(document.createElement("div"));
    const container = document.body.appendChild(document.createElement("div"));
    const article = container.appendChild(document.createElement("article"));
    article.dataset.selectionQuoteMessageId = "assistant-message";
    article.dataset.selectionQuoteSourceEventId = "reply-event";
    article.dataset.selectionQuoteRole = "assistant";
    const message = article.appendChild(document.createTextNode("Old phrase, new phrase"));
    const selection = window.getSelection()!;
    const select = (start: number, end: number) => {
      selection.setBaseAndExtent(message, start, message, end);
      Object.defineProperty(selection.getRangeAt(0), "getClientRects", { configurable: true, value: () => [new DOMRect(120, 100, 60, 16)] });
    };
    const root = createRoot(host), add = vi.fn(), side = vi.fn();
    try {
      await act(async () => root.render(createElement(SelectionQuoteButton, {
        sessionId: "session", containerRef: { current: container }, label: "Add to chat", onCommit: add,
        sideChatLabel: "Ask in a side chat", onAskSideChat: side
      })));
      await act(async () => {
        select(0, 10);
        document.dispatchEvent(new MouseEvent("mouseup"));
        await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      });
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>(".selection-quote-button"))
        .find(candidate => candidate.textContent === label)!;
      expect(button).toBeDefined();
      await act(async () => {
        select(12, 22);
        document.dispatchEvent(new Event("selectionchange"));
        button.click();
      });
      const consume = label === "Add to chat" ? add : side;
      expect(consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: "session", messageId: "assistant-message", sourceEventId: "reply-event", text: "new phrase"
      }));
      expect(selection.rangeCount).toBe(0);
    } finally {
      selection.removeAllRanges();
      await act(async () => root.unmount());
      host.remove();
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it.each(["ordinary", "rich", "boundary"])("commits the %s native range in message order and refuses a span across a tool row", async markup => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    let activateMenu: (() => void) | undefined;
    vi.stubGlobal("jokoDesktop", { selectionContextMenu: { onAddToChat(callback: () => void) {
      activateMenu = callback;
      return () => { activateMenu = undefined; };
    } } });
    const host = document.body.appendChild(document.createElement("div"));
    const stream = document.body.appendChild(document.createElement("div"));
    const rows = stream.appendChild(document.createElement("div"));
    const addRow = (index: number, role: "user" | "assistant", text: string) => {
      const row = rows.appendChild(document.createElement("div"));
      row.className = "timeline__row";
      row.dataset.index = String(index);
      const message = row.appendChild(document.createElement("article"));
      message.dataset.selectionQuoteMessageId = role;
      message.dataset.selectionQuoteSourceEventId = `${role}-event`;
      message.dataset.selectionQuoteRole = role;
      const body = message.appendChild(document.createElement("div"));
      body.dataset.selectionQuoteBody = "";
      const content = body.appendChild(document.createTextNode(text));
      message.appendChild(document.createElement("footer")).textContent = "Copy and other message actions";
      return { row, content };
    };
    const prefix = markup === "rich" ? "Intro\n\nAlpha\nBeta\n\nName\tValue\nOne\tTwo\nSummary\nProject Done\n" : "";
    const questionText = markup === "boundary" ? "x".repeat(TIMELINE_SELECTION_QUOTE_MAX_CHARS - 2) : "Key question.";
    const question = addRow(1, "user", "Unselected. " + questionText);
    const answer = addRow(2, "assistant", markup === "boundary" ? "A🌲reply." : "Key reply. Unselected.");
    if (markup === "rich") {
      const section = document.createElement("section");
      section.innerHTML = "<p>Intro</p><p>Alpha<br>Beta</p>"
        + "<span style='display:none'>hidden</span><span style='user-select:none'>toolbar</span>"
        + "<button>Copy</button><select><option>private</option></select>"
        + "<table><tbody><tr><th>Name</th><th>Value</th></tr><tr><td>One</td><td>Two</td></tr></tbody></table>"
        + "<details><summary>Summary</summary>Collapsed</details>"
        + "<div style='display:flex;gap:8px'><div>Project</div><div>Done</div></div>";
      answer.content.before(section);
    }
    const selection = window.getSelection()!;
    const select = (): void => {
      selection.setBaseAndExtent(answer.content, markup === "boundary" ? answer.content.length : "Key reply.".length, question.content, "Unselected. ".length);
      Object.defineProperty(selection.getRangeAt(0), "getClientRects", { configurable: true, value: () => [new DOMRect(120, 100, 60, 16)] });
    };
    const root = createRoot(host), add = vi.fn(), addRange = vi.fn();
    try {
      await act(async () => root.render(createElement(SelectionQuoteButton, {
        sessionId: "session", containerRef: { current: stream }, label: "Add to chat", onCommit: add, onCommitMessageRange: addRange
      })));
      await act(async () => { select(); activateMenu!(); });
      expect(addRange).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ sessionId: "session", messageId: "user", sourceEventId: "user-event", role: "user", text: questionText }),
        expect.objectContaining({ sessionId: "session", messageId: "assistant", sourceEventId: "assistant-event", role: "assistant", text: markup === "boundary" ? "A…" : prefix + "Key reply." })
      ]);
      expect(selection.rangeCount).toBe(0);

      const tool = rows.insertBefore(document.createElement("div"), answer.row);
      tool.className = "timeline__row";
      tool.dataset.index = "2";
      tool.textContent = "Tool output";
      answer.row.dataset.index = "3";
      await act(async () => { select(); activateMenu!(); });
      expect(addRange).toHaveBeenCalledOnce();
      expect(add).not.toHaveBeenCalled();
      expect(selection.rangeCount).toBe(1);
    } finally {
      selection.removeAllRanges();
      await act(async () => root.unmount());
      host.remove();
      stream.remove();
      vi.unstubAllGlobals();
    }
  });
});
