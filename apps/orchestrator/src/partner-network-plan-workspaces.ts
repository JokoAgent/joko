import { basename, sep } from "node:path";
import type { PartnerNetworkPlan, PartnerNetworkRoom } from "@joko/contracts";
import type { PartnerGroupPlan, PartnerGroupRecord } from "@joko/core";
import { networkHash, type OperationalStore, type PartnerGroupStore, type PartnerProfileRecord } from "@joko/store";
import type { ArtifactRecord, ArtifactStore } from "./artifact-store.js";
import type { PartnerGroupWorkDirectories } from "./partner-group-manager.js";
import { NetworkReplyFileSizeError, networkReplyBytes, ingestNetworkReplyFile, replyContainsSecret } from "./partner-network-reply-files.js";

interface LocalPlan { version: 1; hostServerId: string; roomId: string; planId: string; groupId: string; localPlanId: string; accessScope?: string; }
export interface PartnerNetworkPlanAccessScope {
  readonly accessMode: string;
  readonly accessRevision: bigint;
  readonly memoryDigest?: string;
  readonly projectOverride?: { readonly directory: string; readonly key: string };
}
/** Computer-local project paths never enter the shared room or its public plan record. */
export class PartnerNetworkPlanWorkspaces {
  constructor(readonly store: OperationalStore, readonly lanes: PartnerGroupStore, readonly work: PartnerGroupWorkDirectories) {}
  #key(room: PartnerNetworkRoom): string { return networkHash([room.hostServerId, room.id]); }
  project(room: PartnerNetworkRoom): string { return this.store.findSetting<{ directory: string }>("service", "partner-network-projects", this.#key(room))?.value.directory ?? ""; }
  async configure(room: PartnerNetworkRoom, directory: string, assertCurrent: () => void): Promise<string> {
    assertCurrent(); const canonical = directory.trim() ? await this.work.validateProject(directory) : ""; assertCurrent();
    this.store.setSetting("service", "partner-network-projects", this.#key(room), { directory: canonical }); return canonical;
  }
  async validateProject(directory: string, assertCurrent: () => void): Promise<string> {
    assertCurrent();
    try {
      const canonical = await this.work.validateProject(directory);
      assertCurrent();
      return canonical;
    } catch {
      assertCurrent();
      throw new Error("workdir-unavailable");
    }
  }
  async prepare(
    room: PartnerNetworkRoom,
    plan: PartnerNetworkPlan,
    profile: PartnerProfileRecord,
    assertCurrent: () => void,
    scope?: PartnerNetworkPlanAccessScope
  ): Promise<{
    group: PartnerGroupRecord; plan: PartnerGroupPlan; path: string; branch: string | null;
  }> {
    assertCurrent(); if (plan.roomId !== room.id) throw new Error("workdir-unavailable");
    const accessScope = scope === undefined
      ? "owner"
      : `${scope.accessMode}:${scope.accessRevision.toString()}${scope.memoryDigest ? `:${scope.memoryDigest}` : ""}`
        + (scope.projectOverride === undefined ? "" : ":project:" + scope.projectOverride.key);
    const scopedKey = networkHash([room.hostServerId, room.id, plan.id, accessScope]);
    const legacyOwnerKey = networkHash([room.hostServerId, room.id, plan.id]);
    const allowLegacyOwner = scope === undefined || scope.accessMode === "owner" && scope.projectOverride === undefined;
    let saved = this.store.findSetting<LocalPlan>("service", "partner-network-plan-workspaces", scopedKey)?.value
      ?? (allowLegacyOwner ? this.store.findSetting<LocalPlan>("service", "partner-network-plan-workspaces", legacyOwnerKey)?.value : undefined);
    if (saved && (saved.version !== 1 || saved.hostServerId !== room.hostServerId || saved.roomId !== room.id || saved.planId !== plan.id
      || (saved.accessScope !== undefined && saved.accessScope !== accessScope)
      || (saved.accessScope === undefined && !allowLegacyOwner))) {
      throw new Error("workdir-unavailable");
    }
    if (!saved) {
      let group = this.lanes.createExecutionGroup({ requestId: `network-plan:${scopedKey}`, partnerId: profile.id });
      group = this.lanes.update(group.id, group.revision, { name: room.name.slice(0, 40) || "Group", projectDir: (scope?.projectOverride?.directory ?? this.project(room)) || null });
      const localPlan = this.lanes.createPlan(group.id, group.revision, { requestText: plan.requestText.slice(0, 8_000), attachments: [],
        organizerPartnerId: profile.id, organizerName: profile.displayName, steps: [{ partnerId: profile.id, partnerName: profile.displayName, task: "Group plan" }] });
      saved = { version: 1, hostServerId: room.hostServerId, roomId: room.id, planId: plan.id, groupId: group.id, localPlanId: localPlan.id, accessScope };
      this.store.setSetting("service", "partner-network-plan-workspaces", scopedKey, saved);
    }
    const group = this.lanes.ensureExecutionMember(saved.groupId, profile.id); let localPlan = this.lanes.getPlan(saved.localPlanId);
    try {
      const location = await this.work.prepare(group, localPlan, assertCurrent); assertCurrent();
      if (localPlan.workDir !== location.path || localPlan.branch !== location.branch) localPlan = this.lanes.updatePlan(localPlan.id, localPlan.revision, value => ({ ...value, workDir: location.path, branch: location.branch }));
      return { group, plan: localPlan, ...location };
    } catch { assertCurrent(); throw new Error("workdir-unavailable"); }
  }
  snapshot(path: string): Promise<ReadonlyMap<string, string>> { return this.work.snapshot(path); }
  changedFiles(path: string, before: ReadonlyMap<string, string>) { return this.work.changedFiles(path, before); }
  async outputs(path: string, before: ReadonlyMap<string, string>, artifacts: ArtifactStore, signal: AbortSignal, assertCurrent: () => void,
    onUnavailable?: (file?: { reason: "empty" | "oversized"; name: string }) => void): Promise<readonly { artifact: ArtifactRecord; name: string; relativeName: string }[]> {
    const files = await this.changedFiles(path, before), results: { artifact: ArtifactRecord; name: string; relativeName: string }[] = [];
    let remaining = networkReplyBytes;
    for (const name of files.slice(0, 20)) {
      try {
        const file = await ingestNetworkReplyFile(path, name, artifacts, remaining, signal, assertCurrent);
        if (!file) continue;
        remaining -= file.artifact.byteLength;
        results.push({ ...file, relativeName: name.replaceAll("/", sep) });
      } catch (error) {
        signal.throwIfAborted(); assertCurrent();
        if (!onUnavailable) throw error;
        // Never publish the workspace path, private entries or diagnostics for rejected reads.
        const label = basename(name);
        if (error instanceof NetworkReplyFileSizeError && !label.includes("\\") && !replyContainsSecret(Buffer.from(label))) {
          onUnavailable({ reason: error.reason, name: label.replace(/[\p{Cc}\p{Cf}`@]/gu, "_") });
        } else onUnavailable();
      }
    }
    if (files.length > 20) onUnavailable?.();
    return results;
  }
}
