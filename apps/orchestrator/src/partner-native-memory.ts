import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, opendirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import type { AdapterEventMetadata, EventPayload, PartnerLearningReceipt } from "@joko/core";
import type { MakerMemoryEntry, OperationalStore } from "@joko/store";

const proofKey = "partner.memory.file-proofs.v1";
const maximumBytes = 256 * 1024;
const maximumEntries = 256;
const fingerprint = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
type Scope = { readonly partnerId: string; readonly targetId: string; readonly root: string };
type Proof = { readonly id: string; readonly sha: string };
type FileEntry = Proof & { readonly filename: string; readonly body: string; readonly updatedAt: number };
type Directory = { readonly home: string; readonly parent?: string; readonly memory?: string };

// Only the private, local, managed Partner home owns these files. An uploaded
// attachment, ordinary project, remote mount or imported-memory blob never does.
export function nativeMemoryScope(store: OperationalStore, partnerId: string, targetId: string): Scope | undefined {
  const { descriptor, metadata } = store.getTarget(targetId);
  if (!descriptor.trusted || !descriptor.managed || descriptor.remoteWorkspace || !isAbsolute(descriptor.workspaceRoot)
    || !metadata || typeof metadata !== "object" || !("kind" in metadata) || metadata.kind !== "partner_home"
    || !("partnerId" in metadata) || metadata.partnerId !== partnerId) return undefined;
  return { partnerId, targetId, root: descriptor.workspaceRoot };
}

function location(root: string) { return join(root, ".joko", "memory"); }
function eligible(name: string) {
  return !name.startsWith(".") && name.endsWith(".md") && name.length <= 255 && !/[/\\:\u0000-\u001f\u007f]/u.test(name)
    && !/^(?:README|USER)\.md$|^digest_/iu.test(name) && name.slice(0, -3).trim().length > 0;
}
function identity(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory() || stat.isSymbolicLink() || key(realpathSync.native(path)) !== key(resolve(path))) throw new Error("Unowned memory directory.");
  return [stat.dev, stat.ino, stat.birthtimeNs].join("/");
}
function directory(root: string): Directory {
  const home = identity(root);
  if (!home) throw new Error("Missing Partner home.");
  const parent = identity(join(root, ".joko"));
  return { home, parent, memory: parent && identity(location(root)) };
}
function sameRoot(previous: Directory, next: Directory) {
  return previous.home === next.home && (!previous.parent || previous.parent === next.parent)
    && (!previous.memory || previous.memory === next.memory);
}
function entryId(scope: Scope, root: Directory, filename: string) {
  return "native-memory:" + fingerprint(JSON.stringify([scope.partnerId, scope.targetId, root.home, key(filename)]));
}

function read(scope: Scope, root: Directory, filename: string): FileEntry {
  const path = join(location(scope.root), filename);
  const initial = lstatSync(path, { bigint: true });
  if (!initial.isFile() || initial.nlink !== 1n || initial.size > maximumBytes
    || key(realpathSync.native(path)) !== key(path)) throw new Error("Unowned native memory file.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const verify = (stat: typeof initial) => {
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== initial.dev || stat.ino !== initial.ino
        || stat.size !== initial.size || stat.mtimeNs !== initial.mtimeNs || stat.ctimeNs !== initial.ctimeNs) throw new Error("Memory changed.");
    };
    verify(fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(initial.size));
    let offset = 0;
    while (offset < bytes.length) {
      const size = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!size) throw new Error("Incomplete memory read.");
      offset += size;
    }
    verify(fstatSync(fd, { bigint: true }));
    verify(lstatSync(path, { bigint: true }));
    if (!sameRoot(root, directory(scope.root))) throw new Error("Memory owner changed.");
    return { filename, id: entryId(scope, root, filename), sha: fingerprint(bytes),
      body: new TextDecoder("utf-8", { fatal: true }).decode(bytes), updatedAt: Number(initial.mtimeMs) };
  } finally { closeSync(fd); }
}

function snapshot(scope: Scope, allowed?: ReadonlySet<string>) {
  const root = directory(scope.root), files = new Map<string, FileEntry>();
  if (root.memory) {
    const dir = opendirSync(location(scope.root));
    let size = 0, count = 0;
    try {
      for (let item = dir.readSync(); item; item = dir.readSync()) {
        if (++count > 2048) throw new Error("Memory scan budget exceeded.");
        if (!eligible(item.name) || allowed && !allowed.has(entryId(scope, root, item.name))) continue;
        const entry = read(scope, root, item.name);
        size += Buffer.byteLength(entry.body);
        if (size > 4 * 1024 * 1024 || files.size >= maximumEntries || files.has(key(item.name))) throw new Error("Memory snapshot unavailable.");
        files.set(key(item.name), entry);
      }
    } finally { dir.closeSync(); }
    if (!sameRoot(root, directory(scope.root))) throw new Error("Memory directory changed.");
  }
  return { root, files };
}

function titleOf({ filename, body }: FileEntry) {
  if (filename === "MEMORY.md") return "Core Memory";
  const text = body.trim(), front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  let title = "";
  if (front?.[1] && front[1].length <= 8192) {
    const doc = parseDocument(front[1], { schema: "core", prettyErrors: false });
    const field = !doc.errors.length && doc.get("title");
    if (typeof field === "string") title = field.trim();
  }
  title ||= /^#\s+(.+?)\s*$/mu.exec(text.slice(front?.[0].length ?? 0))?.[1]?.trim() || filename.slice(0, -3).replace(/[_-]+/gu, " ").trim();
  return Array.from(title.replace(/[\u0000-\u001f\u007f]+/gu, " ")).slice(0, 100).join("").trim();
}

// Proofs are private, content-addressed references only. Never copy a model's
// tool arguments into the memory store, or grant database edits to a file.
export function verifiedNativeMemories(store: OperationalStore, scope: Scope, requested?: string): MakerMemoryEntry[] {
  try {
    const record = store.findSetting<Proof[]>("service", scope.partnerId, proofKey);
    if (!record) return [];
    const proofs = new Map(record.value.filter(item => !requested || item.id === requested).map(item => [item.id, item.sha]));
    if (!proofs.size) return [];
    const { files } = snapshot(scope, new Set(proofs.keys()));
    return [...files.values()].flatMap(entry => {
      if (proofs.get(entry.id) !== entry.sha) return [];
      const kind = /^(user|feedback|reference)_/u.exec(entry.filename)?.[1];
      return [{ id: entry.id, targetId: scope.targetId, kind: kind === "user" || kind === "feedback" || kind === "reference" ? kind : "project",
        slug: entry.filename, title: titleOf(entry), body: entry.body, description: "", revision: record.revision,
        createdAt: entry.updatedAt, updatedAt: entry.updatedAt }];
    });
  } catch { return []; }
}

export function recordNativeMemory(store: OperationalStore, scope: Scope, proof: Proof, receipt: PartnerLearningReceipt, occurrenceId: string) {
  store.transaction(tx => {
    const prior = tx.findSetting<Proof[]>("service", scope.partnerId, proofKey)?.value ?? [];
    tx.setSetting("service", scope.partnerId, proofKey,
      [...prior.filter(item => item.id !== proof.id), { id: proof.id, sha: proof.sha }].slice(-maximumEntries));
    tx.addPartnerLearningReceipt(occurrenceId, receipt);
  });
}

type Call = { name: string; path?: string; completed?: boolean; confirmed?: boolean };
export interface NativeMemoryTurn {
  observe(event: EventPayload, metadata?: AdapterEventMetadata): void;
  confirmFileChange(id: string, destinations: readonly string[]): void;
  finish(completionId: string): void;
}

export function startNativeMemoryTurn(scope: Scope, adapter: string,
  save: (completionId: string, proof: Proof, receipt: PartnerLearningReceipt) => void): NativeMemoryTurn | undefined {
  const pi = adapter === "pi", claude = adapter === "claude-agent-sdk-stdio", codex = adapter === "codex";
  if (!pi && !claude && !codex) return undefined;
  const namespace = pi ? "pi" : claude ? "claude-code" : "codex.app_server";
  const before = snapshot(scope);
  const old = new Map([...before.files].map(([name, file]) => [name, file.body.trim() ? file.sha : undefined]));
  before.files.clear();
  const calls = new Map<string, Call>();
  const writes = new Map<string, { callId: string; filename: string; sha: string; root: Directory }>();
  let finished = false;
  function observeWrite(callId: string, destination: string) {
    if (writes.size >= maximumEntries || !destination.trim() || destination.length > 4096
      || /[\u0000-\u001f\u007f]/u.test(destination) || destination.split(/[\\/]/u).includes("..")) return;
    const filename = basename(destination);
    if (!eligible(filename) || key(dirname(resolve(scope.root, destination))) !== key(location(scope.root))) return;
    const root = directory(scope.root);
    if (!root.memory || !sameRoot(before.root, root)) return;
    const file = read(scope, root, filename);
    writes.set(key(filename), { callId, filename, sha: file.sha, root });
  }
  return {
    observe(event, metadata) {
      if (finished || metadata?.namespace !== namespace || event.type !== "tool_start" && event.type !== "tool_result") return;
      const { name, callId } = event;
      if (!callId || callId === "unknown-tool-call" || callId.length > 1024) return;
      const pending = calls.get(callId);
      if (event.type === "tool_start") {
        if (pending) { pending.confirmed = false; pending.completed = true; return; }
        if (calls.size >= 2048) return;
        if (codex) {
          if (name === "file_change") calls.set(callId, { name });
          return;
        }
        if (pi ? name !== "write" && name !== "edit" || metadata.fields["rpcEventType"] !== "tool_execution_start"
          : !["Write", "Edit", "MultiEdit"].includes(name)) return;
        try {
          const value: unknown = JSON.parse(event.input);
          if (!value || typeof value !== "object" || Array.isArray(value)) return;
          const path = (value as Record<string, unknown>)[pi ? "path" : "file_path"];
          if (typeof path === "string" && path.length <= 4096) calls.set(callId, { name, path });
        } catch { /* An incomplete display input is not proof of a path. */ }
        return;
      }
      if (!pending) return;
      if (pending.completed || pending.name !== name || event.isError || event.aborted
        || pi && metadata.fields["rpcEventType"] !== "tool_execution_end") {
        pending.completed = true; pending.confirmed = false; return;
      }
      pending.completed = true;
      if (pending.path) {
        try { observeWrite(callId, pending.path); pending.confirmed = true; } catch { /* Unavailable file. */ }
      }
    },
    confirmFileChange(id, destinations) {
      const call = calls.get(id);
      if (finished || !codex || !call?.completed || call.confirmed !== undefined || destinations.length > maximumEntries) return;
      call.confirmed = true;
      for (const destination of destinations) {
        try { observeWrite(id, destination); } catch { /* A missing sibling does not prove a write. */ }
      }
    },
    finish(completionId) {
      if (finished) return;
      finished = true;
      for (const [name, change] of writes) {
        if (!calls.get(change.callId)?.confirmed || old.get(name) === change.sha) continue;
        try {
          const file = read(scope, change.root, change.filename);
          if (file.sha !== change.sha || !file.body.trim() || file.body.includes("\0") || file.updatedAt < 0) continue;
          const title = titleOf(file);
          if (title) save(completionId, { id: file.id, sha: file.sha }, { kind: "memory", entryId: file.id, title,
            action: old.get(name) ? "updated" : "created" });
        } catch { /* A retired or replaced file never supplies another reply. */ }
      }
      calls.clear(); writes.clear();
    }
  };
}
