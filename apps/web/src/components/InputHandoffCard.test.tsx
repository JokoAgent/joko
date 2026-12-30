// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InputHandoffSnapshot, InputHandoffSubmission } from "@joko/contracts";
import { translate } from "../i18n.js";
import type { InputHandoffApi } from "../input-handoff.js";
import { InputHandoffCard, InputHandoffPanel } from "./InputHandoffCard.js";
const roots: Root[] = [];
const t = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("zh-CN", key, values);
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
const snapshot = (patch: Partial<InputHandoffSnapshot> = {}): InputHandoffSnapshot => ({ kind: "input_handoff", requestId: "request-1", revision: 1, phase: "ready", purpose: "登录后继续设置", source: { app: "Browser", origin: "https://login.example.test" }, stepNumber: 1,
  controls: [{ id: "email", kind: "text", label: "账号", contentType: "email" }, { id: "password", kind: "text", label: "密码", contentType: "password" }], ...patch });
function api(states: readonly InputHandoffSnapshot[] = [snapshot()]) {
  const sent: InputHandoffSubmission[] = [];
  const value: InputHandoffApi = { listInputHandoffs: vi.fn(async () => states), decideInputHandoff: vi.fn(async () => true),
    submitInputHandoff: vi.fn(async (_snapshot, submission) => { sent.push(structuredClone(submission)); return true; }), readInputHandoffPicture: vi.fn(async () => null) };
  return { value, sent };
}
async function mount(value: ReactNode) { const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root); await act(async () => root.render(value)); return { root, container }; }
function button(label: string): HTMLButtonElement { const value = [...document.querySelectorAll("button")].find(item => item.textContent === label); if (!value) throw new Error("Missing button " + label); return value; }
async function enter(input: HTMLInputElement, value: string) { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })); }); }
it("opens only an available private input window held here and drops the action after takeover", async () => {
  const openInputHandoffLiveView = vi.fn(async () => {});
  const value = { ...api().value, openInputHandoffLiveView }, viewer = { deviceId: "owner" };
  const authorized = snapshot({ liveView: true, holder: { deviceId: "owner" } });
  const mounted = await mount(<InputHandoffCard t={t} api={value} snapshot={authorized} viewer={viewer} />);
  await act(async () => button("查看这个窗口").click());
  expect(openInputHandoffLiveView).toHaveBeenCalledExactlyOnceWith(authorized, expect.any(AbortSignal));
  await act(async () => mounted.root.render(<InputHandoffCard t={t} api={value}
    snapshot={snapshot({ revision: 2, liveView: true, holder: { deviceId: "other" } })} viewer={viewer} />));
  expect(mounted.container.textContent).not.toContain("查看这个窗口");
});
it("opens only the original local sign-in window and keeps the form on a remote device", async () => {
  const bringInputHandoffToFront = vi.fn(async () => false), value = { ...api().value, bringInputHandoffToFront };
  const page = (step: InputHandoffSnapshot) => <InputHandoffCard t={t} api={value} snapshot={step} viewer={{ deviceId: "owner" }} />;
  const original = snapshot({ directSignIn: true, preferRemoteForm: true, canBringToFront: true });
  const mounted = await mount(page(original));
  expect(mounted.container.textContent).not.toContain("在此设备填写");
  await act(async () => button("打开登录窗口").click());
  expect(bringInputHandoffToFront).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal));
  expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain("无法打开登录窗口");
  await act(async () => mounted.root.render(page({ ...original, holder: { deviceId: "another" } })));
  expect(mounted.container.textContent).not.toContain("打开登录窗口");
  await act(async () => mounted.root.render(page(snapshot({ directSignIn: true, preferRemoteForm: true }))));
  expect(mounted.container.textContent).not.toContain("打开登录窗口");
  await act(async () => button("在此设备填写").click());
  expect(document.querySelector('input[type="password"]')).not.toBeNull();
  expect(bringInputHandoffToFront).toHaveBeenCalledOnce();
});

it("claims one private form on first edit and cannot repeat an accepted step", async () => {
  const f = api(), viewer = { deviceId: "owner" };
  const page = (step: InputHandoffSnapshot) => <InputHandoffCard t={t} api={f.value} snapshot={step} viewer={viewer} />;
  const mounted = await mount(page(snapshot()));
  await act(async () => button("在此设备填写").click());
  const password = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(f.value.decideInputHandoff).not.toHaveBeenCalled();
  await enter(password, "first"); await enter(password, "second");
  expect(f.value.decideInputHandoff).toHaveBeenCalledExactlyOnceWith("request-1",
    { kind: "input_handoff", action: "claim", expectedRevision: 1 }, expect.any(AbortSignal));
  const held = snapshot({ revision: 2, holder: { deviceId: "owner" } });
  await act(async () => mounted.root.render(page(held)));
  expect(password.value).toBe("second");
  await act(async () => password.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(f.sent).toEqual([{ expectedRevision: 2, values: { password: "second" }, action: { kind: "submit" } }]);
  await act(async () => mounted.root.render(page({ ...held, revision: 3 })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(mounted.container.textContent).not.toContain("在此设备填写");
  await act(async () => mounted.root.render(page({ ...held, revision: 4, failure: "origin_changed",
    source: { app: "Browser", origin: "https://other.example.test" } })));
  expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
  expect(f.sent).toHaveLength(1);
});

it("uses normal password autofill fields, keeps autocomplete when revealed and clears values after private submission", async () => {
  const f = api(); await mount(<InputHandoffCard t={t} api={f.value} snapshot={snapshot()} viewer={{ deviceId: "owner" }} />);
  expect(f.value.readInputHandoffPicture).not.toHaveBeenCalled(); await act(async () => button("在此设备填写").click());
  const email = document.querySelector<HTMLInputElement>('input[name="input-handoff-email"]')!, password = document.querySelector<HTMLInputElement>('input[name="input-handoff-password"]')!;
  expect(email.autocomplete).toBe("email"); expect(password.type).toBe("password"); expect(password.autocomplete).toBe("current-password");
  await enter(email, "owner@example.test"); await enter(password, "synthetic-secret");
  await act(async () => button("显示密码").click()); expect(password.type).toBe("text"); expect(password.autocomplete).toBe("current-password");
  await act(async () => password.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(f.sent).toEqual([{ expectedRevision: 1, values: { email: "owner@example.test", password: "synthetic-secret" }, action: { kind: "submit" } }]);
  expect(password.value).toBe(""); expect(email.value).toBe(""); expect(password.type).toBe("password"); expect(document.body.textContent).not.toContain("synthetic-secret");
});
it("resets the draft on a changed step and restores keyboard focus when the modal closes", async () => {
  const f = api(), mounted = await mount(<InputHandoffCard t={t} api={f.value} snapshot={snapshot()} viewer={{ local: true }} />);
  const opener = button("在此设备填写"); opener.focus(); await act(async () => opener.click());
  await enter(document.querySelector<HTMLInputElement>('input[type="password"]')!, "old-step-value");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(opener);
  await act(async () => opener.click()); expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
  await act(async () => mounted.root.render(<InputHandoffCard t={t} api={f.value} snapshot={snapshot({ revision: 2, stepNumber: 2 })} viewer={{ local: true }} />));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
it("destroys open drafts when the original owner connection changes", async () => {
  const f = api(), props = { api: f.value, sessionId: "session", viewer: { deviceId: "owner" } };
  const mounted = await mount(<InputHandoffPanel t={t} {...props} ownerKey="connection-a" />);
  await act(async () => button("在此设备填写").click());
  const old = document.querySelector<HTMLInputElement>('input[type="password"]')!;
  await enter(old, "old-owner-value");
  await act(async () => mounted.root.render(<InputHandoffPanel t={t} {...props} ownerKey="connection-b" />));
  expect(old.value).toBe(""); expect(old.defaultValue).toBe("");
  expect(document.querySelector('[role="dialog"]')).toBeNull(); await act(async () => button("在此设备填写").click()); expect(document.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe("");
});
it("loads a QR picture only on explicit owner open and leaves its real app URL usable", async () => {
  const f = api(); f.value.readInputHandoffPicture = vi.fn(async () => ({ mime: "image/jpeg" as const, data: "AQ==", width: 80, height: 80, qr: { text: "https://login.example.test/qr", url: "https://login.example.test/qr" } }));
  await mount(<InputHandoffCard t={t} api={f.value} snapshot={snapshot({ controls: [], qr: "scan", picture: true })} viewer={{ deviceId: "owner" }} />);
  expect(f.value.readInputHandoffPicture).not.toHaveBeenCalled(); await act(async () => button("查看登录二维码").click());
  expect(f.value.readInputHandoffPicture).toHaveBeenCalledOnce(); expect(document.querySelector<HTMLAnchorElement>('a[target="_blank"]')?.href).toBe("https://login.example.test/qr");
});
it("retries a failed or incomplete QR read in place and retires a late picture with the old revision", async () => {
  const f = api(), viewer = { deviceId: "owner" };
  const page = (revision: number) => <InputHandoffCard t={t} api={f.value} snapshot={snapshot({ revision, picture: true, qr: "scan" })} viewer={viewer} />;
  const image = { mime: "image/jpeg" as const, data: "AQ==", width: 80, height: 80 };
  const pending = Promise.withResolvers<typeof image>();
  const read = vi.mocked(f.value.readInputHandoffPicture).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(null).mockResolvedValueOnce(image).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ ...image, qr: { text: "https://login.example.test/new", url: "https://login.example.test/new" } });
  const { root } = await mount(page(1));
  await act(async () => button("查看登录二维码").click());
  for (const attempt of [1, 2, 3]) {
    expect(read).toHaveBeenCalledTimes(attempt);
    expect(document.querySelector('[role="dialog"] form, [role="dialog"] img')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain(t("inputHandoff.readingWindow"));
    await act(async () => button("重试").click());
  }
  expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 1 }), expect.any(AbortSignal));
  const signal = read.mock.calls[3]![1]!;
  await act(async () => root.render(page(2)));
  expect(signal.aborted).toBe(true);
  await act(async () => pending.resolve(image));
  expect(document.querySelector<HTMLAnchorElement>('a[target="_blank"]')?.href).toBe("https://login.example.test/new");
  expect(document.body.textContent).not.toContain(t("inputHandoff.pictureFailed"));
  expect(f.value.decideInputHandoff).not.toHaveBeenCalled();
  expect(f.sent).toEqual([]);
});
it("keeps copy failures on the code that was visible when the clipboard was requested", async () => {
  const f = api(), write = Promise.withResolvers<void>();
  const writeText = vi.fn().mockReturnValueOnce(write.promise).mockResolvedValueOnce(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  try {
    vi.mocked(f.value.readInputHandoffPicture).mockImplementation(async step => ({
      mime: "image/jpeg", width: 80, height: 80, data: "AQ==", qr: { text: "code-" + step.revision }
    }));
    const page = (revision: number) => <InputHandoffCard t={t} api={f.value} snapshot={snapshot({ revision, controls: [], picture: true, qr: "scan" })} viewer={{ deviceId: "owner" }} />;
    const { root } = await mount(page(1));
    await act(async () => button("查看登录二维码").click());
    await act(async () => button(t("inputHandoff.copyQr")).click());
    expect(writeText).toHaveBeenLastCalledWith("code-1");
    await act(async () => root.render(page(2)));
    await act(async () => write.reject(new Error("denied")));
    expect(document.body.textContent).not.toContain(t("inputHandoff.copyFailed"));
    await act(async () => button(t("inputHandoff.copyQr")).click());
    expect(writeText).toHaveBeenLastCalledWith("code-2");
    expect(document.body.textContent).toContain(t("inputHandoff.qrCopied"));
    await act(async () => root.render(page(3)));
    expect(document.body.textContent).not.toContain(t("inputHandoff.qrCopied"));
  } finally { vi.unstubAllGlobals(); }
});
it("keeps the input dialog above navigation in the originating document and returns focus there", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const owner = frame.contentDocument!;
  const task = owner.body.appendChild(owner.createElement("div"));
  const root = createRoot(task);
  roots.push(root);
  await act(async () => root.render(<InputHandoffCard t={t} api={api().value} snapshot={snapshot()} viewer={{ local: true }} />));
  const opener = [...task.querySelectorAll("button")].find(node => node.textContent === "在此设备填写")!;
  opener.focus();
  await act(async () => opener.click());
  expect(task.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(owner.body.querySelector('[role="dialog"]')?.contains(owner.activeElement)).toBe(true);
  await act(async () => { owner.dispatchEvent(new owner.defaultView!.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(owner.body.querySelector('[role="dialog"]')).toBeNull();
  expect(owner.activeElement).toBe(opener);
});
it("translates product controls in English while keeping the external form text", async () => {
  const f = api();
  await mount(<InputHandoffCard api={f.value} snapshot={snapshot({ source: { app: "Browser", warning: "insecure" }, agentControlled: true })} viewer={{ local: true }} t={(key, values) => translate("en", key, values)} />);
  expect(document.body.textContent).toContain("Your input is needed");
  expect(document.body.textContent).toContain("This page uses an unencrypted connection");
  expect(document.body.textContent).toContain("登录后继续设置");
  await act(async () => button("Fill on this device").click());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Fill the current step");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("账号");
  expect(button("Show password")).toBeDefined();
  expect(button("Fill and continue")).toBeDefined();
});

it("keeps the active account challenge after a Strict Mode effect restart and ignores a retired reply", async () => {
  const f = api(), viewer = { deviceId: "owner" };
  const page = (step: InputHandoffSnapshot) => <StrictMode><InputHandoffCard t={t} api={f.value} snapshot={step} viewer={viewer} /></StrictMode>;
  const original = snapshot({ controls: [], accountVerification: true, picture: true, qr: "scan" });
  let resolve!: (value: { accountVerification: true; qr: { url: string; text: string } }) => void;
  vi.mocked(f.value.readInputHandoffPicture).mockImplementation(async (step, signal) => {
    signal?.throwIfAborted();
    if (step.revision === 2) return new Promise(done => { resolve = done; });
    const url = "https://accounts.google.com/v3/signin/continue?plt=synthetic";
    return { accountVerification: true, qr: { url, text: url } };
  });
  const mounted = await mount(page(original));
  expect(document.querySelector('svg[aria-label="当前登录二维码"]')).not.toBeNull();
  expect(f.value.readInputHandoffPicture).toHaveBeenCalledOnce();
  await act(async () => mounted.root.render(page({ ...original, revision: 2 })));
  expect(document.querySelector('svg[aria-label="当前登录二维码"]')).toBeNull();
  await act(async () => mounted.root.render(page({ ...original, revision: 3, holder: { deviceId: "another" } })));
  await act(async () => resolve({ accountVerification: true, qr: { url: "https://retired.example", text: "retired" } }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.body.innerHTML).not.toContain("retired");
});

it("auto-opens only an authorized account QR and cancels the last revision without copying private data", async () => {
  const f = api();
  const url = "https://accounts.google.com/v3/signin/continue?plt=synthetic&authuser=&continue=" +
    encodeURIComponent("https://developers.google.com/gemini-code-assist/auth/auth_success_gemini");
  const original = snapshot({ controls: [], accountVerification: true, picture: true, qr: "scan",
    source: { app: "Antigravity", origin: "https://accounts.google.com" } });
  vi.mocked(f.value.readInputHandoffPicture).mockResolvedValue({ accountVerification: true, qr: { url, text: url } });
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const page = (step: InputHandoffSnapshot) => <InputHandoffCard api={f.value} snapshot={step} viewer={{ deviceId: "owner" }} t={t} />;
  try {
    const mounted = await mount(page({ ...original, holder: { deviceId: "other" } }));
    expect(f.value.readInputHandoffPicture).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => mounted.root.render(page(original)));
    expect(f.value.readInputHandoffPicture).toHaveBeenCalledExactlyOnceWith(original, expect.any(AbortSignal));
    expect(document.body.innerHTML).not.toContain("plt=synthetic");
    expect(document.body.textContent).not.toContain("复制二维码");
    expect(document.querySelectorAll('svg[aria-label="当前登录二维码"] rect').length).toBeGreaterThan(100);
    expect(document.querySelector("input")).toBeNull();
    const press = async (label: string) => {
      const current = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(item => item.textContent === label);
      expect(current, label).toBeDefined(); await act(async () => current!.click());
    };
    expect(open).not.toHaveBeenCalled();
    await press("在此设备打开 accounts.google.com");
    expect(open).toHaveBeenCalledExactlyOnceWith(url, "_blank", "noopener,noreferrer");
    await press("检查账号");
    expect(f.value.decideInputHandoff).toHaveBeenCalledExactlyOnceWith(original.requestId, { kind: "input_handoff", action: "done", expectedRevision: 1 }, expect.any(AbortSignal));
    await press("刷新步骤");
    expect(f.value.decideInputHandoff).toHaveBeenLastCalledWith(original.requestId, { kind: "input_handoff", action: "refresh", expectedRevision: 1 }, expect.any(AbortSignal));
    const next = url.replace("synthetic", "renewed");
    vi.mocked(f.value.readInputHandoffPicture).mockResolvedValue({ accountVerification: true, qr: { url: next, text: next } });
    await act(async () => mounted.root.render(page({ ...original, revision: 3 })));
    expect(f.value.readInputHandoffPicture).toHaveBeenCalledTimes(2);
    await press("在此设备打开 accounts.google.com");
    expect(open).toHaveBeenLastCalledWith(next, "_blank", "noopener,noreferrer");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(f.value.decideInputHandoff).toHaveBeenLastCalledWith(original.requestId, { kind: "input_handoff", action: "cancel", expectedRevision: 3 }, expect.any(AbortSignal));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(f.sent).toEqual([]);
  } finally { open.mockRestore(); }
});
