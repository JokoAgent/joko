import { EventEmitter } from "node:events";
import type { BrowserContext } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { hasDefaultMacProfile, startMacBrowserHandoff } from "./mac-browser-handoff.js";

const app = "/Applications/Google Chrome.app";
const executable = app + "/Contents/MacOS/Google Chrome";
const profile = "/Users/Test Account/Library/Application Support/Joko/Managed";
const args = [executable, "--remote-debugging-pipe", "--user-data-dir=" + profile];
const blank = "chrome://newtab/";
const link = "https://example.test/one";
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

async function setup(input: { args?: string[]; proxied?: boolean; missing?: boolean } = {}) {
  const life = new AbortController();
  const events = new EventEmitter();
  const detach = vi.fn(async () => {});
  const created = (targetId: string, url: string, extra = {}) => events.emit("Target.targetCreated", {
    targetInfo: { targetId, type: "page", browserContextId: "owner", url, ...extra }
  });
  const changed = (targetId: string, url: string, extra = {}) => events.emit("Target.targetInfoChanged", {
    targetInfo: { targetId, type: "page", browserContextId: "owner", url, ...extra }
  });
  const destroy = (targetId: string) => events.emit("Target.targetDestroyed", { targetId });
  const request = (frameId: string, requestId: string, extra = {}) => events.emit("Fetch.requestPaused", {
    requestId, frameId, request: { url: link, method: "GET", headers: {}, ...extra }
  });
  const send = vi.fn(async (command: string, _params?: unknown) => {
    if (command === "Browser.getBrowserCommandLine") return { arguments: input.args ?? args };
    if (command === "Target.setDiscoverTargets") created("before", blank);
    return {};
  });
  const context = Object.assign(new EventEmitter(), {
    browser: () => ({ newBrowserCDPSession: async () => Object.assign(events, { send, detach }) }),
    pages: () => [{ isClosed: () => false }],
    newCDPSession: async () => ({ send: async () => ({ targetInfo: { browserContextId: "owner" } }), detach: async () => {} })
  });
  const host = { appFor: () => input.missing ? undefined : app, running: vi.fn(async (): Promise<boolean | undefined> => false),
    open: vi.fn(async (_app: string, _url?: string) => {}) };
  const options = { executable, profile, signal: life.signal, allowExternalLinks: !input.proxied, blocked: () => false };
  const installed = await startMacBrowserHandoff(context as unknown as BrowserContext, options, host);
  return { installed, options, host, created, changed, destroy, send, request, life, detach, context };
}

describe("macOS managed browser handoff", () => {
  it("recognizes the original main process with implicit or explicit default data, not helpers, lookalikes or another profile", () => {
    const home = "/Users/Test Account", standard = home + "/Library/Application Support/Google/Chrome";
    const running = (line: string) => hasDefaultMacProfile(line, executable, home);
    expect(running(executable + " --type=renderer\n" + executable + " Helper --x\n" + args.join(" "))).toBe(false);
    expect(running(executable + " --profile-directory=Default")).toBe(true);
    expect(running('"' + executable + '" --user-data-dir="' + standard + '" --other')).toBe(true);
    expect(running(executable + " --user-data-dir " + standard + " --new-window")).toBe(true);
    expect(running(executable + " --user-data-dir=" + standard + " Extra --other")).toBe(false);
  });

  it("requires the exact executable, private pipe and one matching managed profile before watching", async () => {
    for (const options of [{ missing: true }, { args: [executable + " Dev", ...args.slice(1)] }, { args: args.slice(0, 1) },
      { args: [...args, "--user-data-dir=/other"] }, { args: [executable, args[2]!] }, { args: args.map(arg => arg.replace("Managed", "Managed2")) }]) {
      const f = await setup(options);
      expect(f.installed).toBeFalsy();
      expect(f.send).not.toHaveBeenCalledWith("Target.setDiscoverTargets", expect.anything());
      expect(f.host.open).not.toHaveBeenCalled();
    }
  });

  it("hands only the first unowned fresh window to the original app, including delayed new tabs and ignoring hidden contexts", async () => {
    const f = await setup();
    expect(f.installed).toBe(true);
    f.created("second", blank); f.destroy("before"); f.destroy("second");
    f.created("extension", "chrome-extension://abc/");
    f.created("preview", blank, { browserContextId: "snapshot" });
    f.created("managed", blank, { openerId: "source" }); f.destroy("managed");
    f.options.blocked = () => true;
    f.created("tool", blank); f.destroy("tool"); f.options.blocked = () => false;
    expect(f.host.running).not.toHaveBeenCalled();
    f.created("external", ""); f.changed("external", "chrome://new-tab-page/");
    f.changed("external", "chrome://new-tab-page/");
    await settle();
    expect(f.host.running).toHaveBeenCalledExactlyOnceWith(executable);
    expect(f.host.open).toHaveBeenCalledExactlyOnceWith(app);
    expect(f.send).toHaveBeenCalledWith("Target.closeTarget", { targetId: "external" });
  });

  it("leaves a window intact if the browser is running, inspection is inconclusive, launch fails or a target changes", async () => {
    const f = await setup({ proxied: true });
    expect(f.send).not.toHaveBeenCalledWith("Fetch.enable", expect.anything());
    f.destroy("before");
    f.host.running.mockResolvedValueOnce(true).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("ps failed"));
    for (const id of ["live", "unknown", "failure"]) { f.created(id, blank); await settle(); f.destroy(id); }
    expect(f.host.open).not.toHaveBeenCalled();
    f.host.open.mockRejectedValueOnce(new Error("launch failed"));
    f.created("failed", blank); await settle(); f.destroy("failed");
    f.created("changed", blank); f.changed("changed", link); f.changed("changed", blank); await settle(); f.destroy("changed");
    f.host.open.mockImplementationOnce(async () => { f.changed("later", link); });
    f.created("later", blank); await settle();
    expect(f.host.open).toHaveBeenCalledTimes(2);
    expect(f.send).not.toHaveBeenCalledWith("Target.closeTarget", expect.anything());
  });

  it("retires a delayed reopen on another page, the two second deadline or a generation change", async () => {
    const f = await setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      f.destroy("before"); f.created("slow", ""); clock.mockReturnValue(2101); f.changed("slow", blank);
      f.destroy("slow"); f.created("a", ""); f.created("b", blank); f.changed("a", blank);
      expect(f.host.running).not.toHaveBeenCalled();
      f.destroy("a"); f.destroy("b"); f.created("single", blank); f.life.abort();
      await settle();
      expect(f.host.running).toHaveBeenCalledOnce();
      expect(f.host.open).not.toHaveBeenCalled();
      expect(f.detach).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); }
  });

  it("releases document interception before detaching even when a navigation races retirement", async () => {
    const f = await setup();
    let release!: () => void;
    const disabled = new Promise<void>(resolve => { release = resolve; });
    f.send.mockImplementationOnce(async () => { await disabled; return {}; });
    f.life.abort();
    expect(f.send).toHaveBeenLastCalledWith("Fetch.disable");
    f.request("managed", "retiring");
    expect(f.send).toHaveBeenLastCalledWith("Fetch.continueRequest", { requestId: "retiring" });
    expect(f.detach).not.toHaveBeenCalled();
    release();
    await settle();
    f.context.emit("close");
    expect(f.detach).toHaveBeenCalledOnce();
    expect(f.host.open).not.toHaveBeenCalled();
  });

  it("hands off one original GET without a referrer and continues every other paused document on the managed path", async () => {
    const f = await setup();
    f.created("link", link + "#heading"); f.request("link", "first"); f.request("link", "duplicate");
    await settle();
    expect(f.host.open).toHaveBeenCalledExactlyOnceWith(app, link + "#heading");
    expect(f.send).toHaveBeenCalledWith("Fetch.failRequest", { requestId: "first", errorReason: "Aborted" });
    expect(f.send).toHaveBeenCalledWith("Target.closeTarget", { targetId: "link" });
    f.created("child", link, { openerId: "parent" }); f.request("child", "opened");
    f.created("post", link); f.request("post", "post", { method: "POST" });
    f.created("redirect", link); f.request("redirect", "changed", { url: link + "2" });
    f.created("nav", link); f.request("nav", "refer", { headers: { Referer: "https://example.test/" } });
    f.created("html", link, { browserContextId: "snapshot" }); f.request("html", "html");
    f.created("bad", link); f.host.open.mockRejectedValueOnce(new Error("open failed")); f.request("bad", "failed");
    await settle();
    for (const requestId of ["duplicate", "opened", "post", "changed", "refer", "html", "failed"]) {
      expect(f.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId });
    }
    expect(f.host.open).toHaveBeenCalledTimes(2);
  });

  it("does not close a replacement, a stale link or a newly controlled target after delivery", async () => {
    const f = await setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      f.created("old", link); clock.mockReturnValue(10101); f.request("old", "expired");
      f.created("first", link); f.request("first", "changed"); f.changed("first", link + "2");
      await settle();
      f.created("second", link); f.request("second", "controlled"); f.options.blocked = () => true;
      await settle();
      expect(f.host.open).toHaveBeenCalledTimes(2);
      for (const requestId of ["expired", "changed", "controlled"]) expect(f.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId });
      expect(f.send).not.toHaveBeenCalledWith("Target.closeTarget", expect.anything());
      f.context.emit("close"); await settle(); expect(f.detach).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); }
  });
});
