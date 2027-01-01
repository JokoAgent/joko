import { useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pin, PinOff } from "lucide-react";
import { translate } from "../i18n.js";
import type { AppController } from "../controller.js";
import { withLocalReceiptLock } from "../local-state.js";
import type { ConnectionProfile, Locale, PartnerProfileView } from "../model.js";
import type { PartnerSourceView } from "../partner-sources.js";
import { groupDrop, withPartnerSplitDrag } from "../partner-split-drag.js";
import { partnerConversationButton } from "../partner-window-navigation.js";
import { PartnerConversationButton, type ConversationMenuAction } from "./PartnerConversationButton.js";
import type { Translator } from "./types.js";
import { IconButton } from "./ui.js";

const changed = "joko-partner-group-pins";
type Owner = Pick<ConnectionProfile, "serverId" | "id" | "origin" | "deviceId">;
function storageKey(profile: Owner): string {
  return "joko.group-pins.v1:" + JSON.stringify([profile.serverId, profile.id, profile.origin, profile.deviceId]);
}
function decode(raw: string | null): Map<string, number> {
  const pins = new Map<string, number>();
  try {
    const entries: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(entries)) for (const pair of entries) {
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && pair[0]
        && Number.isSafeInteger(pair[1]) && pair[1] > 0) pins.set(pair[0], pair[1]);
    }
  } catch { /* Corrupt display preferences are not a pin. */ }
  return pins;
}
export function latestPartnerPin(sources: readonly PartnerSourceView[] = [], local: readonly PartnerProfileView[] = []): number {
  let latest = 0;
  const include = (row: Pick<PartnerProfileView, "pinnedAt" | "lifecycle" | "initializationState">) => {
    if (row.lifecycle === "active" && row.initializationState === "ready" && row.pinnedAt) latest = Math.max(latest, row.pinnedAt);
  };
  for (const source of sources) {
    if (source.status === "online" || source.status === "loading") source.rows.forEach(include);
  }
  local.forEach(include);
  return latest;
}
export async function setGroupPinned(profile: Owner | undefined, id: string, pinned: boolean,
  { owner = window, partnerPin = 0 }: { owner?: Window; partnerPin?: number } = {}): Promise<void> {
  if (!profile) return;
  const key = storageKey(profile);
  await withLocalReceiptLock(owner, key, async () => {
    const pins = decode(owner.localStorage.getItem(key));
    if (pins.has(id) === pinned) return;
    if (pinned) {
      // Partner pins belong to their original computers, whose clocks may be ahead.
      let at = Math.max(Date.now(), partnerPin + 1);
      for (const prior of pins.values()) at = Math.max(at, prior + 1);
      if (!Number.isSafeInteger(at)) throw new Error("Cannot advance the group pin time.");
      pins.set(id, at);
    } else pins.delete(id);
    owner.localStorage.setItem(key, JSON.stringify([...pins]));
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
  return useMemo(() => decode(raw), [raw]);
}
export function orderedGroups<T>(groups: readonly T[], pins: ReadonlyMap<string, number>, key: (group: T) => string): readonly T[] {
  if (!pins.size) return groups;
  return [...groups].sort((a, b) => (pins.get(key(b)) ?? 0) - (pins.get(key(a)) ?? 0));
}
export function useGroupSettings(controller: AppController, groupId: string, main = true) {
  const { route } = controller.state;
  const [dialog, setDialog] = useState(false);
  const fromRoute = main && route.kind === "partners" && route.groupId === groupId && route.groupSettings === true;
  return [dialog || fromRoute, (next: boolean) => {
    setDialog(next);
    if (!next && fromRoute) controller.navigate({ kind: "partners", groupId }, { replace: true });
  }] as const;
}

export function GroupConversationRow({ controller, revision, profile, scope, id, route, name, pinnedAt, locale, partnerPin, active = false,
  icons, activate, canPin = true, hide, settings, actions, children }: {
  controller: AppController; revision?: bigint;
  profile?: Owner; scope: string; id: string; route: string; name: string; pinnedAt?: number; locale: Locale;
  partnerPin: number; active?: boolean; icons?: boolean; activate: () => void; canPin?: boolean;
  hide?: (id: string, route: string) => Promise<void>; children: ReactNode;
  settings: { label: string; open(): void };
  actions?: readonly ConversationMenuAction[];
}) {
  const t: Translator = (key, values) => translate(locale, key, values);
  const owner = JSON.stringify([profile && storageKey(profile), scope, id, pinnedAt]);
  const [failed, setFailed] = useState<{ owner: string; message: "partnerGroup.pinFailed" | "partnerGroup.visibilityFailed" }>();
  const pin = () => {
    setFailed(undefined);
    void setGroupPinned(profile, id, !pinnedAt, { partnerPin }).catch(() => setFailed({ owner, message: "partnerGroup.pinFailed" }));
  };
  const activation = partnerConversationButton(profile, "group", route, name, t("session.openNewWindow"), activate);
  return <div className="partner-group-pin-row">
    <PartnerConversationButton owner={owner} name={name} title={icons ? name : undefined} active={active} t={t}
      activation={{ ...activation, props: withPartnerSplitDrag(activation.props, profile && groupDrop(controller, route, revision)) }}
      settings={profile ? settings : undefined}
      actions={profile ? actions : undefined}
      onHide={profile && hide ? () => {
        setFailed(undefined);
        void hide(id, route).catch(() => setFailed({ owner, message: "partnerGroup.visibilityFailed" }));
      } : undefined}
      pinned={!!pinnedAt} onPin={profile && canPin ? pin : undefined}>{children}</PartnerConversationButton>
    {canPin && <IconButton label={t(pinnedAt ? "partnerGroup.unpin" : "partnerGroup.pin", { name })}
      aria-pressed={!!pinnedAt} disabled={!profile} onClick={pin}>{pinnedAt ? <PinOff /> : <Pin />}</IconButton>}
    {failed?.owner === owner && <small role="alert">{t(failed.message)}</small>}
  </div>;
}
