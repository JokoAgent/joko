import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { Check, ChevronDown, Laptop, RefreshCw, Monitor } from "lucide-react";
import type { ConnectionProfile, MachineCacheView, MachinePresenceView } from "../model.js";
import {
  toggleMachineProfile,
  type MachineSelection
} from "../machine-federation.js";
import type { Translator } from "./types.js";
import { IconButton, StatusDot } from "./ui.js";

export interface MachineSwitcherMenuProps {
  readonly profiles: readonly ConnectionProfile[];
  readonly activeProfile: ConnectionProfile;
  readonly presenceByProfile: Readonly<Record<string, MachinePresenceView>>;
  readonly caches: readonly MachineCacheView[];
  readonly selection: MachineSelection;
  readonly locale: string;
  readonly t: Translator;
  readonly onSelectionChange: (selection: MachineSelection) => void;
  readonly onRefresh: () => void;
  readonly onSwitch: (profile: ConnectionProfile) => void;
  readonly onRepair?: (profile: ConnectionProfile) => void;
  readonly remoteDesktops?: readonly { readonly deviceId: string; readonly name: string; readonly enabled: boolean }[];
  readonly onRemoteDesktop?: (deviceId: string) => void;
}

function visibleMachineProfiles({ profiles, caches, activeProfile, presenceByProfile }: Pick<MachineSwitcherMenuProps, "profiles" | "caches" | "activeProfile" | "presenceByProfile">): ConnectionProfile[] {
  const cachedIds = new Set(caches.map(cache => cache.profileId));
  return profiles.filter(profile => profile.id === activeProfile.id || presenceByProfile[profile.id] !== "offline" || cachedIds.has(profile.id))
    .sort((left, right) => Number(right.id === activeProfile.id) - Number(left.id === activeProfile.id)
      || left.name.localeCompare(right.name, undefined, { sensitivity: "base" }) || left.id.localeCompare(right.id));
}

export function MachineSwitcherMenu(props: MachineSwitcherMenuProps): JSX.Element | null {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [unavailableProfileId, setUnavailableProfileId] = useState<string>();
  const profiles = useMemo(() => visibleMachineProfiles(props), [props.caches, props.activeProfile.id, props.presenceByProfile, props.profiles]);
  const selected = props.selection === "all" ? new Set(profiles.map((profile) => profile.id)) : new Set(props.selection);
  const unavailableProfile = profiles.find((profile) => profile.id === unavailableProfileId);
  const unavailablePresence = unavailableProfile === undefined ? undefined : props.presenceByProfile[unavailableProfile.id];
  useEffect(() => {
    if (unavailableProfile === undefined || (unavailablePresence !== "identityMismatch" && unavailablePresence !== "accessDenied")) {
      setUnavailableProfileId(undefined);
    }
  }, [unavailablePresence, unavailableProfile]);
  if (profiles.length < 2 && !props.remoteDesktops?.length) return null;

  const switchMachine = (profile: ConnectionProfile): void => {
    const presence = props.presenceByProfile[profile.id];
    if (presence === "identityMismatch" || presence === "accessDenied") {
      setUnavailableProfileId(profile.id);
      return;
    }
    setUnavailableProfileId(undefined);
    detailsRef.current?.removeAttribute("open");
    props.onSelectionChange([profile.id]);
    props.onSwitch(profile);
  };
  return <details className="machine-switcher" ref={detailsRef}>
    <summary aria-label={props.t("machine.openSwitcher")}>
      <Laptop aria-hidden="true" />
      <span>
        <strong>{props.activeProfile.name}</strong>
        <small>{props.selection === "all" ? props.t("machine.all") : props.t("machine.selectedCount", { count: selected.size })}</small>
      </span>
      <StatusDot state={props.presenceByProfile[props.activeProfile.id] === "offline" ? "offline" : "connected"} label={machinePresenceLabel(props.presenceByProfile[props.activeProfile.id] ?? "current", props.t)} />
      <ChevronDown aria-hidden="true" />
    </summary>
    <div className="machine-switcher__menu">
      <header>
        <div><strong>{props.t("machine.title")}</strong><small>{props.t("machine.body")}</small></div>
        <IconButton label={props.t("machine.refresh")} onClick={props.onRefresh}><RefreshCw aria-hidden="true" /></IconButton>
      </header>
      <button
        type="button"
        className="machine-switcher__all"
        role="checkbox"
        aria-checked={props.selection === "all"}
        onClick={() => props.onSelectionChange("all")}
      ><span aria-hidden="true">{props.selection === "all" && <Check />}</span><strong>{props.t("machine.all")}</strong><small>{props.t("machine.allBody")}</small></button>
      {unavailableProfile !== undefined && unavailablePresence !== undefined && <div className="machine-switcher__unavailable" role="alert">
        <span>{props.t("machine.unavailableBody", { name: unavailableProfile.name, reason: machinePresenceLabel(unavailablePresence, props.t) })}</span>
        {props.onRepair !== undefined && <button type="button" onClick={() => props.onRepair?.(unavailableProfile)}>{props.t("machine.repair")}</button>}
      </div>}
      <div className="machine-switcher__profiles" role="group" aria-label={props.t("machine.title")}>
        {profiles.map((profile) => {
          const presence = props.presenceByProfile[profile.id] ?? "checking";
          const checked = selected.has(profile.id);
          const denied = presence === "identityMismatch" || presence === "accessDenied";
          return <div className={`machine-switcher__profile${denied ? " is-denied" : ""}`} key={profile.id}>
            <button
              type="button"
              className="machine-switcher__profile-main"
              onClick={(event) => {
                if (!denied && (event.metaKey || event.ctrlKey)) {
                  props.onSelectionChange(toggleMachineProfile(props.selection, profile.id, profiles));
                  return;
                }
                switchMachine(profile);
              }}
              onKeyDown={(event) => {
                if (denied || event.key !== "Enter" || (!event.metaKey && !event.ctrlKey)) return;
                event.preventDefault();
                props.onSelectionChange(toggleMachineProfile(props.selection, profile.id, profiles));
              }}
            >
              <StatusDot state={machinePresenceTone(presence)} label={machinePresenceLabel(presence, props.t)} />
              <span><strong>{profile.name}</strong><small>{profile.managedLocal === true ? props.t("machine.local") : profile.origin}</small></span>
              {profile.id === props.activeProfile.id && <em>{props.t("common.current")}</em>}
            </button>
            <IconButton
              className="machine-switcher__profile-check"
              role="checkbox"
              aria-checked={checked}
              disabled={denied}
              disabledReason={denied ? machinePresenceLabel(presence, props.t) : undefined}
              label={props.t("machine.includeAria", { name: profile.name })}
              onClick={() => props.onSelectionChange(toggleMachineProfile(props.selection, profile.id, profiles))}
            ><span aria-hidden="true">{checked && <Check />}</span></IconButton>
          </div>;
        })}
      </div>
      {!!props.remoteDesktops?.length && <div className="machine-switcher__remote-desktops" role="group" aria-label={props.t("settings.remoteDesktop.open")}>
        {props.remoteDesktops.map((device) => <button type="button" key={device.deviceId} disabled={!device.enabled}
          onClick={() => { detailsRef.current?.removeAttribute("open"); props.onRemoteDesktop?.(device.deviceId); }}>
          <Monitor aria-hidden="true" /><span>{device.name}</span><small>{props.t("settings.remoteDesktop.open")}</small>
        </button>)}
      </div>}
    </div>
  </details>;
}

export function MachineDeviceStrip(props: Pick<MachineSwitcherMenuProps, "profiles" | "caches" | "activeProfile" | "presenceByProfile" | "selection" | "t" | "onSelectionChange">): JSX.Element | null {
  const overflow = useRef<HTMLDetailsElement>(null);
  const profiles = visibleMachineProfiles(props);
  if (profiles.length < 2) return null;
  const presence = (profile: ConnectionProfile) => props.presenceByProfile[profile.id] ?? (profile.id === props.activeProfile.id ? "current" : "checking");
  const selectable = profiles.filter(profile => !["accessDenied", "identityMismatch"].includes(presence(profile)));
  const selected = (profile: ConnectionProfile) => selectable.includes(profile) && (props.selection === "all" || props.selection.includes(profile.id));
  const inline = new Set((profiles.length <= 5 ? profiles : [...profiles.filter(selected), ...profiles.filter(profile => !selected(profile))].slice(0, 4)));
  const more = profiles.filter(profile => !inline.has(profile));
  const choose = (profile: ConnectionProfile, additive: boolean) => {
    if (!selectable.includes(profile)) return;
    if (overflow.current?.open) {
      overflow.current.open = false;
      overflow.current.querySelector("summary")?.focus();
    }
    props.onSelectionChange(additive ? toggleMachineProfile(props.selection, profile.id, selectable) : [profile.id]);
  };
  const render = (profile: ConnectionProfile) => <button key={profile.id} type="button" className="machine-device-strip__chip"
    disabled={!selectable.includes(profile)} aria-pressed={selected(profile)} title={machinePresenceLabel(presence(profile), props.t)}
    onClick={event => choose(profile, event.metaKey || event.ctrlKey)}
    onKeyDown={event => {
      if (event.key !== "Enter" || (!event.metaKey && !event.ctrlKey)) return;
      event.preventDefault(); choose(profile, true);
    }}>
    <StatusDot state={machinePresenceTone(presence(profile))} label={machinePresenceLabel(presence(profile), props.t)} />
    <span>{profile.name}</span>
  </button>;
  return <div className="machine-device-strip" role="group" aria-label={props.t("nav.deviceStrip")}>
    {profiles.filter(profile => inline.has(profile)).map(render)}
    {more.length > 0 && <details ref={overflow} className="machine-device-strip__overflow">
      <summary className="machine-device-strip__chip" aria-label={props.t("nav.moreDevices", { count: more.length })}>+{more.length}<ChevronDown aria-hidden="true" /></summary>
      <div>{more.map(render)}</div>
    </details>}
  </div>;
}

function machinePresenceTone(presence: MachinePresenceView): string {
  if (presence === "current" || presence === "online") return "connected";
  if (presence === "checking") return "connecting";
  if (presence === "identityMismatch" || presence === "accessDenied") return "error";
  return "offline";
}

function machinePresenceLabel(presence: MachinePresenceView, t: Translator): string {
  if (presence === "current") return t("machine.current");
  if (presence === "online") return t("machine.online");
  if (presence === "checking") return t("machine.checking");
  if (presence === "identityMismatch") return t("machine.identityMismatch");
  if (presence === "accessDenied") return t("machine.accessDenied");
  return t("machine.offline");
}
