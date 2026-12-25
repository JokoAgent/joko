export interface ExtensionCardSessionTarget {
  readonly sessionId: string;
  readonly serverId?: string;
}

// A card may name a server, never a local profile, endpoint or credential.
// Treat a device qualifier as a server ID, never as the viewing client ID.
export function parseExtensionCardSessionLink(value: unknown): ExtensionCardSessionTarget | undefined {
  if (typeof value !== "string" || value.length > 288) return;
  const match = /^joko:\/\/session\/([A-Za-z0-9_-]{1,128})(?:\?(?:server|device)=([A-Za-z0-9_-]{1,128}))?$/u.exec(value);
  if (!match || match[2] === "local") return;
  return { sessionId: match[1]!, ...(match[2] ? { serverId: match[2] } : {}) };
}

export function extensionCardSessionLinkId(value: string): string | null {
  return parseExtensionCardSessionLink(value)?.sessionId ?? null;
}

/** Selects an already saved source; it never discovers or contacts a node. */
export function taskLinkSourceProfileId(
  profiles: readonly { readonly profileId: string; readonly serverId: string }[],
  activeProfileId: string | undefined,
  explicitProfileId: string | undefined,
  serverId: string | undefined
): string | undefined {
  if (serverId === undefined) {
    const id = explicitProfileId ?? activeProfileId;
    return id !== undefined && profiles.filter(profile => profile.profileId === id).length === 1 ? id : undefined;
  }
  const matches = profiles.filter(profile => profile.serverId === serverId
    && (explicitProfileId === undefined || profile.profileId === explicitProfileId)
    && profiles.filter(candidate => candidate.profileId === profile.profileId).length === 1);
  const active = matches.find(profile => profile.profileId === activeProfileId);
  return active?.profileId ?? (matches.length === 1 ? matches[0]!.profileId : undefined);
}
