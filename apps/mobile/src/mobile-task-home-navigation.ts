import type { MobileHomeDisplayPreferences, MobileHomeSearchMatch, MobileHomeSearchSort } from "./home-navigation";

export interface MobileHomeViewState {
  readonly search: string;
  readonly statusFilter: "active" | "archived" | "all";
  readonly taskInbox?: boolean;
  readonly searchSort?: MobileHomeSearchSort;
  readonly display?: MobileHomeDisplayPreferences;
}

export type MobileHomeViewChange = (next: MobileHomeViewState, chooseStatus?: boolean, chooseDisplay?: boolean) => void;

export type MobileHomeNavigationIntent =
  | { readonly kind: "session"; readonly sessionId: string; readonly searchMatch?: MobileHomeSearchMatch }
  | { readonly kind: "new-task" | "incoming-share" | "home" | "menu" | "search" }
  | { readonly kind: "conversation"; readonly action: () => boolean }
  | { readonly kind: "page"; readonly action: () => void };

export interface MobileTaskHomeNavigationScope {
  readonly sourceKey: string;
  readonly sessionId: string | undefined;
  readonly taskKey: string;
  readonly runtimeGeneration: bigint | undefined;
  readonly localBack: boolean;
}

export interface MobileTaskHomeNavigationPorts {
  readScope(): MobileTaskHomeNavigationScope | undefined;
  close(): void;
  prepare(isCurrent: () => boolean, intent: MobileHomeNavigationIntent): Promise<void>;
  execute(intent: MobileHomeNavigationIntent, sourceCurrent: () => boolean): Promise<void>;
  failed(error: unknown): void;
  changed?(): void;
}

interface PendingNavigation {
  readonly scope: MobileTaskHomeNavigationScope;
  readonly intent: MobileHomeNavigationIntent;
}

function sameTask(pending: PendingNavigation, actual: MobileTaskHomeNavigationScope): boolean {
  const { scope } = pending;
  if (actual.sourceKey !== scope.sourceKey || actual.sessionId !== scope.sessionId || actual.taskKey !== scope.taskKey) return false;
  // A local Back only saves the product task's drafts. A reply can renew its
  // native binding during that save. Queue edits and remote operations still
  // require the exact runtime that owned the original request.
  return actual.runtimeGeneration === scope.runtimeGeneration
    || pending.intent.kind === "home" && scope.localBack && actual.localBack;
}

/** An ephemeral UI intent without task content, credentials or effect receipts. */
export class MobileTaskHomeNavigation {
  #pending: PendingNavigation | undefined;
  #running: PendingNavigation | undefined;
  #closing = false;
  #executing = false;

  constructor(private readonly ports: MobileTaskHomeNavigationPorts) {}

  get busy(): boolean { return this.#closing || this.#pending !== undefined || this.#running !== undefined; }

  close(): void {
    if (this.#closing) return;
    this.#closing = true;
    this.ports.changed?.();
    this.ports.close();
  }

  request(intent: MobileHomeNavigationIntent, modal: boolean): void {
    if (this.busy) return;
    const scope = this.ports.readScope();
    if (!scope) return;
    if (intent.kind === "session" && intent.sessionId === scope.sessionId && intent.searchMatch === undefined) {
      if (modal) this.close();
      return;
    }
    const delivery = this.defer(intent);
    if (!delivery) return;
    if (modal) this.close(); else delivery();
  }

  /** Capture before an enclosing menu starts closing, then deliver after its unmount. */
  defer(intent: MobileHomeNavigationIntent): (() => Promise<void>) | undefined {
    if (this.busy) return;
    const scope = this.ports.readScope();
    if (!scope) return;
    const pending = { scope, intent };
    this.#pending = pending;
    this.ports.changed?.();
    return async () => { if (this.#pending === pending) await this.#deliver(pending); };
  }

  closed(): void {
    this.#closing = false;
    this.ports.changed?.();
    const pending = this.#pending;
    if (pending) void this.#deliver(pending);
  }

  retire(): void {
    this.#pending = undefined;
    this.#running = undefined;
    this.#closing = false;
    this.#executing = false;
    this.ports.changed?.();
  }

  observeScope(): void {
    const pending = this.#running ?? this.#pending;
    if (!pending) return;
    const actual = this.ports.readScope();
    if (actual?.sourceKey === pending.scope.sourceKey) {
      if (sameTask(pending, actual)) return;
      if (this.#executing && pending.intent.kind === "session" && actual.sessionId === pending.intent.sessionId) return;
    }
    this.retire();
  }

  async #deliver(pending: PendingNavigation): Promise<void> {
    if (this.#pending !== pending || this.#running) return;
    this.#pending = undefined;
    this.#running = pending;
    const sourceCurrent = (): boolean => this.#running === pending
      && this.ports.readScope()?.sourceKey === pending.scope.sourceKey;
    const current = (): boolean => {
      const actual = this.ports.readScope();
      return actual !== undefined && this.#running === pending && sameTask(pending, actual);
    };
    try {
      if (!current()) return;
      await this.ports.prepare(current, pending.intent);
      if (!current()) return;
      this.#executing = true;
      await this.ports.execute(pending.intent, sourceCurrent);
    } catch (error) {
      if (current()) this.ports.failed(error);
    } finally {
      if (this.#running === pending) { this.#running = undefined; this.#executing = false; }
      this.ports.changed?.();
    }
  }
}
