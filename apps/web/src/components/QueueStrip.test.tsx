// @vitest-environment jsdom
import { act, createRef } from "react";
import { create } from "@bufbuild/protobuf";
import { SharedTaskAuthorSchema } from "@joko/contracts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController, ControllerState } from "../controller.js";
import type { QueueControlView, QueueItemView } from "../model.js";
import { SELECTION_QUOTE_BLOCK_MARKER_LINE } from "../selection-quote.js";
import { isHiddenSystemQueueItem, QueueStrip, type QueueStripActions } from "./QueueStrip.js";
import type { RunAction } from "./types.js";

let root: Root | undefined;
beforeAll(() => { (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined;
  Reflect.deleteProperty(document, "elementFromPoint");
  vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren();
});
const item = (id: string, ordinal: number): QueueItemView => ({ id, ordinal, sessionId: "task", revision: 1n, generation: 1n,
  source: "user", mode: "followUp", text: `Queued ${id}`, state: "accepted", editLocked: false, createdAt: ordinal });
const initial = [item("first", 0), item("second", 1)];
const api = () => ({
  state: { sessionAccess: undefined } as Pick<ControllerState, "sessionAccess">,
  setQueueItemEditLock: vi.fn< AppController["setQueueItemEditLock"]>().mockResolvedValue(undefined),
  setQueueInteractionLock: vi.fn< AppController["setQueueInteractionLock"]>().mockResolvedValue(undefined),
  editQueueItem: vi.fn< AppController["editQueueItem"]>().mockResolvedValue(undefined),
  reorderQueueItem: vi.fn< AppController["reorderQueueItem"]>().mockResolvedValue(undefined),
  cancelQueueItem: vi.fn< AppController["cancelQueueItem"]>().mockResolvedValue(undefined),
  setQueueItemHold: vi.fn<AppController["setQueueItemHold"]>().mockResolvedValue(undefined),
  retry: vi.fn<AppController["retry"]>().mockResolvedValue(undefined),
  steerQueueItemNow: vi.fn< AppController["steerQueueItemNow"]>().mockResolvedValue(undefined),
  pauseQueue: vi.fn< AppController["pauseQueue"]>().mockResolvedValue(undefined),
  resumeQueue: vi.fn< AppController["resumeQueue"]>().mockResolvedValue(undefined)
});
async function fixture(partner = false) {
  const controller = api();
  const actions = createRef<QueueStripActions>();
  const failures: unknown[] = [];
  const runAction: RunAction = (_key, action) => { void action().catch((error: unknown) => failures.push(error)); };
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  const render = async (items = initial, owner = controller, control?: QueueControlView, steerSupported = true) => act(async () => root!.render(<QueueStrip sessionId="task" items={items} control={control}
    controller={owner as unknown as AppController} supportedDispositions={["prompt", "followUp", "steer"]} steerSupported={steerSupported} runAction={runAction} t={(key) => key}
    partnerOwnerKey={partner ? "owner" : undefined} expanded={false} onExpandedChange={vi.fn()} actionsRef={actions} />));
  await render();
  const row = (id = "first") => host.querySelector<HTMLElement>(`[data-queue-item-id="${id}"]`)!;
  const button = (label: string, id = "first") => [...row(id).querySelectorAll<HTMLButtonElement>("button")].find((value) => value.getAttribute("aria-label") === label || value.textContent === label)!;
  return { host, controller, failures, render, row, button, actions };
}
it("attributes a queued task letter without turning a paired sender into a local task", async () => {
  const f = await fixture();
  await f.render([{ ...initial[0]!, source: "backend", taskMessageSource: { senderSessionId: "private-task", senderSessionTitle: "Draft review" } },
    { ...initial[1]!, source: "backend", taskMessageSource: { senderSessionId: "private-task", senderDeviceId: "private-device", replyUnavailable: true } }]);
  expect(f.row().textContent).toContain("From task Draft review");
  expect(f.row("second").textContent).toContain("Task on another computer");
  expect(f.host.textContent).not.toContain("private-");
  expect(f.row("second").querySelector("a")).toBeNull();
});
it("keeps a group reply visible beside a queued task letter without assigning a source task", async () => {
  const f = await fixture(true);
  const groupReply = { hostServerId: "private-host", roomId: "private-group", joinId: "private-join", groupName: "Review room",
    speakerId: "private-speaker", speakerName: "Visitor", messageId: "private-answer", threadRootId: "private-question" };
  await f.render([{ ...initial[0]!, source: "backend", text: "First line\nUse plan B.", taskMessageSource: { senderSessionId: "", groupReply } }]);
  expect(f.row().textContent).toContain("From group Review room · Visitor");
  expect(f.row().textContent).toContain("Use plan B.");
  expect(f.row().textContent).not.toContain("private-");
  expect(f.row().querySelector("a, button[aria-expanded]")).toBeNull();
});
it("folds a queued task letter only in a Partner conversation and retains its attachments", async () => {
  const f = await fixture(true);
  const letter = { ...initial[0]!, source: "backend" as const, text: "\n First line \nDetails on the next line",
    taskMessageSource: { senderSessionId: "private-task", senderSessionTitle: "Draft review" },
    attachments: [{ kind: "file" as const, label: "Brief.pdf" }] };
  await f.render([letter, initial[1]!]);
  const toggle = () => f.row().querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  expect(f.row().textContent).toContain("First line");
  expect(f.row().textContent).not.toContain("Details on the next line");
  expect(f.row().textContent).toContain("Brief.pdf");
  expect(f.row("second").querySelector("button[aria-expanded]")).toBeNull();
  expect(toggle().textContent).toContain("Draft review");
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("true");
  expect(f.row().textContent).toContain("Details on the next line");
  await f.render([{ ...letter, revision: 2n, text: "Revised\nNew details" }]);
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(f.row().textContent).not.toContain("New details");
  expect(f.controller.editQueueItem).not.toHaveBeenCalled();
});
it("keeps the Host participant visible in a queue preview while withholding identifiers and foreign names", async () => {
  const f = await fixture();
  const author = create(SharedTaskAuthorSchema, { sessionId: "task", memberId: "private-member", shareId: "private-share",
    memberGeneration: 2n, shareGeneration: 1n, displayName: "  Ana\n👩‍💻 " });
  await f.render([{ ...initial[0]!, sharedTaskAuthor: author }, initial[1]!]);
  expect(f.row().querySelector(".queue-input-preview bdi")?.textContent).toBe("Ana 👩‍💻");
  expect(f.row("second").querySelector(".queue-input-preview bdi")).toBeNull();
  for (const fields of [{ sessionId: "other" }, { memberGeneration: 0n }, { shareGeneration: 0n }, { displayName: "\u200b" },
    { displayName: "private-\u00admember" }, { displayName: "private-share" }]) {
    const sharedTaskAuthor = create(SharedTaskAuthorSchema, { ...author, ...fields });
    await f.render([{ ...initial[0]!, sharedTaskAuthor, state: "failed" }]);
    expect(f.row().querySelector(".queue-input-preview bdi")?.textContent).toBe("timeline.sharedParticipant");
    expect(f.row().textContent).toContain("Queued first");
    expect(f.row().textContent).not.toMatch(/Ana|private-/u);
    expect(sharedTaskAuthor).toMatchObject(fields);
  }
  await f.render([{ ...initial[0]!, sharedTaskAuthor: create(SharedTaskAuthorSchema,
    { ...author, displayName: "a".repeat(78) + "🙌 and more" }) }]);
  expect(f.row().querySelector("bdi")?.textContent).toBe("a".repeat(78) + "…");
});

it("shows a real failed queue state even without retry authority, never creating a recovery action for it", async () => {
  const f = await fixture();
  const failed = { ...initial[0]!, state: "failed" as const };
  await f.render([failed]);
  expect(f.row().textContent).toContain("timeline.failed");
  expect(f.button("common.retry")).toBeUndefined();
  expect(f.button("queue.edit")).toBeUndefined();
  expect(f.button("queue.cancel")).toBeUndefined();

  const retryable = { ...failed, retryRunId: "original-run" };
  const guest = { ...f.controller, state: { sessionAccess: {
    role: "guest", memberId: "other", editableQueueItemIds: new Set<string>()
  } } } as typeof f.controller;
  await f.render([retryable], guest);
  expect(f.row().textContent).toContain("timeline.failed");
  expect(f.button("common.retry")).toBeUndefined();

  await f.render([{ ...retryable, state: "dispatchUnknown" }]);
  expect(f.row().textContent).not.toContain("timeline.failed");
  expect(f.button("common.retry")).toBeUndefined();
  await f.render([retryable]);
  await act(async () => f.button("common.retry").click());
  expect(f.controller.retry).toHaveBeenCalledExactlyOnceWith("original-run", retryable);
});
it("leaves a missing work directory retry with its owner and the exact failed run", async () => {
  const f = await fixture();
  const failed = { ...initial[0]!, state: "failed" as const, workdirMissing: true as const, retryRunId: "original-run" };
  await f.render([failed, initial[1]!]);
  expect(f.row().textContent).toContain("Working directory missing");
  expect(f.row("second").textContent).not.toContain("Working directory missing");
  await act(async () => f.button("common.retry").click());
  expect(f.controller.retry).toHaveBeenCalledExactlyOnceWith("original-run", failed);
  const guest = { ...f.controller, state: { sessionAccess: {
    role: "guest", memberId: "other", editableQueueItemIds: new Set<string>()
  } } } as typeof f.controller;
  await f.render([failed], guest);
  expect(f.row().textContent).not.toContain("Working directory missing");
  expect(f.button("common.retry")).toBeUndefined();
});
it("keeps an individual queue hold independent of the global pause and both steer shortcuts", async () => {
  const f = await fixture();
  await act(async () => f.button("Hold message").click());
  expect(f.controller.setQueueItemHold).toHaveBeenCalledExactlyOnceWith(initial[0], true);
  expect(f.controller.pauseQueue).not.toHaveBeenCalled();
  const held = { ...initial[0]!, held: true, revision: 2n };
  await f.render([held, initial[1]!]);
  expect(f.row().textContent).toContain("Held");
  expect(f.button("queue.steerNow")).toBeUndefined();
  expect(f.button("queue.steerNow", "second")).toBeDefined();
  expect(f.button("queue.edit").disabled).toBe(false);
  await f.render([held]);
  expect(f.actions.current?.steerSole()).toBe(false);
  await act(async () => { f.row().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true })); });
  expect(f.controller.steerQueueItemNow).not.toHaveBeenCalled();
  await act(async () => f.button("Release message").click());
  expect(f.controller.setQueueItemHold).toHaveBeenLastCalledWith(held, false);
  expect(f.controller.resumeQueue).not.toHaveBeenCalled();
  const guest = { ...f.controller, state: { sessionAccess: {
    role: "guest", memberId: "other", editableQueueItemIds: new Set<string>([held.id])
  } } } as typeof f.controller;
  await f.render([held, initial[1]!], guest);
  expect(f.button("Release message")).toBeUndefined();
  expect(f.button("Hold message", "second")).toBeUndefined();
});
it("reopens an accepted prompt for editing while immediate steer is unavailable", async () => {
  const f = await fixture();
  const item = { ...initial[0]!, mode: "prompt" as const };
  const control = { sessionId: "task", revision: 2n, generation: 1n, state: "paused", interactionLocked: false, queuedItemCount: 1 } as const;
  await f.render([item], f.controller, control, false);
  expect(f.actions.current?.steerSole()).toBe(false);
  await act(async () => f.button("queue.edit").click());
  await change(f.row().querySelector("textarea")!, "Retain the original delivery mode");
  const editor = f.row().querySelector("form")!;
  await act(async () => editor.requestSubmit());
  expect(f.controller.editQueueItem).toHaveBeenCalledWith(item.id, expect.objectContaining({ text: "Retain the original delivery mode" }), "prompt", expect.any(String));
  await f.render([{ ...item, text: "Retain the original delivery mode", revision: item.revision + 1n }], f.controller, control, false);
  expect(f.button("queue.edit").disabled).toBe(false);
  expect(f.controller.steerQueueItemNow).not.toHaveBeenCalled();
});
it.each([false, true])("reads the live item after acquiring its edit lock (removed=%s)", async removed => {
  const f = await fixture();
  let grant!: () => void;
  f.controller.setQueueItemEditLock.mockReturnValueOnce(new Promise<void>(resolve => { grant = resolve; }));
  await act(async () => f.button("queue.edit").click());
  const newer = { ...initial[0]!, text: "Current queued text", revision: 2n };
  await f.render(removed ? [initial[1]!] : [newer, initial[1]!]);
  await act(async () => grant());
  const token = f.controller.setQueueItemEditLock.mock.calls[0]![1];
  if (removed) {
    expect(f.host.querySelector("textarea")).toBeNull();
    expect(f.controller.setQueueItemEditLock).toHaveBeenLastCalledWith(newer.id, token, false);
  } else {
    expect(f.row().querySelector("textarea")?.value).toBe(newer.text);
    expect(f.controller.setQueueItemEditLock).toHaveBeenCalledExactlyOnceWith(newer.id, token, true);
  }
});
it("steers a sole eligible input with the row lock and declines ambiguous, foreign, edited, or pending input", async () => {
  const f = await fixture();
  expect(f.actions.current?.steerSole()).toBe(false);
  for (const entry of [
    { ...initial[0]!, editLocked: true },
    { ...initial[0]!, state: "dispatchUnknown" as const },
    { ...initial[0]!, source: "schedule" as const }
  ]) {
    await f.render([entry]);
    expect(f.actions.current?.steerSole()).toBe(false);
  }
  await f.render([initial[0]!], { ...f.controller, state: { sessionAccess: {
    role: "guest", memberId: "other", editableQueueItemIds: new Set<string>()
  } } } as typeof f.controller);
  expect(f.actions.current?.steerSole()).toBe(false);
  await f.render([initial[0]!]);
  await act(async () => f.button("queue.edit").click());
  expect(f.actions.current?.steerSole()).toBe(false);
  await act(async () => f.button("common.cancel").click());
  await act(async () => {
    expect(f.actions.current?.steerSole()).toBe(true);
    expect(f.actions.current?.steerSole()).toBe(false);
  });
  const token = f.controller.steerQueueItemNow.mock.calls[0]![1];
  expect(f.controller.steerQueueItemNow).toHaveBeenCalledExactlyOnceWith("first", token);
  expect(f.controller.setQueueItemEditLock).toHaveBeenLastCalledWith("first", token, false);
});
async function change(textarea: HTMLTextAreaElement, text: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text); textarea.dispatchEvent(new Event("input", { bubbles: true })); });
}
it("keeps foreign pending input visible while exposing guest controls only for its canonical own item", async () => {
  const f = await fixture();
  const guest = { ...f.controller, state: { sessionAccess: { role: "guest" as const, memberId: "member", editableQueueItemIds: new Set(["first"]) } } };
  await f.render(initial, guest);
  expect(f.row("first").querySelector("[data-queue-edit]")).not.toBeNull();
  expect(f.row("second").querySelector("[data-queue-edit]")).toBeNull();
  expect(f.row("second").textContent).toContain("Queued second");
  expect(f.host.querySelector("[draggable='true']")).toBeNull();
  expect(f.host.querySelector("[aria-label='queue.pause']")).toBeNull();
  expect(f.host.querySelector("[aria-label='queue.resume']")).toBeNull();
  await f.render(initial, guest, { sessionId: "task", revision: 2n, generation: 1n,
    state: "paused", interactionLocked: false, queuedItemCount: 2 });
  const resume = f.host.querySelector<HTMLButtonElement>("[aria-label='queue.resume']")!;
  await act(async () => resume.click());
  expect(guest.resumeQueue).toHaveBeenCalledExactlyOnceWith("task");
  expect(guest.pauseQueue).not.toHaveBeenCalled();
  await act(async () => f.button("queue.cancel").click());
  expect(guest.cancelQueueItem).toHaveBeenCalledExactlyOnceWith("first");
  expect(guest.reorderQueueItem).not.toHaveBeenCalled();
});
async function transactionalChange(textarea: HTMLTextAreaElement, text: string, selectionStart: number, selectionEnd: number, inputType: string) {
  await act(async () => {
    textarea.setSelectionRange(selectionStart, selectionEnd);
    textarea.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType }));
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
  });
}
function pointer(target: HTMLElement, type: string, y: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 10, clientY: y });
  Object.defineProperties(event, { pointerId: { value: 7 }, pointerType: { value: "touch" } });
  target.dispatchEvent(event);
}
function capture(handle: HTMLButtonElement) {
  let captured = false;
  handle.setPointerCapture = () => { captured = true; };
  handle.hasPointerCapture = () => captured;
  handle.releasePointerCapture = () => { captured = false; };
}

it("renews an edit across projection updates and preserves the draft, lock identity and focus through renewal and save failures", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  await act(async () => f.button("queue.edit").click());
  const textarea = f.host.querySelector<HTMLTextAreaElement>("textarea")!;
  await change(textarea, "Unsaved wording");
  const token = f.controller.setQueueItemEditLock.mock.calls[0]![1];
  for (let round = 0; round < 9; round += 1) {
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await f.render(initial.map((entry) => ({ ...entry, revision: BigInt(round + 2) })));
  }
  expect(f.controller.setQueueItemEditLock.mock.calls.filter((call) => call[2])).toHaveLength(4);
  f.controller.setQueueItemEditLock.mockRejectedValueOnce(new Error("renewal acknowledgement lost"));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(textarea.value).toBe("Unsaved wording");
  expect(f.host.querySelector('[role="alert"]')?.textContent).toBe("queue.editLockLost");
  expect(f.button("common.save").disabled).toBe(true);
  await act(async () => f.button("queue.reacquireEditLock").click());
  expect(f.controller.setQueueItemEditLock).toHaveBeenLastCalledWith("first", token, true);
  expect(f.button("common.save").disabled).toBe(false);
  let rejectSave!: (reason: Error) => void;
  f.controller.editQueueItem.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSave = reject; }));
  textarea.focus();
  await act(async () => textarea.form!.requestSubmit());
  expect(f.controller.editQueueItem).toHaveBeenCalledWith("first", {
    text: "Unsaved wording",
    mentionRanges: [],
    pastedTextRanges: [],
    textSplices: [{ start: 0, end: "Queued first".length, replacementText: "Unsaved wording" }]
  }, "followUp", token);
  expect(textarea.disabled).toBe(true);
  document.body.focus();
  await act(async () => rejectSave(new Error("save failed")));
  expect(textarea.value).toBe("Unsaved wording");
  expect(document.activeElement).toBe(textarea);
  expect(f.controller.setQueueItemEditLock).toHaveBeenLastCalledWith("first", token, true);
  await act(async () => f.button("common.cancel").click());
  expect(f.host.querySelector("textarea")).toBeNull();
  expect(f.controller.setQueueItemEditLock).toHaveBeenLastCalledWith("first", token, false);
  expect(document.activeElement).toBe(f.button("queue.edit"));
});

it("keeps accepted input atoms static, steers by queue identity and closes an untouched edit without mutation", async () => {
  const f = await fixture();
  const text = `${SELECTION_QUOTE_BLOCK_MARKER_LINE}\n> Selected line\n\nUse @report`;
  const mentionStart = text.indexOf("@report");
  const structured: QueueItemView = {
    ...item("structured", 0),
    text,
    quotesEncoded: true,
    inputMentions: [{ kind: "artifact", sourceSessionId: "source-task", artifactId: "artifact-1", displayText: "@report" }],
    mentionRanges: [{ start: mentionStart, end: mentionStart + "@report".length, mentionIndex: 0 }],
    attachments: [{ kind: "file", label: "notes.txt" }]
  };
  await f.render([structured]);

  const preview = f.row("structured").querySelector<HTMLElement>(".queue-input-preview")!;
  expect(preview.querySelector("[data-selection-quote-chip]")?.textContent).toContain("Selected line");
  expect(preview.querySelector("[data-queue-mention-kind=artifact] [data-queue-chip-label]")?.textContent).toBe("@report");
  expect(preview.querySelector("[data-queue-attachment-kind=file] [data-queue-chip-label]")?.textContent).toBe("notes.txt");
  expect(preview.querySelector("button, a, [tabindex]")).toBeNull();

  await act(async () => f.button("queue.steerNow", "structured").click());
  const steerToken = f.controller.setQueueItemEditLock.mock.calls.find((call) => call[0] === "structured" && call[2])![1];
  expect(f.controller.steerQueueItemNow).toHaveBeenCalledExactlyOnceWith("structured", steerToken);

  await act(async () => f.button("queue.edit", "structured").click());
  const textarea = f.host.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(textarea.value).toBe("> Selected line\n\nUse @report");
  await act(async () => textarea.form!.requestSubmit());
  expect(f.controller.editQueueItem).not.toHaveBeenCalled();
  expect(f.host.querySelector("textarea")).toBeNull();
});

it("carries only untouched same-label references through the textarea's actual edit receipt", async () => {
  const f = await fixture();
  const structured: QueueItemView = {
    ...item("same-labels", 0),
    text: "@same @same",
    inputMentions: [
      { kind: "artifact", sourceSessionId: "source-task", artifactId: "first", displayText: "same" },
      { kind: "workspace", workspaceId: "workspace", relativePath: "second.ts", displayText: "same", directory: false }
    ],
    mentionRanges: [
      { start: 0, end: 5, mentionIndex: 0 },
      { start: 6, end: 11, mentionIndex: 1 }
    ]
  };
  await f.render([structured]);
  await act(async () => f.button("queue.edit", "same-labels").click());
  const textarea = f.host.querySelector<HTMLTextAreaElement>("textarea")!;
  await transactionalChange(textarea, "@same", 0, 6, "deleteContentForward");
  await act(async () => textarea.form!.requestSubmit());
  const token = f.controller.setQueueItemEditLock.mock.calls.find((call) => call[0] === "same-labels" && call[2])![1];
  expect(f.controller.editQueueItem).toHaveBeenCalledExactlyOnceWith("same-labels", {
    text: "@same",
    mentionRanges: [{ start: 0, end: 5, mentionIndex: 1 }],
    pastedTextRanges: [],
    textSplices: [{ start: 0, end: 6, replacementText: "" }]
  }, "followUp", token);
});

it("revokes a same-label occurrence after a same-content native replacement", async () => {
  const f = await fixture();
  const structured: QueueItemView = {
    ...item("same-replacement", 0),
    text: "@same @same",
    inputMentions: [
      { kind: "session", sessionId: "first-task", displayText: "same" },
      { kind: "session", sessionId: "second-task", displayText: "same" }
    ],
    mentionRanges: [
      { start: 0, end: 5, mentionIndex: 0 },
      { start: 6, end: 11, mentionIndex: 1 }
    ]
  };
  await f.render([structured]);
  await act(async () => f.button("queue.edit", "same-replacement").click());
  const textarea = f.host.querySelector<HTMLTextAreaElement>("textarea")!;
  await transactionalChange(textarea, textarea.value, 0, 5, "insertReplacementText");
  await act(async () => textarea.form!.requestSubmit());
  const token = f.controller.setQueueItemEditLock.mock.calls
    .find((call) => call[0] === "same-replacement" && call[2])![1];
  expect(f.controller.editQueueItem).toHaveBeenCalledExactlyOnceWith("same-replacement", {
    text: "@same @same",
    mentionRanges: [{ start: 6, end: 11, mentionIndex: 1 }],
    pastedTextRanges: [],
    textSplices: [{ start: 0, end: 5, replacementText: "@same" }]
  }, "followUp", token);
});

it("releases a late acquisition through its original owner and never opens an editor in the replacement connection", async () => {
  const f = await fixture();
  let acknowledge!: () => void;
  f.controller.setQueueItemEditLock.mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve; }));
  await act(async () => f.button("queue.edit").click());
  await act(async () => f.button("queue.edit", "second").click());
  expect(f.controller.setQueueItemEditLock).toHaveBeenCalledTimes(1);
  const replacement = api();
  await f.render(initial, replacement);
  await act(async () => acknowledge());
  expect(f.host.querySelector("textarea")).toBeNull();
  expect(f.controller.setQueueItemEditLock.mock.calls.map((call) => call[2])).toEqual([true, false]);
  expect(replacement.setQueueItemEditLock).not.toHaveBeenCalled();
});

it("reorders from a touch handle after acquiring and renewing its interaction lease", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const handle = f.row().querySelector<HTMLButtonElement>(".queue-strip__drag-handle")!;
  capture(handle);
  const target = f.row("second");
  vi.spyOn(target, "getBoundingClientRect").mockReturnValue({ top: 40, height: 40 } as DOMRect);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
  await act(async () => pointer(handle, "pointerdown", 10));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(f.controller.setQueueInteractionLock.mock.calls.map((call) => call[2])).toEqual([true, true]);
  await act(async () => pointer(handle, "pointermove", 70));
  expect(target.classList.contains("is-drag-target")).toBe(true);
  await act(async () => pointer(handle, "pointerup", 70));
  const token = f.controller.setQueueInteractionLock.mock.calls[0]![1];
  expect(f.controller.reorderQueueItem).toHaveBeenCalledExactlyOnceWith("first", "after", "second", token);
  expect(f.controller.setQueueInteractionLock).toHaveBeenLastCalledWith("task", token, false);
  expect(handle.hasPointerCapture(7)).toBe(false);
});

it.each(["cancel", "unknown", "acquire failure"] as const)("does not dispatch a touch reorder after %s retires a pending interaction", async (outcome) => {
  const f = await fixture();
  const handle = f.row().querySelector<HTMLButtonElement>(".queue-strip__drag-handle")!;
  capture(handle);
  const target = f.row("second");
  vi.spyOn(target, "getBoundingClientRect").mockReturnValue({ top: 40, height: 40 } as DOMRect);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
  let acknowledge!: () => void;
  let reject!: (reason: Error) => void;
  f.controller.setQueueInteractionLock.mockImplementationOnce(() => new Promise((resolve, rejectPromise) => { acknowledge = resolve; reject = rejectPromise; }));
  await act(async () => pointer(handle, "pointerdown", 10));
  await act(async () => pointer(handle, "pointermove", 70));
  if (outcome === "cancel") await act(async () => pointer(handle, "pointercancel", 70));
  else {
    await act(async () => pointer(handle, "pointerup", 70));
    if (outcome === "unknown") await f.render(initial.map((entry) => entry.id === "first" ? { ...entry, state: "dispatchUnknown" } : entry));
  }
  await act(async () => outcome === "acquire failure" ? reject(new Error("Lock acknowledgement lost")) : acknowledge());
  expect(f.controller.reorderQueueItem).not.toHaveBeenCalled();
  expect(f.controller.setQueueInteractionLock.mock.calls.map((call) => call[2])).toEqual([true, false]);
});

it("cancels pointer capture and prevents a drop after the interaction lease cannot renew", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const handle = f.row().querySelector<HTMLButtonElement>(".queue-strip__drag-handle")!;
  capture(handle);
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => f.row("second") });
  await act(async () => pointer(handle, "pointerdown", 10));
  await act(async () => pointer(handle, "pointermove", 70));
  f.controller.setQueueInteractionLock.mockRejectedValueOnce(new Error("Lease expired"));
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(handle.hasPointerCapture(7)).toBe(false);
  expect(f.row().classList.contains("is-dragging")).toBe(false);
  await act(async () => pointer(handle, "pointerup", 70));
  expect(f.controller.reorderQueueItem).not.toHaveBeenCalled();
  expect(f.controller.setQueueInteractionLock.mock.calls.map((call) => call[2])).toEqual([true, true, false]);
});

it("hides system backgroundCommandContinuation wakeup items from visible queue rows, count, and sole-steer", async () => {
  const f = await fixture();
  const wakeup: QueueItemView = {
    ...item("wakeup", 0),
    source: "backend",
    editLocked: true,
    text: ""
  };
  const visibleUser = item("user-next", 1);
  expect(isHiddenSystemQueueItem(wakeup)).toBe(true);
  expect(isHiddenSystemQueueItem(visibleUser)).toBe(false);
  expect(isHiddenSystemQueueItem({ ...wakeup, text: "Visible backend note" })).toBe(false);

  const singleControl: QueueControlView = {
    sessionId: "task",
    revision: 2n,
    generation: 1n,
    state: "active",
    interactionLocked: false,
    queuedItemCount: 1
  };
  await f.render([wakeup], f.controller, singleControl);
  expect(f.host.querySelector(".queue-strip")).toBeNull();
  expect(f.actions.current?.steerSole()).toBe(false);

  const mixedControl: QueueControlView = { ...singleControl, queuedItemCount: 2 };
  const MixedHost = () => <QueueStrip
    sessionId="task"
    items={[wakeup, visibleUser]}
    control={mixedControl}
    controller={f.controller as unknown as AppController}
    supportedDispositions={["prompt", "followUp", "steer"]}
    steerSupported={true}
    runAction={(_key, action) => { void action(); }}
    t={(key, values) => values === undefined ? key : `${key}:${JSON.stringify(values)}`}
    expanded={false}
    onExpandedChange={vi.fn()}
    actionsRef={f.actions}
  />;
  await act(async () => root!.render(<MixedHost />));
  expect([...f.host.querySelectorAll<HTMLElement>("[data-queue-item-id]")].map((node) => node.dataset.queueItemId)).toEqual(["user-next"]);
  expect(f.host.querySelector(".queue-strip__title")?.textContent).toContain('composer.queueCount:{"count":1}');
  await act(async () => {
    expect(f.actions.current?.steerSole()).toBe(true);
  });
  expect(f.controller.steerQueueItemNow).toHaveBeenCalledWith("user-next", expect.any(String));
});
