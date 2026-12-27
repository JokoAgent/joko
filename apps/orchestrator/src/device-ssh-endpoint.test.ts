import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sshPublicKeyIdentity } from "@joko/remote-ssh";
import { localSshBanner, readSshEndpoint } from "./device-ssh-endpoint.js";
import { makeTestDirectory } from "./test-paths.js";

const network = { user: "fixture", platform: "darwin" as const, computer: "studio.local", addresses: [
  { address: "127.0.0.1", internal: true }, { address: "::1", internal: true },
  { address: "fe80::20", internal: false }, { address: "169.254.1.1", internal: false },
  { address: "fd11::2", internal: false }, { address: "192.168.10.8", internal: false },
  { address: "192.168.10.8", internal: false }, { address: "invalid", internal: false }
] };

describe("local Desktop SSH endpoint", () => {
  it("resolves bounded includes and global ports, filtering LAN and advertised public pin facts", async () => {
    const dir = await makeTestDirectory(join(tmpdir(), "joko-sshd-"));
    await mkdir(join(dir, "sshd_config.d"));
    await writeFile(join(dir, "sshd_config"), "Include /etc/ssh/sshd_config.d/*.conf\nPort 1234\n");
    await writeFile(join(dir, "sshd_config.d", "01.conf"), "Include sshd_config\nPort 0\nPort = 2208 # local\n");
    await writeFile(join(dir, "sshd_config.d", "02.conf"), "Port 3309\n");
    const publicKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
      generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32)]).toString("base64");
    await writeFile(join(dir, "ssh_host_ed25519_key.pub"), publicKey + " owner@work\n");
    await writeFile(join(dir, "ssh_host_rsa_key.pub"), "ssh-rsa broken\n");
    const banner = vi.fn(async (_port: number) => true);
    const endpoint = await readSshEndpoint(dir, network, banner);
    expect(banner).toHaveBeenCalledWith(2208);
    expect(endpoint).toEqual({ user: "fixture", port: 2208, reachable: true,
      addresses: ["192.168.10.8", "studio.local", "fd11::2"],
      hostKeys: [{ algorithm: "ssh-ed25519", fingerprint: sshPublicKeyIdentity(publicKey).fingerprint }] });
    expect(JSON.stringify(endpoint)).not.toContain(publicKey);
  });

  it("filters benchmark and non-unicast SSH addresses before ranking and limiting the local announcement", async () => {
    const dir = await makeTestDirectory(join(tmpdir(), "joko-sshd-"));
    const addresses = [
      "198.18.0.0", "198.19.255.255", "2001:2::", "2001:0002:0000:abcd:0:1:0:f",
      "::ffff:198.18.2.3", "0:0:0:0:0:ffff:c613:34", "0:0:0:0:0:0:0:1", "ff01::2", "224.1.1.1", "255.255.255.255",
      "100.64.0.1", "192.168.1.2", "100.127.255.254", "10.0.0.1", "198.17.255.255", "198.20.0.0", "198.20.0.0",
      "2001:2:1::1", "fd11::2"
    ].map(address => ({ address, internal: false }));
    const result = await readSshEndpoint(dir, { ...network, addresses }, async () => true);
    expect(result?.addresses).toEqual(["198.17.255.255", "198.20.0.0", "192.168.1.2", "10.0.0.1",
      "100.64.0.1", "100.127.255.254", "studio.local", "2001:2:1::1"]);
  });

  it("ignores per-user ports, unsafe includes and oversized public files", async () => {
    const parent = await makeTestDirectory(join(tmpdir(), "joko-sshd-"));
    const dir = join(parent, "etc");
    await mkdir(dir);
    await writeFile(join(parent, "unrelated"), "Port 1042\n");
    await writeFile(join(dir, "sshd_config"), "Include ../unrelated\nPort 65536\nMatch User fixture\nPort 1024\n");
    await writeFile(join(dir, "ssh_host_ed25519_key.pub"), "0".repeat(262145));
    const banner = vi.fn(async (_port: number) => false);
    expect(await readSshEndpoint(dir, { ...network, user: "-option" }, banner)).toBeUndefined();
    expect(banner).not.toHaveBeenCalled();
    expect(await readSshEndpoint(dir, { ...network, platform: "linux" }, banner)).toEqual({
      user: "fixture", port: 22, reachable: false, addresses: ["192.168.10.8", "fd11::2"], hostKeys: []
    });
  });

  it.each([["SSH-2.0-fixture\r\n", true], ["HTTP/1.1\r\n", false], ["SSH-2.0-" + "x".repeat(300) + "\n", false]] as const)(
    "checks a bounded banner on loopback only (%#)", async (line, expected) => {
      const server = createServer(socket => { socket.on("error", () => {}); socket.end(line); });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing test listener.");
        expect(await localSshBanner(address.port)).toBe(expected);
      } finally { server.close(); }
    }
  );
});
