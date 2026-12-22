import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FileSshConfigPort,
  parseSshConfig,
  serializeSshConfig
} from "./config.js";
import { RemoteSshError } from "./errors.js";
import type { RemoteSshConfigHost } from "./types.js";

const temporaryDirectories: string[] = [];
const scope = Object.freeze({ ownerId: "owner-a", targetId: "target-a" });

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => fs.rm(path, { recursive: true, force: true })));
});

describe("SSH config document", () => {
  it("round-trips comments, whitespace, unknown directives, and CRLF exactly", () => {
    const source = [
      "# global",
      "Host alpha",
      "\tHostName host.example",
      "  User deploy",
      "  ProxyJump bastion",
      "  ServerAliveInterval = 15",
      "",
      "Match all",
      "  Compression yes",
      ""
    ].join("\r\n");
    expect(serializeSshConfig(parseSshConfig(source))).toBe(source);
    const unicodeSeparator = "# preserved\u2028content\nHost alpha\n  User deploy";
    expect(serializeSshConfig(parseSshConfig(unicodeSeparator))).toBe(unicodeSeparator);
  });

  it("keeps explicit file and proxy disables on aliases outside the effective agent restriction", () => {
    const source = [
      "Host *.internal !public.internal", "  IdentityAgent none",
      "Host public.internal", "  IdentityFile none", "  CertificateFile none",
      "  ProxyJump none", "  ProxyCommand none", "  IdentitiesOnly no", "  CanonicalizeHostname no"
    ].join("\n");
    const document = parseSshConfig(source);
    expect(document.concreteHosts({ ...scope, defaultUser: "local" })).toEqual([
      { ...scope, id: "public.internal", hostname: "public.internal", port: 22, user: "local", source: "ssh_config" }
    ]);
    expect(serializeSshConfig(document)).toBe(source);
  });

  it("imports every concrete alias while skipping wildcard and negated patterns", () => {
    const document = parseSshConfig([
      "Host one two *.internal !blocked",
      "  HostName shared.example",
      "  PORT 2201",
      "Host ?ingle !never",
      "  User ignored",
      "Host fallback",
      ""
    ].join("\n"));
    expect(document.concreteHosts({ ...scope, defaultUser: "local-user" })).toEqual([
      {
        ...scope,
        id: "one",
        hostname: "shared.example",
        port: 2201,
        user: "local-user",
        source: "ssh_config"
      },
      {
        ...scope,
        id: "two",
        hostname: "shared.example",
        port: 2201,
        user: "local-user",
        source: "ssh_config"
      },
      {
        ...scope,
        id: "fallback",
        hostname: "fallback",
        port: 22,
        user: "local-user",
        source: "ssh_config"
      }
    ]);
  });

  it("resolves global and wildcard first values, negation, quoted values, and duplicate aliases", () => {
    const document = parseSshConfig('User global\nHost *.internal !private.internal\n  Port 2222\nHost build.internal\n  HostName "build.example"\n  User overridden\nHost private.internal\n  Port 2200\nHost build.internal\n  Port 23\n');
    expect(document.concreteHosts({ ...scope, defaultUser: "local" }).map(({ id, hostname, user, port }) => ({ id, hostname, user, port }))).toEqual([
      { id: "build.internal", hostname: "build.example", user: "global", port: 2222 },
      { id: "private.internal", hostname: "private.internal", user: "global", port: 2200 }
    ]);
  });

  it.each([
    "ProxyJump bastion", "ProxyCommand ssh -W %h:%p bastion", "IdentityFile ~/.ssh/private",
    "IdentitiesOnly yes", "IdentityAgent another-agent", "CanonicalizeHostname yes", "HostKeyAlias different-host",
    "Port invalid", "HostName %r.example", "HostName %p.example", "HostName trailing%", "User %u",
    "Include other.conf", "Match all", "PKCS11Provider /usr/lib/pkcs11.so", "SecurityKeyProvider /usr/lib/sk.so",
    "ProxyCommand no", "IdentityFile none\n IdentityFile ~/.ssh/required", "HostKeyAlias none",
    "IdentityAgent none", 'IdentityAgent = "NoNe" # disabled', "IdentityAgent none\n IdentityAgent another-agent"
  ])("rejects unsupported routing or invalid connection semantics: %s", (directive) => {
    const document = parseSshConfig(`Host alpha\n  ${directive}\n`);
    expect(() => document.concreteHosts({ ...scope, defaultUser: "local" })).toThrowError(expect.objectContaining({ code: "CONFIG_INVALID", retryable: false }));
  });

  it("expands OpenSSH %h and %% tokens in HostName while keeping unsupported tokens rejected", () => {
    const document = parseSshConfig([
      "Host build-box",
      "  HostName %h.internal.example",
      "  User deploy",
      "Host scoped-ipv6",
      "  HostName fe80::1%%eth0",
      ""
    ].join("\n"));
    expect(document.concreteHosts({ ...scope, defaultUser: "local" })).toEqual([
      { ...scope, id: "build-box", hostname: "build-box.internal.example", port: 22, user: "deploy", source: "ssh_config" },
      { ...scope, id: "scoped-ipv6", hostname: "fe80::1%eth0", port: 22, user: "local", source: "ssh_config" }
    ]);
  });

  it("restricts IdentityFile and IdentitiesOnly imports to the selected node inventory", async () => {
    const filePath = join(await temporaryDirectory(), "config");
    const info = (id: string, inAgent: boolean) => ({ id, inAgent, sha256Fingerprint: "SHA256:" + (inAgent ? "a" : "b").repeat(43) });
    const first = info("id_build_deploy_2202", false), second = info("id_ed25519", true);
    const port = new FileSshConfigPort({ filePath, listKeys: async () => [first, second, info("unrelated", true)] });
    await fs.writeFile(filePath, [
      "Host build", "  Port 2202", "  User deploy", "  IdentityFile ~/.ssh/id_%n_%r_%p", "  IdentitiesOnly yes",
      "Host defaults", "  IdentitiesOnly yes",
      "Host ordered", "  IdentityFile ~/.ssh/id_build_deploy_2202", "  IdentityFile %d/.ssh/id_ed25519.pub",
      "Host missing", "  IdentityFile ~/.ssh/missing",
      "Host empty", "  IdentityFile none", "  IdentitiesOnly yes",
      "Host escape", "  IdentityFile ~/.ssh/../.ssh/id_ed25519",
      "Host outside", "  IdentityFile /elsewhere/id_ed25519",
      "Host token", "  IdentityFile ~/.ssh/%Z",
      "Host disabled", "  IdentityAgent none", "  IdentityFile ~/.ssh/id_ed25519",
      "Host partial", "  IdentityFile ~/.ssh/id_ed25519", "  IdentityFile ~/.ssh/missing",
      "Host mixed", "  IdentityFile ~/.ssh/id_ed25519", "  CertificateFile ~/.ssh/id_ed25519-cert.pub",
      "Host plain", "  IdentityFile none", "  IdentitiesOnly no"
    ].join("\n"));
    const report = await port.inspectImport({ ...scope, defaultUser: "local" });
    const key = (item: typeof first) => ({ id: item.id, expectedFingerprint: item.sha256Fingerprint });
    expect(report.hosts.map(host => [host.id, host.nodeKey])).toEqual([
      ["build", key(first)], ["defaults", key(second)], ["ordered", key(second)], ["plain", undefined]
    ]);
    expect(report.unsupportedHosts.map(host => host.id)).toEqual([
      "missing", "empty", "escape", "outside", "token", "disabled", "partial", "mixed"
    ]);
    expect(JSON.stringify(report)).not.toContain(".ssh/");
    expect((await new FileSshConfigPort({ filePath }).importHosts({ ...scope, defaultUser: "local" })).map(host => host.id)).toEqual(["plain"]);
  });

  it("reports per-host import eligibility and exact rejection reasons across mixed configs without poisoning clean hosts", () => {
    const document = parseSshConfig([
      "Match originalhost *.prod",
      "  User prod-ops",
      "Host clean",
      "  HostName %h.example.test",
      "  ProxyJump none",
      "  ProxyCommand none",
      "  IdentityFile none",
      "  CertificateFile none",
      "  IdentitiesOnly no",
      "  CanonicalizeHostname no",
      "  PKCS11Provider none",
      "  SecurityKeyProvider none",
      "Host web.prod",
      "  HostName web.example.test",
      "Host bastion-target",
      "  HostName internal.example.test",
      "  ProxyJump bastion",
      "Host key-pinned",
      "  HostName key.example.test",
      "  IdentityFile ~/.ssh/id_custom",
      "Host no-agent",
      "  HostName noagent.example.test",
      "  IdentityAgent none",
      "Host conditional-inc",
      "  Include extra.conf",
      ""
    ].join("\n"));
    const report = document.inspectHosts({ ...scope, defaultUser: "local" });
    expect(report.incompleteUnconditionalInclude).toBe(false);
    expect(report.hosts).toEqual([
      { ...scope, id: "clean", hostname: "clean.example.test", port: 22, user: "local", source: "ssh_config" }
    ]);
    expect(report.unsupportedHosts.map(({ id, reason, directive }) => ({ id, reason, directive }))).toEqual([
      { id: "web.prod", reason: "match_scope", directive: "match" },
      { id: "bastion-target", reason: "unsupported_transport", directive: "proxyjump" },
      { id: "key-pinned", reason: "unsupported_identity", directive: "identityfile" },
      { id: "no-agent", reason: "identity_agent_disabled", directive: "identityagent" },
      { id: "conditional-inc", reason: "conditional_include", directive: "include" }
    ]);
    expect(report.warnings.length).toBeGreaterThanOrEqual(2);
    expect(() => document.concreteHosts({ ...scope, defaultUser: "local" })).toThrowError(
      expect.objectContaining({ code: "CONFIG_INVALID", retryable: false })
    );
  });

  it("does not let an unrelated host's proxy block a directly connectable alias", () => {
    const document = parseSshConfig("Host *.private\n ProxyJump bastion\nHost public\n HostName example.test\n");
    expect(document.concreteHosts({ ...scope, defaultUser: "local" })).toEqual([expect.objectContaining({ id: "public", hostname: "example.test" })]);
  });

  it("rejects malformed Host patterns instead of partially importing them", () => {
    expect(() => parseSshConfig('Host "unterminated\n  User deploy\n')).toThrowError(
      expect.objectContaining({ code: "CONFIG_INVALID", retryable: false })
    );
  });

  it("updates owned directives and preserves unknown lines in place", () => {
    const source = [
      "Host alpha",
      "  HostName old.example # retained line comment",
      "  User old-user",
      "  Port 2022",
      "  ProxyJump bastion",
      "  IdentityFile ~/.ssh/example_identity",
      "  # custom note",
      ""
    ].join("\n");
    const output = parseSshConfig(source).withHost(host({
      id: "alpha",
      hostname: "new.example",
      user: "new-user",
      port: 22
    })).toString();
    expect(output).toContain("HostName new.example # retained line comment");
    expect(output).toContain("User new-user");
    expect(output).not.toMatch(/^\s*Port\s/mu);
    expect(output).toContain("  ProxyJump bastion\n");
    expect(output).toContain("  IdentityFile ~/.ssh/example_identity\n");
    expect(output).toContain("  # custom note\n");
  });

  it("separates appended owned directives from a final unknown line without a newline", () => {
    const output = parseSshConfig("Host alpha\n  ProxyJump bastion").withHost(host({
      id: "alpha",
      hostname: "alpha.example",
      user: "deploy",
      port: 22
    })).toString();
    expect(output).toBe([
      "Host alpha",
      "  ProxyJump bastion",
      "  HostName alpha.example",
      "  User deploy",
      ""
    ].join("\n"));
  });

  it("splits a concrete alias from a shared block without changing the remaining directives", () => {
    const output = parseSshConfig([
      "Host alpha beta *.example",
      "  HostName shared.example",
      "  ProxyJump bastion",
      ""
    ].join("\n")).withHost(host({
      id: "alpha",
      hostname: "alpha.example",
      user: "deploy",
      port: 2222
    })).toString();
    expect(output).toContain("Host beta *.example\n  HostName shared.example\n  ProxyJump bastion\n");
    expect(output).toContain("Host alpha\n  HostName alpha.example\n  User deploy\n  Port 2222\n");
  });

  it("removes only the selected alias and preserves the rest of a shared block", () => {
    const output = parseSshConfig([
      "Host alpha beta",
      "  ProxyCommand helper --safe",
      "Host gamma",
      "  HostName gamma.example",
      ""
    ].join("\n")).withoutHost("alpha").toString();
    expect(output).toContain("Host beta\n  ProxyCommand helper --safe\n");
    expect(output).toContain("Host gamma\n  HostName gamma.example\n");
    expect(output).not.toContain("Host alpha");
  });
});

describe("file SSH config port", () => {
  it("creates an atomic private config and imports it with the requested owner scope", async () => {
    const root = await temporaryDirectory();
    const filePath = join(root, ".ssh", "config");
    const port = new FileSshConfigPort({ filePath });
    await port.upsert(host({ id: "alpha", hostname: "alpha.example", user: "deploy", port: 2200 }));
    const imported = await port.importHosts({ ...scope, defaultUser: "fallback" });
    expect(imported).toEqual([{
      ...scope,
      id: "alpha",
      hostname: "alpha.example",
      port: 2200,
      user: "deploy",
      source: "ssh_config"
    }]);
    expect(await fs.readdir(join(root, ".ssh"))).toEqual(["config"]);
    if (process.platform !== "win32") {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(join(root, ".ssh"))).mode & 0o777).toBe(0o700);
    }
  });

  it("serializes concurrent in-process mutations without losing either host", async () => {
    const root = await temporaryDirectory();
    const port = new FileSshConfigPort({ filePath: join(root, ".ssh", "config") });
    await Promise.all([
      port.upsert(host({ id: "alpha", hostname: "alpha.example" })),
      port.upsert(host({ id: "beta", hostname: "beta.example" }))
    ]);
    expect((await port.importHosts({ ...scope, defaultUser: "fallback" })).map((entry) => entry.id)).toEqual([
      "alpha",
      "beta"
    ]);
  });

  it("fails closed when the config target is not a regular file", async () => {
    const root = await temporaryDirectory();
    const filePath = join(root, ".ssh", "config");
    await fs.mkdir(filePath, { recursive: true });
    const port = new FileSshConfigPort({ filePath });
    await expect(port.upsert(host({ id: "alpha", hostname: "alpha.example" }))).rejects.toEqual(
      expect.objectContaining<Partial<RemoteSshError>>({ code: "CONFIG_IO", retryable: false })
    );
  });

  it("expands unconditional Include globs in lexical order, preserves mixed-config clean hosts, and fails closed on incomplete includes", async () => {
    const root = await temporaryDirectory();
    const sshDir = join(root, ".ssh");
    const confDir = join(sshDir, "conf.d");
    await fs.mkdir(confDir, { recursive: true });
    await fs.writeFile(join(confDir, "10-alpha.conf"), [
      "Host alpha",
      "  HostName %h.included.test",
      "  Port 2222",
      "Host proxy-only",
      "  ProxyJump bastion",
      ""
    ].join("\n"));
    await fs.writeFile(join(confDir, "20-beta.conf"), [
      "Include 10-alpha.conf", // cycle must not loop or fail
      "Host beta",
      "  HostName beta.included.test",
      ""
    ].join("\n"));
    await fs.writeFile(join(sshDir, "config"), [
      "Include conf.d/*.conf",
      "Include nonexistent/*.conf",
      "Host alpha",
      "  Port 9999", // first-match-wins keeps 2222 from included 10-alpha.conf
      "Host disabled-agent",
      "  IdentityAgent none",
      ""
    ].join("\n"));

    const port = new FileSshConfigPort({ filePath: join(sshDir, "config") });
    const report = await port.inspectImport({ ...scope, defaultUser: "ops" });
    expect(report.incompleteUnconditionalInclude).toBe(false);
    expect(report.hosts).toEqual([
      { ...scope, id: "alpha", hostname: "alpha.included.test", port: 2222, user: "ops", source: "ssh_config" },
      { ...scope, id: "beta", hostname: "beta.included.test", port: 22, user: "ops", source: "ssh_config" }
    ]);
    expect(report.unsupportedHosts.map(({ id, reason }) => ({ id, reason }))).toEqual([
      { id: "proxy-only", reason: "unsupported_transport" },
      { id: "disabled-agent", reason: "identity_agent_disabled" }
    ]);
    // Mixed config imports directly connectable hosts and excludes unsupported aliases.
    expect(await port.importHosts({ ...scope, defaultUser: "ops" })).toEqual(report.hosts);

    // An exclusively unsupported config fails closed with CONFIG_INVALID.
    const unsupportedPath = join(sshDir, "unsupported.conf");
    await fs.writeFile(unsupportedPath, "Host only-proxy\n  ProxyJump bastion\n");
    await expect(new FileSshConfigPort({ filePath: unsupportedPath }).importHosts({ ...scope, defaultUser: "ops" }))
      .rejects.toMatchObject({ code: "CONFIG_INVALID", retryable: false });

    // An unset environment variable in unconditional Include fails closed so nothing is dropped.
    const incompletePath = join(sshDir, "incomplete.conf");
    await fs.writeFile(incompletePath, "Include ${JOKO_DEFINITELY_UNSET_SSH_INCLUDE_VAR}/*.conf\nHost clean\n  HostName clean.test\n");
    const incompletePort = new FileSshConfigPort({ filePath: incompletePath });
    const incompleteReport = await incompletePort.inspectImport({ ...scope, defaultUser: "ops" });
    expect(incompleteReport.incompleteUnconditionalInclude).toBe(true);
    expect(incompleteReport.hosts).toEqual([]);
    expect(incompleteReport.unsupportedHosts).toEqual([
      expect.objectContaining({ id: "clean", reason: "include_incomplete" })
    ]);
    await expect(incompletePort.importHosts({ ...scope, defaultUser: "ops" }))
      .rejects.toMatchObject({ code: "CONFIG_INVALID", retryable: false });
  });
});

function host(overrides: Partial<RemoteSshConfigHost> = {}): RemoteSshConfigHost {
  return {
    ...scope,
    id: "alpha",
    hostname: "alpha.example",
    port: 22,
    user: "deploy",
    source: "manual",
    ...overrides
  };
}

async function temporaryDirectory(): Promise<string> {
  const path = await fs.mkdtemp(join(tmpdir(), "joko-remote-ssh-config-"));
  temporaryDirectories.push(path);
  return path;
}
