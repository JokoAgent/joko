import { constants as fsConstants, promises as fs } from "node:fs";
import { homedir, hostname as localHostname, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, parse as parsePath, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { RemoteSshError } from "./errors.js";
import type { SshKeyInfo } from "./keys.js";
import type { RemoteSshConfigHost, RemoteSshNodeKeyRef, RemoteSshOwnerScope } from "./types.js";

const DEFAULT_SSH_PORT = 22;
const MAXIMUM_CONFIG_BYTES = 8 * 1024 * 1024;
const MAX_INCLUDE_DEPTH = 16;
const MAX_INCLUDE_FILES = 64;
const MAX_INCLUDE_BYTES = 1024 * 1024;
const MATCH_NO_ARGUMENT_CRITERIA = new Set(["all", "canonical", "final"]);
const MATCH_ONE_ARGUMENT_CRITERIA = new Set([
  "command",
  "exec",
  "host",
  "localaddress",
  "localcommand",
  "localnetwork",
  "localport",
  "localuser",
  "originalhost",
  "remoteaddress",
  "remoteport",
  "tagged",
  "user",
  "version"
]);

interface ParsedLine {
  readonly raw: string;
  readonly content: string;
  readonly eol: string;
  readonly start: number;
  readonly end: number;
  readonly directive?: ParsedDirective;
}

interface ParsedDirective {
  readonly name: string;
  readonly value: string;
  readonly indent: string;
  readonly spelling: string;
  readonly separator: string;
  readonly suffix: string;
}

interface HostBlock {
  readonly startLine: number;
  readonly endLine: number;
  readonly aliases: readonly string[];
}

interface ParsedDocument {
  readonly source: string;
  readonly newline: "\n" | "\r\n";
  readonly lines: readonly ParsedLine[];
  readonly blocks: readonly HostBlock[];
}

export interface ImportSshConfigOptions extends RemoteSshOwnerScope {
  readonly defaultUser: string;
}

export type SshConfigHostRejectionReason =
  | "include_incomplete"
  | "conditional_include"
  | "match_scope"
  | "canonicalization"
  | "unsupported_transport"
  | "unsupported_identity"
  | "identity_agent_disabled"
  | "unsupported_token"
  | "invalid_port"
  | "invalid_directive";

export interface SshConfigUnsupportedHost {
  readonly id: string;
  readonly reason: SshConfigHostRejectionReason;
  readonly directive?: string;
  readonly message: string;
}

export interface SshConfigImportReport {
  readonly hosts: readonly RemoteSshConfigHost[];
  readonly unsupportedHosts: readonly SshConfigUnsupportedHost[];
  readonly warnings: readonly string[];
  readonly incompleteUnconditionalInclude: boolean;
}

type EvalScope =
  | { readonly kind: "root" }
  | { readonly kind: "host"; readonly patterns: readonly string[] }
  | { readonly kind: "match"; readonly expression: string };

interface EvalDirective {
  readonly name: string;
  readonly value: string;
  readonly scope: EvalScope;
  readonly order: number;
}

interface EvalMatchBlock {
  readonly expression: string;
  readonly order: number;
}

interface EvalState {
  readonly aliases: string[];
  readonly seenAliases: Set<string>;
  readonly directives: EvalDirective[];
  readonly matches: EvalMatchBlock[];
  readonly skippedConditionalIncludes: Array<Extract<EvalScope, { readonly kind: "host" }>>;
  readonly warnings: string[];
  incompleteUnconditionalInclude: boolean;
  order: number;
}

export class SshConfigDocument {
  readonly #parsed: ParsedDocument;

  constructor(parsed: ParsedDocument) {
    this.#parsed = parsed;
  }

  toString(): string {
    return this.#parsed.source;
  }

  inspectHosts(options: ImportSshConfigOptions): SshConfigImportReport {
    const scope = validateOwnerScope(options);
    const defaultUser = validateField(options.defaultUser, "defaultUser", 256);
    const state = createEvalState();
    collectParsedDocument(this.#parsed, { kind: "root" }, state, undefined);
    return finalizeEvalState(state, scope, defaultUser);
  }

  concreteHosts(options: ImportSshConfigOptions): readonly RemoteSshConfigHost[] {
    const report = this.inspectHosts(options);
    if (report.incompleteUnconditionalInclude) {
      throw new RemoteSshError(
        "CONFIG_INVALID",
        "Conditional and included SSH configuration cannot be imported. Configure the connection explicitly.",
        false
      );
    }
    if (report.unsupportedHosts.length > 0) {
      throw new RemoteSshError("CONFIG_INVALID", report.unsupportedHosts[0]!.message, false);
    }
    return report.hosts;
  }

  withHost(host: RemoteSshConfigHost): SshConfigDocument {
    const accepted = validateConfigHost(host);
    const matching = this.#parsed.blocks.filter((block) => block.aliases.includes(accepted.id));
    let source = this.#parsed.source;
    if (matching.length === 1 && matching[0]?.aliases.length === 1) {
      source = rewriteSingleHostBlock(this.#parsed, matching[0], accepted);
    } else {
      for (const block of [...matching].reverse()) {
        source = removeAliasFromBlock(parseDocument(source), blockAliasKey(block, accepted.id), accepted.id);
      }
      source = appendHostBlock(source, accepted, this.#parsed.newline);
    }
    return parseSshConfig(source);
  }

  withoutHost(alias: string): SshConfigDocument {
    const accepted = validateAlias(alias);
    let source = this.#parsed.source;
    while (true) {
      const parsed = parseDocument(source);
      const block = parsed.blocks.find((candidate) => candidate.aliases.includes(accepted));
      if (block === undefined) return parseSshConfig(parsed.source);
      source = removeAliasFromBlock(parsed, blockAliasKey(block, accepted), accepted);
    }
  }
}

export function defaultSshConfigPath(): string {
  return join(homedir(), ".ssh", "config");
}

export function parseSshConfig(source: string): SshConfigDocument {
  if (typeof source !== "string") {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config must be text.", false);
  }
  if (Buffer.byteLength(source, "utf8") > MAXIMUM_CONFIG_BYTES) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config exceeds the supported size.", false);
  }
  return new SshConfigDocument(parseDocument(source));
}

export function serializeSshConfig(document: SshConfigDocument): string {
  if (!(document instanceof SshConfigDocument)) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH config document is invalid.", false);
  }
  return document.toString();
}

export interface SshConfigFilePort {
  read(): Promise<SshConfigDocument>;
  importHosts(options: ImportSshConfigOptions): Promise<readonly RemoteSshConfigHost[]>;
  inspectImport?(options: ImportSshConfigOptions): Promise<SshConfigImportReport>;
  upsert(host: RemoteSshConfigHost): Promise<void>;
  remove(alias: string): Promise<void>;
}

type CatalogKey = Pick<SshKeyInfo, "id" | "sha256Fingerprint" | "inAgent">;
type ConfigKeys = ReadonlyMap<string, CatalogKey>;

export interface FileSshConfigPortOptions {
  /** Only the node's validated key inventory may resolve IdentityFile. No paths from clients. */
  readonly listKeys?: () => Promise<readonly CatalogKey[]>;
  readonly filePath?: string;
}

export class FileSshConfigPort implements SshConfigFilePort {
  readonly #filePath: string;
  readonly #listKeys: FileSshConfigPortOptions["listKeys"];
  #mutation: Promise<void> = Promise.resolve();

  constructor(options: FileSshConfigPortOptions = {}) {
    this.#filePath = options.filePath ?? defaultSshConfigPath();
    this.#listKeys = options.listKeys;
    if (this.#filePath.trim() === "") {
      throw new RemoteSshError("INVALID_ARGUMENT", "filePath must not be empty.", false);
    }
  }

  async read(): Promise<SshConfigDocument> {
    return parseSshConfig(await readConfigText(this.#filePath));
  }

  async inspectImport(options: ImportSshConfigOptions): Promise<SshConfigImportReport> {
    const scope = validateOwnerScope(options);
    const defaultUser = validateField(options.defaultUser, "defaultUser", 256);
    const state = createEvalState();
    const walk: IncludeWalkContext = {
      rootDir: dirname(resolve(this.#filePath)),
      visited: new Set<string>(),
      files: 0,
      bytes: 0
    };
    await walkConfigFile(resolve(this.#filePath), { kind: "root" }, state, walk, 0, false);
    const initial = finalizeEvalState(state, scope, defaultUser);
    if (!this.#listKeys || !initial.unsupportedHosts.some(host => host.reason === "unsupported_identity"
      && (host.directive === "identityfile" || host.directive === "identitiesonly"))) return initial;
    const keys = new Map((await this.#listKeys()).map(key => [key.id, key]));
    return finalizeEvalState(state, scope, defaultUser, keys);
  }

  async importHosts(options: ImportSshConfigOptions): Promise<readonly RemoteSshConfigHost[]> {
    const report = await this.inspectImport(options);
    if (report.incompleteUnconditionalInclude) {
      throw new RemoteSshError(
        "CONFIG_INVALID",
        "Conditional and included SSH configuration cannot be imported. Configure the connection explicitly.",
        false
      );
    }
    if (report.hosts.length === 0 && report.unsupportedHosts.length > 0) {
      throw new RemoteSshError("CONFIG_INVALID", report.unsupportedHosts[0]!.message, false);
    }
    return report.hosts;
  }

  async upsert(host: RemoteSshConfigHost): Promise<void> {
    await this.mutate((document) => document.withHost(host));
  }

  async remove(alias: string): Promise<void> {
    await this.mutate((document) => document.withoutHost(alias));
  }

  private async mutate(transform: (document: SshConfigDocument) => SshConfigDocument): Promise<void> {
    const operation = this.#mutation.catch(() => undefined).then(async () => {
      await ensurePrivateParent(this.#filePath);
      const release = await acquireFileLock(`${this.#filePath}.joko.lock`, "CONFIG_CONFLICT");
      try {
        await assertSafeConfigTarget(this.#filePath);
        const current = parseSshConfig(await readConfigText(this.#filePath));
        const next = transform(current);
        if (next.toString() === current.toString()) return;
        await writeFileAtomic(this.#filePath, next.toString(), "CONFIG_IO");
      } finally {
        await release();
      }
    });
    this.#mutation = operation;
    await operation;
  }
}

function parseDocument(source: string): ParsedDocument {
  const lines = splitLines(source);
  const blocks: HostBlock[] = [];
  let open: { startLine: number; aliases: readonly string[] } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const directive = lines[index]?.directive;
    if (directive === undefined) continue;
    const name = directive.name.toLowerCase();
    if (name === "host") {
      if (open !== undefined) blocks.push({ ...open, endLine: index });
      const aliases = tokenizeDirectiveValue(directive.value, "Host");
      if (aliases.length === 0) {
        throw new RemoteSshError("CONFIG_INVALID", "A Host directive has no patterns.", false);
      }
      open = { startLine: index, aliases };
    } else if (name === "match" && open !== undefined) {
      blocks.push({ ...open, endLine: index });
      open = undefined;
    }
  }
  if (open !== undefined) blocks.push({ ...open, endLine: lines.length });
  return {
    source,
    newline: source.includes("\r\n") ? "\r\n" : "\n",
    lines,
    blocks
  };
}

function splitLines(source: string): readonly ParsedLine[] {
  const lines: ParsedLine[] = [];
  let start = 0;
  while (start < source.length) {
    const newline = source.indexOf("\n", start);
    const end = newline === -1 ? source.length : newline + 1;
    const raw = source.slice(start, end);
    const eol = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
    const content = eol === "" ? raw : raw.slice(0, -eol.length);
    const directive = parseDirectiveLine(content);
    lines.push({
      raw,
      content,
      eol,
      start,
      end,
      ...(directive === undefined ? {} : { directive })
    });
    start = end;
  }
  return lines;
}

function parseDirectiveLine(content: string): ParsedDirective | undefined {
  const match = /^(\s*)([A-Za-z][A-Za-z0-9-]*)(\s*=\s*|\s+)(.*)$/u.exec(content);
  if (match === null) return undefined;
  const parsedValue = splitDirectiveValue(match[4] ?? "");
  return {
    indent: match[1] ?? "",
    spelling: match[2] ?? "",
    name: match[2] ?? "",
    separator: match[3] ?? " ",
    value: parsedValue.value,
    suffix: parsedValue.suffix
  };
}

function splitDirectiveValue(value: string): { readonly value: string; readonly suffix: string } {
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === "\"") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/u.test(value[index - 1] ?? ""))) {
      const before = value.slice(0, index);
      const trimmed = before.trim();
      return { value: trimmed, suffix: `${before.slice(before.trimEnd().length)}${value.slice(index)}` };
    }
  }
  return { value: value.trim(), suffix: value.slice(value.trimEnd().length) };
}

function tokenizeDirectiveValue(value: string, directiveName: string): readonly string[] {
  const tokens: string[] = [];
  let token = "";
  let quote: "'" | "\"" | undefined;
  let escaped = false;
  let active = false;
  for (const character of value) {
    if (escaped) {
      token += character;
      active = true;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      active = true;
      continue;
    }
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else token += character;
      active = true;
      continue;
    }
    if (character === "'" || character === "\"") {
      quote = character;
      active = true;
      continue;
    }
    if (/\s/u.test(character)) {
      if (active) {
        tokens.push(token);
        token = "";
        active = false;
      }
      continue;
    }
    token += character;
    active = true;
  }
  if (escaped || quote !== undefined) {
    throw new RemoteSshError(
      "CONFIG_INVALID",
      `The ${directiveName} directive contains an unterminated escape or quote.`,
      false
    );
  }
  if (active) tokens.push(token);
  return Object.freeze(tokens);
}

function createEvalState(): EvalState {
  return {
    aliases: [],
    seenAliases: new Set(),
    directives: [],
    matches: [],
    skippedConditionalIncludes: [],
    warnings: [],
    incompleteUnconditionalInclude: false,
    order: 0
  };
}

interface IncludeWalkContext {
  readonly rootDir: string;
  readonly visited: Set<string>;
  files: number;
  bytes: number;
}

function isUnconditionalIncludeScope(scope: EvalScope): boolean {
  return scope.kind === "root"
    || (scope.kind === "host" && scope.patterns.length === 1 && scope.patterns[0] === "*");
}

function collectParsedDocument(
  parsed: ParsedDocument,
  inheritedScope: EvalScope,
  state: EvalState,
  onUnconditionalInclude: ((patterns: readonly string[], scope: EvalScope) => void) | undefined
): void {
  let scope: EvalScope = inheritedScope;
  for (const { directive } of parsed.lines) {
    if (directive === undefined) continue;
    const name = directive.name.toLowerCase();
    if (name === "host") {
      const patterns = tokenizeDirectiveValue(directive.value, "Host");
      for (const alias of patterns) {
        if (!isConcreteAlias(alias) || state.seenAliases.has(alias.toLowerCase())) continue;
        state.seenAliases.add(alias.toLowerCase());
        state.aliases.push(alias);
      }
      scope = { kind: "host", patterns };
      continue;
    }
    if (name === "match") {
      state.matches.push({ expression: directive.value, order: state.order++ });
      state.warnings.push("Match blocks are not evaluated during SSH config import.");
      scope = { kind: "match", expression: directive.value };
      continue;
    }
    if (name === "include") {
      if (!isUnconditionalIncludeScope(scope)) {
        if (scope.kind === "host") state.skippedConditionalIncludes.push(scope);
        state.warnings.push("Conditional Include directives are not expanded during SSH config import.");
        continue;
      }
      const patterns = tokenizeDirectiveValue(directive.value, "Include");
      if (patterns.length === 0) {
        state.incompleteUnconditionalInclude = true;
        state.warnings.push("An Include directive has no path pattern.");
        continue;
      }
      if (onUnconditionalInclude === undefined) {
        state.incompleteUnconditionalInclude = true;
        state.warnings.push("Unconditional Include directives require file-based SSH config resolution.");
      } else {
        onUnconditionalInclude(patterns, scope);
      }
      continue;
    }
    if (scope.kind === "match") continue;
    state.directives.push({ name, value: directive.value, scope, order: state.order++ });
  }
}

async function walkConfigFile(
  filePath: string,
  inheritedScope: EvalScope,
  state: EvalState,
  walk: IncludeWalkContext,
  depth: number,
  included: boolean
): Promise<void> {
  if (included && depth > MAX_INCLUDE_DEPTH) {
    state.incompleteUnconditionalInclude = true;
    state.warnings.push("Include nesting exceeded the supported depth limit.");
    return;
  }
  let canonical: string;
  try {
    canonical = await fs.realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if (included) {
      state.incompleteUnconditionalInclude = true;
      state.warnings.push("An included SSH config file could not be resolved safely.");
      return;
    }
    throw new RemoteSshError("CONFIG_IO", "The SSH config could not be read safely.", false);
  }
  const visitKey = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  if (walk.visited.has(visitKey)) return;
  let text: string;
  if (included) {
    if (walk.files >= MAX_INCLUDE_FILES) {
      state.incompleteUnconditionalInclude = true;
      state.warnings.push("Included SSH config files exceeded the supported count limit.");
      return;
    }
    try {
      const stat = await fs.lstat(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
        state.incompleteUnconditionalInclude = true;
        state.warnings.push("An included SSH config path is not a regular file.");
        return;
      }
      if (walk.bytes + stat.size > MAX_INCLUDE_BYTES) {
        state.incompleteUnconditionalInclude = true;
        state.warnings.push("Included SSH config files exceeded the supported size limit.");
        return;
      }
      text = await fs.readFile(filePath, "utf8");
      walk.files += 1;
      walk.bytes += Buffer.byteLength(text, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      state.incompleteUnconditionalInclude = true;
      state.warnings.push("An included SSH config file could not be read safely.");
      return;
    }
  } else {
    text = await readConfigText(filePath);
  }
  walk.visited.add(visitKey);
  const parsed = parseDocument(text);
  let scope: EvalScope = inheritedScope;
  for (const { directive } of parsed.lines) {
    if (directive === undefined) continue;
    const name = directive.name.toLowerCase();
    if (name === "host") {
      const patterns = tokenizeDirectiveValue(directive.value, "Host");
      for (const alias of patterns) {
        if (!isConcreteAlias(alias) || state.seenAliases.has(alias.toLowerCase())) continue;
        state.seenAliases.add(alias.toLowerCase());
        state.aliases.push(alias);
      }
      scope = { kind: "host", patterns };
      continue;
    }
    if (name === "match") {
      state.matches.push({ expression: directive.value, order: state.order++ });
      state.warnings.push("Match blocks are not evaluated during SSH config import.");
      scope = { kind: "match", expression: directive.value };
      continue;
    }
    if (name === "include") {
      if (!isUnconditionalIncludeScope(scope)) {
        if (scope.kind === "host") state.skippedConditionalIncludes.push(scope);
        state.warnings.push("Conditional Include directives are not expanded during SSH config import.");
        continue;
      }
      let patterns: readonly string[];
      try {
        patterns = tokenizeDirectiveValue(directive.value, "Include");
      } catch {
        state.incompleteUnconditionalInclude = true;
        state.warnings.push("An Include directive contains malformed syntax.");
        continue;
      }
      if (patterns.length === 0) {
        state.incompleteUnconditionalInclude = true;
        state.warnings.push("An Include directive has no path pattern.");
        continue;
      }
      for (const rawPattern of patterns) {
        const expanded = expandIncludePath(rawPattern);
        if ("warning" in expanded) {
          state.incompleteUnconditionalInclude = true;
          state.warnings.push(expanded.warning);
          continue;
        }
        const absolutePattern = isAbsolute(expanded.pattern)
          ? expanded.pattern
          : resolve(walk.rootDir, expanded.pattern);
        let matchedFiles: string[];
        try {
          matchedFiles = await expandIncludeGlob(absolutePattern);
        } catch {
          state.incompleteUnconditionalInclude = true;
          state.warnings.push("An Include glob could not be enumerated safely.");
          continue;
        }
        for (const matchedFile of matchedFiles) {
          await walkConfigFile(matchedFile, scope, state, walk, depth + 1, true);
        }
      }
      continue;
    }
    if (scope.kind === "match") continue;
    state.directives.push({ name, value: directive.value, scope, order: state.order++ });
  }
}

function finalizeEvalState(
  state: EvalState,
  scope: RemoteSshOwnerScope,
  defaultUser: string,
  keys?: ConfigKeys
): SshConfigImportReport {
  const hosts: RemoteSshConfigHost[] = [];
  const unsupportedHosts: SshConfigUnsupportedHost[] = [];
  for (const alias of state.aliases) {
    const evaluated = evaluateHostAlias(state, alias, scope, defaultUser, keys);
    if ("host" in evaluated) hosts.push(evaluated.host);
    else unsupportedHosts.push(evaluated.unsupported);
  }
  return Object.freeze({
    hosts: Object.freeze(hosts),
    unsupportedHosts: Object.freeze(unsupportedHosts),
    warnings: Object.freeze([...state.warnings]),
    incompleteUnconditionalInclude: state.incompleteUnconditionalInclude
  });
}

function evaluateHostAlias(
  state: EvalState,
  alias: string,
  scope: RemoteSshOwnerScope,
  defaultUser: string,
  keys?: ConfigKeys
): { readonly host: RemoteSshConfigHost } | { readonly unsupported: SshConfigUnsupportedHost } {
  const reject = (
    reason: SshConfigHostRejectionReason,
    message: string,
    directive?: string
  ): { readonly unsupported: SshConfigUnsupportedHost } => ({
    unsupported: Object.freeze({
      id: alias,
      reason,
      ...(directive === undefined ? {} : { directive }),
      message
    })
  });

  if (state.incompleteUnconditionalInclude) {
    return reject(
      "include_incomplete",
      "Conditional and included SSH configuration cannot be imported. Configure the connection explicitly.",
      "include"
    );
  }
  if (state.matches.some((entry) => matchExpressionMayApplyToAlias(entry.expression, alias))) {
    return reject(
      "match_scope",
      "Conditional and included SSH configuration cannot be imported. Configure the connection explicitly.",
      "match"
    );
  }
  if (state.skippedConditionalIncludes.some((entry) => matchesHostPatterns(entry.patterns, alias))) {
    return reject(
      "conditional_include",
      "Conditional and included SSH configuration cannot be imported. Configure the connection explicitly.",
      "include"
    );
  }

  const directives = state.directives.filter((directive) => evalScopeMatches(directive.scope, alias));

  const readSingle = (name: string): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } => {
    const first = directives.find((directive) => directive.name === name);
    if (first === undefined) return { ok: true, value: undefined };
    try {
      const values = tokenizeDirectiveValue(first.value, name);
      if (values.length !== 1 || values[0] === "") return { ok: false };
      return { ok: true, value: values[0] };
    } catch {
      return { ok: false };
    }
  };

  const readAllSingle = (name: string): { readonly ok: true; readonly values: readonly string[] } | { readonly ok: false } => {
    const matching = directives.filter((directive) => directive.name === name);
    const values: string[] = [];
    for (const directive of matching) {
      try {
        const tokens = tokenizeDirectiveValue(directive.value, name);
        if (tokens.length !== 1 || tokens[0] === "") return { ok: false };
        values.push(tokens[0]!);
      } catch {
        return { ok: false };
      }
    }
    return { ok: true, values };
  };

  for (const name of ["proxyjump", "proxycommand"] as const) {
    const parsed = readSingle(name);
    if (!parsed.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", name);
    if (parsed.value !== undefined && parsed.value.toLowerCase() !== "none") {
      return reject(
        "unsupported_transport",
        "SSH routing or identity options require an explicitly configured connection.",
        name
      );
    }
  }

  const files = readAllSingle("identityfile");
  if (!files.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", "identityfile");
  const explicitFiles = files.values.filter(value => value.toLowerCase() !== "none");
  if (explicitFiles.length && !keys) {
    return reject("unsupported_identity", "SSH routing or identity options require an explicitly configured connection.", "identityfile");
  }
  const certificates = readAllSingle("certificatefile");
  if (!certificates.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", "certificatefile");
  if (certificates.values.some(value => value.toLowerCase() !== "none")) {
    return reject("unsupported_identity", "SSH routing or identity options require an explicitly configured connection.", "certificatefile");
  }

  const identityAgent = readSingle("identityagent");
  if (!identityAgent.ok) {
    return reject("invalid_directive", "An SSH connection option has an invalid value.", "identityagent");
  }
  if (identityAgent.value !== undefined) {
    // Imported hosts default to the system agent. IdentityAgent none explicitly
    // disables it, unlike an absent option.
    const disabled = identityAgent.value.toLowerCase() === "none";
    return reject(
      disabled ? "identity_agent_disabled" : "unsupported_identity",
      "SSH routing or identity options require an explicitly configured connection.",
      "identityagent"
    );
  }

  const identitiesOnly = readSingle("identitiesonly");
  if (!identitiesOnly.ok) {
    return reject("invalid_directive", "An SSH connection option has an invalid value.", "identitiesonly");
  }
  const only = identitiesOnly.value?.toLowerCase();
  if (only !== undefined && only !== "no" && (only !== "yes" || !keys)) {
    return reject(
      "unsupported_identity",
      "SSH routing or identity options require an explicitly configured connection.",
      "identitiesonly"
    );
  }

  const canonicalize = readSingle("canonicalizehostname");
  if (!canonicalize.ok) {
    return reject("invalid_directive", "An SSH connection option has an invalid value.", "canonicalizehostname");
  }
  if (canonicalize.value !== undefined && canonicalize.value.toLowerCase() !== "no") {
    return reject(
      "canonicalization",
      "SSH routing or identity options require an explicitly configured connection.",
      "canonicalizehostname"
    );
  }

  const hostKeyAlias = readSingle("hostkeyalias");
  if (!hostKeyAlias.ok) {
    return reject("invalid_directive", "An SSH connection option has an invalid value.", "hostkeyalias");
  }
  if (hostKeyAlias.value !== undefined) {
    return reject(
      "unsupported_identity",
      "SSH routing or identity options require an explicitly configured connection.",
      "hostkeyalias"
    );
  }

  for (const name of ["pkcs11provider", "securitykeyprovider"] as const) {
    const parsed = readSingle(name);
    if (!parsed.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", name);
    if (parsed.value !== undefined && parsed.value.toLowerCase() !== "none") {
      return reject(
        "unsupported_identity",
        "SSH routing or identity options require an explicitly configured connection.",
        name
      );
    }
  }

  const rawHostName = readSingle("hostname");
  if (!rawHostName.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", "hostname");
  const expandedHostName = rawHostName.value === undefined
    ? { hostname: alias }
    : expandHostNameTokens(rawHostName.value, alias);
  if ("unsupportedToken" in expandedHostName) {
    return reject(
      "unsupported_token",
      "SSH token expansion requires an explicitly configured connection.",
      "hostname"
    );
  }

  const rawUser = readSingle("user");
  if (!rawUser.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", "user");
  const user = rawUser.value ?? defaultUser;
  if (user.includes("%")) {
    return reject(
      "unsupported_token",
      "SSH token expansion requires an explicitly configured connection.",
      "user"
    );
  }

  const rawPort = readSingle("port");
  if (!rawPort.ok) return reject("invalid_directive", "An SSH connection option has an invalid value.", "port");
  let port: number;
  try {
    port = parseImportedPort(rawPort.value);
  } catch (error) {
    return reject(
      "invalid_port",
      error instanceof RemoteSshError ? error.message : "The SSH port must be from 1 through 65535.",
      "port"
    );
  }

  let nodeKey: RemoteSshNodeKeyRef | undefined;
  if (keys && (explicitFiles.length > 0 || only === "yes")) {
    const configured = files.values.length ? explicitFiles : undefined;
    nodeKey = configuredKey(keys, configured, alias, expandedHostName.hostname, user, port, defaultUser);
    if (!nodeKey) return reject("unsupported_identity", "The configured identity is not a verified key on this node.",
      explicitFiles.length ? "identityfile" : "identitiesonly");
  }

  return {
    host: Object.freeze({
      ...scope,
      ...(nodeKey && { nodeKey }),
      id: alias,
      hostname: expandedHostName.hostname,
      port,
      user,
      source: "ssh_config" as const
    })
  };
}

const DEFAULT_KEY_NAMES = ["id_rsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk"];

// Expand selectors against public key metadata only. Never open a path from the config,
// and never replace a missing or ambiguous selector with unrestricted agent access.
function configuredKey(keys: ConfigKeys, files: readonly string[] | undefined, alias: string, host: string, user: string,
  port: number, localUser: string): RemoteSshNodeKeyRef | undefined {
  const local = localHostname();
  const home = homedir();
  const directory = home.replaceAll("\\", "/") + "/.ssh/";
  const tokens: Record<string, string> = {
    "%": "%", d: home, h: host, n: alias, k: alias, p: String(port), r: user, u: localUser,
    i: String(userInfo().uid), l: local, L: local.split(".")[0]!, j: "",
    C: createHash("sha1").update(local + host + port + user).digest("hex")
  };
  const names: string[] = [];
  if (files) {
    for (const file of files) {
      let invalid = false;
      const expanded = file.replace(/%(?:.|$)/gu, token => {
        const value = tokens[token.slice(1)];
        if (value === undefined) invalid = true;
        return value ?? "";
      }).replaceAll("\\", "/");
      const name = expanded.startsWith("~/.ssh/") ? expanded.slice(7)
        : expanded.startsWith(directory) ? expanded.slice(directory.length) : undefined;
      if (invalid || !name || name.includes("/")) return undefined;
      names.push(name.replace(/\.pub$/u, ""));
    }
  } else names.push(...DEFAULT_KEY_NAMES);
  const candidates = names.map(name => keys.get(name));
  if (files && candidates.includes(undefined)) return undefined;
  const key = candidates.find(candidate => candidate?.inAgent) ?? candidates.find(candidate => candidate !== undefined);
  return key && Object.freeze({ id: key.id, expectedFingerprint: key.sha256Fingerprint });
}

function evalScopeMatches(scope: EvalScope, alias: string): boolean {
  if (scope.kind === "root") return true;
  if (scope.kind === "match") return false;
  return matchesHostPatterns(scope.patterns, alias);
}

function matchesHostPattern(pattern: string, alias: string): boolean {
  return new RegExp(
    `^${pattern.split("").map((character) => character === "*" ? ".*" : character === "?" ? "." : character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("")}$`,
    "iu"
  ).test(alias);
}

function matchesHostPatterns(patterns: readonly string[], alias: string): boolean {
  return patterns.some((pattern) => !pattern.startsWith("!") && matchesHostPattern(pattern, alias))
    && !patterns.some((pattern) => pattern.startsWith("!") && matchesHostPattern(pattern.slice(1), alias));
}

function matchExpressionMayApplyToAlias(expression: string, alias: string): boolean {
  let words: readonly string[];
  try {
    words = tokenizeDirectiveValue(expression, "Match");
  } catch {
    return true;
  }
  if (words.length === 0) return true;
  for (let index = 0; index < words.length;) {
    const criterion = words[index]!.toLowerCase();
    if (MATCH_NO_ARGUMENT_CRITERIA.has(criterion)) {
      index += 1;
      continue;
    }
    if (!MATCH_ONE_ARGUMENT_CRITERIA.has(criterion)) return true;
    const value = words[index + 1];
    if (value === undefined) return true;
    if (criterion === "originalhost" && !matchesMatchPatternList(value, alias)) return false;
    index += 2;
  }
  return true;
}

function matchesMatchPatternList(value: string, alias: string): boolean {
  const patterns = value.split(",").filter(Boolean);
  if (patterns.length === 0) return true;
  let hasPositive = false;
  let positiveMatched = false;
  for (const rawPattern of patterns) {
    const negated = rawPattern.startsWith("!");
    const pattern = negated ? rawPattern.slice(1) : rawPattern;
    if (!pattern) return true;
    const matched = matchesHostPattern(pattern, alias);
    if (negated && matched) return false;
    if (!negated) {
      hasPositive = true;
      positiveMatched ||= matched;
    }
  }
  return hasPositive ? positiveMatched : true;
}

function expandHostNameTokens(
  value: string,
  alias: string
): { readonly hostname: string } | { readonly unsupportedToken: string } {
  let hostname = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]!;
    if (character !== "%") {
      hostname += character;
      continue;
    }
    const token = value[index + 1];
    if (token === "%") hostname += "%";
    else if (token === "h") hostname += alias;
    else return { unsupportedToken: token === undefined ? "%" : `%${token}` };
    index += 1;
  }
  return { hostname };
}

function expandIncludePath(value: string): { readonly pattern: string } | { readonly warning: string } {
  let pattern = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf("${", cursor);
    if (start < 0) {
      pattern += value.slice(cursor);
      break;
    }
    pattern += value.slice(cursor, start);
    const end = value.indexOf("}", start + 2);
    if (end < 0) {
      return { warning: "Malformed environment variable expression in Include directive." };
    }
    const name = value.slice(start + 2, end);
    if (!name || name.includes("{")) {
      return { warning: "Malformed environment variable expression in Include directive." };
    }
    const environmentValue = process.env[name];
    if (environmentValue === undefined) {
      return { warning: "An Include environment variable is not set." };
    }
    pattern += environmentValue;
    cursor = end + 1;
  }
  const otherUser = /^~([^/\\]+)(?:[/\\](.*))?$/u.exec(pattern);
  if (otherUser !== null) {
    const username = otherUser[1]!;
    let currentUsername: string | undefined;
    try { currentUsername = userInfo().username; } catch { currentUsername = undefined; }
    if (username !== currentUsername) {
      return { warning: "An Include home directory for another user cannot be resolved." };
    }
    const remainder = otherUser[2];
    return { pattern: remainder === undefined ? homedir() : join(homedir(), remainder.replace(/\\/gu, "/")) };
  }
  if (pattern === "~") return { pattern: homedir() };
  if (pattern.startsWith("~/") || pattern.startsWith("~\\")) {
    return { pattern: join(homedir(), pattern.slice(2).replace(/\\/gu, "/")) };
  }
  return { pattern };
}

function matchesGlobSegment(pattern: string, entry: string): boolean {
  return new RegExp(
    `^${pattern.split("").map((character) => character === "*" ? ".*" : character === "?" ? "." : character.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("")}$`,
    process.platform === "win32" ? "iu" : "u"
  ).test(entry);
}
function hasGlobWildcard(segment: string): boolean {
  return segment.includes("*") || segment.includes("?");
}

async function expandIncludeGlob(pattern: string): Promise<string[]> {
  const normalized = normalize(pattern);
  const { root } = parsePath(normalized);
  const segments = normalized.slice(root.length).split(sep).filter(Boolean);
  const matches: string[] = [];

  const walk = async (directory: string, index: number): Promise<void> => {
    if (index >= segments.length) {
      try {
        const stat = await fs.lstat(directory);
        if (!stat.isDirectory()) matches.push(directory);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
      return;
    }
    const segment = segments[index]!;
    if (!hasGlobWildcard(segment)) {
      await walk(join(directory, segment), index + 1);
      return;
    }
    let entries: string[];
    try {
      entries = await fs.readdir(directory);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    entries.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    for (const entry of entries) {
      if (entry.startsWith(".") && !segment.startsWith(".")) continue;
      if (matchesGlobSegment(segment, entry)) {
        await walk(join(directory, entry), index + 1);
      }
    }
  };

  await walk(root || ".", 0);
  return matches;
}

function rewriteSingleHostBlock(
  parsed: ParsedDocument,
  block: HostBlock | undefined,
  host: RemoteSshConfigHost
): string {
  if (block === undefined) return appendHostBlock(parsed.source, host, parsed.newline);
  const blockLines = parsed.lines.slice(block.startLine, block.endLine);
  const desired = new Map<string, string | undefined>([
    ["hostname", host.hostname],
    ["user", host.user],
    ["port", host.port === DEFAULT_SSH_PORT ? undefined : String(host.port)]
  ]);
  const found = new Set<string>();
  const output: string[] = [];
  for (const [offset, line] of blockLines.entries()) {
    if (offset === 0) {
      output.push(line.raw);
      continue;
    }
    const directive = line.directive;
    const name = directive?.name.toLowerCase();
    if (directive === undefined || name === undefined || !desired.has(name)) {
      output.push(line.raw);
      continue;
    }
    if (found.has(name)) continue;
    found.add(name);
    const value = desired.get(name);
    if (value === undefined) continue;
    output.push(
      `${directive.indent}${directive.spelling}${directive.separator}${value}${directive.suffix}` +
      `${line.eol || parsed.newline}`
    );
  }
  const indentation = inferIndent(blockLines);
  for (const [name, value] of desired) {
    if (value === undefined || found.has(name)) continue;
    if (output.length > 0 && !output[output.length - 1]?.endsWith("\n")) output.push(parsed.newline);
    output.push(`${indentation}${canonicalDirectiveName(name)} ${value}${parsed.newline}`);
  }
  const start = parsed.lines[block.startLine]?.start ?? parsed.source.length;
  const end = block.endLine >= parsed.lines.length
    ? parsed.source.length
    : parsed.lines[block.endLine]?.start ?? parsed.source.length;
  return `${parsed.source.slice(0, start)}${output.join("")}${parsed.source.slice(end)}`;
}

function removeAliasFromBlock(parsed: ParsedDocument, key: string, alias: string): string {
  const block = parsed.blocks.find((candidate) => blockAliasKey(candidate, alias) === key);
  if (block === undefined) return parsed.source;
  const remaining = block.aliases.filter((candidate) => candidate !== alias);
  const start = parsed.lines[block.startLine]?.start ?? 0;
  const end = block.endLine >= parsed.lines.length
    ? parsed.source.length
    : parsed.lines[block.endLine]?.start ?? parsed.source.length;
  if (remaining.length === 0) return `${parsed.source.slice(0, start)}${parsed.source.slice(end)}`;
  const header = parsed.lines[block.startLine];
  if (header?.directive === undefined) return parsed.source;
  const replacement = `${header.directive.indent}${header.directive.spelling}${header.directive.separator}` +
    `${remaining.map(formatPattern).join(" ")}${header.directive.suffix}${header.eol || parsed.newline}`;
  return `${parsed.source.slice(0, start)}${replacement}${parsed.source.slice(header.end)}`;
}

function blockAliasKey(block: HostBlock, alias: string): string {
  return `${block.startLine}:${block.endLine}:${block.aliases.indexOf(alias)}`;
}

function appendHostBlock(source: string, host: RemoteSshConfigHost, newline: string): string {
  const prefix = source === "" ? "" : source.endsWith("\n") ? newline : `${newline}${newline}`;
  const lines = [
    `Host ${host.id}`,
    `  HostName ${host.hostname}`,
    `  User ${host.user}`,
    ...(host.port === DEFAULT_SSH_PORT ? [] : [`  Port ${host.port}`])
  ];
  return `${source}${prefix}${lines.join(newline)}${newline}`;
}

function inferIndent(lines: readonly ParsedLine[]): string {
  for (const line of lines.slice(1)) {
    if (line.directive !== undefined) return line.directive.indent || "  ";
  }
  return "  ";
}

function canonicalDirectiveName(name: string): string {
  if (name === "hostname") return "HostName";
  if (name === "user") return "User";
  return "Port";
}

function formatPattern(value: string): string {
  if (/^[^\s'"\\#]+$/u.test(value)) return value;
  return `"${value.replace(/["\\]/gu, (character) => `\\${character}`)}"`;
}

function parseImportedPort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_SSH_PORT;
  const port = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new RemoteSshError("CONFIG_INVALID", "The SSH port must be from 1 through 65535.", false);
  }
  return port;
}

function validateConfigHost(host: RemoteSshConfigHost): RemoteSshConfigHost {
  const scope = validateOwnerScope(host);
  const id = validateAlias(host.id);
  const hostname = validateField(host.hostname, "hostname", 1_024);
  const user = validateField(host.user, "user", 256);
  if (!Number.isSafeInteger(host.port) || host.port < 1 || host.port > 65_535) {
    throw new RemoteSshError("INVALID_ARGUMENT", "port must be from 1 through 65535.", false);
  }
  if (host.source !== "manual" && host.source !== "ssh_config") {
    throw new RemoteSshError("INVALID_ARGUMENT", "source is invalid.", false);
  }
  return Object.freeze({ ...scope, id, hostname, port: host.port, user, source: host.source });
}

function validateOwnerScope(scope: RemoteSshOwnerScope): RemoteSshOwnerScope {
  return Object.freeze({
    ownerId: validateField(scope.ownerId, "ownerId", 256),
    targetId: validateField(scope.targetId, "targetId", 256)
  });
}

function validateAlias(value: string): string {
  const alias = validateField(value, "id", 256);
  if (!isConcreteAlias(alias) || /\s|["'\\#]/u.test(alias)) {
    throw new RemoteSshError("INVALID_ARGUMENT", "id must be a concrete SSH host alias.", false);
  }
  return alias;
}

function isConcreteAlias(value: string): boolean {
  return value !== "" && !value.startsWith("!") && !value.includes("*") && !value.includes("?");
}

function validateField(value: string, field: string, maximum: number): string {
  if (
    typeof value !== "string" || value.trim() === "" || value !== value.trim() ||
    value.length > maximum || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new RemoteSshError("INVALID_ARGUMENT", `${field} is invalid.`, false, { field });
  }
  return value;
}

async function readConfigText(filePath: string): Promise<string> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      throw new RemoteSshError("CONFIG_IO", "The SSH config path is not a regular file.", false);
    }
    if (stat.size > MAXIMUM_CONFIG_BYTES) {
      throw new RemoteSshError("CONFIG_INVALID", "The SSH config exceeds the supported size.", false);
    }
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    if (error instanceof RemoteSshError) throw error;
    throw new RemoteSshError("CONFIG_IO", "The SSH config could not be read safely.", false);
  }
}

async function ensurePrivateParent(filePath: string): Promise<void> {
  const parent = dirname(filePath);
  try {
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new RemoteSshError("CONFIG_IO", "The SSH config directory is unsafe.", false);
    }
    await fs.chmod(parent, 0o700);
  } catch (error) {
    if (error instanceof RemoteSshError) throw error;
    throw new RemoteSshError("CONFIG_IO", "The SSH config directory could not be secured.", false);
  }
}

async function assertSafeConfigTarget(filePath: string): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
      throw new RemoteSshError("CONFIG_IO", "The SSH config path is unsafe.", false);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if (error instanceof RemoteSshError) throw error;
    throw new RemoteSshError("CONFIG_IO", "The SSH config path could not be inspected safely.", false);
  }
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
  failureCode: "CONFIG_IO" | "HOST_KEY_STORE_WRITE_FAILED"
): Promise<void> {
  const temporary = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(temporary, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.chmod(0o600);
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, filePath);
    await fs.chmod(filePath, 0o600);
    await syncDirectory(dirname(filePath));
  } catch {
    await handle?.close().catch(() => undefined);
    await fs.unlink(temporary).catch(() => undefined);
    throw new RemoteSshError(
      failureCode,
      failureCode === "CONFIG_IO"
        ? "The SSH config could not be written safely."
        : "The trusted host key store could not be written safely.",
      false
    );
  }
}

export async function acquireFileLock(
  lockPath: string,
  conflictCode: "CONFIG_CONFLICT" | "HOST_KEY_CONFLICT"
): Promise<() => Promise<void>> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    await handle.writeFile(`${process.pid}\n`, "utf8");
    await handle.sync();
  } catch {
    await handle?.close().catch(() => undefined);
    if (handle !== undefined) await fs.unlink(lockPath).catch(() => undefined);
    throw new RemoteSshError(
      conflictCode,
      conflictCode === "CONFIG_CONFLICT"
        ? "Another SSH config mutation is in progress."
        : "Concurrent host key trust could not be established safely.",
      false
    );
  }
  const acquired = handle;
  return async () => {
    await acquired.close().catch(() => undefined);
    await fs.unlink(lockPath).catch(() => undefined);
  };
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(directory, fsConstants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    if (process.platform !== "win32") throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
