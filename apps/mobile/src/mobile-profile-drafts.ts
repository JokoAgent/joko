import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { MobileConnectionProfile, MobilePlainStorageDriver } from "./connection-storage";
import type { MobileComposerDraftStore } from "./composer-draft-store";
import type { MobileInteractionDraftStore } from "./interaction-draft-store";
import type { MobileAttachmentFiles } from "./mobile-attachment-files";
import { MobileNewTaskDraftStore } from "./new-task-draft-store";
import { MobileWorkerStorage } from "./mobile-worker-storage";

export interface MobileProfileDraftStores {
  readonly composer: MobileComposerDraftStore;
  readonly interactions: MobileInteractionDraftStore;
  readonly attachments: MobileAttachmentFiles;
  readonly newTask: MobileNewTaskDraftStore;
}

const joinedProfile = /^shared-[a-f0-9]{64}$/u;
const indexPrefix = "joko.mobile.shared-draft-profiles.v1.";
const composerPrefix = "joko.mobile.composer-draft.v1.";
const interactionPrefix = "joko.mobile.interaction-draft.v1.";
const actionPrefix = "joko.mobile.shared-task.actions.v1:";
const partnerReceiptPrefix = /^joko\.mobile\.partner-(?:creation|restart|deletion)\.v1:/u;

export function mobileSharedTaskDraftProfileId(homeProfileId: string, homeServerId: string, homeOrigin: string, joinId: string): string {
  return `shared-${bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([homeProfileId, homeServerId, homeOrigin, joinId]))))}`;
}

async function readJoinedProfiles(driver: MobilePlainStorageDriver, profileId: string): Promise<Set<string>> {
  const raw = await driver.getItem(indexPrefix + profileId);
  if (raw === null) return new Set();
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return new Set(); }
  return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && joinedProfile.test(id)) : []);
}

// The connection store serializes these updates with credential retirement.
export async function rememberMobileJoinedDrafts(driver: MobilePlainStorageDriver, owner: MobileConnectionProfile,
  joinIds: readonly string[], assertCurrent: () => void): Promise<void> {
  if (joinIds.length === 0) return;
  const profiles = await readJoinedProfiles(driver, owner.profileId);
  const previous = profiles.size;
  for (const joinId of joinIds) profiles.add(mobileSharedTaskDraftProfileId(owner.profileId, owner.serverId, owner.origin, joinId));
  assertCurrent();
  if (profiles.size !== previous) await driver.setItem(indexPrefix + owner.profileId, JSON.stringify([...profiles]));
}

function draftProfile(key: string): string | undefined {
  const prefix = [composerPrefix, interactionPrefix].find(value => key.startsWith(value));
  return prefix === undefined ? undefined : key.slice(prefix.length).split(".", 1)[0];
}

function receiptProfile(key: string): string | undefined {
  const partner = partnerReceiptPrefix.exec(key);
  if (!partner && !key.startsWith(actionPrefix)) return undefined;
  try {
    const parts: unknown = JSON.parse(partner ? decodeURIComponent(key.slice(partner[0].length)) : key.slice(actionPrefix.length));
    if (Array.isArray(parts)) return parts[partner ? 1 : 0];
  } catch { /* An unrecognized owner cannot authorize deletion. */ }
  return undefined;
}

export async function clearMobileProfileDrafts(driver: MobilePlainStorageDriver, owner: MobileConnectionProfile,
  savedProfiles: readonly MobileConnectionProfile[], knownJoinIds: readonly string[],
  live?: MobileProfileDraftStores): Promise<void> {
  const { profileId } = owner;
  const scopes = await readJoinedProfiles(driver, profileId);
  const indexed = scopes.size > 0;
  for (const joinId of knownJoinIds) scopes.add(mobileSharedTaskDraftProfileId(profileId, owner.serverId, owner.origin, joinId));
  const keys = await driver.getAllKeys?.() ?? [];
  const otherProfiles = savedProfiles.filter(profile => profile.profileId !== profileId);
  if (otherProfiles.length === 0) {
    // Older stores retained only the joined hash. No other saved Home can still own these drafts.
    for (const key of keys) {
      const id = draftProfile(key);
      if (id && joinedProfile.test(id)) scopes.add(id);
    }
  }
  for (const other of otherProfiles) scopes.delete(other.profileId);
  scopes.add(profileId);
  await (live?.newTask ?? new MobileNewTaskDraftStore(driver)).clear({ profileId }, true);
  if (live) {
    for (const scope of scopes) {
      await Promise.all([live.composer.clearProfile(scope), live.interactions.clearProfile(scope), live.attachments.clearProfile(scope)]);
    }
  }
  await new MobileWorkerStorage(driver).clearProfile(owner);
  for (const key of keys) {
    const scope = draftProfile(key);
    if ((scope !== undefined && scopes.has(scope)) || key.startsWith(`joko.mobile.objective-form.v1.${profileId}.`)
      || receiptProfile(key) === profileId) {
      await driver.removeItem(key);
    }
  }
  if (indexed || keys.includes(indexPrefix + profileId)) await driver.removeItem(indexPrefix + profileId);
}
