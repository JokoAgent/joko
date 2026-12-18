import { configDefaults, defineConfig } from "vitest/config";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let terminalRuntime: string | undefined;

export default defineConfig({
  plugins: [{ name: "device-terminal-runtime", enforce: "pre", transform(source, id) {
    if (!id.endsWith("/device-terminal-runtime.terminaljs") && !id.endsWith("\\device-terminal-runtime.terminaljs")) return;
    terminalRuntime ??= require("./svg-string-transformer.cjs").testing.buildDeviceTerminalRuntimeModule(source, id);
    return terminalRuntime!.replace(/^module\.exports\s*=/u, "export default");
  } }],
  test: {
    // The Orchestrator and Mobile workflows run the Expo config checks with node:test.
    exclude: [
      ...configDefaults.exclude,
      "scripts/partner-carplay-config.test.cjs",
      "scripts/shortcuts-config.test.cjs",
      "scripts/watch-voice-config.test.cjs"
    ],
    // Large image buffers and mounted native views share the Windows runner's
    // CPU and memory. Keep their original data and deadlines without overlap.
    ...(process.env.GITHUB_ACTIONS === "true" && process.platform === "win32"
      ? { fileParallelism: false } : {})
  }
});
