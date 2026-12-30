import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppState, BackHandler, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MobileKeyboardAvoidingView, useMobileKeyboardState } from "./MobileKeyboardAvoidingView";
import { randomUUID } from "expo-crypto";
import * as Clipboard from "expo-clipboard";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { entryTransportUnavailable } from "@joko/connection-transport/entries";
import { CapabilitySupport, CreateDeviceTerminalRequestSchema, TerminalStatus, TerminalUpdateKind, type Terminal } from "@joko/contracts";
import type { MobileClient, MobileState } from "./mobile-client";
import type { MobileSettingsColors } from "./MobileSettingsScreen";
import { deviceTerminalHtml } from "./mobile-device-terminal-html";
import terminalRuntime from "./device-terminal-runtime.terminaljs";
import { mobileRadius } from "./mobile-surface-style";

const ANSI = [0x161616, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd, 0xe5e5e5,
  0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xf4f4f4];
const FRAME_CHARACTERS = 24_000;
const MAXIMUM_PENDING_INPUT = 256 * 1024;
const KEEP_ALIVE_MS = 15_000;
const SETUP_RETRY_MS = [900, 2_500] as const;

type TerminalTransport = NonNullable<ReturnType<MobileClient["deviceTerminalTransport"]>>;
type DeviceTerminalReference = { readonly targetDeviceId: string; readonly terminalId: string; readonly generation: bigint };
type Size = { readonly columns: number; readonly rows: number };
type Phase = "connecting" | "ready" | "offline" | "unavailable" | "exited" | "closed";

// Only discovery and the initial lease check are repeatable on this binding.
// Creation, restart, view claim, input and close have their own receipt paths.
async function retryTerminalSetup<T>(signal: AbortSignal, current: () => boolean, run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (!current()) throw new ConnectError("The terminal connection changed.", Code.Canceled);
    try { return await run(); }
    catch (error) {
      const delay = SETUP_RETRY_MS[attempt];
      if (delay === undefined || signal.aborted || !current() || !entryTransportUnavailable(error)) throw error;
      await new Promise<void>(resolve => {
        const resume = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", resume);
          resolve();
        };
        const timer = setTimeout(resume, delay);
        signal.addEventListener("abort", resume, { once: true });
      });
    }
  }
}

interface ViewLifetime {
  readonly abort: AbortController;
  readonly viewId: string;
  readonly binding: TerminalTransport;
  readonly reference: DeviceTerminalReference;
  readonly maximumInputBytes: number;
  readonly maximumSize: Size;
  nextInput: bigint;
  pendingBytes: number;
  tail: Promise<void>;
  ready: boolean;
}

export function MobileDeviceTerminalScreen({ client, state, targetDeviceId, title, colors, chinese, onBack }: {
  readonly client: MobileClient;
  readonly state: MobileState;
  readonly targetDeviceId: string;
  readonly title: string;
  readonly colors: MobileSettingsColors;
  readonly chinese: boolean;
  readonly onBack: () => void;
}) {
  const [browserRevision, reloadBrowser] = useState(0);
  const keyboard = useMobileKeyboardState();
  const { bottom } = useSafeAreaInsets();
  const nonce = useMemo(() => randomUUID(), [colors.dark, browserRevision]);
  const [bridgeToken, setBridgeToken] = useState<string>();
  const [bridgeEpoch, setBridgeEpoch] = useState(0);
  const [foreground, setForeground] = useState(AppState.currentState !== "inactive" && AppState.currentState !== "background");
  const [retry, setRetry] = useState(0);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [terminal, setTerminal] = useState<Terminal>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Let the native editor own the caret during rapid input, including a
  // keyboard-driven PTY resize. Only toolbar edits need to replace its text.
  const [toolbarDraft, setToolbarDraft] = useState<string>();
  const [secret, setSecret] = useState(false);
  const [control, setControl] = useState(false);
  const editor = useRef<TextInput>(null);
  const draftText = useRef("");
  const [clearRevision, setClearRevision] = useState(0);
  const view = useRef<WebView>(null);
  const current = useRef<ViewLifetime | undefined>(undefined);
  const retained = useRef<Terminal | undefined>(undefined);
  const bestSize = useRef<Size | undefined>(undefined);
  const sentSize = useRef<string>("");
  const frameNumber = useRef(0);
  const pendingFrame = useRef<{ id: number; finish: () => void } | undefined>(undefined);
  const cursor = useRef<{ terminalId: string; generation: bigint; sequence: bigint } | undefined>(undefined);
  const creation = useRef<MessageInitShape<typeof CreateDeviceTerminalRequestSchema> | undefined>(undefined);
  const createNew = useRef(false);
  const restart = useRef<{ terminal: DeviceTerminalReference; requestId: string } | undefined>(undefined);
  const closeOnLeave = useRef<(() => void) | undefined>(undefined);
  const ended = useRef(false);
  const source = useMemo(() => ({ html: deviceTerminalHtml(terminalRuntime, nonce, colors.dark === true), baseUrl: "about:blank" }), [nonce, colors.dark]);
  const text = (en: string, zh: string) => chinese ? zh : en;
  const ready = phase === "ready" && foreground && !busy;
  const [displayed, setDisplayed] = useState<ViewLifetime>();
  const acceptsInput = () => ready && displayed !== undefined && current.current === displayed && displayed.ready
    && !displayed.abort.signal.aborted && displayed.binding.current();

  const send = (payload: Record<string, unknown>) => {
    const body = JSON.stringify({ ...payload, token: nonce }).replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
    view.current?.injectJavaScript(`window.jokoDeviceTerminal?.(${body}); true;`);
  };

  const renderFrame = (payload: Record<string, unknown>, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const id = ++frameNumber.current;
    const cancel = () => { cleanup(); reject(signal.reason ?? new Error("Terminal stream closed.")); };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      if (pendingFrame.current?.id === id) pendingFrame.current = undefined;
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error("The terminal display did not acknowledge the frame.")); }, 5_000);
    pendingFrame.current = { id, finish: () => { cleanup(); resolve(); } };
    signal.addEventListener("abort", cancel, { once: true });
    send({ kind: "frame", ...payload, id });
  });

  const loseView = (lifetime: ViewLifetime) => {
    if (current.current !== lifetime || !lifetime.ready || lifetime.abort.signal.aborted) return;
    lifetime.ready = false;
    lifetime.abort.abort();
    setPhase("offline");
    setError(text("The terminal connection was interrupted. Reconnect before sending more input.", "终端连接中断。请重新连接后再输入。"));
  };

  const finishClosed = () => {
    ended.current = true;
    closeOnLeave.current = undefined;
    retained.current = undefined;
    cursor.current = undefined;
    creation.current = undefined;
    restart.current = undefined;
    setDisplayed(undefined); setTerminal(undefined); setError(""); setPhase("closed");
    send({ kind: "discard" });
  };

  const resize = (lifetime: ViewLifetime) => {
    const size = bestSize.current;
    if (!size || !lifetime.ready || lifetime.abort.signal.aborted) return;
    const columns = Math.min(size.columns, lifetime.maximumSize.columns);
    const rows = Math.min(size.rows, lifetime.maximumSize.rows);
    const key = `${lifetime.viewId}:${columns}:${rows}`;
    if (sentSize.current === key) return;
    sentSize.current = key;
    lifetime.tail = lifetime.tail.then(async () => {
      if (current.current !== lifetime || lifetime.abort.signal.aborted) return;
      await lifetime.binding.request(lifetime.abort.signal, (api, signal) => api.resizeDeviceTerminal({ terminal: lifetime.reference,
        viewId: lifetime.viewId, columns, rows }, { signal }));
    }).catch(() => loseView(lifetime));
  };

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => { onBack(); return true; });
    return () => subscription.remove();
  }, [onBack]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", value => setForeground(value === "active"));
    return () => { subscription.remove(); closeOnLeave.current?.(); };
  }, []);

  const clearDraft = () => {
    draftText.current = "";
    setToolbarDraft(undefined);
    setClearRevision(value => value + 1);
  };
  // React Native advances its event count after onChangeText returns. Clear
  // with that count so the editor also drops a locally consumed Ctrl key.
  useLayoutEffect(() => { editor.current?.clear(); }, [clearRevision]);
  useEffect(() => {
    if (ready) return;
    clearDraft(); setSecret(false); setControl(false);
  }, [ready]);

  useEffect(() => {
    if (!foreground || bridgeToken !== nonce || ended.current) return;
    const binding = client.deviceTerminalTransport();
    if (!binding) {
      setError(text("Reconnect to the original Joko node to open this terminal.", "请重新连接原 Joko 节点后再打开终端。"));
      setPhase("offline");
      return;
    }
    const abort = new AbortController();
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    const palette = { ansiRgb: ANSI, foregroundRgb: colors.dark ? 0xf4f4f4 : 0x17120a,
      backgroundRgb: colors.dark ? 0x161616 : 0xffffff, cursorRgb: 0xff9800 };
    const active = () => !abort.signal.aborted && binding.current();
    let setup: "capabilities" | "list" | "open" | "confirm" | undefined = "capabilities";
    setPhase("connecting"); setError("");
    void binding.request(abort.signal, async (api, signal) => {
      const caps = await retryTerminalSetup(signal, active, () => api.getDeviceTerminalCapabilities({ targetDeviceId }, { signal }));
      if (!active()) return;
      if (caps.support !== CapabilitySupport.SUPPORTED || caps.maximumColumns < 2 || caps.maximumRows < 1 || caps.maximumInputBytes < 4) {
        setError(text("No interactive shell is available on this computer.", "此电脑没有可用的交互式 Shell。"));
        setPhase("unavailable"); return;
      }
      setup = "list";
      const list = await retryTerminalSetup(signal, active, () => api.listDeviceTerminals({ targetDeviceId }, { signal }));
      if (!active()) return;
      setup = "open";
      const original = retained.current;
      const size = bestSize.current;
      const originalRestart = restart.current;
      // The list can already contain our unacknowledged shell as well as
      // other active shells. Only the original receipt identifies ours.
      const found = originalRestart ? (await api.restartDeviceTerminal(originalRestart, { signal })).terminal
        : original ? list.terminals.find(row => row.id === original.id && row.generation === original.generation)
        : creation.current || createNew.current ? undefined
        : list.terminals.find(row => row.status === TerminalStatus.RUNNING) ?? list.terminals[0];
      if (!active()) return;
      if (original && !found) {
        // A retired grant cannot start a second shell during reconnect.
        finishClosed(); return;
      }
      const createOriginal = () => api.createDeviceTerminal(creation.current ??= {
        targetDeviceId, requestId: randomUUID(), initialPalette: palette, shellId: "",
        columns: size ? Math.min(size.columns, caps.maximumColumns) : 0, rows: size ? Math.min(size.rows, caps.maximumRows) : 0
      }, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      const row = found ?? (await createOriginal()).terminal;
      if (!active()) return;
      if (!row || row.targetId !== targetDeviceId || row.sessionId !== "" || !row.id || row.generation < 1n) throw new Error("Invalid terminal identity.");
      if (originalRestart && (row.id !== originalRestart.terminal.terminalId || row.generation <= originalRestart.terminal.generation)) {
        throw new Error("The terminal restart did not identify a new generation of the original terminal.");
      }
      retained.current = row; setTerminal(row);
      creation.current = undefined;
      createNew.current = false;
      const reference = { targetDeviceId, terminalId: row.id, generation: row.generation };
      restart.current = undefined;
      closeOnLeave.current = () => {
        void binding.request(AbortSignal.timeout(8_000), (activeApi, closing) => activeApi.closeDeviceTerminal({ terminal: reference }, { signal: closing })).catch(() => undefined);
      };
      setup = "confirm";
      const confirmation = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
      await retryTerminalSetup(confirmation, active, () => api.keepDeviceTerminalAlive({ terminal: reference }, { signal: confirmation }));
      confirmation.throwIfAborted();
      if (!active()) return;
      setup = undefined;
      const viewId = randomUUID();
      const saved = cursor.current;
      const lifetime: ViewLifetime = { abort, viewId, reference, binding, nextInput: 1n, pendingBytes: 0,
        maximumInputBytes: caps.maximumInputBytes, maximumSize: { columns: caps.maximumColumns, rows: caps.maximumRows }, tail: Promise.resolve(), ready: false };
      current.current = lifetime;
      setDisplayed(lifetime);
      let claimed = false;
      let minimumAppearance = 1n;
      for await (const { update: event } of api.watchDeviceTerminal({ terminal: reference, appearance: { viewId, viewRevision: 1n, palette },
        afterSequence: saved?.terminalId === row.id && saved.generation === row.generation ? saved.sequence : undefined }, { signal })) {
        if (!active()) return;
        if (!event) throw new Error("The terminal stream returned an empty update.");
        const descriptor = event.terminal;
        if (descriptor && (descriptor.id !== row.id || descriptor.targetId !== targetDeviceId || descriptor.generation !== row.generation)) {
          throw new Error("The original terminal changed.");
        }
        // Retire input immediately. A pending paste or rejected write can
        // finish while the display is still acknowledging the last frame.
        if (descriptor && descriptor.status !== TerminalStatus.RUNNING) lifetime.ready = false;
        const resetting = event.kind === TerminalUpdateKind.RESET;
        const output = (resetting ? event.activeColorOverrides ?? "" : "") + event.data;
        // Advance the resume cursor only after the WebView has applied every part of the frame.
        cursor.current = undefined;
        let end = 0;
        do {
          const start = end;
          end = Math.min(output.length, start + FRAME_CHARACTERS);
          if (end < output.length && /[\ud800-\udbff]/u.test(output[end - 1]!)) end -= 1;
          await renderFrame({ data: output.slice(start, end), reset: resetting && start === 0, columns: descriptor?.columns, rows: descriptor?.rows }, signal);
        } while (end < output.length);
        if (!active()) return;
        cursor.current = { terminalId: row.id, generation: row.generation, sequence: event.sequence };
        if (descriptor) { retained.current = descriptor; setTerminal(descriptor); }
        if (retained.current?.status !== TerminalStatus.RUNNING) {
          lifetime.ready = false;
          setPhase("exited");
        } else if (!claimed) {
          if (event.appearanceRevision < minimumAppearance) continue;
          const control = await api.claimDeviceTerminalView({ terminal: reference, expectedAppearanceRevision: event.appearanceRevision,
            appearance: { palette, viewId, viewRevision: 2n } }, { signal });
          if (!active()) return;
          if (!control.accepted) { minimumAppearance = control.appearanceRevision; continue; }
          claimed = true;
          lifetime.ready = true;
          setPhase("ready");
          resize(lifetime);
          let checking = false;
          keepAlive = setInterval(() => {
            if (!active() || !lifetime.ready || checking) return;
            checking = true;
            void binding.request(AbortSignal.any([abort.signal, AbortSignal.timeout(8_000)]), (activeApi, heartbeat) =>
              activeApi.keepDeviceTerminalAlive({ terminal: reference }, { signal: heartbeat })).catch(() => loseView(lifetime)).finally(() => { checking = false; });
          }, KEEP_ALIVE_MS);
        }
      }
      if (active() && retained.current?.status === TerminalStatus.RUNNING) throw new Error("The terminal stream ended.");
    }).catch(reason => {
      if (abort.signal.aborted) return;
      if (current.current?.abort === abort) current.current.ready = false;
      const code = ConnectError.from(reason).code;
      if (code === Code.NotFound && retained.current) {
        abort.abort();
        finishClosed();
      } else if (code === Code.PermissionDenied || code === Code.Unauthenticated || code === Code.Unimplemented || code === Code.NotFound) {
        send({ kind: "discard" }); cursor.current = undefined;
        if (code === Code.Unimplemented) setError(text("Update Joko on this computer to open its terminal.", "更新此电脑上的 Joko 后即可打开终端。"));
        if (code === Code.Unauthenticated) setError(text("This pairing is unavailable. Reconnect to the original Joko node.", "此配对不可用。请重新连接原 Joko 节点。"));
        if (code === Code.NotFound) setError(text("The selected Joko node does not own this computer’s terminal.", "所选 Joko 节点不管理这台电脑的终端。"));
        setPhase("unavailable");
      } else {
        if (!binding.current()) setError(text("The paired connection changed. Reconnect to the original node.", "配对连接已变更。请重新连接原节点。"));
        else if (setup === "capabilities") setError(text("Could not check terminal support on this computer.", "无法检查这台电脑的终端支持情况。"));
        else if (setup === "list") setError(text("Could not load the terminals on this computer.", "无法加载这台电脑的终端列表。"));
        else if (setup === "open") setError(text("Could not open the terminal on this computer.", "无法打开这台电脑上的终端。"));
        else if (setup === "confirm") setError(text("Could not confirm the original terminal. Reconnect to try again.", "无法确认原终端的状态。请重新连接后再试。"));
        setPhase("offline");
      }
    }).finally(() => clearInterval(keepAlive));
    return () => { abort.abort(); clearInterval(keepAlive); if (current.current?.abort === abort) current.current = undefined; };
  }, [client, state.activeProfileId, state.status, state.owner?.generation, bridgeEpoch, bridgeToken, foreground, nonce, retry, targetDeviceId, colors.dark]);

  const input = (data: string) => {
    const lifetime = displayed;
    if (!lifetime || !acceptsInput() || data.length === 0) return;
    const budget = data.length * 4;
    if (lifetime.pendingBytes + budget > MAXIMUM_PENDING_INPUT) { loseView(lifetime); return; }
    lifetime.pendingBytes += budget;
    const chunkLength = Math.floor(lifetime.maximumInputBytes / 4);
    const characters = Array.from(data);
    lifetime.tail = lifetime.tail.then(async () => {
      for (let offset = 0; offset < characters.length; offset += chunkLength) {
        if (current.current !== lifetime || !lifetime.ready || lifetime.abort.signal.aborted) return;
        const next = await lifetime.binding.request(lifetime.abort.signal, (api, signal) => api.writeDeviceTerminal({ terminal: lifetime.reference,
          writerId: lifetime.viewId, inputSequence: lifetime.nextInput, data: characters.slice(offset, offset + chunkLength).join("") }, { signal }));
        if (next.nextInputSequence !== lifetime.nextInput + 1n) throw new Error("Invalid terminal acknowledgement.");
        lifetime.nextInput = next.nextInputSequence;
      }
    }).catch(() => loseView(lifetime)).finally(() => { lifetime.pendingBytes -= budget; });
  };

  const onMessage = (event: WebViewMessageEvent) => {
    if (event.nativeEvent.data.length > MAXIMUM_PENDING_INPUT) return;
    let message: { token?: unknown; kind?: unknown; id?: unknown; columns?: number; rows?: number };
    try { message = JSON.parse(event.nativeEvent.data); } catch { return; }
    if (!message || message.token !== nonce) return;
    if (message.kind === "ready") { cursor.current = undefined; setBridgeToken(nonce); setBridgeEpoch(value => value + 1); }
    if (message.kind === "rendered" && pendingFrame.current?.id === message.id) pendingFrame.current?.finish();
    if (message.kind === "size" && Number.isSafeInteger(message.columns) && Number.isSafeInteger(message.rows) && message.columns! >= 2 && message.rows! >= 1) {
      bestSize.current = { columns: message.columns!, rows: message.rows! };
      const lifetime = current.current;
      if (lifetime) resize(lifetime);
    }
  };

  const close = async () => {
    const lifetime = current.current;
    if (busy || !lifetime || lifetime !== displayed || lifetime.abort.signal.aborted) return;
    // Close owns this generation now. Retire the view before the keyboard
    // collapses: a late resize, stream end or heartbeat cannot report a
    // disconnect over a confirmed close. Leaving must not close it twice.
    ended.current = true;
    closeOnLeave.current = undefined;
    lifetime.ready = false;
    lifetime.abort.abort();
    setBusy(true);
    setError("");
    try {
      await lifetime.binding.request(AbortSignal.timeout(8_000), (api, signal) => api.closeDeviceTerminal({ terminal: lifetime.reference }, { signal }));
      finishClosed();
    } catch {
      // Reconnect may only look up this terminal and generation. Do not
      // declare it closed or create another shell on a lost receipt.
      ended.current = false;
      setPhase("offline");
      setError(text("Could not confirm terminal closure. Reconnect to check its status.", "无法确认终端是否已关闭。请重新连接以查看状态。"));
    }
    finally { setBusy(false); }
  };

  const shortcut = (sequence: string, text = draftText.current) => {
    if (!acceptsInput()) return;
    input(text + sequence);
    clearDraft(); setControl(false);
    if (sequence === "\x03" || sequence === "\r") setSecret(false);
  };
  const changeDraft = (value: string) => {
    if (!acceptsInput()) return;
    const draft = draftText.current;
    if (control && value.startsWith(draft) && value.length === draft.length + 1) {
      const key = value.at(-1)!.toUpperCase();
      const code = key.charCodeAt(0);
      if (key === "?" || key.length === 1 && code >= 64 && code <= 95) {
        shortcut(key === "?" ? "\x7f" : String.fromCharCode(code - 64), key === "C" ? "" : draft);
        return;
      }
    }
    draftText.current = value;
    if (toolbarDraft !== undefined) setToolbarDraft(value);
  };
  const backspace = () => {
    if (!acceptsInput()) return;
    if (!draftText.current) return shortcut("\x7f");
    draftText.current = Array.from(draftText.current).slice(0, -1).join("");
    setToolbarDraft(draftText.current);
  };
  const button = (label: string, action: () => void, { disabled = false, selected, testID, caption = label }:
    { disabled?: boolean; selected?: boolean; testID?: string; caption?: string } = {}) => <Pressable key={label}
    accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, selected }} testID={testID}
    disabled={disabled} onPress={action} style={[styles.button, { borderColor: selected ? colors.accent : colors.border }, disabled && styles.disabled]}>
    <Text style={{ color: colors.ink }}>{caption}</Text></Pressable>;
  return <MobileKeyboardAvoidingView style={[styles.page, { backgroundColor: colors.canvas ?? colors.background }]}
    testID="deviceTerminal.screen" keyboard={keyboard} consumedBottomInset={bottom}>
    <View style={styles.toolbar}>{button(text("Back", "返回"), onBack, { testID: "deviceTerminal.back" })}
      <View style={styles.titleArea}><Text accessibilityRole="header" style={[styles.title, { color: colors.ink }]}>{title}</Text>
        {terminal && <Text style={{ color: colors.muted }}>{terminal.shellLabel}</Text>}</View>
      {terminal && button(text("Close terminal", "关闭终端"), () => void close(), { disabled: busy || phase !== "ready" && phase !== "exited" })}</View>
    <WebView testID="deviceTerminal.output" key={nonce} ref={view} source={source} originWhitelist={["*"]} onShouldStartLoadWithRequest={request => request.url === "about:blank"}
      javaScriptEnabled javaScriptCanOpenWindowsAutomatically={false} domStorageEnabled={false} allowFileAccess={false}
      allowFileAccessFromFileURLs={false} allowUniversalAccessFromFileURLs={false} mediaCapturePermissionGrantType="deny"
      mixedContentMode="never" setSupportMultipleWindows={false} dataDetectorTypes={["none"]} textInteractionEnabled onMessage={onMessage}
      onContentProcessDidTerminate={() => reloadBrowser(value => value + 1)} onRenderProcessGone={() => reloadBrowser(value => value + 1)} style={styles.page} />
    {phase !== "ready" && <View style={styles.toolbar}>
      <Text accessibilityRole="text" style={[styles.status, { color: colors.muted }]}>{error || (phase === "connecting" ? text("Opening terminal…", "正在打开终端…")
        : phase === "unavailable" ? text("Device terminals are unavailable. Check this computer’s Remote Desktop settings.", "设备终端不可用。请检查此电脑的远程桌面设置。")
        : phase === "exited" || phase === "closed" ? text("Terminal ended.", "终端已结束。") : text("Terminal disconnected.", "终端连接已断开。"))}</Text>
      {phase !== "connecting" && button(phase === "exited" ? text("Restart terminal", "重启终端")
        : phase === "closed" ? text("New terminal", "新建终端") : text("Reconnect", "重新连接"), () => {
        if (phase === "exited" && terminal) {
          restart.current ??= { terminal: { targetDeviceId, terminalId: terminal.id, generation: terminal.generation }, requestId: randomUUID() };
        } else if (phase === "closed") {
          createNew.current = true;
          retained.current = undefined; cursor.current = undefined; creation.current = undefined; setTerminal(undefined);
        }
        ended.current = false;
        setRetry(value => value + 1);
      }, { disabled: busy })}
    </View>}
    <View>
      <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} contentContainerStyle={styles.keys}>
        {button("Ctrl", () => { setControl(value => !value); editor.current?.focus(); }, { disabled: !ready, selected: control })}
        {button(text("Secure input", "隐私输入"), () => { setSecret(value => !value); editor.current?.focus(); }, { disabled: !ready, selected: secret })}
        {button("Ctrl+C", () => shortcut("\x03", ""), { disabled: !ready })}
        {button("Tab", () => shortcut("\t"), { disabled: !ready })}
        {button("Esc", () => shortcut("\x1b"), { disabled: !ready })}
        {button(text("Backspace", "退格"), backspace, { disabled: !ready, caption: "⌫" })}
        {button(text("Up", "上"), () => shortcut("\x1b[A"), { disabled: !ready, caption: "↑" })}
        {button(text("Down", "下"), () => shortcut("\x1b[B"), { disabled: !ready, caption: "↓" })}
        {button(text("Left", "左"), () => shortcut("\x1b[D"), { disabled: !ready, caption: "←" })}
        {button(text("Right", "右"), () => shortcut("\x1b[C"), { disabled: !ready, caption: "→" })}
        {button(text("Paste", "粘贴"), () => { if (!acceptsInput()) return; void Clipboard.getStringAsync().then(value => {
          if (value && acceptsInput()) shortcut(value);
        }).catch(() => undefined); }, { disabled: !ready })}
        {button(text("Clear display", "清屏"), () => send({ kind: "clear" }))}
      </ScrollView>
      <View style={styles.toolbar}>
        <TextInput ref={editor} testID="deviceTerminal.input" accessibilityLabel={text("Terminal input", "终端输入")}
          placeholder={secret ? text("Secure input", "隐私输入") : control ? text("Type a control key", "输入控制键") : text("Terminal input", "终端输入")}
          placeholderTextColor={colors.muted} style={[styles.input, { color: colors.ink, borderColor: colors.border }]}
          value={toolbarDraft} onChangeText={changeDraft} onSubmitEditing={event => shortcut("\r", event.nativeEvent.text)} secureTextEntry={secret}
          textContentType="none" smartInsertDelete={false}
          autoCapitalize="none" autoComplete="off" autoCorrect={false} spellCheck={false} returnKeyType="send" submitBehavior="submit" editable={ready} />
        {button(text("Send", "发送"), () => shortcut("\r"), { disabled: !ready, testID: "deviceTerminal.send" })}
      </View>
    </View>
  </MobileKeyboardAvoidingView>;
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  toolbar: { alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: 6, padding: 8 },
  keys: { alignItems: "center", gap: 6, paddingHorizontal: 8 },
  titleArea: { flex: 1 },
  title: { fontSize: 16, fontWeight: "600" },
  status: { flex: 1, fontSize: 13 },
  button: { borderWidth: 1, borderRadius: mobileRadius.control, minHeight: 44, justifyContent: "center", paddingHorizontal: 8 },
  input: { flex: 1, minHeight: 44, borderWidth: 1, borderRadius: mobileRadius.control, paddingHorizontal: 8 },
  disabled: { opacity: 0.45 }
});
