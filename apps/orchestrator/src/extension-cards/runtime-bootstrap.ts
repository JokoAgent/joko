import { LIVE_SCREEN_STREAM } from "./live-screen-stream.js";
import { shortcutPreviewLimits } from "@joko/contracts";

// The isolated page receives literal JavaScript, independent of Node/TS loaders.
export const EXTENSION_CARD_RUNTIME_BOOTSTRAP_SOURCE = String.raw`(capabilities) => {
  const target = window;
  const transport = target.__jokoExtensionRequest.bind(window);
  const acceptTool = target.__jokoExtensionToolAccepted.bind(window);
  const composerFiles = ({ callId, arguments: { attachment } }, signal) => {
    const send = async part => {
      signal.throwIfAborted();
      const result = await target.__jokoExtensionComposerFile(callId, part);
      if (result === null) throw new Error("Composer file unavailable.");
      signal.throwIfAborted();
      return result;
    };
    return Object.freeze({
      read: async uri => {
        if (uri !== attachment.uri) throw new Error("Invalid composer file.");
        const bytes = new Uint8Array(attachment.size);
        for (let offset = 0; offset < bytes.length;) {
          const chunk = atob(await send({ kind: "read", uri, offset }));
          if (!chunk.length || offset + chunk.length > bytes.length) throw new Error("Invalid composer chunk.");
          for (let i = 0; i < chunk.length; i++) bytes[offset++] = chunk.charCodeAt(i);
        }
        return bytes;
      },
      stage: async ({ name, mimeType = "", bytes }) => {
        if (!(bytes instanceof Uint8Array)) throw new Error("Expected composer file bytes.");
        const uri = await send({ kind: "create", name, mimeType, size: bytes.length });
        for (let offset = 0; offset < bytes.length;) {
          const chunk = bytes.subarray(offset, offset + 256 * 1024);
          let data = "";
          for (let i = 0; i < chunk.length; i += 8192) data += String.fromCharCode(...chunk.subarray(i, i + 8192));
          offset = await send({ kind: "append", uri, offset, data: btoa(data) });
        }
        return { type: "resource_link", uri, name };
      }
    });
  };
  const request = payload => {
    const serialized = JSON.stringify(payload);
    if (serialized === undefined) throw new Error("Invalid extension message.");
    return transport(JSON.parse(serialized));
  };
  const handlers = new Map(), listeners = [], calls = new Map(), hooks = new Map(), liveScreens = new Map();
  const screenStream = capabilities.liveScreens ? (${LIVE_SCREEN_STREAM})() : null;
  const workerRequest = (type, { callId, ...payload } = {}) => request({ type, callId, payload });
  const preview = async ({ files = [], ...payload }) => {
    if (!Array.isArray(files) || files.length > ${shortcutPreviewLimits.resources}) return { ok: false };
    const resources = [];
    for (const file of files) {
      const { path, bytes } = file;
      if (typeof path !== "string" || !(bytes instanceof Uint8Array)) return { ok: false };
      const size = bytes.length;
      for (let offset = 0; offset < size || !size && offset === 0; offset += ${shortcutPreviewLimits.chunkBytes}) {
        const chunk = bytes.subarray(offset, offset + ${shortcutPreviewLimits.chunkBytes});
        let data = "";
        for (let i = 0; i < chunk.length; i += 8192) data += String.fromCharCode(...chunk.subarray(i, i + 8192));
        const receipt = await request({ type: "card-preview-resource", clickId: payload.clickId, path, size, offset, base64: btoa(data) });
        if (!receipt?.ok) return { ok: false };
      }
      resources.push(path);
    }
    return request({ ...payload, resources, type: "card-preview" });
  };
  const hostControls = new Map();
  Object.defineProperty(window, "joko", { value: Object.freeze({
    send: payload => request(payload),
    ...(capabilities.settings ? { settings: (command = { operation: "get" }, callId) => request({ type: "plugin-settings", command, callId }) } : {}),
    ...(capabilities.hostUi?.length || capabilities.messageDisplays?.length || capabilities.liveStatus ? { hostUi: Object.freeze({
    ...(capabilities.liveStatus ? { publishStatus: updates => request({ type: "host-status", updates }) } : {}),
    registerItems: (id, handler) => {
      if (!capabilities.hostUi?.includes(id) || hostControls.has(id) || typeof handler !== "function") throw new Error("Invalid task control.");
      hostControls.set(id, handler);
    }, registerMessage: (id, handler) => {
      if (!capabilities.messageDisplays?.includes(id) || hostControls.has(id) || typeof handler !== "function") throw new Error("Invalid message action.");
      hostControls.set(id, handler);
    } }) } : {}),
    ...(capabilities.form ? { form: spec => request({ ...spec, type: "form-request" }) } : {}),
    onHostMessage: listener => { if (typeof listener !== "function" || listeners.length >= 64) throw new Error("Invalid event listener."); listeners.push(listener); },
    ...(capabilities.messageHooks?.length ? { messages: Object.freeze({ register: (name, handler) => {
      if (!capabilities.messageHooks.includes(name) || typeof handler !== "function" || hooks.has(name)) throw new Error("Invalid message hook.");
      hooks.set(name, handler);
    } }) } : {}),
    ...(capabilities.liveScreens ? { liveScreens: Object.freeze({ register: (name, handler) => {
      if (!["list", "open", "frame", "input", "control", "close"].includes(name) || typeof handler !== "function" || liveScreens.has(name)) {
        throw new Error("Invalid live-screen handler.");
      }
      liveScreens.set(name, handler);
    } }) } : {}),
    tools: Object.freeze({ register: (name, handler) => { if (typeof name !== "string" || typeof handler !== "function" || handlers.has(name) || handlers.size >= 64) throw new Error("Invalid tool handler."); handlers.set(name, handler); } }),
    card: Object.freeze({
      ...(capabilities.mobilePreview ? { preview } : {}),
      update: payload => request({ ...payload, type: "card-update", version: 1 }),
      ack: payload => request({ ...payload, type: "card-action-ack" })
    }),
    ...(capabilities.taskView ? { taskView: (payload = {}) => request({ type: "task-view-request", payload }) } : {}),
    ...(capabilities.network ? { network: Object.freeze({ fetch: payload => request({ ...payload, type: "fetch-request" }),
      connections: key => request({ type: "connections-list", key }),
      accounts: key => request({ type: "oauth-accounts", key }),
      reportInsufficientScopes: (key, scopes) => request({ type: "oauth-insufficient-scopes", key, scopes }) }) } : {}),
    ...(capabilities.node ? { node: Object.freeze({ request: payload => workerRequest("node-request", payload) }) } : {}),
    ...(capabilities.downloads ? { downloads: Object.freeze({ start: payload => workerRequest("download-start", payload),
      cancel: payload => workerRequest("download-cancel", payload) }) } : {}),
    ...(capabilities.agent ? { agent: Object.freeze({ run: payload => request({ ...payload, type: "agent-run" }) }) } : {}),
    ...(capabilities.text ? { text: Object.freeze({ oneshot: payload => request({ ...payload, type: "text-oneshot" }) }) } : {}),
    ...(capabilities.modelPrices ? { modelPrices: Object.freeze({ quote: async (args = {}, callId) => {
      const response = await request({ type: "model-prices", args, callId });
      if (!response.ok) throw Object.assign(new Error("Model prices unavailable."), { code: response.errorCode });
      return response.result;
    } }) } : {}),
    ...(capabilities.usage ? { providerInfo: Object.freeze({ inspect: async (args, callId) => {
      const response = await request({ type: "provider-usage", kind: "inspectProvider", args, callId });
      if (!response.ok) throw Object.assign(new Error("Provider information unavailable."), { code: response.errorCode });
      return response.result;
    } }) } : {}),
    ...(capabilities.usage ? { usage: Object.freeze(Object.fromEntries(["getSubscriptionUsage", "getProviderUsageHistory", "getProviderGroup", "getSessionQuota"].map(kind => [kind, async (args = {}, callId) => {
      const response = await request({ type: "provider-usage", kind, args, callId });
      if (!response.ok) throw Object.assign(new Error("Provider usage unavailable."), { code: response.errorCode });
      return response.result;
    }]))) } : {}),
    ...(capabilities.deviceSync ? { deviceSync: Object.freeze({
      status: () => request({ type: "device-sync-request", op: "status" }),
      request: (peer, data) => request({ type: "device-sync-request", op: "request", peer, data }),
      reply: (requestId, data) => request({ type: "device-sync-request", op: "reply", requestId, data })
    }) } : {}),
    ...(capabilities.targets ? { targets: Object.freeze(Object.fromEntries(["list", "resolve", "send", "cancel"].map(kind => [kind, async (payload = {}) => {
      const response = await request({ ...payload, type: "targets-request", kind });
      if (!response.ok) throw Object.assign(new Error(response.message || "Plugin target delivery failed."), { code: response.errorCode });
      return response.result;
    }]))) } : {}),
    ...(capabilities.tasks ? { tasks: Object.freeze(Object.fromEntries(["capabilities", "models", "create", "get", "list", "setModel", "send", "getRun", "listRuns", "readMessages", "cancel", "setHidden", "requestWriteAccess", "startTeam", "getTeam", "setTeamPlan", "releaseWorker", "listBindings", "setPairingCandidates", "reportStatus", "ensureLane", "listLanes", "archiveLane", "resetLane", "setLaneModel", "imProjects", "imProjectConfig", "confirmImPermission", "followImProject", "open", "archive", "createPage", "updatePage"].map(kind => [kind, async (payload = {}) => {
      const response = await request({ ...payload, type: "tasks-request", kind });
      if (!response.ok) throw Object.assign(new Error(response.message || "Plugin task request failed."), { code: response.errorCode });
      return response.result;
    }]))) } : {})
  }), writable: false, configurable: false });
  target.__jokoRuntime = {
    async hostUi({ callId, id, sessionId, version, clientId }) {
      const handler = hostControls.get(id);
      if (!handler) throw new Error("Plugin choices are unavailable.");
      const controller = new AbortController();
      calls.set(callId, controller);
      try { return await handler({ id, sessionId, signal: controller.signal, ...(version ? { version, clientId } : {}) }); }
      finally { calls.delete(callId); }
    },
    async liveScreen({ callId, type, ...input }) {
      const handler = liveScreens.get(type);
      if (!handler || !screenStream) throw new Error("Live-screen handler unavailable.");
      const controller = new AbortController();
      calls.set(callId, controller);
      try {
        const result = await screenStream(type, input, handler, liveScreens.get("control"), controller.signal);
        controller.signal.throwIfAborted();
        const serialized = JSON.stringify(result);
        if (serialized === undefined || serialized.length > 3 * 1024 * 1024) throw new Error("Live-screen response is too large.");
        return JSON.parse(serialized);
      } finally { calls.delete(callId); }
    },
    async tool({ usageNonce, composerFile, ...input }) {
      const handler = handlers.get(input.name); if (!handler) throw new Error("Tool handler unavailable.");
      const controller = new AbortController(); calls.set(input.callId, controller);
      try {
        if (usageNonce !== undefined) {
          if (!await acceptTool(input.callId, usageNonce)) throw new Error("Extension tool dispatch expired.");
          controller.signal.throwIfAborted();
        }
        return await handler({ ...input, signal: controller.signal, ...(composerFile ? { composer: composerFiles(input, controller.signal) } : {}) });
      } finally { calls.delete(input.callId); }
    },
    event(event) {
      // Acknowledge synchronous capture; provider writes and send countdowns
      // outlive this delivery and retain their own original Connection guard.
      for (const listener of listeners) { try { void Promise.resolve(listener(event)).catch(() => undefined); } catch {} }
    },
    async message({ callId, type, ...input }) {
      const handler = hooks.get(type);
      if (!handler) return { action: "allow" };
      const controller = new AbortController();
      calls.set(callId, controller);
      try {
        const search = type === "will-search-memory";
        const verdict = await handler({ ...(search ? input.search : input), signal: controller.signal });
        if (!verdict || typeof verdict !== "object") return { action: "allow" };
        if (search) {
          if (verdict.action !== "memories" || !Array.isArray(verdict.entries) || verdict.entries.length > 50) return { action: "allow" };
          const entries = [];
          let size = 0;
          for (const item of verdict.entries) {
            if (!item || entries.length >= 50) return { action: "allow" };
            const { id, title, content, type } = item;
            if (typeof id !== "string" || id.length > 128 || typeof title !== "string" || title.length > 256
              || typeof content !== "string" || (size += content.length) > 32768
              || type !== undefined && !["user", "project", "reference", "feedback"].includes(type)) return { action: "allow" };
            entries.push({ id, title, content, type });
          }
          return { action: "memories", entries };
        }
        if (verdict.action === "block") return { action: "block", reason: typeof verdict.reason === "string" ? verdict.reason.slice(0, 512) : undefined };
        if (verdict.action === "rewrite" && typeof verdict.text === "string") return { action: "rewrite", text: verdict.text.slice(0, 16_000) };
        if (verdict.action === "render" && typeof verdict.html === "string" && verdict.html.length <= 128 * 1024) {
          return { action: "render", html: verdict.html, height: typeof verdict.height === "number" ? verdict.height : undefined };
        }
        return { action: "allow" };
      }
      finally { calls.delete(callId); }
    },
    cancel(id) { calls.get(id)?.abort(); }
  };
}`;
