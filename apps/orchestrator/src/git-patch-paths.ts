const DIFF_HEADER = "diff --git ";

// Restricting Git to the destination before rename detection turns a move into
// an addition. Ask Git for the original side only for possible additions. Keep
// the same layer/commits and literal pathspec rules on the second patch read.
export async function readReviewPatch(
  args: readonly string[],
  paths: readonly string[],
  literal: (path: string) => string,
  run: (args: string[]) => Promise<string>
): Promise<string> {
  const patch = await run([...args, "--", ...paths.map(path => literal(path))]);
  const path = paths[0];
  if (paths.length !== 1 || !path || args[0] !== "diff" || !patch.includes("\nnew file mode ")) return patch;
  const names = (await run([
    "diff", "--name-status", "-z", "--diff-filter=R", ...args.slice(1).filter(arg => arg !== "--binary"), "--"
  ])).split("\0");
  for (let index = 0; index + 2 < names.length; index += 3) {
    const old = names[index + 1];
    if (!old || !/^R\d+$/u.test(names[index]!)) break;
    if (names[index + 2] !== path) continue;
    const paired = await run(["diff", "--diff-filter=R", ...args.slice(1), "--", literal(old), literal(path)]);
    // A previous file name can now be a directory. Never return descendants
    // or a different move if the repository changed between the two reads.
    const header = paired.split("\n", 8);
    const selected = readGitPatchPaths(header, 0);
    if (selected?.oldPath === old && selected.path === path && !paired.includes("\ndiff --")) return paired;
    break;
  }
  return patch;
}

/** Git prints a blob-to-link (or gitlink) conversion as a deletion followed by an addition. */
export function gitTypeChangePath(lines: readonly string[], deleted: number, added: number): string | undefined {
  const before = /^deleted file mode ([0-7]{6})$/u.exec(lines[deleted + 1] ?? "")?.[1];
  const after = /^new file mode ([0-7]{6})$/u.exec(lines[added + 1] ?? "")?.[1];
  if (!before || !after || before.slice(0, 3) === after.slice(0, 3)) return undefined;
  const left = readGitPatchPaths(lines, deleted);
  const right = readGitPatchPaths(lines, added);
  return left && right && left.path === left.oldPath && left.path === right.path && left.path === right.oldPath
    ? left.path : undefined;
}

export function readGitConflictPatchPath(line: string): string | undefined {
  const path = /^diff --(?:cc|combined) (.+)$/su.exec(line)?.[1];
  return path === undefined ? undefined : decodeGitPath(path);
}

export function readGitPatchPaths(lines: readonly string[], start: number): {
  readonly oldPath: string;
  readonly path: string;
} | undefined {
  const header = lines[start];
  if (header?.startsWith(DIFF_HEADER) !== true) return undefined;
  const paths = readHeaderPaths(header.slice(DIFF_HEADER.length));
  let oldPath = paths?.oldPath;
  let path = paths?.path;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line === "" || line.startsWith("diff --") || line.startsWith("@@") || line === "GIT binary patch") break;
    const extended = /^(?:rename|copy) (from|to) (.+)$/su.exec(line);
    if (extended?.[1] === "from") oldPath = decodeGitPath(extended[2]!);
    if (extended?.[1] === "to") path = decodeGitPath(extended[2]!);
  }
  return oldPath && path ? { oldPath, path } : undefined;
}

function readHeaderPaths(header: string): { oldPath: string; path: string } | undefined {
  // Git leaves ordinary spaces unquoted. For two equal paths the separator is
  // at the midpoint even when the path itself contains another " b/".
  const separator = Math.floor(header.length / 2);
  if (header.startsWith("a/") && header.startsWith(" b/", separator)) {
    const path = header.slice(2, separator);
    if (path === header.slice(separator + 3)) return { oldPath: path, path };
  }
  const tokens = /^("(?:[^"\\]|\\.)*"|[^ "]+) ("(?:[^"\\]|\\.)*"|[^ "]+)$/su.exec(header);
  if (tokens === null) return undefined;
  const oldPath = decodeGitPath(tokens[1]!);
  const path = decodeGitPath(tokens[2]!);
  if (!oldPath.startsWith("a/") || !path.startsWith("b/")) return undefined;
  return { oldPath: oldPath.slice(2), path: path.slice(2) };
}

const gitEscapeBytes: Readonly<Partial<Record<string, number>>> = {
  a: 0x07, b: 0x08, t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d
};

function decodeGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const content = value.slice(1, -1);
  for (let offset = 0; offset < content.length; offset += 1) {
    if (content[offset] !== "\\") {
      const character = String.fromCodePoint(content.codePointAt(offset)!);
      bytes.push(...Buffer.from(character, "utf8"));
      offset += character.length - 1;
      continue;
    }
    const escaped = content[++offset];
    if (escaped === undefined) return "";
    const octal = /^([0-7]{1,3})/u.exec(content.slice(offset))?.[1];
    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8));
      offset += octal.length - 1;
    } else {
      bytes.push(gitEscapeBytes[escaped] ?? escaped.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}
