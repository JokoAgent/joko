import { readdir, realpath } from "node:fs/promises";
import { createConnection, isIP } from "node:net";
import { hostname, networkInterfaces, userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readRegularFileSnapshot } from "@joko/device-peer/private-files";
import { sshPublicKeyIdentity } from "@joko/remote-ssh";

export interface SshEndpoint {
  readonly user: string;
  readonly port: number;
  readonly addresses: string[];
  readonly hostKeys: { algorithm: string; fingerprint: string }[];
  readonly reachable: boolean;
}

interface LocalNetwork {
  readonly user: string;
  readonly computer: string;
  readonly platform: NodeJS.Platform;
  readonly addresses: readonly { address: string; internal: boolean }[];
}

function addressList(network: LocalNetwork): string[] {
  const v4: string[] = [], v6: string[] = [];
  for (const { address, internal } of network.addresses) {
    if (internal || address.includes("%")) continue;
    if (isIP(address) === 4 && !/^(?:127\.|169\.254\.|0\.)/u.test(address)) v4.push(address);
    if (isIP(address) === 6 && !/^::(?:1|ffff:.*)?$/iu.test(address)
      && !/^(?:fe[89ab]|ff)/iu.test(address)) v6.push(address);
  }
  const short = network.computer.split(".")[0] ?? "";
  if (network.platform === "darwin" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(short)) v4.push(short + ".local");
  return [...new Set([...v4, ...v6])].slice(0, 8);
}

async function read(path: string): Promise<string> {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(await readRegularFileSnapshot(path, 256 * 1024)); }
  catch { return ""; }
}

async function configuredPort(root: string): Promise<number> {
  const seen = new Set<string>();
  const underRoot = (path: string) => {
    const rel = relative(root, path);
    return rel !== ".." && !rel.startsWith(".." + sep) && resolve(root, rel) === path && !rel.includes(":");
  };
  const walk = async (path: string, depth: number): Promise<number | undefined> => {
    if (depth > 4 || seen.size >= 64 || seen.has(path) || !underRoot(path)) return;
    seen.add(path);
    for (const line of (await read(path)).split("\n")) {
      const [directive, value] = line.split("#")[0]!.trim().split(/\s*=\s*|\s+/u);
      if (directive?.toLowerCase() === "match") return;
      if (!value) continue;
      if (directive?.toLowerCase() === "port" && /^\d{1,5}$/u.test(value) && Number(value) > 0 && Number(value) <= 65535) return Number(value);
      if (directive?.toLowerCase() !== "include") continue;
      const pattern = resolve(root, value.replace(/^\/etc\/ssh\//u, ""));
      if (!underRoot(pattern)) continue;
      const directory = dirname(pattern);
      if (pattern.endsWith(sep + "*.conf") && await realpath(directory).catch(() => undefined) === directory) {
        const files = await readdir(directory).catch(() => []);
        for (const file of files.filter(name => name.endsWith(".conf")).sort().slice(0, 64)) {
          const port = await walk(join(directory, file), depth + 1);
          if (port) return port;
        }
      } else if (!pattern.includes("*")) {
        const port = await walk(pattern, depth + 1);
        if (port) return port;
      }
    }
  };
  return await walk(join(root, "sshd_config"), 0) ?? 22;
}

// No commands, credentials or LAN probes. Only the local configured daemon
// is asked for a banner, with a bound on both time and received data.
export function localSshBanner(port: number): Promise<boolean> {
  return new Promise(resolveBanner => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => finish(false), 1500);
    function finish(ok: boolean) {
      clearTimeout(timer);
      socket.destroy();
      resolveBanner(ok);
    }
    let line = "";
    socket.on("data", (chunk: Buffer) => {
      line += chunk.subarray(0, 256 - line.length).toString("latin1");
      if (line.includes("\n") || line.length >= 256) finish(/^SSH-\d+\.\d+-[^\r\n]+\r?\n/u.test(line));
    });
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

export async function readSshEndpoint(directory = "/etc/ssh", network: LocalNetwork = {
  user: userInfo().username, platform: process.platform, computer: hostname(),
  addresses: Object.values(networkInterfaces()).flatMap(items => items ?? [])
}, banner = localSshBanner): Promise<SshEndpoint | undefined> {
  if (!/^\w[\w.-]{0,63}$/u.test(network.user)) return;
  const root = await realpath(directory).catch(() => undefined);
  if (!root) return;
  const port = await configuredPort(root);
  const hostKeys: SshEndpoint["hostKeys"] = [];
  for (const kind of ["ed25519", "ecdsa", "rsa"]) {
    const raw = (await read(join(root, "ssh_host_" + kind + "_key.pub"))).trim();
    const [algorithm, encoded] = raw.split(/\s+/u);
    if (!algorithm || !encoded || !/^(?:ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)$/u.test(algorithm)) continue;
    try {
      const line = algorithm + " " + encoded;
      const { identity, fingerprint } = sshPublicKeyIdentity(line);
      if (line === identity && !hostKeys.some(key => key.fingerprint === fingerprint)) hostKeys.push({ algorithm, fingerprint });
    } catch { /* Invalid public files cannot be used to establish trust. */ }
  }
  return { user: network.user, port, addresses: addressList(network), hostKeys, reachable: await banner(port) };
}
