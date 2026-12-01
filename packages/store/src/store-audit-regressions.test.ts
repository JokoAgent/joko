import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { OperationalStore } from "./operational-store.js";
import { PartnerNetworkStore, networkHash, networkHumanId } from "./partner-network-store.js";
import { ProviderSharingStore } from "./provider-sharing-store.js";
import { ContactStore } from "./contact-store.js";
import { materializeContactSyncState, stableContactSyncJson } from "./contact-sync.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function createSessionStore(): { readonly store: OperationalStore; readonly sessionId: string } {
  const store = new OperationalStore(":memory:");
  cleanups.push(() => store.close());
  store.upsertBackend({
    id: "backend-a",
    displayName: "Backend",
    version: "test",
    health: "healthy",
    adapterKind: "fixture",
    instanceGeneration: 0,
    installationState: "installed",
    authenticationState: "not_required",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-a",
    backendId: "backend-a",
    displayName: "Project",
    workspaceRoot: "D:/workspace",
    managed: false,
    trusted: true
  });
  store.createSession({
    id: "session-1",
    backendId: "backend-a",
    targetId: "target-a",
    title: "Task",
    binding: { opaqueRef: "native/task.jsonl", generation: 1 },
    pinned: false,
    archived: false,
    permissionMode: "ask",
    planMode: false,
    providerId: "provider-a",
    modelId: "model-a",
    fastMode: false,
    createdAt: 1,
    updatedAt: 1
  });
  return { store, sessionId: "session-1" };
}

describe("store audit regressions", () => {
  it("resets a session whose queue is paused with resume_on_user_input=1 without violating CHECK constraint", () => {
    const { store, sessionId } = createSessionStore();
    const session = store.getSession(sessionId);
    store.setQueuePaused({
      sessionId,
      paused: true,
      reason: "restarted",
      resumeOnUserInput: true,
      traceId: "trace-reset-1"
    });
    expect(store.getQueueControl(sessionId)).toMatchObject({ paused: true, resumeOnUserInput: true });
    const reset = store.runOperation(
      { id: "op-reset-1", kind: "reset", body: { sessionId } },
      (transaction) => transaction.commitSessionReset({
        sessionId,
        sourceBinding: session.descriptor.binding,
        binding: { opaqueRef: "native/task-2.jsonl", generation: 2 },
        operationId: "op-reset-1",
        traceId: "trace-reset-1"
      })
    );
    expect(store.getSession(sessionId).descriptor.binding.generation).toBe(2);
    expect(store.getQueueControl(sessionId)).toMatchObject({ paused: false, resumeOnUserInput: false });
  });

  it("clears credentials and rejects authentication/management for removed Partner Network members", () => {
    const database = new OperationalStore(":memory:");
    cleanups.push(() => database.close());
    const store = new PartnerNetworkStore(database, () => 1_000_000);
    const ownerId = networkHumanId("home-a");
    const guestId = networkHumanId("home-b");
    const room = store.create({
      operationId: "create-1",
      name: "Group",
      displayName: "Owner",
      serverId: "home-a",
      origin: "https://home-a.example",
      partners: []
    });
    const linkDigest = networkHash("invite-1");
    store.invite({ operationId: "inv-1", roomId: room.id, actorId: ownerId, expectedRevision: store.get(room.id).revision, digest: linkDigest, reusable: false, lifetimeMs: 60_000 });
    const credDigest = networkHash("guest-cred");
    store.accept({ operationId: "join-1", linkDigest, homeServerId: "home-b", displayName: "Guest", credentialDigest: credDigest });
    expect(store.authenticate(room.id, credDigest).id).toBe(guestId);

    store.manage({ operationId: "rm-1", roomId: room.id, actorId: ownerId, expectedRevision: store.get(room.id).revision, action: "remove-member", targetId: guestId, value: "", throughSequence: 0 });
    const afterRemove = store.get(room.id);
    expect(afterRemove.members.find((m) => m.id === guestId)?.credentialDigest).toBe("");
    expect(() => store.authenticate(room.id, credDigest)).toThrow();
    expect(() => store.manage({ operationId: "hide-1", roomId: room.id, actorId: guestId, expectedRevision: afterRemove.revision, action: "remove-list", targetId: "", value: "", throughSequence: 0 })).toThrow();
  });

  it("produces valid canonical JSON in stableContactSyncJson and preserves shared DAG objects", () => {
    const shared = { counter: 1, nodeId: "node-a" };
    const value = { b: shared, a: shared, arr: [shared, { z: 2, y: 1 }] };
    const serialized = stableContactSyncJson(value);
    expect(serialized).toBe(stableContactSyncJson(JSON.parse(JSON.stringify(value))));
    expect(JSON.parse(serialized)).toEqual(value);

    const cyclic: Record<string, unknown> = { ok: 1 };
    cyclic.self = cyclic;
    expect(stableContactSyncJson(cyclic)).toBe('{"ok":1,"self":"[circular]"}');
  });

  it("clamps contact updatedAt >= createdAt under peer clock skew and backward local clock steps", () => {
    let now = 10_000;
    const contacts = new ContactStore(":memory:", { now: () => now });
    cleanups.push(() => contacts.close());
    const created = contacts.createContact({
      expectedDirectoryRevision: contacts.directoryState().revision,
      displayName: "Alice",
      kind: "person"
    }).contact!;
    const captured = contacts.readContactSyncState("node-a");
    const skewed = {
      ...captured.state,
      contacts: captured.state.contacts.map((contact) => ({
        ...contact,
        createdAt: { ...contact.createdAt, value: 50_000 },
        updatedAt: { ...contact.updatedAt, value: 10_000 }
      }))
    };
    const materialized = materializeContactSyncState(skewed);
    expect(materialized.contacts[0]!.updatedAt).toBe(50_000);

    // Backward local clock step must still satisfy CHECK(updated_at >= created_at)
    now = 5_000;
    const updated = contacts.updateContact(created.id, created.revision, { summary: "Updated" });
    expect(updated.updatedAt).toBeGreaterThanOrEqual(updated.createdAt);
  });

  it("validates per-item referenceRequests counters, cacheWrite1hTokens, and costRates in recordUsageObservation", () => {
    const { store, sessionId } = createSessionStore();
    const base = {
      ownerId: "owner-1",
      sessionId,
      sourceId: "src-1",
      generation: 1,
      backendId: "backend-a",
      providerId: "provider-a",
      modelId: "model-a",
      measuredAt: Date.UTC(2026, 9, 29),
      inputTokens: 100,
      outputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 100,
      totalTokens: 300
    };
    expect(() => store.recordUsageObservation({
      ...base,
      referenceRequests: [
        { inputTokens: -50, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
        { inputTokens: 150, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 100, totalTokens: 300 }
      ]
    })).toThrow();
    expect(() => store.recordUsageObservation({
      ...base,
      referenceRequests: [
        { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 50, cacheWrite1hTokens: 60, totalTokens: 250 }
      ]
    })).toThrow();
    expect(() => store.recordUsageObservation({
      ...base,
      referenceRequests: [
        { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 50, totalTokens: 250, costRates: { inputMicrosPerMillion: -1 } }
      ]
    })).toThrow();
  });

  it("accepts idempotent ProviderSharingStore.apply retries whose person fields normalize identically", () => {
    const database = new OperationalStore(":memory:");
    cleanups.push(() => database.close());
    const store = new ProviderSharingStore(database, () => 1_000_000);
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    store.issue({
      shareId: "share-1",
      backendId: "pi",
      providerId: "openai",
      providerName: "OpenAI",
      owner: { name: "Owner", avatarUrl: null },
      linkDigest: hash("link-1")
    });
    const req = {
      id: "req-1",
      linkDigest: hash("link-1"),
      homeServerId: "home-b",
      deviceId: "dev-b",
      person: { name: "Recipient", avatarUrl: "https://example.com" },
      requestDigest: hash("req-1"),
      credentialDigest: hash("cred-1"),
      pairingCode: "1234"
    };
    const first = store.apply(req, "home-a");
    expect(first.person.avatarUrl).toBe("https://example.com/");
    const retry = store.apply({ ...req, pairingCode: "9999" }, "home-a");
    expect(retry).toEqual(first);
  });
});
