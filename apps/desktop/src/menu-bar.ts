import { MENU_BAR_MESSAGES, buildMenubarView, mapMenubarSourceLists,
  type DesktopMenubarAction, type DesktopMenubarSnapshot, type MenubarSettings, type MenubarState,
  type MenubarHelperMessage, type MenubarView, type SetupDesktopMenubarSetting } from "@joko/contracts";
import { parseMenubarSettingsPatch, parseMenubarSnapshot } from "./native-task-status-contract.js";
import type { MenuBarSettingsStore } from "./menu-bar-settings-store.js";
export { createMenuBarSettingsStore, type MenuBarSettingsStore } from "./menu-bar-settings-store.js";
import { MenuBarNativeHost, type MenuBarNativeHostOptions } from "./menu-bar-native-host.js";
import type { IpcMainInvokeEvent } from "electron";
import { DESKTOP_CHANNELS } from "./channels.js";

export function registerMenuBarIpc(options: {
  readonly ipc: { handle(channel: string, handler: (event: IpcMainInvokeEvent, ...parameters: unknown[]) => unknown): void };
  readonly menuBar: DesktopMenuBar;
  readonly assertSource: (event: IpcMainInvokeEvent) => void;
  readonly assertDocument: (event: IpcMainInvokeEvent, occurrence: unknown) => void;
}): void {
  options.ipc.handle(DESKTOP_CHANNELS.menuBarGet, (event, ...parameters) => {
    options.assertSource(event);
    if (parameters.length !== 0) throw new TypeError("Invalid menu bar state request.");
    return options.menuBar.state();
  });
  options.ipc.handle(DESKTOP_CHANNELS.menuBarSetEnabled, (event, ...parameters) => {
    options.assertSource(event);
    if (parameters.length !== 1 || typeof parameters[0] !== "boolean") throw new TypeError("Invalid menu bar toggle.");
    return options.menuBar.setEnabled(parameters[0]);
  });
  options.ipc.handle(DESKTOP_CHANNELS.menuBarPublish, (event, ...parameters) => {
    options.assertDocument(event, parameters[0]);
    if (parameters.length !== 2) throw new TypeError("Menu bar publication requires the current document and presentation.");
    options.menuBar.publish(parameters[1]);
  });
}

interface DesktopMenuBarOptions {
    available: boolean;
    store: MenuBarSettingsStore;
    onSettings: (settings: MenubarSettings) => void;
    onAction: (action: DesktopMenubarAction) => void;
    onOpenApp: () => void;
    onError: (error: unknown) => void;
    createTray?: (deliver: (message: MenubarHelperMessage) => void, failure: (message: string) => void) => Pick<MenuBarNativeHost, "stop" | "publish">;
}

/** Device-local settings and a replaceable, authenticated presentation owner. */
export class DesktopMenuBar {
  readonly #options: DesktopMenuBarOptions;
  readonly #host: Pick<MenuBarNativeHost, "stop" | "publish">;
  #snapshot: DesktopMenubarSnapshot | undefined;
  #low: boolean | undefined;
  #disposed = false;
  readonly #suspensions = new Set<string>();
  #locale = "en";
  #failedSettingsPatch: unknown;
  #helperFailed = false;

  constructor(options: DesktopMenuBarOptions & Omit<MenuBarNativeHostOptions, "onStarted" | "onRestarting" | "onFailure" | "onMessage">) {
    this.#options = options;
    const accept = (message: MenubarHelperMessage) => this.#message(message);
    const fail = (message: string) => { this.#helperFailed = true; options.onError(new Error(message)); options.onSettings(options.store.get()); };
    this.#host = options.createTray ? options.createTray(accept, fail) : new MenuBarNativeHost({
      resolveHelper: options.resolveHelper,
      ...(options.spawnProcess ? { spawnProcess: options.spawnProcess } : {}),
      onStarted: () => { this.#helperFailed = false; options.onSettings(options.store.get()); },
      onRestarting: () => undefined,
      onFailure: fail,
      onMessage: accept
    });
  }

  async initialize(): Promise<void> { await this.#options.store.initialize(); this.#renderGate(); }
  async readSetup(owner: string) {
    return this.#options.available && !this.#disposed ? this.#options.store.readSetup?.(owner, this.#snapshot?.sourcePreferenceAliases ?? []) : undefined;
  }
  async applySetup(scope: readonly string[], value: SetupDesktopMenubarSetting, check: () => void) {
    const fence = () => {
      check();
      if (!this.#options.available || this.#disposed) throw new Error("The original native menu bar is unavailable.");
    };
    fence();
    const result = await this.#options.store.applySetup?.(scope, value, fence);
    if (!result) throw new Error("The menu bar cannot apply setup settings.");
    fence();
    if (result.changed) await this.#settingsChanged(this.#options.store.get());
    return { appliedFields: result.appliedFields, retainedFields: result.retainedFields };
  }
  state(): MenubarState {
    const settings = this.#options.store.get();
    return { available: this.#options.available, enabled: settings.enabled, settings, ...(this.#helperFailed ? { error: "helper" as const } : {}) };
  }
  async setEnabled(enabled: boolean): Promise<MenubarState> {
    if (!this.#options.available || this.#disposed) throw new Error(this.#options.createTray
      ? "The system tray monitor is unavailable." : "The menu bar requires macOS 14 or later and its installed helper.");
    if (enabled && this.#helperFailed) {
      await this.#host.stop();
      if (this.#options.createTray) this.#helperFailed = false;
    }
    await this.#commit({ enabled });
    return this.state();
  }
  publish(input: unknown): void {
    if (this.#disposed || this.#suspensions.size > 0 || !this.#options.available || this.#options.createTray && this.#helperFailed) return;
    const snapshot = parseMenubarSnapshot(input);
    if (!this.state().enabled) return;
    const current = mapMenubarSourceLists(this.#options.store.get(), snapshot.sourcePreferenceAliases ?? [], "local");
    if (JSON.stringify(snapshot.view.settings) !== JSON.stringify(current)) {
      this.#options.onSettings(this.#options.store.get());
      return;
    }
    if (this.#snapshot?.ownerId === snapshot.ownerId && BigInt(snapshot.revision) <= BigInt(this.#snapshot.revision)) return;
    if (this.#snapshot?.ownerId !== snapshot.ownerId) this.#low = undefined;
    this.#snapshot = snapshot;
    this.#locale = snapshot.view.locale;
    const metered = snapshot.view.sources.filter(source => source.kind !== "payg" && source.fill !== null);
    const low = snapshot.view.gate === undefined ? metered.length > 0 && metered.every(source => !source.reserve && source.fill! <= 0.15) : undefined;
    if (low === true && this.#low === false && snapshot.view.settings.lowAlert) this.#options.onAction({ type: "low-alert" });
    this.#low = low;
    this.#host.publish(this.#withSettingsError(snapshot.view));
  }
  clear(): void {
    this.#snapshot = undefined;
    this.#low = undefined;
    this.#renderGate();
  }
  async suspend(reason = "system"): Promise<void> { this.#suspensions.add(reason); this.#snapshot = undefined; this.#low = undefined; await this.#host.stop(); }
  resume(reason = "system"): void {
    if (this.#disposed) return;
    this.#suspensions.delete(reason);
    if (this.#suspensions.size > 0) return;
    this.#renderGate(); this.#options.onAction({ type: "refresh" });
  }
  async dispose(): Promise<void> { this.#disposed = true; this.#snapshot = undefined; await this.#host.stop(); }

  async #commit(patch: unknown): Promise<void> {
    const settings = await this.#options.store.patch(patch);
    await this.#settingsChanged(settings);
  }
  async #settingsChanged(settings: MenubarSettings): Promise<void> {
    if (this.#disposed) return;
    this.#failedSettingsPatch = undefined;
    this.clear();
    this.#options.onSettings(settings);
    if (!settings.enabled) await this.#host.stop();
  }
  #renderGate(): void {
    if (this.#disposed || this.#suspensions.size > 0 || !this.#options.available || !this.state().enabled) return;
    const strings = MENU_BAR_MESSAGES[this.#locale.startsWith("zh") ? "zh-CN" : "en"];
    const view: MenubarView = buildMenubarView({
      nowMs: Date.now(), locale: this.#locale, moneySymbol: "", settings: this.#options.store.get(),
      sources: [], tasks: [], updatedAtMs: null, gate: "connection",
      usage: { days: [], scopes: { local: { daily: [], models: { "7": [], "30": [], "90": [] }, devices: [] },
        all: { daily: [], models: { "7": [], "30": [], "90": [] }, devices: [] } } },
      harnessLogos: { first: "joko:mark", second: "joko:mark", other: "joko:mark" },
      uiStrings: Object.fromEntries(Object.entries(strings).filter(([key]) => key.startsWith("ui.")).map(([key, value]) => [key.slice(3), value])),
      t: (key, values) => (strings[key] ?? key).replace(/\{\{(\w+)\}\}/gu, (_, key: string) => String(values?.[key] ?? ""))
    });
    this.#host.publish(this.#withSettingsError(view));
  }
  #withSettingsError(view: MenubarView): MenubarView {
    if (this.#failedSettingsPatch === undefined) return view;
    return { ...view, strings: { ...view.strings, settingsError: this.#locale.startsWith("zh")
      ? "无法保存设置。已保留原设置，请重试。" : "Could not save settings. Your previous settings are retained. Retry to apply this change.",
      retrySettings: this.#locale.startsWith("zh") ? "重试" : "Retry" } };
  }
  #saveFromHelper(patch: unknown): void {
    const confirmed = mapMenubarSourceLists(parseMenubarSettingsPatch(patch), this.#snapshot?.sourcePreferenceAliases ?? [], "preference");
    void this.#commit(confirmed).catch(error => {
      if (this.#disposed) return;
      this.#failedSettingsPatch = confirmed;
      this.#options.onError(error);
      if (this.#snapshot) this.#host.publish(this.#withSettingsError(this.#snapshot.view));
      else this.#renderGate();
    });
  }
  #message(message: MenubarHelperMessage): void {
    if (this.#disposed || this.#suspensions.size > 0 || !this.state().enabled) return;
    if (message.type === "settings") { this.#saveFromHelper(message.patch); return; }
    if (message.type === "retry-settings") { if (this.#failedSettingsPatch !== undefined) this.#saveFromHelper(this.#failedSettingsPatch); return; }
    if (message.type === "open-app") { this.#options.onOpenApp(); return; }
    if (message.type === "refresh" || message.type === "panel" && message.open) { this.#options.onAction({ type: "refresh" }); return; }
    const snapshot = this.#snapshot;
    if (!snapshot || snapshot.view.gate) return;
    if (message.type === "open-session" && (snapshot.view.tasks.some(task => task.sessionId === message.sessionId)
      || snapshot.view.activities?.some(activity => activity.sessionId === message.sessionId))) {
      this.#options.onOpenApp(); this.#options.onAction({ type: "open-session", id: message.sessionId });
    } else if (message.type === "open-provider-settings" || message.type === "open-devices") {
      this.#options.onOpenApp(); this.#options.onAction({ type: message.type });
    } else if (message.type === "detail-action") {
      const action = snapshot.view.details[message.sourceId]?.action;
      if (action?.kind === "new-task" && message.actionId === action.providerId) { this.#options.onOpenApp(); this.#options.onAction({ type: "new-task", id: action.providerId }); }
      else if (action?.kind === "open-settings") { this.#options.onOpenApp(); this.#options.onAction({ type: "open-provider-settings" }); }
      else if (action?.kind === "open-app") this.#options.onOpenApp();
    }
  }
}
