// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { create, toBinary } from "@bufbuild/protobuf";
import { DeviceSshGrantSchema, PrepareDeviceSshIdentityResponseSchema } from "@joko/contracts";
import { Code, ConnectError } from "@connectrpc/connect";

import { pairedHostId } from "../paired-device-ssh.js";
import type { AppController } from "../controller.js";
import {
  emptySnapshot,
  type AppSnapshot,
  type CredentialDraft,
  type RemoteBackendRuntimeInstallEventView,
  type RemoteBackendRuntimeView,
  type RemoteHostDraft,
  type RemoteHostView,
  type SshKeyView
} from "../model.js";
import { translate } from "../i18n.js";
import { RemoteHostsSettings, saveRemoteHostDraft } from "./RemoteHostsSettings.js";

const roots: Root[] = [];
beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses one authoritative catalog stream and keeps an edited root through snapshots and late import ACKs", async () => {
  const fixture = await mountSettings();
  const ready = { ...host(), trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 }, status: { state: "ready" as const, changedAt: 2 } };
  await fixture.publish([ready]);
  const root = input("Remote workspace path");
  await change(root, "/home/joko/unsaved");
  await fixture.render({ ...fixture.controller });
  expect(fixture.controller.watchRemoteHosts).toHaveBeenCalledTimes(1);
  expect(fixture.controller.listRemoteHosts).not.toHaveBeenCalled();
  await act(async () => button("Import SSH config").click());
  await fixture.publish([]);
  expect(root.value).toBe("/home/joko/unsaved");
  expect(button("Use remote workspace").disabled).toBe(true);
  await act(async () => fixture.importResult.resolve([ready]));
  expect(document.querySelectorAll(".remote-host-row")).toHaveLength(0);
  expect(root.value).toBe("/home/joko/unsaved");
});

it("reviews a paired computer without enrolling and confirms only an explicit withdrawal", async () => {
  const errors = vi.spyOn(console, "error");
  const fixture = await mountSettings({ strict: true });
  const source = { id: "paired", name: "Named device", deviceId: "controller", origin: "https://example.test", serverId: "peer" };
  const fingerprint = "SHA256:" + "K".repeat(43);
  const prepareDeviceSshIdentity = vi.fn(async () => toBinary(PrepareDeviceSshIdentityResponseSchema,
    create(PrepareDeviceSshIdentityResponseSchema, { fingerprint, withdrawnHosts: 2 })));
  vi.stubGlobal("jokoDesktop", { prepareDeviceSshIdentity });
  const grant = create(DeviceSshGrantSchema, { controllerDeviceId: source.deviceId, targetDeviceId: "studio", targetName: "Studio",
    authority: "approval", fingerprint, endpoint: { reachable: true, addresses: ["studio.local"], port: 2222, user: "fixture",
      hostKeys: [{ algorithm: "ssh-ed25519", fingerprint: "SHA256:" + "H".repeat(43) }] } });
  const request = vi.fn(async (_id: string, change?: { authority: string; publicKey?: string }) =>
    change ? { ...grant, fingerprint: "" } : grant);
  const controller = { ...fixture.controller, pairedSsh: { sources: [source], localDeviceId: "local", open: () => ({
    source, request, assertCurrent: vi.fn()
  }) } };
  await fixture.render(controller);
  await fixture.publish([]);
  const workspace = input("Remote workspace path");
  await change(workspace, "/home/joko/keep");
  await act(async () => button("Review access").click());
  expect(request).toHaveBeenCalledWith("");
  expect(document.body.textContent).toContain("Account fixture · Port 2222");
  expect(document.body.textContent).toContain(grant.endpoint!.hostKeys[0]!.fingerprint);
  expect(button("Register and connect").disabled).toBe(false);
  await act(async () => button("Withdraw key").click());
  expect(button("Register and connect").disabled).toBe(true);
  await act(async () => button("Cancel").click());
  expect(request).toHaveBeenCalledOnce();
  await act(async () => button("Withdraw key").click());
  await act(async () => button("Confirm").click());
  expect(prepareDeviceSshIdentity).toHaveBeenCalledOnce();
  expect(request).toHaveBeenLastCalledWith("studio", { authority: "approval" });
  expect(controller.createRemoteHost).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Key withdrawn");
  expect(document.body.textContent).not.toContain(fingerprint);
  await fixture.render(fixture.controller);
  expect(input("Remote workspace path")).toBe(workspace);
  expect(workspace.value).toBe("/home/joko/keep");
  expect(document.body.textContent).not.toContain("Key withdrawn");
  expect(errors).not.toHaveBeenCalled();
});

it.each(["studio.local", "198.19.1.2"])("restores only a usable paired address and pin despite a reordered announcement for %s", async previous => {
  const fixture = await mountSettings({ strict: true });
  const source = { id: "paired", name: "Named device", deviceId: "controller", origin: "https://example.test", serverId: "peer" };
  const fingerprint = "SHA256:" + "H".repeat(43);
  const grant = create(DeviceSshGrantSchema, { controllerDeviceId: source.deviceId, targetDeviceId: "studio", targetName: "Studio",
    authority: "approval", endpoint: { reachable: true, addresses: ["198.19.1.2", "2001:2::a", "new.local", "studio.local"], port: 2222, user: "fixture",
      hostKeys: [{ algorithm: "ssh-rsa", fingerprint: "SHA256:" + "B".repeat(43) }, { algorithm: "ssh-ed25519", fingerprint }] } });
  const request = vi.fn(async () => grant);
  await fixture.render({ ...fixture.controller, pairedSsh: { sources: [source], localDeviceId: "local", open: () => ({
    source, request, assertCurrent: vi.fn()
  }) } });
  await fixture.publish([{ ...host(), id: pairedHostId(source, "studio"), hostname: previous, port: 2222,
    trust: { algorithm: "ssh-ed25519", sha256Fingerprint: fingerprint, pinnedAt: 1 } }]);
  await act(async () => button("Review access").click());
  const selected = Array.from(document.querySelectorAll("select"), item => item.value);
  const usable = previous === "studio.local";
  expect(selected).toEqual(expect.arrayContaining([usable ? "studio.local" : "new.local", fingerprint]));
  const options = Array.from(document.querySelectorAll("option"), item => item.value);
  expect(options).not.toContain("198.19.1.2");
  expect(options).not.toContain("2001:2::a");
  if (!usable) expect(document.body.textContent).toContain("saved address (198.19.1.2");
  expect(document.body.textContent).not.toContain("saved address (studio.local");
  expect(request).toHaveBeenCalledOnce();
});

it("shows both SSH fingerprints and submits the observed key only after confirmation", async () => {
  const fixture = await mountSettings();
  const trusted = { ...host(), trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:old-key", pinnedAt: 1 } };
  const observedHostKey = { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:new-key" };
  const failed = { ...trusted, revision: 3n,
    status: { state: "failed" as const, changedAt: 4, failure: { code: "hostKeyChanged", retryable: false } } };
  vi.mocked(fixture.controller.testRemoteHostConnection).mockResolvedValue({ ...failed, observedHostKey });
  await fixture.publish([trusted]);
  await act(async () => button("Test").click());
  expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(trusted.trust.sha256Fingerprint);
  expect(document.querySelector("[role=alertdialog]")?.textContent).toContain(observedHostKey.sha256Fingerprint);
  await act(async () => button("Cancel").click());
  expect(fixture.controller.clearRemoteHostTrust).not.toHaveBeenCalled();

  await fixture.publish([failed]);
  await act(async () => button("Test").click());
  await act(async () => button("Trust observed key").click());
  expect(fixture.controller.clearRemoteHostTrust).toHaveBeenCalledExactlyOnceWith("target-one", "build-box", 3n, observedHostKey);
});

it("submits the startup auto-connect preference once and waits for Watch truth", async () => {
  const fixture = await mountSettings();
  const current = host();
  const mutation = deferred<RemoteHostView>();
  vi.mocked(fixture.controller.setRemoteHostAutoConnect).mockReturnValueOnce(mutation.promise);
  await fixture.publish([current]);

  const toggle = button("Connect automatically when the service starts");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle.click());
  expect(fixture.controller.setRemoteHostAutoConnect).toHaveBeenCalledWith(
    "target-one",
    "build-box",
    1n,
    1n,
    true
  );
  expect(toggle.disabled).toBe(true);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(fixture.controller.connectRemoteHost).not.toHaveBeenCalled();
  expect(fixture.controller.disconnectRemoteHost).not.toHaveBeenCalled();

  await act(async () => mutation.resolve({ ...current, autoConnect: true, autoConnectRevision: 2n }));
  expect(toggle.disabled).toBe(false);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await fixture.publish([{ ...current, autoConnect: true, autoConnectRevision: 2n }]);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("keeps the watched auto-connect value after failure and retires errors from an old controller owner", async () => {
  const fixture = await mountSettings();
  const current = host();
  const failed = deferred<RemoteHostView>();
  vi.mocked(fixture.controller.setRemoteHostAutoConnect).mockReturnValueOnce(failed.promise);
  await fixture.publish([current]);
  const toggle = button("Connect automatically when the service starts");
  await act(async () => toggle.click());
  await act(async () => failed.reject(new Error("preference failed")));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.disabled).toBe(false);
  expect(document.body.textContent).toContain("The Remote Host action could not be confirmed");

  await act(async () => document.querySelector<HTMLButtonElement>(".error-banner button")?.click());
  const retired = deferred<RemoteHostView>();
  vi.mocked(fixture.controller.setRemoteHostAutoConnect).mockReturnValueOnce(retired.promise);
  await act(async () => toggle.click());
  const replacement = {
    ...fixture.controller,
    setRemoteHostAutoConnect: (...args: Parameters<AppController["setRemoteHostAutoConnect"]>) => fixture.controller.setRemoteHostAutoConnect(...args)
  } as AppController;
  await fixture.render(replacement);
  await fixture.publish([current]);
  await act(async () => retired.reject(new Error("retired failure")));
  expect(document.body.textContent).not.toContain("The Remote Host action could not be confirmed");
  expect(button("Connect automatically when the service starts").getAttribute("aria-checked")).toBe("false");
});

it("keeps a source Host undeletable while another project is bound to it", async () => {
  const fixture = await mountSettings();
  const ready = { ...host(), trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 },
    status: { state: "ready" as const, changedAt: 2 } };
  fixture.snapshot = { ...fixture.snapshot, targets: fixture.snapshot.targets.map((target) => target.id === "target-two"
    ? { ...target, remoteWorkspace: { kind: "ssh", hostTargetId: "target-one", hostId: "build-box", workspaceRoot: "/srv/other" } }
    : target) };
  await fixture.render(fixture.controller);
  await fixture.publish([ready]);
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Delete"]')?.disabled).toBe(true);
  expect(fixture.controller.deleteRemoteHost).not.toHaveBeenCalled();
});

it("browses the selected SSH Host's typed home path and child, then only prefills the binding draft", async () => {
  const fixture = await mountSettings();
  const ready = { ...host(), revision: 4n, trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 }, status: { state: "ready" as const, changedAt: 2 } };
  const list = vi.mocked(fixture.controller.listRemoteHostDirectories);
  list.mockImplementation(async (targetId, hostId, targetRevision, hostRevision, path) => ({
    targetId, hostId, targetRevision, hostRevision,
    path: path === "~" ? "/home/joko" : path,
    parentPath: path === "/home/joko/project" ? "/home/joko" : "/home",
    directories: path === "~" ? [{ name: "project", path: "/home/joko/project" }] : [],
    truncated: false
  }));
  await fixture.publish([ready]);
  await change(input("Remote workspace path"), "~");
  await act(async () => button("Browse SSH Host").click());
  expect(list).toHaveBeenCalledWith("target-one", "build-box", 1n, 4n, "~", expect.any(AbortSignal));
  expect(input("Remote workspace path").value).toBe("~");
  await act(async () => button("project").click());
  expect(document.body.textContent).toContain("/home/joko/project");
  await act(async () => button("Use this directory").click());
  expect(input("Remote workspace path").value).toBe("/home/joko/project");
  expect(fixture.controller.updateTarget).not.toHaveBeenCalled();
  await act(async () => button("Use remote workspace").click());
  expect(fixture.controller.updateTarget).toHaveBeenCalledWith("target-one", {
    workspaceLocation: { kind: "remote", hostId: "build-box", workspaceRoot: "/home/joko/project" }
  }, 1n);
});

it("keeps an SSH directory selected with a trailing space through another browse and bind", async () => {
  const fixture = await mountSettings();
  await fixture.publish([{ ...host(), revision: 4n, trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 },
    status: { state: "ready" as const, changedAt: 2 } }]);
  const list = vi.mocked(fixture.controller.listRemoteHostDirectories);
  list.mockImplementation(async (targetId, hostId, targetRevision, hostRevision, path) => ({
    targetId, hostId, targetRevision, hostRevision, path: path || "/srv", parentPath: path ? "/srv" : "/", truncated: false,
    directories: path ? [] : ["project", "project "].map(name => ({ name, path: "/srv/" + name }))
  }));
  await act(async () => button("Browse SSH Host").click());
  await act(async () => button('"project "').click());
  await act(async () => button("Use this directory").click());
  expect(input("Remote workspace path").value).toBe("/srv/project ");
  await act(async () => button("Browse SSH Host").click());
  expect(list).toHaveBeenLastCalledWith("target-one", "build-box", 1n, 4n, "/srv/project ", expect.any(AbortSignal));
  await act(async () => button("Use this directory").click());
  await act(async () => button("Use remote workspace").click());
  expect(fixture.controller.updateTarget).toHaveBeenCalledWith("target-one", {
    workspaceLocation: { kind: "remote", hostId: "build-box", workspaceRoot: "/srv/project " }
  }, 1n);
});

it("retires a delayed SSH directory listing when the selected Host revision changes", async () => {
  const fixture = await mountSettings();
  const ready = { ...host(), revision: 4n, trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 }, status: { state: "ready" as const, changedAt: 2 } };
  const listing = deferred<Awaited<ReturnType<AppController["listRemoteHostDirectories"]>>>();
  vi.mocked(fixture.controller.listRemoteHostDirectories).mockReturnValue(listing.promise);
  await fixture.publish([ready]);
  await act(async () => button("Browse SSH Host").click());
  const signal = vi.mocked(fixture.controller.listRemoteHostDirectories).mock.calls[0]![5]!;
  await fixture.publish([{ ...ready, revision: 5n }]);
  expect(signal.aborted).toBe(true);
  await act(async () => listing.resolve({ targetId: "target-one", hostId: "build-box", targetRevision: 1n,
    hostRevision: 4n, path: "/home/joko", parentPath: "/home", directories: [], truncated: false }));
  expect(document.body.textContent).not.toContain("Use this directory");
  expect(input("Remote workspace path").value).toBe("");
});

it("shows SSH browse failure, retries an empty directory, and cancels without changing the draft", async () => {
  const fixture = await mountSettings();
  const ready = { ...host(), trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 }, status: { state: "ready" as const, changedAt: 2 } };
  const list = vi.mocked(fixture.controller.listRemoteHostDirectories);
  list.mockRejectedValueOnce(new Error("SSH directory unavailable"));
  list.mockImplementation(async (targetId, hostId, targetRevision, hostRevision) => ({
    targetId, hostId, targetRevision, hostRevision, path: "/home/joko", parentPath: "/home", directories: [], truncated: false
  }));
  await fixture.publish([ready]);
  await act(async () => button("Browse SSH Host").click());
  expect(document.body.textContent).toContain("SSH directory unavailable");
  await act(async () => button("Retry").click());
  expect(document.body.textContent).toContain("No subdirectories are available here.");
  await act(async () => button("Cancel").click());
  expect(document.body.textContent).not.toContain("Use this directory");
  expect(input("Remote workspace path").value).toBe("");
  expect(fixture.controller.updateTarget).not.toHaveBeenCalled();
});

it("retires target occurrences and ignores their late mutation errors without using the page action handler", async () => {
  const fixture = await mountSettings();
  await fixture.publish([host()]);
  await act(async () => button("Import SSH config").click());
  const select = document.querySelector<HTMLSelectElement>(".remote-host-target-card select")!;
  await act(async () => { select.value = "target-two"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await fixture.publish([{ ...host(), targetId: "target-two", id: "second-host" }]);
  await act(async () => { select.value = "target-one"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await fixture.publish([]);
  await act(async () => fixture.importResult.reject(new Error("Retired import failed")));
  expect(document.querySelectorAll(".remote-host-row")).toHaveLength(0);
  expect(document.body.textContent).not.toContain("Retired import failed");
  expect(fixture.runAction).not.toHaveBeenCalled();
});

it("preserves a binding draft on concurrent project change until explicitly reloaded", async () => {
  const fixture = await mountSettings();
  await fixture.publish([{ ...host(), trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 }, status: { state: "ready", changedAt: 2 } }]);
  await change(input("Remote workspace path"), "/home/joko/local-edit");
  fixture.snapshot = { ...fixture.snapshot, targets: fixture.snapshot.targets.map(target => ({ ...target, revision: 2n, remoteWorkspace: { kind: "ssh", hostTargetId: target.id, hostId: "build-box", workspaceRoot: "/home/joko/other-window" } })) };
  await fixture.render(fixture.controller);
  expect(input("Remote workspace path").value).toBe("/home/joko/local-edit");
  expect(button("Use remote workspace").disabled).toBe(true);
  await act(async () => button("Reload latest values").click());
  expect(input("Remote workspace path").value).toBe("/home/joko/other-window");
});

it("opens a fresh authoritative stream after StrictMode cleanup and page restoration", async () => {
  const fixture = await mountSettings({ strict: true });
  await fixture.publish([host()]);
  expect(button("Add host").disabled).toBe(false);
  const before = vi.mocked(fixture.controller.watchRemoteHosts).mock.calls.length;
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(button("Add host").disabled).toBe(true);
  await act(async () => window.dispatchEvent(new Event("pageshow")));
  expect(fixture.controller.watchRemoteHosts).toHaveBeenCalledTimes(before + 1);
  await fixture.publish([host()]);
  expect(button("Add host").disabled).toBe(false);
});

it.each(["connection", "pagehide", "back", "watchEnd"] as const)("admits one credential upload and stops the host continuation after %s", async retirement => {
  const upload = deferred<void>();
  const saveCredential = vi.fn(() => upload.promise);
  const fixture = await mountSettings({ saveCredential });
  await fixture.publish([host()]);
  const edit = button("Edit");
  await act(async () => { edit.focus(); edit.click(); });
  await change(input("Hostname"), "edited.internal");
  await change(document.querySelector<HTMLTextAreaElement>("textarea")!, "fictional-private-key");
  await act(async () => {
    const form = document.querySelector("form")!;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(saveCredential).toHaveBeenCalledTimes(1);
  if (retirement === "connection") {
    const watch: AppController["watchRemoteHosts"] = (...args) => fixture.controller.watchRemoteHosts(...args);
    expect(watch).not.toBe(fixture.controller.watchRemoteHosts);
    await fixture.render({ ...fixture.controller, watchRemoteHosts: watch });
  }
  else if (retirement === "watchEnd") await fixture.finishStream();
  else await act(async () => {
    if (retirement === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else button("Back").click();
  });
  if (retirement !== "back") {
    expect(document.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
    expect(input("Hostname").value).toBe("edited.internal");
    expect(button("Save").disabled).toBe(true);
  }
  await act(async () => upload.resolve());
  expect(fixture.controller.createRemoteHost).not.toHaveBeenCalled();
  expect(fixture.controller.updateRemoteHost).not.toHaveBeenCalled();
  expect(fixture.runAction).not.toHaveBeenCalled();
  if (retirement === "back") expect(document.activeElement).toBe(edit);
});

it("keeps an uploaded key reference after a failed host save and retries only the host mutation", async () => {
  const fixture = await mountSettings();
  const update = vi.mocked(fixture.controller.updateRemoteHost);
  update.mockRejectedValueOnce(new Error("Concurrent host change"));
  await fixture.publish([host()]);
  const edit = button("Edit");
  await act(async () => edit.click());
  await change(document.querySelector<HTMLTextAreaElement>("textarea")!, "fictional-private-key");
  await act(async () => button("Save").click());
  expect(document.querySelector("[role=alert]")).not.toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("");
  const uploadedId = vi.mocked(fixture.controller.saveCredential).mock.calls[0]![0].id;
  expect(update.mock.calls[0]![3].credentialReferenceId).toBe(uploadedId);
  const savedKeyField = [...document.querySelectorAll("label")].find(node => node.querySelector("span")?.textContent === "Saved private key");
  expect(savedKeyField?.querySelector('[role="combobox"]')?.textContent).toBe("Selected private key");
  await act(async () => button("Save").click());
  expect(fixture.controller.saveCredential).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(2);
  expect(update.mock.calls[1]![3].credentialReferenceId).toBe(uploadedId);
  expect(document.querySelector("[role=dialog]")).toBeNull();
  expect(document.activeElement).toBe(edit);
});

describe("Remote Host settings", () => {
  it("uploads a private key only through the credential channel and projects only its reference", async () => {
    const secret = "-----BEGIN PRIVATE KEY-----\nraw-secret-material\n-----END PRIVATE KEY-----";
    const savedHost = host();
    const saveCredential = vi.fn(async (_draft: CredentialDraft): Promise<void> => undefined);
    const createRemoteHost = vi.fn(async (_targetId: string, _draft: RemoteHostDraft): Promise<RemoteHostView> => savedHost);
    const updateRemoteHost = vi.fn(async (
      _targetId: string,
      _hostId: string,
      _expectedRevision: bigint,
      _draft: RemoteHostDraft
    ): Promise<RemoteHostView> => savedHost);
    const controller = { saveCredential, createRemoteHost, updateRemoteHost } satisfies Pick<
      AppController,
      "saveCredential" | "createRemoteHost" | "updateRemoteHost"
    >;

    await expect(saveRemoteHostDraft({
      controller,
      targetId: "target-one",
      draft: {
        id: "build-box",
        hostname: "build.internal",
        port: 22,
        user: "joko",
        authentication: "privateKey"
      },
      privateKey: secret,
      context: { signal: new AbortController().signal, isCurrent: () => true, onCredentialSaved: vi.fn() }
    })).resolves.toBe(savedHost);

    expect(saveCredential).toHaveBeenCalledOnce();
    expect(saveCredential.mock.calls[0]![0]).toMatchObject({ kind: "sshPrivateKey", secret });
    expect(createRemoteHost).toHaveBeenCalledOnce();
    const durableDraft = createRemoteHost.mock.calls[0]![1];
    expect(durableDraft.credentialReferenceId).toMatch(/^ssh-key-/u);
    expect(JSON.stringify(createRemoteHost.mock.calls)).not.toContain(secret);
    expect(updateRemoteHost).not.toHaveBeenCalled();
  });

  it("removes stale private-key references when switching to the system agent", async () => {
    const savedHost = host();
    const saveCredential = vi.fn(async (_draft: CredentialDraft): Promise<void> => undefined);
    const createRemoteHost = vi.fn(async (_targetId: string, _draft: RemoteHostDraft): Promise<RemoteHostView> => savedHost);
    const controller = {
      saveCredential,
      createRemoteHost,
      updateRemoteHost: vi.fn(async (
        _targetId: string,
        _hostId: string,
        _expectedRevision: bigint,
        _draft: RemoteHostDraft
      ): Promise<RemoteHostView> => savedHost)
    } satisfies Pick<AppController, "saveCredential" | "createRemoteHost" | "updateRemoteHost">;

    await saveRemoteHostDraft({
      controller,
      targetId: "target-one",
      draft: {
        id: "build-box",
        hostname: "build.internal",
        port: 22,
        user: "joko",
        authentication: "systemAgent",
        credentialReferenceId: "stale-key"
      },
      privateKey: "",
      context: { signal: new AbortController().signal, isCurrent: () => true, onCredentialSaved: vi.fn() }
    });

    expect(saveCredential).not.toHaveBeenCalled();
    expect(createRemoteHost.mock.calls[0]![1].credentialReferenceId).toBeUndefined();
  });
});

function host(): RemoteHostView {
  return {
    targetId: "target-one",
    id: "build-box",
    hostname: "build.internal",
    port: 22,
    user: "joko",
    source: "manual",
    authentication: "privateKey",
    credentialReferenceId: "ssh-key-reference",
    status: { state: "disconnected", changedAt: 1 },
    autoConnect: false,
    autoConnectRevision: 1n,
    revision: 1n
  };
}

it("probes and manages the fixed remote Backend runtime with exact Target and Host authority", async () => {
  const fixture = await mountSettings({ runtimeSetup: true });
  const probe = vi.mocked(fixture.controller.probeRemoteBackendRuntime);
  probe
    .mockResolvedValueOnce(runtime("notInstalled"))
    .mockResolvedValueOnce(runtime("ready"))
    .mockResolvedValue(runtime("notInstalled"));
  const readyHost: RemoteHostView = {
    ...host(),
    trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 },
    status: { state: "ready", changedAt: 2 }
  };

  await fixture.publish([readyHost]);
  expect(probe).toHaveBeenCalledWith("target-one", "build-box", 1n, 1n, expect.any(AbortSignal));
  expect(document.body.textContent).toContain("Required version 0.177.0");
  expect(document.body.textContent).toContain("Not installed");

  await act(async () => button("Install").click());
  expect(fixture.controller.installRemoteBackendRuntime).toHaveBeenCalledWith(
    "target-one",
    "build-box",
    1n,
    1n,
    false,
    expect.any(AbortSignal)
  );
  expect(document.body.textContent).toContain("Ready");
  expect(button("Reinstall").disabled).toBe(false);

  await act(async () => button("Uninstall").click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.textContent).toContain("Uninstall Codex?");
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent === "Uninstall")!;
  await act(async () => confirm.click());
  expect(fixture.controller.uninstallRemoteBackendRuntime).toHaveBeenCalledWith(
    "target-one",
    "build-box",
    1n,
    1n
  );
  expect(document.body.textContent).toContain("Not installed");
});

it("observes the original uninstall after the same Remote Host panel remounts", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const fixture = await mountSettings({ runtimeSetup: true });
    const completed = deferred<RemoteBackendRuntimeView>();
    let removed = false;
    const probe = vi.mocked(fixture.controller.probeRemoteBackendRuntime);
    probe.mockResolvedValueOnce(runtime("ready")).mockImplementation(async () => runtime(removed ? "notInstalled" : "probing"));
    vi.mocked(fixture.controller.uninstallRemoteBackendRuntime).mockReturnValueOnce(completed.promise);
    const readyHost: RemoteHostView = {
      ...host(),
      trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 },
      status: { state: "ready", changedAt: 2 }
    };
    await fixture.publish([readyHost]);
    await act(async () => button("Uninstall").click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')]
      .find(candidate => candidate.textContent === "Uninstall")!;
    await act(async () => confirm.click());

    const select = document.querySelector<HTMLSelectElement>(".remote-host-target-card select")!;
    await act(async () => { select.value = "target-two"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await fixture.publish([]);
    await act(async () => { select.value = "target-one"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await fixture.publish([readyHost]);
    const panel = document.querySelector(".remote-runtime-setup")!;
    expect(probe).toHaveBeenCalledTimes(2);
    expect(panel.textContent).toContain("Checking");
    expect(panel.textContent).not.toContain("The runtime could not be checked");
    expect(panel.textContent).not.toContain("Not installed");

    removed = true;
    await act(async () => completed.resolve(runtime("notInstalled")));
    expect(panel.textContent).not.toContain("Not installed");
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenLastCalledWith("target-one", "build-box", 1n, 1n, expect.any(AbortSignal));
    expect(panel.textContent).toContain("Not installed");
    expect(button("Install").disabled).toBe(false);
    expect(fixture.controller.uninstallRemoteBackendRuntime).toHaveBeenCalledExactlyOnceWith("target-one", "build-box", 1n, 1n);
    expect(fixture.controller.installRemoteBackendRuntime).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("requires a successful probe before offering another install after an unconfirmed stream", async () => {
  const fixture = await mountSettings({ runtimeSetup: true });
  vi.mocked(fixture.controller.probeRemoteBackendRuntime)
    .mockResolvedValueOnce(runtime("notInstalled"))
    .mockRejectedValue(new Error("probe unavailable"));
  vi.mocked(fixture.controller.installRemoteBackendRuntime).mockImplementation(async function* () {
    throw new Error("stream ended without a terminal result");
  });
  await fixture.publish([{
    ...host(),
    trust: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:test", pinnedAt: 1 },
    status: { state: "ready", changedAt: 2 }
  }]);

  await act(async () => button("Install").click());
  expect(document.body.textContent).toContain("Check required");
  expect(document.body.textContent).toContain("Runtime installation was interrupted");
  expect([...document.querySelectorAll("button")].some((candidate) => candidate.textContent === "Install")).toBe(false);
  expect(button("Check").disabled).toBe(false);
});

it("keeps the exact node key in a Host draft, fences draft recipes, and retries saving without copying private credentials", async () => {
  const fixture = await mountSettings();
  await fixture.publish([host()]);
  await act(async () => button("Edit").click());
  await selectNodeAuthentication();
  await act(async () => button("Work keyssh-ed25519SHA256:work").click());
  const first = deferred<string>();
  vi.mocked(fixture.controller.getSshKeyInstallCommand).mockImplementationOnce(() => first.promise);
  await act(async () => button("Show installation command").click());
  const request = vi.mocked(fixture.controller.getSshKeyInstallCommand).mock.calls[0]!;
  expect(request[0]).toEqual({ keyId: "work", expectedFingerprint: "SHA256:work", destination: { kind: "draftHost", hostname: "build.internal", user: "joko", port: 22 }, shell: "posix" });
  await change(input("Hostname"), "other.internal");
  expect(request[1].aborted).toBe(true);
  await act(async () => first.resolve("stale recipe"));
  expect(document.body.textContent).not.toContain("stale recipe");
  await act(async () => button("Show installation command").click());
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Installation command"]')?.value).toBe("current recipe");
  vi.mocked(fixture.controller.updateRemoteHost).mockRejectedValueOnce(new Error("Concurrent update"));
  await act(async () => button("Save").click());
  expect(input("Hostname").value).toBe("other.internal");
  expect(fixture.controller.saveCredential).not.toHaveBeenCalled();
  expect(vi.mocked(fixture.controller.updateRemoteHost).mock.calls[0]![3]).toMatchObject({ authentication: "nodeKey", nodeKey: { id: "work", expectedFingerprint: "SHA256:work" }, credentialReferenceId: undefined });
  await act(async () => button("Save").click());
  expect(fixture.controller.updateRemoteHost).toHaveBeenCalledTimes(2);
});

it("shows the service-node agent recovery path in an unsaved Host and removes it after refresh", async () => {
  const fixture = await mountSettings();
  await fixture.publish([host()]);
  await act(async () => button("Edit").click());
  vi.mocked(fixture.controller.listSshKeys).mockResolvedValueOnce({ keys: [], agentState: "unavailable", generationSupported: true, servicePlatform: "macos" });
  await selectNodeAuthentication();
  expect(document.body.textContent).toContain("macOS service node");
  expect(document.body.textContent).toContain("SSH_AUTH_SOCK");
  expect(document.body.textContent).toContain("explicitly add that key");
  vi.mocked(fixture.controller.listSshKeys).mockResolvedValueOnce({ keys: [], agentState: "ready", generationSupported: true, servicePlatform: "macos" });
  await act(async () => button("Refresh").click());
  expect(document.body.textContent).not.toContain("macOS service node");
  expect(fixture.controller.addSshKeyToAgent).not.toHaveBeenCalled();
});

it("retains generated identity after uncertain agent loading, refreshes explicitly and never submits the surrounding Host form", async () => {
  const fixture = await mountSettings({ strict: true });
  await fixture.publish([host()]);
  await act(async () => button("Edit").click());
  await selectNodeAuthentication();
  vi.mocked(fixture.controller.addSshKeyToAgent).mockRejectedValueOnce(new ConnectError("ssh_key.outcome_unknown", Code.FailedPrecondition));
  await act(async () => { button("Generate key").focus(); button("Generate key").click(); });
  const form = document.querySelector<HTMLFormElement>(".ssh-key-form")!;
  await act(async () => form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  await act(async () => { submit.focus(); submit.click(); });
  expect(fixture.controller.generateSshKey).toHaveBeenCalledOnce();
  expect(fixture.controller.addSshKeyToAgent).toHaveBeenCalledWith("generated", "SHA256:generated", undefined, expect.any(AbortSignal));
  expect(fixture.controller.updateRemoteHost).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Key generated. Loading it into the SSH agent was not confirmed.");
  expect(button("Save").disabled).toBe(true);
  const selected = document.querySelector<HTMLButtonElement>('.ssh-key-choice[aria-pressed="true"]')!;
  expect(selected.textContent).toContain("Generated key");
  expect(document.activeElement).toBe(selected);
  await act(async () => button("Refresh").click());
  expect(button("Save").disabled).toBe(false);
  await act(async () => button("Save").click());
  expect(vi.mocked(fixture.controller.updateRemoteHost).mock.calls[0]![3].nodeKey).toEqual({ id: "generated", expectedFingerprint: "SHA256:generated" });
  expect(fixture.controller.generateSshKey).toHaveBeenCalledOnce();
  expect(fixture.controller.saveCredential).not.toHaveBeenCalled();
});

it("keeps an unsafe generated key out of a Host draft until manual correction and a fresh catalog", async () => {
  const fixture = await mountSettings();
  await fixture.publish([host()]);
  await act(async () => button("Edit").click());
  await selectNodeAuthentication();
  vi.mocked(fixture.controller.addSshKeyToAgent).mockRejectedValueOnce(new ConnectError("ssh_key.unsafe_permissions", Code.FailedPrecondition));
  await act(async () => button("Generate key").click());
  const form = document.querySelector<HTMLFormElement>(".ssh-key-form")!;
  await act(async () => form.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  await act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
  expect(document.body.textContent).toContain("Correct the key permissions on the service host");
  expect(document.body.textContent).not.toContain("ssh_key.unsafe_permissions");
  expect(button("Save").disabled).toBe(true);
  expect(fixture.controller.updateRemoteHost).not.toHaveBeenCalled();
  vi.mocked(fixture.controller.listSshKeys).mockResolvedValueOnce({ keys: [{ id: "work", name: "Work key", algorithm: "ssh-ed25519", comment: "", sha256Fingerprint: "SHA256:work", modifiedAt: 1, inAgent: true }], agentState: "ready", generationSupported: true, servicePlatform: "windows" });
  await act(async () => button("Refresh").click());
  expect(document.body.textContent).toContain("selected key is missing or changed");
  expect(button("Save").disabled).toBe(true);
});

it("rechecks the same Host key after manual permission correction and shows the connection recovery path", async () => {
  const fixture = await mountSettings();
  await fixture.publish([{ ...host(), authentication: "nodeKey", credentialReferenceId: undefined,
    nodeKey: { id: "work", expectedFingerprint: "SHA256:work" },
    status: { state: "failed", changedAt: 2, failure: { code: "nodeKeyUnavailable", retryable: false } } }]);
  expect(document.body.textContent).toContain("check its directory and private-file permissions");
  expect(translate("zh-CN", "settings.remoteHosts.failure.nodeKeyUnavailable")).toContain("私钥文件权限");
  vi.mocked(fixture.controller.readSshPublicKey).mockRejectedValueOnce(new ConnectError("ssh_key.unsafe_permissions", Code.FailedPrecondition));
  await act(async () => button("Edit").click());
  expect(document.body.textContent).toContain("ownership or permissions are unsafe");
  expect(button("Save").disabled).toBe(true);
  await act(async () => button("Refresh").click());
  expect(fixture.controller.readSshPublicKey).toHaveBeenCalledTimes(2);
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Public key"]')?.value).toBe("ssh-ed25519 fixture-public");
  expect(document.body.textContent).not.toContain("ownership or permissions are unsafe");
  expect(button("Save").disabled).toBe(false);
});

async function selectNodeAuthentication(): Promise<void> {
  const select = document.querySelector<HTMLSelectElement>('.remote-host-editor select')!;
  await act(async () => { select.value = "nodeKey"; select.dispatchEvent(new Event("change", { bubbles: true })); });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function mountSettings(options: {
  readonly strict?: boolean;
  readonly saveCredential?: AppController["saveCredential"];
  readonly runtimeSetup?: boolean;
} = {}) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container); roots.push(root);
  let deliver!: (hosts: readonly RemoteHostView[]) => void;
  let finish!: () => void;
  const importResult = deferred<readonly RemoteHostView[]>();
  const keys: SshKeyView[] = [{ id: "work", name: "Work key", algorithm: "ssh-ed25519", comment: "", sha256Fingerprint: "SHA256:work", modifiedAt: 1, inAgent: true }];
  const watchRemoteHosts = vi.fn((_targetId: string, signal?: AbortSignal) => ({
    [Symbol.asyncIterator]() { return this; },
    next: () => new Promise<IteratorResult<readonly RemoteHostView[]>>(resolve => {
      deliver = hosts => resolve({ done: false, value: hosts });
      finish = () => resolve({ done: true, value: undefined });
      if (signal?.aborted) resolve({ done: true, value: undefined });
      else signal?.addEventListener("abort", () => resolve({ done: true, value: undefined }), { once: true });
    })
  }));
  const controller = {
    listSshKeys: vi.fn(async () => ({ keys: [...keys], agentState: "ready", generationSupported: true, servicePlatform: "windows" })),
    generateSshKey: vi.fn(async () => { const key: SshKeyView = { id: "generated", name: "Generated key", algorithm: "ssh-ed25519", comment: "", sha256Fingerprint: "SHA256:generated", modifiedAt: 2, inAgent: false }; keys.push(key); return key; }),
    addSshKeyToAgent: vi.fn(async () => undefined),
    readSshPublicKey: vi.fn(async () => "ssh-ed25519 fixture-public"),
    getSshKeyInstallCommand: vi.fn(async () => "current recipe"),
    state: { connectionState: "connected", route: { kind: "settings" }, navigationRevision: 1 },
    watchRemoteHosts,
    getRemoteHostCapabilities: vi.fn(async () => ({ catalog: true, management: true, connectionControl: true, connectionTest: true, trustReset: true, commandExecution: true, processStreaming: true, fileTransfer: true, tcpForwarding: true, backendRuntimeSetup: options.runtimeSetup === true })),
    listRemoteHosts: vi.fn(async () => []),
    listRemoteHostDirectories: vi.fn(async () => { throw new Error("No SSH directory fixture configured."); }),
    refreshRemoteHostCatalog: vi.fn(() => importResult.promise),
    updateTarget: vi.fn(async () => undefined), saveCredential: options.saveCredential ?? vi.fn(async () => undefined),
    createRemoteHost: vi.fn(async () => host()), updateRemoteHost: vi.fn(async () => host()),
    deleteRemoteHost: vi.fn(async () => undefined), connectRemoteHost: vi.fn(async () => host()),
    setRemoteHostAutoConnect: vi.fn(async (_targetId, _hostId, expectedHostRevision, expectedAutoConnectRevision, enabled) => ({
      ...host(), revision: expectedHostRevision, autoConnectRevision: expectedAutoConnectRevision + 1n, autoConnect: enabled
    })),
    disconnectRemoteHost: vi.fn(async () => host()), testRemoteHostConnection: vi.fn(async () => host()), clearRemoteHostTrust: vi.fn(async () => host()),
    probeRemoteBackendRuntime: vi.fn(async () => runtime("notInstalled")),
    installRemoteBackendRuntime: vi.fn(async function* (): AsyncGenerator<RemoteBackendRuntimeInstallEventView> {
      yield { requestId: "install-one", sequence: 1n, phase: "downloading", runtime: runtime("installing"), observedAt: 4 };
      yield { requestId: "install-one", sequence: 2n, phase: "complete", runtime: runtime("ready"), observedAt: 5 };
    }),
    uninstallRemoteBackendRuntime: vi.fn(async () => runtime("notInstalled"))
  } as unknown as AppController;
  const fixture = {
    controller, importResult,
    runAction: vi.fn((_key: string, action: () => Promise<void>) => { void action().catch(() => undefined); }),
    snapshot: { ...emptySnapshot(), targets: ["target-one", "target-two"].map(id => ({ id, revision: 1n, backendId: "runtime", name: id, workspaceId: id, workspaceName: id, trusted: true, pinned: false, archived: false })) } as AppSnapshot,
    render: (next: AppController) => act(async () => {
      const view = <RemoteHostsSettings controller={next} snapshot={fixture.snapshot} runAction={fixture.runAction} t={(key, values) => translate("en", key, values)} />;
      root.render(options.strict ? <StrictMode>{view}</StrictMode> : view);
    }),
    publish: (hosts: readonly RemoteHostView[]) => act(async () => deliver(hosts)),
    finishStream: () => act(async () => finish())
  };
  await fixture.render(controller);
  return fixture;
}

function runtime(state: RemoteBackendRuntimeView["state"]): RemoteBackendRuntimeView {
  const ready = state === "ready";
  return {
    targetId: "target-one",
    hostId: "build-box",
    displayName: "Codex",
    expectedVersion: "0.177.0",
    ...(ready ? { installedVersion: "0.177.0" } : {}),
    state,
    canInstall: state === "notInstalled" || state === "failed" || state === "outcomeUnknown",
    canReinstall: ready,
    canUninstall: ready,
    observedAt: 3,
    targetRevision: 1n,
    hostRevision: 1n
  };
}

function input(label: string): HTMLInputElement {
  return [...document.querySelectorAll("label")].find(node => node.querySelector("span")?.textContent === label)!.querySelector("input")!;
}
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll("button")].find(node => node.textContent === label || node.getAttribute("aria-label") === label);
  if (result === undefined) throw new Error(`Missing button ${label}`);
  return result;
}
async function change(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
