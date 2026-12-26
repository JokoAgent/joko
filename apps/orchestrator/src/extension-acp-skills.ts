import { access, lstat, open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PromptInput } from "@joko/core";

export interface AcpBriefingSkill {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  readonly path: string;
  /** Resolved while checking containment. Never sent to the engine as a second path. */
  readonly resolvedFile?: string;
  readonly scope: "user" | "repo";
  readonly managed?: boolean;
}

export const EXCLUDED_SKILL_NAME = "cua-driver";
const WORKSPACE_SKILL_DIRS = [".agents/skills", ".pi/skills", ".claude/skills", ".codex/skills"] as const;
const SKILL_ENTRY_FILES = ["SKILL.md", "skill.md"] as const;

export function defaultAcpGlobalSkillDirs(extraDirs: readonly string[] = []): readonly string[] {
  const home = homedir();
  const candidates = [
    ...extraDirs,
    path.join(home, ".agents", "skills"),
    path.join(home, ".pi", "agent", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, ".codex", "skills")
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of candidates) {
    if (!dir) continue;
    const normalized = path.resolve(dir);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

function skillIdentity(skill: AcpBriefingSkill): string {
  const file = skill.resolvedFile ?? skill.path;
  const windows = /^(?:[a-z]:[\\/]|\\\\)/iu.test(file);
  const paths = windows ? path.win32 : path.posix;
  const normalized = paths.normalize(file);
  const id = paths.basename(normalized).toLowerCase() === "skill.md" ? paths.dirname(normalized) : normalized;
  return windows ? id.toLowerCase() : id;
}

export function mergeAcpBriefingSkills(
  managed: readonly AcpBriefingSkill[],
  discovered: readonly AcpBriefingSkill[]
): readonly AcpBriefingSkill[] {
  const seen = new Set<string>();
  const entries = new Map<string, number>();
  const out: AcpBriefingSkill[] = [];
  for (const skill of [...managed, ...discovered]) {
    const key = skill.name.trim().toLowerCase();
    if (!key || !skill.path.trim() || key === EXCLUDED_SKILL_NAME) continue;
    const identity = skillIdentity(skill);
    const index = entries.get(identity);
    if (index !== undefined) {
      const primary = out[index]!;
      const aliases = [...(primary.aliases ?? [])];
      for (const name of [skill.name, ...(skill.aliases ?? [])]) {
        const folded = name.trim().toLowerCase();
        if (folded && folded !== EXCLUDED_SKILL_NAME && !seen.has(folded)
          && !aliases.some(alias => alias.toLowerCase() === folded)) aliases.push(name);
      }
      if (aliases.length) out[index] = { ...primary, aliases };
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    entries.set(identity, out.length);
    out.push(skill);
  }
  return out;
}

export function hostedManagedSkillDirs(
  contextFiles: readonly { readonly path: string }[] | undefined,
  workspaceRoot: string
): readonly string[] {
  if (!contextFiles || contextFiles.length === 0 || !workspaceRoot) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of contextFiles) {
    const rawRel = path.isAbsolute(file.path) ? path.relative(workspaceRoot, file.path) : file.path;
    const rel = normalizeRelativeDir(rawRel);
    const match = /^(\.agents\/skills\/approved-[^/]+)\/(?:SKILL|skill)\.md$/u.exec(rel);
    if (!match?.[1]) continue;
    if (!seen.has(match[1])) {
      seen.add(match[1]);
      out.push(match[1]);
    }
  }
  return out;
}
const MAX_FRONTMATTER_READ_BYTES = 64 * 1024;
const MAX_SKILL_FILE_BYTES = 512 * 1024;
const MAX_SCANNED_SKILL_ENTRIES = 256;
const SKILL_LIST_MAX_ITEMS = 120;
const SKILL_DESCRIPTION_MAX_CHARS = 600;
const SKILL_LIST_CHAR_BUDGET = 24_000;
const PRUNED_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "target", ".next", ".turbo", "vendor", "__pycache__", ".venv", "venv"
]);

const FRONTMATTER_BLOCK_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const LEADING_SLASH_RE = /^\s*\/([A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z][A-Za-z0-9_-]*)?)(?=\s|$)/;
const RUNTIME_PREFIX_RE = /^(?:skill|joko|cindy|(?:joko|cindy)-plugin-[^\s:/]+):(?=\S+$)/i;

function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function normalizeRelativeDir(dir: string): string {
  const normalized = dir.replace(/\\/g, "/");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "/") start += 1;
  while (end > start && normalized[end - 1] === "/") end -= 1;
  return normalized.slice(start, end);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function parseFrontmatterMetadata(raw: string): { readonly name?: string; readonly description?: string } {
  const match = FRONTMATTER_BLOCK_RE.exec(raw);
  if (!match) return {};
  const block = match[1] ?? "";
  let name: string | undefined;
  let description: string | undefined;
  for (const line of block.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let val = line.slice(colon + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (!val) continue;
    if (key === "name" && name === undefined) name = val;
    else if (key === "description" && description === undefined) description = val;
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description })
  };
}

async function isSymlinkPath(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function readContainedPrefixUtf8(candidatePath: string, realRoot: string) {
  let realFile: string;
  try {
    realFile = await realpath(candidatePath);
  } catch {
    return null;
  }
  if (!isInsideRoot(realFile, realRoot)) return null;
  const handle = await open(realFile, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) return null;
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_FRONTMATTER_READ_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { raw: buffer.subarray(0, bytesRead).toString("utf8"), resolvedFile: realFile };
  } finally {
    await handle.close();
  }
}

async function readSkillEntry(
  absDir: string,
  entryName: string,
  isDir: boolean,
  realRoot: string
) {
  const candidates = isDir
    ? SKILL_ENTRY_FILES.map(file => path.join(absDir, entryName, file))
    : [path.join(absDir, entryName)];
  for (const mdPath of candidates) {
    try {
      const entry = await readContainedPrefixUtf8(mdPath, realRoot);
      if (entry?.raw) return { mdPath, ...entry };
    } catch {
      continue;
    }
  }
  return null;
}

export async function listAcpWorkspaceSkills(
  workspaceRoot: string,
  options?: {
    readonly managedSkillDirs?: readonly string[];
    readonly hosted?: boolean;
    readonly globalSkillDirs?: readonly string[];
    readonly includeAncestors?: boolean;
    readonly ancestorStopRoot?: string;
  }
): Promise<readonly AcpBriefingSkill[]> {
  if (!workspaceRoot) return [];
  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = await realpath(workspaceRoot);
  } catch {
    return [];
  }

  const managedSet = new Set((options?.managedSkillDirs ?? []).map(normalizeRelativeDir).filter(Boolean));
  const managedSkills: AcpBriefingSkill[] = [];
  const customSkills: AcpBriefingSkill[] = [];
  let scanned = 0;

  const scanRoot = async (
    baseRoot: string,
    realBaseRoot: string,
    relDirs: readonly string[],
    defaultScope: "user" | "repo"
  ): Promise<void> => {
    const pushSkill = (
      relEntryDir: string,
      fallbackName: string,
      loaded: NonNullable<Awaited<ReturnType<typeof readSkillEntry>>>
    ): void => {
      if (!fallbackName || fallbackName.toLowerCase() === EXCLUDED_SKILL_NAME) return;
      const meta = parseFrontmatterMetadata(loaded.raw);
      const fmName = meta.name?.trim() ?? "";
      if (fmName.toLowerCase() === EXCLUDED_SKILL_NAME) return;
      const managed = baseRoot === workspaceRoot && managedSet.has(normalizeRelativeDir(relEntryDir));
      const name = !managed && options?.hosted ? fallbackName : fmName || fallbackName;
      const key = name.toLowerCase();
      if (!key || key === EXCLUDED_SKILL_NAME) return;
      const target = managed ? managedSkills : customSkills;
      target.push({
        name,
        ...(!managed && name !== fallbackName ? { aliases: [fallbackName] } : {}),
        ...(meta.description ? { description: oneLine(meta.description) } : {}),
        path: loaded.mdPath,
        resolvedFile: loaded.resolvedFile,
        scope: managed ? "user" : defaultScope,
        ...(managed ? { managed: true } : {})
      });
    };

    for (const relDir of relDirs) {
      if (scanned >= MAX_SCANNED_SKILL_ENTRIES) break;
      const absDir = relDir ? path.join(baseRoot, ...relDir.split("/")) : baseRoot;
      let entries: import("node:fs").Dirent[];
      try {
        if (!isInsideRoot(await realpath(absDir), realBaseRoot)) continue;
        entries = await readdir(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (scanned >= MAX_SCANNED_SKILL_ENTRIES) break;
        if (entry.name.startsWith(".") || /\.bak\.\d+$/u.test(entry.name)) continue;

        const isMdFile = entry.isFile() && /\.md$/iu.test(entry.name);
        if (isMdFile) {
          const fallbackName = entry.name.replace(/\.md$/iu, "");
          if (!fallbackName || fallbackName.toLowerCase() === EXCLUDED_SKILL_NAME) continue;
          scanned += 1;
          const loaded = await readSkillEntry(absDir, entry.name, false, realBaseRoot);
          if (loaded) pushSkill(relDir ? `${relDir}/${entry.name}` : entry.name, fallbackName, loaded);
          continue;
        }

        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        scanned += 1;
        const loaded = await readSkillEntry(absDir, entry.name, true, realBaseRoot);
        if (loaded) {
          pushSkill(relDir ? `${relDir}/${entry.name}` : entry.name, entry.name, loaded);
          continue;
        }

        const folder = path.join(absDir, entry.name);
        if (
          entry.isSymbolicLink()
          || !entry.isDirectory()
          || await isSymlinkPath(folder)
          || PRUNED_DIRS.has(entry.name)
        ) {
          continue;
        }

        let nestedEntries: import("node:fs").Dirent[];
        try {
          if (!isInsideRoot(await realpath(folder), realBaseRoot)) continue;
          nestedEntries = await readdir(folder, { withFileTypes: true });
        } catch {
          continue;
        }
        nestedEntries.sort((left, right) => left.name.localeCompare(right.name));
        for (const nested of nestedEntries) {
          if (scanned >= MAX_SCANNED_SKILL_ENTRIES) break;
          if (nested.name.startsWith(".") || /\.bak\.\d+$/u.test(nested.name)) continue;
          if (!nested.isDirectory() && !nested.isSymbolicLink()) continue;
          scanned += 1;
          const nestedLoaded = await readSkillEntry(folder, nested.name, true, realBaseRoot);
          if (nestedLoaded) {
            const relPrefix = relDir ? `${relDir}/${entry.name}/${nested.name}` : `${entry.name}/${nested.name}`;
            pushSkill(relPrefix, nested.name, nestedLoaded);
          }
        }
      }
    }
  };

  await scanRoot(workspaceRoot, realWorkspaceRoot, WORKSPACE_SKILL_DIRS, "repo");

  if (options?.includeAncestors === true) {
    let realHome: string | undefined;
    try { realHome = await realpath(homedir()); } catch { /* ignore */ }
    let realStopRoot: string | undefined;
    if (options.ancestorStopRoot) {
      try { realStopRoot = await realpath(options.ancestorStopRoot); } catch { /* ignore */ }
    }
    const hasGitMarker = async (dir: string): Promise<boolean> => {
      try { await access(path.join(dir, ".git")); return true; } catch { return false; }
    };
    if (!(await hasGitMarker(realWorkspaceRoot))) {
      let cursor = path.dirname(realWorkspaceRoot);
      for (let depth = 0; depth < 8 && scanned < MAX_SCANNED_SKILL_ENTRIES; depth += 1) {
        if (!cursor || cursor === path.dirname(cursor)) break;
        if (realHome !== undefined && cursor.toLowerCase() === realHome.toLowerCase()) break;
        if (realStopRoot !== undefined && !isInsideRoot(cursor, realStopRoot)) break;
        await scanRoot(cursor, cursor, [".agents/skills"], "repo");
        if (await hasGitMarker(cursor)) break;
        if (realStopRoot !== undefined && cursor.toLowerCase() === realStopRoot.toLowerCase()) break;
        cursor = path.dirname(cursor);
      }
    }
  }

  for (const globalDir of options?.globalSkillDirs ?? []) {
    if (scanned >= MAX_SCANNED_SKILL_ENTRIES) break;
    try {
      const realGlobal = await realpath(globalDir);
      await scanRoot(globalDir, realGlobal, [""], "user");
    } catch {
      continue;
    }
  }

  return mergeAcpBriefingSkills(managedSkills, customSkills);
}

export function formatAcpSkillBriefing(skills: readonly AcpBriefingSkill[]): string | undefined {
  if (skills.length === 0) return undefined;
  const header = [
    "<available_skills>",
    "Joko Skills available in this task. A Skill is a packaged set of instructions configured for a kind of task.",
    "When a request matches a Skill, read its SKILL.md with your file tools before starting and follow it.",
    "Read only the Skills that apply."
  ].join("\n");
  const rank = (s: AcpBriefingSkill) => s.managed ? 0 : s.scope === "repo" ? 1 : 2;
  const ordered = mergeAcpBriefingSkills([], [...skills].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)));
  const names = new Set(ordered.flatMap(s => [s.name, ...(s.aliases ?? [])]).map(name => name.trim().toLowerCase()));
  const lines: string[] = [];
  for (const skill of ordered.slice(0, SKILL_LIST_MAX_ITEMS)) {
    const description = skill.description
      ? ": " + oneLine(skill.description).slice(0, SKILL_DESCRIPTION_MAX_CHARS)
        .replace(/(^|[\s(\x60])\/([a-z][\w-]*(?::[a-z][\w-]*)?)(?=$|[\s,!?;)\x60]|\.(?!\w))/giu,
          (match: string, before: string, name: string) => name.includes(":") || names.has(name.toLowerCase()) ? before + name : match)
      : "";
    lines.push("- " + oneLine(skill.name) + " (" + JSON.stringify(skill.path) + ")" + description);
  }
  while (lines.length) {
    const omitted = ordered.length - lines.length;
    const notice = omitted ? ["Omitted " + omitted + " additional skill" + (omitted === 1 ? "" : "s") +
      " due to the list limit. Managed and project skills appear first."] : [];
    const result = [header, ...lines, ...notice, "</available_skills>"].join("\n");
    if (result.length <= SKILL_LIST_CHAR_BUDGET) return result;
    lines.pop();
  }
  return undefined;
}

export function findInvokedAcpSkill(
  text: string,
  skills: readonly AcpBriefingSkill[]
): { readonly skill: AcpBriefingSkill; readonly args: string } | undefined {
  const match = LEADING_SLASH_RE.exec(text);
  if (!match) return undefined;
  const invokedName = match[1]!;
  const end = match.index + match[0].length;
  const candidates = [invokedName];
  const prefix = RUNTIME_PREFIX_RE.exec(invokedName)?.[0];
  if (prefix) candidates.push(invokedName.slice(prefix.length));
  for (const candidate of candidates) {
    const wanted = candidate.toLowerCase();
    const skill = skills.find(item => item.path && item.name.trim().toLowerCase() === wanted);
    if (skill) return { skill, args: text.slice(end).trim() };
  }
  for (const candidate of candidates) {
    const wanted = candidate.toLowerCase();
    const skill = skills.find(item => item.path && item.aliases?.some(alias => alias.trim().toLowerCase() === wanted));
    if (skill) return { skill, args: text.slice(end).trim() };
  }
  return undefined;
}

async function readSkillBody(filePath: string): Promise<string | null> {
  const handle = await open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) return null;
    const raw = await handle.readFile("utf8");
    const body = raw.replace(FRONTMATTER_BLOCK_RE, "").trim();
    return body || null;
  } finally {
    await handle.close();
  }
}

export async function expandAcpSkillInvocation(
  text: string,
  skills: readonly AcpBriefingSkill[]
): Promise<string | null> {
  if (!text.trimStart().startsWith("/")) return null;
  const hit = findInvokedAcpSkill(text, skills);
  if (!hit) return null;
  try {
    if (hit.skill.resolvedFile && await realpath(hit.skill.path) !== hit.skill.resolvedFile) return null;
    const body = await readSkillBody(hit.skill.resolvedFile ?? hit.skill.path);
    if (!body) return null;
    const block = `<skill name="${hit.skill.name.trim()}" location="${hit.skill.path}">\nReferences are relative to ${path.dirname(hit.skill.path)}.\n\n${body}\n</skill>`;
    return hit.args ? `${block}\n\n${hit.args}` : block;
  } catch {
    return null;
  }
}

export function formatAcpMentionsContext(mentions: PromptInput["mentions"]): string | undefined {
  if (mentions.length === 0) return undefined;
  const lines = mentions.map(mention => {
    switch (mention.kind) {
      case "workspace_file": {
        const range = mention.lineRange
          ? ` (lines ${mention.lineRange.startLine}-${mention.lineRange.endLine})`
          : "";
        return `- File: ${mention.reference}${range}`;
      }
      case "workspace_directory":
        return `- Directory: ${mention.reference}`;
      case "resource":
        return `- Resource: ${mention.label} (${mention.reference})`;
      case "artifact":
        return `- Artifact: ${mention.label} (${mention.reference})`;
      case "session":
        return `- Referenced task: ${mention.label} (${mention.reference})`;
    }
  });
  return `<referenced_context>\n${lines.join("\n")}\n</referenced_context>`;
}
