import type { MobileConnectionProfile, MobilePlainStorageDriver } from "./connection-storage";
import { pairedOwnerDigest } from "./mobile-paired-workers";
import type { CollaborationSettings, PermissionMode } from "@joko/contracts";
import { mobileWorkerPermissionMode, normalizeMobileWorkerForm, type MobileWorkerForm, type MobileWorkerTarget } from "./mobile-collaboration";
import { resolveMobileModelSpeed, type MobileModelControlSelection } from "./mobile-runtime-controls";

export interface MobileWorkerFormIdentity {
  readonly ownerDigest: string;
  readonly profileId: string;
  readonly connectionId: string;
  readonly serverId: string;
  readonly sessionId: string;
  readonly generation: string;
}
export function mobileWorkerFormIdentity(owner: MobileConnectionProfile, sessionId: string, generation: string): MobileWorkerFormIdentity {
  return { ownerDigest: pairedOwnerDigest(owner), profileId: owner.profileId, connectionId: owner.connectionId, serverId: owner.serverId, sessionId, generation };
}
interface WorkerPreferences {
  readonly version: 1;
  readonly backendId?: string;
  readonly selections: Readonly<Record<string, {
    readonly model?: MobileModelControlSelection;
    readonly taskModelGroupId?: string;
    readonly permissionMode?: PermissionMode;
  }>>;
}
interface StoredWorkerForm {
  readonly version: 2;
  readonly identity: MobileWorkerFormIdentity;
  readonly input: MobileWorkerForm;
  readonly operationId?: string;
}
const writes = new WeakMap<MobilePlainStorageDriver, Promise<void>>();

export function workerFormSourceMatches(scope: string | undefined, digest: string): boolean {
  if (!scope) return false;
  try { const parts: unknown = JSON.parse(scope); return Array.isArray(parts) && parts[0] === digest; }
  catch { return false; }
}

/** Preferences never retain role/task text. Recovery forms never authorize a replay. */
export class MobileWorkerStorage {
  constructor(readonly driver: MobilePlainStorageDriver) {}
  async defaults(profileId: string, targets: readonly MobileWorkerTarget[], initialTargetId: string, settings?: CollaborationSettings): Promise<MobileWorkerForm | undefined> {
    const raw = await this.driver.getItem(preferenceKey(profileId));
    let preferences: WorkerPreferences | undefined;
    if (raw !== null) {
      if (raw.length > 100_000) throw new Error("The worker preferences are invalid.");
      const parsed = JSON.parse(raw) as WorkerPreferences;
      if (parsed?.version !== 1 || !parsed.selections || typeof parsed.selections !== "object" || Array.isArray(parsed.selections)) throw new Error("The worker preferences are invalid.");
      preferences = parsed;
    }
    const target = targets.find(value => value.id === initialTargetId && value.backendId === preferences?.backendId)
      ?? targets.find(value => value.backendId === preferences?.backendId) ?? targets.find(value => value.id === initialTargetId) ?? targets[0];
    if (!target) return undefined;
    const preference = preferences?.selections[target.backendId];
    const defaults = { role: "developer", targetId: target.id, initialTask: "",
      permissionMode: mobileWorkerPermissionMode(target, settings, preference?.permissionMode),
      ...(preference?.permissionMode === undefined && { followDefault: true as const }) };
    if (target.modelGroups && preference?.taskModelGroupId !== undefined) {
      return normalizeMobileWorkerForm({ ...defaults, taskModelGroupId: preference.taskModelGroupId });
    }
    const selection = preference?.model;
    const route = selection && target.models.find(value => value.providerId === selection.providerId && value.modelId === selection.modelId);
    const model = route && (typeof selection.fastMode === "boolean" || selection.fastMode === "ultrafast")
      ? { providerId: route.providerId, modelId: route.modelId,
        ...(target.canSetEffort && route.efforts.some(value => value.id === selection.effortId) ? { effortId: selection.effortId } : {}),
        fastMode: resolveMobileModelSpeed(route, selection.fastMode, target.canSetFastMode && route.canSetFastMode !== false) }
      : target.defaultModel;
    return { ...defaults, ...(model === undefined ? {} : { model }) };
  }
  async remember(profileId: string, target: MobileWorkerTarget, input: MobileWorkerForm): Promise<void> {
    const form = normalizeMobileWorkerForm(input), raw = await this.driver.getItem(preferenceKey(profileId));
    const old = raw === null ? undefined : JSON.parse(raw) as WorkerPreferences;
    if (old && (old.version !== 1 || !old.selections || typeof old.selections !== "object" || Array.isArray(old.selections))) throw new Error("The worker preferences are invalid.");
    await this.driver.setItem(preferenceKey(profileId), JSON.stringify({ version: 1, backendId: target.backendId,
      selections: { ...old?.selections, [target.backendId]: {
        ...(!form.followDefault && { permissionMode: form.permissionMode }), ...(form.model && { model: form.model }),
        ...(form.taskModelGroupId && { taskModelGroupId: form.taskModelGroupId })
      } } }));
  }
  async save(identity: MobileWorkerFormIdentity, input: MobileWorkerForm): Promise<void> {
    const key = formKey(identity);
    const value: StoredWorkerForm = { version: 2, identity, input: normalizeMobileWorkerForm(input) };
    await this.#serialize(async () => { await this.driver.setItem(key, JSON.stringify(value)); });
  }
  async bind(identity: MobileWorkerFormIdentity, input: MobileWorkerForm, operationId: string): Promise<void> {
    validIdentity(operationId);
    await this.#serialize(async () => {
      const current = await this.#record(identity);
      if (!current || JSON.stringify(current.input) !== JSON.stringify(normalizeMobileWorkerForm(input))) throw new Error("The original Worker form changed.");
      await this.driver.setItem(formKey(identity), JSON.stringify({ ...current, operationId }));
    });
  }
  async read(identity: MobileWorkerFormIdentity): Promise<MobileWorkerForm | undefined> {
    return this.#serialize(async () => (await this.#record(identity))?.input);
  }
  async clear(identity: MobileWorkerFormIdentity, operationId?: string): Promise<void> {
    await this.#serialize(async () => {
      const current = await this.#record(identity);
      if (current && (operationId === undefined || operationId === current.operationId)) {
        await this.driver.removeItem(formKey(identity));
      }
    });
  }
  async clearProfile(owner: MobileConnectionProfile): Promise<void> {
    await this.#serialize(async () => {
      await this.driver.removeItem(preferenceKey(owner.profileId));
      const current = `joko.mobile.worker-form.v2.${encodeURIComponent(pairedOwnerDigest(owner))}.`;
      for (const key of await this.driver.getAllKeys?.() ?? []) {
        if (key.startsWith(current)) {
          await this.driver.removeItem(key);
        } else if (key.startsWith("joko.mobile.worker-form.v2.")) {
          // A previous origin can have a different digest for this same local profile.
          const raw = await this.driver.getItem(key);
          if (!raw || raw.length > 270_000) continue;
          let matches = false;
          try {
            const form = JSON.parse(raw) as StoredWorkerForm;
            matches = form?.version === 2 && form.identity?.profileId === owner.profileId && formKey(form.identity) === key;
          } catch { /* Leave records whose owner cannot be identified. */ }
          if (matches) await this.driver.removeItem(key);
        }
      }
    });
  }
  async #record(identity: MobileWorkerFormIdentity): Promise<StoredWorkerForm | undefined> {
    const raw = await this.driver.getItem(formKey(identity));
    if (raw === null) return;
    if (raw.length > 270_000) throw new Error("The worker recovery form is invalid.");
    const value = JSON.parse(raw) as StoredWorkerForm;
    if (value?.version !== 2 || !value.identity || typeof value.identity !== "object") throw new Error("The worker recovery form is invalid.");
    if (value.identity.ownerDigest !== identity.ownerDigest || value.identity.profileId !== identity.profileId
      || value.identity.connectionId !== identity.connectionId || value.identity.serverId !== identity.serverId
      || value.identity.sessionId !== identity.sessionId || value.identity.generation !== identity.generation) return;
    if (value.operationId !== undefined) validIdentity(value.operationId);
    return { ...value, input: normalizeMobileWorkerForm(value.input) };
  }
  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = (writes.get(this.driver) ?? Promise.resolve()).then(operation);
    writes.set(this.driver, result.then(() => undefined, () => undefined));
    return result;
  }
}
function preferenceKey(profileId: string): string {
  validIdentity(profileId);
  return `joko.mobile.worker-preferences.v1.${encodeURIComponent(profileId)}`;
}
function formKey(identity: MobileWorkerFormIdentity): string {
  Object.values(identity).forEach(validIdentity);
  if (!/^sha256:[a-f0-9]{64}$/u.test(identity.ownerDigest) || !/^[1-9][0-9]*$/u.test(identity.generation)) throw new Error("The worker form runtime or source is invalid.");
  return `joko.mobile.worker-form.v2.${encodeURIComponent(identity.ownerDigest)}.${encodeURIComponent(identity.sessionId)}.${identity.generation}`;
}
function validIdentity(value: string): void {
  if (typeof value !== "string" || !value || value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("The worker form owner is invalid.");
}
