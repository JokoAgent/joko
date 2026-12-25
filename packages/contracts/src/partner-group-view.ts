import type { PartnerGroupApi } from "./partner-groups.js";
import type { GetPartnerGroupResponse, ListPartnerGroupsResponse, PartnerGroupDetail, PartnerGroupPlan, PartnerGroupSummary } from "./gen/joko/v1/partner_group_pb.js";

const GROUP_REFRESH_INTERVAL_MS = 1_000;
const GROUP_READ_TIMEOUT_MS = 5_000;
interface GroupRefresh {
  readonly epoch: number;
  promise: Promise<void>;
  again: boolean;
  forceDetail: boolean;
}

export interface PartnerGroupViewState {
  readonly status: "loading" | "ready" | "offline" | "error";
  readonly catalog?: ListPartnerGroupsResponse;
  readonly detail?: GetPartnerGroupResponse;
  readonly selectedId?: string;
  readonly refreshing: boolean;
  readonly busy: boolean;
  readonly error?: string;
  readonly unsupported?: boolean;
}
/** Both clients observe the same authoritative pages; drafts stay in their owning surface. */
export class PartnerGroupViewController {
  readonly #listeners = new Set<() => void>();
  readonly #readThrough = new Map<string, { sequence: bigint; pending?: AbortSignal }>();
  #state: PartnerGroupViewState = { status: "loading", refreshing: false, busy: false };
  #abort: AbortController | undefined;
  #selection = new AbortController();
  #epoch = 0;
  #catalogReadEpoch = 0;
  #readEpoch = 0;
  #disposed = false;
  #refresh: GroupRefresh | undefined;
  #api: PartnerGroupApi;
  constructor(api: PartnerGroupApi) { this.#api = api; }
  get api(): PartnerGroupApi { return this.#api; }
  get state(): PartnerGroupViewState { return this.#state; }
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  #update(patch: Partial<PartnerGroupViewState>): void {
    if (this.#disposed) return; this.#state = { ...this.#state, ...patch }; for (const listener of this.#listeners) listener();
  }
  setActive(active: boolean, connection = this.#api): void {
    if (connection.ownerKey !== this.#api.ownerKey) throw new Error("The group owner changed.");
    this.#abort?.abort(); this.#abort = undefined; this.#epoch++;
    if (!active || this.#disposed || connection.connectionSignal?.aborted) {
      this.#update({ status: "offline", refreshing: false, busy: false }); return;
    }
    // Keep the selected group and its pending picker for this authority, but
    // retire every callback that was bound to the previous connection.
    const reconnected = connection !== this.#api;
    this.#api = connection;
    const abort = this.#abort = new AbortController(), epoch = this.#epoch;
    this.#update({ status: !reconnected && this.#state.catalog ? "ready" : "loading", refreshing: true, busy: false,
      ...(this.#state.unsupported ? { unsupported: false, error: undefined } : {}) });
    void this.#observe(epoch, abort.signal, reconnected);
  }
  #current(epoch: number, signal: AbortSignal): boolean { return !this.#disposed && epoch === this.#epoch && !signal.aborted; }
  async #observe(epoch: number, signal: AbortSignal, refreshDetail: boolean): Promise<void> {
    try {
      while (this.#current(epoch, signal)) {
        await this.#refreshCurrent(epoch, signal, refreshDetail, false);
        refreshDetail = false;
        if (!this.#current(epoch, signal)) return;
        await groupRefreshDelay(signal);
      }
    } catch (error) { if (this.#current(epoch, signal)) this.#update({ status: "error", refreshing: false, error: errorText(error) }); }
  }
  async refresh(): Promise<void> {
    if (!this.#abort && this.#state.status === "error") {
      this.setActive(true);
      await this.#refresh?.promise;
      return;
    }
    const signal = this.#abort?.signal; if (!signal || signal.aborted) return;
    this.#catalogReadEpoch++; this.#readEpoch++;
    await this.#refreshCurrent(this.#epoch, signal, true, true);
  }
  #refreshCurrent(epoch: number, signal: AbortSignal, forceDetail: boolean, afterCurrent: boolean): Promise<void> {
    const pending = this.#refresh;
    if (pending?.epoch === epoch) {
      pending.forceDetail ||= forceDetail;
      pending.again ||= afterCurrent;
      return pending.promise;
    }
    const refresh: GroupRefresh = { epoch, promise: Promise.resolve(), again: false, forceDetail };
    this.#refresh = refresh;
    this.#update({ refreshing: true });
    refresh.promise = (async () => {
      try {
        do {
          refresh.again = false;
          const catalogRead = this.#catalogReadEpoch;
          const previousSequence = this.#state.catalog?.changeSequence;
          const catalog = await boundedGroupRead(signal, current => this.api.list(current));
          if (!this.#current(epoch, signal)) return;
          if (catalogRead !== this.#catalogReadEpoch) { refresh.again = true; continue; }
          if (catalog.changeSequence < (previousSequence ?? 0n)
            || catalog.changeSequence < (this.#state.detail?.changeSequence ?? 0n)) continue;
          this.#update({ catalog, status: "ready", error: undefined });
          let needsDetail = refresh.forceDetail || previousSequence !== catalog.changeSequence
            || this.#state.detail?.changeSequence !== undefined && this.#state.detail.changeSequence < catalog.changeSequence;
          refresh.forceDetail = false;
          while (this.#current(epoch, signal)) {
            const selectedId = this.#state.selectedId;
            if (!selectedId) break;
            const listed = catalog.groups.find(group => group.id === selectedId);
            if (!listed) { this.select(undefined); break; }
            const displayed = this.#state.detail?.detail?.group;
            if (!needsDetail && displayed?.id === selectedId && listed.projectionDigest === displayed.projectionDigest) break;
            await this.#detail(selectedId, signal);
            if (!this.#current(epoch, signal)) return;
            if (this.#state.selectedId === selectedId && this.#state.detail?.detail?.group?.id === selectedId && !refresh.forceDetail) break;
            needsDetail = true; refresh.forceDetail = false;
          }
        } while (refresh.again && this.#current(epoch, signal));
      } catch (error) {
        if (!this.#current(epoch, signal)) return;
        if (!this.#stopPermanentRead(error)) this.#update({ status: "error", error: errorText(error) });
      } finally {
        if (this.#refresh === refresh) this.#refresh = undefined;
        if (this.#current(epoch, signal)) this.#update({ refreshing: false });
      }
    })();
    return refresh.promise;
  }
  #stopPermanentRead(error: unknown): boolean {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const message = errorText(error);
    // Some mobile transports retain only the Connect status prefix.
    const unsupported = code === 12 || (code === undefined && /^\[unimplemented\]/iu.test(message));
    if (!unsupported && !groupReadDenied(error)) return false;
    this.#abort?.abort();
    this.#abort = undefined;
    this.#update({ status: "error", unsupported, error: unsupported ? "Groups are unavailable on this node." : message,
      catalog: undefined, detail: undefined, refreshing: false, busy: false });
    return true;
  }
  select(id: string | undefined): void {
    // A group can be reopened on the same connection while its old page is
    // still pending. Retire only that visit's reads, leaving the list live.
    this.#selection.abort();
    this.#selection = new AbortController();
    // A terminal read failure stopped the directory too. Keep its retry action on Back.
    this.#readEpoch++; this.#update({ selectedId: id, detail: undefined, error: this.#abort ? undefined : this.#state.error });
    const signal = this.#abort?.signal;
    if (id && signal && !signal.aborted) void this.#refreshCurrent(this.#epoch, signal, true, false);
  }
  async #page(groupId: string, before: bigint | undefined, signal: AbortSignal): Promise<GetPartnerGroupResponse | undefined> {
    try { return await boundedGroupRead(signal, current => this.api.get(groupId, before, current)); }
    catch (error) {
      if (signal.aborted || this.#state.selectedId !== groupId) return;
      if (!this.#stopPermanentRead(error)) throw error;
    }
  }
  async #detail(groupId: string, connection: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([connection, this.#selection.signal]);
    const epoch = this.#epoch, read = ++this.#readEpoch, response = await this.#page(groupId, undefined, signal);
    if (!response || !this.#current(epoch, signal) || read !== this.#readEpoch || this.#state.selectedId !== groupId) return;
    if (this.#stale(response)) throw new Error("The group changed during refresh.");
    const previous = this.#state.detail?.detail, incoming = response.detail!;
    this.#update({ detail: { ...response, detail: mergeDetail(previous, incoming) } });
  }
  #stale(response: GetPartnerGroupResponse): boolean {
    const sequence = response.changeSequence;
    return sequence !== undefined && (sequence < (this.#state.catalog?.changeSequence ?? 0n)
      || sequence < (this.#state.detail?.changeSequence ?? 0n));
  }
  async older(): Promise<void> {
    const selectedId = this.#state.selectedId, previous = this.#state.detail, signal = this.#abort?.signal;
    const first = previous?.detail?.messages[0]; if (!selectedId || !first || !signal || signal.aborted || !previous.detail?.hasMoreBefore) return;
    const epoch = this.#epoch, current = AbortSignal.any([signal, this.#selection.signal]);
    await this.action(async () => {
      const response = await this.#page(selectedId, first.sequence, current);
      if (!response || !this.#current(epoch, current) || this.#state.selectedId !== selectedId || this.#stale(response)) return;
      const latest = this.#state.detail;
      if (latest?.detail) this.#update({ detail: { ...latest, detail: { ...latest.detail, messages: mergeMessages(response.detail!.messages, latest.detail.messages),
        plans: mergePlans(response.detail!.plans, latest.detail.plans), hasMoreBefore: response.detail!.hasMoreBefore } } });
    }, false);
  }
  markVisible(throughSequence: bigint): void {
    const id = this.#state.selectedId, signal = this.#abort?.signal;
    if (!id || !signal || signal.aborted || this.#state.status !== "ready" || throughSequence <= 0n) return;
    const previous = this.#readThrough.get(id);
    if (previous && !previous.pending?.aborted && throughSequence <= previous.sequence) return;
    const detail = this.#state.detail?.detail;
    if (detail?.group?.id !== id || !detail.messages.some(message => message.sequence === throughSequence)) return;
    const receipt = { sequence: throughSequence, pending: signal };
    this.#readThrough.set(id, receipt);
    void this.api.markRead(id, throughSequence, signal).then(() => {
      if (!signal.aborted && this.#readThrough.get(id) === receipt) this.#readThrough.set(id, { sequence: throughSequence });
    }, () => {
      if (this.#readThrough.get(id) === receipt) this.#readThrough.delete(id);
    });
  }
  async action<T>(run: (signal: AbortSignal) => Promise<T>, refresh = true, throwOnError = false): Promise<T | undefined> {
    const signal = this.#abort?.signal; if (this.#state.busy || !signal || signal.aborted || this.#state.status !== "ready") {
      if (throwOnError) throw new Error("The group action owner is unavailable."); return undefined;
    }
    const epoch = this.#epoch; this.#catalogReadEpoch++; this.#readEpoch++;
    this.#update({ busy: true, error: undefined });
    try { const result = await run(signal); if (!this.#current(epoch, signal)) { if (throwOnError) throw new Error("The group action owner changed."); return undefined; } if (refresh) await this.refresh(); return result; }
    catch (error) { if (this.#current(epoch, signal)) this.#update({ error: errorText(error) }); if (throwOnError) throw error; return undefined; }
    finally { if (this.#current(epoch, signal)) this.#update({ busy: false }); }
  }
  group(): PartnerGroupSummary | undefined { return this.#state.detail?.detail?.group; }
  dispose(): void { this.#disposed = true; this.#abort?.abort(); this.#listeners.clear(); }
}
function groupRefreshDelay(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, GROUP_REFRESH_INTERVAL_MS);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
async function boundedGroupRead<T>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const abort = new AbortController();
  const retire = () => abort.abort(signal.reason);
  signal.addEventListener("abort", retire, { once: true });
  const timer = setTimeout(() => abort.abort(new Error("The group read timed out. Refresh to retry.")), GROUP_READ_TIMEOUT_MS);
  let stop: (() => void) | undefined;
  const retired = new Promise<never>((_resolve, reject) => {
    stop = () => reject(abort.signal.reason);
    abort.signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const result = await Promise.race([read(abort.signal), retired]);
    signal.throwIfAborted(); abort.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer); signal.removeEventListener("abort", retire);
    if (stop) abort.signal.removeEventListener("abort", stop);
  }
}
function mergeMessages(left: PartnerGroupDetail["messages"], right: PartnerGroupDetail["messages"]) {
  return [...new Map([...left, ...right].map(message => [message.id, message])).values()].sort((a, b) => a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0);
}
function mergePlans(left: PartnerGroupPlan[], right: PartnerGroupPlan[]) { return [...new Map([...left, ...right].map(plan => [plan.id, plan])).values()]; }
function mergeDetail(previous: PartnerGroupDetail | undefined, incoming: PartnerGroupDetail): PartnerGroupDetail {
  if (!previous || previous.group?.id !== incoming.group?.id || !incoming.messages.length) return incoming;
  const last = previous.messages.at(-1), first = incoming.messages[0]!;
  if (last && last.sequence + 1n < first.sequence) return incoming;
  return { ...incoming, messages: mergeMessages(previous.messages, incoming.messages), plans: mergePlans(previous.plans, incoming.plans), hasMoreBefore: previous.hasMoreBefore };
}
function groupReadDenied(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  // Connect PermissionDenied / Unauthenticated, including adapters that only preserve the message.
  return code === 7 || code === 16 || /\b(permission|denied|permission_denied|unauthenticated)\b/iu.test(errorText(error));
}
function errorText(error: unknown): string { return error instanceof Error ? error.message : "The group action could not be confirmed. Refresh before retrying."; }
