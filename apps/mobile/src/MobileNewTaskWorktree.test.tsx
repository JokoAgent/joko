// @vitest-environment jsdom
import { act, createElement, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { create } from "@bufbuild/protobuf";
import type { CheckoutReview, ProjectCheckout } from "@joko/connection-transport";
import { TargetBranchCheckoutReviewSchema, WorktreeBranchStatusSchema } from "@joko/contracts";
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
    View: ({ children, testID, style }: { children: React.ReactNode; testID?: string; style?: React.CSSProperties | React.CSSProperties[] }) =>
      React.createElement("div", { "data-testid": testID, style: Array.isArray(style) ? Object.assign({}, ...style) : style }, children),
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
type Props = Pick<ComponentProps<typeof MobileNewTaskWorktree>, "ownerKey" | "load" | "onDemandBlocked" | "branchSync" | "checkout" | "onCheckoutBusy" | "saveSource" | "followSource" | "watchSource">;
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
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, onDemand: true });
  await press("Check out immediately");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false });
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
    const summary = () => host.querySelector<HTMLElement>('[data-testid="newTask.branchSync"]')!;
    expect(summary().textContent).toContain("Ahead 0 · Behind 3 · Changed files 0");
    expect(summary().style.backgroundColor).toBe("rgb(255, 255, 255)");
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Sync branch"]')!;
    await act(async () => { button.click(); button.click(); });
    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith(status, expect.any(AbortSignal));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(summary().textContent).toContain("Commits synced · 3");
    expect(summary().textContent).toContain("Ahead 0 · Behind 0 · Changed files 0");
    expect(summary().style.backgroundColor).toBe("rgb(255, 255, 255)");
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

function checkoutHarness(blocked = "", dirty = true, remote = false) {
  const data = proof("review");
  const source = remote ? { ...data.sources[0]!, ref: "refs/remotes/origin/review", remote, displayName: "origin/review" } : data.sources[0]!;
  const review = (sourceRef: string, branch: string): CheckoutReview => {
    const value = create(TargetBranchCheckoutReviewSchema, {
      targetId: "project", sourceRef, destination: sourceRef ? "review" : "", revision: (sourceRef ? "b" : "c").repeat(64),
      blocked: sourceRef ? blocked : "", carryAllowed: false,
      status: { branch, headCommit: "a".repeat(40), dirtyFiles: sourceRef && dirty ? 1 : 0,
        sessions: [{ sessionId: "task", title: "Keep original", running: false }] },
      files: sourceRef && dirty ? [{ path: "Draft file.ts", status: "MM", added: 2, removed: 1 }] : [],
      ignoredCollisions: blocked ? ["assets/private.png"] : []
    });
    return { ...value, status: value.status! };
  };
  const before = review("", "main"), choice = review(source.ref, "main"), after = review("", "review");
  const apply = vi.fn<ProjectCheckout["apply"]>().mockResolvedValueOnce({ state: "complete", operationId: "original-1",
    ok: true, review: after, previousBranch: "main", stashCommit: dirty ? "d".repeat(40) : "", fetchedCommits: remote ? 1 : 0, undoApplied: false, conflictCode: "" })
    .mockResolvedValueOnce({ state: "complete", operationId: "undo-first-1", ok: true, review: before, previousBranch: "",
      stashCommit: "", fetchedCommits: 0, undoApplied: true, conflictCode: "" });
  const resume = vi.fn<ProjectCheckout["resume"]>().mockResolvedValue(undefined);
  const api: ProjectCheckout = { ownerKey: "node", acknowledgeUnknown: vi.fn(async () => {}), review: vi.fn(async (ref: string) => ref ? choice : before), apply, resume };
  const props = { ownerKey: api.ownerKey, load: vi.fn(async () => ({ ...data, sources: [source] })), checkout: api, onCheckoutBusy: vi.fn() };
  return { props, apply, resume, before, choice, after };
}

it.each([false, true])("reviews a project branch checkout, disables unsafe carry, stashes once and undoes by receipt (origin %s)", async remote => {
  const { props, apply, choice, after } = checkoutHarness("", true, remote);
  await render(props);
  await press("Switch project branch · main");
  await press(remote ? "origin/review" : "review");
  expect(props.checkout.review).toHaveBeenLastCalledWith(choice.sourceRef, expect.any(AbortSignal));
  expect(host.textContent).toContain("Draft file.ts +2 −1");
  expect(host.textContent).toContain("Keep original");
  expect(host.querySelector<HTMLButtonElement>('[aria-label="Carry changes and switch"]')!.disabled).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  const stash = host.querySelector<HTMLButtonElement>('[aria-label="Stash and switch"]')!;
  await act(async () => { stash.click(); stash.click(); });
  expect(apply).toHaveBeenCalledExactlyOnceWith(choice, { kind: "stash" }, expect.any(AbortSignal));
  expect(host.textContent).toContain("Changes stashed");
  if (remote) expect(host.textContent).toContain("Commits fetched 1");
  else expect(host.textContent).not.toContain("Commits fetched");
  await press("Undo switch");
  expect(apply).toHaveBeenLastCalledWith(after, { kind: "undo", operationId: "original-1" }, expect.any(AbortSignal));
  expect(host.textContent).toContain("Switch undone");
  expect(props.onCheckoutBusy).toHaveBeenLastCalledWith(false);
  expect(props.load).toHaveBeenCalledTimes(3);
  expect(changed).not.toHaveBeenCalled();
});

it("blocks an ignored collision during project branch checkout and permits explicit isolation on the same ref", async () => {
  const { props, apply } = checkoutHarness("IGNORED_COLLISION");
  await render(props);
  await press("Switch project branch · main");
  await press("review");
  expect(host.textContent).toContain("assets/private.png");
  expect(host.textContent).toContain("overwrite ignored files");
  expect(host.querySelector('[aria-label="Stash and switch"]')).toBeNull();
  await press("Use an isolated Worktree");
  expect(changed).toHaveBeenCalledExactlyOnceWith({ sourceRef: "refs/heads/review", refreshRemote: false });
  expect(apply).not.toHaveBeenCalled();
});

it("switches a clean project branch checkout only after review, then retires the original owner", async () => {
  const { props, apply, choice } = checkoutHarness("", false);
  let resolve!: (review: CheckoutReview) => void;
  await render(props);
  await press("Switch project branch · main");
  await press("review");
  expect(apply).toHaveBeenCalledExactlyOnceWith(choice, { kind: "clean" }, expect.any(AbortSignal));
  await press("Undo switch");
  await press("Switch project branch · main");
  props.checkout.review = () => new Promise(done => { resolve = done; });
  await press("review");
  await render({ ownerKey: "replacement", load: props.load });
  await act(async () => resolve(choice));
  expect(apply).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain("Switch project branch");
});

it("checks an unknown project branch checkout before explicitly releasing it without a second switch", async () => {
  const { props, resume, apply, before } = checkoutHarness();
  resume.mockResolvedValue({ state: "unknown", operationId: "lost-op-1" });
  await render(props);
  expect(host.textContent).toContain("Branch change unconfirmed");
  expect(host.textContent).toContain("main · aaaaaaaaaa");
  expect(props.checkout.acknowledgeUnknown).not.toHaveBeenCalled();
  await press("I have checked the project");
  expect(props.checkout.acknowledgeUnknown).toHaveBeenCalledExactlyOnceWith("lost-op-1", before, expect.any(AbortSignal));
  await press("Switch project branch · main");
  expect(host.textContent).not.toContain("Branch change unconfirmed");
  expect(apply).not.toHaveBeenCalled();
});

it("takes the repository source on a fresh isolated draft and requires the original save before changing it", async () => {
  const preferred = { revision: "a".repeat(64), projectBinding: "e".repeat(64), sequence: 1n, sourceRef: "refs/heads/topic" };
  const load = vi.fn(async () => ({ ...proof("main"), sourcePreference: preferred,
    sources: [...proof("main").sources, ...proof("topic").sources] }));
  let acknowledge!: () => void;
  const saveSource = vi.fn(async () => {
    await new Promise<void>(resolve => { acknowledge = resolve; });
    return { revision: "b".repeat(64), projectBinding: "e".repeat(64), sequence: 2n, sourceRef: "refs/heads/main" };
  });
  const busy = vi.fn();
  await render({ ownerKey: "original", load, saveSource, onCheckoutBusy: busy });
  await press("Isolated Worktree");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sourceRef: preferred.sourceRef });
  await press("main");
  expect(saveSource).toHaveBeenCalledExactlyOnceWith(preferred.revision, "refs/heads/main", expect.any(AbortSignal));
  expect(busy).toHaveBeenLastCalledWith(true);
  expect(changed).toHaveBeenCalledTimes(1);
  await act(async () => acknowledge());
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sourceRef: "refs/heads/main" });
  expect(busy).toHaveBeenLastCalledWith(false);
  await press("Isolated Worktree");
  await press("Isolated Worktree");
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sourceRef: "refs/heads/main" });
});

it("retains a missing preferred branch and ignores a late source save for a retired project", async () => {
  const load = async () => ({ ...proof("main"), sourcePreference: { revision: "c".repeat(64), projectBinding: "e".repeat(64), sequence: 1n, sourceRef: "refs/heads/gone" } });
  let release!: () => void;
  const saveSource = vi.fn(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { revision: "d".repeat(64), projectBinding: "e".repeat(64), sequence: 2n, sourceRef: "refs/heads/main" };
  });
  await render({ ownerKey: "first", load, saveSource });
  await press("Isolated Worktree");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("refs/heads/gone");
  await press("main");
  await render({ ownerKey: "other", load, saveSource });
  await act(async () => release());
  expect(changed).toHaveBeenCalledTimes(1);
});

it.each([false, true])("observes a preferred branch without resaving or replacing a pinned mobile draft (follow %s)", async followSource => {
  const preferred = { revision: "a".repeat(64), projectBinding: "e".repeat(64), sequence: 1n, sourceRef: "refs/heads/topic" };
  const load = async () => ({ ...proof("main"), sourcePreference: preferred, sources: [...proof("main").sources, ...proof("topic").sources] });
  let publish!: () => void;
  const watchSource = vi.fn(async function* () {
    await new Promise<void>(resolve => { publish = resolve; });
    yield { ...preferred, sequence: 2n, revision: "b".repeat(64), sourceRef: "refs/heads/main" };
  });
  const saveSource = vi.fn();
  await render({ ownerKey: "original", watchSource, followSource, load, saveSource });
  await press("Isolated Worktree");
  expect(watchSource).toHaveBeenCalledExactlyOnceWith(preferred, expect.any(AbortSignal));
  await act(async () => publish());
  if (!followSource) {
    expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sourceRef: preferred.sourceRef });
    await press("Use saved branch · refs/heads/main");
  }
  expect(changed).toHaveBeenLastCalledWith({ refreshRemote: false, sourceRef: "refs/heads/main" });
  expect(saveSource).not.toHaveBeenCalled();
});
