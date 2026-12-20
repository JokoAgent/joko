import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, extname, relative } from "node:path";
import { nativeFileActionSequence, workspaceFileMetadataRevision } from "@joko/contracts";
import type { DesktopWorkspaceFileSourceRequest, DesktopWorkspaceFileSourceResult } from "./channels.js";
import { NativeFileActionRequests, type NativeFileActionScope } from "./native-file-action-requests.js";

const identity = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/u;

interface VerifiedWorkspaceFileSource {
  readonly path: string;
  readonly metadataRevision: string;
  readonly isCurrent: () => boolean;
}

export interface NativeWorkspacePreviewHandle {
  readonly ready: Promise<boolean>;
  close(): void;
}

interface NativeWorkspaceFileSourceOptions {
  readonly resolveSource: (request: DesktopWorkspaceFileSourceRequest, signal: AbortSignal) => Promise<VerifiedWorkspaceFileSource>;
  readonly openPath: (path: string) => Promise<string>;
  readonly previewPath?: (path: string, owner: WorkspaceFileSourceOwner, assertCurrent: () => Promise<void>) => Promise<NativeWorkspacePreviewHandle>;
}

interface WorkspaceFileSourceOwner {
  isDestroyed(): boolean;
  isFocused(): boolean;
  once(event: "blur" | "close" | "hide" | "minimize", listener: () => void): unknown;
  removeListener(event: "blur" | "close" | "hide" | "minimize", listener: () => void): unknown;
}

export class NativeWorkspaceFileSource {
  readonly #requests = new NativeFileActionRequests<DesktopWorkspaceFileSourceResult>();
  readonly #previews = new Map<string, { requestId: string; abort: AbortController }>();
  readonly #options: NativeWorkspaceFileSourceOptions;
  #closed = false;

  constructor(options: NativeWorkspaceFileSourceOptions) { this.#options = options; }

  async execute(value: unknown, scope: NativeFileActionScope, owner: WorkspaceFileSourceOwner): Promise<DesktopWorkspaceFileSourceResult> {
    const input = parseRequest(value);
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const existing = this.#requests.replay(scope, input.requestId, digest);
    if (existing !== undefined) return existing === false ? { status: "cancelled" } : existing;
    const abort = new AbortController();
    const belongsToWindow = () => !this.#closed && !abort.signal.aborted && scope.isCurrent() && !owner.isDestroyed();
    const current = () => belongsToWindow() && owner.isFocused();
    if (!current()) return { status: "cancelled" };
    if (this.#requests.pendingCount >= 1_024) return { status: "failed" };
    if (input.action === "preview") {
      if (!this.#options.previewPath) return { status: "unavailable" };
      this.#previews.get(scope.id)?.abort.abort();
      this.#previews.set(scope.id, { requestId: input.requestId, abort });
      // The window can go to the tray or open a close dialog without destroying its document.
      const retire = () => this.cancel(input.requestId, scope.id);
      const events = ["close", "hide", "minimize"] as const;
      for (const event of events) owner.once(event, retire);
      abort.signal.addEventListener("abort", () => {
        for (const event of events) owner.removeListener(event, retire);
      }, { once: true });
    }
    // Refocusing the window cannot revive a gesture abandoned during source verification.
    const cancelOnBlur = () => abort.abort();
    const unwatch = () => {
      abort.signal.removeEventListener("abort", unwatch);
      owner.removeListener("blur", cancelOnBlur);
    };
    owner.once("blur", cancelOnBlur);
    abort.signal.addEventListener("abort", unwatch, { once: true });
    const result = Promise.resolve().then(async (): Promise<DesktopWorkspaceFileSourceResult> => {
      let source: VerifiedWorkspaceFileSource;
      try {
        if (!current()) return { status: "cancelled" };
        source = await this.#options.resolveSource(input, abort.signal);
        if (!current()) return { status: "cancelled" };
        if (input.action !== "preview" && extname(source.path).toLowerCase() !== ".pdf" || !await matchesVerifiedFile(source)) {
          return { status: current() ? "unavailable" : "cancelled" };
        }
        if (!current() || !source.isCurrent()) return { status: "cancelled" };
      } catch { return { status: current() ? "unavailable" : "cancelled" }; }
      try {
        if (input.action === "preview") {
          const handle = await this.#options.previewPath!(source.path, owner, async () => {
            if (!current() || !source.isCurrent() || !await matchesVerifiedFile(source) || !current() || !source.isCurrent()) {
              throw new Error("The original Workspace preview request retired.");
            }
            // The viewer may take focus only after its final asynchronous source check.
            unwatch();
          });
          let closed = false;
          const close = () => { if (!closed) { closed = true; handle.close(); } };
          abort.signal.addEventListener("abort", close, { once: true });
          if (!belongsToWindow() || !source.isCurrent()) { close(); return { status: "cancelled" }; }
          const ready = await handle.ready;
          if (!belongsToWindow() || !source.isCurrent()) { close(); return { status: "cancelled" }; }
          return { status: ready ? "previewed" : "unavailable" };
        }
        const target = input.action === "reveal" ? dirname(source.path) : source.path;
        unwatch();
        if (await this.#options.openPath(target) !== "") return { status: "failed" };
        return { status: input.action === "reveal" ? "revealed" : "opened" };
      } catch { return { status: belongsToWindow() ? "failed" : "cancelled" }; }
    }).finally(unwatch).then(receipt => {
      if (input.action === "preview" && receipt.status !== "previewed") {
        this.cancel(input.requestId, scope.id);
      }
      return receipt;
    });
    this.#requests.add(scope, input.requestId, digest, abort, result);
    return result;
  }

  cancel(requestId: string, scopeId: string): void {
    this.#requests.cancel(scopeId, requestId);
    const preview = this.#previews.get(scopeId);
    if (preview?.requestId === requestId) {
      this.#previews.delete(scopeId);
      preview.abort.abort();
    }
  }
  retireScope(scopeId: string): void {
    const preview = this.#previews.get(scopeId);
    if (preview) this.cancel(preview.requestId, scopeId);
    this.#requests.retireScope(scopeId);
  }
  cancelPending(): void {
    for (const [scopeId, preview] of this.#previews) this.cancel(preview.requestId, scopeId);
    this.#requests.cancelPending();
  }
  dispose(): void { this.#closed = true; this.cancelPending(); }
}

async function matchesVerifiedFile(source: VerifiedWorkspaceFileSource): Promise<boolean> {
  const canonical = await realpath(source.path);
  const info = await lstat(source.path);
  return info.isFile() && !info.isSymbolicLink() && relative(canonical, source.path) === ""
    && workspaceFileMetadataRevision(info) === source.metadataRevision;
}

function parseRequest(value: unknown): DesktopWorkspaceFileSourceRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("An original Workspace file request is required.");
  const { requestId, profileId, serverId, workspaceId, path, revision, action, ...extra } = value as Record<string, unknown>;
  if (Object.keys(extra).length !== 0 || typeof requestId !== "string" || nativeFileActionSequence(requestId) === undefined
    || typeof profileId !== "string" || !identity.test(profileId) || typeof serverId !== "string" || !identity.test(serverId)
    || typeof workspaceId !== "string" || !identity.test(workspaceId) || typeof path !== "string" || path.length > 32_768
    || action !== "preview" && !/\.pdf$/iu.test(path) || /[\\\u0000]/u.test(path) || path.split("/").some(part => part === "" || part === "." || part === "..")
    || typeof revision !== "string" || revision.trim() === "" || revision.length > 320
    || (action !== "open" && action !== "reveal" && action !== "preview")) {
    throw new TypeError("The original Workspace file request is invalid.");
  }
  return { requestId, profileId, serverId, workspaceId, path, revision, action };
}
