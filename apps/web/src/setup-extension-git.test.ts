import { create } from "@bufbuild/protobuf";
import { OperationSchema, OperationState, SetupExtensionPackageSchema } from "@joko/contracts";
import { expect, it, vi } from "vitest";
import type { ExtensionSourceCatalogView } from "./model.js";
import { createSetupGitOperations, createSetupGitPreview, setupGitMutation, validSetupGitDraft, type GitDraft, type SelectedGitPackage, type SetupGitOperation } from "./setup-extension-git.js";
import type { SetupMarketOperations } from "./setup-market-operation.js";

const signal = new AbortController().signal, hash = "sha256:" + "a".repeat(64);
const original: GitDraft = { kind: "git", repositoryUrl: "https://plugins.example.test/repo.git", ref: "release/1", sparsePaths: [".agents", "packages/review"] };
const pkg = create(SetupExtensionPackageSchema, { backendId: "pi", packageName: "review", gitMarketName: "source-market", enabled: true, packageContentRevision: hash });
function fixture() {
  let gitSource = original, catalog: ExtensionSourceCatalogView = { revision: 3n, recoveredFromCorruption: false, sources: [] };
  const origins = vi.fn(async (selections: readonly SelectedGitPackage[], locations: boolean) => selections.map(() => ({ available: true, source: locations ? gitSource : undefined })));
  const submit = vi.fn<SetupMarketOperations<SetupGitOperation>["submit"]>(async row => ({ state: "configured", operationId: row.operationId }));
  const options = { packages: [{ status: "unavailable" as const, key: "key", source: pkg }], backends: new Set(["pi"]), source: vi.fn(async () => [pkg]), current: vi.fn(),
    registry: { getExtensionSourceGitPreflight: vi.fn(async () => ({ available: true, version: "2.45", minimumVersion: "2.25" })), listExtensionSources: vi.fn(async () => catalog) },
    operations: { pending: vi.fn(), check: vi.fn(), retry: vi.fn(), submit }, origins };
  return { options, submit, origins, preview: () => createSetupGitPreview(options, signal), setGit(value: GitDraft) { gitSource = value; }, setRevision() { catalog = { ...catalog, revision: 4n }; } };
}
it("accepts only portable Git addresses and native refs and relative sparse paths", () => {
  expect(validSetupGitDraft(original)).toBe(true);
  for (const repositoryUrl of ["https://login@example.test/repo", "https://example.test/repo?q=private", "ssh://a:password@example.test/repo", "file:///private", "git@example.test:repo#x"]) {
    expect(validSetupGitDraft({ ...original, repositoryUrl })).toBe(false);
  }
  for (const path of ["/private", "C:/private", ".git/config", "../private", "-C", "folder\\path"]) expect(validSetupGitDraft({ ...original, sparsePaths: [path] })).toBe(false);
  for (const ref of [".private", "../release", "-b", "foo/.lock", "r..1"]) expect(validSetupGitDraft({ ...original, ref })).toBe(false);
  expect(validSetupGitDraft({ ...original, repositoryUrl: "ssh://git@example.test/x.git" })).toBe(true);
});
it("queries availability during preview, reveals only the selected declaration on review and refuses changed source or target before discovery", async () => {
  const f = fixture(), preview = await f.preview(); expect(preview.items).toHaveLength(1);
  expect(f.origins.mock.calls.map(call => call[1])).toEqual([false]); expect(f.submit).not.toHaveBeenCalled();
  const review = await preview.review("source-market", signal);
  expect(f.origins.mock.calls.map(call => call[1])).toEqual([false, true]); expect(review.source).toEqual(original);
  f.setGit({ ...original, ref: "other" }); await expect(review.apply(signal)).rejects.toThrow("changed");
  await expect(review.apply(signal)).rejects.toThrow("already used"); expect(f.submit).not.toHaveBeenCalled();
  const next = await preview.review("source-market", signal); f.setRevision(); await expect(next.apply(signal)).rejects.toThrow("changed"); expect(f.submit).not.toHaveBeenCalled();
});
it("keeps unavailable legacy sources out of first-entry setup and uses the receiving catalog's own existing names", async () => {
  const f = fixture();
  const unavailable = await createSetupGitPreview({ ...f.options, origins: async packages => packages.map(() => undefined) }, signal);
  expect(unavailable.items).toEqual([]);
  const existing = { id: "local", revision: 1n, kind: "local" as const, location: { kind: "local" as const, path: "/receiver-only" },
    name: "source-market", state: "ready" as const, contentRevision: hash, discoveredExtensionCount: 0, declaredEntryCount: 0,
    skippedEntryCount: 0, unreadableEntryCount: 0, addedAt: 1 };
  f.options.registry.listExtensionSources.mockResolvedValue({ revision: 1n, sources: [existing], recoveredFromCorruption: false });
  expect((await f.preview()).items).toEqual([]); expect(f.origins).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});
it("submits only the exact receiving add-source operation and checks the actual registered name and location separately", async () => {
  const f = fixture(), preview = await f.preview(), review = await preview.review("source-market", signal);
  const result = await review.apply(signal); expect(result.receipt.state).toBe("configured"); expect(result.known).toBe(false);
  const saved = f.submit.mock.calls[0]![0];
  const body = setupGitMutation(saved), op = create(OperationSchema, { operationId: saved.operationId, connectionId: "receiver", mutation: body, state: OperationState.SUCCEEDED,
    result: { payload: { case: "acknowledgement", value: { accepted: true } } } });
  const read = vi.fn(async () => op), resend = vi.fn(async () => op);
  const journal = createSetupGitOperations({ connectionId: "receiver", current: vi.fn(), pending: async () => [saved], claim: vi.fn(), finish: vi.fn(), read, submit: resend });
  expect(body.payload).toMatchObject({ case: "addExtensionSource", value: { expectedCatalogRevision: { value: 3n }, source: {
    kind: { case: "git", value: { repositoryUrl: original.repositoryUrl, ref: original.ref, sparsePaths: original.sparsePaths } } } } });
  read.mockResolvedValueOnce({ ...op, mutation: setupGitMutation({ ...saved, source: { ...original, ref: "other" } }) });
  await expect(journal.check(saved, signal)).rejects.toThrow("match"); await expect(journal.check(saved, signal)).resolves.toMatchObject({ state: "configured" });
  expect(resend).not.toHaveBeenCalled();
});
