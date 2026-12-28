import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OperationalStore } from "@joko/store";
import { readMailCard, type MailCardData } from "@joko/contracts";
import { CredentialVault, type EncryptedCredential } from "../credential-vault.js";
import { ExtensionCardsManager, type ExtensionCardAuthority } from "./manager.js";
import { MAIL_COMPOSE_RUNTIME_SOURCE } from "./mail-runtime-source.js";
import {
  createOperationalMailDraftRecordStore,
  MAIL_RECORDS_SETTING_OWNER,
  type MailDraftRecord,
  type MailRecordPruneLimits,
} from "./mail-record-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(mailRecordLimits?: Partial<MailRecordPruneLimits>) {
  const root = await mkdtemp(join(tmpdir(), "joko-mail-records-"));
  const store = new OperationalStore(join(root, "store.db"));
  cleanups.push(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const vault = await CredentialVault.open(join(root, "vault.key"));
  store.upsertBackend({
    id: "runtime",
    displayName: "Runtime",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: [],
  });
  store.upsertTarget({ id: "target", backendId: "runtime", displayName: "Workspace", workspaceRoot: root, managed: false, trusted: true });
  store.createSession({
    id: "task",
    backendId: "runtime",
    targetId: "target",
    title: "Mail Task",
    binding: { opaqueRef: "task", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    fastMode: false,
    createdAt: 1,
    updatedAt: 1,
  });
  const extensionId = "extension_mail_test";
  let source: ExtensionCardAuthority | undefined = {
    key: "mail-authority-gen-1",
    name: "Mail",
    runtime: { html: "ui/runtime.html", tools: [], mail: true, agent: true },
  };
  const makeManager = (limits = mailRecordLimits) => {
    const manager = new ExtensionCardsManager({
      store,
      vault,
      authority: () => source,
      redact: text => text,
      dispatch: async () => {},
      ...(limits ? { mailRecordLimits: limits } : {}),
    });
    cleanups.push(() => manager.dispose());
    return manager;
  };
  const manager = makeManager();
  const recordStore = createOperationalMailDraftRecordStore({ store, vault });
  return { root, store, vault, extensionId, source: () => source!, setSource: (next?: ExtensionCardAuthority) => { source = next; }, manager, makeManager, recordStore };
}

function mailDraft(key: string, overrides: Partial<MailCardData> = {}): MailCardData {
  return {
    accountId: "account-one",
    draftId: `draft-${key}`,
    key,
    from: "owner@example.test",
    fields: ["to", "cc", "bcc", "subject", "body"].map(name => ({ name, label: name, value: name === "body" ? "Hello" : "" })),
    attachments: [],
    state: "draft",
    status: "Saved",
    sendLabel: "Send",
    fromLabel: "From",
    ...overrides,
  };
}

function makeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, "0");
  return `11111111-1111-4111-8111-${hex}`;
}

interface MailRuntimeHarness {
  compose: {
    present(message: { callId: string }, account: Record<string, unknown>, snapshot: Record<string, unknown>): Promise<boolean>;
    beforeTool(args: Record<string, unknown>): Promise<Record<string, unknown> | null>;
    resolveDraft(account: string, draftId: string): Promise<MailDraftRecord | null>;
    handleCard(message: Record<string, unknown>): Promise<unknown>;
  };
}

function instantiateMailRuntime(options: {
  readonly send: (payload: Record<string, unknown>) => Promise<unknown>;
  readonly agentRun?: (payload: Record<string, unknown>) => Promise<{ ok: boolean }>;
  readonly adapter: Record<string, unknown>;
}): MailRuntimeHarness {
  const locks = new Map<string, Promise<unknown>>();
  const navigator = {
    locks: {
      request<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const previous = locks.get(name) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(() => fn());
        locks.set(name, run);
        return run;
      },
    },
  };
  const joko = {
    send: options.send,
    onHostMessage: () => {},
    ...(options.agentRun ? { agent: { run: options.agentRun } } : {}),
  };
  const fetchStub = async (url: string) => {
    if (url === "/app-context") {
      return { ok: true, json: async () => ({ ok: true, context: { locale: "en" } }) };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };
  const factory = new Function(
    "joko",
    "navigator",
    "fetch",
    "crypto",
    `${MAIL_COMPOSE_RUNTIME_SOURCE}\nreturn jokoMail;`,
  ) as (j: unknown, n: unknown, f: unknown, c: unknown) => { register(adapter: Record<string, unknown>): MailRuntimeHarness["compose"] };
  const sdk = factory(joko, navigator, fetchStub, globalThis.crypto);
  return { compose: sdk.register(options.adapter) };
}

it("keeps mail routing exclusively in the encrypted host store without accessing plugin data", async () => {
  const f = await fixture();
  const draft = { account: "account-one", draftId: "draft-active", callId: "extension-card:active", state: "draft", fingerprint: "fp-1" };
  const pluginData = { folder: "inbox", mailDraftCards: { injected: draft } };
  const sealed = f.vault.seal(JSON.stringify({ version: 1, data: pluginData }), f.extensionId);
  f.store.setSetting("service", "extension-runtime-kv", f.extensionId, sealed);
  const lookups = vi.spyOn(f.store, "findSetting");
  const mail = f.manager.mail;
  expect(await mail.handleRecords(f.extensionId, { op: "read" }, () => true)).toEqual({ ok: true, records: {} });
  expect(f.recordStore.readStrict(f.extensionId)).toBeNull();

  const records = {
    editing: draft,
    pending: { ...draft, draftId: "draft-pending", state: "pending" },
    sent: { ...draft, draftId: "draft-settled", state: "sent", updatedAt: 12345, continuePending: false, receipt: { id: "msg-1" } },
  };
  expect(await mail.handleRecords(f.extensionId, { op: "mutate", upsert: records }, () => true)).toEqual({ ok: true });
  const reopened = f.makeManager().mail;
  expect(await reopened.handleRecords(f.extensionId, { op: "read" }, () => true)).toEqual({ ok: true, records });
  expect(await reopened.handleRecords("other-extension", { op: "read" }, () => true)).toEqual({ ok: true, records: {} });
  expect(lookups).not.toHaveBeenCalledWith("service", "extension-runtime-kv", f.extensionId);
  expect(f.store.findSetting("service", "extension-runtime-kv", f.extensionId)?.value).toEqual(sealed);
  const stored = f.store.findSetting<EncryptedCredential>("service", MAIL_RECORDS_SETTING_OWNER, f.extensionId)!.value;
  expect(JSON.stringify(stored)).not.toContain("draft-active");
  expect(JSON.parse(f.vault.open(stored, f.extensionId))).toEqual({ version: 1, records });
});

it("requires a continuation decision for sent mail before accepting the mutation", async () => {
  const f = await fixture();
  const sent = { account: "account-one", draftId: "sent", callId: "extension-card:sent", state: "sent", receipt: { id: "msg" } };
  expect(await f.manager.mail.handleRecords(f.extensionId, { op: "mutate", upsert: { sent } }, () => true)).toEqual({ ok: false });
  expect(f.recordStore.readStrict(f.extensionId)).toBeNull();
});

it("prunes by UTF-8 bytes and rejects an oversized draft without losing the previous records", async () => {
  const f = await fixture({ softMaxEntries: 10, softMaxBytes: 380, hardMaxBytes: 640 });
  const mutate = (upsert: Record<string, MailDraftRecord>) =>
    f.manager.mail.handleRecords(f.extensionId, { op: "mutate", upsert }, () => true);
  const active = { account: "one", draftId: "active", callId: "extension-card:1", state: "draft", fingerprint: "收".repeat(72) } as const;
  const done = { account: "one", draftId: "done", callId: "extension-card:2", state: "deleted", updatedAt: 1 } as const;
  expect(await mutate({ active, done })).toEqual({ ok: true });
  expect(f.recordStore.readStrict(f.extensionId)?.records).toEqual({ active });
  expect(await mutate({ active: { ...active, fingerprint: "收".repeat(200) } })).toEqual({ ok: false });
  expect(f.recordStore.readStrict(f.extensionId)?.records).toEqual({ active });
});

it("protects >40 active drafts, pending writes, and continuePending sent cards while pruning oldest settled records", async () => {
  const f = await fixture({ softMaxEntries: 60, softMaxBytes: 512 * 1024, hardMaxBytes: 4 * 1024 * 1024 });

  // Publish a sent card awaiting a user continuation.
  const waitingContinueCallId = f.manager.registerCall(f.extensionId, f.source().key, "task", "tool-waiting");
  const waitingContinueKey = makeUuid(900);
  expect(
    await f.manager.mail.handle(
      f.extensionId,
      f.source().key,
      {
        callId: waitingContinueCallId,
        draft: mailDraft(waitingContinueKey, { state: "sent", status: "Continue failed", continueLabel: "Continue" }),
      },
      () => true,
    ),
  ).toEqual({ ok: true });
  await f.manager.finalizeCall(waitingContinueCallId);

  // Publish a completed sent card without continueLabel (eligible for pruning).
  const completedSentCallId = f.manager.registerCall(f.extensionId, f.source().key, "task", "tool-done");
  const completedSentKey = makeUuid(901);
  expect(
    await f.manager.mail.handle(
      f.extensionId,
      f.source().key,
      {
        callId: completedSentCallId,
        draft: mailDraft(completedSentKey, { state: "sent", status: "Message sent · Handed back" }),
      },
      () => true,
    ),
  ).toEqual({ ok: true });
  await f.manager.finalizeCall(completedSentCallId);

  // Seed 45 active drafts + 2 pending writes + 1 explicit continuePending sent + 1 waiting sent + 20 settled records.
  const batchUpsert = async (entries: Record<string, MailDraftRecord>, protectedKey?: string) => {
    const res = await f.manager.mail.handleRecords(
      f.extensionId,
      { op: "mutate", upsert: entries, ...(protectedKey ? { protectedKey } : {}) },
      () => true,
    );
    expect(res).toEqual({ ok: true });
  };

  const activeDrafts: Record<string, MailDraftRecord> = {};
  for (let i = 1; i <= 45; i++) {
    const key = makeUuid(i);
    activeDrafts[key] = { account: "account-one", draftId: `active-${i}`, callId: `extension-card:active-${i}`, state: "draft", updatedAt: i };
  }
  await batchUpsert(activeDrafts);

  const explicitContinueKey = makeUuid(902);
  const pendingKey1 = makeUuid(903);
  const pendingKey2 = makeUuid(904);
  const settledBatch: Record<string, MailDraftRecord> = {
    [pendingKey1]: { account: "account-one", draftId: "pending-1", callId: "extension-card:p1", state: "pending", updatedAt: 1 },
    [pendingKey2]: { account: "account-one", draftId: "pending-2", callId: "extension-card:p2", state: "pending", updatedAt: 2 },
    [explicitContinueKey]: { account: "account-one", draftId: "sent-continue", callId: "extension-card:sc", state: "sent", continuePending: true, receipt: { id: "r-sc" }, updatedAt: 3 },
    [waitingContinueKey]: { account: "account-one", draftId: `draft-${waitingContinueKey}`, callId: waitingContinueCallId, state: "sent", continuePending: true, receipt: { id: "r-waiting" }, updatedAt: 4 },
    [completedSentKey]: { account: "account-one", draftId: `draft-${completedSentKey}`, callId: completedSentCallId, state: "sent", continuePending: false, receipt: { id: "r-done" }, updatedAt: 5 },
  };
  for (let i = 10; i < 30; i++) {
    const key = makeUuid(1000 + i);
    settledBatch[key] = {
      account: "account-one",
      draftId: `settled-${i}`,
      callId: `extension-card:settled-${i}`,
      state: i % 2 === 0 ? "deleted" : "sent",
      ...(i % 2 === 1 ? { continuePending: false, receipt: { id: `r-${i}` } } : {}),
      updatedAt: i,
    };
  }
  await batchUpsert(settledBatch, makeUuid(1029));

  const after = await f.manager.mail.handleRecords(f.extensionId, { op: "read" }, () => true);
  expect(after.ok).toBe(true);
  const records = after.records!;

  // All 45 active drafts, both pending writes, explicit continuePending, and waiting sent card survive.
  for (let i = 1; i <= 45; i++) {
    expect(records[makeUuid(i)]).toBeDefined();
  }
  expect(records[pendingKey1]?.state).toBe("pending");
  expect(records[pendingKey2]?.state).toBe("pending");
  expect(records[explicitContinueKey]?.continuePending).toBe(true);
  expect(records[waitingContinueKey]?.continuePending).toBe(true);

  // Oldest completed settled records were pruned to satisfy the 60-entry soft cap, while newest settled survived.
  expect(Object.keys(records).length).toBeLessThanOrEqual(60);
  expect(records[completedSentKey]).toBeUndefined();
  expect(records[makeUuid(1010)]).toBeUndefined();
  expect(records[makeUuid(1029)]).toBeDefined();
});

it("enforces protected removals, terminal immutability, stale owner rejection, and corrupt-store fail-closed", async () => {
  const f = await fixture();
  const pendingKey = makeUuid(1);
  const sentKey = makeUuid(2);
  expect(
    await f.manager.mail.handleRecords(
      f.extensionId,
      {
        op: "mutate",
        upsert: {
          [pendingKey]: { account: "account-one", draftId: "d1", callId: "extension-card:1", state: "pending" },
          [sentKey]: { account: "account-one", draftId: "d2", callId: "extension-card:2", state: "sent", continuePending: false, receipt: { id: "r1" } },
        },
      },
      () => true,
    ),
  ).toEqual({ ok: true });

  expect(await f.manager.mail.handleRecords(f.extensionId, { op: "mutate", remove: [pendingKey] }, () => true)).toEqual({ ok: false });
  expect(await f.manager.mail.handleRecords(f.extensionId, { op: "mutate", remove: [sentKey] }, () => true)).toEqual({ ok: false });
  expect(
    await f.manager.mail.handleRecords(
      f.extensionId,
      { op: "mutate", upsert: { [sentKey]: { account: "account-one", draftId: "d2", callId: "extension-card:2", state: "draft" } } },
      () => true,
    ),
  ).toEqual({ ok: false });
  expect(await f.manager.mail.handleRecords(f.extensionId, { op: "read" }, () => false)).toEqual({ ok: false });

  // Corrupt host store fails closed rather than wiping existing receipts.
  f.store.setSetting("service", MAIL_RECORDS_SETTING_OWNER, f.extensionId, f.vault.seal("not-valid-json{", f.extensionId));
  expect(await f.manager.mail.handleRecords(f.extensionId, { op: "read" }, () => true)).toEqual({ ok: false });
});

it("preserves continuePending across restart and continues the original task without re-sending mail", async () => {
  const f = await fixture({ softMaxEntries: 4, softMaxBytes: 512 * 1024, hardMaxBytes: 4 * 1024 * 1024 });
  const callId = f.manager.registerCall(f.extensionId, f.source().key, "task", "tool-mail");
  const account = { ok: true, accountId: "account-one", accountEmail: "owner@example.test" };
  const snapshot = {
    status: "read_back",
    draftId: "draft-send-1",
    fingerprint: "fp-1",
    locator: { id: "draft-send-1" },
    headers: { from: "owner@example.test", to: "dest@example.test", cc: "", bcc: "", subject: "Status" },
    editor: { editable: true, format: "text", body: "Ready", quote: "" },
    attachments: [],
  };

  let sendCount = 0;
  let continueShouldSucceed = false;
  const continuedEvents: unknown[] = [];

  const bindRuntime = (manager: ExtensionCardsManager) =>
    instantiateMailRuntime({
      send: async payload => {
        if (payload.type === "mail-draft-records") {
          return manager.mail.handleRecords(f.extensionId, payload, () => true);
        }
        if (payload.type === "mail-draft-update") {
          return manager.mail.handle(f.extensionId, f.source().key, payload, () => true);
        }
        if (payload.type === "mail-draft-read") {
          return manager.mail.restore(f.extensionId, f.source().key, payload, () => true);
        }
        return { ok: false };
      },
      agentRun: async payload => {
        if (!continueShouldSucceed) return { ok: false };
        continuedEvents.push(payload.event);
        return { ok: true };
      },
      adapter: {
        providerName: "FixtureMail",
        draftStorage: "server",
        selectAccount: async () => account,
        readDraft: async () => ({ ok: true, data: { readBack: structuredClone(snapshot) } }),
        writeDraft: async (req: { send?: boolean }) => {
          if (req.send) {
            sendCount += 1;
            return { ok: true, data: { sent: true, receipt: { messageId: "sent-msg-1" } } };
          }
          return { ok: true, data: { readBack: structuredClone(snapshot) } };
        },
      },
    });

  const first = bindRuntime(f.manager);
  expect(await first.compose.present({ callId }, account, structuredClone(snapshot))).toBe(true);
  await f.manager.finalizeCall(callId);

  const card = readMailCard(f.manager.get("task", callId).card.html)!;
  const values = Object.fromEntries(card.fields.map(field => [field.name, field.value]));

  // Start send and click Send Now while agent continuation fails.
  f.manager.cards.reopenForAction(callId, f.manager.cards.callInfoOf(callId) ?? {
    extensionId: f.extensionId,
    authorityKey: f.source().key,
    sessionId: "task",
    sessionCreatedAt: 1,
    targetId: "target",
    toolUseId: "tool-mail",
  });
  const sendingPromise = first.compose.handleCard({
    actionId: `mail:send:${card.key}`,
    callId,
    formValues: values,
    change: false,
    userActionToken: "tok-1",
  });
  await vi.waitFor(() => expect(readMailCard(f.manager.get("task", callId).card.html)?.pendingSend).toBeDefined());
  await first.compose.handleCard({
    actionId: `mail:now:${card.key}`,
    callId,
    formValues: values,
    change: false,
  });
  await sendingPromise;

  expect(sendCount).toBe(1);
  expect(readMailCard(f.manager.get("task", callId).card.html)).toMatchObject({ state: "sent", continueLabel: "Continue" });
  const storedBeforeRestart = f.recordStore.readStrict(f.extensionId)!.records[card.key]!;
  expect(storedBeforeRestart).toMatchObject({ state: "sent", continuePending: true, receipt: { messageId: "sent-msg-1" } });

  // Add 5 other settled records so softMaxEntries=4 triggers pruning; our continuePending record must survive!
  const extras: Record<string, MailDraftRecord> = {};
  for (let i = 1; i <= 5; i++) {
    extras[makeUuid(500 + i)] = { account: "account-one", draftId: `old-${i}`, callId: `extension-card:old-${i}`, state: "deleted", updatedAt: i };
  }
  expect(await f.manager.mail.handleRecords(f.extensionId, { op: "mutate", upsert: extras, protectedKey: makeUuid(505) }, () => true)).toEqual({ ok: true });
  expect(f.recordStore.readStrict(f.extensionId)!.records[card.key]?.continuePending).toBe(true);

  // Restart host manager + mail runtime (empty in-memory mailEdits) and click Continue.
  const restartedManager = f.makeManager({ softMaxEntries: 4, softMaxBytes: 512 * 1024, hardMaxBytes: 4 * 1024 * 1024 });
  restartedManager.cards.reopenForAction(callId, {
    extensionId: f.extensionId,
    authorityKey: f.source().key,
    sessionId: "task",
    sessionCreatedAt: 1,
    targetId: "target",
    toolUseId: "tool-mail",
  });
  continueShouldSucceed = true;
  const restarted = bindRuntime(restartedManager);
  await restarted.compose.handleCard({
    actionId: `mail:continue:${card.key}`,
    callId,
    change: false,
    userActionToken: "tok-2",
  });

  expect(sendCount).toBe(1);
  expect(continuedEvents).toEqual([
    { provider: "FixtureMail", account: "account-one", draftId: "draft-send-1", receipt: { messageId: "sent-msg-1" } },
  ]);
  expect(readMailCard(restartedManager.get("task", callId).card.html)).toMatchObject({ state: "sent" });
  expect(readMailCard(restartedManager.get("task", callId).card.html)?.continueLabel).toBeUndefined();
  expect(f.recordStore.readStrict(f.extensionId)!.records[card.key]?.continuePending).toBe(false);

  // Duplicate send via tool after restart returns alreadySent without calling writeDraft again.
  const duplicateSend = await restarted.compose.beforeTool({
    operation: "send",
    account: "account-one",
    draftId: "draft-send-1",
    readOnly: false,
  });
  expect(duplicateSend).toMatchObject({ ok: true, data: { sent: true, alreadySent: true, receipt: { messageId: "sent-msg-1" } } });
  expect(sendCount).toBe(1);
});
