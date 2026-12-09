// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RichAnswer } from "./RichAnswer.js";
import { StreamingMarkdown } from "./Timeline.js";
import type { Translator } from "./types.js";

const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(async () => { await act(async () => root.render(null)); });
const line = (seq: number, value: object) => JSON.stringify({ seq, ...value }) + "\n";
const protocol = line(1, { op: "create", id: "months", kind: "range", props: { label: "Months", min: 1, max: 24, default: 6 } })
  + line(2, { op: "create", id: "cost", kind: "stat", props: { label: "Cost", value: { op: "mul", args: [{ ref: "months" }, 10] } } });

it("keeps edits while later model operations arrive and restores them for the exact message owner", async () => {
  const render = async (owner: string, source = protocol) => act(async () => root.render(<RichAnswer source={source} complete stateKey={owner} locale="en" renderMarkdown={text => <p>{text}</p>} />));
  await render("node/task/message-a");
  expect(host.textContent).toContain("60");
  const input = host.querySelector('input[type="range"]')! as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(input, "9"); input.dispatchEvent(new Event("input", { bubbles: true })); input.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.textContent).toContain("90");
  await render("node/task/message-a", protocol + line(3, { op: "patch", id: "months", props: { default: 12 } }));
  expect(host.textContent).toContain("90");
  await render("other-node/task/message-a"); expect(host.textContent).toContain("60");
  await render("node/task/message-a"); expect(host.textContent).toContain("90");
});

it("renders only assistant answer fences and leaves fenced teaching examples as code", async () => {
  const t = ((key: string) => key) as Translator;
  const source = "Before\n```joko-ui\n" + protocol + "```\nAfter";
  await act(async () => root.render(<StreamingMarkdown text={source} streaming={false} streamFadeKey="session/answer" t={t} />));
  expect(host.querySelector('input[type="range"]')).not.toBeNull();
  expect(host.textContent).not.toContain('"op":"create"');
  await act(async () => root.render(<StreamingMarkdown text={source} streaming={false} t={t} />));
  expect(host.querySelector('input[type="range"]')).toBeNull();
  await act(async () => root.render(<StreamingMarkdown text={"````markdown\n" + source + "\n````"} streaming={false} streamFadeKey="teaching" t={t} />));
  expect(host.querySelector('input[type="range"]')).toBeNull();
  expect(host.textContent).toContain('"op":"create"');
});

it("previews an explicit form send, preserves edits and the pending receipt across remounts, and permits a failed retry", async () => {
  const source = line(1, { op: "create", id: "form", kind: "form", props: { label: "Continue", send: { op: "concat", args: ["Chosen: ", { ref: "choice" }] } } })
    + line(2, { op: "create", id: "choice", kind: "check", parent: "form", props: { label: "Choose", default: false } });
  let finish!: (value: boolean) => void;
  const send = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const render = async (owner = "send/form-a", complete = true, sender: typeof send | undefined = send) => act(async () => {
    root.render(<RichAnswer source={source} complete={complete} stateKey={owner} locale="en" renderMarkdown={text => <p>{text}</p>} onSend={sender} />);
  });
  await render("send/form-a", false);
  expect(host.querySelector('button')?.disabled).toBe(true);
  await render();
  await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  expect(host.textContent).toContain("Chosen: true");
  expect(send).not.toHaveBeenCalled();
  await act(async () => { host.querySelector('button')!.click(); host.querySelector('button')!.click(); });
  expect(send).toHaveBeenCalledExactlyOnceWith("Chosen: true", "send/form-a:sent:form");
  await act(async () => root.render(null));
  await render();
  expect(host.querySelector('button')?.disabled).toBe(true);
  await act(async () => finish(false));
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  await act(async () => host.querySelector('button')!.click());
  await act(async () => finish(true));
  expect(send).toHaveBeenCalledTimes(2);
  await render("send/form-other-owner");
  expect(host.querySelector('button')?.disabled).toBe(false);
  await render();
  expect(host.querySelector('button')?.textContent).toBe("Sent");
});

it("disables sends without a host and when the document contains invalid operations", async () => {
  const source = line(1, { op: "create", id: "send", kind: "button", props: { label: "Send", send: "Visible message" } });
  const send = vi.fn(async () => true);
  await act(async () => root.render(<RichAnswer source={source} complete stateKey="send/read-only" locale="en" renderMarkdown={text => text} />));
  expect(host.querySelector('button')?.disabled).toBe(true);
  await act(async () => root.render(<RichAnswer source={source + line(2, { op: "execute", tool: "shell" })} complete stateKey="send/malformed" locale="en" renderMarkdown={text => text} onSend={send} />));
  expect(host.querySelector('button')?.disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("applies rich-answer-button wrapping and choice-group word breaks to long send choice rows", async () => {
  const source = line(1, { op: "create", id: "choices", kind: "row", props: {} })
    + line(2, { op: "create", id: "opt1", kind: "button", parent: "choices", props: { label: "EnableStrictValidationPipelineMode", send: "Option 1" } })
    + line(3, { op: "create", id: "opt2", kind: "button", parent: "choices", props: { label: "KeepDefaultCompatibility", send: "Option 2" } });
  const send = vi.fn(async () => true);
  await act(async () => root.render(<RichAnswer source={source} complete stateKey="send/choices" locale="en" renderMarkdown={text => text} onSend={send} />));
  const row = host.querySelector('[data-rich-node="choices"]');
  expect(row?.classList.contains("rich-answer-choices")).toBe(true);
  const buttons = host.querySelectorAll("button.rich-answer-button");
  expect(buttons).toHaveLength(2);
  expect(buttons[0]?.querySelectorAll("wbr").length).toBeGreaterThan(0);
});

it("activates choice group only for >1 send buttons, folds preview below choice button, and preserves button label while sending/sent", async () => {
  const singleRow = line(1, { op: "create", id: "single", kind: "row", props: {} })
    + line(2, { op: "create", id: "only", kind: "button", parent: "single", props: { label: "SingleAction", send: "Payload" } });
  await act(async () => root.render(<RichAnswer source={singleRow} complete stateKey="send/single-row" locale="en" renderMarkdown={text => text} onSend={vi.fn(async () => true)} />));
  expect(host.querySelector('[data-rich-node="single"]')?.classList.contains("rich-answer-choices")).toBe(false);
  expect(host.querySelector(".rich-answer-choice-details")).toBeNull();

  let resolveSend!: (ok: boolean) => void;
  const send = vi.fn(() => new Promise<boolean>((resolve) => { resolveSend = resolve; }));
  const multiRow = line(1, { op: "create", id: "multi", kind: "row", props: {} })
    + line(2, { op: "create", id: "a", kind: "button", parent: "multi", props: { label: "PickAlpha", send: "Line 1\nLine 2\nLine 3\nLine 4\nLine 5" } })
    + line(3, { op: "create", id: "b", kind: "button", parent: "multi", props: { label: "PickBeta", send: "Short B" } });
  await act(async () => root.render(<RichAnswer source={multiRow} complete stateKey="send/multi-choice" locale="en" renderMarkdown={text => text} onSend={send} />));

  const firstChoice = host.querySelectorAll(".rich-answer-send[data-choice]")[0]!;
  const btn = firstChoice.querySelector<HTMLButtonElement>("button.rich-answer-button")!;
  const details = firstChoice.querySelector(".rich-answer-choice-details")!;
  // Preview lives inside details BELOW the button and is linked via aria-describedby
  expect(btn.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const previewParagraph = details.querySelector<HTMLParagraphElement>(".rich-answer-send-preview > p")!;
  expect(previewParagraph.getAttribute("data-folded")).toBe("");
  expect(btn.getAttribute("aria-describedby")).toBe(previewParagraph.id);

  await act(async () => btn.click());
  expect(btn.getAttribute("aria-busy")).toBe("true");
  expect(btn.querySelector(".rich-answer-choice-label")?.textContent).toBe("PickAlpha");
  expect(btn.querySelector(".sr-only")?.textContent).toBe("Sending…");

  await act(async () => resolveSend(true));
  expect(btn.getAttribute("aria-busy")).toBeNull();
  expect(btn.querySelector(".rich-answer-choice-label")?.textContent).toBe("PickAlpha");
  expect(btn.querySelector(".sr-only")?.textContent).toBe("Sent");
});
