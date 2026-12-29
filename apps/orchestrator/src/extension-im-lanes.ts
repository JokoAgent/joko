import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { mkdir, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { OperationalStore, PartnerProfileRecord, PartnerStore, StoredSession } from "@joko/store";
import type { PartnerManager } from "./partner-manager.js";
import type { PartnerChannelSource } from "./partner-glance-channel.js";
import type { SessionHost } from "./session-host.js";
import { ExtensionTaskFailure, type ExtensionTaskOwner, type ExtensionTaskRoute } from "./extension-tasks.js";
import { sameTaskModel, type ExtensionModelAssignment, type ExtensionModelBinding, type ExtensionTaskModels } from "./extension-task-models.js";

const BINDINGS = "extension-im-bindings.v1", CHANNELS = "extension-im-channels.v1", RESTARTS = "extension-im-restarts.v1";
const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const id = z.string().min(1).max(256).refine(value => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const label = z.string().trim().min(1).max(160).refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && Array.from(value).length <= 80);
const sender = id.refine(value => value.length <= 128);
const candidate = z.strictObject({ senderId: sender, routeKey: id, label });
const reference = z.strictObject({ botId: id, routeKey: id });
const change = { ...reference.shape, expectedRevision: z.number().int().positive().safe() };
const requests = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("listBindings") }),
  z.strictObject({ kind: z.literal("setPairingCandidates"), candidates: z.array(candidate).max(10) }),
  z.strictObject({ kind: z.literal("reportStatus"), botId: id, status: z.enum(["idle", "connecting", "connected", "offline", "error"]),
    detail: z.string().max(512).optional() }),
  z.strictObject({ kind: z.literal("ensureLane"), ...reference.shape, senderId: sender.optional(), title: id.optional(),
    chatType: z.enum(["direct", "group"]), target: z.enum(["channel", "canonical"]).optional(), permissionMode: z.string().optional(),
    routeOverride: z.strictObject({ route: z.unknown(), permissionMode: z.string().optional() }).optional() }),
  z.strictObject({ kind: z.literal("listLanes"), botId: id }),
  z.strictObject({ kind: z.literal("resetLane"), ...change }),
  z.strictObject({ kind: z.literal("archiveLane"), ...change }),
  z.strictObject({ kind: z.literal("setLaneModel"), ...change, route: z.unknown() })
]);
export const extensionImOperations = requests.options.map(schema => schema.shape.kind.value);
type Candidate = z.infer<typeof candidate> & { readonly candidateId: string };
type Reference = z.infer<typeof reference>;
type Ensure = Extract<z.infer<typeof requests>, { kind: "ensureLane" }>;
interface Lane extends Reference {
  readonly sessionId: string; readonly chatType: "direct" | "group"; readonly target: "canonical" | "channel";
  readonly modelBinding?: ExtensionModelBinding;
  readonly title: string; readonly isOwnerLane: boolean; readonly revision: number; readonly routeOverride?: ExtensionTaskRoute;
  readonly archivedAt?: string;
}
interface Binding {
  readonly approval: string;
  readonly extensionId: string; readonly installation: string; readonly resourceId: string; readonly botId: string;
  readonly id: string; readonly generation: string; readonly enabled: boolean; readonly owner?: Candidate; readonly lanes: readonly Lane[];
}
export interface ExtensionImAdmission extends Reference {
  readonly sessionId: string; readonly bindingId: string; readonly generation: string; readonly revision: number;
  readonly isOwnerLane: boolean; readonly target: Lane["target"]; readonly chatType: Lane["chatType"];
}
interface Channel {
  readonly generation: string; readonly routeKey: string; readonly targetId: string;
  readonly directory?: { readonly path: string; readonly dev: number; readonly ino: number };
}
export interface ExtensionImPartners {
  readonly profiles: Pick<PartnerStore, "listPartners" | "getPartner" | "getSessionLink">;
  readonly partners: Pick<PartnerManager, "ensureChannel" | "canonicalCaller">;
}
const active = (partner: PartnerProfileRecord) => partner.lifecycle === "active" && partner.initializationState === "ready" && !partner.pauseCleanupPending;
const denied = (message: string): never => { throw new ExtensionTaskFailure("PERMISSION_DENIED", message); };
const stale = (): never => { throw new ExtensionTaskFailure("STALE_REVISION", "The original IM connection, task or Partner changed."); };
const invalid = (): never => { throw new ExtensionTaskFailure("INVALID_REQUEST", "Invalid plugin IM request."); };
const channelKey = (binding: Binding, routeKey: string) => "plugin-im:" + hash([binding.generation, routeKey]);
const bindingKey = (owner: ExtensionTaskOwner, botId: string) => hash([owner.extensionId, owner.resourceId, owner.installation, botId]);

export function isExtensionImChannel(store: OperationalStore, sessionId: string): boolean {
  return store.findSetting("service", CHANNELS, sessionId) !== undefined;
}

/** Plugin reports and host approvals are separate authorities. Only the host
 * can turn an untrusted sender/route candidate into a paired direct chat. */
export class ExtensionImLanes {
  readonly #candidates = new Map<string, { readonly owner: ExtensionTaskOwner; readonly items: readonly Candidate[] }>();
  readonly #status = new Map<string, { readonly status: string; readonly detail: string }>();
  constructor(readonly options: ExtensionImPartners & {
    readonly store: OperationalStore; readonly host: SessionHost; readonly directory: string;
    readonly assertOwner: (owner: ExtensionTaskOwner) => void; readonly assertProject: (extensionId: string, sessionId: string) => void;
    readonly approval: (id: string) => string; readonly assertTarget: (extensionId: string, targetId: string) => void;
    readonly redact: (text: string) => string; readonly route: (input: unknown) => ExtensionTaskRoute;
    readonly models: ExtensionTaskModels;
    readonly channelInput: (sessionId: string, generation: string, runId: string) => string | undefined;
  }) {}

  #get(owner: ExtensionTaskOwner, botId: string) {
    return this.options.store.findSetting<Binding>("service", BINDINGS, bindingKey(owner, botId));
  }
  #binding(owner: ExtensionTaskOwner, botId: string): Binding {
    this.options.assertOwner(owner);
    const binding = this.#get(owner, botId)?.value;
    if (!binding?.enabled || binding.approval !== this.options.approval(owner.extensionId) || binding.extensionId !== owner.extensionId || binding.resourceId !== owner.resourceId
      || binding.installation !== owner.installation || binding.botId !== botId) return denied("This plugin has no matching IM binding.");
    if (!active(this.options.profiles.getPartner(botId))) return denied("The bound Partner is inactive.");
    return binding;
  }
  #pairs(owner: ExtensionTaskOwner): readonly Candidate[] {
    const reported = this.#candidates.get(owner.extensionId);
    if (!reported || reported.owner.resourceId !== owner.resourceId || reported.owner.installation !== owner.installation) return [];
    try { this.options.assertOwner(reported.owner); return reported.items; } catch { return []; }
  }
  settings(owner: ExtensionTaskOwner, extensionRevision: bigint) {
    this.options.assertOwner(owner);
    const approval = this.options.approval(owner.extensionId);
    return { extensionRevision: { value: extensionRevision },
      candidates: this.#pairs(owner).map(({ label, candidateId }) => ({ label, candidateId })),
      partners: this.options.profiles.listPartners().flatMap(profile => {
        const row = this.#get(owner, profile.id), bound = row?.value.enabled === true && row.value.approval === approval;
        if (!bound && !active(profile)) return [];
        const status = bound && this.#status.get(row!.value.generation);
        return [{ partnerId: profile.id, displayName: profile.displayName, partnerRevision: { value: profile.revision },
          bindingRevision: { value: row?.revision ?? 0n }, bound, ownerPaired: bound && !!row?.value.owner,
          ownerLabel: bound ? row?.value.owner?.label ?? "" : "", status: status ? status.status : "idle", statusDetail: status ? status.detail : "" }];
      }) };
  }
  configure(owner: ExtensionTaskOwner, input: { partnerId: string; partnerRevision: bigint; bindingRevision: bigint; enabled: boolean; ownerCandidateId?: string }) {
    this.options.assertOwner(owner);
    const profile = this.options.profiles.getPartner(input.partnerId), existing = this.#get(owner, profile.id);
    if (profile.revision !== input.partnerRevision || (existing?.revision ?? 0n) !== input.bindingRevision) stale();
    if (input.enabled && !active(profile)) denied("Only a ready Partner can accept a new IM connection.");
    const paired = input.ownerCandidateId === undefined ? undefined : this.#pairs(owner).find(item => item.candidateId === input.ownerCandidateId);
    if (input.ownerCandidateId !== undefined && (!paired || !input.enabled)) stale();
    const approval = this.options.approval(owner.extensionId);
    if (existing?.value.approval === approval && existing.value.enabled === input.enabled && (!input.enabled || paired?.senderId === existing.value.owner?.senderId
      && paired?.routeKey === existing.value.owner?.routeKey)) return;
    const binding: Binding = { approval, id: randomUUID(), generation: randomUUID(), extensionId: owner.extensionId,
      resourceId: owner.resourceId, installation: owner.installation, botId: profile.id, enabled: input.enabled,
      ...(paired && { owner: paired }), lanes: [] };
    this.options.assertOwner(owner);
    this.options.store.setSetting("service", BINDINGS, bindingKey(owner, profile.id), binding);
    if (existing) this.#status.delete(existing.value.generation);
  }
  #task(binding: Binding, lane: Lane): StoredSession {
    const task = this.options.store.getSession(lane.sessionId), session = task.descriptor;
    if (session.archived || session.deletedAt !== undefined || session.remoteWorkspace || !this.options.store.getTarget(session.targetId).descriptor.trusted
      || this.options.store.getBackend(session.backendId).descriptor.adapterKind === "hosted") return denied("The plugin IM lane is no longer local and active.");
    if (lane.target === "canonical") {
      if (!lane.isOwnerLane || !binding.owner || binding.owner.routeKey !== lane.routeKey || lane.chatType !== "direct"
        || this.options.partners.canonicalCaller(session.id).id !== binding.botId) return denied("The private Partner task requires its paired direct chat.");
    } else {
      const channel = this.options.store.findSetting<Channel>("service", CHANNELS, session.id)?.value;
      if (channel?.generation !== binding.generation || channel.routeKey !== lane.routeKey || channel.targetId !== session.targetId
        || session.permissionMode !== "ask") return denied("The original plugin channel has changed.");
      if (lane.isOwnerLane) {
        const link = this.options.profiles.getSessionLink(session.id);
        if (link?.role !== "channel" || link.partnerId !== binding.botId || link.channelKey !== channelKey(binding, lane.routeKey)
          || this.options.profiles.getPartner(binding.botId).homeTargetId !== session.targetId) return stale();
      } else {
        if (!channel.directory) return stale();
        this.#assertDirectory(channel.targetId, channel.directory);
      }
    }
    this.options.assertProject(binding.extensionId, session.id);
    return task;
  }
  capture(owner: ExtensionTaskOwner, raw: unknown, taskId?: string): ExtensionImAdmission {
    const parsed = reference.safeParse(raw); if (!parsed.success) return invalid();
    const binding = this.#binding(owner, parsed.data.botId), lane = binding.lanes.find(item => item.routeKey === parsed.data.routeKey);
    if (!lane || taskId !== undefined && taskId !== lane.sessionId) return denied("That task is outside the original plugin IM lane.");
    this.#task(binding, lane);
    return { ...parsed.data, sessionId: lane.sessionId, bindingId: binding.id, generation: binding.generation,
      revision: lane.revision, target: lane.target, chatType: lane.chatType, isOwnerLane: lane.isOwnerLane };
  }
  task(owner: ExtensionTaskOwner, admission: ExtensionImAdmission, taskId: string, dispatch = false): StoredSession {
    const binding = this.#binding(owner, admission.botId), lane = binding.lanes.find(item => item.routeKey === admission.routeKey);
    if (!lane || binding.id !== admission.bindingId || binding.generation !== admission.generation || lane.sessionId !== admission.sessionId
      || lane.sessionId !== taskId || lane.target !== admission.target || lane.isOwnerLane !== admission.isOwnerLane
      || admission.chatType !== undefined && lane.chatType !== admission.chatType
      || dispatch && (this.restarting(taskId) || lane.revision !== admission.revision)) return stale();
    const task = this.#task(binding, lane);
    if (dispatch && lane.target === "channel") {
      const current = this.options.host.getSessionRuntimeControl(taskId);
      if (!current.effective || current.pending) return stale();
      if (lane.modelBinding || lane.routeOverride) this.options.models.assertBound(taskId, current.effective, lane.modelBinding);
    }
    return task;
  }
  assertSender(owner: ExtensionTaskOwner, admission: ExtensionImAdmission, relay: unknown): void {
    const binding = this.#binding(owner, admission.botId);
    if (!admission.isOwnerLane) return;
    const parsed = z.object({ sender: z.object({ id: sender }) }).safeParse(relay);
    if (!parsed.success || !binding.owner || binding.owner.senderId !== parsed.data.sender.id
      || binding.owner.routeKey !== admission.routeKey) denied("The sender does not match the paired direct chat.");
  }
  restarting(sessionId: string): boolean { return !!this.options.store.findSetting("service", RESTARTS, sessionId); }
  glanceChannels(partnerId: string): PartnerChannelSource[] {
    const result: PartnerChannelSource[] = [];
    for (const row of this.options.store.listSettings("service", BINDINGS)) {
      const saved = row.value as Binding | null;
      if (!saved?.enabled || saved.botId !== partnerId) continue;
      const { extensionId, installation, resourceId } = saved;
      let binding: Binding;
      try {
        binding = this.#binding({ extensionId, installation, resourceId, signal: new AbortController().signal, assertCurrent() {} }, partnerId);
      } catch { continue; } // A retired installation or revoked permission invalidates only this connection.
      if (binding.id !== saved.id || binding.generation !== saved.generation) continue;
      const connectionKey = hash([extensionId, installation, resourceId, binding.id, binding.generation]);
      for (const [index, lane] of binding.lanes.entries()) {
        if (lane.botId !== partnerId || lane.target !== "channel" || this.restarting(lane.sessionId)) continue;
        try {
          const session = this.#task(binding, lane).descriptor;
          if (!session.hidden || this.#public(lane).archived) continue;
          const title = lane.title.includes(lane.routeKey) ? "" : this.options.redact(lane.title).trim();
          result.push({ partnerId, sessionId: session.id, targetId: session.targetId, generation: session.binding.generation,
            title: title || `${extensionId} · ${index + 1}`, displayName: extensionId, connectionKey, installationId: installation,
            bindingKey: hash([connectionKey, lane.routeKey, lane.revision, lane.sessionId]),
            userText: runId => this.options.channelInput(session.id, binding.generation, runId) });
        } catch { continue; } // Project access and the guest directory can change independently of the binding.
      }
    }
    return result;
  }
  #public(lane: Lane) {
    const { archivedAt, modelBinding: _binding, ...fields } = lane;
    const archived = archivedAt !== undefined && archivedAt === this.#lastMessage(lane.sessionId);
    return { ...fields, archived };
  }
  #lastMessage(sessionId: string): string {
    let beforeCursor: bigint | undefined;
    for (;;) {
      const rows = this.options.store.listEvents({ sessionId, order: "desc", beforeCursor, limit: 100, activeNativeTimeline: true });
      const last = rows.find(row => row.payload.type === "message_complete");
      if (last || rows.length < 100) return last?.id ?? "";
      beforeCursor = rows.at(-1)!.globalCursor;
    }
  }
  #assertDirectory(targetId: string, directory: NonNullable<Channel["directory"]>): void {
    const target = this.options.store.getTarget(targetId).descriptor, info = lstatSync(directory.path);
    if (!target.managed || !target.trusted || target.remoteWorkspace || target.workspaceRoot !== directory.path
      || !info.isDirectory() || info.isSymbolicLink() || info.dev !== directory.dev || info.ino !== directory.ino
      || realpathSync(directory.path) !== directory.path) denied("The isolated plugin channel workspace changed.");
  }
  #local(route: unknown): ExtensionTaskRoute {
    const selected = this.options.route(route);
    if (selected.agentDeviceId || this.options.store.getBackend(selected.backendId).descriptor.adapterKind === "hosted")
      return denied("Plugin IM requires a local model.");
    return selected;
  }
  #default(profile: PartnerProfileRecord) {
    const route = profile.capabilities.modelChain[0];
    if (!route) return stale();
    return this.#local({ backendId: route.backendId, providerId: route.providerId, modelId: route.modelId,
      effort: route.effort, fastMode: route.fastMode, ...(route.taskModelGroupId && { modelGroup: route.taskModelGroupId }) });
  }
  async #guest(binding: Binding, profile: PartnerProfileRecord, request: Ensure, selection: ExtensionModelAssignment, guard: () => void, adopt: (sessionId: string) => void) {
    const route = selection.route;
    const key = hash([binding.generation, request.routeKey]), operationId = "extension-im-" + key, targetId = "extension-im-target-" + key;
    const existing = this.options.store.findOperation(operationId);
    if (existing) throw new ExtensionTaskFailure("RECONCILING", "Check the original channel creation before retrying.");
    await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
    const root = join(await realpath(this.options.directory), key);
    await mkdir(root, { recursive: true, mode: 0o700 }); guard();
    const info = lstatSync(root);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(root) !== root || (await readdir(root)).length) return stale();
    const directory = { path: root, dev: info.dev, ino: info.ino };
    guard();
    await this.options.host.registerTarget({ id: targetId, backendId: route.backendId, displayName: profile.displayName,
      workspaceRoot: root, managed: true, trusted: true });
    const current = () => { guard(); selection.check(); this.#assertDirectory(targetId, directory); this.options.assertTarget(binding.extensionId, targetId); this.#local(route); };
    current();
    const result = await this.options.host.createServiceSession({ operationId, serviceKind: "extension", targetId, ...route,
      title: (request.title ?? request.routeKey).slice(0, 200), permissionMode: "ask", planMode: false, hidden: true,
      appendSystemPrompt: profile.identitySource, assertServiceScope: current,
      ...(selection.binding && { runtimeBackendId: route.backendId, explicitModelSourceKey: selection.binding.selectionKey }),
      onExtensionAdmitted: (store, task) => {
        current();
        store.setSetting("service", CHANNELS, task.descriptor.id, { generation: binding.generation, targetId, directory, routeKey: request.routeKey });
        selection.bind(task.descriptor.id);
        adopt(task.descriptor.id);
      } });
    current();
    return result.value.sessionId;
  }
  async request(owner: ExtensionTaskOwner, raw: Record<string, unknown>) {
    this.options.assertOwner(owner);
    const { type: _type, callId: _callId, ...input } = raw;
    const parsed = requests.safeParse(input); if (!parsed.success) return invalid();
    const request = parsed.data;
    if (request.kind === "setPairingCandidates") {
      const items = request.candidates.map(item => ({ ...item, label: this.options.redact(item.label), candidateId: randomUUID() }));
      if (new Set(items.map(item => item.routeKey)).size !== items.length) return invalid();
      this.#candidates.set(owner.extensionId, { owner, items });
      return { reported: true };
    }
    if (request.kind === "listBindings") return this.options.profiles.listPartners().flatMap(profile => {
      const binding = this.#get(owner, profile.id)?.value;
      if (!binding?.enabled || !active(profile) || binding.approval !== this.options.approval(owner.extensionId)) return [];
      this.#binding(owner, profile.id);
      return [{ id: binding.id, botId: profile.id, botName: profile.displayName, ownerPaired: !!binding.owner, allowGroupPluginTools: false }];
    });
    const binding = this.#binding(owner, request.botId), profile = this.options.profiles.getPartner(binding.botId);
    const guard = () => {
      const live = this.#binding(owner, binding.botId);
      if (live.generation !== binding.generation || profile.revision !== this.options.profiles.getPartner(profile.id).revision) stale();
    };
    if (request.kind === "reportStatus") {
      this.#status.set(binding.generation, { status: request.status, detail: this.options.redact(request.detail ?? "") });
      return { reported: true };
    }
    if (request.kind === "listLanes") return binding.lanes.flatMap(lane => {
      try { this.#task(binding, lane); return [this.#public(lane)]; } catch { return []; }
    });
    const save = (lane: Lane) => {
      guard(); this.#task(binding, lane);
      const current = this.#binding(owner, binding.botId);
      if (current.lanes.find(item => item.routeKey === request.routeKey)?.revision !== previous?.revision) return stale();
      this.options.store.setSetting("service", BINDINGS, bindingKey(owner, binding.botId),
        { ...current, lanes: [...current.lanes.filter(item => item.routeKey !== lane.routeKey), lane] });
      return this.#public(lane);
    };
    const previous = binding.lanes.find(item => item.routeKey === request.routeKey);
    if (request.kind === "ensureLane") {
      const isOwnerLane = binding.owner?.routeKey === request.routeKey, target = request.target ?? "channel";
      if (isOwnerLane && (request.chatType !== "direct" || request.senderId !== binding.owner?.senderId) || target === "canonical" && !isOwnerLane)
        return denied("This route requires its paired owner and direct chat.");
      if (target === "canonical" && (request.permissionMode !== undefined || request.routeOverride)) return invalid();
      if (request.permissionMode !== undefined && request.permissionMode !== "ask" || request.routeOverride?.permissionMode !== undefined && request.routeOverride.permissionMode !== "ask")
        return denied("A plugin cannot elevate an IM task's permission mode.");
      if (previous) {
        if (previous.target !== target || previous.isOwnerLane !== isOwnerLane || previous.chatType !== request.chatType) return invalid();
        this.#task(binding, previous); return this.#public(previous);
      }
      if (binding.lanes.length >= 512) return invalid();
      const routeOverride = request.routeOverride && this.#local(request.routeOverride.route);
      const selection = target === "canonical" || isOwnerLane && !routeOverride ? undefined
        : await this.options.models.prepare(routeOverride ?? this.#default(profile), "", owner.signal);
      guard();
      const lane = (sessionId: string): Lane => ({ sessionId, botId: request.botId, routeKey: request.routeKey, chatType: request.chatType, target,
        title: request.title ?? request.routeKey, revision: 1, isOwnerLane, routeOverride, modelBinding: selection?.binding });
      if (target === "canonical") {
        if (!profile.canonicalSessionId) return stale();
        return save(lane(profile.canonicalSessionId));
      } else if (isOwnerLane) {
        this.#default(profile);
        const current = () => { guard(); this.options.assertTarget(binding.extensionId, profile.homeTargetId); };
        current();
        const task = await this.options.partners.ensureChannel({ partnerId: binding.botId, key: channelKey(binding, request.routeKey),
          title: request.title ?? request.routeKey, assertCurrent: current, onMessagingAdmitted: (store, adopted) => {
            current();
            store.setSetting("service", CHANNELS, adopted.descriptor.id,
              { generation: binding.generation, routeKey: request.routeKey, targetId: adopted.descriptor.targetId });
            if (!routeOverride) save(lane(adopted.descriptor.id));
          } });
        current();
        if (!routeOverride) return this.#public(lane(task.id));
        await this.#applyModel(task.id, selection!, current);
        return this.options.store.transaction(() => { selection!.bind(task.id); return save(lane(task.id)); });
      }
      const sessionId = await this.#guest(binding, profile, request, selection!, guard, id => save(lane(id)));
      return this.#public(lane(sessionId));
    }
    if (!previous || previous.revision !== request.expectedRevision) return stale();
    if (previous.target === "canonical") return denied("Plugins cannot modify the Partner's private task.");
    const { sessionId } = previous;
    this.#task(binding, previous);
    if (request.kind === "archiveLane") return save({ ...previous, archivedAt: this.#lastMessage(sessionId) });
    if (this.options.store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length) throw new ExtensionTaskFailure("TASK_BUSY", "The plugin IM task is busy.");
    const revision = previous.revision + 1;
    if (request.kind === "resetLane") {
      const operationId = "extension-im-reset-" + hash([binding.generation, sessionId, revision]);
      this.options.store.setSetting("service", RESTARTS, sessionId, { operationId });
      await this.options.host.restartPartnerSession({ sessionId, operationId, pauseEmptyQueue: false, assertCurrent: guard, pauseGoal: async () => {} });
      return this.options.store.transaction(store => {
        const result = save({ ...previous, revision, archivedAt: undefined });
        store.deleteSetting("service", RESTARTS, sessionId); return result;
      });
    }
    const routeOverride = request.route === "plugin-default" ? undefined : this.#local(request.route);
    const originalRuntime = this.options.host.getSessionRuntimeControl(sessionId);
    const selection = await this.options.models.prepare(routeOverride ?? this.#default(profile), "", owner.signal);
    if (this.options.host.getSessionRuntimeControl(sessionId).generation !== originalRuntime.generation
      || this.options.store.listRuns({ sessionId, activeOnly: true, limit: 1 }).length) return stale();
    await this.#applyModel(sessionId, selection, () => { guard(); this.#task(binding, previous); });
    return this.options.store.transaction(() => {
      selection.bind(sessionId);
      return save({ ...previous, revision, routeOverride, modelBinding: selection.binding });
    });
  }
  async #applyModel(sessionId: string, selection: ExtensionModelAssignment, guard: () => void) {
    const route = selection.route;
    const current = () => { guard(); selection.check(); this.#local(route); };
    current();
    await this.options.host.setSessionRuntimeControl({ sessionId, expectedGeneration: this.options.host.getSessionRuntimeControl(sessionId).generation,
      patch: route, source: "agent", ...(selection.binding?.modelGroup && { routeActor: "model-group" as const }), assertAuthority: current });
    current();
    const active = this.options.host.getSessionRuntimeControl(sessionId);
    if (active.pending || !active.effective || !sameTaskModel(active.effective, route)) return stale();
  }
}
