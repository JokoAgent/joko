import type { AdapterContext } from "@joko/core";
import type { AcpMcpMount, AcpMcpSessionInput } from "./remote-codex-mcp-bridge.js";
import type { AcpHttpServer } from "./extension-acp-workspace.js";

export type OpenAcpMcp = (input: AcpMcpSessionInput, previous?: string) => Promise<AcpMcpMount | undefined>;

/** One authorized local route set per native engine instance. Never copy
 * credentials into a prompt, or retire the previous routes before acceptance. */
export class AcpSessionMcp {
  private mounted?: AcpMcpMount;
  private closed = false;
  private pending?: AcpMcpMount;
  private readonly scope: Pick<AcpMcpSessionInput, "sessionId" | "targetId" | "generation">;

  constructor(
    private readonly open: OpenAcpMcp,
    context: AdapterContext,
    private readonly assertOwner: () => void,
    private readonly beginCall: AcpMcpSessionInput["beginToolCall"],
    private readonly supportsReload: boolean
  ) {
    this.scope = { sessionId: context.sessionId, targetId: context.target.id, generation: context.generation };
  }

  private assertCurrent(): void {
    if (this.closed) throw new Error("The engine MCP routes are retired.");
    this.assertOwner();
  }

  activeServers(): readonly AcpHttpServer[] {
    if (this.closed || !this.mounted) return [];
    this.mounted.assertCurrent();
    return this.mounted.servers;
  }

  private async prepare(signal: AbortSignal): Promise<AcpMcpMount | undefined> {
    signal.throwIfAborted();
    this.assertCurrent();
    let previous: string | undefined;
    if (this.mounted) {
      try { this.mounted.assertCurrent(); previous = this.mounted.fingerprint; }
      catch { /* Rebuild a retired route even if its catalog was unchanged. */ }
    }
    let candidate: AcpMcpMount | undefined;
    candidate = await this.open({
      ...this.scope, signal, assertSessionCurrent: () => this.assertCurrent(),
      beginToolCall: () => {
        this.assertCurrent();
        if (!candidate || candidate !== this.mounted) throw new Error("This engine MCP route is inactive.");
        return this.beginCall();
      }
    }, previous);
    try {
      signal.throwIfAborted();
      this.assertCurrent();
      candidate?.assertCurrent();
      return candidate;
    } catch (error) {
      await candidate?.release();
      throw error;
    }
  }

  async initial(signal: AbortSignal): Promise<readonly AcpHttpServer[]> {
    const initial = await this.prepare(signal);
    if (!initial) throw new Error("No initial MCP catalog was returned.");
    if (this.closed) {
      await initial.release();
      throw new Error("The engine MCP routes were closed during startup.");
    }
    this.mounted = initial;
    return initial.servers;
  }

  async sync(signal: AbortSignal, canResume: boolean, busy: () => boolean,
    install: (servers: readonly AcpHttpServer[], assertCurrent: () => void) => Promise<void>): Promise<"keep" | "resume"> {
    if (busy() || (!this.supportsReload && !canResume)) return "keep";
    const candidate = await this.prepare(signal);
    if (!candidate) return "keep";
    this.pending = candidate;
    try {
      this.assertCurrent();
      if (busy()) return "keep";
      if (!this.supportsReload) return "resume";
      const guard = () => {
        signal.throwIfAborted();
        this.assertCurrent();
        candidate.assertCurrent();
      };
      try {
        await install(candidate.servers, guard);
      } catch {
        guard();
        return canResume && !busy() ? "resume" : "keep";
      }
      // A server-side acknowledgement retires the previous routes even when
      // the user cancels the next prompt just after that acknowledgement.
      this.assertCurrent();
      candidate.assertCurrent();
      const previous = this.mounted;
      this.mounted = candidate;
      this.pending = undefined;
      await previous?.release();
      return "keep";
    } finally {
      if (this.pending === candidate) {
        this.pending = undefined;
        await candidate.release();
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const leases = [this.mounted, this.pending];
    this.pending = this.mounted = undefined;
    await Promise.all(leases.map(lease => lease?.release()));
  }
}
