export const EXTENSION_VIEW_LIFECYCLE_ASSET = "__joko_extension_view__.js";
export function hostViewLifecycleScript(surfaceId: string, hostSettings: boolean, visibility: boolean, appearance: boolean) {
  return lifecycleScript(false, hostSettings, { surfaceId, visibility, appearance });
}

function lifecycleScript(mobileSettings: boolean, hostSettings = false,
  host?: { surfaceId: string; visibility: boolean; appearance: boolean }): Buffer {
  return Buffer.from(String.raw`(() => {
  "use strict";
  const guards = new Set();
  const forms = new Map();
  const settings = new Map();
  const unavailable = () => ({ ok: false, errorCode: "UNAVAILABLE" });
  const cancelled = () => ({ ok: true, outcome: "cancel" });
  let pending = false;
  const request = (type, command) => new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = result => { clearTimeout(timer); port1.close(); resolve(result); };
    const timer = setTimeout(() => finish(unavailable()), 15000);
    port1.onmessage = event => finish(event.data);
    try { parent.postMessage({ type, version: 1,
      surfaceId: ${JSON.stringify(host?.surfaceId)}, command }, "*", [port2]); }
    catch { finish({ ok: false, errorCode: "INVALID_REQUEST" }); }
  });
  Object.defineProperty(window, "jokoView", { value: Object.freeze({
    ...(${!!host?.visibility} ? { visibility: (command = {}) => request("joko:host-visibility", command) } : {}),
    ...(${!!host?.appearance} ? { appearance: (command = {}) => request("joko:host-appearance", command) } : {}),
    ...(${hostSettings} ? { settings(command = { operation: "get" }) {
      if (settings.size >= 8) return Promise.resolve({ ok: false, errorCode: "BUSY" });
      const id = "settings_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join("");
      return new Promise(resolve => {
        const timer = setTimeout(() => settings.get(id)?.(unavailable()), 30000);
        settings.set(id, result => { settings.delete(id); clearTimeout(timer); resolve(result); });
        try { window.parent.postMessage({ type: "joko:extension-host-settings", version: 1, id, command }, "*"); }
        catch { settings.get(id)({ ok: false, errorCode: "INVALID_REQUEST" }); }
      });
    } } : {}),
    form(spec) {
      if (${mobileSettings}) return Promise.resolve({ ok: false, errorCode: "UNAVAILABLE" });
      if (forms.size >= 8) return Promise.resolve({ ok: false, errorCode: "BUSY" });
      const id = "form_" + Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join("");
      return new Promise(resolve => {
        const timer = setTimeout(() => { forms.delete(id); resolve(cancelled()); }, 610000);
        forms.set(id, result => { forms.delete(id); clearTimeout(timer); resolve(result); });
        try { window.parent.postMessage({ type: "joko:extension-form", version: 1, id, spec }, "*"); }
        catch { forms.get(id)({ ok: false, errorCode: "INVALID_REQUEST" }); }
      });
    },
    onBeforeClose(callback) {
      if (typeof callback !== "function" || guards.size >= 16) throw new TypeError("Invalid close handler.");
      guards.add(callback);
      return () => guards.delete(callback);
    }
  }), configurable: false, writable: false });
  window.addEventListener("message", event => {
    const value = event.data;
    if (event.source === window.parent && value?.type === "joko:extension-host-settings-result" && value.version === 1) {
      settings.get(value.id)?.(value.result); return;
    }
    if (event.source === window.parent && value?.type === "joko:extension-form-result" && value.version === 1) {
      forms.get(value.id)?.(value.result); return;
    }
    if (event.source !== window.parent || !value || typeof value !== "object" || value.type !== "joko:extension-close"
      || value.version !== 1 || typeof value.id !== "string" || !/^close_[0-9a-f]{32}$/.test(value.id)
      || Object.keys(value).sort().join(",") !== "id,type,version" || pending) return;
    pending = true;
    Promise.all([...guards].map(callback => Promise.resolve().then(callback))).then(
      results => results.every(value => value !== false), () => false
    ).then(allowed => window.parent.postMessage({ type: "joko:extension-close-result", version: 1, id: value.id, allowed }, "*"))
      .finally(() => { pending = false; });
  });
  window.addEventListener("pagehide", () => {
    for (const finish of forms.values()) finish(cancelled());
    for (const finish of settings.values()) finish(unavailable());
  }, { once: true });
  window.parent.postMessage({ type: "joko:extension-close-ready", version: 1 }, "*");
})();`, "utf8");
}

export const EXTENSION_VIEW_LIFECYCLE_SCRIPT = lifecycleScript(false);
export const HOST_SETTINGS_LIFECYCLE_SCRIPT = lifecycleScript(false, true);
export const MOBILE_SETTINGS_LIFECYCLE_SCRIPT = lifecycleScript(true);
