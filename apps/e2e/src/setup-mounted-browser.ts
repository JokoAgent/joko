import { chromium, type Browser } from "playwright-core";

export interface SetupMountedBrowser {
  readonly browser: Browser;
  close(onPhase?: (phase: string) => void): Promise<void>;
}

export async function launchSetupMountedBrowser(executablePath: string): Promise<SetupMountedBrowser> {
  const server = await chromium.launchServer({ executablePath, headless: true, host: "127.0.0.1" });
  const stop = async () => {
    const child = server.process();
    // Playwright waits for the child's close event. A descendant can retain its
    // pipes after Chromium exits, so dispose the fixture's pipe ends at exit.
    const closePipes = () => { for (const pipe of child.stdio) pipe?.destroy(); };
    child.once("exit", closePipes);
    try {
      if (child.exitCode !== null || child.signalCode !== null) closePipes();
      await server.kill();
    } finally { child.off("exit", closePipes); }
  };
  let browser: Browser;
  try { browser = await chromium.connect(server.wsEndpoint()); }
  catch (error) { await stop().catch(() => undefined); throw error; }
  return {
    browser,
    async close(onPhase) {
      onPhase?.("browser contexts");
      const contexts = await Promise.allSettled(browser.contexts().map(async context => {
        try { await context.unrouteAll({ behavior: "ignoreErrors" }); }
        finally { await context.close({ reason: "Settings test finished" }); }
      }));
      const failures = contexts.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      onPhase?.("browser process");
      try { await stop(); } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, "Unable to close the settings browser.");
    }
  };
}
