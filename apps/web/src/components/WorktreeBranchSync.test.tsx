// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OperationApi, WorktreeBranchStatusView, WorktreeBranchSyncOperationView } from "../model.js";
import { translate } from "../i18n.js";
import { WorktreeBranchSync } from "./WorktreeBranchSync.js";

let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); localStorage.clear(); });
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("en", key, values);
const status: WorktreeBranchStatusView = { branch: "main", remoteOnly: false, ahead: 0, behind: 1, dirtyFiles: 2, revision: "a".repeat(64) };
function fixture() {
  const read = vi.fn<OperationApi["getTargetWorktreeBranchStatus"]>(async () => status);
  const start = vi.fn<OperationApi["syncTargetWorktreeBranch"]>(async input => ({ operationId: input.operationId, pending: false, unknown: false, updated: 1, status: { ...status, behind: 0 } }));
  const poll = vi.fn<OperationApi["getWorktreeBranchSyncOperation"]>(async operationId => ({ operationId, pending: false, unknown: false, updated: 1, status: { ...status, behind: 0 } }));
  const updated = vi.fn(async () => {});
  const resolve = vi.fn<(prompt: string) => void>();
  const show = async (sourceRef = "refs/heads/main", ownerKey = "original-owner", disabled = false, translator = t) => {
    if (!root) { const host = document.body.appendChild(document.createElement("div")); root = createRoot(host); }
    await act(async () => root!.render(<><button type="button">Create task</button><WorktreeBranchSync key={JSON.stringify([sourceRef, ownerKey])}
      api={{ getTargetWorktreeBranchStatus: read, syncTargetWorktreeBranch: start, getWorktreeBranchSyncOperation: poll }}
      ownerKey={ownerKey} targetId="target" sourceRef={sourceRef} disabled={disabled} t={translator} onUpdated={updated} onResolveDivergence={resolve} /></>));
  };
  const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(value => value.textContent === label)!;
  const click = async (label: string) => act(async () => button(label).click());
  return { read, start, poll, updated, resolve, show, button, click };
}
it("offers an editable local conflict prompt with the actual upstream and no Git operation", async () => {
  const f = fixture();
  f.read.mockResolvedValue({ ...status, remote: "company", remoteBranch: "release/next", ahead: 3, behind: 4,
    blocked: "diverged", conflictFiles: ["notes/one.txt", "设计稿.md", "third file"] });
  await f.show();
  await f.click("Ask AI to resolve divergence");
  expect(f.resolve).toHaveBeenCalledOnce();
  const prompt = f.resolve.mock.calls[0]![0];
  for (const text of ["main", "company/release/next", "3 ahead", "4 behind", "Uncommitted changes affect 2 files",
    "notes/one.txt", "设计稿.md", "third file", "Do not push", "git reset --hard"]) expect(prompt).toContain(text);
  expect(f.start).not.toHaveBeenCalled();
  expect(f.poll).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
  await f.show(undefined, undefined, false, (key, values) => translate("zh-CN", key, values));
  await f.click("让 AI 协助处理分叉");
  expect(f.resolve.mock.calls[1]![0]).toContain("领先 3");
  expect(f.resolve.mock.calls[1]![0]).toContain("不要推送");
});
it("retires the old success message when the same branch diverges at a later revision", async () => {
  const f = fixture();
  await f.show();
  await f.click("Update selected branch");
  expect(document.body.textContent).toContain("Updated commits: 1.");
  f.read.mockResolvedValue({ ...status, revision: "c".repeat(64), blocked: "diverged", ahead: 2, remote: "company", remoteBranch: "next" });
  await f.click("Refresh branch status");
  expect(f.button("Ask AI to resolve divergence").disabled).toBe(false);
  expect(document.body.textContent).not.toContain("Updated commits: 1.");
});
it("withdraws the prompt after a failed read, a clean rebase preflight, or a change of branch", async () => {
  const f = fixture();
  const label = "Ask AI to resolve divergence";
  const blocked = { ...status, remote: "upstream", remoteBranch: "main", blocked: "diverged" as const, ahead: 1 };
  f.read.mockResolvedValue(blocked);
  await f.show(undefined, undefined, true);
  expect(f.button(label)?.disabled).toBe(true);
  await f.show();
  f.read.mockRejectedValueOnce(new Error("offline"));
  await f.click("Refresh branch status");
  expect(f.button(label)).toBeUndefined();
  f.read.mockResolvedValueOnce({ ...blocked, canRebase: true, dirtyFiles: 0 });
  await f.click("Refresh branch status");
  expect(f.button("Rebase local commits").disabled).toBe(false);
  expect(f.button(label)).toBeUndefined();
  await f.show("refs/heads/another");
  expect(f.button(label)).toBeUndefined();
  expect(f.resolve).not.toHaveBeenCalled();
});
it("reads without updating, retains the original intent before dispatch, and refreshes sources after completion", async () => {
  const nativeCrypto = globalThis.crypto;
  vi.stubGlobal("crypto", { getRandomValues: nativeCrypto.getRandomValues.bind(nativeCrypto) });
  const f = fixture();
  f.start.mockImplementation(async input => {
    expect(localStorage.length).toBe(1);
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!)).toMatchObject({ operationId: input.operationId, expectedRevision: status.revision });
    return { operationId: input.operationId, pending: false, unknown: false, updated: 1, status: { ...status, behind: 0 } };
  });
  await f.show(); expect(f.start).not.toHaveBeenCalled(); expect(document.body.textContent).toContain("Ahead 0 · Behind 1 · Local changes 2");
  await f.click("Update selected branch");
  expect(f.start).toHaveBeenCalledWith({ targetId: "target", sourceRef: "refs/heads/main", expectedRevision: status.revision,
    operationId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u) }, expect.any(AbortSignal));
  expect(f.updated).toHaveBeenCalledOnce(); expect(localStorage.length).toBe(0); expect(document.body.textContent).toContain("Updated commits: 1.");
});
it("does not block creating a task during an update and discards late results after changing the branch", async () => {
  const f = fixture(); let settle!: (value: WorktreeBranchSyncOperationView) => void;
  f.start.mockImplementation(async input => ({ operationId: input.operationId, pending: true, unknown: false, updated: 0 }));
  f.poll.mockImplementation(() => new Promise(resolve => { settle = resolve; }));
  await f.show(); await f.click("Update selected branch");
  expect(f.button("Create task").disabled).toBe(false); expect(f.button("Updating branch…").disabled).toBe(true);
  const original = f.start.mock.calls[0]![0];
  f.read.mockResolvedValue({ ...status, branch: "other", behind: 3 });
  await f.show("refs/heads/other");
  await act(async () => settle({ operationId: original.operationId, pending: false, unknown: false, updated: 9, status: { ...status, behind: 0 } }));
  expect(document.body.textContent).toContain("Behind 3"); expect(document.body.textContent).not.toContain("Updated commits: 9.");
  expect(f.updated).not.toHaveBeenCalled(); expect(localStorage.length).toBe(1);
});
it("recovers an unconfirmed admission with the retained operation ID and never sends the mutation again", async () => {
  const f = fixture(); f.start.mockRejectedValue(new Error("ACK lost"));
  await f.show(); await f.click("Update selected branch");
  const original = f.start.mock.calls[0]![0].operationId;
  expect(document.body.textContent).toContain("original update is unconfirmed"); expect(f.button("Update selected branch").disabled).toBe(true);
  await act(async () => root!.unmount()); root = undefined;
  await f.show(); expect(f.poll).toHaveBeenCalledWith(original, expect.any(AbortSignal)); expect(f.start).toHaveBeenCalledOnce();
  expect(document.body.textContent).toContain("Updated commits: 1."); expect(localStorage.length).toBe(0);
});
it("clears a confirmed busy receipt and permits a new explicit attempt", async () => {
  const f = fixture();
  f.start.mockImplementationOnce(async ({ operationId }) => ({ operationId, pending: false, unknown: false, updated: 0, errorCode: "busy", status }));
  await f.show(); await f.click("Update selected branch");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Another branch update is running");
  expect(document.body.textContent).not.toContain("Updated commits: 0");
  expect(f.button("Update selected branch").disabled).toBe(false);
  expect(localStorage.length).toBe(0);
  expect(f.updated).not.toHaveBeenCalled();
  await f.click("Update selected branch");
  expect(f.start.mock.calls[1]?.[0].operationId).not.toBe(f.start.mock.calls[0]?.[0].operationId);
  expect(f.updated).toHaveBeenCalledOnce();
});
it("keeps the fetch's missing-remote result across local-only refreshes for the same upstream", async () => {
  const f = fixture(), local = { ...status, remote: "origin", remoteBranch: "main" };
  f.read.mockResolvedValue(local);
  f.start.mockImplementation(async ({ operationId }) => ({ operationId, pending: false, unknown: false, updated: 0,
    status: { ...local, blocked: "missing-remote" } }));
  await f.show(); await f.click("Update selected branch");
  const alert = () => document.querySelector('[role="alert"]')?.textContent;
  expect(f.read).toHaveBeenCalledTimes(2);
  expect(alert()).toBe("The configured remote branch is unavailable.");
  expect(f.button("Update selected branch").disabled).toBe(true);
  expect(f.button("Create task").disabled).toBe(false);
  expect(localStorage.length).toBe(0);
  f.read.mockResolvedValue({ ...local, dirtyFiles: 5, revision: "b".repeat(64) });
  await f.click("Refresh branch status");
  expect(document.body.textContent).toContain("Local changes 5");
  expect(alert()).toBe("The configured remote branch is unavailable.");
  expect(f.button("Update selected branch").disabled).toBe(true);
  f.read.mockResolvedValue({ ...local, remoteBranch: "new-upstream", revision: "c".repeat(64) });
  await f.click("Refresh branch status");
  expect(alert()).toBeUndefined();
  expect(f.button("Update selected branch").disabled).toBe(false);
  expect(f.start).toHaveBeenCalledOnce();
});
it("keeps a blocked branch and unavailable receipt storage from admitting an update", async () => {
  const f = fixture(); f.read.mockResolvedValue({ ...status, blocked: "diverged" }); await f.show();
  expect(f.button("Update selected branch").disabled).toBe(true); expect(document.body.textContent).toContain("histories have diverged");
  f.read.mockResolvedValue(status); await f.click("Refresh branch status");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage unavailable"); });
  await f.click("Update selected branch"); expect(f.start).not.toHaveBeenCalled(); expect(document.body.textContent).toContain("receipt could not be retained");
});
