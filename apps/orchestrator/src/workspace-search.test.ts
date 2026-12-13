import { execFile } from "node:child_process";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "./test-paths.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { textFileExtensions, textFileNames } from "@joko/contracts";

import {
  canonicalRipgrepRelativePath,
  workspaceFileIndexArguments,
  workspaceTextSearchArguments,
  runWorkspaceFileIndex,
  streamWorkspaceTextSearch
} from "./workspace-search.js";
import { WorkspaceService } from "./workspace-service.js";
import { MULTILINGUAL_FIXTURES } from "./i18n/multilingual-fixtures.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function projectRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  await execFileAsync("git", ["init", "--quiet"], { cwd: root, windowsHide: true });
  return root;
}

describe("workspace ripgrep contracts", () => {
  it("uses fixed-string/index flags and the complete text whitelist", () => {
    expect(workspaceFileIndexArguments()).toEqual([
      "--files", "--hidden", "--no-messages", "--iglob", "!.git", "--iglob", "!**/.git/**", "--", "."
    ]);
    const insensitive = workspaceTextSearchArguments("[literal", false);
    expect(insensitive.slice(0, 3)).toEqual(["--json", "-F", "--hidden"]);
    expect(insensitive).toContain("--crlf");
    expect(insensitive.slice(-4)).toEqual(["-i", "--", "[literal", "."]);
    expect(insensitive).not.toContain("--regexp");
    expect(insensitive.filter((value) => value === "--glob")).toHaveLength(textFileExtensions.length);
    expect(insensitive.filter((value) => value === "--iglob")).toHaveLength(textFileNames.length + 2);
    expect(workspaceTextSearchArguments("Needle", true)).not.toContain("-i");
  });

  it("indexes hidden files, honours Git ignores, caps at the requested boundary, and returns a stable fence", async () => {
    const root = await projectRoot("joko-file-index-");
    await writeFile(join(root, ".gitignore"), "ignored.txt\n", "utf8");
    await writeFile(join(root, "ignored.txt"), "ignored\n", "utf8");
    await writeFile(join(root, ".hidden.txt"), "hidden\n", "utf8");
    await writeFile(join(root, "visible.txt"), "visible\n", "utf8");

    const first = await runWorkspaceFileIndex({ executable: "rg", cwd: root });
    const second = await runWorkspaceFileIndex({ executable: "rg", cwd: root });
    expect(first.paths).toEqual(expect.arrayContaining([".gitignore", ".hidden.txt", "visible.txt"]));
    expect(first.paths).not.toContain("ignored.txt");
    expect(first.truncated).toBe(false);
    expect(new Set(second.paths)).toEqual(new Set(first.paths));
    expect(second.revision).toBe(first.revision);
    expect(second.truncated).toBe(first.truncated);

    const capped = await runWorkspaceFileIndex({ executable: "rg", cwd: root, cap: 2 });
    expect(capped.paths).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    expect(capped.revision).not.toBe(first.revision);
  });

  it("searches every matching line within the global cap and streams accurate terminal counts", async () => {
    const root = await projectRoot("joko-text-search-");
    await writeFile(join(root, ".gitignore"), "ignored.txt\n", "utf8");
    await writeFile(join(root, "ignored.txt"), "needle\n", "utf8");
    await writeFile(join(root, "binary.png"), "needle\n", "utf8");
    await writeFile(join(root, ".hidden.md"), "needle\n", "utf8");
    await writeFile(join(root, "few.txt"), "NEEDLE\nneedle\n", "utf8");
    await writeFile(join(root, "many.txt"), `${"needle\n".repeat(205)}`, "utf8");

    const events = [];
    for await (const event of streamWorkspaceTextSearch({
      executable: "rg",
      cwd: root,
      query: "needle",
      caseSensitive: false
    })) events.push(event);
    const matches = events.filter((event) => event.kind === "match");
    const end = events.at(-1);
    // Compose positive whitelist globs with --hidden. ripgrep treats those
    // explicit globs as authoritative and includes the otherwise ignored file.
    expect(matches).toHaveLength(209);
    expect(matches.some((event) => event.kind === "match" && event.match.data.path.text.includes("binary.png"))).toBe(false);
    expect(matches.some((event) => event.kind === "match" && event.match.data.path.text.includes("ignored.txt"))).toBe(true);
    expect(end).toMatchObject({ kind: "end", truncated: false, totalMatches: 209, totalFiles: 4 });
  });

  it("kills at the 1000-result global ceiling and honours cancellation", async () => {
    const root = await projectRoot("joko-search-cap-");
    for (let index = 0; index < 6; index += 1) {
      await writeFile(join(root, `${index}.txt`), "hit\n".repeat(205), "utf8");
    }
    const events = [];
    for await (const event of streamWorkspaceTextSearch({
      executable: "rg",
      cwd: root,
      query: "hit",
      caseSensitive: true
    })) events.push(event);
    expect(events.filter((event) => event.kind === "match")).toHaveLength(1_000);
    expect(events.at(-1)).toMatchObject({ kind: "end", truncated: true, totalMatches: 1_000 });

    const inFlightAbort = new AbortController();
    const iterator = streamWorkspaceTextSearch({
      executable: "rg",
      cwd: root,
      query: "hit",
      caseSensitive: true,
      signal: inFlightAbort.signal
    })[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: { kind: "match" } });
    inFlightAbort.abort();
    await expect(iterator.next()).rejects.toMatchObject({ name: "AbortError" });

    const aborted = new AbortController();
    aborted.abort();
    await expect(runWorkspaceFileIndex({ executable: "rg", cwd: root, signal: aborted.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("WorkspaceService search/index projection", () => {
  it("finds a hidden project directory through paged search and keeps ignore exclusions", async () => {
    const root = await projectRoot("joko-search-hidden-page-");
    await mkdir(join(root, ".notes"));
    await writeFile(join(root, ".notes", "report.txt"), "literal hidden search phrase\n");
    await writeFile(join(root, ".notes", "ignored.txt"), "literal hidden search phrase\n");
    await writeFile(join(root, ".gitignore"), ".notes/ignored.txt\n");
    await writeFile(join(root, ".git", "fixture.txt"), "literal hidden search phrase\n");
    const service = new WorkspaceService();
    await service.register({ id: "project", root, displayName: "Project", trusted: true });

    await expect(service.searchPage("project", "hidden search phrase", { maximumResults: 500 })).resolves.toMatchObject({
      matches: [{ path: ".notes/report.txt", line: 1, revision: expect.stringMatching(/^sha256:/u) }],
      totalResults: 1, totalFiles: 1, truncated: false
    });
    const index = await service.listFiles("project");
    expect(index.paths).toContain(".notes/report.txt");
    expect(index.paths.some(path => path.startsWith(".git/"))).toBe(false);
    const streamed: string[] = [];
    for await (const event of service.searchStream("project", "hidden search phrase", false)) {
      if (event.kind === "match") streamed.push(event.match.path);
    }
    expect(streamed).toContain(".notes/report.txt");
    expect(streamed.some(path => path.startsWith(".git/"))).toBe(false);
  });

  it("rejects indexing and searching after the registered project directory is moved", async () => {
    const root = await projectRoot("joko-workspace-moved-");
    const moved = `${root}-moved`;
    const service = new WorkspaceService();
    await service.register({ id: "project", root, displayName: "Project", trusted: true });
    await rename(root, moved);
    try {
      await expect(service.listFiles("project")).rejects.toThrow("workspace root changed");
      await expect(service.searchPage("project", "notes")).rejects.toMatchObject({ kind: "result_changed" });
      await expect(service.searchStream("project", "notes", false).next()).resolves.toMatchObject({ value: { kind: "error" } });
    } finally { await rename(moved, root); }
  });

  it.each([
    { query: "^", ending: "LF", lineEnding: "\n" },
    { query: "$", ending: "LF", lineEnding: "\n" },
    { query: "^", ending: "CRLF", lineEnding: "\r\n" },
    { query: "$", ending: "CRLF", lineEnding: "\r\n" }
  ])("keeps legal zero-width $query regex ranges on UTF-8 boundaries with $ending", async ({ query, lineEnding }) => {
    const root = await projectRoot("joko-search-anchor-"), text = "先🐾abc";
    await writeFile(join(root, "README.md"), `${text}${lineEnding}${text}${lineEnding}`, "utf8");
    const service = new WorkspaceService();
    await service.register({ id: "project", root, displayName: "Project", trusted: true });
    const result = await service.searchPage("project", query, { regularExpression: true });
    const byte = query === "^" ? 0 : Buffer.byteLength(text), column = query === "^" ? 1 : text.length + 1;
    expect(result).toMatchObject({ totalResults: 2, totalFiles: 1, truncated: false, matches: [1, 2].map(line => {
      const absoluteByte = (line - 1) * Buffer.byteLength(text + lineEnding) + byte;
      return { path: "README.md", line, preview: text, column, endColumn: column,
        startByte: absoluteByte, endByte: absoluteByte, submatches: [{ startByte: byte, endByte: byte }] };
    }) });
  });

  it.each([
    { ending: "LF", lineEnding: "\n" },
    { ending: "CRLF", lineEnding: "\r\n" }
  ])("adds canonical ranges and per-file content revisions to streamed $ending matches", async ({ lineEnding }) => {
    const root = await projectRoot("joko-search-service-");
    await writeFile(join(root, "README.md"), `prefix [literal tail${lineEnding}${MULTILINGUAL_FIXTURES.searchLine}${lineEnding}`, "utf8");
    const service = new WorkspaceService();
    await service.register({ id: "project", root, displayName: "Project", trusted: true });

    const index = await service.listFiles("project");
    expect(index).toMatchObject({ paths: expect.arrayContaining(["README.md"]), truncated: false });
    expect(index.revision).toMatch(/^sha256:[0-9a-f]{64}$/u);

    const events = [];
    for await (const event of service.searchStream("project", "[literal", true)) events.push(event);
    expect(events[0]).toMatchObject({
      kind: "match",
      match: {
        path: "README.md",
        line: 1,
        column: 8,
        endColumn: 16,
        preview: "prefix [literal tail"
      }
    });
    if (events[0]?.kind === "match") expect(events[0].match.revision).toMatch(/^sha256:/u);
    expect(events.at(-1)).toMatchObject({ kind: "end", truncated: false, totalResults: 1, totalFiles: 1 });

    const unicodeEvents = [];
    for await (const event of service.searchStream("project", "🐾", true)) unicodeEvents.push(event);
    expect(unicodeEvents[0]).toMatchObject({
      kind: "match",
      match: {
        path: "README.md",
        line: 2,
        column: 2,
        endColumn: 4,
        startByte: Buffer.byteLength(`prefix [literal tail${lineEnding}`) + 3,
        endByte: Buffer.byteLength(`prefix [literal tail${lineEnding}`) + 7,
        preview: MULTILINGUAL_FIXTURES.searchLine,
        submatches: [
          { startByte: 3, endByte: 7 },
          { startByte: 10, endByte: 14 }
        ]
      }
    });
  });

  it("retains carriage-return content before the final CRLF in streamed previews", async () => {
    const root = await projectRoot("joko-search-cr-content-");
    await writeFile(join(root, "README.md"), "先🐾\r\r\n", "utf8");
    const service = new WorkspaceService();
    await service.register({ id: "project", root, displayName: "Project", trusted: true });
    const events = [];
    for await (const event of service.searchStream("project", "🐾", true)) events.push(event);
    expect(events[0]).toMatchObject({ kind: "match", match: {
      preview: "先🐾\r", column: 2, endColumn: 4, startByte: 3, endByte: 7,
      submatches: [{ startByte: 3, endByte: 7 }]
    } });
    expect(events.at(-1)).toMatchObject({ kind: "end", truncated: false, totalResults: 1 });
  });

  it("preserves literal backslashes in POSIX ripgrep paths while normalizing Windows paths", () => {
    expect(canonicalRipgrepRelativePath("./\\qa-backslash/notes.md", "linux")).toBe("\\qa-backslash/notes.md");
    expect(canonicalRipgrepRelativePath(".\\src\\notes.md", "win32")).toBe("src/notes.md");
  });
});
