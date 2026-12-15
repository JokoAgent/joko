// @vitest-environment jsdom

import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  PortableSessionImportResultSchema,
  PortableSessionImportStatus,
  PortableTaskCopyGrantSchema,
  PortableTaskCopyPartSchema,
  PortableTaskCopyProgressSchema,
  PortableTaskCopyReceiptSchema,
  PortableTaskCopyTransferState,
  WorkspaceKind,
  type PortableTaskCopyReceipt
} from "@joko/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import type { ConnectionProfile, SessionView } from "../model.js";
import type { Translator } from "./types.js";
import {
  cancelPortableTaskImport,
  copyPortableTask,
  type TaskCopyApi,
  type TaskCopyChannel,
  type TaskCopyDestination,
  type TaskCopyProgressView
} from "../task-copy-ui.js";
import { TaskCopyDialog } from "./TaskCopyDialog.js";

const roots: Root[] = [];
const t: Translator = (key, params) => translate("en", key, params);

const sourceProfile: ConnectionProfile = {
  id: "profile-source",
  name: "Source Mac",
  origin: "http://127.0.0.1:4100",
  serverId: "server-source",
  deviceId: "device-1"
};

const destinationProfile: ConnectionProfile = {
  id: "profile-dest",
  name: "Destination Linux",
  origin: "http://127.0.0.1:4200",
  serverId: "server-dest",
  deviceId: "device-1"
};

const session: SessionView = {
  id: "session-1",
  targetId: "target-1",
  backendId: "pi",
  name: "Large task copy",
  state: "idle",
  generation: 1n,
  permissionMode: "ask",
  planMode: false,
  fastMode: false,
  archived: false,
  pinned: false,
  createdAt: 1,
  updatedAt: 1
};

const destination: TaskCopyDestination = {
  profile: destinationProfile,
  backends: [{ id: "pi", name: "Pi", version: "0.1.0", health: "healthy", capabilities: new Map() }],
  parentProjects: []
};

function receiptFor(operationId: string): PortableTaskCopyReceipt {
  return create(PortableTaskCopyReceiptSchema, {
    operationId,
    targetId: `task-copy-${operationId}`,
    task: create(PortableSessionImportResultSchema, {
      sessionId: `copied-${operationId}`,
      status: PortableSessionImportStatus.READY
    })
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const root of roots.splice(0).reverse()) await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("TaskCopyDialog progress and server-side cancellation settlement", () => {
  it("renders live transfer progress and settles cleanly to ready when server confirms cancellation", async () => {
    let emitProgress!: (progress: TaskCopyProgressView) => void;
    let rejectCopy!: (error: unknown) => void;
    let resolveCancel!: (outcome: { readonly state: "completed" | "cancelled" | "unknown"; readonly receipt?: PortableTaskCopyReceipt }) => void;

    const cancel = vi.fn(() => new Promise<{ readonly state: "completed" | "cancelled" | "unknown"; readonly receipt?: PortableTaskCopyReceipt }>(resolve => {
      resolveCancel = resolve;
    }));
    const api: TaskCopyApi = {
      owner: "owner-1",
      machines: [destinationProfile],
      loadDestination: vi.fn(async () => destination),
      copy: vi.fn((_selection, _source, _operationId, signal, onPhase, onProgress) => {
        onPhase("transferring");
        emitProgress = onProgress!;
        onProgress?.({ state: "transferring", bytesTransferred: 0, totalBytes: 2048 });
        return new Promise<PortableTaskCopyReceipt>((_resolve, reject) => {
          rejectCopy = reject;
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }),
      receipt: vi.fn(async () => undefined),
      cancel
    };

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<TaskCopyDialog api={api} session={session} t={t} onClose={vi.fn()} openTask={vi.fn(async () => undefined)} />);
    });
    await flush();

    const startButton = [...document.querySelectorAll("button")].find(button => button.textContent === "Copy task")!;
    await act(async () => { startButton.click(); });
    await flush();

    await act(async () => {
      emitProgress({ state: "transferring", bytesTransferred: 1024, totalBytes: 2048 });
    });
    const bar = document.querySelector('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("50");
    expect(document.body.textContent).toContain("1.0 KB / 2.0 KB");

    await act(async () => {
      emitProgress({ state: "restoring", bytesTransferred: 2048, totalBytes: 2048 });
    });
    expect(document.body.textContent).toContain("Restoring workspace files on the destination node…");

    const stopButton = [...document.querySelectorAll("button")].find(button => button.textContent === "Stop transfer")!;
    await act(async () => { stopButton.click(); });
    await flush();

    expect(cancel).toHaveBeenCalledTimes(1);
    const stoppingButton = [...document.querySelectorAll("button")].find(button => button.textContent === "Stopping…");
    expect(stoppingButton?.disabled).toBe(true);

    await act(async () => { resolveCancel({ state: "cancelled" }); });
    await flush();

    expect(document.body.textContent).toContain("Transfer stopped. No task copy was committed on the destination node.");
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    expect([...document.querySelectorAll("button")].some(button => button.textContent === "Copy task")).toBe(true);
    expect([...document.querySelectorAll("button")].some(button => button.textContent === "Check receipt")).toBe(false);
    void rejectCopy;
  });

  it("transitions to complete when server cancellation confirms the commit already won", async () => {
    let capturedOperationId = "";
    const api: TaskCopyApi = {
      owner: "owner-2",
      machines: [destinationProfile],
      loadDestination: vi.fn(async () => destination),
      copy: vi.fn((_selection, _source, operationId, signal, onPhase) => {
        capturedOperationId = operationId;
        onPhase("transferring");
        return new Promise<PortableTaskCopyReceipt>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }),
      receipt: vi.fn(async () => undefined),
      cancel: vi.fn(async (_selection, operationId) => ({ state: "completed" as const, receipt: receiptFor(operationId) }))
    };

    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<TaskCopyDialog api={api} session={session} t={t} onClose={vi.fn()} openTask={vi.fn(async () => undefined)} />);
    });
    await flush();

    const startButton = [...document.querySelectorAll("button")].find(button => button.textContent === "Copy task")!;
    await act(async () => { startButton.click(); });
    await flush();

    const stopButton = [...document.querySelectorAll("button")].find(button => button.textContent === "Stop transfer")!;
    await act(async () => { stopButton.click(); });
    await flush();

    expect(capturedOperationId).not.toBe("");
    expect(document.body.textContent).toContain("Task copied.");
    expect([...document.querySelectorAll("button")].some(button => button.textContent === "Open task")).toBe(true);
  });

  it("falls back to unknown when cancelPortableTaskCopyImport is unimplemented on an older destination", async () => {
    const controller = new AbortController();
    const channel = {
      signal: controller.signal,
      connection: {},
      portable: {
        cancelPortableTaskCopyImport: vi.fn(async () => { throw new ConnectError("Unimplemented", Code.Unimplemented); })
      }
    } as unknown as TaskCopyChannel;

    await expect(cancelPortableTaskImport({
      operationId: "11111111-1111-4111-8111-111111111111",
      destination: channel,
      assertCurrent: () => undefined
    })).resolves.toEqual({ state: "unknown" });
  });

  it("polls destination progress during copyPortableTask and stops polling on completion", async () => {
    const operationId = "22222222-2222-4222-8222-222222222222";
    const grant = create(PortableTaskCopyGrantSchema, {
      transferId: "33333333-3333-4333-8333-333333333333",
      readSecret: new Uint8Array(32).fill(7),
      operationId,
      sourceServerId: sourceProfile.serverId,
      destinationServerId: destinationProfile.serverId,
      sourceSessionId: session.id,
      sourceSessionGeneration: session.generation,
      sessionPackage: create(PortableTaskCopyPartSchema, { sha256: "a".repeat(64), size: 400n }),
      workspaceArchive: create(PortableTaskCopyPartSchema, { sha256: "b".repeat(64), size: 600n }),
      sourceTitle: session.name,
      sourceBackendId: session.backendId,
      sourceWorkspaceKind: WorkspaceKind.USER_PROJECT
    });
    let pollCalls = 0;
    let finishImport!: (value: { readonly receipt: PortableTaskCopyReceipt }) => void;
    const controller = new AbortController();
    const sourceChannel = {
      signal: controller.signal,
      connection: {},
      portable: { preparePortableTaskCopy: vi.fn(async () => ({ grant })) }
    } as unknown as TaskCopyChannel;
    const destinationChannel = {
      signal: controller.signal,
      connection: {},
      portable: {
        getPortableTaskCopyReceipt: vi.fn(async () => {
          pollCalls += 1;
          if (pollCalls === 1) return {};
          return {
            progress: create(PortableTaskCopyProgressSchema, {
              operationId,
              state: PortableTaskCopyTransferState.TRANSFERRING,
              bytesTransferred: 500n,
              totalBytes: 1000n
            })
          };
        }),
        importPortableTaskCopy: vi.fn(() => new Promise<{ readonly receipt: PortableTaskCopyReceipt }>(resolve => {
          finishImport = resolve;
        }))
      }
    } as unknown as TaskCopyChannel;

    const progressUpdates: TaskCopyProgressView[] = [];
    const cancelSource = vi.fn();
    const pending = copyPortableTask({
      operationId,
      source: session,
      sourceProfile,
      selection: { profile: destinationProfile, backendId: "pi" },
      sourceChannel,
      cancelSource,
      destination: destinationChannel,
      assertCurrent: () => undefined,
      assertTask: () => undefined,
      onPhase: () => undefined,
      onProgress: update => progressUpdates.push(update),
      pollIntervalMs: 15
    });

    await vi.waitFor(() => {
      expect(progressUpdates).toContainEqual({ state: "transferring", bytesTransferred: 500, totalBytes: 1000 });
    });

    const expectedReceipt = receiptFor(operationId);
    finishImport({ receipt: expectedReceipt });
    await expect(pending).resolves.toEqual(expectedReceipt);
    expect(progressUpdates.at(-1)).toEqual({ state: "completed", bytesTransferred: 1000, totalBytes: 1000 });
    expect(cancelSource).toHaveBeenCalledTimes(1);
    const settledPollCalls = pollCalls;
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(pollCalls).toBe(settledPollCalls);
  });
});
