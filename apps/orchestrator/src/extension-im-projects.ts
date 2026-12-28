import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { OperationalStore, StoredTarget } from "@joko/store";
import type { ExtensionCatalogManager } from "./extension-catalog.js";
import { ExtensionTaskFailure, type ExtensionTaskOwner, type ExtensionTaskPermissionMode, type ExtensionTaskRoute } from "./extension-tasks.js";

export const extensionImProjectOperations = ["imProjects", "imProjectConfig", "confirmImPermission", "followImProject"] as const;
const mode = z.enum(["ask", "acceptEdits", "auto", "bypassPermissions"]);
const label = z.string().max(200).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).trim().min(1);
const conversation = z.strictObject({ kind: z.enum(["direct", "group"]), label });
const override = z.strictObject({ route: z.unknown().optional(), permissionMode: mode.optional(), permissionGrant: z.uuid().optional() });
const fail = (code: ConstructorParameters<typeof ExtensionTaskFailure>[0], message: string): never => { throw new ExtensionTaskFailure(code, message); };
const stamp = (value: unknown) => createHash("sha256").update(JSON.stringify(value,
  (_, item: unknown) => typeof item === "bigint" ? item.toString() : item)).digest("hex");
const GRANTS = "extension-im-project-grants";
export interface ExtensionImProjectBinding {
  readonly id: string;
  readonly approval: string;
  readonly permissionMode: ExtensionTaskPermissionMode;
  readonly grant?: string;
}
interface PermissionGrant {
  readonly approval: string;
  readonly mode: ExtensionTaskPermissionMode;
  readonly sessionId?: string;
}
interface Review {
  readonly owner: ExtensionTaskOwner;
  readonly project: ReturnType<ExtensionImProjects["read"]>;
  readonly conversationLabel: string; readonly group: boolean;
  readonly requestedPermission: ExtensionTaskPermissionMode;
  readonly tickets: Map<string, string>;
  readonly settle: (result: { granted: boolean; grant?: string }) => void;
}

/** Project delivery and owning plugin tasks are independent approvals. A
 * detached plugin never inherits an IM connection's or a chat's overrides. */
export class ExtensionImProjects {
  #pending?: Review;
  constructor(readonly options: {
    readonly store: OperationalStore;
    readonly catalog: Pick<ExtensionCatalogManager, "get">;
    readonly assertOwner: (owner: ExtensionTaskOwner) => void;
    readonly enabled: (extensionId: string, targetId: string) => boolean;
    readonly permissions: (id: string) => { revision: bigint; config: { permissionMode: ExtensionTaskPermissionMode } };
    readonly resolve: (owner: ExtensionTaskOwner, route?: unknown) => ExtensionTaskRoute;
    readonly allowed: (requested: string, configured: string) => boolean;
    readonly redact: (text: string) => string;
  }) {}
  available(id: string) {
    const extension = this.options.catalog.get(id);
    return extension.runtime?.targets === true && extension.permissions.some(item => item.id === "runtime-targets" && item.granted);
  }
  #eligible(id: string, { descriptor: target, metadata }: StoredTarget) {
    const state = metadata && typeof metadata === "object" && "state" in metadata ? metadata.state : undefined;
    return target.trusted && !target.managed && !target.remoteWorkspace && !["archived", "deleting", "error"].includes(String(state))
      && this.options.store.getBackend(target.backendId).descriptor.adapterKind !== "hosted"
      && this.options.enabled(id, target.id);
  }
  #assert(owner: ExtensionTaskOwner) {
    this.options.assertOwner(owner);
    if (!this.available(owner.extensionId)) fail("PERMISSION_DENIED", "Sharing IM projects requires separate target approval.");
  }
  list(owner: ExtensionTaskOwner) {
    this.#assert(owner);
    const projects = this.options.store.listTargets().filter(row => this.#eligible(owner.extensionId, row))
      .map(({ descriptor }) => ({ id: descriptor.id, label: descriptor.displayName, directory: descriptor.workspaceRoot }));
    return { projects };
  }
  read(owner: ExtensionTaskOwner, id: unknown) {
    this.#assert(owner);
    if (typeof id !== "string" || !id.trim() || id.includes("\0") || id.length > 4096) return fail("INVALID_REQUEST", "Select an IM project.");
    const target = this.options.store.listTargets().find(row => row.descriptor.id === id);
    if (!target || !this.#eligible(owner.extensionId, target)) return fail("PERMISSION_DENIED", "The shared project is unavailable.");
    const extension = this.options.catalog.get(owner.extensionId);
    const preferences = this.options.permissions(owner.extensionId);
    const global = this.options.store.findMessagingRoute("global");
    const shared = global?.backendId === target.descriptor.backendId ? global : undefined;
    if (shared?.planMode || shared?.modelSource) return fail("ROUTE_UNAVAILABLE", "The shared IM route requires its original controller or plan.");
    const permissionMode = shared?.permissionMode ?? "ask";
    const approval = stamp([owner.extensionId, owner.resourceId, owner.installation, extension.owner, extension.revision, extension.permissions,
      preferences.revision, target.descriptor.id, target.revision, target.descriptor.workspaceRoot, target.descriptor.backendId,
      shared?.revision, shared?.targetId, permissionMode]);
    return { id, label: target.descriptor.displayName, backendId: target.descriptor.backendId, extensionRevision: extension.revision,
      preferencesRevision: preferences.revision, ceiling: preferences.config.permissionMode, approval, permissionMode,
      route: shared?.providerId && shared.modelId ? { backendId: shared.backendId, providerId: shared.providerId, modelId: shared.modelId,
        effort: shared.effort, fastMode: shared.fastMode } : undefined };
  }
  #route(owner: ExtensionTaskOwner, project: ReturnType<ExtensionImProjects["read"]>, selected?: unknown) {
    const route = this.options.resolve(owner, selected ?? project.route);
    if (route.agentDeviceId || route.backendId !== project.backendId || this.options.store.getBackend(route.backendId).descriptor.adapterKind === "hosted")
      fail("ROUTE_UNAVAILABLE", "The selected model must run on the original local project Backend.");
    return route;
  }
  config(owner: ExtensionTaskOwner, id: unknown) {
    const project = this.read(owner, id);
    return { imProject: project.id, route: this.#route(owner, project), permissionMode: project.permissionMode };
  }
  #grantKey(approval: string, token: string) { return stamp([approval, token]); }
  #currentGrant(approval: string, key: string | undefined, requested: string, sessionId?: string) {
    const grant = key ? this.options.store.findSetting<PermissionGrant>("service", GRANTS, key)?.value : undefined;
    if (!grant || grant.approval !== approval || !this.options.allowed(requested, grant.mode)
      || grant.sessionId !== undefined && grant.sessionId !== sessionId)
      return fail("CONFIRMATION_REQUIRED", "Confirm the current project permission in plugin settings.");
    return grant;
  }
  select(owner: ExtensionTaskOwner, id: unknown, raw?: unknown, sessionId?: string) {
    const project = this.read(owner, id);
    const parsed = override.safeParse(raw === undefined ? {} : raw);
    if (!parsed.success || parsed.data.route === null) return fail("INVALID_REQUEST", "Invalid IM project override.");
    const selected = parsed.data;
    const permissionMode = selected.permissionMode ?? project.permissionMode;
    if (!this.options.allowed(permissionMode, project.ceiling)) return fail("PERMISSION_DENIED", "The IM request exceeds plugin task permissions.");
    const route = this.#route(owner, project, selected.route);
    const key = selected.permissionGrant && this.#grantKey(project.approval, selected.permissionGrant);
    const grant = !this.options.allowed(permissionMode, project.permissionMode)
      ? this.#currentGrant(project.approval, key, permissionMode, sessionId) : undefined;
    const binding: ExtensionImProjectBinding = { id: project.id, approval: project.approval, permissionMode, ...(grant && { grant: key }) };
    const current = (boundId = sessionId) => {
      const latest = this.read(owner, project.id);
      if (latest.approval !== project.approval || stamp(this.#route(owner, latest, selected.route)) !== stamp(route))
        fail("STALE_REVISION", "The original IM project changed.");
      if (grant) this.#currentGrant(project.approval, key, permissionMode, boundId);
    };
    return { binding, route, current, commit: (store: OperationalStore, taskId: string) => {
      current(taskId);
      if (grant && key) store.setSetting("service", GRANTS, key, { ...grant, sessionId: taskId });
    } };
  }
  assertDispatch(owner: ExtensionTaskOwner, binding: ExtensionImProjectBinding, task: {
    readonly id: string; readonly targetId: string; readonly permissionMode: string; readonly planMode: boolean;
  }) {
    const project = this.read(owner, binding.id);
    if (task.targetId !== binding.id || task.planMode || project.approval !== binding.approval
      || !this.options.allowed(task.permissionMode, binding.permissionMode) || !this.options.allowed(task.permissionMode, project.ceiling))
      fail("PERMISSION_DENIED", "The shared IM project authority changed.");
    if (!this.options.allowed(task.permissionMode, project.permissionMode)
      && this.#currentGrant(binding.approval, binding.grant, task.permissionMode, task.id).sessionId !== task.id)
      fail("PERMISSION_DENIED", "The original grant does not belong to this task.");
  }
  #live() {
    const review = this.#pending;
    if (!review) return;
    try { if (this.read(review.owner, review.project.id).approval === review.project.approval) return review; }
    catch { /* The original installation, approval or directory is gone. */ }
    review.settle({ granted: false });
  }
  async confirm(owner: ExtensionTaskOwner, id: unknown, permission: unknown, source: unknown) {
    const project = this.read(owner, id);
    const parsed = conversation.safeParse(source), requested = mode.safeParse(permission);
    if (!parsed.success || !requested.success || this.options.redact(parsed.data.label) !== parsed.data.label)
      return fail("INVALID_REQUEST", "A conversation and permission mode are required.");
    if (!this.options.allowed(requested.data, project.ceiling)) return fail("PERMISSION_DENIED", "The IM request exceeds plugin task permissions.");
    if (this.options.allowed(requested.data, project.permissionMode)) return { granted: true };
    if (this.#live()) return fail("TASK_BUSY", "A plugin IM permission request is already open.");
    return new Promise<{ granted: boolean; grant?: string }>(resolve => {
      const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(5 * 60_000)]);
      const abort = () => settle({ granted: false });
      const settle = (result: { granted: boolean; grant?: string }) => {
        signal.removeEventListener("abort", abort);
        if (this.#pending?.settle === settle) this.#pending = undefined;
        resolve(result);
      };
      this.#pending = { owner, project, settle, tickets: new Map(), conversationLabel: parsed.data.label,
        group: parsed.data.kind === "group", requestedPermission: requested.data };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  pending(extensionId: string, connectionId: string) {
    const review = this.#live();
    if (!review || review.owner.extensionId !== extensionId || !connectionId) return;
    const reviewId = review.tickets.get(connectionId) ?? randomUUID();
    review.tickets.set(connectionId, reviewId);
    return { reviewId, extensionRevision: { value: review.project.extensionRevision }, projectLabel: review.project.label,
      conversationLabel: review.conversationLabel, group: review.group, requestedPermission: review.requestedPermission,
      projectPermission: review.project.permissionMode };
  }
  decide(extensionId: string, connectionId: string, reviewId: string, extensionRevision: bigint,
    preferencesRevision: bigint, allow: boolean) {
    const review = this.#live();
    if (!review || review.owner.extensionId !== extensionId || !connectionId || review.tickets.get(connectionId) !== reviewId
      || review.project.extensionRevision !== extensionRevision || review.project.preferencesRevision !== preferencesRevision)
      return fail("STALE_REVISION", "Refresh the original plugin permission request.");
    if (!allow) { review.settle({ granted: false }); return; }
    const token = randomUUID(), approval = review.project.approval;
    this.options.store.setSetting("service", GRANTS, this.#grantKey(approval, token), { approval, mode: review.requestedPermission });
    review.settle({ granted: true, grant: token });
  }
}
