import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, win32 } from "node:path";

/** Hold the identity of a workspace reference through native dispatch. */
export async function captureWorkspaceInputPath(
  reference: string, directory: boolean, workspaceRoot: string, guard: () => void
): Promise<{ readonly path: string; readonly assertCurrent: () => void }> {
  if (!reference || reference.length > 4096 || isAbsolute(reference) || win32.isAbsolute(reference) || /[\x00-\x1f\x7f]/u.test(reference)) throw new Error("The file path is invalid.");
  const root = await realpath(workspaceRoot); guard();
  if (!samePath(root, workspaceRoot)) throw new Error("The workspace no longer has its original canonical path.");
  const candidate = resolve(root, reference);
  if (!inside(root, candidate)) throw new Error("The reference is outside its workspace.");
  const before = await lstat(candidate, { bigint: true }), actual = await realpath(candidate); guard();
  if (!inside(root, actual) || before.isSymbolicLink() || !(directory ? before.isDirectory() : before.isFile())
    || !directory && before.size > 256n * 1024n * 1024n) throw new Error("The reference does not identify an allowed file or directory.");
  const assertCurrent = () => {
    guard(); const current = lstatSync(candidate, { bigint: true });
    if (current.isSymbolicLink() || !(directory ? current.isDirectory() : current.isFile()) || current.dev !== before.dev || current.ino !== before.ino
      || !samePath(realpathSync(workspaceRoot), root) || !samePath(realpathSync(candidate), actual)) throw new Error("The workspace reference changed before dispatch.");
  };
  assertCurrent();
  return { path: actual, assertCurrent };
}
function samePath(left: string, right: string): boolean { return process.platform === "win32" ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right); }
function inside(root: string, target: string): boolean { const value = relative(root, target); return value === "" || value !== ".." && !value.startsWith(`..${sep}`) && !isAbsolute(value); }
