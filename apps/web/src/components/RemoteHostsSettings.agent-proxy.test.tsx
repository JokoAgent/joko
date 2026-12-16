// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "../i18n.js";
import type { Translator } from "./types.js";
import type { AppController } from "../controller.js";
import type { AppSnapshot, RemoteHostCapabilitiesView, RemoteHostDraft, RemoteHostView } from "../model.js";
import { RemoteHostsSettings } from "./RemoteHostsSettings.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root) {
    await act(async () => { root?.unmount(); });
    root = undefined;
  }
  container?.remove();
  container = undefined;
});

function makeCapabilities(): RemoteHostCapabilitiesView {
  return {
    catalog: true,
    management: true,
    connectionControl: true,
    connectionTest: true,
    trustReset: true,
    commandExecution: true,
    processStreaming: true,
    fileTransfer: true,
    tcpForwarding: true,
    backendRuntimeSetup: false
  };
}

function makeHost(overrides: Partial<RemoteHostView> = {}): RemoteHostView {
  return {
    targetId: "target-1",
    id: "gpu-box",
    displayName: "Tokyo GPU",
    hostname: "10.0.0.5",
    port: 22,
    user: "dev",
    source: "manual",
    authentication: "systemAgent",
    agentProxy: {
      enabled: true,
      mode: "tunnel",
      localHost: "127.0.0.1",
      localPort: 7890,
      remotePort: 17893
    },
    status: { state: "disconnected", changedAt: 1 },
    autoConnect: false,
    autoConnectRevision: 1n,
    revision: 1n,
    ...overrides
  };
}

function setFieldValue(labelText: string, value: string): void {
  const labels = Array.from(document.querySelectorAll("label"));
  const label = labels.find(entry => entry.querySelector("span")?.textContent === labelText);
  if (!label) throw new Error(`Field label not found: ${labelText}`);
  const control = label.querySelector<HTMLInputElement | HTMLSelectElement>("input, select");
  if (!control) throw new Error(`Field control not found: ${labelText}`);
  const prototype = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  setter?.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
  control.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("RemoteHostsSettings displayName and agentProxy", () => {
  it("renders custom displayName and proxy summary, and submits displayName + agentProxy when adding a host", async () => {
    const initialHost = makeHost();
    const createdDrafts: RemoteHostDraft[] = [];
    const controller = {
      state: { connectionState: "connected", route: { path: "#/settings" }, navigationRevision: 1 },
      listSshKeys: vi.fn(async () => ({ keys: [], agentState: "ready", generationSupported: true })),
      generateSshKey: vi.fn(),
      addSshKeyToAgent: vi.fn(),
      readSshPublicKey: vi.fn(),
      getSshKeyInstallCommand: vi.fn(),
      getRemoteHostCapabilities: vi.fn(async () => makeCapabilities()),
      watchRemoteHosts: vi.fn(async function* () {
        yield [initialHost];
        await new Promise(() => {});
      }),
      listRemoteHostDirectories: vi.fn(),
      refreshRemoteHostCatalog: vi.fn(async () => [initialHost]),
      createRemoteHost: vi.fn(async (_targetId: string, draft: RemoteHostDraft) => {
        createdDrafts.push(draft);
        return makeHost({
          id: draft.id,
          ...(draft.displayName ? { displayName: draft.displayName } : {}),
          hostname: draft.hostname,
          port: draft.port,
          user: draft.user,
          ...(draft.agentProxy ? { agentProxy: draft.agentProxy } : {})
        });
      }),
      updateRemoteHost: vi.fn(),
      deleteRemoteHost: vi.fn(),
      setRemoteHostAutoConnect: vi.fn(),
      connectRemoteHost: vi.fn(),
      disconnectRemoteHost: vi.fn(),
      testRemoteHostConnection: vi.fn(),
      clearRemoteHostTrust: vi.fn(),
      probeRemoteBackendRuntime: vi.fn(),
      installRemoteBackendRuntime: vi.fn(),
      uninstallRemoteBackendRuntime: vi.fn(),
      saveCredential: vi.fn(),
      updateTarget: vi.fn()
    } as unknown as AppController;

    const snapshot = {
      targets: [{
        id: "target-1",
        name: "Project",
        workspaceRoot: "/tmp/project",
        trusted: true,
        archived: false,
        revision: 1n
      }],
      settings: { credentials: [] }
    } as unknown as AppSnapshot;

    const t: Translator = (key, params) => translate("en", key, params);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        <RemoteHostsSettings
          controller={controller}
          snapshot={snapshot}
          activeTargetId="target-1"
          runAction={vi.fn()}
          t={t}
        />
      );
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.textContent).toContain("Tokyo GPU");
    expect(container.textContent).toContain("gpu-box · dev@10.0.0.5:22");
    expect(container.textContent).toContain("Proxy tunnel :17893");

    const addButton = Array.from(container.querySelectorAll("button")).find(btn => btn.textContent?.includes(t("settings.remoteHosts.add")));
    expect(addButton).toBeTruthy();
    await act(async () => { addButton!.click(); });

    await act(async () => {
      setFieldValue(t("settings.remoteHosts.alias"), "airgap-1");
      setFieldValue(t("settings.remoteHosts.displayName"), "Airgap Runner");
      setFieldValue(t("settings.remoteHosts.hostname"), "10.0.1.9");
      setFieldValue(t("settings.remoteHosts.user"), "runner");
      setFieldValue(t("settings.remoteHosts.agentProxy"), "env");
    });
    await act(async () => {
      setFieldValue(t("settings.remoteHosts.agentProxyUrl"), "socks5h://proxy.corp:1080");
    });

    const saveButton = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent?.trim() === t("common.save"));
    expect(saveButton).toBeTruthy();
    expect(saveButton!.disabled).toBe(false);
    await act(async () => { saveButton!.click(); await Promise.resolve(); });

    expect(createdDrafts).toHaveLength(1);
    expect(createdDrafts[0]).toMatchObject({
      id: "airgap-1",
      displayName: "Airgap Runner",
      hostname: "10.0.1.9",
      user: "runner",
      agentProxy: {
        enabled: true,
        mode: "env",
        proxyUrl: "socks5h://proxy.corp:1080"
      }
    });
  });
});
