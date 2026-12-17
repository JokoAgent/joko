import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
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
