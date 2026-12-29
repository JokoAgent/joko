import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { inspectMergeTree } from "./branch-rebase.js";
import { withLocalBranchMutation } from "./branch-sync.js";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import { checkoutRegistration, directoryIdentity } from "./operation-checkout.js";
import { WorktreeOperationControl } from "./operation.js";
import { assertReadOnlyGitReady, READ_ONLY_GIT_ENV, readOnlyStatusArgs } from "./read-only-git.js";
import { samePath } from "./state.js";

export type LocalMergePreview =
  | { readonly state: "current" | "diverged" | "dirty" | "operation" | "blocked" }
  | { readonly state: "conflict"; readonly conflictPaths: string[] }
  | {
    readonly state: "ready";
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly sourceOid: string;
    readonly targetOid: string;
    readonly commitCount: number;
    readonly fileCount: number;
    readonly excludesUncommitted: boolean;
    readonly lease: string;
  };

interface LocalMergeInput {
  readonly root: string;
  readonly targetBranch: string;
  readonly gitEnvironment: Readonly<Record<string, string>>;
  readonly assertCurrent: (checkout?: string) => string;
  readonly repositoryRevision: () => Promise<string>;
  readonly advanceCheckout: (path: string, branch: string, oid: string) => Promise<void>;
  readonly lease?: string;
}

const operationFiles = new Set([
  "MERGE_HEAD", "MERGE_AUTOSTASH", "REBASE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD",
  "REVERT_HEAD", "BISECT_LOG", "BISECT_START", "sequencer", "index.lock"
]);

async function hasOperation(admin: string): Promise<boolean> {
  return (await readdir(admin)).some(name => operationFiles.has(name));
}

function changed(): never {
  throw new WorktreeServiceError("SESSION_CONFLICT", "The local branch or checkout changed after preview.");
}

async function identity(path: string): Promise<string> {
  return await directoryIdentity(path) ?? changed();
}

/** A local fast-forward only. Nothing here resolves a remote, pushes or detaches a worktree. */
export async function reviewLocalMerge(input: LocalMergeInput): Promise<LocalMergePreview | { state: "merged" }> {
  const { root, targetBranch, lease } = input;
  if (!targetBranch || targetBranch.startsWith("-") || targetBranch.length > 1024 || /[\s\u0000-\u001f\u007f\ufffd]/u.test(targetBranch)) {
    return { state: "blocked" };
  }
  const targetRef = "refs/heads/" + targetBranch;
  const control = new WorktreeOperationControl(undefined, 60_000);
  const environment = { ...input.gitEnvironment, ...READ_ONLY_GIT_ENV, GIT_NO_REPLACE_OBJECTS: "1" };
  const git = async (path: string, ...args: string[]) =>
    (await runGit(["-c", "core.fsmonitor=false", ...args], path, control, {
      inheritEnvironment: false, environment, outputLimitBytes: 16 * 1024 * 1024
    })).stdout;
  const sourceOwner = input.assertCurrent();
  await assertReadOnlyGitReady(root, control);
  await git(root, "check-ref-format", targetRef);
  const common = resolve((await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")).replace(/\r?\n$/u, ""));
  const commonId = await identity(common);

  async function checkoutInfo(path: string) {
    const rootId = await identity(path);
    const [top, gitDir, commonDir, ...extra] = (await git(path, "rev-parse", "--path-format=absolute",
      "--show-toplevel", "--absolute-git-dir", "--git-common-dir")).replace(/\r?\n$/u, "").split(/\r?\n/u);
    if (!top || !gitDir || !commonDir || extra.length || !samePath(path, top) || !samePath(common, commonDir)) changed();
    const admin = resolve(gitDir);
    const gitId = await identity(admin);
    if (!samePath(admin, common)) {
      const registration = await checkoutRegistration(root, path, control);
      if (registration.gitDirectoryId !== gitId || !samePath(registration.registered, join(path, ".git"))) changed();
    }
    const branch = (await git(path, "symbolic-ref", "--quiet", "--no-recurse", "HEAD")).trimEnd();
    return { path, branch, rootId, admin, gitId };
  }

  async function targetCheckout(): Promise<string | undefined> {
    const rows = (await git(root, "worktree", "list", "--porcelain", "-z")).split("\0\0").filter(Boolean).map(row => row.split("\0"));
    const matches = rows.filter(row => row.includes("branch " + targetRef));
    if (matches.length > 1 || matches[0]?.some(field => /^(?:locked|prunable)(?: |$)/u.test(field))) changed();
    if (!matches.length) {
      // A detached checkout can hold a branch reservation during rebase or
      // bisect. Inspect only administration directories in the original repo.
      if (rows.some(row => row.includes("detached"))) {
        const linked = join(common, "worktrees");
        const admins = [common];
        if (await directoryIdentity(linked)) {
          for (const name of await readdir(linked)) admins.push(join(linked, name));
        }
        for (const admin of admins) {
          await identity(admin);
          if (await hasOperation(admin)) changed();
        }
      }
      return undefined;
    }
    const field = matches[0]![0];
    if (!field?.startsWith("worktree ") || field.includes("\ufffd")) changed();
    const path = field.slice("worktree ".length);
    if (!isAbsolute(path) || samePath(path, root)) changed();
    return resolve(path);
  }

  async function branches(sourceRef: string) {
    const listing = await git(root, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)",
      sourceRef, targetRef);
    const refs = listing.split(/\r?\n/u).map(row => row.split("\0"));
    const oid = (ref: string) => {
      const item = refs.find(entry => entry[0] === ref);
      if (!item || item[2] !== "commit" || item[3] !== "" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(item[1]!)) changed();
      return item[1]!;
    };
    return { sourceOid: oid(sourceRef), targetOid: oid(targetRef) };
  }

  async function inspect(): Promise<{ preview: LocalMergePreview; checkout?: string; targetIdentity?: string }> {
    if (input.assertCurrent() !== sourceOwner || await identity(common) !== commonId) changed();
    const source = await checkoutInfo(root);
    const sourceRef = source.branch;
    if (!sourceRef.startsWith("refs/heads/") || sourceRef === targetRef) return { preview: { state: "blocked" } };
    if (await hasOperation(source.admin)) return { preview: { state: "operation" } };
    const { sourceOid, targetOid } = await branches(sourceRef);
    const checkout = await targetCheckout();
    const owner = input.assertCurrent(checkout);
    const target = checkout && await checkoutInfo(checkout);
    if (target) {
      if (target.branch !== targetRef) changed();
      if (await hasOperation(target.admin)) return { preview: { state: "operation" } };
      if (await git(target.path, ...await readOnlyStatusArgs(target.path, control))) return { preview: { state: "dirty" } };
    }
    const counts = (await git(root, "rev-list", "--left-right", "--count", targetOid + "..." + sourceOid, "--")).trim();
    const match = /^(\d+)\s+(\d+)$/u.exec(counts);
    if (!match) changed();
    const commitCount = Number(match[2]);
    if (!commitCount) return { preview: { state: "current" } };
    if (Number(match[1])) {
      const conflictPaths = await inspectMergeTree(root, targetOid, sourceOid, control, common);
      return { preview: conflictPaths?.length ? { state: "conflict", conflictPaths } : { state: "diverged" } };
    }
    const [files, status, revision] = await Promise.all([
      git(root, "diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", targetOid, sourceOid, "--"),
      git(root, ...await readOnlyStatusArgs(root, control)), input.repositoryRevision()
    ]);
    const fingerprint = createHash("sha256").update(JSON.stringify([
      sourceOwner, owner, common, commonId, source, target, targetRef, sourceOid, targetOid, status, revision
    ])).digest("hex");
    if (input.assertCurrent(checkout) !== owner) changed();
    return {
      ...(checkout ? { checkout, targetIdentity: JSON.stringify(target) } : {}),
      preview: {
        state: "ready", sourceBranch: sourceRef.slice("refs/heads/".length), targetBranch, sourceOid, targetOid,
        commitCount, fileCount: files.split("\0").filter(Boolean).length, excludesUncommitted: status !== "", lease: fingerprint
      }
    };
  }

  if (lease === undefined) return (await inspect()).preview;
  return withLocalBranchMutation(common, async () => {
    const { preview, checkout, targetIdentity } = await inspect();
    if (preview.state !== "ready" || preview.lease !== lease) changed();
    const sourceRef = "refs/heads/" + preview.sourceBranch;
    const verify = async () => {
      const current = await inspect();
      if (current.preview.state !== "ready" || current.preview.lease !== lease || current.checkout !== checkout) changed();
      const latest = await branches(sourceRef);
      if (latest.sourceOid !== preview.sourceOid || latest.targetOid !== preview.targetOid || await targetCheckout() !== checkout) changed();
      if (checkout) {
        const currentTarget = await checkoutInfo(checkout);
        if (JSON.stringify(currentTarget) !== targetIdentity || await hasOperation(currentTarget.admin)
          || await git(checkout, ...await readOnlyStatusArgs(checkout, control))) changed();
      }
      input.assertCurrent(checkout);
      control.check();
    };
    if (checkout) {
      await verify();
      await input.advanceCheckout(checkout, targetBranch, preview.sourceOid);
    } else {
      // Lock both direct refs at the previewed objects. Recheck checkout
      // occupancy and authority after Git has prepared the transaction.
      await runGit(["update-ref", "--stdin", "-m", "fast-forward reviewed local branch"], root, control, {
        inheritEnvironment: false, environment,
        refTransaction: {
          commands: ["start", "option no-deref", "verify " + sourceRef + " " + preview.sourceOid, "option no-deref",
            "update " + targetRef + " " + preview.sourceOid + " " + preview.targetOid, "prepare", ""].join("\n"),
          beforeCommit: verify
        }
      });
    }
    const final = await branches(sourceRef);
    if (final.targetOid !== preview.sourceOid) changed();
    return { state: "merged" as const };
  });
}
