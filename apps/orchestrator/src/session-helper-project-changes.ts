import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { parseProjectRepository } from "@joko/contracts";
import { containsRecognizedCredential } from "@joko/core";
import type { ConnectionRecord, OperationalStore } from "@joko/store";
import type { BridgeToolCallContext } from "./mcp-router.js";
import { persistedLocale } from "./service-locale.js";
import { SessionHelperError } from "./session-helper-error.js";
import { registerProject, type ProjectRegistration } from "./session-helper-project-registration.js";
import { captureLocalProject as capture, hiddenWithProject, localProjectKey as key, projectIdentity, projectVisibilityMetadata, visibleProject } from "./session-helper-projects.js";
import type { ExtraDirectoryManager } from "./extra-directory-manager.js";
import { projectInfoAction, type ProjectInfoAction } from "./session-helper-project-profile.js";
import type { TaskControlPeerProjectAction } from "@joko/contracts";
import { receivePeerProject, sendPeerProject } from "./session-helper-peer-projects.js";
import type { CaptureTaskControl, PeerTaskOrigin } from "./task-control-peer.js";
import type { SessionHost } from "./session-host.js";
import type { WorkspaceService } from "./workspace-service.js";

export interface HelperProjectServices {
  store: OperationalStore;
  ssh?: {
    hostRevision(targetId: string, hostId: string): bigint;
    publish(previous: import("@joko/store").StoredTarget, current: import("@joko/store").StoredTarget, nameOnly: boolean): void;
  };
  workspaces?: WorkspaceService;
  directories?: { manager: ExtraDirectoryManager; refresh: (targetId: string) => Promise<void> };
  registration?: ProjectRegistration;
  run<T>(id: string, commit: () => Promise<T>): Promise<T>;
  approve: SessionHost["requestOwnerToolApproval"];
  revoke: (id: string, abort: () => void) => () => void;
  redact: (text: string) => string;
  publish: (id: string, root: string, name: string) => void;
}

const changed = () => new SessionHelperError("PRECONDITION_FAILED", "The registered project changed. Check list_projects again.");
const denied = () => new SessionHelperError("PERMISSION_DENIED", "The original task owner must approve this project change.");

type Action = "rename_project" | "remove_project" | "create_project";
type Receipt = { approved: false } | { approved: true; working_dir: string; project_path?: string; project_key?: string;
  device?: "local"; alias?: string | null; removed?: true };

function message(tool: Action, zh: boolean) {
  switch (tool) {
    case "rename_project": return zh ? ["更改项目显示名称？", "仅更改这台电脑上的显示名称，保留目录、任务和可见性。"] as const
      : ["Change the project display name?", "Only the display name changes on this computer. Folders, tasks and visibility stay the same."] as const;
    case "remove_project": return zh ? ["从侧栏移除项目？", "文件和名称保留，现有任务继续运行，仍可从对话中访问。"] as const
      : ["Remove the project from the sidebar?", "Keep files and names. Existing tasks keep running and remain accessible as chats."] as const;
    case "create_project": return zh ? ["在侧栏恢复项目？", "重新显示已登记的项目及其任务，目录和信任设置不变。"] as const
      : ["Restore the project in the sidebar?", "Show this registered project and its tasks with the existing directory and trust settings."] as const;
  }
}

export class HelperProjectChanges {
  readonly #pending = new Set<string>();
  constructor(private readonly services: HelperProjectServices) {}

  receive(input: TaskControlPeerProjectAction, origin: PeerTaskOrigin, assertCurrent: () => void) {
    return receivePeerProject(this.services, input, origin, assertCurrent);
  }

  remote(capture: CaptureTaskControl | undefined, device: string, action: ProjectInfoAction | "create_project",
    input: Readonly<Record<string, unknown>>, context: BridgeToolCallContext,
    owner: { connection: ConnectionRecord; assertCurrent: () => void; localOnly?: boolean }, signal?: AbortSignal) {
    return sendPeerProject(this.services, this.#pending, capture, device, action, input, context, owner, signal);
  }

  info(action: ProjectInfoAction, input: Readonly<Record<string, unknown>>, context: BridgeToolCallContext,
    owner: { connection: ConnectionRecord; assertCurrent: () => void; localOnly?: boolean }, signal?: AbortSignal) {
    return projectInfoAction(this.services, this.#pending, action, input, context, owner, signal);
  }

  async change(tool: Action, path: unknown, name: unknown, context: BridgeToolCallContext,
    owner: { connection: ConnectionRecord; assertCurrent: () => void }, signal?: AbortSignal,
    options: Readonly<Record<string, unknown>> = {}) {
    const { requestIdentity, effectIdentity, inputQueueItem: input } = context;
    const { connection, assertCurrent } = owner;
    const { store, approve, run, publish, redact, revoke } = this.services;
    assertCurrent();
    if (!input || !requestIdentity || !effectIdentity || !/^[a-f0-9]{64}$/u.test(requestIdentity)
      || !/^[a-f0-9]{64}$/u.test(effectIdentity)) throw denied();
    if (!(path === undefined && tool === "create_project") &&
      (typeof path !== "string" || path.length > 4096 || !isAbsolute(path) || /[\p{C}]/u.test(path))) {
      throw new SessionHelperError("INVALID_ARGS", "Use an exact registered working_dir on the task computer.");
    }
    if ((tool === "rename_project" || name !== undefined) && (typeof name !== "string" || name.trim().length > 80 || /[\p{C}]/u.test(name)
      || containsRecognizedCredential(name) || redact(name) !== name)) {
      throw new SessionHelperError("INVALID_ARGS", "Use a public name of up to 80 characters.");
    }
    const id = "helper-" + tool.replace("_", "-") + "-" + requestIdentity;
    const source = options["repository_url"];
    const repository = typeof source === "string" ? parseProjectRepository(source) : undefined;
    if (source !== undefined && (tool !== "create_project" || typeof source !== "string" || !repository
      || containsRecognizedCredential(source) || containsRecognizedCredential(repository.url) || redact(repository.url) !== repository.url)) {
      throw new SessionHelperError("INVALID_ARGS", "Use a Git repository address without credentials.");
    }
    const creationProfile = {
      ...(name !== undefined && { name }),
      ...(Object.hasOwn(options, "icon") && { icon: options.icon }),
      ...(Object.hasOwn(options, "directories") && { directories: options.directories })
    };
    const existing = tool === "create_project" ? store.findOperation(id) : undefined;
    const fresh = tool === "create_project" && (existing ? existing.kind === "register_project" : typeof path !== "string" ||
      !store.listTargets().some(row => visibleProject(row, true) && key(row.descriptor.workspaceRoot) === key(path)));
    if (repository && !fresh) throw new SessionHelperError("PRECONDITION_FAILED", "Choose an empty directory outside existing project registrations.");
    if (tool === "create_project" && !fresh && typeof path === "string" && Object.keys(creationProfile).length) {
      return projectInfoAction(this.services, this.#pending, tool,
        { project_key: "local:" + path, field: "profile", value: creationProfile }, context, owner, signal);
    }
    if (this.#pending.has(id)) throw new SessionHelperError("REQUEST_PENDING", "This project change is already in progress.");
    this.#pending.add(id);
    const revoked = new AbortController();
    const detach = revoke(connection.id, () => revoked.abort());
    try {
      const current = signal ? AbortSignal.any([signal, revoked.signal]) : revoked.signal;
      const check = () => { current.throwIfAborted(); assertCurrent(); };
      if (tool === "create_project") {
        if (fresh) {
          if (!this.services.registration) throw new SessionHelperError("HOST_NOT_READY", "Project registration is unavailable.");
          return await registerProject(this.services.registration, { store, approve, check, connection, signal: current,
            profile: creationProfile, repository, directories: this.services.directories?.manager,
            path: typeof path === "string" ? path : undefined, name: typeof name === "string" ? name.trim() : undefined,
            id, input, effectIdentity, sessionId: context.sessionId, generation: context.generation, redact });
        }
      }
      if (typeof path !== "string") throw changed();
      const displayName = (typeof name === "string" && name.trim()) || basename(path) || path;
      const alias = displayName === (basename(path) || path) ? null : displayName;
      const operation = { id, kind: tool, body: { effectIdentity, path, ...(tool === "rename_project" && { alias }), sessionId: context.sessionId,
        generation: context.generation, inputId: input.id, runId: input.runId, attemptId: input.attemptId } };
      const before = capture(store, path);
      const target = before.root.descriptor;
      let approved = false;
      if (!store.findOperation(id)) {
        const [title, detail] = message(tool, persistedLocale(store) === "zh-CN");
        approved = await approve({
          id: "helper-project-permission-" + randomUUID(), queueId: input.id, connectionId: connection.id,
          generation: context.generation, tool, assertCurrent: check, title,
          summary: [detail, redact(path), redact(target.displayName) + (tool === "rename_project" ? " → " + redact(displayName) : "")].join("\n")
        }, current);
      }
      check();
      return await run(target.id, async () => {
        check();
        if (approved && tool === "create_project") {
          if (await realpath(path).catch(() => undefined) !== path || !(await stat(path).catch(() => undefined))?.isDirectory()) throw changed();
          check();
        }
        let committed: bigint | undefined;
        const archivedAt = tool === "remove_project" ? Date.now() : undefined;
        const execution = store.runAuthorizedOperation<Receipt>(connection.id, connection.authKeyDigest, operation, () => {
          check();
          if (!approved) return { approved: false };
          if (capture(store, path).stamp !== before.stamp) throw changed();
          if (tool !== "rename_project") {
            for (const row of before.rows) {
              if (tool === "create_project" && row !== before.root && !hiddenWithProject(row)) continue;
              const next = projectVisibilityMetadata(row, archivedAt);
              if (!next) continue;
              const updated = store.upsertTarget(row.descriptor, next);
              if (row.descriptor.id === context.targetId) committed = updated.revision;
            }
            return tool === "remove_project" ? { approved: true, working_dir: path, removed: true }
              : { approved: true, working_dir: path, device: "local", project_path: path, project_key: "local:" + path };
          }
          if (target.displayName !== displayName) {
            committed = store.upsertTarget({ ...target, displayName }, before.root.metadata).revision;
          }
          return { approved: true, working_dir: path, alias };
        });
        if (!execution.value.approved) throw denied();
        if (committed !== undefined && tool === "rename_project") {
          publish(projectIdentity(before.root), path, displayName);
          if (target.id === context.targetId) context.acceptProjectRename?.(committed, displayName);
        } else if (committed !== undefined) context.acceptProjectVisibility?.(committed, archivedAt);
        return { ...execution.value, operation_id: id, replayed: execution.replayed };
      });
    } finally { detach(); this.#pending.delete(id); }
  }
}
