import { mkdtempSync as createTemporaryDirectorySync, realpathSync } from "node:fs";
import { mkdtemp as createTemporaryDirectory, realpath, rm } from "node:fs/promises";
import { onTestFinished } from "vitest";

export const mkdtemp: (prefix: string) => Promise<string> = process.env.GITHUB_ACTIONS === "true"
  ? async (prefix) => realpath(await createTemporaryDirectory(prefix))
  : createTemporaryDirectory;

export const mkdtempSync: (prefix: string) => string = process.env.GITHUB_ACTIONS === "true"
  ? (prefix) => realpathSync.native(createTemporaryDirectorySync(prefix))
  : createTemporaryDirectorySync;

export async function makeTestDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(prefix);
  // Finishing hooks run in reverse order, so owners can close their handles first.
  onTestFinished(() => rm(directory, { force: true, recursive: true, maxRetries: 3, retryDelay: 25 }));
  return directory;
}
