import {
  validateAntigravityVerificationUrl,
  type InputHandoffDecision, type InputHandoffHolder, type InputHandoffPrivatePicture, type InputHandoffSnapshot
} from "@joko/contracts";
import type { HandoffEndReason, HandoffResult } from "./session.js";

export interface VerificationCardRequest {
  readonly sessionId: string;
  readonly url: string;
  readonly check: () => void;
  readonly ended: () => void;
}

/** A QR challenge carries no editable fields. "Done" asks the original
 * engine for a fresh status, it never authorizes or completes a task. */
export class AccountVerificationCard {
  #revision = 0;
  #url: string | undefined;
  #timer?: ReturnType<typeof setTimeout>;
  #holder?: InputHandoffHolder;
  constructor(readonly requestId: string, url: string, readonly options: {
    timeoutMs: number;
    check(): void;
    publish(snapshot: InputHandoffSnapshot): void;
    finish(result: HandoffResult): void;
  }) {
    const safe = validateAntigravityVerificationUrl(url);
    if (!safe) throw new Error("The verification request is unavailable.");
    this.#url = safe;
  }

  async start(): Promise<void> {
    this.#timer = setTimeout(() => this.#end("expired", "timeout"), this.options.timeoutMs);
    this.#timer.unref?.();
    this.#publish("ready");
  }

  #publish(phase: InputHandoffSnapshot["phase"]): void {
    this.options.publish({
      kind: "input_handoff", requestId: this.requestId, revision: ++this.#revision, phase, stepNumber: 1,
      purpose: "Verify your Google account", source: { app: "Antigravity", origin: "https://accounts.google.com" },
      controls: [], accountVerification: true,
      ...(this.#holder ? { holder: { ...this.#holder } } : {}),
      ...(phase === "ready" ? { picture: true, qr: "scan" } : { terminal: true })
    });
  }

  isActionable(revision: number): boolean { return !!this.#url && revision === this.#revision; }
  async submit(): Promise<boolean> { return false; }
  async decide(decision: InputHandoffDecision, actor?: InputHandoffHolder): Promise<boolean> {
    if (!this.isActionable(decision.expectedRevision)) return false;
    if (decision.action === "claim" && actor) {
      this.#holder = actor;
      this.#publish("ready");
      return true;
    }
    if (this.#holder && (!actor || (this.#holder.local ? !actor.local : actor.deviceId !== this.#holder.deviceId))) return false;
    if (decision.action === "cancel") { this.cancel(); return true; }
    if (decision.action !== "done" && decision.action !== "refresh") return false;
    this.options.check();
    return true;
  }

  pictureFor(revision: number): InputHandoffPrivatePicture | null {
    if (!this.#url || !this.isActionable(revision)) return null;
    return { accountVerification: true, qr: { url: this.#url, text: this.#url } };
  }
  update(url: string): void {
    const safe = validateAntigravityVerificationUrl(url);
    if (!this.#url || !safe) return;
    this.#url = safe;
    this.#publish("ready");
  }
  verified(): void { this.#end("succeeded", "detected"); }
  cancel(reason: HandoffEndReason = "cancelled"): void { this.#end("cancelled", reason); }

  #end(status: "succeeded" | "cancelled" | "expired", reason: HandoffEndReason): void {
    if (!this.#url) return;
    this.#url = undefined;
    clearTimeout(this.#timer);
    this.#publish(status);
    this.options.finish({ status, reason, steps: status === "succeeded" ? 1 : 0 });
  }
}
