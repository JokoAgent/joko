import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackendDescriptor, SessionDescriptor, TargetDescriptor } from "@joko/core";
import { OperationalStore } from "@joko/store";
import { afterEach, describe, expect, it } from "vitest";
import { ModelWorkingContextCoordinator } from "./model-working-context.js";
import { SessionContextBudgetCoordinator } from "./session-context-budget.js";
import { mkdtempSync } from "./test-paths.js";

const openStores: OperationalStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "joko-context-budget-"));
  dirs.push(dir);
  const store = new OperationalStore(join(dir, "state.db"));
  openStores.push(store);

  const backend: BackendDescriptor = {
    id: "pi",
    displayName: "Pi",
    version: "1.0.0",
    adapterKind: "pi-stdio",
    instanceGeneration: 1,
    health: "healthy",
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map([
      ["model.working_context", { key: "model.working_context", supported: true, options: [] }]
    ]),
    models: [
      {
        providerId: "openai",
        modelId: "gpt-5",
        displayName: "GPT-5",
        api: "openai-responses",
        contextWindow: 400_000,
        contextWindowMax: 1_000_000,
        defaultWorkingContextTokens: 400_000,
        maxOutputTokens: 16_384,
        supportsImages: true,
        thinkingLevels: [],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }
    ],
    tools: [],
    diagnostics: []
  };
  store.upsertBackend(backend);

  const target: TargetDescriptor = {
    id: "target-1",
    backendId: "pi",
    displayName: "Local",
    workspaceRoot: dir,
    trusted: true,
    managed: false
  };
  store.upsertTarget(target);

  const session: SessionDescriptor = {
    id: "session-1",
    title: "Inspect Context",
    backendId: "pi",
    targetId: "target-1",
    providerId: "openai",
    modelId: "gpt-5",
    permissionMode: "ask",
    pinned: false,
    archived: false,
    planMode: false,
    fastMode: false,
    binding: {
      opaqueRef: "native-1",
      generation: 1
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000
  };
  store.createSession(session);

  const append = (payload: Parameters<OperationalStore["appendEvent"]>[0]["payload"]) =>
    store.appendEvent({
      sessionId: "session-1",
      backendId: "pi",
      targetId: "target-1",
      generation: 1,
      traceId: "trace-1",
      payload
    });

  append({
    type: "message_complete",
    role: "user",
    blocks: [{ kind: "text", text: "Explain the context budget breakdown in detail." }]
  });
  append({
    type: "tool_start",
    callId: "call-1",
    name: "read_file",
    input: JSON.stringify({ path: "src/index.ts" })
  });
  append({
    type: "tool_result",
    callId: "call-1",
    name: "read_file",
    output: "export const a = 1;\n".repeat(120),
    isError: false
  });
  append({
    type: "message_complete",
    role: "assistant",
    blocks: [{ kind: "text", text: "Here is the breakdown summary." }]
  });

  let activeAccount = "account-alpha";
  const models = new ModelWorkingContextCoordinator({
    store,
    currentOwner: () => ({ ownerId: "server-1", generation: 1 }),
    resolveRoute: () => ({
      model: backend.models[0]!,
      catalogRevision: 1n,
      instanceGeneration: 1,
      providerRevision: 1n,
      supported: true,
      available: true
    }),
    refresh: async () => undefined
  });

  const coordinator = new SessionContextBudgetCoordinator(
    store,
    models,
    async () => undefined,
    () => false,
    () => activeAccount,
    () => ({ contextWindowTokens: 400_000, autoCompactLimitTokens: 360_000, pendingApply: false })
  );

  return {
    store,
    coordinator,
    setAccount(next: string) {
      activeAccount = next;
    }
  };
}

describe("SessionContextBudgetCoordinator breakdown and account fingerprint", () => {
  it("projects account-bound token breakdown and updates fingerprint when switching provider accounts", () => {
    const f = createFixture();
    const first = f.coordinator.read("session-1", 1, {
      reportedContextTokens: 4_000,
      reportedContextWindow: 400_000
    });
    expect(first.accountFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(first.breakdown).toBeDefined();
    expect(first.codexContext).toEqual({ contextWindowTokens: 400_000, autoCompactLimitTokens: 360_000,
      pendingApply: false, source: "native_configuration" });
    expect(f.coordinator.read("session-1", 1, { includeBreakdown: false }).codexContext).toBeUndefined();
    expect(first.breakdown?.accountFingerprint).toBe(first.accountFingerprint);
    expect(first.breakdown?.totalBasisTokens).toBe(4_000);
    expect(first.breakdown?.messageCount).toBe(4);
    expect(first.breakdown?.topItems.length).toBeGreaterThan(0);

    // Switching account produces a new fingerprint and drops breakdown when expectedAccountFingerprint mismatches
    f.setAccount("account-beta");
    const mismatched = f.coordinator.read("session-1", 1, {
      reportedContextTokens: 4_000,
      reportedContextWindow: 400_000,
      expectedAccountFingerprint: first.accountFingerprint
    });
    expect(mismatched.accountFingerprint).not.toBe(first.accountFingerprint);
    expect(mismatched.breakdown).toBeUndefined();
    expect(mismatched.codexContext).toBeUndefined();

    const fresh = f.coordinator.read("session-1", 1, {
      reportedContextTokens: 4_000,
      reportedContextWindow: 400_000,
      expectedAccountFingerprint: mismatched.accountFingerprint
    });
    expect(fresh.breakdown?.accountFingerprint).toBe(mismatched.accountFingerprint);
  });

  it("drops the breakdown automatically if the provider account switches mid-read", () => {
    const f = createFixture();
    let reads = 0;
    const racingCoordinator = new SessionContextBudgetCoordinator(
      f.store,
      f.coordinator.models,
      async () => undefined,
      () => false,
      () => {
        reads += 1;
        return reads === 1 ? "account-before" : "account-after";
      },
      () => { throw new Error("Do not inspect a replaced account"); }
    );

    const result = racingCoordinator.read("session-1", 1, {
      reportedContextTokens: 2_500,
      reportedContextWindow: 400_000
    });
    expect(result.accountFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(result.breakdown).toBeUndefined();
  });
});
