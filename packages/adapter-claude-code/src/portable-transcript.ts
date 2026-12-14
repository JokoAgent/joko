import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, opendir, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { LocalNativeImportSidecar, PortableNativeSession } from "@joko/core";
import { recoverNativeHistoryPublish } from "@joko/core/native-history-publish";
import { claudeCodeError } from "./errors.js";
import { record } from "./projection.js";
import { repairClaudeTranscriptText } from "./transcript-tool-ids.js";
import { claudeProjectDirectoryName, claudeProjectKeyStem, MAXIMUM_PROJECT_KEY_LENGTH } from "./claude-project-directory.js";

const MAXIMUM_BYTES = 96 * 1024 * 1024;
const BACKUP_SLOTS = 64;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const STAGE_ID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const PORTABLE_STAGING_NAME = new RegExp(`^\\.${STAGE_ID}\\.portable\\.tmp$`, "u");

interface ClaudeTranscriptSource {
  readonly profile: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly projectDirectoryName?: string;
  readonly assertCurrent: () => void;
}

export async function readClaudePortableTranscript(input: ClaudeTranscriptSource): Promise<PortableNativeSession | undefined> {
  const path = await locateClaudeTranscript(input);
  if (!path) return undefined;
  const bytes = await readStableTranscript(path);
  const result = portableClaudeTranscript(bytes, input.sessionId);
  input.assertCurrent();
  return result;
}

/** Prepare the CLI's confirmed local transcript for resume. */
export async function repairClaudeStoredTranscript(input: ClaudeTranscriptSource): Promise<void> {
  const path = await locateClaudeTranscript(input);
  if (path === undefined) return;
  const { bytes, identity } = await readTranscriptSnapshot(path);
  const decoded = decodeStoredTranscript(bytes);
  const repaired = repairClaudeTranscriptText(decoded.text);
  if (!decoded.truncatedInvalidUtf8Tail && repaired === decoded.text) return;
  if (Buffer.byteLength(repaired) > MAXIMUM_BYTES) throw invalidTranscript();
  const directory = dirname(path);
  await ensureStoredTranscriptBackup(path, directory, bytes, identity, input.assertCurrent);
  const temporary = join(directory, `.${randomUUID()}.claude-resume.tmp`);
  input.assertCurrent();
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(repaired, "utf8");
      if (process.platform !== "win32") await handle.chmod(identity.mode & 0o777);
      await handle.sync();
    } finally { await handle.close(); }
    await assertDirectory(directory);
    if (await realpath(path) !== resolve(path) || !sameFile(identity, await lstat(path))) throw invalidTranscript();
    input.assertCurrent();
    await rename(temporary, path);
    input.assertCurrent();
  } finally {
    await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}

function decodeStoredTranscript(bytes: Buffer): { readonly text: string; readonly truncatedInvalidUtf8Tail: boolean } {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return { text: decoder.decode(bytes), truncatedInvalidUtf8Tail: false };
  } catch (decodeError) {
    const lastNewline = bytes.lastIndexOf(0x0a);
    if (lastNewline < 0 || lastNewline === bytes.byteLength - 1) throw decodeError;
    return {
      text: decoder.decode(bytes.subarray(0, lastNewline + 1)),
      truncatedInvalidUtf8Tail: true
    };
  }
}

async function ensureStoredTranscriptBackup(
  path: string,
  directory: string,
  bytes: Buffer,
  identity: Stats,
  assertCurrent: () => void
): Promise<string> {
  await assertDirectory(directory);
  const hash = createHash("sha256").update(bytes).digest();
  const key = hash.toString("base64url").slice(0, 18);
  const version = `${hash.toString("hex")}-${(identity.mode & 0o777).toString(8)}`;
  const sourceName = basename(path).replaceAll(".", "\\.");
  const stagingName = new RegExp(`^${sourceName}(?:\\.bak\\.${version}\\.pending-${STAGE_ID}|\\.backup-[A-Za-z0-9_-]{11}\\.tmp)$`, "u");
  const firstSlot = await findBackupSlot(path, key, bytes, identity, stagingName, assertCurrent);
  if (firstSlot.complete) return firstSlot.path;
  const legacy = await matchingLegacyBackup(path, directory, bytes, identity, version, stagingName, assertCurrent);
  if (legacy !== undefined) {
    if (!legacy.staged) return legacy.path;
    const promoted = await publishBackup(legacy.path, legacy.identity, path, key, bytes, identity, stagingName, assertCurrent);
    if (promoted !== undefined) return promoted;
  }
  const temporary = `${path}.backup-${randomBytes(8).toString("base64url")}.tmp`;
  assertCurrent();
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      if (process.platform !== "win32") await handle.chmod(identity.mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const target = await publishBackup(temporary, await optionalStat(temporary), path, key, bytes, identity, stagingName, assertCurrent);
    if (target === undefined) throw invalidTranscript();
    return target;
  } finally {
    await unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
}

async function findBackupSlot(path: string, key: string, bytes: Buffer, source: Stats, stagingName: RegExp,
  assertCurrent: () => void): Promise<{ path: string; complete: boolean }> {
  for (let slot = 0; slot < BACKUP_SLOTS; slot += 1) {
    const target = `${path}.bak.${backupSlot(key, slot)}`;
    let existing = await optionalStat(target);
    if (existing === undefined) return { path: target, complete: false };
    if (existing.nlink === 2 && backupPermissionsMatch(existing, source)) {
      await recoverNativeHistoryPublish(target, bytes, stagingName, assertCurrent);
      existing = await optionalStat(target);
      if (existing === undefined) return { path: target, complete: false };
    }
    if (await backupMatchesBytes(target, existing, bytes, source)) return { path: target, complete: true };
  }
  throw invalidTranscript();
}

async function publishBackup(staged: string, stagedIdentity: Stats | undefined, path: string, key: string, bytes: Buffer,
  source: Stats, stagingName: RegExp, assertCurrent: () => void): Promise<string | undefined> {
  for (let attempt = 0; attempt < BACKUP_SLOTS; attempt += 1) {
    const slot = await findBackupSlot(path, key, bytes, source, stagingName, assertCurrent);
    if (slot.complete) return slot.path;
    await assertDirectory(dirname(path));
    const observed = await optionalStat(staged);
    if (stagedIdentity === undefined || observed === undefined || !sameBackup(stagedIdentity, observed)
      || await realpath(staged).catch(() => undefined) !== resolve(staged)) return undefined;
    assertCurrent();
    try { await link(staged, slot.path); }
    catch (error) {
      if (["EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
    // The destination is published exclusively. Both names can be recovered
    // by the next repair if the process stops before this cleanup.
    const linked = await optionalStat(slot.path);
    const remainingStage = await optionalStat(staged);
    if (linked?.nlink === 2 && remainingStage !== undefined && sameBackup(linked, remainingStage)
      && linked.dev === observed.dev && linked.ino === observed.ino && linked.size === observed.size && linked.mtimeMs === observed.mtimeMs) {
      assertCurrent();
      await unlink(staged).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    }
    const complete = await optionalStat(slot.path);
    if (complete !== undefined && await backupMatchesBytes(slot.path, complete, bytes, source)) return slot.path;
    throw invalidTranscript();
  }
  throw invalidTranscript();
}

function backupSlot(key: string, slot: number): string {
  const suffix = slot === 0 ? "" : `-${slot}`;
  return key.slice(0, key.length - suffix.length) + suffix;
}

async function matchingLegacyBackup(path: string, directory: string, bytes: Buffer, identity: Stats,
  version: string, stagingName: RegExp, assertCurrent: () => void): Promise<{ path: string; identity: Stats; staged: boolean } | undefined> {
  const prefix = basename(path) + ".bak.";
  const modeKey = createHash("sha256").update(version).digest("base64url").slice(0, 18);
  const slots = new Set(Array.from({ length: BACKUP_SLOTS }, (_, slot) => backupSlot(modeKey, slot)));
  const entries = await opendir(directory).catch(error => {
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  });
  if (!entries) return undefined;
  // Bound the optional search and prefer a completed copy over promotion.
  let pending: { path: string; identity: Stats; staged: true } | undefined;
  let scanned = 0, candidates = 0;
  for await (const entry of entries) {
    if (++scanned > 4096) break;
    if (!entry.isFile()) continue;
    const staged = stagingName.test(entry.name);
    const name = entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : "";
    const completed = slots.has(name) || /^\d{8}-\d{9}(?:-\d+)?$/u.test(name)
      || name === version || name.startsWith(version + "-") && /^\d+$/u.test(name.slice(version.length + 1));
    if (!completed && (!staged || pending !== undefined)) continue;
    if (++candidates > 8) break;
    assertCurrent();
    const candidate = join(directory, entry.name);
    const observed = await optionalStat(candidate);
    if (!observed || !await backupMatchesBytes(candidate, observed, bytes, identity)) continue;
    if (!staged) return { path: candidate, identity: observed, staged: false };
    pending = { path: candidate, identity: observed, staged: true };
  }
  return pending;
}

function sameBackup(before: Stats, after: Stats): boolean {
  return sameFile(before, after)
    && (process.platform === "win32" || before.mode === after.mode && before.uid === after.uid);
}

function backupPermissionsMatch(observed: Stats, source: Stats): boolean {
  return process.platform === "win32" || observed.uid === source.uid && (observed.mode & 0o777) === (source.mode & 0o777);
}

async function backupMatchesBytes(path: string, observed: Stats, expected: Buffer, source: Stats): Promise<boolean> {
  if (!observed.isFile() || observed.isSymbolicLink() || observed.nlink !== 1 || observed.size !== expected.byteLength) {
    return false;
  }
  if (!backupPermissionsMatch(observed, source)) return false;
  if (await realpath(path).catch(() => undefined) !== resolve(path)) return false;
  const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags).catch(() => undefined);
  if (handle === undefined) return false;
  try {
    const before = await handle.stat();
    if (!sameBackup(observed, before)) return false;
    const chunk = Buffer.allocUnsafe(Math.min(before.size, 64 * 1024));
    let offset = 0;
    while (offset < before.size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, before.size - offset), offset);
      if (bytesRead === 0 || !chunk.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) return false;
      offset += bytesRead;
    }
    const current = await optionalStat(path);
    return current !== undefined && sameBackup(before, current) && sameBackup(before, await handle.stat())
      && await realpath(path).catch(() => undefined) === resolve(path);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function locateClaudeTranscript(input: ClaudeTranscriptSource): Promise<string | undefined> {
  input.assertCurrent();
  if (!SESSION_ID.test(input.sessionId)) throw invalidTranscript();
  const profile = await realpath(input.profile);
  const workplace = await realpath(input.workspace);
  const projects = join(profile, "projects");
  if (await optionalStat(projects) === undefined) return undefined;
  await assertDirectory(projects);
  const filename = `${input.sessionId}.jsonl`;
  const key = input.projectDirectoryName === undefined ? claudeProjectDirectoryName(workplace) : configuredProjectKey(input.projectDirectoryName);
  const path = join(projects, key, filename);
  if (await optionalStat(path) === undefined) return undefined;
  await assertDirectory(dirname(path));
  input.assertCurrent();
  return path;
}

export function portableClaudeTranscript(bytes: Uint8Array, sessionId: string): PortableNativeSession {
  if (parseTranscript(bytes).sessionId !== sessionId) throw invalidTranscript();
  return { bytes, sha256: digest(bytes), nativeSessionId: sessionId };
}

export async function stageClaudePortableTranscript(input: {
  readonly profile: string;
  readonly workspace: string;
  readonly bytes: Uint8Array;
  readonly localSidecars?: readonly LocalNativeImportSidecar[];
  readonly projectDirectoryName?: string;
  readonly operationIdentity?: string;
  readonly assertCurrent: () => void;
}): Promise<{ readonly sessionId: string; readonly rollback: () => Promise<void> }> {
  input.assertCurrent();
  const { sessionId: source, rows } = parseTranscript(input.bytes);
  const workspace = await realpath(input.workspace);
  const key = input.projectDirectoryName === undefined ? claudeProjectKeyStem(workspace) : configuredProjectKey(input.projectDirectoryName);
  if (key.length > MAXIMUM_PROJECT_KEY_LENGTH) {
    throw claudeCodeError("CLAUDE_PORTABLE_PROJECT_PATH_UNSUPPORTED", "The destination path is too long for a portable Claude session.",
      "session", { recovery: "Choose a destination with a shorter workspace path." });
  }
  const profile = await realpath(input.profile);
  const sidecars = validateSidecars(input.localSidecars ?? [], input.bytes.byteLength);
  const target = createHash("sha256").update(JSON.stringify([
    "claude-native-portable-session-v1", input.operationIdentity ?? randomUUID(), source, digest(input.bytes),
    ...sidecars.map(file => [file.path, digest(file.bytes)])
  ])).digest("hex");
  const sessionId = `${target.slice(0, 8)}-${target.slice(8, 12)}-4${target.slice(13, 16)}-a${target.slice(17, 20)}-${target.slice(20, 32)}`;
  const bytes = Buffer.from(rows.map(row => {
    if (row["sessionId"] !== undefined) row["sessionId"] = sessionId;
    if (row["cwd"] !== undefined) row["cwd"] = workspace;
    return JSON.stringify(row);
  }).join("\n") + "\n");
  if (bytes.byteLength > MAXIMUM_BYTES) throw invalidTranscript();
  const projects = join(profile, "projects");
  const directory = join(projects, key);
  for (const path of [projects, directory]) {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    await assertDirectory(path);
  }
  const path = join(directory, `${sessionId}.jsonl`);
  const staging = join(directory, `.${randomUUID()}.portable.tmp`);
  let published: Stats | undefined;
  let rollbackSidecars: (() => Promise<void>) | undefined;
  const rollback = async (): Promise<void> => {
    try {
      if (published !== undefined) {
        const current = await optionalStat(path);
        if (current !== undefined && sameFile(published, current) && await realpath(path) === path) await unlink(path);
      }
    } finally { await rollbackSidecars?.(); }
  };
  const handle = await open(staging, "wx", 0o600);
  try {
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    await assertDirectory(directory);
    input.assertCurrent();
    if (sidecars.length) {
      const rewritten = sidecars.map(file => rewriteSidecar(file, source, sessionId, workspace));
      rollbackSidecars = await stageSidecars(directory, sessionId, validateSidecars(rewritten, bytes.byteLength), input.assertCurrent);
    }
    try { await link(staging, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await recoverNativeHistoryPublish(path, bytes, PORTABLE_STAGING_NAME, input.assertCurrent);
      if (!(await readStableTranscript(path)).equals(bytes)) throw invalidTranscript();
      input.assertCurrent();
      return { sessionId, rollback };
    }
    published = await lstat(path);
    await unlink(staging).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    published = await lstat(path);
    input.assertCurrent();
    return { sessionId, rollback };
  } catch (error) {
    try { await rollback(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "The receiving Claude transcript could not be retired."); }
    throw error;
  } finally {
    await unlink(staging).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}

function validateSidecars(files: readonly LocalNativeImportSidecar[], transcriptBytes: number): readonly LocalNativeImportSidecar[] {
  if (files.length > 512) throw invalidTranscript();
  const seen = new Set<string>();
  let total = transcriptBytes;
  for (const { path, bytes } of files) {
    total += bytes.byteLength;
    const key = path.join("/").normalize("NFC").toLowerCase();
    if (total > MAXIMUM_BYTES || path.length < 1 || path.length > 4 || seen.has(key) || path.some(part => part.length < 1 || part.length > 255
      || /[\0-\x1f<>:"/\\|?*]|[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) throw invalidTranscript();
    seen.add(key);
  }
  return [...files].sort((first, second) => Buffer.compare(Buffer.from(first.path.join("/")), Buffer.from(second.path.join("/"))));
}

function rewriteSidecar(file: LocalNativeImportSidecar, source: string, sessionId: string, workspace: string): LocalNativeImportSidecar {
  if (!file.path.at(-1)?.endsWith(".jsonl") || !Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).includes(source)) return file;
  const rows = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes).split("\n");
  const bytes = Buffer.from(rows.map(line => {
    if (!line.includes(source)) return line;
    let row: Record<string, unknown> | undefined;
    try { row = record(JSON.parse(line)); } catch { return line; }
    if (row?.["sessionId"] !== source) return line;
    row["sessionId"] = sessionId;
    if (typeof row["cwd"] === "string") row["cwd"] = workspace;
    return JSON.stringify(row);
  }).join("\n"));
  return { path: file.path, bytes };
}

async function stageSidecars(directory: string, sessionId: string, files: readonly LocalNativeImportSidecar[], assertCurrent: () => void): Promise<() => Promise<void>> {
  const destination = join(directory, sessionId);
  const scratch = await mkdtemp(join(directory, ".portable-sidecars-"));
  const identity = await lstat(scratch);
  let published = false;
  const rollback = async () => {
    if (!published) return;
    const current = await optionalStat(destination);
    if (current?.dev !== identity.dev || current.ino !== identity.ino) return;
    await assertSidecars(destination, files);
    await rm(destination, { recursive: true });
    published = false;
  };
  try {
    for (const file of files) {
      assertCurrent();
      const path = join(scratch, ...file.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const handle = await open(path, "wx", 0o600);
      try { await handle.writeFile(file.bytes); await handle.sync(); }
      finally { await handle.close(); }
    }
    await assertDirectory(directory);
    assertCurrent();
    if (await optionalStat(destination) === undefined) {
      try {
        await rename(scratch, destination);
        published = true;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
          || await optionalStat(destination) === undefined) throw error;
      }
    }
    await assertSidecars(destination, files);
    assertCurrent();
    return rollback;
  } catch (error) {
    try { await rollback(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "The receiving Claude history files could not be retired."); }
    throw error;
  } finally {
    const current = await optionalStat(scratch);
    if (current?.dev === identity.dev && current.ino === identity.ino) {
      await assertDirectory(scratch);
      await rm(scratch, { recursive: true });
    }
  }
}

async function assertSidecars(root: string, files: readonly LocalNativeImportSidecar[]): Promise<void> {
  const directories = new Map<string, Set<string>>();
  for (const file of files) {
    let directory = root;
    for (const part of file.path) {
      const entries = directories.get(directory) ?? new Set<string>();
      entries.add(part);
      directories.set(directory, entries);
      directory = join(directory, part);
    }
  }
  for (const [directory, entries] of directories) {
    await assertDirectory(directory);
    let count = 0;
    for await (const entry of await opendir(directory)) {
      if (++count > entries.size || !entries.has(entry.name)) throw invalidTranscript();
    }
    if (count !== entries.size) throw invalidTranscript();
  }
  for (const file of files) {
    const snapshot = await readTranscriptSnapshot(join(root, ...file.path), true);
    if (!snapshot.bytes.equals(file.bytes)) throw invalidTranscript();
  }
}

function parseTranscript(bytes: Uint8Array): { readonly sessionId: string; readonly rows: Record<string, unknown>[] } {
  if (bytes.byteLength < 1 || bytes.byteLength > MAXIMUM_BYTES) throw invalidTranscript();
  let sessionId: string | undefined;
  const rows: Record<string, unknown>[] = [];
  for (const line of new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n")) {
    if (line.trim() === "") continue;
    let value: unknown;
    try { value = JSON.parse(line); }
    catch { throw invalidTranscript(); }
    const row = record(value);
    if (row === undefined || typeof row["type"] !== "string") throw invalidTranscript();
    const id = row["sessionId"];
    if (id !== undefined) {
      if (typeof id !== "string" || !SESSION_ID.test(id) || (sessionId !== undefined && id !== sessionId)) throw invalidTranscript();
      sessionId = id;
    }
    rows.push(row);
  }
  if (sessionId === undefined || !rows.some(row => (row["type"] === "user" || row["type"] === "assistant")
    && row["sessionId"] === sessionId)) throw invalidTranscript();
  return { sessionId, rows };
}

async function readStableTranscript(path: string): Promise<Buffer> {
  return (await readTranscriptSnapshot(path)).bytes;
}

async function readTranscriptSnapshot(path: string, allowEmpty = false): Promise<{ readonly bytes: Buffer; readonly identity: Stats }> {
  if (await realpath(path) !== resolve(path)) throw invalidTranscript();
  const observed = await lstat(path);
  if (!observed.isFile() || observed.isSymbolicLink() || observed.nlink !== 1 || (!allowEmpty && observed.size < 1) || observed.size > MAXIMUM_BYTES) {
    throw invalidTranscript();
  }
  const flags = process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags);
  try {
    const before = await handle.stat();
    if (!sameFile(observed, before)) throw invalidTranscript();
    const bytes = Buffer.allocUnsafe(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw invalidTranscript();
      offset += bytesRead;
    }
    if (!sameFile(before, await handle.stat()) || !sameFile(before, await lstat(path)) || await realpath(path) !== resolve(path)) {
      throw invalidTranscript();
    }
    return { bytes, identity: before };
  } finally {
    await handle.close();
  }
}

async function optionalStat(path: string): Promise<Stats | undefined> {
  return lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
}

async function assertDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw invalidTranscript();
}

function sameFile(before: Stats, after: Stats): boolean {
  return after.isFile() && !after.isSymbolicLink() && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.nlink === after.nlink && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function configuredProjectKey(configured: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/u.test(configured)) throw invalidTranscript();
  return configured;
}

function digest(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function invalidTranscript(): Error {
  return claudeCodeError("CLAUDE_PORTABLE_TRANSCRIPT_INVALID", "The Claude session transcript is invalid or exceeds its bounds.", "session",
    { recovery: "Export the original task again after its native history has settled." });
}
