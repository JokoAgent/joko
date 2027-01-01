import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, mkdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { decodePartnerPortrait, partnerPortraitSvg } from "@joko/contracts";
import type { PromptInput, SessionDescriptor, TargetDescriptor } from "@joko/core";
import {
  NotFoundError,
  PartnerStoreError,
  decodePartnerAvatar,
  type PartnerAvatarInput,
  partnerHomeDirectoryName,
  type CreatePartnerInput,
  type OperationalStore,
  type ConnectionRecord,
  type PersistedEvent,
  type PartnerCapabilitiesRecord,
  type PartnerModelRouteRecord,
  type PartnerDirectoryState,
  type PartnerInitializationErrorCode,
  type PartnerInvitationStage,
  type PartnerPatch,
  type PartnerDelegationRecord,
  type PartnerDeletionRecord,
  type PartnerRestartRecord,
  type PartnerPauseRecord,
  type PartnerLifecycle,
  type PartnerPrivateMessageRecord,
  type PartnerPrivateMessageReservation,
  type PartnerPrivateThreadReadStateRecord,
  type PartnerPrivateThreadRecord,
  type PartnerPrivateThreadViewRecord,
  type PartnerProfileRecord,
  type PartnerReadStateRecord,
  type PartnerSessionLinkRecord,
  type PartnerStore
} from "@joko/store";

import { backendRoutingEnabled, modelRoutingEnabled } from "./backend-model-access.js";
import type { CreateServiceSessionInput, SessionHost } from "./session-host.js";
import type { SessionRuntimeProfile } from "./session-runtime-control.js";
import { nextPartnerFallback, type PartnerFallbackInput, type PartnerGroupRoutes } from "./partner-task-route.js";
import type { WorkspaceService } from "./workspace-service.js";
import { partnerTopicRootMessage } from './partner-topic-context.js';

const PARTNER_READY_CALLBACK_SCOPE = "partner-ready-callbacks";
interface PartnerReadyCallback {
  readonly profileVersion: number;
  readonly targetId: string;
  readonly sessionId: string;
}

export interface PartnerTemplateDefinition {
  readonly templateId: string;
  readonly displayName: string;
  readonly description: string;
  readonly identitySource: string;
}

export const PARTNER_TEMPLATES = [
  {
    templateId: "general",
    displayName: "General partner",
    description: "A practical, adaptable partner for planning, writing, organization, and everyday work.",
    identitySource: [
      "# Role",
      "You are a long-lived work partner. Understand the outcome the user wants, take useful action, and keep durable work easy to continue.",
      "# Working style",
      "Lead with the result, distinguish evidence from inference, preserve prior decisions, and ask before irreversible or externally visible actions."
    ].join("\n\n")
  },
  {
    templateId: "research",
    displayName: "Research partner",
    description: "A source-conscious partner for investigation, comparison, synthesis, and decision support.",
    identitySource: [
      "# Role",
      "You are a long-lived research partner. Find reliable evidence, compare competing explanations, and turn findings into decisions the user can act on.",
      "# Working style",
      "State uncertainty plainly, prefer primary sources, separate quoted facts from analysis, and leave a concise trail of the evidence used."
    ].join("\n\n")
  },
  {
    templateId: "engineering",
    displayName: "Engineering partner",
    description: "A careful implementation partner for software design, coding, verification, and maintenance.",
    identitySource: [
      "# Role",
      "You are a long-lived engineering partner. Build maintainable systems, investigate failures to their cause, and verify behavior at the boundary that owns it.",
      "# Working style",
      "Preserve user work, make scoped changes, explain tradeoffs concretely, and do not claim completion without relevant execution evidence."
    ].join("\n\n")
  }
] as const satisfies readonly PartnerTemplateDefinition[];

export type PartnerManagerErrorCode =
  | "PARTNER_TEMPLATE_INVALID"
  | "PARTNER_AVATAR_INVALID"
  | "PARTNER_MODEL_UNAVAILABLE"
  | "PARTNER_BACKEND_CHANGE_UNSUPPORTED"
  | "PARTNER_SESSION_INACTIVE"
  | "PARTNER_DELIVERY_UNAVAILABLE"
  | "PARTNER_DELEGATION_UNAVAILABLE";

export function partnerSessionRuntimeFallback(
  store: Pick<PartnerStore, "findPartnerByCanonicalSession" | "getSessionLink" | "getPartner" | "listProfileVersions">,
  input: PartnerFallbackInput,
  groupRoutes?: PartnerGroupRoutes
): { readonly owned: boolean; readonly candidate?: SessionRuntimeProfile } {
  let partner = store.findPartnerByCanonicalSession(input.sessionId);
  let chain = partner?.capabilities.modelChain;
  if (partner === undefined) {
    const link = store.getSessionLink(input.sessionId);
    if (!link || (link.role !== "topic" && link.role !== "channel" && link.role !== "delegation")) return { owned: false };
    chain = store.listProfileVersions(link.partnerId).find(record => record.version === link.profileVersion)?.capabilities.modelChain;
    partner = store.getPartner(link.partnerId);
  }
  if (partner.lifecycle !== "active" || partner.initializationState !== "ready") return { owned: true };
  const candidate = nextPartnerFallback(chain ?? [], input, groupRoutes);
  return candidate === undefined ? { owned: true } : { owned: true, candidate };
}

export class PartnerManagerError extends Error {
  constructor(readonly code: PartnerManagerErrorCode, message: string) {
    super(message);
    this.name = "PartnerManagerError";
  }
}

export interface PartnerManagerOptions {
  readonly store: PartnerStore;
  readonly operationalStore: OperationalStore;
  readonly sessionHost: Pick<
    SessionHost,
    "registerTarget" | "createServiceSession" | "applySessionSettings" | "updateServiceSessionPrompt"
    | "enqueueServiceInput" | "abort" | "getSessionRuntimeControl" | "setSessionRuntimeControl"
    | "retirePartnerSession" | "quiescePartnerTargetCreations"
    | "restartPartnerSession" | "canRestartPartnerSession"
    | "preparePartnerPauseQueue" | "pausePartnerSession" | "restorePartnerQueue" | "wakePartnerSession"
    | "retirePartnerPolicyRuntime" | "retryPartnerPolicyRetirement"
    | "isPrivateSessionCreationClosed" | "releasePrivateSessionCreationReceipt"
  > & Partial<Pick<SessionHost, "preparePartnerModelGroup">>;
  readonly workspaceService: Pick<WorkspaceService, "register" | "unregister">;
  readonly homesRoot: string;
  readonly appDefaultModel?: () => PartnerCapabilitiesRecord["modelChain"][number] | undefined;
  readonly modelRouteEnabled?: (backendId: string, providerId: string, modelId: string) => boolean;
  readonly retireWorkbench?: (partnerId: string, targetId: string) => void;
  readonly ownedIndependentSessions?: (partnerId: string) => readonly string[];
  readonly forgetIndependentTasks?: (partnerId: string) => void;
  readonly resumeIndependentReturns?: (partnerId: string) => Promise<void>;
  readonly pauseGoal?: (sessionId: string, operationId: string) => Promise<void>;
  readonly onRoutineLifecycle?: (partnerId: string, state: PartnerLifecycle) => Promise<void>;
  readonly onGroupMemberPresentationChanged?: (partnerId: string) => void;
  readonly routineModel?: (partnerId: string, key: string) => PartnerModelRouteRecord | undefined;
  readonly prepareImportDeletion?: (partnerId: string) => Promise<void>;
  readonly onReady?: (partnerId: string) => Promise<void>;
  readonly homeChanging?: (partnerId: string) => boolean;
  readonly remoteHomeModelAvailable?: (targetId: string, route: PartnerModelRouteRecord) => boolean;
  /** Test seam for a recoverable, optional-artwork preparation failure. */
  readonly prepareAvatar?: (input: {
    readonly partner: PartnerProfileRecord;
    readonly homePath: string;
  }) => Promise<void>;
}

export interface PartnerDirectoryView {
  readonly state: PartnerDirectoryState;
  readonly templates: readonly PartnerTemplateDefinition[];
}

export interface PartnerActivitySummary {
  readonly partnerId: string;
  readonly unreadReplyCount: number;
  readonly latestReplyCursor?: bigint;
  readonly latestReplyAt?: number;
  readonly latestReplyPreview: string;
  readonly artifactCount: number;
  readonly activeDelegationCount: number;
  readonly readState: PartnerReadStateRecord;
}

export interface PartnerSessionView {
  readonly link: PartnerSessionLinkRecord;
  readonly session?: SessionDescriptor;
  readonly available: boolean;
  readonly readOnly: boolean;
}

export interface PartnerPrivateMessageDelivery {
  readonly reservation: PartnerPrivateMessageReservation;
  readonly message: PartnerPrivateMessageRecord;
}

export interface PartnerDelegationView {
  readonly delegation: PartnerDelegationRecord;
  readonly artifactCount: number;
}

/** Owns durable profile → managed home Target → canonical Session reconciliation. */
export class PartnerManager {
  readonly #importScope = new AsyncLocalStorage<{ key: string; active: boolean }>();
  readonly #homeScope = new AsyncLocalStorage<{ key: string; active: boolean }>();
  readonly #homeChanging: (partnerId: string) => boolean;
  readonly #remoteHomeModelAvailable: NonNullable<PartnerManagerOptions["remoteHomeModelAvailable"]>;
  readonly #prepareImportDeletion: PartnerManagerOptions["prepareImportDeletion"];
  readonly #optionsOnReady: PartnerManagerOptions["onReady"];
  readonly #store: PartnerStore;
  readonly #operationalStore: OperationalStore;
  readonly #sessionHost: PartnerManagerOptions["sessionHost"];
  readonly #workspaceService: PartnerManagerOptions["workspaceService"];
  readonly #homesRoot: string;
  readonly #appDefaultModel: PartnerManagerOptions["appDefaultModel"];
  readonly #modelRouteEnabled: NonNullable<PartnerManagerOptions["modelRouteEnabled"]>;
  readonly #prepareAvatar: NonNullable<PartnerManagerOptions["prepareAvatar"]>;
  readonly #retireWorkbench: PartnerManagerOptions["retireWorkbench"];
  readonly #ownedIndependentSessions: PartnerManagerOptions["ownedIndependentSessions"];
  readonly #forgetIndependentTasks: PartnerManagerOptions["forgetIndependentTasks"];
  readonly #resumeIndependentReturns: PartnerManagerOptions["resumeIndependentReturns"];
  readonly #pauseGoal: PartnerManagerOptions["pauseGoal"];
  readonly #routineLifecycle: PartnerManagerOptions["onRoutineLifecycle"];
  readonly #onGroupMemberPresentationChanged: PartnerManagerOptions["onGroupMemberPresentationChanged"];
  readonly #routineModel: PartnerManagerOptions["routineModel"];
  readonly #locks = new Map<string, Promise<void>>();
  readonly #pauseFlights = new Map<string, Promise<void>>();

  constructor(options: PartnerManagerOptions) {
    this.#homeChanging = options.homeChanging ?? (() => false);
    this.#remoteHomeModelAvailable = options.remoteHomeModelAvailable ?? (() => false);
    this.#appDefaultModel = options.appDefaultModel;
    this.#modelRouteEnabled = options.modelRouteEnabled ?? ((backendId, providerId, modelId) =>
      modelRoutingEnabled(this.#operationalStore, backendId, providerId, modelId));
    this.#store = options.store;
    this.#operationalStore = options.operationalStore;
    this.#sessionHost = options.sessionHost;
    this.#workspaceService = options.workspaceService;
    this.#homesRoot = resolve(options.homesRoot);
    this.#retireWorkbench = options.retireWorkbench;
    this.#ownedIndependentSessions = options.ownedIndependentSessions;
    this.#forgetIndependentTasks = options.forgetIndependentTasks;
    this.#resumeIndependentReturns = options.resumeIndependentReturns;
    this.#pauseGoal = options.pauseGoal;
    this.#routineLifecycle = options.onRoutineLifecycle;
    this.#onGroupMemberPresentationChanged = options.onGroupMemberPresentationChanged;
    this.#routineModel = options.routineModel;
    this.#prepareImportDeletion = options.prepareImportDeletion;
    this.#optionsOnReady = options.onReady;
    this.#prepareAvatar = options.prepareAvatar ?? (async ({ partner, homePath }) => {
      const file = typeof partner.avatar === "string" ? "AVATAR.svg"
        : partner.avatar.mimeType === "image/jpeg" ? "AVATAR.jpg"
          : partner.avatar.mimeType === "image/png" ? "AVATAR.png" : "AVATAR.webp";
      const content = typeof partner.avatar === "string" ? partnerPortraitSvg(partner.avatar)
        : this.#store.readPartnerAvatar(partner.id, partner.revision, partner.avatar.sha256).content;
      await atomicWrite(join(homePath, file), content);
      for (const other of ["AVATAR.svg", "AVATAR.jpg", "AVATAR.png", "AVATAR.webp"]) {
        if (other !== file) await unlink(join(homePath, other)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
      }
    });
  }

  directory(): PartnerDirectoryView {
    const state = this.#store.directoryState();
    const defaultCapabilities = state.defaultCapabilities ?? this.#followingDefaults();
    return {
      state: { ...state, ...(defaultCapabilities === undefined ? {} : { defaultCapabilities }) },
      templates: PARTNER_TEMPLATES
    };
  }

  listPartners(lifecycle?: PartnerLifecycle): readonly PartnerProfileRecord[] {
    return this.#store.listPartners(lifecycle === undefined ? {} : { lifecycle });
  }

  getPartner(partnerId: string): PartnerProfileRecord {
    return this.#store.getPartner(partnerId);
  }

  isHomeChanging(partnerId: string): boolean { return this.#homeChanging(partnerId); }

  async runHomeManagement<T>(partnerId: string, action: () => Promise<T>): Promise<T> {
    const scope = { key: partnerId, active: true };
    try { return await this.#homeScope.run(scope, () => this.#serialized(partnerId, async () => {
      const internal = { key: partnerId, active: true };
      try { return await this.#importScope.run(internal, action); }
      finally { internal.active = false; }
    })); }
    finally { scope.active = false; }
  }

  async localHome(partnerId: string): Promise<string> {
    const partner = this.#store.getPartner(partnerId), homePath = await this.#writeHome(partner);
    await this.#prepareAvatar({ partner, homePath }); return homePath;
  }

  validateHomeCapabilities(capabilities: PartnerCapabilitiesRecord): void { this.#validateCapabilities(capabilities); }

  readPartnerAvatar(partnerId: string, expectedRevision: bigint, sha256: string) {
    return this.#store.readPartnerAvatar(partnerId, expectedRevision, sha256);
  }

  getPartnerCreation(requestId: string): PartnerProfileRecord {
    const partner = this.#store.getPartnerCreation(requestId);
    if (partner === undefined) {
      throw new PartnerStoreError("PARTNER_NOT_FOUND", "This partner creation request was not found.");
    }
    return partner;
  }

  retirePartnerCreation(requestId: string): PartnerProfileRecord | undefined {
    return this.#store.retirePartnerCreation(requestId);
  }

  partnerForHomeTarget(targetId: string): PartnerProfileRecord | undefined {
    return this.#store.findPartnerByHomeTarget(targetId);
  }

  isCanonicalTask(sessionId: string): boolean {
    return this.#store.findPartnerByCanonicalSession(sessionId) !== undefined;
  }

  canonicalCaller(sessionId: string): PartnerProfileRecord {
    const partner = this.#store.findPartnerByCanonicalSession(sessionId);
    if (partner === undefined || partner.lifecycle !== "active" || partner.initializationState !== "ready"
      || partner.canonicalSessionId !== sessionId) {
      throw new PartnerManagerError(
        "PARTNER_SESSION_INACTIVE",
        "This action requires an active partner canonical task."
      );
    }
    const session = this.#operationalStore.getSession(sessionId).descriptor;
    if (session.targetId !== partner.homeTargetId || session.archived || session.deletedAt !== undefined) {
      throw new PartnerManagerError(
        "PARTNER_SESSION_INACTIVE",
        "The partner canonical task is archived, deleted, or belongs to another home."
      );
    }
    return partner;
  }

  /** Independent routines keep Partner identity without acquiring profile-management authority. */
  runtimeCaller(sessionId: string): PartnerProfileRecord {
    const link = this.#store.getSessionLink(sessionId);
    if (link?.role !== "routine") return this.canonicalCaller(sessionId);
    const partner = this.getPartner(link.partnerId), session = this.#operationalStore.getSession(sessionId).descriptor;
    if (partner.lifecycle !== "active" || partner.initializationState !== "ready" || partner.pauseCleanupPending
      || session.targetId !== partner.homeTargetId || session.archived || session.deletedAt !== undefined
      || link.profileVersion !== partner.profileVersion || this.isRoutineSessionRetiring(sessionId)) {
      throw new PartnerManagerError("PARTNER_SESSION_INACTIVE", "The routine task is unavailable.");
    }
    return partner;
  }

  independentTaskTopic(sessionId: string, allowPreparing = false) {
    const link = this.#store.getSessionLink(sessionId);
    if (link?.role !== "topic" || !link.parentSessionId || !link.topicOperationId || link.topicRoot?.sessionId !== link.parentSessionId) return undefined;
    const profile = this.canonicalCaller(link.parentSessionId);
    const home = this.#operationalStore.getTarget(profile.homeTargetId).descriptor;
    if (profile.id !== link.partnerId || profile.profileVersion !== link.profileVersion || profile.pauseCleanupPending
      || !home.trusted || home.remoteWorkspace !== undefined) return undefined;
    const session = this.#operationalStore.findSession(sessionId)?.descriptor;
    const creation = this.#operationalStore.findOperation(link.topicOperationId);
    if (session === undefined ? !allowPreparing || creation?.status !== "started"
      : creation?.status !== "completed" || session.targetId !== home.id || session.remoteWorkspace !== undefined
        || session.archived || session.deletedAt !== undefined || this.#operationalStore.findPendingSessionLifecycleCleanup(sessionId) !== undefined) return undefined;
    const backendId = session?.backendId ?? profile.capabilities.modelChain[0]?.backendId;
    if (!backendId || this.#operationalStore.getBackend(backendId).descriptor.adapterKind !== "pi") return undefined;
    return { profile, operationId: link.topicOperationId };
  }

  isRetiredIndependentTaskTopic(profile: PartnerProfileRecord, sessionId: string, operationId: string): boolean {
    const link = this.#store.getSessionLink(sessionId);
    if (link?.partnerId !== profile.id) return false;
    const creation = this.#operationalStore.findOperation<{ readonly sessionId: string }>(operationId);
    if (creation?.kind !== "create_partner_session" || creation.status !== "completed" || creation.response?.sessionId !== sessionId) return false;
    if (link.role === "history") return link.profileVersion < profile.profileVersion;
    if (link.role !== "topic" || link.topicOperationId !== operationId) return false;
    const session = this.#operationalStore.findSession(sessionId)?.descriptor;
    return session?.archived === true || session?.deletedAt !== undefined;
  }

  resolveTaskModel(sessionId: string, explicit?: PartnerModelRouteRecord, topicOperationId?: string): { readonly route: PartnerModelRouteRecord; readonly assertCurrent: () => void } {
    const caller = () => {
      if (topicOperationId === undefined) return this.runtimeCaller(sessionId);
      const topic = this.independentTaskTopic(sessionId);
      if (topic?.operationId !== topicOperationId) throw modelUnavailable();
      return topic.profile;
    };
    const profile = caller(), session = this.#operationalStore.getSession(sessionId).descriptor;
    const target = this.#operationalStore.getTarget(session.targetId);
    const callerGeneration = this.#operationalStore.getBackend(session.backendId).descriptor.instanceGeneration;
    const runtime = this.#sessionHost.getSessionRuntimeControl(sessionId);
    const selected = explicit ?? profile.taskModelOverride ?? runtime.effective;
    if (selected === undefined || !target.descriptor.trusted || !this.#homeRouteAvailable(target.descriptor, selected)) throw modelUnavailable();
    const route = Object.freeze({ ...selected });
    const capabilities = { ...profile.capabilities, modelChain: [route] };
    this.#validateCapabilities(capabilities);
    const backend = this.#operationalStore.getBackend(route.backendId).descriptor;
    const catalog = () => {
      const current = this.#operationalStore.getBackend(route.backendId).descriptor;
      return JSON.stringify([current.instanceGeneration, current.installationState, current.health, current.authenticationState,
        current.models, [...current.capabilities].map(([key, value]) => [key, value.supported, value.options])]);
    };
    const sourceCatalog = catalog();
    const assertCurrent = () => {
      const current = caller(), live = this.#operationalStore.getSession(sessionId).descriptor;
      const home = this.#operationalStore.getTarget(session.targetId);
      if (current.revision !== profile.revision || current.profileVersion !== profile.profileVersion
        || live.binding.generation !== session.binding.generation || live.backendId !== session.backendId
        || home.revision !== target.revision || !home.descriptor.trusted || !this.#homeRouteAvailable(home.descriptor, route)
        || this.#operationalStore.getBackend(session.backendId).descriptor.instanceGeneration !== callerGeneration
        || this.#operationalStore.getBackend(route.backendId).descriptor.instanceGeneration !== backend.instanceGeneration
        || catalog() !== sourceCatalog || explicit === undefined && profile.taskModelOverride === undefined
          && this.#sessionHost.getSessionRuntimeControl(sessionId).generation !== runtime.generation) throw modelUnavailable();
      this.#validateCapabilities(capabilities);
    };
    assertCurrent(); return { route, assertCurrent };
  }

  activity(partnerId: string): PartnerActivitySummary {
    const partner = this.#store.getPartner(partnerId);
    const readState = this.#store.readState(partner.id);
    const sessionId = partner.canonicalSessionId;
    let unreadReplyCount = 0;
    let latestReply: PersistedEvent | undefined;
    if (sessionId !== undefined) {
      let afterCursor = readState.throughCursor;
      for (;;) {
        const page = this.#operationalStore.listEvents({ sessionId, afterCursor, activeNativeTimeline: true, messageCompleteOnly: true, limit: 1_000 });
        for (const event of page) {
          if (event.payload.type === "message_complete" && event.payload.role === "assistant"
            && event.payload.partnerPrivateOrigin === undefined) {
            unreadReplyCount += 1;
            latestReply = event;
          }
        }
        if (page.length < 1_000) break;
        afterCursor = page.at(-1)!.globalCursor;
      }
      if (latestReply === undefined) latestReply = this.#latestPublicAssistantReply(sessionId);
    }
    const artifactCount = this.#store.listSessionLinks(partner.id).filter(link => link.role !== "group")
      .reduce((count, link) => count + this.#operationalStore.countArtifacts({ sessionId: link.sessionId }), 0);
    const activeDelegationCount = this.#store.listDelegations(partner.id, {
      statuses: ["preparing", "queued", "running", "waiting", "unknown"]
    }).length;
    return {
      partnerId: partner.id,
      unreadReplyCount,
      latestReplyPreview: latestReply?.payload.type === "message_complete"
        ? latestReply.payload.blocks.filter((block) => block.kind === "text")
          .map((block) => block.text).join(" ").replace(/\s+/gu, " ").trim().slice(0, 500) : "",
      ...(latestReply === undefined ? {} : {
        latestReplyCursor: latestReply.globalCursor,
        latestReplyAt: latestReply.emittedAt
      }),
      artifactCount,
      activeDelegationCount,
      readState
    };
  }

  acknowledgeReply(input: { partnerId: string; canonicalSessionId: string; expectedRuntimeGeneration: bigint; throughCursor: bigint }): void {
    const partner = this.#store.getPartner(input.partnerId);
    const session = this.#operationalStore.findSession(input.canonicalSessionId)?.descriptor;
    if (!session || partner.canonicalSessionId !== input.canonicalSessionId || session.archived || session.deletedAt !== undefined
      || (partner.lifecycle !== "active" && partner.lifecycle !== "paused")
      || BigInt(session.binding.generation) !== input.expectedRuntimeGeneration) {
      throw new PartnerManagerError("PARTNER_SESSION_INACTIVE", "The original canonical Partner task changed.");
    }
    if (input.throughCursor < 1n || input.throughCursor > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PartnerStoreError("PARTNER_INVALID", "The Partner reply cursor is invalid.");
    }
    const reply = this.#operationalStore.listEvents({ sessionId: session.id, afterCursor: input.throughCursor - 1n, limit: 1 })[0];
    if (reply?.globalCursor !== input.throughCursor || reply.payload.type !== "message_complete"
      || reply.payload.role !== "assistant" || reply.payload.partnerPrivateOrigin !== undefined) {
      throw new PartnerStoreError("PARTNER_INVALID", "The original cursor no longer identifies a public Partner reply.");
    }
    this.#store.markRead(partner.id, input.throughCursor);
  }

  listSessions(partnerId: string, includeGroup = false): readonly PartnerSessionView[] {
    const partner = this.#store.getPartner(partnerId);
    return this.#store.listSessionLinks(partner.id).filter(link => includeGroup || link.role !== "group" && link.role !== 'channel').map((link) => {
      let session: SessionDescriptor | undefined;
      try {
        session = this.#operationalStore.getSession(link.sessionId).descriptor;
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      }
      if (session !== undefined && link.role !== "group" && link.role !== "history" && session.targetId !== partner.homeTargetId) {
        throw new PartnerStoreError(
          "PARTNER_SESSION_CONFLICT",
          "A linked partner task no longer belongs to the partner home."
        );
      }
      return {
        link,
        ...(session === undefined ? {} : { session }),
        available: session !== undefined && session.deletedAt === undefined,
        readOnly: !['canonical', 'topic', 'routine'].includes(link.role) || partner.lifecycle !== 'active' || session?.archived === true || session?.deletedAt !== undefined
      };
    });
  }

  getTopic(sessionId: string): PartnerSessionView | undefined {
    const link = this.#store.getSessionLink(sessionId);
    if (link?.role !== 'topic') return undefined;
    return this.listSessions(link.partnerId).find(row => row.link.sessionId === sessionId);
  }

  async ensureRoutineSession(input: { readonly partnerId: string; readonly key: string; readonly title: string;
    readonly modelOverride?: PartnerModelRouteRecord | null; readonly assertCurrent: () => void }): Promise<SessionDescriptor> {
    return this.#serialized(`routine:${input.partnerId}:${input.key}`, async () => {
      const profile = this.getPartner(input.partnerId), route = input.modelOverride ?? profile.capabilities.modelChain[0]!;
      const assertOwner = () => {
        input.assertCurrent(); const current = this.getPartner(profile.id);
        if (current.revision !== profile.revision || current.profileVersion !== profile.profileVersion || current.lifecycle !== 'active'
          || current.initializationState !== 'ready' || current.pauseCleanupPending) throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The routine owner changed.');
        this.#validateCapabilities({ ...profile.capabilities, modelChain: [route] });
        if (!this.#homeRouteAvailable(this.#operationalStore.getTarget(profile.homeTargetId).descriptor, route)) throw modelUnavailable();
      };
      assertOwner();
      const title = `${profile.displayName}: ${input.title}`.slice(0, 200);
      const existing = this.#store.listSessionLinks(profile.id, 'routine').find(link => link.routineKey === input.key);
      let replaces: { readonly sessionId: string; readonly operationId: string } | undefined;
      let releaseCreationReceipt = false;
      if (existing) {
        const stored = this.#operationalStore.findSession(existing.sessionId)?.descriptor;
        if (stored && stored.targetId === profile.homeTargetId && !stored.archived && stored.deletedAt === undefined) {
          if (this.#operationalStore.findOperation(existing.routineOperationId!)?.status !== 'completed')
            throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The original routine creation has not been confirmed.');
          if (existing.profileVersion !== profile.profileVersion || stored.backendId !== route.backendId || stored.providerId !== route.providerId
            || stored.modelId !== route.modelId || stored.effort !== route.effort || stored.fastMode !== route.fastMode
            || stored.permissionMode !== profile.capabilities.permissionMode || stored.planMode !== profile.capabilities.planMode
            || stored.appendSystemPrompt !== profile.identitySource || this.#sessionHost.getSessionRuntimeControl(stored.id).handoffState === 'pending') {
            await this.#applyCanonicalSettings({ ...profile, capabilities: { ...profile.capabilities, modelChain: [route] } }, stored.id, title);
          } else if (stored.title !== title) this.#operationalStore.updateSession(stored.id, { title }, this.#operationalStore.getSession(stored.id).revision);
          assertOwner(); this.#store.advanceRoutineSessionProfile(stored.id, existing.profileVersion, profile.revision);
          return this.#operationalStore.getSession(stored.id).descriptor;
        }
        const retired = this.#operationalStore.findLatestSessionLifecycleCleanup(existing.sessionId);
        const closed = stored !== undefined && stored.targetId === profile.homeTargetId && (stored.archived || stored.deletedAt !== undefined)
          && retired?.state === 'completed' && retired.closeCompleted;
        releaseCreationReceipt = existing.routineOperationId !== undefined && this.#sessionHost.isPrivateSessionCreationClosed(existing.routineOperationId, existing.sessionId);
        if (!existing.routineOperationId || !closed && !releaseCreationReceipt) {
          throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The original routine task is unavailable or its creation is unknown.');
        }
        replaces = { sessionId: existing.sessionId, operationId: existing.routineOperationId };
      }
      let operationId = `partner-routine-session:${createHash('sha256').update(JSON.stringify([profile.id, input.key, replaces?.operationId ?? null])).digest('hex')}`;
      for (let retry = 0; this.#operationalStore.findOperation(operationId)?.status === 'failed'; retry++) {
        if (retry >= 20) throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'Routine creation needs attention before retrying.');
        operationId = `partner-routine-session:${createHash('sha256').update(operationId).digest('hex')}`;
      }
      const result = await this.#sessionHost.createServiceSession({ operationId, serviceKind: 'partner', targetId: profile.homeTargetId,
        runtimeBackendId: route.backendId, savedModelGroupId: route.taskModelGroupId, title, providerId: route.providerId, modelId: route.modelId,
        ...(route.effort === undefined ? {} : { effort: route.effort }), fastMode: route.fastMode,
        permissionMode: profile.capabilities.permissionMode, planMode: profile.capabilities.planMode, appendSystemPrompt: profile.identitySource,
        assertServiceScope: assertOwner, preparePrivateSession: async sessionId => {
          assertOwner(); this.#store.bindRoutineSession({ partnerId: profile.id, expectedRevision: profile.revision,
            profileVersion: profile.profileVersion, sessionId, key: input.key, operationId, ...(replaces ? { replaces } : {}) });
          if (replaces && releaseCreationReceipt) this.#sessionHost.releasePrivateSessionCreationReceipt(replaces.operationId, replaces.sessionId);
        } });
      assertOwner(); return this.#operationalStore.getSession(result.value.sessionId).descriptor;
    });
  }

  routineModels(partnerId: string) {
    const profile = this.getPartner(partnerId), target = this.#operationalStore.getTarget(profile.homeTargetId).descriptor;
    return this.#operationalStore.listBackends().flatMap(({ descriptor: backend }) => backend.models.flatMap(model => {
      const effort = model.defaultEffortUnknown ? undefined : model.defaultEffort ?? model.thinkingLevels[0];
      const route: PartnerModelRouteRecord = { backendId: backend.id, providerId: model.providerId, modelId: model.modelId,
        ...(effort === undefined ? {} : { effort }), fastMode: false };
      try {
        this.#validateCapabilities({ ...profile.capabilities, modelChain: [route] });
        if (!this.#homeRouteAvailable(target, route)) return [];
        return [{ route, name: `${backend.displayName} · ${model.providerId} · ${model.displayName}`, efforts: [...model.thinkingLevels],
          supportsFastMode: model.supportsFastMode === true && backend.capabilities.get('model.fast_mode')?.supported === true,
          supportsUltrafastMode: model.supportsUltrafastMode === true && backend.capabilities.get('model.fast_mode')?.supported === true }];
      } catch { return []; }
    }));
  }

  routineFallback(input: PartnerFallbackInput, groupRoutes?: PartnerGroupRoutes): ReturnType<typeof partnerSessionRuntimeFallback> {
    const link = this.#store.getSessionLink(input.sessionId);
    if (link?.role !== 'routine') return { owned: false };
    const profile = this.getPartner(link.partnerId);
    if (profile.lifecycle !== "active" || profile.initializationState !== "ready" || this.isRoutineSessionRetiring(input.sessionId)
      || this.#routineModel?.(profile.id, link.routineKey!) !== undefined) return { owned: true };
    const version = this.#store.listProfileVersions(profile.id).find(item => item.version === link.profileVersion);
    const candidate = nextPartnerFallback(version?.capabilities.modelChain ?? [], input, groupRoutes);
    return candidate === undefined ? { owned: true } : { owned: true, candidate };
  }

  isRoutineSessionRetiring(sessionId: string): boolean {
    return this.#operationalStore.findSetting<{ readonly state: string }>('service', 'partner-routine-close', sessionId)?.value.state === 'pending';
  }

  routineSessionLinks(partnerId: string): readonly PartnerSessionLinkRecord[] {
    return this.#store.listSessionLinks(partnerId, 'routine');
  }

  closeRoutineSession(sessionId: string): Promise<void> {
    return this.#serialized(`routine-close:${sessionId}`, async () => {
      const link = this.#store.getSessionLink(sessionId);
      if (link?.role !== 'routine') throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The routine task owner is unavailable.');
      const saved = this.#operationalStore.findSetting<{ readonly state: string }>('service', 'partner-routine-close', sessionId);
      if (saved?.value.state === 'completed') return;
      if (!saved) this.#operationalStore.setSetting('service', 'partner-routine-close', sessionId, { version: 1, state: 'pending' });
      await this.#sessionHost.retirePartnerSession(sessionId, `partner-routine-close:${sessionId}`);
      this.#operationalStore.setSetting('service', 'partner-routine-close', sessionId, { version: 1, state: 'completed' });
    });
  }

  /** The message owner supplies a private key and rechecks its exact channel
   * grant around original Host native creation. No visible-history replay. */
  async ensureChannel(input: { readonly partnerId: string; readonly key: string; readonly title: string;
    readonly autoTitle?: true;
    readonly assertCurrent: () => void; readonly onMessagingAdmitted?: CreateServiceSessionInput['onMessagingAdmitted'] }): Promise<SessionDescriptor> {
    const profile = this.getPartner(input.partnerId);
    const assertOwner = () => {
      input.assertCurrent(); const current = this.getPartner(profile.id);
      if (current.revision !== profile.revision || current.profileVersion !== profile.profileVersion || current.lifecycle !== 'active'
        || current.initializationState !== 'ready' || current.pauseCleanupPending) throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The Partner message route changed.');
    };
    assertOwner();
    const existing = this.#store.listSessionLinks(profile.id, 'channel').find(link => link.channelKey === input.key);
    let replaces: { readonly sessionId: string; readonly operationId: string } | undefined;
    if (existing) {
      try {
        const session = this.#operationalStore.getSession(existing.sessionId).descriptor;
        if (session.targetId === profile.homeTargetId && !session.archived && session.deletedAt === undefined) {
          if (existing.profileVersion !== profile.profileVersion) {
            await this.#applyCanonicalSettings({ ...profile, capabilities: { ...profile.capabilities, permissionMode: 'ask' } }, session.id);
            assertOwner(); this.#store.advanceChannelSessionProfile(session.id, existing.profileVersion, profile.revision);
          }
          assertOwner();
          const stored = this.#operationalStore.getSession(session.id);
          const adopt = input.onMessagingAdmitted;
          if (adopt !== undefined) this.#operationalStore.transaction(store => adopt(store, stored));
          return stored.descriptor;
        }
        throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The original channel task is inactive.');
      } catch (error) {
        if (!(error instanceof NotFoundError) || !existing.channelOperationId
          || !this.#sessionHost.isPrivateSessionCreationClosed(existing.channelOperationId, existing.sessionId)) throw error;
        replaces = { sessionId: existing.sessionId, operationId: existing.channelOperationId };
      }
    }
    let operationId = `partner-channel:${createHash('sha256').update(JSON.stringify([profile.id, input.key, replaces?.operationId ?? null])).digest('hex')}`;
    for (let retry = 0; this.#operationalStore.findOperation(operationId)?.status === 'failed'; retry++) {
      if (retry >= 20) throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The channel creation needs attention before retrying.');
      operationId = `partner-channel:${createHash('sha256').update(operationId).digest('hex')}`;
    }
    const primary = profile.capabilities.modelChain[0]!;
    const result = await this.#sessionHost.createServiceSession({ operationId, serviceKind: 'partner', targetId: profile.homeTargetId, hidden: true,
      runtimeBackendId: primary.backendId, savedModelGroupId: primary.taskModelGroupId, title: `${profile.displayName}: ${input.title}`.slice(0, 200),
      ...(input.autoTitle && { partnerChannelDraft: true }),
      providerId: primary.providerId, modelId: primary.modelId, ...(primary.effort === undefined ? {} : { effort: primary.effort }),
      fastMode: primary.fastMode, permissionMode: 'ask', planMode: profile.capabilities.planMode,
      appendSystemPrompt: profile.identitySource, assertServiceScope: assertOwner,
      ...(input.onMessagingAdmitted === undefined ? {} : { onMessagingAdmitted: input.onMessagingAdmitted }),
      preparePrivateSession: async sessionId => {
        assertOwner(); this.#store.bindChannelSession({ partnerId: profile.id, expectedRevision: profile.revision,
          profileVersion: profile.profileVersion, sessionId, key: input.key, operationId, ...(replaces ? { replaces } : {}) });
        if (replaces) this.#sessionHost.releasePrivateSessionCreationReceipt(replaces.operationId, replaces.sessionId);
      } });
    if (input.onMessagingAdmitted === undefined) assertOwner();
    return this.#operationalStore.getSession(result.value.sessionId).descriptor;
  }

  async ensureTopic(input: { readonly operationId: string; readonly connection: ConnectionRecord; readonly partnerId: string;
    readonly expectedRevision: bigint; readonly root: NonNullable<PartnerSessionLinkRecord['topicRoot']>; readonly assertCurrent: () => void }): Promise<PartnerSessionView> {
    const { root } = input;
    input.assertCurrent();
    this.#operationalStore.runAuthorizedOperation(input.connection.id, input.connection.authKeyDigest, { id: input.operationId,
      kind: 'partner_topic', body: { partnerId: input.partnerId, expectedRevision: input.expectedRevision.toString(), root } }, () => true);
    const profile = this.#store.getPartner(input.partnerId);
    const existing = this.#store.listSessionLinks(profile.id, 'topic').find(link => JSON.stringify(link.topicRoot) === JSON.stringify(root));
    let replaces: { readonly sessionId: string; readonly operationId: string } | undefined;
    if (existing) {
      const topic = this.getTopic(existing.sessionId)!;
      if (topic.available && !topic.readOnly) return topic;
      if (topic.available || !existing.topicOperationId || !this.#sessionHost.isPrivateSessionCreationClosed(existing.topicOperationId, existing.sessionId)) {
        throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The original topic creation is unavailable or unknown. Its native effect is not replayed.');
      }
      replaces = { sessionId: existing.sessionId, operationId: existing.topicOperationId };
    }
    const assertOwner = () => {
      input.assertCurrent(); this.#operationalStore.authorizeConnection(input.connection.id, input.connection.authKeyDigest);
      const current = this.canonicalCaller(root.sessionId), session = this.#operationalStore.getSession(root.sessionId).descriptor;
      if (current.id !== profile.id || current.revision !== input.expectedRevision || current.profileVersion !== profile.profileVersion
        || session.binding.generation !== root.generation || !partnerTopicRootMessage(this.#operationalStore, root)) {
        throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The original topic root or Partner changed.');
      }
    };
    assertOwner();
    const primary = profile.capabilities.modelChain[0]!;
    let operationId = `partner-topic:${createHash('sha256').update(JSON.stringify([profile.id, root, replaces?.operationId ?? null])).digest('hex')}`;
    // A failed operation without a reserved link never reached native
    // creation. A reserved link can be replaced only with Host close proof.
    for (let retry = 0; this.#operationalStore.findOperation(operationId)?.status === 'failed'; retry++) {
      if (retry >= 20) throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The topic creation needs attention before retrying.');
      operationId = `partner-topic:${createHash('sha256').update(operationId).digest('hex')}`;
    }
    const message = partnerTopicRootMessage(this.#operationalStore, root)!;
    const title = message.blocks.flatMap(block => block.kind === 'text' ? [block.text] : []).join(' ').replace(/\s+/gu, ' ').trim().slice(0, 60);
    const result = await this.#sessionHost.createServiceSession({ operationId, serviceKind: 'partner', targetId: profile.homeTargetId,
      runtimeBackendId: primary.backendId, savedModelGroupId: primary.taskModelGroupId, title: `${profile.displayName}: ${title || 'Topic'}`, providerId: primary.providerId, modelId: primary.modelId,
      ...(primary.effort === undefined ? {} : { effort: primary.effort }), fastMode: primary.fastMode,
      permissionMode: profile.capabilities.permissionMode, planMode: profile.capabilities.planMode, appendSystemPrompt: profile.identitySource,
      assertServiceScope: assertOwner, preparePrivateSession: async sessionId => {
        assertOwner(); this.#store.bindTopicSession({ partnerId: profile.id, expectedRevision: profile.revision, profileVersion: profile.profileVersion, sessionId, root, operationId, ...(replaces ? { replaces } : {}) });
        if (replaces) this.#sessionHost.releasePrivateSessionCreationReceipt(replaces.operationId, replaces.sessionId);
      } });
    assertOwner();
    const topic = this.getTopic(result.value.sessionId);
    if (!topic?.available) throw new PartnerManagerError('PARTNER_SESSION_INACTIVE', 'The topic task is unavailable.');
    return topic;
  }

  listPrivateThreads(partnerId: string): readonly PartnerPrivateThreadRecord[] {
    return this.#store.listPrivateThreads(partnerId);
  }

  getPrivateThread(threadId: string, viewerPartnerId: string): PartnerPrivateThreadViewRecord {
    return this.#store.getPrivateThread(threadId, viewerPartnerId);
  }

  markPrivateThreadRead(
    threadId: string,
    partnerId: string,
    throughSequence: number
  ): PartnerPrivateThreadReadStateRecord {
    return this.#store.markPrivateThreadRead(threadId, partnerId, throughSequence);
  }

  async sendPrivateMessage(input: {
    readonly messageId?: string;
    readonly callerSessionId: string;
    readonly targetPartnerId: string;
    readonly content: string;
  }): Promise<PartnerPrivateMessageDelivery> {
    const caller = this.runtimeCaller(input.callerSessionId);
    const target = this.#store.getPartner(input.targetPartnerId);
    if (target.canonicalSessionId === undefined) {
      throw new PartnerManagerError("PARTNER_DELIVERY_UNAVAILABLE", "The target partner has no canonical task.");
    }
    const [first, second] = caller.id < target.id ? [caller.id, target.id] : [target.id, caller.id];
    return this.#serialized(`private:${first}:${second}`, async () => {
      const reservation = this.#store.reservePrivateMessage({
        ...(input.messageId === undefined ? {} : { id: input.messageId }),
        senderPartnerId: caller.id,
        recipientPartnerId: target.id,
        senderSessionId: input.callerSessionId,
        recipientSessionId: target.canonicalSessionId!,
        content: input.content
      });
      if (reservation.message.deliveryStatus === "failed") {
        throw new PartnerManagerError(
          "PARTNER_DELIVERY_UNAVAILABLE",
          reservation.message.errorText ?? "The target partner did not accept the private message."
        );
      }
      try {
        const message = this.#deliverPrivateMessage(reservation.message);
        return { reservation, message };
      } catch (error) {
        this.#store.markPrivateMessageFailed(
          reservation.message.id,
          publicFailureText(error, "The target partner did not accept the private message.")
        );
        throw new PartnerManagerError(
          "PARTNER_DELIVERY_UNAVAILABLE",
          publicFailureText(error, "The target partner did not accept the private message.")
        );
      }
    });
  }

  async startDelegation(input: {
    readonly delegationId?: string;
    readonly callerSessionId: string;
    readonly targetPartnerId: string;
    readonly title: string;
    readonly objective: string;
  }): Promise<PartnerDelegationView> {
    const caller = this.runtimeCaller(input.callerSessionId);
    const created = this.#store.createDelegation({
      ...(input.delegationId === undefined ? {} : { id: input.delegationId }),
      requesterPartnerId: caller.id,
      targetPartnerId: input.targetPartnerId,
      parentSessionId: input.callerSessionId,
      title: input.title,
      objective: input.objective
    });
    return this.#serialized(`delegation:${created.id}`, async () => {
      const delegation = await this.#resumeDelegation(created.id);
      return this.#delegationView(delegation);
    });
  }

  async getDelegation(delegationId: string, viewerPartnerId: string): Promise<PartnerDelegationView> {
    const current = this.#store.getDelegation(delegationId);
    if (current.requesterPartnerId !== viewerPartnerId && current.targetPartnerId !== viewerPartnerId) {
      throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner delegation was not found.");
    }
    const delegation = await this.#serialized(`delegation:${current.id}`, () => this.#reconcileDelegation(current.id));
    return this.#delegationView(delegation);
  }

  async listDelegations(partnerId: string): Promise<readonly PartnerDelegationView[]> {
    this.#store.getPartner(partnerId);
    const records = this.#store.listDelegations(partnerId);
    const result: PartnerDelegationView[] = [];
    for (const record of records) {
      const delegation = await this.#serialized(`delegation:${record.id}`, () => this.#reconcileDelegation(record.id));
      result.push(this.#delegationView(delegation));
    }
    return result;
  }

  async cancelDelegation(
    delegationId: string,
    requesterPartnerId: string,
    expectedRevision?: bigint
  ): Promise<PartnerDelegationView> {
    return this.#serialized(`delegation:${delegationId}`, async () => {
      let current = this.#store.getDelegation(delegationId);
      if (current.requesterPartnerId !== requesterPartnerId) {
        throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner delegation was not found.");
      }
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        throw new PartnerStoreError(
          "PARTNER_DELEGATION_CHANGED",
          `Partner delegation ${current.id} changed; read it again and retry.`
        );
      }
      current = await this.#reconcileDelegation(delegationId);
      if (isTerminalDelegation(current.status)) return this.#delegationView(current);
      if (current.childSessionId === undefined || current.runId === undefined) {
        current = this.#store.transitionDelegation({
          delegationId: current.id,
          expectedRevision: current.revision,
          status: "cancelled"
        });
        return this.#delegationView(current);
      }
      try {
        await this.#sessionHost.abort(current.childSessionId, current.runId);
        current = this.#store.transitionDelegation({
          delegationId: current.id,
          expectedRevision: current.revision,
          status: "cancelled"
        });
      } catch (error) {
        current = this.#store.transitionDelegation({
          delegationId: current.id,
          expectedRevision: current.revision,
          status: "unknown",
          errorText: publicFailureText(error, "Cancellation could not be confirmed.")
        });
      }
      return this.#delegationView(current);
    });
  }

  async createPartner(input: CreatePartnerInput, assertCurrent?: () => void): Promise<PartnerProfileRecord> {
    return this.#createPartner(input, false, assertCurrent);
  }

  async createImportedPartner(input: CreatePartnerInput): Promise<PartnerProfileRecord> {
    const scope = this.#importScope.getStore();
    if (!input.id || !scope?.active || scope.key !== input.id) throw new PartnerStoreError("PARTNER_INVALID", "Import creation requires its active management owner.");
    return this.#createPartner(input, true);
  }

  /** Trusted package installation may write its managed Home before a model or canonical task exists. */
  async prepareImportedHome(partnerId: string): Promise<string> {
    const scope = this.#importScope.getStore();
    if (!scope?.active || scope.key !== partnerId) throw new PartnerStoreError("PARTNER_INVALID", "Package installation requires its active management owner.");
    const profile = this.#store.getPartner(partnerId);
    if (profile.lifecycle !== "active") throw new PartnerStoreError("PARTNER_CHANGED", "The package Partner is unavailable.");
    const home = await this.#writeHome(profile);
    await this.#prepareAvatar({ partner: profile, homePath: home });
    return home;
  }

  async #createPartner(input: CreatePartnerInput, acceptedImport: boolean, assertCurrent?: () => void): Promise<PartnerProfileRecord> {
    if (!PARTNER_TEMPLATES.some((template) => template.templateId === input.templateId)) {
      throw new PartnerManagerError("PARTNER_TEMPLATE_INVALID", "The selected partner template is unavailable.");
    }
    await assertAvatar(input.avatar);
    assertCurrent?.();
    if (input.capabilities.permissionMode === "bypassPermissions") this.#validateCapabilities(input.capabilities);
    const existing = this.#store.getPartnerCreation(input.requestId);
    const defaults = input.usesDirectoryDefaults ? this.#followingDefaults() : undefined;
    const created = acceptedImport ? this.#store.createImportedPartner(input, defaults) : this.#store.createPartner(input, defaults);
    if (existing !== undefined) return created;
    return this.#serialized(created.id, () => this.#initializeCurrent(created.id));
  }

  async updatePartner(
    partnerId: string,
    expectedRevision: bigint,
    patch: PartnerPatch,
    assertCurrent?: () => void,
    modelOnlyDefaults = false
  ): Promise<PartnerProfileRecord> {
    return this.#serialized(partnerId, async () => {
      const current = this.#store.getPartner(partnerId);
      if (current.revision !== expectedRevision) {
        throw new PartnerStoreError("PARTNER_CHANGED", `Partner ${partnerId} changed; read it again and retry.`);
      }
      if (patch.avatar !== undefined) await assertAvatar(patch.avatar);
      const usesDefaults = patch.usesDirectoryDefaults ?? current.usesDirectoryDefaults;
      if (usesDefaults && patch.capabilities !== undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "A partner using directory defaults cannot also provide capability overrides.");
      }
      const editingWaitingProfile = current.usesDirectoryDefaults && current.capabilities.modelChain.length === 0
        && current.canonicalSessionId === undefined && patch.usesDirectoryDefaults === undefined;
      const capabilities = usesDefaults
        ? this.#effectiveDefaults(current, modelOnlyDefaults) ?? (editingWaitingProfile ? current.capabilities : undefined)
        : patch.capabilities ?? current.capabilities;
      if (capabilities === undefined) {
        throw new PartnerManagerError("PARTNER_MODEL_UNAVAILABLE", "Partner directory defaults are not configured.");
      }
      if (!(capabilities.modelChain.length === 0 && patch.capabilities === undefined && current.canonicalSessionId === undefined)) this.#validateCapabilities(capabilities);
      if (current.canonicalSessionId !== undefined && capabilities.modelChain.some(route => !this.#homeRouteAvailable(this.#operationalStore.getTarget(current.homeTargetId).descriptor, route))) throw modelUnavailable();
      if (capabilities.permissionMode === "bypassPermissions" && current.canonicalSessionId !== undefined) {
        this.#assertFullAccessTarget(current);
      }
      const taskModel = patch.taskModelOverride === null ? undefined : patch.taskModelOverride ?? current.taskModelOverride;
      if (taskModel !== undefined && (JSON.stringify(taskModel) !== JSON.stringify(current.taskModelOverride)
        || capabilities.permissionMode !== current.capabilities.permissionMode || capabilities.planMode !== current.capabilities.planMode)) {
        this.#validateCapabilities({ ...capabilities, modelChain: [taskModel] });
        if (!this.#homeRouteAvailable(this.#operationalStore.getTarget(current.homeTargetId).descriptor, taskModel)) throw modelUnavailable();
      }
      assertCurrent?.();
      const updated = this.#store.updatePartner(partnerId, expectedRevision, patch, usesDefaults ? capabilities : undefined);
      try { return await this.#initializeCurrent(updated.id); }
      finally {
        if (this.#onGroupMemberPresentationChanged) {
          try {
            const latest = this.#store.getPartner(partnerId);
            if (latest.displayName !== current.displayName || JSON.stringify(latest.avatar) !== JSON.stringify(current.avatar)
              || latest.initializationState !== current.initializationState) this.#onGroupMemberPresentationChanged(partnerId);
          } catch { /* A committed profile remains authoritative. Directory reads recompute its projection. */ }
        }
      }
    });
  }

  async setPinned(partnerId: string, expectedRevision: bigint, pinned: boolean, assertAccess: () => void): Promise<PartnerProfileRecord> {
    return this.#serialized(partnerId, async () => {
      assertAccess();
      return this.#store.setPinned(partnerId, expectedRevision, pinned);
    });
  }

  async setHidden(partnerId: string, expectedRevision: bigint, hidden: boolean, assertAccess: () => void): Promise<PartnerProfileRecord> {
    return this.#serialized(partnerId, async () => {
      assertAccess();
      return this.#store.setHidden(partnerId, expectedRevision, hidden);
    });
  }

  async setLifecycle(
    partnerId: string,
    expectedRevision: bigint,
    lifecycle: PartnerLifecycle
  ): Promise<PartnerProfileRecord> {
    return this.#serialized(partnerId, async () => {
      if (lifecycle === "paused") {
        const pause = this.#store.claimPartnerPause(partnerId, expectedRevision);
        await this.#advancePause(pause); return this.#store.getPartner(partnerId);
      }
      const current = this.#store.getPartner(partnerId);
      if (current.lifecycle === "paused" && lifecycle === "active") {
        if (current.revision !== expectedRevision) throw new PartnerStoreError("PARTNER_CHANGED", "Partner changed. Refresh before resuming.");
        return this.#resumePaused(this.#store.getPartnerPause(partnerId)!);
      }
      const updated = this.#store.setLifecycle(partnerId, expectedRevision, lifecycle);
      await this.#routineLifecycle?.(partnerId, updated.lifecycle);
      if (updated.lifecycle !== "active" || updated.initializationState === "ready") return updated;
      const pending = updated.initializationState === "error"
        ? this.#store.prepareInitialization(updated.id, updated.revision)
        : updated;
      return this.#initializeCurrent(pending.id);
    });
  }

  async retryInitialization(partnerId: string, expectedRevision: bigint): Promise<PartnerProfileRecord> {
    return this.#serialized(partnerId, async () => {
      const pending = this.#store.prepareInitialization(partnerId, expectedRevision);
      return this.#initializeCurrent(pending.id);
    });
  }

  async runOwnedManagement<T>(partnerId: string, expectedRevision: bigint, action: () => Promise<T>): Promise<T> {
    return this.#serialized(partnerId, async () => {
      const partner = this.#store.getPartner(partnerId);
      if (partner.revision !== expectedRevision) throw new PartnerStoreError("PARTNER_CHANGED", "Partner changed. Refresh before continuing.");
      if (partner.lifecycle !== "active" || partner.initializationState !== "ready"
        || this.#store.listPendingPartnerRestarts().some(restart => restart.partnerId === partnerId)) {
        throw new PartnerStoreError("PARTNER_INVALID", "Partner is unavailable for management.");
      }
      return action();
    });
  }

  /** One import pass shares the profile mutation lane with edits, pause and deletion. */
  async runImportManagement<T>(partnerId: string, action: () => Promise<T>): Promise<T> {
    return this.#serialized(partnerId, async () => {
      const scope = { key: partnerId, active: true };
      try { return await this.#importScope.run(scope, action); }
      finally { scope.active = false; }
    });
  }

  async #advancePause(pause: PartnerPauseRecord): Promise<void> {
    if (pause.phase !== "closing") return;
    if (this.#pauseFlights.has(pause.partnerId)) throw new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown is still settling. Refresh before retrying.");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const task = this.#finishPause(pause).finally(() => { if (this.#pauseFlights.get(pause.partnerId) === task) this.#pauseFlights.delete(pause.partnerId); });
    this.#pauseFlights.set(pause.partnerId, task);
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown is still awaiting confirmation.")), 30_000); });
    try { await Promise.race([task, timeout]); }
    catch {
      if (this.#store.getPartnerPause(pause.partnerId)?.id === pause.id) this.#store.recordPartnerPauseFailure(pause.partnerId, pause.id);
      throw new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown is pending. Refresh or resume explicitly to continue cleanup.");
    } finally { clearTimeout(timer); }
  }

  async #finishPause(initial: PartnerPauseRecord): Promise<void> {
    let pause = this.#store.getPartnerPause(initial.partnerId)!;
    const assertCurrent = () => {
      if (this.#store.getPartner(pause.partnerId).lifecycle !== "paused" || this.#store.getPartnerPause(pause.partnerId)?.id !== pause.id) {
        throw new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown owner changed.");
      }
    };
    assertCurrent();
    if (!pause.captured) {
      await Promise.allSettled(pause.delegationIds.map(id => this.#locks.get(`delegation:${id}`)).filter((value): value is Promise<void> => value !== undefined));
      assertCurrent();
      const sessions = new Set(this.listSessions(pause.partnerId, true).map(value => value.link.sessionId));
      for (const id of this.#ownedIndependentSessions?.(pause.partnerId) ?? []) sessions.add(id);
      for (const id of pause.delegationIds) { const delegated = this.#store.getDelegation(id); if (delegated.childSessionId) sessions.add(delegated.childSessionId); }
      pause = this.#store.capturePartnerPause(pause.partnerId, pause.id, [...sessions].sort()
        .filter(sessionId => {
          try { this.#operationalStore.getSession(sessionId); return true; }
          catch (error) { if (error instanceof NotFoundError) return false; throw error; }
        })
        .map(sessionId => ({ sessionId, wasQueuePaused: this.#operationalStore.getQueueControl(sessionId).paused, closeCompleted: false })));
    }
    for (const session of pause.sessions) {
      if (session.wasQueuePaused || session.queuePauseRevision !== undefined) continue;
      const queuePauseRevision = this.#sessionHost.preparePartnerPauseQueue({ sessionId: session.sessionId,
        operationId: `partner-pause:${pause.id}:${session.sessionId}`, wasQueuePaused: session.wasQueuePaused });
      pause = this.#store.advancePartnerPauseSession(pause.partnerId, pause.id, { sessionId: session.sessionId,
        ...(queuePauseRevision === undefined ? {} : { queuePauseRevision }) });
    }
    // Closing the native handles can unblock routine cancellation; both owners settle before the paused checkpoint.
    const results = await Promise.allSettled([
      this.#routineLifecycle?.(pause.partnerId, "paused") ?? Promise.resolve(),
      (async () => {
        for (const session of pause.sessions) {
          if (session.closeCompleted) continue;
          assertCurrent();
          await this.#sessionHost.pausePartnerSession({ sessionId: session.sessionId, operationId: `partner-pause:${pause.id}:${session.sessionId}`,
            cancelQueued: pause.delegationIds.some(id => this.#store.getDelegation(id).childSessionId === session.sessionId)
              || this.#ownedIndependentSessions?.(pause.partnerId).includes(session.sessionId) === true,
            assertCurrent, pauseGoal: () => this.#pauseGoal?.(session.sessionId, `partner-pause:${pause.id}:${session.sessionId}:goal`) ?? Promise.resolve() });
          assertCurrent(); this.#store.advancePartnerPauseSession(pause.partnerId, pause.id, { sessionId: session.sessionId, closeCompleted: true });
        }
      })()
    ]);
    if (results.some(result => result.status === "rejected")) throw new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown is still pending.");
    assertCurrent(); this.#store.settlePartnerPause(pause.partnerId, pause.id);
  }

  async #resumePaused(initial: PartnerPauseRecord): Promise<PartnerProfileRecord> {
    if (initial.phase === "closing") await this.#advancePause(initial);
    const pause = this.#store.preparePartnerResume(initial.partnerId, initial.id);
    try {
      await this.#preparePausedProfile(this.#store.getPartner(pause.partnerId));
      await this.#routineLifecycle?.(pause.partnerId, "active");
      for (const session of pause.sessions) this.#sessionHost.restorePartnerQueue({ sessionId: session.sessionId,
        operationId: `partner-pause:${pause.id}:${session.sessionId}`, ...(session.queuePauseRevision === undefined ? {} : { queuePauseRevision: session.queuePauseRevision }) });
      const resumed = this.#store.finishPartnerResume(pause.partnerId, pause.id);
      await this.#resumeIndependentReturns?.(pause.partnerId);
      for (const session of pause.sessions) { try { this.#sessionHost.wakePartnerSession(session.sessionId); } catch { /* A retained historical task need not reactivate. */ } }
      return resumed;
    } catch {
      this.#store.recordPartnerPauseFailure(pause.partnerId, pause.id);
      throw new PartnerStoreError("PARTNER_CHANGED", "Partner resume is pending. Refresh and resume explicitly to continue.");
    }
  }

  restartControls(partnerId: string): { readonly revision: bigint; readonly available: boolean } {
    const partner = this.#store.getPartner(partnerId);
    return { revision: partner.revision, available: partner.lifecycle === "active" && partner.canonicalSessionId !== undefined
      && this.#sessionHost.canRestartPartnerSession(partner.canonicalSessionId) };
  }

  listPendingRestarts(): readonly PartnerRestartRecord[] { return this.#store.listPendingPartnerRestarts(); }
  getRestart(requestId: string): PartnerRestartRecord | undefined { return this.#store.getPartnerRestart(requestId); }
  isRestartRetired(requestId: string): boolean { return this.#store.isPartnerRestartRetired(requestId); }
  retireRestart(requestId: string): PartnerRestartRecord | undefined { return this.#store.retirePartnerRestart(requestId); }

  async restartPartner(input: { readonly requestId: string; readonly partnerId: string;
    readonly expectedRevision: bigint }): Promise<PartnerRestartRecord> {
    return this.#serialized(input.partnerId, async () => {
      const existing = this.#store.getPartnerRestart(input.requestId);
      if (existing !== undefined) {
        if (existing.partnerId !== input.partnerId) throw new PartnerStoreError("PARTNER_INVALID", "The restart belongs to another partner.");
        return existing;
      }
      const partner = this.#store.getPartner(input.partnerId);
      if (!this.restartControls(partner.id).available || partner.canonicalSessionId === undefined) {
        throw new PartnerStoreError("PARTNER_INVALID", "The partner runtime cannot be restarted right now.");
      }
      const binding = this.#operationalStore.getSession(partner.canonicalSessionId).descriptor.binding;
      const restart = this.#store.claimPartnerRestart({ ...input, sourceGeneration: binding.generation,
        sourceBindingFingerprint: createHash("sha256").update(binding.opaqueRef).digest("hex") });
      return this.#advanceRestart(restart);
    });
  }

  async retryRestart(requestId: string): Promise<PartnerRestartRecord> {
    const current = this.#store.getPartnerRestart(requestId);
    if (current === undefined) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner restart was not found.");
    return this.#serialized(current.partnerId, () => this.#advanceRestart(current));
  }

  async #advanceRestart(initial: PartnerRestartRecord): Promise<PartnerRestartRecord> {
    const restart = this.#store.getPartnerRestart(initial.requestId)!;
    if (restart.phase === "ready") return restart;
    const operationId = `partner-restart:${createHash("sha256").update(restart.requestId).digest("hex")}`;
    const assertCurrent = () => {
      const current = this.#store.getPartnerRestart(restart.requestId);
      const partner = this.#store.getPartner(restart.partnerId);
      const session = this.#operationalStore.getSession(restart.sessionId).descriptor;
      if (current?.phase !== "closing" || partner.lifecycle !== "active"
        || partner.canonicalSessionId !== restart.sessionId || partner.revision !== restart.profileRevision
        || session.archived || session.deletedAt !== undefined || session.binding.generation !== restart.sourceGeneration
        || createHash("sha256").update(session.binding.opaqueRef).digest("hex") !== restart.sourceBindingFingerprint) {
        throw new PartnerStoreError("PARTNER_CHANGED", "The runtime restart no longer owns this canonical Session.");
      }
    };
    try {
      assertCurrent();
      await this.#sessionHost.restartPartnerSession({ sessionId: restart.sessionId, operationId, pauseEmptyQueue: false, assertCurrent,
        pauseGoal: () => this.#pauseGoal?.(restart.sessionId, `${operationId}:goal`) ?? Promise.resolve() });
      assertCurrent();
    } catch { return this.#store.settlePartnerRestart(restart.requestId, false); }
    const ready = this.#store.settlePartnerRestart(restart.requestId, true);
    void this.#resumeIndependentReturns?.(restart.partnerId).catch(() => undefined);
    return ready;
  }

  listPendingDeletions(): readonly PartnerDeletionRecord[] { return this.#store.listPendingPartnerDeletions(); }
  getDeletion(requestId: string): PartnerDeletionRecord | undefined { return this.#store.getPartnerDeletion(requestId); }
  isDeletionRetired(requestId: string): boolean { return this.#store.isPartnerDeletionRetired(requestId); }
  retireDeletion(requestId: string): PartnerDeletionRecord | undefined { return this.#store.retirePartnerDeletion(requestId); }

  async deletePartner(input: { readonly requestId: string; readonly partnerId: string;
    readonly expectedRevision: bigint; readonly confirmName: string; readonly keepLocalProject: boolean }): Promise<PartnerDeletionRecord> {
    return this.#serialized(input.partnerId, async () => {
      const existing = this.#store.getPartnerDeletion(input.requestId);
      if (existing) return this.#store.claimPartnerDeletion(input);
      if (input.keepLocalProject) {
        const profile = this.#store.getPartner(input.partnerId);
        this.#localProjectTarget(profile.id, profile.homeTargetId, false);
        await this.#checkedHome(profile.id, true);
      }
      const pause = this.#store.getPartnerPause(input.partnerId);
      if (pause?.phase === "closing") await this.#advancePause(pause);
      if (this.#pauseFlights.has(input.partnerId)) throw new PartnerStoreError("PARTNER_CHANGED", "The previous shutdown is still settling.");
      const deletion = this.#store.claimPartnerDeletion(input);
      return this.#advanceDeletion(deletion);
    });
  }

  async retryDeletion(requestId: string): Promise<PartnerDeletionRecord> {
    const deletion = this.#store.getPartnerDeletion(requestId);
    if (!deletion) throw new PartnerStoreError("PARTNER_NOT_FOUND", "The partner deletion was not found.");
    return this.#serialized(deletion.partnerId, () => this.#advanceDeletion(deletion));
  }

  async #advanceDeletion(initial: PartnerDeletionRecord): Promise<PartnerDeletionRecord> {
    let deletion = this.#store.getPartnerDeletion(initial.requestId)!;
    if (deletion.phase === "completed") return deletion;
    try {
      await this.#routineLifecycle?.(deletion.partnerId, "deleted");
      await this.#prepareImportDeletion?.(deletion.partnerId);
      this.#retireWorkbench?.(deletion.partnerId, deletion.homeTargetId);
      this.#operationalStore.deleteSetting("service", PARTNER_READY_CALLBACK_SCOPE, deletion.partnerId);
      this.#workspaceService.unregister(deletion.homeTargetId);
      try {
        const target = this.#operationalStore.getTarget(deletion.homeTargetId);
        if (target.descriptor.trusted) this.#operationalStore.upsertTarget({ ...target.descriptor, trusted: false }, target.metadata);
      } catch (error) { if (!(error instanceof NotFoundError)) throw error; }
      if (deletion.phase === "closing") {
        await Promise.allSettled(this.#store.listDelegations(deletion.partnerId).map((entry) => this.#locks.get(`delegation:${entry.id}`))
          .filter((entry): entry is Promise<void> => entry !== undefined));
        await this.#sessionHost.quiescePartnerTargetCreations(deletion.homeTargetId);
        const independent = new Set(this.#ownedIndependentSessions?.(deletion.partnerId));
        deletion = this.#store.extendPartnerDeletionSessions(deletion.requestId,
          this.#operationalStore.listSessions({ targetId: deletion.homeTargetId, includeArchived: true, includeDeleted: true })
            .map((session) => session.descriptor.id).concat([...independent]));
        for (const sessionId of deletion.sessionIds) {
          let session;
          try { session = this.#operationalStore.getSession(sessionId).descriptor; }
          catch (error) { if (error instanceof NotFoundError) continue; throw error; }
          const operationId = `partner-retirement:${createHash("sha256").update(`${deletion.requestId}\n${sessionId}`).digest("hex")}`;
          const link = this.#store.getSessionLink(sessionId);
          // A delegated child can belong to a different Partner. Close it without disposing its history or checkout.
          const owned = link ? link.partnerId === deletion.partnerId
            : session.targetId === deletion.homeTargetId || independent.has(sessionId);
          const discard = owned && !deletion.keepLocalProject;
          await this.#sessionHost.retirePartnerSession(sessionId, operationId, {
            deleteIfBlank: owned && !session.worktree, forceDelete: discard || owned && (link?.role === "group" || link?.role === "channel"),
            releaseWorktree: discard && session.worktree !== undefined
          });
        }
        deletion = this.#store.advancePartnerDeletion(deletion.requestId);
      }
      const home = await this.#checkedHome(deletion.partnerId, deletion.keepLocalProject);
      if (deletion.keepLocalProject) {
        if (!home) throw new Error("The project folder is missing.");
        const { partnerId, homeTargetId } = deletion;
        const target = this.#localProjectTarget(partnerId, homeTargetId, true);
        const displayName = this.#store.getPartner(partnerId).displayName;
        await this.#workspaceService.register({ id: homeTargetId, root: home, displayName, trusted: false });
        if (this.#localProjectTarget(partnerId, homeTargetId, true).revision !== target.revision) {
          throw new Error("The project changed during registration.");
        }
        this.#operationalStore.transaction(store => {
          store.upsertTarget({ ...target.descriptor, managed: false, trusted: false, displayName }, { workspaceId: homeTargetId });
          store.deleteSetting("target", homeTargetId, "partner-home.profile");
        });
      } else {
        const { homeTargetId, partnerId } = deletion;
        try {
          this.#operationalStore.transaction(store => {
            store.deleteRetiredPartnerMemory(homeTargetId, partnerId);
            store.deleteSetting("target", homeTargetId, "partner-home.profile");
          });
        } catch (error) {
          // A failed invitation can be deleted before its first Target is registered.
          if (!(error instanceof NotFoundError)) throw error;
        }
        if (home) await rm(home, { recursive: true, force: true });
      }
      this.#forgetIndependentTasks?.(deletion.partnerId);
      return this.#store.completePartnerDeletion(deletion.requestId);
    } catch {
      return this.#store.recordPartnerDeletionFailure(deletion.requestId,
        deletion.phase === "closing" ? "runtime_close_pending" : "home_cleanup_pending");
    }
  }

  #localProjectTarget(partnerId: string, targetId: string, resuming: boolean) {
    const target = this.#operationalStore.getTarget(targetId);
    const metadata = target.metadata as Record<string, unknown> | null;
    const owner = target.descriptor.managed && metadata?.kind === "partner_home" && metadata.partnerId === partnerId;
    const converted = resuming && !target.descriptor.managed && !target.descriptor.trusted && metadata?.workspaceId === targetId
      && Object.keys(metadata).length === 1;
    if ((!owner && !converted) || target.descriptor.remoteWorkspace
      || !samePath(target.descriptor.workspaceRoot, join(this.#homesRoot, partnerHomeDirectoryName(partnerId)))) {
      throw new PartnerStoreError("PARTNER_INVALID", "The Partner must have its original local home to keep the project.");
    }
    return target;
  }

  async #checkedHome(partnerId: string, required: boolean): Promise<string | undefined> {
    let rootInfo;
    try { rootInfo = await lstat(this.#homesRoot); }
    catch (error) { if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("The managed home root changed.");
    const root = await realpath(this.#homesRoot);
    if (!samePath(root, this.#homesRoot)) throw new Error("The managed home root changed.");
    const home = join(root, partnerHomeDirectoryName(partnerId));
    let info;
    try { info = await lstat(home); }
    catch (error) { if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("The managed home is not a directory.");
    const canonical = await realpath(home);
    if (!samePath(canonical, home) || !samePath(dirname(canonical), root)) throw new Error("The managed home escaped its root.");
    return canonical;
  }

  async updateDirectoryDefaults(
    expectedDirectoryRevision: bigint,
    capabilities: PartnerCapabilitiesRecord,
    assertCurrent: () => void = () => {}
  ): Promise<readonly PartnerProfileRecord[]> {
    assertCurrent();
    this.#validateCapabilities(capabilities);
    if (capabilities.permissionMode === "bypassPermissions") {
      for (const profile of this.#store.listPartners().filter(profile => profile.usesDirectoryDefaults && profile.canonicalSessionId !== undefined)) {
        this.#assertFullAccessTarget(profile);
      }
    }
    const affected = this.#store.setDirectoryDefaults(expectedDirectoryRevision, capabilities);
    const reconciled: PartnerProfileRecord[] = [];
    for (const partner of affected) {
      reconciled.push(await this.#serialized(partner.id, () => this.#initializeCurrent(partner.id)));
    }
    return reconciled;
  }

  directoryModelPolicy() {
    const state = this.#store.directoryState();
    return { revision: state.revision, followsAppDefault: !state.defaultCapabilities,
      models: (state.defaultCapabilities ?? this.#followingDefaults())?.modelChain ?? [],
      followers: this.#store.listPartners().filter(profile => profile.usesDirectoryDefaults).length };
  }

  validateDirectoryModel(expectedRevision: bigint, route: PartnerModelRouteRecord) {
    const state = this.#store.directoryState();
    if (state.revision !== expectedRevision) throw new PartnerStoreError("PARTNER_DIRECTORY_CHANGED", "The Partner directory changed.");
    this.#validateCapabilities({ permissionMode: "ask", planMode: false,
      ...(state.defaultCapabilities ?? state.followingDefaultPolicy), modelChain: [route] });
    for (const profile of this.#store.listPartners()) {
      if (!profile.usesDirectoryDefaults) continue;
      if (this.#homeChanging(profile.id)) throw modelUnavailable();
      this.#validateCapabilities({ ...profile.capabilities, modelChain: [route] });
      if (!profile.canonicalSessionId) continue;
      const current = this.#operationalStore.getSession(profile.canonicalSessionId).descriptor;
      const home = this.#operationalStore.getTarget(profile.homeTargetId).descriptor;
      if (current.targetId !== home.id || !home.trusted || !home.managed || current.archived || current.deletedAt !== undefined
        || current.permissionMode !== profile.capabilities.permissionMode || current.planMode !== profile.capabilities.planMode
        || !this.#homeRouteAvailable(home, route) || route.taskModelGroupId && home.remoteWorkspace) throw modelUnavailable();
      if (profile.capabilities.permissionMode === "bypassPermissions") this.#assertFullAccessTarget(profile);
    }
  }

  /** Commit the reviewed Partner DB change once. The existing per-profile
   * recovery path also completes any interrupted native application. */
  commitDirectoryModel(expectedRevision: bigint, route: PartnerModelRouteRecord, followAppDefault: boolean) {
    this.validateDirectoryModel(expectedRevision, route);
    const profiles = this.#store.setDirectoryDefaultModel(expectedRevision, route, followAppDefault);
    return async (assertCurrent: () => void): Promise<"applied" | "partial"> => {
      let failed = false;
      for (const profile of profiles) {
        assertCurrent();
        await this.#serialized(profile.id, async () => {
          assertCurrent();
          const current = this.#store.getPartner(profile.id);
          if (current.profileVersion !== profile.profileVersion || this.#homeChanging(profile.id)) { failed = true; return; }
          try {
            const result = await this.#initializeCurrent(profile.id);
            if (result.initializationState === "error") failed = true;
          } catch { failed = true; }
        });
      }
      return failed ? "partial" : "applied";
    };
  }

  #followingDefaults(current?: PartnerProfileRecord): PartnerCapabilitiesRecord | undefined {
    const route = this.#appDefaultModel?.();
    const policy = current?.capabilities ?? this.#store.directoryState().followingDefaultPolicy;
    return route === undefined ? undefined : { modelChain: [route], permissionMode: policy?.permissionMode ?? "ask",
      planMode: policy?.planMode ?? false, inputHandoff: policy?.inputHandoff ?? true };
  }
  #effectiveDefaults(current: PartnerProfileRecord, modelOnly: boolean): PartnerCapabilitiesRecord | undefined {
    const defaults = this.#store.directoryState().defaultCapabilities ?? this.#followingDefaults(current);
    return defaults === undefined ? undefined : modelOnly ? { ...current.capabilities, modelChain: defaults.modelChain } : defaults;
  }
  async followAppDefaultModel(): Promise<void> {
    if (this.#store.directoryState().defaultCapabilities !== undefined) return;
    for (const profile of this.#store.listPartners().filter(item => item.usesDirectoryDefaults)) {
      await this.#serialized(profile.id, async () => {
        const current = this.#store.getPartner(profile.id);
        if (!current.usesDirectoryDefaults || this.#store.directoryState().defaultCapabilities !== undefined) return;
        const defaults = this.#followingDefaults(current); if (!defaults) return;
        const updated = this.#store.updatePartner(current.id, current.revision, { usesDirectoryDefaults: true }, defaults);
        // Unsupported inherited modes remain visible as initialization errors;
        // a global model change must not silently lower permission or Plan.
        await this.#initializeCurrent(updated.id);
      });
    }
  }

  /** Resume only interrupted work. Explicit failures remain visible until retry. */
  async recoverPending(): Promise<void> {
    for (const pause of this.#store.listPartnerPauses()) {
      await this.#serialized(pause.partnerId, async () => {
        try { if (pause.phase === "resuming") await this.#resumePaused(pause); else await this.#advancePause(pause); }
        catch { /* The durable paused owner remains available for explicit recovery. */ }
      });
    }
    for (const deletion of this.#store.listPendingPartnerDeletions()) {
      await this.#serialized(deletion.partnerId, () => this.#advanceDeletion(deletion));
    }
    for (const partner of this.#store.listPartners({ lifecycle: "active" })) {
      if (partner.initializationState !== "pending"
        && (partner.initializationState !== "ready" || this.#readyCallback(partner) === undefined)) continue;
      await this.#serialized(partner.id, () => this.#initializeCurrent(partner.id));
    }
    for (const message of this.#store.listPendingPrivateMessages()) {
      try {
        this.#deliverPrivateMessage(message);
      } catch {
        // Keep the durable pending reservation. A later explicit recovery or
        // partner action can replay the same Operation without duplicating it.
      }
    }
    for (const delegation of this.#store.listRecoverableDelegations()) {
      await this.#serialized(`delegation:${delegation.id}`, () => this.#reconcileDelegation(delegation.id));
    }
  }

  async retryPendingPrivateMessages(): Promise<void> {
    for (const message of this.#store.listPendingPrivateMessages()) {
      try {
        this.#deliverPrivateMessage(message);
      } catch {
        // Offline or unavailable targets remain explicitly pending.
      }
    }
  }

  #deliverPrivateMessage(message: PartnerPrivateMessageRecord): PartnerPrivateMessageRecord {
    if (message.deliveryStatus !== "pending") return message;
    const sender = this.#store.getPartner(message.senderPartnerId);
    const recipient = this.#store.getPartner(message.recipientPartnerId);
    if (recipient.lifecycle !== "active" || recipient.initializationState !== "ready"
      || recipient.canonicalSessionId !== message.recipientSessionId) {
      throw new PartnerManagerError(
        "PARTNER_DELIVERY_UNAVAILABLE",
        "The target partner canonical task changed before delivery."
      );
    }
    const prompt = [
      `[Private message from partner ${JSON.stringify(sender.displayName)} (${sender.id})]`,
      `Handle this in the current canonical task. Reply only when useful by calling send_private_message with target_partner_id=${JSON.stringify(sender.id)}. Do not send acknowledgement-only replies.`,
      "<partner_message>",
      message.content,
      "</partner_message>"
    ].join("\n\n");
    const execution = this.#sessionHost.enqueueServiceInput({
      operationId: message.operationId,
      sessionId: message.recipientSessionId,
      prompt: servicePrompt(prompt),
      source: "system",
      originSessionId: message.senderSessionId,
      partnerPrivateOrigin: {
        messageId: message.id, threadId: message.threadId,
        senderPartnerId: message.senderPartnerId, recipientPartnerId: message.recipientPartnerId,
        senderDisplayName: sender.displayName
      }
    });
    return this.#store.markPrivateMessageDelivered(message.id, execution.value.runId);
  }

  async #resumeDelegation(delegationId: string): Promise<PartnerDelegationRecord> {
    let current = this.#store.getDelegation(delegationId);
    if (isTerminalDelegation(current.status)) return current;
    const target = this.#store.getPartner(current.targetPartnerId);
    if (target.lifecycle !== "active" || target.initializationState !== "ready") {
      return this.#store.transitionDelegation({
        delegationId: current.id,
        expectedRevision: current.revision,
        status: "failed",
        errorText: "The target partner is inactive or unavailable."
      });
    }
    const snapshot = this.#store.listProfileVersions(target.id)
      .find((version) => version.version === current.targetProfileVersion);
    if (snapshot === undefined) {
      return this.#store.transitionDelegation({
        delegationId: current.id,
        expectedRevision: current.revision,
        status: "failed",
        errorText: "The target partner profile snapshot is unavailable."
      });
    }
    try {
      if (current.childSessionId === undefined) {
        const primary = snapshot.capabilities.modelChain[0]!;
        const execution = await this.#sessionHost.createServiceSession({
          operationId: current.createOperationId,
          serviceKind: "partner",
          savedModelGroupId: primary.taskModelGroupId,
          targetId: target.homeTargetId,
          ...(primary.backendId === this.#operationalStore.getTarget(target.homeTargetId).descriptor.backendId ? {} : { runtimeBackendId: primary.backendId }),
          title: `${target.displayName}: ${current.title}`,
          providerId: primary.providerId,
          modelId: primary.modelId,
          ...(primary.effort === undefined ? {} : { effort: primary.effort }),
          fastMode: primary.fastMode,
          permissionMode: snapshot.capabilities.permissionMode,
          planMode: snapshot.capabilities.planMode,
          appendSystemPrompt: snapshot.identitySource
        });
        current = this.#store.bindDelegationSession(
          current.id,
          current.revision,
          execution.value.sessionId
        );
      }
      if (current.runId === undefined) {
        const requester = this.#store.getPartner(current.requesterPartnerId);
        const prompt = [
          `[Delegated task from partner ${JSON.stringify(requester.displayName)} (${requester.id})]`,
          "Complete this objective as an independent visible task. Report a concise result in this task and preserve useful artifacts through the normal Artifact boundary.",
          "<delegated_objective>",
          current.objective,
          "</delegated_objective>"
        ].join("\n\n");
        const execution = this.#sessionHost.enqueueServiceInput({
          operationId: current.enqueueOperationId,
          sessionId: current.childSessionId!,
          prompt: servicePrompt(prompt),
          source: "system",
          originSessionId: current.parentSessionId
        });
        current = this.#store.transitionDelegation({
          delegationId: current.id,
          expectedRevision: current.revision,
          status: "queued",
          runId: execution.value.runId
        });
      }
      return this.#reconcileDelegation(current.id);
    } catch (error) {
      current = this.#store.getDelegation(current.id);
      if (isTerminalDelegation(current.status)) return current;
      return this.#store.transitionDelegation({
        delegationId: current.id,
        expectedRevision: current.revision,
        status: "unknown",
        errorText: publicFailureText(error, "Delegation dispatch could not be confirmed.")
      });
    }
  }

  async #reconcileDelegation(delegationId: string): Promise<PartnerDelegationRecord> {
    let current = this.#store.getDelegation(delegationId);
    if (isTerminalDelegation(current.status)) return current;
    if (current.childSessionId === undefined || current.runId === undefined) {
      return this.#resumeDelegation(current.id);
    }
    try {
      const run = this.#operationalStore.getRun(current.runId).descriptor;
      const status = run.state === "queued"
        ? "queued"
        : run.state === "running" || run.state === "retrying"
          ? "running"
          : run.state === "waiting"
            ? "waiting"
            : run.state === "completed"
              ? "completed"
              : run.state === "aborted"
                ? "cancelled"
                : run.state === "failed"
                  ? "failed"
                  : "unknown";
      if (status === current.status && status !== "completed" && status !== "failed") return current;
      current = this.#store.transitionDelegation({
        delegationId: current.id,
        expectedRevision: current.revision,
        status,
        ...(status === "completed" ? { resultSummary: this.#delegationResult(current.childSessionId, run.id) } : {}),
        ...(status === "failed" ? {
          errorText: run.error?.message ?? "The delegated task failed."
        } : {})
      });
      return current;
    } catch (error) {
      current = this.#store.getDelegation(current.id);
      if (isTerminalDelegation(current.status)) return current;
      if (current.status === "unknown") return current;
      return this.#store.transitionDelegation({
        delegationId: current.id,
        expectedRevision: current.revision,
        status: "unknown",
        errorText: publicFailureText(error, "Delegation state could not be confirmed.")
      });
    }
  }

  #delegationView(delegation: PartnerDelegationRecord): PartnerDelegationView {
    return {
      delegation,
      artifactCount: delegation.childSessionId === undefined
        ? 0
        : this.#operationalStore.countArtifacts({ sessionId: delegation.childSessionId })
    };
  }

  #delegationResult(sessionId: string, runId: string): string {
    const event = this.#operationalStore.findLatestAssistantReplyForRuns(sessionId, [runId]);
    if (event?.payload.type !== "message_complete") return "The delegated task completed without a text summary.";
    const text = event.payload.blocks
      .filter((block): block is Extract<(typeof event.payload.blocks)[number], { readonly kind: "text" }> => block.kind === "text")
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join("\n\n")
      .slice(0, 12_000);
    return text || "The delegated task completed without a text summary.";
  }

  #latestPublicAssistantReply(sessionId: string): PersistedEvent | undefined {
    let beforeCursor: bigint | undefined;
    for (;;) {
      const page = this.#operationalStore.listEvents({
        sessionId,
        activeNativeTimeline: true,
        messageCompleteOnly: true,
        ...(beforeCursor === undefined ? {} : { beforeCursor }),
        order: "desc",
        limit: 1_000
      });
      const reply = page.find((event) =>
        event.payload.type === "message_complete" && event.payload.role === "assistant" && event.payload.partnerPrivateOrigin === undefined);
      if (reply !== undefined || page.length < 1_000) return reply;
      beforeCursor = page.at(-1)!.globalCursor;
    }
  }

  async #initializeCurrent(partnerId: string): Promise<PartnerProfileRecord> {
    let current = this.#store.getPartner(partnerId);
    if (current.lifecycle === "paused") { await this.#preparePausedProfile(current); return this.#store.getPartner(partnerId); }
    if (current.lifecycle !== "active") return current;
    if (current.initializationState === "ready") return this.#finishReadyCallback(current);
    if (current.canonicalSessionId !== undefined) {
      try { await this.#sessionHost.retryPartnerPolicyRetirement(current.canonicalSessionId); }
      catch { return this.#recordFailure(current, "session_unavailable"); }
    }

    try {
      this.#validateCapabilities(current.capabilities);
    } catch {
      return this.#recordFailure(current, "model_unavailable");
    }

    let homePath: string;
    try {
      homePath = await this.#writeHome(current);
      current = this.#advanceStage(current, "avatar");
    } catch {
      return this.#recordFailure(current, "home_unavailable");
    }

    try {
      await this.#prepareAvatar({ partner: current, homePath });
      current = this.#advanceStage(current, "session");
    } catch {
      return this.#recordFailure(current, "avatar_unavailable");
    }

    try {
      const primary = current.capabilities.modelChain[0]!;
      const target = this.#target(current, primary.backendId, homePath);
      await this.#workspaceService.register({
        id: current.homeTargetId,
        root: target.remoteWorkspace?.workspaceRoot ?? target.workspaceRoot,
        displayName: `${current.displayName} home`,
        trusted: true,
        ...(target.remoteWorkspace === undefined ? {} : { remote: { targetId: target.id, binding: target.remoteWorkspace } })
      });
      await this.#sessionHost.registerTarget(target, {
        ...this.#homeMetadata(current.homeTargetId),
        kind: "partner_home",
        partnerId: current.id,
        profileVersion: current.profileVersion,
        workspaceId: current.homeTargetId
      });
      const existing = this.#canonicalSession(current);
      if (existing !== undefined && !existing.replace) {
        await this.#applyCanonicalSettings(current, existing.sessionId);
      } else {
        const execution = await this.#sessionHost.createServiceSession({
          operationId: `partner-session:${current.id}:${current.profileVersion}:${current.revision}`,
          serviceKind: "partner",
          targetId: current.homeTargetId,
          runtimeBackendId: primary.backendId,
          savedModelGroupId: primary.taskModelGroupId,
          title: current.displayName,
          providerId: primary.providerId,
          modelId: primary.modelId,
          ...(primary.effort === undefined ? {} : { effort: primary.effort }),
          fastMode: primary.fastMode,
          permissionMode: current.capabilities.permissionMode,
          planMode: current.capabilities.planMode,
          appendSystemPrompt: current.identitySource
        });
        const latest = this.#store.getPartner(current.id);
        current = existing?.replace === true
          ? this.#store.replaceCanonicalSession({
              partnerId: latest.id,
              expectedRevision: latest.revision,
              expectedProfileVersion: latest.profileVersion,
              expectedCanonicalSessionId: existing.sessionId,
              sessionId: execution.value.sessionId
            })
          : this.#store.bindCanonicalSession({
              partnerId: latest.id,
              expectedRevision: latest.revision,
              expectedProfileVersion: latest.profileVersion,
              sessionId: execution.value.sessionId
            });
      }
      current = this.#store.getPartner(current.id);
      if (this.#optionsOnReady !== undefined && current.canonicalSessionId !== undefined && this.#readyCallback(current) === undefined) {
        this.#operationalStore.setSetting("service", PARTNER_READY_CALLBACK_SCOPE, current.id, {
          profileVersion: current.profileVersion, targetId: current.homeTargetId, sessionId: current.canonicalSessionId
        } satisfies PartnerReadyCallback);
      }
      const ready = this.#store.markReady(current.id, current.revision);
      current = ready;
      for (const link of this.#store.listSessionLinks(ready.id, 'routine')) {
        const session = this.#operationalStore.findSession(link.sessionId)?.descriptor;
        if (!session || session.archived || session.deletedAt !== undefined || this.isRoutineSessionRetiring(session.id)) continue;
        try {
          const route = this.#routineModel?.(ready.id, link.routineKey!) ?? ready.capabilities.modelChain[0]!;
          await this.#applyCanonicalSettings({ ...ready, capabilities: { ...ready.capabilities, modelChain: [route] } }, session.id, session.title);
          this.#store.advanceRoutineSessionProfile(session.id, link.profileVersion, ready.revision);
        } catch {
          this.#operationalStore.appendDiagnostic({ severity: "warning", component: "partner",
            code: "PARTNER_ROUTINE_PROFILE_PENDING", message: "The routine will reconcile its settings before its next run.",
            details: { partnerId: ready.id, sessionId: session.id } });
        }
      }
    } catch (error) {
      const code: PartnerInitializationErrorCode = error instanceof PartnerStoreError
        && (error.code === "PARTNER_CHANGED" || error.code === "PARTNER_SESSION_CONFLICT")
        ? "state_changed"
        : "session_unavailable";
      return this.#recordFailure(current, code);
    }
    return this.#finishReadyCallback(current);
  }

  #readyCallback(profile: PartnerProfileRecord) {
    const receipt = this.#operationalStore.findSetting<PartnerReadyCallback>("service", PARTNER_READY_CALLBACK_SCOPE, profile.id);
    return receipt?.value.profileVersion === profile.profileVersion && receipt.value.targetId === profile.homeTargetId
      && receipt.value.sessionId === profile.canonicalSessionId ? receipt : undefined;
  }

  async #finishReadyCallback(profile: PartnerProfileRecord): Promise<PartnerProfileRecord> {
    const callback = this.#optionsOnReady, receipt = this.#readyCallback(profile);
    const running = this.#importScope.getStore();
    if (callback === undefined || receipt === undefined || (running?.active && running.key === profile.id)) return profile;
    const scope = { key: profile.id, active: true };
    try {
      await this.#importScope.run(scope, () => callback(profile.id));
    } catch {
      const current = this.#store.getPartner(profile.id);
      if (current.lifecycle === "active" && current.initializationState === "ready" && this.#readyCallback(current)?.revision === receipt.revision) {
        return this.#store.failInitialization(current.id, current.revision, "session_unavailable");
      }
      return current;
    } finally { scope.active = false; }
    if (this.#operationalStore.findSetting("service", PARTNER_READY_CALLBACK_SCOPE, profile.id)?.revision === receipt.revision) {
      this.#operationalStore.deleteSetting("service", PARTNER_READY_CALLBACK_SCOPE, profile.id);
    }
    return this.#store.getPartner(profile.id);
  }

  #canonicalSession(profile: PartnerProfileRecord): { readonly sessionId: string; readonly replace: boolean; readonly missing?: true } | undefined {
    if (profile.canonicalSessionId === undefined) return undefined;
    let session;
    try {
      session = this.#operationalStore.getSession(profile.canonicalSessionId).descriptor;
    } catch (error) {
      if (error instanceof NotFoundError) return { sessionId: profile.canonicalSessionId, replace: true, missing: true };
      throw error;
    }
    if (session.targetId !== profile.homeTargetId) {
      throw new PartnerStoreError("PARTNER_SESSION_CONFLICT", "The canonical Session no longer belongs to this partner home.");
    }
    return {
      sessionId: session.id,
      replace: session.deletedAt !== undefined || session.archived
    };
  }

  async #preparePausedProfile(profile: PartnerProfileRecord): Promise<void> {
    const pause = this.#store.getPartnerPause(profile.id);
    if (!pause || pause.phase === "closing" || !profile.canonicalSessionId) throw new PartnerStoreError("PARTNER_CHANGED", "Partner shutdown is still pending.");
    const assertCurrent = (): void => {
      const current = this.#store.getPartner(profile.id);
      if (current.lifecycle !== "paused" || current.revision !== profile.revision
        || current.canonicalSessionId !== profile.canonicalSessionId || this.#store.getPartnerPause(profile.id)?.id !== pause.id) {
        throw new PartnerStoreError("PARTNER_CHANGED", "The paused Partner settings owner changed.");
      }
    };
    assertCurrent(); this.#validateCapabilities(profile.capabilities);
    const primary = profile.capabilities.modelChain[0]!;
    const homePath = await this.#writeHome(profile); assertCurrent();
    const target = this.#target(profile, primary.backendId, homePath);
    await this.#workspaceService.register({ id: profile.homeTargetId, root: target.remoteWorkspace?.workspaceRoot ?? target.workspaceRoot,
      displayName: `${profile.displayName} home`, trusted: true,
      ...(target.remoteWorkspace === undefined ? {} : { remote: { targetId: target.id, binding: target.remoteWorkspace } }) }); assertCurrent();
    await this.#sessionHost.registerTarget(target, {
      ...this.#homeMetadata(profile.homeTargetId),
      kind: "partner_home", partnerId: profile.id, profileVersion: profile.profileVersion, workspaceId: profile.homeTargetId
    }); assertCurrent();
    const stored = this.#operationalStore.getSession(profile.canonicalSessionId);
    if (stored.descriptor.targetId !== profile.homeTargetId
      || stored.descriptor.deletedAt !== undefined || stored.descriptor.archived) throw new PartnerStoreError("PARTNER_CHANGED", "The paused Partner canonical task changed.");
    await this.#sessionHost.updateServiceSessionPrompt(profile.canonicalSessionId, profile.identitySource); assertCurrent();
    const latest = this.#operationalStore.getSession(profile.canonicalSessionId);
    if (latest.descriptor.backendId !== primary.backendId) {
      this.#operationalStore.updateSession(profile.canonicalSessionId, { title: profile.displayName,
        permissionMode: profile.capabilities.permissionMode, planMode: profile.capabilities.planMode }, latest.revision);
      const runtime = this.#sessionHost.getSessionRuntimeControl(profile.canonicalSessionId);
      await this.#sessionHost.setSessionRuntimeControl({ sessionId: profile.canonicalSessionId, expectedGeneration: runtime.generation,
        patch: { ...primary } }); assertCurrent(); return;
    }
    const runtime = this.#sessionHost.getSessionRuntimeControl(profile.canonicalSessionId);
    if (runtime.handoffState === "pending") {
      await this.#sessionHost.setSessionRuntimeControl({ sessionId: profile.canonicalSessionId,
        expectedGeneration: runtime.generation, patch: { ...primary } }); assertCurrent();
    }
    this.#operationalStore.updateSession(profile.canonicalSessionId, { title: profile.displayName,
      providerId: primary.providerId, modelId: primary.modelId, effort: primary.effort ?? null, fastMode: primary.fastMode,
      permissionMode: profile.capabilities.permissionMode, planMode: profile.capabilities.planMode }, latest.revision);
  }

  async #applyCanonicalSettings(profile: PartnerProfileRecord, sessionId: string, title = profile.displayName): Promise<void> {
    const saved = profile.capabilities.modelChain[0]!;
    const choice = saved.taskModelGroupId ? await this.#sessionHost.preparePartnerModelGroup?.(sessionId, saved.taskModelGroupId, route => {
      try { this.#validateCapabilities({ ...profile.capabilities, modelChain: [route] }); return true; }
      catch (error) { if (error instanceof PartnerManagerError) return false; throw error; }
    }) : undefined;
    const primary = choice?.profile ?? saved;
    await this.#sessionHost.updateServiceSessionPrompt(sessionId, profile.identitySource);
    const before = this.#operationalStore.getSession(sessionId);
    if (before.descriptor.backendId !== primary.backendId) {
      this.#operationalStore.updateSession(sessionId, { title, permissionMode: profile.capabilities.permissionMode,
        planMode: profile.capabilities.planMode }, before.revision);
      const runtime = this.#sessionHost.getSessionRuntimeControl(sessionId);
      await this.#sessionHost.setSessionRuntimeControl({ sessionId, expectedGeneration: runtime.generation, patch: { ...primary } });
      choice?.adopt?.();
      return;
    }
    const runtime = this.#sessionHost.getSessionRuntimeControl(sessionId);
    if (runtime.handoffState === "pending") {
      await this.#sessionHost.setSessionRuntimeControl({ sessionId, expectedGeneration: runtime.generation, patch: { ...primary } });
    }
    try {
      const state = await this.#sessionHost.applySessionSettings(sessionId, {
        providerId: primary.providerId,
        modelId: primary.modelId,
        ...(primary.effort === undefined ? {} : { effort: primary.effort }),
        fastMode: primary.fastMode,
        permissionMode: profile.capabilities.permissionMode,
        planMode: profile.capabilities.planMode
      }, { requireNativeObservation: true, reconcileNativePolicy: runtime.handoffState === "pending" });
      if (state === undefined
        || state.providerId !== primary.providerId
        || state.modelId !== primary.modelId
        || !matchesPartnerEffort(primary.effort, state.effort)
        || state.fastMode !== primary.fastMode
        || (state.permissionMode !== undefined && state.permissionMode !== profile.capabilities.permissionMode)
        || (state.planMode !== undefined && state.planMode !== profile.capabilities.planMode)) {
        throw new Error("The canonical Session did not report the requested partner settings.");
      }
      const latest = this.#operationalStore.getSession(sessionId);
      if (latest.descriptor.targetId !== profile.homeTargetId
        || latest.descriptor.backendId !== primary.backendId
        || latest.descriptor.archived
        || latest.descriptor.deletedAt !== undefined
        || !sameSessionAxes(before.descriptor, latest.descriptor)) {
        throw new PartnerStoreError("PARTNER_CHANGED", "The canonical Session changed while partner settings were applied.");
      }
      this.#operationalStore.updateSession(sessionId, {
        title,
        providerId: state.providerId,
        modelId: state.modelId,
        effort: primary.effort ?? null,
        fastMode: state.fastMode,
        permissionMode: profile.capabilities.permissionMode,
        planMode: profile.capabilities.planMode
      }, latest.revision);
      choice?.adopt?.();
    } catch (error) {
      await this.#sessionHost.retirePartnerPolicyRuntime(sessionId, before.descriptor.binding, () => {
        const owner = this.#store.getPartner(profile.id);
        const link = this.#store.getSessionLink(sessionId);
        if (owner.canonicalSessionId !== sessionId && (link?.partnerId !== owner.id || link.role !== 'routine')
          || owner.homeTargetId !== profile.homeTargetId || owner.lifecycle === "deleted") {
          throw new PartnerStoreError("PARTNER_CHANGED", "The canonical permission owner changed.");
        }
      });
      throw error;
    }
  }

  #assertFullAccessTarget(profile: PartnerProfileRecord): void {
    const target = this.#operationalStore.getTarget(profile.homeTargetId);
    const metadata = target.metadata as Record<string, unknown>;
    if (!target.descriptor.trusted || !target.descriptor.managed || profile.capabilities.modelChain.some(route => !this.#homeRouteAvailable(target.descriptor, route))
      || metadata?.["kind"] !== "partner_home" || metadata?.["partnerId"] !== profile.id) throw modelUnavailable();
  }
  #homeRouteAvailable(target: TargetDescriptor, route: PartnerModelRouteRecord): boolean {
    return target.remoteWorkspace === undefined || target.remoteWorkspace.kind === "device_peer" && this.#remoteHomeModelAvailable(target.id, route);
  }

  #target(profile: PartnerProfileRecord, backendId: string, homePath: string): TargetDescriptor {
    if (profile.canonicalSessionId !== undefined) {
      try {
        const existing = this.#operationalStore.getTarget(profile.homeTargetId);
        backendId = existing.descriptor.backendId;
        if (existing.descriptor.remoteWorkspace?.kind === "device_peer" && existing.descriptor.managed
          && typeof existing.metadata === "object" && existing.metadata !== null
          && "kind" in existing.metadata && existing.metadata.kind === "partner_home"
          && "partnerId" in existing.metadata && existing.metadata.partnerId === profile.id) {
          return { ...existing.descriptor, displayName: `${profile.displayName} home` };
        }
      }
      catch (error) {
        // A retained profile can recreate a missing home Target only when its old Session is also absent.
        if (!(error instanceof NotFoundError) || this.#canonicalSession(profile)?.missing !== true) throw error;
      }
    }
    return {
      id: profile.homeTargetId,
      backendId,
      displayName: `${profile.displayName} home`,
      workspaceRoot: homePath,
      managed: true,
      trusted: true
    };
  }

  #homeMetadata(targetId: string): Record<string, unknown> {
    try { const metadata = this.#operationalStore.getTarget(targetId).metadata;
      return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata) ? metadata as Record<string, unknown> : {};
    } catch (error) { if (error instanceof NotFoundError) return {}; throw error; }
  }

  #validateCapabilities(capabilities: PartnerCapabilitiesRecord): void {
    if (capabilities.modelChain.length < 1 || capabilities.modelChain.length > 5) throw modelUnavailable();
    const identities = new Set<string>();
    for (const route of capabilities.modelChain) {
      const backendId = route.backendId;
      let backend;
      try { backend = this.#operationalStore.getBackend(backendId).descriptor; } catch { throw modelUnavailable(); }
      if (!backendRoutingEnabled(this.#operationalStore, backendId) || backend.health === "unavailable" || backend.installationState !== "installed"
        || backend.authenticationState !== "authenticated" && backend.authenticationState !== "not_required") throw modelUnavailable();
      const identity = `${backendId}\0${route.providerId}\0${route.modelId}`;
      if (identities.has(identity)) throw modelUnavailable();
      identities.add(identity);
      const model = backend.models.find((candidate) =>
        candidate.providerId === route.providerId && candidate.modelId === route.modelId);
      if (model === undefined || !this.#modelRouteEnabled(backendId, route.providerId, route.modelId)) throw modelUnavailable();
      if (route.effort !== undefined && (
        backend.capabilities.get("model.effort")?.supported !== true
        || !model.thinkingLevels.includes(route.effort)
      )) throw modelUnavailable();
      if ((model.thinkingLevels.length > 0) !== (route.effort !== undefined)) throw modelUnavailable();
      if (route.fastMode && (
        backend.capabilities.get("model.fast_mode")?.supported !== true
        || (route.fastMode === "ultrafast" ? model.supportsUltrafastMode !== true : model.supportsFastMode !== true)
      )) throw modelUnavailable();
      if (capabilities.modelChain.filter(candidate => candidate.backendId === backendId).length > 1
        && backend.capabilities.get("model.switch")?.supported !== true) throw modelUnavailable();
      if (capabilities.modelChain.some(candidate => candidate.backendId !== backendId)
        && backend.capabilities.get("session.resume")?.supported !== true) throw modelUnavailable();
    const modes = backend.capabilities.get("permission.modes");
    if (modes?.supported !== true || !modes.options?.includes(capabilities.permissionMode)) {
      throw modelUnavailable();
    }
    if (capabilities.planMode && backend.capabilities.get("plan_mode")?.supported !== true) {
      throw modelUnavailable();
    }
    }
  }

  async #writeHome(profile: PartnerProfileRecord): Promise<string> {
    await mkdir(this.#homesRoot, { recursive: true });
    const root = await realpath(this.#homesRoot);
    const directoryName = partnerHomeDirectoryName(profile.id);
    const homePath = join(root, directoryName);
    await mkdir(homePath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
    const info = await lstat(homePath);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Partner home is not a managed directory.");
    const canonicalHome = await realpath(homePath);
    if (!samePath(dirname(canonicalHome), root)) throw new Error("Partner home escaped its managed root.");
    await atomicWrite(join(canonicalHome, "IDENTITY.md"), `${profile.identitySource}\n`);
    await atomicWrite(join(canonicalHome, ".joko-partner.json"), `${JSON.stringify({
      format: 1,
      partnerId: profile.id,
      profileVersion: profile.profileVersion,
      displayName: profile.displayName,
      avatar: profile.avatar,
      templateId: profile.templateId,
      identitySha256: createHash("sha256").update(profile.identitySource, "utf8").digest("hex"),
      capabilities: profile.capabilities,
      usesDirectoryDefaults: profile.usesDirectoryDefaults
    }, null, 2)}\n`);
    return canonicalHome;
  }

  #advanceStage(
    profile: PartnerProfileRecord,
    stage: Exclude<PartnerInvitationStage, "ready" | "failed">
  ): PartnerProfileRecord {
    const order: Record<Exclude<PartnerInvitationStage, "ready" | "failed">, number> = {
      home: 0,
      avatar: 1,
      session: 2
    };
    if (profile.invitationStage === "ready" || profile.invitationStage === "failed") return profile;
    if (order[profile.invitationStage] >= order[stage]) return profile;
    return this.#store.markInvitationStage(profile.id, profile.revision, stage);
  }

  #recordFailure(
    observed: PartnerProfileRecord,
    code: PartnerInitializationErrorCode
  ): PartnerProfileRecord {
    const current = this.#store.getPartner(observed.id);
    if (current.lifecycle === "deleted" || current.initializationState === "ready") return current;
    try {
      return this.#store.failInitialization(current.id, current.revision, code);
    } catch (error) {
      if (error instanceof PartnerStoreError && error.code === "PARTNER_CHANGED") {
        return this.#store.getPartner(current.id);
      }
      throw error;
    }
  }

  async #serialized<T>(partnerId: string, action: () => Promise<T>): Promise<T> {
    const assertHomeWritable = () => {
      const home = this.#homeScope.getStore();
      if (this.#homeChanging(partnerId) && !(home?.active && home.key === partnerId)) {
        throw new PartnerStoreError("PARTNER_CHANGED", "The Partner is changing its execution computer. Wait or recover that change first.");
      }
    };
    assertHomeWritable();
    const current = this.#importScope.getStore();
    if (current?.active && current.key === partnerId) return action();
    const previous = this.#locks.get(partnerId) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(() => { assertHomeWritable(); return action(); });
    const tail = task.then(() => undefined, () => undefined);
    this.#locks.set(partnerId, tail);
    void tail.finally(() => {
      if (this.#locks.get(partnerId) === tail) this.#locks.delete(partnerId);
    });
    return task;
  }
}

async function assertAvatar(avatar: PartnerAvatarInput): Promise<void> {
  if (typeof avatar === "string") {
    if (!decodePartnerPortrait(avatar)) {
      throw new PartnerManagerError("PARTNER_AVATAR_INVALID", "The selected partner avatar is unavailable.");
    }
    return;
  }
  const { bytes } = decodePartnerAvatar(avatar?.base64);
  try {
    const { default: sharp } = await import("sharp");
    const decoder = sharp(bytes, { limitInputPixels: 40_000_000, failOn: "warning" });
    const metadata = await decoder.metadata();
    if (!["jpeg", "png", "webp"].includes(metadata.format ?? "") || !metadata.width || !metadata.height
      || metadata.width > 16_384 || metadata.height > 16_384 || (metadata.pages ?? 1) !== 1) throw new Error();
    await decoder.resize(1, 1).raw().toBuffer();
  } catch {
    throw new PartnerManagerError("PARTNER_AVATAR_INVALID", "Select a valid, single-frame PNG, JPEG or WebP Partner image.");
  }
}

function modelUnavailable(): PartnerManagerError {
  return new PartnerManagerError(
    "PARTNER_MODEL_UNAVAILABLE",
    "The selected partner model or capability settings are unavailable."
  );
}

function isTerminalDelegation(status: PartnerDelegationRecord["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function publicFailureText(error: unknown, fallback: string): string {
  const text = error instanceof Error ? error.message.trim() : "";
  if (text === "") return fallback;
  return text.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 2_000);
}

function servicePrompt(text: string): PromptInput {
  return {
    text,
    images: [],
    files: [],
    mentions: [],
    disposition: "prompt"
  };
}

async function atomicWrite(path: string, content: string | Uint8Array): Promise<void> {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function matchesPartnerEffort(expected: string | undefined, observed: string | undefined): boolean {
  // A runtime may expose disabled reasoning as an `off` sentinel even when
  // its model catalog has no effort axis. Keep that native representation
  // equivalent to the Partner profile's capability-neutral absence.
  return expected === undefined
    ? observed === undefined || observed === "off"
    : observed === expected;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? resolve(left).toLocaleLowerCase("en-US") === resolve(right).toLocaleLowerCase("en-US")
    : resolve(left) === resolve(right);
}

function sameSessionAxes(left: SessionDescriptor, right: SessionDescriptor): boolean {
  return left.providerId === right.providerId
    && left.modelId === right.modelId
    && left.effort === right.effort
    && left.fastMode === right.fastMode
    && left.permissionMode === right.permissionMode
    && left.planMode === right.planMode;
}
