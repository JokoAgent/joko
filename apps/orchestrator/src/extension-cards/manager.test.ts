import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
import { createHash } from "node:crypto";
import { shortcutPreviewLimits as limits } from "@joko/contracts";
import { create } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { ExtensionCardArchiveStatus as Archive, ExtensionCardArchiveGuardSchema, ExtensionCardServiceReviewArchiveRequestSchema } from "@joko/contracts";
import { SessionCodeHostContextRuntime } from "../session-code-host-context.js";
import { assertCardArchive, reviewCardArchive } from "./archive.js";
import { readMailCard, TaskModelGroupSchema, TaskModelGroupSelectionSchema, TaskModelGroupStrategy, type AppDefaultModelRouteValue, type MailCardData } from "@joko/contracts";
import { TaskModelGroups } from "../task-model-groups.js";
import { ProviderGroupDirectory } from "../provider-group-directory.js";
import { ProviderGroupQuotaReader } from "../provider-group-quota.js";
import { CredentialVault, type EncryptedCredential } from "../credential-vault.js";
import { ExtensionCardsManager, type ExtensionCardAuthority, type ExtensionCardAction } from "./manager.js";
import type { ExtensionCardScope } from "./service.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "joko-extension-card-")), store = new OperationalStore(join(root, "store.db"));
  cleanups.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const vault = await CredentialVault.open(join(root, "vault.key"));
  store.upsertBackend({ id: "runtime", displayName: "Runtime", version: "test", health: "healthy", adapterKind: "fixture", instanceGeneration: 0,
    installationState: "installed", authenticationState: "authenticated", capabilities: new Map(), models: [], tools: [], diagnostics: [] });
  store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  for (const id of ["task", "other-task"]) store.createSession({ id, backendId: "runtime", targetId: "target", title: id,
    binding: { opaqueRef: id, generation: 1 }, pinned: false, archived: false, permissionMode: "ask", planMode: false, fastMode: false, createdAt: 1, updatedAt: 1 });
  let source: ExtensionCardAuthority | undefined = { key: "private-installation-generation", name: "Calendar", runtime: {
    html: "ui/runtime.html", tools: [{ name: "show", description: "Show", inputSchema: { type: "object" }, readOnly: true }], card: { externalLinks: true }, mail: true } };
  const dispatch = vi.fn(async (_scope: ExtensionCardScope, _event: ExtensionCardAction, _assertCurrent: () => void) => {});
  const options = { store, vault, authority: () => source, redact: (text: string) => text.replaceAll("private-credential", "[REDACTED]"), dispatch };
  const manager = new ExtensionCardsManager(options); cleanups.push(() => manager.dispose());
  const register = (sessionId = "task") => manager.registerCall("extension-one", source!.key, sessionId, "native-tool");
  const publish = (id: string, html = '<p>Review</p><button data-joko-action="save">Save</button>') => manager.cards.handleCardUpdate("extension-one", source!.key,
    { type: "card-update", version: 1, callId: id, html }, () => {});
  const events = () => store.listEvents({ sessionId: "task" }).filter(event => event.payload.type === "extension_card_changed");
  return { root, store, vault, manager, options, register, publish, events, dispatch, setSource: (next?: ExtensionCardAuthority) => { source = next; }, source: () => source! };
}
const mail = (): MailCardData => ({ accountId: "account-one", draftId: "draft-one", key: "11111111-1111-4111-8111-111111111111", from: "owner@example.test",
  fields: ["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: name === "body" ? "Hello" : "" })),
  attachments: [], state: "draft", status: "Saved", sendLabel: "Send", fromLabel: "From" });

const shortcutButton = '<button data-joko-task-shortcut="globe" data-joko-action="open" data-joko-pending-label="Opening" data-joko-task-shortcut-title="  Travel&#10;\t  dates ">Show <b>map</b></button>';

const restoringButton = shortcutButton.replace("<button ", '<button data-joko-restore-workspace="untrusted-path" ');

async function restoreFixture(html = restoringButton) {
  const f = await fixture(), id = f.register();
  expect(await f.publish(id, html)).toEqual({ accepted: true });
  let release!: () => void, fail!: (error: Error) => void, current = true;
  const wait = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
  const run = vi.fn(async () => wait);
  const assertCurrent = () => { if (!current) throw new Error("Workspace lease changed"); };
  const prepareWorkspaceRestore = vi.fn(() => ({ label: "Restoring", run, assertCurrent }));
  const manager = new ExtensionCardsManager({ ...f.options, prepareWorkspaceRestore });
  cleanups.push(() => manager.dispose());
  const invoke = (actionId = "open", guard = () => {}) => manager.dispatchAction({
    sessionId: "task", cardId: id, actionId, prompt: "", formValues: {}, change: false
  }, guard, "owner");
  return { ...f, manager, id, release, fail, run, invoke, prepareWorkspaceRestore, replaceLease: () => { current = false; } };
}

it("accepts a restore declaration only from the original action button and ignores its value", async () => {
  const f = await restoreFixture(restoringButton + '<div data-joko-action="other" data-joko-restore-workspace>Other</div>'
    + '<button data-joko-restore-workspace>None</button><button data-joko-action="bad id" data-joko-restore-workspace>Invalid</button>');
  const html = f.manager.get("task", f.id).card.html;
  expect(html.match(/data-joko-restore-workspace=""/gu)).toHaveLength(1);
  expect(html).not.toContain("untrusted-path");
  expect(await f.invoke("other")).toMatchObject({ accepted: true });
  expect(f.prepareWorkspaceRestore).not.toHaveBeenCalled();
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it("acknowledges a shortcut immediately and holds its original click across redraws and a long workspace restore", async () => {
  const f = await restoreFixture();
  vi.useFakeTimers();
  try {
    const request = { ...f.manager.listTaskShortcuts("task", "owner")[0]!, sessionId: "task" };
    const rpc = new AbortController();
    const result = await f.manager.dispatchTaskShortcut(request, () => {}, "owner", rpc.signal);
    expect(result).toMatchObject({ accepted: true, clickId: expect.any(String) });
    rpc.abort();
    f.manager.pending.cardUpdated(f.id, restoringButton);
    expect(f.manager.get("task", f.id).pending).toMatchObject({ clickId: result.clickId, phase: "pending", label: "Restoring" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.manager.pending.view(f.id)).toMatchObject({ phase: "slow", label: "Restoring" });
    expect(await f.invoke()).toEqual({ accepted: false });
    expect(f.dispatch).not.toHaveBeenCalled();
    f.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.dispatch.mock.calls[0]?.[1]).toMatchObject({ clickId: result.clickId, actionId: "open" });
    expect(f.manager.pending.view(f.id)).toMatchObject({ phase: "slow", label: "Opening" });
    f.manager.pending.cardUpdated(f.id, restoringButton);
    expect(f.manager.pending.view(f.id)).toBeNull();
  } finally { f.release(); vi.useRealTimers(); }
});

it("delivers an unavailable checkout to the original plugin and preserves the unlabelled click deadline", async () => {
  const f = await restoreFixture('<button data-joko-action="open" data-joko-restore-workspace>Open</button>');
  vi.useFakeTimers();
  try {
    const result = await f.invoke();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.manager.pending.view(f.id)).toMatchObject({ phase: "slow", label: "Restoring" });
    f.fail(new Error("Disk full"));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(f.manager.pending.view(f.id)).toEqual({ actionId: "open", phase: "pending", clickId: result.clickId });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.manager.pending.view(f.id)).toBeNull();
  } finally { f.release(); vi.useRealTimers(); }
});

it.each(["plugin", "connection", "lease"])("rejects a held click after the original %s changes", async reason => {
  const f = await restoreFixture();
  let current = true;
  const result = await f.invoke("open", () => { if (!current) throw new Error("Disconnected"); });
  if (reason === "connection") current = false;
  if (reason === "plugin") f.setSource({ ...f.source(), key: "replacement" });
  if (reason === "lease") f.replaceLease();
  f.release();
  await vi.waitFor(() => expect(f.manager.pending.view(f.id)).toMatchObject({ clickId: result.clickId, phase: "rejected" }));
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("projects one unambiguous plain shortcut per approved task card and rechecks authorization on use", async () => {
  const f = await fixture(), id = f.register(), other = f.register("other-task");
  const duplicate = '<button data-joko-action="ambiguous" data-joko-task-shortcut="gamepad">Play</button><span data-joko-action="ambiguous">Another action</span>';
  expect(await f.publish(id, duplicate + shortcutButton + '<button data-joko-action="next" data-joko-task-shortcut="panel">Next</button>')).toEqual({ accepted: true });
  expect(await f.publish(other, shortcutButton)).toEqual({ accepted: true });
  const list = () => f.manager.listTaskShortcuts("task", "owner");
  const items = list();
  expect(items).toEqual([{ actionId: "open", cardId: id, icon: "globe", label: "Show map · Travel dates", title: "Travel dates",
    revision: expect.stringMatching(/^[a-f0-9]{64}$/u), pending: false }]);
  const input = { ...items[0]!, sessionId: "task" };
  const invoke = () => f.manager.dispatchTaskShortcut(input, () => {}, "owner");
  for (const [request, owner] of [
    [{ ...input, actionId: "next" }, "owner"], [{ ...input, sessionId: "other-task" }, "owner"],
    [{ ...input, revision: "0".repeat(64) }, "owner"], [input, "other"],
  ] as const) expect(await f.manager.dispatchTaskShortcut(request, () => {}, owner)).toEqual({ accepted: false });
  expect(f.dispatch).not.toHaveBeenCalled();
  const first = await invoke();
  expect(first).toMatchObject({ accepted: true, clickId: expect.any(String) });
  expect(f.dispatch.mock.calls[0]?.[1]).toMatchObject({ callId: id, actionId: "open", clickId: first.clickId, change: false });
  expect(list()[0]?.pending).toBe(true);
  expect(await invoke()).toEqual({ accepted: false });
  expect(f.manager.acknowledgeAction("extension-one", { clickId: first.clickId, status: "done" })).toBe(true);
  expect(list()[0]?.pending).toBe(false);
  const original = f.source();
  f.setSource({ ...original, key: "replacement-installation" });
  expect(list()).toEqual([]);
  expect(await invoke()).toEqual({ accepted: false });
  f.setSource(original);
  const restored = new ExtensionCardsManager(f.options); cleanups.push(() => restored.dispose());
  expect(restored.listTaskShortcuts("task", "owner")).toEqual(items);
  const revoked = new ExtensionCardsManager({ ...f.options, assertProject: () => { throw new Error("Outside approved project."); } });
  cleanups.push(() => revoked.dispose());
  expect(revoked.listTaskShortcuts("task", "owner")).toEqual([]);
  expect(await revoked.dispatchTaskShortcut(input, () => {}, "owner")).toEqual({ accepted: false });
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});

it("keeps an interactive shortcut preview private to one approved click, package, task and connection", async () => {
  const f = await fixture(), cardId = f.register();
  await f.publish(cardId, shortcutButton);
  const owner = "owner", sessionId = "task", extension = "extension-one";
  const request = { ...f.manager.listTaskShortcuts(sessionId, owner)[0]!, sessionId, supportsPreview: true };
  const call = (supportsPreview: boolean) => f.manager.dispatchTaskShortcut({ ...request, supportsPreview }, () => {}, owner);
  const source = f.source(), key = source.key;
  f.setSource({ ...source, runtime: { ...source.runtime, card: { mobilePreview: true } } });
  const declined = await call(true);
  expect(declined).not.toHaveProperty("previewToken");
  expect(f.manager.offerShortcutPreview(extension, key, { clickId: declined.clickId, html: "Hidden" })).toBe(false);
  f.manager.acknowledgeAction(extension, { clickId: declined.clickId, status: "done" });
  f.setSource({ ...f.source(), mobilePreviewApproved: true });
  const desktop = await call(false);
  expect(desktop).not.toHaveProperty("previewToken");
  f.manager.acknowledgeAction(extension, { clickId: desktop.clickId, status: "done" });
  const result = await call(true);
  const clickId = result.clickId!, previewToken = result.previewToken!;
  expect(previewToken).toBeTruthy();
  expect(f.dispatch.mock.calls.at(-1)![1]).toMatchObject({ clickId, supportsPreview: true });
  const probe = { sessionId, cardId, clickId, previewToken, knownRevision: "", close: false };
  const poll = (change: Partial<typeof probe> = {}, connection = owner) => f.manager.previews.poll({ ...probe, ...change }, connection);
  expect(poll()).toEqual({ active: true });
  const html = '<button onclick="this.textContent=2">One</button>';
  const input = { clickId, html, immersive: true };
  expect(f.manager.offerShortcutPreview("other", key, input)).toBe(false);
  expect(f.manager.offerShortcutPreview(extension, "new", input)).toBe(false);
  for (const change of [{ html: "private-credential" }, { html: "文".repeat(350_000) }, { html: "\ud800" },
    { clickId: desktop.clickId }, { url: "http://127.0.0.1" }, { immersive: 1 }]) {
    expect(f.manager.offerShortcutPreview(extension, key, { ...input, ...change })).toBe(false);
  }
  expect(f.manager.offerShortcutPreview(extension, key, input)).toBe(true);
  expect(f.manager.offerShortcutPreview(extension, key, { ...input, html: "replacement" })).toBe(false);
  expect(f.manager.pending.view(cardId)).toBeNull();
  for (const change of [{ sessionId: "other-task" }, { cardId: "other" }, { previewToken: "wrong" }, { clickId: "later" }])
    expect(poll({ ...change, close: true })).toEqual({ active: false });
  expect(poll({ close: true }, "other")).toEqual({ active: false });
  const snapshot = poll();
  expect(snapshot).toMatchObject({ active: true, extensionName: "Calendar", immersive: true, html, revision: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  if (!("revision" in snapshot)) throw new Error("Missing preview");
  expect(poll({ knownRevision: snapshot.revision })).not.toHaveProperty("html");
  for (const secret of [previewToken, "onclick"]) expect(JSON.stringify([f.dispatch.mock.calls, f.events(), f.manager.get(sessionId, cardId)],
    (_k, value: unknown) => typeof value === "bigint" ? String(value) : value)).not.toContain(secret);
  f.setSource({ ...f.source(), mobilePreviewApproved: false });
  expect(poll()).toEqual({ active: false });
  f.setSource({ ...f.source(), mobilePreviewApproved: true });
  expect(poll()).toEqual({ active: false });
});

it("publishes only complete preview files and guards each chunk against the click, revision, owner and current approval", async () => {
  const f = await fixture(), cardId = f.register(), owner = "phone";
  f.setSource({ ...f.source(), mobilePreviewApproved: true, runtime: { ...f.source().runtime, card: { mobilePreview: true } } });
  await f.publish(cardId, shortcutButton);
  const result = await f.manager.dispatchTaskShortcut({ ...f.manager.listTaskShortcuts("task", owner)[0]!,
    sessionId: "task", supportsPreview: true }, () => {}, owner);
  const key = { sessionId: "task", cardId, clickId: result.clickId!, previewToken: result.previewToken! };
  const data = Buffer.alloc(limits.chunkBytes + 1, 97), path = "assets/程序.js";
  const base = { clickId: key.clickId, path, size: data.length, offset: 0, base64: data.subarray(0, -1).toString("base64") };
  const append = (change: Partial<typeof base> = {}) => f.manager.stageShortcutResource("extension-one", f.source().key, { ...base, ...change });
  const offer = (names = [path]) => f.manager.offerShortcutPreview("extension-one", f.source().key,
    { clickId: key.clickId, resources: names, html: "<h1>Preview</h1>", immersive: true, play: true });
  for (const path of ["index.html", "/etc/passwd", "../script.js", "%2e/x.js", "http://host/test.js", "a//b.js", "file.exe", "data?.js"])
    expect(append({ path })).toBe(false);
  for (const change of [{ offset: 1 }, { size: limits.snapshotBytes + 1 }, { base64: "a" }, { clickId: "other" }])
    expect(append(change)).toBe(false);
  expect(append()).toBe(true);
  expect(offer()).toBe(false);
  expect(append()).toBe(false);
  expect(append({ offset: limits.chunkBytes, base64: "YQ==" })).toBe(true);
  expect(offer(["other.js"])).toBe(false);
  expect(offer()).toBe(true);
  expect(append({ path: "other.js" })).toBe(false);
  const snapshot = f.manager.previews.poll({ ...key, knownRevision: "", close: false }, owner);
  const sha256 = createHash("sha256").update(data).digest("hex");
  expect(snapshot).toMatchObject({ active: true, play: true, resources: [{ path, byteLength: data.length, sha256 }] });
  if (!("revision" in snapshot)) throw new Error("Missing preview");
  const request = { ...key, path, revision: snapshot.revision!, sha256, offset: 0 };
  const read = (change: Partial<typeof request> = {}, connection = owner) => f.manager.previews.readResource({ ...request, ...change }, connection);
  for (const change of [{ sessionId: "other" }, { cardId: "other" }, { previewToken: "wrong" }, { clickId: "other" },
    { revision: "wrong" }, { path: "missing.js" }, { sha256: "wrong" }, { offset: 1 }, { offset: data.length }])
    expect(read(change)).toBeUndefined();
  expect(read({}, "other")).toBeUndefined();
  const bytes = Buffer.concat([read()!.data, read({ offset: limits.chunkBytes })!.data]);
  expect(bytes.equals(data)).toBe(true);
  f.setSource({ ...f.source(), mobilePreviewApproved: false });
  expect(read()).toBeUndefined();
  f.setSource({ ...f.source(), mobilePreviewApproved: true });
  expect(read()).toBeUndefined();
});

it("retires an unclaimed shortcut preview, lost permission, changed button and late response without a second dispatch", async () => {
  const f = await fixture(), cardId = f.register(), owner = "phone";
  f.setSource({ ...f.source(), mobilePreviewApproved: true, runtime: { ...f.source().runtime, card: { mobilePreview: true } } });
  await f.publish(cardId, shortcutButton);
  let valid = true;
  const open = async () => {
    const { clickId, previewToken } = await f.manager.dispatchTaskShortcut({ ...f.manager.listTaskShortcuts("task", owner)[0]!,
      sessionId: "task", supportsPreview: true }, () => { if (!valid) throw new Error("Gone"); }, owner);
    expect(previewToken).toBeTruthy();
    const offer = () => f.manager.offerShortcutPreview("extension-one", f.source().key, { clickId, html: "<h1>Preview</h1>" });
    const read = (close = false) => f.manager.previews.poll({ sessionId: "task", cardId, clickId: clickId!, previewToken: previewToken!, knownRevision: "", close }, owner);
    return { offer, read, clickId };
  };
  const first = await open();
  expect(first.read(true)).toEqual({ active: false });
  expect(first.offer()).toBe(false);
  f.manager.acknowledgeAction("extension-one", { clickId: first.clickId, status: "done" });
  const second = await open();
  expect(second.offer()).toBe(true);
  valid = false;
  expect(second.read()).toEqual({ active: false });
  valid = true;
  const third = await open();
  expect(third.offer()).toBe(true);
  const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
  try { expect(third.read()).toEqual({ active: false }); } finally { clock.mockRestore(); }
  const fourth = await open();
  expect(fourth.offer()).toBe(true);
  await f.publish(cardId, "<p>retired</p>");
  expect(fourth.read()).toEqual({ active: false });
  expect(f.dispatch).toHaveBeenCalledTimes(4);
});

it("drops task shortcut hints from composite controls and refuses card-wide forms or conditional PR sections", async () => {
  const f = await fixture(), id = f.register();
  const unsafe = ["disabled", 'data-joko-prompt=""', 'data-joko-submit="true"', 'data-joko-link="https://example.test/"',
    'data-joko-session-link="task"', 'data-joko-toggle="on"', 'data-joko-disclosure="closed"', 'data-joko-model-select=""',
    'data-joko-pr-merge-ready="joko/project#12"', 'data-joko-pr-open-only="invalid"'];
  const html = unsafe.map((attribute, index) => `<button data-joko-task-shortcut="globe" data-joko-action="a${index}" ${attribute}>Action</button>`).join("");
  expect(await f.publish(id, html + '<button data-joko-action="b" data-joko-task-shortcut="code">Invalid</button>'
    + '<div data-joko-action="c" data-joko-task-shortcut="panel">Not a button</div>')).toEqual({ accepted: true });
  expect(f.manager.get("task", id).card.html).not.toContain("data-joko-task-shortcut");
  const authorForm = JSON.stringify([{ name: "message", label: "Message", value: "Hello" }]);
  for (const marker of [`data-joko-form='${authorForm}'`, 'data-joko-pr-open-only="joko/project#12"']) {
    const card = f.register();
    expect(await f.publish(card, `<div ${marker}>${shortcutButton}</div>`)).toEqual({ accepted: true });
    expect(f.manager.get("task", card).card.html).toContain(marker.split("=")[0]);
  }
  expect(f.manager.listTaskShortcuts("task", "owner")).toEqual([]);
});

it("retires the original shortcut before delivery even after an identical republish and honors caller cancellation", async () => {
  const f = await fixture(), id = f.register(), abort = new AbortController();
  expect(await f.publish(id, shortcutButton)).toEqual({ accepted: true });
  const received = vi.fn();
  let resolve!: () => void;
  const manager = new ExtensionCardsManager({ ...f.options,
    dispatch: async (_scope, action, _current, _owner, beforeDelivery) => {
      await new Promise<void>(ready => { resolve = ready; });
      beforeDelivery!();
      received(action);
    } });
  cleanups.push(() => manager.dispose());
  const get = () => ({ ...manager.listTaskShortcuts("task", "owner")[0]!, sessionId: "task" });
  const input = get();
  const pending = manager.dispatchTaskShortcut(input, () => {}, "owner");
  expect(f.manager.cards.reopenForAction(id, f.manager.cards.callInfoOf(id)!)).toBe(true);
  expect(await f.publish(id, shortcutButton)).toEqual({ accepted: true });
  resolve();
  await expect(pending).rejects.toThrow("shortcut changed");
  expect(manager.pending.view(id)).toBeNull();
  expect(get().revision).not.toBe(input.revision);
  expect(await manager.dispatchTaskShortcut(input, () => {}, "owner")).toEqual({ accepted: false });
  const cancelled = manager.dispatchTaskShortcut(get(), () => {}, "owner", abort.signal);
  abort.abort(); resolve();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(manager.pending.view(id)).toBeNull();
  expect(received).not.toHaveBeenCalled();
});

it("bounds task shortcut discovery after ranking distinct cards and never revives a replaced hint", async () => {
  const f = await fixture();
  for (let i = 0; i < 17; i++) expect(await f.publish(f.register(), shortcutButton)).toEqual({ accepted: true });
  const list = () => f.manager.listTaskShortcuts("task", "owner");
  const candidates = () => f.store.listTaskShortcutCandidates("task").map(row => row.cardId);
  expect(list().map(item => item.cardId)).toEqual(candidates().slice(0, 16));
  expect(list()).toHaveLength(16);
  const started = Date.now();
  function append(i: number, hint: boolean, version = 1) {
    const id = "card-" + i;
    f.store.appendEvent({ id: "card-event-" + i + "-" + version, sessionId: "task", backendId: "runtime", targetId: "target",
      generation: 1, traceId: "extension-card:" + id, payload: { type: "extension_card_changed", card: {
        id, sessionId: "task", extensionId: "old", extensionName: "Retired", toolUseId: "", html: hint ? shortcutButton : "",
        text: "", height: 100, updatedAt: started + i + version } } });
  }
  f.store.transaction(() => { for (let i = 1; i <= 33; i++) append(i, true); });
  expect(candidates()).toEqual(Array.from({ length: 32 }, (_, i) => "card-" + (33 - i)));
  expect(list()).toEqual([]);
  append(33, false, 2);
  expect(candidates()).not.toContain("card-33");
  f.store.transaction(() => { for (let i = 34; i <= 287; i++) append(i, false); });
  expect(candidates()).toEqual(["card-32"]);
  append(288, false);
  expect(candidates()).toEqual([]);
});

it("seals private source authority and commits sanitized history before notifying readers", async () => {
  const f = await fixture(), id = f.register();
  const unsubscribe = f.store.subscribe(event => { if (event.payload.type === "extension_card_changed") expect(f.manager.get("task", id).card.html).toBe(event.payload.card.html); });
  expect(await f.publish(id, '<p>private-credential</p><script>bad()</script>')).toEqual({ accepted: true });
  expect(f.manager.get("task", id).card.html).toBe("<p>[REDACTED]</p>");
  const encoded = JSON.stringify(f.events().map(event => event.payload));
  expect(encoded).not.toContain("private-installation-generation"); expect(encoded).not.toContain("private-credential");
  const sealed = f.store.getSetting<EncryptedCredential>("service", "extension-card-records", id).value;
  expect(JSON.stringify(sealed)).not.toContain("private-installation-generation");
  expect(JSON.parse(f.vault.open(sealed, id)).row.authorityKey).toBe("private-installation-generation"); unsubscribe();
});
it("requires the original task and a currently declared action; passive edits have their own declaration", async () => {
  const f = await fixture(), id = f.register(), encoded = JSON.stringify([{ name: "body", label: "Body", value: "Hello" }]).replaceAll('"', "&quot;");
  await f.publish(id, `<div data-joko-form="${encoded}" data-joko-change="edit">Preview</div><button data-joko-action="save" data-joko-prompt="">Save</button>`);
  const request = { sessionId: "task", cardId: id, actionId: "save", prompt: "Typed", formValues: { body: "Changed" }, change: false };
  expect(await f.manager.dispatch({ ...request, actionId: "invented" }, () => {})).toBe(false);
  expect(await f.manager.dispatch({ ...request, actionId: "edit", change: true, formValues: {} }, () => {})).toBe(false);
  await expect(f.manager.dispatch({ ...request, sessionId: "other-task" }, () => {})).rejects.toThrow();
  expect(await f.manager.dispatch(request, () => {})).toBe(true);
  expect(f.dispatch.mock.calls[0]?.[1]).toMatchObject({ actionId: "save", prompt: "Typed", formValues: { body: "Changed" }, change: false });
  expect(await f.manager.dispatch({ ...request, actionId: "edit", prompt: "", change: true }, () => {})).toBe(true);
  expect(f.dispatch.mock.calls[1]?.[1]).toMatchObject({ spawnCallId: id, change: true });
  expect(f.manager.authorizeLink("task", id, "https://example.test/")).toBe(false);
});
it("keeps history inert after a package generation changes and after host restart", async () => {
  const f = await fixture(), id = f.register(); await f.publish(id); await f.manager.finalizeCall(id);
  const restarted = new ExtensionCardsManager(f.options); cleanups.push(() => restarted.dispose());
  expect(restarted.get("task", id)).toMatchObject({ working: false, animatedHtml: "", interactive: true });
  f.setSource({ ...f.source(), key: "new-private-generation" });
  expect(restarted.get("task", id)).toMatchObject({ working: false, interactive: false });
  await expect(restarted.dispatch({ sessionId: "task", cardId: id, actionId: "save", prompt: "", formValues: {}, change: false }, () => {})).rejects.toThrow();
  expect(f.dispatch).not.toHaveBeenCalled();
});
it("fences model selection and reset against the original approval, current button and available route", async () => {
  const f = await fixture(), id = f.register();
  const html = '<button data-joko-action="pick" data-joko-model-select="" data-joko-model-clear-action="inherit" data-joko-model-clear-label="Follow task">Choose</button><button data-joko-action="ordinary">Open</button>';
  await f.publish(id, html);
  const selection = { backendId: "pi", providerId: "work", modelId: "review", effort: "high", fastMode: "ultrafast" } as const;
  const groupedSelection = { ...selection, fastMode: false } as const;
  const delivered: ExtensionCardAction[] = [];
  let allowed = true, replace = false, available = true, account = "original-owner";
  const source = { sourceKey: "work-pi", backendId: "pi", providerId: "work", modelId: "review" };
  const directory = new ProviderGroupDirectory({ sources: () => [{ key: source.sourceKey, kind: "local", backendId: "pi", nativeBackendId: "pi",
    providerId: "work", nodeId: "node", displayName: "Work", providerName: "Work", agentKind: "pi", available, remotelyEnabled: false,
    models: [{ providerId: "work", modelId: "review", displayName: "Review", api: "openai-responses", contextWindow: 8192,
      maxOutputTokens: 1024, supportsImages: false, thinkingLevels: ["high"], cost: {} }], assertCurrent: () => {} }],
  running: () => 0, ownerGeneration: () => account,
    quotas: new ProviderGroupQuotaReader({ readLocal: async () => undefined, readRemote: async () => undefined }) });
  const taskModels = new TaskModelGroups({ store: f.store, ownerId: "node", directory, now: Date.now, modelEnabled: () => true, ownerGeneration: () => account });
  const config = taskModels.save(0n, [create(TaskModelGroupSchema, { groupId: "reviews", name: "Reviews", strategy: TaskModelGroupStrategy.ORDERED,
    effortId: "high", candidates: [{ source }] })]);
  const group = create(TaskModelGroupSelectionSchema, { groupId: "reviews", expectedRevision: config.revision });
  const manager = new ExtensionCardsManager({ ...f.options, captureModelSelection: (route: AppDefaultModelRouteValue, owner, requestedGroup) => {
    expect(owner).toBe("original");
    const currentGroup = requestedGroup && taskModels.captureCardSelection(requestedGroup, route);
    return () => { if (!allowed) throw new Error("Model access revoked"); currentGroup?.(); };
  }, dispatch: async (_scope, event, current, _owner, before) => {
    if (replace) expect(await f.publish(id, '<button data-joko-action="pick">Ordinary action now</button>')).toEqual({ accepted: true });
    before?.(); current(); delivered.push(event);
  } });
  cleanups.push(() => manager.dispose());
  const input = { sessionId: "task", cardId: id, actionId: "pick", prompt: "", formValues: {}, change: false };
  const submit = (values: Partial<Parameters<typeof manager.dispatch>[0]>) => manager.dispatch({ ...input, ...values }, () => {}, "original");
  expect(await submit({})).toBe(false);
  expect(await submit({ modelSelection: selection })).toBe(true);
  expect(await submit({ actionId: "inherit" })).toBe(true);
  expect(delivered.map(event => [event.actionId, event.modelSelection])).toEqual([["pick", selection], ["inherit", undefined]]);
  expect(await submit({ modelSelection: groupedSelection, modelGroup: group })).toBe(true);
  expect(delivered[2]?.modelSelection).toEqual({ ...groupedSelection, modelGroup: "reviews" });
  await expect(submit({ modelSelection: { ...groupedSelection, modelId: "different" }, modelGroup: group })).rejects.toThrow("unavailable");
  await expect(submit({ modelSelection: selection, modelGroup: group })).rejects.toThrow("unavailable");
  available = false;
  await expect(submit({ modelSelection: groupedSelection, modelGroup: group })).rejects.toThrow("unavailable");
  available = true;
  expect(await submit({ actionId: "inherit", modelGroup: group })).toBe(false);
  expect(await submit({ modelSelection: selection, modelGroup: { ...group, hasImages: true } })).toBe(false);
  const captured = taskModels.captureSelection(group.groupId, group.expectedRevision); account = "replacement";
  expect(captured).toThrow("changed");
  taskModels.save(config.revision, []);
  await expect(submit({ modelSelection: groupedSelection, modelGroup: group })).rejects.toThrow("changed");
  for (const actionId of ["ordinary", "inherit", "made-up"]) expect(await submit({ actionId, modelSelection: selection })).toBe(false);
  for (const payload of [{ prompt: "free text" }, { change: true }, { formValues: { name: "extra" } }, { uploadId: "upload" }]) expect(await submit({ ...payload, modelSelection: selection })).toBe(false);
  allowed = false; await expect(submit({ modelSelection: selection })).rejects.toThrow("revoked");
  allowed = true; replace = true;
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
  try { await expect(submit({ actionId: "inherit" })).rejects.toThrow("changed"); } finally { now.mockRestore(); }
  expect(delivered).toHaveLength(3);
});
it("restores mail from the existing card and supersedes only the same source/task/entity", async () => {
  const f = await fixture(), one = f.register(), first = mail();
  expect(await f.manager.mail.handle("extension-one", f.source().key, { callId: one, draft: first }, () => true)).toEqual({ ok: true });
  await f.manager.finalizeCall(one);
  const two = f.register(), second = { ...first, key: "22222222-2222-4222-8222-222222222222", fields: first.fields.map(field => ({ ...field, value: field.name === "body" ? "Fresh" : field.value })) };
  expect(await f.manager.mail.handle("extension-one", f.source().key, { callId: two, draft: second }, () => true)).toEqual({ ok: true });
  expect(readMailCard(f.manager.get("task", one).card.html)?.supersededBy).toBe(two);
  expect(await f.manager.mail.restore("extension-one", f.source().key, { callId: one }, () => true)).toEqual({ ok: false });
  expect(await f.manager.mail.restore("extension-one", f.source().key, { callId: two }, () => true)).toMatchObject({ ok: true, draft: { draftId: "draft-one" } });
  expect(await f.manager.mail.restore("extension-one", "forged-generation", { callId: two }, () => true)).toEqual({ ok: false });
  expect(await f.manager.mail.handle("extension-one", f.source().key, { callId: two, statusOnly: { state: "sent", status: "Sent" } }, () => true)).toEqual({ ok: true });
  expect(await f.manager.mail.handle("extension-one", f.source().key, { callId: two, draft: second }, () => true)).toEqual({ ok: false });
});
it("preserves extension card reads, updates, and project enforcement after target relocation", async () => {
  const f = await fixture();
  let deniedTarget: string | undefined;
  const manager = new ExtensionCardsManager({
    ...f.options,
    assertProject: (_extensionId, sessionId) => {
      if (f.store.getSession(sessionId).descriptor.targetId === deniedTarget) {
        throw new Error("Extension disabled for destination project.");
      }
    }
  });
  cleanups.push(() => manager.dispose());
  f.store.upsertTarget({ id: "target-relocated", backendId: "runtime", displayName: "Relocated", workspaceRoot: f.root, managed: false, trusted: true });
  const id = manager.registerCall("extension-one", f.source().key, "task", "native-tool");
  expect(await manager.cards.handleCardUpdate("extension-one", f.source().key,
    { type: "card-update", version: 1, callId: id, html: '<p>Before move</p><button data-joko-action="save">Save</button>' }, () => {})).toEqual({ accepted: true });
  await manager.finalizeCall(id);

  const before = f.store.getSession("task");
  f.store.relocateSessionTarget({
    sessionId: "task",
    expectedRevision: before.revision,
    expectedGeneration: before.descriptor.binding.generation,
    targetId: "target-relocated",
    projectId: "target-relocated",
    binding: { opaqueRef: "relocated-task", generation: 2 }
  });

  expect(manager.get("task", id).interactive).toBe(true);
  expect(manager.get("task", id).card.html).toContain("Before move");
  expect(await manager.dispatch({ sessionId: "task", cardId: id, actionId: "save", prompt: "", formValues: {}, change: false }, () => {})).toBe(true);
  expect(await manager.cards.handleCardUpdate("extension-one", f.source().key,
    { type: "card-update", version: 1, callId: id, html: '<p>After move</p><button data-joko-action="save">Save</button>' }, () => {})).toEqual({ accepted: true });
  expect(manager.get("task", id).card.html).toContain("After move");

  deniedTarget = "target-relocated";
  expect(manager.get("task", id).interactive).toBe(false);
  await expect(manager.dispatch({ sessionId: "task", cardId: id, actionId: "save", prompt: "", formValues: {}, change: false }, () => {})).rejects.toThrow("disabled");
});

it("retires only the withdrawn extension's pending clicks and rejects its late replies", async () => {
  const { manager } = await fixture();
  const begin = (extensionId: string, callId: string) => manager.pending.begin({
    extensionId, sessionId: "task", callId, spawnCallId: callId + "::reply", actionId: "save", label: "Saving"
  });
  const first = begin("extension-one", "one");
  const second = begin("extension-one", "two");
  const other = begin("extension-other", "three");
  expect(manager.acknowledgeAction("extension-one", { clickId: second, status: "accepted" })).toBe(true);
  manager.revoke("extension-one");
  for (const [callId, clickId] of [["one", first], ["two", second]] as const) {
    expect(manager.pending.view(callId)).toBeNull();
    expect(manager.acknowledgeAction("extension-one", { clickId, status: "done" })).toBe(false);
  }
  expect(manager.pending.isLocked("three")).toBe(true);
  expect(manager.acknowledgeAction("extension-other", { clickId: other, status: "done" })).toBe(true);
});

it("tracks per-click pending state, locks duplicate labeled clicks, enforces ack ownership, and clears on card update", async () => {
  const f = await fixture();
  const id = f.manager.registerCall("extension-one", f.source().key, "task", "native-tool");
  const initialHtml = '<button data-joko-action="merge" data-joko-pending-label="Merging...">Merge PR</button>';
  expect(await f.manager.cards.handleCardUpdate("extension-one", f.source().key,
    { type: "card-update", version: 1, callId: id, html: initialHtml }, () => {})).toEqual({ accepted: true });
  await f.manager.finalizeCall(id);

  const first = await f.manager.dispatchAction({
    sessionId: "task", cardId: id, actionId: "merge", prompt: "", formValues: {}, change: false
  }, () => {});
  expect(first.accepted).toBe(true);
  expect(first.clickId).toMatch(/^[A-Za-z0-9_-]{8,64}$/u);
  expect(f.dispatch.mock.calls.at(-1)?.[1]?.clickId).toBe(first.clickId);
  expect(f.manager.get("task", id).pending).toEqual({
    clickId: first.clickId,
    actionId: "merge",
    label: "Merging...",
    phase: "pending"
  });

  // Duplicate click while labeled pending action is locked is rejected.
  const duplicate = await f.manager.dispatchAction({
    sessionId: "task", cardId: id, actionId: "merge", prompt: "", formValues: {}, change: false
  }, () => {});
  expect(duplicate).toEqual({ accepted: false });

  // Wrong extension cannot ack another extension's clickId.
  expect(f.manager.acknowledgeAction("extension-other", { clickId: first.clickId, status: "done" })).toBe(false);
  expect(f.manager.get("task", id).pending?.phase).toBe("pending");

  // Rejected ack unlocks the card and records bounded note.
  expect(f.manager.acknowledgeAction("extension-one", { clickId: first.clickId, status: "rejected", note: "Checks still running" })).toBe(true);
  expect(f.manager.get("task", id).pending).toMatchObject({ phase: "rejected", note: "Checks still running" });

  // Card is unlocked after rejection; a second click succeeds and clears when the card removes/disables the button.
  const second = await f.manager.dispatchAction({
    sessionId: "task", cardId: id, actionId: "merge", prompt: "", formValues: {}, change: false
  }, () => {});
  expect(second.accepted).toBe(true);
  expect(f.manager.get("task", id).pending?.phase).toBe("pending");
  expect(await f.manager.cards.handleCardUpdate("extension-one", f.source().key,
    { type: "card-update", version: 1, callId: id, html: '<p>Merged</p>' }, () => {})).toEqual({ accepted: true });
  expect(f.manager.get("task", id).pending).toBeUndefined();
});

async function archiveFixture(other: "open" | "closed" | "merged" | "error" = "merged", count = 2) {
  const f = await fixture();
  const id = f.register();
  const extra = Array.from({ length: count - 1 }, (_, index) => '<div data-joko-pr-status="acme/app#' + (index + 2) + '"></div>').join("");
  const html = '<button data-joko-task-archive="acme/app#1" data-joko-task-archive-auto>Archive</button>' + extra;
  expect((await f.publish(id, html)).accepted).toBe(true);
  await f.manager.finalizeCall(id);
  const updatedAt = f.manager.get("task", id).card.updatedAt;
  const request = create(ExtensionCardServiceReviewArchiveRequestSchema, {
    sessionId: "task", cardId: id, cardUpdatedAt: timestampFromMs(updatedAt), sessionGeneration: 1n
  });
  const deps = { store: f.store, extensionCards: f.manager };
  const runtime = new SessionCodeHostContextRuntime({ store: f.store, providers: [{
    capability: "code-host.pull-request", supports: () => true, getPullRequest: async ref => {
      const state = ref.webUrl.endsWith("/1") ? "merged" : other;
      if (state === "error") throw new Error("Offline");
      return { state, draft: false, title: "PR", headBranch: "fix" };
    }
  }] });
  return { ...f, id, request, deps, runtime, review: () => reviewCardArchive(deps, runtime, request, () => {}) };
}

it("authorizes a merged archive only while the original card, authority, user input and complete PR set match", async () => {
  const f = await archiveFixture();
  const review = await f.review();
  expect(review.status).toBe(Archive.READY);
  const guard = create(ExtensionCardArchiveGuardSchema, { cardId: f.id, reviewDigest: review.reviewDigest });
  expect(() => assertCardArchive(f.deps, "task", guard)).not.toThrow();
  expect(() => assertCardArchive(f.deps, "other-task", guard)).toThrow();
  f.request.sessionGeneration++;
  expect((await f.review()).status).toBe(Archive.DISABLED);
  f.request.sessionGeneration--;
  f.request.lastUserInputAtMs = 123n;
  expect((await f.review()).status).toBe(Archive.DISABLED);
  f.setSource({ ...f.source(), key: "replacement" });
  expect(() => assertCardArchive(f.deps, "task", guard)).toThrow();
});

it.each([["open", Archive.WAITING], ["error", Archive.WAITING], ["closed", Archive.DISABLED]] as const)(
  "blocks an opted-in merge with another %s review", async (other, status) => {
    const f = await archiveFixture(other);
    expect(await f.review()).toEqual({ status, reviewDigest: "" });
  });
it("never authorizes from a truncated card projection or a departed owner", async () => {
  const f = await archiveFixture("merged", 17);
  expect((await f.review()).status).toBe(Archive.DISABLED);
  const ordinary = await archiveFixture();
  const current = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error("Revoked"); });
  await expect(reviewCardArchive(ordinary.deps, ordinary.runtime, ordinary.request, current)).rejects.toThrow("Revoked");
});
