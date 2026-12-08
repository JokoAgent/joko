import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeBackendAdapter, PI_LIKE_PROFILE } from "@joko/testkit";
import { OperationalStore } from "@joko/store";
import type { PortableNativeSession, TargetDescriptor } from "@joko/core";
import { SessionHost } from "./session-host.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class RelocatableFakeAdapter extends FakeBackendAdapter {
  readonly storedPayloads = new Map<string, Uint8Array>();
  readonly deletedRefs: string[] = [];
  readonly importedTargets: string[] = [];

  async readStoredPortableNativeSession(input: {
    readonly target: TargetDescriptor;
    readonly binding: { readonly opaqueRef: string; readonly nativeSessionId?: string; readonly generation: number };
    readonly assertCurrent: () => void;
  }): Promise<PortableNativeSession | undefined> {
    input.assertCurrent();
    const bytes = this.storedPayloads.get(input.binding.opaqueRef);
    if (!bytes) return undefined;
    return { bytes, sha256: "deadbeef", nativeSessionId: input.binding.nativeSessionId ?? "nat" };
  }

  async importPortableNativeSession(input: {
    readonly target: TargetDescriptor;
    readonly bytes: Uint8Array;
    readonly generation: number;
    readonly nativeSessionId?: string;
  }) {
    this.importedTargets.push(input.target.workspaceRoot);
    const opaqueRef = `relocated:${input.target.id}:${input.nativeSessionId ?? "moved"}`;
    this.storedPayloads.set(opaqueRef, input.bytes);
    return { opaqueRef, nativeSessionId: input.nativeSessionId ?? "moved", generation: input.generation };
  }

  override async deleteSession(binding: { readonly opaqueRef: string; readonly generation: number }) {
    this.deletedRefs.push(binding.opaqueRef);
    this.storedPayloads.delete(binding.opaqueRef);
  }
}

describe("SessionHost Phase 2 local execution-directory relocation", () => {
  it("migrates materialized native persistence, commits target_id rebind, and cleans up source", async () => {
    const dir = mkdtempSync(join(tmpdir(), "joko-relocate-host-"));
    dirs.push(dir);
    const alphaRoot = join(dir, "alpha");
    const betaRoot = join(dir, "beta");
    mkdirSync(alphaRoot, { recursive: true });
    mkdirSync(betaRoot, { recursive: true });

    const store = new OperationalStore(join(dir, "store.sqlite"));
    const adapter = new RelocatableFakeAdapter({ ...PI_LIKE_PROFILE, id: "pi", displayName: "Pi" });
    const closeTerminals = vi.fn(async () => undefined);
    const host = new SessionHost(store, {} as never, [adapter], { closeSessionTerminals: closeTerminals });

    try {
      await host.initialize();
      store.upsertTarget({ id: "t-alpha", backendId: "pi", displayName: "Alpha", workspaceRoot: alphaRoot, managed: false, trusted: true });
      store.upsertTarget({ id: "t-beta", backendId: "pi", displayName: "Beta", workspaceRoot: betaRoot, managed: false, trusted: true });
      store.upsertTarget({ id: "t-untrusted", backendId: "pi", displayName: "Untrusted", workspaceRoot: join(dir, "u"), managed: false, trusted: false });

      const initialRef = "native:alpha:1";
      adapter.storedPayloads.set(initialRef, Buffer.from('{"type":"session","cwd":"/alpha"}\n', "utf8"));
      store.createSession({
        id: "s-1", targetId: "t-alpha", projectId: "t-alpha", backendId: "pi",
        binding: { opaqueRef: initialRef, nativeSessionId: "nat-1", generation: 1 },
        title: "Move me", fastMode: false, permissionMode: "ask", planMode: false,
        archived: false, pinned: false, createdAt: 1, updatedAt: 1
      });

      expect(host.canRelocateSessionTarget("s-1", "t-beta")).toBe(true);
      expect(host.canRelocateSessionTarget("s-1", "t-untrusted")).toBe(false);
      expect(host.canRelocateSessionTarget("s-1", "t-alpha")).toBe(false);

      const staged = await host.prepareRelocateSessionTarget({
        sessionId: "s-1",
        destinationTargetId: "t-beta",
        operationId: "op-relocate-1"
      });
      expect(closeTerminals).toHaveBeenCalledWith("s-1");
      expect(adapter.importedTargets).toEqual([betaRoot]);
      expect(staged.binding).toEqual({
        opaqueRef: "relocated:t-beta:op-relocate-1",
        nativeSessionId: "op-relocate-1",
        generation: 2
      });

      const committed = store.relocateSessionTarget({
        sessionId: "s-1",
        expectedRevision: staged.expectedRevision,
        expectedGeneration: staged.expectedGeneration,
        targetId: staged.targetId,
        projectId: staged.targetId,
        binding: staged.binding
      });
      await staged.cleanupSource();

      expect(committed.descriptor.targetId).toBe("t-beta");
      expect(committed.descriptor.projectId).toBe("t-beta");
      expect(committed.descriptor.binding.generation).toBe(2);
      expect(adapter.deletedRefs).toEqual([initialRef]);
      expect(adapter.storedPayloads.has("relocated:t-beta:op-relocate-1")).toBe(true);
    } finally {
      await host.dispose();
      store.close();
    }
  });

  it("relocates blank unmaterialized sessions via createSession and rolls back staged bindings on commit failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "joko-relocate-blank-"));
    dirs.push(dir);
    const alphaRoot = join(dir, "alpha");
    const betaRoot = join(dir, "beta");
    mkdirSync(alphaRoot, { recursive: true });
    mkdirSync(betaRoot, { recursive: true });

    const store = new OperationalStore(join(dir, "store.sqlite"));
    const adapter = new RelocatableFakeAdapter({ ...PI_LIKE_PROFILE, id: "claude-code", displayName: "Claude" });
    const host = new SessionHost(store, {} as never, [adapter]);

    try {
      await host.initialize();
      store.upsertTarget({ id: "t-alpha", backendId: "claude-code", displayName: "Alpha", workspaceRoot: alphaRoot, managed: false, trusted: true });
      store.upsertTarget({ id: "t-beta", backendId: "claude-code", displayName: "Beta", workspaceRoot: betaRoot, managed: false, trusted: true });

      store.createSession({
        id: "s-blank", targetId: "t-alpha", projectId: "t-alpha", backendId: "claude-code",
        binding: { opaqueRef: "claude-code:session:blank-1", nativeSessionId: "blank-1", generation: 1 },
        title: "Blank", fastMode: false, permissionMode: "ask", planMode: false,
        archived: false, pinned: false, createdAt: 1, updatedAt: 1
      });

      const staged = await host.prepareRelocateSessionTarget({
        sessionId: "s-blank",
        destinationTargetId: "t-beta",
        operationId: "op-relocate-blank"
      });
      expect(staged.binding.generation).toBe(2);
      expect(staged.binding.opaqueRef).not.toBe("claude-code:session:blank-1");

      // Simulate commit rollback -> staged binding must be deleted while original session stays untouched
      await staged.rollback();
      expect(adapter.deletedRefs).toContain(staged.binding.opaqueRef);
      expect(store.getSession("s-blank").descriptor.targetId).toBe("t-alpha");
    } finally {
      await host.dispose();
      store.close();
    }
  });
});
