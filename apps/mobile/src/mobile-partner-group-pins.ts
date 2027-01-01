import { useEffect, useMemo, useRef, useState } from "react";
import type { AccessibilityActionEvent } from "react-native";
import type { MobileSupportedLocale } from "./mobile-locale-preference";
import { mobileMessage } from "./mobile-messages";
import type { PartnerNetworkRoom } from "@joko/contracts";

export interface MobileGroupPinStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): unknown;
}

export function localPartnerGroupPinId(groupId: string): string {
  return `group:${groupId}`;
}

export function federatedPartnerNetworkPinId(
  room: Pick<PartnerNetworkRoom, "hostServerId" | "id" | "joinId">
): string {
  return JSON.stringify([room.hostServerId, room.id, room.joinId]);
}

interface PinAction {
  readonly label: string;
  readonly apply: () => void;
}

export function useMobilePinActions(active: boolean, locale: MobileSupportedLocale) {
  const [menu, setMenu] = useState<PinAction>();
  const action = useRef<PinAction | undefined>(undefined);
  useEffect(() => {
    if (!active) setMenu(undefined);
    return () => { action.current = undefined; };
  }, [active]);
  return {
    props(pinned: boolean, apply: () => void) {
      const label = mobileMessage(locale, pinned ? "common.unpin" : "common.pin");
      return {
        accessibilityActions: [{ name: "togglePin", label }],
        onAccessibilityAction: (event: AccessibilityActionEvent) => {
          if (active && event.nativeEvent.actionName === "togglePin") apply();
        },
        onLongPress: () => {
          if (!active) return;
          action.current = { label, apply };
          setMenu(action.current);
        }
      };
    },
    sheet: {
      visible: !!menu && active,
      items: menu ? [{ id: "pin", label: menu.label }] : [],
      onClose: () => setMenu(undefined),
      // MobileActionSheet dispatches after its closing animation.
      onAction: () => {
        const picked = action.current;
        action.current = undefined;
        if (active) picked?.apply();
      }
    }
  };
}

type Pins = ReadonlyMap<string, number>;
interface PinStore {
  readonly listeners: Map<string, Set<(pins: Pins) => void>>;
  readonly pending: Map<string, Promise<void>>;
  lastTime: number;
}
const stores = new WeakMap<MobileGroupPinStorage, PinStore>();

function pinStore(storage: MobileGroupPinStorage): PinStore {
  let store = stores.get(storage);
  if (!store) {
    store = { listeners: new Map(), pending: new Map(), lastTime: 0 };
    stores.set(storage, store);
  }
  return store;
}

// A read started before a write must not replace the new order when it returns.
function withGroupPins<T>(storage: MobileGroupPinStorage, scope: string,
  work: (pins: Map<string, number>, key: string, store: PinStore) => Promise<T>): Promise<T> {
  const store = pinStore(storage);
  const next = (store.pending.get(scope) ?? Promise.resolve()).then(async () => {
    const key = "joko.group-pins.v1:" + scope;
    const raw = await storage.getItem(key);
    const entries: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(entries)) throw new Error("Invalid group pins.");
    const pins = new Map<string, number>();
    for (const pair of entries) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !pair[0]
        || !Number.isSafeInteger(pair[1]) || pair[1] < 1 || pins.has(pair[0])) throw new Error("Invalid group pin.");
      pins.set(pair[0], pair[1]);
      store.lastTime = Math.max(store.lastTime, pair[1]);
    }
    const result = await work(pins, key, store);
    for (const listener of store.listeners.get(scope) ?? []) listener(pins);
    return result;
  });
  const done = () => { if (store.pending.get(scope) === tracked) store.pending.delete(scope); };
  const tracked = next.then(done, done);
  store.pending.set(scope, tracked);
  return next;
}

export function readMobileGroupPins(storage: MobileGroupPinStorage, scope: string): Promise<Pins> {
  return withGroupPins(storage, scope, async pins => pins);
}

export async function setMobileGroupPinned(
  storage: MobileGroupPinStorage | undefined, scope: string | undefined, id: string, pinned: boolean,
  current?: () => boolean
): Promise<void> {
  if (!storage || !scope || !id) return;
  await withGroupPins(storage, scope, async (pins, key, store) => {
    if (pins.has(id) === pinned || current && !current()) return;
    if (pinned) {
      store.lastTime = Math.max(store.lastTime + 1, Date.now());
      pins.set(id, store.lastTime);
    } else pins.delete(id);
    await storage.setItem(key, JSON.stringify([...pins]));
  });
}

export function orderMobilePinnedGroups<T>(
  groups: readonly T[], pins: Pins | undefined, key: (group: T) => string
): readonly T[] {
  if (!pins?.size || groups.length <= 1) return groups;
  return [...groups].sort((a, b) => (pins.get(key(b)) ?? 0) - (pins.get(key(a)) ?? 0));
}

export function useMobileGroupPins(storage: MobileGroupPinStorage | undefined, scopes: readonly string[]) {
  const selection = JSON.stringify([...new Set(scopes)].sort());
  const keys = useMemo<string[]>(() => JSON.parse(selection), [selection]);
  const [values, setValues] = useState<{ storage: MobileGroupPinStorage; keys: string[]; pins: ReadonlyMap<string, Pins> }>();
  useEffect(() => {
    if (!storage) return;
    const store = pinStore(storage);
    const pins = new Map<string, Pins>();
    const subscriptions = keys.map(scope => {
      const notify = (next: Pins) => {
        pins.set(scope, next);
        setValues({ storage, keys, pins: new Map(pins) });
      };
      let listeners = store.listeners.get(scope);
      if (!listeners) store.listeners.set(scope, listeners = new Set());
      listeners.add(notify);
      void readMobileGroupPins(storage, scope).catch(() => undefined);
      return () => {
        listeners.delete(notify);
        if (!listeners.size) store.listeners.delete(scope);
      };
    });
    return () => { for (const remove of subscriptions) remove(); };
  }, [storage, keys]);
  return storage && values?.storage === storage && values.keys === keys ? values.pins : undefined;
}
