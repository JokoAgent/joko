import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo";
import { CryptoDigestAlgorithm, digestStringAsync } from "expo-crypto";
import {
  appendMobileComposerAttachments,
  assertMobileAttachmentCandidate,
  normalizeMobileAttachmentFileName,
  type MobileAttachmentControls,
  type MobileAttachmentPolicy,
  type MobileComposerAttachment,
  type MobileLocalComposerAttachment,
  type MobilePickedAttachmentCandidate
} from "./mobile-attachments";
import type { MobileAttachmentFiles } from "./mobile-attachment-files";
import {
  emptyMobileComposerDraft,
  insertMobilePastedText,
  mobileComposerMaximumAtoms,
  normalizeMobileComposerDraft,
  replaceMobileComposerRange,
  type MobileComposerAtom,
  type MobileComposerDraft
} from "./mobile-composer-document";
import type { MobileComposerDraftStore } from "./composer-draft-store";
import {
  editableMobileNewTaskDraft,
  type MobileNewTaskDraft,
  type MobileNewTaskDraftIdentity,
  type MobileNewTaskDraftSnapshot,
  type MobileNewTaskDraftStore,
  type MobileNewTaskEditableDraft
} from "./new-task-draft-store";
import { mobileIncomingShareStorageId, mobilePartnerGroupDraftSessionId } from "./mobile-incoming-share-order";
export { mobilePartnerGroupDraftSessionId };

export interface MobileIncomingShareReadyFileItem {
  readonly state: "ready";
  readonly kind: "file";
  readonly itemId: string;
  readonly ordinal: number;
  readonly uri: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly byteSize: number;
  readonly sha256Hex: string;
}

export interface MobileIncomingShareReadyTextItem {
  readonly state: "ready";
  readonly kind: "text" | "url";
  readonly itemId: string;
  readonly ordinal: number;
  readonly text: string;
  readonly byteSize: number;
  readonly sha256Hex: string;
}

export type MobileIncomingShareReadyItem = MobileIncomingShareReadyFileItem | MobileIncomingShareReadyTextItem;

export interface MobileIncomingShareRejectedItem {
  readonly state: "rejected";
  readonly itemId: string;
  readonly ordinal: number;
  readonly fileName?: string;
  readonly reason: string;
}

export type MobileIncomingShareItem = MobileIncomingShareReadyItem | MobileIncomingShareRejectedItem;

interface MobileIncomingShareBatchBase {
  readonly batchId: string;
  readonly orderKey: string;
  readonly createdAtUnixMs: number;
  readonly boundProfileId?: string;
}

export interface MobileIncomingShareClaim {
  readonly claimId: string;
  readonly destinationKind: "new_task" | "existing_task" | "partner_group";
  readonly sessionId?: string;
  readonly targetId: string;
  readonly surfaceOwnerKey: string;
  readonly policyKey: string;
  readonly acceptedItemIds: readonly string[];
  readonly acceptedItemProofs: readonly MobileIncomingShareItemProof[];
}

export type MobileIncomingShareItemProof =
  | { readonly itemId: string; readonly kind: "file"; readonly byteSize: number; readonly sha256Hex: string; readonly fileName: string; readonly mediaType: string }
  | { readonly itemId: string; readonly kind: "text" | "url"; readonly byteSize: number; readonly sha256Hex: string };

export type MobileIncomingShareDestination =
  | { readonly kind: "new_task"; readonly targetId: string }
  | { readonly kind: "existing_task"; readonly targetId: string; readonly sessionId: string }
  | { readonly kind: "partner_group"; readonly targetId: string; readonly groupId: string };

export function mobilePartnerGroupIncomingShareControls(
  profileId: string,
  groupId: string,
  groupApiOwnerKey: string
): MobileAttachmentControls {
  assertProfileId(profileId);
  assertProfileId(groupId);
  return {
    profileId,
    surfaceOwnerKey: `${groupApiOwnerKey}\u001fpartner_group\u001f${groupId}`,
    policy: {
      images: true,
      files: true,
      maximumItems: 20,
      maximumBytes: 30 * 1024 * 1024,
      imageMediaTypes: [],
      fileMediaTypes: []
    }
  };
}

export interface MobileIncomingShareReadyBatch extends MobileIncomingShareBatchBase {
  readonly status: "ready";
  readonly overflowCount: number;
  readonly items: readonly MobileIncomingShareItem[];
  readonly claim?: MobileIncomingShareClaim;
}

export interface MobileIncomingShareInvalidBatch extends MobileIncomingShareBatchBase {
  readonly status: "invalid";
  readonly invalidReason: string;
}

export type MobileIncomingShareBatch = MobileIncomingShareReadyBatch | MobileIncomingShareInvalidBatch;

export interface MobileIncomingShareSnapshot {
  readonly supported: boolean;
  readonly busy: boolean;
  readonly batch?: MobileIncomingShareBatch;
  readonly error?: string;
}

export interface MobileIncomingShareNativeDriver {
  readonly supported: boolean;
  getNextBatch(): Promise<unknown | null>;
  bindBatch(batchId: string, profileId: string): Promise<unknown>;
  removeItem?(batchId: string, profileId: string, itemId: string): Promise<unknown | null>;
  claimBatch(
    batchId: string,
    profileId: string,
    destinationKind: MobileIncomingShareDestination["kind"],
    sessionId: string | null,
    targetId: string,
    surfaceOwnerKey: string,
    policyKey: string,
    acceptedItemIds: readonly string[]
  ): Promise<unknown>;
  acknowledgeBatch(batchId: string, profileId: string, claimId: string): Promise<void>;
  discardBatch(batchId: string): Promise<void>;
}

interface MobileIncomingShareAcceptedBase {
  readonly itemId: string;
  readonly ordinal: number;
  readonly sha256Hex: string;
  readonly storageId: string;
}

export interface MobileIncomingShareAcceptedFileItem extends MobileIncomingShareAcceptedBase, MobilePickedAttachmentCandidate {
  readonly kind: "file";
}

export interface MobileIncomingShareAcceptedTextItem extends MobileIncomingShareAcceptedBase {
  readonly kind: "text" | "url";
  readonly text: string;
  readonly byteSize: number;
}

export type MobileIncomingShareAcceptedItem = MobileIncomingShareAcceptedFileItem | MobileIncomingShareAcceptedTextItem;

export interface MobileIncomingSharePlanRejection {
  readonly itemId?: string;
  readonly ordinal: number;
  readonly fileName?: string;
  readonly reason: string;
}

export interface MobileIncomingSharePlan {
  readonly accepted: readonly MobileIncomingShareAcceptedItem[];
  readonly rejected: readonly MobileIncomingSharePlanRejection[];
}

type MobileIncomingShareListener = () => void;

export class MobileIncomingShareInbox {
  private listeners = new Set<MobileIncomingShareListener>();
  private current: MobileIncomingShareSnapshot;
  private operation?: Promise<unknown>;

  constructor(private readonly driver: MobileIncomingShareNativeDriver = nativeIncomingShareDriver) {
    this.current = { supported: driver.supported, busy: false };
  }

  get snapshot(): MobileIncomingShareSnapshot { return this.current; }
  get canRemoveItems(): boolean { return this.driver.supported && typeof this.driver.removeItem === "function"; }

  subscribe(listener: MobileIncomingShareListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  refresh(): Promise<void> {
    if (!this.driver.supported) return Promise.resolve();
    if (this.operation) return this.operation.then(() => undefined);
    return this.run(async () => {
      const raw = await this.driver.getNextBatch();
      this.publish({ supported: true, busy: true, ...(raw === null ? {} : { batch: normalizeBatch(raw) }) });
    });
  }

  bind(batchId: string, profileId: string): Promise<void> {
    return this.run(async () => {
      const batch = this.requiredBatch(batchId);
      if (batch.status !== "ready") throw new Error("The malformed incoming share cannot be bound to a connection.");
      if (batch.boundProfileId !== undefined && batch.boundProfileId !== profileId) {
        throw new Error("This incoming share is already bound to another Joko connection profile.");
      }
      const next = normalizeBatch(await this.driver.bindBatch(batchId, profileId));
      if (next.status !== "ready" || next.batchId !== batchId || next.boundProfileId !== profileId) {
        throw new Error("The native incoming-share profile binding could not be confirmed.");
      }
      this.publish({ supported: true, busy: true, batch: next });
    });
  }

  removeItem(batchId: string, profileId: string, itemId: string): Promise<void> {
    return this.run(async () => {
      const batch = this.requiredBatch(batchId);
      if (batch.status !== "ready" || batch.boundProfileId !== profileId || batch.claim || !this.driver.removeItem) {
        throw new Error("The incoming share is no longer editable.");
      }
      const remaining = batch.items.filter(item => item.itemId !== itemId);
      if (remaining.length === batch.items.length) throw new Error("The incoming share item changed.");
      try {
        const raw = await this.driver.removeItem(batchId, profileId, itemId);
        if (raw === null && remaining.length === 0) {
          await this.loadAfterRemoval();
          return;
        }
        const next = normalizeBatch(raw);
        if (next.status !== "ready" || next.batchId !== batchId || next.orderKey !== batch.orderKey
          || next.createdAtUnixMs !== batch.createdAtUnixMs || next.boundProfileId !== profileId || next.claim
          || next.overflowCount !== batch.overflowCount || !remaining.length
          || JSON.stringify(next.items) !== JSON.stringify(remaining)) {
          throw new Error("The edited incoming share could not be confirmed.");
        }
        this.publish({ supported: true, busy: true, batch: next });
      } catch (failure) {
        // A lost response can follow a committed native edit. Never reuse the old preview.
        await this.loadAfterRemoval();
        throw failure;
      }
    });
  }

  claim(
    batchId: string,
    profileId: string,
    destination: MobileIncomingShareDestination,
    controls: MobileAttachmentControls,
    plan: MobileIncomingSharePlan
  ): Promise<MobileIncomingShareReadyBatch> {
    return this.run(async () => {
      assertDestination(destination);
      const batch = this.requiredBatch(batchId);
      if (batch.status !== "ready" || batch.boundProfileId !== profileId
        || controls.profileId !== profileId) {
        throw new Error("The incoming share is not bound to this Joko connection profile.");
      }
      const policyKey = mobileIncomingSharePolicyKey(controls.policy);
      if (plan.accepted.some(item => !batch.items.some(candidate => candidate.state === "ready"
        && candidate.itemId === item.itemId && candidate.ordinal === item.ordinal))) {
        throw new Error("The incoming share changed before the target was claimed.");
      }
      const acceptedItemIds = plan.accepted.map((item) => item.itemId);
      const next = normalizeBatch(await this.driver.claimBatch(
        batchId,
        profileId,
        destination.kind,
        destination.kind === "existing_task" ? destination.sessionId : destination.kind === "partner_group" ? destination.groupId : null,
        destination.targetId,
        controls.surfaceOwnerKey,
        policyKey,
        acceptedItemIds
      ));
      if (next.status !== "ready" || next.batchId !== batchId || next.boundProfileId !== profileId
        || !mobileIncomingShareClaimMatches(next, destination, controls, plan)) {
        throw new Error("The native incoming-share target claim could not be confirmed.");
      }
      this.publish({ supported: true, busy: true, batch: next });
      return next;
    });
  }

  acknowledge(batchId: string, profileId: string, claimId: string): Promise<void> {
    return this.run(async () => {
      const batch = this.requiredBatch(batchId);
      if (batch.status !== "ready" || batch.boundProfileId !== profileId
        || batch.claim?.claimId !== claimId) {
        throw new Error("The incoming share claim is not owned by this Joko connection profile.");
      }
      await this.driver.acknowledgeBatch(batchId, profileId, claimId);
      await this.loadAfterRemoval();
    });
  }

  discard(batchId: string): Promise<void> {
    return this.run(async () => {
      this.requiredBatch(batchId);
      await this.driver.discardBatch(batchId);
      await this.loadAfterRemoval();
    });
  }

  private requiredBatch(batchId: string): MobileIncomingShareBatch {
    assertUuid(batchId, "incoming share");
    const batch = this.current.batch;
    if (!batch || batch.batchId !== batchId) throw new Error("The incoming share changed before the action completed.");
    return batch;
  }

  private async loadAfterRemoval(): Promise<void> {
    this.publish({ supported: true, busy: true });
    try {
      const raw = await this.driver.getNextBatch();
      this.publish({ supported: true, busy: true, ...(raw === null ? {} : { batch: normalizeBatch(raw) }) });
    } catch (failure) {
      this.publish({ supported: true, busy: true, error: errorText(failure) });
    }
  }

  private run<Result>(effect: () => Promise<Result>): Promise<Result> {
    if (!this.driver.supported) return Promise.reject(new Error("Incoming sharing is unavailable on this platform."));
    if (this.operation) return Promise.reject(new Error("Another incoming-share action is already in progress."));
    this.publish({ ...this.current, busy: true, error: undefined });
    const operation = effect().catch((failure) => {
      this.publish({ ...this.current, busy: true, error: errorText(failure) });
      throw failure;
    }).finally(() => {
      if (this.operation === operation) {
        this.operation = undefined;
        this.publish({ ...this.current, busy: false });
      }
    });
    this.operation = operation;
    return operation;
  }

  private publish(next: MobileIncomingShareSnapshot): void {
    this.current = next;
    for (const listener of this.listeners) listener();
  }
}

export function planMobileIncomingShare(
  batch: MobileIncomingShareReadyBatch,
  current: readonly MobileComposerAttachment[],
  policy: MobileAttachmentPolicy,
  currentAtoms: readonly MobileComposerAtom[] = []
): MobileIncomingSharePlan {
  const accepted: MobileIncomingShareAcceptedItem[] = [];
  const rejected: MobileIncomingSharePlanRejection[] = [];
  const batchStorageIds = new Set(batch.items.filter(
    (item): item is MobileIncomingShareReadyFileItem => item.state === "ready" && item.kind === "file"
  ).map((item) => mobileIncomingShareStorageId(batch.batchId, item.itemId, item.ordinal)));
  const occupiedByOtherInputs = current.filter((attachment) => !batchStorageIds.has(attachment.attachmentId)).length;
  let remaining = Math.max(0, policy.maximumItems - occupiedByOtherInputs);
  const batchTextIds = new Set(batch.items.filter(
    (item): item is MobileIncomingShareReadyTextItem => item.state === "ready" && item.kind !== "file"
  ).map((item) => mobileIncomingShareStorageId(batch.batchId, item.itemId, item.ordinal)));
  let remainingAtoms = Math.max(0, mobileComposerMaximumAtoms
    - currentAtoms.filter((atom) => !batchTextIds.has(atom.atomId)).length);
  for (const item of batch.items) {
    if (item.state === "rejected") {
      rejected.push({
        itemId: item.itemId,
        ordinal: item.ordinal,
        ...(item.fileName === undefined ? {} : { fileName: item.fileName }),
        reason: item.reason
      });
      continue;
    }
    if (item.kind !== "file") {
      if (remainingAtoms <= 0) {
        rejected.push({ itemId: item.itemId, ordinal: item.ordinal,
          reason: `A message can contain at most ${mobileComposerMaximumAtoms} structured text items.` });
        continue;
      }
      accepted.push({
        kind: item.kind,
        itemId: item.itemId,
        ordinal: item.ordinal,
        text: item.text,
        byteSize: item.byteSize,
        sha256Hex: item.sha256Hex,
        storageId: mobileIncomingShareStorageId(batch.batchId, item.itemId, item.ordinal)
      });
      remainingAtoms -= 1;
      continue;
    }
    try {
      assertMobileAttachmentCandidate(item, policy);
      if (remaining <= 0) {
        rejected.push({
          itemId: item.itemId,
          ordinal: item.ordinal,
          fileName: item.fileName,
          reason: `The current project allows at most ${policy.maximumItems} attachments in this message.`
        });
        continue;
      }
      accepted.push({
        kind: "file",
        itemId: item.itemId,
        ordinal: item.ordinal,
        uri: item.uri,
        fileName: item.fileName,
        mediaType: item.mediaType,
        byteSize: item.byteSize,
        sha256Hex: item.sha256Hex,
        storageId: mobileIncomingShareStorageId(batch.batchId, item.itemId, item.ordinal)
      });
      remaining -= 1;
    } catch (failure) {
      rejected.push({
        itemId: item.itemId,
        ordinal: item.ordinal,
        fileName: item.fileName,
        reason: errorText(failure)
      });
    }
  }
  if (batch.overflowCount > 0) {
    rejected.push({
      ordinal: Number.MAX_SAFE_INTEGER,
      reason: `${batch.overflowCount} additional shared ${batch.overflowCount === 1 ? "item was" : "items were"} rejected because one share can contain at most 20 items.`
    });
  }
  return { accepted, rejected };
}

export function mobileIncomingShareProfileRetired(
  batch: MobileIncomingShareBatch | undefined,
  activeProfileId: string | undefined,
  connectionStarting: boolean,
  savedProfileIds: readonly string[]
): boolean {
  if (connectionStarting || batch?.boundProfileId === undefined) return false;
  return activeProfileId === undefined
    ? !savedProfileIds.includes(batch.boundProfileId)
    : batch.boundProfileId !== activeProfileId;
}

export function mobileIncomingSharePolicyKey(policy: MobileAttachmentPolicy): string {
  const key = JSON.stringify({
    images: policy.images,
    files: policy.files,
    maximumItems: policy.maximumItems,
    maximumBytes: policy.maximumBytes,
    imageMediaTypes: [...policy.imageMediaTypes],
    fileMediaTypes: [...policy.fileMediaTypes]
  });
  if (key.length > 16_384) throw new Error("The project attachment policy is too large to freeze safely.");
  return key;
}

export function mobileIncomingShareClaimMatches(
  batch: MobileIncomingShareReadyBatch,
  destination: MobileIncomingShareDestination,
  controls: MobileAttachmentControls,
  plan: MobileIncomingSharePlan
): boolean {
  const claim = batch.claim;
  const expectedSessionId = destination.kind === "existing_task"
    ? destination.sessionId
    : destination.kind === "partner_group"
      ? destination.groupId
      : undefined;
  return claim !== undefined && claim.destinationKind === destination.kind
    && claim.sessionId === expectedSessionId
    && claim.targetId === destination.targetId
    && claim.surfaceOwnerKey === controls.surfaceOwnerKey
    && claim.policyKey === mobileIncomingSharePolicyKey(controls.policy)
    && equalStrings(claim.acceptedItemIds, plan.accepted.map((item) => item.itemId))
    && sameProofs(claim.acceptedItemProofs, plan.accepted.map(itemProof));
}

export interface MobileIncomingShareCommitRequest {
  readonly batch: MobileIncomingShareReadyBatch;
  readonly profileId: string;
  readonly destination: MobileIncomingShareDestination;
  readonly controls: MobileAttachmentControls;
  readonly newTaskDraftStore: Pick<MobileNewTaskDraftStore, "readSnapshot" | "saveIfRevision" | "flush" | "readDurable">;
  readonly composerDraftStore: Pick<MobileComposerDraftStore, "readSnapshot" | "saveIfRevision" | "flush" | "readDurable">;
  readonly attachmentFiles: Pick<MobileAttachmentFiles, "stageCandidates" | "removeOwnedBytes">;
  readonly validateAuthority: () => Promise<MobileAttachmentControls>;
  readonly acknowledge: () => Promise<void>;
  readonly allowFreshClaim: boolean;
  readonly signal?: AbortSignal;
}

interface MobileIncomingShareCommitResultBase {
  readonly plan: MobileIncomingSharePlan;
  readonly replayed: boolean;
}

export type MobileIncomingShareCommitResult = MobileIncomingShareCommitResultBase & (
  | { readonly destinationKind: "new_task"; readonly draft: MobileNewTaskEditableDraft }
  | { readonly destinationKind: "existing_task"; readonly draft: MobileComposerDraft }
  | { readonly destinationKind: "partner_group"; readonly groupId: string; readonly draft: MobileComposerDraft }
);

export async function commitMobileIncomingShare(
  request: MobileIncomingShareCommitRequest
): Promise<MobileIncomingShareCommitResult> {
  const { batch, profileId, destination, controls, attachmentFiles, signal } = request;
  assertProfileId(profileId);
  assertDestination(destination);
  if (batch.boundProfileId !== profileId || controls.profileId !== profileId) {
    throw new Error("The incoming share is not bound to the active Joko connection profile.");
  }
  signal?.throwIfAborted();
  await assertIncomingShareAuthority(request, controls);
  const newTaskIdentity = { profileId } satisfies MobileNewTaskDraftIdentity;
  const composerIdentity = destination.kind === "existing_task"
    ? { profileId, sessionId: destination.sessionId }
    : destination.kind === "partner_group"
      ? { profileId, sessionId: mobilePartnerGroupDraftSessionId(destination.groupId) }
      : undefined;
  const snapshot = destination.kind === "new_task"
    ? await request.newTaskDraftStore.readSnapshot(newTaskIdentity)
    : await request.composerDraftStore.readSnapshot(composerIdentity!);
  signal?.throwIfAborted();
  await assertIncomingShareAuthority(request, controls);
  const newTaskDraft = destination.kind === "new_task"
    ? requiredEditableDraft(snapshot as MobileNewTaskDraftSnapshot, destination.targetId)
    : undefined;
  const draftInput = newTaskDraft?.input
    ?? (snapshot as Awaited<ReturnType<MobileComposerDraftStore["readSnapshot"]>>).draft
    ?? emptyMobileComposerDraft();
  const plan = planMobileIncomingShare(batch, draftInput.attachments, controls.policy, draftInput.atoms);
  if (!mobileIncomingShareClaimMatches(batch, destination, controls, plan)) {
    throw new Error("The incoming share target, model, or attachment policy changed after it was claimed.");
  }
  for (const item of plan.accepted) {
    if (item.kind === "file") continue;
    await verifyIncomingShareText(item);
    await assertIncomingShareAuthority(request, controls);
  }
  const existing = expectedExistingItems(plan.accepted, draftInput);
  if (existing === "all") {
    await assertIncomingShareAuthority(request, controls);
    if (destination.kind === "new_task") await request.newTaskDraftStore.flush(newTaskIdentity);
    else await request.composerDraftStore.flush(composerIdentity!);
    const durableNewTask = destination.kind === "new_task"
      ? await request.newTaskDraftStore.readDurable(newTaskIdentity) : null;
    if (destination.kind === "new_task" && durableNewTask === null) {
      throw new Error("The imported share could not be confirmed in the retained draft.");
    }
    const durable = destination.kind === "new_task"
      ? requiredEditableDraft({ revision: 0, ...(durableNewTask === null ? {} : { draft: durableNewTask }) }, destination.targetId).input
      : await request.composerDraftStore.readDurable(composerIdentity!);
    if (!durable || expectedExistingItems(plan.accepted, durable) !== "all") {
      throw new Error("The imported share could not be confirmed in the retained draft.");
    }
    const current = destination.kind === "new_task"
      ? requiredEditableDraft(await request.newTaskDraftStore.readSnapshot(newTaskIdentity), destination.targetId).input
      : (await request.composerDraftStore.readSnapshot(composerIdentity!)).draft;
    if (!current || expectedExistingItems(plan.accepted, current) !== "all") {
      throw new Error("The shared-content draft changed before native acknowledgement.");
    }
    await assertIncomingShareAuthority(request, controls);
    await request.acknowledge();
    return destination.kind === "new_task"
      ? { destinationKind: "new_task", draft: editableMobileNewTaskDraft(durableNewTask!), plan, replayed: true }
      : destination.kind === "partner_group"
        ? { destinationKind: "partner_group", groupId: destination.groupId, draft: durable, plan, replayed: true }
        : { destinationKind: "existing_task", draft: durable, plan, replayed: true };
  }
  if (existing === "partial-or-mismatch") {
    throw new Error("The retained draft contains an inconsistent prior import of this share.");
  }
  if (plan.accepted.length === 0) {
    await assertIncomingShareAuthority(request, controls);
    await request.acknowledge();
    return destination.kind === "new_task"
      ? { destinationKind: "new_task", draft: newTaskDraft!, plan, replayed: false }
      : destination.kind === "partner_group"
        ? { destinationKind: "partner_group", groupId: destination.groupId, draft: draftInput, plan, replayed: false }
        : { destinationKind: "existing_task", draft: draftInput, plan, replayed: false };
  }
  if (!request.allowFreshClaim) {
    throw new Error("The prior shared-content write is uncertain; discard this claimed share before sharing again.");
  }

  const fileItems = plan.accepted.filter((item): item is MobileIncomingShareAcceptedFileItem => item.kind === "file");
  for (const item of fileItems) {
    await attachmentFiles.removeOwnedBytes(profileId, item.storageId);
    await assertIncomingShareAuthority(request, controls);
  }
  let staged: readonly MobileLocalComposerAttachment[] = [];
  let draftCommitted = false;
  try {
    let identityIndex = 0;
    if (fileItems.length > 0) staged = await attachmentFiles.stageCandidates(
      profileId, draftInput.attachments, controls.policy, fileItems,
      () => fileItems[identityIndex++]?.storageId ?? "invalid", signal
    );
    if (staged.length !== fileItems.length || staged.some((attachment, index) => {
      const expected = fileItems[index];
      if (!expected) return true;
      return attachment.attachmentId !== expected?.storageId || attachment.fileName !== expected.fileName
        || attachment.mediaType !== expected.mediaType || attachment.byteSize !== expected.byteSize
        || attachment.sha256Hex !== expected.sha256Hex;
    })) {
      throw new Error("A shared file changed while it was copied into Joko.");
    }
    const latest = await assertIncomingShareAuthority(request, controls);
    const latestPlan = planMobileIncomingShare(batch, draftInput.attachments, latest.policy, draftInput.atoms);
    if (!incomingSharePlansEqual(plan, latestPlan)) {
      throw new Error("The project attachment policy changed while the shared files were being copied.");
    }
    let nextInput = normalizeMobileComposerDraft({
      ...draftInput,
      attachments: staged.length === 0 ? draftInput.attachments
        : appendMobileComposerAttachments(draftInput.attachments, staged, latest.policy)
    });
    for (const item of plan.accepted) {
      if (item.kind === "file") continue;
      if (nextInput.text.length > 0) nextInput = replaceMobileComposerRange(nextInput, {
        start: nextInput.text.length, end: nextInput.text.length
      }, "\n\n").draft;
      nextInput = insertMobilePastedText(nextInput, {
        start: nextInput.text.length, end: nextInput.text.length
      }, item.text, item.storageId).draft;
    }
    const saved = destination.kind === "new_task"
      ? request.newTaskDraftStore.saveIfRevision(newTaskIdentity, { ...newTaskDraft!, input: nextInput }, snapshot.revision)
      : request.composerDraftStore.saveIfRevision(composerIdentity!, nextInput, snapshot.revision);
    if (!saved) {
      throw new Error("The draft changed while the shared content was being added.");
    }
    draftCommitted = true;
    if (destination.kind === "new_task") await request.newTaskDraftStore.flush(newTaskIdentity);
    else await request.composerDraftStore.flush(composerIdentity!);
    const retained = destination.kind === "new_task"
      ? await request.newTaskDraftStore.readDurable(newTaskIdentity)
      : await request.composerDraftStore.readDurable(composerIdentity!);
    if (retained === null) {
      throw new Error("The imported shared content could not be confirmed in the retained draft.");
    }
    if (destination.kind === "new_task") {
      requiredEditableDraft({ revision: 0, ...(retained === null ? {} : { draft: retained as MobileNewTaskDraft }) }, destination.targetId);
    }
    const durable: MobileComposerDraft | undefined = destination.kind === "new_task"
      ? (retained as MobileNewTaskDraft | null)?.input
      : (retained as MobileComposerDraft | null) ?? undefined;
    if (!durable || expectedExistingItems(plan.accepted, durable) !== "all") {
      throw new Error("The imported shared content could not be confirmed in the retained draft.");
    }
    const current = destination.kind === "new_task"
      ? requiredEditableDraft(await request.newTaskDraftStore.readSnapshot(newTaskIdentity), destination.targetId).input
      : (await request.composerDraftStore.readSnapshot(composerIdentity!)).draft;
    if (!current || expectedExistingItems(plan.accepted, current) !== "all") {
      throw new Error("The shared-content draft changed before native acknowledgement.");
    }
    await assertIncomingShareAuthority(request, controls);
    await request.acknowledge();
    return destination.kind === "new_task"
      ? { destinationKind: "new_task", draft: editableMobileNewTaskDraft(retained as MobileNewTaskDraft), plan, replayed: false }
      : destination.kind === "partner_group"
        ? { destinationKind: "partner_group", groupId: destination.groupId, draft: durable, plan, replayed: false }
        : { destinationKind: "existing_task", draft: durable, plan, replayed: false };
  } catch (failure) {
    if (!draftCommitted) {
      const cleanupFailures = await cleanupStagedAttachments(attachmentFiles, profileId, staged);
      if (cleanupFailures > 0) {
        throw new Error(`${errorText(failure)} ${cleanupFailures} app-owned shared-file ${cleanupFailures === 1 ? "copy could" : "copies could"} not be removed.`);
      }
    }
    throw failure;
  }
}

function requiredEditableDraft(snapshot: MobileNewTaskDraftSnapshot, targetId: string): MobileNewTaskEditableDraft {
  const draft = snapshot.draft;
  if (!draft || draft.submission !== undefined || draft.targetId !== targetId || !targetId) {
    throw new Error("The retained new-task project changed before the shared files could be added.");
  }
  return editableMobileNewTaskDraft(draft);
}

async function assertIncomingShareAuthority(
  request: MobileIncomingShareCommitRequest,
  frozen: MobileAttachmentControls
): Promise<MobileAttachmentControls> {
  request.signal?.throwIfAborted();
  const latest = await request.validateAuthority();
  request.signal?.throwIfAborted();
  if (latest.profileId !== request.profileId || latest.surfaceOwnerKey !== frozen.surfaceOwnerKey
    || !mobileIncomingSharePoliciesEqual(latest.policy, frozen.policy)) {
    throw new Error("Attachment authority changed while the shared files were being added.");
  }
  return latest;
}

function expectedExistingItems(
  expected: readonly MobileIncomingShareAcceptedItem[],
  current: MobileComposerDraft
): "none" | "all" | "partial-or-mismatch" {
  let matches = 0;
  for (const item of expected) {
    if (item.kind !== "file") {
      const atom = current.atoms.find((candidate) => candidate.atomId === item.storageId);
      if (!atom) continue;
      if (atom.kind !== "pasted-text" || atom.text !== item.text) return "partial-or-mismatch";
      matches += 1;
      continue;
    }
    const attachment = current.attachments.find((candidate) => candidate.attachmentId === item.storageId);
    if (!attachment) continue;
    if (attachment.state !== "local" || attachment.fileName !== item.fileName
      || attachment.mediaType !== item.mediaType || attachment.byteSize !== item.byteSize
      || attachment.sha256Hex !== item.sha256Hex) return "partial-or-mismatch";
    matches += 1;
  }
  if (matches === 0) return "none";
  return matches === expected.length ? "all" : "partial-or-mismatch";
}

async function verifyIncomingShareText(item: MobileIncomingShareAcceptedTextItem): Promise<void> {
  let sha256Hex: string;
  try {
    sha256Hex = await digestStringAsync(CryptoDigestAlgorithm.SHA256, item.text);
  } catch {
    throw new Error("The shared text could not be verified before import.");
  }
  if (sha256Hex !== item.sha256Hex) throw new Error("The shared text changed before import.");
}

function assertDestination(destination: MobileIncomingShareDestination): void {
  assertProfileId(destination.targetId);
  if (destination.kind === "existing_task") assertProfileId(destination.sessionId);
  else if (destination.kind === "partner_group") mobilePartnerGroupDraftSessionId(destination.groupId);
}

function itemProof(item: MobileIncomingShareReadyItem | MobileIncomingShareAcceptedItem): MobileIncomingShareItemProof {
  return item.kind === "file"
    ? { itemId: item.itemId, kind: "file", byteSize: item.byteSize, sha256Hex: item.sha256Hex,
      fileName: item.fileName, mediaType: item.mediaType }
    : { itemId: item.itemId, kind: item.kind, byteSize: item.byteSize, sha256Hex: item.sha256Hex };
}

function sameProofs(left: readonly MobileIncomingShareItemProof[], right: readonly MobileIncomingShareItemProof[]): boolean {
  return left.length === right.length && left.every((proof, index) => {
    const candidate = right[index];
    return candidate !== undefined && proof.itemId === candidate.itemId && proof.kind === candidate.kind
      && proof.byteSize === candidate.byteSize && proof.sha256Hex === candidate.sha256Hex
      && (proof.kind === "file" ? candidate.kind === "file"
        && proof.fileName === candidate.fileName && proof.mediaType === candidate.mediaType : true);
  });
}

async function cleanupStagedAttachments(
  files: Pick<MobileAttachmentFiles, "removeOwnedBytes">,
  profileId: string,
  staged: readonly MobileLocalComposerAttachment[]
): Promise<number> {
  const results = await Promise.allSettled(staged.map((attachment) =>
    files.removeOwnedBytes(profileId, attachment.attachmentId)));
  return results.filter((result) => result.status === "rejected").length;
}

export function mobileIncomingSharePoliciesEqual(
  left: MobileAttachmentPolicy,
  right: MobileAttachmentPolicy
): boolean {
  return left.images === right.images && left.files === right.files
    && left.maximumItems === right.maximumItems && left.maximumBytes === right.maximumBytes
    && equalStrings(left.imageMediaTypes, right.imageMediaTypes)
    && equalStrings(left.fileMediaTypes, right.fileMediaTypes);
}

function incomingSharePlansEqual(left: MobileIncomingSharePlan, right: MobileIncomingSharePlan): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function equalStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function normalizeBatch(raw: unknown): MobileIncomingShareBatch {
  const value = record(raw, "native incoming share");
  const batchId = textField(value, "batchId", 36);
  assertUuid(batchId, "incoming share");
  const orderKey = textField(value, "orderKey", 80);
  if (!/^batch-[0-9]{20}-[0-9a-f-]{36}$/u.test(orderKey) || !orderKey.endsWith(batchId)) {
    throw new Error("The native incoming-share order identity is invalid.");
  }
  const createdAtUnixMs = integerField(value, "createdAtUnixMs", 0, Number.MAX_SAFE_INTEGER);
  const boundProfileId = optionalTextField(value, "boundProfileId", 128);
  if (boundProfileId !== undefined) assertProfileId(boundProfileId);
  if (value.status === "invalid") {
    return {
      status: "invalid",
      batchId,
      orderKey,
      createdAtUnixMs,
      ...(boundProfileId === undefined ? {} : { boundProfileId }),
      invalidReason: textField(value, "invalidReason", 512)
    };
  }
  if (value.status !== "ready" || createdAtUnixMs <= 0 || !Array.isArray(value.items)
    || value.items.length > 20) {
    throw new Error("The native incoming-share batch is invalid.");
  }
  const itemIds = new Set<string>();
  const ordinals = new Set<number>();
  let textBytes = 0;
  const items = value.items.map((rawItem) => {
    const item = record(rawItem, "native incoming-share item");
    const itemId = textField(item, "itemId", 36);
    assertUuid(itemId, "incoming-share item");
    const ordinal = integerField(item, "ordinal", 0, 19);
    if (itemIds.has(itemId) || ordinals.has(ordinal)) {
      throw new Error("The native incoming-share item identity or order is duplicated.");
    }
    itemIds.add(itemId);
    ordinals.add(ordinal);
    if (item.state === "rejected") {
      const fileName = optionalTextField(item, "fileName", 512);
      return {
        state: "rejected" as const,
        itemId,
        ordinal,
        ...(fileName === undefined ? {} : { fileName: normalizeMobileAttachmentFileName(fileName) }),
        reason: textField(item, "reason", 512)
      };
    }
    if (item.state !== "ready") throw new Error("The native incoming-share item state is invalid.");
    if (item.kind === "text" || item.kind === "url") {
      const text = item.text;
      if (typeof text !== "string" || text.length === 0 || text.length > 32 * 1024
        || text.trim().length === 0 || text.includes("\u0000")) {
        throw new Error("The native incoming-share text is invalid.");
      }
      const byteSize = integerField(item, "byteSize", 1, item.kind === "url" ? 8_192 : 32 * 1024);
      if (new TextEncoder().encode(text).byteLength !== byteSize) {
        throw new Error("The native incoming-share text byte size is invalid.");
      }
      if (item.kind === "url") assertSharedUrl(text);
      textBytes += byteSize;
      if (textBytes > 128 * 1024) throw new Error("The native incoming-share text batch is too large.");
      const sha256Hex = textField(item, "sha256Hex", 64);
      if (!/^[0-9a-f]{64}$/u.test(sha256Hex)) throw new Error("The native incoming-share SHA-256 is invalid.");
      return { state: "ready" as const, kind: item.kind as "text" | "url", itemId, ordinal, text, byteSize, sha256Hex };
    }
    if (item.kind !== "file") throw new Error("The native incoming-share item kind is invalid.");
    const uri = textField(item, "uri", 4_096);
    if (!/^file:\/\/\//u.test(uri) || /[\u0000-\u001f\u007f]/u.test(uri)) {
      throw new Error("The native incoming-share file URI is invalid.");
    }
    const fileName = normalizeMobileAttachmentFileName(textField(item, "fileName", 512));
    const mediaType = textField(item, "mediaType", 255);
    if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(mediaType)) {
      throw new Error("The native incoming-share MIME type is invalid.");
    }
    const sha256Hex = textField(item, "sha256Hex", 64);
    if (!/^[0-9a-f]{64}$/u.test(sha256Hex)) throw new Error("The native incoming-share SHA-256 is invalid.");
    return {
      state: "ready" as const,
      kind: "file" as const,
      itemId,
      ordinal,
      uri,
      fileName,
      mediaType,
      byteSize: integerField(item, "byteSize", 1, 30 * 1024 * 1024),
      sha256Hex
    };
  }).sort((left, right) => left.ordinal - right.ordinal);
  const claim = value.claim === undefined ? undefined : normalizeClaim(value.claim, items);
  return {
    status: "ready",
    batchId,
    orderKey,
    createdAtUnixMs,
    ...(boundProfileId === undefined ? {} : { boundProfileId }),
    overflowCount: integerField(value, "overflowCount", 0, 1_000_000),
    items,
    ...(claim === undefined ? {} : { claim })
  };
}

function normalizeClaim(raw: unknown, items: readonly MobileIncomingShareItem[]): MobileIncomingShareClaim {
  const value = record(raw, "native incoming-share claim");
  const claimId = textField(value, "claimId", 36);
  assertUuid(claimId, "incoming-share claim");
  const destinationKind = value.destinationKind;
  if (destinationKind !== "new_task" && destinationKind !== "existing_task" && destinationKind !== "partner_group") {
    throw new Error("The native incoming-share destination kind is invalid.");
  }
  const sessionId = optionalTextField(value, "sessionId", 128);
  if ((destinationKind === "existing_task" || destinationKind === "partner_group") && sessionId === undefined
    || destinationKind === "new_task" && sessionId !== undefined) {
    throw new Error("The native incoming-share task destination is invalid.");
  }
  if (sessionId !== undefined) assertProfileId(sessionId);
  const targetId = textField(value, "targetId", 128);
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(targetId)) {
    throw new Error("The native incoming-share target identity is invalid.");
  }
  const surfaceOwnerKey = opaqueTextField(value, "surfaceOwnerKey", 16_384, true);
  const policyKey = opaqueTextField(value, "policyKey", 16_384, false);
  if (!Array.isArray(value.acceptedItemIds) || value.acceptedItemIds.length > 20) {
    throw new Error("The native incoming-share accepted item identities are invalid.");
  }
  const readyIds = items.filter((item): item is MobileIncomingShareReadyItem => item.state === "ready")
    .map((item) => item.itemId);
  const acceptedItemIds = value.acceptedItemIds.map((itemId) => {
    if (typeof itemId !== "string") throw new Error("The native incoming-share accepted item identity is invalid.");
    assertUuid(itemId, "incoming-share accepted item");
    return itemId;
  });
  if (new Set(acceptedItemIds).size !== acceptedItemIds.length
    || acceptedItemIds.some((itemId) => !readyIds.includes(itemId))
    || !equalStrings(acceptedItemIds, readyIds.filter((itemId) => acceptedItemIds.includes(itemId)))) {
    throw new Error("The native incoming-share accepted item order is invalid.");
  }
  if (!Array.isArray(value.acceptedItemProofs) || value.acceptedItemProofs.length !== acceptedItemIds.length) {
    throw new Error("The native incoming-share accepted item proofs are invalid.");
  }
  const acceptedItemProofs: MobileIncomingShareItemProof[] = value.acceptedItemProofs.map((rawProof, index) => {
    const proof = record(rawProof, "native incoming-share item proof");
    const itemId = textField(proof, "itemId", 36);
    assertUuid(itemId, "incoming-share proof item");
    if (itemId !== acceptedItemIds[index]) throw new Error("The native incoming-share proof order is invalid.");
    const kind = proof.kind;
    if (kind !== "file" && kind !== "text" && kind !== "url") {
      throw new Error("The native incoming-share proof kind is invalid.");
    }
    const sha256Hex = textField(proof, "sha256Hex", 64);
    if (!/^[0-9a-f]{64}$/u.test(sha256Hex)) throw new Error("The native incoming-share proof SHA-256 is invalid.");
    const byteSize = integerField(proof, "byteSize", 1, kind === "file" ? 30 * 1024 * 1024 : kind === "url" ? 8_192 : 32 * 1024);
    if (kind === "file") {
      return { itemId, kind: "file" as const, byteSize, sha256Hex,
        fileName: normalizeMobileAttachmentFileName(textField(proof, "fileName", 512)),
        mediaType: textField(proof, "mediaType", 255) };
    }
    return { itemId, kind: kind as "text" | "url", byteSize, sha256Hex };
  });
  const acceptedItems = items.filter((item): item is MobileIncomingShareReadyItem => item.state === "ready")
    .filter((item) => acceptedItemIds.includes(item.itemId));
  if (!sameProofs(acceptedItemProofs, acceptedItems.map(itemProof))) {
    throw new Error("The native incoming-share accepted content proof changed.");
  }
  return { claimId, destinationKind, ...(sessionId === undefined ? {} : { sessionId }),
    targetId, surfaceOwnerKey, policyKey, acceptedItemIds, acceptedItemProofs };
}

function assertSharedUrl(text: string): void {
  if (!/^https?:\/\//u.test(text) || /[\u0000-\u0020\u007f]/u.test(text)) {
    throw new Error("The native incoming-share URL is invalid.");
  }
  let value: URL;
  try { value = new URL(text); } catch { throw new Error("The native incoming-share URL is invalid."); }
  if ((value.protocol !== "http:" && value.protocol !== "https:") || !value.hostname) {
    throw new Error("The native incoming-share URL is invalid.");
  }
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`The ${name} is invalid.`);
  return value as Record<string, unknown>;
}

function textField(value: Record<string, unknown>, field: string, maximum: number): string {
  const result = value[field];
  if (typeof result !== "string" || result.length < 1 || result.length > maximum
    || /[\u0000-\u001f\u007f]/u.test(result)) throw new Error(`The native incoming-share ${field} is invalid.`);
  return result;
}

function optionalTextField(value: Record<string, unknown>, field: string, maximum: number): string | undefined {
  return value[field] === undefined ? undefined : textField(value, field, maximum);
}

function opaqueTextField(
  value: Record<string, unknown>,
  field: string,
  maximum: number,
  allowAuthoritySeparators: boolean
): string {
  const result = value[field];
  const invalid = allowAuthoritySeparators ? /[\u0000-\u001d\u007f]/u : /[\u0000-\u001f\u007f]/u;
  if (typeof result !== "string" || result.length < 1 || new TextEncoder().encode(result).byteLength > maximum
    || invalid.test(result)) {
    throw new Error(`The native incoming-share ${field} is invalid.`);
  }
  return result;
}

function integerField(
  value: Record<string, unknown>,
  field: string,
  minimum: number,
  maximum: number
): number {
  const result = value[field];
  if (!Number.isSafeInteger(result) || (result as number) < minimum || (result as number) > maximum) {
    throw new Error(`The native incoming-share ${field} is invalid.`);
  }
  return result as number;
}

function assertUuid(value: string, name: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)) {
    throw new Error(`The ${name} identity is invalid.`);
  }
}

function assertProfileId(value: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(value)) throw new Error("The Joko connection profile identity is invalid.");
}

function errorText(value: unknown): string {
  return value instanceof Error && value.message ? value.message : String(value);
}

interface NativeIncomingShareModule {
  getNextBatch(): Promise<unknown | null>;
  bindBatch(batchId: string, profileId: string): Promise<unknown>;
  removeItem?(batchId: string, profileId: string, itemId: string): Promise<unknown | null>;
  claimBatch(
    batchId: string,
    profileId: string,
    destinationKind: MobileIncomingShareDestination["kind"],
    sessionId: string | null,
    targetId: string,
    surfaceOwnerKey: string,
    policyKey: string,
    acceptedItemIds: readonly string[]
  ): Promise<unknown>;
  acknowledgeBatch(batchId: string, profileId: string, claimId: string): Promise<void>;
  discardBatch(batchId: string): Promise<void>;
}

function appleNativeModule(): NativeIncomingShareModule {
  const native = requireOptionalNativeModule<NativeIncomingShareModule>("JokoIncomingShare");
  if (native === null) throw new Error("Incoming sharing requires an installed Joko iOS build.");
  return native;
}

const nativeIncomingShareDriver: MobileIncomingShareNativeDriver = {
  supported: Platform.OS === "ios" || Platform.OS === "android",
  getNextBatch: () => appleNativeModule().getNextBatch(),
  bindBatch: (batchId, profileId) => appleNativeModule().bindBatch(batchId, profileId),
  get removeItem() {
    const native = appleNativeModule();
    return native.removeItem?.bind(native);
  },
  claimBatch: (batchId, profileId, destinationKind, sessionId, targetId, surfaceOwnerKey, policyKey, acceptedItemIds) =>
    appleNativeModule().claimBatch(batchId, profileId, destinationKind, sessionId, targetId, surfaceOwnerKey, policyKey, acceptedItemIds),
  acknowledgeBatch: (batchId, profileId, claimId) =>
    appleNativeModule().acknowledgeBatch(batchId, profileId, claimId),
  discardBatch: (batchId) => appleNativeModule().discardBatch(batchId)
};

export const mobileIncomingShare = new MobileIncomingShareInbox();

export const mobileIncomingShareTesting = {
  incomingShareStorageId: mobileIncomingShareStorageId,
  normalizeBatch
};
