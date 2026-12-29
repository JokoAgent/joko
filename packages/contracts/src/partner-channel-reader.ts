import type { PartnerChannelMessage, PartnerGlanceRow } from "./gen/joko/v1/partner_autonomy_pb.js";
import { partnerChannelSelection, type PartnerAutonomyApi } from "./partner-autonomy.js";

interface State {
  readonly messages: readonly PartnerChannelMessage[];
  readonly before?: bigint;
  readonly busy?: boolean;
  readonly failed?: boolean;
}

// One reader belongs to exactly one observed row. Losing foreground or
// replacing its connection discards both the request and its in-memory text.
export class PartnerChannelReader {
  readonly #listeners = new Set<() => void>();
  #state: State = { messages: [] };
  #request?: AbortController;

  constructor(readonly api: Pick<PartnerAutonomyApi, "pinChannel" | "readChannel">, readonly partnerId: string,
    readonly partnerRevision: bigint, readonly row: PartnerGlanceRow) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };
  snapshot = () => this.#state;
  #set(state: State) {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
  close = () => {
    this.#request?.abort();
    this.#request = undefined;
    this.#set({ messages: [] });
  };
  async load(earlier = false) {
    const before = earlier ? this.#state.before : undefined;
    if (this.#request || earlier && !before) return;
    const request = this.#request = new AbortController();
    this.#set({ ...this.#state, busy: true });
    try {
      const selection = partnerChannelSelection(this.partnerId, this.partnerRevision, this.row);
      const page = await this.api.readChannel(selection, request.signal, before);
      if (request.signal.aborted) return;
      this.#set({ messages: earlier ? [...page.messages, ...this.#state.messages] : page.messages, before: page.nextBeforeCursor });
    } catch { if (!request.signal.aborted) this.#set({ messages: [], failed: true }); }
    finally { if (this.#request === request) this.#request = undefined; }
  }
  async togglePin(onChanged: () => void) {
    if (this.#request || this.#state.failed) return;
    const request = this.#request = new AbortController();
    this.#set({ ...this.#state, busy: true });
    try {
      const selection = partnerChannelSelection(this.partnerId, this.partnerRevision, this.row);
      await this.api.pinChannel(selection, this.row.channel!.sessionRevision!.value, !this.row.channel!.pinned, request.signal);
      if (!request.signal.aborted) { this.close(); onChanged(); }
    } catch { if (!request.signal.aborted) this.#set({ messages: [], failed: true }); }
    finally { if (this.#request === request) this.#request = undefined; }
  }
}
