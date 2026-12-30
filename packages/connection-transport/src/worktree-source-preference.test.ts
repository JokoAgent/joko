import { createRouterTransport } from "@connectrpc/connect";
import { WorktreeService } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import { writeWorktreeSourcePreference } from "./worktree-source-preference.js";

const targetId = "project", sourceRef = "refs/remotes/origin/notes", expectedRevision = "a".repeat(64), revision = "b".repeat(64);
const signal = new AbortController().signal;

it("stores the exact reviewed source and clears the optional ref without changing the branch", async () => {
  const values: unknown[] = [];
  const transport = createRouterTransport(router => router.service(WorktreeService, {
    setTargetWorktreeSourcePreference: request => {
      values.push([request.targetId, request.expectedRevision, request.sourceRef]);
      return { preference: { targetId, sourceRef: request.sourceRef, revision } };
    }
  }));
  expect(await writeWorktreeSourcePreference(transport, targetId, expectedRevision, sourceRef, signal)).toEqual({ revision, sourceRef });
  expect(await writeWorktreeSourcePreference(transport, targetId, revision, undefined, signal)).toEqual({ revision });
  expect(values).toEqual([[targetId, expectedRevision, sourceRef], [targetId, revision, undefined]]);
});

it.each([{ targetId: "other" }, { revision: "" }, { sourceRef: "refs/heads/notes" }, { sourceRef: "main" }])(
  "rejects a mismatched source preference without a second write %o", async override => {
    const set = vi.fn(async () => ({ preference: { targetId, revision, sourceRef, ...override } }));
    const transport = createRouterTransport(router => router.service(WorktreeService, { setTargetWorktreeSourcePreference: set }));
    await expect(writeWorktreeSourcePreference(transport, targetId, expectedRevision, sourceRef, signal)).rejects.toThrow();
    expect(set).toHaveBeenCalledOnce();
  });
