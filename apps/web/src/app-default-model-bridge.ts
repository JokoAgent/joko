import { useEffect, useRef } from "react";
import { appDefaultModelRouteId, type AppDefaultModelRouteValue } from "@joko/contracts";
import type { AppController } from "./controller.js";
import type { AppSnapshot } from "./model.js";
import type { AppDefaultModelUiPort } from "./app-default-model-ui.js";
import { defaultModelEffort, isModelVisible, modelPreferenceKey, readModelPickerOwnerPreferences, useModelPickerOwnerPreferences } from "./model-picker-preferences.js";
import { readAppDefaultModelPreference, setAppDefaultModelPreference, subscribeAppDefaultModelPreference } from "./app-default-model-preferences.js";
import { randomUuid } from "./web-crypto.js";

const activeBridgeOwners = new Map<string, number>();

export function isAppDefaultModelBridgeOwner(ownerId: string | undefined): boolean {
  return ownerId !== undefined && (activeBridgeOwners.get(ownerId) ?? 0) > 0;
}

export async function writeBackAppDefaultModel(
  controller: Pick<AppController, "state" | "appDefaultModelUi">,
  ownerId: string | undefined,
  route: AppDefaultModelRouteValue,
  options?: { readonly sessionId?: string; readonly signal?: AbortSignal }
): Promise<{ readonly confirmed: boolean; readonly current?: AppDefaultModelRouteValue }> {
  if (!ownerId) return { confirmed: false };
  const requestRemote = controller.appDefaultModelUi?.requestAppDefaultModel;
  if (isAppDefaultModelBridgeOwner(ownerId) || typeof requestRemote !== "function") {
    const saved = setAppDefaultModelPreference(ownerId, route);
    return saved ? { confirmed: true, current: route } : { confirmed: false };
  }
  const expectedProfileId = controller.state.activeProfile?.id;
  const expectedServerId = controller.state.activeProfile?.serverId;
  const expectedGeneration = controller.state.connectionGeneration;
  if (controller.state.connectionState !== "connected" || expectedServerId !== ownerId) {
    return { confirmed: false };
  }
  const abort = new AbortController();
  const onAbort = () => abort.abort(options?.signal?.reason);
  if (options?.signal) {
    if (options.signal.aborted) return { confirmed: false };
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const confirmed = await requestRemote(
      { requested: route, ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }) },
      abort.signal
    );
    const live = controller.state;
    if (live.connectionState !== "connected" || live.activeProfile?.id !== expectedProfileId
      || live.activeProfile?.serverId !== expectedServerId || live.connectionGeneration !== expectedGeneration) {
      return { confirmed: false };
    }
    setAppDefaultModelPreference(ownerId, confirmed);
    return { confirmed: true, current: confirmed };
  } catch {
    return { confirmed: false };
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export function startAppDefaultModelBridge(port: AppDefaultModelUiPort, ownerId: string, options: {
  readonly signal: AbortSignal; readonly assertCurrent: () => void; readonly snapshot: () => AppSnapshot; readonly now?: () => number;
  readonly renderer?: { documentId: string; handle(requestId: string): Promise<void> } | undefined;
}) {
  const uiOwnerId = randomUuid(), now = options.now ?? (() => performance.now());
  let ready = false, processing = false, activeOwned = false, tail: Promise<void> = Promise.resolve();
  const setActiveOwned = (next: boolean) => {
    if (activeOwned === next) return;
    activeOwned = next;
    const count = (activeBridgeOwners.get(ownerId) ?? 0) + (next ? 1 : -1);
    if (count > 0) activeBridgeOwners.set(ownerId, count);
    else activeBridgeOwners.delete(ownerId);
  };
  const assertCurrent = () => { options.signal.throwIfAborted(); options.assertCurrent(); };
  const mirror = () => {
    const preference = readAppDefaultModelPreference(ownerId), models = options.snapshot().models;
    const picker = readModelPickerOwnerPreferences(ownerId), tuning = new Map(preference.tuning.map(route => [appDefaultModelRouteId(route), route]));
    for (const model of models) {
      const configuration = picker.configurations[modelPreferenceKey(model.backendId, model.providerId, model.modelId)];
      if (configuration) {
        const route = { backendId: model.backendId, providerId: model.providerId, modelId: model.modelId,
          effort: configuration.effort ?? tuning.get(appDefaultModelRouteId(model))?.effort ?? defaultModelEffort(model) ?? "", fastMode: configuration.fast ?? false };
        tuning.set(appDefaultModelRouteId(route), route);
      }
    }
    if (preference.current !== undefined) tuning.set(appDefaultModelRouteId(preference.current), preference.current);
    return { ...(preference.current === undefined ? {} : { current: preference.current }), tuning: [...tuning.values()],
      visibleRouteIds: models.filter(model => isModelVisible(picker, model.backendId, model.providerId, model.modelId, model.defaultVisible)).map(appDefaultModelRouteId),
      hiddenRouteIds: models.filter(model => !isModelVisible(picker, model.backendId, model.providerId, model.modelId, model.defaultVisible)).map(appDefaultModelRouteId) };
  };
  const sync = (confirmedRequestId?: string) => {
    tail = tail.catch(() => undefined).then(async () => {
      assertCurrent(); if (!ready) return;
      const accepted = await port.syncAppDefaultModel(uiOwnerId, { ...mirror(), ...(confirmedRequestId === undefined ? {} : { confirmedRequestId }) }, options.signal);
      assertCurrent();
      if (!accepted) { ready = false; setActiveOwned(false); }
      else setActiveOwned(true);
    });
    return tail;
  };
  const refresh = () => { if (!processing) void sync().catch(() => undefined); };
  const unsubscribe = subscribeAppDefaultModelPreference(refresh);
  options.signal.addEventListener("abort", unsubscribe, { once: true });
  const run = async () => {
    for await (const message of port.watchAppDefaultModel(uiOwnerId, options.signal, options.renderer?.documentId)) {
      assertCurrent();
      // The settings document and the default-model owner are independent.
      // A second Web window can receive its own requests before model ownership.
      if (message.rendererRequestId) {
        if (!message.ready && !message.requestId) await options.renderer?.handle(message.rendererRequestId);
        continue;
      }
      if (message.ready) { ready = true; await sync(); continue; }
      if (!ready || !message.requestId || processing) continue;
      processing = true;
      try {
        await tail.catch(() => undefined); assertCurrent();
        const started = now(), request = await port.claimAppDefaultModel(uiOwnerId, message.requestId, options.signal);
        // Start before the round trip: remote clock skew and all request latency
        // reduce this deadline rather than extending the service's five seconds.
        const deadline = started + request.remainingMs;
        const assertRequest = () => { assertCurrent(); if (now() >= deadline) throw new Error("Default-model request expired."); };
        assertRequest();
        if (!routeAvailable(options.snapshot(), ownerId, request.requested)) continue;
        if (setAppDefaultModelPreference(ownerId, request.requested, { route: request.expected, assertCurrent: assertRequest })) await sync(message.requestId);
      } catch { /* No receipt on unknown/expired ownership; read actual state before retry. */ }
      finally { processing = false; refresh(); }
    }
  };
  const task = run().finally(() => { setActiveOwned(false); unsubscribe(); options.signal.removeEventListener("abort", unsubscribe); });
  return { refresh, task };
}
function routeAvailable(snapshot: AppSnapshot, ownerId: string, route: AppDefaultModelRouteValue): boolean {
  const backend = snapshot.backends.find(item => item.id === route.backendId);
  const model = snapshot.models.find(item => appDefaultModelRouteId(item) === appDefaultModelRouteId(route));
  return backend !== undefined && backend.health !== "unavailable" && model?.available === true
    && isModelVisible(readModelPickerOwnerPreferences(ownerId), route.backendId, route.providerId, route.modelId, model.defaultVisible)
    && (!route.effort || backend.capabilities.get("model.effort")?.supported === true && model.efforts.includes(route.effort))
    && (!route.fastMode || backend.capabilities.get("model.fast_mode")?.supported === true
      && (route.fastMode === "ultrafast" ? model.supportsUltrafast === true : model.supportsFast));
}
export function useAppDefaultModelBridge(controller: AppController, enabled: boolean): void {
  const current = useRef(controller); current.current = controller;
  const state = controller.state, ownerId = state.activeProfile?.serverId;
  const picker = useModelPickerOwnerPreferences(ownerId);
  const bridge = useRef<ReturnType<typeof startAppDefaultModelBridge> | undefined>(undefined);
  const rendererEligible = state.route.kind !== "sharedTask" && !state.sessionAccess && state.taskSource?.kind !== "joined";
  const owner = !enabled || !state.ready || state.connectionState !== "connected" || !state.activeProfile || !controller.appDefaultModelUi
    ? undefined : JSON.stringify([state.activeProfile.id, state.activeProfile.serverId, state.activeProfile.origin, state.connectionGeneration]);
  useEffect(() => {
    if (!owner || !ownerId || !current.current.appDefaultModelUi) return;
    let active: AbortController | undefined;
    const assertCurrent = () => {
      const live = current.current.state;
      if (!live.ready || live.connectionState !== "connected" || !live.activeProfile
        || JSON.stringify([live.activeProfile.id, live.activeProfile.serverId, live.activeProfile.origin, live.connectionGeneration]) !== owner) throw new Error("Default-model UI owner changed.");
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (active) return;
      const abort = new AbortController();
      active = abort;
      const renderer = rendererEligible ? current.current.startRendererSettings?.(abort.signal) : undefined;
      bridge.current = startAppDefaultModelBridge(current.current.appDefaultModelUi!, ownerId, {
        signal: abort.signal, assertCurrent, snapshot: () => current.current.state.snapshot, renderer
      });
      void bridge.current.task.catch(() => undefined).finally(() => {
        if (active !== abort) return;
        stop();
        timer = setTimeout(start, 1_000);
      });
    };
    const stop = () => {
      if (timer) clearTimeout(timer);
      active?.abort();
      active = undefined;
      bridge.current = undefined;
    };
    start();
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", start);
    return () => {
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", start);
      stop();
    };
  }, [owner, ownerId, rendererEligible, controller.startRendererSettings]);
  const projection = JSON.stringify([picker.visibility, picker.configurations, state.snapshot.models]);
  useEffect(() => { bridge.current?.refresh(); }, [projection]);
}
