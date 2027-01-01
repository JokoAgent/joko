import { McpAppOperation, type McpAppCard as Card, type McpAppServiceOperateResponse, type McpInitializeIssue } from "@joko/contracts";
import { mcpInitializeMessage } from "./mcp-initialize-issue.js";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AppController } from "../controller.js";
import type { McpAppApi } from "../model.js";
import { randomUuid } from "../web-crypto.js";
import { mountBrowserMcpSurface } from "../mcp-app-browser-surface.js";
import type { Translator } from "./types.js";
import { TaskAppNavigation } from "./TaskSettingsLink.js";
import { Button, Spinner } from "./ui.js";
import { appMaxHeight, AppFrameHeight, forgetOffscreen, keepOffscreen, recalledHeight, rememberHeight, reserveAppFrame } from "./mcp-app-layout.js";
import "./mcp-app-card.css";

const UI_OWNER_ID = randomUuid();

interface Actions {
  readonly api?: McpAppApi;
  readonly bind?: () => McpAppApi | undefined;
  readonly ownerKey: string;
  readonly uiOwnerId: string;
  readonly readOnly: boolean;
  readonly local?: boolean;
  readonly openLink?: (sessionId: string, url: string, t: Translator) => Promise<void>;
}
const Context = createContext<Actions>({ ownerKey: "", uiOwnerId: UI_OWNER_ID, readOnly: true });
function ownerFor(controller: AppController): string {
  return JSON.stringify([controller.state.activeProfile?.id, controller.state.activeProfile?.serverId,
    controller.state.activeProfile?.origin, controller.state.activeProfile?.deviceId, controller.state.connectionGeneration,
    controller.state.connectionState, String(controller.state.snapshot.generation)]);
}
export function McpAppTimelineProvider({ controller, children }: { readonly controller: AppController; readonly children: ReactNode }) {
  const current = useRef(controller); current.current = controller;
  const navigate = useContext(TaskAppNavigation);
  const navigation = useRef(navigate); navigation.current = navigate;
  const ownerKey = ownerFor(controller), readOnly = controller.state.sessionAccess?.role === "guest";
  const local = controller.state.activeProfile?.managedLocal === true;
  const value = useMemo<Actions>(() => ({ ownerKey, uiOwnerId: UI_OWNER_ID, readOnly, local,
    bind: () => readOnly || current.current.state.connectionState !== "connected" || ownerFor(current.current) !== ownerKey
      ? undefined : current.current.mcpAppApi(),
    openLink: async (sessionId, url, t) => {
      const app = current.current;
      if (readOnly || ownerFor(app) !== ownerKey || app.state.connectionState !== "connected"
        || app.state.sessionAccess?.role === "guest" || app.state.taskSource?.kind === "joined") throw new Error("Application connection changed.");
      if (url.startsWith("joko://")) {
        if (!navigation.current) throw new Error("MCP_APP_LINK_UNAVAILABLE");
        await navigation.current(sessionId, url, t);
      } else {
        const link = new URL(url);
        if (!["https:", "http:"].includes(link.protocol) || link.username || link.password) throw new Error("MCP_APP_INVALID_LINK");
        await app.openHttpLink(url);
      }
    }
  }), [ownerKey, readOnly, local]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Only the isolated proxy owns App transport. Public UI receives a URL and display state. */
export function McpAppCard({ card, locale, t }: { readonly card: Card; readonly locale: string; readonly t: Translator }) {
  const actions = useContext(Context);
  const remotePage = card.localOnly === true && !actions.local;
  const bound = useMemo(() => ({ ...actions, api: remotePage ? undefined : actions.bind?.() }), [actions, remotePage]);
  return <ApplicationCard key={`${actions.ownerKey}:${card.sessionId}:${card.cardId}`} card={card} locale={locale} t={t} actions={bound} />;
}

function contextFor(locale: string, element: HTMLElement) {
  const root = element.ownerDocument.documentElement;
  const ownerWindow = element.ownerDocument.defaultView ?? window;
  const style = ownerWindow.getComputedStyle(root);
  const variable = (name: string) => style.getPropertyValue(name).trim();
  return { theme: style.colorScheme === "dark" || root.dataset.theme === "dark" || root.classList.contains("dark") ? "dark" : "light", locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, platform: window.jokoDesktop ? "desktop" : "web", userAgent: "Joko",
    deviceCapabilities: { touch: navigator.maxTouchPoints > 0, hover: ownerWindow.matchMedia("(hover: hover)").matches },
    containerDimensions: { width: Math.round(element.clientWidth), maxHeight: appMaxHeight },
    styles: { variables: { "--color-background-primary": variable("--surface"), "--color-background-secondary": variable("--surface-raised"),
      "--color-background-tertiary": variable("--surface-hover"), "--color-text-primary": variable("--text"),
      "--color-text-secondary": variable("--text-soft"), "--color-text-tertiary": variable("--text-faint"),
      "--color-border-primary": variable("--line"), "--color-border-secondary": variable("--line"),
      "--color-text-danger": variable("--red"), "--color-text-warning": variable("--amber"),
      "--font-sans": style.fontFamily, "--font-mono": variable("--font-mono"), "--border-radius-md": variable("--radius") || "4px" } } };
}

function ApplicationCard({ card, locale, t, actions }: { readonly card: Card; readonly locale: string; readonly t: Translator; readonly actions: Actions }) {
  const container = useRef<HTMLDivElement>(null), dialog = useRef<HTMLDialogElement>(null);
  const latest = useRef({ locale, actions }); latest.current = { locale, actions };
  const [visible, setVisible] = useState(false), [attempt, setAttempt] = useState(0), [failed, setFailed] = useState(false);
  const [issue, setIssue] = useState<McpInitializeIssue>();
  const [loading, setLoading] = useState(true), [height, setHeight] = useState(320), [fullscreen, setFullscreen] = useState(false);
  const [border, setBorder] = useState(true), [canFullscreen, setCanFullscreen] = useState(false);
  const heightKey = JSON.stringify([actions.ownerKey, card.sessionId, card.cardId]);
  const inViewport = useRef(false);
  const lastInteraction = useRef(0);
  const revealed = useRef(false);
  useLayoutEffect(() => {
    const element = container.current;
    if (element) setHeight(recalledHeight(heightKey, element.clientWidth) ?? 320);
  }, [heightKey]);
  const view = useRef<{ readonly api: McpAppApi; readonly document: McpAppServiceOperateResponse; readonly uiOwnerId: string } | undefined>(undefined);
  useEffect(() => {
    const root = container.current;
    if (root === null) return;
    const doc = root.ownerDocument;
    let intersecting = typeof IntersectionObserver === "undefined";
    let transitions = Promise.resolve(), disposed = false;
    const interact = () => {
      if (inViewport.current && revealed.current) lastInteraction.current = Date.now();
    };
    const focusFrame = () => {
      if (root.contains(doc.activeElement) && doc.defaultView?.navigator.userActivation?.isActive) interact();
    };
    root.addEventListener("pointerdown", interact);
    root.addEventListener("keydown", interact);
    doc.defaultView?.addEventListener("blur", focusFrame);
    const release = () => { forgetOffscreen(root); setVisible(false); setFullscreen(false); };
    const update = () => {
      const shown = intersecting && !doc.hidden;
      const previous = inViewport.current;
      inViewport.current = shown;
      const current = view.current;
      if (shown) {
        const held = forgetOffscreen(root);
        setVisible(true);
        if (held && held.expiresAt <= Date.now()) {
          setAttempt(value => value + 1);
          return;
        }
      } else if (!actions.local || !current || (doc.hidden && (!revealed.current || !current.document.backgroundRetention))) {
        release();
        return;
      }
      if (!current) return;
      const held = shown ? undefined : keepOffscreen(root, doc.hidden, lastInteraction.current, release);
      if (!shown && !held) return;
      if (held?.hidden && !doc.hidden) { release(); return; }
      if (shown === previous) return;
      transitions = transitions.then(async () => {
        if (disposed || view.current !== current || (held && !held.current())) return;
        const age = (time: number) => Math.min(0xffffffff, Math.max(0, Date.now() - time));
        await current.api.operate({ sessionId: card.sessionId, uiOwnerId: current.uiOwnerId, viewId: current.document.viewId,
          operation: shown ? McpAppOperation.RESUME : McpAppOperation.SUSPEND,
          ...(held && { windowHidden: held.hidden, offscreenAgeMs: age(held.since),
            ...(held.lastInteraction && { interactionAgeMs: age(held.lastInteraction) }) }) });
      }).catch(() => {
        if (disposed || view.current !== current) return;
        if (inViewport.current) setAttempt(value => value + 1);
        else release();
      });
    };
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
      // Chromium may report a synthetic exit when the whole window is hidden.
      const next = entries.at(-1)?.isIntersecting === true;
      if (next || !doc.hidden) intersecting = next;
      update();
    }, { rootMargin: "160px" });
    observer?.observe(root);
    doc.addEventListener("visibilitychange", update);
    update();
    return () => {
      disposed = true;
      forgetOffscreen(root); observer?.disconnect(); doc.removeEventListener("visibilitychange", update);
      root.removeEventListener("pointerdown", interact);
      root.removeEventListener("keydown", interact);
      doc.defaultView?.removeEventListener("blur", focusFrame);
    };
  }, [actions.local, card.sessionId]);
  useLayoutEffect(() => {
    const element = container.current, api = actions.api;
    if (element === null || api === undefined || !visible) return;
    let disposed = false, closing = false, frame: HTMLIFrameElement | undefined, opened: McpAppServiceOperateResponse | undefined;
    let closePromise: Promise<unknown> | undefined;
    let disposeBrowserSurface: (() => void) | undefined;
    const uiOwnerId = actions.uiOwnerId, openId = randomUuid(), abort = new AbortController(), browserLifetime = new AbortController();
    let timeout: number | undefined;
    setLoading(true); setFailed(false); setIssue(undefined); setCanFullscreen(false);
    const guard = new AppFrameHeight();
    let restored = recalledHeight(heightKey, element.clientWidth);
    let measured = false, expanded = false;
    let shrink: ReturnType<typeof setTimeout> | undefined;
    let grace = Date.now() + 2000;
    const measure = (value: number) => {
      if (expanded || !inViewport.current || !Number.isFinite(value)) return;
      measured = true;
      const width = element.clientWidth, next = guard.measure(width, value);
      clearTimeout(shrink);
      const apply = () => {
        if (disposed || closing || expanded || !inViewport.current || width !== element.clientWidth) return;
        restored = undefined;
        rememberHeight(heightKey, width, next);
        setHeight(next);
      };
      if (restored !== undefined && next < restored && grace > Date.now() && recalledHeight(heightKey, width) === restored)
        shrink = setTimeout(apply, grace - Date.now());
      else apply();
    };
    const operate = (operation: McpAppOperation, extra: { viewId?: string; contextJson?: string; displayMode?: string } = {}) =>
      api.operate({ sessionId: card.sessionId, cardId: card.cardId, uiOwnerId, openId, operation, ...extra });
    const slot = reserveAppFrame(element, actions.ownerKey);
    const close = () => {
      if (closePromise !== undefined) return closePromise;
      closing = true;
      forgetOffscreen(element);
      revealed.current = false;
      lastInteraction.current = 0;
      view.current = undefined;
      closePromise = (opened === undefined ? operate(McpAppOperation.CANCEL_OPEN)
        : operate(McpAppOperation.TEARDOWN, { viewId: opened.viewId })).catch(() => undefined);
      void closePromise.finally(() => { slot.release(); browserLifetime.abort(); disposeBrowserSurface?.(); });
      if (frame !== undefined) {
        // Atomic reparenting retains the live Chromium frame for bounded teardown.
        frame.style.cssText = "position:fixed;width:1px;height:1px;visibility:hidden;pointer-events:none";
        const body = element.ownerDocument.body as HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
        if (frame.isConnected) {
          try { body.moveBefore?.(frame, null); } catch { /* A detached ancestor can no longer retain its browsing context. */ }
        }
        void closePromise.finally(() => frame?.remove());
      }
      return closePromise;
    };
    const fail = () => {
      if (timeout !== undefined) window.clearTimeout(timeout);
      if (!disposed && !closing) {
        if (inViewport.current) setFailed(true);
        else setVisible(false);
        setLoading(false); setFullscreen(false);
      }
      void close();
    };
    const present = (message: { method?: string; type?: string; id?: string; url?: string; params?: { height?: number; displayMode?: string; "cindy/host-controls"?: { fullscreenButton?: boolean; initialHeight?: number } } }) => {
      if (disposed || closing) return;
      if (message.type === "joko:mcp-app-background-request" && element.ownerDocument.hidden) {
        fail();
        return;
      }
      if (message.type === "joko:mcp-app-link" && typeof message.id === "string" && typeof message.url === "string") {
        const id = message.id, url = message.url;
        void Promise.resolve().then(() => {
          if (disposed || closing || element.ownerDocument.hidden || !inViewport.current || latest.current.actions.openLink === undefined) throw new Error("Link opening is unavailable.");
          return latest.current.actions.openLink(card.sessionId, url, t);
        }).then(() => {
          if (!disposed && !closing) frame?.contentWindow?.postMessage({ type: "joko:mcp-app-link-result", id, success: true }, "*");
        }, () => { if (!disposed && !closing) frame?.contentWindow?.postMessage({ type: "joko:mcp-app-link-result", id, success: false }, "*"); });
      }
      if (message.method === "ui/notifications/initialized") {
        if (timeout !== undefined) window.clearTimeout(timeout);
        revealed.current = true;
        grace = Date.now() + 2000;
        setLoading(false);
      }
      if (message.method === "ui/notifications/size-changed" && typeof message.params?.height === "number") measure(message.params.height);
      if (message.method === "ui/notifications/host-context-changed") {
        const controls = message.params?.["cindy/host-controls"];
        if (controls !== undefined) {
          setCanFullscreen(controls.fullscreenButton === true);
          const initial = controls.initialHeight;
          if (!measured && restored === undefined && typeof initial === "number" && Number.isFinite(initial))
            setHeight(Math.min(720, Math.max(80, Math.round(initial))));
        }
        if (message.params?.displayMode === "fullscreen" || message.params?.displayMode === "inline") {
          expanded = message.params.displayMode === "fullscreen";
          setFullscreen(expanded);
        }
      }
      if (message.method === "ui/notifications/sandbox-escape" && opened !== undefined)
        void operate(McpAppOperation.DISPLAY_MODE, { viewId: opened.viewId, displayMode: "inline" }).catch(fail);
      if (message.method === "ui/notifications/sandbox-failed") fail();
    };
    const onMessage = (event: MessageEvent) => {
      if (disposeBrowserSurface !== undefined || disposed || closing || frame === undefined || event.source !== frame.contentWindow || event.data === null || typeof event.data !== "object") return;
      present(event.data);
    };
    window.addEventListener("message", onMessage);
    timeout = window.setTimeout(fail, 135_000);
    const open = async () => {
      if (slot.ready) await slot.ready;
      if (disposed || closing) return;
      const document = await api.operate({ sessionId: card.sessionId, cardId: card.cardId, uiOwnerId, openId, operation: McpAppOperation.OPEN,
        contextJson: JSON.stringify(contextFor(latest.current.locale, element)) }, abort.signal);
      if (document.initializeIssue && !document.viewId) {
        if (!disposed && !closing) setIssue(document.initializeIssue);
        fail();
        return;
      }
      opened = document;
      if (disposed || closing) { await operate(McpAppOperation.TEARDOWN, { viewId: document.viewId }); return; }
      if (document.initializeIssue) throw new Error("Ambiguous application response.");
      const url = new URL(document.proxyUrl);
      const nativeSurface = window.jokoDesktop?.mcpApps !== undefined && url.protocol === "joko-mcp-app:";
      if ((!nativeSurface && !["https:", "http:"].includes(url.protocol)) || url.username || url.password) throw new Error("Invalid application surface.");
      view.current = { api, document, uiOwnerId };
      setBorder(document.prefersBorder);
      frame = element.ownerDocument.createElement("iframe");
      frame.title = card.title || t("mcpApps.app"); frame.className = "mcp-app-card__frame";
      frame.setAttribute("sandbox", nativeSurface ? "allow-scripts allow-same-origin" : "allow-scripts");
      frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
      frame.setAttribute("referrerpolicy", "no-referrer");
      element.appendChild(frame);
      if (!nativeSurface && api.openSurface !== undefined) {
        disposeBrowserSurface = mountBrowserMcpSurface(frame, api.openSurface(document.proxyUrl, browserLifetime.signal), {
          signal: browserLifetime.signal, failed: fail, backgroundRequest: fail, present,
          openLink: async url => {
            if (disposed || closing || element.ownerDocument.hidden || !inViewport.current || latest.current.actions.openLink === undefined) throw new Error("Application connection changed.");
            await latest.current.actions.openLink(card.sessionId, url, t);
          }
        });
      } else frame.src = document.proxyUrl;
      if (timeout !== undefined) window.clearTimeout(timeout);
      timeout = window.setTimeout(fail, 45_000);
    };
    void open().catch(fail);
    let updateFrame: number | undefined;
    const update = () => {
      if (updateFrame !== undefined || closing) return;
      updateFrame = requestAnimationFrame(() => { updateFrame = undefined;
        if (!disposed && !closing && opened !== undefined) void operate(McpAppOperation.CONTEXT,
          { viewId: opened.viewId, contextJson: JSON.stringify(contextFor(latest.current.locale, element)) }).catch(fail);
      });
    };
    const themeObserver = new MutationObserver(update);
    themeObserver.observe(element.ownerDocument.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    const systemTheme = element.ownerDocument.defaultView?.matchMedia("(prefers-color-scheme: dark)");
    const updateSystemTheme = () => { if (element.ownerDocument.documentElement.dataset.theme === "system") update(); };
    systemTheme?.addEventListener?.("change", updateSystemTheme);
    const sizeObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    sizeObserver?.observe(element);
    return () => {
      disposed = true; clearTimeout(shrink); abort.abort(); if (timeout !== undefined) window.clearTimeout(timeout);
      window.removeEventListener("message", onMessage); themeObserver.disconnect(); sizeObserver?.disconnect();
      systemTheme?.removeEventListener?.("change", updateSystemTheme);
      if (updateFrame !== undefined) cancelAnimationFrame(updateFrame);
      void close();
    };
  }, [actions.api, actions.ownerKey, actions.uiOwnerId, attempt, card.cardId, card.sessionId, heightKey, visible]);
  useEffect(() => {
    const current = view.current, element = container.current;
    if (current !== undefined && element !== null) void current.api.operate({ sessionId: card.sessionId, uiOwnerId: current.uiOwnerId,
      operation: McpAppOperation.CONTEXT, viewId: current.document.viewId, contextJson: JSON.stringify(contextFor(locale, element)) }).catch(() => undefined);
  }, [locale, card.sessionId]);
  useLayoutEffect(() => {
    if (!fullscreen || dialog.current === null || typeof dialog.current.showModal !== "function") return;
    const node = dialog.current, previous = node.ownerDocument.activeElement;
    node.close(); node.showModal(); node.querySelector<HTMLButtonElement>("[data-collapse]")?.focus();
    return () => { node.close(); node.setAttribute("open", ""); if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [fullscreen]);
  const displayMode = (mode: string) => {
    const current = view.current;
    if (current !== undefined) void current.api.operate({ sessionId: card.sessionId, uiOwnerId: current.uiOwnerId,
      operation: McpAppOperation.DISPLAY_MODE, viewId: current.document.viewId, displayMode: mode }).catch(() => setFailed(true));
  };
  return <dialog ref={dialog} open className={`mcp-app-card${border ? " mcp-app-card--border" : ""}${fullscreen ? " is-fullscreen" : ""}`}
    role={fullscreen ? "dialog" : "region"} aria-modal={fullscreen || undefined} aria-label={card.title || t("mcpApps.app")}
    onCancel={event => { event.preventDefault(); displayMode("inline"); }}>
    <header><strong>{card.title || t("mcpApps.app")}</strong>{actions.api && loading && visible && !failed && <Spinner />}
      {actions.api && visible && (canFullscreen || fullscreen) && !loading && !failed && <Button data-collapse={fullscreen || undefined} tone="ghost" onClick={() => displayMode(fullscreen ? "inline" : "fullscreen")}>{t(fullscreen ? "mcpApps.collapse" : "mcpApps.expand")}</Button>}
      {failed && <Button tone="ghost" onClick={() => setAttempt(value => value + 1)}>{t("common.retry")}</Button>}</header>
    {failed && <p role="alert">{issue ? mcpInitializeMessage(issue, t) : t("mcpApps.failed")}</p>}
    {(failed || actions.api === undefined) && card.text && <p className="mcp-app-card__fallback">{card.text}</p>}
    {actions.api === undefined && <p>{t(actions.readOnly ? "mcpApps.readOnly" : card.localOnly && !actions.local ? "mcpApps.localOnly" : "mcpApps.unavailable")}</p>}
    <div ref={container} className="mcp-app-card__surface" style={{ height: failed || actions.api === undefined ? 0 : fullscreen ? undefined : height }} />
  </dialog>;
}
