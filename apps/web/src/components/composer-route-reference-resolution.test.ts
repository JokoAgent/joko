// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { readReferencedMessage, referencedTimelineText } from "../referenced-message.js";
import { SELECTION_QUOTE_BLOCK_MARKER_LINE } from "../selection-quote.js";
import { resolveComposerRouteReferenceFromRuntime } from "./composer-route-reference-runtime.js";
import { ComposerRouteReferenceNode, type ComposerRouteReferenceAttrs } from "./ComposerRouteReferenceNode.js";
import {
  COMPOSER_MESSAGE_REFERENCE_LABEL_LIMIT,
  COMPOSER_MESSAGE_REFERENCE_TEXT_LIMIT,
  resolveComposerRouteReferences,
  seedComposerRouteReference,
  shortComposerReferenceId
} from "./composer-route-reference-resolution.js";

const editors: Editor[] = [];

function editor(attrs: ComposerRouteReferenceAttrs): Editor {
  const instance = new Editor({
    element: document.createElement("div"),
    extensions: [Document, Paragraph, Text, ComposerRouteReferenceNode],
    content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "composerRouteReference", attrs }] }] }
  });
  editors.push(instance);
  return instance;
}

function firstAttrs(instance: Editor): ComposerRouteReferenceAttrs {
  return (instance.getJSON().content?.[0]?.content?.[0] as { readonly attrs?: ComposerRouteReferenceAttrs } | undefined)?.attrs as ComposerRouteReferenceAttrs;
}

afterEach(() => {
  for (const instance of editors.splice(0)) instance.destroy();
});

describe("composer route reference resolution", () => {
  it("uses a two-sided compact id and preserves an explicit task label", () => {
    expect(shortComposerReferenceId("ee59672a-5591-48a7-a44d-aa97e3808c64")).toBe("ee59672a…8c64");
    expect(seedComposerRouteReference({
      kind: "session",
      href: "#/tasks/task-1",
      label: "[WIP] owner@example.test",
      sessionId: "task-1"
    })).toEqual({
      attrs: {
        kind: "session",
        display: "WIP owner＠example.test",
        serialized: "[WIP owner＠example.test](#/tasks/task-1)",
        reference: "task-1",
        href: "#/tasks/task-1"
      }
    });
  });

  it("ignores a task label for a message anchor and keeps its wire link bare", () => {
    const seeded = seedComposerRouteReference({
      kind: "session",
      href: "#/tasks/task-1?message=message-123456789",
      label: "Task title",
      sessionId: "task-1",
      messageId: "message-123456789"
    });
    expect(seeded.attrs).toMatchObject({
      display: "message-…6789",
      serialized: "#/tasks/task-1?message=message-123456789"
    });
    expect(seeded.pending?.target.kind).toBe("message");
  });

  it("patches a resolved task title without adding it to a user's explicit label", async () => {
    const seeded = seedComposerRouteReference({ kind: "session", href: "#/tasks/task-123456789", label: null, sessionId: "task-123456789" });
    const instance = editor(seeded.attrs);
    resolveComposerRouteReferences(instance.view, [seeded.pending!], async () => "[Resolved] owner@example.test");
    await vi.waitFor(() => expect(firstAttrs(instance).display).toBe("Resolved owner＠example.test"));
    expect(firstAttrs(instance).serialized).toBe("[Resolved owner＠example.test](#/tasks/task-123456789)");
  });

  it("keeps a bounded message body as semantics while showing a compact label", async () => {
    const href = "#/tasks/task-1?event=event-123456789";
    const seeded = seedComposerRouteReference({ kind: "session", href, label: null, sessionId: "task-1", eventId: "event-123456789" });
    const instance = editor(seeded.attrs);
    const body = `first\n\n${"x".repeat(COMPOSER_MESSAGE_REFERENCE_TEXT_LIMIT + 500)}`;
    resolveComposerRouteReferences(instance.view, [seeded.pending!], async () => body);
    await vi.waitFor(() => expect(firstAttrs(instance).semanticTextTruncated).toBe(true));
    const attrs = firstAttrs(instance);
    expect(attrs.display).toHaveLength(COMPOSER_MESSAGE_REFERENCE_LABEL_LIMIT);
    expect(attrs.semanticText).toHaveLength(COMPOSER_MESSAGE_REFERENCE_TEXT_LIMIT);
    expect(attrs.serialized).toBe(href);
  });

  it("uses a resolved project name for display but preserves the bare project wire", async () => {
    const href = "#/projects/project-123456789";
    const seeded = seedComposerRouteReference({ kind: "project", href, label: null, projectId: "project-123456789" });
    const instance = editor(seeded.attrs);
    resolveComposerRouteReferences(instance.view, [seeded.pending!], async () => "Project Alpha");
    await vi.waitFor(() => expect(firstAttrs(instance).display).toBe("Project Alpha"));
    expect(firstAttrs(instance).serialized).toBe(href);
  });
});

it("keeps private quote markers and completion metadata out of labels without rewriting semantic reference text", async () => {
  const target = { sessionId: "task", messageId: "m", eventId: "e" };
  const text = SELECTION_QUOTE_BLOCK_MARKER_LINE + "\r\n> Selected words\r\nMy answer";
  const row = { id: "m", sourceEventId: "e", sequence: 3n, createdAt: 1, kind: "user" as const, text, quotesEncoded: true };
  expect(referencedTimelineText([row], target, "label")).toBe("> Selected words\nMy answer");
  expect(referencedTimelineText([{ ...row, quotesEncoded: false }], target, "label")).toBe(text);
  expect(referencedTimelineText([row], target, "body")).toBe(text);
  const assistant = { ...row, kind: "assistant" as const, text: 'Result\n{"goal_status":"completed"}' };
  const reader = { loadSessionTimelineAround: vi.fn(async () => [assistant]), getSessionTree: vi.fn() };
  await expect(readReferencedMessage(reader, target, "label")).resolves.toBe("Result");
  await expect(readReferencedMessage(reader, target, "body")).resolves.toBe(assistant.text);
  expect(reader.getSessionTree).not.toHaveBeenCalled();
  const native = { sessionId: target.sessionId, messageId: target.messageId };
  reader.getSessionTree.mockResolvedValue({ roots: [{ id: "m", kind: "message", role: "assistant", text: assistant.text, children: [] }] });
  await expect(readReferencedMessage(reader, native, "label")).resolves.toBe("Result");
  await expect(readReferencedMessage(reader, native, "body")).resolves.toBe(assistant.text);
  reader.getSessionTree.mockResolvedValue({ roots: [{ id: "m", kind: "message", role: "user", text, children: [] }] });
  await expect(readReferencedMessage(reader, native, "label")).resolves.toBe(text);
});

it("requires both message and event on the original connection even when a native entry or another event matches", async () => {
  const title = "joko://task/task?server=node";
  const target = { kind: "message" as const, href: title + "&message=m&event=e", sessionId: "task", messageId: "m", eventId: "e" };
  const exact = { id: "m", sourceEventId: "e", kind: "assistant", text: "exact" };
  const wrong = [{ ...exact, sourceEventId: "another" }, { ...exact, id: "other", nativeEntryId: "m" }];
  const profile = { id: "profile", serverId: "node" };
  const state = { ready: true, connectionState: "connected", activeProfile: profile, connectionGeneration: 1,
    snapshot: { sessions: [{ id: "task", generation: 1n }], targets: [{ id: "work", name: "Original" }],
      timelineBySession: new Map([["task", wrong]]) } };
  const around = vi.fn(async () => wrong);
  const tree = vi.fn();
  const read = () => ({ state, loadSessionTimelineAround: around, getSessionTree: tree } as unknown as AppController);
  const hash = "#/tasks/task?message=m&event=e";
  const project = { kind: "project" as const, href: "#/projects/work?profile=peer", projectId: "work" };
  await expect(resolveComposerRouteReferenceFromRuntime(read, project, "Untitled")).resolves.toBeNull();
  const publicProject = { ...project, href: "joko://project/work?server=node" };
  await expect(resolveComposerRouteReferenceFromRuntime(read, publicProject, "Untitled")).resolves.toBe("Original");
  await expect(resolveComposerRouteReferenceFromRuntime(read, { ...project, href: "joko://project/work?server=other" }, "Untitled")).resolves.toBeNull();
  state.ready = false;
  await expect(resolveComposerRouteReferenceFromRuntime(read, publicProject, "Untitled")).resolves.toBeNull();
  state.ready = true;
  await expect(resolveComposerRouteReferenceFromRuntime(read, {
    ...project, href: "#/projects/work?profile=profile"
  }, "Untitled")).resolves.toBe("Original");
  for (const href of [target.href.replace("node", "other"), target.href + "&profile=peer", target.href + "&event=dup",
    hash + "&profile=peer", "https://joko.test/?profile=peer" + hash, hash + "&server=other",
    hash + "&profile=profile&profile=peer", "https://joko.test/?profile=peer" + hash + "&profile=profile",
    hash + "&profile=", hash.replace("task?", "unrelated?"), hash.replace("event=e", "event=wrong")]) {
    await expect(resolveComposerRouteReferenceFromRuntime(read, { ...target, href }, "Untitled")).resolves.toBeNull();
  }
  expect(around).not.toHaveBeenCalled();
  await expect(resolveComposerRouteReferenceFromRuntime(read, target, "Untitled")).resolves.toBeNull();
  expect(around).toHaveBeenCalledExactlyOnceWith("task", "e", 160);
  around.mockResolvedValue([exact]);
  await expect(resolveComposerRouteReferenceFromRuntime(read, target, "Untitled")).resolves.toBe("exact");
  await expect(resolveComposerRouteReferenceFromRuntime(read, {
    ...target, href: "https://joko.test/?server=node" + hash + "&profile=profile"
  }, "Untitled")).resolves.toBe("exact");
  const pending = resolveComposerRouteReferenceFromRuntime(read, target, "Untitled");
  state.connectionGeneration++;
  await expect(pending).resolves.toBeNull();
  expect(tree).not.toHaveBeenCalled();
});
