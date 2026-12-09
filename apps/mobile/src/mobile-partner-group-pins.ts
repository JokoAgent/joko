import { useEffect, useMemo, useState } from "react";
import type { PartnerNetworkRoom } from "@joko/contracts";

export interface MobileGroupPinStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): unknown;
}

const PIN_STORAGE_PREFIX = "joko.group-pins.v1:";
const listenersByKey = new Map<string, Set<() => void>>();
const cachedByStorage = new WeakMap<object, Map<string, readonly string[]>>();
const writeChains = new WeakMap<object, Map<string, Promise<void>>>();

export function mobileGroupPinStorageKey(scope: string): string {
  return `${PIN_STORAGE_PREFIX}${scope}`;
}

export function localPartnerGroupPinId(groupId: string): string {
  return `group:${groupId}`;
}

export function federatedPartnerNetworkPinId(
  room: Pick<PartnerNetworkRoom, "hostServerId" | "id" | "joinId">
): string {
  return JSON.stringify([room.hostServerId, room.id, room.joinId]);
}

export function decodeMobileGroupPins(raw: string | null | undefined): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0))]
      : [];
  } catch {
    return [];
  }
}

function notifyPinListeners(key: string): void {
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

function getStorageCache(storage: MobileGroupPinStorage): Map<string, readonly string[]> {
  let map = cachedByStorage.get(storage);
  if (!map) {
    map = new Map();
    cachedByStorage.set(storage, map);
  }
  return map;
}

function enqueuePinWrite(
  storage: MobileGroupPinStorage,
  key: string,
  operation: () => Promise<void>
): Promise<void> {
  let byKey = writeChains.get(storage);
  if (!byKey) {
    byKey = new Map();
    writeChains.set(storage, byKey);
  }
  const previous = byKey.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const tracked = next.finally(() => {
    if (byKey!.get(key) === tracked) byKey!.delete(key);
  });
  byKey.set(key, tracked);
  return next;
}

export async function readMobileGroupPins(
  storage: MobileGroupPinStorage | undefined,
  scope: string | undefined
): Promise<readonly string[]> {
  if (!storage || !scope) return [];
  const key = mobileGroupPinStorageKey(scope);
  const raw = await Promise.resolve(storage.getItem(key));
  const ids = decodeMobileGroupPins(raw);
  getStorageCache(storage).set(key, ids);
  return ids;
}

export async function setMobileGroupPinned(
  storage: MobileGroupPinStorage | undefined,
  scope: string | undefined,
  id: string,
  pinned: boolean
): Promise<void> {
  if (!storage || !scope || !id) return;
  const key = mobileGroupPinStorageKey(scope);
  await enqueuePinWrite(storage, key, async () => {
    const current = decodeMobileGroupPins(await Promise.resolve(storage.getItem(key)));
    if (current.includes(id) === pinned) {
      getStorageCache(storage).set(key, current);
      return;
    }
    const next = pinned ? [id, ...current.filter((value) => value !== id)] : current.filter((value) => value !== id);
    await Promise.resolve(storage.setItem(key, JSON.stringify(next)));
    getStorageCache(storage).set(key, next);
    notifyPinListeners(key);
  });
}

export function orderMobilePinnedGroups<T>(
  groups: readonly T[],
  pins: ReadonlyMap<string, number>,
  key: (group: T) => string
): readonly T[] {
  if (pins.size === 0 || groups.length <= 1) return groups;
  return [...groups].sort((left, right) => (pins.get(key(left)) ?? pins.size) - (pins.get(key(right)) ?? pins.size));
}

export function useMobileGroupPins(
  storage: MobileGroupPinStorage | undefined,
  scope: string | undefined
): ReadonlyMap<string, number> {
  const key = storage && scope ? mobileGroupPinStorageKey(scope) : undefined;
  const [ids, setIds] = useState<readonly string[]>(() =>
    storage && key ? getStorageCache(storage).get(key) ?? [] : []
  );

  useEffect(() => {
    if (!storage || !scope || !key) {
      setIds([]);
      return;
    }
    let active = true;
    const syncFromCache = () => {
      if (!active) return;
      const cached = getStorageCache(storage).get(key);
      if (cached) setIds(cached);
    };
    let listeners = listenersByKey.get(key);
    if (!listeners) {
      listeners = new Set();
      listenersByKey.set(key, listeners);
    }
    listeners.add(syncFromCache);
    syncFromCache();
    void readMobileGroupPins(storage, scope)
      .then((loaded) => {
        if (active) setIds(loaded);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      const current = listenersByKey.get(key);
      current?.delete(syncFromCache);
      if (current && current.size === 0) listenersByKey.delete(key);
    };
  }, [storage, scope, key]);

  return useMemo(() => new Map(ids.map((id, rank) => [id, rank] as const)), [ids]);
}
