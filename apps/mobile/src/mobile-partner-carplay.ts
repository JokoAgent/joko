import type { DesktopVoiceCallRecord } from "@joko/contracts";
import type { CarPlayBinding, CarPlayCaptions } from "./mobile-carplay-native";
import { MobilePartnerVoiceAccessError, type MobilePartnerVoice, type MobilePartnerVoiceTransport, type VoicePartner } from "./mobile-partner-voice";

type PortResolver = (connected: () => boolean, signal: AbortSignal) => Promise<MobilePartnerVoiceTransport | undefined>;

export function carPlayCaptions(call?: DesktopVoiceCallRecord): CarPlayCaptions {
  const items: CarPlayCaptions["items"] = [];
  let liveDraft = "";
  const handoffs = new Map(call?.handoffs.map(item => [item.inputId, item]));
  for (const turn of call?.turns ?? []) {
    if (turn.role === "user" && !turn.complete) { liveDraft = turn.text.trim(); continue; }
    const handoff = handoffs.get(turn.id);
    handoffs.delete(turn.id);
    const text = turn.text.trim() || handoff?.text.trim();
    if (!text && !handoff) continue;
    const date = new Date(Number(turn.createdAtMs));
    const time = turn.createdAtMs > 0n && Number.isFinite(date.getTime())
      ? String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0") : undefined;
    items.push({ id: turn.id, kind: turn.role, text: text ?? "", time, handoffState: handoff?.state,
      failed: turn.role === "user" && turn.failed && !handoff ? "1" : undefined });
  }
  for (const item of handoffs.values()) {
    if (item.text.trim()) items.push({ id: item.id, kind: "task", text: item.text.trim(), handoffState: item.state });
  }
  return { liveDraft, items: items.slice(-24).reverse() };
}

/** One native scene and one paired scope share the phone's call controller. */
export class MobilePartnerCarPlay {
  connected = false;
  #closed = false;
  #epoch = 0;
  #request?: AbortController;
  #port?: MobilePartnerVoiceTransport;
  #partners: readonly VoicePartner[] = [];
  #selected = "";
  #reason = "connecting";
  #scope = "";
  #renderVersion = 0;
  #subscriptions: { remove(): void }[] = [];
  #unsubscribe?: () => void;
  constructor(private readonly native: CarPlayBinding, private readonly voice: MobilePartnerVoice,
    private readonly resolve: PortResolver, private readonly phoneActive: () => boolean, private readonly id: string,
    private readonly selection?: { read(owner: string): Promise<string | null>; save(owner: string, partner: string): Promise<void> }) {}

  async mount() {
    let sceneRevision = 0;
    this.#subscriptions.push(
      this.native.addListener("connection", event => { sceneRevision++; this.#connection(event.connected); }),
      this.native.addListener("protectedData", () => { if (this.connected) void this.refresh(); else void this.native.prepareConnectionCredentials().catch(() => false); }),
      this.native.addListener("command", event => {
        if (this.connected && event.scope === this.#scope) void this.#command(event.action).catch(() => this.#render());
      }));
    this.#unsubscribe = this.voice.subscribe(() => { void this.#render(); });
    await this.native.markReady();
    await this.native.prepareConnectionCredentials().catch(() => false);
    const revision = sceneRevision;
    const scene = await this.native.getConnection();
    if (!this.#closed && sceneRevision === revision) this.#connection(scene.connected);
  }
  #connection(connected: boolean) {
    if (this.#closed || this.connected === connected) return;
    this.connected = connected;
    void this.voice.lifecycle(this.phoneActive(), connected).catch(() => {});
    if (connected) void this.refresh(); else this.#release();
  }
  #release() {
    ++this.#epoch;
    this.#request?.abort(); this.#request = undefined;
    const scope = this.#scope;
    this.#scope = ""; this.#partners = []; this.#port = undefined; this.#selected = "";
    if (scope) void this.native.detach(scope).catch(() => {});
  }
  async refresh() {
    if (!this.connected || this.#closed) return;
    this.#request?.abort();
    const epoch = ++this.#epoch, request = new AbortController();
    this.#request = request;
    const current = () => this.#epoch === epoch && !request.signal.aborted && this.connected && !this.#closed;
    this.#reason = "connecting";
    try {
      // Attach before awaiting the Keychain so an unpaired or locked cold launch can give a reason and accept Retry.
      if (!this.#scope) { this.#scope = this.id + "/" + epoch; await this.native.attach(this.#scope); }
      if (!current()) return;
      const unlocked = await this.native.prepareConnectionCredentials();
      if (!current()) return;
      if (!unlocked) { this.#reason = "unlock"; this.#partners = []; this.#selected = ""; await this.#render(); return; }
      const port = await this.resolve(() => this.connected, request.signal);
      if (!current()) return;
      if (this.#port?.ownerKey !== port?.ownerKey) {
        if (this.#port && this.voice.ownerKey === this.#port.ownerKey) this.voice.clear();
        this.#selected = ""; this.#partners = [];
        this.#scope = this.id + "/" + epoch + "/paired"; await this.native.attach(this.#scope);
        if (!current()) return;
      }
      this.#port = port;
      if (!port) { this.#reason = "signIn"; await this.#render(); return; }
      const partners = await port.list(request.signal);
      if (!current()) return;
      const saved = this.#selected || await this.selection?.read(port.ownerKey).catch(() => undefined);
      if (!current()) return;
      port.assertCurrent();
      this.#partners = partners;
      const selected = partners.find(row => row.id === this.voice.state.partner?.id && port.ownerKey === this.voice.ownerKey)
        ?? partners.find(row => row.id === saved) ?? partners[0];
      this.#selected = selected?.id ?? "";
      if (selected && !this.voice.active) await this.voice.prepare(port, selected, true);
      if (!current()) return;
      this.#reason = selected ? "" : "noCompanions";
    } catch (error) {
      if (!current()) return;
      this.#partners = []; this.#selected = "";
      this.#reason = error instanceof MobilePartnerVoiceAccessError ? error.reason : "connectionFailed";
      if (error instanceof MobilePartnerVoiceAccessError) {
        const owner = this.#port?.ownerKey;
        this.#port = undefined;
        if (owner && this.voice.ownerKey === owner) this.voice.clear();
      }
    }
    if (current()) await this.#render();
  }
  async #command(action: string) {
    if (action === "refresh") { await this.refresh(); return; }
    const port = this.#port;
    if (!port) return;
    port.assertCurrent();
    if (action === "cancel" || action === "toggleMute") {
      if (this.voice.ownerKey !== port.ownerKey) return;
      if (action === "toggleMute") await this.voice.mute();
      else { await this.voice.end(); await this.refresh(); }
      return;
    }
    if (this.voice.active) return;
    const selecting = action.startsWith("select:");
    const partner = this.#partners.find(row => row.id === (selecting ? action.slice(7) : this.#selected));
    if (!partner || (!selecting && action !== "start")) return;
    this.#selected = partner.id;
    await this.voice.prepare(port, partner, true);
    if (!this.connected || this.#port !== port || this.#selected !== partner.id) return;
    if (selecting) {
      try { await this.selection?.save(port.ownerKey, partner.id); }
      catch { this.#reason = "saveFailed"; await this.#render(); return; }
    }
    if (!selecting && this.voice.state.selection) await this.voice.start(true);
    await this.#render();
  }
  async #render() {
    const scope = this.#scope; if (!scope || !this.connected || this.#closed) return;
    const renderVersion = ++this.#renderVersion;
    const state = this.voice.state;
    const own = this.#port !== undefined && this.#port.ownerKey === this.voice.ownerKey;
    const active = own && this.voice.active;
    const partner = active ? state.partner : undefined;
    const selected = partner?.id ?? this.#selected;
    const partners = partner && !this.#partners.some(row => row.id === partner.id) ? [...this.#partners, partner] : this.#partners;
    let reason = active ? "" : this.#reason;
    if (!active && !reason && (!own && state.phase !== "ended" || !state.selection)) reason = state.phase === "error" ? "voiceFailed" : "configureVoice";
    if (state.phase === "error" && state.partner?.id === this.#selected) reason = /permission/i.test(state.error ?? "") ? "microphone" : "voiceFailed";
    const phase = reason ? "unavailable" : state.phase === "speaking" || state.phase === "listening" ? state.phase :
      state.phase === "connecting" || state.phase === "reconnecting" ? "processing" : "ready";
    try {
      await this.native.configure(scope, partners.map(row => ({ id: row.id, name: row.name, hostOnline: "1" })), selected, reason);
      if (scope !== this.#scope || !this.connected || this.#renderVersion !== renderVersion) return;
      await Promise.all([this.native.update(scope, phase), this.native.setMuted(scope, own && state.muted),
        this.native.setTranscript(scope, carPlayCaptions(active ? state.call : undefined))]);
    } catch { /* iOS may disconnect the scene before Expo delivers the connection event. */ }
  }
  dispose() {
    this.#closed = true; this.connected = false; this.#release();
    this.#unsubscribe?.();
    for (const listener of this.#subscriptions.splice(0)) listener.remove();
  }
}
