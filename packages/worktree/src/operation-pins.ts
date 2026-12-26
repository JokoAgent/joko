import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";

import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import type { WorktreeOperationControl } from "./operation.js";
import { samePath } from "./state.js";

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const oidFiles = [
  "MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "ORIG_HEAD", "AUTO_MERGE",
  "BISECT_HEAD", "BISECT_EXPECTED_REV",
  "rebase-apply/autostash", "rebase-apply/orig-head", "rebase-apply/onto", "rebase-apply/original-commit",
  "rebase-merge/autostash", "rebase-merge/orig-head", "rebase-merge/onto", "rebase-merge/stopped-sha",
  "rebase-merge/rewritten-list", "rebase-merge/rewritten-pending", "rebase-merge/update-refs",
  "sequencer/head", "sequencer/abort-safety"
];
const todoFiles = ["rebase-merge/git-rebase-todo", "rebase-merge/done", "sequencer/todo"];
const replayOid = /^(?:(?:pick|p|reword|r|edit|e|squash|s|drop|d|revert)\s+|(?:fixup|f)\s+(?:-[Cc]\s+)?|(?:merge|m)\s+-[Cc]\s+)([a-f0-9]{4,64})(?:\s|$)/u;
const invalid = () => new WorktreeServiceError("SESSION_CONFLICT", "The interrupted Git operation's recovery objects could not be verified.");

export async function readGitStateFile(path: string, maximumBytes: number): Promise<Buffer> {
  const original = await lstat(path, { bigint: true });
  if (!original.isFile() || original.isSymbolicLink() || !samePath(path, await realpath(path))) throw invalid();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (info.ino !== original.ino || info.dev !== original.dev || !info.isFile() || info.size > maximumBytes) throw invalid();
    const buffer = Buffer.alloc(Number(info.size) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== Number(info.size)) throw invalid();
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

/** Git's collector does not trace every linked checkout pseudo-ref or sequencer file.
 * A common ref to this deterministic commit keeps trees, index stages and replay commits reachable. */
export async function operationPinCommit(path: string, admin: string, heads: readonly string[], control: WorktreeOperationControl): Promise<string> {
  const candidates = new Set(heads);
  let budget = 16 * 1024 * 1024;
  for (const name of [...oidFiles, ...todoFiles]) {
    control.check();
    const bytes = await readGitStateFile(join(admin, name), budget).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    if (!bytes) continue;
    budget -= bytes.length;
    const content = bytes.toString("utf8");
    if (todoFiles.includes(name)) {
      for (const line of content.split("\n")) {
        const oid = replayOid.exec(line.trim())?.[1];
        if (oid) candidates.add(oid);
      }
    } else {
      for (const token of content.split(/\s+/u)) {
        if (objectId.test(token) && !/^0+$/u.test(token)) candidates.add(token);
      }
    }
  }
  const operationRefs = await runGit(["for-each-ref", "--format=%(objectname)", "refs/rewritten/", "refs/bisect/"], path, control);
  for (const oid of operationRefs.stdout.trim().split(/\s+/u)) if (oid) candidates.add(oid);
  const index = await runGit(["ls-files", "--unmerged", "-z"], path, control);
  for (const row of index.stdout.split("\0")) {
    if (!row) continue;
    const [mode, oid] = row.slice(0, row.indexOf("\t")).split(" ");
    if (!oid || !objectId.test(oid)) throw invalid();
    // A submodule commit lives in that submodule's own object store.
    if (mode !== "160000") candidates.add(oid);
  }

  return recoveryPinCommit(path, candidates, "Recovery objects for an interrupted Git operation", control);
}

export async function recoveryPinCommit(path: string, candidates: ReadonlySet<string>, message: string, control: WorktreeOperationControl): Promise<string> {
  const result = await runGit(["cat-file", "--batch-check=%(objectname) %(objecttype)"], path, control,
    { input: [...candidates].join("\n") + "\n" });
  const trees = new Set<string>();
  const parents = new Set<string>();
  for (const row of result.stdout.trimEnd().split(/\r?\n/u)) {
    const [oid, type] = row.split(" ");
    if (!oid || !objectId.test(oid)) throw invalid();
    if (type === "commit") parents.add(oid);
    else if (type === "tree" || type === "blob") trees.add(`${type === "tree" ? "040000" : "100644"} ${type} ${oid}\t${oid}\n`);
    else throw invalid();
  }
  const tree = (await runGit(["mktree"], path, control, { input: [...trees].sort().join("") })).stdout.trim();
  if (!objectId.test(tree)) throw invalid();
  const author = "Joko Workspace Snapshot <workspace-snapshot@invalid.example> 1 +0000";
  const commit = [`tree ${tree}`, ...[...parents].sort().map(oid => `parent ${oid}`), `author ${author}`,
    `committer ${author}`, "", message, ""].join("\n");
  const pin = (await runGit(["hash-object", "-w", "-t", "commit", "--stdin"], path, control, { input: commit })).stdout.trim();
  if (!objectId.test(pin)) throw invalid();
  return pin;
}

export async function operationPinPresent(path: string, leaseId: string, pin: string, control: WorktreeOperationControl): Promise<boolean> {
  const ref = `refs/joko/worktree-operations/${leaseId}`;
  const symbolic = await runGit(["symbolic-ref", "--quiet", "--no-recurse", ref], path, control, { expectedExitCodes: [0, 1, 128] });
  if (symbolic.exitCode === 0) throw invalid();
  const { stdout } = await runGit(["for-each-ref", "--format=%(refname) %(objectname) %(objecttype)", ref], path, control);
  if (!stdout) return false;
  if (stdout.trimEnd() !== `${ref} ${pin} commit`) throw invalid();
  return true;
}

export async function writeOperationPin(path: string, leaseId: string, pin: string, keep: boolean, control: WorktreeOperationControl): Promise<void> {
  const ref = `refs/joko/worktree-operations/${leaseId}`;
  const args = keep ? [ref, pin, ""] : ["-d", ref, pin];
  await runGit(["update-ref", "--no-deref", ...args], path, control);
}
