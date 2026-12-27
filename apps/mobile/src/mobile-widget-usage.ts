import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { MobileConnectionProfile } from "./connection-storage";
import type { MobileState, SavedMobileConnection } from "./mobile-client";
import { usageComputerKey } from "./mobile-usage-choice";

export interface WidgetUsagePreference {
  readonly owner: string;
  readonly mode: "pinned" | "automatic";
  readonly computers: readonly string[];
}

export function widgetComputer(profile: MobileConnectionProfile): string {
  return bytesToHex(sha256(new TextEncoder().encode(usageComputerKey(profile))));
}

export function readWidgetUsagePreference(raw: string): WidgetUsagePreference {
  const value = JSON.parse(raw) as WidgetUsagePreference;
  const digest = (key: unknown) => typeof key === "string" && /^[a-f0-9]{64}$/.test(key);
  if (!value || !digest(value.owner) || !["pinned", "automatic"].includes(value.mode)
    || !Array.isArray(value.computers) || value.computers.length > (value.mode === "pinned" ? 1 : 256)
    || !value.computers.every(digest) || new Set(value.computers).size !== value.computers.length) {
    throw new Error("The widget usage preference is invalid.");
  }
  return { owner: value.owner, mode: value.mode, computers: value.computers };
}

export function usageWidgetScope(state: Pick<MobileState, "saved" | "activeProfileId" | "automaticProfileId" | "status" | "widgetUsage">) {
  const active = state.activeProfileId ?? (state.status === "connecting" ? state.automaticProfileId : undefined);
  const owner = state.saved.find(profile => profile.profileId === active);
  const preference = state.widgetUsage;
  if (!preference || !owner || preference.owner !== widgetComputer(owner)) return;
  const allowed = new Map(state.saved.map(profile => [widgetComputer(profile), profile]));
  const profiles = preference.computers.flatMap(key => {
    const row = allowed.get(key);
    return row && !["missing", "unreadable", "identity-conflict", "unavailable"].includes(row.credentialState) ? [row] : [];
  });
  return { preference, profiles, key: JSON.stringify([preference, profiles.map(profile => profile.profileId)]) };
}

/** Keep the approved order even when computers finish out of order. Never overlap reads of one origin. */
export async function readWidgetComputers<T>(profiles: readonly SavedMobileConnection[], signal: AbortSignal,
  read: (profile: SavedMobileConnection) => Promise<T>): Promise<(T | undefined)[]> {
  const origins = new Map<string, number[]>();
  profiles.forEach((profile, index) => {
    const list = origins.get(profile.origin) ?? [];
    list.push(index);
    origins.set(profile.origin, list);
  });
  const queued = origins.values();
  const answers = Array<T | undefined>(profiles.length).fill(undefined);
  const worker = async () => {
    for (let group = queued.next(); !group.done; group = queued.next()) {
      for (const index of group.value) {
        signal.throwIfAborted();
        try { answers[index] = await read(profiles[index]!); }
        catch { signal.throwIfAborted(); }
      }
    }
  };
  await Promise.all([worker(), worker()]);
  return answers;
}
