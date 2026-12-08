import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD } from "@joko/core";
import { OperationalStore } from "./operational-store.js";
import { createHash } from "node:crypto";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fingerprint(opaqueRef: string): string {
  return `sha256:${createHash("sha256").update(opaqueRef, "utf8").digest("hex")}`;
}

function setupStore() {
  const dir = mkdtempSync(join(tmpdir(), "joko-store-relocate-"));
  dirs.push(dir);
  const store = new OperationalStore(join(dir, "store.sqlite"));
  store.upsertBackend({
    id: "pi", adapterKind: "pi", displayName: "Pi", version: "1.0.0", instanceGeneration: 1,
    health: "healthy", installationState: "installed", authenticationState: "authenticated",
    capabilities: new Map(), models: [], tools: [], diagnostics: []
  });
  store.upsertBackend({
    id: "codex", adapterKind: "codex", displayName: "Codex", version: "1.0.0", instanceGeneration: 1,
    health: "healthy", installationState: "installed", authenticationState: "authenticated",
    capabilities: new Map(), models: [], tools: [], diagnostics: []
  });
  store.upsertTarget({
    id: "target-a", backendId: "pi", displayName: "Alpha", workspaceRoot: join(dir, "alpha"), managed: false, trusted: true
  });
  store.upsertTarget({
    id: "target-b", backendId: "pi", displayName: "Beta", workspaceRoot: join(dir, "beta"), managed: false, trusted: true
  });
  store.upsertTarget({
    id: "target-untrusted", backendId: "pi", displayName: "Untrusted", workspaceRoot: join(dir, "untrusted"), managed: false, trusted: false
  });
  store.upsertTarget({
    id: "target-codex", backendId: "codex", displayName: "Codex Proj", workspaceRoot: join(dir, "codex"), managed: false, trusted: true
  });
  const created = store.createSession({
    id: "sess-1", targetId: "target-a", projectId: "target-a", backendId: "pi",
    binding: { opaqueRef: "pi:/alpha/sess-1.jsonl", nativeSessionId: "nat-1", generation: 1 },
    title: "Relocatable task", fastMode: false, permissionMode: "ask", planMode: false,
    archived: false, pinned: false, createdAt: 100, updatedAt: 100
  });
  return { store, created, dir };
}

describe("OperationalStore.relocateSessionTarget", () => {
  it("atomically updates target_id, project_id, binding, generation, and remaps native history fingerprints", () => {
    const { store, created } = setupStore();
    try {
      const oldFp = fingerprint("pi:/alpha/sess-1.jsonl");
      store.appendEvent({
        backendId: "pi", targetId: "target-a", sessionId: "sess-1", generation: 1, traceId: "msg-1",
        payload: { type: "message_complete", role: "user", blocks: [{ kind: "text", text: "Hello from alpha" }] },
        metadata: { namespace: "native.history", fields: { [NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]: oldFp } }
      });

      const relocated = store.relocateSessionTarget({
        sessionId: "sess-1",
        expectedRevision: created.revision,
        expectedGeneration: 1,
        targetId: "target-b",
        projectId: "target-b",
        binding: { opaqueRef: "pi:/beta/sess-1-moved.jsonl", nativeSessionId: "nat-2", generation: 2 },
        movedAt: 200
      });

      expect(relocated.descriptor.targetId).toBe("target-b");
      expect(relocated.descriptor.projectId).toBe("target-b");
      expect(relocated.descriptor.binding).toEqual({
        opaqueRef: "pi:/beta/sess-1-moved.jsonl",
        nativeSessionId: "nat-2",
        generation: 2
      });
      const events = store.listEvents({ sessionId: "sess-1", activeNativeTimeline: true });
      const msg = events.find(e => e.payload.type === "message_complete");
      expect(msg).toBeDefined();
      expect(msg?.metadata?.fields[NATIVE_HISTORY_BINDING_FINGERPRINT_FIELD]).toBe(fingerprint("pi:/beta/sess-1-moved.jsonl"));
    } finally {
      store.close();
    }
  });

  it("rejects untrusted targets, cross-backend targets, and bound schedules or active runs", () => {
    const { store, created } = setupStore();
    try {
      expect(() => store.relocateSessionTarget({
        sessionId: "sess-1", expectedRevision: created.revision, expectedGeneration: 1,
        targetId: "target-untrusted", projectId: "target-untrusted",
        binding: { opaqueRef: "pi:/u/1.jsonl", nativeSessionId: "nat-u", generation: 2 }
      })).toThrow(/trusted local Target/i);

      expect(() => store.relocateSessionTarget({
        sessionId: "sess-1", expectedRevision: created.revision, expectedGeneration: 1,
        targetId: "target-codex", projectId: "target-codex",
        binding: { opaqueRef: "codex:1", nativeSessionId: "nat-c", generation: 2 }
      })).toThrow(/same Backend/i);

      store.upsertSchedule({
        id: "sched-bound", name: "Bound", kind: "manual", timezone: "UTC", enabled: true,
        sessionMode: "bound", sessionId: "sess-1", targetId: "target-a", backendId: "pi",
        prompt: { text: "ping", images: [], files: [], mentions: [], disposition: "prompt" },
        executionSnapshot: { permissionMode: "ask" },
        overlapPolicy: "skip", misfirePolicy: "skip"
      });
      expect(store.sessionTargetRelocationBlocker("sess-1")).toBe("schedule");
      expect(() => store.relocateSessionTarget({
        sessionId: "sess-1", expectedRevision: store.getSession("sess-1").revision, expectedGeneration: 1,
        targetId: "target-b", projectId: "target-b",
        binding: { opaqueRef: "pi:/beta/2.jsonl", nativeSessionId: "nat-2", generation: 2 }
      })).toThrow(/bound to schedule/i);
    } finally {
      store.close();
    }
  });
});
