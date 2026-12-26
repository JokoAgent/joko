import { randomUUID } from "node:crypto";
import type { ProjectSnapshotAccess, ProjectSnapshotRequest, TargetDescriptor } from "@joko/core";
import { StoreError, type OperationalStore, type QueueItemRecord, type StoredSession } from "@joko/store";
import type { ArtifactStore } from "./artifact-store.js";
import { attachProjectDocument } from "./project-task-attachment.js";
import { readProjectBusiness, type ProjectReadCall, type ProjectReadAdmission, type ProjectReadInvocation } from "./project-business.js";
import type { McpRouter, NativeBridgeToolAdmission } from "./mcp-router.js";
import type { SessionWorktreeCoordinator } from "./session-worktree-coordinator.js";
import { persistedLocale } from "./service-locale.js";

export function supportsProjectCheckout(target: TargetDescriptor, adapterKind: string): boolean {
  return target.trusted && !target.managed && !target.remoteWorkspace && ["pi", "codex", "claude-agent-sdk-stdio"].includes(adapterKind);
}

export interface ProjectTurnAuthority {
  readonly store: OperationalStore;
  readonly artifacts: ArtifactStore;
  readonly includeToolPolicy: (policyId: string) => boolean;
  readonly business?: {
    readonly read: (input: ProjectReadInvocation) => ReturnType<McpRouter["readForProject"]>;
    readonly authorize: (call: ProjectReadCall, signal: AbortSignal, approval: ProjectReadAdmission) => Promise<NativeBridgeToolAdmission>;
  };
  readonly worktrees: SessionWorktreeCoordinator;
  readonly session: StoredSession;
  readonly item: QueueItemRecord;
  readonly attemptId: string;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly confirm: (request: {
    id: string; queueId: string; connectionId: string; generation: number;
    title: string; tool: string; summary: string; assertCurrent: () => void;
  }, signal: AbortSignal) => Promise<boolean>;
  readonly connectionId: string;
  readonly requiresConsent: boolean;
}

/** One capability per native turn. Finishing the turn invalidates outstanding
 * reads and approvals immediately, even before native acceptance is recorded. */
export class ProjectCheckoutTurn {
  readonly #owner: ProjectTurnAuthority;
  readonly #calls = new Set<string>();
  readonly #ended = new AbortController();
  #requested = false;
  #asked = false;
  #acting = false;

  constructor(owner: ProjectTurnAuthority) { this.#owner = owner; }
  get requested(): boolean { return this.#requested; }
  get ended(): boolean { return this.#ended.signal.aborted; }
  get source(): ProjectTurnAuthority { return this.#owner; }

  finish(): void { this.#ended.abort(); }

  access(): ProjectSnapshotAccess {
    return {
      commit: this.#owner.session.descriptor.worktree!.sourceCommit,
      invoke: (request, signal) => this.#invoke(request, signal)
    };
  }

  async #invoke(request: ProjectSnapshotRequest, caller: AbortSignal): Promise<string> {
    const owner = this.#owner;
    const signal = AbortSignal.any([owner.signal, this.#ended.signal, caller]);
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (this.#requested) throw new StoreError("End this turn to prepare the isolated workspace.");
      owner.assertCurrent();
    };
    assertCurrent();
    if (!request.callId.trim() || this.#calls.has(request.callId)) throw new StoreError("This project tool call was already handled.");
    this.#calls.add(request.callId);
    if (request.kind === "query") {
      const result = await owner.worktrees.queryReservation(owner.session, request.operation, request.args, { signal, assertCurrent });
      assertCurrent();
      return JSON.stringify(result);
    }
    if (this.#acting) throw new StoreError("A project action is already pending.");
    this.#acting = true;
    try {
      if (request.kind === "document") return await attachProjectDocument(owner, request, signal, assertCurrent);
      if (request.kind === "business") return await readProjectBusiness(owner, request, signal, assertCurrent);
      if (request.kind !== "checkout") throw new StoreError("Unknown project operation.");
      return await this.#requestCheckout(request, signal, assertCurrent);
    } finally {
      this.#acting = false;
    }
  }

  async #requestCheckout(request: Extract<ProjectSnapshotRequest, { kind: "checkout" }>, signal: AbortSignal,
    assertCurrent: () => void): Promise<string> {
    const owner = this.#owner;
    if (this.#asked || owner.requiresConsent !== (request.confirmation !== undefined)) {
      throw new StoreError("This turn cannot request a checkout again.");
    }
    this.#asked = true;
    if (request.confirmation !== undefined) {
      const zh = persistedLocale(owner.store) === "zh-CN";
      const external = request.confirmation === "external_read";
      const allowed = await owner.confirm({
        id: randomUUID(), queueId: owner.item.id, connectionId: owner.connectionId,
        generation: owner.session.descriptor.binding.generation, tool: "joko_request_worktree",
        title: zh ? "为本次任务检出独立工作树？" : "Check out an isolated worktree for this task?",
        summary: external
          ? zh ? "允许从已固定的提交检出文件，以继续需要读取项目以外信息的请求。外部访问仍遵循原有权限。"
            : "Check out the pinned commit to continue a request for information outside the project. Existing access rules still apply."
          : zh ? "允许从已固定的提交检出文件，按当前任务的权限继续编辑、构建或测试。"
            : "Check out the pinned commit and continue editing, building or testing with this task’s permissions.",
        assertCurrent
      }, signal);
      assertCurrent();
      if (!allowed) throw new StoreError("The original device did not approve this checkout.");
    }
    await owner.worktrees.verifyReservation(owner.session, { signal, assertCurrent });
    assertCurrent();
    this.#requested = true;
    return "Checkout requested. End this turn immediately. The same task will continue in the isolated worktree.";
  }
}
