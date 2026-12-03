import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The Orchestrator regression workflow runs the Expo template check with node:test.
    exclude: [...configDefaults.exclude, "scripts/partner-carplay-config.test.cjs"],
    // Large image buffers and mounted native views share the Windows runner's
    // CPU and memory. Keep their original data and deadlines without overlap.
    ...(process.env.GITHUB_ACTIONS === "true" && process.platform === "win32"
      ? { fileParallelism: false } : {})
  }
});
