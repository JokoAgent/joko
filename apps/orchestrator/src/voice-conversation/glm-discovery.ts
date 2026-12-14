import { WebSocket } from "undici";
import { resolveProviderCatalogEndpoint } from "@joko/contracts";
import { deriveProviderModelsUrl, fetchProviderModelCatalog, parseProviderModels, type ProviderModelDiscoverySpec } from "../provider-model-discovery.js";
import { GLM_API_BASE, GLM_REALTIME_MODEL, glmSessionUpdate, glmVoiceBase } from "./realtime-protocol.js";
import type { RealtimeDial, RealtimeSocket } from "./realtime-session.js";
import { realtimeHeaders } from "./models.js";

type Access = "available" | "unavailable" | "unknown";
type Catalog = Awaited<ReturnType<typeof fetchProviderModelCatalog>>;
/** Negotiate the named voice session without recording audio or requesting a response. */
async function probe(headers: Record<string, string>, dial: RealtimeDial, current: () => void): Promise<Access> {
  const lifetime = new AbortController();
  let socket: RealtimeSocket | undefined;
  return new Promise<Access>(resolve => {
    const finish = (access: Access) => {
      if (lifetime.signal.aborted) return;
      clearTimeout(timer);
      lifetime.abort();
      socket?.close();
      resolve(access);
    };
    const timer = setTimeout(() => finish("unknown"), 3000);
    const check = () => { lifetime.signal.throwIfAborted(); current(); };
    let denied = false;
    void dial({ url: GLM_API_BASE.replace("https:", "wss:") + "/realtime", protocol: "glm-realtime", headers }, lifetime.signal, check,
      status => { denied = status === 401 || status === 403; }).then(peer => {
      if (lifetime.signal.aborted) { peer.close(); return; }
      socket = peer;
      let sent = false;
      const start = () => {
        try { check(); peer.send(JSON.stringify({ client_timestamp: Date.now(), ...glmSessionUpdate("tongtong") })); sent = true; }
        catch { finish("unknown"); }
      };
      peer.addEventListener("message", event => {
        try {
          check();
          if (!sent || typeof event.data !== "string" || event.data.length > 65536) return;
          const value = JSON.parse(event.data);
          if (value.type === "session.updated") finish(value.session?.model === GLM_REALTIME_MODEL ? "available" : "unknown");
          else if (value.type === "error") finish(["1211", "model_not_found", "model_not_available", "permission_denied"].includes(String(value.error?.code)) ? "unavailable" : "unknown");
        } catch { finish("unknown"); }
      });
      peer.addEventListener("error", () => finish(denied ? "unavailable" : "unknown"), { once: true });
      peer.addEventListener("close", () => finish(denied ? "unavailable" : "unknown"), { once: true });
      if (peer.readyState === WebSocket.OPEN) start();
      else if (peer.readyState === WebSocket.CONNECTING) peer.addEventListener("open", start, { once: true });
      else finish("unknown");
    }).catch(() => finish("unknown"));
  });
}

export async function discoverVoiceCatalog(spec: ProviderModelDiscoverySpec, fetchImpl: typeof fetch, preset: string | undefined,
  dial: RealtimeDial | undefined, current: () => void): Promise<Catalog & { glmAccess?: Access; directoryFailure?: { error: unknown } }> {
  const directory = () => fetchProviderModelCatalog(spec, fetchImpl);
  if (!dial || !spec.apiKey || !glmVoiceBase(spec.baseUrl, preset)) return directory();
  const endpoint = resolveProviderCatalogEndpoint(spec.baseUrl, spec.modelsEndpoint ?? deriveProviderModelsUrl(spec.baseUrl, spec.api));
  if (!endpoint) return directory();
  const officialDirectory = endpoint.pathname.replace(/\/$/u, "") === "/api/paas/v4/models";
  if (!officialDirectory && preset !== "zhipu-glm-cn") return directory();
  current();
  const headers = realtimeHeaders(preset ? {} : (spec.headers ?? {}), "Bearer " + spec.apiKey);
  const checkVoice = () => probe(headers, dial, current);
  let catalog: Catalog, access: Access;
  let directoryFailure: { error: unknown } | undefined;
  if (preset === "zhipu-glm-cn") {
    const [http, voice] = await Promise.allSettled([directory(), checkVoice()]);
    access = voice.status === "fulfilled" ? voice.value : "unknown";
    if (http.status === "rejected" && access !== "available" && access !== "unavailable") throw http.reason;
    if (http.status === "rejected" && access === "unavailable") directoryFailure = { error: http.reason };
    catalog = http.status === "fulfilled" ? http.value : { models: [], listedIds: new Set<string>(), complete: false };
  } else {
    catalog = await directory();
    const listed = catalog.models.find(model => model.id === GLM_REALTIME_MODEL);
    access = listed ? listed.metadata?.mode === "realtime" && listed.metadata.inputModalities?.includes("audio")
      && listed.metadata.outputModalities?.includes("audio") ? "available" : "unavailable" : await checkVoice();
  }
  current();
  const models = catalog.models.filter(model => model.id !== GLM_REALTIME_MODEL);
  if (access === "available") {
    const declared = catalog.models.find(model => model.id === GLM_REALTIME_MODEL && model.metadata?.mode === "realtime"
      && model.metadata.inputModalities?.includes("audio") && model.metadata.outputModalities?.includes("audio"));
    models.push(declared ?? parseProviderModels({ data: [{ id: GLM_REALTIME_MODEL }] }, GLM_API_BASE + "/models", true)[0]!);
  }
  return { ...catalog, models, glmAccess: access, directoryFailure };
}
