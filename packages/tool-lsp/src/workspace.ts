import { createHash } from "node:crypto";
import {
  lstatSync,
  opendirSync,
  readFileSync,
  realpathSync,
  type Dirent,
  type Stats
} from "node:fs";
import { lstat, opendir, readFile, realpath } from "node:fs/promises";
import {
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep
} from "node:path";
import ts from "typescript";

import { LspToolError } from "./errors.js";
import {
  isGitIgnored,
  isHardExcludedDirectory,
  parseGitIgnore,
  type GitIgnoreRule
} from "./gitignore.js";
import { LspOperationControl } from "./operation.js";
import type { LspPosition, LspRange } from "./types.js";

export const MAXIMUM_LSP_FILE_BYTES = 10 * 1024 * 1024;
export const MAXIMUM_LSP_WORKSPACE_FILES = 100_000;
export const MAXIMUM_LSP_OUTPUT_CHARACTERS = 100_000;

const MAXIMUM_GITIGNORE_BYTES = 1024 * 1024;
const MAXIMUM_PUBLIC_PATH_CHARACTERS = 32_768;
const MAXIMUM_OBSERVED_MISSING_PATHS = 4_096;
const MAXIMUM_PROJECT_REFERENCES = 64;
const RACY_MTIME_WINDOW_MS = 100;
const SUPPORTED_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);

export interface TypeScriptWorkspaceOptions {
  readonly maximumFiles: number;
}

export interface ResolvedLspPosition {
  readonly fileName: string;
  readonly text: string;
  readonly offset: number;
}

interface FileFingerprint {
  readonly stamp: string;
  readonly mtimeMs: number;
  readonly hash?: string;
}

interface WorkspaceScan {
  readonly root: string;
  readonly files: readonly string[];
  readonly directories: readonly string[];
  readonly fileFingerprints: ReadonlyMap<string, FileFingerprint>;
  readonly startedAtMs: number;
}

interface ParsedProjectSelection {
  readonly files: readonly string[];
  readonly options: ts.CompilerOptions;
}

interface DirectoryWorkItem {
  readonly absolute: string;
  readonly relative: string;
  readonly inheritedRules: readonly GitIgnoreRule[];
}

export class TypeScriptWorkspace {
  readonly root: string;
  #files: readonly string[];
  #directories: readonly string[];
  #fileByKey: ReadonlyMap<string, string>;
  #fileFingerprints: Map<string, FileFingerprint>;
  #lastScanStartedAtMs: number;
  #scanGeneration = 0;
  #semanticCacheResetCount = 0;
  #activeConfigCache: { readonly configPath: string; readonly scanGeneration: number } | undefined;
  readonly #maximumFiles: number;
  readonly #host: GovernedLanguageServiceHost;
  readonly #service: ts.LanguageService;
  #disposed = false;

  private constructor(scan: WorkspaceScan, maximumFiles: number) {
    this.root = scan.root;
    this.#maximumFiles = maximumFiles;
    this.#files = scan.files;
    this.#directories = scan.directories;
    this.#fileByKey = new Map(scan.files.map((fileName) => [pathKey(fileName), fileName]));
    this.#fileFingerprints = new Map(scan.fileFingerprints);
    this.#lastScanStartedAtMs = scan.startedAtMs;
    this.#host = new GovernedLanguageServiceHost(scan, maximumFiles);
    this.#service = ts.createLanguageService(this.#host, ts.createDocumentRegistry());
  }

  static async create(
    workspaceRoot: string,
    options: TypeScriptWorkspaceOptions,
    control: LspOperationControl
  ): Promise<TypeScriptWorkspace> {
    const root = await validateWorkspaceRoot(workspaceRoot, control);
    const scan = await scanWorkspace(root, options.maximumFiles, control);
    return new TypeScriptWorkspace(scan, options.maximumFiles);
  }

  async refresh(control: LspOperationControl): Promise<void> {
    if (this.#disposed) throw new LspToolError("INTERNAL", "The LSP workspace has been disposed.");
    const root = await validateWorkspaceRoot(this.root, control);
    const scan = await scanWorkspace(root, this.#maximumFiles, control);
    control.check();
    if (this.#disposed) throw new LspToolError("INTERNAL", "The LSP workspace has been disposed.");

    const structureChanged = !sameStringList(this.#files, scan.files)
      || !sameStringList(this.#directories, scan.directories);
    const externalChanged = this.#host.hasExternalChanges(this.#lastScanStartedAtMs, scan.fileFingerprints, control);

    if (structureChanged || externalChanged) {
      this.#files = scan.files;
      this.#directories = scan.directories;
      this.#fileByKey = new Map(scan.files.map((fileName) => [pathKey(fileName), fileName]));
      this.#fileFingerprints = new Map(scan.fileFingerprints);
      this.#lastScanStartedAtMs = scan.startedAtMs;
      this.#scanGeneration += 1;
      this.#activeConfigCache = undefined;
      this.#host.refresh(scan);
      // Dependency manifests, config files, and failed module lookups are outside
      // the public index. Rebuild their semantic graph when structure or external inputs change.
      this.#semanticCacheResetCount += 1;
      this.#service.cleanupSemanticCache();
      return;
    }

    const changedSourceKeys: string[] = [];
    const nextFingerprints = new Map<string, FileFingerprint>();
    for (const fileName of scan.files) {
      control.check();
      const key = pathKey(fileName);
      const next = scan.fileFingerprints.get(key);
      const previous = this.#fileFingerprints.get(key);
      if (next === undefined || previous === undefined) {
        changedSourceKeys.push(key);
        if (next !== undefined) nextFingerprints.set(key, next);
        continue;
      }
      if (next.stamp !== previous.stamp) {
        changedSourceKeys.push(key);
        nextFingerprints.set(key, next);
        continue;
      }
      if (previous.mtimeMs >= this.#lastScanStartedAtMs - RACY_MTIME_WINDOW_MS) {
        const previousHash = previous.hash ?? this.#host.observedFileHash(key);
        const currentHash = safeHashFileSync(fileName, this.root, MAXIMUM_LSP_FILE_BYTES, control);
        if (currentHash === undefined || (previousHash !== undefined && currentHash !== previousHash)) {
          changedSourceKeys.push(key);
        }
        nextFingerprints.set(key, currentHash === undefined ? next : { ...next, hash: currentHash });
        continue;
      }
      nextFingerprints.set(key, previous.hash === undefined ? next : { ...next, hash: previous.hash });
    }

    this.#fileFingerprints = nextFingerprints;
    this.#lastScanStartedAtMs = scan.startedAtMs;
    if (changedSourceKeys.length > 0) {
      this.#scanGeneration += 1;
      this.#host.markFilesModified(changedSourceKeys);
    }
  }

  run<T>(control: LspOperationControl, operation: (service: ts.LanguageService) => T): T {
    if (this.#disposed) throw new LspToolError("INTERNAL", "The LSP workspace has been disposed.");
    control.check();
    return this.#host.run(control, () => {
      const result = operation(this.#service);
      control.check();
      return result;
    });
  }

  resolvePosition(
    file: string,
    line: number,
    column: number,
    control: LspOperationControl
  ): ResolvedLspPosition {
    const resolved = this.resolveFile(file, control);
    validateOneBasedCoordinate(line, "line");
    validateOneBasedCoordinate(column, "column");
    const starts = computeLineStarts(resolved.text);
    if (line > starts.length) {
      throw new LspToolError("POSITION_OUT_OF_RANGE", "The requested line is outside the file.", {
        field: "line",
        maximum: starts.length
      });
    }
    const lineStart = starts[line - 1] as number;
    const nextLineStart = starts[line];
    let contentEnd = nextLineStart ?? resolved.text.length;
    while (contentEnd > lineStart && (resolved.text[contentEnd - 1] === "\n" ||
      resolved.text[contentEnd - 1] === "\r" || resolved.text[contentEnd - 1] === "\u2028" ||
      resolved.text[contentEnd - 1] === "\u2029")) {
      contentEnd -= 1;
    }
    const maximumColumn = contentEnd - lineStart + 1;
    if (column > maximumColumn) {
      throw new LspToolError("POSITION_OUT_OF_RANGE", "The requested column is outside the line.", {
        field: "column",
        maximum: maximumColumn
      });
    }
    return Object.freeze({
      ...resolved,
      offset: lineStart + column - 1
    });
  }

  resolveFile(
    file: string,
    control: LspOperationControl
  ): { readonly fileName: string; readonly text: string } {
    control.check();
    const candidate = resolvePublicFilePath(this.root, file);
    const allowDependencySymlink = isInsideNodeModules(candidate, this.root);
    let info: Stats;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      if (isMissing(error)) throw new LspToolError("FILE_NOT_FOUND", "The requested source file does not exist.");
      throw new LspToolError("FILE_UNSAFE", "The requested source file could not be inspected safely.");
    }
    let canonical: string;
    if (!allowDependencySymlink) {
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new LspToolError("FILE_UNSAFE", "The requested source path must be an ordinary non-symlink file.");
      }
      if (info.size > MAXIMUM_LSP_FILE_BYTES) {
        throw new LspToolError("FILE_TOO_LARGE", "The requested source file exceeds the 10 MiB limit.", {
          maximumBytes: MAXIMUM_LSP_FILE_BYTES
        });
      }
      if (!isSupportedSourceFile(candidate)) {
        throw new LspToolError("UNSUPPORTED_FILE", "The requested file is not a supported TypeScript or JavaScript source file.");
      }
      canonical = checkedRealpathSync(candidate, this.root, "FILE_UNSAFE");
    } else {
      try {
        canonical = realpathSync(candidate);
      } catch (error) {
        if (isMissing(error)) throw new LspToolError("FILE_NOT_FOUND", "The requested source file does not exist.");
        throw new LspToolError("FILE_UNSAFE", "The requested source file contains an unsafe path alias.");
      }
      if (!isWithin(canonical, this.root)) {
        throw new LspToolError("FILE_UNSAFE", "The requested source file contains an unsafe path alias.");
      }
      let targetInfo: Stats;
      try {
        targetInfo = lstatSync(canonical);
      } catch (error) {
        if (isMissing(error)) throw new LspToolError("FILE_NOT_FOUND", "The requested source file does not exist.");
        throw new LspToolError("FILE_UNSAFE", "The requested source file could not be inspected safely.");
      }
      if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) {
        throw new LspToolError("FILE_UNSAFE", "The requested source path must resolve to an ordinary regular file.");
      }
      if (targetInfo.size > MAXIMUM_LSP_FILE_BYTES) {
        throw new LspToolError("FILE_TOO_LARGE", "The requested source file exceeds the 10 MiB limit.", {
          maximumBytes: MAXIMUM_LSP_FILE_BYTES
        });
      }
      if (!isSupportedSourceFile(canonical)) {
        throw new LspToolError("UNSUPPORTED_FILE", "The requested file is not a supported TypeScript or JavaScript source file.");
      }
    }
    const text = readTrustedRegularFileSync(canonical, this.root, MAXIMUM_LSP_FILE_BYTES, control);
    this.#host.recordObservedFile(canonical, text);
    return Object.freeze({ fileName: canonical, text });
  }

  indexedText(fileName: string, control: LspOperationControl): string | undefined {
    const indexed = this.#fileByKey.get(pathKey(resolve(fileName)));
    if (indexed === undefined) return undefined;
    try {
      return readTrustedRegularFileSync(indexed, this.root, MAXIMUM_LSP_FILE_BYTES, control);
    } catch {
      return undefined;
    }
  }

  publicPath(fileName: string): string | undefined {
    const indexed = this.#fileByKey.get(pathKey(resolve(fileName)));
    if (indexed === undefined) return undefined;
    const result = relative(this.root, indexed).replaceAll("\\", "/");
    return result === "" || result.startsWith("../") ? undefined : result;
  }

  files(): readonly string[] {
    return this.#files;
  }

  get projectVersion(): string {
    return this.#host.getProjectVersion();
  }

  get semanticCacheResetCount(): number {
    return this.#semanticCacheResetCount;
  }

  selectProject(anchorFile: string, control: LspOperationControl, includeUnconfiguredWorkspace = false): void {
    const anchor = this.resolveFile(anchorFile, control);
    let directory = dirname(anchor.fileName);
    let configPath: string | undefined;
    while (isWithin(directory, this.root)) {
      control.check();
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        const candidate = resolve(directory, name);
        try {
          const info = lstatSync(candidate);
          if (!info.isFile() || info.isSymbolicLink()) throw new LspToolError("FILE_UNSAFE", "The project configuration must be an ordinary file.");
          configPath = candidate;
          break;
        } catch (error) { if (!isMissing(error)) throw error; }
      }
      if (configPath !== undefined || samePath(directory, this.root)) break;
      directory = dirname(directory);
    }
    if (configPath === undefined) {
      this.#activeConfigCache = undefined;
      const files = includeUnconfiguredWorkspace
        ? [...this.#files, ...(this.#fileByKey.has(pathKey(anchor.fileName)) ? [] : [anchor.fileName])]
        : [anchor.fileName];
      this.#host.setProject(files);
      return;
    }
    if (
      this.#activeConfigCache !== undefined
      && this.#activeConfigCache.scanGeneration === this.#scanGeneration
      && samePath(this.#activeConfigCache.configPath, configPath)
      && this.#host.hasProjectFile(anchor.fileName)
    ) {
      return;
    }

    const selection = this.parseConfiguredProject(configPath, anchor.fileName, control, new Set());
    if (selection !== undefined) {
      this.#host.setProject(selection.files, selection.options);
      this.#activeConfigCache = { configPath, scanGeneration: this.#scanGeneration };
      return;
    }
    this.#activeConfigCache = undefined;
    this.#host.setProject([anchor.fileName]);
  }

  private parseConfiguredProject(
    configPath: string,
    anchorFileName: string,
    control: LspOperationControl,
    visited: Set<string>
  ): ParsedProjectSelection | undefined {
    const configKey = pathKey(configPath);
    if (visited.has(configKey) || visited.size >= MAXIMUM_PROJECT_REFERENCES) return undefined;
    visited.add(configKey);

    const readConfig = (path: string): string | undefined => {
      control.check();
      const resolved = resolve(path);
      if (!isWithin(resolved, this.root)) return undefined;
      if (isInsideNodeModules(resolved, this.root)) {
        const canonical = resolveTrustedFileSync(resolved, this.root, true, MAXIMUM_GITIGNORE_BYTES);
        if (canonical === undefined) {
          this.#host.recordObservedMissing(resolved);
          return undefined;
        }
        try {
          const content = readTrustedRegularFileSync(canonical, this.root, MAXIMUM_GITIGNORE_BYTES, control);
          this.#host.recordObservedFile(canonical, content);
          return content;
        } catch (error) {
          if (isMissing(error)) {
            this.#host.recordObservedMissing(resolved);
            return undefined;
          }
          throw error;
        }
      }
      try {
        const content = readTrustedRegularFileSync(resolved, this.root, MAXIMUM_GITIGNORE_BYTES, control);
        this.#host.recordObservedFile(resolved, content);
        return content;
      } catch (error) {
        if (isMissing(error)) {
          this.#host.recordObservedMissing(resolved);
          return undefined;
        }
        throw error;
      }
    };

    const text = readConfig(configPath);
    if (text === undefined) {
      if (visited.size === 1) throw new LspToolError("FILE_NOT_FOUND", "The project configuration disappeared.");
      return undefined;
    }
    const parsedText = ts.parseConfigFileTextToJson(configPath, text);
    if (parsedText.error !== undefined) {
      if (visited.size === 1) throw new LspToolError("INVALID_ARGUMENT", "The project configuration is invalid.");
      return undefined;
    }
    const parsed = ts.parseJsonConfigFileContent(parsedText.config, {
      useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
      readFile: readConfig,
      fileExists: (path) => isWithin(resolve(path), this.root) && readConfig(path) !== undefined,
      readDirectory: (root, extensions, _exclude, _include, depth) => {
        control.check();
        const resolvedRoot = resolve(root);
        if (!isWithin(resolvedRoot, this.root)) return [];
        const maximumDepth = depth ?? Number.POSITIVE_INFINITY;
        const candidates = this.#fileByKey.has(pathKey(anchorFileName))
          ? this.#files
          : [...this.#files, anchorFileName];
        return candidates.filter((fileName) => {
          if (!isWithin(fileName, resolvedRoot)) return false;
          const relativeName = relative(resolvedRoot, fileName);
          const fileDepth = relativeName === "" ? 0 : relativeName.split(sep).length - 1;
          return fileDepth <= maximumDepth
            && (extensions === undefined || extensions.some((extension) => fileName.endsWith(extension)));
        });
      }
    }, dirname(configPath), { noEmit: true }, configPath);

    const files = parsed.fileNames.filter((path) => this.#fileByKey.has(pathKey(path)) || samePath(path, anchorFileName));
    if (files.some((path) => samePath(path, anchorFileName))) {
      return { files, options: parsed.options };
    }

    for (const reference of parsed.projectReferences ?? []) {
      control.check();
      const referencedConfig = this.resolveReferencedConfigPath(reference.path);
      if (referencedConfig === undefined) continue;
      const nested = this.parseConfiguredProject(referencedConfig, anchorFileName, control, visited);
      if (nested !== undefined) return nested;
    }
    return undefined;
  }

  private resolveReferencedConfigPath(referencePath: string): string | undefined {
    const candidate = resolve(referencePath);
    if (!isWithin(candidate, this.root)) return undefined;
    try {
      const info = lstatSync(candidate);
      if (info.isSymbolicLink()) return undefined;
      if (info.isFile()) return candidate;
      if (info.isDirectory()) {
        const nested = resolve(candidate, "tsconfig.json");
        const nestedInfo = lstatSync(nested);
        if (nestedInfo.isFile() && !nestedInfo.isSymbolicLink() && isWithin(nested, this.root)) return nested;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  projectSymbols(service: ts.LanguageService, control: LspOperationControl, maximum: number): ts.NavigateToItem[] {
    const items: ts.NavigateToItem[] = [];
    for (const file of service.getProgram()?.getSourceFiles() ?? []) {
      control.check();
      if (!this.#fileByKey.has(pathKey(file.fileName))) continue;
      const tree = service.getNavigationTree(file.fileName);
      const stack = [...(tree.childItems ?? [])].reverse().map((item) => ({ item, container: "" }));
      while (stack.length > 0 && items.length < maximum) {
        const current = stack.pop()!;
        const span = current.item.nameSpan ?? current.item.spans[0];
        if (span !== undefined) items.push({ name: current.item.text, kind: current.item.kind,
          kindModifiers: current.item.kindModifiers, matchKind: "exact", isCaseSensitive: true,
          fileName: file.fileName, textSpan: span, containerName: current.container, containerKind: ts.ScriptElementKind.unknown });
        for (const item of [...(current.item.childItems ?? [])].reverse()) stack.push({ item, container: current.item.text });
      }
      if (items.length >= maximum) break;
    }
    return items;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#service.dispose();
  }
}

export function rangeFromTextSpan(
  text: string,
  span: ts.TextSpan,
  lineStarts: readonly number[] = computeLineStarts(text)
): LspRange | undefined {
  if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.length) ||
    span.start < 0 || span.length < 0 || span.start + span.length > text.length) return undefined;
  return Object.freeze({
    start: positionFromOffset(text, span.start, lineStarts),
    end: positionFromOffset(text, span.start + span.length, lineStarts)
  });
}

export function splitModifiers(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return Object.freeze([]);
  return Object.freeze(value.split(",").map((item) => item.trim()).filter((item) => item !== ""));
}

async function validateWorkspaceRoot(
  workspaceRoot: string,
  control: LspOperationControl
): Promise<string> {
  control.check();
  if (typeof workspaceRoot !== "string" || workspaceRoot.length < 1 ||
    workspaceRoot.length > MAXIMUM_PUBLIC_PATH_CHARACTERS || workspaceRoot.includes("\0") ||
    !isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot) {
    throw new LspToolError("INVALID_ARGUMENT", "workspaceRoot must be a normalized absolute path.", {
      field: "workspaceRoot"
    });
  }
  let before: Stats;
  try {
    before = await lstat(workspaceRoot);
  } catch (error) {
    if (isMissing(error)) throw new LspToolError("WORKSPACE_NOT_FOUND", "The workspace root does not exist.");
    throw new LspToolError("WORKSPACE_UNSAFE", "The workspace root could not be inspected safely.");
  }
  control.check();
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new LspToolError("WORKSPACE_UNSAFE", "The workspace root must be an ordinary non-symlink directory.");
  }
  let canonical: string;
  try {
    canonical = await realpath(workspaceRoot);
  } catch {
    throw new LspToolError("WORKSPACE_UNSAFE", "The workspace root could not be resolved safely.");
  }
  if (!samePath(canonical, workspaceRoot)) {
    throw new LspToolError("WORKSPACE_UNSAFE", "The workspace root must not contain path aliases or symlinks.");
  }
  const after = await lstat(workspaceRoot).catch(() => undefined);
  if (after === undefined || !after.isDirectory() || after.isSymbolicLink() || !sameFile(before, after)) {
    throw new LspToolError("WORKSPACE_UNSAFE", "The workspace root changed during validation.");
  }
  control.check();
  return canonical;
}

async function scanWorkspace(
  root: string,
  maximumFiles: number,
  control: LspOperationControl
): Promise<WorkspaceScan> {
  const startedAtMs = Date.now();
  const files: string[] = [];
  const directories: string[] = [root];
  const fileFingerprints = new Map<string, FileFingerprint>();
  const queue: DirectoryWorkItem[] = [{ absolute: root, relative: "", inheritedRules: await readRepositoryExcludes(root, control) }];
  let sourceFileCount = 0;
  let cursor = 0;
  while (cursor < queue.length) {
    control.check();
    const item = queue[cursor] as DirectoryWorkItem;
    cursor += 1;
    const localRules = await readIgnoreRules(resolve(item.absolute, ".gitignore"), item.relative, root, control);
    const rules = localRules.length === 0
      ? item.inheritedRules
      : Object.freeze([...item.inheritedRules, ...localRules]);
    for await (const entry of readWorkspaceDirectoryEntries(item.absolute, control)) {
      if (entry.name === ".gitignore") continue;
      const absolute = resolve(item.absolute, entry.name);
      if (!isWithin(absolute, root)) {
        throw new LspToolError("WORKSPACE_UNSAFE", "A workspace entry escaped its root.");
      }
      const relativePath = relative(root, absolute).replaceAll("\\", "/");
      let info: Stats;
      try {
        info = await lstat(absolute);
      } catch (error) {
        if (isMissing(error)) continue;
        throw new LspToolError("WORKSPACE_UNSAFE", "A workspace entry could not be inspected safely.");
      }
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (isHardExcludedDirectory(entry.name) || isGitIgnored(relativePath, true, rules)) continue;
        const canonical = await realpath(absolute).catch(() => undefined);
        if (canonical === undefined || !samePath(canonical, absolute) || !isWithin(canonical, root)) {
          throw new LspToolError("WORKSPACE_UNSAFE", "A workspace directory contains an unsafe path alias.");
        }
        directories.push(canonical);
        if (directories.length > maximumFiles) {
          throw new LspToolError("FILE_LIMIT_EXCEEDED", "The workspace directory count exceeds its safe limit.", {
            maximum: maximumFiles
          });
        }
        queue.push({ absolute: canonical, relative: relativePath, inheritedRules: rules });
        continue;
      }
      if (!info.isFile() || isGitIgnored(relativePath, false, rules) || !isSupportedSourceFile(absolute)) continue;
      sourceFileCount += 1;
      if (sourceFileCount > maximumFiles) {
        throw new LspToolError("FILE_LIMIT_EXCEEDED", "The workspace source-file count exceeds its safe limit.", {
          maximum: maximumFiles
        });
      }
      if (info.size > MAXIMUM_LSP_FILE_BYTES) continue;
      const canonical = await realpath(absolute).catch(() => undefined);
      if (canonical === undefined || !samePath(canonical, absolute) || !isWithin(canonical, root)) {
        throw new LspToolError("WORKSPACE_UNSAFE", "A workspace file contains an unsafe path alias.");
      }
      const after = await lstat(absolute).catch(() => undefined);
      if (after === undefined || !after.isFile() || after.isSymbolicLink() || !sameStableFile(info, after)) {
        throw new LspToolError("WORKSPACE_UNSAFE", "A workspace file changed during indexing.");
      }
      files.push(canonical);
      fileFingerprints.set(pathKey(canonical), fileFingerprint(after));
    }
  }
  files.sort(comparePaths);
  directories.sort(comparePaths);
  return Object.freeze({
    root,
    files: Object.freeze(files),
    directories: Object.freeze(directories),
    fileFingerprints,
    startedAtMs
  });
}

async function* readWorkspaceDirectoryEntries(
  path: string,
  control: LspOperationControl
): AsyncGenerator<Dirent> {
  try {
    const directory = await opendir(path);
    for await (const entry of directory) {
      control.check();
      yield entry;
    }
  } catch (error) {
    if (error instanceof LspToolError) throw error;
    throw new LspToolError("WORKSPACE_UNSAFE", "A workspace directory could not be read safely.");
  }
}

// Repository excludes precede every per-directory .gitignore. A worktree
// pointer or directory alias must never turn into access outside this root.
async function readRepositoryExcludes(root: string, control: LspOperationControl): Promise<readonly GitIgnoreRule[]> {
  const git = resolve(root, ".git");
  const info = resolve(git, "info");
  for (const directory of [git, info]) {
    control.check();
    const entry = await lstat(directory).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw new LspToolError("WORKSPACE_UNSAFE", "Repository exclusions could not be inspected safely.");
    });
    if (!entry || !entry.isDirectory() || entry.isSymbolicLink()) return [];
    const canonical = await realpath(directory).catch(() => undefined);
    if (!canonical || !samePath(canonical, directory) || !isWithin(canonical, root)) return [];
  }
  return readIgnoreRules(resolve(info, "exclude"), "", root, control);
}

async function readIgnoreRules(
  path: string,
  relativeDirectory: string,
  root: string,
  control: LspOperationControl
): Promise<readonly GitIgnoreRule[]> {
  let before: Stats;
  try {
    before = await lstat(path);
  } catch (error) {
    if (isMissing(error)) return Object.freeze([]);
    throw new LspToolError("WORKSPACE_UNSAFE", "A Git ignore file could not be inspected safely.");
  }
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAXIMUM_GITIGNORE_BYTES) {
    throw new LspToolError("WORKSPACE_UNSAFE", "A Git ignore entry is not a bounded ordinary file.");
  }
  const canonical = await realpath(path).catch(() => undefined);
  if (canonical === undefined || !samePath(canonical, path) || !isWithin(canonical, root)) {
    throw new LspToolError("WORKSPACE_UNSAFE", "A Git ignore file contains an unsafe path alias.");
  }
  const bytes = await readFile(path).catch(() => undefined);
  control.check();
  if (bytes === undefined || bytes.byteLength > MAXIMUM_GITIGNORE_BYTES) {
    throw new LspToolError("WORKSPACE_UNSAFE", "A Git ignore file could not be read within its size limit.");
  }
  const after = await lstat(path).catch(() => undefined);
  if (after === undefined || !after.isFile() || after.isSymbolicLink() || !sameStableFile(before, after)) {
    throw new LspToolError("WORKSPACE_UNSAFE", "A Git ignore file changed during indexing.");
  }
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new LspToolError("WORKSPACE_UNSAFE", "A Git ignore file is not valid UTF-8.");
  } finally {
    bytes.fill(0);
  }
  return parseGitIgnore(source, relativeDirectory);
}

class GovernedLanguageServiceHost implements ts.LanguageServiceHost {
  readonly #root: string;
  #files: readonly string[];
  readonly #maximumFiles: number;
  #semanticFiles: Set<string>;
  #semanticDirectories: Set<string>;
  #scannedDirectoryKeys: Set<string>;
  #observedFiles = new Map<string, { readonly path: string; readonly fingerprint: FileFingerprint }>();
  #observedDirectories = new Map<string, { readonly path: string; readonly stamp: string }>();
  #observedDirectoryListings = new Map<string, { readonly candidate: string; readonly canonical: string; readonly entries: readonly string[] }>();
  #observedMissing = new Set<string>();
  #observedMissingOverflow = false;
  #fileVersionBump = new Map<string, number>();
  #compilerOptions: ts.CompilerOptions;
  readonly #defaultCompilerOptions: ts.CompilerOptions;
  #projectFiles: readonly string[];
  #projectFileKeys: Set<string>;
  #compilerOptionsSignature: string;
  readonly #libraryRoot: string;
  #activeControl: LspOperationControl | undefined;
  #projectVersion = 0;

  constructor(scan: WorkspaceScan, maximumFiles: number) {
    this.#root = scan.root;
    this.#files = scan.files;
    this.#maximumFiles = maximumFiles;
    this.#semanticFiles = new Set(scan.files.map(pathKey));
    this.#semanticDirectories = new Set(scan.directories.map(pathKey));
    this.#scannedDirectoryKeys = new Set(scan.directories.map(pathKey));
    this.#compilerOptions = Object.freeze({
      allowJs: true,
      allowNonTsExtensions: false,
      checkJs: false,
      jsx: ts.JsxEmit.Preserve,
      module: ts.ModuleKind.NodeNext,
      moduleDetection: ts.ModuleDetectionKind.Force,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      noEmit: true,
      resolveJsonModule: false,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2023,
      types: []
    });
    this.#defaultCompilerOptions = this.#compilerOptions;
    this.#projectFiles = scan.files;
    this.#projectFileKeys = new Set(scan.files.map(pathKey));
    this.#compilerOptionsSignature = serializeCompilerOptions(this.#compilerOptions);
    this.#libraryRoot = dirname(ts.getDefaultLibFilePath(this.#compilerOptions));
  }

  run<T>(control: LspOperationControl, operation: () => T): T {
    if (this.#activeControl !== undefined) {
      throw new LspToolError("INTERNAL", "Concurrent operations are not allowed on one LSP workspace.");
    }
    this.#activeControl = control;
    try {
      return operation();
    } finally {
      this.#activeControl = undefined;
    }
  }

  touch(): void {
    this.#projectVersion += 1;
  }

  hasProjectFile(fileName: string): boolean {
    return this.#projectFileKeys.has(pathKey(fileName));
  }

  observedFileHash(key: string): string | undefined {
    return this.#observedFiles.get(key)?.fingerprint.hash;
  }

  recordObservedFile(canonicalPath: string, text?: string): void {
    if (!isWithin(canonicalPath, this.#root)) return;
    try {
      const info = lstatSync(canonicalPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAXIMUM_LSP_FILE_BYTES) return;
      const base = fileFingerprint(info);
      const fingerprint = text === undefined ? base : { ...base, hash: hashText(text) };
      this.#observedFiles.set(pathKey(canonicalPath), { path: canonicalPath, fingerprint });
    } catch {
      return;
    }
  }

  recordObservedMissing(candidate: string): void {
    if (!isWithin(candidate, this.#root)) return;
    if (this.#observedMissing.has(candidate)) return;
    if (this.#observedMissing.size >= MAXIMUM_OBSERVED_MISSING_PATHS) {
      this.#observedMissingOverflow = true;
      return;
    }
    this.#observedMissing.add(candidate);
  }

  markFilesModified(keys: readonly string[]): void {
    for (const key of keys) {
      this.#fileVersionBump.set(key, (this.#fileVersionBump.get(key) ?? 0) + 1);
      this.#observedFiles.delete(key);
    }
    this.touch();
  }

  hasExternalChanges(
    lastScanStartedAtMs: number,
    scannedFingerprints: ReadonlyMap<string, FileFingerprint>,
    control: LspOperationControl
  ): boolean {
    if (this.#observedMissingOverflow) return true;
    for (const missingPath of this.#observedMissing) {
      control.check();
      try {
        lstatSync(missingPath);
        return true;
      } catch (error) {
        if (!isMissing(error)) return true;
      }
    }
    for (const [key, entry] of this.#observedFiles) {
      control.check();
      if (scannedFingerprints.has(key)) continue;
      let info: Stats;
      try {
        info = lstatSync(entry.path);
      } catch {
        return true;
      }
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAXIMUM_LSP_FILE_BYTES) return true;
      const current = fileFingerprint(info);
      if (current.stamp !== entry.fingerprint.stamp) return true;
      if (entry.fingerprint.mtimeMs >= lastScanStartedAtMs - RACY_MTIME_WINDOW_MS) {
        const currentHash = safeHashFileSync(entry.path, this.#root, MAXIMUM_LSP_FILE_BYTES, control);
        if (currentHash === undefined) return true;
        if (entry.fingerprint.hash !== undefined && currentHash !== entry.fingerprint.hash) return true;
      }
    }
    for (const [, entry] of this.#observedDirectories) {
      control.check();
      let info: Stats;
      try {
        info = lstatSync(entry.path);
      } catch {
        return true;
      }
      if (!info.isDirectory() || info.isSymbolicLink()) return true;
      if (directoryStamp(info) !== entry.stamp) return true;
    }
    for (const [, entry] of this.#observedDirectoryListings) {
      control.check();
      const allowSymlinks = isInsideNodeModules(entry.candidate, this.#root);
      const canonical = resolveTrustedDirectorySync(entry.candidate, this.#root, allowSymlinks);
      if (canonical === undefined || !samePath(canonical, entry.canonical)) return true;
      const currentEntries = listChildDirectoriesSync(entry.candidate, canonical, this.#root, allowSymlinks, control);
      if (currentEntries === undefined || !sameStringList(currentEntries, entry.entries)) return true;
    }
    return false;
  }

  getCompilationSettings(): ts.CompilerOptions {
    return this.#compilerOptions;
  }

  getScriptFileNames(): string[] {
    this.check();
    return [...this.#projectFiles];
  }

  setProject(files: readonly string[], options = this.#defaultCompilerOptions): void {
    const normalizedOptions: ts.CompilerOptions = { ...options, noEmit: true };
    const optionsSignature = serializeCompilerOptions(normalizedOptions);
    if (sameStringList(this.#projectFiles, files) && this.#compilerOptionsSignature === optionsSignature) {
      return;
    }
    this.#projectFiles = files;
    this.#projectFileKeys = new Set(files.map(pathKey));
    this.#compilerOptions = normalizedOptions;
    this.#compilerOptionsSignature = optionsSignature;
    this.touch();
  }

  refresh(scan: WorkspaceScan): void {
    this.#files = scan.files;
    this.#semanticFiles = new Set(scan.files.map(pathKey));
    this.#semanticDirectories = new Set(scan.directories.map(pathKey));
    this.#scannedDirectoryKeys = new Set(scan.directories.map(pathKey));
    this.#observedFiles.clear();
    this.#observedDirectories.clear();
    this.#observedDirectoryListings.clear();
    this.#observedMissing.clear();
    this.#observedMissingOverflow = false;
    this.#fileVersionBump.clear();
    this.#projectFiles = scan.files;
    this.#projectFileKeys = new Set(scan.files.map(pathKey));
    this.#compilerOptions = this.#defaultCompilerOptions;
    this.#compilerOptionsSignature = serializeCompilerOptions(this.#defaultCompilerOptions);
    this.touch();
  }

  getScriptVersion(fileName: string): string {
    this.check();
    const accepted = this.acceptedFile(fileName);
    if (accepted === undefined) return "missing";
    try {
      const info = lstatSync(accepted);
      if (!info.isFile() || info.isSymbolicLink() || info.size > MAXIMUM_LSP_FILE_BYTES) return "unsafe";
      const bump = this.#fileVersionBump.get(pathKey(accepted)) ?? 0;
      return `${fileStamp(info)}:${bump}`;
    } catch {
      return "missing";
    }
  }

  getScriptSnapshot(fileName: string): ts.IScriptSnapshot | undefined {
    this.check();
    const accepted = this.acceptedFile(fileName);
    if (accepted === undefined) return undefined;
    try {
      const boundary = isWithin(accepted, this.#root) ? this.#root : this.#libraryRoot;
      const text = readTrustedRegularFileSync(accepted, boundary, MAXIMUM_LSP_FILE_BYTES, this.#activeControl);
      if (boundary === this.#root) this.recordObservedFile(accepted, text);
      return ts.ScriptSnapshot.fromString(text);
    } catch (error) {
      if (error instanceof LspToolError) throw error;
      return undefined;
    }
  }

  getCurrentDirectory(): string {
    return this.#root;
  }

  getDefaultLibFileName(options: ts.CompilerOptions): string {
    return ts.getDefaultLibFilePath(options);
  }

  getProjectVersion(): string {
    return String(this.#projectVersion);
  }

  getCancellationToken(): ts.HostCancellationToken {
    return { isCancellationRequested: () => this.#activeControl?.cancellationRequested() ?? false };
  }

  useCaseSensitiveFileNames(): boolean {
    return ts.sys.useCaseSensitiveFileNames;
  }

  getScriptKind(fileName: string): ts.ScriptKind {
    switch (extname(fileName).toLowerCase()) {
    case ".js":
    case ".mjs":
    case ".cjs": return ts.ScriptKind.JS;
    case ".jsx": return ts.ScriptKind.JSX;
    case ".tsx": return ts.ScriptKind.TSX;
    case ".json": return ts.ScriptKind.JSON;
    default: return ts.ScriptKind.TS;
    }
  }

  fileExists(fileName: string): boolean {
    this.check();
    return this.acceptedFile(fileName) !== undefined;
  }

  readFile(fileName: string): string | undefined {
    const snapshot = this.getScriptSnapshot(fileName);
    return snapshot?.getText(0, snapshot.getLength());
  }

  directoryExists(directoryName: string): boolean {
    this.check();
    const candidate = resolve(directoryName);
    if (isWithin(candidate, this.#root)) {
      const canonical = resolveTrustedDirectorySync(candidate, this.#root, isInsideNodeModules(candidate, this.#root));
      if (canonical === undefined) {
        this.recordObservedMissing(candidate);
        return false;
      }
      this.trackWorkspacePath(canonical, this.#semanticDirectories, "directory");
      this.recordObservedDirectory(canonical);
      return true;
    }
    return isWithin(candidate, this.#libraryRoot) && isOrdinaryDirectorySync(candidate, this.#libraryRoot);
  }

  getDirectories(directoryName: string): string[] {
    this.check();
    const candidate = resolve(directoryName);
    const inWorkspace = isWithin(candidate, this.#root);
    const allowSymlinks = inWorkspace && isInsideNodeModules(candidate, this.#root);
    const canonical = inWorkspace
      ? resolveTrustedDirectorySync(candidate, this.#root, allowSymlinks)
      : isWithin(candidate, this.#libraryRoot)
        ? resolveTrustedDirectorySync(candidate, this.#libraryRoot, false)
        : undefined;
    if (canonical === undefined) {
      if (inWorkspace) this.recordObservedMissing(candidate);
      return [];
    }
    if (inWorkspace) {
      this.trackWorkspacePath(canonical, this.#semanticDirectories, "directory");
      this.recordObservedDirectory(canonical);
    }
    const result: string[] = [];
    try {
      const directory = opendirSync(canonical);
      try {
        for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
          this.check();
          if ((entry.isDirectory() || (allowSymlinks && entry.isSymbolicLink()))
            && this.directoryExists(resolve(candidate, entry.name))) {
            result.push(entry.name);
          }
        }
      } finally {
        directory.closeSync();
      }
    } catch (error) {
      if (error instanceof LspToolError) throw error;
      return [];
    }
    if (!this.directoryExists(candidate)) return [];
    result.sort();
    if (inWorkspace) {
      this.#observedDirectoryListings.set(pathKey(candidate), {
        candidate,
        canonical,
        entries: Object.freeze([...result])
      });
    }
    return result;
  }

  readDirectory(
    path: string,
    extensions?: readonly string[],
    _exclude?: readonly string[],
    _include?: readonly string[],
    depth?: number
  ): string[] {
    this.check();
    const root = resolve(path);
    if (!isWithin(root, this.#root)) return [];
    const maximumDepth = depth ?? Number.POSITIVE_INFINITY;
    return this.#files.filter((fileName) => {
      if (!isWithin(fileName, root)) return false;
      const relativeName = relative(root, fileName);
      const fileDepth = relativeName.split(sep).length - 1;
      return fileDepth <= maximumDepth &&
        (extensions === undefined || extensions.some((extension) => fileName.endsWith(extension)));
    });
  }

  realpath(path: string): string {
    this.check();
    const candidate = resolve(path);
    if (isWithin(candidate, this.#root)) {
      const allowSymlink = isInsideNodeModules(candidate, this.#root);
      const canonicalFile = resolveTrustedFileSync(candidate, this.#root, allowSymlink, MAXIMUM_LSP_FILE_BYTES);
      if (canonicalFile !== undefined) return canonicalFile;
      const canonicalDirectory = resolveTrustedDirectorySync(candidate, this.#root, allowSymlink);
      if (canonicalDirectory !== undefined) return canonicalDirectory;
    }
    return candidate;
  }

  private acceptedFile(fileName: string): string | undefined {
    this.check();
    const candidate = resolve(fileName);
    if (isWithin(candidate, this.#root)) {
      const allowSymlink = isInsideNodeModules(candidate, this.#root);
      if (!isSupportedSourceFile(candidate) && extname(candidate).toLowerCase() !== ".json") return undefined;
      const canonical = resolveTrustedFileSync(candidate, this.#root, allowSymlink, MAXIMUM_LSP_FILE_BYTES);
      if (canonical === undefined) {
        this.recordObservedMissing(candidate);
        return undefined;
      }
      if (!isSupportedSourceFile(canonical) && extname(canonical).toLowerCase() !== ".json") return undefined;
      this.trackWorkspacePath(canonical, this.#semanticFiles, "file");
      return canonical;
    }
    if (!isWithin(candidate, this.#libraryRoot) || !candidate.toLowerCase().endsWith(".d.ts")) return undefined;
    return isOrdinaryFileSync(candidate, this.#libraryRoot) ? candidate : undefined;
  }

  private recordObservedDirectory(canonical: string): void {
    const key = pathKey(canonical);
    if (this.#scannedDirectoryKeys.has(key) || this.#observedDirectories.has(key)) return;
    try {
      const info = lstatSync(canonical);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      this.#observedDirectories.set(key, { path: canonical, stamp: directoryStamp(info) });
    } catch {
      return;
    }
  }

  private trackWorkspacePath(path: string, paths: Set<string>, kind: "directory" | "file"): void {
    this.check();
    const key = pathKey(path);
    if (paths.has(key)) return;
    if (paths.size >= this.#maximumFiles) {
      throw new LspToolError("FILE_LIMIT_EXCEEDED", `The workspace semantic ${kind} count exceeds its safe limit.`, {
        maximum: this.#maximumFiles
      });
    }
    paths.add(key);
  }

  private check(): void {
    this.#activeControl?.check();
  }
}

function resolvePublicFilePath(root: string, file: string): string {
  if (typeof file !== "string" || file.length < 1 || file.length > MAXIMUM_PUBLIC_PATH_CHARACTERS || file.includes("\0")) {
    throw new LspToolError("INVALID_ARGUMENT", "file must be a non-empty bounded path.", { field: "file" });
  }
  const candidate = isAbsolute(file) ? resolve(file) : resolve(root, file);
  if (!isWithin(candidate, root) || samePath(candidate, root)) {
    throw new LspToolError("PATH_OUTSIDE_WORKSPACE", "The requested file must stay inside the workspace root.");
  }
  return candidate;
}

function validateOneBasedCoordinate(value: number, field: "column" | "line"): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new LspToolError("INVALID_ARGUMENT", `${field} must be a positive one-based integer.`, { field });
  }
}

function positionFromOffset(text: string, offset: number, starts: readonly number[]): LspPosition {
  let lower = 0;
  let upper = starts.length - 1;
  while (lower <= upper) {
    const middle = Math.floor((lower + upper) / 2);
    const start = starts[middle] as number;
    const next = starts[middle + 1] ?? Number.POSITIVE_INFINITY;
    if (offset < start) upper = middle - 1;
    else if (offset >= next) lower = middle + 1;
    else return Object.freeze({ line: middle + 1, column: offset - start + 1 });
  }
  const last = starts.at(-1) ?? 0;
  return Object.freeze({ line: starts.length, column: offset - last + 1 });
}

function readTrustedRegularFileSync(
  path: string,
  boundary: string,
  maximumBytes: number,
  control?: LspOperationControl
): string {
  control?.check();
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("unsafe file");
  if (before.size > maximumBytes) throw new Error("oversized file");
  const canonical = realpathSync(path);
  if (!samePath(canonical, path) || !isWithin(canonical, boundary)) throw new Error("unsafe path");
  const bytes = readFileSync(path);
  control?.check();
  const after = lstatSync(path);
  if (bytes.byteLength !== before.size || !after.isFile() || after.isSymbolicLink() ||
    !sameStableFile(before, after) || !samePath(realpathSync(path), path)) throw new Error("unstable file");
  return decodeSource(bytes);
}

export function computeLineStarts(text: string): readonly number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charCodeAt(index);
    if (character === 13) {
      if (text.charCodeAt(index + 1) === 10) index += 1;
      starts.push(index + 1);
    } else if (character === 10 || character === 0x2028 || character === 0x2029) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function decodeSource(bytes: Buffer): string {
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString("utf16le");
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const copy = Buffer.from(bytes.subarray(2));
    for (let index = 0; index + 1 < copy.length; index += 2) {
      const first = copy[index] as number;
      copy[index] = copy[index + 1] as number;
      copy[index + 1] = first;
    }
    return copy.toString("utf16le");
  }
  const source = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? bytes.subarray(3)
    : bytes;
  return new TextDecoder("utf-8", { fatal: true }).decode(source);
}

function isOrdinaryFileSync(path: string, boundary: string): boolean {
  return resolveTrustedFileSync(path, boundary, false, MAXIMUM_LSP_FILE_BYTES) !== undefined;
}

function isOrdinaryDirectorySync(path: string, boundary: string): boolean {
  return resolveTrustedDirectorySync(path, boundary, false) !== undefined;
}

function resolveTrustedFileSync(
  path: string,
  boundary: string,
  allowSymlink: boolean,
  maximumBytes: number
): string | undefined {
  if (!isWithin(path, boundary)) return undefined;
  try {
    if (!allowSymlink) {
      const info = lstatSync(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > maximumBytes) return undefined;
      const canonical = realpathSync(path);
      return samePath(canonical, path) && isWithin(canonical, boundary) ? canonical : undefined;
    }
    const canonical = realpathSync(path);
    if (!isWithin(canonical, boundary)) return undefined;
    const info = lstatSync(canonical);
    return info.isFile() && !info.isSymbolicLink() && info.size <= maximumBytes ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function resolveTrustedDirectorySync(
  path: string,
  boundary: string,
  allowSymlink: boolean
): string | undefined {
  if (!isWithin(path, boundary)) return undefined;
  try {
    if (!allowSymlink) {
      const info = lstatSync(path);
      if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
      const canonical = realpathSync(path);
      return samePath(canonical, path) && isWithin(canonical, boundary) ? canonical : undefined;
    }
    const canonical = realpathSync(path);
    if (!isWithin(canonical, boundary)) return undefined;
    const info = lstatSync(canonical);
    return info.isDirectory() && !info.isSymbolicLink() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

function isInsideNodeModules(candidate: string, root: string): boolean {
  if (!isWithin(candidate, root)) return false;
  const rel = relative(root, candidate);
  if (rel === "") return false;
  return rel.split(sep).some((segment) => (process.platform === "win32" ? segment.toLowerCase() : segment) === "node_modules");
}

function listChildDirectoriesSync(
  candidate: string,
  canonical: string,
  root: string,
  allowSymlinks: boolean,
  control: LspOperationControl
): readonly string[] | undefined {
  const result: string[] = [];
  try {
    const directory = opendirSync(canonical);
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        control.check();
        if ((entry.isDirectory() || (allowSymlinks && entry.isSymbolicLink()))
          && resolveTrustedDirectorySync(resolve(candidate, entry.name), root, allowSymlinks) !== undefined) {
          result.push(entry.name);
        }
      }
    } finally {
      directory.closeSync();
    }
  } catch (error) {
    if (error instanceof LspToolError) throw error;
    return undefined;
  }
  result.sort();
  return result;
}

function fileStamp(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

function directoryStamp(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
}

function fileFingerprint(info: Stats): FileFingerprint {
  return { stamp: fileStamp(info), mtimeMs: info.mtimeMs };
}

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function safeHashFileSync(
  canonicalPath: string,
  boundary: string,
  maximumBytes: number,
  control: LspOperationControl
): string | undefined {
  try {
    return hashText(readTrustedRegularFileSync(canonicalPath, boundary, maximumBytes, control));
  } catch (error) {
    if (error instanceof LspToolError) throw error;
    return undefined;
  }
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function serializeCompilerOptions(options: ts.CompilerOptions): string {
  const keys = Object.keys(options).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of keys) normalized[key] = options[key];
  return JSON.stringify(normalized);
}

function checkedRealpathSync(path: string, root: string, code: "FILE_UNSAFE"): string {
  try {
    const canonical = realpathSync(path);
    if (!samePath(canonical, path) || !isWithin(canonical, root)) throw new Error("unsafe alias");
    return canonical;
  } catch {
    throw new LspToolError(code, "The requested source file contains an unsafe path alias.");
  }
}

function isSupportedSourceFile(path: string): boolean {
  return SUPPORTED_EXTENSIONS.has(extname(path).toLowerCase());
}

function sameStableFile(left: Stats, right: Stats): boolean {
  return sameFile(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function sameFile(left: Stats, right: Stats): boolean {
  if (left.dev !== right.dev) return false;
  if (left.ino !== 0 || right.ino !== 0) return left.ino === right.ino;
  return left.birthtimeMs === right.birthtimeMs && left.ctimeMs === right.ctimeMs;
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function pathKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithin(candidate: string, root: string): boolean {
  const candidateKey = pathKey(candidate);
  const rootKey = pathKey(root);
  return candidateKey === rootKey || candidateKey.startsWith(`${rootKey}${sep}`);
}

function comparePaths(left: string, right: string): number {
  return pathKey(left).localeCompare(pathKey(right), "en");
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
