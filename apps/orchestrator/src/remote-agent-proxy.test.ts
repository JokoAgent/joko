import { create } from "@bufbuild/protobuf";
import type { HandlerContext } from "@connectrpc/connect";
import * as contract from "@joko/contracts";
import type {
  AgentAuthConnection,
  RemoteProcessStartRequest,
  RemoteReverseForwardHandle,
  RemoteReverseForwardRequest,
  RemoteSshTransportLease,
  ResolvedAgentAuthConnectorPort
} from "@joko/remote-ssh";
import { OperationalStore } from "@joko/store";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LEGACY_AGENT_PROXY_REMOTE_PORT,
  RemoteAgentProxyManager,
  buildAgentProxyShellExports,
  normalizeAgentProxyUrl,
  redactAgentProxyUrlForLog
} from "./remote-agent-proxy.js";
import { createRemoteHostConnectService } from "./remote-host-connect-service.js";
import { RemoteHostRegistry } from "./remote-host-registry.js";
import { mkdtempSync } from "./test-paths.js";

const openStores: OperationalStore[] = [];
const tempRoots: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "joko-remote-agent-proxy-"));
  tempRoots.push(root);
  const dbPath = join(root, "state.sqlite");
  const store = new OperationalStore(dbPath);
  openStores.push(store);
  store.upsertBackend({
    id: "pi-1",
    displayName: "Pi",
    version: "1",
    health: "healthy",
    adapterKind: "pi-stdio",
    instanceGeneration: 1,
    installationState: "installed",
    authenticationState: "authenticated",
    capabilities: new Map(),
    models: [],
    tools: [],
    diagnostics: []
  });
  store.upsertTarget({
    id: "target-1",
    backendId: "pi-1",
    displayName: "Workspace",
    workspaceRoot: root,
    trusted: true,
    managed: false
  });
  return { root, dbPath, store };
}

function createFakeConnector() {
  const startedProcesses: RemoteProcessStartRequest[] = [];
  const reverseRequests: RemoteReverseForwardRequest[] = [];
  const closeTunnel = vi.fn(async () => undefined);
  const closeConnection = vi.fn(async () => undefined);

  const connector: ResolvedAgentAuthConnectorPort = {
    capabilities: {
      commandExecution: true,
      processStreaming: true,
      fileTransfer: true,
      tcpForwarding: true,
      interactiveTerminal: false
    },
    connect: vi.fn(async (request) => {
      await request.verifyHostKey({
        algorithm: "ssh-ed25519",
        key: Uint8Array.of(7, 8, 9)
      });
      request.onAuthenticating();
      const connection: AgentAuthConnection = {
        capabilities: {
          commandExecution: true,
          processStreaming: true,
          fileTransfer: true,
          tcpForwarding: true,
          interactiveTerminal: false
        },
        processes: {
          open: vi.fn(async (procReq: RemoteProcessStartRequest) => {
            startedProcesses.push(procReq);
            throw new Error("intercepted-open");
          })
        },
        forwarding: {
          open: vi.fn(async () => {
            throw new Error("not-used");
          }),
          listen: vi.fn(async (fwdReq: RemoteReverseForwardRequest) => {
            reverseRequests.push(fwdReq);
            return {
              remoteHost: fwdReq.remoteListenHost ?? "127.0.0.1",
              remotePort: fwdReq.remoteListenPort ?? LEGACY_AGENT_PROXY_REMOTE_PORT,
              close: closeTunnel
            };
          })
        },
        close: closeConnection
      };
      return connection;
    })
  };
  return { connector, startedProcesses, reverseRequests, closeTunnel, closeConnection };
}

describe("SSH host displayName and agentProxy", () => {
  it("validates proxy URLs, redacts credentials for logs, and builds shell exports including socks5 flag", () => {
    expect(normalizeAgentProxyUrl("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
    expect(normalizeAgentProxyUrl("socks5h://proxy.internal:1080")).toBe("socks5h://proxy.internal:1080");
    expect(normalizeAgentProxyUrl("http://user:pass@proxy.internal:7890")).toBeUndefined();
    expect(normalizeAgentProxyUrl("ftp://proxy.internal:21")).toBeUndefined();
    expect(normalizeAgentProxyUrl("http://proxy.internal:7890 'bad'")).toBeUndefined();

    expect(redactAgentProxyUrlForLog("http://user:secret@proxy.internal:7890/path")).toBe("http://proxy.internal:7890");
    expect(redactAgentProxyUrlForLog("invalid value")).toBe("[redacted]");

    const socksExports = buildAgentProxyShellExports("socks5h://127.0.0.1:1080");
    expect(socksExports).toContain("export HTTPS_PROXY='socks5h://127.0.0.1:1080'");
    expect(socksExports).toContain("export NO_PROXY='localhost,127.0.0.1,::1'");
    expect(socksExports).toContain("export JOKO_INSTALL_SOCKS=1");
  });

  it("persists displayName and agentProxy through Connect RPC and OperationalStore across reopen", async () => {
    const { dbPath, store } = createFixture();
    const { connector } = createFakeConnector();
    const registry = new RemoteHostRegistry({ store, ownerId: "owner-1", connector });
    const service = createRemoteHostConnectService(
      registry,
      () => ({ connectionId: "conn-1", authKeyDigest: "digest-1", localDesktop: true })
    );
    const ctx = { signal: new AbortController().signal } as HandlerContext;

    const created = await service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "req-create-1",
      targetId: "target-1",
      hostId: "gpu-box",
      displayName: "GPU Box (Tokyo)",
      hostname: "10.0.0.8",
      port: 22,
      user: "dev",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT,
      agentProxy: create(contract.RemoteHostAgentProxySchema, {
        enabled: true,
        mode: contract.RemoteHostAgentProxyMode.TUNNEL,
        localHost: "127.0.0.1",
        localPort: 7890,
        remotePort: 17893
      })
    }), ctx);
    expect(created.host?.displayName).toBe("GPU Box (Tokyo)");
    expect(created.host?.agentProxy).toMatchObject({
      enabled: true,
      mode: contract.RemoteHostAgentProxyMode.TUNNEL,
      localHost: "127.0.0.1",
      localPort: 7890,
      remotePort: 17893
    });

    // Rejects privileged remote port (<1024) and embedded credentials in env proxyUrl.
    await expect(service.createRemoteHost(create(contract.CreateRemoteHostRequestSchema, {
      requestId: "req-bad-port",
      targetId: "target-1",
      hostId: "bad-port",
      hostname: "10.0.0.9",
      port: 22,
      user: "dev",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT,
      agentProxy: create(contract.RemoteHostAgentProxySchema, {
        enabled: true,
        mode: contract.RemoteHostAgentProxyMode.TUNNEL,
        localHost: "127.0.0.1",
        localPort: 7890,
        remotePort: 80
      })
    }), ctx)).rejects.toThrow(/1024/);

    // Updating without updateAgentProxy preserves agentProxy; switching to env updates it.
    const switched = await service.updateRemoteHost(create(contract.UpdateRemoteHostRequestSchema, {
      targetId: "target-1",
      hostId: "gpu-box",
      displayName: "Tokyo A100",
      hostname: "10.0.0.8",
      port: 22,
      user: "dev",
      authenticationMode: contract.RemoteHostAuthenticationMode.SYSTEM_AGENT,
      updateAgentProxy: true,
      agentProxy: create(contract.RemoteHostAgentProxySchema, {
        enabled: true,
        mode: contract.RemoteHostAgentProxyMode.ENV,
        proxyUrl: "http://proxy.internal:8080"
      }),
      expectedRevision: created.host!.revision
    }), ctx);
    expect(switched.host?.displayName).toBe("Tokyo A100");
    expect(switched.host?.agentProxy).toMatchObject({
      enabled: true,
      mode: contract.RemoteHostAgentProxyMode.ENV,
      proxyUrl: "http://proxy.internal:8080"
    });

    // Reopening the database retains both displayName and agentProxy.
    await registry.close();
    store.close();
    const reopened = new OperationalStore(dbPath);
    openStores.push(reopened);
    const hydrated = reopened.getRemoteHost("owner-1", "target-1", "gpu-box");
    expect(hydrated.displayName).toBe("Tokyo A100");
    expect(hydrated.agentProxy).toEqual({
      enabled: true,
      mode: "env",
      proxyUrl: "http://proxy.internal:8080"
    });

    // Explicit clear removes both displayName and agentProxy.
    const cleared = reopened.updateRemoteHost({
      ownerId: "owner-1",
      targetId: "target-1",
      id: "gpu-box",
      displayName: null,
      agentProxy: null,
      expectedRevision: hydrated.revision
    });
    expect(cleared.displayName).toBeUndefined();
    expect(cleared.agentProxy).toBeUndefined();
  });

  it("opens reverse tunnel once for tunnel mode, injects proxy env into remote processes, and tears down on disconnect", async () => {
    const { store } = createFixture();
    const fake = createFakeConnector();
    const registry = new RemoteHostRegistry({ store, ownerId: "owner-1", connector: fake.connector });

    const created = registry.create({
      targetId: "target-1",
      id: "isolated-box",
      displayName: "Isolated Box",
      hostname: "10.0.0.20",
      port: 22,
      user: "dev",
      source: "manual",
      authenticationMode: "system_agent",
      agentProxy: {
        enabled: true,
        mode: "tunnel",
        localHost: "127.0.0.1",
        localPort: 7890,
        remotePort: 18893
      }
    });
    const connected = await registry.connect("target-1", "isolated-box", created.revision);
    expect(connected.ok).toBe(true);

    const firstAuthority = await registry.captureProcessAuthority("target-1", "isolated-box");
    const secondAuthority = await registry.captureProcessAuthority("target-1", "isolated-box");
    // Reverse forward opened once and reused across repeated captures on the same generation.
    expect(fake.reverseRequests).toEqual([{
      signal: expect.any(AbortSignal),
      remoteListenHost: "127.0.0.1",
      remoteListenPort: 18893,
      localDestinationHost: "127.0.0.1",
      localDestinationPort: 7890
    }]);
    expect(firstAuthority.agentProxyEnv).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:18893",
      HTTP_PROXY: "http://127.0.0.1:18893",
      NO_PROXY: "localhost,127.0.0.1,::1",
      https_proxy: "http://127.0.0.1:18893",
      http_proxy: "http://127.0.0.1:18893",
      no_proxy: "localhost,127.0.0.1,::1"
    });
    expect(secondAuthority.agentProxyEnv).toEqual(firstAuthority.agentProxyEnv);

    await expect(firstAuthority.lease.processes!.open({
      executable: "/bin/sh",
      args: ["-c", "echo ok"],
      cwd: "/",
      env: { CODEX_HOME: "/home/dev/.codex" }
    })).rejects.toThrow("intercepted-open");
    expect(fake.startedProcesses[0]?.env).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:18893",
      HTTP_PROXY: "http://127.0.0.1:18893",
      NO_PROXY: "localhost,127.0.0.1,::1",
      https_proxy: "http://127.0.0.1:18893",
      http_proxy: "http://127.0.0.1:18893",
      no_proxy: "localhost,127.0.0.1,::1",
      CODEX_HOME: "/home/dev/.codex"
    });

    await registry.disconnect("target-1", "isolated-box", connected.host.revision);
    expect(fake.closeTunnel).toHaveBeenCalledTimes(1);
    await registry.close();
  });

  it("retires a pending reverse forward and never lets a late handle replace a new transport", async () => {
    const manager = new RemoteAgentProxyManager();
    const host = { targetId: "target", id: "host", revision: 1n, agentProxy: {
      enabled: true, mode: "tunnel", localHost: "127.0.0.1", localPort: 7890, remotePort: 18893
    } } as const;
    let finishOld!: (handle: RemoteReverseForwardHandle) => void;
    const old = new Promise<RemoteReverseForwardHandle>(resolve => { finishOld = resolve; });
    const lateClose = vi.fn(async () => {});
    const newClose = vi.fn(async () => {});
    const listen = vi.fn<NonNullable<RemoteSshTransportLease["forwarding"]>["listen"]>()
      .mockReturnValueOnce(old)
      .mockResolvedValue({ remoteHost: "127.0.0.1", remotePort: 18894, close: newClose });
    const transport: RemoteSshTransportLease = {
      capabilities: createFakeConnector().connector.capabilities,
      forwarding: { listen, open: async () => { throw new Error("not used"); } }
    };
    const caller = new AbortController();
    const first = manager.ensureProxyEnv(host, transport, 1, caller.signal);
    const second = manager.ensureProxyEnv(host, transport, 1);
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(1));
    caller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(listen.mock.calls[0]![0].signal?.aborted).toBe(false);
    const refused = expect(second).rejects.toThrow();
    await manager.closeHost(host.targetId, host.id);
    await refused;
    expect(listen.mock.calls[0]![0].signal?.aborted).toBe(true);

    const active = new AbortController();
    const env = await manager.ensureProxyEnv(host, transport, 2, active.signal);
    active.abort();
    expect(listen.mock.calls[1]![0].signal?.aborted).toBe(false);
    expect(env?.["HTTPS_PROXY"]).toBe("http://127.0.0.1:18894");
    finishOld({ remoteHost: "127.0.0.1", remotePort: 18893, close: lateClose });
    await vi.waitFor(() => expect(lateClose).toHaveBeenCalledTimes(1));
    expect(await manager.ensureProxyEnv(host, transport, 2)).toBe(env);
    expect(listen).toHaveBeenCalledTimes(2);
    expect(newClose).not.toHaveBeenCalled();
    await manager.closeAll();
    expect(newClose).toHaveBeenCalledTimes(1);
    expect(lateClose).toHaveBeenCalledTimes(1);
  });
});
