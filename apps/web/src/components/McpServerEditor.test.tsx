// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { translate } from "../i18n.js";
import { create } from "@bufbuild/protobuf";
import { McpInitializeIssueSchema, McpInitializeIssue_Category as Category } from "@joko/contracts";
import type { AppController } from "../controller.js";
import { emptySnapshot, type CredentialView, type McpServerDraft, type McpServerView } from "../model.js";
import {
  formatMcpArguments,
  McpServerEditor,
  mcpServerDraft,
  parseMcpArguments
} from "./McpServerEditor.js";
import { McpSettings } from "./SettingsPage.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

describe("MCP server editor", () => {
  it("selects SSE explicitly and keeps its endpoint and header bindings when editing", async () => {
    const onSave = vi.fn(async (_draft: McpServerDraft) => undefined);
    const { container } = await mount({ onSave });
    const label = [...container.querySelectorAll("label")].find((item) => item.querySelector("span")?.textContent === "Transport")!;
    const select = required(label.querySelector<HTMLSelectElement>("select"));
    await act(async () => { select.value = "sse"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await changeInput(inputForLabel(container, "Endpoint"), "https://mcp.example.test/events");
    expect(container.textContent).not.toContain("Arguments (JSON array)");
    await act(async () => required(container.querySelector<HTMLButtonElement>('button[type="submit"]')).click());
    expect(onSave).toHaveBeenCalledOnce();
    expect(onSave.mock.calls[0]![0]).toMatchObject({
      transport: "sse", endpoint: "https://mcp.example.test/events",
      credentialBindings: [{ target: "header", name: "MCP_TOKEN" }, { target: "header", name: "MCP_TENANT" }]
    });
    expect(mcpServerDraft({ ...server(), transport: "sse", endpoint: "https://mcp.example.test/events" }).transport).toBe("sse");
  });

  it("round-trips the saved ID, revision, arguments, environment, and ordered bindings", async () => {
    const drafts: McpServerDraft[] = [];
    const onSave = vi.fn(async (draft: McpServerDraft) => { drafts.push(draft); });
    const { container } = await mount({ onSave });

    const idInput = inputForLabel(container, "Server ID");
    expect(idInput.value).toBe("saved-server");
    expect(idInput.disabled).toBe(true);
    expect(inputForLabel(container, "Arguments (JSON array)").value).toBe('["server.mjs","argument with spaces"]');
    expect(container.textContent).not.toContain("secret-material");

    await act(async () => required(container.querySelector<HTMLButtonElement>('button[type="submit"]')).click());

    expect(onSave).toHaveBeenCalledOnce();
    expect(drafts[0]).toMatchObject({
      id: "saved-server",
      revision: 7n,
      arguments: ["server.mjs", "argument with spaces"],
      environment: [{ name: "LOG_LEVEL", value: "info" }],
      credentialBindings: [
        { target: "environment", name: "MCP_TOKEN", credentialId: "credential-reference-token" },
        { target: "environment", name: "MCP_TENANT", credentialId: "credential-reference-tenant" }
      ]
    });
  });

  it("renders a scoped MCP authentication challenge and clears it on a server change", async () => {
    const base = emptySnapshot(), controller = { state: { connectionGeneration: 1 } } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
    roots.push(root);
    const show = (current: McpServerView) => act(async () => root.render(<McpSettings controller={controller}
      snapshot={{ ...base, settings: { ...base.settings, mcpServers: [current] } }}
      runAction={vi.fn()} t={(key, values) => translate("zh-CN", key, values)} />));
    await show({ ...server(), transport: "https", initializeIssue: create(McpInitializeIssueSchema, {
      category: Category.BEARER_CHALLENGE, httpStatus: 401 }) });
    expect(container.textContent).toContain("HTTP 401 · " + translate("zh-CN", "mcpApps.bearerChallenge"));
    await show({ ...server(), generation: 2n });
    expect(container.textContent).not.toContain("HTTP 401");
  });

  it("requires confirmation for the current saved MCP revision before deletion", async () => {
    const base = emptySnapshot();
    const initial = server();
    const deleteMcpServer = vi.fn(async () => undefined);
    const controller = { state: { connectionGeneration: 1 }, deleteMcpServer } as unknown as AppController;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    roots.push(root);
    const show = (current: McpServerView) => act(async () => root.render(<McpSettings controller={controller}
      snapshot={{ ...base, settings: { ...base.settings, mcpServers: [current] } }}
      runAction={(_key, action) => { void action(); }} t={(key, values) => translate("en", key, values)} />));
    const open = (name: string) => act(async () => required(container.querySelector<HTMLButtonElement>(`[aria-label="Delete ${name}"]`)).click());
    const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
    const choose = (label: string) => act(async () => [...required(dialog()).querySelectorAll("button")].find(button => button.textContent === label)!.click());
    await show(initial);
    await open(initial.name);
    expect(dialog()?.textContent).toContain(initial.name);
    await choose("Cancel");
    expect(deleteMcpServer).not.toHaveBeenCalled();
    await open(initial.name);
    const next = { ...initial, revision: initial.revision + 1n, name: "Other configuration" };
    await show(next);
    expect(dialog()).toBeNull();
    expect(deleteMcpServer).not.toHaveBeenCalled();
    await open(next.name);
    expect(dialog()?.textContent).toContain(next.name);
    await choose("Delete");
    expect(deleteMcpServer).toHaveBeenCalledExactlyOnceWith(next.id);
  });

  it("opens the saved server from its list Edit action", async () => {
    const snapshot = emptySnapshot();
    const configured = {
      ...snapshot,
      settings: { ...snapshot.settings, credentials, mcpServers: [server()] }
    };
    const controller = {
      state: { connectionGeneration: 1 },
      saveMcpServer: vi.fn(async () => undefined),
      restartMcpServer: vi.fn(async () => undefined),
      deleteMcpServer: vi.fn(async () => undefined)
    } as unknown as AppController;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => root.render(<McpSettings
      controller={controller}
      snapshot={configured}
      runAction={() => undefined}
      t={(key, values) => translate("en", key, values)}
    />));

    await act(async () => required(container.querySelector<HTMLButtonElement>('[aria-label="Edit Saved server"]')).click());
    expect(required(container.querySelector('[role="dialog"]')).textContent).toContain("Edit Saved server");
    expect(inputForLabel(container, "Server ID").value).toBe("saved-server");
    expect(inputForLabel(container, "Server ID").disabled).toBe(true);
  });

  it("keeps the editor and draft open when a revision-fenced save fails", async () => {
    const onSave = vi.fn(async () => { throw new Error("MCP server changed concurrently."); });
    const { container } = await mount({ onSave });
    const name = inputForLabel(container, "Display name");
    await changeInput(name, "Edited locally");
    await act(async () => required(container.querySelector<HTMLButtonElement>('button[type="submit"]')).click());

    expect(required(container.querySelector('[role="alert"]')).textContent).toContain("changed concurrently");
    expect(inputForLabel(container, "Display name").value).toBe("Edited locally");
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it.each(["back", "pagehide"] as const)("fences one pending save after %s", async (retirement) => {
    let resolveSave!: () => void;
    const pending = new Promise<void>((resolve) => { resolveSave = resolve; });
    const onSave = vi.fn(() => pending);
    const onClose = vi.fn();
    const onSaved = vi.fn();
    const { container } = await mount({ onSave, onClose, onSaved });

    await act(async () => {
      const form = required(container.querySelector("form"));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onSave).toHaveBeenCalledOnce();
    const back = container.querySelector<HTMLButtonElement>('.modal__header button[aria-label="Back"]');
    await act(async () => {
      if (retirement === "back") required(back).click();
      else window.dispatchEvent(new Event("pagehide"));
    });
    await act(async () => resolveSave());

    expect(onClose).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("retires the editor on connection replacement without focusing its recycled trigger or closing a newer edit", async () => {
    let finish!: () => void;
    const save = new Promise<void>((resolve) => { finish = resolve; });
    const oldSave = vi.fn(() => save);
    const snapshot = emptySnapshot();
    const configured = { ...snapshot, settings: { ...snapshot.settings, credentials, mcpServers: [server()] } };
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container); roots.push(root);
    const activeProfile = { id: "local-mcp", name: "Local service", serverId: "local", deviceId: "test-device", origin: "https://joko.example.test" };
    const render = (saveMcpServer: AppController["saveMcpServer"]) => act(async () => root.render(<McpSettings
      controller={{ saveMcpServer, state: { activeProfile, connectionState: "connected", snapshot: configured,
        connectionGeneration: saveMcpServer === oldSave ? 1 : 2 } } as unknown as AppController}
      snapshot={configured} runAction={() => undefined} t={(key, values) => translate("en", key, values)}
    />));
    await render(oldSave);
    const trigger = required(container.querySelector<HTMLButtonElement>('[aria-label="Edit Saved server"]'));
    await act(async () => trigger.click());
    const focus = vi.spyOn(trigger, "focus");
    await act(async () => required(container.querySelector<HTMLButtonElement>('button[type="submit"]')).click());
    const nextSave = vi.fn(async (_draft: McpServerDraft) => undefined);
    await render(nextSave);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(focus).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    await changeInput(inputForLabel(container, "Display name"), "New connection draft");
    await act(async () => finish());
    expect(inputForLabel(container, "Display name").value).toBe("New connection draft");
    expect(nextSave).not.toHaveBeenCalled();
    focus.mockRestore();
  });

  it("closes an untouched edit without submitting any mutation", async () => {
    const onSave = vi.fn(async () => undefined);
    const onClose = vi.fn();
    const { container } = await mount({ onSave, onClose });
    const back = container.querySelector<HTMLButtonElement>('.modal__header button[aria-label="Back"]');

    await act(async () => required(back).click());

    expect(onClose).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("uses lossless JSON argument editing and rejects non-string entries", () => {
    const args = ["", "argument with spaces", "line one\nline two"];
    expect(parseMcpArguments(formatMcpArguments(args))).toEqual({ ok: true, value: args });
    expect(parseMcpArguments('["safe", 1]')).toEqual({ ok: false });
    expect(mcpServerDraft(server())).toMatchObject({ id: "saved-server", revision: 7n, arguments: ["server.mjs", "argument with spaces"] });
  });
});

async function mount(overrides: Partial<{
  readonly onSave: (draft: McpServerDraft) => Promise<void>;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}> = {}): Promise<{ readonly container: HTMLDivElement }> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<McpServerEditor
    returnFocus={document.body.appendChild(document.createElement("button"))}
    isCurrent={() => true}
    server={server()}
    credentials={credentials}
    t={(key, values) => translate("en", key, values)}
    onClose={overrides.onClose ?? vi.fn()}
    onSave={overrides.onSave ?? vi.fn(async () => undefined)}
    onSaved={overrides.onSaved ?? vi.fn()}
  />));
  return { container };
}

function server(): McpServerView {
  return {
    id: "saved-server",
    name: "Saved server",
    transport: "stdio",
    endpoint: "",
    state: "connected",
    generation: 4n,
    toolCount: 2,
    credentialIds: ["credential-reference-token", "credential-reference-tenant"],
    credentialBindings: [
      { credentialId: "credential-reference-token", target: "environment", name: "MCP_TOKEN", configured: true },
      { credentialId: "credential-reference-tenant", target: "environment", name: "MCP_TENANT", configured: true }
    ],
    enabled: true,
    command: "node",
    arguments: ["server.mjs", "argument with spaces"],
    workingDirectory: "D:\\workspace",
    environment: [{ name: "LOG_LEVEL", value: "info" }],
    revision: 7n
  };
}

const credentials: readonly CredentialView[] = [{
  id: "credential-reference-token",
  name: "Token",
  kind: "headerSecret",
  providerId: "",
  configured: true
}, {
  id: "credential-reference-tenant",
  name: "Tenant",
  kind: "headerSecret",
  providerId: "",
  configured: true
}];

function inputForLabel(container: HTMLElement, text: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((candidate) => candidate.querySelector("span")?.textContent === text);
  return required(label?.querySelector("input") ?? null);
}

function required<T>(value: T | null): T {
  if (value === null) throw new Error("Expected rendered value.");
  return value;
}

async function changeInput(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
