import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { OperationalStore } from "@joko/store";
import { HostedAgentHost, HostedAgentHostError, type HostedAgentOpen, type HostedAgentPrincipal } from "./hosted-agent-host.js";
import type { HostedAgentRun } from "./hosted-agent-run.js";
import { PairedWorkerLeadTools } from "./paired-worker-lead-tools.js";
import { incomingScope, sessionBindingKey } from "./paired-worker-binding.js";
import { isActiveIncomingPairedWorker } from "./paired-worker-execution.js";
import type { PairedWorkerController } from "./paired-worker-controller.js";
import type { SessionHost } from "./session-host.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function createStore(): OperationalStore {
  const dir = mkdtempSync(join(tmpdir(), "joko-worker-archive-"));
  const store = new OperationalStore(join(dir, "store.db"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

describe("HostedAgentHost provider restart archive recovery", () => {
  it("confirms earlier-epoch runs closed after provider restart while keeping same-epoch and unknown runs fenced", async () => {
    const store = createStore();
    const principal: HostedAgentPrincipal = {
      id: "owner-1",
      deviceId: "controller-dev-1",
      trust: "owner",
      pairedControllerNodeId: "controller-node-1",
      assertCurrent: () => undefined
    };
    const openInput: HostedAgentOpen = {
      runId: "run-before-restart",
      nativeSessionId: "native-1",
      start: "create",
      sessionId: "worker-session-1",
      targetId: "target-1",
      generation: 1,
      backendId: "claude-code",
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      permissionMode: "ask",
      fastMode: false,
      workspace: { platform: "linux", shell: "bash", isGitRepository: false }
    };
    const fakeRun = {
      id: openInput.runId,
      ready: true,
      initializing: false,
      idleReclaiming: false,
      idleReclaimed: false,
      exchange: { onOutput: () => () => undefined, poll: async () => ({ cursor: 0, finished: false, frames: [] }), reply: () => undefined },
      call: async () => ({}),
      readArtifact: async () => ({ data: "" }),
      checkAuthority: () => undefined,
      activeProviderTurns: () => 0,
      hasNativeDerivation: () => false,
      close: async () => undefined,
      purge: async () => undefined,
      disposeExchange: () => undefined
    } as unknown as HostedAgentRun;

    const host1 = new HostedAgentHost({
      store,
      processEpoch: "epoch-1",
      authorize: () => ({
        root: tmpdir(),
        store: {} as never,
        slots: {} as never,
        artifactCapacityBytes: 1024,
        modelIds: ["claude-sonnet-4-6"],
        assertCurrent: () => undefined,
        assertModelAllowed: () => undefined,
        createAdapter: async () => ({} as never)
      }),
      createRun: async () => fakeRun
    });
    cleanups.push(() => host1.dispose());

    await host1.open(principal, openInput);
    // Same epoch and still open -> close_status MUST stay false.
    await expect(host1.call(principal, openInput.runId, "c1", { kind: "close_status" })).resolves.toBe(false);

    // Simulate abrupt provider restart: a fresh HostedAgentHost with a new processEpoch sharing the same store.
    const host2 = new HostedAgentHost({
      store,
      processEpoch: "epoch-2",
      authorize: () => { throw new Error("unexpected open"); }
    });
    cleanups.push(() => host2.dispose());

    // Wrong device is denied.
    await expect(host2.call({ ...principal, deviceId: "other-device" }, openInput.runId, "c2", { kind: "close_status" }))
      .rejects.toMatchObject({ code: "ACCESS_DENIED" });
    // Unknown run stays false (fail closed).
    await expect(host2.call(principal, "never-opened-run", "c3", { kind: "close_status" })).resolves.toBe(false);
    // Earlier-epoch run is now confirmed closed after restart, unblocking Worker archive.
    await expect(host2.call(principal, openInput.runId, "c4", { kind: "close_status" })).resolves.toBe(true);
    await expect(host2.close(principal, openInput.runId)).resolves.toBeUndefined();
    await expect(host2.close(principal, "never-opened-run")).rejects.toBeInstanceOf(HostedAgentHostError);
  });
});

describe("PairedWorkerLeadTools queue truthfulness and release retention notice", () => {
  it("marks queue snapshot unavailable instead of fabricating zero and surfaces remote retention notice on release", async () => {
    const workerProto = create(contract.PairedWorkerSchema, {
      workerId: "w-1",
      sessionId: "ws-1",
      deviceId: "dev-exec",
      deviceName: "Build Box",
      label: "Builder",
      role: "builder"
    });
    const controller = {
      goals: { captureLeadForExecutionDevice: () => () => undefined },
      readGoal: vi.fn(async () => ({
        pairedWorkers: [{
          workerId: "w-1",
          sessionId: "ws-1",
          state: "ready",
          executionDeviceReachable: true,
          executionTurnRunning: true
        }]
      })),
      manage: vi.fn(async () => ({ worker: workerProto }))
    } as unknown as PairedWorkerController;
    const host = {
      captureOwnerInputConnection: () => ({ connection: { id: "conn-1", deviceId: "dev-lead" }, assertCurrent: () => undefined })
    } as unknown as Pick<SessionHost, "captureOwnerInputConnection">;
    const tools = new PairedWorkerLeadTools(controller, host);
    const context = {
      sessionId: "lead-1",
      effectIdentity: "a".repeat(64),
      assertNativeRoot: () => undefined,
      inputQueueItem: { id: "q-1" }
    } as never;

    const queueStatus = await tools.call("get_paired_worker_queue_status", { worker_id: "w-1" }, "g-1", context, new AbortController().signal);
    expect(queueStatus).toMatchObject({
      worker_id: "w-1",
      reachable: true,
      is_working: true,
      queue_available: false,
      queued_count: null,
      queue_paused: null,
      queue: null,
      next_position: null
    });

    const release = await tools.call("manage_paired_worker", {
      worker_id: "w-1",
      expected_revision: "1",
      action: "release"
    }, "g-1", context, new AbortController().signal);
    expect(release).toMatchObject({
      remote_runtime_retained: true,
      notice: expect.stringContaining("not stopped or archived")
    });

    const dispatchedController = {
      goals: { captureLeadForExecutionDevice: () => () => undefined },
      operationQueueItemId: vi.fn((opId: string) => opId.includes(":manage_paired_worker:") ? "queue-item-send-1" : undefined),
      manage: vi.fn(async (_conn, req: contract.ManagePairedWorkerRequest) => ({
        worker: create(contract.PairedWorkerSchema, {
          workerId: "w-1",
          sessionId: "ws-1",
          deviceId: "dev-exec",
          deviceName: "Build Box",
          label: "Builder",
          role: "builder",
          lastQueueItemId: "queue-item-fallback"
        }),
        ...(req.command.case === "update" && req.command.value.action.case === "interrupt"
          ? {
              interruptReceipt: create(contract.PairedWorkerInterruptReceiptSchema, {
                operationId: req.operationId,
                queueItemId: "queue-item-interrupt-1",
                stopOutcome: contract.CollaborationInterruptStopOutcome.REQUESTED
              })
            }
          : {})
      }))
    } as unknown as PairedWorkerController;
    const dispatchedTools = new PairedWorkerLeadTools(dispatchedController, host);

    const sendReceipt = await dispatchedTools.call("manage_paired_worker", {
      worker_id: "w-1",
      expected_revision: "2",
      action: "send",
      message: "Run tests"
    }, "g-1", context, new AbortController().signal);
    expect(sendReceipt).toMatchObject({
      worker_id: "w-1",
      worker_session_id: "ws-1",
      worker_label: "Builder",
      worker_role: "builder",
      queued_message_id: "queue-item-send-1"
    });

    (dispatchedController.operationQueueItemId as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);
    const interruptReceipt = await dispatchedTools.call("manage_paired_worker", {
      worker_id: "w-1",
      expected_revision: "3",
      action: "interrupt",
      message: "Switch branch"
    }, "g-1", context, new AbortController().signal);
    expect(interruptReceipt).toMatchObject({
      worker_id: "w-1",
      worker_session_id: "ws-1",
      worker_label: "Builder",
      worker_role: "builder",
      queued_message_id: "queue-item-interrupt-1"
    });
  });

  it("identifies active incoming paired workers for archive-bypass blocking", () => {
    const store = createStore();
    expect(isActiveIncomingPairedWorker(store, "missing-session")).toBe(false);
    store.setSetting("service", "paired-worker-session-1", sessionBindingKey, "worker-active");
    store.setSetting("service", incomingScope, "worker-active", {
      controllerServerId: "srv-1",
      controllerDeviceId: "dev-1",
      open: { workerId: "worker-active" },
      sessionId: "paired-worker-session-1",
      state: "ready"
    });
    expect(isActiveIncomingPairedWorker(store, "paired-worker-session-1")).toBe(true);

    store.setSetting("service", incomingScope, "worker-active", {
      controllerServerId: "srv-1",
      controllerDeviceId: "dev-1",
      open: { workerId: "worker-active" },
      sessionId: "paired-worker-session-1",
      state: "archived"
    });
    expect(isActiveIncomingPairedWorker(store, "paired-worker-session-1")).toBe(false);
  });
});
