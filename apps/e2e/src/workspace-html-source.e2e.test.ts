import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { Code } from "@connectrpc/connect";
import { DeviceKind, EntityKind, OperationMutationSchema, OperationState, type FileRevision } from "@joko/contracts";
import { RemoteHostRegistry } from "@joko/orchestrator";
import { sshHostKeyFingerprint, Ssh2ResolvedAgentAuthConnector } from "@joko/remote-ssh";
import { PI_LIKE_PROFILE } from "@joko/testkit";
import { expect, it } from "vitest";
import { OrchestratorE2eFixture } from "./fixture.js";
import { createSessionMutation, sessionIdFrom, submit } from "./operations.js";

const directory = process.env.JOKO_E2E_SSH_DIRECTORY;
const port = Number(process.env.JOKO_E2E_SSH_PORT);
const sshIt = directory === undefined && process.env.JOKO_E2E_SSH_PORT === undefined ? it.skip : it;

it("fences phone HTML navigation and exact resource bytes on the original local workspace", { timeout: 60_000 },
  () => verifySource());

sshIt("fences phone HTML navigation and exact resource bytes on the original OpenSSH workspace", { timeout: 60_000 }, async () => {
  if (!directory || !isAbsolute(directory) || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("Missing the isolated OpenSSH workspace server.");
  }
  const [privateKey, publicKey] = await Promise.all([readFile(join(directory, "client"), "utf8"), readFile(join(directory, "host.pub"), "utf8")]);
  const hostKey = publicKey.split(" ")[1];
  if (!hostKey) throw new Error("Missing the OpenSSH server public key.");
  const workspace = join(directory, "html-workspace");
  await mkdir(workspace, { mode: 0o700 });
  await verifySource({ workspace: await realpath(workspace), privateKey, fingerprint: sshHostKeyFingerprint(Buffer.from(hostKey, "base64")) });
});

async function verifySource(ssh?: { workspace: string; privateKey: string; fingerprint: string }) {
  const backend = { ...PI_LIKE_PROFILE, capabilities: [...PI_LIKE_PROFILE.capabilities, { key: "workspace.files", supported: true }] };
  const key = "html-workspace-credential";
  const fixture = await OrchestratorE2eFixture.start({ profiles: [backend], ...(ssh && {
    createAuxiliaryServices: async store => ({ remoteHosts: new RemoteHostRegistry({ store, ownerId: "html-workspace",
      connector: new Ssh2ResolvedAgentAuthConnector(), credentials: { resolve(reference) {
        if (reference !== key) throw new Error("Unexpected SSH workspace credential.");
        return ssh.privateKey;
      } } }) })
  }) });
  try {
    const { store, remoteHosts } = fixture.application;
    const manager = await fixture.pair("HTML project manager");
    const phone = await fixture.pair("HTML reader", DeviceKind.MOBILE);
    const { workspace, artifact } = phone.clients;
    let targetId = fixture.targetId(backend.id), workspaceId = "workspace-main";
    if (ssh) {
      const host = remoteHosts!.create({ targetId, id: "html-origin", hostname: "127.0.0.1", port, user: userInfo().username,
        source: "manual", credentialReferenceId: key });
      const connected = await remoteHosts!.connect(targetId, host.id, host.revision);
      expect(connected).toMatchObject({ ok: true, host: { trust: { algorithm: "ssh-ed25519", fingerprint: ssh.fingerprint } } });
      const project = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
        preconditions: [{ entity: { kind: EntityKind.TARGET, id: targetId }, expectedRevision: { value: store.getTarget(targetId).revision } }],
        payload: { case: "createRemoteTarget", value: { backendId: backend.id, displayName: "HTML site", hostTargetId: targetId,
          hostId: host.id, expectedHostRevision: { value: connected.host.revision }, workspacePath: ssh.workspace } }
      }));
      expect(project.state, project.error?.message).toBe(OperationState.SUCCEEDED);
      if (project.result?.payload.case !== "target") throw new Error("No SSH project was created.");
      ({ targetId, workspaceId } = project.result.payload.value);
      const trust = await submit(manager.clients.operation, manager.connectionId, create(OperationMutationSchema, {
        payload: { case: "setWorkspaceTrust", value: { workspaceId, trusted: true } }
      }));
      expect(trust.state, trust.error?.message).toBe(OperationState.SUCCEEDED);
    }
    const task = async (displayName: string) => sessionIdFrom(await submit(manager.clients.operation, manager.connectionId,
      createSessionMutation({ backendId: backend.id, targetId, displayName })));
    const sessionId = await task("HTML preview"), other = await task("Other task");
    const sourceSessionGeneration = BigInt(store.getSession(sessionId).descriptor.binding.generation);
    const root = ssh?.workspace ?? fixture.workspaceDirectory;
    const site = join(root, "docs");
    await mkdir(site);
    const body = Buffer.from('<!doctype html><meta charset="utf-8"><script defer src="app.js"></script><!--' + "a".repeat(2_100_000)
      + '--><a href="child.html">下一页</a>');
    const files = new Map([
      ["index.html", body], ["app.js", Buffer.from('fetch("data.json").then(response => response.json())')],
      ["data.json", Buffer.from('{"name":"原站点"}')], ["child.html", Buffer.from("<title>Child</title>")]
    ]);
    await Promise.all(Array.from(files, ([name, bytes]) => writeFile(join(site, name), bytes)));
    const rootDocument = join(site, "index.html"), modified = 1_700_000_000;
    await utimes(rootDocument, modified, modified);
    await writeFile(join(root, "sibling.html"), body);
    const file = { workspaceId, relativePath: "docs/index.html", expectedRevision: "" };
    const first = { sessionId, sourceSessionGeneration, file };
    await expect(fixture.anonymous.workspace.readWorkspaceHtmlSnapshot(first)).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(workspace.readWorkspaceHtmlSnapshot({ sessionId, file })).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const original = await workspace.readWorkspaceHtmlSnapshot(first);
    expect(original).toMatchObject({ utf8Html: "", sourceByteSize: BigInt(body.length), file: { ...file,
      expectedRevision: expect.stringMatching(/^workspace-html-source:[0-9a-f]{64}$/u) } });
    const pinned = { ...first, file: original.file! };
    await expect(workspace.readWorkspaceHtmlSnapshot({ ...pinned, sessionId: other })).rejects.toMatchObject({ code: Code.Aborted });
    await expect(workspace.readWorkspaceHtmlSnapshot({ ...pinned, sourceSessionGeneration: sourceSessionGeneration + 1n }))
      .rejects.toMatchObject({ code: Code.Aborted });
    await expect(workspace.readWorkspaceHtmlSnapshot({ ...first, file: { ...file, workspaceId: "foreign" } }))
      .rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(workspace.readWorkspaceHtmlSnapshot({ ...pinned, file: { ...pinned.file, relativePath: "sibling.html" } }))
      .rejects.toMatchObject({ code: Code.Aborted });
    const read = (relativePath: string, maximumBytes: number, expectedRevision: FileRevision) =>
      workspace.readWorkspaceFile({ workspaceId, relativePath, expectedRevision, maximumBytes: BigInt(maximumBytes), requireBlob: true });
    let revision: FileRevision | undefined;
    for (const [name, bytes] of files) {
      await expect(workspace.readWorkspaceHtmlSnapshot(pinned)).resolves.toEqual(original);
      const entries = await workspace.listWorkspaceEntries({ workspaceId, parentRelativePath: "docs" });
      const relativePath = "docs/" + name;
      const entry = entries.entries.find(item => item.relativePath === relativePath)!;
      expect(entry.revision?.byteSize).toBe(BigInt(bytes.length));
      const { preview } = await read(relativePath, bytes.length, entry.revision!);
      if (preview?.content.case !== "blob") throw new Error("Missing the original file.");
      const digest = createHash("sha256").update(bytes).digest("hex");
      expect(preview).toMatchObject({ truncated: false, entry: { workspaceId, relativePath, revision: { sha256Hex: digest } },
        content: { value: { sha256Hex: digest, byteSize: BigInt(bytes.length) } } });
      const { ticket } = await artifact.getBlobDownloadTicket({ blobId: preview.content.value.blobId });
      const downloaded = await fetch(fixture.baseUrl + ticket!.relativeEndpoint, { headers: { authorization: "Bearer " + phone.authKey } });
      expect(downloaded.status).toBe(200);
      expect(Buffer.from(await downloaded.arrayBuffer()).equals(bytes)).toBe(true);
      await expect(workspace.readWorkspaceHtmlSnapshot(pinned)).resolves.toEqual(original);
      if (relativePath === file.relativePath) revision = preview.entry!.revision!;
    }
    expect(revision?.sha256Hex).toBeTruthy();
    if (ssh) {
      await symlink("../sibling.html", join(site, "link.html"));
      await expect(workspace.readWorkspaceHtmlSnapshot({ ...first, file: { ...file, relativePath: "docs/link.html" } }))
        .rejects.toMatchObject({ code: Code.InvalidArgument });
    }
    const replaced = Buffer.from(body);
    replaced[2_000_000] = 98;
    await writeFile(rootDocument, replaced);
    await utimes(rootDocument, modified, modified);
    await expect(read(file.relativePath, body.length, revision!)).rejects.toMatchObject({ code: Code.Aborted });
    // The pinned owner must notice this later-page edit even when SFTP v3
    // returns precisely the same timestamp and length as the original.
    await expect(workspace.readWorkspaceHtmlSnapshot(pinned)).rejects.toMatchObject({ code: Code.Aborted });
    const equalTime = await workspace.readWorkspaceHtmlSnapshot(first);
    expect(equalTime.file?.expectedRevision).not.toBe(original.file!.expectedRevision);
    await utimes(rootDocument, modified + 1, modified + 1);
    await expect(workspace.readWorkspaceHtmlSnapshot({ ...first, file: equalTime.file! })).rejects.toMatchObject({ code: Code.Aborted });
    await expect(workspace.readWorkspaceHtmlSnapshot(pinned)).rejects.toMatchObject({ code: Code.Aborted });
    const current = await workspace.readWorkspaceHtmlSnapshot(first);
    expect(current.file?.expectedRevision).not.toBe(original.file!.expectedRevision);
    fixture.application.connections.revoke(phone.connectionId);
    await expect(workspace.readWorkspaceHtmlSnapshot({ ...first, file: current.file! })).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(read(file.relativePath, body.length, revision!)).rejects.toMatchObject({ code: Code.Unauthenticated });
  } finally { await fixture.close(); }
}
