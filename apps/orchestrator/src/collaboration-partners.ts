import type { SessionDescriptor } from "@joko/core";
import { isTargetDeleted, PartnerStoreError, StoreError, TaskShareStore, type OperationalStore, type PartnerProfileRecord, type PartnerStore } from "@joko/store";
import { isExtensionTaskControlled } from "./extension-tasks.js";
import { incomingPairedWorker } from "./paired-worker-execution.js";

export interface SelectedPartner { readonly id: string; readonly profileVersion: number }
export interface AssignedPartner extends SelectedPartner { readonly displayName: string }

// Membership follows the Goal or Worker. Private Home permissions remain with PartnerStore.
export const COLLABORATION_PARTNER_KEY = "collaboration.partner.v1";
export const PRIVATE_WORKER_RESOURCES_KEY = "collaboration.private_worker_resources";
export function assignedPartner(store: OperationalStore, memberId: string): AssignedPartner | undefined {
  return store.findSetting<AssignedPartner>("service", memberId, COLLABORATION_PARTNER_KEY)?.value;
}
export function partnerSnapshot({ id, profileVersion, displayName }: PartnerProfileRecord): AssignedPartner {
  return { id, profileVersion, displayName };
}

export class CollaborationPartners {
  readonly #preparing = new Map<string, { workerId: string; assertCurrent: () => void }>();
  constructor(readonly store: OperationalStore, readonly profiles: PartnerStore,
    readonly localHome: (id: string) => boolean, readonly localBackend: (id: string) => boolean) {}

  private localProject(id: string): boolean {
    const target = this.store.findTarget(id);
    return !!target && target.descriptor.trusted && !isTargetDeleted(target) && !target.descriptor.remoteWorkspace
      && this.localBackend(target.descriptor.backendId);
  }

  private eligible(profile: PartnerProfileRecord): boolean {
    const id = profile.canonicalSessionId, session = id && this.store.findSession(id)?.descriptor;
    const link = session && this.profiles.getSessionLink(session.id);
    return !!session && !!link && link.role === "canonical" && link.partnerId === profile.id
      && profile.lifecycle === "active"
      && profile.initializationState === "ready" && !profile.pauseCleanupPending
      && this.localHome(profile.id) && !session.archived && session.deletedAt === undefined && !session.remoteWorkspace
      && session.targetId === profile.homeTargetId && this.localProject(profile.homeTargetId) && this.localBackend(session.backendId)
      && !this.profiles.isPartnerSessionRestarting(session.id) && !this.profiles.isPartnerTargetRetiring(profile.homeTargetId);
  }

  private eligibleLead(session: SessionDescriptor): boolean {
    return !session.hidden && !session.archived && session.deletedAt === undefined && !session.remoteWorkspace
      && !this.profiles.findPartnerByHomeTarget(session.targetId)
      && this.localBackend(session.backendId) && this.localProject(session.targetId)
      && !this.store.findCollaborationWorkerBySession(session.id) && !incomingPairedWorker(this.store, session.id)
      && !isExtensionTaskControlled(this.store, session.id) && !this.profiles.getSessionLink(session.id)
      && this.store.sessionCreationServiceKind(session.id) === undefined;
  }

  list(leadId: string, generation: number): readonly AssignedPartner[] {
    const lead = this.store.getSession(leadId).descriptor;
    if (lead.binding.generation !== generation || !this.eligibleLead(lead)) return [];
    return this.profiles.listPartners({ lifecycle: "active" }).filter(profile => this.eligible(profile)).map(partnerSnapshot);
  }

  capture(selection: SelectedPartner, leadId: string, targetId: string): PartnerProfileRecord {
    if (!this.eligibleLead(this.store.getSession(leadId).descriptor) || !this.localProject(targetId)
      || this.profiles.findPartnerByHomeTarget(targetId)) {
      throw new StoreError("A Partner requires the original local Lead and a trusted local project.");
    }
    const profile = this.profiles.getPartner(selection.id);
    if (!this.eligible(profile) || profile.profileVersion !== selection.profileVersion) {
      throw new StoreError("The selected Partner changed or is unavailable.");
    }
    return profile;
  }

  private membership(sessionId: string): AssignedPartner | undefined {
    const id = this.store.findCollaborationWorkerBySession(sessionId)?.id ?? this.store.findActiveCollaborationGoalByLeadSession(sessionId)?.id;
    return id === undefined ? undefined : assignedPartner(this.store, id);
  }

  /** Native resource preparation precedes publication of a new or woken runtime. */
  prepareWorker(sessionId: string, workerId: string, assertCurrent: () => void): () => void {
    assertCurrent();
    if (this.#preparing.has(sessionId)) throw new StoreError("Worker resource preparation is already active.");
    const lease = { workerId, assertCurrent };
    this.#preparing.set(sessionId, lease);
    return () => { if (this.#preparing.get(sessionId) === lease) this.#preparing.delete(sessionId); };
  }

  private worker(sessionId: string) {
    const preparing = this.#preparing.get(sessionId);
    return preparing ? this.store.getCollaborationWorker(preparing.workerId) : this.store.findCollaborationWorkerBySession(sessionId);
  }

  refreshRuntimeSessions(sessionId: string, requestRefresh: (id: string) => boolean): boolean {
    const refreshed = requestRefresh(sessionId);
    const link = this.profiles.getSessionLink(sessionId);
    if (link) {
      for (const workerSessionId of this.activeWorkerSessionsForPartner(link.partnerId)) requestRefresh(workerSessionId);
    }
    return refreshed;
  }

  activeWorkerSessionsForPartner(partnerId: string): readonly string[] {
    const sessions: string[] = [];
    for (const worker of this.store.listCollaborationWorkers()) {
      if (!worker.sessionId || worker.runtimeReleased || ["archived", "stopping", "stopped"].includes(worker.status)) continue;
      const selected = assignedPartner(this.store, worker.id);
      if (selected?.id !== partnerId) continue;
      try {
        if (this.workerHome(worker.sessionId, worker.targetId, worker.backendId) !== undefined) {
          sessions.push(worker.sessionId);
        }
      } catch { /* Ineligible or retired workers are skipped. */ }
    }
    return sessions;
  }

  hasWorkerPartner(sessionId: string): boolean {
    const worker = this.worker(sessionId);
    return worker !== undefined && assignedPartner(this.store, worker.id) !== undefined;
  }

  /** Only the selected Partner's runtime resources follow the Worker. Its
   * session, project filesystem, permissions and collaboration tools stay local to the Goal. */
  workerHome(sessionId: string, targetId: string, backendId?: string): string | undefined {
    const preparing = this.#preparing.get(sessionId);
    const worker = this.worker(sessionId);
    const selected = worker && assignedPartner(this.store, worker.id);
    if (!worker || !selected) return undefined;
    preparing?.assertCurrent();
    const goal = this.store.getCollaborationGoal(worker.goalId);
    const lead = this.store.getSession(goal.leadSessionId).descriptor;
    const session = this.store.findSession(sessionId)?.descriptor;
    const profile = this.profiles.getPartner(selected.id);
    // SessionHost advances the native generation before attaching the runtime.
    // Runtime grants fence the current binding independently of Goal bookkeeping.
    if (goal.status !== "active" || goal.sessionGeneration !== lead.binding.generation || !this.eligibleLead(lead)
      || worker.targetId !== targetId || !preparing && worker.runtimeReleased || ["archived", "stopping", "stopped"].includes(worker.status)
      || !this.localProject(targetId) || !this.localBackend(backendId ?? session?.backendId ?? worker.backendId)
      || !this.eligible(profile) || session && (session.targetId !== targetId || session.remoteWorkspace || session.archived || session.deletedAt !== undefined)
      || !preparing && !session) {
      throw new StoreError("The Worker no longer owns this Partner resource selection.");
    }
    // A shared Lead can relay Worker replies to its guests. Its Worker uses
    // project resources without access to the private Partner Home.
    if (new TaskShareStore(this.store).list().some(share => share.status === "active" && share.sessionId === lead.id)) return undefined;
    return profile.homeTargetId;
  }

  admitWorkerHome(sessionId: string, targetId: string, backendId?: string): string | undefined {
    const home = this.workerHome(sessionId, targetId, backendId);
    if (home === undefined) return undefined;
    const { leadSessionId } = this.store.getCollaborationGoal(this.worker(sessionId)!.goalId);
    // Sharing exposes the Lead transcript, including reports based on private resources.
    if (!this.store.findSetting("session", leadSessionId, PRIVATE_WORKER_RESOURCES_KEY)) {
      this.store.setSetting("session", leadSessionId, PRIVATE_WORKER_RESOURCES_KEY, true);
    }
    return home;
  }

  held(sessionId: string): boolean {
    const member = this.membership(sessionId);
    if (!member) return false;
    try { return !this.eligible(this.profiles.getPartner(member.id)); }
    catch (error) {
      if (error instanceof PartnerStoreError && error.code === "PARTNER_NOT_FOUND") return true;
      throw error;
    }
  }

  identityFor(session: SessionDescriptor): string | undefined {
    const selected = this.membership(session.id);
    if (!selected) return undefined;
    const profile = this.profiles.getPartner(selected.id);
    if (!this.eligible(profile) || session.remoteWorkspace || !this.localBackend(session.backendId) || !this.localProject(session.targetId)) {
      throw new StoreError("The collaboration Partner or its local project is unavailable.");
    }
    const version = profile.profileVersion === selected.profileVersion ? profile
      : this.profiles.listProfileVersions(profile.id).find(item => item.version === selected.profileVersion);
    if (!version) throw new StoreError("The collaboration Partner profile version is unavailable.");
    return version.identitySource;
  }
}
