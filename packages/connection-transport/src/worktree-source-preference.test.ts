import { createRouterTransport } from "@connectrpc/connect";
import { NewTaskCheckoutMode, WorktreeService } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { watchWorktreePreferences, inheritedCheckoutMode, writeCheckoutDefault, writeWorktreeSourcePreference } from "./worktree-source-preference.js";

const targetId = "project", sourceRef = "refs/remotes/origin/notes", expectedRevision = "a".repeat(64), revision = "b".repeat(64);
const projectBinding = "d".repeat(64), sequence = 2n;
const signal = new AbortController().signal;

it("stores the exact reviewed source and clears the optional ref without changing the branch", async () => {
  const values: unknown[] = [];
  const transport = createRouterTransport(router => router.service(WorktreeService, {
    setTargetWorktreeSourcePreference: request => {
      values.push([request.targetId, request.expectedRevision, request.sourceRef]);
      return { preference: { projectBinding, sequence, targetId, sourceRef: request.sourceRef, revision } };
    }
  }));
  expect(await writeWorktreeSourcePreference(transport, targetId, expectedRevision, sourceRef, signal)).toEqual({ projectBinding, sequence, revision, sourceRef });
  expect(await writeWorktreeSourcePreference(transport, targetId, revision, undefined, signal)).toEqual({ projectBinding, sequence, revision });
  expect(values).toEqual([[targetId, expectedRevision, sourceRef], [targetId, revision, undefined]]);
});

it.each([{ targetId: "other" }, { revision: "" }, { sourceRef: "refs/heads/notes" }, { sourceRef: "main" }])(
  "rejects a mismatched source preference without a second write %o", async override => {
    const set = vi.fn(async () => ({ preference: { projectBinding, sequence, targetId, revision, sourceRef, ...override } }));
    const transport = createRouterTransport(router => router.service(WorktreeService, { setTargetWorktreeSourcePreference: set }));
    await expect(writeWorktreeSourcePreference(transport, targetId, expectedRevision, sourceRef, signal)).rejects.toThrow();
    expect(set).toHaveBeenCalledOnce();
  });

const initialDefault = { mode: "on-demand" as const, revision: expectedRevision, sequence: 0n, atRepositoryRoot: true, projectBinding };
const computer = { ...initialDefault, targetId, mode: NewTaskCheckoutMode.ON_DEMAND };
it("distinguishes fresh and saved computer modes, the registered subdirectory and unsupported checkout", () => {
  for (const scope of ["directory", "repository"] as const) {
    expect(inheritedCheckoutMode(initialDefault, true, scope)).toBe("on-demand");
    expect(inheritedCheckoutMode(initialDefault, false, scope)).toBe("immediate");
    expect(inheritedCheckoutMode({ ...initialDefault, sequence }, false, scope)).toBe("on-demand");
  }
  const subdirectory = { ...initialDefault, atRepositoryRoot: false };
  expect(inheritedCheckoutMode(subdirectory, true, "directory")).toBe("main");
  expect(inheritedCheckoutMode(subdirectory, true, "repository")).toBe("on-demand");
  expect(inheritedCheckoutMode(subdirectory, false, "repository")).toBe("immediate");
});

it.each(["saved", "foreign", "scope", "stale", "mismatch", "reused", "unspecified"])(
  "verifies the exact computer checkout default once (%s)", async scenario => {
    const set = vi.fn(async () => ({ checkoutDefault: { ...computer, revision, sequence, mode: NewTaskCheckoutMode.MAIN,
      ...(scenario === "foreign" && { targetId: "other" }), ...(scenario === "scope" && { projectBinding: "a".repeat(64) }),
      ...(scenario === "stale" && { sequence: 0n }), ...(scenario === "mismatch" && { mode: NewTaskCheckoutMode.IMMEDIATE }),
      ...(scenario === "reused" && { revision: expectedRevision }), ...(scenario === "unspecified" && { mode: NewTaskCheckoutMode.UNSPECIFIED })
    } }));
    const transport = createRouterTransport(router => router.service(WorktreeService, { setNewTaskCheckoutDefault: set }));
    const result = writeCheckoutDefault(transport, targetId, initialDefault, "main", signal);
    if (scenario === "saved") await expect(result).resolves.toEqual({ ...initialDefault, mode: "main", revision, sequence });
    else await expect(result).rejects.toThrow();
    expect(set).toHaveBeenCalledOnce();
    expect(set.mock.calls[0]?.at(0)).toMatchObject({ targetId, expectedRevision, mode: NewTaskCheckoutMode.MAIN });
  });

it("coalesces older source updates, rejects a switched project, and holds the original target on the wire", async () => {
  const initial = { projectBinding, sequence, revision, sourceRef };
  const newer = { projectBinding, sequence: 4n, revision: "c".repeat(64) };
  const transport = createRouterTransport(router => router.service(WorktreeService, {
    watchTargetWorktreePreferences: async function* (request) {
      expect(request).toMatchObject({ targetId, projectBinding });
      yield { checkoutDefault: computer, sourcePreference: { ...initial, targetId } };
      yield { checkoutDefault: { ...computer, mode: NewTaskCheckoutMode.MAIN, revision, sequence }, sourcePreference: { ...initial, targetId } };
      yield { checkoutDefault: computer, sourcePreference: { ...newer, targetId } };
      yield { checkoutDefault: computer, sourcePreference: { ...initial, targetId } };
      yield { checkoutDefault: computer, sourcePreference: { ...newer, targetId, sequence: 5n, projectBinding: "e".repeat(64) } };
    }
  }));
  const stream = watchWorktreePreferences(transport, targetId, initial, signal, initialDefault)[Symbol.asyncIterator]();
  expect(await stream.next()).toEqual({ done: false, value: { checkoutDefault: { ...initialDefault, mode: "main", revision, sequence } } });
  expect(await stream.next()).toEqual({ done: false, value: { sourcePreference: newer } });
  await expect(stream.next()).rejects.toThrow("original connection");
});
