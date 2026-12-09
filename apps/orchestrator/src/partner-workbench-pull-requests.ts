import { CodeHostProjectionCoordinator, type CodeHostProvider, type CodeHostPullRequestReference,
  type CodeHostSessionAuthorizationPort, type CodeHostSessionProjection, type CodeHostSessionReferenceProjection } from "@joko/code-host";

interface Scope {
  readonly key: string;
  readonly targetId: string;
  readonly references: ReadonlyMap<string, CodeHostPullRequestReference>;
  readonly assertReference: (reference: CodeHostPullRequestReference) => void;
  readonly changed: () => void;
}

/** Read-only item observations share the existing provider/cache behavior.
 * The durable workbench grant and judgment remain the only authority. */
export class PartnerWorkbenchPullRequests {
  readonly #scopes = new Map<string, Scope & { readonly credentialRevision: number; readonly assertCurrent: () => void }>();
  readonly #cache = new Map<string, CodeHostSessionProjection>();
  readonly #coordinator: CodeHostProjectionCoordinator;
  #credentialRevision: number;

  constructor(providers: (authorization: CodeHostSessionAuthorizationPort) => readonly CodeHostProvider[], now: () => number,
    private readonly credentialRevision: () => number = () => 0) {
    this.#credentialRevision = credentialRevision();
    const authorize: CodeHostSessionAuthorizationPort["authorize"] = (sessionOwnerId, reference) => {
      const scope = this.#scopes.get(sessionOwnerId);
      if (scope === undefined || scope.credentialRevision !== this.credentialRevision()
        || scope.references.get(reference.key)?.webUrl !== reference.webUrl) return undefined;
      try { scope.assertReference(reference); } catch { return undefined; }
      return { sessionOwnerId, referenceKey: reference.key, ownerRevision: JSON.stringify([scope.key, scope.credentialRevision]) };
    };
    const authorization: CodeHostSessionAuthorizationPort = { authorize, isCurrent: (previous, reference) => {
      const current = authorize(previous.sessionOwnerId, reference);
      return current !== undefined && current.ownerRevision === previous.ownerRevision && current.referenceKey === previous.referenceKey;
    } };
    this.#coordinator = new CodeHostProjectionCoordinator({ now, closedTimeToLiveMs: 60_000, mergedTimeToLiveMs: 60_000, clearProjectionOnNotFound: true, recheckPreferredProviders: true, providers: providers(authorization).map((provider) => ({
      capability: provider.capability,
      ...(provider.minimumTimeToLiveMs === undefined ? {} : { minimumTimeToLiveMs: provider.minimumTimeToLiveMs }),
      supports: (reference) => provider.supports(reference),
      getPullRequest: async (reference, options) => {
        const scope = authorize(options.sessionOwnerId, reference);
        if (scope === undefined) throw new Error("The workbench reference is no longer available.");
        try {
          return await provider.getPullRequest(reference, options);
        } finally {
          if (!authorization.isCurrent(scope, reference)) throw new Error("The workbench reference owner changed.");
        }
      }
    })), repository: { read: (id) => this.#cache.get(id), write: (projection) => {
      const scope = this.#scopes.get(projection.sessionOwnerId);
      if (scope === undefined || scope.credentialRevision !== this.credentialRevision()) return;
      for (const entry of projection.references) {
        if (scope.references.get(entry.reference.key)?.webUrl !== entry.reference.webUrl) return;
        scope.assertReference(entry.reference);
      }
      this.#cache.set(projection.sessionOwnerId, projection);
    } } });
  }

  read(sessionId: string, scope: Scope): readonly CodeHostSessionReferenceProjection[] {
    const credentialRevision = this.credentialRevision();
    if (this.#credentialRevision !== credentialRevision) {
      for (const id of this.#scopes.keys()) this.#retire(id);
      this.#credentialRevision = credentialRevision;
    }
    const previous = this.#scopes.get(sessionId);
    if (previous?.key !== scope.key) this.#retire(sessionId);
    const assertCurrent = (previous?.key === scope.key ? previous.assertCurrent : undefined) ?? (() => {
      if (this.#scopes.get(sessionId)?.key !== scope.key || this.credentialRevision() !== credentialRevision) {
        throw new Error("The workbench reference owner changed.");
      }
    });
    this.#scopes.set(sessionId, { ...scope, credentialRevision, assertCurrent });
    const cached = new Map(this.#cache.get(sessionId)?.references.map((item) => [item.reference.key, item]));
    const visible = [...scope.references.values()].map((reference) => {
      scope.assertReference(reference);
      return cached.get(reference.key) ?? { reference };
    });
    if (visible.length > 0) {
      void this.#coordinator.refreshSession(sessionId, [...scope.references.values()], assertCurrent).then((result) => {
        assertCurrent();
        for (const reference of scope.references.values()) scope.assertReference(reference);
        if (result.changed) scope.changed();
      }).catch(() => { /* A retired workbench cannot publish the refresh. */ });
    } else this.#cache.delete(sessionId);
    return visible;
  }

  retireTarget(targetId: string): void {
    for (const [sessionId, scope] of this.#scopes) if (scope.targetId === targetId) this.#retire(sessionId);
  }

  #retire(sessionId: string): void {
    this.#scopes.delete(sessionId);
    this.#cache.delete(sessionId);
    this.#coordinator.retireSession(sessionId);
  }
}
