import {
  RemoteSshError,
  type RemoteProcessStartRequest,
  type RemoteProcessTransportPort,
  type RemoteReverseForwardHandle,
  type RemoteSshTransportLease
} from "@joko/remote-ssh";
import type { RemoteHostAgentProxy, RemoteHostRecord } from "@joko/store";

export const LEGACY_AGENT_PROXY_REMOTE_PORT = 17_893;

const PROXY_URL_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const NO_PROXY_VALUE = "localhost,127.0.0.1,::1";

export function redactAgentProxyUrlForLog(raw: unknown): string {
  if (typeof raw !== "string") return "[redacted]";
  const trimmed = raw.trim();
  if (!trimmed || /\s/u.test(trimmed)) return "[redacted]";
  try {
    const parsed = new URL(trimmed);
    if (!PROXY_URL_SCHEMES.has(parsed.protocol) || !parsed.hostname) return "[redacted]";
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "[redacted]";
  }
}

export function normalizeAgentProxyUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2_048 || /\s/u.test(trimmed) || trimmed.includes("'") || trimmed.includes('"')) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (!PROXY_URL_SCHEMES.has(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
      return undefined;
    }
    return trimmed;
  } catch {
    return undefined;
  }
}

export function normalizeAgentProxyConfig(raw: unknown): RemoteHostAgentProxy | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value["enabled"] !== true) return undefined;
  if (value["mode"] === "env") {
    const proxyUrl = normalizeAgentProxyUrl(value["proxyUrl"]);
    if (proxyUrl === undefined) return undefined;
    return { enabled: true, mode: "env", proxyUrl };
  }
  if (value["mode"] === "tunnel") {
    const localHost = typeof value["localHost"] === "string" ? value["localHost"].trim() : "";
    const localPort = value["localPort"];
    const remotePort = value["remotePort"] === undefined ? LEGACY_AGENT_PROXY_REMOTE_PORT : value["remotePort"];
    if (!LOOPBACK_HOSTS.has(localHost)) return undefined;
    if (typeof localPort !== "number" || !Number.isInteger(localPort) || localPort < 1 || localPort > 65_535) {
      return undefined;
    }
    if (typeof remotePort !== "number" || !Number.isInteger(remotePort) || remotePort < 1_024 || remotePort > 65_535) {
      return undefined;
    }
    return {
      enabled: true,
      mode: "tunnel",
      localHost: localHost as "127.0.0.1" | "::1" | "localhost",
      localPort,
      remotePort
    };
  }
  return undefined;
}

export function resolveAgentProxyUrl(pref: RemoteHostAgentProxy, boundRemotePort?: number): string {
  if (pref.mode === "env") return pref.proxyUrl;
  return `http://127.0.0.1:${boundRemotePort ?? pref.remotePort}`;
}

export function buildAgentProxyEnv(proxyUrl: string): Readonly<Record<string, string>> {
  return Object.freeze({
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: NO_PROXY_VALUE,
    https_proxy: proxyUrl,
    http_proxy: proxyUrl,
    no_proxy: NO_PROXY_VALUE
  });
}

export function buildAgentProxyEnvUppercase(proxyUrl: string): Readonly<Record<string, string>> {
  return Object.freeze({
    HTTPS_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    NO_PROXY: NO_PROXY_VALUE
  });
}

export function buildAgentProxyShellExports(proxyUrl: string): string {
  const normalized = normalizeAgentProxyUrl(proxyUrl);
  if (normalized === undefined) {
    throw new RemoteSshError("INVALID_ARGUMENT", "Agent proxy URL is invalid.", false);
  }
  const lines = ["# Agent proxy environment"];
  for (const [key, value] of Object.entries(buildAgentProxyEnv(normalized))) {
    lines.push(`export ${key}='${value}'`);
  }
  if (/^socks5h?:/iu.test(normalized)) {
    lines.push("export JOKO_INSTALL_SOCKS=1");
  }
  lines.push("");
  return lines.join("\n");
}

export function wrapRemoteProcessesWithProxyEnv(
  processes: RemoteProcessTransportPort,
  proxyEnv: Readonly<Record<string, string>>
): RemoteProcessTransportPort {
  return Object.freeze({
    open: (request: RemoteProcessStartRequest) => processes.open({
      ...request,
      env: request.env === undefined ? { ...proxyEnv } : { ...proxyEnv, ...request.env }
    })
  });
}

interface ActiveTunnel {
  readonly signature: string;
  readonly handle: RemoteReverseForwardHandle;
  readonly proxyEnv: Readonly<Record<string, string>>;
}

/**
 * Owns reverse-forwarded SSH agent proxy tunnels per Remote Host instance.
 * Enforces one tunnel per host+generation+config and tears down tunnels
 * whenever a host disconnects, updates, deletes, or retires.
 */
export class RemoteAgentProxyManager {
  readonly #tunnels = new Map<string, ActiveTunnel>();
  readonly #inflight = new Map<string, Promise<ActiveTunnel>>();

  async ensureProxyEnv(
    host: Pick<RemoteHostRecord, "targetId" | "id" | "revision" | "agentProxy">,
    lease: RemoteSshTransportLease,
    leaseGeneration: number,
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>> | undefined> {
    const pref = host.agentProxy;
    if (pref === undefined || !pref.enabled) return undefined;
    if (pref.mode === "env") {
      return buildAgentProxyEnv(pref.proxyUrl);
    }
    if (!lease.capabilities.tcpForwarding || lease.forwarding === undefined) {
      throw new RemoteSshError(
        "FORWARDING_FAILED",
        "SSH reverse TCP forwarding is unavailable for the configured agent proxy tunnel.",
        true
      );
    }
    const key = hostKey(host.targetId, host.id);
    const signature = tunnelSignature(host.revision, leaseGeneration, pref);
    const existing = this.#tunnels.get(key);
    if (existing !== undefined) {
      if (existing.signature === signature) return existing.proxyEnv;
      await this.closeHost(host.targetId, host.id);
    }
    const pendingKey = `${key}\u0000${signature}`;
    const inflight = this.#inflight.get(pendingKey);
    if (inflight !== undefined) {
      return (await inflight).proxyEnv;
    }
    const opening = (async (): Promise<ActiveTunnel> => {
      const handle = await lease.forwarding!.listen({
        remoteListenHost: "127.0.0.1",
        remoteListenPort: pref.remotePort,
        localDestinationHost: pref.localHost,
        localDestinationPort: pref.localPort,
        ...(signal === undefined ? {} : { signal })
      });
      const entry: ActiveTunnel = {
        signature,
        handle,
        proxyEnv: buildAgentProxyEnv(resolveAgentProxyUrl(pref, handle.remotePort))
      };
      this.#tunnels.set(key, entry);
      return entry;
    })().finally(() => {
      if (this.#inflight.get(pendingKey) === opening) {
        this.#inflight.delete(pendingKey);
      }
    });
    this.#inflight.set(pendingKey, opening);
    return (await opening).proxyEnv;
  }

  async closeHost(targetId: string, hostId: string): Promise<void> {
    const key = hostKey(targetId, hostId);
    const existing = this.#tunnels.get(key);
    if (existing === undefined) return;
    this.#tunnels.delete(key);
    await existing.handle.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    const active = [...this.#tunnels.values()];
    this.#tunnels.clear();
    await Promise.all(active.map(entry => entry.handle.close().catch(() => undefined)));
  }
}

function hostKey(targetId: string, hostId: string): string {
  return JSON.stringify([targetId, hostId]);
}

function tunnelSignature(
  hostRevision: bigint,
  leaseGeneration: number,
  pref: Extract<RemoteHostAgentProxy, { readonly mode: "tunnel" }>
): string {
  return JSON.stringify([hostRevision.toString(10), leaseGeneration, pref.localHost, pref.localPort, pref.remotePort]);
}
