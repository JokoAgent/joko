import { readWidgetUsagePreference, widgetComputer, type WidgetUsagePreference } from "./mobile-widget-usage";
import { readUsageChoice, type UsageChoice } from "./mobile-usage-choice";
import type { PairedCredential } from "./network";
import { ScheduleRunViewJournal, scheduleRunViewProfilePrefix, ViewedPartnerReplyJournal, viewedPartnerReplyProfilePrefix,
  ViewedPartnerConversationJournal, viewedPartnerConversationProfilePrefix, ViewedTaskAttentionJournal, viewedTaskAttentionProfilePrefix } from "@joko/contracts";
import { clearMobileProfileDrafts, rememberMobileJoinedDraft, type MobileProfileDraftStores } from "./mobile-profile-drafts";
import type { MobileTaskOutboxStore } from "./mobile-task-outbox";
import { pairedOwnerDigest, validPairedOperation, type MobilePairedOperation } from "./mobile-paired-workers";
import { parseSavedConnectionEntries, type SavedConnectionEntries } from '@joko/connection-transport/entries';
import { parseDeviceAuthorizationDraft, parseDeviceTransportRequestDraft, type DeviceTransportRequestDraft, type DeviceAuthorizationDraft } from '@joko/connection-transport/device-authorization';
import { normalizeEndpointTransport, rememberEndpointTransport, retainIrohRelayRequest, selectEndpointTransport, trustedEndpointTransport, type EndpointTransportKind, type RetainedIrohRelayRequest } from '@joko/connection-transport/trust';

export interface MobileConnectionProfile {
  readonly entryId?: string;
  readonly endpointPublicKey?: string;
  readonly transportKind?: EndpointTransportKind;
  readonly profileId: string;
  readonly origin: string;
  readonly serverId: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly displayName: string;
}

export interface MobileConnectionIndex {
  readonly profiles: readonly MobileConnectionProfile[];
  readonly automaticProfileId?: string;
}

export interface PendingOperation {
  readonly operationId: string;
  readonly connectionId: string;
  readonly taskJoinId?: string;
  readonly nativeAttach?: import("./mobile-native-attach").NativeAttachReceipt;
  readonly kind: "native-attach" | "create" | "send" | "logout" | "revoke" | "device-rename" | "rename" | "pin" | "archive" | "delete" | "snooze" | "mark-unread" | "inbox-complete" | "inbox-reopen"
    | "message-delete" | "queue-cancel" | "queue-hold" | "queue-edit-lock" | "queue-edit"
    | "queue-interaction-lock" | "queue-reorder" | "queue-resume" | "queue-retry" | "interaction-resolve" | "interaction-dismiss"
    | "session-model" | "session-permission" | "session-plan" | "session-compact" | "session-branch" | "session-stop"
    | "session-shell" | "session-reset" | "session-review" | "session-clone" | "session-fork" | "session-side-chat" | "session-rewind" | "workspace-rewind"
    | "task-tag" | "memory-settings" | "project-profile" | "project-creation"
    | "objective-set" | "objective-pause" | "objective-resume" | "objective-clear"
    | "collaboration-enable" | "collaboration-create" | "collaboration-release" | "collaboration-archive" | "collaboration-end" | "collaboration-paired"
    | "schedule-run" | "schedule-enable" | "schedule-run-restart" | "schedule-run-read"
    | "schedule-runs-read" | "schedule-all-read" | "schedule-run-delete"
    | "schedule-create" | "schedule-update" | "schedule-delete" | "schedule-promote"
    | "schedule-clone" | "schedule-project-remove" | "schedule-project-reconcile" | "voice-settings" | "model-favorite" | "model-source-target"
    | "extension-enabled" | "extension-sidebar" | "extension-package-adopt" | "extension-package-remove" | "extension-settings-routing" | "extension-settings-credential-clear" | "extension-settings-directory"
    | "extension-setup-begin" | "extension-setup-interaction" | "extension-setup-credential"
    | "extension-setup-complete" | "extension-setup-cancel" | "extension-setup-revoke" | "extension-host-ui-review";
  readonly sessionId?: string;
  readonly collaborationOwnerDigest?: string;
  readonly pairedOperation?: MobilePairedOperation;
  readonly runId?: string;
  readonly eventId?: string;
  readonly sourceMessageId?: string;
  readonly historyRewind?: { readonly messageId: string; readonly mutationDigest: string };
  readonly nativeEntryId?: string;
  readonly historyForkTarget?: { readonly backendId: string; readonly providerId: string; readonly modelId: string;
    readonly effortId?: string; readonly fastMode: boolean | "ultrafast" };
  readonly backendId?: string;
  readonly sourceGeneration?: string;
  readonly workspaceId?: string;
  readonly changeSetId?: string;
  readonly queueItemId?: string;
  readonly holdRevision?: string;
  readonly held?: boolean;
  readonly interactionId?: string;
  readonly interactionGeneration?: string;
  readonly interactionRevision?: string;
  readonly interactionDraftKind?: "question" | "plan";
  readonly targetConnectionId?: string;
  readonly targetDeviceId?: string;
  readonly memoryEnabled?: boolean;
  readonly projectRevision?: string;
  readonly scheduleId?: string;
  readonly triggerId?: string;
  readonly targetId?: string;
  readonly extensionId?: string;
  readonly extensionRevision?: string;
  readonly extensionResourceId?: string;
  readonly state: "unknown" | "accepted";
}

// A passive view can prove a previous request but can never reconstruct one.
export interface ViewedAttentionTicket {
  readonly operationId: string;
  readonly mutationDigest: string;
  readonly viewDigest: string;
  readonly createdAt: number;
}

interface ViewedAttentionRecord {
  readonly ownerDigest: string;
  readonly viewDigest: string;
  readonly createdAt: number;
  readonly request?: Pick<ViewedAttentionTicket, "operationId" | "mutationDigest">;
}

export interface RecentMobileExtension {
  readonly owner: string;
  readonly extensionId: string;
}

export function recentMobileExtensionList(rows: readonly RecentMobileExtension[], profile: MobileConnectionProfile, extensionId: string) {
  const owner = pairedOwnerDigest(profile);
  return [{ owner, extensionId }, ...rows.filter(row => row.owner !== owner || row.extensionId !== extensionId)].slice(0, 100);
}

export interface MobileStorage {
  loadExtensionMarketOwner(): Promise<string | undefined>;
  rememberExtensionMarket(profile: MobileConnectionProfile): Promise<void>;
  loadRecentExtensions(): Promise<readonly RecentMobileExtension[]>;
  rememberExtension(profile: MobileConnectionProfile, extensionId: string): Promise<void>;
  readonly viewedTaskAttention?: (owner: MobileConnectionProfile, current: () => boolean) => ViewedTaskAttentionJournal;
  readonly scheduleRunViews?: (owner: MobileConnectionProfile, current: () => boolean) => ScheduleRunViewJournal;
  readonly viewedPartnerReplies: (owner: MobileConnectionProfile, current: () => boolean) => ViewedPartnerReplyJournal;
  readonly viewedPartnerConversations?: (owner: MobileConnectionProfile, current: () => boolean) => ViewedPartnerConversationJournal;
  readonly viewedAttention?: {
    claim(owner: PairedCredential, ticket: ViewedAttentionTicket, current: () => boolean): Promise<boolean>;
    pending(owner: PairedCredential, now: number, current: () => boolean): Promise<ViewedAttentionTicket[]>;
    retire(owner: PairedCredential, ticket: ViewedAttentionTicket, now: number, outcome: "settled" | "undispatched",
      current: () => boolean): Promise<void>;
  };
  readonly profileDrafts?: MobileProfileDraftStores;
  /** Shared with the credential deletion journal so a restart finishes outbox cleanup. */
  readonly taskOutbox?: MobileTaskOutboxStore;
  rememberJoinedDraft(owner: PairedCredential, joinId: string, assertCurrent: () => void): Promise<void>;
  readConnectionEntries?(profile: MobileConnectionProfile): Promise<SavedConnectionEntries | undefined>;
  writeConnectionEntries?(profile: MobileConnectionProfile, entries: SavedConnectionEntries): Promise<void>;
  readDeviceAuthorization?(): Promise<DeviceAuthorizationDraft | undefined>;
  writeDeviceAuthorization?(draft: DeviceAuthorizationDraft | undefined): Promise<void>;
  readDeviceTransportRequest?(): Promise<DeviceTransportRequestDraft | undefined>;
  writeDeviceTransportRequest?(draft: DeviceTransportRequestDraft | undefined): Promise<void>;
  loadConnectionIndex(): Promise<MobileConnectionIndex>;
  loadCredential(profileId: string): Promise<PairedCredential | undefined>;
  /** Reads only the SDK locator, before the anonymous endpoint proof. */
  loadEndpointTransport?(profile: MobileConnectionProfile): Promise<void>;
  saveEndpointTransport?(profile: MobileConnectionProfile): Promise<void>;
  claimIrohRelayRequest?(profile: MobileConnectionProfile, input: RetainedIrohRelayRequest): Promise<RetainedIrohRelayRequest>;
  confirmIrohRelayRequest?(profile: MobileConnectionProfile, input: RetainedIrohRelayRequest, expiresAt: number): Promise<void>;
  saveConnection(credential: PairedCredential): Promise<void>;
  deleteCredential(profileId: string): Promise<void>;
  deleteConnection(profileId: string): Promise<void>;
  loadWidgetUsage?(): Promise<WidgetUsagePreference | undefined>;
  saveWidgetUsage?(preference: WidgetUsagePreference | undefined): Promise<void>;
  loadUsageChoice?(): Promise<UsageChoice | undefined>;
  saveUsageChoice?(choice: UsageChoice): Promise<void>;
  saveAutomaticProfile(profileId?: string): Promise<void>;
  loadPending(): Promise<PendingOperation[]>;
  savePending(items: readonly PendingOperation[]): Promise<void>;
  loadSelection(profileId: string): Promise<string | undefined>;
  saveSelection(profileId: string, sessionId?: string): Promise<void>;
}

export interface MobilePlainStorageDriver {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys?(): Promise<readonly string[]>;
}

export interface MobileSecureStorageDriver extends MobilePlainStorageDriver {
  isAvailable(): Promise<boolean>;
}

export type MobileCredentialStorageFailure = "unavailable" | "unreadable";

export class MobileCredentialStorageError extends Error {
  constructor(readonly failure: MobileCredentialStorageFailure, message: string) {
    super(message);
    this.name = "MobileCredentialStorageError";
  }
}

const profilesKey = "joko.mobile.connection-profiles.v1";
const extensionMarketOwnerKey = "joko.mobile.extension-market-owner.v1";
const recentExtensionsKey = "joko.mobile.recent-extensions.v1";
const widgetUsageKey = "joko.mobile.widget-usage.v1";
const usageChoiceKey = "joko.mobile.usage-choice.v1";
const automaticTargetKey = "joko.mobile.automatic-target.v1";
const connectionMutationIntentKey = "joko.mobile.connection-mutation-intent.v1";
const credentialPrefix = "joko.mobile.connection-credential.v1.";
const transportPrefix = "joko.mobile.connection-transport.v1.";
const pendingKey = "joko.mobile.pending.v1";
const viewedAttentionPrefix = "joko.mobile.viewed-attention.v1.";
const viewedAttentionLifetime = 24 * 60 * 60 * 1_000;
const maximumViewedAttention = 128;
const selectionsKey = "joko.mobile.selections.v1";
const maximumProfiles = 256;

type ConnectionMutationIntent =
  | { readonly kind: "upsert"; readonly profile: MobileConnectionProfile }
  | { readonly kind: "delete-credential" | "delete-connection"; readonly profileId: string };

export function createMobileStorage(
  plain: MobilePlainStorageDriver,
  secure: MobileSecureStorageDriver,
  profileDrafts?: MobileProfileDraftStores,
  taskOutbox?: MobileTaskOutboxStore
): MobileStorage {
  let mutationTail = Promise.resolve();
  const serialized = <T>(action: () => Promise<T>): Promise<T> => {
    const result = mutationTail.then(action, action);
    mutationTail = result.then(() => undefined, () => undefined);
    return result;
  };

  const readRecentExtensions = async (): Promise<RecentMobileExtension[]> => {
    const raw = await plain.getItem(recentExtensionsKey);
    if (!raw || raw.length > 16_384) return [];
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return []; }
    if (!Array.isArray(value) || value.length > 100) return [];
    const rows: RecentMobileExtension[] = [];
    for (const row of value) {
      if (typeof row?.owner !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(row.owner)
        || typeof row.extensionId !== "string" || !/^extension_[a-f0-9]{32}$/u.test(row.extensionId)
        || rows.some(entry => entry.owner === row.owner && entry.extensionId === row.extensionId)) return [];
      rows.push({ owner: row.owner, extensionId: row.extensionId });
    }
    return rows;
  };

  const readProfiles = async (): Promise<MobileConnectionProfile[]> => {
    const raw = await plain.getItem(profilesKey);
    if (raw === null) return [];
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch { throw new Error("The saved Joko connection list is damaged."); }
    if (!Array.isArray(value) || value.length > maximumProfiles) {
      throw new Error("The saved Joko connection list is damaged.");
    }
    const profiles = value.map(readProfile);
    const profileIds = new Set<string>();
    const connectionIds = new Set<string>();
    for (const profile of profiles) {
      if (profileIds.has(profile.profileId) || connectionIds.has(profile.connectionId)) {
        throw new Error("The saved Joko connection list contains duplicate identities.");
      }
      profileIds.add(profile.profileId);
      connectionIds.add(profile.connectionId);
    }
    return profiles;
  };

  const writeProfiles = async (profiles: readonly MobileConnectionProfile[]): Promise<void> => {
    if (profiles.length > maximumProfiles) throw new Error("Too many Joko connections are saved on this device.");
    await plain.setItem(profilesKey, JSON.stringify(profiles));
  };

  const secureAvailable = async (): Promise<void> => {
    let available = false;
    try { available = await secure.isAvailable(); }
    catch { /* normalized below without exposing platform details */ }
    if (!available) {
      throw new MobileCredentialStorageError(
        "unavailable",
        "Protected credential storage is unavailable. The saved connection was kept, but it cannot be used right now."
      );
    }
  };

  const readProtectedConnection = async (key: string): Promise<string | null> => {
    await secureAvailable();
    try { return await secure.getItem(key); }
    catch {
      throw new MobileCredentialStorageError(
        "unavailable",
        "Protected credential storage could not be read. The saved connection was kept."
      );
    }
  };

  const writeEndpointTransport = async (profile: MobileConnectionProfile): Promise<void> => {
    if (profile.transportKind === undefined || profile.transportKind === 'https' || profile.transportKind === 'webrtc') return;
    if (profile.endpointPublicKey === undefined) throw new Error('The selected transport requires a trusted node public key.');
    await secureAvailable();
    const transport = trustedEndpointTransport(profile.origin, profile.endpointPublicKey, profile.transportKind);
    await secure.setItem(`${transportPrefix}${profile.profileId}`, JSON.stringify({ owner: transportOwner(profile), transport }));
  };

  const readCredential = async (profileId: string): Promise<PairedCredential | undefined> => {
    assertLocalId(profileId, "connection profile");
    const raw = await readProtectedConnection(credentialKey(profileId));
    if (raw === null) return undefined;
    try {
      const credential = readCredentialValue(JSON.parse(raw));
      if (credential.profileId !== profileId) throw new Error("profile mismatch");
      return credential;
    } catch {
      throw new MobileCredentialStorageError(
        "unreadable",
        "This saved Joko credential is damaged. Forget this connection in Joko and pair it again."
      );
    }
  };

  // Share the connection deletion lock, not the user-facing pending-operation
  // list. Never hold the lock over a network request or recreate a revoked slot.
  const withViewedAttention = <T>(owner: PairedCredential, now: number, current: () => boolean,
    change: (rows: ViewedAttentionRecord[], ownerDigest: string) => T): Promise<T> => serialized(async () => {
    if (!current()) throw new Error("The task view owner changed.");
    assertLocalId(owner.profileId, "connection profile");
    const key = viewedAttentionPrefix + owner.profileId;
    const raw = await plain.getItem(key);
    const rows: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > maximumViewedAttention || !rows.every(validViewedAttentionRecord)
      || !Number.isSafeInteger(now) || now < 0) throw new Error("The saved task view receipts are invalid.");
    const recent = rows.filter(row => Math.abs(now - row.createdAt) < viewedAttentionLifetime);
    if (new Set(recent.map(row => row.ownerDigest + row.viewDigest)).size !== recent.length
      || new Set(recent.flatMap(row => row.request ? [row.request.operationId] : [])).size !== recent.filter(row => row.request).length) {
      throw new Error("The saved task view receipts conflict.");
    }
    const result = change(recent, pairedOwnerDigest(owner));
    if (!recent.every(validViewedAttentionRecord)) throw new Error("Invalid task view receipt.");
    const next = recent.length ? JSON.stringify(recent) : null;
    if (raw === null && next === null) return result;
    const saved = await readCredential(owner.profileId);
    if (!current() || !saved || !credentialMatchesProfile(saved, owner) || saved.entryId !== owner.entryId
      || saved.authKey !== owner.authKey) throw new Error("The task view owner changed.");
    if (next !== raw) {
      if (next === null) await plain.removeItem(key);
      else await plain.setItem(key, next);
    }
    return result;
  });

  const savedViewOwner = (owner: MobileConnectionProfile, current: () => boolean) => {
    const ownerDigest = pairedOwnerDigest(owner);
    const requireCurrent = () => { if (!current()) throw new Error("The task view owner changed."); };
    const driver = { getItem: (key: string) => plain.getItem(key), setItem: (key: string, value: string) => {
      requireCurrent();
      return plain.setItem(key, value);
    } };
    const lock = (_key: string, action: () => Promise<void>) => serialized(async () => {
      requireCurrent();
      if (!(await readProfiles()).some(profile => profile.profileId === owner.profileId && pairedOwnerDigest(profile) === ownerDigest)) {
        throw new Error("The saved task view owner changed.");
      }
      requireCurrent();
      await action();
    });
    return { driver, lock, ownerKey: [owner.profileId, ownerDigest] };
  };
  const viewedTaskAttention = (owner: MobileConnectionProfile, current: () => boolean) => {
    const { driver, lock, ownerKey } = savedViewOwner(owner, current);
    return new ViewedTaskAttentionJournal(driver, ownerKey, lock);
  };
  const scheduleRunViews = (owner: MobileConnectionProfile, current: () => boolean) => {
    const { driver, lock, ownerKey } = savedViewOwner(owner, current);
    return new ScheduleRunViewJournal(driver, ownerKey, lock);
  };
  const viewedPartnerReplies = (owner: MobileConnectionProfile, current: () => boolean) => {
    const { driver, lock, ownerKey } = savedViewOwner(owner, current);
    return new ViewedPartnerReplyJournal(driver, ownerKey, lock);
  };
  const viewedPartnerConversations = (owner: MobileConnectionProfile, current: () => boolean) => {
    const { driver, lock, ownerKey } = savedViewOwner(owner, current);
    return new ViewedPartnerConversationJournal(driver, ownerKey, lock);
  };

  const readPending = async (): Promise<PendingOperation[]> => {
    const raw = await plain.getItem(pendingKey);
    if (raw === null) return [];
    let value: unknown;
    try { value = JSON.parse(raw); } catch { /* handled below */ }
    if (Array.isArray(value)) return value.filter(isPending);
    throw new Error("The local operation receipt index is invalid.");
  };

  const recoverConnectionMutation = async (): Promise<void> => {
    const raw = await plain.getItem(connectionMutationIntentKey);
    if (raw === null) return;
    let intent: ConnectionMutationIntent;
    try { intent = readConnectionMutationIntent(JSON.parse(raw)); }
    catch {
      await plain.removeItem(connectionMutationIntentKey);
      return;
    }
    try {
      if (intent.kind === "upsert") {
        const credential = await readCredential(intent.profile.profileId);
        if (credential === undefined || !credentialMatchesProfile(credential, intent.profile)) {
          await secure.removeItem(credentialKey(intent.profile.profileId)).catch(() => undefined);
          await plain.removeItem(connectionMutationIntentKey);
          return;
        }
        const profiles = await readProfiles();
        await writeProfiles(upsertProfile(profiles, intent.profile));
      } else {
        await secureAvailable();
        try { await secure.removeItem(credentialKey(intent.profileId)); }
        catch {
          throw new MobileCredentialStorageError(
            "unavailable",
            "The saved credential could not be removed from protected storage."
          );
        }
        try { await secure.removeItem(`${transportPrefix}${intent.profileId}`); await secure.removeItem(`joko.mobile.entries.v1.${intent.profileId}`); }
        catch { throw new MobileCredentialStorageError('unavailable', 'The private transport locator could not be removed from protected storage.'); }
        const profiles = await readProfiles();
        await plain.removeItem(viewedAttentionPrefix + intent.profileId);
        const owner = profiles.find(profile => profile.profileId === intent.profileId);
        const viewPrefixes = [viewedTaskAttentionProfilePrefix(intent.profileId), scheduleRunViewProfilePrefix(intent.profileId),
          viewedPartnerReplyProfilePrefix(intent.profileId), viewedPartnerConversationProfilePrefix(intent.profileId)];
        const viewKeys = plain.getAllKeys ? (await plain.getAllKeys()).filter(key => viewPrefixes.some(prefix => key.startsWith(prefix)))
          : owner ? [viewedTaskAttention(owner, () => false).key, scheduleRunViews(owner, () => false).key,
            viewedPartnerReplies(owner, () => false).key, viewedPartnerConversations(owner, () => false).key] : [];
        for (const key of viewKeys) await plain.removeItem(key);
        if (owner) {
          const retiredOwner = pairedOwnerDigest(owner);
          if (await plain.getItem(extensionMarketOwnerKey) === retiredOwner) await plain.removeItem(extensionMarketOwnerKey);
          const recent = await readRecentExtensions();
          const remaining = recent.filter(row => row.owner !== retiredOwner);
          if (!remaining.length) await plain.removeItem(recentExtensionsKey);
          else if (remaining.length !== recent.length) await plain.setItem(recentExtensionsKey, JSON.stringify(remaining));
          const widget = await secure.getItem(widgetUsageKey);
          if (widget) {
            let preference: WidgetUsagePreference | undefined;
            try { preference = readWidgetUsagePreference(widget); } catch { /* clear a corrupt authorization */ }
            const retired = widgetComputer(owner);
            if (!preference || preference.owner === retired) await secure.removeItem(widgetUsageKey);
            else if (preference.computers.includes(retired)) {
              await secure.setItem(widgetUsageKey, JSON.stringify({ ...preference,
                computers: preference.computers.filter(key => key !== retired) }));
            }
          }
          const choice = await secure.getItem(usageChoiceKey);
          if (choice) {
            let remove = true;
            try { remove = !!readUsageChoice(JSON.parse(choice), [owner]); } catch { /* discard a damaged preference */ }
            if (remove) await secure.removeItem(usageChoiceKey);
          }
          await taskOutbox?.clearProfile(owner.profileId);
          await clearMobileProfileDrafts(plain, owner, profiles, profileDrafts);
        }
        if (intent.kind === "delete-connection") {
          await writeProfiles(profiles.filter((profile) => profile.profileId !== intent.profileId));
        }
        const automatic = await plain.getItem(automaticTargetKey);
        if (automatic === intent.profileId) await plain.removeItem(automaticTargetKey);
      }
      await plain.removeItem(connectionMutationIntentKey);
    } catch (error) {
      if (error instanceof MobileCredentialStorageError && error.failure === "unavailable") return;
      throw error;
    }
  };

  const deleteStoredCredential = async (
    profileId: string,
    kind: Extract<ConnectionMutationIntent, { readonly profileId: string }>["kind"]
  ): Promise<void> => {
    assertLocalId(profileId, "connection profile");
    // Do not change the public profile or automatic target until protected
    // storage is available. The durable intent completes any later partial
    // failure in one direction only: toward the requested deletion.
    await secureAvailable();
    await plain.setItem(connectionMutationIntentKey, JSON.stringify({ kind, profileId }));
    await recoverConnectionMutation();
    if (await plain.getItem(connectionMutationIntentKey) !== null) {
      throw new MobileCredentialStorageError(
        "unavailable",
        "The saved credential could not be removed from protected storage."
      );
    }
  };

  const savedExtensionOwner = async (owner: MobileConnectionProfile) => {
    const saved = (await readProfiles()).find(profile => profile.profileId === owner.profileId);
    if (!saved || pairedOwnerDigest(saved) !== pairedOwnerDigest(owner)) return false;
    const credential = await readCredential(owner.profileId);
    return !!credential && pairedOwnerDigest(credential) === pairedOwnerDigest(owner);
  };

  return {
    ...(profileDrafts ? { profileDrafts } : {}),
    ...(taskOutbox ? { taskOutbox } : {}),
    viewedTaskAttention,
    scheduleRunViews,
    viewedPartnerReplies,
    viewedPartnerConversations,
    viewedAttention: {
      claim: (owner, ticket, current) => withViewedAttention(owner, ticket.createdAt, current, (rows, ownerDigest) => {
        const { operationId, mutationDigest, viewDigest, createdAt } = ticket;
        if (rows.some(row => row.ownerDigest === ownerDigest && row.viewDigest === viewDigest || row.request?.operationId === operationId)) return false;
        if (rows.length === maximumViewedAttention) {
          const settled = rows.findIndex(row => !row.request);
          if (settled < 0) return false;
          rows.splice(settled, 1);
        }
        rows.push({ ownerDigest, viewDigest, createdAt, request: { operationId, mutationDigest } });
        return true;
      }),
      pending: (owner, now, current) => withViewedAttention(owner, now, current, (rows, ownerDigest) =>
        rows.flatMap(row => row.ownerDigest === ownerDigest && row.request && row.createdAt <= now
          ? [{ ...row.request, viewDigest: row.viewDigest, createdAt: row.createdAt }] : [])),
      retire: (owner, ticket, now, outcome, current) => withViewedAttention(owner, now, current, (rows, ownerDigest) => {
        const index = rows.findIndex(row => row.ownerDigest === ownerDigest && row.viewDigest === ticket.viewDigest
          && row.createdAt === ticket.createdAt && row.request?.operationId === ticket.operationId
          && row.request?.mutationDigest === ticket.mutationDigest);
        if (index < 0) return;
        if (outcome === "undispatched") rows.splice(index, 1);
        else rows[index] = { ownerDigest, viewDigest: ticket.viewDigest, createdAt: ticket.createdAt };
      })
    },
    rememberJoinedDraft: (owner, joinId, assertCurrent) => serialized(async () => {
      assertCurrent();
      const credential = await readCredential(owner.profileId);
      if (!credential || credential.authKey !== owner.authKey || credential.serverId !== owner.serverId
        || credential.connectionId !== owner.connectionId || credential.deviceId !== owner.deviceId
        || credential.endpointPublicKey !== owner.endpointPublicKey) {
        throw new Error("The Home connection for these shared task drafts changed.");
      }
      await rememberMobileJoinedDraft(plain, owner, joinId, assertCurrent);
    }),
    readConnectionEntries: profile => serialized(async () => {
      const owner = entryOwner(profile);
      const raw = await readProtectedConnection(`joko.mobile.entries.v1.${profile.profileId}`);
      if (raw === null) return undefined;
      try { return parseSavedConnectionEntries(JSON.parse(raw), owner); }
      catch { throw new MobileCredentialStorageError("unreadable", "The protected connection entrances are invalid. Pair this Joko node again."); }
    }),
    writeConnectionEntries: (profile, entries) => serialized(async () => {
      const owner = entryOwner(profile); await secureAvailable();
      await secure.setItem(`joko.mobile.entries.v1.${profile.profileId}`, JSON.stringify(parseSavedConnectionEntries(entries, owner)));
    }),
    loadExtensionMarketOwner: () => serialized(async () => {
      await recoverConnectionMutation();
      const owner = await plain.getItem(extensionMarketOwnerKey);
      return owner && (await readProfiles()).some(profile => pairedOwnerDigest(profile) === owner) ? owner : undefined;
    }),
    rememberExtensionMarket: owner => serialized(async () => {
      await recoverConnectionMutation();
      if (await savedExtensionOwner(owner)) await plain.setItem(extensionMarketOwnerKey, pairedOwnerDigest(owner));
    }),
    loadRecentExtensions: () => serialized(async () => {
      await recoverConnectionMutation();
      const owners = new Set((await readProfiles()).map(pairedOwnerDigest));
      return (await readRecentExtensions()).filter(row => owners.has(row.owner));
    }),
    rememberExtension: (owner, extensionId) => serialized(async () => {
      await recoverConnectionMutation();
      if (!/^extension_[a-f0-9]{32}$/u.test(extensionId)) return;
      if (!await savedExtensionOwner(owner)) return;
      const rows = recentMobileExtensionList(await readRecentExtensions(), owner, extensionId);
      await plain.setItem(recentExtensionsKey, JSON.stringify(rows));
    }),
    loadConnectionIndex: () => serialized(async () => {
      await recoverConnectionMutation();
      const [profiles, automaticProfileId] = await Promise.all([
        readProfiles(),
        plain.getItem(automaticTargetKey)
      ]);
      if (automaticProfileId !== null) assertLocalId(automaticProfileId, "automatic connection target");
      return { profiles, ...(automaticProfileId === null ? {} : { automaticProfileId }) };
    }),

    loadCredential: (profileId) => serialized(async () => {
      await recoverConnectionMutation();
      return readCredential(profileId);
    }),
    saveEndpointTransport: profile => serialized(() => writeEndpointTransport(profile)),

    claimIrohRelayRequest: (profile, input) => serialized(async () => {
      const key = irohRelayRequestKey(profile, input), raw = await plain.getItem(key);
      const retained = retainIrohRelayRequest(raw === null ? undefined : JSON.parse(raw), input);
      await plain.setItem(key, JSON.stringify(retained)); return retained;
    }),
    confirmIrohRelayRequest: (profile, input, expiresAt) => serialized(async () => {
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || expiresAt > Date.now() + 86_400_000) throw new Error('The relay invitation receipt has an invalid expiry.');
      const key = irohRelayRequestKey(profile, input), raw = await plain.getItem(key);
      if (raw === null) throw new Error('The original relay invitation request is unavailable.');
      const existing: unknown = JSON.parse(raw);
      if (existing === null || typeof existing !== 'object' || (existing as { requestId?: unknown }).requestId !== input.requestId
        || (existing as { expiresAt?: unknown }).expiresAt !== undefined && (existing as { expiresAt?: unknown }).expiresAt !== expiresAt) throw new Error('The relay invitation receipt conflicts with its retained request.');
      const retained = retainIrohRelayRequest(existing, input);
      if (retained.requestId !== input.requestId) throw new Error('The relay invitation receipt belongs to another request.');
      await plain.setItem(key, JSON.stringify({ ...retained, expiresAt }));
    }),

    loadEndpointTransport: (profile) => serialized(async () => {
      if (profile.transportKind === undefined || profile.transportKind === 'https') {
        if (profile.endpointPublicKey !== undefined) selectEndpointTransport(profile.origin, profile.endpointPublicKey, 'https');
        return;
      }
      if (profile.endpointPublicKey === undefined) throw new Error('The selected transport requires a trusted node public key.');
      if (profile.transportKind === 'webrtc') { selectEndpointTransport(profile.origin, profile.endpointPublicKey, 'webrtc'); return; }
      const raw = await readProtectedConnection(`${transportPrefix}${profile.profileId}`);
      if (raw === null) throw new MobileCredentialStorageError('unreadable', 'The private transport locator is unavailable. Import its trusted invitation again.');
      let parsed: { owner?: unknown; transport?: unknown };
      try { parsed = JSON.parse(raw) as typeof parsed; }
      catch { throw new MobileCredentialStorageError('unreadable', 'The protected transport locator is invalid.'); }
      if (parsed.owner !== transportOwner(profile)) throw new MobileCredentialStorageError('unreadable', 'The protected locator does not match this connection.');
      const transport = normalizeEndpointTransport(parsed.transport);
      if (transport.kind !== profile.transportKind) throw new MobileCredentialStorageError('unreadable', 'The protected locator belongs to another transport.');
      rememberEndpointTransport(profile.origin, profile.endpointPublicKey, transport);
    }),

    readDeviceTransportRequest: () => serialized(async () => {
      await secureAvailable(); const raw = await secure.getItem('joko.device-transport-request-v1');
      return raw === null ? undefined : parseDeviceTransportRequestDraft(JSON.parse(raw));
    }),
    writeDeviceTransportRequest: draft => serialized(async () => {
      await secureAvailable();
      if (draft) await secure.setItem('joko.device-transport-request-v1', JSON.stringify(parseDeviceTransportRequestDraft(draft)));
      else await secure.removeItem('joko.device-transport-request-v1');
    }),
    readDeviceAuthorization: () => serialized(async () => {
      await secureAvailable();
      const raw = await secure.getItem('joko.device-authorization-request-v1');
      return raw === null ? undefined : parseDeviceAuthorizationDraft(JSON.parse(raw));
    }),
    writeDeviceAuthorization: draft => serialized(async () => {
      await secureAvailable();
      if (draft) await secure.setItem('joko.device-authorization-request-v1', JSON.stringify(parseDeviceAuthorizationDraft(draft)));
      else await secure.removeItem('joko.device-authorization-request-v1');
    }),
    saveConnection: (credential) => serialized(async () => {
      const profile = profileFromCredential(credential);
      await secureAvailable();
      await writeEndpointTransport(profile);
      await plain.setItem(connectionMutationIntentKey, JSON.stringify({ kind: "upsert", profile }));
      try {
        await secure.setItem(credentialKey(profile.profileId), JSON.stringify(credential));
      } catch {
        throw new MobileCredentialStorageError(
          "unavailable",
          "The new Joko credential could not be saved in protected storage."
        );
      }
      const profiles = await readProfiles();
      await writeProfiles(upsertProfile(profiles, profile));
      await plain.removeItem(connectionMutationIntentKey);
    }),

    deleteCredential: (profileId) => serialized(() => deleteStoredCredential(profileId, "delete-credential")),

    deleteConnection: (profileId) => serialized(() => deleteStoredCredential(profileId, "delete-connection")),

    loadWidgetUsage: () => serialized(async () => {
      const raw = await readProtectedConnection(widgetUsageKey);
      return raw ? readWidgetUsagePreference(raw) : undefined;
    }),
    saveWidgetUsage: value => serialized(async () => {
      await secureAvailable();
      if (!value) return secure.removeItem(widgetUsageKey);
      const preference = readWidgetUsagePreference(JSON.stringify(value));
      const known = new Set((await readProfiles()).map(widgetComputer));
      if (!known.has(preference.owner) || preference.computers.some(key => !known.has(key))) {
        throw new Error("The paired widget source changed.");
      }
      await secure.setItem(widgetUsageKey, JSON.stringify(preference));
    }),
    loadUsageChoice: () => serialized(async () => {
      const raw = await readProtectedConnection(usageChoiceKey);
      if (!raw) return;
      const profiles = await readProfiles();
      try { return readUsageChoice(JSON.parse(raw), profiles); } catch { return; }
    }),
    saveUsageChoice: choice => serialized(async () => {
      const checked = readUsageChoice(choice, await readProfiles());
      if (!checked) throw new Error("The usage source is no longer paired.");
      await secureAvailable();
      await secure.setItem(usageChoiceKey, JSON.stringify(checked));
    }),
    saveAutomaticProfile: (profileId) => serialized(async () => {
      if (profileId === undefined) {
        await plain.removeItem(automaticTargetKey);
        return;
      }
      assertLocalId(profileId, "automatic connection target");
      const profiles = await readProfiles();
      if (!profiles.some((profile) => profile.profileId === profileId)) {
        throw new Error("The automatic Joko connection target is not saved on this device.");
      }
      await plain.setItem(automaticTargetKey, profileId);
    }),

    loadPending: readPending,

    savePending: (items) => serialized(async () => {
      await plain.setItem(pendingKey, JSON.stringify(items));
    }),

    async loadSelection(profileId) {
      assertLocalId(profileId, "connection profile");
      const selections = await readSelections(plain);
      return selections[profileId];
    },

    saveSelection: (profileId, sessionId) => serialized(async () => {
      assertLocalId(profileId, "connection profile");
      const selections = await readSelections(plain);
      if (sessionId === undefined) delete selections[profileId];
      else {
        assertLocalId(sessionId, "selected task");
        selections[profileId] = sessionId;
      }
      await plain.setItem(selectionsKey, JSON.stringify(selections));
    })
  };
}

function irohRelayRequestKey(profile: MobileConnectionProfile, input: RetainedIrohRelayRequest): string {
  return `joko.mobile.iroh-relay-request.v1.${encodeURIComponent(JSON.stringify([profile.profileId, profile.origin, profile.serverId, profile.connectionId, profile.deviceId, profile.endpointPublicKey, profile.transportKind ?? 'https', input.nodeEndpointId, input.recipientEndpointId]))}`;
}

export function profileFromCredential(credential: PairedCredential): MobileConnectionProfile {
  if (credential.endpointPublicKey !== undefined && !/^ed25519:[a-f0-9]{64}$/u.test(credential.endpointPublicKey)) throw new Error("The endpoint public key is invalid.");
  return readProfile({
    profileId: credential.profileId,
    origin: credential.origin,
    ...(credential.entryId === undefined ? {} : { entryId: credential.entryId }),
    ...(credential.endpointPublicKey === undefined ? {} : { endpointPublicKey: credential.endpointPublicKey }),
    ...(credential.transportKind === undefined ? {} : { transportKind: credential.transportKind }),
    serverId: credential.serverId,
    connectionId: credential.connectionId,
    deviceId: credential.deviceId,
    displayName: credential.displayName
  });
}

function credentialKey(profileId: string): string {
  assertLocalId(profileId, "connection profile");
  return `${credentialPrefix}${profileId}`;
}

function upsertProfile(
  profiles: readonly MobileConnectionProfile[],
  profile: MobileConnectionProfile
): MobileConnectionProfile[] {
  return [
    ...profiles.filter((candidate) => candidate.profileId !== profile.profileId && candidate.connectionId !== profile.connectionId),
    profile
  ];
}

function credentialMatchesProfile(credential: PairedCredential, profile: MobileConnectionProfile): boolean {
  return credential.profileId === profile.profileId && credential.origin === profile.origin
    && credential.serverId === profile.serverId && credential.connectionId === profile.connectionId
    && credential.deviceId === profile.deviceId && credential.endpointPublicKey === profile.endpointPublicKey
    && (credential.transportKind ?? 'https') === (profile.transportKind ?? 'https');
}

function readConnectionMutationIntent(value: unknown): ConnectionMutationIntent {
  if (!value || typeof value !== "object") throw new Error("The saved Joko connection mutation is invalid.");
  const record = value as Record<string, unknown>;
  if (record.kind === "upsert") return { kind: "upsert", profile: readProfile(record.profile) };
  if (record.kind === "delete-credential" || record.kind === "delete-connection") {
    const profileId = text(record.profileId, 128, "connection profile");
    assertLocalId(profileId, "connection profile");
    return { kind: record.kind, profileId };
  }
  throw new Error("The saved Joko connection mutation is invalid.");
}

function readProfile(value: unknown): MobileConnectionProfile {
  if (!value || typeof value !== "object") throw new Error("The saved Joko connection list is damaged.");
  const record = value as Record<string, unknown>;
  const profile = {
    profileId: text(record.profileId, 128, "connection profile"),
    origin: text(record.origin, 512, "origin"),
    ...(record.entryId === undefined ? {} : { entryId: text(record.entryId, 128, 'entry identity') }),
    serverId: text(record.serverId, 128, "server identity"),
    connectionId: text(record.connectionId, 128, "connection identity"),
    deviceId: text(record.deviceId, 128, "device identity"),
    displayName: text(record.displayName, 256, "connection name"),
    ...(record.endpointPublicKey === undefined ? {} : { endpointPublicKey: text(record.endpointPublicKey, 80, "endpoint public key") }),
    ...(record.transportKind === undefined ? {} : { transportKind: text(record.transportKind, 16, 'transport kind') as EndpointTransportKind })
  };
  if (profile.endpointPublicKey !== undefined && !/^ed25519:[a-f0-9]{64}$/u.test(profile.endpointPublicKey)) throw new Error("The saved endpoint public key is invalid.");
  if (profile.transportKind !== undefined && !['https', 'iroh', 'tailcat', 'webrtc', 'http-connect'].includes(profile.transportKind)) throw new Error('The saved connection transport is invalid.');
  if (profile.transportKind !== undefined && profile.transportKind !== 'https' && profile.endpointPublicKey === undefined) throw new Error('The selected transport requires a trusted node public key.');
  assertLocalId(profile.profileId, "connection profile");
  assertLocalId(profile.connectionId, "connection identity");
  assertLocalId(profile.deviceId, "device identity");
  const origin = new URL(profile.origin);
  if (origin.origin !== profile.origin || origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password) {
    throw new Error("The saved Joko connection origin is invalid.");
  }
  return profile;
}

function transportOwner(profile: MobileConnectionProfile): string {
  return JSON.stringify([profile.profileId, profile.origin, profile.serverId, profile.endpointPublicKey, profile.transportKind]);
}
function entryOwner(profile: MobileConnectionProfile) {
  if (!profile.endpointPublicKey) throw new Error('Multiple entrances require the full saved node key.');
  return { profileId: profile.profileId, deviceId: profile.deviceId, serverId: profile.serverId, endpointPublicKey: profile.endpointPublicKey };
}

function readCredentialValue(value: unknown): PairedCredential {
  const profile = readProfile(value);
  const record = value as Record<string, unknown>;
  return { ...profile, authKey: text(record.authKey, 512, "credential") };
}

function text(value: unknown, maximum: number, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || value.includes("\0")) {
    throw new Error(`The saved Joko ${label} is invalid.`);
  }
  return value;
}

function assertLocalId(value: string, label: string): void {
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(value)) throw new Error(`The saved Joko ${label} is invalid.`);
}

function validViewedAttentionRecord(value: unknown): value is ViewedAttentionRecord {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<ViewedAttentionRecord>, request = row.request;
  return typeof row.ownerDigest === "string" && /^sha256:[a-f0-9]{64}$/u.test(row.ownerDigest)
    && typeof row.viewDigest === "string" && /^[a-f0-9]{64}$/u.test(row.viewDigest)
    && typeof row.createdAt === "number" && Number.isSafeInteger(row.createdAt) && row.createdAt >= 0
    && (request === undefined ? Object.keys(row).length === 3 : Object.keys(row).length === 4
      && request !== null && typeof request === "object" && Object.keys(request).length === 2
      && typeof request.operationId === "string" && /^[a-zA-Z0-9_-]{1,128}$/u.test(request.operationId)
      && typeof request.mutationDigest === "string" && /^[a-f0-9]{64}$/u.test(request.mutationDigest));
}

function isPending(value: unknown): value is PendingOperation {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.operationId !== "string" || typeof record.connectionId !== "string"
    || !["native-attach", "create", "send", "logout", "revoke", "device-rename", "rename", "pin", "archive", "delete", "snooze", "mark-unread", "inbox-complete", "inbox-reopen", "message-delete",
      "queue-cancel", "queue-hold", "queue-edit-lock", "queue-edit", "queue-interaction-lock", "queue-reorder", "queue-resume", "queue-retry",
      "interaction-resolve", "interaction-dismiss", "session-model", "session-permission", "session-plan", "session-compact", "session-stop",
      "task-tag", "memory-settings", "project-profile", "project-creation", "objective-set", "objective-pause", "objective-resume", "objective-clear",
      "collaboration-enable", "collaboration-create", "collaboration-release", "collaboration-archive", "collaboration-end", "collaboration-paired",
      "session-branch", "session-shell", "session-reset", "session-review", "session-clone", "session-fork", "session-side-chat", "session-rewind", "workspace-rewind", "schedule-run", "schedule-enable",
      "schedule-run-restart", "schedule-run-read", "schedule-runs-read", "schedule-all-read",
      "schedule-run-delete", "schedule-create", "schedule-update", "schedule-delete", "schedule-promote",
      "schedule-clone", "schedule-project-remove", "schedule-project-reconcile", "voice-settings", "model-favorite", "model-source-target",
      "extension-enabled", "extension-sidebar", "extension-package-adopt", "extension-package-remove", "extension-settings-routing", "extension-settings-credential-clear", "extension-settings-directory", "extension-setup-begin", "extension-setup-interaction",
      "extension-setup-credential", "extension-setup-complete", "extension-setup-cancel",
      "extension-setup-revoke", "extension-host-ui-review"].includes(String(record.kind))
    || (record.state !== "unknown" && record.state !== "accepted")) return false;
  if (record.kind === "native-attach") {
    const attach = record.nativeAttach as Record<string, unknown> | undefined;
    if (!attach || !validReceiptIdentity(record.targetId) || !validReceiptIdentity(record.backendId)
      || record.taskJoinId !== undefined || typeof attach.displayName !== "string" || attach.displayName.length > 256
      || typeof attach.ownerDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(attach.ownerDigest)
      || [attach.referenceDigest, attach.requestDigest].some(hash => typeof hash !== "string" || !/^[a-f0-9]{64}$/u.test(hash))) return false;
  } else if (record.nativeAttach !== undefined) return false;
  if (record.sessionId !== undefined && typeof record.sessionId !== "string") return false;
  if (record.taskJoinId !== undefined && !validReceiptIdentity(record.taskJoinId)) return false;
  if (record.eventId !== undefined && typeof record.eventId !== "string") return false;
  if (record.backendId !== undefined && !validReceiptIdentity(record.backendId)) return false;
  if (record.sourceGeneration !== undefined && (typeof record.sourceGeneration !== "string" || record.sourceGeneration.length > 20
    || !/^[1-9][0-9]*$/u.test(record.sourceGeneration) || BigInt(record.sourceGeneration) > 18_446_744_073_709_551_615n)) return false;
  if (record.workspaceId !== undefined && !validReceiptIdentity(record.workspaceId)) return false;
  if (record.changeSetId !== undefined && !validReceiptIdentity(record.changeSetId)) return false;
  if (record.queueItemId !== undefined && typeof record.queueItemId !== "string") return false;
  if (record.kind === "queue-hold") {
    if (!validReceiptIdentity(record.sessionId) || !validReceiptIdentity(record.queueItemId) || record.taskJoinId !== undefined
      || record.sourceGeneration === undefined || typeof record.held !== "boolean" || typeof record.holdRevision !== "string"
      || !/^[1-9][0-9]{0,19}$/u.test(record.holdRevision) || BigInt(record.holdRevision) > 18_446_744_073_709_551_615n) return false;
  } else if (record.holdRevision !== undefined || record.held !== undefined) return false;
  if (record.interactionId !== undefined && typeof record.interactionId !== "string") return false;
  if (record.interactionGeneration !== undefined && (typeof record.interactionGeneration !== "string" || !/^[1-9][0-9]*$/u.test(record.interactionGeneration))) return false;
  if (record.interactionRevision !== undefined && (typeof record.interactionRevision !== "string" || !/^[1-9][0-9]*$/u.test(record.interactionRevision))) return false;
  if (record.interactionDraftKind !== undefined && record.interactionDraftKind !== "question" && record.interactionDraftKind !== "plan") return false;
  if (record.targetConnectionId !== undefined && typeof record.targetConnectionId !== "string") return false;
  if (record.targetDeviceId !== undefined && typeof record.targetDeviceId !== "string") return false;
  if (record.scheduleId !== undefined && !validReceiptIdentity(record.scheduleId)) return false;
  if (record.triggerId !== undefined && !validReceiptIdentity(record.triggerId)) return false;
  if (record.targetId !== undefined && !validReceiptIdentity(record.targetId)) return false;
  if (record.extensionId !== undefined && (typeof record.extensionId !== "string"
    || !/^extension_[a-f0-9]{32}$/u.test(record.extensionId))) return false;
  if (record.extensionRevision !== undefined && (typeof record.extensionRevision !== "string"
    || record.extensionRevision.length > 20 || !/^[1-9][0-9]*$/u.test(record.extensionRevision)
    || BigInt(record.extensionRevision) > 18_446_744_073_709_551_615n)) return false;
  const extensionPackage = record.kind === "extension-package-adopt" || record.kind === "extension-package-remove";
  if (extensionPackage ? !validReceiptIdentity(record.extensionResourceId) : record.extensionResourceId !== undefined) return false;
  if (record.kind === "logout" && typeof record.targetConnectionId !== "string") return false;
  if (record.kind === "project-creation" && (!validReceiptIdentity(record.operationId) || !validReceiptIdentity(record.connectionId)
    || Object.keys(record).some(key => !["operationId", "connectionId", "kind", "state"].includes(key)))) return false;
  if (record.kind === "project-profile" ? !validReceiptIdentity(record.targetId) || !validReceiptIdentity(record.operationId)
    || !validReceiptIdentity(record.connectionId) || typeof record.projectRevision !== "string"
    || !/^[1-9][0-9]{0,19}$/u.test(record.projectRevision) || BigInt(record.projectRevision) > 18_446_744_073_709_551_615n
    || Object.keys(record).some(key => !["operationId", "connectionId", "kind", "state", "targetId", "projectRevision"].includes(key))
    : record.projectRevision !== undefined) return false;
  if (record.kind === "memory-settings" ? typeof record.memoryEnabled !== "boolean"
    || !validReceiptIdentity(record.operationId) || !validReceiptIdentity(record.connectionId)
    || Object.keys(record).some(key => !["operationId", "connectionId", "kind", "state", "memoryEnabled"].includes(key))
    : record.memoryEnabled !== undefined) return false;
  if (["revoke", "device-rename"].includes(String(record.kind)) && typeof record.targetDeviceId !== "string") return false;
  if (record.kind === "device-rename" && (record.sessionId !== undefined || record.eventId !== undefined
    || record.queueItemId !== undefined || record.interactionId !== undefined
    || record.interactionGeneration !== undefined || record.interactionRevision !== undefined
    || record.interactionDraftKind !== undefined || record.targetConnectionId !== undefined
    || record.scheduleId !== undefined || record.triggerId !== undefined || record.targetId !== undefined)) return false;
  if (record.kind === "send" && typeof record.sessionId !== "string") return false;
  if (record.kind === "task-tag" && !validReceiptIdentity(record.sessionId)) return false;
  if (["rename", "pin", "archive", "delete", "mark-unread", "inbox-complete", "inbox-reopen"].includes(String(record.kind)) && typeof record.sessionId !== "string") return false;
  if (record.kind === "message-delete" && (typeof record.sessionId !== "string" || typeof record.eventId !== "string")) return false;
  if (record.kind === "session-stop" || record.kind === "queue-retry") {
    if (!validReceiptIdentity(record.sessionId) || !validReceiptIdentity(record.runId) || record.taskJoinId !== undefined) return false;
  } else if (record.runId !== undefined) return false;
  if (["queue-cancel", "queue-edit-lock", "queue-edit", "queue-reorder"].includes(String(record.kind))
    && (typeof record.sessionId !== "string" || typeof record.queueItemId !== "string")) return false;
  if (record.kind === "queue-retry" && (!validReceiptIdentity(record.queueItemId) || record.sourceGeneration === undefined)) return false;
  if ((record.kind === "inbox-complete" || record.kind === "inbox-reopen" || record.kind === "mark-unread") && (!validReceiptIdentity(record.sessionId) || record.sourceGeneration === undefined || record.taskJoinId !== undefined)) return false;
  if (record.kind === "queue-interaction-lock" && typeof record.sessionId !== "string") return false;
  if (record.kind === "queue-resume" && (!validReceiptIdentity(record.sessionId) || !validReceiptIdentity(record.taskJoinId))) return false;
  if (["interaction-resolve", "interaction-dismiss"].includes(String(record.kind))
    && (typeof record.sessionId !== "string" || typeof record.interactionId !== "string"
      || typeof record.interactionGeneration !== "string" || typeof record.interactionRevision !== "string")) return false;
  if (["session-model", "session-permission", "session-plan", "session-compact", "session-branch",
    "session-shell", "session-reset", "session-review", "session-clone", "session-fork", "session-side-chat",
    "objective-set", "objective-pause", "objective-resume", "objective-clear"].includes(String(record.kind))
    && typeof record.sessionId !== "string") return false;
  if (record.kind === "session-fork") {
    if (!validReceiptIdentity(record.eventId, 1_024) || record.taskJoinId !== undefined
      || record.workspaceId !== undefined || record.changeSetId !== undefined) return false;
    const history = record.historyForkTarget;
    if (history !== undefined && (!history || typeof history !== "object" || Array.isArray(history))) return false;
    if (history !== undefined) {
      const selected = history as Record<string, unknown>;
      if (Object.keys(selected).some(key => !["backendId", "providerId", "modelId", "effortId", "fastMode"].includes(key))
        || !validReceiptIdentity(selected.backendId) || !validReceiptIdentity(selected.providerId) || !validReceiptIdentity(selected.modelId)
        || selected.effortId !== undefined && !validReceiptIdentity(selected.effortId)
        || typeof selected.fastMode !== "boolean" && selected.fastMode !== "ultrafast" || record.nativeEntryId !== undefined) return false;
    }
    if (!validReceiptIdentity(record.sessionId, 1_024) || !validReceiptIdentity(record.sourceMessageId, 1_024)
      || (history === undefined && !validReceiptIdentity(record.nativeEntryId, 1_024)) || !validReceiptIdentity(record.backendId)
      || !validReceiptIdentity(record.targetId) || record.sourceGeneration === undefined) return false;
  } else if (record.sourceMessageId !== undefined || record.nativeEntryId !== undefined || record.historyForkTarget !== undefined) return false;
  if (record.kind === "session-side-chat" && (!validReceiptIdentity(record.backendId) || !validReceiptIdentity(record.targetId)
    || record.sourceGeneration === undefined || record.taskJoinId !== undefined)) return false;
  if (String(record.kind).startsWith("objective-") && (!validReceiptIdentity(record.sessionId) || record.sourceGeneration === undefined)) return false;
  const collaboration = String(record.kind).startsWith("collaboration-");
  if (collaboration && (!validReceiptIdentity(record.sessionId) || record.sourceGeneration === undefined || record.taskJoinId !== undefined
    || record.backendId !== undefined || record.workspaceId !== undefined || record.changeSetId !== undefined)) return false;
  if (collaboration && record.kind !== "collaboration-paired"
    ? typeof record.collaborationOwnerDigest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(record.collaborationOwnerDigest)
    : record.collaborationOwnerDigest !== undefined) return false;
  if (record.kind === "collaboration-paired" ? !validPairedOperation(record.pairedOperation) : record.pairedOperation !== undefined) return false;
  if (["session-rewind", "workspace-rewind"].includes(String(record.kind)) && (!validReceiptIdentity(record.sessionId)
    || !validReceiptIdentity(record.eventId) || !validReceiptIdentity(record.targetId) || !validReceiptIdentity(record.backendId)
    || record.sourceGeneration === undefined)) return false;
  if (record.historyRewind !== undefined) {
    const history = record.historyRewind;
    if (record.kind !== "session-rewind" || record.taskJoinId !== undefined || !history || typeof history !== "object"
      || !("messageId" in history) || !validReceiptIdentity(history.messageId, 1_024)
      || !("mutationDigest" in history) || typeof history.mutationDigest !== "string" || !/^[0-9a-f]{64}$/u.test(history.mutationDigest)
      || Object.keys(history).some(key => key !== "messageId" && key !== "mutationDigest")) return false;
  }
  if (record.kind === "workspace-rewind" && (!validReceiptIdentity(record.workspaceId) || !validReceiptIdentity(record.changeSetId))) return false;
  if (["schedule-run", "schedule-enable", "schedule-runs-read"].includes(String(record.kind))
    && !validReceiptIdentity(record.scheduleId)) return false;
  if (["schedule-run-restart", "schedule-run-read", "schedule-run-delete"].includes(String(record.kind))
    && (!validReceiptIdentity(record.scheduleId) || !validReceiptIdentity(record.triggerId))) return false;
  if (record.kind === "schedule-all-read" && (record.scheduleId !== undefined || record.triggerId !== undefined)) return false;
  if (record.kind === "schedule-create" && (!validReceiptIdentity(record.targetId) || record.scheduleId !== undefined)) return false;
  if (record.kind === "schedule-update" && (!validReceiptIdentity(record.targetId) || !validReceiptIdentity(record.scheduleId))) return false;
  if (["schedule-delete", "schedule-promote", "schedule-clone", "schedule-project-remove"].includes(String(record.kind))
    && !validReceiptIdentity(record.scheduleId)) return false;
  if (record.kind === "schedule-project-reconcile"
    && (!validReceiptIdentity(record.targetId) || record.scheduleId !== undefined)) return false;
  if (isExtensionReceiptKind(record.kind)
    && (!/^extension_[a-f0-9]{32}$/u.test(String(record.extensionId)) || record.extensionRevision === undefined)) return false;
  if (isExtensionReceiptKind(record.kind)
    && (record.sessionId !== undefined || record.eventId !== undefined || record.backendId !== undefined
      || record.sourceGeneration !== undefined || record.workspaceId !== undefined || record.changeSetId !== undefined
      || record.queueItemId !== undefined || record.interactionId !== undefined
      || record.interactionGeneration !== undefined || record.interactionRevision !== undefined
      || record.interactionDraftKind !== undefined || record.targetConnectionId !== undefined
      || record.targetDeviceId !== undefined || record.scheduleId !== undefined || record.triggerId !== undefined
      || record.targetId !== undefined)) return false;
  if (isExtensionReceiptKind(record.kind)
    && Object.keys(record).some((key) => ![
      "operationId", "connectionId", "kind", "extensionId", "extensionRevision", "extensionResourceId", "state"
    ].includes(key))) return false;
  if (!["schedule-run", "schedule-enable", "schedule-run-restart", "schedule-run-read", "schedule-runs-read",
    "schedule-run-delete", "schedule-update", "schedule-delete", "schedule-promote", "schedule-clone",
    "schedule-project-remove"].includes(String(record.kind))
    && (record.scheduleId !== undefined || record.triggerId !== undefined)) return false;
  if (!["schedule-run-restart", "schedule-run-read", "schedule-run-delete"].includes(String(record.kind))
    && record.triggerId !== undefined) return false;
  if (!["native-attach", "schedule-create", "schedule-update", "schedule-project-reconcile", "session-rewind", "workspace-rewind", "session-fork", "session-side-chat", "project-profile"].includes(String(record.kind))
    && record.targetId !== undefined) return false;
  if (!["native-attach", "session-rewind", "workspace-rewind", "session-fork", "session-side-chat", "objective-set", "objective-pause", "objective-resume", "objective-clear",
    "collaboration-enable", "collaboration-create", "collaboration-release", "collaboration-archive", "collaboration-end", "collaboration-paired"].includes(String(record.kind))
    && (record.backendId !== undefined || record.workspaceId !== undefined || record.changeSetId !== undefined
      || record.sourceGeneration !== undefined && record.kind !== "queue-hold" && record.kind !== "queue-retry" && record.kind !== "inbox-complete" && record.kind !== "inbox-reopen" && record.kind !== "mark-unread")) return false;
  if (String(record.kind).startsWith("objective-") && (record.backendId !== undefined || record.workspaceId !== undefined || record.changeSetId !== undefined)) return false;
  if (record.kind === "session-rewind" && (record.workspaceId !== undefined || record.changeSetId !== undefined)) return false;
  if (record.kind === "session-side-chat" && (record.workspaceId !== undefined || record.changeSetId !== undefined)) return false;
  if (!["interaction-resolve", "interaction-dismiss"].includes(String(record.kind))
    && (record.interactionId !== undefined || record.interactionGeneration !== undefined
      || record.interactionRevision !== undefined || record.interactionDraftKind !== undefined)) return false;
  if (!isExtensionReceiptKind(record.kind)
    && (record.extensionId !== undefined || record.extensionRevision !== undefined)) return false;
  return true;
}

function isExtensionReceiptKind(value: unknown): boolean {
  return [
    "extension-enabled",
    "extension-sidebar",
    "extension-package-adopt",
    "extension-package-remove",
    "extension-settings-routing",
    "extension-settings-credential-clear",
    "extension-settings-directory",
    "extension-setup-begin",
    "extension-setup-interaction",
    "extension-setup-credential",
    "extension-setup-complete",
    "extension-setup-cancel",
    "extension-setup-revoke",
    "extension-host-ui-review"
  ].includes(String(value));
}

function validReceiptIdentity(value: unknown, maxLength = 512): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

async function readSelections(plain: MobilePlainStorageDriver): Promise<Record<string, string>> {
  const raw = await plain.getItem(selectionsKey);
  if (raw === null) return {};
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error("The saved task selection index is invalid."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The saved task selection index is invalid.");
  const selections: Record<string, string> = {};
  for (const [profileId, sessionId] of Object.entries(value)) {
    assertLocalId(profileId, "connection profile");
    if (typeof sessionId !== "string") throw new Error("The saved task selection index is invalid.");
    assertLocalId(sessionId, "selected task");
    selections[profileId] = sessionId;
  }
  return selections;
}
