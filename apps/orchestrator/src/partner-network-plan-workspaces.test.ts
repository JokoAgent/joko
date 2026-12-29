import { link, mkdtemp, mkdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationalStore, PartnerGroupStore } from "@joko/store";
import { ArtifactStore } from "./artifact-store.js";
import { OperationalArtifactRepository } from "./artifact-repository.js";
import { PartnerGroupWorkspaces } from "./partner-group-workspaces.js";
import { ingestNetworkReplyFile, networkReplyBytes, networkReplyFileName, networkReplyLinks } from "./partner-network-reply-files.js";
import { PartnerNetworkPlanWorkspaces } from "./partner-network-plan-workspaces.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks(); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "joko-plan-public-output-")), path = join(root, "work"); await mkdir(path);
  const store = new OperationalStore(join(root, "operations.db")), groups = new PartnerGroupStore(join(root, "groups.db"));
  const artifacts = new ArtifactStore({ rootDirectory: join(root, "artifacts"), repository: new OperationalArtifactRepository(store), ingestRoots: [root] }); await artifacts.initialize();
  const work = new PartnerGroupWorkspaces(store, join(root, "data")); await work.initialize(); const plans = new PartnerNetworkPlanWorkspaces(store, groups, work);
  cleanup.push(async () => { work.dispose(); groups.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { path, artifacts, plans };
}
describe("public plan output snapshots", () => {
  it("reports only safe basenames for empty or oversized plan outputs and delivers the valid sibling", async () => {
    const f = await fixture(), before = await f.plans.snapshot(f.path), folder = join(f.path, "private-folder");
    await mkdir(folder);
    await writeFile(join(folder, "empty`file.txt"), "");
    await writeFile(join(folder, "oversized.txt"), "12345678");
    await writeFile(join(folder, ".env"), "");
    await writeFile(join(folder, "kept.txt"), "1234567");
    vi.spyOn(f.artifacts, "maximumBlobBytes", "get").mockReturnValue(7);
    const omitted = vi.fn();
    const outputs = await f.plans.outputs(f.path, before, f.artifacts, new AbortController().signal, () => {}, omitted);
    expect(outputs.map(file => file.name)).toEqual(["kept.txt"]);
    expect(omitted).toHaveBeenCalledTimes(2);
    expect(omitted.mock.calls.map(args => args[0])).toEqual(expect.arrayContaining([
      { reason: "empty", name: "empty_file.txt" }, { reason: "oversized", name: "oversized.txt" }
    ]));
  });
  it("retains ordinary deliverables while keeping credential paths and recognized credential contents out of the public attachment store", async () => {
    const f = await fixture(), before = await f.plans.snapshot(f.path);
    await writeFile(join(f.path, ".env"), "PRIVATE_CONFIGURATION=kept-local"); await writeFile(join(f.path, "report.txt"), "api_key=private-plan-fixture-value");
    await writeFile(join(f.path, "deliverable.txt"), "A public deliverable.");
    const outputs = await f.plans.outputs(f.path, before, f.artifacts, new AbortController().signal, () => {});
    expect(outputs.map(file => file.name)).toEqual(["deliverable.txt"]);
    expect(new TextDecoder().decode((await f.artifacts.readBlob(outputs[0]!.artifact)).data)).toBe("A public deliverable.");
  });
  it("refuses a same-inode same-size edit between the file snapshot and artifact finalization", async () => {
    const f = await fixture(), before = await f.plans.snapshot(f.path), path = join(f.path, "report.txt"); await writeFile(path, "version0");
    const ingest = f.artifacts.ingestFileHandle.bind(f.artifacts);
    vi.spyOn(f.artifacts, "ingestFileHandle").mockImplementationOnce(async (handle, options) => {
      await writeFile(path, "version1"); const modified = new Date(Date.now() + 2_000); await utimes(path, modified, modified);
      return ingest(handle, options);
    });
    await expect(f.plans.outputs(f.path, before, f.artifacts, new AbortController().signal, () => {})).rejects.toThrow("input-unavailable");
  });
});

it("takes only rendered local deliverables, preserving code examples and public URLs", () => {
  const example = String.fromCharCode(96) + "[example](other.txt)" + String.fromCharCode(96);
  const links = networkReplyLinks("See ![plot](figure.png) [file](sandbox:/tmp/result.txt) [source](tool.ts:3) [online](https://example.test/a) " + example);
  expect(links.links).toEqual(["figure.png", "sandbox:/tmp/result.txt"]);
  expect(links.text).toBe("See plot file source [online](https://example.test/a) " + example);
  expect(networkReplyLinks("[file](report.md:12:8) [remote](https://example.test:443) [mail](mailto:a@example.com)")).toEqual({
    text: "file [remote](https://example.test:443) [mail](mailto:a@example.com)", links: [], labels: [{ url: "report.md:12:8", start: 0, end: 4 }]
  });
  for (const unsafe of ["../secret.txt", "a%2fb.txt", "file://elsewhere/file.txt", "xdt-file://open?remoteHostId=foreign&path=/tmp/a", "a/.env", "report.txt:stream", "//host/share.txt"]) {
    expect(() => networkReplyFileName(tmpdir(), unsafe)).toThrow();
  }
});

it("refuses linked aliases and hard links and keeps a sibling output after a single attachment refusal", async () => {
  const f = await fixture(), root = await realpath(f.path), before = await f.plans.snapshot(root);
  await writeFile(join(root, "alias.txt"), "do not export");
  await link(join(root, "alias.txt"), join(root, "another.txt"));
  await writeFile(join(root, "report.txt"), "public");
  const signal = new AbortController().signal;
  await expect(ingestNetworkReplyFile(root, "alias.txt", f.artifacts, networkReplyBytes, signal, () => {})).rejects.toThrow("input-unavailable");
  if (process.platform !== "win32") {
    await symlink("report.txt", join(root, "linked.txt"));
    await expect(ingestNetworkReplyFile(root, "linked.txt", f.artifacts, networkReplyBytes, signal, () => {})).rejects.toThrow("input-unavailable");
  }
  const omitted = vi.fn();
  expect((await f.plans.outputs(root, before, f.artifacts, signal, () => {}, omitted)).map(file => file.name)).toEqual(["report.txt"]);
  expect(omitted).toHaveBeenCalled();
});
