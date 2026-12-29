import { readGitPatchPaths } from "./git-patch-paths.js";

export class WorkspaceGitReviewError extends Error {
  constructor(
    message: string,
    readonly kind: "invalid" | "stale" | "lease_expired" | "unsupported" | "apply_failed"
  ) {
    super(message);
    this.name = "WorkspaceGitReviewError";
  }
}

export interface ReviewLineSelection {
  readonly removedLines: readonly number[];
  readonly addedLines: readonly number[];
}

export const REVIEW_FILE_MAX_LINES = 15_000;
export const REVIEW_FILE_MAX_BYTES = 3 * 1024 * 1024;
const noEol = "\\ No newline at end of file";

function stale(): never {
  throw new WorkspaceGitReviewError("The selected Review content changed. Refresh Review and retry.", "stale");
}

function wholeFileOnly(): never {
  throw new WorkspaceGitReviewError("This Git change requires a whole-file action.", "unsupported");
}

export function assertReviewSelection(target: string, lines: ReviewLineSelection | undefined, hunkIndex?: number): void {
  if (target === "lines" && lines && Array.isArray(lines.removedLines) && Array.isArray(lines.addedLines) && (hunkIndex ?? 0) === 0) {
    const { removedLines, addedLines } = lines;
    const valid = (side: readonly number[]) => new Set(side).size === side.length &&
      side.every(position => Number.isSafeInteger(position) && position > 0 && position <= 0xffff_ffff);
    const count = removedLines.length + addedLines.length;
    if (count > 0 && count <= REVIEW_FILE_MAX_LINES && valid(removedLines) && valid(addedLines)) return;
  }
  if (lines === undefined && (target === "file" && (hunkIndex ?? 0) === 0 ||
    target === "hunk" && Number.isSafeInteger(hunkIndex) && (hunkIndex ?? -1) >= 0)) return;
  throw new WorkspaceGitReviewError("Select one file, one hunk or distinct changed lines of one file.", "invalid");
}

// Pathspecs can match descendants or turn either side of a rename into a
// separate addition/deletion. Match the exact path pair and full object IDs
// with the unfiltered layer used to compute the repository revision.
export function assertReviewFileIdentity(layer: string, patch: string, path: string, oldPath = path): void {
  const identity = (lines: string[], start: number) => {
    const paths = readGitPatchPaths(lines, start);
    if (paths?.path !== path || paths.oldPath !== oldPath) return undefined;
    let end = start + 1;
    while (end < lines.length && !/^(?:@@|--- |Binary files |GIT binary patch|diff --|$)/u.test(lines[end]!)) end++;
    return lines.slice(start, end).join("\n");
  };
  const expected = layer.split("\n");
  const actual = patch.split("\n");
  const headers = (lines: string[]) => lines.flatMap((line, index) =>
    line.startsWith("diff --git ") ? (identity(lines, index) ?? []) : []);
  const selected = headers(actual);
  const original = headers(expected);
  if (!selected.length || selected.length !== original.length || selected.some((header, i) => original[i] !== header)) stale();
}

interface Row {
  readonly raw: string;
  readonly missingEol: boolean;
}

// Work in a byte-preserving representation. Only LF separates records. Other
// bytes, including CR, invalid UTF-8 and Unicode separators, are file content.
export function selectedReviewPatch(bytes: Buffer, path: string, selection: ReviewLineSelection | number,
  reverse: boolean, oldBlob?: Buffer): { patch: Buffer; full: boolean } {
  if (bytes.length > REVIEW_FILE_MAX_BYTES || bytes.includes(0)) wholeFileOnly();
  const records = bytes.toString("latin1").split("\n");
  if (records.at(-1) === "") records.pop();
  if (records.some((line, i) => i > 0 && line.startsWith("diff --git "))) wholeFileOnly();
  const first = records.findIndex(line => line.startsWith("@@ "));
  if (first < 0 || records.length - first > REVIEW_FILE_MAX_LINES * 2) wholeFileOnly();
  let header = records.slice(0, first);
  if (header.some(line => /^(?:old mode |new mode |(?:rename|copy) from |(?:new|deleted) file mode (?!100)|index \S+ (?!100))/u.test(line))) wholeFileOnly();
  const oldText = oldBlob?.toString("latin1");
  const oldLines = oldText?.split("\n");
  if (oldText?.endsWith("\n")) oldLines!.pop();
  const removed = new Set(typeof selection === "number" ? [] : selection.removedLines);
  const added = new Set(typeof selection === "number" ? [] : selection.addedLines);
  const body: string[] = [];
  let full = true;
  let offset = 0;
  let cursor = first;
  let hunk = 0;
  let total = 0;
  while (cursor < records.length) {
    const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(records[cursor++]!);
    if (!range) stale();
    const oldStart = Number(range[1]), newStart = Number(range[3]);
    const oldCount = Number(range[2] ?? "1"), newCount = Number(range[4] ?? "1");
    let old = oldStart, next = newStart;
    let selected = false;
    let crlf = false;
    const rows: Row[] = [];
    while (cursor < records.length && !records[cursor]!.startsWith("@@ ")) {
      if (++total > REVIEW_FILE_MAX_LINES) wholeFileOnly();
      let raw = records[cursor++]!;
      if (!/^[ +\-]/u.test(raw)) stale();
      const sign = raw[0]!;
      let missingEol = records[cursor] === noEol;
      if (missingEol) cursor++;
      // A -w patch prints the newer context. Staging must instead match
      // index bytes, including the old side's independent final newline.
      if (oldLines && sign !== "+") {
        const original = oldLines[old - 1];
        const withoutSpaces = (text: string) => text.replace(/[\t\v\f\r ]/gu, "");
        if (original === undefined || (sign === "-" ? original !== raw.slice(1) :
          withoutSpaces(original) !== withoutSpaces(raw.slice(1)))) stale();
        raw = sign + original;
        missingEol = old === oldLines.length && !oldText!.endsWith("\n");
      }
      crlf ||= raw.endsWith("\r");
      const keep = selection === hunk || (sign === "+" ? added.delete(next) : sign === "-" && removed.delete(old));
      if (sign !== "+") old++;
      if (sign !== "-") next++;
      if (sign !== " ") {
        if (keep) selected = true;
        else {
          full = false;
          if (sign === (reverse ? "-" : "+")) continue;
          raw = " " + raw.slice(1);
        }
      }
      rows.push({ raw, missingEol });
    }
    if (old - oldStart !== oldCount || next - newStart !== newCount) stale();
    hunk++;
    if (!selected) continue;
    const before = rows.filter(row => row.raw[0] !== "+").length;
    const after = rows.filter(row => row.raw[0] !== "-").length;
    // Keep the preimage at the displayed position. Rebase the other side
    // using only preceding edits that were actually selected.
    const base = reverse ? newStart - Number(newCount > 0) - offset : oldStart - Number(oldCount > 0);
    const position = (index: number, count: number, deletion: boolean) =>
      index + Number(count !== 0 || (deletion && index > 0));
    body.push("@@ -" + position(base, before, reverse) + "," + before +
      " +" + position(base + offset, after, !reverse) + "," + after + " @@");
    offset += after - before;
    const contributes = ({ raw }: Row) => raw[0] !== (reverse ? "+" : "-");
    const last = rows.findLastIndex(contributes);
    for (const [index, row] of rows.entries()) {
      if (!row.missingEol || index >= last || !contributes(row)) {
        body.push(row.raw);
        if (row.missingEol) body.push(noEol);
        continue;
      }
      // A previously unterminated line now precedes another selected line.
      // Give only that line a separator, matching the neighboring result.
      const neighbor = (other: Row) => !other.missingEol && contributes(other);
      const near = rows.slice(0, index).findLast(neighbor) ?? rows.slice(index + 1).find(neighbor);
      const end = !row.raw.endsWith("\r") && (near?.raw.endsWith("\r") ?? crlf) ? "\r" : "";
      const text = row.raw.slice(1);
      if (row.raw[0] !== " ") body.push(row.raw + end);
      else if (reverse) body.push("-" + text + end, "+" + text, noEol);
      else body.push("-" + text, noEol, "+" + text + end);
    }
  }
  if (removed.size || added.size || !body.length) stale();
  // Removing just some rows of an addition (or staging part of a deletion)
  // leaves an ordinary file on both sides. Retain the Git-quoted literal name.
  if (!full && header.includes(reverse ? "--- /dev/null" : "+++ /dev/null")) {
    const name = Buffer.from(path).toString("latin1");
    header = [header[0]!, "--- " + JSON.stringify("a/" + name), "+++ " + JSON.stringify("b/" + name)];
  }
  return { patch: Buffer.from([...header, ...body, ""].join("\n"), "latin1"), full };
}
