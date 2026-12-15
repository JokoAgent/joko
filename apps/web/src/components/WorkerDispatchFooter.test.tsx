// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create } from "@bufbuild/protobuf";
import {
  findTrustedPairedProfile,
  ReplyAccessBlockReason,
  WorkerDispatchReceiptSchema,
  type ReplyAccessBlockKind,
  type WorkerDispatchApi,
} from "@joko/contracts";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { WorkerDispatchFooter } from "./WorkerDispatchFooter.js";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const roots: Array<{ root: Root; element: HTMLElement }> = [];
afterEach(async () => {
  for (const { root, element } of roots.splice(0)) {
    await act(async () => root.unmount());
    element.remove();
  }
});

function mount() {
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  roots.push({ root, element });
  return { root, element };
}

function pairedReceipt(
  workerId: string,
  deviceId: string,
  replyAccessBlock: ReplyAccessBlockReason,
  delivered = true,
) {
  return create(WorkerDispatchReceiptSchema, {
    leadSessionId: "lead-1",
    leadGeneration: 1n,
    runId: "run-1",
    attemptId: "att-1",
    goalId: "goal-1",
    workerId,
    workerSessionId: `remote-${workerId}`,
    label: `Worker ${workerId}`,
    deviceId,
    replyAccessBlock,
    delivered,
  });
}

it("collapses multiple remote-control blocks into one notice and transitions to granted after explicit recovery", async () => {
  const f = mount();
  let currentBlock: ReplyAccessBlockKind | null = "remote-control";
  const allowRemoteControl = vi.fn(async () => {
    currentBlock = null;
  });
  const restoreController = vi.fn(async () => {});
  const makeApi = (): WorkerDispatchApi => ({
    ownerKey: "owner-1",
    dispatches: async () => [],
    resolveDispatch: async () => ({ deviceName: "Mac Studio", role: "Build", reachable: true }),
    replyAccess: {
      canRecover: true,
      currentBlock: () => currentBlock,
      deviceName: id => (id === "dev-a" ? "Mac Studio" : "Linux Box"),
      allowRemoteControl,
      restoreController,
    },
  });

  const rows = [
    pairedReceipt("w1", "dev-a", ReplyAccessBlockReason.REMOTE_CONTROL, true),
    pairedReceipt("w2", "dev-b", ReplyAccessBlockReason.REMOTE_CONTROL, true),
  ];

  await act(async () => {
    f.root.render(<WorkerDispatchFooter api={makeApi()} rows={rows} zh={false} onOpen={() => {}} />);
  });

  const notices = f.element.querySelectorAll('[data-testid="reply-access-notice"]');
  expect(notices).toHaveLength(1);
  expect(notices[0]!.getAttribute("data-block")).toBe("remote-control");
  expect(notices[0]!.textContent).toContain("doesn't allow control from paired devices");

  const cta = notices[0]!.querySelector<HTMLButtonElement>(".worker-dispatches__reply-access-cta")!;
  expect(cta.textContent).toBe("Allow control");

  await act(async () => {
    cta.click();
  });
  expect(allowRemoteControl).toHaveBeenCalledOnce();

  // Re-render with updated snapshot state where live block is now null -> retains granted confirmation.
  await act(async () => {
    f.root.render(<WorkerDispatchFooter api={makeApi()} rows={rows} zh={false} onOpen={() => {}} />);
  });
  const after = f.element.querySelector('[data-testid="reply-access-notice"]')!;
  expect(after.getAttribute("data-block")).toBe("granted");
  expect(after.textContent).toContain("Allowed. Replies can now come back here.");
  expect(after.querySelector(".worker-dispatches__reply-access-cta")).toBeNull();
});

it("shows per-device controller-revoked notices, supports not-sent copy, handles failure retry, and restores individual peers", async () => {
  const f = mount();
  const blocks = new Map<string, ReplyAccessBlockKind | null>([
    ["dev-a", "controller-revoked"],
    ["dev-b", "controller-revoked"],
  ]);
  let failOnce = true;
  const restoreController = vi.fn(async (deviceId: string) => {
    if (failOnce) {
      failOnce = false;
      throw new Error("Transient failure");
    }
    blocks.set(deviceId, null);
  });
  const makeApi = (): WorkerDispatchApi => ({
    ownerKey: "owner-2",
    dispatches: async () => [],
    resolveDispatch: async () => ({ deviceName: "Peer", role: "Build", reachable: true }),
    replyAccess: {
      canRecover: true,
      currentBlock: deviceId => blocks.get(deviceId) ?? null,
      deviceName: deviceId => (deviceId === "dev-a" ? "Mac Studio" : "Linux Box"),
      allowRemoteControl: async () => {},
      restoreController,
    },
  });

  const rows = [
    pairedReceipt("w1", "dev-a", ReplyAccessBlockReason.CONTROLLER_REVOKED, true),
    pairedReceipt("w2", "dev-b", ReplyAccessBlockReason.CONTROLLER_REVOKED, false),
  ];

  await act(async () => {
    f.root.render(<WorkerDispatchFooter api={makeApi()} rows={rows} zh={false} onOpen={() => {}} />);
  });

  const notices = [...f.element.querySelectorAll('[data-testid="reply-access-notice"]')];
  expect(notices).toHaveLength(2);
  expect(notices[0]!.textContent).toContain("Mac Studio:");
  expect(notices[0]!.textContent).toContain("Message sent, but you revoked that computer's control");
  expect(notices[1]!.textContent).toContain("Linux Box:");
  expect(notices[1]!.textContent).toContain("Not sent. Restore that computer's control");

  // First click fails transiently -> shows alert and keeps CTA available for retry.
  const firstCta = notices[0]!.querySelector<HTMLButtonElement>(".worker-dispatches__reply-access-cta")!;
  await act(async () => {
    firstCta.click();
  });
  expect(notices[0]!.querySelector('[role="alert"]')?.textContent).toContain("Couldn't change the setting");
  expect(notices[0]!.getAttribute("data-block")).toBe("controller-revoked");

  // Retry succeeds -> transitions to granted.
  await act(async () => {
    firstCta.click();
  });
  expect(restoreController).toHaveBeenNthCalledWith(2, "dev-a");
  expect(notices[0]!.getAttribute("data-block")).toBe("granted");
  expect(notices[0]!.textContent).toContain("Allowed. Replies can now come back here.");

  // Restore second (not-sent) device -> shows grantedNotSent copy.
  const secondCta = notices[1]!.querySelector<HTMLButtonElement>(".worker-dispatches__reply-access-cta")!;
  await act(async () => {
    secondCta.click();
  });
  expect(restoreController).toHaveBeenNthCalledWith(3, "dev-b");
  expect(notices[1]!.getAttribute("data-block")).toBe("granted");
  expect(notices[1]!.textContent).toContain("Allowed. Ask this task to send it again.");
});

it("hides reply access notice when no block is active and omits recovery CTA when device cannot receive control", async () => {
  const f = mount();
  const clearRows = [pairedReceipt("w1", "dev-a", ReplyAccessBlockReason.UNSPECIFIED, true)];
  const api: WorkerDispatchApi = {
    ownerKey: "owner-3",
    dispatches: async () => [],
    resolveDispatch: async () => ({ deviceName: "Mac Studio", role: "Build", reachable: true }),
    replyAccess: {
      canRecover: false,
      currentBlock: () => null,
      deviceName: () => "Mac Studio",
      allowRemoteControl: async () => {},
      restoreController: async () => {},
    },
  };
  await act(async () => {
    f.root.render(<WorkerDispatchFooter api={api} rows={clearRows} zh={true} onOpen={() => {}} />);
  });
  expect(f.element.querySelector('[data-testid="reply-access-notice"]')).toBeNull();

  // Blocked receipt with canRecover: false renders the status explanation without a dead CTA button.
  const blockedRows = [pairedReceipt("w1", "dev-a", ReplyAccessBlockReason.REMOTE_CONTROL, true)];
  await act(async () => {
    f.root.render(
      <WorkerDispatchFooter
        api={{ ...api, replyAccess: { ...api.replyAccess!, currentBlock: () => "remote-control" } }}
        rows={blockedRows}
        zh={true}
        onOpen={() => {}}
      />,
    );
  });
  const notice = f.element.querySelector('[data-testid="reply-access-notice"]')!;
  expect(notice.textContent).toContain("消息已发出，但这台电脑没有允许配对设备控制本机");
  expect(notice.querySelector(".worker-dispatches__reply-access-cta")).toBeNull();
});

it("resolves trusted paired profile mapping unambiguously and jumps across devices without routing paired IDs locally", async () => {
  expect(findTrustedPairedProfile([{ id: "p1", serverId: "srv-lead" }, { id: "p2", serverId: "srv-exec" }], "srv-exec", "srv-lead"))
    .toEqual({ id: "p2", serverId: "srv-exec" });
  expect(findTrustedPairedProfile([{ id: "p1", serverId: "srv-lead" }], "srv-lead", "srv-lead")).toBeUndefined();
  expect(findTrustedPairedProfile([{ id: "p1", serverId: "srv-exec" }, { id: "p2", serverId: "srv-exec" }], "srv-exec", "srv-lead")).toBeUndefined();
  expect(findTrustedPairedProfile([{ id: "p1", serverId: "srv-exec" }], undefined, "srv-lead")).toBeUndefined();

  const f = mount();
  const onOpen = vi.fn();
  let failJump = false;
  const openPaired = vi.fn(async () => {
    if (failJump) throw new Error("Execution machine offline");
  });
  const rows = [
    pairedReceipt("w-jump", "dev-exec", ReplyAccessBlockReason.UNSPECIFIED, true),
    pairedReceipt("w-offline", "dev-off", ReplyAccessBlockReason.UNSPECIFIED, true),
    pairedReceipt("w-spoof", "dev-spoof", ReplyAccessBlockReason.UNSPECIFIED, true),
  ];
  const api: WorkerDispatchApi = {
    ownerKey: "owner-jump",
    dispatches: async () => rows,
    resolveDispatch: async receipt => {
      if (receipt.workerId === "w-jump") {
        return {
          deviceName: "Mac Studio",
          role: "Build",
          reachable: true,
          jump: { profileId: "prof-exec", serverId: "srv-exec", sessionId: receipt.workerSessionId },
        };
      }
      if (receipt.workerId === "w-offline") {
        return { deviceName: "Linux Box", role: "Test", reachable: false };
      }
      return { sessionId: receipt.workerSessionId };
    },
    openPaired,
  };

  await act(async () => {
    f.root.render(<WorkerDispatchFooter api={api} rows={rows} zh={false} onOpen={onOpen} />);
  });

  await act(async () => {
    f.element.querySelector<HTMLButtonElement>('button[aria-label="Worker w-jump"]')!.click();
  });
  expect(openPaired).toHaveBeenCalledWith(
    { profileId: "prof-exec", serverId: "srv-exec", sessionId: "remote-w-jump" },
    expect.any(AbortSignal),
  );
  expect(onOpen).not.toHaveBeenCalled();

  failJump = true;
  await act(async () => {
    f.element.querySelector<HTMLButtonElement>('button[aria-label="Worker w-jump"]')!.click();
  });
  expect(f.element.querySelector('[role="status"]')?.textContent).toBe("Worker w-jump · Build · Mac Studio · Online");

  await act(async () => {
    f.element.querySelector<HTMLButtonElement>('button[aria-label="Worker w-offline"]')!.click();
  });
  expect(f.element.querySelector('[role="status"]')?.textContent).toBe("Worker w-offline · Test · Linux Box · Unreachable");
  expect(openPaired).toHaveBeenCalledTimes(2);

  await act(async () => {
    f.element.querySelector<HTMLButtonElement>('button[aria-label="Worker w-spoof"]')!.click();
  });
  expect(onOpen).not.toHaveBeenCalled();
});
