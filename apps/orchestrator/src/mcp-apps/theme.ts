import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-bridge";

/** Only dual-scheme pages opt in. Keep fixed schemes and page-defined tokens intact. */
export function withAppTheme(html: string, context: McpUiHostContext): string {
  if (context.theme !== "light" && context.theme !== "dark") return html;
  const colors = Object.fromEntries(Object.entries(context.styles?.variables ?? {})
    .filter(([name, value]) => /^--color-[\w-]+$/u.test(name) && typeof value === "string" && value.length <= 256));
  const initial = JSON.stringify({ theme: context.theme, colors }).replaceAll("<", "\\u003c");
  const script = `<script>(() => {
    const root = document.documentElement;
    const schemes = [getComputedStyle(root).colorScheme, ...Array.from(document.querySelectorAll('meta[name="color-scheme"]'), item => item.content)];
    if (!schemes.some(value => /\\blight\\b/i.test(value) && /\\bdark\\b/i.test(value))) return;
    const state = ${initial};
    const owned = new Map();
    function apply() {
      root.style.colorScheme = state.theme;
      const style = getComputedStyle(root);
      for (const [name, value] of Object.entries(state.colors)) {
        if (!/^--color-[\\w-]+$/.test(name) || typeof value !== 'string' || value.length > 256 || !CSS.supports('color', value)) continue;
        if (owned.has(name) ? root.style.getPropertyValue(name) !== owned.get(name) : style.getPropertyValue(name).trim()) continue;
        root.style.setProperty(name, value);
        owned.set(name, root.style.getPropertyValue(name));
      }
    }
    apply();
    addEventListener('message', event => {
      if (event.source !== parent || event.data?.jsonrpc !== '2.0' || event.data.method !== 'ui/notifications/host-context-changed') return;
      const patch = event.data.params;
      if (patch?.theme === 'light' || patch?.theme === 'dark') state.theme = patch.theme;
      if (patch?.styles?.variables) state.colors = { ...state.colors, ...patch.styles.variables };
      apply();
    });
  })()</script>`;
  return html.replace(/<\/head\s*>/iu, end => script + end);
}
