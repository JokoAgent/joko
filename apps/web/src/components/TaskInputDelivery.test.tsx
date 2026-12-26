// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import type { PendingTaskInput, TaskInputRecoveryApi } from "../task-input-admission.js";
import { TaskInputDelivery } from "./TaskInputDelivery.js";

it.each(["en", "zh-CN"] as const)("isolates pending ordinary inputs after a role change and confirms local discard in %s", async locale => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const queued: PendingTaskInput = { sessionId: "same-id", generation: 1n, operationId: "unsent",
    offline: { preview: "Private message for the original task", surface: "application", sessionKey: "original", enqueuedAt: 1 } };
  const issued = { ...queued, operationId: "issued", mutationDigest: "a".repeat(64) };
  let retained = true;
  const cancelQueued = vi.fn(async () => undefined), discardQueued = vi.fn(async () => { retained = false; });
  const recovery: TaskInputRecoveryApi = {
    list: async () => retained ? [queued, issued] : [issued], check: vi.fn(async () => "unconfirmed" as const), prepare: vi.fn(),
    subscribe: () => () => {}, cancelQueued, discardQueued
  };
  const render = (ordinary: boolean) => act(async () => {
    root.render(<TaskInputDelivery recovery={recovery} sessionId={queued.sessionId} ordinary={ordinary} t={t} />);
  });
  const discard = () => [...host.querySelectorAll("button")].find(button => button.textContent === t("composer.discardQueuedInput"));
  try {
    await render(true);
    expect(host.textContent).toContain(queued.offline!.preview);
    expect(host.textContent).toContain(t("composer.restoreQueuedInput"));
    await render(false);
    expect(host.textContent).not.toContain(queued.offline!.preview);
    expect(host.textContent).not.toContain(t("composer.restoreQueuedInput"));
    expect(host.textContent).toContain(t("composer.checkInputDelivery"));
    await act(async () => discard()!.click());
    expect(discardQueued).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await render(true);
    await render(false);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(discardQueued).not.toHaveBeenCalled();
    await act(async () => discard()!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="alertdialog"] .button--danger')!.click());
    expect(discardQueued).toHaveBeenCalledExactlyOnceWith(queued);
    expect(discard()).toBeUndefined();
    expect(host.textContent).toContain(t("composer.checkInputDelivery"));
    expect(cancelQueued).not.toHaveBeenCalled();
    expect(recovery.prepare).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it.each(["en", "zh-CN"] as const)("retains failed local discard and ignores its late result after changing tasks in %s", async locale => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const queued = (sessionId: string): PendingTaskInput => ({
    sessionId, generation: 1n, operationId: "unsent",
    offline: { preview: "Private task text", surface: "application", sessionKey: sessionId, enqueuedAt: 1 }
  });
  let fail!: (cause: Error) => void;
  const discardQueued = vi.fn<(record: PendingTaskInput) => Promise<void>>()
    .mockRejectedValueOnce(new Error("Internal storage error"))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const recovery: TaskInputRecoveryApi = {
    list: vi.fn(async (id: string) => [queued(id)]), subscribe: () => () => {}, check: vi.fn(), prepare: vi.fn(), discardQueued
  };
  const render = (sessionId: string) => act(async () => {
    root.render(<TaskInputDelivery recovery={recovery} sessionId={sessionId} ordinary={false} t={t} />);
  });
  const discard = () => host.querySelector("button")!;
  const confirm = async () => {
    await act(async () => discard().click());
    await act(async () => document.querySelector<HTMLButtonElement>('[role="alertdialog"] .button--danger')!.click());
  };
  try {
    await render("original");
    await confirm();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("composer.queuedInputChangeFailed"));
    expect(host.textContent).not.toMatch(/Private task text|Internal storage error/u);
    expect(discard().disabled).toBe(false);
    await confirm();
    expect(discard().disabled).toBe(true);
    await render("next");
    const before = vi.mocked(recovery.list).mock.calls.length;
    await act(async () => fail(new Error("Late failure")));
    expect(recovery.list).toHaveBeenCalledTimes(before);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(discard().disabled).toBe(false);
    expect(discardQueued.mock.calls).toEqual([[queued("original")], [queued("original")]]);
    expect(recovery.check).not.toHaveBeenCalled();
    expect(recovery.prepare).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
