import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HandoffDriver, InputHandoffSnapshot, NativeAxNode, NativeWindowList } from "@joko/contracts";
import { InputHandoffSession, type HandoffResult } from "../session.js";

const frame = [0, 0, 800, 600];
const node = (ref: string, role: string, title: string, rest: Partial<NativeAxNode> = {}): NativeAxNode =>
  ({ ref, role, title, frame, enabled: true, depth: 1, fp: ref + title, ...rest });
const browser = { pid: 13, app: "Browser", bundleId: "com.apple.Safari" };
const login = "https://login.example.test/account";
const field = (label: string) => node("0.0", "AXTextField", label);
const tick = (count = 1) => vi.advanceTimersByTimeAsync(count * 50);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function testWindow(options: { hint?: string; closed?: boolean; minimized?: boolean; url?: string; activate?: boolean } = {}) {
  const view = { page: true, url: options.url ?? login, controls: [field("Email")], denied: false, activated: options.activate ?? true };
  const window = { windowId: 99, index: 0, title: "Access", focused: true, minimized: !!options.minimized, frame };
  const list: NativeWindowList = { frontmost: browser.pid, apps: [{ ...browser, windows: [window] }] };
  const results: HandoffResult[] = [], published: InputHandoffSnapshot[] = [], events: string[] = [];
  const driver: HandoffDriver = {
    permission: async () => "granted", requestPermission: async () => {}, commandLine: async () => "",
    windows: vi.fn(async () => view.denied ? { frontmost: browser.pid, apps: [{ ...browser, windows: [], controlDenied: true as const }] } : list),
    act: vi.fn(async () => ({ ok: true as const })),
    snapshot: vi.fn(async () => ({ ...browser, frontmost: true, window: { ...window },
      nodes: [node("toolbar", "AXTextField", "Address"), ...(view.page
        ? [node("0", "AXWebArea", "Site", { url: view.url }), ...view.controls] : [])] })),
    raise: vi.fn(async () => {
      events.push("raise"); window.minimized = false;
      return { windowId: window.windowId, frame, activated: view.activated };
    }),
  };
  const session = new InputHandoffSession({
    requestId: "login", purpose: "Confirm account", remoteInput: true, liveView: () => true,
    target: { pid: browser.pid }, hostPid: 7, timeoutMs: 60_000, windowWatchMs: 50, finishingDelayMs: 300,
    completeWhen: { windowClosed: options.closed, urlContains: options.hint },
    driver, publish: step => published.push(step), finish: result => results.push(result),
    onSignInPage: page => { events.push(page.url ?? "covered"); }
  });
  const latest = () => published.at(-1)!;
  const claim = () => session.decide({ kind: "input_handoff", action: "claim", expectedRevision: latest().revision }, { deviceId: "phone" });
  return { session, view, window, list, driver, latest, claim, results, events };
}

it("covers a minimized sign-in before restoring its window and exposes a private remote form without authorizing live control", async () => {
  const f = testWindow({ minimized: true, activate: false });
  await f.session.start();
  expect(f.events.slice(0, 2)).toEqual([login, "raise"]);
  expect(f.latest()).toMatchObject({ directSignIn: true, preferRemoteForm: true, phase: "ready", controls: [{ label: "Email" }] });
  expect(await f.session.bringToFront()).toBe(false);
  expect(await f.session.liveWindow()).toBeNull();
  f.view.activated = true;
  expect(await f.session.bringToFront()).toBe(true);
  expect(await f.session.liveWindow()).toMatchObject({ windowId: 99, pid: browser.pid });
  f.session.cancel();
  expect(await f.session.bringToFront()).toBe(false);
  expect(f.driver.act).not.toHaveBeenCalled();
});

it("tracks only the same renamed window, preserves a held form and confirms three independent reads after the last login field", async () => {
  const f = testWindow();
  await f.session.start();
  f.window.title = "New name";
  f.window.index = 1;
  f.list.apps[0]!.windows.unshift({ ...f.window, index: 0, title: "Access", windowId: 100 });
  f.view.controls = [field("6 digit sign-in code")];
  await tick();
  expect(f.latest()).toMatchObject({ source: { window: "New name" }, controls: [{ contentType: "one-time-code" }] });
  expect(await f.claim()).toBe(true);
  f.view.controls = [node("0.1", "AXTextField", "Password", { secure: true })];
  await tick();
  expect(f.latest().controls).toMatchObject([{ contentType: "one-time-code" }]);
  f.view.page = false;
  await tick(4);
  expect(f.events.at(-1)).toBe(login);
  expect(f.latest().phase).toBe("ready");
  f.view.page = true; f.view.url = ""; f.view.controls = [field("Reply")];
  await tick(4);
  expect(f.latest().phase).toBe("ready");
  f.view.url = "https://app.example.test/inbox";
  await tick(2);
  expect(f.latest().phase).toBe("ready");
  await tick();
  expect(f.latest()).toMatchObject({ phase: "finishing", controls: [] });
  await tick(6);
  expect(f.results).toMatchObject([{ status: "succeeded", reason: "detected", steps: 0 }]);
  const reads = vi.mocked(f.driver.windows).mock.calls.length;
  await tick(4);
  expect(f.driver.windows).toHaveBeenCalledTimes(reads);
});

it("keeps the original form during an unmet completion hint after a claimed live view closes", async () => {
  const f = testWindow({ hint: "/complete" });
  await f.session.start();
  await f.claim();
  await f.session.liveWindow();
  f.view.controls = [field("Compose")];
  f.view.url = "https://app.example.test/pending";
  await f.session.afterLiveView();
  await tick(5);
  expect(f.latest()).toMatchObject({ phase: "ready", controls: [{ label: "Email" }] });
  f.view.url = "https://app.example.test/complete";
  await tick(3);
  expect(f.latest().phase).toBe("finishing");
});

it.each([true, false])("distinguishes confirmed closure from a transient loss or duplicate identity (close hint %s)", async closed => {
  const f = testWindow({ closed });
  await f.session.start();
  const windows = f.list.apps[0]!.windows;
  windows.push({ ...f.window, index: 1 });
  await tick(3);
  expect(f.latest().phase).toBe("ready");
  windows.splice(0, 2);
  await tick();
  windows.push({ ...f.window, minimized: true });
  await tick(2);
  windows[0] = { ...f.window, windowId: 105 };
  await tick();
  expect(f.latest().phase).toBe("ready");
  await tick();
  expect(f.results).toMatchObject([closed ? { status: "succeeded", reason: "detected" } : { status: "failed", failure: "target_gone" }]);
});

it("keeps ordinary forms passive and ends on loss of accessibility instead of reporting closure", async () => {
  const f = testWindow({ url: "https://app.example.test/profile", closed: true });
  await f.session.start();
  expect(f.latest().directSignIn).toBeUndefined();
  expect(f.driver.raise).not.toHaveBeenCalled();
  f.view.denied = true;
  await tick();
  expect(f.results).toMatchObject([{ status: "failed", failure: "permission" }]);
});

it("does not treat a brief gap or a missing browser page as a completed form", async () => {
  const f = testWindow({ url: "https://app.example.test/profile" });
  await f.session.start();
  f.view.controls = [];
  await tick(2);
  f.view.page = false;
  await tick(3);
  f.view.page = true;
  await tick(2);
  expect(f.latest().phase).toBe("ready");
  await tick();
  expect(f.latest().phase).toBe("finishing");
});

it("uses the passive QR capture of the original focused window while waiting for an explicit completion hint", async () => {
  const f = testWindow({ hint: "/complete" });
  f.driver.qr = vi.fn(async () => ({
    text: "https://example.test/confirm", capture: { jpeg: Buffer.from("code"), width: 10, height: 10, area: frame, windowFrame: frame }
  }));
  await f.session.start();
  f.view.controls = [];
  await tick(3);
  expect(f.latest()).toMatchObject({ phase: "ready", controls: [], picture: true, qr: "scan" });
  expect(f.latest().directSignIn).toBeUndefined();
  expect(f.driver.raise).toHaveBeenCalledOnce();
});

it("does not publish a late passive QR over a new picture request", async () => {
  const f = testWindow({ hint: "/complete" });
  let resolve!: (value: null) => void;
  const qr = new Promise<null>(done => { resolve = done; });
  const capture = vi.fn(async () => ({
    jpeg: Buffer.from("preview"), width: 10, height: 10, windowFrame: frame, area: frame
  }));
  f.driver.qr = vi.fn(() => qr);
  f.driver.capture = capture;
  await f.session.start();
  f.view.controls = [];
  await tick(3);
  expect(f.driver.qr).toHaveBeenCalledWith(expect.objectContaining({ pid: browser.pid }), frame);
  const showing = f.session.decide({ kind: "input_handoff", action: "picture", expectedRevision: f.latest().revision });
  resolve(null);
  expect(await showing).toBe(true);
  expect(f.latest()).toMatchObject({ phase: "ready", picture: true });
  expect(capture).toHaveBeenCalledOnce();
});
