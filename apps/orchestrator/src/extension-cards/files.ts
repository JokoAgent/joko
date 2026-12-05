import { randomUUID } from "node:crypto";
import { readWorkerWorkspaceBinding } from "../collaboration-worker-workspace.js";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { OperationalStore } from "@joko/store";
import type { BridgeToolCallContext } from "../mcp-router.js";
import type { WorkspaceService } from "../workspace-service.js";
import type { ExtensionCardScope } from "./service.js";
import type { RemoteFileAuthority } from "../remote-execution-router.js";
import type { RemoteWorkspaceBinding } from "@joko/core";
import type { ExtraDirectoryManager } from "../extra-directory-manager.js";

export const EXTENSION_FILE_MAXIMUM = 256 * 1024 * 1024;
export const EXTENSION_DIRECTORY_FILE_MAXIMUM = 50 * 1024 * 1024;
export const EXTENSION_DIRECTORY_MAXIMUM = 500 * 1024 * 1024;
const TTL = 10 * 60_000, MAX_FILES = 500, MAX_SAVE_USES = 16, MAX_SAVE_BYTES = 512 * 1024 * 1024;
const PICKED_IO_TIMEOUT = 10_000, PICKED_CLOSE_TIMEOUT = 1_000, PICKED_READ_CHUNK = 256 * 1024;
const pickedClosures = new WeakMap<object, Promise<void>>();

/** Closing an original handle may itself wait for an OS read. Keep ownership of
 * that exact close, without making cancellation wait for the filesystem. */
async function closePickedHandle(handle: { close(): Promise<void> }): Promise<void> {
  let closing = pickedClosures.get(handle);
  if (!closing) {
    closing = Promise.resolve().then(() => handle.close()).catch(error => { pickedClosures.delete(handle); throw error; });
    pickedClosures.set(handle, closing);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closing.catch(() => undefined), new Promise<void>(resolve => {
      timer = setTimeout(resolve, PICKED_CLOSE_TIMEOUT); timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** A timeout abandons only this call. Any late resource still closes through
 * its original owner, and late data cannot continue a retired collection. */
async function pickedIo<T>(work: () => Promise<T>, signal?: AbortSignal,
  closeLate?: (value: T | undefined) => Promise<void>, assertCurrent?: () => void): Promise<T> {
  const current = () => { signal?.throwIfAborted(); assertCurrent?.(); };
  current();
  let timer: ReturnType<typeof setTimeout> | undefined, cancel: (() => void) | undefined;
  const pending = Promise.resolve().then(() => { current(); return work(); });
  const stopped = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(new Error("The picked directory I/O was cancelled."));
    signal?.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(() => reject(new Error("The picked directory I/O timed out.")), PICKED_IO_TIMEOUT); timer.unref();
    if (signal?.aborted) cancel();
  });
  try { const value = await Promise.race([pending, stopped]); current(); return value; }
  catch (error) {
    if (closeLate) void pending.then(value => closeLate(value), () => closeLate(undefined)).catch(() => undefined);
    throw error;
  } finally { if (timer) clearTimeout(timer); if (cancel) signal?.removeEventListener("abort", cancel); }
}
const EXCLUDED_DIRECTORIES = new Set(["node_modules", ".git", ".svn", ".hg", ".idea", ".vscode", ".ds_store", "__pycache__", ".next", ".turbo", ".cache"]);
const EXCLUDED_FILES = new Set([".ds_store", "thumbs.db", ".gitignore", ".gitattributes", ".npmrc"]);
const MAX_SCAN_ENTRIES = 100_000;
const MAX_SCAN_DEPTH = 128;
const excludedFile = (name: string) => {
  const lower = name.toLowerCase();
  return EXCLUDED_FILES.has(lower) || lower === ".env" || lower.startsWith(".env.");
};
const excludedDirectory = (name: string) => EXCLUDED_DIRECTORIES.has(name.toLowerCase()) || excludedFile(name);
export interface ExtensionFileWorkspace { readonly root: string; readonly assertCurrent: () => void; readonly remote?: RemoteFileAuthority; readonly signal?: AbortSignal;
  /** A native user selection retains its actual directory identity. */
  readonly assertBytesCurrent?: () => Promise<void>;
  readonly extraRoots?: readonly { readonly path: string; readonly access: "read_only" | "read_write" }[] }
interface PickedDirectoryScope { readonly kind: "user_pick"; readonly extensionId: string; readonly authorityKey: string; readonly selectionId: string }
type FileScope = ExtensionCardScope | PickedDirectoryScope;
interface File { readonly absolute: string; readonly relative: string; readonly size: number; readonly read?: (signal?: AbortSignal) => Promise<Uint8Array> }
interface Deposit { readonly owner: string; readonly expiresAt: number; readonly current: () => void; readonly root: string; readonly workspace: ExtensionFileWorkspace }
interface DirectoryDeposit extends Deposit { readonly files: readonly File[]; readonly picked?: true }
interface SaveDeposit extends Deposit { uses: number; bytes: number }
export interface ExtensionDirectoryTransfer { readonly files: readonly { readonly relPath: string; readonly size: number; read(signal?: AbortSignal): Promise<Uint8Array> }[] }
const owner = (scope: FileScope) => "kind" in scope
  ? JSON.stringify([scope.extensionId, scope.authorityKey, "user_pick", scope.selectionId])
  : JSON.stringify([scope.extensionId, scope.authorityKey, scope.sessionId, scope.sessionCreatedAt, scope.targetId]);
const matchesDirectoryOwner = (stored: string, scope: ExtensionCardScope) => {
  if (stored === owner(scope)) return true;
  const selected = JSON.parse(stored) as unknown[];
  return selected.length === 4 && selected[2] === "user_pick" && selected[0] === scope.extensionId && selected[1] === scope.authorityKey;
};
const samePath = (left: string, right: string) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
function within(root: string, file: string): boolean {
  const relative = path.relative(process.platform === "win32" ? root.toLowerCase() : root, process.platform === "win32" ? file.toLowerCase() : file);
  return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The host captures the actual task workspace; a remote path is never treated
 * as a local path. Registration and trust remain live throughout a transfer. */
export async function captureExtensionFileWorkspace(store: OperationalStore, workspaces: Pick<WorkspaceService, "listRegistrations">, context: BridgeToolCallContext,
  captureRemote?: (binding: RemoteWorkspaceBinding, signal?: AbortSignal) => Promise<RemoteFileAuthority>, signal?: AbortSignal,
  extraDirectories?: Pick<ExtraDirectoryManager, "resolveSelection" | "listForTarget">): Promise<ExtensionFileWorkspace> {
  const session = store.getSession(context.sessionId).descriptor, target = store.getTarget(context.targetId);
  const metadata = target.metadata as { workspaceId?: unknown } | undefined;
  const workerWorkspace = readWorkerWorkspaceBinding(store, session.id);
  const workspaceId = workerWorkspace?.workspaceId ?? session.worktree?.workspaceId ?? (typeof metadata?.workspaceId === "string" ? metadata.workspaceId : context.targetId);
  const registration = workspaces.listRegistrations().find(value => value.id === workspaceId);
  if (!registration || !registration.trusted || !target.descriptor.trusted) throw new Error("A trusted task workspace is required for file transfer.");
  const binding = JSON.stringify(target.descriptor.remoteWorkspace);
  const remote = registration.remote ? await captureRemote?.(registration.remote.binding, signal) : undefined;
  if (registration.remote && !remote) throw new Error("The remote file transport is unavailable.");
  // These approvals name paths on the service node. Never reinterpret them on
  // a remote machine merely because it uses the same spelling or path style.
  const selectedExtras = () => {
    if (registration.remote || !extraDirectories) return [];
    const calls = store.listQueueItems({ sessionId: context.sessionId, states: ["dispatching", "backend_accepted"], limit: 100 });
    const selections = calls.map(call => extraDirectories.resolveSelection(context.targetId, call.executionOverrides?.extraDirectoryIds));
    const available = selections.length ? selections[0]! : extraDirectories.listForTarget(context.targetId);
    return available.filter(directory => selections.every(selection => selection.some(value => value.id === directory.id && value.path === directory.path && value.access === directory.access)));
  };
  const extraSnapshot = selectedExtras(), extraIdentity = JSON.stringify(extraSnapshot, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
  const assertCurrent = () => {
    signal?.throwIfAborted(); remote?.assertCurrent();
    const current = store.getSession(context.sessionId).descriptor, selected = store.getTarget(context.targetId).descriptor;
    if (!workspaces.listRegistrations().includes(registration) || !registration.trusted || !selected.trusted || JSON.stringify(selected.remoteWorkspace) !== binding
      || current.createdAt !== session.createdAt || current.targetId !== context.targetId || current.binding.generation !== context.generation
      || current.archived || current.deletedAt !== undefined || current.worktree?.workspaceId !== session.worktree?.workspaceId
      || JSON.stringify(readWorkerWorkspaceBinding(store, current.id)) !== JSON.stringify(workerWorkspace)
      || store.findPendingSessionLifecycleCleanup(context.sessionId) || store.findSessionRuntimePolicy(context.sessionId)?.policy === "review_read_only") throw new Error("Extension file authority changed.");
    if (JSON.stringify(selectedExtras(), (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value) !== extraIdentity) throw new Error("Approved extension file directories changed.");
  };
  assertCurrent(); return { root: registration.root, assertCurrent, extraRoots: extraSnapshot.map(({ path, access }) => ({ path, access })), ...(remote ? { remote } : {}), ...(signal ? { signal } : {}) };
}

/** Short-lived host-only capabilities. File bytes and absolute paths never
 * enter the isolated page; receipts cannot be moved to another task/source. */
export class ExtensionFileDeposits {
  readonly #directories = new Map<string, DirectoryDeposit>();
  readonly #saves = new Map<string, SaveDeposit>();
  constructor(private readonly now: () => number = Date.now) {}
  #sweep(): void {
    for (const records of [this.#directories, this.#saves]) for (const [token, value] of records) if (value.expiresAt <= this.now()) records.delete(token);
  }
  retire(authorityKey: string): void {
    for (const records of [this.#directories, this.#saves]) for (const [token, value] of records) if ((JSON.parse(value.owner) as string[])[1] === authorityKey) records.delete(token);
  }
  async prepare(scope: FileScope, arguments_: Readonly<Record<string, unknown>>, workspace: ExtensionFileWorkspace, assertCurrent: () => void,
    preparationSignal?: AbortSignal): Promise<Readonly<Record<string, unknown>>> {
    if (arguments_.dir_deposit !== undefined || arguments_.save_deposit !== undefined) throw new Error("File receipts are issued by the host.");
    const { dir, save_dir, ...rest } = arguments_;
    if ("kind" in scope && save_dir !== undefined) throw new Error("A picked directory grants only a bounded read deposit.");
    const args: Record<string, unknown> = { ...rest };
    const picked = "kind" in scope && !workspace.remote;
    const current = () => { workspace.assertCurrent(); assertCurrent(); };
    const io = <T>(work: () => Promise<T>, closeLate?: (value: T | undefined) => Promise<void>) =>
      picked ? pickedIo(work, preparationSignal, closeLate, current) : work();
    current(); await io(() => workspace.assertBytesCurrent?.() ?? Promise.resolve()); current(); this.#sweep();
    if (this.#directories.size + this.#saves.size >= 256) throw new Error("Extension file capacity reached. Retry after current transfers finish.");
    const remote = workspace.remote, api = remote?.pathStyle === "posix" ? path.posix : remote?.pathStyle === "win32" ? path.win32 : path;
    const canonical = (value: string) => io(() => remote ? remote.files.realpath(value, workspace.signal) : realpath(value));
    const fold = (value: string) => api === path.win32 || !remote && process.platform === "win32" ? value.toLowerCase() : value;
    const isWithin = (parent: string, child: string) => {
      const relative = api.relative(fold(parent), fold(child));
      return relative === "" || relative !== ".." && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative);
    };
    const root = await canonical(workspace.root); current();
    const extraRoots = await Promise.all((workspace.extraRoots ?? []).map(async approved => {
      const resolved = await canonical(approved.path); current();
      if (!samePath(resolved, approved.path)) throw new Error("An approved extension directory changed.");
      return { path: resolved, access: approved.access };
    }));
    const resolve = async (value: unknown, write: boolean) => {
      if (typeof value !== "string" || !api.isAbsolute(value) || value.length > 4096 || value.includes("\0")) throw new Error("An absolute task workspace path is required.");
      const resolved = await canonical(value); current();
      if (!isWithin(root, resolved) && !extraRoots.some(approved => (!write || approved.access === "read_write") && isWithin(approved.path, resolved))) throw new Error("File transfers must remain inside the approved task workspace and its permitted directories.");
      return resolved;
    };
    const issued: string[] = [];
    try {
      if (dir !== undefined) {
        const directory = await resolve(dir, false), files: File[] = []; let total = 0;
        const approved = [root, ...extraRoots.map(value => value.path)].find(value => isWithin(value, directory))!;
        const protectedPath = (value: string) => api.relative(fold(approved), fold(value)).split(api.sep).some(excludedDirectory);
        if (protectedPath(directory)) throw new Error("The selected path is excluded from transfers.");
        const add = (absolute: string, relative: string, size: number) => {
          if (excludedFile(api.basename(absolute))) return;
          if (size > EXTENSION_DIRECTORY_FILE_MAXIMUM || files.length >= MAX_FILES || (total += size) > EXTENSION_DIRECTORY_MAXIMUM) throw new Error("Directory transfer exceeds its file or byte budget.");
          const read = remote ? async () => {
            current();
            const resolved = await canonical(absolute);
            if (await canonical(directory) !== directory || !isWithin(directory, resolved) || protectedPath(resolved)) throw new Error("The remote transfer path changed.");
            const before = await remote.files.stat(absolute, workspace.signal); current();
            if (before.kind !== "file" || before.size > EXTENSION_DIRECTORY_FILE_MAXIMUM) throw new Error("The remote transfer file changed.");
            const bytes = await remote.files.read({ path: absolute, maximumBytes: EXTENSION_DIRECTORY_FILE_MAXIMUM, ...(workspace.signal ? { signal: workspace.signal } : {}) }); current();
            const after = await remote.files.stat(absolute, workspace.signal); current();
            if (JSON.stringify(before) !== JSON.stringify(after) || bytes.byteLength !== before.size || await canonical(directory) !== directory || fold(await canonical(absolute)) !== fold(resolved)) throw new Error("The remote transfer file changed.");
            current(); return bytes;
          } : undefined;
          files.push({ absolute, relative, size, ...(read ? { read } : {}) });
        };
        const info = remote ? await remote.files.stat(directory, workspace.signal) : await io(() => lstat(directory)); current();
        let visited = 0;
        const seenDirectories = new Set<string>();
        const walk = async (absolute: string, depth = 0): Promise<void> => {
          current();
          if (++visited > MAX_SCAN_ENTRIES || depth > MAX_SCAN_DEPTH) throw new Error("The selected directory exceeds its scan budget.");
          const resolved = await canonical(absolute);
          if (await canonical(directory) !== directory || !isWithin(directory, resolved)) throw new Error("The transfer directory changed.");
          if (protectedPath(resolved) || seenDirectories.has(fold(resolved))) return;
          seenDirectories.add(fold(resolved));
          const boundedEntries = async () => {
            const handle = await io(() => opendir(absolute), late => late ? closePickedHandle(late) : Promise.resolve()), entries = [];
            try {
              while (true) {
                current(); const entry = await io(() => handle.read(), () => closePickedHandle(handle)); current(); if (!entry) break;
                if (entries.length + visited >= MAX_SCAN_ENTRIES) throw new Error("The selected directory exceeds its scan budget.");
                entries.push(entry);
              }
              return entries;
            } finally { await closePickedHandle(handle); }
          };
          const entries = remote ? await remote.files.list(absolute, workspace.signal) : await boundedEntries(); current();
          for (const entry of entries) {
            if (++visited > MAX_SCAN_ENTRIES) throw new Error("The selected directory exceeds its scan budget.");
            if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/") || entry.name.includes("\\")) throw new Error("The transfer directory entry is invalid.");
            const file = api.join(absolute, entry.name);
            const directoryEntry = "kind" in entry ? entry.kind === "directory" : entry.isDirectory(), fileEntry = "kind" in entry ? entry.kind === "file" : entry.isFile();
            if (directoryEntry && !excludedDirectory(entry.name)) await walk(file, depth + 1);
            else if (fileEntry && !excludedFile(entry.name)) {
              const info = remote ? await remote.files.stat(file, workspace.signal) : await io(() => lstat(file)); current();
              if ("kind" in info ? info.kind === "file" : info.isFile()) add(file, api.relative(directory, file).split(api.sep).join("/"), info.size);
            }
          }
        };
        if ("kind" in info ? info.kind === "file" : info.isFile()) add(directory, api.basename(directory), info.size);
        else if ("kind" in info ? info.kind === "directory" : info.isDirectory()) await walk(directory);
        else throw new Error("The transfer path must be a file or directory.");
        if (!files.length) throw new Error("No transferable files were found.");
        if ("kind" in scope && (files.some(file => Buffer.byteLength(file.relative) > 4096)
          || Buffer.byteLength(JSON.stringify(files.map(file => file.relative))) > 4 * 1024 * 1024 - 16_384)) {
          throw new Error("The selected directory exceeds its receipt metadata budget. Select a smaller directory.");
        }
        await io(() => workspace.assertBytesCurrent?.() ?? Promise.resolve()); current(); const token = randomUUID(); issued.push(token);
        if (picked) preparationSignal?.throwIfAborted();
        this.#directories.set(token, { owner: owner(scope), expiresAt: this.now() + TTL, current, root: directory, workspace, files, ...(picked ? { picked: true } : {}) });
        args.dir_deposit = { token, file_count: files.length, total_bytes: total, rel_paths: files.map(file => file.relative) };
      }
      if (save_dir !== undefined) {
        const directory = await resolve(save_dir, true), info = remote ? await remote.files.stat(directory, workspace.signal) : await lstat(directory); current();
        if (!("kind" in info ? info.kind === "directory" : info.isDirectory())) throw new Error("The save path must be an existing directory.");
        const token = randomUUID(); issued.push(token);
        this.#saves.set(token, { owner: owner(scope), expiresAt: this.now() + TTL, current, root: directory, workspace, uses: MAX_SAVE_USES, bytes: MAX_SAVE_BYTES });
        args.save_deposit = { token, dir_name: api.basename(directory) };
      }
      current(); return args;
    } catch (error) { for (const token of issued) { this.#directories.delete(token); this.#saves.delete(token); } throw error; }
  }
  #currentDirectory(scope: ExtensionCardScope, token: string): DirectoryDeposit | undefined {
    this.#sweep(); const entry = this.#directories.get(token);
    if (!entry || !matchesDirectoryOwner(entry.owner, scope)) return;
    entry.current();
    return entry;
  }

  directoryFileCount(scope: ExtensionCardScope, token: string): number | undefined {
    return this.#currentDirectory(scope, token)?.files.length;
  }

  pickedDirectoryToken(extensionId: string, authorityKey: string, selectionId: string): string | undefined {
    this.#sweep();
    const expected = owner({ kind: "user_pick", extensionId, authorityKey, selectionId });
    for (const [token, entry] of this.#directories) {
      if (entry.picked && entry.owner === expected) return token;
    }
    return undefined;
  }

  take(scope: ExtensionCardScope, token: string): ExtensionDirectoryTransfer | undefined {
    const entry = this.#currentDirectory(scope, token);
    if (!entry) return;
    this.#directories.delete(token);
    return { files: entry.files.map(file => ({ relPath: file.relative, size: file.size, read: async (signal?: AbortSignal) => {
      const current = () => { entry.current(); if (entry.picked) signal?.throwIfAborted(); };
      const io = <T>(work: () => Promise<T>, closeLate?: (value: T | undefined) => Promise<void>) =>
        entry.picked ? pickedIo(work, signal, closeLate, current) : work();
      current();
      await io(() => entry.workspace.assertBytesCurrent?.() ?? Promise.resolve()); current();
      if (file.read) return file.read(signal);
      if (!samePath(await io(() => realpath(entry.root)), entry.root) || !within(entry.root, await io(() => realpath(file.absolute)))) throw new Error("The transferred file changed.");
      const handle = await io(() => open(file.absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)), late => late ? closePickedHandle(late) : Promise.resolve());
      try {
        const before = await io(() => handle.stat(), () => closePickedHandle(handle)), actual = await io(() => stat(file.absolute)); current();
        if (!before.isFile() || before.size > EXTENSION_DIRECTORY_FILE_MAXIMUM || actual.dev !== before.dev || actual.ino !== before.ino
          || !samePath(await io(() => realpath(entry.root)), entry.root) || !within(entry.root, await io(() => realpath(file.absolute)))) throw new Error("The transferred file changed.");
        const bytes = Buffer.alloc(before.size); let offset = 0;
        while (offset < bytes.byteLength) {
          current(); const length = entry.picked ? Math.min(PICKED_READ_CHUNK, bytes.byteLength - offset) : bytes.byteLength - offset;
          const read = await io(() => handle.read(bytes, offset, length, offset), () => closePickedHandle(handle));
          if (!read.bytesRead) break; offset += read.bytesRead;
        }
        const after = await io(() => handle.stat(), () => closePickedHandle(handle)), actualAfter = await io(() => stat(file.absolute)); current();
        if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || actualAfter.dev !== before.dev || actualAfter.ino !== before.ino
          || !samePath(await io(() => realpath(entry.root)), entry.root) || !within(entry.root, await io(() => realpath(file.absolute)))) throw new Error("The transferred file changed.");
        await io(() => entry.workspace.assertBytesCurrent?.() ?? Promise.resolve()); current();
        return bytes;
      } finally { if (entry.picked) await closePickedHandle(handle); else await handle.close(); }
    } })) };
  }

  async preparePickedDirectory(input: { readonly extensionId: string; readonly authorityKey: string; readonly selectionId: string;
    readonly directory: string; readonly assertCurrent: () => void; readonly assertDirectoryCurrent: () => Promise<void>; readonly assertSelectionCurrent?: () => void; readonly signal?: AbortSignal }) {
    const { extensionId, authorityKey, selectionId, directory, assertCurrent, assertDirectoryCurrent } = input;
    let selectionCurrent = input.assertSelectionCurrent;
    const current = () => { assertCurrent(); selectionCurrent?.(); };
    let result: Readonly<Record<string, unknown>>;
    try {
      result = await this.prepare({ kind: "user_pick", extensionId, authorityKey, selectionId },
        { dir: directory }, { root: directory, assertCurrent: current, assertBytesCurrent: assertDirectoryCurrent }, current, input.signal);
    } finally { selectionCurrent = undefined; }
    const receipt = result.dir_deposit as { token: string; file_count: number; total_bytes: number; rel_paths: string[] };
    return { token: receipt.token, fileCount: receipt.file_count, totalBytes: receipt.total_bytes, relativePaths: receipt.rel_paths, expiresAt: this.now() + TTL };
  }
  async write(scope: ExtensionCardScope, token: string, suggested: string, bytes: Uint8Array, current: () => void): Promise<string | undefined> {
    this.#sweep(); const entry = this.#saves.get(token);
    if (!entry || entry.owner !== owner(scope) || entry.uses <= 0 || entry.bytes < bytes.byteLength || bytes.byteLength > EXTENSION_FILE_MAXIMUM) return;
    entry.current(); current();
    // Reserve synchronously, so concurrent downloads cannot exceed the budget.
    entry.uses--; entry.bytes -= bytes.byteLength;
    const name = sanitizeExtensionSaveName(suggested), extension = path.extname(name), stem = name.slice(0, name.length - extension.length);
    const remote = entry.workspace.remote;
    if (remote) {
      const api = remote.pathStyle === "win32" ? path.win32 : path.posix;
      for (let index = 0; index < 10_000; index++) {
        entry.current(); current();
        if (await remote.files.realpath(entry.root, entry.workspace.signal) !== entry.root) return;
        const candidate = index ? `${stem} (${index})${extension}` : name, target = api.join(entry.root, candidate);
        let existing;
        try { existing = await remote.files.stat(target, entry.workspace.signal); } catch { entry.current(); current(); }
        if (existing) continue;
        entry.current(); current();
        // The transport performs exclusive creation at the target host. A lost
        // acknowledgement is never reissued under a different filename.
        await remote.files.write({ path: target, content: bytes, createOnly: true, ...(entry.workspace.signal ? { signal: entry.workspace.signal } : {}) });
        entry.current(); current();
        const actual = await remote.files.stat(target, entry.workspace.signal);
        if (actual.kind !== "file" || actual.size !== bytes.byteLength || await remote.files.realpath(entry.root, entry.workspace.signal) !== entry.root || await remote.files.realpath(target, entry.workspace.signal) !== target) throw new Error("The remote save destination changed.");
        entry.current(); current(); return candidate;
      }
      return;
    }
    for (let index = 0; index < 10_000; index++) {
      entry.current(); current(); if (!samePath(await realpath(entry.root), entry.root)) return;
      const candidate = index ? `${stem} (${index})${extension}` : name, target = path.join(entry.root, candidate);
      let handle;
      try { handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o666); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") continue; throw error; }
      const opened = await handle.stat(); let accepted = false;
      try {
        const validate = async () => {
          entry.current(); current(); const actual = await stat(target);
          if (!opened.isFile() || !samePath(await realpath(entry.root), entry.root) || !samePath(path.dirname(await realpath(target)), entry.root)
            || actual.dev !== opened.dev || actual.ino !== opened.ino) throw new Error("The save destination changed.");
          entry.current(); current();
        };
        await validate(); await handle.writeFile(bytes); await validate(); await handle.close(); accepted = true;
        return candidate;
      } finally {
        if (!accepted) {
          await handle.truncate(0).catch(() => undefined); await handle.close().catch(() => undefined);
          const actual = await lstat(target).catch(() => undefined);
          if (actual?.dev === opened.dev && actual?.ino === opened.ino) await unlink(target).catch(() => undefined);
        }
      }
    }
    return;
  }
}
export function sanitizeExtensionSaveName(raw: string): string {
  let name = (raw.split(/[\\/]/u).at(-1) ?? "").replace(/[\u0000-\u001f<>:"|?*]/gu, "").replace(/^\.+/u, "").replace(/[. ]+$/u, "").trim();
  if (!name) return "download";
  name = name.slice(-128);
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name) ? `_${name}` : name;
}

export function extensionFileToolSchema(inputSchema: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return { ...inputSchema, properties: { ...(inputSchema.properties as Record<string, unknown> | undefined),
    dir: { type: "string", description: "Absolute file or directory in the task workspace to transfer to this plugin. The host sends file bytes directly; the plugin receives only a short-lived receipt." },
    save_dir: { type: "string", description: "Existing absolute directory in the task workspace for downloaded files. The host saves without overwriting existing files; the plugin receives only a short-lived receipt." } } };
}
