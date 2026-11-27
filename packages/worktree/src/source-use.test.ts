import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { withWorktreeSourceLock } from "./source-use.js";

const probe = vi.hoisted(() => ({ directory: "", attempts: 0 }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, realpath: async (...args: Parameters<typeof fs.realpath>) => {
    if (args[0] === probe.directory) {
      probe.attempts++;
      if (probe.attempts === 1) throw Object.assign(new Error("Directory handle retired"), {
        code: "EBADF", syscall: "realpath", path: probe.directory
      });
    }
    return fs.realpath(...args);
  } };
});

it.runIf(process.platform === "win32")("rechecks an interrupted lock after Windows realpath loses its directory handle", async () => {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "joko-source-probe-"));
  const key = (await realpath(root)).toLowerCase();
  const directory = join(parent, `joko-worktree-0-${createHash("sha256").update(key).digest("hex")}.lock`);
  await mkdir(directory);
  try {
    probe.directory = directory;
    const run = vi.fn(async () => "acquired");
    await expect(withWorktreeSourceLock(root, run)).resolves.toBe("acquired");
    expect(run).toHaveBeenCalledOnce();
    expect(probe.attempts).toBeGreaterThanOrEqual(2);
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    probe.directory = ""; probe.attempts = 0;
    await rmdir(directory).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(root);
  }
});
