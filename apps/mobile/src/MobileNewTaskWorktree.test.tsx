// @vitest-environment jsdom
import { act, createElement, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import { WorktreeBranchStatusSchema } from "@joko/contracts";
import type { MobileBranchSync } from "./mobile-worktree-branch";
import { MobileNewTaskWorktree } from "./MobileNewTaskWorktree";
import type { MobileAutomationWorktreeProof } from "./mobile-automation-authoring";
import type { MobileNewTaskWorktree as WorktreeSelection } from "./new-task-draft-store";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("react-native", async () => {
  const React = await import("react");
  return { StyleSheet: { create: (value: unknown) => value },
    TextInput: ({ accessibilityLabel, value, onChangeText }: { accessibilityLabel: string; value: string; onChangeText(text: string): void }) =>
      React.createElement("input", { "aria-label": accessibilityLabel, value, onInput: (event: React.FormEvent<HTMLInputElement>) => onChangeText(event.currentTarget.value) }),
    View: ({ children, testID }: { children: React.ReactNode; testID?: string }) => React.createElement("div", { "data-testid": testID }, children),
    Text: ({ children, accessibilityRole }: { children: React.ReactNode; accessibilityRole?: string }) => React.createElement("span", { role: accessibilityRole }, children),
    Pressable: ({ children, accessibilityLabel, accessibilityRole, accessibilityState, disabled, onPress }: {
      children: React.ReactNode; accessibilityLabel: string; accessibilityRole: string;
      accessibilityState: { checked?: boolean }; disabled: boolean; onPress(): void;
    }) => React.createElement("button", { "aria-label": accessibilityLabel, role: accessibilityRole,
      "aria-checked": accessibilityState.checked, disabled, onClick: onPress }, children) };
});
const colors = { border: "#ddd", surface: "#fff", brandBackground: "#efe", ink: "#111", negative: "#900", muted: "#666" };
const changed = vi.fn();
let root: Root, host: HTMLDivElement;
type Props = Pick<ComponentProps<typeof MobileNewTaskWorktree>, "ownerKey" | "load" | "onDemandBlocked" | "branchSync">;
function Harness(props: Props) {
  const [value, setValue] = useState<WorktreeSelection>();
  return createElement(MobileNewTaskWorktree, { ...props, value, colors, locale: "en", disabled: false,
    onChange: next => { changed(next); setValue(next); } });
}
function proof(name: string): MobileAutomationWorktreeProof {
  return { targetId: "project", eligibility: "eligible", canRefreshRemote: true,
    sources: [{ ref: `refs/heads/${name}`, displayName: name, commit: "a".repeat(40), remote: false, current: false }] };
}
beforeEach(() => { changed.mockClear(); host = document.body.appendChild(document.createElement("div")); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function render(props: Props) { await act(async () => root.render(createElement(Harness, props))); }
async function press(label: string) {
  const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(button).not.toBeNull(); expect(button!.disabled).toBe(false);
  await act(async () => button!.click());
}

it("selects an isolated task and an exact source branch, then retains remote refresh only when explicitly chosen", async () => {
  await render({ ownerKey: "node-project", load: async () => proof("review") });
  await press("Isolated Worktree"); await press("review"); await press("Refresh remote before run");
  expect(changed.mock.calls.map(([value]) => value)).toEqual([
    { refreshRemote: false }, { refreshRemote: false, sourceRef: "refs/heads/review" },
    { refreshRemote: true, sourceRef: "refs/heads/review" }
  ]);
  await press("Isolated Worktree");
  expect(changed).toHaveBeenLastCalledWith(undefined);
});

it("keeps a sparse profile across source changes and requires a new selection after a reload", async () => {
  const code = { id: "code", revision: "a".repeat(64) }, docs = { id: "docs", revision: "b".repeat(64) };
  let changedRevision = false;
  await render({ ownerKey: "node-project", load: async () => ({ ...proof("review"), sparseProfiles: {
    defaultProfile: "code", unavailable: false, profiles: [
      { selection: code, label: "Code", summary: "Source and tests", pathCount: 2 },
      { selection: changedRevision ? { ...docs, revision: "c".repeat(64) } : docs, pathCount: 1 }
    ] } }) });
  await press("Isolated Worktree");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sparseProfile: code });
  expect(host.textContent).toContain("Source and tests");
  await press("docs · Paths 1");
  await press("review"); await press("Refresh remote before run");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: true, sourceRef: "refs/heads/review", sparseProfile: docs });
  await press("Default source");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: true, sparseProfile: docs });
  changedRevision = true;
  await press("Reload Worktree options");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("profile changed");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: true, sparseProfile: docs });
  await press("Full checkout");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: true, sparseProfile: null });
});

it("keeps the selected on-demand mode through branch edits and capability loss until explicitly changed", async () => {
  let allowed = true;
  const props = { ownerKey: "node-project", load: async () => ({ ...proof("review"), onDemandAvailable: allowed }) };
  await render(props);
  await press("Isolated Worktree");
  await press("Check out on demand");
  await press("review");
  await press("Refresh remote before run");
  const retained = { refreshRemote: true, sourceRef: "refs/heads/review", onDemand: true };
  expect(changed).toHaveBeenLastCalledWith(retained);
  await render({ ...props, onDemandBlocked: true });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("first message");
  await render(props);
  allowed = false;
  await press("Reload Worktree options");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("unavailable");
  expect(changed).toHaveBeenLastCalledWith(retained);
  await press("Check out immediately");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: true, sourceRef: "refs/heads/review" });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector('[aria-label="Check out on demand"]')).toBeNull();
});

it("searches branches and checks the original pending sync without changing the saved source or sending a second request", async () => {
  vi.useFakeTimers();
  try {
    const status = create(WorktreeBranchStatusSchema, { branch: "review", remote: "origin", remoteBranch: "review", behind: 3, revision: "a".repeat(64) });
    const read = vi.fn<MobileBranchSync["read"]>().mockResolvedValueOnce({ status })
      .mockResolvedValue({ status: { ...status, behind: 0 }, updated: 3 });
    const sync = vi.fn<MobileBranchSync["sync"]>().mockResolvedValue({ pending: true });
    const load = vi.fn(async () => ({ ...proof("main"), sources: [...proof("main").sources, ...proof("review").sources] }));
    await render({ ownerKey: "node", load, branchSync: ownerKey => ({ ownerKey, read, sync }) });
    await press("Isolated Worktree");
    const field = host.querySelector<HTMLInputElement>('input[aria-label="Find a branch or commit"]')!;
    await act(async () => { field.value = "VIEW"; field.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(host.querySelector('[aria-label="main"]')).toBeNull();
    await press("review");
    expect(host.textContent).toContain("review → origin/review");
    expect(host.textContent).toContain("Behind 3");
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Sync branch"]')!;
    await act(async () => { button.click(); button.click(); });
    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith(status, expect.any(AbortSignal));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain("Commits synced · 3");
    expect(load).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sourceRef: "refs/heads/review" });
    expect(changed).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it("retires the original branch sync on selection change and blocks diverged and missing upstreams", async () => {
  const sync = vi.fn<MobileBranchSync["sync"]>();
  const status = create(WorktreeBranchStatusSchema, { branch: "review", revision: "b".repeat(64), remote: "origin", remoteBranch: "review" });
  let finish!: (value: { status: typeof status }) => void, original!: AbortSignal;
  const read = vi.fn<MobileBranchSync["read"]>()
    .mockImplementationOnce(signal => { original = signal; return new Promise(resolve => { finish = resolve; }); })
    .mockResolvedValueOnce({ status: { ...status, blocked: "diverged", conflictFiles: ["original.ts"] } })
    .mockResolvedValueOnce({ status: { ...status, blocked: "missing-remote" } }).mockResolvedValue({ status });
  await render({ ownerKey: "node", load: async () => ({ ...proof("main"), sources: [...proof("main").sources, ...proof("review").sources] }),
    branchSync: ownerKey => ({ ownerKey, read, sync }) });
  await press("Isolated Worktree"); await press("main"); await press("review");
  expect(original.aborted).toBe(true);
  await act(async () => finish({ status: { ...status, branch: "main" } }));
  expect(host.textContent).toContain("branches have diverged");
  expect(host.textContent).toContain("original.ts");
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Sync branch"]')!.disabled).toBe(true);
  await press("Refresh status"); await press("Refresh status");
  expect(host.textContent).toContain("upstream branch could not be found");
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Sync branch"]')!.disabled).toBe(true);
  expect(sync).not.toHaveBeenCalled();
});

it("cancels an old owner's lookup and never adopts its branches into the next project", async () => {
  let resolveOld!: (value: MobileAutomationWorktreeProof) => void, oldSignal!: AbortSignal;
  await render({ ownerKey: "old-node-project", load: signal => {
    oldSignal = signal; return new Promise(resolve => { resolveOld = resolve; });
  } });
  await render({ ownerKey: "current-node-project", load: async () => proof("current") });
  expect(oldSignal.aborted).toBe(true);
  await act(async () => resolveOld(proof("stale")));
  await press("Isolated Worktree");
  expect(host.querySelector('[aria-label="current"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="stale"]')).toBeNull();
});
