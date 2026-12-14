import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { redactSecrets, type AdapterContext } from "@joko/core";
import { ACP_ENGINE_KIND } from "./extension-acp-adapter.js";
import { isShareCredentialPath, textSpellsOutSecret } from "./hosted-agent-credentials.js";
import { mapSourceInstructionImports, sanitizeHostedPermissionSettings, type HostedProjectFile, type SourceProjectFilesOptions } from "./hosted-agent-project-files.js";

const ANCESTOR_FILES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md"];
const MAX_FILES = 512, MAX_FILE_BYTES = 512 * 1024, MAX_TOTAL_BYTES = 4 * 1024 * 1024;
type InstructionScope = "workspace" | "ancestor" | "personal";
interface Instruction { readonly local: string; readonly wire: string; readonly hops: number; readonly content: string; readonly scope: InstructionScope }

/** Read the task computer's guidance only. Native credentials, executable
 * settings and the model computer's HOME never participate in this snapshot. */
export async function snapshotSourceInstructions(context: AdapterContext, input: {
  readonly files: readonly HostedProjectFile[]; readonly nativeKind: string; readonly assertCurrent: () => void;
  readonly home?: string; readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly resourceAllowed?: SourceProjectFilesOptions["resourceAllowed"];
}): Promise<readonly HostedProjectFile[]> {
  const guard = () => { context.signal.throwIfAborted(); input.assertCurrent(); };
  guard(); if (!context.target.trusted || context.target.remoteWorkspace || context.hostedExecution) throw new Error("Source guidance requires its trusted task computer.");
  const root = await realpath(context.target.workspaceRoot);
  const homePath = path.resolve(input.home ?? homedir()), home = await realpath(homePath).catch(() => homePath);
  const env = input.environment ?? process.env;
  const out = input.files.map(file => ({ ...file })), queue: Instruction[] = [], seen = new Map<string, string>();
  let count = out.length, total = out.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0);
  const configPath = input.nativeKind === "codex" ? absoluteConfig(env["CODEX_HOME"], path.join(home, ".codex"))
    : absoluteConfig(env["CLAUDE_CONFIG_DIR"], path.join(home, ".claude"));
  const config = await realpath(configPath).catch(() => configPath);
  guard();
  const ancestors: string[] = [], insideHome = within(root, home);
  let ancestor = root;
  for (let up = 1; up <= 24; up++) {
    const parent = path.dirname(ancestor);
    if (path.dirname(parent) === parent || insideHome && !within(parent, home)) break;
    ancestors.push(parent); ancestor = parent;
  }
  const insideScope = (file: string, scope: Exclude<InstructionScope, "ancestor">) => scope === "personal"
    ? within(file, config) : within(file, root) && !within(file, config);
  const credentialPath = (file: string, scope: InstructionScope) => {
    // An instruction may import a plain text note beside personal CLAUDE.md.
    // Keep all executable/credential configuration excluded, including links.
    const relative = path.relative(config, file);
    if (scope === "personal" && /^(?:projects|session-env|sessions|debug|todos|backups)(?:[\\/]|$)/iu.test(relative)) return true;
    return scope === "personal" && input.nativeKind === "claude-agent-sdk-stdio" && /\.(?:md|markdown|txt)$/iu.test(file)
      ? isShareCredentialPath(path.join(path.parse(file).root, relative)) : isShareCredentialPath(file);
  };
  const read = async (local: string, scope: InstructionScope, permissionsOnly = false): Promise<string | undefined> => {
    guard(); if (count >= MAX_FILES || !permissionsOnly && credentialPath(local, scope)) return;
    try {
      const actual = await realpath(local); guard();
      if (scope === "ancestor" ? pathKey(actual) !== pathKey(local) : !insideScope(actual, scope)) return;
      if (permissionsOnly ? pathKey(actual) !== pathKey(path.join(config, "settings.json")) : credentialPath(actual, scope)) return;
      const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const before = await file.stat({ bigint: true }); guard();
        if (!before.isFile() || before.size > BigInt(MAX_FILE_BYTES) || total + Number(before.size) > MAX_TOTAL_BYTES) return;
        const bytes = Buffer.alloc(Number(before.size) + 1); let length = 0;
        while (length < bytes.length) { const part = await file.read(bytes, length, bytes.length - length, length); guard(); if (!part.bytesRead) break; length += part.bytesRead; }
        const after = await file.stat({ bigint: true }), current = await lstat(actual, { bigint: true }); guard();
        if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
          || current.dev !== after.dev || current.ino !== after.ino || current.mtimeNs !== after.mtimeNs || current.size !== after.size
          || BigInt(length) !== after.size || await realpath(local) !== actual) return;
        const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
        const content = permissionsOnly ? sanitizeHostedPermissionSettings(decoded) : decoded;
        if (content === undefined) return;
        if (content.includes("\0") || textSpellsOutSecret(content) || redactSecrets(content) !== content) return;
        guard(); count++; total += length; return content;
      } finally { await file.close(); }
    } catch { guard(); return; }
  };
  const add = async (local: string, scope: InstructionScope, hops: number, nonBlank = false): Promise<string | undefined> => {
    if (scope !== "ancestor" && !insideScope(local, scope)) return;
    const key = pathKey(local), prior = seen.get(key); if (prior) return prior;
    const content = await read(local, scope);
    if (content === undefined || nonBlank && !content.trim()) return;
    const wire = `.claude/rules/source-context/${createHash("sha256").update(key).digest("hex")}.md`;
    seen.set(key, wire); out.push({ path: wire, content }); queue.push({ local, wire, hops, content, scope }); return wire;
  };
  for (const file of out) if (isInstruction(file.path)) {
    const local = path.join(root, ...file.path.split("/")); seen.set(pathKey(local), file.path); queue.push({ local, wire: file.path, hops: 0, content: file.content, scope: "workspace" });
  }
  // Ancestors precede the current project in their explicit source labels;
  // no file is written outside the Host's private ownership manifest.
  if (["pi", "claude-agent-sdk-stdio", ACP_ENGINE_KIND].includes(input.nativeKind)) for (const parent of ancestors.slice().reverse()) {
    for (const name of ANCESTOR_FILES) await add(path.join(parent, name), "ancestor", 0);
  }
  if (input.nativeKind === ACP_ENGINE_KIND) {
    const hasGitMarker = async (dir: string): Promise<boolean> => {
      try { await access(path.join(dir, ".git")); return true; } catch { return false; }
    };
    const safeSegment = (value: string): boolean =>
      !!value && value !== "." && value !== ".." && !value.startsWith(".") && !/\.bak\.\d+$/u.test(value)
      && !/[\\/<>:"|?*\x00-\x1f]/u.test(value) && !/[. ]$/u.test(value)
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(value);
    if (!(await hasGitMarker(root))) {
      for (let depth = 0; depth < Math.min(8, ancestors.length) && count < MAX_FILES; depth += 1) {
        const parent = ancestors[depth]!;
        if (pathKey(parent) === pathKey(home)) break;
        const skillsDir = path.join(parent, ".agents", "skills");
        let entries: Awaited<ReturnType<typeof opendir>> | undefined;
        try {
          const realSkillsDir = await realpath(skillsDir); guard();
          if (within(realSkillsDir, parent)) {
            const prefix = `ancestor-${createHash("sha256").update(pathKey(parent)).digest("hex").slice(0, 12)}`;
            entries = await opendir(skillsDir);
            for await (const entry of entries) {
              guard(); if (count >= MAX_FILES) break;
              if (!safeSegment(entry.name)) continue;
              const entryPath = path.join(skillsDir, entry.name);
              const candidateFile = entry.isFile() && /\.md$/iu.test(entry.name)
                ? { local: entryPath, wire: `.agents/skills/${prefix}/${entry.name}` }
                : entry.isDirectory()
                  ? { local: path.join(entryPath, "SKILL.md"), wire: `.agents/skills/${prefix}/${entry.name}/SKILL.md` }
                  : undefined;
              if (!candidateFile) continue;
              const actualFile = await realpath(candidateFile.local).catch(() => undefined);
              if (!actualFile || !within(actualFile, realSkillsDir)) continue;
              if (input.resourceAllowed && !await input.resourceAllowed({
                relativePath: candidateFile.wire, absolutePath: candidateFile.local, realPath: actualFile
              }, context)) continue;
              const content = await read(candidateFile.local, "ancestor");
              if (content !== undefined && !seen.has(pathKey(candidateFile.local))) {
                seen.set(pathKey(candidateFile.local), candidateFile.wire);
                out.push({ path: candidateFile.wire, content });
              }
            }
          }
        } catch { guard(); } finally { await entries?.close().catch(() => undefined); }
        if (await hasGitMarker(parent)) break;
      }
    }
  }
  if (input.nativeKind === "codex") {
    for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
      if (await add(path.join(config, name), "personal", 0, true)) break;
    }
  } else if (input.nativeKind === "claude-agent-sdk-stdio") {
    await add(path.join(config, "CLAUDE.md"), "personal", 0);
    let visited = 0;
    const projectRules = new Set(out.filter(file => file.path.startsWith(".claude/rules/")).map(file => pathKey(file.path)));
    const scanRules = async (relative: string, depth: number, ancestors: ReadonlySet<string>): Promise<void> => {
      guard(); if (depth > 6 || visited >= 4096 || count >= MAX_FILES) return;
      const directory = path.join(config, "rules", relative); let entries: Awaited<ReturnType<typeof opendir>> | undefined;
      try {
        const actual = await realpath(directory); guard();
        if (!within(actual, config) || ancestors.has(pathKey(actual))) return;
        const next = new Set(ancestors).add(pathKey(actual)); entries = await opendir(directory);
        for await (const entry of entries) {
          guard(); if (++visited > 4096 || count >= MAX_FILES) break;
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          const child = path.join(relative, entry.name), local = path.join(directory, entry.name);
          const linked = entry.isSymbolicLink() ? await realpath(local).then(async actual => within(actual, config) ? lstat(actual) : undefined).catch(() => undefined) : undefined;
          if (entry.isDirectory() || linked?.isDirectory()) await scanRules(child, depth + 1, next);
          else if ((entry.isFile() || linked?.isFile()) && /\.(?:md|markdown)$/iu.test(entry.name) && !projectRules.has(pathKey(`.claude/rules/${child.split(path.sep).join("/")}`))) {
            await add(local, "personal", 0);
          }
        }
        entries = undefined;
      } catch { guard(); } finally { await entries?.close().catch(() => undefined); }
    };
    await scanRules("", 0, new Set());
    const personalSettings = await read(path.join(config, "settings.json"), "personal", true);
    if (personalSettings !== undefined) {
      const local = out.find(file => file.path === ".claude/settings.local.json");
      const personal = JSON.parse(personalSettings) as { permissions: Record<string, string[]> };
      const project = local ? JSON.parse(local.content) as typeof personal : undefined;
      const permissions: Record<string, string[]> = {};
      for (const name of ["allow", "deny", "ask"]) {
        const rules = [...new Set([...(project?.permissions[name] ?? []), ...(personal.permissions[name] ?? [])])];
        if (rules.length) permissions[name] = rules;
      }
      const merged = JSON.stringify({ permissions }, null, 2);
      total += Buffer.byteLength(merged) - (local ? Buffer.byteLength(local.content) : 0);
      if (Buffer.byteLength(merged) > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) throw new Error("Source personal permissions exceed their limit.");
      if (local) local.content = merged; else out.push({ path: ".claude/settings.local.json", content: merged });
    }
  }
  for (let index = 0; index < queue.length; index++) {
    const instruction = queue[index]!, replacements = new Map<string, string>();
    if (input.nativeKind === "claude-agent-sdk-stdio" && instruction.hops < 5) {
      const localDirectory = path.dirname(instruction.local);
      const scope = instruction.scope === "personal" ? "personal" : "workspace";
      const tokens = new Set<string>(); mapSourceInstructionImports(instruction.content, token => { tokens.add(token); return `@${token}`; });
      for (const token of tokens) {
        const trimmed = token.replace(/[.,;:!?]+$/u, "");
        for (const candidate of trimmed && trimmed !== token ? [token, trimmed] : [token]) {
          const expanded = candidate.startsWith("~/") || candidate.startsWith("~\\") ? path.join(home, candidate.slice(2)) : candidate;
          const local = path.resolve(localDirectory, expanded);
          const wire = await add(local, scope, instruction.hops + 1);
          if (!wire) continue;
          const relative = path.posix.relative(path.posix.dirname(instruction.wire), wire);
          replacements.set(token, `${relative}${token.slice(candidate.length)}`);
          break;
        }
      }
    }
    const content = mapSourceInstructionImports(instruction.content, token => replacements.has(token) ? `@${replacements.get(token)!}` : `\`@${token}\``);
    const target = out.find(file => file.path === instruction.wire)!;
    target.content = instruction.wire.startsWith(".claude/rules/source-context/")
      ? `Source instruction file: ${JSON.stringify(instruction.local)}\n\n${content}` : content;
  }
  const added = out.filter(file => !input.files.some(original => original.path === file.path));
  const personal = new Set(queue.filter(file => file.scope === "personal").map(file => file.wire));
  guard(); return [...added.filter(file => personal.has(file.path)), ...added.filter(file => !personal.has(file.path)),
    ...out.filter(file => input.files.some(original => original.path === file.path))];
}
function isInstruction(file: string): boolean {
  return ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "AGENTS.md", "AGENTS.override.md"].includes(file) || file.startsWith(".claude/rules/") && /\.md$/iu.test(file);
}
function absoluteConfig(value: string | undefined, fallback: string): string { return value && path.isAbsolute(value) ? path.resolve(value) : fallback; }
function pathKey(value: string): string { const resolved = path.resolve(value); return process.platform === "win32" ? resolved.toLowerCase() : resolved; }
function within(child: string, parent: string): boolean { const value = path.relative(parent, child); return !value || value !== ".." && !value.startsWith(`..${path.sep}`) && !path.isAbsolute(value); }
