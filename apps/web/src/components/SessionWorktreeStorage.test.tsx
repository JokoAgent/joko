// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppController } from "../controller.js";
import { translate } from "../i18n.js";
import type { SessionView, TargetView, WorkspaceView, WorktreeCleanupCandidateView } from "../model.js";
import { SessionWorktreeStorage } from "./SessionWorktreeStorage.js";

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

const target = { id: "project", revision: 1n, workspaceId: "main", trusted: true } as TargetView;
const session = { id: "here", name: "First", generation: 1n, targetId: "project", state: "idle",
  worktree: { leaseId: "original", workspaceId: "tree", state: "active" } } as SessionView;
const workspace = { id: "tree", targetId: "project", kind: "userProject", trusted: true, branch: "topic" } as WorkspaceView;
const row = (id: string, owner?: string): WorktreeCleanupCandidateView => ({
  cleanupId: id, repoKey: "repo", pathDisplay: "/managed/" + id, name: id, branch: id,
  headCommit: "a".repeat(40), managed: true, locked: false, hasKeepSentinel: false, dirtyFiles: 0,
  dirtyFilesKnown: true, merged: true, unpushedCommits: 0, idleDays: 20, estimatedBytes: 512,
  estimatedBytesKnown: true, estimatedBytesApproximate: false, category: owner ? "protected" : "safe",
  protectedReason: owner ? "active-session" : "",
  activeSessions: owner ? [{ sessionId: owner, title: "stale title", running: false }] : []
});
function setup() {
  const policy = { enabled: false, idleDays: 14, deleteMergedBranches: true, customized: false };
  const repo = { repoDisplayName: "Project", targetIds: ["project"], volume: { freeBytes: 99n, totalBytes: 1000n },
    candidates: [row("topic", "here"), row("second", "other"), row("reserved", "hidden"), row("free")] };
  const list = vi.fn().mockResolvedValue({ policy, repos: [repo, { ...repo, targetIds: ["elsewhere"], repoDisplayName: "Unrelated" }] });
  const navigate = vi.fn(), onArchive = vi.fn(), cleanup = vi.fn();
  const state = { ready: true, connectionGeneration: 1, connectionState: "connected",
    snapshot: { workspaces: [{ ...workspace, id: target.workspaceId }],
      sessions: [session, { ...session, id: "other", name: "Second" }, { id: "hidden", name: "Private", hidden: true }] } };
  const controller = { state, listWorktreeCleanupOverview: list, navigate, cleanupIdleWorktrees: cleanup } as unknown as AppController;
  const render = (overrides: Partial<Parameters<typeof SessionWorktreeStorage>[0]> = {}) => act(async () => root.render(
    <SessionWorktreeStorage controller={controller} t={(key, values) => translate("en", key, values)}
      session={session} workspace={workspace} target={target} archiveBlocked={false} onArchive={onArchive} {...overrides} />
  ));
  return { render, state, list, navigate, cleanup, onArchive, repo, policy };
}
const trigger = () => document.querySelector<HTMLButtonElement>('[aria-label="Worktree storage"]')!;
const button = (label: string) => Array.from(document.querySelectorAll("button")).find(item => item.textContent === label)!;
const click = (element: HTMLElement) => act(async () => element.click());

it("measures only the trusted project, protects active tasks and opens only a visible owner of the selected worktree", async () => {
  const f = setup();
  await f.render();
  expect(f.list).toHaveBeenCalledWith(["project"], expect.any(AbortSignal));
  expect(trigger().title).toBe("Low disk space · 99 B free");
  await click(trigger());
  expect(f.list).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("1.5 KB in use");
  expect(document.body.textContent).toContain("512 B reclaimable");
  expect(document.body.textContent).not.toMatch(/Private|stale title|Unrelated/u);
  expect(document.querySelectorAll(".worktree-cleanup-candidate input")).toHaveLength(1);
  await click(button("Open task Second"));
  expect(f.navigate).toHaveBeenCalledWith({ kind: "session", sessionId: "other" });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.cleanup).not.toHaveBeenCalled();
});

it("keeps the existing archive preflight and prevents archiving while the current session is busy", async () => {
  const f = setup();
  await f.render({ archiveBlocked: true });
  await click(trigger());
  expect(button("Archive task").disabled).toBe(true);
  await click(button("Archive task"));
  expect(f.onArchive).not.toHaveBeenCalled();
  await f.render();
  await click(button("Archive task"));
  expect(f.onArchive).toHaveBeenCalledTimes(1);
  expect(f.cleanup).not.toHaveBeenCalled();
});

it("resolves an isolated lease from its registered project without requiring a second project for the checkout", async () => {
  const f = setup();
  await f.render({ workspace: undefined });
  expect(f.list).toHaveBeenCalledWith([target.id], expect.any(AbortSignal));
  await click(trigger());
  expect(document.body.textContent).toContain("Current task");
  await f.render();
  expect(document.body.textContent).toContain("Current task");
  expect(f.list).toHaveBeenCalledTimes(1);
  f.state.snapshot.workspaces[0]!.trusted = false;
  await f.render({ workspace: undefined });
  expect(trigger()).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.list.mock.calls[0]![1].aborted).toBe(true);
  f.state.snapshot.workspaces.length = 0;
  await f.render();
  expect(trigger()).toBeNull();
  expect(f.list).toHaveBeenCalledTimes(1);
});

it("does not warn at exactly ten percent and never substitutes zero for unknown sizes or a missing measurement", async () => {
  const f = setup();
  f.repo.volume.freeBytes = 100n;
  f.repo.candidates[0] = { ...f.repo.candidates[0]!, estimatedBytesKnown: false };
  await f.render();
  expect(trigger().title).toBe("Unknown in use");
  await click(trigger());
  expect(document.body.textContent).toContain("100 B free on disk");
  f.list.mockResolvedValue({ policy: f.policy, repos: [{ ...f.repo, volume: undefined }] });
  await click(button("Refresh"));
  expect(document.body.textContent).not.toMatch(/free on disk|Low disk space/u);
});

it("drops outstanding results on reconnection and disallows remote, untrusted, unbound, pending and read-only scopes", async () => {
  const f = setup();
  for (const overrides of [
    { target: { ...target, trusted: false } }, { workspace: { ...workspace, trusted: false } },
    { workspace: { ...workspace, id: "foreign" } }, { session: { ...session, archived: true } },
    { session: { ...session, remoteWorkspace: { kind: "ssh" } } as SessionView },
    { session: { ...session, worktree: { ...session.worktree!, checkoutPending: true as const } } },
    { workspace: { ...workspace, kind: "managedDialogue" as const } }
  ]) await f.render(overrides);
  Object.assign(f.state, { sessionAccess: { role: "guest" } });
  await f.render();
  expect(f.list).not.toHaveBeenCalled();
  Reflect.deleteProperty(f.state, "sessionAccess");
  let release!: (value: unknown) => void;
  f.list.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  await f.render();
  await click(trigger());
  f.state.connectionGeneration++;
  await f.render();
  expect(f.list.mock.calls[0]![1].aborted).toBe(true);
  await act(async () => release({ policy: f.policy, repos: [] }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(trigger().title).toBe("Low disk space · 99 B free");
  f.state.connectionState = "disconnected";
  await f.render();
  expect(trigger()).toBeNull();
  expect(f.list).toHaveBeenCalledTimes(2);
});
