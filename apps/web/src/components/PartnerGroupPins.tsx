import { useMemo, useState, useSyncExternalStore } from "react";
import { Pin, PinOff } from "lucide-react";
import { translate } from "../i18n.js";
import { withLocalReceiptLock } from "../local-state.js";
import type { ConnectionProfile } from "../model.js";
import { IconButton } from "./ui.js";

const changed = "joko-partner-group-pins";
type Owner = Pick<ConnectionProfile, "serverId" | "id" | "origin" | "deviceId">;
function storageKey(profile: Owner): string {
  return "joko.group-pins.v1:" + JSON.stringify([profile.serverId, profile.id, profile.origin, profile.deviceId]);
}
function decode(raw: string | null): string[] {
  try { const ids: unknown = JSON.parse(raw ?? "[]"); return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string"))] : []; }
  catch { return []; }
}
export async function setGroupPinned(profile: Owner | undefined, id: string, pinned: boolean, owner: Window = window): Promise<void> {
  if (!profile) return;
  const key = storageKey(profile);
  await withLocalReceiptLock(owner, key, async () => {
    const ids = decode(owner.localStorage.getItem(key));
    if (ids.includes(id) === pinned) return;
    owner.localStorage.setItem(key, JSON.stringify(pinned ? [id, ...ids] : ids.filter(value => value !== id)));
    owner.dispatchEvent(new Event(changed));
  });
}
function subscribe(refresh: () => void) {
  window.addEventListener("storage", refresh); window.addEventListener(changed, refresh);
  return () => { window.removeEventListener("storage", refresh); window.removeEventListener(changed, refresh); };
}
export function useGroupPins(profile: Owner | undefined) {
  const raw = useSyncExternalStore(subscribe, () => {
    try { return profile ? window.localStorage.getItem(storageKey(profile)) : null; } catch { return null; }
  }, () => null);
  return useMemo(() => new Map(decode(raw).map((id, rank) => [id, rank])), [raw]);
}
export function orderedGroups<T>(groups: readonly T[], pins: ReadonlyMap<string, number>, key: (group: T) => string): readonly T[] {
  if (!pins.size) return groups;
  return [...groups].sort((a, b) => (pins.get(key(a)) ?? pins.size) - (pins.get(key(b)) ?? pins.size));
}
export function GroupPinButton({ profile, id, name, pinned, locale }: { profile?: Owner; id: string; name: string; pinned: boolean; locale: string }) {
  const [failed, setFailed] = useState(false);
  const language = locale === "zh-CN" || locale === "en-XA" ? locale : "en";
  const action = translate(language, pinned ? "partnerGroup.unpin" : "partnerGroup.pin", { name });
  return <><IconButton label={action} aria-pressed={pinned} disabled={!profile} onClick={() => {
    setFailed(false); void setGroupPinned(profile, id, !pinned).catch(() => setFailed(true));
  }}>{pinned ? <PinOff /> : <Pin />}</IconButton>
    {failed && <small role="alert">{translate(language, "partnerGroup.pinFailed")}</small>}</>;
}
