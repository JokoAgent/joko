import type { SessionDescriptor } from "@joko/core";
import { isTargetDeleted, PartnerStoreError, StoreError, type OperationalStore, type PartnerProfileRecord, type PartnerStore } from "@joko/store";
import { isExtensionTaskControlled } from "./extension-tasks.js";
import { incomingPairedWorker } from "./paired-worker-execution.js";

export interface SelectedPartner { readonly id: string; readonly profileVersion: number }
export interface AssignedPartner extends SelectedPartner { readonly displayName: string }

// Membership follows the Goal or Worker. Private Home permissions remain with PartnerStore.
export const COLLABORATION_PARTNER_KEY = "collaboration.partner.v1";
export function assignedPartner(store: OperationalStore, memberId: string): AssignedPartner | undefined {
  return store.findSetting<AssignedPartner>("service", memberId, COLLABORATION_PARTNER_KEY)?.value;
}
export function partnerSnapshot({ id, profileVersion, displayName }: PartnerProfileRecord): AssignedPartner {
  return { id, profileVersion, displayName };
}

export class CollaborationPartners {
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
