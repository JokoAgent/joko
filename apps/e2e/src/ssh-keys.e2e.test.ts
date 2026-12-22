import { execFile } from "node:child_process";
import { randomBytes, randomUUID, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Code, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { RemoteHostAuthenticationMode, RemoteHostService, SetupSshEnrollmentState as Enrollment, SshAgentState, SshInstallShell, SshKeyPassphrasePurpose, SshKeyService } from "@joko/contracts";
import { CredentialManager, CredentialVault, RemoteHostRegistry } from "@joko/orchestrator";
import { FileSshConfigPort, SshKeyManager, sshHostKeyFingerprint, sshPublicKeyIdentity, type ResolvedAgentAuthConnectorPort } from "@joko/remote-ssh";
import { expect, it } from "vitest";
import { OrchestratorE2eFixture } from "./fixture.js";

it("uses authenticated single-use passphrase uploads and current Host authority through the SSH HTTP service", async () => {
  let identityDirectory = "";
  let agentInputCount = 0;
  let loadedPublicKey = "";
  const secret = "temporary key passphrase";
  const fixture = await OrchestratorE2eFixture.start({ createAuxiliaryServices: async (store, dataDirectory) => {
    identityDirectory = join(dataDirectory, "node-identity");
    await mkdir(identityDirectory, { mode: 0o700 });
    if (process.platform === "win32") await powershellKeyAcl("$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); [System.IO.Directory]::SetAccessControl($env:JOKO_KEY_ACL_PATH, $acl)", identityDirectory);
    const vault = await CredentialVault.open(join(dataDirectory, "credential-master.key"));
    const credentials = new CredentialManager({ vault, storagePath: join(dataDirectory, "credential-records.json") });
    await credentials.initialize();
    const sshKeys = new SshKeyManager({ directory: identityDirectory, agentCommand: async (args, input) => {
        if (args[0] === "-L") {
          expect(input).toBeUndefined();
          return loadedPublicKey === "" ? { code: 1, stdout: "The agent has no identities." } : { code: 0, stdout: loadedPublicKey };
        }
        if (process.platform === "darwin") {
          expect(args).toEqual(["--apple-use-keychain", "-k", join(identityDirectory, "id_joko")]);
          expect(input?.toString()).toBe(`${secret}\n`);
          loadedPublicKey = await readFile(join(identityDirectory, "id_joko.pub"), "utf8");
        } else {
          expect(args).toEqual(["-"]);
          expect(input?.toString()).toContain("PRIVATE KEY");
        }
        agentInputCount++;
        return { code: 0, stdout: "" };
      } });
    const filePath = join(dataDirectory, "ssh-config");
    await writeFile(filePath, "Host config-host\n  HostName config.example.test\n  IdentityFile ~/.ssh/id_joko\n  IdentitiesOnly yes\n");
    const sshConfig = new FileSshConfigPort({ filePath, listKeys: async () => (await sshKeys.list(AbortSignal.timeout(15_000))).keys });
    return { credentials, sshKeys, remoteHosts: new RemoteHostRegistry({
      store, ownerId: "orchestrator-e2e", sshConfig, defaultSshUser: "builder", nodeKeys: sshKeys
    }) };
  } });
  try {
    const first = await fixture.pair("SSH key manager");
    const second = await fixture.pair("Second key manager");
    const client = (authKey?: string) => createClient(SshKeyService, createConnectTransport({ baseUrl: fixture.baseUrl, httpVersion: "1.1",
      interceptors: authKey === undefined ? [] : [next => request => { request.header.set("authorization", `Bearer ${authKey}`); return next(request); }] }));
    const api = client(first.authKey);
    const other = client(second.authKey);
    await expect(client().listSshKeys({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await api.listSshKeys({})).toMatchObject({ keys: [], agentState: SshAgentState.READY });
    const ticket = (await api.beginSshKeyPassphraseUpload({ purpose: SshKeyPassphrasePurpose.GENERATE })).ticket!;
    const upload = (authKey: string, value: string) => fetch(new URL(ticket.relativeEndpoint, fixture.baseUrl), {
      method: "PUT", headers: { authorization: `Bearer ${authKey}`, "content-type": "application/octet-stream" }, body: Buffer.from(value)
    });
    expect((await upload(second.authKey, secret)).ok).toBe(false);
    expect((await upload(first.authKey, secret)).ok).toBe(true);
    await expect(other.generateSshKey({ name: "id_joko", passphraseUploadTicketId: ticket.ticketId })).rejects.toMatchObject({ code: Code.InvalidArgument });
    const key = (await api.generateSshKey({ name: "id_joko", comment: "Work identity", passphraseUploadTicketId: ticket.ticketId })).key!;
    expect(key.algorithm).toBe("ssh-ed25519");
    await expect(api.generateSshKey({ name: "id_joko", passphraseUploadTicketId: ticket.ticketId })).rejects.toMatchObject({ code: Code.InvalidArgument });
    expect((await api.listSshKeys({})).keys).toHaveLength(1);
    expect(fixture.application.credentials!.list()).toEqual([]);
    const publicKey = (await api.readSshPublicKey({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint })).publicKey;
    expect(publicKey).toContain("Work identity");
    expect(publicKey).not.toContain(secret);
    const addTicket = (await api.beginSshKeyPassphraseUpload({ purpose: SshKeyPassphrasePurpose.AGENT_ADD, keyId: key.id, expectedFingerprint: key.sha256Fingerprint })).ticket!;
    expect((await fetch(new URL(addTicket.relativeEndpoint, fixture.baseUrl), { method: "PUT", headers: { authorization: `Bearer ${first.authKey}`, "content-type": "application/octet-stream" }, body: Buffer.from(secret) })).ok).toBe(true);
    await expect(fixture.application.credentials!.commitUpload({ credentialUploadTicketId: addTicket.ticketId, connectionId: first.connectionId, kind: "ssh_private_key", displayName: "Wrong destination" })).rejects.toThrow("cannot be committed");
    await api.addSshKeyToAgent({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint, passphraseUploadTicketId: addTicket.ticketId });
    expect(agentInputCount).toBe(1);
    const targetId = [...fixture.targets.values()][0]!;
    const draftRecipe = await api.getSshKeyInstallCommand({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint,
      destination: { case: "draftHost", value: { hostname: "unsaved.example.test", user: "draft-user", port: 2222 } }, shell: SshInstallShell.POSIX });
    expect(draftRecipe.command).toContain("draft-user@unsaved.example.test");
    expect(draftRecipe.command).toContain("-p 2222");
    expect(fixture.application.remoteHosts!.list(targetId)).toEqual([]);
    await expect(api.getSshKeyInstallCommand({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint,
      destination: { case: "draftHost", value: { hostname: "-invalid", user: "draft-user", port: 2222 } }, shell: SshInstallShell.POSIX })).rejects.toMatchObject({ code: Code.InvalidArgument });
    const hostApi = createClient(RemoteHostService, createConnectTransport({ baseUrl: fixture.baseUrl, httpVersion: "1.1",
      interceptors: [next => request => { request.header.set("authorization", `Bearer ${first.authKey}`); return next(request); }] }));
    const saved = (await hostApi.createRemoteHost({ requestId: "save-selected-node-key", hostId: "build-host", targetId, hostname: "build.example.test", user: "builder", port: 22,
      authenticationMode: RemoteHostAuthenticationMode.NODE_KEY, nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint } })).host!;
    expect(saved.nodeKey).toMatchObject({ id: key.id, expectedFingerprint: key.sha256Fingerprint });
    expect(saved.credentialReferenceId).toBeUndefined();
    const host = fixture.application.remoteHosts!.get(targetId, saved.hostId);
    expect(host.nodeKey).toEqual({ id: key.id, expectedFingerprint: key.sha256Fingerprint });
    const targetRevision = fixture.application.store.getTarget(targetId).revision;
    const reviewedRequest = { requestId: randomUUID(), targetId, hostId: "reviewed-host", hostname: "trusted.example.test", user: "builder", port: 2222,
      authenticationMode: RemoteHostAuthenticationMode.NODE_KEY, nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint },
      reviewedTrust: { expectedTargetRevision: { value: targetRevision }, hostKey: { algorithm: "ssh-ed25519", sha256Fingerprint: "SHA256:" + "A".repeat(43) } } };
    const reviewed = (await hostApi.createRemoteHost(reviewedRequest)).host!;
    expect(reviewed).toMatchObject({ hostId: reviewedRequest.hostId, nodeKey: reviewedRequest.nodeKey, trust: reviewedRequest.reviewedTrust.hostKey });
    expect(reviewed.credentialReferenceId).toBeUndefined();
    expect((await hostApi.createRemoteHost(reviewedRequest)).host).toEqual(reviewed);
    await expect(hostApi.createRemoteHost({ ...reviewedRequest, requestId: randomUUID(), hostId: "conflicting-host",
      reviewedTrust: { ...reviewedRequest.reviewedTrust, hostKey: { ...reviewedRequest.reviewedTrust.hostKey, sha256Fingerprint: "SHA256:" + "B".repeat(43) } } }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition });
    expect((await hostApi.listRemoteHosts({ targetId })).hosts.map(row => row.hostId).sort()).toEqual([saved.hostId, reviewed.hostId].sort());
    const request = { keyId: key.id, expectedFingerprint: key.sha256Fingerprint, destination: { case: "savedHost" as const, value: { targetId, hostId: host.id, expectedRevision: { value: host.revision } } }, shell: SshInstallShell.POWERSHELL };
    expect((await api.getSshKeyInstallCommand(request)).command).toContain("builder@build.example.test");
    fixture.application.remoteHosts!.update({ id: host.id, targetId, hostname: "replacement.example.test", user: host.user, port: host.port, expectedRevision: host.revision, authenticationMode: "system_agent", credentialReferenceId: null, nodeKey: null });
    await expect(api.getSshKeyInstallCommand(request)).rejects.toMatchObject({ code: Code.Aborted });
    const catalog = await hostApi.refreshRemoteHostCatalog({ targetId, requestId: "import-pinned-ssh-host" });
    expect(catalog.hosts.find(row => row.hostId === "config-host")).toMatchObject({
      authenticationMode: RemoteHostAuthenticationMode.NODE_KEY, nodeKey: { id: key.id, expectedFingerprint: key.sha256Fingerprint }
    });
    expect(JSON.stringify(catalog.hosts, (_name, value) => typeof value === "bigint" ? String(value) : value)).not.toContain(identityDirectory);
    const privatePath = join(identityDirectory, key.id);
    if (process.platform === "win32") await powershellKeyAcl("$acl = [System.IO.File]::GetAccessControl($env:JOKO_KEY_ACL_PATH); $sid = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0'); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'Read', 'None', 'None', 'Allow'))); [System.IO.File]::SetAccessControl($env:JOKO_KEY_ACL_PATH, $acl)", privatePath);
    else await chmod(privatePath, 0o644);
    expect((await api.listSshKeys({})).keys).toEqual([]);
    await expect(api.readSshPublicKey({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: "ssh_key.unsafe_permissions" });
    await expect(api.addSshKeyToAgent({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint }))
      .rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: "ssh_key.unsafe_permissions" });
    expect(agentInputCount).toBe(1);
    fixture.application.connections.revoke(first.connectionId);
    await expect(api.readSshPublicKey({ keyId: key.id, expectedFingerprint: key.sha256Fingerprint })).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await readFile(join(identityDirectory, key.id), "utf8")).not.toContain(secret);
    expect(JSON.stringify(fixture.application.store.listSettings(),
      (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)).not.toContain(secret);
  } finally { await fixture.close(); }
}, 60_000);

it("authorizes the receiving public key only after the source Desktop approves and recovers the original uncertain enrollment", { timeout: 90_000 }, async () => {
  const hostKeyBytes = Uint8Array.of(10, 20, 30, 40);
  const authorized = new Set<string>();
  const expectedPublic = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
  const publicKey = "ssh-ed25519 " + Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]), Buffer.from(expectedPublic, "base64url")]).toString("base64") + " receiving-node";
  const key = sshPublicKeyIdentity(publicKey);
  let executions = 0, loseReply = true;
  const capabilities = { commandExecution: true, processStreaming: false, fileTransfer: false, tcpForwarding: false, interactiveTerminal: false };
  const connector: ResolvedAgentAuthConnectorPort = { capabilities, async connect(request) {
    expect(request.hostname).toBe("reviewed.example.test");
    await request.verifyHostKey({ algorithm: "ssh-ed25519", key: hostKeyBytes });
    request.onAuthenticating();
    return { capabilities, close: async () => undefined, async execute(command) {
      executions++;
      expect(command.input).toBe(key.identity + "\n");
      expect(command.command).toContain('grep -Fxq -- "$identity" "$file"');
      expect(command.command).not.toContain(key.identity);
      authorized.add(command.input!.trim());
      if (loseReply) { loseReply = false; throw new Error("Remote execution acknowledgement lost"); }
      return { exitCode: 0, stdout: "", stderr: "", outputCapped: false };
    } };
  } };
  const start = (rootDirectory?: string) => OrchestratorE2eFixture.start({ rootDirectory, createAuxiliaryServices: async store => ({
    remoteHosts: new RemoteHostRegistry({ store, ownerId: "orchestrator-e2e", connector })
  }) });
  let fixture = await start();
  try {
    const requester = await fixture.pair("Receiving setup device"), unrelated = await fixture.pair("Unrelated connection");
    const source = fixture.application.connections.issueTrustedDesktopConnection({ desktopInstanceId: randomUUID(), desktopDeviceId: randomUUID(),
      defaultDeviceName: "Original managed Desktop", platform: process.platform, appVersion: "0.1.0", desktopHostAuthKey: randomBytes(32).toString("base64url") });
    fixture.application.connections.confirmTrustedDesktopConnection(source.connection.id, source.authKey);
    const from = requester.clients.remoteHost, other = unrelated.clients.remoteHost, main = fixture.clients(source.authKey).remoteHost;
    const targetId = [...fixture.targets.values()][0]!, hostId = "reviewed-source";
    const host = (await main.createRemoteHost({ targetId, hostId, requestId: randomUUID(), hostname: "reviewed.example.test", user: "builder", port: 2222,
      authenticationMode: RemoteHostAuthenticationMode.SYSTEM_AGENT })).host!;
    const approvedPin = fixture.application.store.pinRemoteHostTrust({ ownerId: "orchestrator-e2e", targetId, id: hostId,
      expectedRevision: host.revision!.value, algorithm: "ssh-ed25519", fingerprint: sshHostKeyFingerprint(hostKeyBytes) });
    const enrollmentId = randomUUID(), request = { enrollmentId, targetId, hostId, expectedHostRevision: { value: approvedPin.revision }, publicKey };
    expect((await from.requestSetupSshEnrollment(request)).enrollment).toMatchObject({ enrollmentId, targetId, hostId,
      keyFingerprint: key.fingerprint, state: Enrollment.PENDING, hostFingerprint: approvedPin.trust!.fingerprint });
    expect((await from.requestSetupSshEnrollment(request)).enrollment?.state).toBe(Enrollment.PENDING);
    expect(executions).toBe(0);
    await expect(other.getSetupSshEnrollment({ enrollmentId })).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await other.listSetupSshEnrollments({ targetId })).enrollments).toHaveLength(0);
    await expect(from.resolveSetupSshEnrollment({ enrollmentId, approve: true })).rejects.toMatchObject({ code: Code.PermissionDenied });
    const matching = (await main.listSetupSshEnrollments({ targetId })).enrollments[0]!;
    expect(matching).toMatchObject({ keyFingerprint: key.fingerprint, hostname: host.hostname, user: host.user });
    expect(matching).not.toHaveProperty("publicKey");
    expect((await main.resolveSetupSshEnrollment({ enrollmentId, approve: true })).enrollment?.state).toBe(Enrollment.OUTCOME_UNKNOWN);
    expect(authorized).toEqual(new Set([key.identity])); expect(executions).toBe(1);
    const rootDirectory = fixture.rootDirectory;
    await fixture.close({ removeRoot: false });
    fixture = await start(rootDirectory);
    const reopened = fixture.clients(requester.authKey).remoteHost, currentHost = fixture.clients(source.authKey).remoteHost;
    expect((await reopened.requestSetupSshEnrollment(request)).enrollment?.state).toBe(Enrollment.OUTCOME_UNKNOWN);
    await expect(reopened.requestSetupSshEnrollment({ ...request, expectedHostRevision: { value: approvedPin.revision + 1n } }))
      .rejects.toMatchObject({ code: Code.AlreadyExists });
    expect(executions).toBe(1);
    const completed = (await currentHost.resolveSetupSshEnrollment({ enrollmentId, approve: true })).enrollment;
    expect(completed).toMatchObject({ enrollmentId, state: Enrollment.SUCCEEDED, keyFingerprint: key.fingerprint });
    expect((await reopened.getSetupSshEnrollment({ enrollmentId })).enrollment).toEqual(completed);
    expect((await currentHost.resolveSetupSshEnrollment({ enrollmentId, approve: true })).enrollment).toEqual(completed);
    expect(authorized.size).toBe(1); expect(executions).toBe(2);
    expect((await currentHost.listSetupSshEnrollments({ targetId })).enrollments).toHaveLength(0);
  } finally { await fixture.close({ removeRoot: true }); }
});

async function powershellKeyAcl(command: string, path: string): Promise<void> {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    windowsHide: true, env: { ...process.env, JOKO_KEY_ACL_PATH: path }
  });
}
