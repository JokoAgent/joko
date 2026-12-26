import { devNull } from "node:os";
import { isSensitiveCredentialPath } from "./credential-paths.js";
import { WorktreeServiceError } from "./errors.js";
import { runGit } from "./git.js";
import type { WorktreeOperationControl } from "./operation.js";
import { READ_ONLY_GIT_ENV } from "./read-only-git.js";
import type { ManagedWorktreeEntry } from "./state.js";

export type ProjectSnapshotOperation = "snapshot_list" | "snapshot_read" | "snapshot_search"
  | "snapshot_log" | "snapshot_show" | "snapshot_branches";

export type ProjectSnapshotItem =
  | { path: string; kind: "file" | "directory" }
  | { path: string; line: number; text: string; part?: number }
  | { sha: string; subject: string }
  | { path: string; status: string }
  | { branch: string };

export interface ProjectSnapshotPage {
  readonly commit: string;
  readonly path?: string;
  readonly sha?: string;
  readonly offset: number;
  readonly items: readonly ProjectSnapshotItem[];
  readonly nextOffset: number | null;
}

const fileBytes = 4 * 1024 * 1024;
const pageBytes = 24 * 1024;
const rowBytes = 12 * 1024;
const invalid = () => new WorktreeServiceError("INVALID_ARGUMENT", "Invalid project snapshot query, path, revision or page.");
const unavailable = () => new WorktreeServiceError("GIT_FAILED", "The requested snapshot data is unavailable.");
const hash = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ");

function allowed(path: string) {
  if (Buffer.byteLength(path) > 2048 || /[\\:\p{Cc}\p{Cf}\uFFFD]/u.test(path)) return false;
  let prefix = "";
  for (const component of path.split("/")) {
    if (!component || /[ .]$/u.test(component) || /^(\.git|git~1)$/iu.test(component)) return false;
    prefix += "/" + component;
    if (isSensitiveCredentialPath(prefix)) return false;
  }
  return true;
}

function excerpt(text: string, match = 0) {
  const start = Math.max(0, match - 240);
  return (start ? "…" : "") + plain(text.slice(start, start + 1024)) + (start + 1024 < text.length ? "…" : "");
}

function* lines(path: string, value: string): Generator<ProjectSnapshotItem> {
  if (/[\0\uFFFD]/u.test(value)) throw unavailable();
  let start = 0, line = 0;
  while (start < value.length) {
    const newline = value.indexOf("\n", start);
    const text = plain(value.slice(start, newline < 0 ? undefined : newline).replace(/\r$/u, ""));
    start = newline < 0 ? value.length : newline + 1;
    const item = { path, line: ++line, text };
    if (sizeOf(item) <= rowBytes) {
      yield item;
      continue;
    }
    let part = 1, cursor = 0;
    while (cursor < text.length) {
      // Split only between Unicode scalar values. Account for JSON string escaping.
      const chunk = { path, line, part: part++, text: "" };
      const budget = rowBytes - sizeOf(chunk);
      const from = cursor;
      let used = 0;
      while (cursor < text.length && used < budget) {
        const cp = text.codePointAt(cursor)!;
        const bytes = cp === 34 || cp === 92 ? 2 : cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
        if (used + bytes > budget) break;
        used += bytes;
        cursor += cp > 65535 ? 2 : 1;
      }
      yield { ...chunk, text: text.slice(from, cursor) };
    }
  }
}

function* tree(list: string, prefix: string) {
  for (const row of list.split("\0")) {
    const match = /^(040000 tree|100(?:644|755) blob) ([a-f0-9]+)\t(.+)$/u.exec(row);
    if (!match || !hash.test(match[2]!)) continue;
    const path = prefix + match[3]!;
    if (allowed(path)) yield { path, oid: match[2]!, directory: match[1] === "040000 tree" };
  }
}

function* matches(raw: string, commit: string, scope: string, needle: string): Generator<ProjectSnapshotItem> {
  let index = 0;
  while (index < raw.length) {
    const nameEnd = raw.indexOf("\0", index), numberEnd = raw.indexOf("\0", nameEnd + 1);
    const eol = raw.indexOf("\n", numberEnd + 1);
    if (nameEnd < 0 || numberEnd < 0 || eol < 0) throw unavailable();
    const address = raw.slice(index, nameEnd), line = Number(raw.slice(nameEnd + 1, numberEnd));
    const text = raw.slice(numberEnd + 1, eol);
    index = eol + 1;
    if (!address.startsWith(commit + ":") || !Number.isSafeInteger(line) || line < 1 || /[\0\uFFFD]/u.test(text)) continue;
    const path = address.slice(commit.length + 1), match = text.indexOf(needle);
    if (match >= 0 && allowed(path) && (!scope || path === scope || path.startsWith(scope + "/"))) {
      yield { path, line, text: excerpt(text, match) };
    }
  }
}

function* changes(raw: string): Generator<ProjectSnapshotItem> {
  const list = raw.split("\0");
  for (let i = 0; i + 1 < list.length; i += 2) {
    const path = list[i + 1]!;
    const record = /^:(?:000000|100644|100755) (?:000000|100644|100755) [a-f0-9]+ [a-f0-9]+ ([AMD])$/u.exec(list[i]!);
    if (record && allowed(path)) yield { path, status: record[1]! };
  }
}

function count(value: unknown, fallback: number, min: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw invalid();
  return value;
}

/** Called only while the original reservation is held and verified. No workspace paths are opened. */
export async function readProjectSnapshot(
  entry: ManagedWorktreeEntry,
  operation: ProjectSnapshotOperation,
  args: Readonly<Record<string, unknown>>,
  control: WorktreeOperationControl
): Promise<ProjectSnapshotPage> {
  const commit = entry.source.commit;
  const history = operation === "snapshot_log" || operation === "snapshot_show" || operation === "snapshot_branches";
  const keys = new Set([history ? "sha" : "path", "offset", "limit"]);
  if (operation === "snapshot_search") keys.add("query");
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => !keys.has(key))) throw invalid();
  const sha = args["sha"] === undefined ? commit : args["sha"];
  const path = args["path"] === undefined || args["path"] === "." ? "" : args["path"];
  if (typeof sha !== "string" || sha.length !== commit.length || !hash.test(sha) || (!history && sha !== commit)
    || typeof path !== "string" || path && !allowed(path) || !path && operation === "snapshot_read") throw invalid();
  const offset = count(args["offset"], 0, 0), limit = Math.min(200, count(args["limit"], 80, 1));
  const git = async (command: string[], outputLimitBytes = 16 * 1024 * 1024) => {
    const result = await runGit(["--literal-pathspecs", "--no-replace-objects", "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=" + devNull, "-c", "maintenance.auto=false", ...command], entry.repositoryRoot, control,
    { outputLimitBytes, environment: READ_ONLY_GIT_ENV, expectedExitCodes: command[0] === "grep" ? [1] : [] });
    if (result.exitCode === 1 && (result.stderr || result.stdout)) throw unavailable();
    control.check();
    return result.stdout;
  };
  if (sha !== commit) {
    if ((await git(["cat-file", "-t", sha])).trim() !== "commit") throw invalid();
    await git(["merge-base", "--is-ancestor", sha, commit]);
  }
  let values: Iterable<ProjectSnapshotItem>;
  let skip = offset;
  switch (operation) {
    case "snapshot_list": {
      const list = await git(["ls-tree", "-z", path ? commit + ":" + path : commit]);
      values = (function* (): Generator<ProjectSnapshotItem> {
        for (const node of tree(list, path && path + "/")) yield { path: node.path, kind: node.directory ? "directory" : "file" };
      })();
      break;
    }
    case "snapshot_read": {
      const list = await git(["ls-tree", "-z", commit, "--", path]);
      const file = [...tree(list, "")].find(node => !node.directory && node.path === path);
      if (!file) throw unavailable();
      values = lines(path, await git(["cat-file", "blob", file.oid], fileBytes));
      break;
    }
    case "snapshot_search": {
      const query = args["query"];
      if (typeof query !== "string" || !query.trim() || query.length > 512 || /[\0\r\n]/u.test(query)) throw invalid();
      const raw = await git(["grep", "-F", "-n", "-z", "-I", "--no-textconv", "--no-color", "--no-column",
        "--no-recurse-submodules", "--full-name", "-e", query, commit, "--", ...(path ? [path] : [])]);
      values = matches(raw, commit, path, query);
      break;
    }
    case "snapshot_log": {
      if (offset > 2_147_483_647) throw invalid();
      const raw = await git(["log", "--no-patch", "--no-decorate", "--no-color", "--no-notes", "--no-show-signature",
        "--format=%H%x09%s", "--skip=" + offset, "--max-count=" + (limit + 1), sha, "--"]);
      skip = 0;
      values = (function* () {
        for (const row of raw.split("\n")) {
          const id = row.slice(0, commit.length);
          if (hash.test(id) && row[commit.length] === "\t") yield { sha: id, subject: excerpt(row.slice(commit.length + 1)) };
        }
      })();
      break;
    }
    case "snapshot_show": {
      const raw = await git(["cat-file", "commit", sha], fileBytes);
      const parent = raw.split("\n", 2)[1];
      const revisions = [sha];
      if (parent?.startsWith("parent ")) {
        const id = parent.slice(7);
        if (!hash.test(id) || id.length !== sha.length) throw unavailable();
        await git(["merge-base", "--is-ancestor", id, sha]);
        revisions.unshift(id);
      }
      values = changes(await git(["diff-tree", "--root", "--no-commit-id", "-r", "--raw", "--no-renames",
        "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "-z", ...revisions, "--"]));
      break;
    }
    case "snapshot_branches": {
      const raw = await git(["for-each-ref", "--sort=refname", "--format=%(refname:strip=2)", "--contains", sha, "refs/heads/"]);
      values = (function* () {
        for (const branch of raw.split("\n")) if (allowed(branch)) yield { branch };
      })();
      break;
    }
    default: throw invalid();
  }
  const items: ProjectSnapshotItem[] = [];
  const page = { commit, ...(history ? { sha } : { path }), offset, items };
  let used = sizeOf({ ...page, nextOffset: Number.MAX_SAFE_INTEGER });
  for (const item of values) {
    if (skip-- > 0) continue;
    used += sizeOf(item) + 1;
    if (items.length >= limit || used > pageBytes) return { ...page, nextOffset: offset + items.length };
    items.push(item);
  }
  return { ...page, nextOffset: null };
}
