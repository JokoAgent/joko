export interface DeviceTerminalBrowserRuntime {
  readonly css: string;
  readonly script: string;
}

/** Embed the locally bundled emulator. The page has no node credentials or network access. */
export function deviceTerminalHtml(runtime: DeviceTerminalBrowserRuntime, nonce: string, dark: boolean): string {
  if (!/^[a-f0-9-]{36}$/u.test(nonce) || /<\/style|url\(|@import/iu.test(runtime.css) || /<\/script/iu.test(runtime.script)) {
    throw new Error("Invalid device terminal browser runtime.");
  }
  const background = dark ? "#161616" : "#ffffff";
  const foreground = dark ? "#f4f4f4" : "#17120a";
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; base-uri 'none'; form-action 'none'">
<style>${runtime.css}
html,body,#terminal{margin:0;width:100%;height:100%;overflow:hidden;background:${background};color:${foreground}}
#terminal{box-sizing:border-box;padding:6px}.xterm{height:100%}.xterm-viewport{overscroll-behavior:contain}
</style></head><body><main id="terminal" aria-label="Terminal"></main>
<script nonce="${nonce}">${runtime.script}</script>
<script nonce="${nonce}">
(function () {
  const token = ${JSON.stringify(nonce)};
  const emit = value => window.ReactNativeWebView?.postMessage(JSON.stringify({ token, ...value }));
  const runtime = globalThis.jokoDeviceTerminalRuntime;
  const root = document.getElementById('terminal');
  const terminal = new runtime.Terminal({ disableStdin: true, fontSize: 13, scrollback: 1000, screenReaderMode: true,
    theme: { background: ${JSON.stringify(background)}, foreground: ${JSON.stringify(foreground)}, cursor: '#ff9800' },
    linkHandler: { activate: function () {} } });
  const fit = new runtime.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(root);
  let lastSize;
  const propose = () => {
    const size = fit.proposeDimensions();
    if (!size || !Number.isInteger(size.cols) || !Number.isInteger(size.rows) || size.cols < 2 || size.rows < 1) return;
    const key = size.cols + ':' + size.rows;
    if (key === lastSize) return;
    lastSize = key;
    emit({ kind: 'size', columns: size.cols, rows: size.rows });
  };
  new ResizeObserver(propose).observe(root);
  window.jokoDeviceTerminal = message => {
    if (message.token !== token) return;
    if (message.kind === 'clear') { terminal.clear(); return; }
    if (message.kind === 'discard') { terminal.reset(); return; }
    if (message.kind !== 'frame') return;
    if (message.reset) terminal.reset();
    if (message.columns && message.rows && (terminal.cols !== message.columns || terminal.rows !== message.rows)) {
      terminal.resize(message.columns, message.rows);
    }
    const rendered = () => emit({ kind: 'rendered', id: message.id });
    if (message.data) terminal.write(message.data, rendered); else rendered();
  };
  emit({ kind: 'ready' });
  requestAnimationFrame(propose);
})();
</script></body></html>`;
}
