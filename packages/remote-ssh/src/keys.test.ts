import { execFile } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { Script } from "node:vm";
import ssh2 from "ssh2";
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { SshKeyError, SshKeyManager, sshKeyInstallCommand, sshPublicKeyIdentity, type SshAgentCommand } from "./keys.js";
import { encodeAgentPrivateKey } from "./agent-private-key.js";
import { createPrivateFile } from "./create-private-file.js";
import * as keyPermissions from "./key-permissions.js";

const roots: string[] = [];
const managers: SshKeyManager[] = [];
const signal = (): AbortSignal => new AbortController().signal;
const nativeHelperObservations = vi.hoisted(() => ({ values: [] as Array<{
  helper: "permissions" | "create";
  events: Array<{ phase: string; elapsed: number; success?: boolean }>;
}> }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: ((...parameters: Parameters<typeof original.spawn>) => {
    const args = parameters[1];
    const command = Array.isArray(args) ? args.at(-1) : undefined;
    const helper = typeof command === "string" && command.includes("public static class JokoKeyPermissions") ? "permissions"
      : typeof command === "string" && command.includes("public static class JokoKeyFile") ? "create" : undefined;
    const phases = ["script-entry", "type-compiled", "native-open-start", "native-open-done", "identity-checked", "admission-ready"];
    const markerPrefix = "joko-ssh-stage:";
    if (process.platform === "win32" && helper !== undefined && typeof command === "string") {
      const mark = (phase: string): string => `[Console]::Error.WriteLine('${markerPrefix}${phase}'); `;
      let observedCommand = `${mark("script-entry")}\n${command}`;
      if (helper === "permissions") {
        observedCommand = observedCommand
          .replace("$root = $null", `${mark("type-compiled")}$root = $null`)
          .replace("$root = [JokoKeyPermissions]::Open", `${mark("native-open-start")}$root = [JokoKeyPermissions]::Open`)
          .replace("$rootInfo = [JokoKeyPermissions]::Identity", `${mark("native-open-done")}$rootInfo = [JokoKeyPermissions]::Identity`)
          .replace("$rootAcl = [JokoKeyPermissions]::Descriptor", `${mark("identity-checked")}$rootAcl = [JokoKeyPermissions]::Descriptor`)
          .replace("if ($env:JOKO_SSH_FILE)", `${mark("admission-ready")}if ($env:JOKO_SSH_FILE)`);
      } else {
        observedCommand = observedCommand
          .replace("$identity = [System.Security.Principal.WindowsIdentity]", `${mark("type-compiled")}$identity = [System.Security.Principal.WindowsIdentity]`)
          .replace("$file = [System.IO.FileStream]::new", `${mark("native-open-start")}$file = [System.IO.FileStream]::new`)
          .replace("$created = $true", `$created = $true; ${mark("native-open-done")}`)
          .replace("$fileId =", `${mark("identity-checked")}$fileId =`)
          .replace("[Console]::Out.WriteLine(('created:", `${mark("admission-ready")}[Console]::Out.WriteLine(('created:`);
      }
      const options = parameters[2];
      parameters = [parameters[0], [...args!.slice(0, -1), observedCommand], {
        ...options,
        // The creation helper normally discards stderr. In this test only,
        // drain it to recognize our fixed markers; all other bytes are ignored.
        ...(Array.isArray(options?.stdio) ? { stdio: [options.stdio[0], options.stdio[1], "pipe"] } : {})
      }];
    }
    const child = original.spawn(...parameters);
    if (process.platform === "win32" && helper !== undefined) {
      const started = Date.now();
      const observation: typeof nativeHelperObservations.values[number] = { helper, events: [{ phase: "spawn", elapsed: 0 }] };
      nativeHelperObservations.values.push(observation);
      const record = (phase: string, success?: boolean): void => {
        observation.events.push({ phase, elapsed: Date.now() - started, ...(success === undefined ? {} : { success }) });
      };
      let buffered = "";
      child.once("spawn", () => record("started", true));
      child.stdout?.once("data", () => record("first-output", true));
      child.stdout?.on("data", (bytes: Buffer) => {
        // Only fixed protocol phases leave the observer: no command, path,
        // environment, native identity, stderr content or private bytes.
        buffered += bytes.toString("ascii");
        let newline: number;
        while ((newline = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, newline).replace(/\r$/u, "");
          buffered = buffered.slice(newline + 1);
          if (/^verified:[0-9:]+$/u.test(line)) record("admitted", true);
          else if (/^created:[0-9:]+$/u.test(line)) record("created", true);
          else if (line === "stable") record("final-verified", true);
          else if (["unsafe", "changed", "unverified", "exists"].includes(line)) record("rejected", false);
          else record("unexpected-protocol", false);
        }
        if (buffered.length > 160) { record("unexpected-protocol", false); buffered = ""; }
      });
      child.stdin?.once("finish", () => record("input-closed"));
      const markers = phases.map(phase => `${markerPrefix}${phase}\n`);
      let partialMarker = "";
      child.stderr?.on("data", (bytes: Buffer) => {
        for (const character of bytes.toString("ascii")) {
          if (character === "\r") continue;
          const candidate = partialMarker + character;
          if (markers.includes(candidate)) {
            record(candidate.slice(markerPrefix.length, -1), true);
            partialMarker = "";
          } else if (markers.some(marker => marker.startsWith(candidate))) partialMarker = candidate;
          else partialMarker = character === markerPrefix[0] ? character : "";
        }
      });
      child.once("error", () => record("process-error", false));
      child.once("close", code => record("closed", code === 0));
    }
    return child;
  }) as typeof original.spawn };
});
beforeEach(() => {
  nativeHelperObservations.values = [];
  onTestFailed(() => {
    if (nativeHelperObservations.values.length > 0) console.info("SSH key native helper phases:", JSON.stringify(nativeHelperObservations.values));
  });
});
afterEach(async () => {
  managers.splice(0).forEach(manager => manager.close());
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function windowsFixtureScript(script: string, variables: Record<string, string>): Promise<{ stdout: string; stderr: string }> {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (systemRoot === undefined || !isAbsolute(systemRoot)) throw new Error("Windows fixture system root is unavailable.");
  const prelude = "$ErrorActionPreference = 'Stop'\nImport-Module ([System.IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1')) -ErrorAction Stop\n";
  return promisify(execFile)(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", prelude + script], {
      windowsHide: true, encoding: "utf8", env: { ...process.env, ...variables }
    });
}
async function fixture(agentCommand: SshAgentCommand = async () => ({ code: 2, stdout: "" }), prepareDirectory = true, platform?: NodeJS.Platform) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "joko-ssh-keys-")));
  roots.push(root);
  const directory = join(root, "identity");
  if (process.platform === "win32") {
    await windowsFixtureScript("$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; $acl = New-Object System.Security.AccessControl.DirectorySecurity; $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true, $false); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))); [System.IO.Directory]::SetAccessControl($env:JOKO_ACL_FIXTURE, $acl)", { JOKO_ACL_FIXTURE: root });
    if (prepareDirectory) await mkdir(directory);
  }
  const manager = new SshKeyManager({ directory, agentCommand, ...(platform === undefined ? {} : { platform }) }); managers.push(manager);
  return { manager, root, directory };
}
async function allowEveryone(path: string, rights: "Read" | "CreateFiles", directory: boolean): Promise<void> {
  await windowsFixtureScript("$acl = if ($env:JOKO_ACL_DIRECTORY -eq '1') { [System.IO.Directory]::GetAccessControl($env:JOKO_ACL_FIXTURE) } else { [System.IO.File]::GetAccessControl($env:JOKO_ACL_FIXTURE) }; $sid = New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0'); $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, $env:JOKO_ACL_RIGHTS, 'None', 'None', 'Allow'))); if ($env:JOKO_ACL_DIRECTORY -eq '1') { [System.IO.Directory]::SetAccessControl($env:JOKO_ACL_FIXTURE, $acl) } else { [System.IO.File]::SetAccessControl($env:JOKO_ACL_FIXTURE, $acl) }", {
    JOKO_ACL_FIXTURE: path, JOKO_ACL_RIGHTS: rights, JOKO_ACL_DIRECTORY: directory ? "1" : "0"
  });
}
async function toggleDirectoryArchive(path: string): Promise<void> {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$before = [System.IO.File]::GetAttributes($env:JOKO_ACL_FIXTURE); $after = [System.IO.FileAttributes]([int]$before -bxor [int][System.IO.FileAttributes]::Archive); [System.IO.File]::SetAttributes($env:JOKO_ACL_FIXTURE, $after); if ([System.IO.File]::GetAttributes($env:JOKO_ACL_FIXTURE) -ne $after) { exit 4 }"], {
    windowsHide: true, env: { ...process.env, JOKO_ACL_FIXTURE: path }
  });
}

describe("node SSH keys", () => {
  it("preserves a leading zero in generated Ed25519 public keys and their signing identity", async () => {
    const requireDependency = createRequire(import.meta.url);
    const keygenPath = requireDependency.resolve("ssh2/lib/keygen.js");
    const requireKeygen = createRequire(keygenPath);
    const crypto = requireKeygen("crypto") as typeof import("node:crypto");
    // This fixed test seed has a 32-byte public key beginning with zero. The
    // DER BIT STRING's unused-bit byte and this key byte must remain distinct.
    const seed = Buffer.alloc(32);
    seed.writeUInt32BE(36, 28);
    const privateKey = createPrivateKey({ key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"), seed
    ]), format: "der", type: "pkcs8" });
    const publicDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    const privateDer = privateKey.export({ format: "der", type: "pkcs8" });
    expect(publicDer.subarray(-32).length).toBe(32);
    expect(publicDer[publicDer.length - 32]).toBe(0);
    const generatorModule = { exports: {} as Pick<typeof ssh2.utils, "generateKeyPairSync"> };
    const load = new Script(`(function(require, module, exports) {\n${await readFile(keygenPath, "utf8")}\n})`,
      { filename: keygenPath }).runInThisContext() as (require: (name: string) => unknown, module: typeof generatorModule,
        exports: typeof generatorModule.exports) => void;
    load(name => name === "crypto" ? { ...crypto, generateKeyPairSync: (type: string) => {
      expect(type).toBe("ed25519");
      return { publicKey: Buffer.from(publicDer), privateKey: Buffer.from(privateDer) };
    } } : requireKeygen(name), generatorModule, generatorModule.exports);
    for (const passphrase of [undefined, "fixture passphrase"]) {
      const pair = generatorModule.exports.generateKeyPairSync("ed25519", { comment: "Leading zero fixture",
        ...(passphrase === undefined ? {} : { passphrase, cipher: "aes256-ctr", rounds: 16 }) });
      const parsedPublic = ssh2.utils.parseKey(pair.public);
      const parsedPrivate = ssh2.utils.parseKey(pair.private, passphrase);
      expect(parsedPublic).not.toBeInstanceOf(Error);
      expect(parsedPrivate).not.toBeInstanceOf(Error);
      if (parsedPublic instanceof Error || parsedPrivate instanceof Error) throw new Error("Generated key fixture was invalid.");
      expect(parsedPublic.getPublicSSH().equals(parsedPrivate.getPublicSSH())).toBe(true);
      expect(parsedPublic.getPublicSSH().subarray(-32).equals(publicDer.subarray(-32))).toBe(true);
      const challenge = Buffer.from("leading-zero identity proof");
      const signature = parsedPrivate.sign(challenge);
      if (signature instanceof Error) throw signature;
      expect(parsedPublic.verify(challenge, signature)).toBe(true);
    }
  });

  // Hosted Windows may spend most of the original budget starting the cold
  // PowerShell fixture. Keep native helper deadlines and permission checks.
  it("creates an owner-only file exclusively without changing a colliding identity", async () => {
    const startedAt = performance.now();
    const stages: Array<{ phase: string; elapsed: number }> = [];
    const observe = async <T>(phase: string, action: () => Promise<T>): Promise<T> => {
      stages.push({ phase: `${phase}-start`, elapsed: Math.round(performance.now() - startedAt) });
      const value = await action();
      stages.push({ phase: `${phase}-done`, elapsed: Math.round(performance.now() - startedAt) });
      return value;
    };
    onTestFailed(() => console.info("SSH exclusive file fixture phases:", JSON.stringify(stages)));
    const { root } = await observe("fixture", () => fixture());
    const original = join(root, "private"); const foreign = join(root, "foreign");
    await writeFile(foreign, "untouched identity", { mode: 0o640 });
    const held = await observe("create-original", () => createPrivateFile(original, signal()));
    try {
      if (process.platform === "win32") {
        const acl = async (path: string): Promise<string> => (await windowsFixtureScript("$acl = [System.IO.File]::GetAccessControl($env:JOKO_ACL_FIXTURE); $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; ConvertTo-Json -Compress @{ protected = $acl.AreAccessRulesProtected; owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; current = $sid.Value; rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { @{ sid = $_.IdentityReference.Value; inherited = $_.IsInherited; type = [string]$_.AccessControlType; rights = [string]$_.FileSystemRights } }) }", {
          JOKO_ACL_FIXTURE: path
        })).stdout;
        const created = JSON.parse(await observe("acl-original", () => acl(original)));
        expect(created).toEqual({ protected: true, owner: created.current, current: created.current, rules: [{ sid: created.current, inherited: false, type: "Allow", rights: "FullControl" }] });
        const before = await observe("acl-foreign-before", () => acl(foreign));
        await expect(observe("create-foreign-collision", () => createPrivateFile(foreign, signal()))).rejects.toMatchObject({ code: "exists" });
        expect(await observe("acl-foreign-after", () => acl(foreign))).toBe(before);
        const uncertain = join(root, "uncertain");
        const prototype = Object.getPrototypeOf(held) as FileHandle;
        const inspect = vi.spyOn(prototype, "stat").mockRejectedValueOnce(new Error("Fixture cannot inspect the reopened file"));
        try { await expect(observe("create-uncertain", () => createPrivateFile(uncertain, signal()))).rejects.toMatchObject({ code: "outcome_unknown" }); }
        finally { inspect.mockRestore(); }
        expect(await readFile(uncertain, "utf8")).toBe("");
        await expect(observe("create-uncertain-collision", () => createPrivateFile(uncertain, signal()))).rejects.toMatchObject({ code: "exists" });
      } else {
        const before = (await stat(foreign)).mode;
        expect((await held.stat()).mode & 0o777).toBe(0o600);
        await expect(createPrivateFile(foreign, signal())).rejects.toMatchObject({ code: "exists" });
        expect((await stat(foreign)).mode).toBe(before);
      }
      expect(await readFile(foreign, "utf8")).toBe("untouched identity");
      expect((await held.stat()).size).toBe(0);
      const canceled = new AbortController(); canceled.abort();
      await expect(createPrivateFile(join(root, "canceled"), canceled.signal)).rejects.toMatchObject({ code: "aborted" });
      expect(await readdir(root)).not.toContain("canceled");
    } finally { await held.close(); }
  }, process.platform === "win32" && process.env.GITHUB_ACTIONS === "true" ? 60_000 : 15_000);

  it("serializes supported identities to one native OpenSSH stdin shape preserving public key, comment and signing", () => {
    const pairs = [ssh2.utils.generateKeyPairSync("ed25519", { comment: "ED key" }),
      ssh2.utils.generateKeyPairSync("rsa", { bits: 2048, comment: "RSA key" }),
      ...([256, 384, 521] as const).map(bits => ssh2.utils.generateKeyPairSync("ecdsa", { bits, comment: "EC key" }))];
    for (const pair of pairs) {
      const original = ssh2.utils.parseKey(pair.private);
      if (original instanceof Error) throw original;
      const bytes = encodeAgentPrivateKey(original);
      try {
        const decoded = ssh2.utils.parseKey(bytes);
        if (decoded instanceof Error) throw decoded;
        expect(decoded.getPublicSSH().equals(original.getPublicSSH())).toBe(true);
        expect(decoded.comment).toBe(original.comment);
        const challenge = Buffer.from("local signing proof");
        const signature = decoded.sign(challenge);
        if (signature instanceof Error) throw signature;
        expect(original.verify(challenge, signature)).toBe(true);
      } finally { bytes.fill(0); }
    }
  });

  it("creates encrypted Ed25519 identities exclusively and loads only the selected identity through private stdin", async () => {
    let publicKey = "";
    let inputKey = "";
    const agent = vi.fn<SshAgentCommand>(async (args, input) => {
      if (args[0] === "-L") return { code: 0, stdout: publicKey };
      if (process.platform === "darwin") {
        expect(args).toEqual(["--apple-use-keychain", "-k", expect.stringMatching(/id_joko$/u)]);
        expect(input!.toString()).toBe("a sample passphrase\n");
        return { code: 0, stdout: "" };
      }
      expect(args).toEqual(["-"]);
      inputKey = input!.toString();
      expect(inputKey).not.toContain("a sample passphrase");
      return { code: 0, stdout: "" };
    });
    const { manager, directory } = await fixture(agent);
    const first = await manager.generate({ name: "id_joko", comment: "Work key", passphrase: "a sample passphrase" }, signal());
    const original = await readFile(join(directory, first.id), "utf8");
    expect(ssh2.utils.parseKey(original)).toBeInstanceOf(Error);
    expect(ssh2.utils.parseKey(original, "a sample passphrase")).not.toBeInstanceOf(Error);
    const second = await manager.generate({ name: "id_joko", comment: "Another key" }, signal());
    expect(second.id).toBe("id_joko_1");
    expect(await readFile(join(directory, first.id), "utf8")).toBe(original);
    if (process.platform !== "win32") expect((await stat(join(directory, first.id))).mode & 0o777).toBe(0o600);
    publicKey = await manager.readPublic(first.id, first.sha256Fingerprint, signal());
    await expect(manager.addToAgent(first.id, first.sha256Fingerprint, "incorrect", signal())).rejects.toMatchObject({ code: "bad_passphrase" });
    expect(agent).not.toHaveBeenCalled();
    await manager.addToAgent(first.id, first.sha256Fingerprint, "a sample passphrase", signal());
    if (process.platform !== "darwin") {
      const parsed = ssh2.utils.parseKey(inputKey);
      expect(parsed).not.toBeInstanceOf(Error);
      if (!(parsed instanceof Error)) {
        expect(parsed.isPrivateKey()).toBe(true);
        expect(parsed.comment).toBe("Work key");
      }
    }
    const catalog = await manager.list(signal());
    expect(catalog.agentState).toBe("ready");
    expect(catalog.keys.find(key => key.id === first.id)).toMatchObject({ inAgent: true, comment: "Work key", algorithm: "ssh-ed25519" });
    expect(JSON.stringify(catalog)).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(catalog)).not.toContain(directory);
  }, process.platform === "win32" ? 30_000 : 20_000);

  it("fences native keychain loading by exact agent identity, one-line secret input, file ownership and confirmed completion", async () => {
    const directoryPermissions = vi.spyOn(keyPermissions, "inspectKeyDirectoryPermissions").mockResolvedValue(undefined);
    const privatePermissions = vi.spyOn(keyPermissions, "inspectPrivateKeyPermissions").mockResolvedValue({
      verifyFinal: async () => undefined, close: async () => undefined
    });
    try {
    let publicKey = "";
    let agentKey = "";
    let privatePath = "";
    let publicPath = "";
    let action: "success" | "missing" | "failure" | "unavailable" | "cancel" | "change" = "success";
    let canceled: AbortController | undefined;
    const nativeInputs: Buffer[] = [];
    let loads = 0;
    const agent = vi.fn<SshAgentCommand>(async (args, input) => {
      if (args[0] === "-L") return agentKey === ""
        ? { code: 1, stdout: "The agent has no identities.\n" } : { code: 0, stdout: agentKey };
      expect(args).toEqual(["--apple-use-keychain", "-k", privatePath]);
      if (input !== undefined) {
        expect(input.toString()).toBe("native passphrase\n");
        nativeInputs.push(input);
      }
      loads += 1;
      if (action === "change") await writeFile(publicPath, ssh2.utils.generateKeyPairSync("ed25519").public);
      if (action === "cancel") canceled!.abort();
      if (action === "success") agentKey = publicKey;
      return { code: action === "unavailable" ? 2 : action === "failure" ? 1 : 0, stdout: "" };
    });
    const { manager, directory } = await fixture(agent, true, "darwin");
    const key = await manager.generate({ name: "id_joko", comment: "", passphrase: "native passphrase" }, signal());
    privatePath = join(directory, key.id);
    publicPath = `${privatePath}.pub`;
    publicKey = await manager.readPublic(key.id, key.sha256Fingerprint, signal());
    await manager.addToAgent(key.id, key.sha256Fingerprint, "native passphrase", signal());
    expect(loads).toBe(1);
    expect(nativeInputs[0]!.every(byte => byte === 0)).toBe(true);

    agentKey = "";
    await manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal());
    expect(loads).toBe(2);
    await manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal());
    expect(loads).toBe(2);

    agent.mockClear();
    for (const invalid of ["line\nfeed", "carriage\rreturn", "a".repeat(1024), "界".repeat(342)]) {
      await expect(manager.addToAgent(key.id, key.sha256Fingerprint, invalid, signal())).rejects.toMatchObject({ code: "bad_passphrase" });
    }
    expect(agent).not.toHaveBeenCalled();

    agentKey = "";
    action = "missing";
    await expect(manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal())).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(loads).toBe(3);
    action = "failure";
    await expect(manager.addToAgent(key.id, key.sha256Fingerprint, "native passphrase", signal())).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(loads).toBe(4);
    action = "cancel";
    canceled = new AbortController();
    await expect(manager.addToAgent(key.id, key.sha256Fingerprint, "native passphrase", canceled.signal)).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(loads).toBe(5);
    action = "change";
    await expect(manager.addToAgent(key.id, key.sha256Fingerprint, "native passphrase", signal())).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(loads).toBe(6);
    await writeFile(publicPath, publicKey);
    action = "unavailable";
    await expect(manager.addToAgent(key.id, key.sha256Fingerprint, "native passphrase", signal())).rejects.toMatchObject({ code: "agent_unavailable" });
    expect(loads).toBe(7);
    expect(nativeInputs.every(input => input.every(byte => byte === 0))).toBe(true);
    } finally { directoryPermissions.mockRestore(); privatePermissions.mockRestore(); }
  }, 30_000);

  it("preserves public-only collisions, rejects changed pairs and omits hard-linked identities", async () => {
    const { manager, directory } = await fixture();
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "id_joko.pub"), "reserved public file");
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    expect(key.id).toBe("id_joko_1");
    expect(await readFile(join(directory, "id_joko.pub"), "utf8")).toBe("reserved public file");
    expect(await readdir(directory)).not.toContain("id_joko");
    const replacement = ssh2.utils.generateKeyPairSync("ed25519");
    await writeFile(join(directory, `${key.id}.pub`), replacement.public);
    await expect(manager.readPublic(key.id, key.sha256Fingerprint, signal())).rejects.toMatchObject({ code: "key_changed" });
    const replacementKey = (await manager.list(signal())).keys[0]!;
    await expect(manager.addToAgent(key.id, replacementKey.sha256Fingerprint, undefined, signal())).rejects.toMatchObject({ code: "key_changed" });
    await link(join(directory, key.id), join(directory, "other-private"));
    expect((await manager.list(signal())).keys).toEqual([]);
  }, 25_000);

  it.skipIf(process.platform !== "win32")("rejects a private key whose DACL admits other users before reading or dispatching it", async () => {
    const agent = vi.fn<SshAgentCommand>(async () => ({ code: 0, stdout: "" }));
    const { manager, directory } = await fixture(agent);
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    await allowEveryone(join(directory, key.id), "Read", false);
    const sample = await open(join(directory, key.id), "r");
    const read = vi.spyOn(Object.getPrototypeOf(sample) as FileHandle, "read");
    await sample.close();
    try {
      expect((await manager.list(signal())).keys).toEqual([]);
      await expect(manager.readPublic(key.id, key.sha256Fingerprint, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
      await expect(manager.addToAgent(key.id, key.sha256Fingerprint, "incorrect", signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
      // Each operation reads its public file once; the rejected private file is never read.
      expect(read).toHaveBeenCalledTimes(3);
      expect(agent).toHaveBeenCalledTimes(1);
      expect(agent).toHaveBeenCalledWith(["-L"], undefined, expect.any(AbortSignal));
    } finally { read.mockRestore(); }
  }, 25_000);

  it.skipIf(process.platform !== "win32")("rejects a writable SSH directory for catalog reads and generation", async () => {
    const { manager, directory } = await fixture();
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    await allowEveryone(directory, "CreateFiles", true);
    await expect(manager.list(signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
    await expect(manager.readPublic(key.id, key.sha256Fingerprint, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
    await expect(manager.generate({ name: "another", comment: "" }, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
    expect(await readdir(directory)).not.toContain("another");
  }, 25_000);

  it.skipIf(process.platform !== "win32")("rechecks a directory DACL widened after reading the private key but before agent dispatch", async () => {
    const agent = vi.fn<SshAgentCommand>(async () => ({ code: 0, stdout: "" }));
    const { manager, directory } = await fixture(agent);
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    const sample = await open(join(directory, key.id), "r");
    const prototype = Object.getPrototypeOf(sample) as FileHandle;
    const originalRead = prototype.read;
    await sample.close();
    let reads = 0;
    const interception = vi.spyOn(prototype, "read").mockImplementation(function (this: FileHandle, ...args) {
      reads += 1;
      if (reads === 3) return allowEveryone(directory, "CreateFiles", true).then(() => Reflect.apply(originalRead, this, args));
      return Reflect.apply(originalRead, this, args);
    });
    try {
      await expect(manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
      expect(reads).toBe(3);
      expect(agent).not.toHaveBeenCalled();
    } finally { interception.mockRestore(); }
  }, 25_000);

  it.skipIf(process.platform !== "win32")("does not mistake an ordinary directory attribute update for an identity replacement", async () => {
    const agent = vi.fn<SshAgentCommand>(async () => ({ code: 0, stdout: "" }));
    const { manager, directory } = await fixture(agent);
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    const sample = await open(join(directory, key.id), "r");
    const prototype = Object.getPrototypeOf(sample) as FileHandle;
    const originalRead = prototype.read;
    await sample.close();
    let reads = 0;
    const interception = vi.spyOn(prototype, "read").mockImplementation(function (this: FileHandle, ...args) {
      reads += 1;
      if (reads === 3) return toggleDirectoryArchive(directory).then(() => Reflect.apply(originalRead, this, args));
      return Reflect.apply(originalRead, this, args);
    });
    try {
      await manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal());
      expect(reads).toBe(3);
      expect(agent).toHaveBeenCalledOnce();
      expect(agent).toHaveBeenCalledWith(["-"], expect.any(Buffer), expect.any(AbortSignal));
    } finally { interception.mockRestore(); }
  }, 25_000);

  it.skipIf(process.platform === "win32")("accepts ordinary POSIX directory read access but rejects writable directories and readable private keys", async () => {
    const agent = vi.fn<SshAgentCommand>(async () => ({ code: 2, stdout: "" }));
    const { manager, directory } = await fixture(agent);
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    await chmod(directory, 0o755);
    expect(await manager.readPublic(key.id, key.sha256Fingerprint, signal())).toMatch(/^ssh-ed25519 /u);
    await chmod(join(directory, key.id), 0o644);
    expect((await manager.list(signal())).keys).toEqual([]);
    await expect(manager.readPublic(key.id, key.sha256Fingerprint, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
    await expect(manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
    expect(agent).toHaveBeenCalledTimes(1);
    await chmod(join(directory, key.id), 0o600);
    await chmod(directory, 0o775);
    await expect(manager.list(signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
    await expect(manager.generate({ name: "another", comment: "" }, signal())).rejects.toMatchObject({ code: "unsafe_permissions" });
  });

  it("rejects linked roots and traversal before opening a key", async () => {
    const { manager, directory, root } = await fixture(undefined, false);
    for (const name of ["../outside", "..", "C:\\key", "key.pub", "NUL", "CON.txt"]) {
      await expect(manager.generate({ name, comment: "" }, signal())).rejects.toMatchObject({ code: "invalid_name" });
    }
    const outside = join(root, "outside"); await mkdir(outside);
    await symlink(outside, directory, process.platform === "win32" ? "junction" : "dir");
    await expect(manager.generate({ name: "id_joko", comment: "" }, signal())).rejects.toMatchObject({ code: "io_failed" });
    expect(await readdir(outside)).toEqual([]);
  });

  it.each(["rewrite", "replace"])("preserves files and reports an unknown result after a private file %s", async (change) => {
    const { manager, root, directory } = await fixture();
    const probe = await open(join(root, "probe"), "wx");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    const sync = prototype.sync;
    await probe.close();
    const path = join(directory, "id_joko");
    let changed = false;
    const interception = vi.spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
      await sync.call(this);
      if (changed) return;
      const held = await this.stat();
      const current = await stat(path);
      if (held.dev !== current.dev || held.ino !== current.ino || held.size === 0) return;
      changed = true;
      if (change === "replace") await rename(path, `${path}.retained`);
      await writeFile(path, "replacement identity");
    });
    try {
      await expect(manager.generate({ name: "id_joko", comment: "", passphrase: "boundary fixture" }, signal()))
        .rejects.toMatchObject({ code: "outcome_unknown", generation: {
          phase: change === "replace" ? "written_private_identity" : "private_contents", failure: "key_changed"
        } });
      expect(changed).toBe(true);
      expect(await readFile(path, "utf8")).toBe("replacement identity");
      expect(await readdir(directory)).toContain("id_joko.pub");
      if (change === "replace") {
        expect((await stat(`${path}.retained`)).size).toBeGreaterThan(0);
      }
    } finally { interception.mockRestore(); }
    // Windows runs two permission probes and an exclusive-create helper before
    // reaching this mutation; each native helper retains its own 10s deadline.
  }, process.platform === "win32" ? 30_000 : 5_000);

  it("distinguishes an empty agent from unavailable and rejected observations", async () => {
    for (const [code, stdout, state] of [[1, "The agent has no identities.\n", "ready"], [2, "", "unavailable"], [1, "untrusted process text", "failed"], [0, "malformed public key", "failed"]] as const) {
      const { manager } = await fixture(async () => ({ code, stdout }));
      expect(await manager.list(signal())).toEqual({ keys: [], agentState: state, generationSupported: true });
    }
  }, 15_000);

  it("does not queue concurrent changes and retires an in-flight agent call when the node closes", async () => {
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const agent: SshAgentCommand = async (args, _input, active) => args[0] === "-L"
      ? { code: 1, stdout: "The agent has no identities.\n" } : new Promise((_, reject) => {
      started();
      active.addEventListener("abort", () => reject(new SshKeyError("aborted")), { once: true });
    });
    const { manager } = await fixture(agent);
    const key = await manager.generate({ name: "id_joko", comment: "" }, signal());
    const add = manager.addToAgent(key.id, key.sha256Fingerprint, undefined, signal());
    // Observe rejection immediately even if the surrounding test is retired
    // before its controlled native agent reaches the admission boundary.
    void add.catch(() => undefined);
    await ready;
    await expect(manager.generate({ name: "other", comment: "" }, signal())).rejects.toMatchObject({ code: "busy" });
    manager.close();
    await expect(add).rejects.toMatchObject({ code: "outcome_unknown" });
    await expect(manager.list(signal())).rejects.toMatchObject({ code: "aborted" });
  }, 15_000);

  it("keeps quotes and substitutions in copied commands as inert public data", async () => {
    const publicKey = ssh2.utils.generateKeyPairSync("ed25519", { comment: "O'Brien $(Write-Output injected); & echo" }).public.trim();
    const shell = process.platform === "win32" ? "powershell" : "posix";
    const command = sshKeyInstallCommand(publicKey, { hostname: "example.test", user: "builder", port: 2202 }, shell);
    const script = shell === "powershell"
      ? `function ssh { ConvertTo-Json -Compress -InputObject @($args) }; ${command}`
      : `ssh() { printf '%s\\n' "$@"; }; ${command}`;
    const result = await promisify(execFile)(shell === "powershell" ? "powershell.exe" : "/bin/sh", shell === "powershell" ? ["-NoProfile", "-NonInteractive", "-Command", script] : ["-c", script], { windowsHide: true });
    // PowerShell functions consume '--'; native ssh receives it as its option terminator.
    const args = shell === "powershell" ? (JSON.parse(result.stdout) as unknown[]).map(String) : result.stdout.trim().split("\n");
    expect(args.slice(0, shell === "powershell" ? 3 : 4)).toEqual(shell === "powershell" ? ["-p", "2202", "builder@example.test"] : ["-p", "2202", "--", "builder@example.test"]);
    expect(args).toHaveLength(shell === "powershell" ? 4 : 5);
    expect(args.at(-1)).toContain(publicKey.split(" ").slice(0, 2).join(" "));
    expect(args.at(-1)).not.toContain("injected");
    expect(result.stderr).toBe("");
  });

  it("recognizes FIDO2 sk-* public keys in identity parsing, agent listing, and install recipes while keeping software addToAgent fail-closed", async () => {
    const sshStr = (value: Buffer | string): Buffer => {
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length, 0);
      return Buffer.concat([length, bytes]);
    };
    const edPair = ssh2.utils.generateKeyPairSync("ed25519");
    const edWire = Buffer.from(edPair.public.trim().split(" ")[1]!, "base64");
    const edRaw = edWire.subarray(4 + 11 + 4);
    const skEdBlob = Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(edRaw), sshStr("ssh:")]);
    const skEdLine = `sk-ssh-ed25519@openssh.com ${skEdBlob.toString("base64")} yubikey@work`;
    const expectedEdFp = `SHA256:${createHash("sha256").update(skEdBlob).digest("base64").replace(/=+$/u, "")}`;

    const ecPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const ecSpki = ecPair.publicKey.export({ format: "der", type: "spki" });
    const ecPoint = ecSpki.subarray(-65);
    const skEcBlob = Buffer.concat([
      sshStr("sk-ecdsa-sha2-nistp256@openssh.com"),
      sshStr("nistp256"),
      sshStr(ecPoint),
      sshStr("ssh:corp")
    ]);
    const skEcLine = `sk-ecdsa-sha2-nistp256@openssh.com ${skEcBlob.toString("base64")} token@corp`;
    const expectedEcFp = `SHA256:${createHash("sha256").update(skEcBlob).digest("base64").replace(/=+$/u, "")}`;

    expect(sshPublicKeyIdentity(skEdLine)).toEqual({
      identity: `sk-ssh-ed25519@openssh.com ${skEdBlob.toString("base64")}`,
      fingerprint: expectedEdFp
    });
    expect(sshPublicKeyIdentity(skEcLine)).toEqual({
      identity: `sk-ecdsa-sha2-nistp256@openssh.com ${skEcBlob.toString("base64")}`,
      fingerprint: expectedEcFp
    });
    const installCmd = sshKeyInstallCommand(skEdLine, { hostname: "box.example", user: "ops", port: 22 }, "posix");
    expect(installCmd).toContain(`sk-ssh-ed25519@openssh.com ${skEdBlob.toString("base64")}`);
    expect(installCmd).not.toContain("yubikey@work");

    // Malformed FIDO2 blobs must fail closed.
    const badCurve = Buffer.concat([sshStr("sk-ecdsa-sha2-nistp256@openssh.com"), sshStr("nistp384"), sshStr(ecPoint), sshStr("ssh:")]);
    const badPoint = Buffer.concat([sshStr("sk-ecdsa-sha2-nistp256@openssh.com"), sshStr("nistp256"), sshStr(Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xff)])), sshStr("ssh:")]);
    const mismatchedAlg = Buffer.concat([sshStr("ssh-ed25519"), sshStr(edRaw), sshStr("ssh:")]);
    const trailingBytes = Buffer.concat([skEdBlob, Buffer.from([0x00])]);
    const emptyApp = Buffer.concat([sshStr("sk-ssh-ed25519@openssh.com"), sshStr(edRaw), sshStr("")]);
    for (const invalid of [
      `sk-ssh-ed25519@openssh.com ${mismatchedAlg.toString("base64")}`,
      `sk-ssh-ed25519@openssh.com ${trailingBytes.toString("base64")}`,
      `sk-ssh-ed25519@openssh.com ${emptyApp.toString("base64")}`,
      `sk-ecdsa-sha2-nistp256@openssh.com ${badCurve.toString("base64")}`,
      `sk-ecdsa-sha2-nistp256@openssh.com ${badPoint.toString("base64")}`,
      `sk-unknown@openssh.com ${skEdBlob.toString("base64")}`
    ]) {
      expect(() => sshPublicKeyIdentity(invalid)).toThrowError(expect.objectContaining({ code: "invalid_key" }));
    }

    // Coexistence in ssh-add -L must keep agentState ready and detect both regular and sk-* keys.
    const directoryPermissions = vi.spyOn(keyPermissions, "inspectKeyDirectoryPermissions").mockResolvedValue(undefined);
    const privatePermissions = vi.spyOn(keyPermissions, "inspectPrivateKeyPermissions").mockResolvedValue({
      verifyFinal: async () => undefined, close: async () => undefined
    });
    try {
      const agentLines = [skEdLine, skEcLine];
      const { manager, directory } = await fixture(async (args) => {
        if (args[0] === "-L") return { code: 0, stdout: `${agentLines.join("\n")}\n` };
        return { code: 2, stdout: "" };
      });
      const regular = await manager.generate({ name: "id_regular", comment: "Regular" }, signal());
      agentLines.push(await manager.readPublic(regular.id, regular.sha256Fingerprint, signal()));
      await writeFile(join(directory, "id_ed25519_sk"), "-----BEGIN OPENSSH PRIVATE KEY-----\nhardware-stub\n-----END OPENSSH PRIVATE KEY-----\n", { mode: 0o600 });
      await writeFile(join(directory, "id_ed25519_sk.pub"), `${skEdLine}\n`, { mode: 0o644 });

      const catalog = await manager.list(signal());
      expect(catalog.agentState).toBe("ready");
      expect(catalog.keys.find((entry) => entry.id === regular.id)).toMatchObject({ inAgent: true, algorithm: "ssh-ed25519" });
      expect(catalog.keys.find((entry) => entry.id === "id_ed25519_sk")).toMatchObject({
        inAgent: true,
        algorithm: "sk-ssh-ed25519@openssh.com",
        comment: "yubikey@work",
        sha256Fingerprint: expectedEdFp
      });
      expect(await manager.readPublic("id_ed25519_sk", expectedEdFp, signal())).toBe(skEdLine);
      await expect(manager.addToAgent("id_ed25519_sk", expectedEdFp, undefined, signal())).rejects.toMatchObject({ code: "invalid_key" });
    } finally {
      directoryPermissions.mockRestore();
      privatePermissions.mockRestore();
    }
  });
});
