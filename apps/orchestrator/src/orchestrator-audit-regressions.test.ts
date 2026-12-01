import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it } from "vitest";
import { OperationalStore } from "@joko/store";
import { loadConfig } from "./config.js";
import { ConnectionManager } from "./connection-manager.js";
import { CredentialVault } from "./credential-vault.js";
import { CredentialManager } from "./credential-manager.js";
import { deviceAuthorizationService } from "./device-authorization-service.js";
import { readStandaloneMcpServers } from "./standalone-mcp-config.js";
import { standaloneTimeout, standaloneTurnStallMs } from "./standalone-timeout.js";
import { HistoryMaintenance } from "./history-maintenance.js";
import { createOrchestratorApplication } from "./application.js";
import { createPublicServer } from "./server.js";
import { mkdtemp } from "./test-paths.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("orchestrator core audit regressions", () => {
  it("emits Cache-Control: no-store and baseline security headers on Connect RPC responses", async () => {
    const dir = await mkdtemp(join(tmpdir(), "joko-server-headers-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const workspaceRoot = join(dir, "workspace");
    const dataDirectory = join(dir, "data");
    mkdirSync(workspaceRoot, { recursive: true });
    mkdirSync(dataDirectory, { recursive: true });
    const config = loadConfig({
      JOKO_HOST: "127.0.0.1",
      JOKO_PORT: "44318",
      JOKO_INTERNAL_PORT: "44317",
      JOKO_ALLOW_INSECURE_LOOPBACK: "1",
      JOKO_LAN_DISCOVERY: "0",
      JOKO_VOICE_DICTIONARY_LAN_DISCOVERY: "0",
      JOKO_DATA_DIR: dataDirectory,
      JOKO_WORKSPACE_ROOT: workspaceRoot
    });
    const app = await createOrchestratorApplication(config);
    cleanups.push(() => app.close());
    const server = await createPublicServer(app);
    cleanups.push(() => server.close());

    const response = await server.inject({
      method: "POST",
      url: "/joko.v1.ConnectionService/GetServerInfo",
      headers: { "content-type": "application/json" },
      payload: "{}"
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("defers ConnectionManager revocation notifications until outer transaction commit and isolates throwing listeners", () => {
    const store = new OperationalStore(":memory:", { now: () => 1_000 });
    cleanups.push(() => store.close());
    const manager = new ConnectionManager(store, { now: () => 1_000 });
    manager.openPairingWindow();
    const challenge = manager.requestPairing("Desk", { defaultName: "Desk", kind: "desktop", platform: "win32", appVersion: "0.1.0" });
    const paired = manager.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Primary" });

    let called = 0;
    let secondCalled = 0;
    manager.onRevoked(paired.connection.id, () => { called += 1; throw new Error("boom"); });
    manager.onRevoked(paired.connection.id, () => { secondCalled += 1; });

    expect(() => store.transaction(() => {
      manager.revoke(paired.connection.id);
      expect(called).toBe(0);
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(called).toBe(0);
    expect(store.getConnection(paired.connection.id).state).toBe("active");

    store.transaction(() => {
      manager.revoke(paired.connection.id);
      expect(called).toBe(0);
    });
    expect(called).toBe(1);
    expect(secondCalled).toBe(1);
    expect(store.getConnection(paired.connection.id).state).toBe("revoked");
  });

  it("rejects truncated AES-GCM tags and bad nonces in CredentialVault.open", async () => {
    const dir = await mkdtemp(join(tmpdir(), "joko-vault-audit-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vault = await CredentialVault.open(join(dir, "master.key"));
    const sealed = vault.seal("top-secret", "ref:1");
    expect(vault.open(sealed, "ref:1")).toBe("top-secret");

    const truncatedTag = Buffer.from(sealed.tag, "base64").subarray(0, 8).toString("base64");
    expect(() => vault.open({ ...sealed, tag: truncatedTag }, "ref:1")).toThrow("invalid");
    const shortNonce = Buffer.from(sealed.nonce, "base64").subarray(0, 8).toString("base64");
    expect(() => vault.open({ ...sealed, nonce: shortNonce }, "ref:1")).toThrow("invalid");
  });

  it("serializes CredentialManager mutations so replaceSecret cannot resurrect a concurrently deleted credential", async () => {
    const dir = await mkdtemp(join(tmpdir(), "joko-cred-audit-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const vault = await CredentialVault.open(join(dir, "master.key"));
    const manager = new CredentialManager({
      vault,
      storagePath: join(dir, "credentials.json")
    });
    await manager.initialize();
    const ticket = manager.createUploadTicket({ connectionId: "conn-1", maximumBytes: 1024 });
    manager.uploadBytes(ticket.credentialUploadTicketId, Buffer.from("secret-1", "utf8"), "conn-1");
    await manager.commitUpload({
      credentialUploadTicketId: ticket.credentialUploadTicketId,
      credentialReferenceId: "user:key-1",
      displayName: "Key 1",
      kind: "api_key",
      connectionId: "conn-1"
    });
    const delPromise = manager.delete("user:key-1");
    const replacePromise = manager.replaceSecret("user:key-1", "secret-2");
    expect(await delPromise).toBe(true);
    await expect(replacePromise).rejects.toThrow();
    expect(manager.list()).toHaveLength(0);
  });

  it("rejects standalone MCP configs declaring both bearerTokenEnvVar and headerEnvVars.Authorization", () => {
    expect(() => readStandaloneMcpServers([{
      id: "mcp-1",
      transport: "http",
      url: "https://mcp.example.com/rpc",
      bearerTokenEnvVar: "MCP_BEARER",
      headerEnvVars: { Authorization: "MCP_AUTH" }
    }], "pi")).toThrow();
  });

  it("keeps standalone turn stall timeout strictly below total timeout at 1000ms", () => {
    expect(standaloneTurnStallMs(1000)).toBeLessThan(1000);
    expect(standaloneTimeout("headless", "1000").turnStallMs).toBeLessThan(1000);
    expect(standaloneTurnStallMs(60_000)).toBe(48_000);
  });

  it("maps DeviceAuthorizationConflictError rate limits to FailedPrecondition on lookup RPCs", () => {
    const store = new OperationalStore(":memory:");
    cleanups.push(() => store.close());
    const service = deviceAuthorizationService(
      store,
      () => { throw new ConnectError("unauth", Code.Unauthenticated); },
      () => ({ origin: "https://node.example", serverId: "srv-1", endpointPublicKey: "ed25519:" + "a".repeat(64) }),
      () => 1_000
    );
    let sawPrecondition = false;
    for (let i = 0; i < 35; i += 1) {
      try {
        service.findDeviceAuthorizationInvitation({ invitationCode: "ABCD-EFGH" } as never, {} as never);
      } catch (error) {
        if (error instanceof ConnectError && error.code === Code.FailedPrecondition) {
          sawPrecondition = true;
          break;
        }
      }
    }
    expect(sawPrecondition).toBe(true);
  });

  it("rejects starting a second concurrent HistoryMaintenance cleanup job", async () => {
    const dir = await mkdtemp(join(tmpdir(), "joko-hist-audit-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = new OperationalStore(join(dir, "op.db"));
    cleanups.push(() => store.close());
    const connections = new ConnectionManager(store);
    connections.openPairingWindow();
    const challenge = connections.requestPairing("Desk", { defaultName: "Desk", kind: "desktop", platform: "win32", appVersion: "0.1.0" });
    const paired = connections.completePairing({ challengeId: challenge.id, code: challenge.code, connectionName: "Primary" });

    let releaseWork!: () => void;
    const workGate = new Promise<void>((resolve) => { releaseWork = resolve; });
    const maintenance = new HistoryMaintenance({
      store,
      activeSessions: { prepare: async () => [], release: () => undefined },
      externalRecords: { removeSessionHistory: async () => undefined },
      workDatabase: async () => {
        await workGate;
        return {
          activeTaskCount: 0, deletedTaskCount: 0, archivedTaskCount: 0,
          messageCount: 0, skippedTaskCount: 0, affectedSessionIds: [], activeSessionIds: []
        };
      }
    });
    cleanups.push(async () => { releaseWork(); await maintenance.close(); });

    const scan1 = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    const scan2 = maintenance.scan({ retention: "7-days", includeActiveTasks: true });
    maintenance.beginCleanup(scan1.scanId, false, paired.connection);
    expect(() => maintenance.beginCleanup(scan2.scanId, false, paired.connection))
      .toThrow("already running");
    releaseWork();
    await maintenance.close();
  });
});
