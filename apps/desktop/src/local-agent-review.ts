import { randomUUID } from "node:crypto";
import type { Client } from "@connectrpc/connect";
import { LocalAgentAccessDecision, type DecideDesktopLocalAgentAccessRequest, type DesktopLocalAgentAccessRequest,
  type DesktopLocalAgentService } from "@joko/contracts";

type ReviewClient = Pick<Client<typeof DesktopLocalAgentService>, "listDesktopLocalAgents" | "decideDesktopLocalAgentAccess">;
type Decision = Pick<DecideDesktopLocalAgentAccessRequest, "decision" | "createVisibleSessions"> | undefined;

function readDecision(value: unknown): Decision {
  if (!value || typeof value !== "object" || !("decision" in value) || !("createVisibleSessions" in value)) return undefined;
  const { decision, createVisibleSessions } = value;
  if (typeof createVisibleSessions !== "boolean" || (decision !== LocalAgentAccessDecision.ONCE
    && decision !== LocalAgentAccessDecision.ALWAYS && !(decision === LocalAgentAccessDecision.DENY && !createVisibleSessions))) return undefined;
  return { decision, createVisibleSessions };
}

/** Main owns the review. The page can answer only its current prompt and
 * cannot supply the application identity, destination or expiry. */
export class LocalAgentReviewOwner {
  #pending: { document: string; nonce: string; finish(choice: Decision): void } | undefined;

  answer(document: string, nonce: string, choice: unknown): boolean {
    const pending = this.#pending;
    if (!pending || pending.document !== document || pending.nonce !== nonce) return false;
    const decision = readDecision(choice);
    pending.finish(decision);
    return choice === undefined || decision !== undefined;
  }

  async review(document: string, requestId: string, rpc: ReviewClient, signal: AbortSignal,
    assertCurrent: () => void, publish: (nonce: string, request: DesktopLocalAgentAccessRequest) => void): Promise<void> {
    const read = async () => {
      signal.throwIfAborted();
      const { requests } = await rpc.listDesktopLocalAgents({}, { signal });
      signal.throwIfAborted();
      assertCurrent();
      const request = requests.find(row => row.requestId === requestId);
      if (!request?.application || Number(request.expiresAtUnixMs) <= Date.now()) throw new Error("The local application request has ended.");
      return request;
    };
    const original = await read();
    if (this.#pending) throw new Error("Another local application is being reviewed.");
    const nonce = randomUUID();
    const choice = await new Promise<Decision>((resolve, reject) => {
      const abort = () => finish(undefined);
      const timer = setTimeout(abort, Number(original.expiresAtUnixMs) - Date.now());
      const finish = (decision: Decision) => {
        if (this.#pending?.nonce !== nonce) return;
        this.#pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        resolve(decision);
      };
      this.#pending = { document, nonce, finish };
      signal.addEventListener("abort", abort, { once: true });
      try { signal.throwIfAborted(); assertCurrent(); publish(nonce, original); }
      catch (error) { reject(error); abort(); }
    });
    if (choice === undefined) return;
    const current = await read();
    if (current.expiresAtUnixMs !== original.expiresAtUnixMs || current.application?.clientId !== original.application?.clientId
      || current.requestModelRoutes !== original.requestModelRoutes
      || current.application?.displayName !== original.application?.displayName
      || current.application?.version !== original.application?.version) throw new Error("The local application request changed.");
    await rpc.decideDesktopLocalAgentAccess({ requestId, ...choice,
      ...(choice.decision !== LocalAgentAccessDecision.DENY && original.requestModelRoutes ? { allowModelRoutes: true } : {}) }, { signal });
  }
}
