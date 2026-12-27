import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { Monitor, Smartphone, Tablet, Tv } from "lucide-react";
import { EXTENSION_LIVE_SCREEN_PERMISSION, type ExtensionLiveScreen, type ExtensionLiveScreenLease } from "@joko/contracts";
import {
  screenIdentity, type ScreenInput, type ScreenSettings, type TaskScreenAccess, type TaskScreenLease
} from "../extension-live-screen.js";
import type { ExtensionCardApi, ExtensionCatalogEntryView } from "../model.js";
import type { Translator } from "./types.js";
import { Button, IconButton, Modal } from "./ui.js";
import "./task-live-screens.css";

interface ScreenProps {
  readonly sessionId: string;
  readonly generation: bigint;
  readonly read?: () => ExtensionCardApi | undefined;
  readonly extensions: readonly ExtensionCatalogEntryView[];
  readonly t: Translator;
}

export function TaskLiveScreens(props: ScreenProps) {
  const allowed = props.extensions?.filter(item => item.installed && item.enabled && item.owner.kind === "resource"
    && (item.setup.state === "ready" || item.setup.state === "notRequired")
    && item.permissions.some(p => p.id === EXTENSION_LIVE_SCREEN_PERMISSION && p.granted));
  if (!allowed?.length) return null;
  const key = JSON.stringify(allowed.map(item => [item.id, item.revision.toString()]));
  return <ScreenButtons key={key} {...props} extensions={allowed} />;
}

interface Selection {
  readonly document: Document;
  readonly screen?: ExtensionLiveScreen;
}

function ScreenButtons({ sessionId, generation, read, extensions, t }: ScreenProps) {
  const latest = useRef(read);
  latest.current = read;
  const [catalog, setCatalog] = useState<{ source: TaskScreenAccess; screens: readonly ExtensionLiveScreen[] }>();
  const [selection, select] = useState<Selection>();
  useLayoutEffect(() => {
    let active: AbortController | undefined, timer: number | undefined, busy = false, started = 0;
    const stop = () => {
      active?.abort();
      active = undefined;
      window.clearTimeout(timer);
      setCatalog(undefined);
      select(undefined);
    };
    const refresh = async () => {
      const owner = active;
      if (!owner || busy || document.hidden) return;
      busy = true;
      started = Date.now();
      window.clearTimeout(timer);
      try {
        const source = latest.current?.()?.taskLiveScreens?.(sessionId, generation);
        if (!source) throw new Error("Missing live-screen transport.");
        const screens = await source.list(owner.signal);
        if (owner !== active) return;
        const admitted = screens.filter(screen => extensions.some(item => item.id === screen.extensionId
          && item.revision === screen.extensionRevision?.value));
        setCatalog(current => ({ source: current?.source.owner === source.owner ? current.source : source, screens: admitted }));
        select(current => current?.screen && !admitted.some(screen => screenIdentity(screen) === screenIdentity(current.screen!))
          ? undefined : current);
      } catch {
        if (owner === active) { setCatalog(undefined); select(undefined); }
      } finally {
        if (owner === active) {
          busy = false;
          timer = window.setTimeout(refresh, 15_000);
        }
      }
    };
    const start = () => {
      if (document.hidden) return stop();
      if (active) return;
      active = new AbortController();
      busy = false;
      void refresh();
    };
    const refocus = () => { if (Date.now() - started >= 3_000) void refresh(); };
    start();
    document.addEventListener("visibilitychange", start);
    window.addEventListener("focus", refocus);
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", start);
    return () => {
      document.removeEventListener("visibilitychange", start);
      window.removeEventListener("focus", refocus);
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", start);
      stop();
    };
  }, [sessionId, generation]);
  useLayoutEffect(() => {
    const owner = catalog?.source.owner;
    const revoke = () => { select(undefined); setCatalog(undefined); };
    if (owner?.aborted) revoke();
    else owner?.addEventListener("abort", revoke);
    return () => owner?.removeEventListener("abort", revoke);
  }, [catalog?.source.owner]);
  if (!catalog?.screens.length) return null;
  const label = (screen: ExtensionLiveScreen) => t("extensions.screen.open", { screen: screen.name, plugin: screen.extensionName });
  const close = () => select(undefined);
  return <>
    {catalog.screens.length > 3
      ? <IconButton label={t("extensions.screen.list")} onClick={event => select({ document: event.currentTarget.ownerDocument })}>
        <Monitor aria-hidden="true" />
      </IconButton>
      : catalog.screens.map(screen => {
        const Icon = screen.platform === "tvos" ? Tv : screen.platform === "ipados" ? Tablet : Smartphone;
        return <IconButton key={screenIdentity(screen)} label={label(screen)}
          onClick={event => select({ document: event.currentTarget.ownerDocument, screen })}>
          <Icon aria-hidden="true" />
        </IconButton>;
      })}
    {selection && <Modal open onClose={close} showClose closeLabel={t("common.close")} ownerDocument={selection.document}
      title={selection.screen?.name ?? t("extensions.screen.list")} description={selection.screen?.extensionName}
      size={selection.screen ? "large" : "small"}>
      {selection.screen
        ? <ScreenViewer source={catalog.source} screen={selection.screen} t={t} />
        : <div className="task-live-screen">{catalog.screens.map(screen =>
          <Button key={screenIdentity(screen)} onClick={() => select({ ...selection, screen })}>{label(screen)}</Button>)}</div>}
    </Modal>}
  </>;
}

type Send = (input: ScreenInput, motion?: boolean) => void;

function ScreenViewer({ source, screen, t }: {
  readonly source: TaskScreenAccess;
  readonly screen: ExtensionLiveScreen;
  readonly t: Translator;
}) {
  const [settings, restart] = useState<ScreenSettings>({ control: false, fps: 30, quality: "auto" });
  const [display, setDisplay] = useState<{ lease: ExtensionLiveScreenLease; ratio: number }>();
  const [failed, setFailed] = useState(false);
  const [text, setText] = useState("");
  const canvas = useRef<HTMLCanvasElement>(null);
  const previous = useRef<Promise<void>>(Promise.resolve());
  const write = useRef<Send | undefined>(undefined);
  const contacts = useRef(new Set<number>());
  useLayoutEffect(() => {
    const surface = canvas.current!, context = surface.getContext("2d")!;
    const owner = new AbortController(), { signal } = owner;
    let lease: TaskScreenLease | undefined, geometry: number | undefined, timer: number | undefined;
    const pending: ScreenInput[] = [];
    let busy = false;
    setText("");
    setFailed(false);
    setDisplay(undefined);
    const retire = () => {
      owner.abort();
      window.clearTimeout(timer);
      surface.width = 0;
      write.current = undefined;
      contacts.current.clear();
    };
    const fail = () => {
      if (signal.aborted) return;
      retire();
      setDisplay(undefined);
      setFailed(true);
    };
    const drain = async () => {
      if (busy || !lease) return;
      busy = true;
      try {
        while (pending.length && !signal.aborted && geometry !== undefined) {
          await lease.input(pending.splice(0, 16), geometry);
        }
      } catch { fail(); } finally { busy = false; }
    };
    const send: Send = (event, motion) => {
      if (!lease?.receipt.control || signal.aborted || geometry === undefined || motion && pending.length >= 4) return;
      if (pending.length >= 24) return fail();
      pending.push(event);
      void drain();
    };
    const release = () => {
      if (contacts.current.size) {
        contacts.current.clear();
        send({ event: { case: "release", value: true } });
      }
    };
    const view = surface.ownerDocument.defaultView;
    view?.addEventListener("blur", release);
    previous.current = previous.current.then(async () => {
      if (signal.aborted) return;
      try {
        lease = await source.open(screen, settings, signal);
        if (signal.aborted) return;
        const receipt = lease.receipt;
        timer = window.setTimeout(fail, 12_000);
        await lease.watch(async frame => {
          const resized = geometry !== frame.geometryRevision || surface.width !== frame.width || surface.height !== frame.height;
          if (resized) {
            write.current = undefined;
            geometry = undefined;
            pending.length = 0;
          }
          const image = await createImageBitmap(new Blob([frame.frame.slice().buffer], { type: frame.mediaType }));
          try {
            signal.throwIfAborted();
            source.owner.throwIfAborted();
            if (image.width !== frame.width || image.height !== frame.height) throw new Error("Invalid screen dimensions.");
            if (resized) {
              surface.width = image.width;
              surface.height = image.height;
            }
            context.drawImage(image, 0, 0);
            if (resized) {
              window.clearTimeout(timer);
              geometry = frame.geometryRevision;
              write.current = send;
              setDisplay({ lease: receipt, ratio: image.width / image.height });
              if (contacts.current.size) window.setTimeout(release, 0);
            }
          } finally { image.close(); }
        });
      } catch { fail(); } finally { await lease?.close(); }
    });
    return () => {
      view?.removeEventListener("blur", release);
      retire();
    };
  }, [source, screen, settings]);
  const lease = display?.lease;
  const touch = (event: PointerEvent<HTMLCanvasElement>, phase: "down" | "move" | "up" | "cancel") => {
    if (!lease?.control || !write.current) return;
    const id = event.pointerId, node = event.currentTarget;
    if (phase === "down") {
      if (event.button !== 0 || contacts.current.size >= lease.maxTouches) return;
      node.focus();
      node.setPointerCapture(id);
      contacts.current.add(id);
    } else if (!contacts.current.has(id)) return;
    if (phase === "up" || phase === "cancel") contacts.current.delete(id);
    const rect = node.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (event.clientX - rect.x) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.y) / rect.height));
    write.current({ event: { case: "touch", value: { touches: [{ pointerId: id, phase, x, y }] } } }, phase === "move");
  };
  return <div className="task-live-screen">
    {!display && (failed
      ? <div role="alert">{t("extensions.screen.disconnected")} <Button onClick={() => restart({ ...settings, control: false })}>{t("common.retry")}</Button></div>
      : <div role="status">{t("common.loading")}</div>)}
    <canvas ref={canvas} hidden={!display} aria-label={screen.name}
      style={{ width: `min(100%, ${52 * (display?.ratio ?? 1)}vh)`, borderRadius: `${100 * (lease?.cornerRadius ?? 0)}%` }}
      tabIndex={lease?.control ? 0 : -1} data-control={!!lease?.control}
      onPointerDown={event => touch(event, "down")} onPointerMove={event => touch(event, "move")}
      onPointerUp={event => touch(event, "up")} onPointerCancel={event => touch(event, "cancel")}
      onLostPointerCapture={event => touch(event, "cancel")}
      onKeyDown={event => {
        if (!lease?.control || !lease.keyboard || event.key === "Escape" || event.key === "Tab" || event.nativeEvent.isComposing
          || !/^[a-zA-Z0-9]{1,32}$/u.test(event.code)) return;
        event.preventDefault();
        event.stopPropagation();
        const modifiers = [event.shiftKey ? "shift" : "", event.ctrlKey ? "control" : "", event.altKey ? "option" : "", event.metaKey ? "command" : ""].filter(Boolean);
        write.current?.({ event: { case: "key", value: { code: event.code, modifiers } } });
      }} />
    {lease && <div className="task-live-screen__actions">
      <Button tone="primary" onClick={() => restart({ ...settings, control: !lease.control })}>
        {t(lease.control ? "extensions.screen.view" : "extensions.screen.control")}
      </Button>
      {lease.video && <>
        <label>{t("extensions.screen.frameRate")}<select value={settings.fps}
          onChange={event => restart({ ...settings, fps: event.target.value === "60" ? 60 : 30 })}>
          <option value="30">30 FPS</option><option value="60">60 FPS</option>
        </select></label>
        <label>{t("extensions.screen.quality")}<select value={settings.quality}
          onChange={event => restart({ ...settings, quality: event.target.value as ScreenSettings["quality"] })}>
          {(["auto", "saver", "hd"] as const).map(value => <option value={value} key={value}>{t(`extensions.screen.${value}`)}</option>)}
        </select></label>
      </>}
    </div>}
    {lease?.control && lease.buttons.length > 0 && <div className="task-live-screen__actions">
      {lease.buttons.map(button => <Button key={button.buttonId}
        onClick={() => write.current?.({ event: { case: "buttonId", value: button.buttonId } })}>{button.label}</Button>)}
    </div>}
    {lease?.control && lease.keyboard && <form onSubmit={event => {
      event.preventDefault();
      if (!text || !write.current) return;
      write.current({ event: { case: "text", value: text } });
      setText("");
    }}>
      <input maxLength={2048} value={text} aria-label={t("extensions.screen.text")} placeholder={t("extensions.screen.text")}
        autoComplete="off" onChange={event => setText(event.target.value)} />
      <Button type="submit" disabled={!text}>{t("extensions.screen.send")}</Button>
    </form>}
  </div>;
}
