import { randomUUID } from "node:crypto";

interface WindowOwner {
  readonly connectionId: string;
  readonly documentId: string;
  readonly assertCurrent: () => void;
  readonly send: (requestId: string) => boolean;
}

interface Pending {
  readonly requestId: string;
  readonly owner: WindowOwner;
  readonly sessionId: string;
  readonly current: () => boolean;
  readonly finish: (accepted: boolean) => void;
  claimed: boolean;
}

/** One transient navigation for the managed main window. No requests survive a document change. */
export class BrowserTaskFocus {
  #owner?: WindowOwner;
  #pending?: Pending;

  watch(owner: WindowOwner): () => void {
    owner.assertCurrent();
    this.#pending?.finish(false);
    this.#owner = owner;
    return () => {
      if (this.#owner !== owner) return;
      this.#owner = undefined;
      this.#pending?.finish(false);
    };
  }

  async open(sessionId: string, browserCurrent: () => boolean): Promise<boolean> {
    const owner = this.#owner;
    if (!owner || this.#pending) return false;
    const requestId = randomUUID();
    const deadline = Date.now() + 5_000;
    const current = () => {
      try {
        owner.assertCurrent();
        return this.#owner === owner && Date.now() < deadline && browserCurrent();
      } catch { return false; }
    };
    if (!current()) return false;
    return new Promise<boolean>(resolve => {
      const finish = (accepted: boolean) => {
        if (this.#pending?.requestId !== requestId) return;
        this.#pending = undefined;
        clearTimeout(timer);
        resolve(accepted);
      };
      const timer = setTimeout(() => finish(false), 5_000);
      timer.unref();
      this.#pending = { owner, requestId, sessionId, current, finish, claimed: false };
      try { if (!owner.send(requestId)) finish(false); }
      catch { finish(false); }
    });
  }

  #original(connectionId: string, documentId: string, requestId: string): Pending | undefined {
    const request = this.#pending;
    if (!request || request.requestId !== requestId || request.owner.connectionId !== connectionId
      || request.owner.documentId !== documentId) return;
    if (request.current()) return request;
    request.finish(false);
    return;
  }

  claim(connectionId: string, documentId: string, requestId: string): string | undefined {
    const request = this.#original(connectionId, documentId, requestId);
    if (!request || request.claimed) return;
    request.claimed = true;
    return request.sessionId;
  }

  complete(connectionId: string, documentId: string, requestId: string, opened: boolean): boolean {
    const request = this.#original(connectionId, documentId, requestId);
    if (!request?.claimed) return false;
    request.finish(opened);
    return true;
  }
}
