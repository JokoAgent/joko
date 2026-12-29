// @vitest-environment jsdom

import { act } from "react";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { MemoryDrafts, SavedMemoryScopeSchema, SavedMemoryEntrySchema, SavedMemoryReadSchema, createSavedMemoryApi, MemorySearchProvidersSchema,
  GetMemorySearchProvidersResponseSchema, SetMemorySearchProviderResponseSchema,
  ListSavedMemoryReadsResponseSchema, ListSavedMemoryScopesResponseSchema, BrowseSavedMemoryResponseSchema } from "@joko/contracts";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import { emptySnapshot, type AppSnapshot } from "../model.js";
import type { SavedMemoryApi } from "../saved-memory.js";
import { PersonalizationMemorySettings } from "./PersonalizationMemorySettings.js";
import { SavedMemoryDialog } from "./SavedMemoryDialog.js";
import { MemoryReadsFooter, useMemoryReads } from "./MemoryReadsFooter.js";
import { MemorySearchDialog } from "./MemorySearchDialog.js";

const roots: Root[] = [];

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  vi.useRealTimers();
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

it("deduplicates confirmed turn reads, rechecks the owner and opens only the original project entry", async () => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  const scope = create(SavedMemoryScopeSchema, { targetId: "project", targetRevision: 7n, count: 1 });
  const note = create(SavedMemoryEntrySchema, { entryId: "note", kind: "project", revision: 3n,
    title: "Working agreement", body: "Original project details" });
  const read = create(SavedMemoryReadSchema, { runId: "run", scope, entryId: note.entryId, title: note.title });
  const rpc = {
    listSavedMemoryReads: vi.fn(async () => create(ListSavedMemoryReadsResponseSchema, { sessionId: "task",
      reads: [read, read, { ...read, runId: "foreign", title: "Unrelated" }] })),
    listSavedMemoryScopes: vi.fn(async () => create(ListSavedMemoryScopesResponseSchema, { scopes: [scope] })),
    browseSavedMemory: vi.fn(async () => create(BrowseSavedMemoryResponseSchema, { scope, entries: [note] })),
    changeSavedMemory: vi.fn()
  };
  const api = createSavedMemoryApi(rpc, signal => signal.throwIfAborted());
  function Turn({ owner }: { owner: string }) {
    const data = useMemoryReads(owner ? () => api : undefined, owner, "task", ["run", "run"], false);
    return data && <MemoryReadsFooter loaded={data} sessionId="task" runId="run" zh={false} readOnly={false} />;
  }
  await act(async () => root.render(<Turn owner="paired" />));
  expect(rpc.listSavedMemoryReads).toHaveBeenCalledWith({ sessionId: "task", runIds: ["run"] }, expect.anything());
  expect(container.textContent).toContain("Read 1 memory");
  expect(container.textContent).not.toContain(note.title);
  await act(async () => { container.querySelector("button")!.click(); });
  expect(container.textContent).toContain("Project");
  expect(container.textContent).not.toContain("Unrelated");
  expect(rpc.browseSavedMemory).not.toHaveBeenCalled();
  await act(async () => { container.querySelector<HTMLButtonElement>("li button")!.click(); });
  expect(rpc.listSavedMemoryReads).toHaveBeenCalledTimes(2);
  expect(rpc.browseSavedMemory).toHaveBeenCalledWith(expect.objectContaining({ scope, selection: { case: "entryId", value: note.entryId } }), expect.anything());
  expect(document.body.textContent).toContain(note.body);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(container.contains(dialog)).toBe(false);
  const edit = Array.from(dialog.querySelectorAll("button")).find(button => button.textContent === "Edit")!;
  await act(async () => edit.click());
  expect(dialog.querySelector("textarea")?.value).toBe(note.body);
  await act(async () => root.render(<Turn owner="" />));
  expect(dialog.isConnected).toBe(false);
  expect(document.body.textContent).not.toContain(note.body);
  expect(container.textContent).not.toContain("Read 1 memory");
});

it.each(["collapse", "revision", "share selection"] as const)("retires a pending reply memory when the visible receipt changes (%s)", async reason => {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  const scope = create(SavedMemoryScopeSchema, { targetId: "project", targetRevision: 7n });
  const row = create(SavedMemoryReadSchema, { runId: "run", scope, entryId: "entry", title: "Original" });
  const detail = create(SavedMemoryEntrySchema, { entryId: "entry", title: row.title, kind: "project", revision: 1n, body: "Retired contents" });
  let finish!: () => void, signal!: AbortSignal;
  const api: SavedMemoryApi = {
    scopes: async () => [scope], reads: async () => new Map([["run", [row]]]), change: vi.fn(),
    browse: async (_, __, current) => {
      signal = current;
      return new Promise(resolve => { finish = () => resolve([detail]); });
    }
  };
  const render = (revision: bigint, readOnly: boolean) => act(async () => root.render(<MemoryReadsFooter
    loaded={{ owner: "owner", api, reads: new Map([["run", [{ ...row, scope: { ...scope, targetRevision: revision } }]]]) }}
    sessionId="task" runId="run" zh={false} readOnly={readOnly} />));
  await render(7n, false);
  await act(async () => { container.querySelector("button")!.click(); });
  await act(async () => { container.querySelector<HTMLButtonElement>("li button")!.click(); });
  expect(signal.aborted).toBe(false);
  if (reason === "collapse") await act(async () => { container.querySelector("button")!.click(); });
  else await render(reason === "revision" ? 8n : 7n, reason === "share selection");
  expect(signal.aborted).toBe(true);
  await act(async () => finish());
  await render(7n, false);
  expect(document.body.textContent).not.toContain(detail.body);
});

it("preserves the original task provider receipt for both read and write RPCs", () => {
  const saved = create(MemorySearchProvidersSchema, { sessionId: "private", runtimeGeneration: 7n, revision: 3n,
    providers: [{ name: "Library", installationId: "original", extensionId: "plugin", enabled: true }] });
  const bytes = toBinary(MemorySearchProvidersSchema, saved);
  const read = fromBinary(GetMemorySearchProvidersResponseSchema, bytes);
  const written = fromBinary(SetMemorySearchProviderResponseSchema, bytes);
  expect(toBinary(GetMemorySearchProvidersResponseSchema, read)).toEqual(bytes);
  expect(toBinary(SetMemorySearchProviderResponseSchema, written)).toEqual(bytes);
  expect(read.providers).toEqual(saved.providers);
  expect(written.providers).toEqual(saved.providers);
  expect(read).toMatchObject({ sessionId: saved.sessionId, runtimeGeneration: 7n, revision: 3n });
  expect(written).toMatchObject({ sessionId: saved.sessionId, runtimeGeneration: 7n, revision: 3n });
});

it("rechecks the original task and provider installation after an ambiguous search toggle without resending", async () => {
  const task = { sessionId: "private", runtimeGeneration: 7n };
  const source = { name: "Library", installationId: "original", extensionId: "plugin" };
  const state = (enabled: boolean, installationId: string) => create(MemorySearchProvidersSchema, { ...task,
    revision: enabled ? 4n : 3n, providers: [{ ...source, enabled, installationId }] });
  const setMemorySearchProvider = vi.fn(async () => state(true, "different"));
  const getMemorySearchProviders = vi.fn().mockResolvedValueOnce(state(false, "original")).mockResolvedValueOnce(state(true, "original"));
  const api = createSavedMemoryApi({ getMemorySearchProviders, setMemorySearchProvider, listSavedMemoryScopes: vi.fn(),
    listSavedMemoryReads: vi.fn(), browseSavedMemory: vi.fn(), changeSavedMemory: vi.fn() }, signal => signal.throwIfAborted());
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  await act(async () => root.render(<MemorySearchDialog {...task} zh={false} api={api} onClose={vi.fn()} />));
  const toggle = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Library"]');
  expect(toggle()?.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle()!.click());
  expect(setMemorySearchProvider).toHaveBeenCalledWith({ ...task, expectedRevision: 3n, extensionId: "plugin", installationId: "original", enabled: true },
    { signal: expect.any(AbortSignal) });
  expect(toggle()).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not confirm");
  await act(async () => document.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
  expect(toggle()?.getAttribute("aria-checked")).toBe("true");
  expect(setMemorySearchProvider).toHaveBeenCalledTimes(1);
});

async function openSavedEditor() {
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container); roots.push(root);
  const scope = create(SavedMemoryScopeSchema, { targetId: "repo", targetRevision: 7n, count: 1 });
  let current = create(SavedMemoryEntrySchema, { entryId: "note", kind: "project", revision: 3n, title: "Language", body: "English" });
  const browse = vi.fn<SavedMemoryApi["browse"]>(async () => [current]);
  const change = vi.fn<SavedMemoryApi["change"]>(async (_, original, draft) => {
    current = { ...original, ...draft, revision: original.revision + 1n };
    return current;
  });
  const owner = new AbortController();
  const api = { scopes: vi.fn(async () => [scope]), browse, change, drafts: new MemoryDrafts(owner.signal) };
  const show = () => act(async () => root.render(<SavedMemoryDialog api={api} zh={false} onClose={vi.fn()} />));
  const leave = () => act(async () => root.render(null));
  await show();
  const click = async (label: string) => act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === label)!.click());
  await click("Language"); await click("Edit");
  const field = container.querySelector("textarea")!;
  const type = (text: string) => act(async () => {
    const active = container.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(active, text);
    active.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const remote = (body: string) => { current = { ...current, body, revision: current.revision + 1n }; return current; };
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const reopen = async () => { await show(); await click("Language"); await click("Edit"); return container.querySelector("textarea")!; };
  return { root, container, api, scope, field, click, type, remote, advance, owner, leave, show, reopen };
}

describe("PersonalizationMemorySettings", () => {
  it("holds the draft during IME composition and serializes edits on the returned revision", async () => {
    const f = await openSavedEditor();
    vi.useFakeTimers();
    let finish!: () => void;
    f.api.change.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return f.remote("中文");
    });
    await f.type("zh");
    await act(async () => { f.field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    await f.type("zhong"); await f.advance(1200);
    expect(f.api.change).not.toHaveBeenCalled();
    await f.type("中文");
    await act(async () => { f.field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })); });
    await f.advance(799);
    expect(f.api.change).not.toHaveBeenCalled();
    await f.advance(1);
    expect(f.api.change).toHaveBeenCalledExactlyOnceWith(f.scope, expect.objectContaining({ revision: 3n }),
      { title: "Language", body: "中文" }, expect.any(AbortSignal));
    expect(f.field.disabled).toBe(false);
    await f.type("中文和英文"); await f.advance(900);
    expect(f.api.change).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(f.api.change).toHaveBeenLastCalledWith(f.scope, expect.objectContaining({ revision: 4n }),
      { title: "Language", body: "中文和英文" }, expect.any(AbortSignal));
    expect(f.field.value).toBe("中文和英文");
    expect(f.container.textContent).toContain("Memory saved.");
    await f.click("Back");
    expect(f.container.querySelector(".markdown-body")?.textContent).toBe("中文和英文");
  });

  it("compares the authoritative content and requires a fresh decision after each conflict", async () => {
    const f = await openSavedEditor();
    vi.useFakeTimers();
    f.api.change.mockRejectedValueOnce(new Error("Memory changed")).mockRejectedValueOnce(new Error("Changed again"));
    f.remote("German"); await f.type("French"); await f.advance(800);
    expect(f.container.querySelector("pre")?.textContent).toBe("German");
    expect(f.field.value).toBe("French");
    await f.type("Dutch"); await f.advance(1200);
    expect(f.api.change).toHaveBeenCalledTimes(1);
    f.remote("Spanish"); await f.click("Keep my changes");
    expect(f.api.change).toHaveBeenLastCalledWith(f.scope, expect.objectContaining({ revision: 4n, body: "German" }),
      { title: "Language", body: "Dutch" }, expect.any(AbortSignal));
    expect(f.container.querySelector("pre")?.textContent).toBe("Spanish");
    await f.click("Use latest"); await f.advance(900);
    expect(f.field.value).toBe("Spanish");
    expect(f.api.change).toHaveBeenCalledTimes(2);
    expect(f.container.querySelector("pre")).toBeNull();
  });

  it("reads back a lost reply once, rejects oversized UTF-8 input and retires a pending autosave on disconnect", async () => {
    const f = await openSavedEditor();
    vi.useFakeTimers();
    f.api.change.mockImplementationOnce(async () => { f.remote("French"); throw new Error("Reply lost"); });
    await f.type("French"); await f.advance(800);
    expect(f.api.browse).toHaveBeenLastCalledWith(f.scope, { case: "entryId", value: "note" }, expect.any(AbortSignal));
    expect(f.container.textContent).toContain("Memory saved.");
    await f.type("汉".repeat(2800)); await f.advance(900);
    expect(f.container.textContent).toContain("8192 UTF-8 bytes");
    await f.type("Portuguese");
    f.owner.abort();
    await act(async () => f.root.render(null));
    await f.advance(1000);
    expect(f.api.change).toHaveBeenCalledTimes(1);
  });

  it("finishes a memory edit across navigation and reopens only after the final revision", async () => {
    const f = await openSavedEditor();
    vi.useFakeTimers();
    let finish!: () => void;
    f.api.change.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return f.remote("First");
    });
    await f.type("First"); await f.advance(800);
    await f.type("Second"); await f.leave();
    await f.show(); await f.click("Language");
    expect(f.container.querySelector(".markdown-body")).toBeNull();
    expect(f.api.change).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(f.api.change).toHaveBeenLastCalledWith(f.scope, expect.objectContaining({ revision: 4n }),
      { title: "Language", body: "Second" }, expect.any(AbortSignal));
    expect(f.container.querySelector(".markdown-body")?.textContent).toBe("Second");
    await f.click("Edit");
    expect(f.container.textContent).not.toContain("Restored");
    await f.advance(1000);
    expect(f.api.change).toHaveBeenCalledTimes(2);
  });

  it("restores a failed background memory edit against the last confirmed write without resubmitting it", async () => {
    const f = await openSavedEditor();
    f.api.change.mockRejectedValueOnce(new Error("Unavailable"));
    await f.type("French"); await f.leave();
    expect(f.api.change).toHaveBeenCalledOnce();
    expect((await f.reopen()).value).toBe("French");
    expect(f.container.textContent).toContain("Restored your unsaved memory draft.");
    expect(f.container.querySelector("pre")).toBeNull();
    expect(f.api.change).toHaveBeenCalledOnce();
    await f.click("Save");
    expect(f.container.textContent).not.toContain("Restored");
    await f.leave();
    expect((await f.reopen()).value).toBe("French");
    expect(f.container.textContent).not.toContain("Restored");
    expect(f.api.change).toHaveBeenCalledTimes(2);
  });

  it("retains the original conflict over repeated exits, then clears only on explicit discard", async () => {
    const f = await openSavedEditor();
    f.api.change.mockRejectedValueOnce(new Error("Offline"));
    await f.type("French"); await f.leave();
    f.remote("German");
    expect((await f.reopen()).value).toBe("French");
    expect(f.container.querySelector("pre")?.textContent).toBe("German");
    await f.type("Italian"); await f.leave();
    expect((await f.reopen()).value).toBe("Italian");
    expect(f.container.querySelector("pre")?.textContent).toBe("German");
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      await f.click("Back");
      expect(f.container.querySelector("textarea")?.value).toBe("Italian");
      await f.click("Back");
      expect(f.container.querySelector(".markdown-body")?.textContent).toBe("German");
      await f.leave();
      expect((await f.reopen()).value).toBe("German");
      expect(f.container.textContent).not.toContain("Restored");
      expect(f.api.change).toHaveBeenCalledOnce();
      expect(confirm).toHaveBeenCalledTimes(2);
    } finally { confirm.mockRestore(); }
  });

  it("does not commit an unfinished composition or resurrect it after reverting to saved text", async () => {
    const f = await openSavedEditor();
    await act(async () => { f.field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })); });
    await f.type("zhong"); await f.leave();
    expect((await f.reopen()).value).toBe("zhong");
    await f.type("English"); await f.leave();
    expect((await f.reopen()).value).toBe("English");
    expect(f.container.textContent).not.toContain("Restored");
    expect(f.api.change).not.toHaveBeenCalled();
  });

  it("does not continue a detached memory write after the connection changes", async () => {
    const f = await openSavedEditor();
    vi.useFakeTimers();
    let finish!: () => void;
    f.api.change.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return f.remote("First");
    });
    await f.type("First"); await f.advance(800);
    await f.type("Private"); await f.leave();
    f.owner.abort();
    expect(f.api.change.mock.calls[0]![3].aborted).toBe(true);
    await act(async () => finish());
    expect(f.api.change).toHaveBeenCalledOnce();
    f.api.drafts = new MemoryDrafts(new AbortController().signal);
    expect((await f.reopen()).value).toBe("First");
    expect(f.container.textContent).not.toContain("Restored");
  });

  it.each(["en", "zh-CN"] as const)("groups only the active scope's search results and restores entry focus in %s", async locale => {
    const zh = locale === "zh-CN";
    const personal = create(SavedMemoryScopeSchema, { count: 3 });
    const project = create(SavedMemoryScopeSchema, { targetId: "repo", targetRevision: 7n, displayName: "Release", count: 2 });
    const note = (kind: string, title: string) => create(SavedMemoryEntrySchema, { entryId: title, kind, title, revision: 3n });
    const privateRows = [note("feedback", "Bullets"), note("user", "Language"), note("feedback", "Concise")];
    const projectRows = [note("reference", "Docs"), note("project", "Checklist")];
    let deliver!: (rows: typeof privateRows) => void;
    const pending = new Promise<typeof privateRows>(resolve => { deliver = resolve; });
    const browse = vi.fn<SavedMemoryApi["browse"]>(async (scope, selection) => {
      const rows = scope.targetId ? projectRows : privateRows;
      if (selection.case === "entryId") return [{ ...rows.find(row => row.entryId === selection.value)!, body: "Original" }];
      if (selection.value === "pending") return pending;
      return rows.filter(row => row.title.includes(selection.value));
    });
    const api = { scopes: vi.fn(async () => [personal, project]), browse, change: vi.fn() };
    const controller = { state: { connectionState: "connected", effectiveLocale: locale, activeProfile: { id: "p", serverId: "server" },
      connectionGeneration: 1 }, savedMemoryApi: () => api } as unknown as AppController;
    const value = snapshot(true);
    const container = await render(controller, { ...value, settings: { ...value.settings,
      memory: { ...value.settings.memory, savedEntriesAvailable: true } } });
    const button = (text: string) => [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === text)!;
    const headings = () => [...container.querySelectorAll(".partner-memory section h3")].map(item => item.textContent);
    const search = () => container.querySelector<HTMLInputElement>('.partner-memory input[type="search"]')!;
    const query = async (text: string) => act(async () => {
      const input = search();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button(zh ? "查看已保存的记忆" : "View saved memories").click());
    expect(headings()).toEqual(zh ? ["关于你 1", "你的要求 2"] : ["About you 1", "Your preferences 2"]);
    expect(container.textContent).not.toContain("Checklist");
    await query("Bullets");
    expect(headings()).toEqual([zh ? "你的要求 1" : "Your preferences 1"]);
    await act(async () => { button("Bullets").focus(); button("Bullets").click(); });
    expect(browse).toHaveBeenLastCalledWith(personal, { case: "entryId", value: "Bullets" }, expect.any(AbortSignal));
    expect(document.activeElement).toBe(container.querySelector(".partner-memory h3"));
    expect(container.querySelector(".partner-memory__body")?.textContent).toBe("Original");
    await act(async () => button(zh ? "编辑" : "Edit").click());
    expect(document.activeElement).toBe(container.querySelector(".partner-memory input"));
    await act(async () => button(zh ? "返回" : "Back").click());
    expect(document.activeElement).toBe(container.querySelector(".partner-memory h3"));
    await act(async () => button(zh ? "返回" : "Back").click());
    expect(document.activeElement).toBe(button("Bullets"));
    expect(search().value).toBe("Bullets");

    await query("pending");
    const signal = browse.mock.lastCall![2];
    expect(headings()).toEqual([]);
    expect(container.querySelector(".partner-memory [role=status]")?.textContent).toBe(zh ? "正在读取记忆…" : "Reading memories…");
    const scope = container.querySelector<HTMLSelectElement>(".partner-memory select")!;
    await act(async () => { scope.value = "repo"; scope.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(signal.aborted).toBe(true);
    expect(browse).toHaveBeenLastCalledWith(project, { case: "query", value: "" }, expect.any(AbortSignal));
    await act(async () => deliver(privateRows));
    expect(headings()).toEqual(zh ? ["项目 1", "参考 1"] : ["Projects 1", "References 1"]);
    expect(container.textContent).not.toContain("Bullets");
    expect(search().value).toBe("");
    await query("unmatched");
    expect(headings()).toEqual([]);
    expect(container.querySelector(".partner-memory [role=status]")?.textContent).toBe(zh ? "没有匹配的记忆。" : "No matching memories.");
    expect(api.change).not.toHaveBeenCalled();
  });

  it("shows owner metadata and safe Markdown while memory is off, and deletes only after inline confirmation", async () => {
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container); roots.push(root);
    const scope = create(SavedMemoryScopeSchema, { targetId: "repo", targetRevision: 7n, projectPath: "/work/release", displayName: "Release", count: 1 });
    const row = create(SavedMemoryEntrySchema, { entryId: "note", title: "Checklist", kind: "project", revision: 3n, updatedAt: { seconds: 1_700_000_000n } });
    const detail = { ...row, body: "**Reviewed** [blocked](joko://open) ![alt](https://example.test/remote) <script>unsafe()</script>" };
    const change = vi.fn<SavedMemoryApi["change"]>(async () => undefined);
    const api = { scopes: vi.fn(async () => [scope]), change, browse: vi.fn<SavedMemoryApi["browse"]>(
      async (_scope, selection) => selection.case === "query" ? [row] : [detail]) };
    await act(async () => root.render(<SavedMemoryDialog api={api} enabled={false} zh={false} onClose={vi.fn()} />));
    const click = async (label: string) => act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === label)!.click());
    expect(container.textContent).toContain("Memory is off");
    expect(container.textContent).toContain("/work/release");
    expect(container.querySelector("time")?.dateTime).toBe("2023-11-14T22:13:20.000Z");
    await act(async () => container.querySelector<HTMLButtonElement>(".partner-memory__list button")!.click());
    expect(container.querySelector(".markdown-body strong")?.textContent).toBe("Reviewed");
    expect(container.querySelector('.markdown-body :is(img, script, a[href^="joko:"])')).toBeNull();
    expect(container.querySelector("textarea")).toBeNull();
    await click("Delete memory"); await click("Cancel");
    expect(change).not.toHaveBeenCalled();
    await click("Delete memory"); await click("Delete");
    expect(change).toHaveBeenCalledExactlyOnceWith(scope, detail, undefined, expect.any(AbortSignal));
  });

  it("retires the prior editor and late reads when the API changes, including project-only and empty scope lists", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const show = (api: SavedMemoryApi) => act(async () => root.render(<SavedMemoryDialog api={api} zh={false} onClose={vi.fn()} />));
    const project = create(SavedMemoryScopeSchema, { targetId: "only", targetRevision: 7n, displayName: "Project", count: 1 });
    const row = create(SavedMemoryEntrySchema, { entryId: "same-id", kind: "project", title: "Checklist", revision: 3n });
    const privateEntry = { ...row, body: "Original owner only" };
    const first = { scopes: vi.fn(async () => [project]), change: vi.fn<SavedMemoryApi["change"]>(), browse: vi.fn<SavedMemoryApi["browse"]>(
      async (_scope, selection) => [selection.case === "query" ? row : privateEntry]) };
    await show(first);
    expect(container.querySelector("select")?.value).toBe("only");
    expect(first.browse).toHaveBeenCalledExactlyOnceWith(project, { case: "query", value: "" }, expect.any(AbortSignal));
    const open = () => act(async () => container.querySelector<HTMLButtonElement>(".partner-memory__list button")!.click());
    await open();
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent === "Edit")!.click());
    const editor = container.querySelector("textarea")!;
    expect(editor.value).toBe(privateEntry.body);

    let finish!: (entries: (typeof row)[]) => void;
    const pending = new Promise<(typeof row)[]>(resolve => { finish = resolve; });
    const second = { scopes: vi.fn(async () => [project]), change: vi.fn<SavedMemoryApi["change"]>(), browse: vi.fn<SavedMemoryApi["browse"]>(
      async (_scope, selection) => selection.case === "query" ? [{ ...row, title: "New owner" }] : pending) };
    await show(second);
    expect(editor.isConnected).toBe(false);
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.textContent).toContain("New owner");
    expect(container.textContent).not.toContain("Checklist");
    await open();
    const signal = second.browse.mock.lastCall![2];
    const empty = { scopes: vi.fn(async () => []), browse: vi.fn<SavedMemoryApi["browse"]>(), change: vi.fn<SavedMemoryApi["change"]>() };
    await show(empty);
    expect(signal.aborted).toBe(true);
    await act(async () => finish([privateEntry]));
    expect(container.querySelector("[role=status]")?.textContent).toBe("No saved memories.");
    expect(container.querySelector("textarea")).toBeNull();
    expect(empty.browse).not.toHaveBeenCalled();
    expect(first.change).not.toHaveBeenCalled();
    expect(second.change).not.toHaveBeenCalled();
    expect(empty.change).not.toHaveBeenCalled();
  });

  it("opens a private entry from settings and keeps the editor after a revision conflict", async () => {
    const scope = create(SavedMemoryScopeSchema, { count: 1 });
    const entry = create(SavedMemoryEntrySchema, { entryId: "language", kind: "user", title: "Language", revision: 3n });
    const api = { scopes: vi.fn(async () => [scope]), browse: vi.fn(async (_scope, selection) =>
      [selection.case === "query" ? entry : { ...entry, body: "English" }]), change: vi.fn(async () => { throw new Error("Memory entry changed"); }) };
    const controller = { state: { connectionState: "connected", effectiveLocale: "en", activeProfile: { id: "p", serverId: "server" },
      connectionGeneration: 1 }, savedMemoryApi: () => api } as unknown as AppController;
    const value = snapshot(true);
    await render(controller, { ...value, settings: { ...value.settings, memory: { ...value.settings.memory, savedEntriesAvailable: true } } });
    const click = async (label: string) => {
      const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent?.trim() === label)!;
      await act(async () => button.click());
    };
    await click("View saved memories");
    await click("Language");
    await click("Edit");
    const editor = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "German");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Save");
    expect(api.change).toHaveBeenCalledWith(scope, expect.objectContaining({ entryId: "language", revision: 3n }),
      { title: "Language", body: "German" }, expect.any(AbortSignal));
    expect(document.body.textContent).toContain("Memory entry changed");
    expect(editor.value).toBe("German");
  });
  it("renders Maker/backend rows and wires capability-scoped toggles", async () => {
    const update = vi.fn(async () => undefined);
    const restore = vi.fn(async () => undefined);
    const controller = {
      updateMemorySettings: update,
      restoreMemoryDefaults: restore,
      resetMemory: vi.fn(async () => ({ removedEntries: 0, removedTargets: 0 }))
    } as unknown as AppController;
    const onSuccess = vi.fn();
    const container = await render(controller, snapshot(true), undefined, onSuccess);

    expect(container.textContent).toContain("Maker Memory");
    expect(container.textContent).toContain("Pi Auto Memory");
    expect(container.querySelector(".memory-settings__notice")).toBeNull();
    const backendToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Pi Auto Memory"]')!;
    await act(async () => backendToggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "memory-capable", backendEnabled: false });
    expect(onSuccess).toHaveBeenCalledWith("Pi Auto Memory disabled — takes effect on the next agent session");

    const makerToggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Maker Memory"]')!;
    await act(async () => makerToggle.click());
    expect(update).toHaveBeenCalledWith({ makerEnabled: false });
    expect(onSuccess).toHaveBeenCalledWith("Maker Memory disabled");

    const restoreButton = container.querySelector<HTMLButtonElement>('button[aria-label="Restore default"]')!;
    await act(async () => restoreButton.click());
    expect(restore).toHaveBeenCalledOnce();
    expect(onSuccess).toHaveBeenCalledWith("Restored default settings");
  });

  it("confirms ordinary local Maker reset and Backend-only digest reset with distinct typed scopes", async () => {
    const reset = vi.fn(async () => ({ removedEntries: 2, removedTargets: 1 }));
    const controller = {
      updateMemorySettings: vi.fn(async () => undefined),
      restoreMemoryDefaults: vi.fn(async () => undefined),
      resetMemory: reset
    } as unknown as AppController;
    const onSuccess = vi.fn();
    const container = await render(controller, snapshot(true), undefined, onSuccess);
    const resetButtons = container.querySelectorAll<HTMLButtonElement>(".memory-settings__reset");

    await act(async () => resetButtons[1]!.click());
    expect(document.body.textContent).toContain("Reset Pi Auto Memory?");
    const alertDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(alertDialog).not.toBeNull();
    const layer = alertDialog?.parentElement;
    await act(async () => layer?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(document.body.querySelector('[role="alertdialog"]')).toBe(alertDialog);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back");
    await act(async () => document.body.querySelector<HTMLButtonElement>(".modal .button--primary")!.click());
    expect(reset).toHaveBeenCalledWith("backend", "memory-capable");
    expect(onSuccess).toHaveBeenCalledWith("Pi Auto Memory reset — removed 2 entries");

    await act(async () => resetButtons[0]!.click());
    expect(document.body.textContent).toContain("Reset Maker Memory?");
    expect(document.body.textContent).toContain("curated Maker Memory and compression digests from ordinary local workspaces");
    await act(async () => document.body.querySelector<HTMLButtonElement>(".modal .button--primary")!.click());
    expect(reset).toHaveBeenCalledWith("ordinary_local");
    expect(onSuccess).toHaveBeenCalledWith("Maker Memory reset — removed 2 entries");
    expect(container.querySelector(".memory-settings__notice")).toBeNull();
  });

  it("disables Auto Memory controls when Maker Memory is off but keeps global reset reachable", async () => {
    const container = await render({} as AppController, snapshot(false), () => undefined);
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Pi Auto Memory"]')?.disabled).toBe(true);
    const resetButtons = container.querySelectorAll<HTMLButtonElement>(".memory-settings__reset");
    expect(resetButtons[0]?.disabled).toBe(false);
    expect(resetButtons[1]?.disabled).toBe(true);
  });

  it("retains the effective native-memory switch when the saved update awaits confirmation", async () => {
    const update = vi.fn(async () => { throw Object.assign(new Error("Live native memory confirmation is pending."), { code: "NATIVE_MEMORY_APPLICATION_PENDING" }); });
    const controller = { updateMemorySettings: update } as unknown as AppController;
    const snapshot = nativeSnapshot(false, true);
    const settings = snapshot.settings;
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const container = await render(controller, { ...snapshot, settings: { ...settings, memory: { ...settings.memory,
      backends: [{ ...settings.memory.backends[0]!, enabled: false, reason: "Live native memory confirmation is pending." }]
    } } }, (_key, work) => { void work().catch(onError); }, onSuccess);
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle Codex Auto Memory"]')!;
    await act(async () => toggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "codex", backendEnabled: true });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Waiting for Codex to confirm the memory setting. Current work can finish first.");
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Saved the preference. The local memory update is pending; current work can finish first." }));
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("keeps Backend-native memory mutually exclusive with Maker Memory and hides an unimplemented reset", async () => {
    const update = vi.fn(async () => undefined);
    const reset = vi.fn(async () => ({}));
    const controller = { updateMemorySettings: update, resetMemory: reset } as unknown as AppController;
    const onSuccess = vi.fn();
    const blocked = await render(controller, nativeSnapshot(true), () => undefined);
    expect(blocked.textContent).toContain("Uses Claude Code's private native memory across tasks.");
    expect(blocked.textContent).toContain("Turn off Maker Memory to configure Backend-native memory.");
    expect(blocked.querySelector<HTMLButtonElement>('button[aria-label="Toggle Claude Code Auto Memory"]')?.disabled).toBe(true);
    expect(blocked.querySelector<HTMLButtonElement>('button[aria-label="Reset Claude Code Auto Memory?"]')).toBeNull();

    const available = await render(controller, nativeSnapshot(false));
    const toggle = available.querySelector<HTMLButtonElement>('button[aria-label="Toggle Claude Code Auto Memory"]')!;
    expect(toggle.disabled).toBe(false);
    await act(async () => toggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "claude-code", backendEnabled: false });

    const live = await render(controller, nativeSnapshot(false, true, true), undefined, onSuccess);
    expect(live.textContent).toContain("Changes apply to local sessions after current work finishes.");
    expect(live.textContent).toContain("Remote hosts keep their own setting.");
    const liveToggle = live.querySelector<HTMLButtonElement>('button[aria-label="Toggle Codex Auto Memory"]')!;
    await act(async () => liveToggle.click());
    expect(update).toHaveBeenCalledWith({ backendId: "codex", backendEnabled: false });
    expect(onSuccess).toHaveBeenLastCalledWith("Codex Auto Memory disabled");

    const resetButton = live.querySelector<HTMLButtonElement>('button[aria-label="Reset Codex Auto Memory?"]')!;
    await act(async () => resetButton.click());
    expect(document.body.textContent).toContain("deletes all Codex native memory owned by this local Joko service");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back");
    await act(async () => document.body.querySelector<HTMLButtonElement>(".modal .button--primary")!.click());
    expect(reset).toHaveBeenCalledWith("backend", "codex");
    expect(onSuccess).toHaveBeenLastCalledWith("Codex Auto Memory reset");
  });
});

async function render(
  controller: AppController,
  value: AppSnapshot,
  runAction: (key: string, work: () => Promise<void>) => void = (_key, work) => { void work(); },
  onSuccess: (text: string) => void = () => undefined
): Promise<HTMLDivElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(<PersonalizationMemorySettings
    controller={controller}
    snapshot={value}
    runAction={runAction}
    onSuccess={onSuccess}
    t={(key, values) => translate("en", key, values)}
  />));
  return container;
}

function snapshot(makerEnabled: boolean): AppSnapshot {
  const base = emptySnapshot();
  return {
    ...base,
    backends: [{
      id: "memory-capable",
      name: "Pi",
      version: "test",
      health: "healthy",
      capabilities: new Map()
    }],
    settings: {
      ...base.settings,
      memory: {
        makerEnabled,
        makerSupported: true,
        makerReason: "",
        customized: true,
        entryCount: 4,
        backends: [{
          backendId: "memory-capable",
          enabled: true,
          supported: true,
          reason: "",
          entryCount: 2,
          kind: "compaction_digest",
          resettable: true,
          updatesActiveLocalSessions: false
        }]
      }
    }
  };
}

function nativeSnapshot(
  makerEnabled: boolean,
  updatesActiveLocalSessions = false,
  resettable = false
): AppSnapshot {
  const value = snapshot(makerEnabled);
  const backendId = updatesActiveLocalSessions ? "codex" : "claude-code";
  const name = updatesActiveLocalSessions ? "Codex" : "Claude Code";
  return {
    ...value,
    backends: [{ ...value.backends[0]!, id: backendId, name }],
    settings: {
      ...value.settings,
      memory: {
        ...value.settings.memory,
        backends: [{
          backendId,
          enabled: true,
          supported: true,
          reason: "",
          entryCount: 0,
          kind: "native_auto_memory",
          resettable,
          updatesActiveLocalSessions
        }]
      }
    }
  };
}
