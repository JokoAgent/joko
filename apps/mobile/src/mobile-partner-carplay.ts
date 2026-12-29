import { MobileCarPlayTasks } from "./mobile-carplay-tasks";
import type { CarPlayBinding } from "./mobile-carplay-native";
import { MobilePartnerVoiceAccessError, type MobilePartnerVoice, type MobilePartnerVoiceTransport, type VoicePartner } from "./mobile-partner-voice";

type PortResolver = (connected: () => boolean, signal: AbortSignal) => Promise<MobilePartnerVoiceTransport | undefined>;

/** One native scene and one paired scope share the phone's call controller. */
export class MobilePartnerCarPlay {
  connected = false;
  #closed = false;
  #foreground = false;
  #tasks?: MobileCarPlayTasks;
  #starting?: VoicePartner;
  #lastRender = "";
  #epoch = 0;
  #request?: AbortController;
  #port?: MobilePartnerVoiceTransport;
  #partners: readonly VoicePartner[] = [];
  #selected = "";
  #rosterReason = "connecting";
  #actionReason?: string;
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
      this.native.addListener("connection", event => { sceneRevision++; this.#connection(event.connected, event.active); }),
      this.native.addListener("protectedData", () => { if (this.connected) void this.refresh(); else void this.native.prepareConnectionCredentials().catch(() => false); }),
      this.native.addListener("command", event => {
        if (this.#foreground && event.scope === this.#scope) void this.#command(event.action).catch(() => this.#render());
      }));
    this.#unsubscribe = this.voice.subscribe(() => {
      if (this.voice.active || !this.voice.state.partner?.carPlay && this.voice.state.phase === "connecting") this.#tasks?.stop();
      void this.#render();
    });
    await this.native.markReady();
    await this.native.prepareConnectionCredentials().catch(() => false);
    const revision = sceneRevision;
    const scene = await this.native.getConnection();
    if (!this.#closed && sceneRevision === revision) this.#connection(scene.connected, scene.active);
  }
  #connection(connected: boolean, active: boolean) {
    const foreground = connected && active;
    if (this.#closed || this.connected === connected && this.#foreground === foreground) return;
    this.connected = connected;
    this.#foreground = foreground;
    void this.voice.lifecycle(this.phoneActive(), connected).catch(() => {});
    if (foreground) void this.refresh();
    else {
      if (this.voice.state.partner?.carPlay && this.#port?.ownerKey === this.voice.ownerKey) this.voice.clear();
      this.#release();
    }
  }
  #stopTasks() {
    this.#tasks?.close();
    this.#tasks = undefined;
    if (this.#starting && this.#starting === this.voice.state.partner && !this.voice.active) this.voice.clear();
    this.#starting = undefined;
    this.#lastRender = "";
  }
  #release() {
    ++this.#epoch;
    this.#stopTasks();
    this.#request?.abort(); this.#request = undefined;
    const scope = this.#scope;
    this.#scope = ""; this.#partners = []; this.#port = undefined; this.#selected = "";
    if (scope) void this.native.detach(scope).catch(() => {});
  }
  async refresh() {
    if (!this.#foreground || this.#closed) return;
    this.#stopTasks();
    this.#request?.abort();
    const epoch = ++this.#epoch, request = new AbortController();
    this.#request = request;
    const current = () => this.#epoch === epoch && !request.signal.aborted && this.connected && !this.#closed;
    this.#actionReason = undefined;
    this.#rosterReason = "connecting";
    try {
      // Attach before awaiting the Keychain so an unpaired or locked cold launch can give a reason and accept Retry.
      if (!this.#scope) { this.#scope = this.id + "/" + epoch; await this.native.attach(this.#scope); }
      if (!current()) return;
      const unlocked = await this.native.prepareConnectionCredentials();
      if (!current()) return;
      if (!unlocked) {
        this.#rosterReason = "unlock"; this.#partners = []; this.#selected = ""; this.#port = undefined;
        await this.#render(); return;
      }
      const port = await this.resolve(() => this.connected, request.signal);
      if (!current()) return;
      if (this.#port?.ownerKey !== port?.ownerKey) {
        if (this.#port && this.voice.ownerKey === this.#port.ownerKey) this.voice.clear();
        this.#selected = ""; this.#partners = [];
        this.#scope = this.id + "/" + epoch + "/paired"; await this.native.attach(this.#scope);
        if (!current()) return;
      }
      this.#port = port;
      if (!port) { this.#rosterReason = "signIn"; await this.#render(); return; }
      this.#tasks = new MobileCarPlayTasks(port, this.native, this.#scope, epoch, async reason => {
        if (!current()) return;
        this.#actionReason = reason;
        await this.#render();
      }, task => {
        const partner = this.voice.state.partner;
        if (current() && partner?.sessionId === task.sessionId && partner.generation === task.sessionGeneration
          && partner.carPlay && (task.phoneOnly || partner.carPlay.recentTask && task.listenOnly)
          && this.voice.ownerKey === port.ownerKey) {
          this.#actionReason = task.phoneOnly ? "phoneOnly" : "unavailableTask";
          this.voice.clear();
        }
      }, () => this.#busy() || this.#starting !== undefined);
      void this.#tasks.watch(request.signal);
      const partners = await port.list(request.signal);
      if (!current()) return;
      const saved = this.#selected || await this.selection?.read(port.ownerKey).catch(() => undefined);
      if (!current()) return;
      port.assertCurrent();
      this.#partners = partners;
      const selected = partners.find(row => row.id === this.voice.state.partner?.id && port.ownerKey === this.voice.ownerKey)
        ?? partners.find(row => row.id === saved) ?? partners[0];
      this.#selected = selected?.id ?? "";
      if (selected && !this.#busy() && !this.#starting && !this.#tasks?.phase) {
        await this.voice.prepare(port, { ...selected, carPlay: { recentTask: false, voicePartnerId: selected.id } }, true);
      }
      if (!current()) return;
      this.#rosterReason = selected ? "" : "noCompanions";
    } catch (error) {
      if (!current()) return;
      this.#partners = []; this.#selected = "";
      this.#rosterReason = error instanceof MobilePartnerVoiceAccessError ? error.reason : "connectionFailed";
      if (error instanceof MobilePartnerVoiceAccessError) {
        this.#actionReason = undefined;
        const owner = this.#port?.ownerKey;
        this.#stopTasks(); request.abort(); this.#port = undefined;
        if (owner && this.voice.ownerKey === owner) this.voice.clear();
        await this.#render();
      }
    }
    if (current()) await this.#render();
  }
  #busy() {
    return this.voice.active || this.voice.state.phase === "connecting" && !this.voice.state.partner?.carPlay;
  }
  async #command(action: string) {
    if (action === "refresh" || action.startsWith("refreshRecent:")) {
      if (!this.voice.active && !this.#starting && !this.#tasks?.phase) await this.refresh();
      return;
    }
    const port = this.#port;
    if (!port) return;
    if (action.startsWith("readFinished:")) {
      if (this.#tasks?.stop(action.slice("readFinished:".length))) await this.#render();
      return;
    }
    if (action === "cancel" && this.#tasks?.stop()) { await this.#render(); return; }
    port.assertCurrent();
    if (action === "cancel" || action === "toggleMute") {
      if (this.voice.ownerKey !== port.ownerKey) return;
      if (action === "toggleMute") await this.voice.mute();
      else {
        this.#starting = undefined;
        await this.voice.end();
        if (this.#port === port) await this.refresh();
      }
      return;
    }
    if (this.#busy() || this.#starting || this.#tasks?.phase) return;
    if (action.startsWith("read:")) return this.#tasks?.read(action.slice(5));
    const selecting = action.startsWith("select:");
    const taskId = action.startsWith("resume:") ? action.slice(7) : undefined;
    const task = taskId ? this.#tasks?.task(taskId, false) : undefined;
    if (taskId !== undefined && !task) {
      this.#actionReason = this.#tasks?.rejection(taskId) ?? "unavailableTask";
      await this.#render(); return;
    }
    const partner = this.#partners.find(row => row.id === (selecting ? action.slice(7) : this.#selected));
    if (!partner || (!selecting && !task && action !== "start")) return;
    const target: VoicePartner = {
      ...partner, carPlay: { recentTask: !!task, voicePartnerId: partner.id },
      ...(task && { id: "call-" + taskId, name: task.title, sessionId: task.sessionId, generation: task.sessionGeneration }),
    };
    this.#starting = target;
    this.#selected = partner.id;
    this.#actionReason = undefined;
    try {
      if (!selecting && !await this.native.microphoneGranted()) {
        if (this.#starting === target) this.#actionReason = "microphone";
        return;
      }
      if (!this.#foreground || this.#port !== port || this.#starting !== target || this.#busy()) return;
      if (taskId && !this.#tasks?.task(taskId, false)) { this.#actionReason = this.#tasks?.rejection(taskId) ?? "unavailableTask"; return; }
      port.assertCurrent();
      await this.voice.prepare(port, target, true);
      if (!this.#foreground || this.#port !== port || this.#starting !== target || this.voice.state.partner !== target) return;
      if (selecting) {
        try { await this.selection?.save(port.ownerKey, partner.id); }
        catch { if (this.#starting === target) this.#actionReason = "saveFailed"; }
      } else {
        if (taskId && !this.#tasks?.task(taskId, false)) { this.#actionReason = this.#tasks?.rejection(taskId) ?? "unavailableTask"; return; }
        if (!this.voice.state.selection) { this.#actionReason = "configureVoice"; return; }
        await this.voice.start(true);
      }
    } catch (error) {
      if (this.#starting === target) this.#actionReason = error instanceof MobilePartnerVoiceAccessError
        ? error.reason : task ? "unavailableTask" : "voiceFailed";
    } finally {
      if (this.#starting === target) { this.#starting = undefined; await this.#render(); }
    }
  }
  async #render() {
    const scope = this.#scope; if (!scope || !this.#foreground || this.#closed) return;
    const state = this.voice.state;
    const own = this.#port !== undefined && this.#port.ownerKey === this.voice.ownerKey;
    const active = own && this.voice.active;
    const reading = this.#tasks?.phase;
    const partner = active ? state.partner : undefined;
    const selected = partner?.id ?? this.#selected;
    const partners = partner && !this.#partners.some(row => row.id === partner.id) ? [...this.#partners, partner] : this.#partners;
    let reason = active || reading ? "" : this.#actionReason ?? this.#rosterReason;
    if (!active && !reading && !reason && (!own && state.phase !== "ended" || !state.selection)) reason = state.phase === "error" ? "voiceFailed" : "configureVoice";
    if (!reading && !reason && state.phase === "error" && state.partner?.id === this.#selected) reason = /permission/i.test(state.error ?? "") ? "microphone" : "voiceFailed";
    const phase = reading ?? (reason ? "unavailable" : state.phase === "speaking" || state.phase === "listening" ? state.phase :
      state.phase === "connecting" || state.phase === "reconnecting" ? "processing" : "ready");
    const rows = partners.map(row => ({ id: row.id, name: row.name, hostOnline: row.hostOnline === false ? "0" : "1",
      ...(row.hostName ? { hostName: row.hostName } : {}) }));
    const muted = own && state.muted && !reading;
    const signature = JSON.stringify([scope, rows, selected, reason, phase, muted]);
    if (signature === this.#lastRender) return;
    this.#lastRender = signature;
    const renderVersion = ++this.#renderVersion;
    try {
      await this.native.configure(scope, rows, selected, reason);
      if (scope !== this.#scope || !this.#foreground || this.#renderVersion !== renderVersion) return;
      await Promise.all([this.native.update(scope, phase), this.native.setMuted(scope, muted)]);
    } catch {
      if (renderVersion === this.#renderVersion) this.#lastRender = "";
    }
  }
  dispose() {
    this.#closed = true; this.connected = false; this.#foreground = false;
    if (this.voice.state.partner?.carPlay && this.#port?.ownerKey === this.voice.ownerKey) this.voice.clear();
    this.#release();
    this.#unsubscribe?.();
    for (const listener of this.#subscriptions.splice(0)) listener.remove();
  }
}
