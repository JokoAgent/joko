// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import * as contract from "@joko/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderSharingSettings } from "./ProviderSharingSettings.js";
import { memberTokenDraft, parseMemberTokens } from "./ProviderMemberTokenLimit.js";
import { ProviderSharingOwnerSettings } from "./ProviderSharingOwnerSettings.js";
import type { AppController } from "../controller.js";
import { sha256HexSync } from "../web-crypto.js";
const roots: Root[] = [];
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); });
afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); });
function fixture() {
  let value = create(contract.ListProviderSharesResponseSchema, { owned: [{ shareId: "share", backendId: "native", providerId: "provider", providerName: "Shared Provider", members: [{ memberId: "member", generation: 1n, person: { name: "Member" }, status: "active" }],
    requests: [{ shareId: "share", requestId: "request", pairingCode: "0123", person: { name: "Applicant" }, status: "pending", expiresAtMs: BigInt(Date.now() + 300_000) }],
    reshares: [{ shareId: "share", id: "consent", memberId: "member", person: { name: "Third person" }, state: "pending" }] }] });
  const list = vi.fn(async (_signal: AbortSignal) => value), refresh = vi.fn(async (_signal: AbortSignal) => value);
  const createLink = vi.fn(async () => create(contract.CreateProviderShareLinkResponseSchema, { link: contract.buildProviderSharingLink("http://127.0.0.1:4000", "a".repeat(43), `ed25519:${"a".repeat(64)}`), expiresAtMs: BigInt(Date.now() + 300_000) }));
  const decide = vi.fn(async () => { value = create(contract.ListProviderSharesResponseSchema, { owned: value.owned.map(row => ({ ...row, requests: [] })) }); return create(contract.DecideProviderShareRequestResponseSchema); });
  const member = vi.fn(async () => create(contract.SetProviderShareMemberResponseSchema)), reshare = vi.fn(async () => create(contract.DecideProviderReshareResponseSchema));
  const preview = vi.fn(async () => create(contract.PreviewProviderShareResponseSchema, { preview: { providerName: "Foreign Provider", owner: { name: "Issuer" }, hostServerId: "foreign-home", state: "unused", expiresAtMs: BigInt(Date.now() + 300_000) } }));
  const apply = vi.fn(async () => create(contract.ApplyProviderShareResponseSchema, { intent: { status: "unknown" } }));
  const insights = vi.fn(async () => create(contract.GetReceivedProviderShareInsightsResponseSchema));
  const setTrust = vi.fn(async () => create(contract.SetReceivedProviderShareTrustResponseSchema));
  const api = { list, refresh, createLink, decide, member, reshare, preview, apply, insights, setTrust, withdraw: vi.fn(), leave: vi.fn() } as unknown as contract.ProviderSharingApi;
  const catalog = create(contract.GetHostedAgentCatalogResponseSchema, { format: 1, remoteControlEnabled: true, backends: [{ backendId: "native", nodeId: "original", instanceGeneration: 3n, displayName: "Native", providers: [{ providerId: "provider", displayName: "Provider", connected: true, remoteInvocationEnabled: true, models: [{ key: { providerId: "provider", modelId: "model" } }] }] }] });
  const readCatalog = vi.fn(async () => catalog);
  return { api, catalog, readCatalog, value, list, refresh, createLink, decide, member, reshare, preview, apply, insights, setTrust };
}
async function mount(f: ReturnType<typeof fixture>, nodeKey = "home") {
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container); roots.push(root);
  const render = async () => act(async () => root.render(<ProviderSharingSettings api={f.api} nodeKey={nodeKey} nodeName="Owner" catalog={f.catalog} readCatalog={f.readCatalog} language="en" />));
  await render(); return { container, root, render };
}
function button(container: HTMLElement, label: string) { const result = [...container.querySelectorAll("button")].find(row => row.textContent === label); if (!result) throw new Error(`Missing ${label}`); return result; }
async function localRoster() {
  const f = fixture();
  const exportRoster = vi.fn(async (_profile: string, _server: string, _id: string, _share: string) => true);
  const cancelRoster = vi.fn(async (_id: string) => {});
  vi.stubGlobal("jokoDesktop", { providerSharing: { exportRoster, cancelRoster } });
  const state = { activeProfile: { id: "local", serverId: "server", origin: "http://127.0.0.1", name: "Home", managedLocal: true },
    connectionState: "connected", connectionGeneration: 1, effectiveLocale: "en",
    managedOrchestratorStatus: { state: "ready", connection: { profileId: "local", serverId: "server" } } };
  const controller = { state, providerSharing: f.api, readProviderSharingCatalog: f.readCatalog } as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
  roots.push(root);
  const render = async () => act(async () => root.render(<ProviderSharingOwnerSettings controller={controller} />));
  await render();
  const label = "Export member roster (CSV)";
  const click = async () => act(async () => button(container, label).click());
  return { ...f, container, label, state, exportRoster, cancelRoster, render, click };
}
it("offers roster export only for the local owner with current members and a readable directory", async () => {
  const f = await localRoster();
  expect(f.container.textContent).toContain(f.label);
  f.state.activeProfile.managedLocal = false;
  await f.render();
  expect(f.container.textContent).not.toContain(f.label);
  f.state.activeProfile.managedLocal = true;
  f.state.managedOrchestratorStatus.connection.profileId = "other";
  await f.render();
  expect(f.container.textContent).not.toContain(f.label);
  f.state.managedOrchestratorStatus.connection.profileId = "local";
  f.refresh.mockRejectedValueOnce(new Error("offline"));
  await act(async () => button(f.container, "Refresh").click());
  expect(f.container.textContent).not.toContain(f.label);
  f.value.owned[0]!.members = [];
  await act(async () => button(f.container, "Refresh").click());
  expect(f.container.textContent).not.toContain(f.label);
  expect(f.exportRoster).not.toHaveBeenCalled();
});
it("sends only local identities to the roster picker, distinguishes cancellation and permits a fresh retry", async () => {
  const f = await localRoster();
  f.exportRoster.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("changed"));
  await f.click();
  const request = f.exportRoster.mock.calls[0]!;
  expect(request).toEqual(["local", "server", expect.any(String), "share"]);
  expect(contract.nativeFileActionSequence(request[2])).toBeGreaterThan(0);
  expect(f.container.textContent).not.toContain("Member roster saved.");
  expect(f.container.querySelector('[role="alert"]')).toBeNull();
  await f.click();
  expect(f.container.querySelector('[role="alert"]')?.textContent).toContain("Could not confirm the save");
  await f.click();
  expect(new Set(f.exportRoster.mock.calls.map(call => call[2])).size).toBe(3);
  expect(f.container.textContent).toContain("Member roster saved.");
  expect(f.container.querySelector('[role="alert"]')).toBeNull();
});
it("retires the original local roster request on disconnect and drops its late receipt after reconnect", async () => {
  const f = await localRoster();
  let finish!: (saved: boolean) => void;
  f.exportRoster.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await f.click();
  expect(button(f.container, f.label).disabled).toBe(true);
  f.state.connectionState = "disconnected";
  await f.render();
  expect(f.cancelRoster).toHaveBeenCalledWith(f.exportRoster.mock.calls[0]![2]);
  f.state.connectionState = "connected";
  f.state.connectionGeneration++;
  await f.render();
  await act(async () => finish(true));
  expect(f.container.textContent).not.toContain("Member roster saved.");
  expect(button(f.container, f.label).disabled).toBe(false);
});
it("retries the original owner catalog from Refresh without granting against a failed or disconnected directory", async () => {
  const f = fixture();
  const state = { activeProfile: { id: "profile", serverId: "source", origin: "https://owner.test", name: "Owner" },
    connectionState: "connected", connectionGeneration: 1, effectiveLocale: "en" };
  const controller = { state, providerSharing: f.api, readProviderSharingCatalog: f.readCatalog } as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
  roots.push(root);
  const render = async () => act(async () => root.render(<ProviderSharingOwnerSettings controller={controller} />));
  f.readCatalog.mockRejectedValueOnce(new Error("offline"));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load the Provider list");
  expect(container.textContent).not.toContain("Enable this computer");
  expect(button(container, "Generate invitation link").disabled).toBe(true);
  await act(async () => button(container, "Refresh").click());
  expect(f.readCatalog).toHaveBeenCalledTimes(2);
  expect(button(container, "Generate invitation link").disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  state.connectionState = "disconnected";
  await render();
  expect(container.childElementCount).toBe(0);
  expect(f.readCatalog).toHaveBeenCalledTimes(2);
  f.readCatalog.mockResolvedValueOnce(create(contract.GetHostedAgentCatalogResponseSchema, { ...f.catalog, format: 2 }));
  state.connectionState = "connected";
  await render();
  expect(button(container, "Generate invitation link").disabled).toBe(true);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load the Provider list");
});
async function privateLinkForm(ttl = 300_000) {
  const f = fixture(), secret = "a".repeat(43), endpointPublicKey = `ed25519:${"a".repeat(64)}`;
  const linkId = sha256HexSync(new TextEncoder().encode(secret)), expiresAtMs = BigInt(Date.now() + ttl);
  const link = contract.buildProviderSharingLink("http://127.0.0.1:4000", secret, endpointPublicKey);
  const original = f.catalog.backends[0]!;
  original.nodeId = "original";
  original.instanceGeneration = 3n;
  original.providers.push({ ...original.providers[0]!, providerId: "other", displayName: "Other" });
  const directory = create(contract.ListProviderSharesResponseSchema, { owned: [{ shareId: "share", backendId: "native",
    providerId: "provider", invitations: [{ linkId, expiresAtMs }] }] });
  const issued = create(contract.CreateProviderShareLinkResponseSchema, { link, linkId, expiresAtMs, share: directory.owned[0]! });
  f.createLink.mockResolvedValue(issued);
  f.refresh.mockResolvedValue(directory);
  f.list.mockResolvedValue(directory);
  const readCatalog = vi.fn(async () => f.catalog), writeText = vi.fn(async (_value: string) => {});
  vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = async () => act(async () => root.render(<ProviderSharingSettings api={f.api} nodeKey="home" nodeName="Owner"
    catalog={f.catalog} readCatalog={readCatalog} endpointPublicKey={endpointPublicKey} language="en" />));
  await render();
  const generate = async () => act(async () => button(container, "Generate invitation link").click());
  const copy = async () => act(async () => button(container, "Copy link").click());
  const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Private invitation link"]');
  return { ...f, container, original, issued, link, readCatalog, writeText, render, generate, copy, field };
}
it("rounds long invitations to minutes and counts down seconds inside the last hour", async () => {
  vi.useFakeTimers();
  try {
    const f = await privateLinkForm(86_400_000);
    await f.generate();
    const timer = () => f.container.querySelector('[role="timer"]')?.textContent;
    expect(timer()).toBe("Expires in 24 hours");
    const jump = async (ms: number) => act(async () => {
      vi.setSystemTime(Number(f.issued.expiresAtMs) - ms);
      window.dispatchEvent(new Event("focus"));
    });
    await jump(3_600_001); expect(timer()).toBe("Expires in 1 hour 1 min");
    await jump(3_600_000); expect(timer()).toBe("Expires in 1 hour");
    await jump(3_599_000); expect(timer()).toBe("Expires in 59:59");
  } finally { vi.useRealTimers(); }
});

it("withdraws only the original unused link, keeping sibling links private even after reopening", async () => {
  const f = await privateLinkForm();
  const share = f.issued.share!;
  const sibling = create(contract.ProviderSharingInvitationSchema, { linkId: "b".repeat(64), expiresAtMs: f.issued.expiresAtMs });
  share.invitations.push(sibling);
  await f.generate();
  const directory = create(contract.ListProviderSharesResponseSchema, { owned: [share] });
  f.list.mockResolvedValue(directory); f.refresh.mockResolvedValue(directory);
  await act(async () => button(f.container, "Refresh").click());
  const saved = create(contract.ProviderSharingOwnedSchema, { ...share, invitations: [sibling] });
  const revoke = vi.fn(async () => create(contract.RevokeProviderShareLinkResponseSchema, { share: saved }));
  Object.assign(f.api, { revokeLink: revoke });
  f.refresh.mockResolvedValue(create(contract.ListProviderSharesResponseSchema, { owned: [saved] }));
  const target = () => f.container.querySelector<HTMLButtonElement>('[aria-label="Revoke invitation ' + f.issued.linkId.slice(0, 8) + '"]');
  await act(async () => target()!.click());
  expect(revoke).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share", linkId: f.issued.linkId }), expect.any(AbortSignal));
  expect(target()).toBeNull(); expect(f.field()).toBeNull();
  await act(async () => button(f.container, "Received").click());
  await act(async () => button(f.container, "Shared by me").click());
  expect(f.container.querySelector('[aria-label="Revoke invitation bbbbbbbb"]')).not.toBeNull();
  expect(f.field()).toBeNull(); expect(f.writeText).not.toHaveBeenCalled();
});

it("rechecks the original invitation before revocation and drops a taken link", async () => {
  const f = await privateLinkForm();
  await f.generate();
  const revoke = vi.fn();
  Object.assign(f.api, { revokeLink: revoke });
  f.list.mockResolvedValueOnce(create(contract.ListProviderSharesResponseSchema));
  f.refresh.mockResolvedValue(create(contract.ListProviderSharesResponseSchema));
  await act(async () => button(f.container, "Revoke invitation").click());
  expect(revoke).not.toHaveBeenCalled();
  expect(f.field()).toBeNull(); expect(f.container.textContent).toContain("invitation or account changed");
});

it.each(["deadline", "focus", "visibilitychange"])("counts down the original invitation and retires it at expiry on %s", async change => {
  vi.useFakeTimers();
  try {
    const f = await privateLinkForm();
    const timer = () => f.container.querySelector('[role="timer"]')?.textContent;
    const end = Number(f.issued.expiresAtMs);
    vi.setSystemTime(end - 60_501);
    await f.generate();
    expect(timer()).toBe("Expires in 1:01");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(timer()).toBe("Expires in 1:00");
    await act(async () => { await vi.advanceTimersByTimeAsync(59_500); });
    expect(timer()).toBe("Expires in 0:01");
    expect(f.field()?.value).toBe(f.link);
    await act(async () => {
      if (change === "deadline") await vi.advanceTimersByTimeAsync(1);
      else {
        vi.setSystemTime(end);
        (change === "focus" ? window : document).dispatchEvent(new Event(change));
      }
    });
    expect(timer()).toBeUndefined();
    expect(f.field()).toBeNull();
    expect(f.container.textContent).toContain("Invitation expired");
    expect(f.writeText).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it.each(["selection", "instance", "computer", "disabled", "withdrawn"])("retires the Web private link on %s and never restores it from the old receipt", async change => {
  const f = await privateLinkForm();
  await f.generate();
  expect(f.field()?.value).toBe(f.link);
  if (change === "selection") {
    const select = f.container.querySelector("select")!;
    for (const index of [1, 0]) await act(async () => {
      select.selectedIndex = index; select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  } else if (change === "withdrawn") {
    f.refresh.mockResolvedValueOnce(create(contract.ListProviderSharesResponseSchema));
    await act(async () => button(f.container, "Refresh").click());
  } else {
    if (change === "instance") f.original.instanceGeneration++;
    if (change === "computer") f.original.nodeId = "other";
    if (change === "disabled") f.original.providers[0]!.remoteInvocationEnabled = false;
    await f.render();
    f.original.instanceGeneration = 3n; f.original.nodeId = "original"; f.original.providers[0]!.remoteInvocationEnabled = true;
    await f.render();
  }
  expect(f.field()).toBeNull();
  expect(f.container.querySelector('[role="timer"]')).toBeNull();
  expect(f.writeText).not.toHaveBeenCalled();
});
it.each(["expired", "withdrawn", "replacement"])("rechecks the original Web private link before copying (%s)", async problem => {
  const f = await privateLinkForm();
  await f.generate();
  if (problem === "expired") vi.spyOn(Date, "now").mockReturnValue(Number(f.issued.expiresAtMs));
  if (problem === "withdrawn") f.list.mockResolvedValueOnce(create(contract.ListProviderSharesResponseSchema));
  if (problem === "replacement") f.readCatalog.mockResolvedValueOnce(create(contract.GetHostedAgentCatalogResponseSchema,
    { ...f.catalog, backends: [{ ...f.original, instanceGeneration: 4n }] }));
  await f.copy();
  expect(f.writeText).not.toHaveBeenCalled();
  expect(f.field()).toBeNull();
});
it.each(["secret", "provider", "other endpoint", "missing link"])("rejects a mismatched Web private link receipt (%s)", async problem => {
  const f = await privateLinkForm();
  if (problem === "secret") f.issued.link = contract.buildProviderSharingLink("http://127.0.0.1:4000", "b".repeat(43), `ed25519:${"a".repeat(64)}`);
  if (problem === "provider") f.issued.share!.providerId = "other";
  if (problem === "other endpoint") f.issued.link = contract.buildProviderSharingLink("http://127.0.0.1:4000", "a".repeat(43), `ed25519:${"b".repeat(64)}`);
  if (problem === "missing link") f.issued.share!.invitations = [];
  await f.generate();
  expect(f.field()).toBeNull();
  expect(f.writeText).not.toHaveBeenCalled();
});
it("keeps a failed Web private link copy retryable and reports only a successful clipboard write", async () => {
  const f = await privateLinkForm();
  await f.generate();
  f.writeText.mockRejectedValueOnce(new Error("blocked"));
  await f.copy();
  expect(f.container.textContent).toContain("Could not copy the invitation");
  await f.copy();
  expect(f.writeText.mock.calls).toEqual([[f.link], [f.link]]);
  expect(f.container.textContent).toContain("Invitation copied");
  expect(f.container.textContent).not.toContain("Could not copy the invitation");
});
it("blocks Web private link creation when the original instance changed before the catalog refreshed", async () => {
  const f = await privateLinkForm();
  f.readCatalog.mockResolvedValueOnce(create(contract.GetHostedAgentCatalogResponseSchema,
    { ...f.catalog, backends: [{ ...f.original, instanceGeneration: 4n }] }));
  await f.generate();
  expect(f.createLink).not.toHaveBeenCalled();
  expect(f.field()).toBeNull();
  expect(f.container.textContent).toContain("The invitation or account changed");
});
it.each(["create", "copy"])("retires a late Web private link %s after the user leaves the issuing page", async step => {
  const f = await privateLinkForm();
  let release!: () => void;
  if (step === "create") {
    f.createLink.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(f.issued); }));
    await f.generate();
  } else {
    await f.generate();
    f.list.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve(create(contract.ListProviderSharesResponseSchema, { owned: [f.issued.share!] }));
    }));
    await f.copy();
  }
  await act(async () => button(f.container, "Received").click());
  await act(async () => button(f.container, "Shared by me").click());
  await act(async () => release());
  expect(f.writeText).not.toHaveBeenCalled();
  expect(f.field()).toBeNull();
  await f.generate();
  expect(f.field()?.value).toBe(f.link);
});
it("requires the human comparison before approval and keeps member and original issuer reshare decisions separate", async () => {
  const f = fixture(), { container } = await mount(f);
  expect(container.querySelector("output")?.textContent).toBe("0123");
  const approvals = [...container.querySelectorAll("button")].filter(row => row.textContent === "Approve"); expect(approvals[0]!.disabled).toBe(true); expect(approvals[1]!.disabled).toBe(false);
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()); expect(approvals[0]!.disabled).toBe(false);
  await act(async () => approvals[0]!.click()); expect(f.decide).toHaveBeenCalledWith(expect.any(String), "request", true, expect.any(AbortSignal)); expect(f.reshare).not.toHaveBeenCalled();
  await act(async () => button(container, "Approve").click()); expect(f.reshare).toHaveBeenCalledWith(expect.any(String), "consent", true, expect.any(AbortSignal));
  await act(async () => button(container, "Pause").click()); expect(f.member).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share", memberId: "member", generation: 1n, action: "pause" }), expect.any(AbortSignal));
});
it.each(["request", "resume", "reshare"])("blocks a Web %s grant after a silent provider replacement", async kind => {
  const f = fixture();
  if (kind === "resume") f.value.owned[0]!.members[0]!.status = "paused";
  const { container } = await mount(f);
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  f.readCatalog.mockResolvedValueOnce(create(contract.GetHostedAgentCatalogResponseSchema,
    { ...f.catalog, backends: [{ ...f.catalog.backends[0]!, instanceGeneration: 4n }] }));
  const controls = [...container.querySelectorAll("button")].filter(row => row.textContent === "Approve");
  await act(async () => (kind === "resume" ? button(container, "Resume") : controls[kind === "request" ? 0 : 1]!).click());
  expect(f.decide).not.toHaveBeenCalled();
  expect(f.member).not.toHaveBeenCalled();
  expect(f.reshare).not.toHaveBeenCalled();
  expect(container.textContent).toContain("The invitation or account changed");
});
it.each(["code", "withdrawn", "expired", "different account"])("rechecks the original pending Web request immediately before approval (%s)", async change => {
  const f = fixture(), { container } = await mount(f);
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  const share = f.value.owned[0]!, request = share.requests[0]!;
  const requests = change === "withdrawn" ? [] : [{ ...request, pairingCode: change === "code" ? "4567" : request.pairingCode }];
  if (change === "expired") vi.spyOn(Date, "now").mockReturnValue(Number(request.expiresAtMs));
  f.list.mockResolvedValueOnce(create(contract.ListProviderSharesResponseSchema, { owned: [{ ...share, requests,
    providerId: change === "different account" ? "replacement" : share.providerId }] }));
  await act(async () => button(container, "Approve").click());
  expect(f.decide).not.toHaveBeenCalled();
  expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
});
it.each(["instance", "code", "tab", "failed read"])("discards the Web pairing comparison after a change to the original %s", async change => {
  const f = fixture(), { container, render } = await mount(f);
  const compared = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => compared().click());
  expect(button(container, "Approve").disabled).toBe(false);
  if (change === "instance") {
    f.catalog.backends[0]!.instanceGeneration++; await render();
  } else if (change === "tab") {
    for (const label of ["Received", "Shared by me"]) await act(async () => button(container, label).click());
  } else {
    if (change === "code") {
      const original = f.value.owned[0]!;
      f.refresh.mockResolvedValueOnce(create(contract.ListProviderSharesResponseSchema, { owned: [
        { ...original, requests: [{ ...original.requests[0]!, pairingCode: "4567" }] }
      ] }));
    }
    else f.refresh.mockRejectedValueOnce(new Error("offline"));
    await act(async () => button(container, "Refresh").click());
  }
  expect(compared().checked).toBe(false);
  expect(button(container, "Approve").disabled).toBe(true);
});
it("keeps refusal and removal available without a grantable Web provider", async () => {
  const f = fixture(); f.catalog.remoteControlEnabled = false;
  const { container } = await mount(f);
  expect([...container.querySelectorAll("button")].filter(row => row.textContent === "Approve").every(row => row.disabled)).toBe(true);
  await act(async () => button(container, "Reject").click());
  expect(f.decide).toHaveBeenCalledWith(expect.any(String), "request", false, expect.any(AbortSignal));
  await act(async () => button(container, "Revoke and remove member").click());
  expect(f.member).toHaveBeenCalledWith(expect.objectContaining({ action: "remove" }), expect.any(AbortSignal));
});
it.each(["member", "reshare"])("requires the original Web %s row to still match before restoring access", async kind => {
  const f = fixture(), share = f.value.owned[0]!;
  share.members[0]!.status = "paused";
  const { container } = await mount(f);
  const latest = structuredClone(f.value);
  latest.owned[0]!.members[0]!.generation++;
  latest.owned[0]!.reshares[0]!.state = "rejected";
  f.list.mockResolvedValueOnce(latest);
  const control = kind === "member" ? button(container, "Resume")
    : [...container.querySelectorAll("button")].filter(row => row.textContent === "Approve")[1]!;
  await act(async () => control.click());
  expect(f.member).not.toHaveBeenCalled();
  expect(f.reshare).not.toHaveBeenCalled();
  expect(container.textContent).toContain("The invitation or account changed");
});
it("discards a late grant preflight even after returning to the Web owner page", async () => {
  const f = fixture(), { container } = await mount(f);
  await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  let release!: () => void;
  f.list.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(f.value); }));
  await act(async () => button(container, "Approve").click());
  for (const label of ["Received", "Shared by me"]) await act(async () => button(container, label).click());
  await act(async () => release());
  expect(f.decide).not.toHaveBeenCalled();
  expect(button(container, "Approve").disabled).toBe(true);
});
async function memberNoteForm() {
  const f = fixture(), share = f.value.owned[0]!;
  share.memberNotes = create(contract.ProviderSharingOwnedSchema, {
    memberNotes: [{ memberId: "member", text: "", revision: 0n }]
  }).memberNotes;
  const memberNote = vi.fn<contract.ProviderSharingApi["memberNote"]>(async input => {
    const saved = structuredClone(f.value.owned[0]!);
    saved.memberNotes[0]!.text = input.note!;
    saved.memberNotes[0]!.revision++;
    f.value.owned[0] = saved;
    return create(contract.SetProviderShareMemberNoteResponseSchema, { share: saved });
  });
  Object.assign(f.api, { memberNote });
  const { container } = await mount(f);
  const edit = async (label: string, value: string) => {
    await act(async () => button(container, label).click());
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    expect(input.maxLength).toBe(80);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const save = async () => act(async () => button(document.body, "Save note").click());
  return { ...f, container, memberNote, edit, save };
}
it("edits and clears the private note without replacing the original member name or granting access", async () => {
  const f = await memberNoteForm();
  await f.edit("Add note", "  Operations\u2028team  ");
  await f.save();
  expect(f.memberNote).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share", memberId: "member",
    memberGeneration: 1n, expectedNoteRevision: 0n, note: "Operations team" }), expect.any(AbortSignal));
  expect(f.container.querySelector(".provider-sharing-person-heading strong")?.textContent).toBe("Operations team");
  expect(f.container.querySelector(".provider-sharing-person-heading small")?.textContent).toBe("Member");
  await f.edit("Edit note", "  ");
  await f.save();
  expect(f.memberNote).toHaveBeenLastCalledWith(expect.objectContaining({ expectedNoteRevision: 1n, note: "" }), expect.any(AbortSignal));
  expect(f.container.querySelector(".provider-sharing-person-heading strong")?.textContent).toBe("Member");
  expect(f.member).not.toHaveBeenCalled();
  expect(f.decide).not.toHaveBeenCalled();
});
it("discards the private note draft after another owner changes the member and hides editing on older hosts", async () => {
  const f = await memberNoteForm();
  await f.edit("Add note", "old draft");
  const latest = structuredClone(f.value);
  latest.owned[0]!.members[0]!.generation++;
  f.refresh.mockResolvedValueOnce(latest);
  await act(async () => button(f.container, "Refresh").click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(f.memberNote).not.toHaveBeenCalled();
  f.refresh.mockResolvedValueOnce(fixture().value);
  await act(async () => button(f.container, "Refresh").click());
  expect(f.container.textContent).not.toContain("Add note");
});
it("does not confirm a private note from another account and lets the owner retry", async () => {
  const f = await memberNoteForm();
  f.memberNote.mockResolvedValueOnce(create(contract.SetProviderShareMemberNoteResponseSchema, { share: { shareId: "wrong" } }));
  await f.edit("Add note", "Design");
  await f.save();
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("Could not confirm");
  await f.save();
  expect(f.container.querySelector(".provider-sharing-person-heading strong")?.textContent).toBe("Design");
});
it("keeps the recipient's note in the original managed desktop and retires it when selecting a paired node", async () => {
  const f = fixture();
  const identity = { shareId: "foreign-share", joinId: "joined", memberId: "local", memberGeneration: 3n };
  const directory = create(contract.ListProviderSharesResponseSchema, { received: [
    { ...identity, providerName: "Shared provider", generation: 3n, state: "active", owner: { name: "Original issuer" } }
  ] });
  f.list.mockResolvedValue(directory); f.refresh.mockResolvedValue(directory);
  let note = { ...identity, revision: 1n, text: "Local note" };
  const receivedNotes = vi.fn(async (profile: string, server: string, bytes: Uint8Array) => {
    expect([profile, server]).toEqual(["local", "server"]);
    const { change } = fromBinary(contract.ManageReceivedProviderShareNotesRequestSchema, bytes);
    if (change) {
      expect(change).toMatchObject({ ...identity, expectedNoteRevision: 1n, note: "New label" });
      note = { ...identity, revision: 2n, text: change.note };
    }
    return toBinary(contract.ManageReceivedProviderShareNotesResponseSchema,
      create(contract.ManageReceivedProviderShareNotesResponseSchema, { notes: [note] }));
  });
  vi.stubGlobal("jokoDesktop", { providerSharing: { receivedNotes } });
  const state = { activeProfile: { id: "local", serverId: "server", origin: "http://127.0.0.1", name: "Home", managedLocal: true },
    connectionState: "connected", connectionGeneration: 1, effectiveLocale: "en",
    managedOrchestratorStatus: { state: "ready", connection: { profileId: "local", serverId: "server" } } };
  const controller = { state, providerSharing: f.api, readProviderSharingCatalog: f.readCatalog } as unknown as AppController;
  const container = document.body.appendChild(document.createElement("div")), root = createRoot(container);
  roots.push(root);
  const render = async () => act(async () => root.render(<ProviderSharingOwnerSettings controller={controller} />));
  await render();
  expect(receivedNotes).not.toHaveBeenCalled();
  await act(async () => button(container, "Received").click());
  expect(container.textContent).toContain("Original issuer");
  expect(container.textContent).toContain("Local note");
  await act(async () => button(container, "Edit note").click());
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "New label");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(document.body, "Save note").click());
  expect(container.textContent).toContain("New label");
  expect(f.setTrust).not.toHaveBeenCalled();
  state.activeProfile = { ...state.activeProfile, id: "remote", managedLocal: false };
  await render();
  await act(async () => button(container, "Received").click());
  expect(container.textContent).not.toContain("New label");
  expect(container.textContent).not.toContain("Edit note");
  expect(receivedNotes).toHaveBeenCalledTimes(2);
});
it("previews an invitation without submitting and only submits once after the explicit application", async () => {
  const f = fixture(), { container } = await mount(f); await act(async () => button(container, "Received").click());
  const textarea = container.querySelector("textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, contract.buildProviderSharingLink("http://127.0.0.1:4000", "a".repeat(43), `ed25519:${"a".repeat(64)}`)); textarea.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => button(container, "Preview invitation").click()); expect(f.preview).toHaveBeenCalledTimes(1); expect(f.apply).not.toHaveBeenCalled(); expect(container.textContent).toContain("Issuer");
  await act(async () => button(container, "Submit application").click()); expect(f.apply).toHaveBeenCalledTimes(1); expect(textarea.value).toBe(""); expect(f.refresh).toHaveBeenCalled();
});
it("retires a pending list and clears private invitation drafts when the selected Home changes", async () => {
  const old = fixture(), next = fixture(); let finish!: (value: contract.ListProviderSharesResponse) => void, oldSignal: AbortSignal | undefined;
  old.list.mockImplementationOnce(signal => { oldSignal = signal; return new Promise(resolve => { finish = resolve; }); });
  const { container, root } = await mount(old, "old-home");
  await act(async () => root.render(<ProviderSharingSettings api={next.api} nodeKey="next-home" nodeName="Next" catalog={next.catalog} language="en" />));
  expect(oldSignal?.aborted).toBe(true); await act(async () => finish(create(contract.ListProviderSharesResponseSchema, { owned: [{ providerName: "Stale old Home" }] })));
  expect(container.textContent).not.toContain("Stale old Home"); expect(container.querySelector<HTMLInputElement>("input")?.value).toBe("Next");
});
it("navigates sharing tabs with the keyboard and identifies the active panel", async () => {
  const f = fixture(), { container } = await mount(f), tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1]);
  await act(async () => tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(tabs[1]);
  expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
  expect(tabs[1]!.classList.contains("button--primary")).toBe(true);
  expect(container.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby")).toBe(tabs[1]!.id);
  expect(document.getElementById(tabs[1]!.getAttribute("aria-controls")!)).toBe(container.querySelector('[role="tabpanel"]'));
  await act(async () => tabs[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true })));
  expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1]);
});

it("round-trips whole tokens in scaled units without silently rounding or accepting an exponent", () => {
  for (const n of [1n, 1234n, 1230n, 1_000_001n, 2_500_000n, 10_000_000_000n, 1_000_000_000_000n]) {
    const { amount, unit } = memberTokenDraft(n);
    expect(parseMemberTokens(amount, unit)).toBe(n);
  }
  expect(parseMemberTokens("0.0000000010", "B")).toBe(1n);
  expect(parseMemberTokens(" 1.230 ", "K")).toBe(1230n);
  for (const amount of ["1.0000001", "0", "1e2", "0x10", "+5", "1.", "1000000.000001"]) {
    expect(parseMemberTokens(amount, "M")).toBeUndefined();
  }
});

it("binds a total limit to the displayed member, previews the exact threshold and clears only a confirmed receipt", async () => {
  const f = fixture();
  f.value.owned[0]!.memberTokenLimits = create(contract.ProviderSharingOwnedSchema, {
    memberTokenLimits: [{ memberId: "member", status: { state: "recorded", usedTokens: 10n,
      windowStart: "2026-02-07", windowEnd: "2026-03-08", nextWindowAtMs: 1773028800000n } }]
  }).memberTokenLimits;
  const change = vi.fn<contract.ProviderSharingApi["memberTokenLimit"]>(async input => {
    const saved = structuredClone(f.value.owned[0]!);
    const status = saved.memberTokenLimits[0]!.status!;
    status.limitTokens = input.change?.case === "maxTokens" ? input.change.value : undefined;
    status.blocked = status.limitTokens !== undefined && status.usedTokens! >= status.limitTokens;
    saved.revision++; saved.members[0]!.generation++;
    f.value.owned[0] = saved;
    return create(contract.SetProviderShareMemberTokenLimitResponseSchema, { share: saved });
  });
  Object.assign(f.api, { memberTokenLimit: change });
  const { container } = await mount(f);
  const trigger = button(container, "30-day token limit");
  const open = async () => act(async () => { trigger.focus(); trigger.click(); });
  const toggle = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!;
  const field = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[inputmode="decimal"]')!;
  const save = () => button(document.body, "Save limit");
  await open();
  expect(document.activeElement).toBe(toggle());
  await act(async () => toggle().click());
  expect(save().disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "0.000010");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("immediately pause");
  await act(async () => save().click());
  expect(change).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share", memberId: "member", expectedRevision: 0n,
    memberGeneration: 1n, change: { case: "maxTokens", value: 10n } }), expect.any(AbortSignal));
  expect(container.textContent).toContain("10 / 10 tokens");
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await open();
  expect(document.activeElement).toBe(field());
  expect(field().value).toBe("10");
  await act(async () => toggle().click());
  change.mockResolvedValueOnce(create(contract.SetProviderShareMemberTokenLimitResponseSchema, { share: { shareId: "other" } }));
  await act(async () => save().click());
  expect(document.body.textContent).toContain("Could not confirm the limit");
  expect(container.textContent).toContain("10 / 10 tokens");
  await act(async () => save().click());
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ memberGeneration: 2n, expectedRevision: 1n,
    change: { case: "clear", value: true } }), expect.any(AbortSignal));
  expect(container.textContent).not.toContain("10 / 10 tokens");
});

it("keeps the owner's limit on its original Provider before any invitation and rejects a replaced instance", async () => {
  const f = fixture();
  f.value.supportsOwnerTokenLimits = true;
  f.value.owned = [];
  const account = { backendId: "native", providerId: "provider", backendInstanceGeneration: 3n };
  let reply = create(contract.ProviderSharingOwnerTokenLimitSchema, { account, state: "recorded", usedTokens: 10n,
    windowStart: "2026-03-01", windowEnd: "2026-03-31", revision: 5n });
  const read = vi.fn(async () => reply);
  const write = vi.fn<contract.ProviderSharingApi["setOwnerTokenLimit"]>(async input => {
    const limit = input.change?.case === "maxTokens" ? BigInt(input.change.value) : undefined;
    reply = create(contract.ProviderSharingOwnerTokenLimitSchema, {
      ...reply, revision: reply.revision + 3n, limitTokens: limit, blocked: limit !== undefined && limit <= 10n
    });
    return reply;
  });
  Object.assign(f.api, { ownerTokenLimit: read, setOwnerTokenLimit: write });
  const { container, render } = await mount(f);
  expect(read).toHaveBeenCalledWith({ account }, expect.any(AbortSignal));
  const open = async () => act(async () => button(container, "My 30-day token limit").click());
  const toggle = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')!;
  const save = () => button(document.body, "Save limit");
  await open();
  expect(document.body.textContent).toContain("cache reads and writes");
  expect(document.body.textContent).not.toContain("excludes cached tokens");
  await act(async () => toggle().click());
  const amount = document.querySelector<HTMLInputElement>('[role="dialog"] input[inputmode="decimal"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(amount, "0.000010");
    amount.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.body.textContent).toContain("immediately pause your access");
  await act(async () => save().click());
  expect(write).toHaveBeenCalledWith(expect.objectContaining({ account, expectedRevision: 5n,
    change: { case: "maxTokens", value: 10n } }), expect.any(AbortSignal));
  expect(container.textContent).toContain("10 / 10 tokens");
  expect(container.textContent).toContain("from other devices is paused");
  await open();
  await act(async () => toggle().click());
  const replaced = create(contract.GetHostedAgentCatalogResponseSchema, { ...f.catalog,
    backends: [{ ...f.catalog.backends[0]!, instanceGeneration: 4n }] });
  f.readCatalog.mockResolvedValueOnce(replaced);
  await act(async () => save().click());
  expect(write).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain("Could not confirm the limit");
  write.mockResolvedValueOnce(create(contract.ProviderSharingOwnerTokenLimitSchema, {
    account: { ...account, providerId: "other" }, revision: 9n
  }));
  await act(async () => save().click());
  expect(container.textContent).toContain("10 / 10 tokens");
  await act(async () => save().click());
  expect(write).toHaveBeenLastCalledWith(expect.objectContaining({ account, expectedRevision: 8n,
    change: { case: "clear", value: true } }), expect.any(AbortSignal));
  expect(container.textContent).not.toContain("10 / 10 tokens");
  await open();
  f.catalog.backends[0]!.instanceGeneration = 4n;
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.textContent).not.toContain("My 30-day token limit");
  expect(f.createLink).not.toHaveBeenCalled();
});

it("previews the member's seven-day model limits and saves only the current member's draft with access", async () => {
  const f = fixture(), share = f.value.owned[0]!;
  const modelAccess = vi.fn<contract.ProviderSharingApi["modelAccess"]>(async () => create(contract.SetProviderShareModelAccessResponseSchema));
  Object.assign(f.api, { modelAccess });
  share.revision = 8n;
  share.availableModels = ["large", "chatgpt/large", "small"].map(modelId => create(contract.ModelDescriptorSchema, { key: { modelId }, displayName: modelId }));
  share.memberBudgets = [create(contract.ProviderSharingMemberBudgetSchema, {
    memberId: "member", status: { state: "recorded", totalTokens: 100n, windowStart: "2026-03-08", windowEnd: "2026-03-14" },
    modelUsage: [{ modelId: "large", tokens: 80n }, { modelId: "small", tokens: 20n }]
  })];
  const { container, render } = await mount(f);
  const editor = container.querySelector("details.remote-model-access")!;
  await act(async () => button(container, "Add model limit").click());
  expect(editor.textContent).toContain("2026-03-08 – 2026-03-14");
  expect(editor.textContent).toContain("Current share 80.00% · Would pause if enabled");
  const picker = editor.querySelector<HTMLSelectElement>(".provider-member-rule select")!;
  expect([...picker.options].map(option => option.value)).toEqual(["large", "small"]);
  const field = editor.querySelector<HTMLInputElement>('input[type="number"]')!;
  const edit = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const invalid of ["", "0", "50.5", "101"]) {
    await edit(invalid);
    expect(field.value).toBe(invalid);
    expect(button(container, "Save model access").disabled).toBe(true);
  }
  await edit("080");
  expect(field.value).toBe("080");
  await act(async () => {
    const select = editor.querySelector("select")!;
    select.value = "small";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => editor.querySelector<HTMLInputElement>('.provider-member-budget input[type="checkbox"]')!.click());
  expect(editor.textContent).toContain("Paused when saved");
  await act(async () => button(container, "Save model access").click());
  expect(modelAccess).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share", memberId: "member", expectedRevision: 8n, memberGeneration: 1n,
    budget: { basis: "member-input-output-7d", enabled: true, recommendedModel: "small", rules: [{ id: expect.any(String), modelId: "large", maxPercent: 80 }] }
  }), expect.any(AbortSignal));
  share.members[0]!.generation++;
  share.memberBudgets = [];
  await render();
  expect(container.textContent).not.toContain("Add model limit");
});

it("keeps an unsupported member policy until the owner explicitly clears it on the original grant", async () => {
  const f = fixture(), share = f.value.owned[0]!;
  const modelAccess = vi.fn<contract.ProviderSharingApi["modelAccess"]>(async () => create(contract.SetProviderShareModelAccessResponseSchema));
  Object.assign(f.api, { modelAccess });
  share.revision = 8n;
  share.members[0]!.modelAccess = contract.toRemoteModelAccess([]);
  share.memberBudgets = [create(contract.ProviderSharingMemberBudgetSchema, {
    memberId: "member", clearOnly: true, policy: { enabled: true, basis: "member-input-output-7d", recommendedModel: "small",
      rules: [{ id: "original", modelId: "large", maxPercent: 35 }] }
  })];
  const { container } = await mount(f);
  const section = container.querySelector(".provider-member-budget")!;
  expect(section.textContent).toContain("large · 35% · Enabled");
  expect(section.textContent).toContain("Recommended model · small");
  expect(section.querySelector("select, input[type=number]")).toBeNull();
  expect(section.textContent).not.toContain("Add model limit");
  const clear = section.querySelector<HTMLInputElement>("input[type=checkbox]")!;
  const save = button(container, "Save model access");
  expect(clear.checked).toBe(false);
  expect(save.disabled).toBe(true);
  await act(async () => clear.click());
  expect(save.disabled).toBe(false);
  await act(async () => clear.click());
  expect(save.disabled).toBe(true);
  expect(modelAccess).not.toHaveBeenCalled();
  await act(async () => clear.click());
  await act(async () => save.click());
  expect(modelAccess).toHaveBeenCalledWith(expect.objectContaining({ shareId: "share", memberId: "member",
    expectedRevision: 8n, memberGeneration: 1n, access: contract.toRemoteModelAccess([]),
    budget: { basis: "member-input-output-7d", enabled: false, recommendedModel: "", rules: [] }
  }), expect.any(AbortSignal));
});

it("shows only the active member's limits without requesting their optional usage history and rejects forged progress", async () => {
  const f = fixture();
  f.list.mockResolvedValue(create(contract.ListProviderSharesResponseSchema, { received: [{ joinId: "accepted", providerName: "Shared engine", state: "active" }] }));
  const reply = create(contract.GetReceivedProviderShareInsightsResponseSchema, { insights: {
    visibility: {}, usageStatus: "disabled", quotaStatus: "disabled",
    memberTokenLimit: { state: "recorded", usedTokens: 120n, limitTokens: 150n, windowStart: "2026-02-13",
      windowEnd: "2026-03-14", nextWindowAtMs: BigInt(Date.parse("2026-03-15T04:00:00Z")) },
    memberBudget: { state: "recorded", enabled: true, totalTokens: 100n, windowStart: "2026-03-08", windowEnd: "2026-03-14",
      nextWindowAtMs: BigInt(Date.parse("2026-03-15T04:00:00Z")), recommendedModel: "small",
      rules: [{ rule: { id: "original", modelId: "large", maxPercent: 50 }, tokens: 80n, usedPercent: 80, wouldBlock: true, blocked: true }] }
  } });
  f.insights.mockResolvedValue(reply);
  const { container } = await mount(f);
  await act(async () => button(container, "Received").click());
  await act(async () => button(container, "Quota and usage details").click());
  expect(f.insights).toHaveBeenCalledWith("accepted", false, expect.any(AbortSignal));
  expect(container.textContent).toContain("large · 80.0% / 50% · Paused");
  expect(container.textContent).toContain("120 / 150 tokens");
  expect(container.textContent).toContain("Recommended model · small");
  reply.insights!.memberBudget!.rules[0]!.blocked = false;
  await act(async () => button(container, "Refresh details").click());
  expect(container.textContent).toContain("Details could not be loaded");
  expect(container.textContent).not.toContain("Recommended model · small");
});

it("shows each anonymous quota window and its balance in the accepted Provider's details", async () => {
  const f = fixture();
  f.list.mockResolvedValue(create(contract.ListProviderSharesResponseSchema, { received: [{ joinId: "accepted", providerName: "Shared engine", state: "active" }] }));
  f.insights.mockResolvedValue(create(contract.GetReceivedProviderShareInsightsResponseSchema, { insights: {
    visibility: { quota: true }, quotaStatus: "ready", usageStatus: "disabled", accounts: [{ state: "ready", usage: {
      providerId: "shared-provider", observedAt: { seconds: 100n }, primaryWindow: { usedPercent: 70 },
      buckets: [{ id: "window-1", displayName: "Weekly", primaryWindow: { usedPercent: 70, windowMinutes: 10080 } },
        { id: "window-2", displayName: "Fast", primaryWindow: { usedPercent: 2.5 } }],
      credits: { balance: "4.50", currencyCode: "CNY" }
    } }, { state: "ready", usage: { providerId: "shared-provider", observedAt: { seconds: 100n }, primaryWindow: { usedPercent: 45 } } }]
  } }));
  const { container } = await mount(f);
  await act(async () => button(container, "Received").click());
  expect(f.insights).not.toHaveBeenCalled();
  await act(async () => button(container, "Quota and usage details").click());
  expect(f.insights).toHaveBeenCalledWith("accepted", false, expect.any(AbortSignal));
  const rows = [...container.querySelectorAll("p")].map(row => row.textContent);
  expect(rows).toEqual(expect.arrayContaining(["Account 1: Available", "Weekly · Remaining 30.0% · 10080 min", "Fast · Remaining 97.5%",
    "Balance 4.50 CNY", "Account 2: Available", "Remaining 55.0%"]));
  expect(rows.filter(row => row?.includes("30.0%"))).toHaveLength(1);
});

it("toggles received share credential trust in Settings and blocks enabling when paused", async () => {
  const f = fixture();
  f.list.mockResolvedValue(create(contract.ListProviderSharesResponseSchema, {
    received: [
      { joinId: "active-join", providerName: "Shared Claude", owner: { name: "Magi" }, hostServerId: "peer-1", state: "active", trustedForCredentials: false },
      { joinId: "paused-join", providerName: "Paused Codex", owner: { name: "Alex" }, hostServerId: "peer-2", state: "paused", trustedForCredentials: false }
    ]
  }));
  const { container } = await mount(f);
  await act(async () => button(container, "Received").click());
  const checkboxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes[0]!.checked).toBe(false);
  expect(checkboxes[0]!.disabled).toBe(false);
  expect(checkboxes[1]!.disabled).toBe(true);
  await act(async () => { checkboxes[0]!.click(); });
  expect(f.setTrust).toHaveBeenCalledWith(expect.any(String), "active-join", true, expect.any(AbortSignal));
});
