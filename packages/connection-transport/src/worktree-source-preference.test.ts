import { createRouterTransport } from "@connectrpc/connect";
import { WorktreeService } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { watchWorktreeSourcePreference, writeWorktreeSourcePreference } from "./worktree-source-preference.js";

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

it("coalesces older source updates, rejects a switched project, and holds the original target on the wire", async () => {
  const initial = { projectBinding, sequence, revision, sourceRef };
  const newer = { projectBinding, sequence: 4n, revision: "c".repeat(64) };
  const transport = createRouterTransport(router => router.service(WorktreeService, {
    watchTargetWorktreeSourcePreference: async function* (request) {
      expect(request).toMatchObject({ targetId, projectBinding });
      yield { preference: { ...initial, targetId } };
      yield { preference: { ...newer, targetId } };
      yield { preference: { ...initial, targetId } };
      yield { preference: { ...newer, targetId, sequence: 5n, projectBinding: "e".repeat(64) } };
    }
  }));
  const stream = watchWorktreeSourcePreference(transport, targetId, initial, signal)[Symbol.asyncIterator]();
  expect(await stream.next()).toEqual({ done: false, value: newer });
  await expect(stream.next()).rejects.toThrow("original connection");
});
