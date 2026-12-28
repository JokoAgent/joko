import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloneProjectRepository, ProjectCloneError, readCloneProgress, type ProjectCloneProgress } from "./project-clone.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(handler: RequestListener) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "joko-clone-")));
  cleanup.push(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Git fixture address");
  const controller = new AbortController();
  const progress: ProjectCloneProgress[] = [];
  return {
    controller, progress,
    input: { directory, url: "http://127.0.0.1:" + address.port + "/project.git",
      assertCurrent() {}, signal: controller.signal, progress: (value: ProjectCloneProgress) => progress.push(value) }
  };
}

describe("project clone", () => {
  it("only exposes structured progress and bounded counts from Git output", () => {
    expect(readCloneProgress("remote: Enumerating objects: 123, done.")).toEqual({ phase: "enumerating", done: 123 });
    expect(readCloneProgress("Receiving objects:  25% (1/4), 1.50 MiB | 200 KiB/s")).toEqual({
      phase: "receiving", percent: 25, done: 1, total: 4, bytes: 1572864, bytesPerSecond: 204800
    });
    expect(readCloneProgress("Resolving deltas: 100% (2/2), done.")).toEqual({ phase: "resolving", percent: 100, done: 2, total: 2 });
    for (const raw of ["remote: private", "constructor: 33", "Receiving objects: 101% (2/2)",
      "Receiving objects: 90% (4/3)", "Receiving objects: 0% (0/0)", "Checking out files: 1 personal",
      "Counting objects: 99999999999999999", "remote: Counting objects: 1, done. token"]) {
      expect(readCloneProgress(raw)).toBeUndefined();
    }
  });

  it("refuses a populated destination, a local transport or an aborted call before network access", async () => {
    const connected = vi.fn();
    const { input, controller } = await fixture(connected);
    for (const url of ["file:///tmp/project", "ext::project", input.url + "?token=bad", input.url.replace("://", "://user:pw@")]) {
      await expect(cloneProjectRepository({ ...input, url })).rejects.toMatchObject({ reason: "changed" });
    }
    controller.abort();
    await expect(cloneProjectRepository(input)).rejects.toMatchObject({ reason: "cancelled" });
    const path = join(input.directory, "keep");
    await writeFile(path, "untouched");
    await expect(cloneProjectRepository({ ...input, signal: new AbortController().signal }))
      .rejects.toMatchObject({ reason: "directory_not_empty" });
    expect(await readFile(path, "utf8")).toBe("untouched");
    expect(connected).not.toHaveBeenCalled();
  });

  it("removes inherited Git overrides and does not publish private diagnostics", async () => {
    const seen: Array<string | string[] | undefined> = [];
    const { input, progress } = await fixture((request, response) => {
      seen.push(request.headers["x-unsafe-test"]);
      response.writeHead(404, { "content-type": "text/plain" }).end("Private origin diagnostics");
    });
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "http.extraHeader");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "X-Unsafe-Test: inherited");
    const result = await cloneProjectRepository(input).catch(error => error);
    expect(seen).toEqual([undefined]);
    expect(result).toBeInstanceOf(ProjectCloneError);
    expect(result).toMatchObject({ reason: "not_found", exitUnconfirmed: false });
    expect(JSON.stringify(result) + result.message).not.toMatch(/Private|127\.0\.0\.1|inherited/u);
    expect(progress).toEqual([{ phase: "connecting" }]);
  }, 15_000);

  it.each(["cancelled", "changed"])("settles a live Git process when its owner is %s", async reason => {
    let retired = false;
    const { input, controller } = await fixture(() => {
      if (reason === "changed") retired = true;
      else controller.abort();
    });
    const current = () => { if (retired) throw new Error("Old grant"); };
    await expect(cloneProjectRepository({ ...input, assertCurrent: current })).rejects.toMatchObject({ reason, exitUnconfirmed: false });
  }, 15_000);
});
