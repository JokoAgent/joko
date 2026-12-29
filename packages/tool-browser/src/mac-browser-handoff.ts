import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix } from "node:path";
import { promisify } from "node:util";
import type { BrowserContext, CDPSession } from "playwright-core";
import { userDataDirFor, type ChromiumKind } from "./real-profile.js";

const run = promisify(execFile);
const applicationKinds = new Map<string, ChromiumKind>([
  ["google chrome.app", "chrome"], ["microsoft edge.app", "edge"], ["brave browser.app", "brave"], ["chromium.app", "chromium"]
]);
const newTabs = new Set(["chrome://newtab", "chrome://new-tab-page", "chrome://new-tab-page-third-party",
  "edge://newtab", "brave://newtab", "vivaldi://newtab", "opera://startpage"]);

function isNewTab(value: string) {
  try {
    const url = new URL(value);
    return !url.username && !url.password && (url.pathname === "/" || !url.pathname)
      && newTabs.has(url.protocol + "//" + url.host);
  } catch { return false; }
}

function bundle(executable: string) {
  return /^(\/.+\.app)\/Contents\/MacOS\/[^/\r\n]+$/u.exec(executable)?.[1];
}

/** ps separates argv with spaces, including unquoted spaces inside a profile path. */
export function hasDefaultMacProfile(output: string, executable: string, home = homedir()): boolean {
  const kind = applicationKinds.get(posix.basename(bundle(executable) ?? "").toLowerCase());
  const standard = kind && userDataDirFor(kind, "darwin", home);
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const prefix = line.startsWith('"' + executable + '"') ? '"' + executable + '"' : executable;
    if (!line.startsWith(prefix) || line.length > prefix.length && !/\s/u.test(line[prefix.length]!)) continue;
    const args = line.slice(prefix.length);
    if (/^\s+Helper(?:\s|$)/u.test(args) || /\s--type(?:=|\s)/u.test(args)) continue;
    const profile = /\s--user-data-dir(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(.+?)(?=\s+--|$))/u.exec(args);
    const directory = (profile?.[1] ?? profile?.[2] ?? profile?.[3])?.trim();
    if (!directory || standard && posix.resolve(directory) === posix.resolve(standard)) return true;
  }
  return false;
}

interface HandoffSystem {
  appFor(executable: string): string | undefined;
  running(executable: string): Promise<boolean | undefined>;
  open(app: string, url?: string): Promise<void>;
}
const system: HandoffSystem = {
  appFor(executable) {
    const app = bundle(executable);
    return app && existsSync(app) ? app : undefined;
  },
  async running(executable) {
    const { stdout } = await run("/bin/ps", ["-axww", "-o", "command="], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim() ? hasDefaultMacProfile(stdout, executable) : undefined;
  },
  async open(app, url) {
    await run("/usr/bin/open", ["-n", "-a", app, ...(url ? ["--args", url] : [])], { timeout: 10_000 });
  }
};

interface Target {
  targetId: string; type: string; browserContextId?: string; url: string; openerId?: string;
}
interface Tracked {
  url: string; pendingUntil?: number; linkUntil?: number;
}
interface Options {
  executable: string;
  profile: string;
  allowExternalLinks: boolean;
  blocked(): boolean;
  signal: AbortSignal;
}

/** A private browser session belongs to exactly one external persistent context and its generation. */
export async function startMacBrowserHandoff(context: BrowserContext, options: Options, host: HandoffSystem = system) {
  const app = host.appFor(options.executable);
  const browser = context.browser(), page = context.pages()[0];
  if (!browser || !app || !page || options.signal.aborted) return;
  const session = await browser.newBrowserCDPSession();
  const targets = new Map<string, Tracked>();
  let live = false, disposed = false, reopening = false, intercepting = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    live = false;
    targets.clear();
    options.signal.removeEventListener("abort", dispose);
    context.off("close", dispose);
    // Keep the handler available for in-flight navigations until Chromium stops pausing documents.
    const detach = () => session.detach().catch(() => undefined);
    if (intercepting) void session.send("Fetch.disable").then(detach, detach);
    else void detach();
  };
  if (options.signal.aborted) { dispose(); return; }
  options.signal.addEventListener("abort", dispose, { once: true });
  context.once("close", dispose);
  const valid = () => live && !disposed && !options.signal.aborted && !options.blocked();
  const close = async (targetId: string) => {
    await session.send("Target.closeTarget", { targetId }).catch(() => undefined);
  };
  const reopen = async (id: string, entry: Tracked) => {
    if (reopening || !valid()) return;
    const stillNew = () => valid() && targets.size === 1 && targets.get(id) === entry && isNewTab(entry.url);
    reopening = true;
    try {
      if (await host.running(options.executable) !== false || !stillNew()) return;
      await host.open(app);
      if (stillNew()) await close(id);
    } catch { /* An unknown process state or failed launch leaves the original window untouched. */ }
    finally { reopening = false; }
  };

  let probe: CDPSession | undefined;
  const deadline = setTimeout(dispose, 10_000);
  try {
    // Use Playwright's own pipe, never a port selected from a page or from an external process.
    const { arguments: args } = await session.send("Browser.getBrowserCommandLine");
    const dirs = args.filter(arg => arg.startsWith("--user-data-dir="));
    if (args[0] !== options.executable || dirs.length !== 1 || dirs[0] !== "--user-data-dir=" + options.profile
      || !args.includes("--remote-debugging-pipe") || disposed) { dispose(); return; }
    probe = await context.newCDPSession(page);
    const { targetInfo: original } = await probe.send("Target.getTargetInfo");
    if (disposed || page.isClosed()) { dispose(); return; }
    const observe = (target: Target, created: boolean) => {
      if (disposed || target.type !== "page" || target.browserContextId !== original.browserContextId) return;
      const { targetId: id, url } = target;
      if (/^(chrome-extension|devtools|chrome-untrusted):/iu.test(url)) { targets.delete(id); return; }
      const previous = targets.get(id);
      // A navigation permanently retires the earlier candidate, even if it later returns to the same URL.
      if (previous?.url === url && !target.openerId) return;
      const entry: Tracked = { url };
      targets.set(id, entry);
      if (!valid() || target.openerId) return;
      if (created && !previous && options.allowExternalLinks && /^https?:\/\//iu.test(url)) {
        entry.linkUntil = Date.now() + 10_000;
      } else if (targets.size === 1) {
        if (created && !previous && !url) entry.pendingUntil = Date.now() + 2000;
        else if (isNewTab(url) && (created && !previous || previous?.pendingUntil !== undefined && Date.now() <= previous.pendingUntil)) {
          void reopen(id, entry);
        }
      }
    };
    session.on("Target.targetCreated", ({ targetInfo }) => observe(targetInfo, true));
    session.on("Target.targetInfoChanged", ({ targetInfo }) => observe(targetInfo, false));
    session.on("Target.targetDestroyed", ({ targetId }) => { targets.delete(targetId); });
    await session.send("Target.setDiscoverTargets", { discover: true });
    if (disposed) return;
    if (options.allowExternalLinks) {
      session.on("Fetch.requestPaused", ({ requestId, frameId, request }) => {
        const resume = () => session.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
        const entry = targets.get(frameId);
        const until = entry?.linkUntil;
        if (entry) delete entry.linkUntil;
        if (!entry || !until || Date.now() > until || !valid() || request.method !== "GET"
          || request.url !== entry.url.split("#")[0] && request.url !== entry.url
          || Object.entries(request.headers).some(([key, value]) => key.toLowerCase() === "referer" && value)) {
          void resume(); return;
        }
        let url: URL;
        try { url = new URL(entry.url); } catch { void resume(); return; }
        if (url.username || url.password) { void resume(); return; }
        void host.open(app, url.href).then(async () => {
          if (!valid() || targets.get(frameId) !== entry) { await resume(); return; }
          await session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
          if (valid() && targets.get(frameId) === entry) await close(frameId);
        }).catch(resume);
      });
      intercepting = true;
      await session.send("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Request" }] });
    }
    live = !disposed;
    return live;
  } catch { dispose(); }
  finally { clearTimeout(deadline); await probe?.detach().catch(() => undefined); }
}
