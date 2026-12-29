// @vitest-environment jsdom
import { create } from "@bufbuild/protobuf";
import { ExtensionMessageDisplaySchema } from "@joko/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { SessionView } from "../model.js";
import { ExtensionHostUiScope, ExtensionHostUiSlot, ExtensionReplyActions } from "./ExtensionHostUi.js";
import { collectExtensionMessage } from "./extension-message-document.js";
import { StreamingMarkdown } from "./Timeline.js";
import { timelineTableToTsv } from "./timeline-image-export.js";

const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
beforeAll(() => { Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => document.body.replaceChildren());

it("extracts visible Markdown blocks and protected spans without leaking destinations or rich UI definitions", async () => {
  const displayed = [
    "# Title", "", "> Quote", "", "- Entry", "", "| Left | Right |", "| --- | --- |", "| A | B |", "",
    "[link](https://secret.test/file) ![alt](https://secret.test/image) $x$ " + String.fromCharCode(96) + "f" + String.fromCharCode(96),
    "", "~~~ts", "const value = 2;", "~~~", "", "~~~joko-ui", "hidden definition", "~~~", "", "End"
  ].join("\n");
  const input = await collectExtensionMessage("original", "client", displayed + "\nsecret verdict", displayed);
  expect(input.target).toMatchObject({ eventId: "original", clientId: "client", sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  expect(input.blocks.map(block => block.kind)).toEqual(["heading", "quote", "listItem", "tableCell", "tableCell",
    "tableCell", "tableCell", "paragraph", "code", "paragraph"]);
  expect(input.blocks[6]).toMatchObject({ id: "0.6", table: 0, row: 1, column: 1, text: "B" });
  expect(input.blocks[7]?.spans.map(span => span.kind)).toEqual(["link", "image", "math", "code"]);
  expect(input.blocks.at(-1)?.id).not.toContain("0.9");
  expect(JSON.stringify(input)).not.toMatch(/secret|hidden definition/u);
});

it("mounts explicit reply actions, renders only escaped overlays and drops changed or stale message displays", async () => {
  const host = document.body.appendChild(document.createElement("section"));
  const root = createRoot(host);
  const control = { contributionId: "transform", title: "Transform", position: "message.actions",
    taskScoped: true, invokesTool: true, messageAccess: "transform", inline: false, status: false };
  const entry = { id: "original", revision: 3n, name: "Test", installed: true, enabled: true, installState: "installed",
    setup: { state: "ready" }, owner: { kind: "resource" }, hostUi: { contributions: [control] } };
  const source = "Original **reply**\n\n| Label |\n| --- |\n| Value |";
  const result = { message: create(ExtensionMessageDisplaySchema, { version: "a".repeat(64), items: [
    { block: "0.0", position: { case: "edge", value: "before" }, text: "Start" },
    { block: "0.0", position: { case: "offset", value: 9 }, text: "<img>" },
    { block: "0.0", position: { case: "edge", value: "after" }, text: "End" },
    { block: "0.2", position: { case: "edge", value: "replace" }, text: "Replacement" }
  ] }) };
  let release: (() => void) | undefined;
  const run = vi.fn<NonNullable<AppController["runExtensionHostUi"]>>(async () => result);
  const controller = { state: { activeProfile: { id: "profile", serverId: "server" }, connectionState: "connected",
    connectionGeneration: 1, snapshot: { extensionCatalogRevision: 3n, extensions: [entry] } },
    listExtensions: vi.fn(async () => ({ extensions: [entry] })), runExtensionHostUi: run } as unknown as AppController;
  const render = async (eventId?: string, generation = 1n) => act(async () => {
    root.render(<ExtensionHostUiScope controller={controller} t={t} session={{ id: "task", generation } as SessionView}>
      <ExtensionReplyActions t={t} sessionId="task" eventId={eventId} clientId="client" source={source} displayed={source}>
        <StreamingMarkdown text={source} t={t} streaming={false} streamFadeKey="task/client" />
        <ExtensionHostUiSlot position="message.actions" t={t} target={{ role: "assistant" }} />
      </ExtensionReplyActions>
      <ExtensionHostUiSlot position="message.actions" t={t} target={{ role: "user" }} />
    </ExtensionHostUiScope>);
  });
  const click = async () => act(async () => {
    host.querySelector<HTMLButtonElement>(".extension-host-slot button")!.click();
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  try {
    await render();
    expect(host.querySelector(".extension-host-slot")).toBeNull();
    await render("original");
    expect(host.querySelectorAll(".extension-host-slot button")).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    await click();
    expect(run.mock.calls[0]?.[0]).toMatchObject({ sessionId: "task", generation: 1n, id: "transform",
      message: { target: { eventId: "original", clientId: "client" } } });
    expect(host.querySelector("p")?.textContent).toBe("StartOriginal <img>replyEnd");
    expect(host.querySelector("p img")).toBeNull();
    expect(host.querySelector("td")?.textContent).toBe("Replacement");
    for (const cell of host.querySelectorAll("th, td")) Object.defineProperty(cell, "innerText", { get: () => cell.textContent });
    expect(timelineTableToTsv(host.querySelector("table")!)).toBe("Label\nValue");
    await act(async () => host.querySelector<HTMLButtonElement>(".extension-message-restore button")!.click());
    expect(host.querySelector("td")?.textContent).toBe("Value");
    expect(host.querySelector(".extension-message-addition")).toBeNull();
    await click();
    await render("next");
    expect(host.querySelector(".extension-message-addition")).toBeNull();
    run.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(result); }));
    await click();
    const signal = run.mock.calls.at(-1)![1];
    await render("next", 2n);
    expect(signal.aborted).toBe(true);
    await act(async () => release!());
    expect(host.querySelector(".extension-message-addition")).toBeNull();
  } finally { await act(async () => root.unmount()); }
});
