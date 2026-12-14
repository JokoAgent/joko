import { execFile } from "node:child_process";
import { link, lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { recoverNativeHistoryPublish } from "./native-history-publish.js";

it("finishes an interrupted publication only when the staged inode, bytes and permission still match", async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "joko-native-publish-")));
  try {
    const staged = join(directory, "one.portable.tmp"), target = join(directory, "history.jsonl");
    const unrelated = join(directory, "two.portable.tmp");
    const stagingName = /\.portable\.tmp$/u;
    const program = `
      import { link, open } from "node:fs/promises";
      const file = await open(process.argv[1], "wx", 0o600);
      await file.writeFile(Buffer.alloc(100_000, 42));
      await file.sync();
      await file.close();
      await link(process.argv[1], process.argv[2]);
      process.exit(83);
    `;
    await expect(promisify(execFile)(process.execPath, ["--input-type=module", "-e", program, staged, target]))
      .rejects.toMatchObject({ code: 83 });
    const bytes = Buffer.alloc(100_000, 42);
    await writeFile(unrelated, bytes);
    const before = await lstat(target);
    expect(before.nlink).toBe(2);

    const modified = Buffer.from(bytes);
    modified[99_999] = 38;
    await recoverNativeHistoryPublish(target, modified, stagingName);
    await expect(recoverNativeHistoryPublish(target, bytes, stagingName, () => { throw new Error("revoked"); })).rejects.toThrow("revoked");
    expect((await lstat(target)).nlink).toBe(2);
    expect(await readFile(staged)).toEqual(bytes);

    await recoverNativeHistoryPublish(target, bytes, stagingName);
    expect(await lstat(target)).toMatchObject({ nlink: 1, ino: before.ino });
    await expect(lstat(staged)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(target)).toEqual(bytes);
    expect(await readFile(unrelated)).toEqual(bytes);

    const originalAlias = join(directory, "other-history.jsonl");
    await link(target, originalAlias);
    await recoverNativeHistoryPublish(target, bytes, stagingName);
    expect((await lstat(target)).nlink).toBe(2);
    expect(await readFile(originalAlias)).toEqual(bytes);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
