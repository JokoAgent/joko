import { networkHash, type OperationalStore } from "@joko/store";

// Only the new-session branch of send_to_session records a link, in the
// transaction that accepts its first prompt. Messages to existing sessions
// are not creation evidence. A link conveys no execution authority.
const scope = (parent: string) => "session-handoff.v1:" + networkHash(parent);

export function recordSessionHandoff(store: OperationalStore, parent: string, sessionId: string, targetId: string, directory: string) {
  store.setSetting("service", scope(parent), "created:" + networkHash(sessionId), { parent, sessionId, targetId, directory });
}

export function sessionHandoffChildren(store: OperationalStore, parent: string) {
  return store.listSettingsByKeyPrefix("service", scope(parent), "created:").flatMap(row => {
    const link = row.value as { parent?: unknown; sessionId?: unknown; targetId?: unknown; directory?: unknown } | null;
    if (link?.parent !== parent || typeof link.sessionId !== "string" || !link.sessionId || link.sessionId === parent
      || typeof link.targetId !== "string" || !link.targetId || typeof link.directory !== "string" || !link.directory
      || row.key !== "created:" + networkHash(link.sessionId) || store.sessionCreationServiceKind(link.sessionId) !== undefined) return [];
    return [{ sessionId: link.sessionId, targetId: link.targetId, directory: link.directory }];
  });
}
