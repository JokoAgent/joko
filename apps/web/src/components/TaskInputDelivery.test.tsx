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
  const cancelQueued = vi.fn(), discardQueued = vi.fn();
  const recovery: TaskInputRecoveryApi = {
    list: async () => [queued, issued], check: vi.fn(async () => "unconfirmed" as const), prepare: vi.fn(),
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
    await act(async () => document.querySelector<HTMLButtonElement>('[role="alertdialog"] .button--danger')!.click());
    expect(discardQueued).toHaveBeenCalledExactlyOnceWith(queued);
    expect(cancelQueued).not.toHaveBeenCalled();
    expect(recovery.prepare).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
